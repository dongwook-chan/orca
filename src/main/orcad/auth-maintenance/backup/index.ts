import { randomUUID } from 'node:crypto'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runProcess } from '@orca/process-host'
import { z } from 'zod'
import { isWslGuestProcessAsync } from '../../../wsl/filesystem/wsl-guest-windows-drive-path'
import type { AuthBackup, AuthHost } from '../contract'
import { age, checkCiphertext } from './age'
import { collect } from './collect'
import { directory, json, missing, readAt, readPrivate, requireSafe } from './files'
import { configSchema, sha256 } from './format'
import { github, repository, type GitHub } from './github'

const hour = 3600000

async function receipt(dir: string) {
  const bytes = await readAt(dir, 'receipt.json', 1024).catch((error) => {
    if (!missing(error)) {
      throw error
    }
    return null
  })
  if (!bytes) {
    return null
  }
  const hash = z.string().regex(/^[a-f0-9]{64}$/)
  return z
    .strictObject({ digest: hash, ciphertext: hash, checkedAt: z.number().int().nullable() })
    .parse(json(bytes))
}

async function record(dir: string, digest: string, ciphertext: string, checkedAt: number | null) {
  const temp = join(dir, randomUUID())
  try {
    await writeFile(temp, JSON.stringify({ digest, ciphertext, checkedAt }), {
      flag: 'wx',
      mode: 0o600,
      flush: true
    })
    await rename(temp, join(dir, 'receipt.json'))
  } finally {
    await rm(temp, { force: true })
  }
}

async function backup(
  host: AuthHost,
  path: string,
  dir: string,
  signal: AbortSignal,
  request: GitHub
) {
  const readConfig = async () => configSchema.parse(json(await readPrivate(path, 8192)))
  const config = await readConfig()
  const snapshot = await collect(host, config, signal)
  const digest = sha256(JSON.stringify([config, sha256(snapshot)]))
  const last = await receipt(dir)
  const elapsed = last?.checkedAt == null ? -1 : Date.now() - last.checkedAt
  if (last?.digest === digest && elapsed >= 0 && elapsed < hour) {
    return
  }

  const remote = repository(config.repo, signal, request)
  const { branch, current } = await remote.inspect()
  if (last?.digest === digest && last.ciphertext === current?.hash) {
    await record(dir, digest, last.ciphertext, Date.now())
    return
  }

  const encrypted = await age(snapshot, signal, config.recipients)
  checkCiphertext(encrypted)
  requireSafe(JSON.stringify(await readConfig()) === JSON.stringify(config))
  requireSafe(snapshot.equals(await collect(host, config, signal)))
  signal.throwIfAborted()
  const hash = sha256(encrypted)
  // A lost PUT response can be reconciled on the next run without a duplicate commit.
  await record(dir, digest, hash, null)
  await remote.publish(encrypted, branch, current?.sha)
  await record(dir, digest, hash, Date.now())
}

export function createAuthBackup(host: AuthHost, request: GitHub = github): AuthBackup {
  let running: Promise<void> | undefined
  async function attempt() {
    const path = process.env.ORCA_AUTH_BACKUP_CONFIG
    if (!path || host.signal.aborted) {
      return
    }
    const signal = AbortSignal.any([host.signal, AbortSignal.timeout(55000)])
    try {
      requireSafe(process.platform === 'linux' && !(await isWslGuestProcessAsync()))
      await directory(
        host.stateDir,
        async (root) => {
          await mkdir(join(root, 'backup'), { mode: 0o700 }).catch((error: unknown) => {
            if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) {
              throw error
            }
          })
        },
        true
      )
      await directory(
        join(host.stateDir, 'backup'),
        async (dir, fd) => {
          const lock = await runProcess({
            program: '/usr/bin/flock',
            args: ['-n', '-E', '75', '3'],
            env: {},
            cwd: '/',
            stdio: ['ignore', 'ignore', 'ignore', fd],
            timeoutMs: 3000,
            signal,
            launch: () => null
          })
          if (lock.code === 75) {
            return
          }
          requireSafe(lock.code === 0)
          await backup(host, path, dir, signal, request)
        },
        true
      )
    } catch {
      if (!host.signal.aborted) {
        throw new Error('Orca login backup failed. Will retry on the next run.')
      }
    }
  }
  return {
    run() {
      running ??= attempt().finally(() => {
        running = undefined
      })
      return running
    }
  }
}
