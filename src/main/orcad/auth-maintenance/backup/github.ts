import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { runProcess } from '@orca/process-host'
import { z } from 'zod'
import { checkCiphertext } from './age'
import { requireSafe } from './files'
import { maxBytes, sha256 } from './format'

const filename = 'orca-authentication.age'
export type GitHub = (endpoint: string, signal: AbortSignal, body?: string) => Promise<unknown>

export const github: GitHub = async (endpoint, signal, body) => {
  const result = await runProcess({
    program: '/usr/bin/gh',
    args: [
      'api',
      '--hostname',
      'github.com',
      endpoint,
      ...(body ? ['--method', 'PUT', '--input', '-'] : [])
    ],
    cwd: '/',
    env: {
      HOME: homedir(),
      PATH: '/usr/bin:/bin',
      GH_PROMPT_DISABLED: '1',
      GH_NO_UPDATE_NOTIFIER: '1'
    },
    input: body,
    signal,
    timeoutMs: 15000,
    maxOutputBytes: maxBytes * 2,
    killOnOutputLimit: true
  })
  signal.throwIfAborted()
  requireSafe(result.code === 0 && !result.timedOut && !result.outputTruncated)
  return JSON.parse(result.stdout)
}

export function repository(repo: string, signal: AbortSignal, request: GitHub) {
  const base = `repos/${repo}`
  const path = `${base}/contents/${filename}`
  const sha = z.string().regex(/^[0-9a-f]{40}$/)
  async function privateBranch() {
    const meta = z
      .object({
        full_name: z.literal(repo),
        private: z.literal(true),
        visibility: z.literal('private'),
        fork: z.literal(false),
        default_branch: z.string().min(1)
      })
      .parse(await request(base, signal))
    return meta.default_branch
  }

  async function read(ref: string) {
    const file = z
      .object({
        type: z.literal('file'),
        path: z.literal(filename),
        encoding: z.literal('base64'),
        sha,
        content: z.string(),
        size: z.number().int().positive().max(maxBytes)
      })
      .parse(await request(`${path}?ref=${encodeURIComponent(ref)}`, signal))
    const bytes = Buffer.from(file.content, 'base64')
    checkCiphertext(bytes)
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
    requireSafe(
      blob === file.sha &&
        file.size === bytes.length &&
        bytes.toString('base64') === file.content.replace(/[\r\n]/g, '')
    )
    return { sha: blob, hash: sha256(bytes) }
  }

  return {
    async inspect() {
      const branch = await privateBranch()
      const entries = z
        .array(
          z.object({
            type: z.literal('file'),
            name: z.enum([filename, 'README.md', 'LICENSE', '.gitignore']),
            sha
          })
        )
        .max(4)
        .parse(await request(`${base}/contents?ref=${encodeURIComponent(branch)}`, signal))
      const existing = entries.find((entry) => entry.name === filename)
      const current = existing ? await read(branch) : null
      requireSafe(current?.sha === existing?.sha)
      return { branch, current }
    },
    async publish(bytes: Buffer, branch: string, previous: string | undefined) {
      requireSafe((await privateBranch()) === branch)
      signal.throwIfAborted()
      const put = z.object({ commit: z.object({ sha }) }).parse(
        await request(
          path,
          signal,
          JSON.stringify({
            branch,
            message: 'Update encrypted Orca login backup',
            content: bytes.toString('base64'),
            sha: previous
          })
        )
      )
      const hash = sha256(bytes)
      requireSafe((await read(put.commit.sha)).hash === hash && (await read(branch)).hash === hash)
    }
  }
}
