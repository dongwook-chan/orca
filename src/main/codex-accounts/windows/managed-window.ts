import { lstat, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { CodexManagedAccount } from '../../../shared/agent-accounts/managed-account-types'
import {
  canOpenCodexWindow,
  type CodexWindowOutcome,
  type CodexWindowTarget
} from '../../../shared/agent-usage/rate-limits/codex-window'
import { getObservedAccountUsage } from '../../../shared/agent-usage/rate-limits/account-usage-observations'
import { parseWslUncPath } from '../../../shared/file-access/wsl-paths'
import { readPausedAccountIds } from '../../../shared/settings/paused-accounts'
import {
  resolveCodexHomeProcessLockKey,
  withCodexHomeProcessLock
} from '../../codex-cli/codex-home-process-lock'
import { writeFileAtomicallyIfUnchanged } from '../../filesystem/atomic-file-publication'
import type { Store } from '../../persistence/loading-store/store'
import type { RateLimitService } from '../../rate-limits/service/rate-limit-service'
import { requestCodexBackend } from '../../rate-limits/providers/codex/codex-app-server-spawn'
import { fetchCodexRateLimitsViaBackend } from '../../rate-limits/providers/codex/codex-backend-usage-client'
import { hasStoredCodexSubscription } from '../credentials/managed-codex-auth-readiness'
import {
  codexAuthMatchesManagedAccount,
  compareCodexAuthFreshness
} from '../credentials/codex-auth-identity'
import type { CodexManagedHomePath } from '../managed-homes/codex-managed-home-path'
import { createWindowCli, sendWindowRequest } from './window-cli'
import { openIdleWindow, type SetStage } from './window-operation'

async function readCredential(path: string, account: CodexManagedAccount): Promise<string> {
  if (!(await lstat(path)).isFile()) {
    throw new Error('Expected a regular credential file.')
  }
  const raw = await readFile(path, 'utf8')
  if (!hasStoredCodexSubscription(raw) || !codexAuthMatchesManagedAccount(raw, account, null)) {
    throw new Error('Codex credential does not match this account.')
  }
  return raw
}

export async function withWindowHome<T>(
  account: CodexManagedAccount,
  home: string,
  run: (probe: string) => Promise<T>
): Promise<T> {
  const source = join(home, 'auth.json')
  const original = await readCredential(source, account)
  const probe = await mkdtemp(join(dirname(home), '.window-'))
  const auth = join(probe, 'auth.json')
  try {
    await writeFile(auth, original, { mode: 0o600, flag: 'wx' })
    try {
      return await run(probe)
    } finally {
      const refreshed = await readCredential(auth, account)
      if (refreshed !== original && compareCodexAuthFreshness(refreshed, original) !== -1) {
        writeFileAtomicallyIfUnchanged(source, original, refreshed, {
          mode: 0o600,
          credential: true
        })
      }
    }
  } finally {
    await rm(probe, { recursive: true, force: true, maxRetries: 3 })
  }
}

export async function openManagedWindow(
  store: Store,
  rateLimits: RateLimitService,
  paths: CodexManagedHomePath,
  target: CodexWindowTarget,
  stage: SetStage
): Promise<CodexWindowOutcome> {
  const { accountId, accountRevision, runtime, wslDistro } = target
  const slot = { accountId, runtime, wslDistro }
  const current = () => {
    const settings = store.getSettings()
    const account = settings.codexManagedAccounts.find((entry) => entry.id === accountId)
    if (
      !account ||
      account.updatedAt !== accountRevision ||
      (account.signedOutAt ?? -1) >= account.lastAuthenticatedAt ||
      (account.managedHomeRuntime ?? 'host') !== runtime ||
      (account.wslDistro ?? null) !== wslDistro ||
      readPausedAccountIds(settings, 'codex').has(accountId)
    ) {
      return null
    }
    const cached = getObservedAccountUsage(rateLimits.cachedAccountUsage('codex', true), slot)
    return canOpenCodexWindow(cached) ? account : null
  }
  const account = current()
  if (!account) {
    return 'skipped'
  }
  const guest = parseWslUncPath(account.managedHomePath)
  if (
    runtime === 'wsl'
      ? process.platform !== 'win32' ||
        !guest ||
        guest.distro !== wslDistro ||
        guest.linuxPath !== account.wslLinuxHomePath
      : guest !== null
  ) {
    return 'skipped'
  }
  return withCodexHomeProcessLock(
    resolveCodexHomeProcessLockKey(account.managedHomePath),
    async () => {
      const home = await paths.assert(account.managedHomePath, accountId)
      if (current()?.managedHomePath !== account.managedHomePath) {
        return 'skipped'
      }
      return withWindowHome(account, home, async (probe) => {
        const cli = await createWindowCli(probe, store.getSettings())
        const read = async () => {
          await readCredential(join(probe, 'auth.json'), account)
          const limits = await fetchCodexRateLimitsViaBackend(requestCodexBackend, {
            codexHomePath: probe
          })
          if (limits?.status === 'ok') {
            rateLimits.publishCodexWindowReading(slot, limits)
          }
          return limits
        }
        return openIdleWindow(
          read,
          () =>
            sendWindowRequest(
              probe,
              JSON.stringify([accountId, accountRevision]),
              cli,
              async () => {
                await readCredential(join(probe, 'auth.json'), account)
                return current()?.managedHomePath === account.managedHomePath
              }
            ),
          stage
        )
      })
    }
  )
}
