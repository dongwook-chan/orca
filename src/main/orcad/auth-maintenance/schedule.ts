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
  const active = new Map<string, Promise<void>>()
  const { signal, store } = host
  let nextScan = 0

  function launch(name: string, task: () => Promise<void>): void {
    if (signal.aborted || active.has(name)) {
      return
    }
    const running = task()
      .catch(() => {
        if (!signal.aborted) {
          console.warn(`[orcad] Authentication maintenance failed (${name}). Will retry.`)
        }
      })
      .finally(() => active.delete(name))
    active.set(name, running)
  }

  const publish = () => launch('backup', () => backup.run())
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
    const pending = pendingRestores(host)
    if (pending.length) {
      const results = await Promise.allSettled(
        pending.map((item) => alerts.notify(item, 'restore-required'))
      )
      if (results.some((result) => result.status === 'rejected')) {
        throw new Error('Undelivered security setting alert')
      }
      return
    }
    if (!nextScan) {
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

  async function review(): Promise<void> {
    if (Date.now() >= nextScan) {
      const started = Date.now()
      await monitor.scan()
      nextScan = started + 5 * minute
    }
    if (process.env.ORCA_AUTH_ALERTS_CONFIG) {
      const open = await monitor.openIncidents()
      launch('alerts', async () => {
        const results = await Promise.allSettled(open.map(notify))
        if (results.some((result) => result.status === 'rejected')) {
          throw new Error('Undelivered authentication alert')
        }
      })
    }
    if (process.env.ORCA_AUTH_RECOVERY_CONFIG) {
      launch('recovery', recover)
    }
  }

  const tick = () => {
    publish()
    if (process.env.ORCA_AUTH_RECOVERY_CONFIG && (!nextScan || active.has('monitor'))) {
      launch('recovery', recover)
    }
    launch('monitor', review)
  }
  const timer = setInterval(tick, minute)
  timer.unref()
  tick()
  return async () => {
    clearInterval(timer)
    unsubscribe()
    unsubscribeNative()
    await Promise.all(active.values())
  }
}
