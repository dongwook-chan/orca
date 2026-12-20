import { isReserve, type ReserveAccounts } from '../../../shared/settings/reserve-accounts'
import type { OrderedAccountProvider } from '../../../shared/agent-accounts/provider-account-order'
import {
  hasSwitchDestination,
  switchDestinationBlock,
  type SwitchDestinationAccount
} from '../../../shared/agent-accounts/switch-destination'
import { readPausedAccountIds, type PausedAccounts } from '../../../shared/settings/paused-accounts'
import { hostSelectionId } from './host-account-mutation-queue'

type Candidate = SwitchDestinationAccount & { createdAt?: number }
type OtherAccountSettings = Parameters<typeof hostSelectionId>[1] & {
  claudeManagedAccounts?: readonly Candidate[]
  codexManagedAccounts?: readonly Candidate[]
  reserveAccounts?: ReserveAccounts
  pausedAccounts?: PausedAccounts
}

/** Whether another saved account could take over the host's, answered once per settings object:
 *  settings updates replace the object (settings-update.ts), so a held chat's republishes never rescan. */
export function createOtherSavedAccountCheck(
  provider: OrderedAccountProvider
): (settings: OtherAccountSettings) => boolean {
  const answers = new WeakMap<OtherAccountSettings, boolean>()
  return (settings) => {
    let answer = answers.get(settings)
    if (answer === undefined) {
      const roster =
        (provider === 'claude' ? settings.claudeManagedAccounts : settings.codexManagedAccounts) ??
        []
      const active = hostSelectionId(provider, settings)
      const paused = readPausedAccountIds(settings, provider)
      const reserves = settings.reserveAccounts?.[provider]
      const regular = reserves?.length
        ? roster.filter(
            (a) =>
              a.createdAt === undefined ||
              !isReserve(settings, provider, { id: a.id, createdAt: a.createdAt })
          )
        : roster
      // A pending hold has no cut yet. A reserve alone needs a regular host source.
      answer =
        hasSwitchDestination(regular, active, paused) ||
        (regular !== roster &&
          regular.some(
            (a) => a.id === active && switchDestinationBlock(a, paused) !== 'other-runtime'
          ) &&
          hasSwitchDestination(roster, active, paused))
      answers.set(settings, answer)
    }
    return answer
  }
}

export function otherHostAccountsSkipReason(
  accounts: readonly SwitchDestinationAccount[],
  activeId: string | null,
  paused: ReadonlySet<string>
): 'no-other-account' | 'all-paused' | undefined {
  return hasSwitchDestination(accounts, activeId, paused)
    ? undefined
    : accounts.some((a) => a.id !== activeId && switchDestinationBlock(a, paused) === 'paused')
      ? 'all-paused'
      : 'no-other-account'
}
