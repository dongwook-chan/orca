import type {
  ClaudeManagedAccount,
  CodexManagedAccount
} from '../../../shared/agent-accounts/managed-account-types'
import type { OrderedAccountProvider } from '../../../shared/agent-accounts/provider-account-order'
import { isFableModel } from '../../../shared/agent-accounts/next-account-in-order'
import { isSameUsageSlot } from '../../../shared/agent-usage/rate-limits/account-usage-observations'
import { switchDestinationBlock } from '../../../shared/agent-accounts/switch-destination'
import type {
  ProviderRateLimits,
  RateLimitWindow
} from '../../../shared/agent-usage/rate-limits/rate-limit-types'
import type {
  AccountReturnSource,
  AutomaticAccountSwitchSettings
} from '../../../shared/settings/host-owned-settings'
import { getClaudeProfileRouter } from '../../claude-accounts/profiles/routing/claude-profile-installed-router'
import { STALE_THRESHOLD_MS } from '../../rate-limits/service/service-types'
import { canonicalPath } from './account-recovery-history'
import { claudeRecoveryLogin, resolveCandidateLogin } from './next-account-sign-in'

function needsFableUsage(
  provider: OrderedAccountProvider,
  model?: string,
  source?: AccountReturnSource
) {
  return (
    provider === 'claude' &&
    (isFableModel(model) ||
      source?.buckets?.some((bucket) => bucket === 'c.fableWeekly' || bucket === 'weeklyModel'))
  )
}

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
  const windows = [session, weekly, monthly]
  if (needsFableUsage(provider, model, source)) {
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

type Account = ClaudeManagedAccount | CodexManagedAccount
const NO_PAUSED_ACCOUNTS = new Set<string>()

export function knownWindow(
  window: RateLimitWindow | null | undefined,
  minutes: number,
  now: number,
  observedAt: number
): window is RateLimitWindow {
  return (
    !!window &&
    !window.estimated &&
    window.windowMinutes === minutes &&
    Number.isFinite(window.usedPercent) &&
    window.usedPercent >= 0 &&
    window.usedPercent <= 100 &&
    window.resetsAt !== null &&
    Number.isSafeInteger(window.resetsAt) &&
    window.resetsAt > now &&
    window.resetsAt <= observedAt + (minutes + 1) * 60_000
  )
}

export function trustedLaunchReading(
  provider: OrderedAccountProvider,
  account: Account,
  reading: ProviderRateLimits | null,
  now: number
): reading is ProviderRateLimits {
  const metadata = reading?.usageMetadata
  const slot = metadata?.readingAccount
  return !(
    reading?.provider !== provider ||
    reading.status !== 'ok' ||
    reading.error !== null ||
    slot?.accountId !== account.id ||
    slot.runtime !== 'host' ||
    slot.wslDistro !== null ||
    (metadata?.attemptedAccount &&
      (metadata.attemptedAccount.wslDistro !== null ||
        !isSameUsageSlot(slot, metadata.attemptedAccount))) ||
    metadata?.lastSuccessfulSource === 'live-session' ||
    metadata?.source === 'live-session' ||
    metadata?.failureKind ||
    metadata?.authFailureAccount ||
    metadata?.signedOutAt !== undefined ||
    metadata?.apiKeyBilling ||
    metadata?.unverifiableOwner ||
    metadata?.ownerNotSetUp ||
    (provider === 'claude' &&
      metadata?.authProvenance !== undefined &&
      metadata.authProvenance !== `profile:${account.id}`) ||
    metadata?.unsupportedUsage ||
    !Number.isSafeInteger(reading.updatedAt) ||
    reading.updatedAt > now ||
    now - reading.updatedAt > STALE_THRESHOLD_MS ||
    !Number.isFinite(account.lastAuthenticatedAt) ||
    reading.updatedAt < Math.max(account.createdAt, account.lastAuthenticatedAt) ||
    (account.signedOutAt !== undefined && account.signedOutAt >= account.lastAuthenticatedAt) ||
    switchDestinationBlock(account, NO_PAUSED_ACCOUNTS)
  )
}

export function launchUsage(
  settings: AutomaticAccountSwitchSettings,
  provider: OrderedAccountProvider,
  account: Account,
  reading: ProviderRateLimits | null,
  model: string | undefined,
  now: number,
  source?: AccountReturnSource
) {
  if (
    !trustedLaunchReading(provider, account, reading, now) ||
    !knownWindow(reading.session, 300, now, reading.updatedAt) ||
    !knownWindow(reading.weekly, 10080, now, reading.updatedAt)
  ) {
    return undefined
  }
  const session = reading.session.usedPercent
  let weekly = reading.weekly.usedPercent
  if (needsFableUsage(provider, model, source)) {
    if (!knownWindow(reading.fableWeekly, 10080, now, reading.updatedAt)) {
      return undefined
    }
    weekly = Math.max(weekly, reading.fableWeekly.usedPercent)
  }
  return {
    peak: Math.max(session, weekly),
    reached:
      session >= (settings.automaticAccountFiveHourPercent ?? Infinity) ||
      weekly >= (settings.automaticAccountWeeklyPercent ?? Infinity)
  }
}

export async function matchesLaunchLogin(
  account: Account,
  home: string,
  launchEnv: NodeJS.ProcessEnv,
  now: number
): Promise<boolean> {
  const router = 'managedHomePath' in account ? undefined : getClaudeProfileRouter()
  const login = await resolveCandidateLogin({
    account,
    router,
    launchEnv,
    now,
    readClaudeLogin: router && claudeRecoveryLogin(router, launchEnv),
    resolveHome: canonicalPath,
    reuseEvidence: false
  })
  if (!login || login.covered || !login.checkLogin) {
    return false
  }
  const path = await login.canonicalHome()
  return !!path && path === (await canonicalPath(home)) && (await login.checkLogin())
}
