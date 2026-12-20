import { parseCodexLoginAuthUrl } from './codex-login-auth-url'
import { parseCodexDeviceAuthPrompt } from './codex-device-auth-prompt'
import type { CodexLoginSessionDependencies } from './codex-login-types'

const MAX_LOGIN_OUTPUT_CHARS = 4_000

export function createCodexLoginOutput(
  dependencies: CodexLoginSessionDependencies,
  openAuthUrl: ((url: string) => void) | null
) {
  const deviceAuth = dependencies.deviceAuth
  let output = ''
  const appendOutput = (chunk: Buffer): void => {
    output = `${output}${chunk.toString()}`
    if (output.length > MAX_LOGIN_OUTPUT_CHARS) {
      output = output.slice(-MAX_LOGIN_OUTPUT_CHARS)
    }
  }

  // Browser link is on stderr, device-auth on stdout; per-stream buffers stop interleaving splits.
  let publishedAuthUrl = false
  const readLoginStream = (): ((chunk: Buffer) => void) => {
    let text = ''
    return (chunk) => {
      appendOutput(chunk)
      if (publishedAuthUrl) {
        return
      }
      text = `${text}${chunk.toString()}`.slice(-MAX_LOGIN_OUTPUT_CHARS)
      if (deviceAuth) {
        const prompt = parseCodexDeviceAuthPrompt(text)
        if (prompt) {
          publishedAuthUrl = true
          deviceAuth.onPrompt(prompt)
        }
        return
      }
      const authUrl = parseCodexLoginAuthUrl(text)
      if (authUrl) {
        publishedAuthUrl = true
        dependencies.onAuthUrl(authUrl)
        openAuthUrl?.(authUrl)
      }
    }
  }
  const [readStdout, readStderr] = [readLoginStream(), readLoginStream()]

  return {
    readStdout,
    readStderr,
    diagnostic: () => (dependencies.privateStaging ? '' : output.trim())
  }
}
