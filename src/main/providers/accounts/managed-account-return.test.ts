import { expect, it } from 'vitest'
import type { ProviderRateLimits } from '../../../shared/agent-usage/rate-limits/rate-limit-types'
import { confirmsReturn } from './managed-account-return'
import { accountReturnAfterMove } from './account-return-state'

it('retains earlier displaced accounts across a chain but stops at the recovered priority', () => {
  const settings = {
    automaticAccountSwitching: true,
    automaticAccountSwitchStrategy: 'fixed' as const,
    automaticAccountReturn: true
  }
  const ordered = [{ id: 'a' }, { id: 'b' }, { id: 'c' }]
  const a = { id: 'a', since: 100, buckets: ['session'] }
  const b = { id: 'b', since: 200, buckets: ['weekly'] }
  const first = accountReturnAfterMove(settings, 'claude', ordered, 'a', 'b', a)
  const second = accountReturnAfterMove({ ...settings, ...first }, 'claude', ordered, 'b', 'c', b)
  expect(second.pendingAccountReturns?.claude).toEqual({ activeId: 'c', sources: [a, b] })
  const partial = accountReturnAfterMove({ ...settings, ...second }, 'claude', ordered, 'c', 'b')
  expect(partial.pendingAccountReturns?.claude).toEqual({ activeId: 'b', sources: [a] })
  expect(
    accountReturnAfterMove({ ...settings, ...partial }, 'claude', ordered, 'b', 'a')
      .pendingAccountReturns
  ).toEqual({})
})

it('requires fresh evidence from the displaced account and the exhausted window', () => {
  const now = 1_800_000_000_000
  const source = { id: 'a', since: now - 7200000, buckets: ['c.fableWeekly'] }
  const weekly = {
    usedPercent: 12,
    windowMinutes: 10080,
    resetsAt: now + 60000,
    resetDescription: null
  }
  const reading: ProviderRateLimits = {
    provider: 'claude',
    status: 'ok',
    updatedAt: now,
    error: null,
    session: null,
    weekly,
    fableWeekly: weekly,
    usageMetadata: { readingAccount: { accountId: 'a', runtime: 'host', wslDistro: null } }
  }
  const confirms = (patch: Partial<ProviderRateLimits>) =>
    confirmsReturn('claude', source, { ...reading, ...patch }, 'claude-fable-5', now)
  expect(confirms({ fableWeekly: null })).toBe(false)
  expect(
    confirms({
      usageMetadata: { readingAccount: { accountId: 'b', runtime: 'host', wslDistro: null } }
    })
  ).toBe(false)
  expect(confirms({ weekly: { ...weekly, usedPercent: 100 } })).toBe(false)
  expect(confirms({ fableWeekly: { ...weekly, resetsAt: now } })).toBe(false)
  expect(confirms({ updatedAt: now - 3600000 })).toBe(false)
  expect(confirms({ updatedAt: now + 1 })).toBe(false)
  expect(confirms({})).toBe(true)
})
