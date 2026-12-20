import { readFile, writeFile } from 'node:fs/promises'
import { join, posix } from 'node:path'
import { z } from 'zod'
import { parseWslUncPath } from '../../../shared/file-access/wsl-paths'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import { withCliRuntimeOnPathAsync } from '../../../shared/shell/command-resolution/node-cli-command-async-resolution'
import {
  buildConfiguredProxyEnv,
  type NetworkProxySettings
} from '../../../shared/network/network-proxy'
import { resolveCodexCommandForSpawn } from '../../codex-cli/command'
import { terminateCodexProbeChild } from '../../codex-cli/codex-probe-termination'
import { buildWslCodexCommand } from '../../rate-limits/providers/codex/codex-app-server-spawn'
import { spawnProcessOnWorkerThread } from '../../worker-thread-child-process/worker-thread-child-process'
import { resolveWslInteropSpawnCwdAsync } from '../../wsl/execution/wsl-interop-spawn-directory'

const preferences = [/^gpt-6-luna$/, /luna/, /nano/, /mini/, /terra/, /^gpt-5\.5$/, /sol/, /astra/]
const models = new Map<string, string>()
const catalog = lazyZodSchema(() =>
  z.object({
    models: z.array(
      z.object({
        slug: z.string(),
        visibility: z.string().optional(),
        priority: z.number().nullish()
      })
    )
  })
)

function rank(slug: string): number {
  const index = preferences.findIndex((rule) => rule.test(slug.toLowerCase()))
  return index === -1 ? preferences.length : index
}

export function selectWindowModel(raw: string, excluded?: string): string {
  const [best] = catalog
    .parse(JSON.parse(raw))
    .models.filter(
      ({ slug, visibility }) =>
        visibility === 'list' &&
        slug !== excluded &&
        /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(slug) &&
        !/spark/i.test(slug)
    )
    .sort(
      (a, b) =>
        rank(a.slug) - rank(b.slug) ||
        (a.priority ?? 9999) - (b.priority ?? 9999) ||
        a.slug.localeCompare(b.slug)
    )
  if (!best) {
    throw new Error('No visible Codex model available.')
  }
  return best.slug
}

type RunCli = (
  args: string[],
  timeout: number
) => Promise<{ code: number | null; stdout: string; stderr: string }>

export async function createWindowCli(home: string, proxy: NetworkProxySettings): Promise<RunCli> {
  const wsl = parseWslUncPath(home)
  const program = wsl ? 'codex' : await resolveCodexCommandForSpawn()
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (/^(OPENAI_|CODEX_|CHATGPT_)/i.test(key)) {
      delete env[key]
    }
  }
  if (!wsl) {
    Object.assign(env, buildConfiguredProxyEnv(proxy), { CODEX_HOME: home })
  }
  const spawnEnv = await withCliRuntimeOnPathAsync(program, env)
  const cwd = wsl ? await resolveWslInteropSpawnCwdAsync() : home
  return (args, timeout) =>
    new Promise((resolve, reject) => {
      const commandArgs = ['-c', 'cli_auth_credentials_store=file', ...args]
      const guest = wsl ? buildWslCodexCommand(home, commandArgs, true) : null
      if (wsl && !guest) {
        throw new Error('WSL is unavailable.')
      }
      const child = spawnProcessOnWorkerThread({
        program: guest?.command ?? program,
        args: guest?.args ?? commandArgs,
        env: spawnEnv,
        cwd
      })
      let stdout = ''
      let stderr = ''
      let stopping = false
      const timer = setTimeout(() => {
        stopping = true
        void terminateCodexProbeChild(child).then(
          () => reject(new Error('Codex timed out.')),
          reject
        )
      }, timeout)
      child.stdout.on('data', (chunk: Buffer) => {
        if (stdout.length < 8_000_000) {
          stdout += chunk.toString()
        }
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = (stderr + chunk.toString()).slice(-8192)
      })
      child.on('error', (error: Error) => {
        clearTimeout(timer)
        reject(error)
      })
      child.on('close', (code: number | null) => {
        clearTimeout(timer)
        if (!stopping) {
          resolve({ code, stdout, stderr })
        }
      })
      child.stdin.end()
    })
}

const contextOptions = [
  'model_reasoning_effort="low"',
  'project_doc_max_bytes=0',
  'skills.include_instructions=false',
  'include_permissions_instructions=false',
  'include_environment_context=false',
  'include_apps_instructions=false',
  'include_collaboration_mode_instructions=false',
  'features.multi_agent_v2.enabled=false',
  'features.multi_agent_v2.root_agent_usage_hint_text=""',
  'features.multi_agent_v2.subagent_usage_hint_text=""',
  'features.multi_agent_v2.multi_agent_mode_hint_text=""'
].flatMap((option) => ['-c', option])

export async function sendWindowRequest(
  home: string,
  cacheKey: string,
  run: RunCli,
  stillEligible: () => Promise<boolean> = async () => true
): Promise<boolean> {
  const cwd = parseWslUncPath(home)?.linuxPath ?? home
  const output = 'response.txt'
  const refresh = async (excluded?: string) => {
    const result = await run(['debug', 'models'], 45_000)
    if (result.code !== 0) {
      throw new Error('Could not read the Codex model catalog.')
    }
    const model = selectWindowModel(result.stdout, excluded)
    models.set(cacheKey, model)
    return model
  }
  let model = models.get(cacheKey) ?? (await refresh())
  for (let attempt = 0; ; attempt++) {
    await writeFile(join(home, output), '', { mode: 0o600 })
    if (!(await stillEligible())) {
      return false
    }
    const result = await run(
      [
        'exec',
        '--ephemeral',
        '--ignore-user-config',
        '--ignore-rules',
        '--skip-git-repo-check',
        '--sandbox',
        'read-only',
        '--cd',
        cwd,
        '--model',
        model,
        ...contextOptions,
        '--color',
        'never',
        '--output-last-message',
        cwd === home ? join(home, output) : posix.join(cwd, output),
        'Reply exactly: OK'
      ],
      180_000
    )
    const reply = (await readFile(join(home, output), 'utf8')).trim()
    if (result.code === 0 && reply === 'OK') {
      return true
    }
    // Only a definite model rejection can be resubmitted. Never replay an ambiguous turn.
    if (
      attempt ||
      result.code === null ||
      result.code === 0 ||
      reply ||
      !/unknown model|model_not_found|model.{0,60}(?:not found|not available|unsupported|not supported|does not exist)/i.test(
        result.stderr
      )
    ) {
      throw new Error('Codex did not acknowledge the request.')
    }
    models.delete(cacheKey)
    model = await refresh(model)
  }
}
