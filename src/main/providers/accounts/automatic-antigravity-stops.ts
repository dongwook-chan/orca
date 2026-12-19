import type { AntigravityAccountService } from '../../antigravity/native-account-service'
import type { StoredAntigravityAccount } from '../../antigravity/native-account-store'
import { storedAntigravityReading } from '../../antigravity/native-account-usage-schema'
import { agyGroupSpentUntil, type AgyQuotaGroup } from '../../antigravity/agy-quota-group'
import { STALE_THRESHOLD_MS } from '../../rate-limits/service/service-types'
import type { commitAgySwitchSelection } from './automatic-antigravity-switch-commit'
import * as quotaCuts from './automatic-antigravity-quota-cuts'
import { boundedSwitchAwait } from './automatic-switch-onward'
import { recordHandledSwitchCuts } from './automatic-switch-reason'

export function agyStopEvidence(
  account: StoredAntigravityAccount,
  group: AgyQuotaGroup,
  time: number
) {
  const reading = storedAntigravityReading(account, { runtime: 'host', wslDistro: null })
  return {
    updatedAt: reading?.updatedAt,
    spent: Boolean(
      reading &&
      reading.updatedAt >= account.updatedAt &&
      reading.updatedAt <= time &&
      reading.updatedAt > (account.signedOutAt ?? -Infinity) &&
      agyGroupSpentUntil(reading, group, time, STALE_THRESHOLD_MS) !== undefined
    )
  }
}

const stoppedByService = new WeakMap<AntigravityAccountService, Set<string>>()
export function agyStopped(service: AntigravityAccountService, id: string) {
  return stoppedByService.get(service)?.has(id) === true
}

export async function record(
  ids: string[],
  source: string,
  deadlineAt: number,
  service: AntigravityAccountService,
  deps: Parameters<typeof commitAgySwitchSelection>[0]['deps']
) {
  const updates = quotaCuts.agyWalkBatch(ids, source, true)
  deps.saveState(recordHandledSwitchCuts(deps.settings(), 'antigravity', updates))
  const saved = deps.settings()
  const stopped = stoppedByService.get(service) ?? new Set<string>()
  stoppedByService.set(service, stopped)
  for (const id of ids) {
    stopped.add(id)
    if (stopped.size > 1024) {
      stopped.delete(stopped.values().next().value!)
    }
  }
  await boundedSwitchAwait(deps.flushState(), deadlineAt, deps.now).catch(() => {})
  return saved
}
