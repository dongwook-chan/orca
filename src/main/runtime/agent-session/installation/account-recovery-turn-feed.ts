import {
  afterRecovery,
  managedEvidence,
  type Stop
} from '../../../../shared/agent-accounts/reserve-evidence'
import { getObservedAccountUsage } from '../../../../shared/agent-usage/rate-limits/account-usage-observations'
import type { OrderedAccountProvider as MP } from '../../../../shared/agent-accounts/provider-account-order'
import type { AgentSessionRecord } from '../../../../shared/agent-session/lifecycle/agent-session-record'
import type { GlobalSettings } from '../../../../shared/settings/global-settings-types'
import { HOST_SYSTEM_DEFAULT_USAGE_IDS } from '../../../../shared/agent-accounts/host-system-default-usage'
import { isFableModel } from '../../../../shared/agent-accounts/next-account-in-order'
import {
  activeCooldownKeys,
  clearFallbackCooldownAfterSuccess,
  clearFallbackCooldownsAfterReadings,
  effectiveProviderCooldowns,
  hasActiveFallbackCooldown,
  recoveryTrackerKey,
  recoveryTrackerLookupKeys,
  roomReadingAt
} from '../../../../shared/settings/account-fallback-cooldowns'
import type { AutomaticAccountSwitchProvider } from '../../../../shared/settings/host-owned-settings'
import { CLAUDE_NON_SUBSCRIPTION_ENV } from '../../../claude/structured/lifecycle/claude-structured-acquisition-message'
import type { RateLimitService } from '../../../rate-limits/service/rate-limit-service'
import type { StructuredAgentSessionHost } from '../../../native-chat/agent-session-wire/host/structured-agent-session-host'
type Cooldowns = Partial<
  Pick<
    GlobalSettings,
    | 'accountCooldowns'
    | 'accountFallbackCooldowns'
    | 'confirmedAccountStops'
    | 'claudeManagedAccounts'
    | 'codexManagedAccounts'
  >
>
type UsageReader = Pick<RateLimitService, 'cachedAccountUsage'> &
  Partial<Pick<RateLimitService, 'onUsageRevision'>>
export type AccountRecoveryOptions = {
  noteRecovered?: (p: MP, key: string, at: number) => void
  isNonSubscription?: (p: MP) => boolean
  rateLimitsSource?: {
    usageRateLimits(): RateLimitService | null
    onRateLimits: Set<(service: RateLimitService) => void>
  }
}
type Seen = [run: number | null, idle: number, start: number | null, paused: boolean, turn?: string]
export function createHostAccountRecovery(
  settings: () => Cooldowns,
  launchEnv: (p: MP) => Readonly<Record<string, string | undefined>>,
  rateLimitsSource?: AccountRecoveryOptions['rateLimitsSource']
) {
  // In-memory only: after restart, a still-open guessed cut re-arms until the next recovery reading.
  const recoveredAt = new Map<string, number>()
  const obs = (p: MP) => rateLimitsSource?.usageRateLimits()?.cachedAccountUsage(p, true)
  const noteRecovered = (p: MP, key: string, at: number) => {
    if (Number.isFinite(at)) {
      const id = `${p}:${recoveryTrackerKey(p, key)}`
      recoveredAt.set(id, Math.max(recoveredAt.get(id) ?? -Infinity, at))
      if (recoveredAt.size > 64) {
        recoveredAt.delete(recoveredAt.keys().next().value!)
      }
    }
  }
  return {
    hasRecoveredAfter: (p: MP, key: string, since: number) => {
      const keys = recoveryTrackerLookupKeys(p, key)
      if (keys.some((k) => (recoveredAt.get(`${p}:${k}`) ?? -Infinity) > since)) {
        return true
      }
      const at = roomReadingAt(obs(p), p, key, since)
      return at !== undefined && (noteRecovered(p, keys[0], at), true)
    },
    activeCooldownKeys: (p: AutomaticAccountSwitchProvider, now: number) =>
      activeCooldownKeys(settings(), p, obs, now),
    readCooldowns: (p: string) =>
      p === 'claude' || p === 'codex'
        ? effectiveProviderCooldowns(settings(), p, obs, Date.now())
        : p === 'antigravity' || p === 'devin' || p === 'opencode'
          ? settings().accountCooldowns?.[p]
          : undefined,
    options: {
      noteRecovered,
      isNonSubscription: (p) => {
        const env = p === 'claude' ? launchEnv(p) : undefined
        return Boolean(
          env &&
          CLAUDE_NON_SUBSCRIPTION_ENV.some((n) => (n in env ? env[n] : process.env[n])?.trim())
        )
      },
      rateLimitsSource
    } satisfies AccountRecoveryOptions
  }
}
function recoveredStops(s: Cooldowns, p: MP, read: (stop: Stop) => number | undefined) {
  const stops = s.confirmedAccountStops?.[p]
  if (!stops?.length) {
    return
  }
  const next = afterRecovery(stops, (stop) => ('at' in stop ? read(stop) : undefined))
  return next === stops
    ? undefined
    : { confirmedAccountStops: { ...s.confirmedAccountStops, [p]: next } }
}

export function createAccountRecoveryDeps(
  settings: () => Cooldowns,
  rateLimits: () => UsageReader | null,
  updateSettings: ((patch: Partial<GlobalSettings>) => void) | undefined,
  options?: AccountRecoveryOptions
) {
  const sweep = (s: UsageReader) => {
    for (const p of ['claude', 'codex'] as const) {
      const st = settings()
      const now = Date.now()
      const fallback = hasActiveFallbackCooldown(st, p, now)
      if (!fallback && !st.confirmedAccountStops?.[p]?.some((stop) => 'at' in stop)) {
        continue
      }
      const obs = s.cachedAccountUsage(p, true)
      const patch = fallback
        ? clearFallbackCooldownsAfterReadings(st, p, obs, (k, at) =>
            options?.noteRecovered?.(p, k, at)
          )
        : undefined
      const roster = p === 'claude' ? st.claudeManagedAccounts : st.codexManagedAccounts
      const recovered = recoveredStops(st, p, (stop) => {
        const account = roster?.find((a) => a.id === stop.id && a.createdAt === stop.createdAt)
        if (!account) {
          return
        }
        const reading = getObservedAccountUsage(obs, {
          accountId: stop.id,
          runtime: 'host',
          wslDistro: null
        })
        const evidence = managedEvidence(p, stop.scope, account, reading, now)
        return evidence.recovered ? evidence.updatedAt : undefined
      })
      if (patch || recovered) {
        updateSettings?.({ ...patch, ...recovered })
      }
    }
  }
  return {
    noteTurnSucceeded: (
      rec: Pick<AgentSessionRecord, 'provider' | 'launchedAccount'> & {
        location: { wslDistro: string | null }
        options?: { model?: string }
      },
      at: number
    ) => {
      try {
        const { provider: p, launchedAccount: acc } = rec
        if (
          (p !== 'claude' && p !== 'codex') ||
          rec.location.wslDistro !== null ||
          options?.isNonSubscription?.(p)
        ) {
          return
        }
        const key =
          acc?.route === 'managed' && acc.accountId
            ? acc.accountId
            : acc?.route === 'system'
              ? HOST_SYSTEM_DEFAULT_USAGE_IDS[p]
              : undefined
        if (key !== undefined) {
          const mb = isFableModel(rec.options?.model) ? 'c.fableWeekly' : 'c.ordinaryWeekly'
          const tk = p === 'claude' ? recoveryTrackerKey(p, key, mb) : key
          const ck = recoveryTrackerKey(p, key, p === 'claude' ? 'c.credits' : 'x.credits')
          for (const k of tk === key ? [key, ck] : [key, tk, ck]) {
            options?.noteRecovered?.(p, k, at)
          }
          const st = settings()
          const patch = clearFallbackCooldownAfterSuccess(st, p, tk, at)
          const scope = p === 'codex' ? 'all' : mb === 'c.fableWeekly' ? 'fable' : 'ordinary'
          const recovered =
            acc?.route === 'managed'
              ? recoveredStops(st, p, (stop) =>
                  stop.id === key && stop.scope === scope && at >= stop.createdAt ? at : undefined
                )
              : undefined
          if (patch || recovered) {
            updateSettings?.({ ...patch, ...recovered })
          }
        }
      } catch (error) {
        console.warn('[accounts] Fallback cooldown recovery failed:', error)
      }
    },
    subscribeFallbackCooldownUsageRecovery: () => {
      if (!updateSettings) {
        return () => {}
      }
      const src = options?.rateLimitsSource
      let stop: (() => void) | undefined
      const bind = (s: UsageReader | null) => {
        stop?.()
        stop = s ? (sweep(s), s.onUsageRevision?.(() => sweep(s))) : undefined
      }
      bind(src ? src.usageRateLimits() : rateLimits())
      src?.onRateLimits.add(bind)
      return () => (src?.onRateLimits.delete(bind), stop?.())
    }
  }
}
export function subscribeAccountRecoveryFeed(
  host: Pick<StructuredAgentSessionHost, 'subscribeTurnCompletions'>,
  store: { hostId: string; getRecord: (sessionId: string) => AgentSessionRecord | null },
  noteTurnSucceeded: ((record: AgentSessionRecord, startedAt: number) => void) | undefined,
  subscribeUsageRecovery?: () => () => void
): () => void {
  const seen = new Map<string, Seen>()
  const stopTurns = noteTurnSucceeded
    ? host.subscribeTurnCompletions({
        id: 'host-account-recovery',
        includeHeld: true,
        onObserved: (id, running, awaiting = false) => {
          const c = seen.get(id)
          if (running && (!c || c[0] === null)) {
            const r = c?.[3] ? (c[2] ?? c[1]) : null
            seen.set(id, [c ? (r ?? Date.now()) : 0, c?.[1] ?? 0, r, false, c?.[4]])
          } else if (!running && (!c || c[0] !== null || c[3] !== awaiting)) {
            const idle = !c ? (awaiting ? 0 : Date.now()) : awaiting ? c[1] : Date.now()
            const prev = c ? (c[0] === null && !c[3] ? c[1] : (c[2] ?? c[0] ?? c[1])) : null
            seen.set(id, [null, idle, c ? prev : awaiting ? 0 : null, awaiting, c?.[4]])
          }
        },
        onClosed: (id) => seen.delete(id),
        emit: (event) => {
          const comp = event.type === 'completion' ? event.completion : null
          const c = comp ? seen.get(comp.sessionId) : undefined
          if (!comp || c?.[4] === comp.turnId) {
            return
          }
          const idle = c && c[0] !== null ? c[1] : Date.now()
          seen.set(comp.sessionId, [c?.[0] ?? null, idle, null, c?.[3] ?? false, comp.turnId])
          const rec = comp.outcome === 'success' ? store.getRecord(comp.sessionId) : null
          const at =
            rec?.location.executionHostId === store.hostId
              ? Math.max(c?.[2] ?? c?.[1] ?? 0, rec.createdAt ?? 0)
              : 0
          if (rec && at > 0) {
            noteTurnSucceeded(rec, at)
          }
        }
      })
    : undefined
  const stopUsage = subscribeUsageRecovery?.()
  return () => (stopTurns?.(), stopUsage?.(), seen.clear())
}
