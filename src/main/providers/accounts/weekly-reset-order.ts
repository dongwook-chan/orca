import { subscriptionOrder } from '../../../shared/settings/subscription-dates'
import type {
  ClaudeManagedAccount,
  CodexManagedAccount
} from '../../../shared/agent-accounts/managed-account-types'
import {
  normalizeProviderAccountOrder,
  type OrderedAccountProvider
} from '../../../shared/agent-accounts/provider-account-order'
import type { AutomaticAccountSwitchSettings } from '../../../shared/settings/host-owned-settings'
import type { ProviderRateLimits } from '../../../shared/agent-usage/rate-limits/rate-limit-types'
import { STALE_THRESHOLD_MS } from '../../rate-limits/service/service-types'
import type { AutomaticAccountSwitchCut } from './automatic-switch-adapter'
import type { AccountSwitchSettings } from './automatic-switch-reason'
import { managedReserves, type ManagedSwitchDeps } from './managed-reserves'
import { isFableModel, latestAccountReading } from './next-account-resolution'
import { knownWindow, trustedLaunchReading } from './managed-launch-usage'

type Account = ClaudeManagedAccount | CodexManagedAccount
const MIN_REMAINING_PERCENT = 5

/** The shared week determines order. A model's own week can only restrict admission. */
export function weeklyResetOrder(
  settings: AutomaticAccountSwitchSettings,
  provider: OrderedAccountProvider,
  ordered: readonly Account[],
  readingFor: (id: string) => ProviderRateLimits | null,
  fable: boolean,
  now: number,
  score?: (id: string) => number
) {
  const ranked = new Map<string, { reset: number; validUntil: number }>()
  const unranked = new Set<string>()
  for (const account of ordered) {
    const reading = readingFor(account.id)
    if (!trustedLaunchReading(provider, account, reading, now)) {
      unranked.add(account.id)
      continue
    }
    const { session, weekly, fableWeekly, updatedAt } = reading
    const windows = [
      [session, 300, settings.automaticAccountFiveHourPercent],
      [weekly, 10080, settings.automaticAccountWeeklyPercent],
      ...(fable ? [[fableWeekly, 10080, settings.automaticAccountWeeklyPercent] as const] : [])
    ] as const
    let validUntil = updatedAt + STALE_THRESHOLD_MS + 1
    let complete = true
    let blocked = false
    for (const [window, minutes, threshold] of windows) {
      if (!knownWindow(window, minutes, now, updatedAt) || window.resetsAt === null) {
        complete = false
        continue
      }
      if (
        window.usedPercent > 100 - MIN_REMAINING_PERCENT ||
        window.usedPercent >= (threshold ?? Infinity)
      ) {
        blocked = true
        break
      }
      validUntil = Math.min(validUntil, window.resetsAt)
    }
    // A known tight window still vetoes the fallback when the other window is missing.
    if (!blocked) {
      if (complete && weekly?.resetsAt) {
        ranked.set(account.id, { reset: weekly.resetsAt, validUntil })
      } else {
        unranked.add(account.id)
      }
    }
  }
  // Stable sort preserves the saved order even when rotation would wrap across a tie.
  const ids = [...ranked]
    .sort((a, b) => (score ? score(b[0]) - score(a[0]) : 0) || a[1].reset - b[1].reset)
    .map(([id]) => id)
  return {
    ids,
    arrange(candidates: Account[]) {
      const byId = new Map(candidates.map((a) => [a.id, a]))
      const preferred = ids.flatMap((id) => byId.get(id) ?? [])
      return preferred.concat(candidates.filter((a) => unranked.has(a.id)))
    },
    validUntil: (id: string) => ranked.get(id)?.validUntil
  }
}

function subscriptionLimitOrder(
  settings: AutomaticAccountSwitchSettings,
  provider: OrderedAccountProvider,
  ordered: readonly Account[],
  readingFor: (id: string) => ProviderRateLimits | null,
  fable: boolean,
  now: number
) {
  const order = subscriptionOrder(settings.accountSubscriptionDates, provider, ordered, now)
  const five = settings.automaticAccountFiveHourPercent
  const week = settings.automaticAccountWeeklyPercent
  if (five == null && week == null) {
    return order.ids.length ? order : undefined
  }
  return {
    ...order,
    arrange(candidates: Account[]) {
      return order.arrange(candidates).filter((account) => {
        const reading = readingFor(account.id)
        if (!trustedLaunchReading(provider, account, reading, now)) {
          return true
        }
        const { session, weekly, fableWeekly, updatedAt } = reading
        return (
          !(
            five != null &&
            knownWindow(session, 300, now, updatedAt) &&
            session.usedPercent >= five
          ) &&
          !(
            week != null &&
            knownWindow(weekly, 10080, now, updatedAt) &&
            weekly.usedPercent >= week
          ) &&
          !(
            fable &&
            week != null &&
            knownWindow(fableWeekly, 10080, now, updatedAt) &&
            fableWeekly.usedPercent >= week
          )
        )
      })
    }
  }
}

export function managedLimitOrder(
  deps: ManagedSwitchDeps,
  initial: AccountSwitchSettings,
  affected: readonly AutomaticAccountSwitchCut[],
  covered: boolean,
  now: number
) {
  const { rateLimits, lane } = deps
  const { provider } = lane
  const observations = rateLimits?.cachedAccountUsage(provider, true)
  const revision = rateLimits?.cachedUsageRevision?.()
  let settings = initial
  const allowed = managedReserves(
    lane,
    settings,
    affected[0],
    covered,
    observations,
    rateLimits,
    now,
    (patch) => {
      deps.saveState(patch)
      settings = deps.settings()
    },
    deps.hasRecoveredAfter
  )
  const useReserves = allowed(now)
  const external =
    !useReserves &&
    provider === 'codex' &&
    settings.automaticAccountSwitchStrategy === 'external-usage'
  const ranking = external ? rateLimits?.codexExternalUsage?.history.ranking(now) : undefined
  const weekly =
    external || (!useReserves && settings.automaticAccountSwitchStrategy === 'weekly-reset')
  const expiry = !useReserves && settings.automaticAccountSwitchStrategy === 'subscription-expiry'
  const readings = weekly || expiry ? rateLimits?.cachedAccountUsage(provider) : undefined
  const ordered =
    weekly || expiry
      ? normalizeProviderAccountOrder(
          lane.accounts(settings) ?? [],
          settings.providerAccountOrder?.[provider]
        )
      : []
  const fable =
    (weekly || expiry) &&
    provider === 'claude' &&
    affected.some((cut) => isFableModel(cut.record?.options?.model ?? cut.subject?.model))
  const readingFor = (id: string) => latestAccountReading(readings, id)
  const priorityOrder = expiry
    ? subscriptionLimitOrder(settings, provider, ordered, readingFor, fable, now)
    : readings?.size
      ? weeklyResetOrder(settings, provider, ordered, readingFor, fable, now, ranking?.score)
      : undefined
  return {
    settings,
    candidates: { observations, useReserves, priorityOrder },
    current(id: string) {
      if (!weekly && !expiry && !useReserves) {
        return true
      }
      if (rateLimits?.cachedUsageRevision?.() !== revision) {
        return false
      }
      const at = deps.now()
      if (ranking && !ranking.current(at)) {
        return false
      }
      return useReserves ? allowed(at, true) : at < (priorityOrder?.validUntil(id) ?? Infinity)
    }
  }
}
