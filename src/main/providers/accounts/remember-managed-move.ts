import { regularFirst } from '../../../shared/settings/reserve-accounts'
import {
  cooldownUpdatesFromCut,
  decodeAccountCooldownKey
} from '../../../shared/agent-accounts/account-cooldown-codec'
import type { AutomaticAccountSwitchCut, AccountSwitchStatePatch } from './automatic-switch-adapter'
import type { AccountSwitchSettings, ManagedAccountLane } from './automatic-switch-reason'
import { resolveManagedCutSourceKey } from './automatic-switch-source-recording'
import { normalizeProviderAccountOrder } from '../../../shared/agent-accounts/provider-account-order'
import { automaticAccountSwitchAfter } from '../../../shared/settings/host-owned-settings'
import { accountReturnAfterMove, accountReturnEnabled } from './account-return-state'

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
    latest.reserveAccounts?.[provider] !== before.reserveAccounts?.[provider] ||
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
  const ordered = regularFirst(
    before,
    provider,
    normalizeProviderAccountOrder(accounts, before.providerAccountOrder?.[provider])
  )
  const source = buckets.size
    ? { id, since: now, resetAt: resetAt || undefined, buckets: [...buckets] }
    : undefined
  const patch = accountReturnAfterMove(latest, provider, ordered, id, to, source)
  if (patch.pendingAccountReturns) {
    deps.saveState(patch)
  }
}
