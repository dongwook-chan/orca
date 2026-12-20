import { mkdir, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import {
  antigravityTokenFileForSlot,
  ANTIGRAVITY_UNIFIED_SESSION_FILE
} from '../../../antigravity/native-credential-slot'
import { MANAGED_HOME_MARKER } from '../../../codex-accounts/managed-homes/host-codex-managed-home-ownership'
import { age, checkCiphertext } from './age'
import { directory, json, readPrivate, requireSafe, withFile } from './files'
import { maxBytes, validateSnapshot } from './format'

type Recovery = { file: string; identity: string } & (
  | { verifyOnly: true; to?: never }
  | { to: string; verifyOnly?: never }
)

async function extract(to: string, data: ReturnType<typeof validateSnapshot>) {
  requireSafe(to === resolve(to))
  await directory(
    dirname(to),
    async (parent) => {
      const root = join(parent, basename(to))
      await mkdir(root, { mode: 0o700 })
      const write = (path: string, contents: string) =>
        writeFile(path, contents, { mode: 0o600, flag: 'wx' })
      try {
        const accounts: Omit<(typeof data.codex)[number], 'auth'>[] = []
        for (const { auth, ...account } of data.codex) {
          const home = join(root, 'codex-accounts', account.id, 'home')
          await mkdir(home, { recursive: true, mode: 0o700 })
          await write(join(home, MANAGED_HOME_MARKER), account.id)
          await write(join(home, 'auth.json'), JSON.stringify(auth))
          accounts.push(account)
        }
        if (data.antigravity) {
          const { slot, auth } = data.antigravity
          const dir = join(root, '.gemini', 'antigravity-cli')
          await mkdir(dir, { recursive: true, mode: 0o700 })
          await write(join(dir, antigravityTokenFileForSlot(slot)), JSON.stringify(auth))
          if (slot === 'unified') {
            await write(join(dir, ANTIGRAVITY_UNIFIED_SESSION_FILE), '')
          }
        }
        await write(
          join(root, 'inventory.json'),
          JSON.stringify({
            activeCodex: data.activeCodex,
            codex: accounts,
            antigravity: data.antigravity?.slot ?? null
          })
        )
      } catch (error) {
        await rm(root, { recursive: true, force: true })
        throw error
      }
    },
    true
  )
}

// Offline only. Never wired to orcad, an RPC handler or a running profile.
export async function restoreAuthBackup(options: Recovery) {
  try {
    const { file, identity, to, verifyOnly } = options
    requireSafe(
      (verifyOnly === true && to === undefined) ||
        (verifyOnly === undefined && typeof to === 'string')
    )
    requireSafe(identity === resolve(identity))
    const encrypted = await readPrivate(file, maxBytes)
    checkCiphertext(encrypted)
    const plaintext = await directory(dirname(identity), (dir) =>
      withFile(dir, basename(identity), 8192, async (bytes, fd) => {
        const keys = bytes
          .toString('utf8')
          .split(/\r?\n/)
          .filter((line) => line && !line.startsWith('#'))
        requireSafe(keys.length === 1 && /^AGE-SECRET-KEY-1[A-Z0-9]{58}$/.test(keys[0]))
        return age(encrypted, AbortSignal.timeout(20000), fd)
      })
    )
    const data = validateSnapshot(json(plaintext))
    if (to !== undefined) {
      await extract(to, data)
    }
    return { codex: data.codex.length, antigravity: Boolean(data.antigravity) }
  } catch {
    throw new Error('Orca login backup verification or isolated recovery failed.')
  }
}
