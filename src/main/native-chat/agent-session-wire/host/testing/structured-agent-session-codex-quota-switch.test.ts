import { afterEach, expect, it } from 'vitest'
import type { AgentChildWorkEvidence } from '../../../../../shared/agent-status/child-work/agent-status-child-work-evidence'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from './structured-agent-session-queued-message-rig.test-fixture'
import {
  HOST_TEST_NOW as NOW,
  HOST_TEST_SESSION as SESSION
} from './structured-agent-session-host-test-data.test-fixture'
import { eventually } from './structured-agent-session-queued-message-rig-provider.test-fixture'
import { appendUsageLimitedTurn } from './structured-agent-session-usage-limited-turn.test-fixture'

let rig: QueuedMessageTestRig | undefined
afterEach(async () => rig?.dispose())

function liveChildEvidence(id: string, kind: 'command' | 'monitor'): AgentChildWorkEvidence {
  return {
    type: 'live',
    observedAt: NOW,
    child: {
      handle: { idKind: 'task_id', id },
      kind,
      residency: 'background',
      state: 'working',
      stoppable: true
    }
  }
}

function endedChildEvidence(id: string): AgentChildWorkEvidence {
  return {
    type: 'ended',
    observedAt: NOW + 10_000,
    handle: { idKind: 'task_id', id },
    outcome: 'succeeded'
  }
}

it('resumes a switched Codex quota failure exactly once over live commands while protecting other work', async () => {
  let now = NOW
  let selected = '/homes/a'
  const codexHome = () => ({ variable: 'CODEX_HOME', path: selected })
  const chat = await createQueuedMessageTestRig({
    restartable: true,
    now: () => now,
    usageLimitAutoContinue: {
      isEnabled: () => true,
      isWorkspaceAsleep: () => false,
      subscribe: () => () => {}
    },
    acquiredAccountHome: codexHome
  })
  rig = chat
  const { host } = chat
  host.deps.launchAccountHome = async () => codexHome()
  await chat.settleAccepted(await chat.workingSend(), 'one')
  await eventually(() => {
    const { conversationDelivery, sessions } = host.collaboratorsForTests()
    expect(conversationDelivery.loop.isRunning(SESSION)).toBe(false)
    expect(sessions.get(SESSION)?.activityRead).toBeUndefined()
  })
  await chat.store.setSessionTabVisibility(SESSION, true)
  const session = host.collaboratorsForTests().sessions.get(SESSION)!
  const conversation = () => chat.store.getRecord(SESSION)?.providerHandleChain.at(-1)?.handle
  const original = conversation()
  expect(original).toBeDefined()
  await appendUsageLimitedTurn(session.journal, {
    fence: 1,
    at: NOW + 1,
    resetsAt: NOW + 3_600_000
  })
  host.publishChildWorkEvidence(SESSION, [
    liveChildEvidence('browser', 'command'),
    liveChildEvidence('python', 'command'),
    liveChildEvidence('watch', 'monitor')
  ])
  selected = '/homes/b'
  now += 20_000
  await host.usageLimitContinue.tick()
  const held = await host.readUsageLimitContinue(SESSION)
  expect(held).toMatchObject({ state: 'scheduled', resetsAt: NOW + 3_600_000 })
  expect(held?.continueAt).toBeUndefined()
  expect(session.child?.accountHome).toMatchObject({ path: '/homes/a' })
  host.publishChildWorkEvidence(SESSION, [endedChildEvidence('watch')])
  const starts = chat.starts.mock.calls.length
  await host.usageLimitContinue.tick()
  expect((await host.readUsageLimitContinue(SESSION))?.continueAt).toBe(now)
  now += 15_000
  await host.usageLimitContinue.tick()
  await eventually(() => expect(session.child?.accountHome).toEqual(codexHome()))
  await host.usageLimitContinue.tick()
  expect(chat.starts.mock.calls).toHaveLength(starts + 1)
  expect(conversation()).toEqual(original)
})
