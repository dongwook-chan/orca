import { readFile } from 'node:fs/promises'
import { withTimeoutResult } from '../../../shared/concurrency/promise-timeout-fallback'
import { join } from 'node:path'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import { switchDestinationBlock } from '../../../shared/agent-accounts/switch-destination'
import type {
  ProviderRateLimits,
  UsageReadingAccount
} from '../../../shared/agent-usage/rate-limits/rate-limit-types'
import { codexAuthMatchesManagedAccount } from '../../codex-accounts/credentials/codex-auth-identity'
import { hasStoredCodexSubscription } from '../../codex-accounts/credentials/managed-codex-auth-readiness'
import { readCredentialPathsFingerprint } from '../../rate-limits/service/credential-change-fingerprint'
import { hostSelectionId } from './host-account-mutation-queue'
import { CodexExternalHistory, MAX_GAP } from './codex-external-history'
import { knownWindow, trustedLaunchReading } from './managed-launch-usage'

type Settings = Pick<
  GlobalSettings,
  | 'automaticAccountSwitchStrategy'
  | 'automaticAccountSwitching'
  | 'codexManagedAccounts'
  | 'activeCodexManagedAccountId'
  | 'activeCodexManagedAccountIdsByRuntime'
>
type Sample = { at: number; reset: number; used: number; fingerprint: string }
type Attempt = { sample?: Sample }
const LEAD = 10 * 60_000

export class CodexExternalUsage {
  private readonly attempts = new Map<string, Attempt>()
  private enabled = false
  private active: string | null = null
  private accounts = new Map<string, Settings['codexManagedAccounts'][number]>()
  private idleSince = Infinity
  private epoch?: string
  private activity?: () => string | undefined
  readonly history: CodexExternalHistory

  constructor(file: string, settings: Settings) {
    this.history = new CodexExternalHistory(file)
    this.configure(settings)
  }

  configure(settings: Settings) {
    this.interrupt()
    this.enabled =
      settings.automaticAccountSwitching === true &&
      settings.automaticAccountSwitchStrategy === 'external-usage'
    this.active = hostSelectionId('codex', settings)
    const noPauses = new Set<string>()
    const accounts = settings.codexManagedAccounts.filter(
      (a) =>
        !switchDestinationBlock(a, noPauses) &&
        Number.isSafeInteger(a.createdAt) &&
        Number.isSafeInteger(a.lastAuthenticatedAt) &&
        (a.signedOutAt === undefined || a.signedOutAt < a.lastAuthenticatedAt)
    )
    this.accounts = new Map(accounts.map((a) => [a.id, a]))
    this.history.reconcile(accounts)
    this.history.prune(Date.now())
    this.quiet(Date.now())
  }

  bindActivity(read: () => string | undefined) {
    this.activity = read
    this.interrupt()
    this.quiet(Date.now())
  }

  interrupt() {
    this.attempts.clear()
    this.epoch = undefined
    this.idleSince = Infinity
  }

  private quiet(now: number) {
    let next
    try {
      next = this.activity?.()
    } catch {
      next = undefined
    }
    if (!next || next !== this.epoch || now < this.idleSince) {
      this.interrupt()
      this.epoch = next
      this.idleSince = next ? now : Infinity
    }
    return !!next && now - this.idleSince >= LEAD
  }

  // Consume the predecessor before any fallible lookup. Only an accepted result can replace it.
  begin(id = this.active) {
    if (!this.enabled || !id) {
      return
    }
    const started = Date.now()
    const account = this.accounts.get(id)
    if (!account || !this.quiet(started)) {
      return
    }
    const previous = this.attempts.get(id)?.sample
    const attempt: Attempt = {}
    this.attempts.set(id, attempt)
    return async (home: string | null, slot?: UsageReadingAccount) => {
      if (
        !home ||
        home !== account.managedHomePath ||
        slot?.accountId !== id ||
        slot.runtime !== 'host' ||
        slot.wslDistro !== null ||
        this.attempts.get(id) !== attempt
      ) {
        return
      }
      const path = join(home, 'auth.json')
      const fingerprint = await readCredentialPathsFingerprint([path])
      if (fingerprint === 'missing' || fingerprint === 'unreadable') {
        return
      }
      return async (reading: ProviderRateLimits) => {
        const at = reading.updatedAt
        const now = Date.now()
        const weekly = reading.weekly
        if (
          at < started ||
          !trustedLaunchReading('codex', account, reading, now) ||
          !reading.usageMetadata?.attemptedAccount ||
          reading.usageMetadata.retryAtMs !== undefined ||
          reading.usageMetadata.authProvenance !== undefined ||
          !knownWindow(weekly, 10080, now, at) ||
          !weekly.resetsAt ||
          this.attempts.get(id) !== attempt
        ) {
          return
        }
        try {
          const auth = await withTimeoutResult(readFile(path, 'utf8'), 1000)
          if (
            !auth.ok ||
            !hasStoredCodexSubscription(auth.value) ||
            !codexAuthMatchesManagedAccount(auth.value, account, null) ||
            (await readCredentialPathsFingerprint([path])) !== fingerprint
          ) {
            return
          }
        } catch {
          return
        }
        await this.history.ready
        if (!this.quiet(Date.now()) || this.attempts.get(id) !== attempt) {
          return
        }
        const used = weekly.usedPercent
        const reset = weekly.resetsAt
        attempt.sample = { at, reset, used, fingerprint }
        if (
          previous &&
          previous.reset === reset &&
          previous.fingerprint === fingerprint &&
          previous.used < 100 &&
          used >= previous.used &&
          at > previous.at &&
          at - previous.at <= MAX_GAP
        ) {
          this.history.add(id, [previous.at, at, used - previous.used])
        }
      }
    }
  }

  stop() {
    this.enabled = false
    this.interrupt()
    this.activity = undefined
    this.history.stop()
  }
}
