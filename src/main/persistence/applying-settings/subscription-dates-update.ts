import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import {
  SubscriptionDateEditSchema,
  SubscriptionDatesSchema,
  type SubscriptionDates
} from '../../../shared/settings/subscription-dates'
import { switchDestinationBlock } from '../../../shared/agent-accounts/switch-destination'
import { sameAccountLogin } from '../../providers/accounts/automatic-switch-source-recording'

type Roster = Partial<Pick<GlobalSettings, 'claudeManagedAccounts' | 'codexManagedAccounts'>>
const none = new Set<string>()

function prune(dates: SubscriptionDates, roster: Roster, before?: Roster) {
  for (const provider of ['claude', 'codex'] as const) {
    const rows = dates[provider]
    if (!rows) {
      continue
    }
    const key = provider === 'claude' ? 'claudeManagedAccounts' : 'codexManagedAccounts'
    const live = roster[key] ?? []
    const kept = rows.filter(({ id, createdAt }) => {
      const account = live.find((a) => a.id === id)
      return (
        account &&
        account.createdAt === createdAt &&
        !switchDestinationBlock(account, none) &&
        (!before ||
          sameAccountLogin(
            before[key]?.find((a) => a.id === id),
            account
          ))
      )
    })
    if (!kept.length) {
      delete dates[provider]
    } else if (kept.length !== rows.length) {
      dates[provider] = kept
    }
  }
  return dates
}

export function loadSubscriptionDates(settings: Partial<GlobalSettings>) {
  return prune(
    SubscriptionDatesSchema.safeParse(settings.accountSubscriptionDates).data ?? {},
    settings
  )
}

export function applySubscriptionDateEdit(
  current: GlobalSettings,
  updates: Partial<GlobalSettings>
) {
  // A settings snapshot is never a command to replace private dates.
  delete updates.accountSubscriptionDates
  const raw = updates.subscriptionDateEdit
  delete updates.subscriptionDateEdit
  if (!raw && !updates.claudeManagedAccounts && !updates.codexManagedAccounts) {
    return
  }
  const dates = { ...current.accountSubscriptionDates }
  const edit = raw && SubscriptionDateEditSchema.safeParse(raw).data
  const live =
    edit?.provider === 'claude'
      ? current.claudeManagedAccounts
      : edit?.provider === 'codex'
        ? current.codexManagedAccounts
        : undefined
  if (edit && (!live || live.some((a) => a.id === edit.id && a.createdAt === edit.createdAt))) {
    const { provider, id, createdAt, date } = edit
    const rows = dates[provider] ?? []
    const prior = rows.find((a) => a.id === id)
    if (
      date === null
        ? prior?.createdAt === createdAt
        : prior
          ? prior.createdAt <= createdAt
          : rows.length < 1024
    ) {
      const next = rows.filter((a) => a.id !== id)
      if (date !== null) {
        next.push({ id, createdAt, date })
      }
      if (next.length) {
        dates[provider] = next
      } else {
        delete dates[provider]
      }
    }
  }
  prune(dates, { ...current, ...updates }, current)
  if (JSON.stringify(dates) !== JSON.stringify(current.accountSubscriptionDates ?? {})) {
    updates.accountSubscriptionDates = dates
  }
}
