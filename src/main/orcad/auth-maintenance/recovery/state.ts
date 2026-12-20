import { createHash } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync
} from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { z } from 'zod'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import { writeFileAtomically } from '../../../filesystem/atomic-file-publication'

const Config = lazyZodSchema(() => {
  const name = z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\p{Cc}]+$/u)
  const id = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/)
  return z.strictObject({
    expectedHostname: name,
    expectedUser: name,
    accounts: z.array(
      z.strictObject({
        accountId: id,
        email: z.email().toLowerCase(),
        providerAccountId: id,
        workspaceAccountId: id,
        profile: name,
        flow: z.enum(['device', 'oauth']),
        restore: z
          .strictObject({ incidentId: name, detectedAt: z.number().int().positive() })
          .optional()
      })
    )
  })
})

export type RecoveryConfig = z.infer<typeof Config>
export type Account = RecoveryConfig['accounts'][number]

const Journal = lazyZodSchema(() => {
  const entries = z.array(z.string().regex(/^[a-f0-9]{64}$/))
  return z.strictObject({ attempts: entries, restored: entries })
})

function readPrivateJson(path: string): unknown {
  if (!isAbsolute(path) || realpathSync(path) !== path) {
    throw new Error('Expected a canonical absolute file path')
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = fstatSync(fd)
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      stat.mode & 0o077 ||
      stat.size > 1024 * 1024
    ) {
      throw new Error('Unsafe recovery file')
    }
    return JSON.parse(readFileSync(fd, 'utf8'))
  } finally {
    closeSync(fd)
  }
}

export function configFrom(path: string): RecoveryConfig {
  const config = Config.parse(readPrivateJson(path))
  if (
    new Set(config.accounts.map((account) => account.accountId)).size !== config.accounts.length
  ) {
    throw new Error('Ambiguous recovery account')
  }
  return config
}

export function recoveryDir(root: string): string {
  const dir = join(root, 'recovery')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    realpathSync(dir) !== dir
  ) {
    throw new Error('Unsafe recovery directory')
  }
  return dir
}

export function journal(path: string) {
  const state: z.infer<typeof Journal> = lstatSync(path, { throwIfNoEntry: false })
    ? Journal.parse(readPrivateJson(path))
    : { attempts: [], restored: [] }
  return {
    has: (kind: keyof typeof state, key: string) => state[kind].includes(key),
    record(kind: keyof typeof state, key: string) {
      state[kind].push(key)
      writeFileAtomically(path, JSON.stringify(state), { mode: 0o600 })
    }
  }
}

export function incidentKey(accountId: string, incidentId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([accountId, incidentId]))
    .digest('hex')
}
