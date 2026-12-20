import type { Store } from '../../persistence/loading-store/store'
import type { ProviderAccountServices } from '../../providers/accounts/provider-account-services'

export type AuthTarget = { provider: 'codex' | 'antigravity'; accountId: string }
export type AuthVerdict = 'valid' | 'rejected' | 'unknown'
export type AuthIncident = AuthTarget & { incidentId: string; detectedAt: number }
export type AuthHost = {
  store: Store
  services: ProviderAccountServices
  stateDir: string
  signal: AbortSignal
}
export type AuthMonitor = {
  scan(): Promise<AuthIncident[]>
  verify(target: AuthTarget): Promise<AuthVerdict>
}
export type RecoveryResult = 'recovered' | 'pending' | 'manual' | 'restore-required'
export type AuthRecovery = {
  recover(incident: AuthIncident): Promise<RecoveryResult>
  maintenance(): Promise<void>
}
export type AuthAlerts = {
  notify(
    incident: AuthIncident,
    kind: 'rejected' | 'unresolved' | 'restore-required'
  ): Promise<void>
}
export type AuthBackup = { run(): Promise<void> }
