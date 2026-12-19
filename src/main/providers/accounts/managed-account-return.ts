import {
  hostCooldownPayer,
  cooldownUpdatesFromCut,
  decodeAccountCooldownKey
} from '../../../shared/agent-accounts/account-cooldown-codec'
import type { AutomaticAccountSwitchCut, AccountSwitchStatePatch } from './automatic-switch-adapter'
import type { AccountSwitchSettings, ManagedAccountLane } from './automatic-switch-reason'
import { resolveManagedCutSourceKey } from './automatic-switch-source-recording'
import { isLegacyAgentSessionAccountHome } from '../../../shared/agent-session/lifecycle/accounts/agent-session-account-home'
import {
  normalizeProviderAccountOrder,
  type OrderedAccountProvider
} from '../../../shared/agent-accounts/provider-account-order'
import {
  deriveAccountQuotaDemand,
  evaluatePayerDemand,
  isFableModel
} from '../../../shared/agent-accounts/next-account-in-order'
import {
  automaticAccountSwitchAfter,
  type AccountReturnSource
} from '../../../shared/settings/host-owned-settings'
import { effectiveProviderCooldowns } from '../../../shared/settings/account-fallback-cooldowns'
import type { ProviderRateLimits } from '../../../shared/agent-usage/rate-limits/rate-limit-types'
import { CLAUDE_NON_SUBSCRIPTION_ENV } from '../../claude/structured/lifecycle/claude-structured-acquisition-message'
import { STALE_THRESHOLD_MS } from '../../rate-limits/service/service-types'
import type { HostAutomaticSwitchAdapterDeps } from '../../runtime/agent-session/installation/automatic-switch-host-adapters'
import { accountReturnAfterMove, accountReturnEnabled } from './account-return-state'
import { hasClaudeNonSubscriptionSettingsEnv } from './account-recovery-history'
import { MANAGED_ACCOUNT_LANES } from './automatic-switch-adapter'
import { sameAutomaticSwitchSettings } from './automatic-switch-reason'
import { latestAccountReading, resolveNextHostAccount } from './next-account-resolution'
import { SWITCH_LOCAL_OP_TIMEOUT_MS } from './automatic-switch-onward'

/** A different quota window, a retained failed reading or an elapsed guess proves nothing. */
export function confirmsReturn(
  provider: OrderedAccountProvider,
  source: AccountReturnSource,
  reading: ProviderRateLimits | null,
  model: string | undefined,
  now: number
): boolean {
  if (
    !source.buckets?.length ||
    reading?.provider !== provider ||
    reading.status !== 'ok' ||
    reading.error !== null ||
    reading.usageMetadata?.source === 'live-session' ||
    reading.usageMetadata?.readingAccount?.runtime !== 'host' ||
    reading.usageMetadata.readingAccount.accountId !== source.id ||
    !Number.isFinite(reading.updatedAt) ||
    reading.updatedAt <= source.since ||
    (source.resetAt !== undefined && reading.updatedAt < source.resetAt) ||
    reading.updatedAt > now ||
    now - reading.updatedAt > STALE_THRESHOLD_MS
  ) {
    return false
  }
  const { session, weekly, monthly, fableWeekly } = reading
  const fable = provider === 'claude' && isFableModel(model)
  const windows = [session, weekly, monthly]
  if (fable || source.buckets.includes('c.fableWeekly') || source.buckets.includes('weeklyModel')) {
    if (!fableWeekly) {
      return false
    }
    windows.push(fableWeekly)
  }
  if (
    windows.some(
      (w) =>
        w &&
        (!Number.isFinite(w.usedPercent) ||
          w.usedPercent < 0 ||
          w.usedPercent >= 100 ||
          (w.resetsAt !== null && (!Number.isFinite(w.resetsAt) || w.resetsAt <= now)))
    )
  ) {
    return false
  }
  return source.buckets.every((bucket) => {
    switch (bucket) {
      case 'session':
      case 'c.5h':
        return !!session
      case 'weekly':
      case 'c.7d':
      case 'c.ordinaryWeekly':
        return !!weekly
      case 'weeklyModel':
      case 'c.fableWeekly':
        return !!fableWeekly
      case 'all':
        return !!session && !!weekly
      default:
        return windows.some((w) => w && bucket === `x.w.${w.windowMinutes}`)
    }
  })
}

export async function returnManagedAccount(
  provider: OrderedAccountProvider,
  deps: Pick<
    HostAutomaticSwitchAdapterDeps,
    'settings' | 'usageRateLimits' | 'structuredAgentLaunchEnv' | 'hostLaunchHome' | 'requireStore'
  > & {
    hostAccountSelection: (provider: OrderedAccountProvider) =>
      | {
          accountMutationIdle(): boolean
          selectHostAccountIfIdle(
            id: string,
            guard: (idle: () => boolean) => void,
            newLaunchOnly: boolean
          ): Promise<{ activeAccountId: string | null } | undefined>
        }
      | undefined
  },
  model?: string,
  deadline = Date.now() + SWITCH_LOCAL_OP_TIMEOUT_MS
): Promise<void> {
  const settings = deps.settings()
  const pending = settings.pendingAccountReturns?.[provider]
  const lane = MANAGED_ACCOUNT_LANES[provider]
  const selection = deps.hostAccountSelection(provider)
  const service = deps.usageRateLimits()
  if (
    !accountReturnEnabled(settings) ||
    !pending ||
    lane.hostId(settings) !== pending.activeId ||
    !selection?.accountMutationIdle() ||
    !service
  ) {
    return
  }
  const now = Date.now()
  if (now >= deadline) {
    return
  }
  const ordered = normalizeProviderAccountOrder(
    lane.accounts(settings) ?? [],
    settings.providerAccountOrder?.[provider]
  )
  const index = ordered.findIndex((a) => a.id === pending.activeId)
  const observations = service.cachedAccountUsage(provider, true)
  const revision = service.cachedUsageRevision()
  const cooldowns = effectiveProviderCooldowns(settings, provider, observations, now)
  const floor = automaticAccountSwitchAfter(settings, provider)
  const demand = deriveAccountQuotaDemand({ provider, model })
  const eligible = (id: string, at: number) => {
    const source = pending.sources.find((s) => s.id === id)
    const account = ordered.find((a) => a.id === id)
    const reading = latestAccountReading(observations, id)
    return (
      source &&
      account &&
      source.since > floor &&
      source.since >= account.lastAuthenticatedAt &&
      confirmsReturn(provider, source, reading, model, at) &&
      evaluatePayerDemand(demand, reading, at, {
        auth: account,
        staleMs: STALE_THRESHOLD_MS,
        cd: cooldowns,
        payers: [hostCooldownPayer(provider, id)]
      }).status === 'room'
    )
  }
  const recoveredIds = new Set(
    ordered
      .slice(0, Math.max(0, index))
      .filter((a) => eligible(a.id, now))
      .map((a) => a.id)
  )
  if (!recoveredIds.size) {
    return
  }
  const launchEnv = { ...process.env, ...deps.structuredAgentLaunchEnv(provider, settings) }
  if (
    provider === 'claude' &&
    CLAUDE_NON_SUBSCRIPTION_ENV.some((name) => launchEnv[name]?.trim())
  ) {
    return
  }
  const home = await deps.hostLaunchHome(provider)
  if (
    !home ||
    !isLegacyAgentSessionAccountHome(home) ||
    (provider === 'claude' && (await hasClaudeNonSubscriptionSettingsEnv(home.path)))
  ) {
    return
  }
  const current = () =>
    Date.now() < deadline &&
    deps.hostAccountSelection(provider) !== undefined &&
    deps.usageRateLimits() === service &&
    service.cachedUsageRevision() === revision &&
    sameAutomaticSwitchSettings(provider, settings, deps.settings(), lane)
  if (!current()) {
    return
  }
  const next = await resolveNextHostAccount({
    provider,
    settings,
    launchEnv,
    observations,
    cooldowns,
    now,
    recoveredIds,
    activeAccount: { id: pending.activeId, home: home.path },
    affectedChats: [{ accountHome: home, model }],
    skipHistoryCheck: true
  })
  if (!('candidate' in next) || !current()) {
    return
  }
  const id = next.candidate.id
  const selected = await selection.selectHostAccountIfIdle(
    id,
    (idle) => {
      if (!idle() || !current() || !eligible(id, Date.now())) {
        throw new Error('Account return superseded')
      }
    },
    true
  )
  const latest = deps.settings()
  if (
    selected?.activeAccountId === id &&
    lane.hostId(latest) === id &&
    latest.pendingAccountReturns?.[provider] === pending
  ) {
    deps
      .requireStore()
      .updateSettings?.(accountReturnAfterMove(latest, provider, ordered, pending.activeId, id))
  }
}

export function rememberManagedMove(
  deps: {
    lane: ManagedAccountLane
    settings: () => AccountSwitchSettings
    saveState: (patch: AccountSwitchStatePatch) => void
    now: () => number
  },
  before: AccountSwitchSettings,
  to: string,
  affected: readonly AutomaticAccountSwitchCut[]
) {
  const { lane } = deps
  const { provider } = lane
  const id = lane.hostId(before)
  if (!id || !accountReturnEnabled(before)) {
    return
  }
  const latest = deps.settings()
  if (
    !accountReturnEnabled(latest) ||
    lane.hostId(latest) !== to ||
    automaticAccountSwitchAfter(latest, provider) !==
      automaticAccountSwitchAfter(before, provider) ||
    latest.providerAccountOrder?.[provider] !== before.providerAccountOrder?.[provider] ||
    latest.pendingAccountReturns?.[provider] !== before.pendingAccountReturns?.[provider] ||
    lane.accounts(latest) !== lane.accounts(before)
  ) {
    return
  }
  const accounts = lane.accounts(before) ?? []
  const active = accounts.find((a) => a.id === id)
  const now = deps.now()
  const buckets = new Set<string>()
  let resetAt = 0
  for (const entry of affected) {
    const { cut } = entry
    if (
      !active ||
      active.lastAuthenticatedAt > cut.turnEndedAt ||
      cut.switchOnly ||
      resolveManagedCutSourceKey(provider, entry, accounts) !== id
    ) {
      continue
    }
    const changes = cooldownUpdatesFromCut(provider, { kind: 'managed', id }, cut, now)
    resetAt = Math.max(resetAt, ...Object.values(changes.explicit))
    for (const key of Object.keys({ ...changes.explicit, ...changes.guessed })) {
      const bucket = decodeAccountCooldownKey(provider, key)?.bucket
      if (bucket) {
        buckets.add(bucket === 'all' ? (cut.window ?? 'all') : bucket)
      }
    }
  }
  const ordered = normalizeProviderAccountOrder(accounts, before.providerAccountOrder?.[provider])
  const source = buckets.size
    ? { id, since: now, resetAt: resetAt || undefined, buckets: [...buckets] }
    : undefined
  const patch = accountReturnAfterMove(latest, provider, ordered, id, to, source)
  if (patch.pendingAccountReturns) {
    deps.saveState(patch)
  }
}
