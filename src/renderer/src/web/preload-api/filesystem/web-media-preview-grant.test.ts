import { beforeEach, describe, expect, it, vi } from 'vitest'

const { call, connection } = vi.hoisted(() => ({
  call: vi.fn(),
  connection: { endpoint: 'wss://orca.example/runtime' }
}))
vi.mock('../../runtime/client/web-runtime-calls', () => ({ callEnvironmentEnvelope: call }))
vi.mock('../../runtime/client/web-runtime-session', () => ({ resolveEnvironment: () => ({}) }))
vi.mock('../../pairing/web-runtime-environment', () => ({
  getPreferredWebRuntimeConnection: () => connection
}))

import { createWebRuntimeFilePreviewGrant, mediaStreamBaseUrl } from './web-media-preview-grant'

const args = { environmentId: 'web', worktree: 'id:wt', relativePath: 'clip.mp4' }
const page = { origin: 'https://orca.example', protocol: 'https:', hostname: 'orca.example' }
const ok = (result: unknown) => ({ id: '1', ok: true, result, _meta: { runtimeId: 'r' } })
const methods = (): string[] => call.mock.calls.map((entry) => entry[1])
let mtime = 1

beforeEach(() => {
  mtime = 1
  call.mockReset()
  vi.stubGlobal('window', { location: page })
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${Math.random()}`)
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {})
})

describe('mediaStreamBaseUrl', () => {
  it('uses HTTP only on the runtime own secure origin', () => {
    expect(mediaStreamBaseUrl('wss://orca.example/runtime', page)).toBe(
      'https://orca.example/runtime/media-stream/'
    )
    expect(mediaStreamBaseUrl('wss://other.example/runtime', page)).toBeNull()
    expect(
      mediaStreamBaseUrl('ws://10.0.0.2:6768', {
        origin: 'http://10.0.0.2:6768',
        protocol: 'http:',
        hostname: '10.0.0.2'
      })
    ).toBeNull()
  })
})

describe('createWebRuntimeFilePreviewGrant', () => {
  it('plays from the opened stream without downloading the file', async () => {
    call.mockResolvedValue(ok({ token: 'abc', mimeType: 'video/mp4', size: 9 }))
    const preview = await createWebRuntimeFilePreviewGrant()(args)
    expect(preview?.mediaUrl).toBe('https://orca.example/runtime/media-stream/abc')
    expect(methods()).toEqual(['files.openMediaStream'])
  })

  it('downloads once from an older host while the file is unchanged', async () => {
    call.mockImplementation(async (_environment: string, method: string) => {
      if (method === 'files.openMediaStream') {
        return { id: '1', ok: false, error: { code: 'method_not_found', message: 'no' } }
      }
      return method === 'files.stat'
        ? ok({ size: 3, isDirectory: false, mtime, ctime: 1 })
        : ok({ contentBase64: 'AQID', bytesRead: 3, eof: true })
    })
    const grant = createWebRuntimeFilePreviewGrant()
    const [first, second] = await Promise.all([grant(args), grant(args)])
    expect(first?.mediaUrl).toMatch(/^blob:/)
    expect(second?.mediaUrl).toBe(first?.mediaUrl)
    expect(methods().filter((method) => method === 'files.readChunk')).toHaveLength(1)

    mtime = 2
    expect((await grant(args))?.mediaUrl).not.toBe(first?.mediaUrl)
    expect(URL.revokeObjectURL).toHaveBeenCalledWith(first?.mediaUrl)
  })
})
