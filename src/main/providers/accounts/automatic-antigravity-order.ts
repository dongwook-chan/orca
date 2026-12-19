import { subscriptionOrder } from '../../../shared/settings/subscription-dates'
import { isReserve } from '../../../shared/settings/reserve-accounts'
import type { readAgySwitchBackups } from '../../antigravity/agy-quota-group'
import { STALE_THRESHOLD_MS } from '../../rate-limits/service/service-types'
import { createAgyCandidatePicker } from './automatic-antigravity-quota-cuts'
import type { AccountSwitchSettings } from './automatic-switch-reason'

export function agySwitchOrder(
  settings: AccountSwitchSettings,
  snapshot: NonNullable<ReturnType<typeof readAgySwitchBackups>>,
  now: number,
  stillValid: () => boolean
) {
  const hostTarget = { runtime: 'host' as const, wslDistro: null }
  const order =
    settings.automaticAccountSwitchStrategy === 'subscription-expiry'
      ? subscriptionOrder(settings.accountSubscriptionDates, 'antigravity', snapshot.ordered, now)
      : undefined
  const picker = (reserve: boolean) => {
    const accounts = snapshot.backups
      .map(({ account }) => account)
      .filter((account) => isReserve(settings, 'antigravity', account) === reserve)
    const candidates = reserve || !order ? accounts : order.arrange(accounts)
    return createAgyCandidatePicker(
      candidates.map((account) => ({ account })),
      settings.accountCooldowns?.antigravity,
      hostTarget,
      now,
      STALE_THRESHOLD_MS,
      stillValid
    )
  }
  const regularPicker = picker(false)
  const reservePicker = picker(true)
  return { order, regularPicker, reservePicker }
}
