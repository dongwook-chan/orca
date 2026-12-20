import type {
  CodexAccountSelectionTarget,
  NormalizedCodexAccountSelectionTarget
} from '../../../shared/agent-accounts/codex/codex-selection-lane'
import type {
  AntigravityAccountUsage,
  ProviderRateLimits,
  UsageReadingAccount
} from '../../../shared/agent-usage/rate-limits/rate-limit-types'
import {
  createEmptyUsageReadingsSnapshot,
  LOCAL_USAGE_READINGS_HOST_ID,
  type UsageReadingsSnapshot
} from '../../../shared/agent-usage/rate-limits/usage-readings-types'
import type { CodexExternalUsage } from '../../providers/accounts/codex-external-usage'
import type { UsageReadingsStore } from '../readings/usage-readings-store'
import type { InternalRateLimitState } from './service-types'
import { RateLimitServiceState } from './service-state'

export abstract class RateLimitServiceReadings extends RateLimitServiceState {
  codexExternalUsage?: CodexExternalUsage
  protected readingsStore: UsageReadingsStore | null = null

  protected async resolveCodexHome(
    target?: CodexAccountSelectionTarget,
    independent = false
  ): Promise<{
    skip: boolean
    homePath: string | null
    readingAccount?: UsageReadingAccount
  }> {
    if (independent && target?.runtime === 'host') {
      this.codexExternalUsage?.interrupt()
    }
    const resolution = await this.codexHomePathResolver?.(target)
    if (!resolution) {
      return { skip: false, homePath: null }
    }
    return resolution.kind === 'skip'
      ? { skip: true, homePath: null }
      : {
          skip: false,
          homePath: resolution.codexHomePath,
          readingAccount: resolution.readingAccount
        }
  }

  protected async prepareCodexHome(
    target: NormalizedCodexAccountSelectionTarget,
    disabled = false
  ) {
    const observe = target.runtime === 'host' ? this.codexExternalUsage?.begin() : undefined
    const home = disabled
      ? { skip: true, homePath: null, readingAccount: undefined }
      : await this.resolveCodexHome(target)
    const finish = observe && (await observe(home.homePath, home.readingAccount))
    return {
      ...home,
      observe:
        finish &&
        (async (reading: ProviderRateLimits | null, latest?: UsageReadingAccount) => {
          if (
            reading &&
            latest?.runtime === 'host' &&
            latest.wslDistro === null &&
            latest.accountId === home.readingAccount?.accountId
          ) {
            await finish(reading)
          }
        })
    }
  }

  protected resetUsageBackoff(provider: ProviderRateLimits['provider']): void {
    if (provider === 'codex') {
      this.codexExternalUsage?.interrupt()
    }
    this.activeFailureStreakByProvider[provider] = 0
  }

  setReadingsStore(store: UsageReadingsStore | null): void {
    this.readingsStore = store
  }

  getUsageReadings(hostId?: string): Promise<UsageReadingsSnapshot> {
    return this.readingsStore
      ? this.readingsStore.getSnapshot(hostId)
      : Promise.resolve(createEmptyUsageReadingsSnapshot())
  }

  deleteAccountReadings(
    provider: ProviderRateLimits['provider'],
    accountId: string,
    hostId = LOCAL_USAGE_READINGS_HOST_ID
  ): void {
    if (provider === 'antigravity') {
      this.antigravitySnapshotGeneration += 1
    }
    this.readingsStore?.deleteAccount(hostId, provider, accountId)
  }

  protected recordAntigravityReadings(
    accounts: readonly AntigravityAccountUsage[],
    readGeneration?: number
  ): void {
    // A removal that raced this read must not bring the removed account's readings back.
    if (readGeneration !== undefined && readGeneration !== this.antigravitySnapshotGeneration) {
      return
    }
    this.readingsStore?.recordAntigravityAccounts(LOCAL_USAGE_READINGS_HOST_ID, accounts)
  }

  protected recordUsageReading(
    limits: ProviderRateLimits | null | undefined,
    explicitAccountKey?: string | null
  ): void {
    this.readingsStore?.recordProviderLimits(
      LOCAL_USAGE_READINGS_HOST_ID,
      limits,
      explicitAccountKey
    )
  }

  protected override updateState(next: InternalRateLimitState): void {
    const previous = this.state
    super.updateState(next)
    if (!this.readingsStore) {
      return
    }
    const before = new Map(Object.entries(previous))
    for (const [key, limits] of Object.entries(next)) {
      if (limits !== before.get(key)) {
        this.recordUsageReading(limits)
      }
    }
  }
}
