import { usageLimitResetsAt } from '../agent-session/failures/agent-session-usage-limit'
import {
  getObservedAccountUsage,
  indexAccountUsageObservations
} from '../agent-usage/rate-limits/account-usage-observations'
import type {
  ProviderRateLimits,
  RateLimitState
} from '../agent-usage/rate-limits/rate-limit-types'
import { usageSignedOutAt } from '../agent-usage/rate-limits/usage-sign-out'
import type {
  AutomaticAccountSwitchProvider,
  AutomaticAccountSwitchSettings
} from '../settings/host-owned-settings'
import { effectiveProviderCooldowns } from '../settings/account-fallback-cooldowns'
import { isReserve } from '../settings/reserve-accounts'
import { hostCooldownPayer, indexProviderCooldowns } from './account-cooldown-codec'
import type { ClaudeManagedAccount, CodexManagedAccount } from './managed-account-types'
import { deriveAccountQuotaDemand, evaluatePayerDemand } from './next-account-in-order'
import {
  type ReserveAccount,
  generation,
  managedEvidence,
  regularAccountsSpent,
  RESERVE_READING_MAX_AGE
} from './reserve-evidence'
import { switchDestinationBlock } from './switch-destination'

/** The local limit card can offer switching. Only the host can verify the launch and commit it. */
export function previewSwitchExclusions(
  provider: AutomaticAccountSwitchProvider,
  settings: AutomaticAccountSwitchSettings,
  roster: readonly (ClaudeManagedAccount | CodexManagedAccount)[],
  selected: string | null,
  rates: RateLimitState,
  stop: { turnEndedAt?: number; resetsAt?: number } | undefined | null,
  model: string | undefined,
  now = Date.now()
): string[] {
  if (provider === 'opencode' || provider === 'devin') {
    return []
  }
  const agy = rates.antigravityAccounts ?? []
  const active =
    provider === 'antigravity'
      ? (agy.find((a) => a.selected) ?? agy.find((a) => a.active))?.accountId
      : selected
  const demand = deriveAccountQuotaDemand({ provider, model })
  const obs =
    provider === 'antigravity'
      ? undefined
      : indexAccountUsageObservations(
          rates[provider],
          provider === 'claude' ? rates.inactiveClaudeAccounts : rates.inactiveCodexAccounts
        )
  const cd = indexProviderCooldowns(
    provider,
    effectiveProviderCooldowns(settings, provider, obs, now)
  )
  const stamp = (id: string) =>
    settings.reserveAccounts?.[provider]?.find((a) => a.id === id)?.createdAt ?? 0
  const none = new Set<string>()
  const accounts: (ReserveAccount & { reading?: ProviderRateLimits | null })[] =
    provider === 'antigravity'
      ? agy.map((a) => ({
          id: a.accountId,
          createdAt: stamp(a.accountId),
          reading: a.rateLimits,
          signedOutAt: undefined
        }))
      : roster
          .filter((a) => !switchDestinationBlock(a, none))
          .map((a) => ({
            ...a,
            reading:
              obs &&
              getObservedAccountUsage(obs, { accountId: a.id, runtime: 'host', wslDistro: null })
          }))
  const source = accounts.find((a) => a.id === active)
  const regular = accounts.filter((a) => !isReserve(settings, provider, a))
  const at = stop?.turnEndedAt
  const useReserves =
    source &&
    at !== undefined &&
    at >= generation(source) &&
    (stop?.resetsAt === undefined
      ? at + RESERVE_READING_MAX_AGE > now
      : (usageLimitResetsAt(stop.resetsAt, at) ?? 0) > now) &&
    demand.scope !== 'unknown' &&
    regularAccountsSpent(settings, provider, regular, source, demand.scope, at, now, (account) => {
      const reading = account.reading
      if (provider !== 'antigravity') {
        return managedEvidence(provider, demand.scope, account, reading, now)
      }
      const spent =
        !!reading &&
        reading.updatedAt <= now &&
        evaluatePayerDemand(demand, reading, now, {
          staleMs: RESERVE_READING_MAX_AGE,
          retainStale: false
        }).status === 'spent'
      return { spent, updatedAt: reading?.updatedAt }
    })
  return accounts
    .filter((account) => {
      const { id, reading } = account
      if (isReserve(settings, provider, account) !== Boolean(useReserves)) {
        return true
      }
      const out = Math.max(
        account.signedOutAt ?? -Infinity,
        (reading && usageSignedOutAt(reading)) ?? -Infinity
      )
      return (
        out >= generation(account) ||
        evaluatePayerDemand(demand, reading, now, {
          payers: [hostCooldownPayer(provider, id)],
          cd,
          staleMs: RESERVE_READING_MAX_AGE,
          retainStale: provider !== 'antigravity',
          auth: { lastAuthenticatedAt: generation(account) }
        }).status === 'spent'
      )
    })
    .map((a) => a.id)
}
