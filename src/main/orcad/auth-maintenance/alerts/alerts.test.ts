import { chmod, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getMainHttpClient, setMainHttpClient } from '../../../network/http-client'
import type { AuthHost, AuthIncident, AuthMonitor } from '../contract'
import { createAuthAlerts } from './index'

const incident: AuthIncident = {
  provider: 'codex',
  accountId: 'private@example.invalid',
  incidentId: '../PRIVATE_INCIDENT',
  detectedAt: Date.parse('2026-02-15T23:55:00+09:00')
}
const config = {
  botToken: `123456789:${'X'.repeat(35)}`,
  ownerUserId: 500001,
  messageThreadId: 77
}
const originalClient = getMainHttpClient()
let root: string
let path: string
let host: AuthHost
let controller: AbortController
let accounts: {
  id: string
  email?: string
  lastAuthenticatedAt: number
  managedHomeRuntime?: string
}[]
let managedAccountDisplayNames: { codex: Record<string, string> } | undefined
let monitor: AuthMonitor
let requests: string[]
let reply: () => Response

function success(): Response {
  return Response.json({
    ok: true,
    result: { message_id: 1, chat: { id: 500001, type: 'private' }, message_thread_id: 77 }
  })
}

describe.skipIf(process.platform === 'win32')('private orcad authentication alerts', () => {
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'orca-alerts-'))
    path = join(root, 'private.json')
    await writeFile(path, JSON.stringify(config), { mode: 0o600 })
    vi.stubEnv('ORCA_AUTH_ALERTS_CONFIG', path)
    vi.stubEnv('ORCA_TELEGRAM_API_BASE_URL', 'https://untrusted.invalid')
    vi.spyOn(Date, 'now').mockReturnValue(incident.detectedAt + 600_000)
    controller = new AbortController()
    accounts = [{ id: incident.accountId, lastAuthenticatedAt: incident.detectedAt - 10 }]
    managedAccountDisplayNames = undefined
    const store = {
      getSettings: () => ({ codexManagedAccounts: accounts, managedAccountDisplayNames })
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only the synthetic account inventory is reachable in this test.
    host = { stateDir: root, signal: controller.signal, store } as unknown as AuthHost
    monitor = { scan: async () => [], verify: async () => 'rejected' }
    requests = []
    reply = success
    setMainHttpClient({
      proxySession: () => null,
      fetch: async (url, init) => {
        requests.push(String(init?.body))
        expect(url).toBe(`https://api.telegram.org/bot${config.botToken}/sendMessage`)
        expect(init?.redirect).toBe('error')
        return reply()
      }
    })
  })

  afterEach(async () => {
    setMainHttpClient(originalClient)
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
    await rm(root, { recursive: true, force: true })
  })

  it('persists independent receipts across overlap and restart, without account or routing secrets', async () => {
    const notify = createAuthAlerts(host, monitor).notify
    vi.spyOn(Date, 'now').mockReturnValue(incident.detectedAt)
    await Promise.all([
      notify(incident, 'rejected'),
      createAuthAlerts(host, monitor).notify(incident, 'rejected'),
      notify(incident, 'restore-required')
    ])
    expect(requests).toHaveLength(2)
    vi.spyOn(Date, 'now').mockReturnValue(incident.detectedAt + 600_000)
    await notify(incident, 'unresolved')
    const restarted = createAuthAlerts(host, monitor)
    await restarted.notify(incident, 'rejected')
    await restarted.notify(incident, 'restore-required')
    await restarted.notify(incident, 'unresolved')
    expect(requests).toHaveLength(3)
    expect(requests[2]).toContain('2026-02-16 00:05:00 KST')
    for (const body of requests) {
      expect(JSON.parse(body)).toMatchObject({ chat_id: 500001, message_thread_id: 77 })
    }
    const directory = join(root, 'alerts')
    expect((await stat(directory)).mode & 0o777).toBe(0o700)
    const files = await readdir(directory)
    expect(files).toHaveLength(3)
    for (const file of files) {
      const receipt = join(directory, file)
      expect((await stat(receipt)).mode & 0o777).toBe(0o600)
      expect(JSON.parse(await readFile(receipt, 'utf8'))).toEqual({ sentAt: expect.any(Number) })
    }
    for (const secret of [incident.accountId, 'PRIVATE_INCIDENT', config.botToken]) {
      expect([...files, ...requests].join('')).not.toContain(secret)
    }
    await restarted.notify({ ...incident, incidentId: 'next' }, 'rejected')
    expect(requests).toHaveLength(4)
  })

  it('names the login to renew without its full address and keeps naming a removed one', async () => {
    const notify = createAuthAlerts(host, monitor).notify
    const sent = () => String(JSON.parse(requests.at(-1) ?? '{}').text)
    accounts[0].email = 'renew.me@private.invalid'
    await notify(incident, 'rejected')
    expect(sent()).toContain('Codex 계정 renew.me\n')
    expect(sent()).not.toContain('private.invalid')
    managedAccountDisplayNames = { codex: { [incident.accountId]: '업무용' } }
    await notify({ ...incident, incidentId: 'renamed' }, 'rejected')
    expect(sent()).toContain('Codex 계정 업무용\n')
    managedAccountDisplayNames = undefined
    accounts = []
    await notify({ ...incident, incidentId: 'removed' }, 'restore-required')
    expect(sent()).toMatch(/Codex 계정 #[0-9a-f]{10}\n/)
  })

  it('only sends after a fresh rejection and keeps a confirmed resolution closed', async () => {
    const notify = createAuthAlerts(host, monitor).notify
    const now = vi.spyOn(Date, 'now')
    now.mockReturnValue(incident.detectedAt + 599_999)
    await notify(incident, 'unresolved')
    now.mockReturnValue(incident.detectedAt + 600_000)
    monitor.verify = async () => 'unknown'
    await notify(incident, 'unresolved')
    monitor.verify = async () => 'valid'
    await notify(incident, 'unresolved')
    monitor.verify = async () => 'rejected'
    const restarted = createAuthAlerts(host, monitor)
    await restarted.notify(incident, 'unresolved')
    expect(requests).toHaveLength(0)
    await restarted.notify({ ...incident, incidentId: 'another' }, 'unresolved')
    expect(requests).toHaveLength(1)
  })

  it('rechecks on retry, keeps a failed delivery pending and hides upstream error details', async () => {
    reply = () => Response.json({ ok: false, description: 'PRIVATE_PAYLOAD' }, { status: 429 })
    await expect(createAuthAlerts(host, monitor).notify(incident, 'unresolved')).rejects.toThrow(
      /^Auth alert delivery failed$/
    )
    reply = success
    monitor.verify = async () => 'unknown'
    await createAuthAlerts(host, monitor).notify(incident, 'unresolved')
    expect(requests).toHaveLength(1)
    monitor.verify = async () => 'rejected'
    await createAuthAlerts(host, monitor).notify(incident, 'unresolved')
    await createAuthAlerts(host, monitor).notify(incident, 'unresolved')
    expect(requests).toHaveLength(2)
  })

  it('drops stale rejections after removal, concurrent login or shutdown', async () => {
    const notify = createAuthAlerts(host, monitor).notify
    monitor.verify = async () => {
      accounts = [{ id: incident.accountId, lastAuthenticatedAt: Date.now() }]
      return 'rejected'
    }
    await notify(incident, 'unresolved')
    monitor.verify = async () => {
      accounts = []
      return 'rejected'
    }
    await notify(incident, 'unresolved')
    await notify(incident, 'unresolved')
    monitor.verify = async () => {
      controller.abort()
      return 'rejected'
    }
    await notify({ ...incident, provider: 'antigravity', accountId: 'native' }, 'unresolved')
    expect(requests).toHaveLength(0)
  })

  it('never falls back to a different topic and supports an explicit owner DM', async () => {
    const notify = createAuthAlerts(host, monitor).notify
    reply = () =>
      Response.json({
        ok: true,
        result: { message_id: 2, chat: { id: 500001, type: 'private' } }
      })
    await expect(notify(incident, 'restore-required')).rejects.toThrow('delivery')
    expect(requests).toHaveLength(1)
    expect(JSON.parse(requests[0])).toMatchObject({ chat_id: 500001, message_thread_id: 77 })
    await writeFile(path, JSON.stringify({ botToken: config.botToken, ownerUserId: 500001 }))
    await notify(incident, 'restore-required')
    expect(requests).toHaveLength(2)
    expect(JSON.parse(requests[1])).not.toHaveProperty('message_thread_id')
  })

  it('refuses unsafe files, nonprivate destinations and malformed topics before dispatch', async () => {
    const notify = createAuthAlerts(host, monitor).notify
    vi.stubEnv('ORCA_AUTH_ALERTS_CONFIG', undefined)
    await notify(incident, 'rejected')
    const link = join(root, 'link')
    await symlink(path, link)
    vi.stubEnv('ORCA_AUTH_ALERTS_CONFIG', link)
    await expect(notify(incident, 'rejected')).rejects.toThrow('configuration')
    vi.stubEnv('ORCA_AUTH_ALERTS_CONFIG', path)
    await chmod(path, 0o644)
    await expect(notify(incident, 'rejected')).rejects.toThrow('configuration')
    await chmod(path, 0o600)
    for (const fields of [{ ownerUserId: -100001 }, { messageThreadId: 0 }, { chatId: 500002 }]) {
      await writeFile(path, JSON.stringify({ ...config, ...fields }))
      await expect(notify(incident, 'rejected')).rejects.toThrow('configuration')
    }
    expect(requests).toHaveLength(0)
  })
})
