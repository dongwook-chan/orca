import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import { inCredentialFileOrder, stageCredentialFile } from '../../../credentials/credential-file-io'
import type { AuthHost, AuthIncident, AuthTarget, AuthVerdict } from '../contract'

const historySchema = lazyZodSchema(() =>
  z.array(
    z.strictObject({
      provider: z.enum(['codex', 'antigravity']),
      accountId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
      surface: z.literal('cli'),
      incidentId: z.uuid(),
      detectedAt: z.int().nonnegative(),
      resolution: z
        .strictObject({
          reason: z.enum(['recovered', 'removed']),
          at: z.int().nonnegative()
        })
        .optional()
    })
  )
)
type Entry = z.infer<typeof historySchema>[number]

async function readHistory(directory: string, path: string): Promise<Entry[]> {
  if (!isAbsolute(directory)) {
    throw new Error('Expected a private absolute monitor path')
  }
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const dir = await lstat(directory)
  const uid = process.getuid?.()
  if (!dir.isDirectory() || (uid !== undefined && (dir.uid !== uid || dir.mode & 0o077))) {
    throw new Error('Unsafe auth monitor directory')
  }
  const file = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return null
    }
    throw error
  })
  if (!file) {
    return []
  }
  if (
    !file.isFile() ||
    file.nlink !== 1 ||
    (uid !== undefined && (file.uid !== uid || file.mode & 0o077))
  ) {
    throw new Error('Unsafe auth monitor file')
  }
  const contents = await readFile(path, 'utf8')
  try {
    const history = historySchema.parse(JSON.parse(contents))
    const active = new Set<string>()
    for (const entry of history) {
      if (entry.provider === 'antigravity' && entry.accountId !== 'native') {
        throw new Error('Invalid native login')
      }
      if (!entry.resolution) {
        const key = `${entry.provider}/${entry.accountId}`
        if (active.has(key)) {
          throw new Error('Duplicate open incident')
        }
        active.add(key)
      }
    }
    return history
  } catch {
    throw new Error('Invalid auth monitor history')
  }
}

type Observation = AuthTarget & { verdict: AuthVerdict; at: number }

// orcad owns the profile lock. Serialize publication across scanners and recovery/alert checks.
export function reconcileHistory(
  host: AuthHost,
  registered: () => Set<string>,
  observation?: Observation
): Promise<AuthIncident[]> {
  const directory = join(host.stateDir, 'monitor')
  const path = join(directory, 'incidents.json')
  return inCredentialFileOrder(path, async () => {
    const history = await readHistory(directory, path)
    const ids = registered()
    let changed = false
    let matched = false
    const open: AuthIncident[] = []
    for (const entry of history) {
      if (entry.resolution) {
        continue
      }
      const { provider, accountId, incidentId, detectedAt } = entry
      const same = observation?.provider === provider && observation.accountId === accountId
      matched ||= same
      if (provider === 'codex' && !ids.has(accountId)) {
        entry.resolution = { reason: 'removed', at: Date.now() }
      } else if (same && observation?.verdict === 'valid') {
        entry.resolution = { reason: 'recovered', at: observation.at }
      } else {
        open.push({ provider, accountId, incidentId, detectedAt })
        continue
      }
      changed = true
    }
    if (
      !matched &&
      observation?.verdict === 'rejected' &&
      (observation.provider === 'antigravity' || ids.has(observation.accountId))
    ) {
      const { provider, accountId, at } = observation
      const incident = { provider, accountId, incidentId: randomUUID(), detectedAt: at }
      history.push({ ...incident, surface: 'cli' })
      open.push(incident)
      changed = true
    }
    if (changed) {
      if (!(await stageCredentialFile(path, JSON.stringify(history), { durable: true }))) {
        throw new Error('Cannot persist authentication history')
      }
    }
    return open
  })
}
