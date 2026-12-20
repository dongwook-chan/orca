import { constants } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { readLocalFileBounded } from '../../../filesystem/local-file-io/local-regular-file-read'

export function requireSafe(ok: unknown): asserts ok {
  if (!ok) {
    throw new Error('Unsafe authentication backup input.')
  }
}

export function missing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function pinned(handle: FileHandle): string {
  return `/proc/self/fd/${handle.fd}`
}

// Walk from / using directory descriptors so a renamed ancestor cannot redirect an open.
export async function directory<T>(
  path: string,
  operation: (dir: string, fd: number) => Promise<T>,
  privateDir = false
): Promise<T> {
  requireSafe(process.platform === 'linux' && path === resolve(path) && path !== '/')
  const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_RDONLY
  let current = await open('/', flags)
  try {
    for (const segment of path.slice(1).split('/')) {
      const next = await open(join(pinned(current), segment), flags)
      await current.close()
      current = next
    }
    const stat = await current.stat()
    requireSafe(stat.uid === process.getuid?.() && !(stat.mode & (privateDir ? 0o077 : 0o022)))
    return await operation(pinned(current), current.fd)
  } finally {
    await current.close()
  }
}

export async function withFile<T>(
  dir: string,
  name: string,
  limit: number,
  operation: (bytes: Buffer, fd: number) => Promise<T>,
  privateFile = true
): Promise<T> {
  requireSafe(name === basename(name) && name !== '..' && name !== '.')
  const file = await open(
    join(dir, name),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  )
  try {
    const before = await file.stat()
    requireSafe(
      before.isFile() &&
        before.nlink === 1 &&
        before.uid === process.getuid?.() &&
        !(before.mode & (privateFile ? 0o077 : 0o022)) &&
        before.size <= limit
    )
    const bytes = await readLocalFileBounded(file, limit, before.size)
    const after = await file.stat()
    requireSafe(bytes.length === before.size && before.ctimeMs === after.ctimeMs)
    return await operation(bytes, file.fd)
  } finally {
    await file.close()
  }
}

export function readAt(
  dir: string,
  name: string,
  limit: number,
  privateFile = true
): Promise<Buffer> {
  return withFile(dir, name, limit, async (bytes) => bytes, privateFile)
}

export function readPrivate(path: string, limit: number): Promise<Buffer> {
  requireSafe(path === resolve(path))
  return directory(dirname(path), (dir) => readAt(dir, basename(path), limit))
}

export function json(bytes: Buffer): unknown {
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
}
