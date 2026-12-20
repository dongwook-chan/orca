import { mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect, vi } from 'vitest'
import { withWindowHome } from './managed-window'
import { sendWindowRequest } from './window-cli'

vi.mock('../../codex/trust/project-trust/codex-project-trust-worker-spawn', async () => ({
  spawnCodexProjectTrustWorker: (
    await import('../../codex/trust/project-trust/codex-project-trust-worker.test-fixture')
  ).codexProjectTrustTestWorker.factory
}))

function credential(accountId: string, token: string) {
  return JSON.stringify({
    auth_mode: 'chatgpt',
    tokens: { account_id: accountId, id_token: token, access_token: token, refresh_token: token }
  })
}

it('recovers only the matching refreshed credential without replacing a concurrent login', async () => {
  const home = await mkdtemp(join(tmpdir(), 'orca-window-'))
  const account = {
    id: 'one',
    providerAccountId: 'account',
    managedHomePath: home,
    email: 'sample@example.org',
    createdAt: 1,
    updatedAt: 1,
    lastAuthenticatedAt: 1
  }
  const path = join(home, 'auth.json')
  try {
    await writeFile(path, credential('account', 'old'))
    await withWindowHome(account, home, async (probe) => {
      expect(probe).not.toBe(home)
      expect(await readdir(probe)).toEqual(['auth.json'])
      await writeFile(join(probe, 'auth.json'), credential('account', 'rotated'))
    })
    expect(await readFile(path, 'utf8')).toBe(credential('account', 'rotated'))
    if (process.platform !== 'win32') {
      expect((await stat(path)).mode & 0o777).toBe(0o600)
    }
    await withWindowHome(account, home, async (probe) => {
      await writeFile(join(probe, 'auth.json'), credential('account', 'probe'))
      await writeFile(path, credential('account', 'concurrent'))
    })
    await expect(
      withWindowHome(account, home, async (probe) => {
        await writeFile(join(probe, 'auth.json'), credential('other', 'wrong'))
      })
    ).rejects.toThrow('does not match')
    expect(await readFile(path, 'utf8')).toBe(credential('account', 'concurrent'))
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})

it('replaces only explicitly rejected models and never replays a lost reply', async () => {
  const home = await mkdtemp(join(tmpdir(), 'orca-model-'))
  const attempted: string[] = []
  const catalog = JSON.stringify({
    models: [
      { slug: 'gpt-6-luna', visibility: 'hide' },
      { slug: 'luna-spark', visibility: 'list' },
      { slug: 'gpt-mini', visibility: 'list' },
      { slug: 'gpt-nano', visibility: 'list' }
    ]
  })
  try {
    await sendWindowRequest(home, 'first', async (args) => {
      if (args[0] === 'debug') {
        return { code: 0, stdout: catalog, stderr: '' }
      }
      const model = args[args.indexOf('--model') + 1]
      attempted.push(model)
      if (model === 'gpt-nano') {
        return { code: 1, stdout: '', stderr: 'model_not_found' }
      }
      await writeFile(join(home, 'response.txt'), 'OK\n')
      return { code: 0, stdout: '', stderr: '' }
    })
    await expect(
      sendWindowRequest(home, 'first', async (args) => {
        attempted.push(args[args.indexOf('--model') + 1])
        throw new Error('Lost reply')
      })
    ).rejects.toThrow('Lost reply')
    expect(attempted).toEqual(['gpt-nano', 'gpt-mini', 'gpt-mini'])
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})
