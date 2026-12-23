import { constants } from 'node:fs'
import { lstat, open } from 'node:fs/promises'
import { join } from 'node:path'
import type { CodexManagedAccount } from '../../../../shared/agent-accounts/managed-account-types'
import { readNodeFileHandleWithinLimit } from '../../../../shared/file-content/node-bounded-file-reader'
import {
  codexAuthMatchesManagedAccount,
  readCodexAuthIdentity
} from '../../../codex-accounts/credentials/codex-auth-identity'
import { hasStoredCodexSubscription } from '../../../codex-accounts/credentials/managed-codex-auth-readiness'
import {
  resolveCodexHomeProcessLockKey,
  withCodexHomeProcessLock
} from '../../../codex-cli/codex-home-process-lock'
import { readCodexStateDbBackfillPendingStateOffMain } from '../../../codex/history/index/codex-state-db-off-main'
import { runCodexAppServerProbe } from '../../../rate-limits/providers/codex/codex-app-server-spawn'
import type { CodexAppServerBaseOptions } from '../../../rate-limits/providers/codex/codex-rpc-probe-types'
import { runCodexAppServerRequest } from '../../../rate-limits/providers/codex/codex-rpc-rate-limit-probe'
import type { AuthHost, AuthVerdict } from '../contract'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** A fresh account and usage pair on the same short-lived child. Never replay a held reading. */
async function probeCodexSubscription(
  options: CodexAppServerBaseOptions,
  expected: CodexManagedAccount
): Promise<AuthVerdict> {
  const matches = (record: Record<string, unknown>) =>
    (record.email === undefined || record.email === expected.email) &&
    (record.accountId === undefined || record.accountId === expected.providerAccountId) &&
    (record.workspaceAccountId === undefined ||
      record.workspaceAccountId === expected.workspaceAccountId)

  const response = await runCodexAppServerRequest({
    ...options,
    method: 'account/rateLimits/read',
    acceptAccount: (reply) => {
      const account = isRecord(reply) && reply.account
      return (
        isRecord(account) &&
        account.type === 'chatgpt' &&
        account.email === expected.email &&
        matches(account)
      )
    }
  })
  if (options.signal?.aborted) {
    return 'unknown'
  }
  if (response.kind === 'ok') {
    const { result } = response
    if (!isRecord(result) || result.stale || result.cached || !matches(result)) {
      return 'unknown'
    }
    const limits = result.rateLimits
    if (!isRecord(limits) || limits.stale || limits.cached || !matches(limits)) {
      return 'unknown'
    }
    const hasWindow = [limits.primary, limits.secondary].some(
      (window) => isRecord(window) && Number.isFinite(window.usedPercent)
    )
    return hasWindow || (typeof limits.planType === 'string' && limits.planType.trim())
      ? 'valid'
      : 'unknown'
  }
  // A revoked login fails account/read itself; the caller matches the stored login to the account.
  if (
    response.kind === 'rpc-error' &&
    (/^failed to fetch codex rate limits: GET https:\/\/chatgpt\.com\/backend-api\/wham\/usage failed: 401\b/.test(
      response.message
    ) ||
      /^(?:failed to fetch codex rate limits: )?(?:Your access token could not be refreshed because your )?refresh token (?:has expired|was already used|was revoked)\b/i.test(
        response.message
      ))
  ) {
    return 'rejected'
  }
  return 'unknown'
}

async function readLogin(home: string, account: CodexManagedAccount, signal: AbortSignal) {
  const path = join(home, 'auth.json')
  const file = await lstat(path)
  if (!file.isFile() || file.nlink !== 1 || (process.getuid && file.uid !== process.getuid())) {
    return null
  }
  const handle = await open(
    path,
    constants.O_RDONLY |
      (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK)
  )
  try {
    const { buffer, stats } = await readNodeFileHandleWithinLimit(handle, 256 * 1024, {
      regularFileOnly: true,
      signal
    })
    const contents = buffer.toString('utf8')
    if (
      stats.ino !== file.ino ||
      stats.dev !== file.dev ||
      !hasStoredCodexSubscription(contents) ||
      !codexAuthMatchesManagedAccount(contents, account, null) ||
      readCodexAuthIdentity(contents, { rejectConflictingClaims: true })?.email !== account.email
    ) {
      return null
    }
    return contents
  } finally {
    await handle.close()
  }
}

export async function checkCodex(
  host: AuthHost,
  account: CodexManagedAccount,
  signal: AbortSignal
): Promise<AuthVerdict> {
  const { codexAccounts, codexRuntimeHome } = host.services
  const resolve = () => codexRuntimeHome.resolveCodexManagedAccountHomeForInactiveFetch(account)
  const resolved = await resolve()
  if (resolved.kind !== 'ready') {
    return 'unknown'
  }
  const home = resolved.homePath
  const stillRegistered = async () => {
    const current = await resolve()
    return (
      !signal.aborted &&
      current.kind === 'ready' &&
      current.homePath === home &&
      codexAccounts.accountMutationIdle() &&
      host.store
        .getSettings()
        .codexManagedAccounts.some(
          (candidate) =>
            candidate.id === account.id &&
            candidate.lastAuthenticatedAt === account.lastAuthenticatedAt &&
            candidate.updatedAt === account.updatedAt &&
            candidate.managedHomePath === account.managedHomePath &&
            candidate.managedHomeRuntime === account.managedHomeRuntime &&
            candidate.email === account.email &&
            candidate.providerAccountId === account.providerAccountId &&
            candidate.workspaceAccountId === account.workspaceAccountId
        )
    )
  }

  return withCodexHomeProcessLock(resolveCodexHomeProcessLockKey(home), async () => {
    if (
      signal.aborted ||
      !(await stillRegistered()) ||
      (await readCodexStateDbBackfillPendingStateOffMain(home)) === 'pending'
    ) {
      return 'unknown'
    }
    const before = await readLogin(home, account, signal)
    if (!before || signal.aborted || !codexAccounts.accountMutationIdle()) {
      return 'unknown'
    }
    const verdict = await runCodexAppServerProbe(
      {
        codexHomePath: home,
        forceFileStore: true,
        networkProxySettings: host.store.getSettings(),
        signal,
        rpcTimeoutMs: 10_000
      },
      (ctx) => probeCodexSubscription({ ...ctx, signal }, account)
    )
    if (verdict === 'unknown' || !(await stillRegistered())) {
      return 'unknown'
    }
    const after = await readLogin(home, account, signal)
    // A native refresh can rotate a valid grant. Never carry a rejection across a rewrite.
    return after && (before === after || verdict === 'valid') && (await stillRegistered())
      ? verdict
      : 'unknown'
  })
}
