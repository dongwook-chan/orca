import type { ProviderRateLimits, RateLimitRuntimeTarget } from './rate-limit-types'

export type CodexWindowTarget = RateLimitRuntimeTarget & {
  accountId: string
  accountRevision: number
}

export type CodexWindowRequest = { requestId: string; targets: CodexWindowTarget[] }
export type CodexWindowOutcome = 'confirmed' | 'unconfirmed' | 'failed' | 'skipped'
export type CodexWindowProgress = {
  stage: 'checking' | 'sending' | 'verifying' | 'done'
  results: { accountId: string; outcome: CodexWindowOutcome }[]
}

// Idle deadlines move with each measurement. A cached reading must never start its own clock.
export function codexWindowState(
  limits: ProviderRateLimits | null
): 'idle' | 'started' | 'unknown' {
  if (
    limits?.provider !== 'codex' ||
    limits.status !== 'ok' ||
    limits.error ||
    !Number.isFinite(limits.updatedAt) ||
    limits.updatedAt <= 0 ||
    limits.session?.windowMinutes !== 300
  ) {
    return 'unknown'
  }
  const { usedPercent, resetsAt } = limits.session
  if (
    !Number.isFinite(usedPercent) ||
    usedPercent < 0 ||
    usedPercent > 100 ||
    (resetsAt !== null && (!Number.isFinite(resetsAt) || resetsAt <= limits.updatedAt))
  ) {
    return 'unknown'
  }
  if (usedPercent > 0) {
    return 'started'
  }
  if (resetsAt === null) {
    return 'unknown'
  }
  const drift = resetsAt - limits.updatedAt - 300 * 60_000
  if (Math.abs(drift) <= 5_000) {
    return 'idle'
  }
  return drift < 0 ? 'started' : 'unknown'
}

export function canOpenCodexWindow(limits: ProviderRateLimits | null): boolean {
  if (!limits || codexWindowState(limits) !== 'idle') {
    return false
  }
  const meta = limits.usageMetadata
  return (
    !meta?.apiKeyBilling &&
    !meta?.failureKind &&
    !meta?.authFailureAccount &&
    !meta?.unverifiableOwner &&
    !meta?.ownerNotSetUp &&
    !meta?.signedOutAt &&
    [limits.weekly, limits.monthly].every(
      (window) => !window || (window.usedPercent >= 0 && window.usedPercent < 100)
    )
  )
}
