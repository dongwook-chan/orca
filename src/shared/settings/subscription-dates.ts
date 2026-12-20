import { z } from 'zod'
import {
  AUTOMATIC_ACCOUNT_SWITCH_PROVIDERS,
  type AutomaticAccountSwitchProvider as Provider
} from '../agent-accounts/automatic-switch-providers'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import type { SavedAccount } from './reserve-accounts'

export function subscriptionEndExclusive(date: string): number | undefined {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000')) {
    return undefined
  }
  const start = Date.parse(`${date}T00:00:00Z`)
  return Number.isFinite(start) && new Date(start).toISOString().slice(0, 10) === date
    ? start + 86_400_000
    : undefined
}

const row = () =>
  z.strictObject({
    id: z
      .string()
      .min(1)
      .max(512)
      .refine((id) => id.trim() === id),
    createdAt: z.number().int().nonnegative(),
    date: z.string().refine((value) => subscriptionEndExclusive(value) !== undefined)
  })
export const SubscriptionDateEditSchema = lazyZodSchema(() => {
  const entry = row()
  return entry.extend({
    provider: z.enum(AUTOMATIC_ACCOUNT_SWITCH_PROVIDERS),
    date: entry.shape.date.nullable()
  })
})
export type SubscriptionDateEdit = z.output<typeof SubscriptionDateEditSchema>
export const SubscriptionDatesSchema = lazyZodSchema(() =>
  z.partialRecord(
    z.enum(AUTOMATIC_ACCOUNT_SWITCH_PROVIDERS),
    z
      .array(row())
      .max(1024)
      .refine((rows) => new Set(rows.map((item) => item.id)).size === rows.length)
  )
)
export type SubscriptionDates = z.output<typeof SubscriptionDatesSchema>

export type SubscriptionDateSettings = {
  accountSubscriptionDates?: SubscriptionDates
  subscriptionDateEdit?: SubscriptionDateEdit
}

export function subscriptionOrder<T extends SavedAccount>(
  dates: SubscriptionDates | undefined,
  provider: Provider,
  ordered: readonly T[],
  now: number
) {
  const rows = new Map(dates?.[provider]?.map((entry) => [entry.id, entry]))
  const deadlines = new Map<string, number>()
  for (const account of ordered) {
    const entry = rows.get(account.id)
    if (entry && entry.createdAt === account.createdAt) {
      const end = subscriptionEndExclusive(entry.date)
      if (end !== undefined && end > now) {
        deadlines.set(account.id, end)
      }
    }
  }
  const ids = [...deadlines].sort((a, b) => a[1] - b[1]).map(([id]) => id)
  return {
    ids,
    validUntil: (id: string) => deadlines.get(id),
    arrange(candidates: T[]) {
      const byId = new Map(candidates.map((a) => [a.id, a]))
      return ids
        .flatMap((id) => byId.get(id) ?? [])
        .concat(candidates.filter((a) => !deadlines.has(a.id)))
    }
  }
}

export function pruneSubscriptionDates(
  store:
    | {
        getSettings(): { accountSubscriptionDates?: SubscriptionDates }
        updateSettings?: (patch: { subscriptionDateEdit: SubscriptionDateEdit }) => unknown
      }
    | undefined,
  provider: Provider,
  live: readonly SavedAccount[]
) {
  for (const entry of store?.getSettings().accountSubscriptionDates?.[provider] ?? []) {
    if (!live.some((a) => a.id === entry.id && a.createdAt === entry.createdAt)) {
      store?.updateSettings?.({ subscriptionDateEdit: { ...entry, provider, date: null } })
    }
  }
}
