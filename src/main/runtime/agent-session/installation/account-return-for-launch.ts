import { SWITCH_LOCAL_OP_TIMEOUT_MS } from '../../../providers/accounts/automatic-switch-onward'
import { withTimeoutResult } from '../../../../shared/concurrency/promise-timeout-fallback'
import type { OrderedAccountProvider } from '../../../../shared/agent-accounts/provider-account-order'
import type { AutomaticAccountSwitchSettings } from '../../../../shared/settings/host-owned-settings'
import { accountReturnEnabled } from '../../../providers/accounts/account-return-state'
import type { HostAutomaticSwitchAdapterDeps } from './automatic-switch-host-adapters'
import type { RuntimeStructuredAgentHost } from './runtime-structured-agent-host'

export async function returnAccountForNewLaunch(
  runtime: Pick<RuntimeStructuredAgentHost, 'getAutomaticSwitchRuntime'>,
  settings: AutomaticAccountSwitchSettings | undefined,
  agent: string,
  model?: string
) {
  if (!settings?.pendingAccountReturns || !accountReturnEnabled(settings)) {
    return
  }
  const provider = agent === 'opencode2' ? 'opencode' : agent
  if (
    provider !== 'claude' &&
    provider !== 'codex' &&
    provider !== 'opencode' &&
    provider !== 'devin'
  ) {
    return
  }
  if (settings.pendingAccountReturns[provider]) {
    try {
      await runtime.getAutomaticSwitchRuntime().adapters.get(agent)?.returnForNewLaunch?.(model)
    } catch {
      console.warn('[accounts] Could not return to a higher-priority account for this launch.')
    }
  }
}

export function managedReturnHandler(
  provider: OrderedAccountProvider,
  deps: HostAutomaticSwitchAdapterDeps,
  flights: {
    getInFlight: () => Promise<void> | null
    setInFlight: (flight: Promise<void> | null) => void
  }
) {
  return async (model?: string) => {
    const pending = flights.getInFlight()
    if (pending) {
      await withTimeoutResult(pending, SWITCH_LOCAL_OP_TIMEOUT_MS)
      return
    }
    const deadline = Date.now() + SWITCH_LOCAL_OP_TIMEOUT_MS
    const flight = import('../../../providers/accounts/managed-account-return').then(
      ({ returnManagedAccount }) => returnManagedAccount(provider, deps, model, deadline)
    )
    flights.setInFlight(flight)
    try {
      await withTimeoutResult(flight, SWITCH_LOCAL_OP_TIMEOUT_MS)
    } finally {
      if (flights.getInFlight() === flight) {
        flights.setInFlight(null)
      }
    }
  }
}
