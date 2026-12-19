import { usageLimitResetsAt } from '../../../shared/agent-session/failures/agent-session-usage-limit'
import { isReserve } from '../../../shared/settings/reserve-accounts'
import {
  automaticAccountSwitchAfter,
  type AutomaticAccountSwitchProvider as Provider,
  type AutomaticAccountSwitchSettings
} from '../../../shared/settings/host-owned-settings'
import { switchDestinationBlock } from '../../../shared/agent-accounts/switch-destination'
import type { AutomaticAccountSwitchCut, AccountSwitchStatePatch } from './automatic-switch-adapter'
import { STALE_THRESHOLD_MS } from '../../rate-limits/service/service-types'

import {
  regularAccountsSpent,
  afterRecovery,
  matchingStop,
  stopCurrent,
  type Stop,
  generation,
  type ReserveAccount as Account,
  type Evidence
} from '../../../shared/agent-accounts/reserve-evidence'
const none = new Set<string>()

/** Check the entire host roster before filtering paused, incompatible or signed-out destinations. */
export function reserveSelection<T extends Account>(
  provider: Provider,
  settings: AutomaticAccountSwitchSettings,
  roster: readonly T[],
  source: T | undefined,
  trigger: AutomaticAccountSwitchCut | undefined,
  scope: string,
  now: number,
  save: (patch: AccountSwitchStatePatch) => void,
  usage?: (account: T, at: number) => Evidence
): (at: number) => boolean {
  const closed = () => false
  if (
    !settings.reserveAccounts?.[provider]?.length ||
    !roster.some((a) => isReserve(settings, provider, a)) ||
    !source ||
    !trigger ||
    !scope ||
    trigger.sourceProof?.kind === 'unknown' ||
    trigger.sourceProof?.kind === 'legacy' ||
    trigger.sourceProof?.kind === 'system' ||
    (trigger.sourceProof?.kind === 'managed' && trigger.sourceProof.accountId !== source.id) ||
    (trigger.onward ? trigger.onward.cause !== 'quota' : trigger.cut.switchOnly)
  ) {
    return closed
  }
  const floor = automaticAccountSwitchAfter(settings, provider)
  const at = trigger.onward?.signedOutAt ?? trigger.cut.turnEndedAt
  const raw = trigger.onward ? trigger.onward.resetsAt : trigger.cut.resetsAt
  const reset = usageLimitResetsAt(raw, at)
  const until = raw === undefined ? at + STALE_THRESHOLD_MS : reset
  if (
    !Number.isSafeInteger(at) ||
    at <= floor ||
    at > now ||
    at < generation(source) ||
    !until ||
    until <= now
  ) {
    return closed
  }
  const regular = roster.filter(
    (a) => !isReserve(settings, provider, a) && switchDestinationBlock(a, none) !== 'other-runtime'
  )
  if (!regular.length) {
    return closed
  }
  const stops = settings.confirmedAccountStops?.[provider] ?? []
  const previous = matchingStop(stops, source, scope)
  const observation = usage?.(source, now)
  const current = stopCurrent(at, observation, previous)
  const byId = new Map(regular.map((account) => [account.id, account]))
  let next = usage
    ? afterRecovery(stops, (stop) => {
        if (stop.scope !== scope || stop.id === source.id || !('at' in stop)) {
          return
        }
        const account = byId.get(stop.id)
        if (!account || account.createdAt !== stop.createdAt) {
          return
        }
        const reading = usage(account, now)
        return !reading.spent &&
          reading.recovered !== false &&
          reading.updatedAt &&
          reading.updatedAt <= now
          ? reading.updatedAt
          : undefined
      })
    : stops
  const { id, createdAt } = source
  const recoveredAt = observation?.updatedAt
  let entry: Stop | undefined
  if (
    !current &&
    observation?.recovered !== false &&
    recoveredAt !== undefined &&
    recoveredAt > at &&
    recoveredAt <= now &&
    Number.isSafeInteger(recoveredAt) &&
    (!previous || recoveredAt > ('at' in previous ? previous.at : previous.recoveredAt))
  ) {
    entry = { id, createdAt, scope, recoveredAt }
  } else if (
    current &&
    reset &&
    regular.includes(source) &&
    (!previous || ('at' in previous ? at > previous.at : at >= previous.recoveredAt))
  ) {
    entry = { id, createdAt, scope, at, reset }
  }
  if (entry) {
    const kept = next.filter((s) => s !== previous && (!('reset' in s) || s.reset > now))
    next = [...kept.slice(-1023), entry]
  }
  const confirmedAccountStops =
    next === stops
      ? settings.confirmedAccountStops
      : { ...settings.confirmedAccountStops, [provider]: next }
  if (next !== stops) {
    save({ confirmedAccountStops })
  }
  const checked = { ...settings, confirmedAccountStops }
  return (time) =>
    current &&
    time < until &&
    regularAccountsSpent(checked, provider, regular, source, scope, at, time, usage)
}
