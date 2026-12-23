import { createHash } from 'node:crypto'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { json, missing, readPrivate } from '../backup/files'
import { z } from 'zod'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import { writeDurableSecureJsonFile } from '../../../../shared/secure-storage/secure-file-async-write'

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
        profileId: z.literal('DefaultProfile').optional(),
        openProfileWindow: z.boolean().optional(),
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

export async function configFrom(path: string): Promise<RecoveryConfig> {
  const config = Config.parse(json(await readPrivate(path, 1024 * 1024)))
  if (
    new Set(config.accounts.map((account) => account.accountId)).size !== config.accounts.length
  ) {
    throw new Error('Ambiguous recovery account')
  }
  return config
}

export async function recoveryDir(root: string): Promise<string> {
  const dir = join(root, 'recovery')
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const stat = await lstat(dir)
  if (
    !stat.isDirectory() ||
    stat.uid !== process.getuid?.() ||
    stat.mode & 0o077 ||
    (await realpath(dir)) !== dir
  ) {
    throw new Error('Unsafe recovery directory')
  }
  return dir
}

export async function journal(path: string) {
  const bytes = await readPrivate(path, 1024 * 1024).catch((error: unknown) => {
    if (!missing(error)) {
      throw error
    }
    return null
  })
  const state: z.infer<typeof Journal> = bytes
    ? Journal.parse(json(bytes))
    : { attempts: [], restored: [] }
  return {
    has: (kind: keyof typeof state, key: string) => state[kind].includes(key),
    async record(kind: keyof typeof state, key: string) {
      state[kind].push(key)
      if (!(await writeDurableSecureJsonFile(path, state))) {
        throw new Error('Cannot persist recovery state')
      }
    }
  }
}

export function incidentKey(accountId: string, incidentId: string): string {
  return createHash('sha256')
    .update(JSON.stringify([accountId, incidentId]))
    .digest('hex')
}
