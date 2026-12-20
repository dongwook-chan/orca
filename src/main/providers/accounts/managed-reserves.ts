import { recoveryTrackerKey } from '../../../shared/settings/account-fallback-cooldowns'
import type { AgentSessionRecord } from '../../../shared/agent-session/lifecycle/agent-session-record'
import type { RateLimitService } from '../../rate-limits/service/rate-limit-service'
import type { AgentSessionAccountHome } from '../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import type { RecoveryTranscriptReader } from './account-recovery-history'

import { managedEvidence, matchingStop } from '../../../shared/agent-accounts/reserve-evidence'
import { deriveAccountQuotaDemand } from '../../../shared/agent-accounts/next-account-in-order'
import { latestAccountReading } from './next-account-resolution'
import { resolveManagedCutSourceKey } from './automatic-switch-source-recording'
import type { AutomaticAccountSwitchCut, AccountSwitchStatePatch } from './automatic-switch-adapter'
import type { AccountSwitchSettings, ManagedAccountLane } from './automatic-switch-reason'
import { reserveSelection } from './reserve-selection'

export type ManagedSwitchDeps = {
  lane: ManagedAccountLane
  settings: () => AccountSwitchSettings
  saveState: (patch: AccountSwitchStatePatch) => void
  rateLimits:
    | (Pick<RateLimitService, 'cachedAccountUsage'> &
        Partial<Pick<RateLimitService, 'cachedUsageRevision' | 'codexExternalUsage'>>)
    | null
  hasRecoveredAfter?: (key: string, since: number) => boolean
  markSignedOut?: (accountId: string, signedOutAt: number) => Promise<void> | void
  launchEnv: () => NodeJS.ProcessEnv
  launchHome: (record: AgentSessionRecord) => Promise<AgentSessionAccountHome | null>
  hostLaunchHome?: () => Promise<AgentSessionAccountHome | null>
  transcript: RecoveryTranscriptReader
  canPrepare: () => boolean
  select: (
    id: string,
    beforeCommit: (stillIdle: () => boolean) => void
  ) => Promise<{ activeAccountId: string | null } | undefined> | undefined
  now: () => number
}

export function managedReserves(
  lane: ManagedAccountLane,
  settings: AccountSwitchSettings,
  trigger: AutomaticAccountSwitchCut,
  covered: boolean,
  observations: Parameters<typeof latestAccountReading>[0],
  rateLimits: ManagedSwitchDeps['rateLimits'],
  now: number,
  save: (patch: AccountSwitchStatePatch) => void,
  recovered?: (key: string, since: number) => boolean
) {
  const { provider } = lane
  const accounts = lane.accounts(settings) ?? []
  const id = lane.hostId(settings)
  if (
    covered ||
    trigger.onward ||
    !id ||
    !settings.reserveAccounts?.[provider]?.length ||
    resolveManagedCutSourceKey(provider, trigger, accounts) !== id
  ) {
    return () => false
  }
  const source = accounts.find((a) => a.id === id)
  const model = trigger.record?.options?.model ?? trigger.subject?.model
  const { scope } = deriveAccountQuotaDemand({ provider, model })
  const allowed = reserveSelection(
    provider,
    settings,
    accounts,
    source,
    trigger,
    scope,
    now,
    save,
    (account, time) => {
      const reading = latestAccountReading(observations, account.id)
      const evidence = managedEvidence(provider, scope, account, reading, time)
      const saved = matchingStop(settings.confirmedAccountStops?.[provider] ?? [], account, scope)
      const since =
        account.id === id ? trigger.cut.turnEndedAt : saved && 'at' in saved ? saved.at : undefined
      const key =
        provider === 'claude'
          ? recoveryTrackerKey(
              provider,
              account.id,
              scope === 'fable' ? 'c.fableWeekly' : 'c.ordinaryWeekly'
            )
          : account.id
      if (
        since !== undefined &&
        recovered?.(key, Math.max(since, evidence.spent ? (reading?.updatedAt ?? 0) : 0))
      ) {
        return {
          spent: false,
          updatedAt:
            evidence.recovered && reading && reading.updatedAt > since
              ? reading.updatedAt
              : Infinity
        }
      }
      return evidence
    }
  )
  return (time: number, commit = false) => {
    if (commit) {
      observations = rateLimits?.cachedAccountUsage(provider, true)
    }
    return allowed(time)
  }
}
