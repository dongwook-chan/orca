import { waitForPromiseWithSignal } from '../../../../shared/concurrency/abort-signal-reason'
import { runKeyedSerializedOperation } from '../../../../shared/concurrency/keyed-serialized-operations'
import { mapSettledWithConcurrency } from '../../../../shared/concurrency/map-with-concurrency'
import { parseWslUncPath } from '../../../../shared/file-access/wsl-paths'
import { abortSignalWithTimeout } from '../../../lib/abort-signal-with-timeout'
import { isWslGuestProcessAsync } from '../../../wsl/filesystem/wsl-guest-windows-drive-path'
import type { AuthHost, AuthIncident, AuthMonitor, AuthTarget, AuthVerdict } from '../contract'
import { checkAntigravity } from './antigravity'
import { checkCodex } from './codex'
import { reconcileHistory } from './history'

const checks = new Map<string, Promise<void>>()
const native: AuthTarget = { provider: 'antigravity', accountId: 'native' }

function accounts(host: AuthHost) {
  return host.store
    .getSettings()
    .codexManagedAccounts.filter(
      (account) =>
        (account.managedHomeRuntime ?? 'host') === 'host' &&
        !account.wslDistro &&
        !account.wslLinuxHomePath &&
        !parseWslUncPath(account.managedHomePath) &&
        /^[a-zA-Z0-9_-]{1,128}$/.test(account.id)
    )
}

async function probe(host: AuthHost, target: AuthTarget): Promise<AuthVerdict> {
  if (host.signal.aborted) {
    return 'unknown'
  }
  const signal = abortSignalWithTimeout(host.signal, 45_000)
  try {
    if (target.provider !== 'codex') {
      return target.provider === native.provider && target.accountId === native.accountId
        ? await waitForPromiseWithSignal(checkAntigravity(host, signal), signal)
        : 'unknown'
    }
    const account = accounts(host).find((candidate) => candidate.id === target.accountId)
    if (!account) {
      return 'unknown'
    }
    return await waitForPromiseWithSignal(checkCodex(host, account, signal), signal)
  } catch {
    // Neither storage/transport errors nor provider diagnostics belong in the incident log.
    return 'unknown'
  }
}

export function createAuthMonitor(host: AuthHost): AuthMonitor & {
  openIncidents(): Promise<AuthIncident[]>
} {
  const wsl = isWslGuestProcessAsync()
  let scanning: Promise<AuthIncident[]> | undefined
  const registered = () => new Set(accounts(host).map((account) => account.id))
  const verify = ({
    provider,
    accountId,
    incidentId
  }: AuthTarget & { incidentId?: string }): Promise<AuthVerdict> =>
    runKeyedSerializedOperation<AuthVerdict>(
      checks,
      JSON.stringify([host.stateDir, provider, accountId]),
      async () => {
        if (await wsl) {
          return 'unknown'
        }
        const target = { provider, accountId }
        const verdict = await probe(host, target)
        if (verdict !== 'unknown' && !host.signal.aborted) {
          const open = await reconcileHistory(host, registered, {
            ...target,
            verdict,
            at: Date.now()
          })
          // A queued check must never authorize an action for a superseded incident.
          if (
            incidentId &&
            verdict === 'rejected' &&
            !open.some(
              (item) =>
                item.incidentId === incidentId &&
                item.accountId === accountId &&
                item.provider === provider
            )
          ) {
            return 'unknown'
          }
          return verdict
        }
        return 'unknown'
      }
    )

  async function scan(): Promise<AuthIncident[]> {
    if (await wsl) {
      return []
    }
    const targets: AuthTarget[] = [native]
    for (const accountId of registered()) {
      targets.push({ provider: 'codex', accountId })
    }
    const results = await mapSettledWithConcurrency(targets, 3, verify)
    if (results.some((result) => result.status === 'rejected')) {
      throw new Error('Failed to record auth observations')
    }
    return reconcileHistory(host, registered)
  }

  return {
    verify,
    openIncidents: () => reconcileHistory(host, registered),
    scan: () =>
      (scanning ??= scan().finally(() => {
        scanning = undefined
      }))
  }
}
