import { createHash } from 'node:crypto'
import { z } from 'zod'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import { parseAntigravityNativeCredential } from '../../../antigravity/native-credential-codec'
import { readCodexAuthIdentity } from '../../../codex-accounts/credentials/codex-auth-identity'
import { requireSafe } from './files'

export const maxBytes = 960 * 1024
export const credentialLimit = 64 * 1024
export const sha256 = (bytes: string | Buffer): string =>
  createHash('sha256').update(bytes).digest('hex')

const id = lazyZodSchema(() => z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/))
const email = lazyZodSchema(() =>
  z
    .string()
    .max(320)
    .regex(/^[^\s@]+@[^\s@]+$/)
)
const native = lazyZodSchema(() =>
  z.union([
    z.strictObject({ accountId: z.literal('native'), email }),
    z.strictObject({
      accountId: z.literal('native'),
      refreshTokenSha256: z.string().regex(/^[a-f0-9]{64}$/)
    })
  ])
)

export const configSchema = lazyZodSchema(() =>
  z
    .strictObject({
      repo: z.string().regex(/^[a-zA-Z0-9-]{1,39}\/[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,99}$/),
      recipients: z
        .array(z.string().regex(/^age1[ac-hj-np-z02-9]{58}$/))
        .min(1)
        .max(8),
      codex: z.union([z.literal('all'), z.array(id).max(64)]),
      antigravity: native.nullable()
    })
    .refine(
      ({ codex, antigravity }) =>
        codex === 'all' ||
        ((codex.length > 0 || antigravity !== null) && new Set(codex).size === codex.length)
    )
)

export type BackupConfig = z.infer<typeof configSchema>

const token = lazyZodSchema(() => z.string().min(1).regex(/^\S+$/))
const codex = lazyZodSchema(() =>
  z.object({
    id,
    email,
    providerAccountId: token.nullish(),
    workspaceAccountId: token.nullish(),
    auth: z.object({
      auth_mode: z.enum(['chatgpt', 'chatgptAuthTokens']).optional(),
      OPENAI_API_KEY: z.null().optional(),
      last_refresh: z.string().nullish(),
      tokens: z.object({
        access_token: token,
        refresh_token: token,
        id_token: token,
        account_id: token.nullish()
      })
    })
  })
)

const googleToken = lazyZodSchema(() =>
  z.object({
    access_token: token,
    refresh_token: token,
    token_type: z.string().optional(),
    expiry: z.string().optional(),
    expires_in: z.number().optional(),
    id_token: token.nullish(),
    id_token_email: email.nullish()
  })
)

const snapshot = lazyZodSchema(() =>
  z.strictObject({
    format: z.literal('orca-auth-v1'),
    activeCodex: id.nullable(),
    codex: z.array(codex).max(64),
    antigravity: z
      .strictObject({
        target: native,
        slot: z.enum(['legacy', 'unified']),
        auth: z.union([
          z.object({
            token: googleToken,
            auth_method: z.string().optional(),
            unified: z.boolean().optional(),
            id_token: token.nullish(),
            id_token_email: email.nullish()
          }),
          googleToken.strict()
        ])
      })
      .nullable()
  })
)

export function validateSnapshot(value: unknown) {
  const data = snapshot.parse(value)
  const ids = new Set(data.codex.map((account) => account.id))
  requireSafe(ids.size === data.codex.length && (ids.size > 0 || data.antigravity))
  requireSafe(data.activeCodex === null || ids.has(data.activeCodex))
  for (const { auth, ...account } of data.codex) {
    const contents = JSON.stringify(auth)
    const identity = readCodexAuthIdentity(contents, { rejectConflictingClaims: true })
    requireSafe(Buffer.byteLength(contents) <= credentialLimit && identity?.email === account.email)
    requireSafe(
      !account.providerAccountId || identity?.providerAccountId === account.providerAccountId
    )
    requireSafe(
      !account.workspaceAccountId || identity?.workspaceAccountId === account.workspaceAccountId
    )
  }
  if (data.antigravity) {
    const { auth, slot, target } = data.antigravity
    const credential = parseAntigravityNativeCredential(JSON.stringify(auth))
    requireSafe(credential.unified === (slot === 'unified') && credential.refreshToken)
    if ('email' in target) {
      const label = credential.identity?.email ?? credential.credentialEmail
      requireSafe(label?.toLowerCase() === target.email.toLowerCase())
      requireSafe(
        !credential.credentialEmail ||
          credential.credentialEmail.toLowerCase() === target.email.toLowerCase()
      )
    } else {
      requireSafe(sha256(credential.refreshToken) === target.refreshTokenSha256)
    }
  }
  return data
}
