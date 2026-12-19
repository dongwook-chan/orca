import { AUTOMATIC_ACCOUNT_SWITCH_PROVIDERS } from '../../../shared/agent-accounts/automatic-switch-providers'
import { switchDestinationBlock } from '../../../shared/agent-accounts/switch-destination'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import {
  ReserveAccountsSchema,
  type ReserveAccounts
} from '../../../shared/settings/reserve-accounts'
import { sameAccountLogin } from '../../providers/accounts/automatic-switch-source-recording'

type Roster = Partial<Pick<GlobalSettings, 'claudeManagedAccounts' | 'codexManagedAccounts'>>
const none = new Set<string>()

/** Each write describes just the edited rows. Deletions also have to match the saved generation. */
export function mergeReserves(
  current: ReserveAccounts | undefined,
  patch: unknown,
  roster: Roster,
  before?: Roster
) {
  const edits = ReserveAccountsSchema.safeParse(patch).data
  const result: ReserveAccounts = { ...current }
  for (const provider of AUTOMATIC_ACCOUNT_SWITCH_PROVIDERS) {
    const key =
      provider === 'claude'
        ? 'claudeManagedAccounts'
        : provider === 'codex'
          ? 'codexManagedAccounts'
          : undefined
    if (!edits?.[provider] && !current?.[provider]) {
      continue
    }
    const rows = new Map(current?.[provider]?.map((row) => [row.id, row]))
    const live = new Map(key ? roster[key]?.map((a) => [a.id, a] as const) : [])
    for (const row of edits?.[provider] ?? []) {
      if (key && live.get(row.id)?.createdAt !== row.createdAt) {
        continue
      }
      const existing = rows.get(row.id)
      if (row.reserve && (existing ? row.createdAt >= existing.createdAt : rows.size < 1024)) {
        rows.set(row.id, row)
      } else if (!row.reserve && rows.get(row.id)?.createdAt === row.createdAt) {
        rows.delete(row.id)
      }
    }
    if (key) {
      for (const row of rows.values()) {
        const saved = live.get(row.id)
        if (
          !saved ||
          saved.createdAt !== row.createdAt ||
          switchDestinationBlock(saved, none) ||
          (before &&
            !sameAccountLogin(
              before[key]?.find((a) => a.id === row.id),
              saved
            ))
        ) {
          rows.delete(row.id)
        }
      }
    }
    const next = [...rows.values()]
    if (JSON.stringify(next) !== JSON.stringify(current?.[provider] ?? [])) {
      if (next.length) {
        result[provider] = next
      } else {
        delete result[provider]
      }
    }
  }
  return result
}
