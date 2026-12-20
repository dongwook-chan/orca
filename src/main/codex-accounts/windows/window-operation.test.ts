import { describe, expect, it } from 'vitest'
import {
  canOpenCodexWindow,
  codexWindowState,
  type CodexWindowTarget
} from '../../../shared/agent-usage/rate-limits/codex-window'
import type { ProviderRateLimits } from '../../../shared/agent-usage/rate-limits/rate-limit-types'
import { CodexWindowOperations, openIdleWindow } from './window-operation'

const checked = 1_750_000_000_000
function reading(drift: number): ProviderRateLimits {
  return {
    provider: 'codex',
    updatedAt: checked,
    error: null,
    status: 'ok',
    weekly: null,
    session: {
      windowMinutes: 300,
      usedPercent: 0,
      resetsAt: checked + 18_000_000 + drift,
      resetDescription: null
    }
  }
}
const target = (accountId: string): CodexWindowTarget => ({
  accountId,
  accountRevision: 1,
  runtime: 'host',
  wslDistro: null
})

describe('Codex quota admission', () => {
  it('uses the measurement time even when the reading has aged and zero is rounded', () => {
    expect(codexWindowState(reading(-5000))).toBe('idle')
    expect(codexWindowState(reading(5000))).toBe('idle')
    expect(codexWindowState(reading(-5001))).toBe('started')
    expect(codexWindowState(reading(5001))).toBe('unknown')
    expect(codexWindowState(reading(-18_000_000))).toBe('unknown')
    expect(
      canOpenCodexWindow({
        ...reading(0),
        weekly: { windowMinutes: 10080, usedPercent: 100, resetsAt: null, resetDescription: null }
      })
    ).toBe(false)
    expect(canOpenCodexWindow({ ...reading(0), status: 'error' })).toBe(false)
  })

  it('never submits twice, admits only the confirmed list and rechecks before each turn', async () => {
    const states = new Map(['a', 'b', 'c'].map((id) => [id, reading(0)]))
    const sent: string[] = []
    const finished = Promise.withResolvers<void>()
    const jobs = new CodexWindowOperations(async ({ accountId }, stage) => {
      const result = await openIdleWindow(
        async () => states.get(accountId) ?? null,
        async () => {
          sent.push(accountId)
          if (accountId === 'a') {
            states.set('b', reading(-6000))
            states.set('d', reading(0))
            throw new Error('Lost reply')
          }
          states.set(accountId, reading(-9000))
          return true
        },
        stage
      )
      if (accountId === 'c') {
        finished.resolve()
      }
      return result
    })
    const request = { requestId: 'batch', targets: ['a', 'b', 'c'].map(target) }
    jobs.start(request)
    jobs.start(request)
    expect(() => jobs.start({ ...request, requestId: 'overlap' })).toThrow('already running')
    await finished.promise
    await Promise.resolve()
    expect(jobs.start(request)).toEqual({
      stage: 'done',
      results: [
        { accountId: 'a', outcome: 'failed' },
        { accountId: 'b', outcome: 'skipped' },
        { accountId: 'c', outcome: 'confirmed' }
      ]
    })
    expect(sent).toEqual(['a', 'c'])
  })
})
