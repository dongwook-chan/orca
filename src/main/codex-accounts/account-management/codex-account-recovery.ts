import { lstat, readFile } from 'node:fs/promises'
import { isDefinitiveAbsence } from '../../../shared/errors/definitive-filesystem-absence'
import { join } from 'node:path'
import type { CodexAccountRegistrationDependencies } from './codex-account-registration'
import type { CodexAuthIdentity as ResolvedCodexIdentity } from '../credentials/codex-auth-identity'
import { normalizeCodexRuntimeSelection } from './runtime-selection'
import { inCredentialFileOrder, stageCredentialFile } from '../../credentials/credential-file-io'
import { hasStoredCodexSubscription } from '../credentials/managed-codex-auth-readiness'
import { readCodexAuthIdentity } from '../credentials/codex-auth-identity'
import { parse as parseToml } from 'smol-toml'

export type CodexRecoveryIdentity = {
  accountId: string
  email: string
  providerAccountId: string
  workspaceAccountId: string
}

export type CodexRecoveryLogin = (
  check: () => Promise<void>,
  signal: AbortSignal
) => Promise<string>

function matchesRecoveryIdentity(
  expected: CodexRecoveryIdentity,
  identity: Partial<ResolvedCodexIdentity> | null
): boolean {
  return Boolean(
    expected.providerAccountId &&
    expected.workspaceAccountId &&
    expected.email &&
    identity?.email?.toLowerCase() === expected.email.toLowerCase() &&
    identity.providerAccountId === expected.providerAccountId &&
    identity.workspaceAccountId === expected.workspaceAccountId
  )
}

function checkCredential(expected: CodexRecoveryIdentity, contents: string): void {
  if (
    !hasStoredCodexSubscription(contents) ||
    !matchesRecoveryIdentity(
      expected,
      readCodexAuthIdentity(contents, { rejectConflictingClaims: true })
    )
  ) {
    throw new Error('Unverified Codex recovery credential')
  }
}

export class CodexAccountRecovery {
  private recoveryController: AbortController | null = null

  constructor(private readonly dependencies: CodexAccountRegistrationDependencies) {}

  cancel(): void {
    this.recoveryController?.abort()
  }

  recoverAccountIfIdle(
    expected: CodexRecoveryIdentity,
    signal: AbortSignal,
    login: CodexRecoveryLogin
  ): Promise<boolean | undefined> {
    return this.dependencies.mutations.automaticSwitchIfIdle(async (stillIdle) => {
      const controller = new AbortController()
      this.recoveryController = controller
      try {
        return await this.recover(
          expected,
          login,
          AbortSignal.any([signal, controller.signal]),
          stillIdle
        )
      } finally {
        this.recoveryController = null
      }
    })
  }

  // Automatic recovery may neither adopt another identity nor restore an earlier selection.
  private async recover(
    expected: CodexRecoveryIdentity,
    login: CodexRecoveryLogin,
    signal: AbortSignal,
    stillIdle: () => boolean
  ): Promise<boolean> {
    const { selection, store, managedHomePaths, runtimeHome } = this.dependencies
    const id = expected.accountId
    const initial = selection.requireAccount(id)
    const currentAccount = () => {
      signal.throwIfAborted()
      const account = selection.requireAccount(id)
      if (
        !stillIdle() ||
        account.managedHomeRuntime !== 'host' ||
        account.wslDistro ||
        account.wslLinuxHomePath ||
        !matchesRecoveryIdentity(expected, account) ||
        account.managedHomePath !== initial.managedHomePath ||
        account.lastAuthenticatedAt !== initial.lastAuthenticatedAt ||
        store.getSettings().codexManagedAccounts.filter((entry) => entry.id === id).length !== 1
      ) {
        throw new Error('Codex recovery target changed')
      }
      return account
    }
    const read = async () => {
      const account = currentAccount()
      const home = await managedHomePaths.readHostOwnership(account.managedHomePath, id)
      if (!home) {
        throw new Error('Untrusted managed home')
      }
      const path = join(home, 'auth.json')
      const stat = await lstat(path)
      if (!stat.isFile() || stat.nlink !== 1) {
        throw new Error('Unsafe managed credential')
      }
      const configPath = join(home, 'config.toml')
      const configStat = await lstat(configPath).catch((error: unknown) => {
        if (!isDefinitiveAbsence(error)) {
          throw error
        }
        return null
      })
      if (configStat && (!configStat.isFile() || configStat.nlink !== 1)) {
        throw new Error('Unsafe managed configuration')
      }
      const config = configStat ? await readFile(configPath, 'utf8') : ''
      return { config, path, contents: await readFile(path, 'utf8') }
    }
    const before = await read()
    checkCredential(expected, before.contents)
    const config = parseToml(before.config)
    if (
      (config.model_provider !== undefined && config.model_provider !== 'openai') ||
      (config.forced_login_method !== undefined && config.forced_login_method !== 'chatgpt') ||
      (config.cli_auth_credentials_store !== undefined &&
        config.cli_auth_credentials_store !== 'file') ||
      (config.forced_chatgpt_workspace_id !== undefined &&
        config.forced_chatgpt_workspace_id !== expected.providerAccountId)
    ) {
      throw new Error('Codex recovery conflicts with managed configuration')
    }
    const check = async () => {
      const current = await read()
      currentAccount()
      if (
        current.path !== before.path ||
        current.contents !== before.contents ||
        current.config !== before.config
      ) {
        throw new Error('Codex credentials changed during recovery')
      }
    }
    await check()
    const candidate = await login(check, signal)
    checkCredential(expected, candidate)
    if (
      candidate === before.contents ||
      !(await inCredentialFileOrder(before.path, () =>
        stageCredentialFile(before.path, candidate, {
          durable: true,
          shouldPublish: async () => {
            await check()
            return true
          }
        })
      ))
    ) {
      throw new Error('Codex recovery publication refused')
    }
    const now = Date.now()
    const settings = store.getSettings()
    selection.saveSettings({
      codexManagedAccounts: settings.codexManagedAccounts.map((entry) =>
        entry.id === id ? { ...entry, updatedAt: now, lastAuthenticatedAt: now } : entry
      )
    })
    if (normalizeCodexRuntimeSelection(settings).host === id) {
      runtimeHome.clearLastWrittenAuthJson(id)
      runtimeHome.syncForCurrentSelection({ runtime: 'host' })
    }
    return true
  }
}
