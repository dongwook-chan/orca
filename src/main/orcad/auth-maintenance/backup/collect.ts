import { join, relative, isAbsolute, sep } from 'node:path'
import { getAppEnvironment } from '../../../../shared/app-lifecycle/app-environment'
import {
  antigravityTokenFileForSlot,
  antigravityUnifiedLoginEnabled,
  ANTIGRAVITY_UNIFIED_SESSION_FILE
} from '../../../antigravity/native-credential-slot'
import { antigravityUsesFileStoreAsync } from '../../../antigravity/native-file-credentials'
import { getSelectedCodexAccountIdForTarget } from '../../../codex-accounts/account-management/runtime-selection'
import { codexAuthMatchesManagedAccount } from '../../../codex-accounts/credentials/codex-auth-identity'
import { isCodexSubscriptionAuth } from '../../../codex-accounts/credentials/codex-account-identity'
import {
  LINKED_MANAGED_HOME_MARKER,
  MANAGED_HOME_MARKER
} from '../../../codex-accounts/managed-homes/host-codex-managed-home-ownership'
import type { AuthHost } from '../contract'
import { directory, json, missing, readAt, requireSafe } from './files'
import { credentialLimit, maxBytes, validateSnapshot, type BackupConfig } from './format'

async function readNative(home: string, target: NonNullable<BackupConfig['antigravity']>) {
  requireSafe(await antigravityUsesFileStoreAsync(process.env))
  return directory(join(home, '.gemini', 'antigravity-cli'), async (dir) => {
    let unified = false
    if (antigravityUnifiedLoginEnabled(process.env)) {
      try {
        await readAt(dir, ANTIGRAVITY_UNIFIED_SESSION_FILE, 1024, false)
        unified = true
      } catch (error) {
        if (!missing(error)) {
          throw error
        }
      }
    }
    const slot = unified ? 'unified' : 'legacy'
    const auth = json(await readAt(dir, antigravityTokenFileForSlot(slot), credentialLimit))
    return { target, slot, auth }
  })
}

export async function collect(
  host: AuthHost,
  config: BackupConfig,
  signal: AbortSignal
): Promise<Buffer> {
  const app = getAppEnvironment()
  const home = app.getPath('home')
  const root = join(app.getPath('userData'), 'codex-accounts')
  const settings = host.store.getSettings()
  const active = getSelectedCodexAccountIdForTarget(settings)
  type SavedAccount = ReturnType<typeof validateSnapshot>['codex'][number]
  const codex: (Omit<SavedAccount, 'auth'> & { auth: unknown })[] = []
  const all = config.codex === 'all'
  // One signed-out account must not stop the backup of the others.
  const ids =
    config.codex === 'all'
      ? settings.codexManagedAccounts
          .filter((account) => (account.managedHomeRuntime ?? 'host') === 'host')
          .filter((account) => account.signedOutAt == null)
          .map((account) => account.id)
      : config.codex
  for (const id of ids) {
    signal.throwIfAborted()
    const accounts = settings.codexManagedAccounts.filter((account) => account.id === id)
    const [account] = accounts
    const path = join(root, id, 'home')
    const fromDefault = relative(join(home, '.codex'), path)
    requireSafe(
      accounts.length === 1 &&
        account.managedHomePath === path &&
        (account.managedHomeRuntime ?? 'host') === 'host' &&
        !account.wslDistro &&
        !account.wslLinuxHomePath &&
        account.signedOutAt == null &&
        isAbsolute(path) &&
        fromDefault.startsWith(`..${sep}`)
    )
    const auth = await directory(path, async (dir) => {
      const marker = await readAt(dir, MANAGED_HOME_MARKER, 256, false).catch((error) => {
        if (!missing(error)) {
          throw error
        }
        return readAt(dir, LINKED_MANAGED_HOME_MARKER, 256, false)
      })
      requireSafe(marker.toString().trim() === id)
      const bytes = await readAt(dir, 'auth.json', credentialLimit).catch((error) => {
        if (!all || !missing(error)) {
          throw error
        }
        return null
      })
      const value = bytes && json(bytes)
      const usable =
        isCodexSubscriptionAuth(value) &&
        codexAuthMatchesManagedAccount(JSON.stringify(value), account, null)
      requireSafe(usable || all)
      return usable ? value : null
    })
    if (!auth) {
      continue
    }
    const { email, providerAccountId, workspaceAccountId } = account
    codex.push({ id, email, providerAccountId, workspaceAccountId, auth })
  }
  const antigravity = config.antigravity && (await readNative(home, config.antigravity))
  // Keep the last good copy instead of publishing an empty one.
  requireSafe(codex.length > 0 || antigravity !== null)
  const data = validateSnapshot({
    format: 'orca-auth-v1',
    activeCodex: codex.find((account) => account.id === active)?.id ?? null,
    codex,
    antigravity
  })
  const bytes = Buffer.from(JSON.stringify(data))
  requireSafe(bytes.length <= maxBytes)
  return bytes
}
