import { regularFirst, isReserve } from '../../shared/settings/reserve-accounts'
import type { AutomaticAccountSwitchCut } from '../providers/accounts/automatic-switch-adapter'
import { accountSwitchCandidates } from '../../shared/agent-accounts/next-account-in-order'
import { randomUUID } from 'node:crypto'
import type {
  ManagedDataAccountProvider,
  ManagedDataAccountsState
} from '../../shared/agent-accounts/managed-account-types'
import { usageLimitResetsAt } from '../../shared/agent-session/failures/agent-session-usage-limit'
import { NATIVE_CHAT_USAGE_LIMIT_MAX_OVERDUE_MS } from '../../shared/native-chat/transcript/continuation/native-chat-usage-limit-cut'
import { automaticAccountSwitchAfter } from '../../shared/settings/host-owned-settings'
import { readPausedAccountIds } from '../../shared/settings/paused-accounts'
import {
  accountReturnAfterMove,
  accountReturnEnabled
} from '../providers/accounts/account-return-state'
import { sameAutomaticSwitchSettings } from '../providers/accounts/automatic-switch-reason'
import type { ManagedDataSwitchDeps } from './automatic-managed-data-account-switch'
import { modelIntegration } from './profile-sign-in-marks'

export async function returnProfileForLaunch(
  provider: ManagedDataAccountProvider,
  deps: ManagedDataSwitchDeps,
  model?: string
): Promise<boolean> {
  const settings = deps.settings()
  const pending = settings.pendingAccountReturns?.[provider]
  if (!accountReturnEnabled(settings) || !pending?.profileSelectionId) {
    return false
  }
  const service = deps.service()
  const integration = modelIntegration(provider, model)
  const paused = readPausedAccountIds(settings, provider)
  const floor = automaticAccountSwitchAfter(settings, provider)
  const choose = (state: ManagedDataAccountsState) => {
    if (
      state.activeAccountId !== pending.activeId ||
      state.automaticSelectionId !== pending.profileSelectionId
    ) {
      return
    }
    const now = deps.now()
    for (const account of regularFirst(settings, provider, state.accounts)) {
      if (account.id === state.activeAccountId) {
        break
      }
      const source = pending.sources.find((s) => s.id === account.id)
      if (
        isReserve(settings, provider, account) ||
        !source ||
        source.since <= floor ||
        paused.has(account.id) ||
        account.signedOutAt !== undefined
      ) {
        continue
      }
      const reset = usageLimitResetsAt(source.resetAt, source.since)
      const hold = settings.accountCooldowns?.[provider]?.[account.id]
      if (
        !reset ||
        reset <= source.since ||
        reset > now ||
        now - reset > NATIVE_CHAT_USAGE_LIMIT_MAX_OVERDUE_MS ||
        (hold !== undefined && hold !== reset)
      ) {
        continue
      }
      if (
        provider === 'opencode' &&
        (!source.integration ||
          !account.integrations.includes(source.integration) ||
          (integration
            ? !account.integrations.includes(integration)
            : account.integrations.length !== 1))
      ) {
        continue
      }
      return account.id
    }
    return undefined
  }
  const state = service.list(provider)
  const target = choose(state)
  if (!target) {
    return false
  }
  // A manual pick, even of this very profile, removes the selection id on disk.
  const selectionId = randomUUID()
  const selected = await service.select(
    provider,
    target,
    (_, live) =>
      sameAutomaticSwitchSettings(provider, settings, deps.settings()) && choose(live) === target,
    selectionId
  )
  if (selected.automaticSelectionId !== selectionId) {
    return false
  }
  const latest = deps.settings()
  if (latest.pendingAccountReturns?.[provider] === pending) {
    deps.saveState(
      accountReturnAfterMove(
        latest,
        provider,
        regularFirst(latest, provider, selected.accounts),
        pending.activeId,
        target,
        undefined,
        selectionId
      )
    )
  }
  return true
}

type ProfileHop = { to: string; integration?: string; hops: number }

export async function hopProfileAfterSignOut(
  provider: ManagedDataAccountProvider,
  deps: ManagedDataSwitchDeps,
  from: ProfileHop,
  current: () => boolean,
  moving: (value: boolean) => void
): Promise<ProfileHop | null | undefined> {
  const settings = deps.settings()
  if (automaticAccountSwitchAfter(settings, provider) === Infinity) {
    return undefined
  }
  const service = deps.service()
  const state = service.list(provider)
  if (
    !state.accounts.some((a) => a.id === from.to) ||
    state.activeAccountId !== from.to ||
    from.hops >= Math.min(3, state.accounts.length - 1)
  ) {
    return undefined
  }
  const cooldowns = settings.accountCooldowns?.[provider] ?? {}
  const paused = readPausedAccountIds(settings, provider)
  const now = deps.now()
  const next = accountSwitchCandidates(
    state.accounts,
    from.to,
    settings.automaticAccountSwitchStrategy
  ).find(
    (account) =>
      !isReserve(settings, provider, account) &&
      !paused.has(account.id) &&
      account.signedOutAt === undefined &&
      !((cooldowns[account.id] ?? 0) > now) &&
      (!from.integration || account.integrations.includes(from.integration))
  )
  if (!next) {
    return undefined
  }
  let applied = false
  const pending = settings.pendingAccountReturns?.[provider]
  const selectionId =
    pending?.profileSelectionId && pending.profileSelectionId === state.automaticSelectionId
      ? randomUUID()
      : undefined
  await service
    .select(
      provider,
      next.id,
      (active, live) => {
        applied =
          current() &&
          (!settings.reserveAccounts?.[provider]?.length ||
            JSON.stringify(live.accounts) === JSON.stringify(state.accounts)) &&
          (!selectionId || live.automaticSelectionId === state.automaticSelectionId) &&
          active === from.to &&
          sameAutomaticSwitchSettings(provider, settings, deps.settings())
        moving(applied)
        return applied
      },
      selectionId
    )
    .finally(() => moving(false))
  if (applied && selectionId && sameAutomaticSwitchSettings(provider, settings, deps.settings())) {
    deps.saveState(
      accountReturnAfterMove(
        deps.settings(),
        provider,
        regularFirst(settings, provider, state.accounts),
        from.to,
        next.id,
        undefined,
        selectionId
      )
    )
  }
  return applied ? { ...from, to: next.id, hops: from.hops + 1 } : null
}

export function profileReturnSource(
  cuts: readonly AutomaticAccountSwitchCut[],
  id: string,
  since: number,
  resetAt: number,
  integration?: string
) {
  const explicit = cuts.every(
    ({ cut }) =>
      cut.turnEndedAt <= since && (usageLimitResetsAt(cut.resetsAt, cut.turnEndedAt) ?? 0) > since
  )
  return explicit ? { id, since, resetAt, integration } : undefined
}
