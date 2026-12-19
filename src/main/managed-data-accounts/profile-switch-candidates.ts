import { subscriptionOrder } from '../../shared/settings/subscription-dates'
import { isReserve } from '../../shared/settings/reserve-accounts'
import { reserveSelection } from '../providers/accounts/reserve-selection'
import { accountSwitchCandidates } from '../../shared/agent-accounts/next-account-in-order'
import type {
  ManagedDataAccountProvider,
  ManagedDataAccountsState,
  ManagedDataAccountSummary
} from '../../shared/agent-accounts/managed-account-types'
import { readPausedAccountIds } from '../../shared/settings/paused-accounts'
import type { AutomaticAccountSwitchCut } from '../providers/accounts/automatic-switch-adapter'
import { modelIntegration } from './profile-sign-in-marks'
import type { ManagedDataSwitchDeps } from './automatic-managed-data-account-switch'

export function profileSwitchCandidates(
  provider: ManagedDataAccountProvider,
  state: ManagedDataAccountsState,
  active: ManagedDataAccountSummary,
  onActive: readonly AutomaticAccountSwitchCut[],
  cooldowns: Record<string, number>,
  now: number,
  deps: ManagedDataSwitchDeps
) {
  let settings = deps.settings()
  const paused = readPausedAccountIds(settings, provider)
  const seen = { coolingDown: false, paused: false, notSignedIn: false }
  // Every saved profile is a destination unless paused, known signed out or cooling down.
  const firstUsable = (accounts: readonly ManagedDataAccountSummary[]) =>
    accounts.find((account) => {
      const verdict = paused.has(account.id)
        ? 'paused'
        : account.signedOutAt !== undefined
          ? 'notSignedIn'
          : (cooldowns[account.id] ?? 0) > now
            ? 'coolingDown'
            : undefined
      if (verdict) {
        seen[verdict] = true
      }
      return !verdict
    })
  const candidates = accountSwitchCandidates(
    state.accounts,
    active.id,
    settings.automaticAccountSwitchStrategy
  )
  const order =
    settings.automaticAccountSwitchStrategy === 'subscription-expiry'
      ? subscriptionOrder(settings.accountSubscriptionDates, provider, state.accounts, now)
      : undefined
  const regular = order?.arrange(candidates) ?? candidates
  // The first limited chat that another profile can take picks the next profile.
  let trigger: AutomaticAccountSwitchCut | undefined
  let next: ManagedDataAccountSummary | undefined
  let integration: string | undefined
  let stillAllowed: (time: number) => boolean = () => true
  let heldReserve = false
  for (const cut of onActive) {
    integration = modelIntegration(provider, cut.record?.options?.model)
    // A model login that isn't one of the profile's saved integrations isn't the profile's.
    if (integration && !active.integrations.includes(integration)) {
      continue
    }
    const scope =
      provider === 'devin'
        ? provider
        : integration &&
            state.accounts.every(
              (a) => isReserve(settings, provider, a) || a.integrations.includes(integration!)
            )
          ? integration
          : ''
    // A managed data home identifies the profile even when ACP has no separate billing route.
    const attributed =
      cut.sourceProof?.kind === 'unknown' || cut.sourceProof?.kind === 'legacy'
        ? { ...cut, sourceProof: { kind: 'managed' as const, accountId: active.id } }
        : cut
    const allowed = reserveSelection(
      provider,
      settings,
      state.accounts,
      active,
      attributed,
      scope,
      now,
      (patch) => {
        deps.saveState(patch)
        settings = deps.settings()
      }
    )
    const useReserves = allowed(now)
    next = firstUsable(
      (useReserves ? candidates : regular).filter((account) => {
        const reserve = isReserve(settings, provider, account)
        heldReserve ||= reserve && !useReserves
        return (
          reserve === useReserves && (!integration || account.integrations.includes(integration))
        )
      })
    )
    if (next) {
      const deadline = order?.validUntil(next.id) ?? Infinity
      stillAllowed = useReserves ? allowed : (time) => time < deadline
      trigger = cut
      break
    }
  }
  return { trigger, next, integration, stillAllowed, heldReserve, seen, settings }
}
