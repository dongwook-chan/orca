import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import {
  createCodexAuthJson,
  createManagedAuth
} from '../../codex-accounts/runtime-home/runtime-home-service-test-harness'
import { withUsageReadingAccount } from '../../rate-limits/providers/usage-reading-account'
import { CodexExternalUsage } from './codex-external-usage'
import {
  trackCodexGeneration,
  idleCodexGenerationRevision
} from '../../text-generation/execution/codex-generation-activity'

const hour = 3_600_000
const first = 1_800_000_000_000
afterEach(() => {
  vi.useRealTimers()
})

it('persists only completed idle spans, counting flat intervals and fencing work between reads', async () => {
  const root = mkdtempSync(join(tmpdir(), 'orca-idle-'))
  const file = join(root, 'usage.json')
  const id = 'synthetic'
  const email = 'sample@example.test'
  const home = createManagedAuth(root, id, createCodexAuthJson(email, id, 'test'))
  const account = {
    id,
    email,
    managedHomePath: home,
    providerAccountId: id,
    workspaceAccountId: id,
    createdAt: 1,
    updatedAt: 1,
    lastAuthenticatedAt: 1
  }
  const settings = {
    codexManagedAccounts: [account],
    activeCodexManagedAccountId: id,
    automaticAccountSwitching: true,
    automaticAccountSwitchStrategy: 'external-usage' as const
  }
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(first - 600_000)
  const open = () => {
    const usage = new CodexExternalUsage(file, settings)
    usage.bindActivity(() => {
      const revision = idleCodexGenerationRevision()
      return revision === undefined ? undefined : String(revision)
    })
    return usage
  }
  let usage = open()
  const read = async (offset: number, usedPercent: number, failed = false) => {
    vi.setSystemTime(first + offset * hour)
    const slot = { accountId: id, runtime: 'host' as const, wslDistro: null }
    const finish = await usage.begin()?.(home, slot)
    await finish?.(
      withUsageReadingAccount(
        {
          provider: 'codex',
          status: failed ? 'error' : 'ok',
          error: failed ? 'failed' : null,
          updatedAt: Date.now(),
          session: null,
          weekly: {
            usedPercent,
            resetsAt: first + 48 * hour,
            windowMinutes: 10080,
            resetDescription: null
          }
        },
        slot
      )
    )
  }
  const score = () => usage.history.ranking(Date.now()).score(id)
  try {
    await read(0, 0)
    await trackCodexGeneration(async () => {})
    await read(1, 15)
    await read(2, 18)
    await read(2.5, 22, true)
    await read(3, 24)
    await read(4.5, 27)
    await read(6, 27)
    await read(7.5, 30)
    expect(score()).toBe(0)
    await read(9, 30)
    expect(score()).toBe(1)
    const prior = usage.history.ranking(Date.now())
    expect(prior.current(first + 171 * hour + 1)).toBe(false)
    usage.stop()
    const saved = readFileSync(file, 'utf8')
    expect(saved).not.toMatch(/synthetic|example|test|auth|token|home/)
    usage = open()
    await usage.history.ready
    await read(10, 40)
    expect(score()).toBe(1)
    usage.stop()
    usage = open()
    usage.configure({ ...settings, codexManagedAccounts: [] })
    usage.configure(settings)
    await usage.history.ready
    expect(score()).toBe(0)
  } finally {
    usage.stop()
    rmSync(root, { recursive: true, force: true })
  }
})
