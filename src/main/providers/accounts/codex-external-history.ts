import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import type { CodexManagedAccount } from '../../../shared/agent-accounts/managed-account-types'
import { AtomicSnapshotWriter } from '../../persistence/atomic-snapshot-writer'

const HOUR = 3_600_000
const WEEK = 168 * HOUR
export const MAX_GAP = 90 * 60_000
const MAX_INTERVALS = 4096
const MAX_ACCOUNTS = 64

type Interval = [start: number, end: number, points: number]

function validInterval(row: unknown, previousEnd: number): row is Interval {
  if (!Array.isArray(row) || row.length !== 3) {
    return false
  }
  const [start, end, points] = row
  return (
    Number.isSafeInteger(start) &&
    Number.isSafeInteger(end) &&
    start >= previousEnd &&
    end > start &&
    end - start <= MAX_GAP &&
    Number.isFinite(points) &&
    points >= 0 &&
    points <= 100
  )
}

function key(account: CodexManagedAccount): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        account.id,
        account.createdAt,
        account.lastAuthenticatedAt,
        account.managedHomePath,
        account.providerAccountId,
        account.workspaceAccountId
      ])
    )
    .digest('hex')
}

export class CodexExternalHistory {
  private readonly writer: AtomicSnapshotWriter
  private readonly rows = new Map<string, Interval[]>()
  private keys = new Map<string, string>()
  private restoreKeys?: Set<string>
  private revision = 0
  private stopped = false
  private nextPrune = 0
  private dirty = false
  private timer?: ReturnType<typeof setTimeout>
  readonly ready: Promise<void>

  constructor(file: string) {
    this.writer = new AtomicSnapshotWriter(() => file, { fileMode: 0o600, skipUnchanged: true })
    this.ready = this.restore(file)
  }

  private async restore(file: string) {
    try {
      const info = await stat(file)
      if (info.size > 16 * 1024 * 1024 || !info.isFile()) {
        return
      }
      const saved: unknown = JSON.parse(await readFile(file, 'utf8'))
      if (this.stopped || !Array.isArray(saved)) {
        return
      }
      const allowed = this.restoreKeys ?? new Set<string>()
      for (const entry of saved.slice(0, MAX_ACCOUNTS)) {
        if (!Array.isArray(entry) || !allowed.has(entry[0]) || !Array.isArray(entry[1])) {
          continue
        }
        const intervals: Interval[] = []
        for (const row of entry[1].slice(-MAX_INTERVALS)) {
          if (!validInterval(row, intervals.at(-1)?.[1] ?? 0)) {
            intervals.length = 0
            break
          }
          intervals.push(row)
        }
        if (intervals.length) {
          this.rows.set(entry[0], intervals)
        }
      }
      this.revision++
      this.writer.primeCommittedContent(JSON.stringify(saved))
      this.prune(Date.now())
      if (this.rows.size !== saved.length) {
        this.changed()
      }
    } catch {
      // An absent or unreadable cache supplies no evidence.
    } finally {
      this.restoreKeys?.clear()
    }
  }

  reconcile(accounts: readonly CodexManagedAccount[]) {
    const next = new Map(accounts.slice(0, MAX_ACCOUNTS).map((a) => [a.id, key(a)]))
    if (this.keys.size !== next.size || [...next].some(([id, k]) => this.keys.get(id) !== k)) {
      this.revision++
    }
    this.keys = next
    const keep = new Set(this.keys.values())
    // A login removed while the file is loading cannot reclaim its old spans by reappearing.
    this.restoreKeys ??= keep
    for (const id of this.restoreKeys) {
      if (!keep.has(id)) {
        this.restoreKeys.delete(id)
      }
    }
    for (const id of this.rows.keys()) {
      if (!keep.has(id)) {
        this.rows.delete(id)
        this.changed()
      }
    }
  }

  add(id: string, row: Interval) {
    const k = this.keys.get(id)
    if (!k || this.stopped) {
      return
    }
    if (row[1] >= this.nextPrune) {
      this.prune(row[1])
    }
    const rows = this.rows.get(k) ?? []
    if (!validInterval(row, rows.at(-1)?.[1] ?? 0)) {
      return
    }
    rows.push(row)
    if (rows.length > MAX_INTERVALS) {
      rows.shift()
    }
    this.rows.set(k, rows)
    this.changed()
  }

  prune(now: number) {
    this.nextPrune = now + HOUR
    for (const [id, rows] of this.rows) {
      if (rows[0][0] >= now - WEEK && (rows.at(-1)?.[1] ?? Infinity) <= now) {
        continue
      }
      const keep = rows.filter(([start, end]) => start >= now - WEEK && end <= now)
      if (keep.length) {
        this.rows.set(id, keep)
      } else {
        this.rows.delete(id)
      }
      this.changed()
    }
  }

  ranking(now: number) {
    this.prune(Math.max(now, Date.now()))
    const revision = this.revision
    const rates = new Map<string, number>()
    let expires = Infinity
    for (const [id, k] of this.keys) {
      let points = 0
      let ms = 0
      for (const [start, end, delta] of this.rows.get(k) ?? []) {
        if (end > now) {
          expires = Math.min(expires, end)
          continue
        }
        expires = Math.min(expires, start + WEEK + 1)
        ms += end - start
        points += delta
      }
      if (ms >= 6 * HOUR) {
        rates.set(id, (points * HOUR) / ms)
      }
    }
    const measured = [...rates.values()].sort((a, b) => a - b)
    const middle = Math.floor(measured.length / 2)
    const median = measured.length
      ? (measured[middle] + measured[Math.floor((measured.length - 1) / 2)]) / 2
      : 0
    return {
      score: (id: string) => rates.get(id) ?? median,
      current: (at: number) =>
        !this.stopped && revision === this.revision && at >= now && at < expires
    }
  }

  private serialize = () => JSON.stringify([...this.rows])

  private changed() {
    this.dirty = true
    this.revision++
    if (!this.timer && !this.stopped) {
      this.timer = setTimeout(() => {
        this.timer = undefined
        void this.writer.write(this.serialize).catch(() => this.changed())
      }, 5 * 60_000)
      this.timer.unref?.()
    }
  }

  stop() {
    this.stopped = true
    clearTimeout(this.timer)
    this.writer.close()
    if (this.dirty) {
      try {
        this.writer.writeSync(this.serialize)
      } catch {
        console.warn('[accounts] Could not save Codex usage estimates.')
      }
    }
  }
}
