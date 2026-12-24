import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runProcess } from '@orca/process-host'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getAppEnvironment } from '../../../../shared/app-lifecycle/app-environment'
import type { AuthHost } from '../contract'
import type { GitHub } from './github'
import { createAuthBackup } from './index'
import { restoreAuthBackup } from './restore'

const repo = 'example/orca-login'
const fileName = 'orca-authentication.age'
const tokenFile = 'antigravity-oauth-token-unified'
const email = 'sample@example.invalid'

function remoteStore() {
  const state = {
    public: false,
    attempts: 0,
    uploads: 0,
    loseResponse: false,
    mismatch: false,
    bytes: Buffer.alloc(0)
  }
  const request: GitHub = async (endpoint, _signal, body) => {
    state.attempts++
    const base = `repos/${repo}`
    if (endpoint === base) {
      return {
        full_name: repo,
        private: !state.public,
        visibility: state.public ? 'public' : 'private',
        fork: false,
        default_branch: 'main'
      }
    }
    const bytes = state.bytes
    const sha = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex')
    if (endpoint === `${base}/contents?ref=main`) {
      return bytes.length
        ? [{ type: 'file', name: fileName, sha }]
        : [{ type: 'file', name: 'README.md', sha }]
    }
    if (body) {
      expect(endpoint).toBe(`${base}/contents/${fileName}`)
      const put = JSON.parse(body)
      expect(put.sha).toBe(bytes.length ? sha : undefined)
      state.bytes = Buffer.from(put.content, 'base64')
      state.uploads++
      if (state.loseResponse) {
        throw new Error('simulated response loss')
      }
      return { commit: { sha: 'b'.repeat(40) } }
    }
    expect(endpoint.split('?')[0]).toBe(`${base}/contents/${fileName}`)
    return {
      type: 'file',
      path: fileName,
      encoding: 'base64',
      sha: state.mismatch ? 'a'.repeat(40) : sha,
      size: bytes.length,
      content: bytes.toString('base64')
    }
  }
  return { request, state }
}

const canRun =
  process.platform === 'linux' &&
  ['/usr/bin/age', '/usr/bin/age-keygen', '/usr/bin/flock'].every((path) => existsSync(path))
describe.runIf(canRun)('Linux encrypted login backup', () => {
  let root: string
  let home: string
  let native: string
  let identity: string
  let configPath: string
  let host: AuthHost
  let remote: ReturnType<typeof remoteStore>
  const save = (file: string, value: unknown) =>
    writeFile(file, JSON.stringify(value), { mode: 0o600 })
  const idToken = `header.${Buffer.from(JSON.stringify({ email })).toString('base64url')}.signature`
  const tokens = {
    id_token: idToken,
    account_id: 'workspace',
    access_token: 'synthetic',
    refresh_token: 'synthetic-refresh'
  }
  const google = {
    unified: true,
    auth_method: 'consumer',
    id_token_email: email,
    token: { access_token: 'test', refresh_token: 'test-refresh' }
  }
  const config = {
    repo,
    recipients: [''],
    codex: ['first'],
    antigravity: { accountId: 'native', email }
  }

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'orca-backup-'))
    vi.spyOn(getAppEnvironment(), 'getPath').mockImplementation((name) =>
      name === 'home' ? root : join(root, 'profile')
    )
    identity = join(root, 'identity')
    configPath = join(root, 'backup.json')
    vi.stubEnv('ORCA_AUTH_BACKUP_CONFIG', configPath)
    vi.stubEnv('AGY_CLI_FORCE_FILE_TOKEN_STORAGE', '1')
    vi.stubEnv('AGY_UNIFIED_LOGIN', 'true')
    const key = await runProcess({
      program: '/usr/bin/age-keygen',
      args: ['-o', identity],
      env: {}
    })
    expect(key.code).toBe(0)
    config.recipients = [key.stderr.split('Public key: ')[1].trim()]
    await save(configPath, config)
    home = join(root, 'profile', 'codex-accounts', 'first', 'home')
    native = join(root, '.gemini', 'antigravity-cli')
    await mkdir(home, { recursive: true, mode: 0o700 })
    await mkdir(native, { recursive: true, mode: 0o700 })
    await writeFile(join(home, '.orca-managed-home'), 'first', { mode: 0o600 })
    await save(join(home, 'auth.json'), { tokens, extra: 'excluded' })
    await save(join(home, 'sessions.json'), { session: 'excluded' })
    await writeFile(join(native, `${tokenFile}-session`), '', { mode: 0o600 })
    await save(join(native, tokenFile), google)
    await save(join(native, 'antigravity-oauth-token'), { other: 'excluded' })
    const account = { id: 'first', email, managedHomePath: home, providerAccountId: 'workspace' }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: Backup only reads the selected account settings from this private fixture.
    host = {
      stateDir: root,
      signal: new AbortController().signal,
      store: {
        getSettings: () => ({
          activeCodexManagedAccountId: 'first',
          codexManagedAccounts: [account]
        })
      }
    } as unknown as AuthHost
    remote = remoteStore()
  })

  afterEach(async () => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    await rm(root, { recursive: true, force: true })
  })

  it('round-trips only selected logins and rejects tampering before extraction', async () => {
    await createAuthBackup(host, remote.request).run()
    const file = join(root, fileName)
    await writeFile(file, remote.state.bytes, { mode: 0o600 })
    const to = join(root, 'isolated')
    expect(await restoreAuthBackup({ identity, file, verifyOnly: true })).toEqual({
      codex: 1,
      antigravity: true
    })
    await restoreAuthBackup({ identity, file, to })
    const restored = join(to, 'codex-accounts', 'first', 'home')
    expect((await readdir(restored)).sort()).toEqual(['.orca-managed-home', 'auth.json'])
    expect(JSON.parse(await readFile(join(restored, 'auth.json'), 'utf8'))).toEqual({ tokens })
    expect((await stat(join(restored, 'auth.json'))).mode & 0o777).toBe(0o600)
    const agy = join(to, '.gemini', 'antigravity-cli')
    expect((await readdir(agy)).sort()).toEqual([tokenFile, `${tokenFile}-session`])
    expect(JSON.parse(await readFile(join(agy, tokenFile), 'utf8'))).toEqual(google)
    await expect(restoreAuthBackup({ identity, file, to })).rejects.toThrow()
    remote.state.bytes[remote.state.bytes.length - 1] ^= 1
    await writeFile(file, remote.state.bytes)
    const failed = join(root, 'tampered')
    await expect(restoreAuthBackup({ identity, file, to: failed })).rejects.toThrow()
    expect(existsSync(failed)).toBe(false)
  })

  it('rejects public repositories, reconciles failed readback after restart and rechecks hourly', async () => {
    const { state, request } = remote
    const service = createAuthBackup(host, request)
    state.public = true
    await expect(service.run()).rejects.toThrow()
    expect(state.uploads).toBe(0)
    state.public = false
    state.mismatch = true
    await expect(service.run()).rejects.toThrow()
    expect(state.uploads).toBe(1)
    const beforeRetry = state.attempts
    state.mismatch = false
    const restart = createAuthBackup(host, request)
    await restart.run()
    expect(state.attempts).toBeGreaterThan(beforeRetry)
    const attempts = state.attempts
    await restart.run()
    expect(state.attempts).toBe(attempts)
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 3600001)
    await restart.run()
    expect(state.attempts).toBeGreaterThan(attempts)
    expect(state.uploads).toBe(1)
    state.loseResponse = true
    await save(join(home, 'auth.json'), { tokens: { ...tokens, refresh_token: 'rotated' } })
    await expect(restart.run()).rejects.toThrow()
    state.loseResponse = false
    await restart.run()
    expect(state.uploads).toBe(2)
  })

  it('keeps backing up every other account when one signs out, loses its login or is removed', async () => {
    const { codexManagedAccounts, ...settings } = host.store.getSettings()
    host.store.getSettings = () => ({ ...settings, codexManagedAccounts })
    const secondHome = join(root, 'profile', 'codex-accounts', 'second', 'home')
    await mkdir(secondHome, { recursive: true, mode: 0o700 })
    await writeFile(join(secondHome, '.orca-managed-home'), 'second', { mode: 0o600 })
    await save(join(secondHome, 'auth.json'), { tokens })
    const second = { ...codexManagedAccounts[0], id: 'second', managedHomePath: secondHome }
    codexManagedAccounts.push(second)
    await save(configPath, { ...config, codex: 'all', antigravity: null })
    const service = createAuthBackup(host, remote.request)
    const count = async () => {
      await service.run()
      const file = join(root, fileName)
      await writeFile(file, remote.state.bytes, { mode: 0o600 })
      return (await restoreAuthBackup({ identity, file, verifyOnly: true })).codex
    }
    expect(await count()).toBe(2)
    second.signedOutAt = 1
    expect(await count()).toBe(1)
    delete second.signedOutAt
    expect(await count()).toBe(2)
    await rm(join(secondHome, 'auth.json'))
    expect(await count()).toBe(1)
    codexManagedAccounts.pop()
    expect(await count()).toBe(1)
    const { uploads } = remote.state
    await rm(join(home, 'auth.json'))
    await expect(service.run()).rejects.toThrow()
    expect(remote.state.uploads).toBe(uploads)
  })

  it('refuses unsafe, incomplete or misattributed sources before contacting GitHub', async () => {
    const service = createAuthBackup(host, remote.request)
    await chmod(configPath, 0o644)
    await expect(service.run()).rejects.toThrow()
    await chmod(configPath, 0o600)
    await save(configPath, { ...config, codex: [], antigravity: null })
    await expect(service.run()).rejects.toThrow()
    await save(configPath, { ...config, codex: ['../first'] })
    await expect(service.run()).rejects.toThrow()
    await save(configPath, config)
    await save(join(native, tokenFile), { ...google, id_token_email: 'wrong@example.invalid' })
    await expect(service.run()).rejects.toThrow()
    await save(join(native, tokenFile), google)
    const auth = join(home, 'auth.json')
    await save(auth, { tokens: { ...tokens, account_id: 'other' } })
    await expect(service.run()).rejects.toThrow()
    await save(auth, { tokens, padding: 'x'.repeat(65536) })
    await expect(service.run()).rejects.toThrow()
    await save(auth, { tokens })
    await rename(home, `${home}-moved`)
    await symlink(`${home}-moved`, home)
    await expect(service.run()).rejects.toThrow()
    expect(remote.state.attempts).toBe(0)
  })
})
