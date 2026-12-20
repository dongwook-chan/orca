import { expect, it } from 'vitest'
import { fetchAntigravityRateLimits } from '../../../rate-limits/providers/antigravity/antigravity-usage-fetcher'
import {
  hostProbe,
  okUsageEnvelope
} from '../../../rate-limits/providers/antigravity/antigravity-usage-fetcher.test-fixture'

it('accepts only completed silent usage evidence, excluding ambiguous sign-in and proxy failures', async () => {
  async function probe(stderr: string, stdout = '', timedOut = false, version = '1.5.22') {
    let verdict = 'unknown'
    await fetchAntigravityRateLimits({
      ...hostProbe,
      resolveCommand: async () => '/synthetic/agy',
      runCommand: async (spec) => {
        if (spec.args?.[0] === '--version') {
          return { code: 0, stdout: version, stderr: '', timedOut: false, signal: null }
        }
        return { code: stderr ? 1 : 0, stdout, stderr, timedOut, signal: null }
      },
      onSilentAuth: (result) => {
        verdict = result
      }
    })
    return verdict
  }
  const rejection = 'AGY_ERROR: {"status":"UNAUTHENTICATED","error_code":401}'
  expect(await probe(rejection)).toBe('rejected')
  expect(await probe(rejection, '', true)).toBe('unknown')
  expect(await probe('Please sign in to view account usage')).toBe('unknown')
  expect(await probe('AGY_ERROR: {"error_code":429}')).toBe('unknown')
  expect(await probe(`proxy authentication required (407)\n${rejection}`)).toBe('unknown')
  expect(await probe('', okUsageEnvelope(0))).toBe('valid')
  expect(await probe('', okUsageEnvelope(), false, '1.5.21')).toBe('unknown')
})
