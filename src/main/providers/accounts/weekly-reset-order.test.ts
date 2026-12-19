import { expect, it } from 'vitest'
import type { ProviderRateLimits } from '../../../shared/agent-usage/rate-limits/rate-limit-types'
import { weeklyResetOrder } from './weekly-reset-order'

it('uses saved order for tied weeks, withholds tight accounts even on fallback and expires at the first reset', () => {
  const now = 1_800_000_000_000
  const ordered = ['a', 'b', 'c', 'd', 'e'].map((id) => ({
    id,
    email: `${id}@example.test`,
    managedHomePath: id,
    lastAuthenticatedAt: 1,
    updatedAt: 1,
    createdAt: 1
  }))
  const reading = (id: string): ProviderRateLimits => ({
    provider: 'codex',
    status: 'ok',
    error: null,
    updatedAt: now,
    usageMetadata: { readingAccount: { accountId: id, runtime: 'host', wslDistro: null } },
    session: {
      usedPercent: id === 'd' ? 95.01 : 95,
      windowMinutes: 300,
      resetsAt: now + 1000,
      resetDescription: null
    },
    weekly:
      id === 'd' || id === 'e'
        ? null
        : {
            usedPercent: id === 'a' ? 95 : 10,
            windowMinutes: 10080,
            resetsAt: now + (id === 'c' ? 2000 : 3000),
            resetDescription: null
          },
    rateLimitResetCredits: { availableCount: 1, nextExpiresAt: now + 5 }
  })
  const order = weeklyResetOrder({}, 'codex', ordered, reading, false, now)
  expect(order.ids).toEqual(['c', 'a', 'b'])
  expect(order.validUntil('a')).toBe(now + 1000)
  expect(order.arrange(ordered.toReversed()).map((a) => a.id)).toEqual(['c', 'a', 'b', 'e'])
  const stricter = weeklyResetOrder(
    { automaticAccountWeeklyPercent: 95 },
    'codex',
    ordered,
    reading,
    false,
    now
  )
  expect(stricter.ids).toEqual(['c', 'b'])
})
