import type * as ProcessHost from '@orca/process-host'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installFakeAppEnvironment } from '../../../../../config/scripts/test-runtime/environment/vitest-host-ports-setup'
import type { CodexLoginSessionDependencies } from '../../../codex-accounts/login/codex-login-types'
import { createSettings } from '../../../codex-accounts/runtime-home/runtime-home-settings-test-fixtures'
import {
  createCodexAccountRecord,
  createCodexAuthJson,
  createManagedAuth,
  createStore,
  setupRuntimeHomeTest,
  teardownRuntimeHomeTest,
  testState
} from '../../../codex-accounts/runtime-home/runtime-home-service-test-harness'
import type { AuthHost, AuthIncident, AuthVerdict } from '../contract'
import { grantCode } from './safari'

vi.mock(import('node:os'), async (original) => ({
  ...(await original()),
  homedir: () => testState.fakeHomeDir
}))

const incident: AuthIncident = {
  provider: 'codex',
  accountId: 'local',
  incidentId: 'incident',
  detectedAt: 10
}
const email = 'first@example.test'
const identity = {
  accountId: 'local',
  email,
  providerAccountId: 'org',
  workspaceAccountId: 'org',
  profile: 'test'
}
const previous = createCodexAuthJson(email, 'org', 'old')
const next = createCodexAuthJson(email, 'org', 'fresh')
const callback =
  'https://auth.openai.com/oauth/authorize?client_id=test&state=example&response_type=code&code_challenge=example&code_challenge_method=S256&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback'

async function fixture(flow: 'device' | 'oauth' = 'device', restore = false, useDefault = false) {
  const root = testState.userDataDir
  const home = createManagedAuth(root, 'local', previous)
  const path = join(home, 'auth.json')
  const config = join(root, 'config.json')
  const record = {
    ...identity,
    ...(useDefault ? { profileId: 'DefaultProfile', openProfileWindow: true } : {}),
    flow,
    restore: restore ? { incidentId: incident.incidentId, detectedAt: 10 } : undefined
  }
  writeFileSync(
    config,
    JSON.stringify({ expectedHostname: 'test', expectedUser: 'tester', accounts: [record] }),
    { mode: 0o600 }
  )
  vi.stubEnv('ORCA_AUTH_RECOVERY_CONFIG', config)
  const account = createCodexAccountRecord('local', email, 'org', home)
  account.managedHomeRuntime = 'host'
  const store = createStore(createSettings({ codexManagedAccounts: [account] }))
  const verdicts: AuthVerdict[] = ['rejected', 'valid']
  const problems: Record<string, string> = {}
  const effects = {
    verdicts,
    status: 'on',
    restored: 'disabled',
    approved: true,
    online: true,
    grants: 0,
    restores: 0,
    logins: 0,
    candidate: next,
    problems,
    closeDelayMs: 0,
    onGrant: () => {}
  }
  vi.doMock('@orca/process-host', async (original) => ({
    ...(await original<typeof ProcessHost>()),
    spawnProcess: ({ program }: { program: string }) => {
      if (program !== 'macctl') {
        throw new Error('Unexpected process')
      }
      const emitter = new EventEmitter()
      const child = Object.assign(emitter, {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        kill: () => emitter.emit('close', 1)
      })
      child.stdin.on('data', (line: Buffer) => {
        const { id, action, enable, config: browser, policy } = JSON.parse(line.toString())
        if (!effects.online) {
          child.emit('close', 73)
          return
        }
        let result: unknown
        if (action === 'init') {
          expect(browser.profileId).toBe(useDefault ? 'DefaultProfile' : undefined)
          expect(policy.missingProfileWindow).toBe(useDefault ? 'open-existing-profile' : 'defer')
          expect(policy.openedProfileWindow).toBe('close-if-unchanged')
          result = { protocolVersion: 2 }
        } else if (action === 'open') {
          result = { opened: true }
        } else if (action === 'recovery_switch' && !enable) {
          result = effects.status
        } else if (action === 'device_code_sign_in') {
          effects.restores++
          result = effects.restored
        } else if (action === (flow === 'device' ? 'grant_device' : 'grant_browser')) {
          effects.grants++
          effects.onGrant()
          result = effects.approved
        } else if (action === 'close') {
          result = { closed: true }
        } else {
          throw new Error('Unexpected browser action')
        }
        const error = effects.problems[action]
        const reply = () => {
          child.stdout.write(`${JSON.stringify(error ? { id, error } : { id, result })}\n`)
        }
        if (action === 'close' && effects.closeDelayMs) {
          setTimeout(reply, effects.closeDelayMs)
        } else {
          reply()
        }
      })
      child.stdin.on('finish', () => child.emit('close', 0))
      return child
    }
  }))
  vi.doMock('../../../codex-accounts/login/codex-login-session', () => ({
    runStagedCodexLogin: async (stage: string, deps: CodexLoginSessionDependencies) => {
      effects.logins++
      deps.setCancel(() => true)
      if (deps.copyLink) {
        deps.onAuthUrl(callback)
      } else {
        deps.deviceAuth?.onPrompt({
          url: 'https://auth.openai.com/codex/device',
          userCode: 'ABCD-12345'
        })
      }
      writeFileSync(join(stage, 'auth.json'), effects.candidate)
    }
  }))
  const { CodexAccountService } = await import('../../../codex-accounts/service')
  const { createAuthRecovery, pendingRestores } = await import('./index')
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: The harness supplies the two settings operations used by recovery.
  const host = {
    store,
    services: {},
    stateDir: root,
    signal: new AbortController().signal
  } as unknown as AuthHost
  host.services.codexAccounts = new CodexAccountService(
    host.store,
    host.services.rateLimits,
    host.services.codexRuntimeHome
  )
  const restart = () =>
    createAuthRecovery(host, {
      scan: async () => [],
      verify: async () => effects.verdicts.shift() ?? 'rejected'
    })
  return {
    effects,
    restart,
    store,
    host,
    config,
    path,
    root,
    pending: () => pendingRestores(host),
    read: () => readFileSync(path, 'utf8')
  }
}

describe.runIf(process.platform === 'linux')('automatic Codex recovery', () => {
  beforeEach(() => {
    setupRuntimeHomeTest()
    installFakeAppEnvironment({ getPath: () => testState.userDataDir })
  })
  afterEach(() => {
    vi.doUnmock('@orca/process-host')
    vi.doUnmock('../../../codex-accounts/login/codex-login-session')
    vi.restoreAllMocks()
    teardownRuntimeHomeTest()
  })

  it('checks the explicitly selected default profile before OAuth login', async () => {
    const { effects, restart } = await fixture('oauth', false, true)
    effects.status = 'identity_unverified'
    expect(await restart().recover(incident)).toBe('manual')
    expect(effects.logins).toBe(0)
  })

  it.each(['device', 'oauth'] as const)(
    'publishes only after a new rejection and rechecks %s without selecting it',
    async (flow) => {
      const { effects, restart, store, read, root, path } = await fixture(flow)
      if (flow === 'oauth') {
        effects.status = 'off'
      }
      effects.verdicts.unshift('unknown')
      expect(await restart().recover(incident)).toBe('pending')
      expect(effects.logins).toBe(0)
      expect(await restart().recover(incident)).toBe('recovered')
      expect(effects.verdicts).toEqual([])
      expect(read()).toBe(next)
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(store.getSettings().activeCodexManagedAccountId).toBeFalsy()
      expect(store.getSettings().codexManagedAccounts[0].lastAuthenticatedAt).toBeGreaterThan(1)
      expect(await restart().recover(incident)).toBe('manual')
      expect(effects.grants).toBe(1)
      expect(readdirSync(join(root, 'recovery'))).toEqual(['state.json'])
      expect(readFileSync(join(root, 'recovery', 'state.json'), 'utf8')).not.toContain(email)
    }
  )

  it('refuses an unsafe config, foreign provider, unregistered and WSL accounts', async () => {
    const { config, restart, store, effects } = await fixture()
    chmodSync(config, 0o644)
    expect(await restart().recover(incident)).toBe('manual')
    chmodSync(config, 0o600)
    expect(await restart().recover({ ...incident, provider: 'antigravity' })).toBe('manual')
    expect(await restart().recover({ ...incident, accountId: 'other' })).toBe('manual')
    store.getSettings().codexManagedAccounts[0].managedHomeRuntime = 'wsl'
    expect(await restart().recover(incident)).toBe('manual')
    expect(effects.logins).toBe(0)
    expect(effects.verdicts).toEqual(['rejected', 'valid'])
  })

  it.each([
    'model_provider = "external"',
    'forced_chatgpt_workspace_id = "other"',
    'forced_login_method = "api"'
  ])('stops before login on a managed policy conflict (%s)', async (policy) => {
    const { restart, effects, read, path } = await fixture()
    writeFileSync(join(dirname(path), 'config.toml'), policy)
    expect(await restart().recover(incident)).toBe('manual')
    expect(effects.logins).toBe(0)
    expect(read()).toBe(previous)
  })

  it('keeps the next pass eligible if the Mac is unreachable before login', async () => {
    const { restart, effects } = await fixture()
    effects.verdicts = ['rejected', 'rejected', 'valid']
    effects.online = false
    expect(await restart().recover(incident)).toBe('pending')
    expect(effects.logins).toBe(0)
    effects.online = true
    expect(await restart().recover(incident)).toBe('recovered')
    expect(effects.grants).toBe(1)
  })

  it('never requests a code for a mismatched browser or disabled device login', async () => {
    const { restart, effects, read } = await fixture()
    effects.verdicts = []
    effects.status = 'identity_unverified'
    expect(await restart().recover(incident)).toBe('manual')
    effects.status = 'off'
    expect(await restart().recover(incident)).toBe('manual')
    expect(effects.logins).toBe(0)
    expect(read()).toBe(previous)
  })

  it.each([
    'email',
    'workspace',
    'provider',
    'conflicting claim',
    'concurrent writer',
    'unconfirmed'
  ] as const)('preserves the managed home on %s and never grants twice', async (problem) => {
    const { restart, effects, path, read } = await fixture()
    effects.verdicts = []
    if (problem === 'email') {
      effects.candidate = createCodexAuthJson('other@example.test', 'org', 'new')
    }
    if (problem === 'workspace') {
      const candidate = JSON.parse(next)
      const parts = candidate.tokens.id_token.split('.')
      const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString())
      claims['https://api.openai.com/auth'].workspace_account_id = 'other'
      parts[1] = Buffer.from(JSON.stringify(claims)).toString('base64url')
      candidate.tokens.id_token = parts.join('.')
      effects.candidate = JSON.stringify(candidate)
    }
    if (problem === 'provider') {
      effects.candidate = createCodexAuthJson(email, 'other', 'new')
    }
    if (problem === 'conflicting claim') {
      const candidate = JSON.parse(createCodexAuthJson(email, 'other', 'new'))
      candidate.tokens.account_id = 'org'
      effects.candidate = JSON.stringify(candidate)
    }
    if (problem === 'concurrent writer') {
      effects.onGrant = () => writeFileSync(path, 'intervening')
    }
    if (problem === 'unconfirmed') {
      effects.approved = false
    }
    expect(await restart().recover(incident)).toBe('manual')
    expect(read()).toBe(problem === 'concurrent writer' ? 'intervening' : previous)
    expect(await restart().recover(incident)).toBe('manual')
    expect(effects.grants).toBe(1)
  })

  it('preserves interrupted restoration until confirmed, even without an open incident', async () => {
    const { effects, restart, root, pending } = await fixture('device', true)
    mkdirSync(join(root, 'recovery', 'login-ABC123'), { recursive: true, mode: 0o700 })
    effects.online = false
    await restart().maintenance()
    expect(await restart().recover(incident)).toBe('restore-required')
    expect(await pending()).toEqual([incident])
    effects.online = true
    effects.restored = 'setting_unverified'
    await restart().maintenance()
    expect(await restart().recover(incident)).toBe('restore-required')
    effects.restored = 'already_disabled'
    await restart().maintenance()
    await restart().maintenance()
    expect(await restart().recover(incident)).toBe('manual')
    expect(await pending()).toEqual([])
    expect(effects.restores).toBe(2)
    expect(effects.logins).toBe(0)
    expect(readdirSync(join(root, 'recovery'))).toEqual(['state.json'])
  })

  it('defers to a busy account queue and discards credentials on a queued change', async () => {
    const { host, restart, effects, read } = await fixture()
    const gate = Promise.withResolvers<string>()
    const accounts = host.services.codexAccounts
    const busy = accounts.recovery.recoverAccountIfIdle(identity, host.signal, () => gate.promise)
    expect(await restart().recover(incident)).toBe('pending')
    gate.resolve(previous)
    await expect(busy).rejects.toThrow()
    effects.onGrant = () => {
      void accounts.markAccountSignedOut('local', 5)
    }
    expect(await restart().recover(incident)).toBe('manual')
    expect(read()).toBe(previous)
    expect(effects.grants).toBe(1)
  })

  it('publishes a granted login even if Safari cannot confirm its tab closed', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { effects, restart, read } = await fixture()
    effects.problems.close = 'Safari profile window changed during inventory and was left open'
    expect(await restart().recover(incident)).toBe('recovered')
    expect(read()).toBe(next)
    expect(effects.grants).toBe(1)
    expect(warn).toHaveBeenCalledWith(
      '[orcad] Could not close the Safari recovery tab.',
      `Safari close failed. ${effects.problems.close}`
    )
  })

  it('waits while Safari slowly retires the recovery window', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { effects, config } = await fixture()
    const { withSafari } = await import('./safari')
    const { configFrom } = await import('./state')
    const settings = await configFrom(config)
    effects.closeDelayMs = 20_000
    vi.useFakeTimers()
    try {
      const status = withSafari(
        settings,
        settings.accounts[0],
        new AbortController().signal,
        (browser) => browser.check()
      )
      await vi.advanceTimersByTimeAsync(effects.closeDelayMs)
      expect(await status).toBe('on')
      expect(warn).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('names each distinct browser problem once and retries only an unavailable Mac', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { effects, restart } = await fixture()
    const recovery = restart()
    effects.verdicts = []
    effects.problems.open = 'No unique or account-verified Safari profile window'
    expect(await recovery.recover(incident)).toBe('manual')
    expect(await recovery.recover(incident)).toBe('manual')
    effects.online = false
    expect(await recovery.recover(incident)).toBe('pending')
    expect(warn.mock.calls).toEqual([
      [
        '[orcad] Codex recovery needs Safari attention.',
        `Safari open failed. ${effects.problems.open}`
      ],
      ['[orcad] Codex recovery needs Safari attention.', 'Safari worker stopped during init']
    ])
    expect(effects.logins).toBe(0)
  })

  it('never reports an unverified replacement as recovered', async () => {
    const { effects, restart } = await fixture()
    effects.verdicts = ['rejected', 'unknown', 'rejected']
    expect(await restart().recover(incident)).toBe('pending')
    expect(await restart().recover(incident)).toBe('manual')
    expect(effects.grants).toBe(1)
  })
})

it('rejects ambiguous callbacks and foreign device URLs', () => {
  expect(() =>
    grantCode('oauth', { url: `${callback}&redirect_uri=https://example.test` })
  ).toThrow()
  expect(() =>
    grantCode('device', { url: 'https://example.test/codex/device', userCode: 'ABCD-12345' })
  ).toThrow()
})
