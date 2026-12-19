import { AUTOMATIC_ACCOUNT_SWITCH_PROVIDERS } from '../agent-accounts/automatic-switch-providers'
import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import type { AutomaticAccountSwitchProvider as Provider } from '../agent-accounts/automatic-switch-providers'

export type SavedAccount = { id: string; createdAt: number }
export type ReserveAccounts = Partial<Record<Provider, (SavedAccount & { reserve: boolean })[]>>

const account = () =>
  z.strictObject({
    id: z
      .string()
      .min(1)
      .max(512)
      .refine((id) => id.trim() === id),
    createdAt: z.number().int().nonnegative()
  })

export const ReserveAccountsSchema = lazyZodSchema(() =>
  z.partialRecord(
    z.enum(AUTOMATIC_ACCOUNT_SWITCH_PROVIDERS),
    z
      .array(account().extend({ reserve: z.boolean() }))
      .max(1024)
      .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length)
  )
)

export function isReserve(
  settings: { reserveAccounts?: ReserveAccounts },
  provider: Provider,
  saved: SavedAccount
) {
  return (
    settings.reserveAccounts?.[provider]?.some(
      (row) => row.id === saved.id && row.createdAt === saved.createdAt && row.reserve === true
    ) === true
  )
}

export function pruneReserves(
  store:
    | {
        getSettings(): { reserveAccounts?: ReserveAccounts }
        updateSettings?: (updates: { reserveAccounts: ReserveAccounts }) => unknown
      }
    | undefined,
  provider: Provider,
  live: readonly SavedAccount[]
) {
  const removed = store
    ?.getSettings()
    .reserveAccounts?.[provider]?.filter(
      (row) => !live.some((a) => a.id === row.id && a.createdAt === row.createdAt)
    )
  if (removed?.length) {
    store?.updateSettings?.({
      reserveAccounts: { [provider]: removed.map((row) => ({ ...row, reserve: false })) }
    })
  }
}

export const QuotaStopsSchema = lazyZodSchema(() => {
  const scoped = account().extend({ scope: z.string().min(1).max(512) })
  const timestamp = z.number().int().positive()
  // Keep only the recovery time when a later reading disproves a stop, even across restart.
  return z.partialRecord(
    z.enum(AUTOMATIC_ACCOUNT_SWITCH_PROVIDERS),
    z
      .array(
        z.union([
          scoped.extend({ at: timestamp, reset: timestamp }),
          scoped.extend({ recoveredAt: timestamp })
        ])
      )
      .max(1024)
  )
})
export type QuotaStops = z.output<typeof QuotaStopsSchema>

export function regularFirst<T extends SavedAccount>(
  settings: { reserveAccounts?: ReserveAccounts },
  provider: Provider,
  ordered: readonly T[]
) {
  if (!settings.reserveAccounts?.[provider]?.length) {
    return ordered
  }
  return ordered
    .filter((a) => !isReserve(settings, provider, a))
    .concat(ordered.filter((a) => isReserve(settings, provider, a)))
}
