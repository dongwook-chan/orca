import { subscriptionOrder } from '../../../shared/settings/subscription-dates'
import { weeklyResetOrder } from './weekly-reset-order'
import { readPausedAccountIds } from '../../../shared/settings/paused-accounts'
import { regularFirst, isReserve } from '../../../shared/settings/reserve-accounts'
import { hostCooldownPayer } from '../../../shared/agent-accounts/account-cooldown-codec'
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
  usageSelectionEnabled,
  finiteTimestamp,
  type AccountReturnSource
} from '../../../shared/settings/host-owned-settings'
import { effectiveProviderCooldowns } from '../../../shared/settings/account-fallback-cooldowns'
import { CLAUDE_NON_SUBSCRIPTION_ENV } from '../../claude/structured/lifecycle/claude-structured-acquisition-message'
import { STALE_THRESHOLD_MS } from '../../rate-limits/service/service-types'
import type { HostAutomaticSwitchAdapterDeps } from '../../runtime/agent-session/installation/automatic-switch-host-adapters'
import { accountReturnAfterMove, accountReturnEnabled } from './account-return-state'
import { hasClaudeNonSubscriptionSettingsEnv } from './account-recovery-history'
import { MANAGED_ACCOUNT_LANES } from './automatic-switch-adapter'
import { sameAutomaticSwitchSettings } from './automatic-switch-reason'
import { latestAccountReading, resolveNextHostAccount } from './next-account-resolution'
import { confirmsReturn, launchUsage, matchesLaunchLogin } from './managed-launch-usage'
import { SWITCH_LOCAL_OP_TIMEOUT_MS } from './automatic-switch-onward'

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
  deadline = Date.now() + SWITCH_LOCAL_OP_TIMEOUT_MS,
  compatible = () => true
): Promise<void> {
  const settings = deps.settings()
  const external =
    provider === 'codex' && settings.automaticAccountSwitchStrategy === 'external-usage'
  const weekly = external || settings.automaticAccountSwitchStrategy === 'weekly-reset'
  const expiry = settings.automaticAccountSwitchStrategy === 'subscription-expiry'
  const ranked = weekly || expiry
  const usageSelection = usageSelectionEnabled(settings, provider)
  const lane = MANAGED_ACCOUNT_LANES[provider]
  const activeId = lane.hostId(settings)
  const saved = settings.pendingAccountReturns?.[provider]
  const pending = accountReturnEnabled(settings) && saved?.activeId === activeId ? saved : undefined
  const selection = deps.hostAccountSelection(provider)
  const service = deps.usageRateLimits()
  if (!activeId || (!pending && !usageSelection) || !selection?.accountMutationIdle() || !service) {
    return
  }
  const now = Date.now()
  if (now >= deadline) {
    return
  }
  const ordered = regularFirst(
    settings,
    provider,
    normalizeProviderAccountOrder(
      lane.accounts(settings) ?? [],
      settings.providerAccountOrder?.[provider]
    )
  )
  const index = ordered.findIndex((a) => a.id === activeId)
  const active = ordered[index]
  if (!active || ordered.length < 2) {
    return
  }
  const observations = service.cachedAccountUsage(provider, !usageSelection)
  const revision = service.cachedUsageRevision()
  const cooldowns = effectiveProviderCooldowns(settings, provider, observations, now)
  const floor = automaticAccountSwitchAfter(settings, provider)
  const demand = deriveAccountQuotaDemand({ provider, model })
  const selectionFloor = finiteTimestamp(settings.proactiveSwitchFloors?.[provider])
  const activeReading = usageSelection ? service.usageReading(provider) : null
  const currentUsage = (at: number) => {
    if (
      !activeReading ||
      activeReading !== latestAccountReading(observations, activeId) ||
      activeReading.updatedAt <= Math.max(floor, selectionFloor)
    ) {
      return undefined
    }
    return launchUsage(settings, provider, active, activeReading, model, at)
  }
  const usage = currentUsage(now)
  if (usageSelection && (!usage || (!ranked && !usage.reached && !pending))) {
    return
  }
  const ranking = external ? service.codexExternalUsage?.history.ranking(now) : undefined
  const priorityOrder = expiry
    ? subscriptionOrder(settings.accountSubscriptionDates, provider, ordered, now)
    : weekly
      ? weeklyResetOrder(
          settings,
          provider,
          ordered,
          (id) => latestAccountReading(observations, id),
          demand.scope === 'fable',
          now,
          ranking?.score
        )
      : undefined
  const eligible = (position: number, at: number) => {
    const account = ordered[position]
    if (isReserve(settings, provider, account)) {
      return false
    }
    const id = account.id
    const source = pending?.sources.find((s) => s.id === id)
    const reading = latestAccountReading(observations, id)
    if (usageSelection) {
      const from = currentUsage(at)
      const to = launchUsage(settings, provider, account, reading, model, at, source)
      // Only an independent early switch can use an undated fallback at launch.
      const allowUndated = expiry && from?.reached
      const deadline = priorityOrder?.validUntil(id)
      if (
        (priorityOrder && (deadline === undefined ? !allowUndated : at >= deadline)) ||
        !from ||
        !to ||
        to.reached ||
        to.peak >= 100 ||
        ((from.reached || source?.proactive) && to.peak >= from.peak) ||
        !reading ||
        reading.updatedAt <= (ranked ? Math.max(selectionFloor, floor) : selectionFloor)
      ) {
        return false
      }
    }
    if (source) {
      if (
        position >= index ||
        (source.proactive && !usageSelection) ||
        source.since <= floor ||
        source.since < account.lastAuthenticatedAt ||
        !confirmsReturn(provider, source, reading, model, at)
      ) {
        return false
      }
    } else if (!ranked && !usage?.reached) {
      return false
    }
    return (
      evaluatePayerDemand(demand, reading, at, {
        auth: account,
        staleMs: STALE_THRESHOLD_MS,
        cd: cooldowns,
        payers: [hostCooldownPayer(provider, id)]
      }).status === 'room'
    )
  }
  const recoveredIds = new Set(
    ordered.filter((_, position) => position !== index && eligible(position, now)).map((a) => a.id)
  )
  if (
    priorityOrder &&
    !readPausedAccountIds(settings, provider).has(activeId) &&
    eligible(index, now)
  ) {
    const activeRank = priorityOrder.ids.indexOf(activeId)
    for (const id of priorityOrder.ids.slice(activeRank)) {
      recoveredIds.delete(id)
    }
  }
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
    (provider === 'claude' && (await hasClaudeNonSubscriptionSettingsEnv(home.path))) ||
    (usageSelection && !(await matchesLaunchLogin(active, home.path, launchEnv, now)))
  ) {
    return
  }
  const current = () => {
    const latest = deps.settings()
    return (
      Date.now() < deadline &&
      (!ranking || ranking.current(Date.now())) &&
      (!usageSelection || compatible()) &&
      deps.hostAccountSelection(provider) !== undefined &&
      deps.usageRateLimits() === service &&
      service.cachedUsageRevision() === revision &&
      (!ranked || service.usageReading(provider) === activeReading) &&
      latest.automaticAccountFiveHourPercent === settings.automaticAccountFiveHourPercent &&
      latest.automaticAccountWeeklyPercent === settings.automaticAccountWeeklyPercent &&
      latest.proactiveSwitchFloors?.[provider] === settings.proactiveSwitchFloors?.[provider] &&
      sameAutomaticSwitchSettings(provider, settings, latest, lane)
    )
  }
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
    priorityOrder,
    recoveredIds,
    activeAccount: { id: activeId, home: home.path },
    affectedChats: [{ accountHome: home, model }],
    skipHistoryCheck: true
  })
  if (!('candidate' in next) || !current()) {
    return
  }
  const id = next.candidate.id
  const position = ordered.findIndex((a) => a.id === id)
  const selected = await selection.selectHostAccountIfIdle(
    id,
    (idle) => {
      if (!idle() || !current() || !eligible(position, Date.now())) {
        throw new Error('Launch account selection superseded')
      }
    },
    true
  )
  const latest = deps.settings()
  if (
    selected?.activeAccountId === id &&
    lane.hostId(latest) === id &&
    accountReturnEnabled(latest) &&
    automaticAccountSwitchAfter(latest, provider) === floor &&
    latest.automaticAccountFiveHourPercent === settings.automaticAccountFiveHourPercent &&
    latest.automaticAccountWeeklyPercent === settings.automaticAccountWeeklyPercent &&
    latest.providerAccountOrder?.[provider] === settings.providerAccountOrder?.[provider] &&
    lane.accounts(latest) === lane.accounts(settings) &&
    latest.pendingAccountReturns?.[provider] === pending
  ) {
    const source: AccountReturnSource | undefined = usage?.reached
      ? {
          id: activeId,
          since: Date.now(),
          proactive: true,
          buckets: provider === 'claude' && isFableModel(model) ? ['all', 'c.fableWeekly'] : ['all']
        }
      : undefined
    const patch = accountReturnAfterMove(latest, provider, ordered, activeId, id, source)
    if (patch.pendingAccountReturns) {
      deps.requireStore().updateSettings?.(patch)
    }
  }
}
