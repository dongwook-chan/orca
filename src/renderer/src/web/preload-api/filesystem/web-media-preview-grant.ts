import {
  filePreviewForPath,
  streamsPreviewByRange
} from '../../../../../shared/file-preview/file-preview-kind'
import { playableBrowserMediaMimeType } from '../../../../../shared/file-preview/media-mime-types'
import {
  remoteFilePath,
  remoteFileRequest
} from '../../../../../shared/file-access/remote-file-locator'
import type { RemoteFilePreviewAddress } from '../../../../../shared/file-preview/remote-file-preview-address'
import type { RuntimeFileReadChunkResult } from '../../../../../shared/file-content/runtime-file-read'
import {
  RuntimeRpcCallError,
  unwrapRuntimeRpcResult
} from '../../../runtime/rpc/calls/runtime-rpc-result'
import {
  readFileInChunks,
  type ChunkedFileReader
} from '../../../runtime/files/reads/runtime-paged-file-read'
import type { RuntimeFileSnapshot } from '../../../runtime/files/reads/runtime-file-range-client'
import { callEnvironmentEnvelope } from '../../runtime/client/web-runtime-calls'
import { resolveEnvironment } from '../../runtime/client/web-runtime-session'
import { getPreferredWebRuntimeConnection } from '../../pairing/web-runtime-environment'
import {
  RUNTIME_MEDIA_STREAM_PATH,
  type RuntimeMediaStreamGrant
} from '../../../../../shared/file-preview/runtime-media-stream'

type WebMediaPreview = {
  content: string
  isBinary: true
  mimeType: string
  mediaUrl: string
  size?: number
}

const WEB_MEDIA_PREVIEW_MAX_BYTES = 100 * 1024 * 1024
const WEB_MEDIA_PREVIEW_URL_CACHE_LIMIT = 12

/**
 * The runtime's HTTP address for media, or null where the page may not use it: another origin cannot
 * carry the sign-in, and plain HTTP would expose bytes the encrypted socket protects.
 */
export function mediaStreamBaseUrl(
  endpoint: string,
  page: Pick<Location, 'origin' | 'protocol' | 'hostname'>
): string | null {
  const isLoopback = page.hostname === 'localhost' || page.hostname === '127.0.0.1'
  if (page.protocol !== 'https:' && !isLoopback) {
    return null
  }
  let url: URL
  try {
    url = new URL(endpoint.replace(/^ws/i, 'http'))
  } catch {
    return null
  }
  return url.origin === page.origin
    ? `${url.origin}${url.pathname.replace(/\/+$/, '')}${RUNTIME_MEDIA_STREAM_PATH}`
    : null
}

/** Browsers have no orca-media scheme, so audio/video play over HTTP ranges, or whole from a Blob URL where they cannot. */
export function createWebRuntimeFilePreviewGrant(): (
  args: RemoteFilePreviewAddress
) => Promise<WebMediaPreview | null> {
  const downloads = new Map<string, { version: string; preview: Promise<WebMediaPreview | null> }>()
  const forget = (key: string): void => {
    const download = downloads.get(key)
    downloads.delete(key)
    void download?.preview.then(
      (preview) => preview && URL.revokeObjectURL(preview.mediaUrl),
      () => {}
    )
  }

  return async (args) => {
    const filePath = remoteFilePath(args)
    const preview = filePreviewForPath(filePath)
    if (!preview || !streamsPreviewByRange(preview)) {
      return null
    }
    const statReq = remoteFileRequest(args.worktree, args, 'stat')
    const chunkReq = remoteFileRequest(args.worktree, args, 'readChunk')
    const callPinned = async <TResult>(method: string, params: unknown): Promise<TResult> =>
      unwrapRuntimeRpcResult(
        await callEnvironmentEnvelope<TResult>(
          args.environmentId,
          method,
          params,
          30_000,
          args.expectedEnvironmentPairingRevision
        )
      )
    const baseUrl = mediaStreamBaseUrl(
      getPreferredWebRuntimeConnection(resolveEnvironment(args.environmentId)).endpoint,
      window.location
    )
    if (baseUrl) {
      try {
        const stream = await callPinned<RuntimeMediaStreamGrant>(
          'files.openMediaStream',
          statReq.params
        )
        return {
          content: '',
          isBinary: true,
          mimeType: preview.mimeType,
          mediaUrl: `${baseUrl}${stream.token}`,
          size: stream.size
        }
      } catch (error) {
        // An older or stricter host refuses the method; its chunk reads still answer.
        if (!(error instanceof RuntimeRpcCallError)) {
          throw error
        }
      }
    }
    const stat = (): Promise<RuntimeFileSnapshot> =>
      callPinned<RuntimeFileSnapshot>(statReq.method, statReq.params)
    const { size, mtime, ctime } = await stat()
    const version = `${size}:${mtime}:${ctime}`
    const key = `${args.environmentId}\0${args.worktree}\0${filePath}`
    const current = downloads.get(key)
    // Why: opening a workspace reports every file as changed, which must not download the same bytes twice.
    if (current?.version === version) {
      return current.preview
    }
    forget(key)
    const download = {
      version,
      preview: downloadMedia(preview.mimeType, {
        stat,
        readChunk: (offset, length) =>
          callPinned<RuntimeFileReadChunkResult>(chunkReq.method, {
            ...chunkReq.params,
            offset,
            length
          })
      })
    }
    downloads.set(key, download)
    for (const oldest of downloads.keys()) {
      if (downloads.size <= WEB_MEDIA_PREVIEW_URL_CACHE_LIMIT) {
        break
      }
      forget(oldest)
    }
    try {
      return await download.preview
    } catch (error) {
      if (downloads.get(key) === download) {
        downloads.delete(key)
      }
      throw error
    }
  }
}

async function downloadMedia(
  mimeType: string,
  reader: ChunkedFileReader
): Promise<WebMediaPreview | null> {
  const paged = await readFileInChunks(reader, { maxBytes: WEB_MEDIA_PREVIEW_MAX_BYTES })
  if (paged.kind !== 'ok' || paged.bytes.byteLength === 0) {
    return null
  }
  const blob = new Blob([paged.bytes], { type: playableBrowserMediaMimeType(mimeType) })
  return {
    content: '',
    isBinary: true,
    mimeType,
    mediaUrl: URL.createObjectURL(blob),
    size: paged.bytes.byteLength
  }
}
