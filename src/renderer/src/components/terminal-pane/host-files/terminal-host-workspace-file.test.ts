import { beforeEach, describe, expect, it, vi } from 'vitest'

const { callHostRoute } = vi.hoisted(() => ({ callHostRoute: vi.fn() }))
vi.mock('@/runtime/rpc/calls/host-route-call', () => ({ callHostRoute }))
vi.mock('@/lib/workspace/activation/worktree-activation', () => ({
  activateAndRevealWorkspace: vi.fn()
}))
vi.mock('@/runtime/rpc/compatibility/runtime-capability-proof', () => ({
  runtimeEnvironmentSupportsCapability: async () => true
}))

import { resolveHostWorkspaceFile } from './terminal-host-workspace-file'

const MB = 1024 * 1024
const clicked = {
  target: { kind: 'environment' as const, environmentId: 'server' },
  worktreeId: 'clicked',
  worktreePath: '/home/me/project'
}

function hostHolds(file: { byteLength: number; binary?: true }): void {
  callHostRoute.mockImplementation(async (_route, _method, params) => {
    const absolutePath: string = params.pathText
    return params.crossWorkspace
      ? {
          worktree: 'holder',
          relativePath: absolutePath.replace('/home/me/files/', ''),
          absolutePath,
          exists: true,
          isDirectory: false
        }
      : {
          worktree: 'clicked',
          relativePath: null,
          absolutePath,
          exists: true,
          isDirectory: false,
          openTarget: {
            kind: 'absolute-file',
            provider: 'local',
            absolutePath,
            grantId: 'grant',
            ...file
          }
        }
  })
}

const open = (name: string) => resolveHostWorkspaceFile(clicked, `/home/me/files/${name}`)

beforeEach(() => {
  callHostRoute.mockReset()
})

describe('a file another workspace holds', () => {
  it.each(['clip.mp4', 'voice.mp3', 'photo.png', 'plan.pdf'])(
    'opens %s in the clicked workspace at any size',
    async (name) => {
      hostHolds({ byteLength: 48 * MB, binary: true })
      expect(await open(name)).toMatchObject({ kind: 'grant', grantId: 'grant' })
    }
  )

  it('keeps small text in the clicked workspace', async () => {
    hostHolds({ byteLength: 1024 })
    expect(await open('note.md')).toMatchObject({ kind: 'grant' })
  })

  it.each([
    ['large.json', { byteLength: MB }],
    ['drawing.svg', { byteLength: MB }],
    ['book.xlsx', { byteLength: 1024, binary: true as const }]
  ])('opens %s where its edits can be saved', async (name, file) => {
    hostHolds(file)
    expect(await open(name)).toMatchObject({ kind: 'host', worktreeId: 'holder' })
  })
})
