import { isSameUsageSlot } from '../agent-usage/rate-limits/account-usage-observations'
import { overageCarriesTurns } from '../agent-usage/rate-limits/rate-limit-spent-windows'
import type { ProviderRateLimits } from '../agent-usage/rate-limits/rate-limit-types'
import { usageLimitResetsAt } from '../agent-session/failures/agent-session-usage-limit'
import {
  automaticAccountSwitchAfter,
  type AutomaticAccountSwitchSettings,
  type AutomaticAccountSwitchProvider
} from '../settings/host-owned-settings'
import type { QuotaStops, SavedAccount } from '../settings/reserve-accounts'

export const RESERVE_READING_MAX_AGE = 30 * 60 * 1000
export type ReserveAccount = SavedAccount & {
  signedOutAt?: number
  lastAuthenticatedAt?: number
  updatedAt?: number
}
export type Evidence = { spent: boolean; updatedAt?: number; recovered?: boolean }
export type Stop = NonNullable<QuotaStops[AutomaticAccountSwitchProvider]>[number]
export const generation = (a: ReserveAccount) =>
  Math.max(a.createdAt, a.lastAuthenticatedAt ?? a.updatedAt ?? 0)

export function managedEvidence(
  provider: 'claude' | 'codex',
  scope: string,
  account: ReserveAccount,
  reading: ProviderRateLimits | null | undefined,
  time: number
) {
  const metadata = reading?.usageMetadata
  const owner = metadata?.readingAccount
  if (!reading) {
    return { spent: false, updatedAt: undefined, recovered: false }
  }
  const windows = [
    reading.session,
    reading.weekly,
    reading.monthly,
    scope === 'fable' ? reading.fableWeekly : null
  ]
  const trusted =
    reading.provider === provider &&
    reading.status === 'ok' &&
    reading.error === null &&
    !metadata?.failureKind &&
    !metadata?.apiKeyBilling &&
    metadata?.source !== 'live-session' &&
    owner?.runtime === 'host' &&
    owner.accountId === account.id &&
    owner.wslDistro === null &&
    (!metadata?.attemptedAccount || isSameUsageSlot(owner, metadata.attemptedAccount)) &&
    metadata?.lastSuccessfulSource !== 'live-session' &&
    !metadata?.authFailureAccount &&
    metadata?.signedOutAt === undefined &&
    !metadata?.unverifiableOwner &&
    !metadata?.unsupportedUsage &&
    Number.isSafeInteger(reading.updatedAt) &&
    (account.signedOutAt ?? -Infinity) < generation(account) &&
    reading.updatedAt >= generation(account) &&
    reading.updatedAt <= time &&
    time - reading.updatedAt <= RESERVE_READING_MAX_AGE
  const spent = Boolean(
    trusted &&
    !overageCarriesTurns(reading.extraUsage) &&
    windows.some(
      (w) =>
        w &&
        !w.estimated &&
        Number.isFinite(w.windowMinutes) &&
        w.windowMinutes > 0 &&
        w.usedPercent === 100 &&
        w.resetsAt !== null &&
        Number.isSafeInteger(w.resetsAt) &&
        w.resetsAt > time &&
        w.resetsAt <= time + (w.windowMinutes + 1) * 60_000
    )
  )
  const recovered = Boolean(
    trusted &&
    (overageCarriesTurns(reading.extraUsage) ||
      (windows.some((w) => w && !w.estimated && w.usedPercent >= 0 && w.usedPercent < 100) &&
        windows.every((w) => !w || w.usedPercent < 100) &&
        (scope !== 'fable' || (reading.fableWeekly && !reading.fableWeekly.estimated))))
  )
  return { spent, updatedAt: reading.updatedAt, recovered }
}

export function afterRecovery(stops: Stop[], read: (stop: Stop) => number | undefined) {
  let changed = false
  const next = stops.map((stop) => {
    const recoveredAt = read(stop)
    if (
      recoveredAt === undefined ||
      !Number.isSafeInteger(recoveredAt) ||
      recoveredAt <= ('at' in stop ? stop.at : stop.recoveredAt)
    ) {
      return stop
    }
    changed = true
    const { id, createdAt, scope } = stop
    return { id, createdAt, scope, recoveredAt }
  })
  return changed ? next : stops
}

export function matchingStop(stops: readonly Stop[], account: ReserveAccount, scope: string) {
  return stops.find(
    (s) => s.id === account.id && s.createdAt === account.createdAt && s.scope === scope
  )
}

export function stopCurrent(at: number, reading: Evidence | undefined, stop?: Stop) {
  const recovered = stop && 'recoveredAt' in stop ? stop.recoveredAt : 0
  return (
    (reading?.spent && (reading.updatedAt ?? at) >= recovered) ||
    (at >= recovered && at >= (reading?.updatedAt ?? 0))
  )
}

export function regularAccountsSpent<T extends ReserveAccount>(
  settings: AutomaticAccountSwitchSettings,
  provider: AutomaticAccountSwitchProvider,
  regular: readonly T[],
  source: T,
  scope: string,
  at: number,
  time: number,
  usage?: (account: T, time: number) => Evidence
) {
  const floor = automaticAccountSwitchAfter(settings, provider)
  const stops = settings.confirmedAccountStops?.[provider] ?? []
  return (
    regular.length > 0 &&
    at > floor &&
    at <= time &&
    at >= generation(source) &&
    stopCurrent(at, usage?.(source, time), matchingStop(stops, source, scope)) &&
    regular.every((account) => {
      if (account.id === source.id) {
        return true
      }
      const reading = usage?.(account, time)
      const stop = matchingStop(stops, account, scope)
      if (reading?.spent) {
        return !stop || !('recoveredAt' in stop) || (reading.updatedAt ?? 0) >= stop.recoveredAt
      }
      return (
        !!stop &&
        'at' in stop &&
        stop.at > floor &&
        stop.at >= generation(account) &&
        stop.at <= time &&
        stop.reset > time &&
        usageLimitResetsAt(stop.reset, stop.at) !== undefined &&
        stopCurrent(stop.at, reading)
      )
    })
  )
}
