import { spawnProcess } from '@orca/process-host'
import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { forceTerminateProcessTree } from '@orca/process-host/process-tree-termination'
import type { ChildProcess } from 'node:child_process'
import { RECOVERY_ENV_KEYS } from './codex-login-types'
import { runStagedCodexLogin } from './codex-login-session'

export async function captureRecoveryLogin(
  directory: string,
  flow: 'device' | 'oauth',
  signal: AbortSignal,
  approve: (prompt: { url: string; userCode?: string }) => Promise<boolean>
): Promise<string> {
  signal.throwIfAborted()
  const home = await mkdtemp(join(directory, 'login-'))
  let deviceProcess: ChildProcess | undefined
  let cancel: (() => boolean) | undefined
  const abort = () => {
    cancel?.()
  }
  signal.addEventListener('abort', abort, { once: true })
  let approval: Promise<boolean> | undefined
  const submit = (prompt: { url: string; userCode?: string }) => {
    approval ??= approve(prompt)
      .catch(() => false)
      .then((ok) => {
        if (!ok) {
          abort()
        }
        return ok
      })
  }
  try {
    await writeFile(
      join(home, 'config.toml'),
      'cli_auth_credentials_store = "file"\nfeatures.plugins = false\n',
      { mode: 0o600 }
    )
    signal.throwIfAborted()
    await runStagedCodexLogin(home, {
      privateStaging: true,
      copyLink: flow === 'oauth',
      deviceAuth: flow === 'device' ? { onPrompt: submit } : undefined,
      onAuthUrl: (url) => submit({ url }),
      setCancel: (handler) => {
        cancel = handler
      },
      wslCommand: '',
      spawn: ({ command, args, env, stdio }) => {
        for (const key of RECOVERY_ENV_KEYS) {
          delete env[key]
        }
        deviceProcess = spawnProcess({
          program: command,
          args,
          env,
          stdio,
          cwd: home,
          detached: true
        })
        return deviceProcess
      },
      killProcessTree: async () => {
        if (deviceProcess) {
          await forceTerminateProcessTree(deviceProcess)
        }
      }
    })
    if (!(await approval)) {
      throw new Error('Unconfirmed recovery login')
    }
    signal.throwIfAborted()
    const path = join(home, 'auth.json')
    const stat = await lstat(path)
    if (!stat.isFile() || stat.nlink !== 1) {
      throw new Error('Invalid staged credential')
    }
    return await readFile(path, 'utf8')
  } finally {
    signal.removeEventListener('abort', abort)
    await rm(home, { recursive: true, force: true })
  }
}
