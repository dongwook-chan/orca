import { getAppEnvironment } from '../../../../shared/app-lifecycle/app-environment'
import { antigravityChatSignIn } from '../../../antigravity/antigravity-chat-account'
import { antigravitySignInHoldsNativeLogin } from '../../../antigravity/antigravity-chat-sign-in'
import { getAntigravityAccountService } from '../../../antigravity/native-account-host'
import {
  resolvePromptFreeLogin,
  type AntigravityUsageLoginToken
} from '../../../antigravity/native-account-usage-reading'
import { isSameAntigravityLogin } from '../../../antigravity/native-account-usage-schema'
import { fetchAntigravityRateLimits } from '../../../rate-limits/providers/antigravity/antigravity-usage-fetcher'
import { resolveAntigravityHostHome } from '../../../rate-limits/providers/antigravity/antigravity-usage-host-program'
import type { AuthHost, AuthVerdict } from '../contract'

function unchanged(before: AntigravityUsageLoginToken, after: AntigravityUsageLoginToken): boolean {
  if (before.kind === 'keychain') {
    return (
      after.kind === 'keychain' &&
      before.fingerprint === after.fingerprint &&
      before.rewrites === after.rewrites
    )
  }
  return (
    after.kind === 'credential' &&
    before.credential.unified === after.credential.unified &&
    before.credential.refreshToken === after.credential.refreshToken &&
    isSameAntigravityLogin(before.credential, after.credential)
  )
}

export async function checkAntigravity(host: AuthHost, signal: AbortSignal): Promise<AuthVerdict> {
  const target = { runtime: 'host', wslDistro: null } as const
  if (
    antigravitySignInHoldsNativeLogin() ||
    resolveAntigravityHostHome(process.env, process.platform) !==
      getAppEnvironment().getPath('home')
  ) {
    return 'unknown'
  }
  const { revision } = antigravityChatSignIn.get()
  const service = await getAntigravityAccountService(target)
  const readLogin = () =>
    service.runPromptFreeUsageOp(
      async (deps) =>
        (
          await resolvePromptFreeLogin(
            deps,
            { accounts: [], selectedAccountId: null },
            false,
            signal
          )
        ).login,
      'skip',
      signal
    )
  let before: AntigravityUsageLoginToken | null | undefined
  let verdict: AuthVerdict = 'unknown'
  await fetchAntigravityRateLimits({
    target,
    signal,
    networkProxySettings: host.store.getSettings(),
    resolveEnvironment: async () => process.env,
    beforeUsage: async () => {
      before = await readLogin()
      return Boolean(before) && !antigravitySignInHoldsNativeLogin()
    },
    onSilentAuth: (result) => {
      verdict = result
    }
  })
  const after = before && !signal.aborted ? await readLogin() : null
  return before &&
    after &&
    !signal.aborted &&
    !antigravitySignInHoldsNativeLogin() &&
    antigravityChatSignIn.get().revision === revision &&
    unchanged(before, after)
    ? verdict
    : 'unknown'
}
