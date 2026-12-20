import { spawnProcess } from '@orca/process-host'
import { deviceCodeProjection, devicePage } from './safari-page'
import type { Account, RecoveryConfig } from './state'

const callbacks = ['http://localhost:1455/auth/callback', 'http://127.0.0.1:1455/auth/callback']
const deviceUrl = 'https://auth.openai.com/codex/device'

const policy = {
  protocolVersion: 2,
  browserStartup: 'reuse-running',
  missingProfileWindow: 'defer',
  multipleProfileWindows: 'verify-account-before-inventory',
  commandTimeoutMs: 30_000,
  uiPollMs: 500,
  usageTimeoutMs: 8_000,
  deviceCodeSignIn: {
    label: 'Enable device code sign-in for Codex, Excel, PowerPoint, and Word',
    uiTimeoutMs: 8_000
  },
  recovery: { url: deviceUrl, callbacks, uiTimeoutMs: 30_000 },
  deviceCodeProjection,
  devicePage
}

export type Prompt = { url: string; userCode?: string }

export function grantCode(flow: Account['flow'], { url, userCode }: Prompt): string {
  if (flow === 'device') {
    if (
      url === deviceUrl &&
      userCode &&
      /^(?:[A-Z0-9]{4}-[A-Z0-9]{5}|[A-Z0-9]{5}-[A-Z0-9]{4})$/.test(userCode)
    ) {
      return userCode
    }
  } else if (!userCode && url.startsWith('https://auth.openai.com/oauth/authorize?')) {
    const { searchParams: params, hash } = new URL(url)
    const unique = (key: string) => params.getAll(key).length === 1 && params.get(key)
    if (
      !hash &&
      callbacks.includes(unique('redirect_uri') || '') &&
      unique('response_type') === 'code' &&
      unique('client_id') &&
      unique('state') &&
      unique('code_challenge') &&
      unique('code_challenge_method') === 'S256'
    ) {
      return url
    }
  }
  throw new Error('Unexpected Codex authorization prompt')
}

export class SafariUnavailable extends Error {}

export type Safari = {
  check: () => Promise<unknown>
  restore: () => Promise<unknown>
  grant: (code: string) => Promise<unknown>
}

export async function withSafari<T>(
  config: RecoveryConfig,
  account: Account,
  signal: AbortSignal,
  task: (browser: Safari) => Promise<T>,
  restoreOnly = false
): Promise<T> {
  signal.throwIfAborted()
  const browserCallback = account.flow === 'oauth' && !restoreOnly
  const child = spawnProcess({
    program: 'macctl',
    args: [
      'run',
      '--project',
      'orca',
      ...(browserCallback ? ['--forward', '127.0.0.1:1455:127.0.0.1:1455'] : []),
      'agentx'
    ],
    stdio: 'pipe'
  })
  child.stderr.on('error', () => {})
  child.stderr.resume()
  let initialized = false
  let id = 0
  let buffer = ''
  let closed = false
  let pending: ReturnType<typeof Promise.withResolvers<unknown>> | undefined
  const disconnected = () => {
    closed = true
    pending?.reject(new SafariUnavailable())
  }
  const done = new Promise<number | null>((resolve) => {
    child.once('close', (code) => {
      disconnected()
      resolve(code)
    })
  })
  child.on('error', disconnected)
  child.stdin.on('error', disconnected)
  child.stdout.on('error', disconnected)
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk: string) => {
    buffer += chunk
    if (buffer.length > 8192) {
      disconnected()
      child.kill()
      return
    }
    if (!buffer.includes('\n')) {
      return
    }
    try {
      const message = JSON.parse(buffer)
      if (message.id !== id || !pending) {
        throw new Error('Unexpected worker message')
      }
      if (message.error) {
        pending.reject(new Error('Safari intervention required'))
      } else {
        pending.resolve(message.result)
      }
    } catch {
      disconnected()
    }
    buffer = ''
  })
  const stop = () => {
    disconnected()
    child.stdin.end()
    child.kill()
  }
  signal.addEventListener('abort', stop, { once: true })
  async function request(action: string, data: Record<string, unknown> = {}) {
    if (closed || pending) {
      throw new SafariUnavailable()
    }
    pending = Promise.withResolvers<unknown>()
    const timeout = setTimeout(stop, action === 'close' ? 5_000 : 75_000)
    try {
      child.stdin.write(`${JSON.stringify({ id: ++id, action, ...data })}\n`)
      return await pending.promise
    } finally {
      clearTimeout(timeout)
      pending = undefined
    }
  }
  async function finish() {
    signal.removeEventListener('abort', stop)
    child.stdin.end()
    const timer = setTimeout(() => child.kill('SIGKILL'), 5_000)
    const code = await done
    clearTimeout(timer)
    if (code !== 0 && !signal.aborted) {
      if (!initialized) {
        throw new SafariUnavailable()
      }
      throw new Error('Safari cleanup failed')
    }
  }
  const email = { expectedEmail: account.email }
  try {
    const ready = await request('init', {
      config: {
        expectedHostname: config.expectedHostname,
        expectedUser: config.expectedUser,
        profile: account.profile,
        browserCallback
      },
      policy
    })
    if (
      !ready ||
      typeof ready !== 'object' ||
      !('protocolVersion' in ready) ||
      ready.protocolVersion !== 2
    ) {
      throw new Error('Unexpected Safari protocol')
    }
    initialized = true
    const opened = await request('open', email)
    if (!opened || typeof opened !== 'object' || !('opened' in opened) || opened.opened !== true) {
      throw new Error('Safari profile unavailable')
    }
    return await task({
      check: () => request('recovery_switch', email),
      restore: () => request('device_code_sign_in', email),
      grant: (code) =>
        request(browserCallback ? 'grant_browser' : 'grant_device', { ...email, code })
    })
  } finally {
    try {
      if (!closed && !pending) {
        await request('close')
      }
    } finally {
      await finish()
    }
  }
}
