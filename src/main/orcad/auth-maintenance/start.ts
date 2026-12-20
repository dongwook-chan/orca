import { lstat, mkdir, realpath } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import type { BackendServiceCleanup } from '../../backend/service-composition'
import { isWslGuestProcessAsync } from '../../wsl/filesystem/wsl-guest-windows-drive-path'
import type { AuthHost } from './contract'

export function startAuthMaintenance(
  store: AuthHost['store'],
  services: AuthHost['services'],
  registerCleanup: (cleanup: BackendServiceCleanup) => void
): void {
  if (process.platform !== 'linux' || process.env.ORCA_AUTH_MAINTENANCE !== '1') {
    return
  }
  const controller = new AbortController()
  const { signal } = controller
  const start = async (): Promise<(() => Promise<void>) | undefined> => {
    if (await isWslGuestProcessAsync()) {
      return undefined
    }
    const stateDir = join(store.getProfileStorageDirectory(), 'auth-maintenance')
    if (!isAbsolute(stateDir)) {
      throw new Error('Missing profile directory')
    }
    await mkdir(stateDir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'EEXIST') {
        throw error
      }
    })
    const stat = await lstat(stateDir)
    if (
      !stat.isDirectory() ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o077 ||
      (await realpath(stateDir)) !== stateDir
    ) {
      throw new Error('Unsafe authentication maintenance directory')
    }
    const { scheduleAuthMaintenance } = await import('./schedule')
    return signal.aborted
      ? undefined
      : scheduleAuthMaintenance({ store, services, stateDir, signal })
  }
  const ready = start().catch(() => {
    console.warn(
      '[orcad] Authentication maintenance unavailable. Check the private profile directory.'
    )
  })
  registerCleanup(async () => {
    controller.abort()
    const stop = await ready
    if (stop) {
      await stop()
    }
  })
}
