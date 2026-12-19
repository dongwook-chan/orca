import { applySubscriptionDateEdit } from './subscription-dates-update'
import { mergeReserves } from './reserve-accounts-update'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import {
  AUTOMATIC_ACCOUNT_SWITCH_PROVIDERS,
  dismissAutomaticAccountSwitchCuts,
  readHostOwnedSetting
} from '../../../shared/settings/host-owned-settings'
import {
  pruneProviderCooldownMarks,
  sameAccountLogin
} from '../../providers/accounts/automatic-switch-source-recording'
import {
  normalizePausedAccounts,
  samePausedAccountIds,
  type PausedAccounts
} from '../../../shared/settings/paused-accounts'

const MANAGED_ROSTER_KEYS = {
  claude: 'claudeManagedAccounts',
  codex: 'codexManagedAccounts'
} as const

export function applyAutomaticAccountSwitchSettingsUpdate(
  current: GlobalSettings,
  requested: Partial<GlobalSettings> & { experimentalAccountSwitching?: boolean },
  updates: Partial<GlobalSettings>
): void {
  applySubscriptionDateEdit(current, updates)
  delete updates.automaticAccountSwitchHistory
  if (
    'automaticAccountSwitchStrategy' in updates &&
    readHostOwnedSetting(updates, 'automaticAccountSwitchStrategy') === undefined
  ) {
    delete updates.automaticAccountSwitchStrategy
  }
  if ('automaticAccountReturn' in updates && typeof updates.automaticAccountReturn !== 'boolean') {
    delete updates.automaticAccountReturn
  }
  for (const key of ['automaticAccountFiveHourPercent', 'automaticAccountWeeklyPercent'] as const) {
    if (key in updates && readHostOwnedSetting(updates, key) === undefined) {
      delete updates[key]
    }
  }
  if (
    'reserveAccounts' in updates ||
    updates.claudeManagedAccounts ||
    updates.codexManagedAccounts
  ) {
    const next = mergeReserves(
      current.reserveAccounts,
      updates.reserveAccounts,
      { ...current, ...updates },
      current
    )
    if (AUTOMATIC_ACCOUNT_SWITCH_PROVIDERS.some((p) => next[p] !== current.reserveAccounts?.[p])) {
      updates.reserveAccounts = next
    } else {
      delete updates.reserveAccounts
    }
  }
  if (current.confirmedAccountStops && !('confirmedAccountStops' in updates)) {
    for (const provider of AUTOMATIC_ACCOUNT_SWITCH_PROVIDERS) {
      const key =
        provider === 'claude' || provider === 'codex' ? MANAGED_ROSTER_KEYS[provider] : undefined
      const roster = key && updates[key]
      const stops = current.confirmedAccountStops[provider]
      if (!stops) {
        continue
      }
      const changed =
        updates.reserveAccounts &&
        updates.reserveAccounts[provider] !== current.reserveAccounts?.[provider]
      const kept = changed
        ? []
        : roster && key
          ? stops.filter((stop) => {
              const account = roster.find((a) => a.id === stop.id)
              return (
                account?.createdAt === stop.createdAt &&
                sameAccountLogin(
                  current[key]?.find((a) => a.id === stop.id),
                  account
                )
              )
            })
          : stops
      if (kept.length !== stops.length) {
        updates.confirmedAccountStops ??= { ...current.confirmedAccountStops }
        updates.confirmedAccountStops[provider] = kept
      }
    }
  }
  const pending = current.pendingAccountReturns
  if (pending && !('pendingAccountReturns' in updates)) {
    const disabled =
      requested.experimentalAccountSwitching === false ||
      updates.automaticAccountSwitching === false ||
      updates.automaticAccountReturn === false ||
      (updates.automaticAccountSwitchStrategy !== undefined &&
        updates.automaticAccountSwitchStrategy !== 'fixed')
    for (const provider of AUTOMATIC_ACCOUNT_SWITCH_PROVIDERS) {
      const entry = pending[provider]
      if (!entry) {
        continue
      }
      const floor = updates.automaticAccountSwitchFloors?.[provider]
      const managed = provider === 'claude' || provider === 'codex' ? provider : undefined
      const reordered =
        managed &&
        updates.providerAccountOrder &&
        updates.providerAccountOrder[managed] !== current.providerAccountOrder?.[managed]
      const roster = managed && updates[MANAGED_ROSTER_KEYS[managed]]
      const replaced =
        roster &&
        [entry.activeId, ...entry.sources.map((s) => s.id)].some(
          (id) =>
            !sameAccountLogin(
              current[MANAGED_ROSTER_KEYS[managed]].find((a) => a.id === id),
              roster.find((a) => a.id === id)
            )
        )
      if (
        disabled ||
        (updates.reserveAccounts &&
          updates.reserveAccounts[provider] !== current.reserveAccounts?.[provider]) ||
        reordered ||
        replaced ||
        (floor !== undefined && floor !== current.automaticAccountSwitchFloors?.[provider])
      ) {
        updates.pendingAccountReturns ??= { ...pending }
        delete updates.pendingAccountReturns[provider]
      } else if (
        managed &&
        entry.sources.some((source) => source.proactive) &&
        (('automaticAccountFiveHourPercent' in updates &&
          updates.automaticAccountFiveHourPercent !== current.automaticAccountFiveHourPercent) ||
          ('automaticAccountWeeklyPercent' in updates &&
            updates.automaticAccountWeeklyPercent !== current.automaticAccountWeeklyPercent))
      ) {
        const sources = entry.sources.filter((source) => !source.proactive)
        updates.pendingAccountReturns ??= { ...pending }
        if (sources.length) {
          updates.pendingAccountReturns[provider] = { ...entry, sources }
        } else {
          delete updates.pendingAccountReturns[provider]
        }
      }
    }
  }
  const hasPausedWrite = 'pausedAccounts' in updates
  const hasRosterWrite =
    updates.claudeManagedAccounts !== undefined || updates.codexManagedAccounts !== undefined
  if (hasPausedWrite || hasRosterWrite) {
    const requestedPaused =
      hasPausedWrite && updates.pausedAccounts && typeof updates.pausedAccounts === 'object'
        ? updates.pausedAccounts
        : undefined
    const next: PausedAccounts = { ...current.pausedAccounts }
    let changed = false
    for (const provider of AUTOMATIC_ACCOUNT_SWITCH_PROVIDERS) {
      let ids: string[] | undefined = next[provider]
      let touched = false
      if (requestedPaused && provider in requestedPaused) {
        ids = normalizePausedAccounts({ [provider]: requestedPaused[provider] })[provider]
        touched = true
      }
      if (provider === 'claude' || provider === 'codex') {
        const nextAccounts = updates[MANAGED_ROSTER_KEYS[provider]]
        if (nextAccounts) {
          const liveById = new Map(nextAccounts.map((a) => [a.id, a] as const))
          const prev = current[MANAGED_ROSTER_KEYS[provider]] ?? []
          const removedIds = new Set(
            prev.filter((a) => !sameAccountLogin(a, liveById.get(a.id))).map((a) => a.id)
          )
          const prunedCooldowns = pruneProviderCooldownMarks(
            (updates.accountCooldowns ?? current.accountCooldowns)?.[provider],
            provider,
            removedIds
          )
          if (prunedCooldowns) {
            updates.accountCooldowns = {
              ...(updates.accountCooldowns ?? current.accountCooldowns),
              [provider]: prunedCooldowns
            }
          }
          const prunedFallbacks = pruneProviderCooldownMarks(
            (updates.accountFallbackCooldowns ?? current.accountFallbackCooldowns)?.[provider],
            provider,
            removedIds
          )
          if (prunedFallbacks) {
            updates.accountFallbackCooldowns = {
              ...(updates.accountFallbackCooldowns ?? current.accountFallbackCooldowns),
              [provider]: prunedFallbacks
            }
          }
          if (ids?.length) {
            const filtered = ids.filter((id) => liveById.has(id))
            if (filtered.length !== ids.length) {
              ids = filtered.length > 0 ? filtered : undefined
              touched = true
            }
          }
        }
      }
      if (touched && !samePausedAccountIds(current.pausedAccounts?.[provider], ids)) {
        if (ids) {
          next[provider] = ids
        } else {
          delete next[provider]
        }
        changed = true
      }
    }
    if (changed) {
      updates.pausedAccounts = next
    } else if (hasPausedWrite) {
      delete updates.pausedAccounts
    }
  }
  const legacyOptOut = requested.experimentalAccountSwitching === false
  if (requested.automaticAccountSwitching === undefined && !legacyOptOut) {
    return
  }
  const enabled = !legacyOptOut && requested.automaticAccountSwitching === true
  updates.automaticAccountSwitching = enabled
  if (current.automaticAccountSwitching === true && !enabled) {
    Object.assign(
      updates,
      dismissAutomaticAccountSwitchCuts(current, AUTOMATIC_ACCOUNT_SWITCH_PROVIDERS)
    )
  }
}
