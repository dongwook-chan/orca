import { isOrcaSessionId } from '../../../../../shared/agent-session/identity/orca-session-address'
import type { BotDeepLinkOutcome } from '../../../../../shared/bot-deep-link'
import { toRuntimeExecutionHostId } from '../../../../../shared/execution-host/execution-host'
import { readStoredWebRuntimeEnvironment } from '../../pairing/web-runtime-environment'
import { noopUnsubscribe } from '../web-storage'

/** `?chat=<session ID>`, taken off the address so a reload does not open the chat again. */
function takeChatLink(): BotDeepLinkOutcome | null {
  const url = new URL(window.location.href)
  const sessionId = url.searchParams.get('chat')
  const environment = readStoredWebRuntimeEnvironment()
  if (!sessionId || !isOrcaSessionId(sessionId) || !environment) {
    return null
  }
  url.searchParams.delete('chat')
  window.history.replaceState(null, document.title, url)
  return { kind: 'hosted-chat', hostId: toRuntimeExecutionHostId(environment.id), sessionId }
}

/** The web client has no OS shell delivering orca:// links; only its own address can name a chat. */
export const WEB_PENDING_LINK_API = {
  onOpenSkillShare: () => noopUnsubscribe,
  consumePendingSkillShare: () => Promise.resolve(null),
  onBotLinkPending: () => noopUnsubscribe,
  consumePendingBotLink: () => Promise.resolve(takeChatLink()),
  onOpenPluginInstallLink: () => noopUnsubscribe,
  consumePendingPluginInstallLink: () => Promise.resolve(null)
}
