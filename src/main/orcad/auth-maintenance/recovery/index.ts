import { readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { lock } from '../../../../shared/filesystem/file-lock'
import { captureRecoveryLogin } from '../../../codex-accounts/login/codex-recovery-login'
import type { AuthHost, AuthIncident, AuthMonitor, AuthRecovery, RecoveryResult } from '../contract'
import { grantCode, reason, SafariIntervention, SafariUnavailable, withSafari } from './safari'
import { configFrom, incidentKey, journal, recoveryDir, type Account } from './state'

function registered(host: AuthHost, account: Account): boolean {
  const rows = host.store
    .getSettings()
    .codexManagedAccounts.filter((row) => row.id === account.accountId)
  const row = rows[0]
  return (
    rows.length === 1 &&
    row.managedHomeRuntime === 'host' &&
    !row.wslDistro &&
    !row.wslLinuxHomePath &&
    row.email.toLowerCase() === account.email &&
    row.providerAccountId === account.providerAccountId &&
    row.workspaceAccountId === account.workspaceAccountId
  )
}

// The monitor may already have closed the original incident before the Mac reconnects.
export async function pendingRestores(host: AuthHost): Promise<AuthIncident[]> {
  const path = process.env.ORCA_AUTH_RECOVERY_CONFIG
  if (!path || process.platform !== 'linux') {
    return []
  }
  try {
    const config = await configFrom(path)
    const state = await journal(join(await recoveryDir(host.stateDir), 'state.json'))
    return config.accounts.flatMap(({ accountId, restore }): AuthIncident[] =>
      restore && !state.has('restored', incidentKey(accountId, restore.incidentId))
        ? [{ provider: 'codex', accountId, ...restore }]
        : []
    )
  } catch {
    throw new Error('Could not read Codex restoration state')
  }
}

export function createAuthRecovery(host: AuthHost, monitor: AuthMonitor): AuthRecovery {
  let reported = ''
  // Passes repeat every minute. Report each distinct browser problem once.
  function report(error: unknown): void {
    if (
      host.signal.aborted ||
      !(error instanceof SafariUnavailable || error instanceof SafariIntervention)
    ) {
      return
    }
    const message = reason(error)
    if (message !== reported) {
      reported = message
      console.warn('[orcad] Codex recovery needs Safari attention.', message)
    }
  }

  async function run(incident?: AuthIncident): Promise<RecoveryResult> {
    const path = process.env.ORCA_AUTH_RECOVERY_CONFIG
    if (!path || process.platform !== 'linux' || (incident && incident.provider !== 'codex')) {
      return 'manual'
    }
    const controller = new AbortController()
    const signal = AbortSignal.any([host.signal, controller.signal, AbortSignal.timeout(180_000)])
    const dir = await recoveryDir(host.stateDir)
    const statePath = join(dir, 'state.json')
    const release = await lock(statePath, {
      realpath: false,
      retries: 0,
      onCompromised: () => controller.abort()
    })
    try {
      signal.throwIfAborted()
      const config = await configFrom(path)
      const state = await journal(statePath)
      const checkConfig = async () => {
        signal.throwIfAborted()
        const current = await configFrom(path)
        signal.throwIfAborted()
        if (process.env.ORCA_AUTH_RECOVERY_CONFIG !== path || !isDeepStrictEqual(config, current)) {
          throw new Error('Recovery configuration changed')
        }
      }
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && /^login-[a-zA-Z0-9]{6}$/.test(entry.name)) {
          await rm(join(dir, entry.name), { recursive: true, force: true })
        }
      }
      const pending = config.accounts.filter(
        ({ accountId, restore }) =>
          restore && !state.has('restored', incidentKey(accountId, restore.incidentId))
      )
      if (incident && pending.length) {
        return pending.some((row) => row.accountId === incident.accountId)
          ? 'restore-required'
          : 'pending'
      }
      for (const account of pending) {
        if (!account.restore) {
          continue
        }
        const key = incidentKey(account.accountId, account.restore.incidentId)
        if (!registered(host, account)) {
          return 'restore-required'
        }
        const result = await withSafari(
          config,
          account,
          signal,
          async (browser) => {
            await checkConfig()
            if (!registered(host, account)) {
              return false
            }
            const status = await browser.restore()
            return status === 'disabled' || status === 'already_disabled'
          },
          true
        )
        if (!result) {
          return 'restore-required'
        }
        await checkConfig()
        await state.record('restored', key)
      }
      if (!incident) {
        return 'pending'
      }
      const account = config.accounts.find((row) => row.accountId === incident.accountId)
      if (!account || !incident.incidentId || !registered(host, account)) {
        return 'manual'
      }
      const key = incidentKey(account.accountId, incident.incidentId)
      const accounts = host.services.codexAccounts
      if (!accounts.accountMutationIdle()) {
        return 'pending'
      }
      const verify = async () => {
        signal.throwIfAborted()
        const done = Promise.withResolvers<void>()
        const abort = () => done.resolve()
        signal.addEventListener('abort', abort, { once: true })
        try {
          return await Promise.race([
            monitor.verify(incident),
            done.promise.then(() => 'unknown' as const)
          ])
        } finally {
          signal.removeEventListener('abort', abort)
        }
      }
      const before = host.store
        .getSettings()
        .codexManagedAccounts.find((row) => row.id === account.accountId)
      const lastLogin = before?.lastAuthenticatedAt
      const verdict = await verify()
      if (verdict !== 'rejected') {
        return verdict === 'valid' ? 'recovered' : 'pending'
      }
      if (
        !registered(host, account) ||
        lastLogin !==
          host.store.getSettings().codexManagedAccounts.find((row) => row.id === account.accountId)
            ?.lastAuthenticatedAt
      ) {
        return 'pending'
      }
      if (state.has('attempts', key) || state.has('restored', key)) {
        return 'manual'
      }
      await checkConfig()
      const recovered = await accounts.recovery.recoverAccountIfIdle(
        account,
        signal,
        (check, loginSignal) =>
          withSafari(config, account, loginSignal, async (browser) => {
            const status = await browser.check()
            if (status !== 'on' && !(status === 'off' && account.flow === 'oauth')) {
              throw new SafariIntervention(`Manual sign-in required (${String(status)})`)
            }
            await checkConfig()
            await check()
            await state.record('attempts', key)
            const contents = await captureRecoveryLogin(
              dir,
              account.flow,
              loginSignal,
              async (prompt) => {
                const code = grantCode(account.flow, prompt)
                await checkConfig()
                await check()
                const granted = await browser.grant(code)
                if (granted !== true) {
                  report(new SafariIntervention(`Sign-in not confirmed (${String(granted)})`))
                }
                return granted === true
              }
            )
            await checkConfig()
            return contents
          })
      )
      if (!recovered) {
        return 'pending'
      }
      signal.throwIfAborted()
      const after = await verify()
      return after === 'valid' ? 'recovered' : after === 'unknown' ? 'pending' : 'manual'
    } finally {
      controller.abort()
      await release()
    }
  }

  return {
    async recover(incident) {
      try {
        return await run(incident)
      } catch (error) {
        report(error)
        if (
          error instanceof SafariUnavailable ||
          host.signal.aborted ||
          (error instanceof Error && 'code' in error && error.code === 'ELOCKED')
        ) {
          return 'pending'
        }
        return 'manual'
      }
    },
    async maintenance() {
      try {
        await run()
      } catch (error) {
        report(error)
        // Leave the restore obligation intact until the worker confirms it on a later pass.
      }
    }
  }
}
