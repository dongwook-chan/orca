import { idleCodexChatRevision } from '../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import { idleCodexGenerationRevision } from '../../text-generation/execution/codex-generation-activity'
import { structuredAgentSessionHostRefusal } from '../agent-session/installation/structured-agent-session-host-refusal'
import type { OrcaRuntimeWithWindowOwnership } from '../window-ownership/orca-runtime-window-ownership'
import type { RuntimeAccountController } from '../agent-session/environment/runtime-account-controller'
import type { TerminalIdentitySource } from '../terminal/identity/terminal-identity-source'

export function bindCodexActivity(
  runtime: Pick<
    OrcaRuntimeWithWindowOwnership,
    | 'agentTransitions'
    | 'startupWorkerAuthority'
    | 'structuredAgentSessionLaunchContinuation'
    | 'hasConnectedLocalPty'
  >,
  accounts: RuntimeAccountController,
  identity: TerminalIdentitySource
): void {
  let terminalRevision = 0
  identity.handleTouches.listenPty(() => {
    terminalRevision++
  })
  accounts.onRateLimits.add(({ codexExternalUsage }) => {
    if (!codexExternalUsage) {
      return
    }
    void runtime.structuredAgentSessionLaunchContinuation.continued
      .then(async (outcome) => {
        await outcome.goneCut
        if (outcome.cutUnknown && !outcome.noHost) {
          return
        }
        codexExternalUsage.bindActivity(() => {
          if (runtime.startupWorkerAuthority.isPending() || structuredAgentSessionHostRefusal()) {
            return
          }
          // Even a plain shell can launch Codex without reporting a hook or foreground title.
          if (runtime.hasConnectedLocalPty()) {
            return
          }
          const hooks = runtime.agentTransitions.idleLocalRevision()
          const chats = idleCodexChatRevision()
          const generation = idleCodexGenerationRevision()
          if (hooks === undefined || chats === undefined || generation === undefined) {
            return
          }
          return `${terminalRevision}:${hooks}:${chats}:${generation}`
        })
      })
      .catch(() => codexExternalUsage.interrupt())
  })
}
