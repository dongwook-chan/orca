// @vitest-environment happy-dom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import MediaViewer from './MediaViewer'

const src = 'https://orca.example/runtime/media-stream/abc'

function failPlayback(status: number): { onSourceExpired: ReturnType<typeof vi.fn> } {
  const onSourceExpired = vi.fn()
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status }))
  const { container } = render(
    <MediaViewer
      src={src}
      mimeType="video/mp4"
      filePath="/work/clip.mp4"
      onSourceExpired={onSourceExpired}
    />
  )
  fireEvent.error(container.querySelector('video')!)
  return { onSourceExpired }
}

afterEach(() => vi.unstubAllGlobals())

describe('MediaViewer with an HTTP source', () => {
  it('loads the file again once its address expired', async () => {
    const { onSourceExpired } = failPlayback(404)
    await waitFor(() => expect(onSourceExpired).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reports a file that still answers but cannot play', async () => {
    const { onSourceExpired } = failPlayback(200)
    expect(await screen.findByRole('alert')).toBeTruthy()
    expect(onSourceExpired).not.toHaveBeenCalled()
  })
})
