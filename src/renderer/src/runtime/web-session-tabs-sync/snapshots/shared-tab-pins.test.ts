import { afterEach, expect, it } from 'vitest'
import {
  ENV,
  HOST_SURFACE_ID,
  LEAF_ID,
  NOW,
  WT,
  makeSnapshot,
  makeState,
  resetWebSessionTabsSyncTestState
} from '../testing/web-session-tabs-sync.test-fixture'
import { applyWebSessionTabsSnapshot } from './snapshot-api'

afterEach(resetWebSessionTabsSyncTestState)

it('applies pin-only changes from a second client and clears pins omitted by the host', () => {
  const state = makeState()
  function receive(version: number, terminal: boolean, chat: boolean) {
    const snapshot = makeSnapshot(
      [
        {
          type: 'terminal',
          id: HOST_SURFACE_ID,
          parentTabId: 'host-tab-1',
          leafId: LEAF_ID,
          title: 'Shell',
          status: 'ready',
          terminal: 'handle',
          isActive: true,
          ...(terminal ? { isPinned: true } : {})
        },
        {
          type: 'agent-session',
          id: 'agent-session:chat',
          sessionId: 'chat',
          agent: 'codex',
          title: 'Chat',
          isActive: false,
          ...(chat ? { isPinned: true } : {})
        }
      ],
      { snapshotVersion: version }
    )
    Object.assign(state, applyWebSessionTabsSnapshot(state, snapshot, ENV, NOW))
    const tabs = state.unifiedTabsByWorktree[WT]!
    const group = state.groupsByWorktree[WT]![0]!
    return {
      terminal: state.tabsByWorktree[WT]![0]!.isPinned,
      pins: tabs.filter((tab) => tab.isPinned).map((tab) => tab.contentType),
      first: tabs.find((tab) => tab.id === group.tabOrder[0])?.contentType
    }
  }
  receive(1, false, false)
  expect(receive(2, false, true)).toEqual({
    terminal: false,
    pins: ['agent-session'],
    first: 'agent-session'
  })
  expect(receive(3, true, false)).toEqual({ terminal: true, pins: ['terminal'], first: 'terminal' })
  expect(receive(4, false, false)).toEqual({ terminal: false, pins: [], first: 'terminal' })
})
