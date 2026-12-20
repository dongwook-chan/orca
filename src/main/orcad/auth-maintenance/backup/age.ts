import { runProcess } from '@orca/process-host'
import { requireSafe } from './files'
import { maxBytes } from './format'

const header = Buffer.from('age-encryption.org/v1\n')
export function checkCiphertext(bytes: Buffer): void {
  requireSafe(bytes.length <= maxBytes && bytes.subarray(0, header.length).equals(header))
}

export async function age(
  input: Buffer,
  signal: AbortSignal,
  recipientsOrIdentity: string[] | number
): Promise<Buffer> {
  const encrypt = Array.isArray(recipientsOrIdentity)
  const result = await runProcess({
    program: '/usr/bin/age',
    args: encrypt
      ? ['--encrypt', ...recipientsOrIdentity.flatMap((key) => ['--recipient', key])]
      : ['--decrypt', '--identity', '/proc/self/fd/3'],
    stdio: encrypt ? 'pipe' : ['pipe', 'pipe', 'pipe', recipientsOrIdentity],
    input,
    signal,
    timeoutMs: 15000,
    launch: () => null,
    env: { PATH: '/usr/bin:/bin' },
    cwd: '/',
    captureStdoutAsBytes: true,
    maxOutputBytes: maxBytes,
    killOnOutputLimit: true
  })
  signal.throwIfAborted()
  requireSafe(
    result.code === 0 && !result.timedOut && !result.outputTruncated && result.stdoutBytes?.length
  )
  return result.stdoutBytes
}
