import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { CodexManagedAccount } from '../../../../shared/agent-accounts/managed-account-types'
import { createFakeAppServerChild } from '../../../rate-limits/providers/codex/codex-app-server-usage.test-fixture'
import type { runCodexAppServerProbe } from '../../../rate-limits/providers/codex/codex-app-server-spawn'
import type { AuthHost } from '../contract'
import { createAuthMonitor } from './index'

vi.mock('./antigravity', () => ({ checkAntigravity: async () => 'unknown' }))
vi.mock('../../../codex/history/index/codex-state-db-off-main', () => ({
  readCodexStateDbBackfillPendingStateOffMain: async () => 'not-pending'
}))

const refusal =
  'failed to fetch codex rate limits: GET https://chatgpt.com/backend-api/wham/usage failed: 401 Unauthorized'
const replies = new Map<
  string,
  {
    email: string
    error?: string
    accountError?: string
    cached?: boolean
    duringUsage?: () => void
  }
>()
vi.mock('../../../rate-limits/providers/codex/codex-app-server-spawn', () => ({
  runCodexAppServerProbe: async (...[options, run]: Parameters<typeof runCodexAppServerProbe>) => {
    const reply = replies.get(options.codexHomePath ?? '')
    if (!reply) {
      throw new Error('offline')
    }
    const child = createFakeAppServerChild(({ id, method }, emit) => {
      if (method === 'initialize') {
        emit(JSON.stringify({ id, result: {} }))
      } else if (method === 'account/read') {
        const body = reply.accountError
          ? { error: { code: -32603, message: reply.accountError } }
          : { result: { account: { type: 'chatgpt', email: reply.email } } }
        emit(JSON.stringify({ id, ...body }))
      } else if (method === 'account/rateLimits/read') {
        reply.duringUsage?.()
        const body = reply.error
          ? { error: { code: -32603, message: reply.error } }
          : {
              result: {
                cached: reply.cached,
                rateLimits: { planType: 'plus', primary: { usedPercent: 100 } }
              }
            }
        emit(JSON.stringify({ id, ...body }))
      }
    })
    return run({
      child,
      codexCommand: 'codex',
      initTimeoutMs: 1000,
      rpcTimeoutMs: 1000,
      onSpawnError: () => {},
      terminate: async () => {
        child.kill()
      }
    })
  }
}))

const directories: string[] = []
afterEach(async () => {
  replies.clear()
  await Promise.all(directories.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function setup() {
  const stateDir = await mkdtemp(join(tmpdir(), 'orca-auth-monitor-'))
  directories.push(stateDir)
  const accounts: CodexManagedAccount[] = []
  for (const id of ['active', 'inactive', 'guest']) {
    const managedHomePath = join(stateDir, id)
    const email = `${id}@example.invalid`
    await mkdir(managedHomePath)
    const payload = Buffer.from(JSON.stringify({ email, exp: 1 })).toString('base64url')
    await writeFile(
      join(managedHomePath, 'auth.json'),
      JSON.stringify({
        tokens: {
          access_token: 'synthetic-access',
          id_token: `e30.${payload}.sig`,
          account_id: id,
          refresh_token: 'synthetic-refresh'
        }
      })
    )
    accounts.push({
      id,
      managedHomePath,
      email,
      providerAccountId: id,
      createdAt: 1,
      updatedAt: 1,
      lastAuthenticatedAt: 1,
      managedHomeRuntime: id === 'guest' ? 'wsl' : 'host'
    })
    replies.set(managedHomePath, { email, error: refusal })
  }
  const controller = new AbortController()
  const settings = { codexManagedAccounts: accounts, activeCodexManagedAccountId: 'active' }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Only the account catalog and trusted home resolver are needed for these synthetic homes.
  const host = {
    stateDir,
    signal: controller.signal,
    store: { getSettings: () => settings },
    services: {
      codexAccounts: { accountMutationIdle: () => true },
      codexRuntimeHome: {
        resolveCodexManagedAccountHomeForInactiveFetch: async (account: CodexManagedAccount) => ({
          kind: 'ready',
          homePath: account.managedHomePath
        })
      }
    }
  } as unknown as AuthHost
  return { host, accounts, controller, file: join(stateDir, 'monitor', 'incidents.json') }
}

const inactive = { provider: 'codex', accountId: 'inactive' } as const
it('keeps one private incident per host login across concurrent scans, restart and uncertain reads', async () => {
  const { host, accounts, file } = await setup()
  const first = createAuthMonitor(host)
  const [open, second] = await Promise.all([first.scan(), createAuthMonitor(host).scan()])
  expect(open.map((i) => i.accountId).sort()).toEqual(['active', 'inactive'])
  expect(second).toEqual(open)
  const restarted = createAuthMonitor(host)
  const home = accounts[1].managedHomePath
  replies.clear()
  for (const error of [refusal.replace('401', '429'), 'RPC timeout', 'Please sign in again']) {
    replies.set(home, { email: accounts[1].email, error })
    expect(await restarted.verify(inactive)).toBe('unknown')
  }
  replies.set(home, { email: accounts[1].email, cached: true })
  expect(await restarted.verify(inactive)).toBe('unknown')
  replies.set(home, { email: accounts[0].email, error: refusal })
  expect(await restarted.verify(inactive)).toBe('unknown')
  replies.set(home, { email: accounts[0].email })
  expect(await restarted.scan()).toEqual(open)
  replies.set(home, { email: accounts[1].email })
  expect(await restarted.verify(inactive)).toBe('valid')
  accounts.shift()
  expect(await restarted.scan()).toEqual([])
  replies.set(home, { email: accounts[0].email, error: refusal })
  const next = await restarted.scan()
  expect(next).toHaveLength(1)
  const prior = open.find((i) => i.accountId === 'inactive')
  if (!prior) {
    throw new Error('Missing initial incident')
  }
  expect(next[0].incidentId).not.toBe(prior.incidentId)
  expect(await restarted.verify(prior)).toBe('unknown')
  expect(await restarted.verify(next[0])).toBe('rejected')
  const history = await readFile(file, 'utf8')
  expect(history).toContain('"reason":"recovered"')
  expect(history).toContain('"reason":"removed"')
  expect(history).not.toMatch(/synthetic|example|Unauthorized|auth\.json|browser/)
  if (process.platform !== 'win32') {
    expect((await stat(file)).mode & 0o777).toBe(0o600)
  }
})

it('reports a login whose revoked refresh token fails the account read, but not an unclear failure', async () => {
  const { host, accounts } = await setup()
  const monitor = createAuthMonitor(host)
  const { managedHomePath, email } = accounts[1]
  const failure = 'Your access token could not be refreshed'
  replies.set(managedHomePath, {
    email,
    accountError: `${failure}. Please log out and sign in again.`
  })
  expect(await monitor.verify(inactive)).toBe('unknown')
  replies.set(managedHomePath, {
    email,
    accountError: `${failure} because your refresh token was revoked. Please log out and sign in again.`
  })
  expect(await monitor.verify(inactive)).toBe('rejected')
  expect(await monitor.openIncidents()).toMatchObject([inactive])
  replies.set(managedHomePath, { email })
  expect(await monitor.verify(inactive)).toBe('valid')
  expect(await monitor.openIncidents()).toEqual([])
})

it('discards a rejection after a concurrent sign-in or cancellation and never replaces damaged history', async () => {
  const { host, accounts, controller, file } = await setup()
  const monitor = createAuthMonitor(host)
  const current = accounts[1]
  replies.set(current.managedHomePath, {
    email: current.email,
    error: refusal,
    duringUsage: () => {
      accounts[1] = { ...current, lastAuthenticatedAt: 2 }
    }
  })
  expect(await monitor.verify(inactive)).toBe('unknown')
  replies.set(current.managedHomePath, {
    email: current.email,
    error: refusal,
    duringUsage: () => controller.abort()
  })
  expect(await monitor.verify(inactive)).toBe('unknown')
  await mkdir(join(host.stateDir, 'monitor'), { mode: 0o700, recursive: true })
  await writeFile(file, 'damaged', { mode: 0o600 })
  await expect(monitor.scan()).rejects.toThrow('Invalid auth monitor history')
  expect(await readFile(file, 'utf8')).toBe('damaged')
})

it('does not assign a swapped credential or missing file to a registered account', async () => {
  const { host, accounts } = await setup()
  const monitor = createAuthMonitor(host)
  const path = join(accounts[1].managedHomePath, 'auth.json')
  await writeFile(path, await readFile(join(accounts[0].managedHomePath, 'auth.json')))
  expect(await monitor.verify(inactive)).toBe('unknown')
  await rm(path)
  expect(await monitor.verify(inactive)).toBe('unknown')
  expect(await monitor.verify({ provider: 'codex', accountId: 'guest' })).toBe('unknown')
})
