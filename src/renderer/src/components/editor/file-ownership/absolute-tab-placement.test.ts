import { beforeEach, expect, it, vi } from 'vitest'

const { grantRestoredHostFile } = vi.hoisted(() => ({ grantRestoredHostFile: vi.fn() }))
const route = { worktreeId: 'holder', executionHostId: 'runtime:server', relativePath: 'file' }
vi.mock('./restored-host-file-grant', () => ({ grantRestoredHostFile }))
vi.mock('@/lib/files/access/runtime-workspace-file-route', () => ({
  findWorkspaceFileRoute: () => route
}))
vi.mock('@/runtime/rpc/compatibility/runtime-capability-proof', () => ({
  runtimeEnvironmentSupportsCapability: async () => true
}))

import { placeAbsoluteTab } from './absolute-tab-placement'

const place = (filePath: string) =>
  placeAbsoluteTab({
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the mocked route lookup is the only reader of this state.
    state: {} as never,
    worktreeId: 'clicked',
    tab: { worktreeId: 'clicked', filePath },
    executionHostId: 'runtime:server',
    readTarget: { kind: 'environment', environmentId: 'server' },
    runtimeEnvironmentId: 'server'
  })

beforeEach(() => {
  grantRestoredHostFile.mockResolvedValue({
    grantId: 'grant',
    readOnly: false,
    byteLength: 48 * 1024 * 1024,
    binary: true
  })
})

it('restores a video tab in the workspace it was opened in', async () => {
  expect(await place('/home/me/files/clip.mp4')).toMatchObject({ kind: 'grant', grantId: 'grant' })
})

it('moves a tab whose edits a grant cannot save', async () => {
  expect(await place('/home/me/files/book.xlsx')).toEqual({ kind: 'move', route })
})
