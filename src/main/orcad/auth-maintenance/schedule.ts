import { onAntigravityChatAuthChanged } from '../../antigravity/antigravity-chat-auth-method'
import { createAuthAlerts } from './alerts'
import { createAuthBackup } from './backup'
import type { AuthHost, AuthIncident } from './contract'
import { createAuthMonitor } from './monitor'
import { createAuthRecovery, pendingRestores } from './recovery'

const minute = 60_000

export function scheduleAuthMaintenance(host: AuthHost): () => Promise<void> {
  const monitor = createAuthMonitor(host)
  const recovery = createAuthRecovery(host, monitor)
  const alerts = createAuthAlerts(host, monitor)
  const backup = createAuthBackup(host)
  const cleanup: (() => void)[] = []
  const active = new Set<Promise<void>>()
  const { signal, store } = host
  let scanned = false
  let incidents = false

  function schedule(name: string, task: () => Promise<void>, period: () => number) {
    let timer: ReturnType<typeof setTimeout> | undefined
    let running = false
    let pending = false
    let failures = 0
    const run = () => {
      if (signal.aborted) {
        return
      }
      if (running) {
        pending = true
        return
      }
      clearTimeout(timer)
      running = true
      const operation = task()
        .then(
          () => {
            failures = 0
          },
          () => {
            if (!signal.aborted) {
              failures = Math.min(4, failures + 1)
              console.warn(`[orcad] Authentication maintenance failed (${name}). Will retry.`)
            }
          }
        )
        .finally(() => {
          running = false
          active.delete(operation)
          if (!signal.aborted) {
            const delay = failures ? minute * 2 ** (failures - 1) : pending ? 0 : period()
            pending = false
            if (Number.isFinite(delay)) {
              timer = setTimeout(run, delay)
              timer.unref()
            }
          }
        })
      active.add(operation)
    }
    cleanup.push(() => clearTimeout(timer))
    return run
  }

  const publish = process.env.ORCA_AUTH_BACKUP_CONFIG
    ? schedule(
        'backup',
        () => backup.run(),
        () => minute
      )
    : () => {}
  const unsubscribe = store.onSettingsChanged((changes) => {
    if (
      'codexManagedAccounts' in changes ||
      'activeCodexManagedAccountId' in changes ||
      'activeCodexManagedAccountIdsByRuntime' in changes
    ) {
      publish()
    }
  })
  const unsubscribeNative = onAntigravityChatAuthChanged(publish)

  async function notify(incident: AuthIncident): Promise<void> {
    try {
      await alerts.notify(incident, 'rejected')
    } finally {
      if (!signal.aborted && Date.now() - incident.detectedAt >= 10 * minute) {
        await alerts.notify(incident, 'unresolved')
      }
    }
  }

  async function recover(): Promise<void> {
    await recovery.maintenance()
    const pending = await pendingRestores(host)
    if (pending.length) {
      const results = await Promise.allSettled(
        pending.map((item) => alerts.notify(item, 'restore-required'))
      )
      if (results.some((result) => result.status === 'rejected')) {
        throw new Error('Undelivered security setting alert')
      }
      return
    }
    if (!scanned) {
      return
    }
    for (const item of await monitor.openIncidents()) {
      if (signal.aborted) {
        return
      }
      if (item.provider === 'codex') {
        await recovery.recover(item)
      }
    }
  }

  const retryWhileOpen = () => (incidents ? minute : Infinity)
  const send = schedule(
    'alerts',
    async () => {
      const open = await monitor.openIncidents()
      const results = await Promise.allSettled(open.map(notify))
      if (results.some((result) => result.status === 'rejected')) {
        throw new Error('Undelivered authentication alert')
      }
    },
    retryWhileOpen
  )
  const restore = schedule('recovery', recover, () => minute)
  const scan = schedule(
    'monitor',
    async () => {
      const open = await monitor.scan()
      scanned = true
      incidents = open.length > 0
      if (incidents && process.env.ORCA_AUTH_ALERTS_CONFIG) {
        send()
      }
      if (incidents && process.env.ORCA_AUTH_RECOVERY_CONFIG) {
        restore()
      }
    },
    () => 5 * minute
  )
  publish()
  if (process.env.ORCA_AUTH_RECOVERY_CONFIG) {
    restore()
  }
  scan()
  return async () => {
    for (const stop of cleanup) {
      stop()
    }
    unsubscribe()
    unsubscribeNative()
    await Promise.all(active)
  }
}
