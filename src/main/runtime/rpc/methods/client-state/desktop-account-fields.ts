import { InvalidArgumentError, type RpcContext } from '../../core'
import { isPersonCaller } from '../orchestration/access/worker-approval-access'
import type { RuntimeClientSettingsUpdate } from '../../../client/settings/runtime-client-settings-shape'

function canEditSubscriptionDates(ctx: RpcContext) {
  return (
    ctx.callerScope?.kind === 'runtime-paired' &&
    !ctx.callerScope.browser &&
    ctx.caller?.kind === 'paired-device' &&
    !ctx.plugin &&
    ctx.clientKind !== 'mobile' &&
    isPersonCaller(ctx)
  )
}

// Keep private rows out of settings snapshots that clients merge or forward.
export function desktopAccountFields(ctx: RpcContext) {
  return canEditSubscriptionDates(ctx)
    ? {
        accountSubscriptionDates:
          ctx.runtime.requireStore().getSettings().accountSubscriptionDates ?? {}
      }
    : {}
}

export function checkSubscriptionWrite(
  params: Pick<
    RuntimeClientSettingsUpdate,
    'subscriptionDateEdit' | 'automaticAccountSwitchStrategy'
  >,
  context: RpcContext
) {
  if (
    (params.subscriptionDateEdit !== undefined ||
      params.automaticAccountSwitchStrategy === 'subscription-expiry') &&
    !canEditSubscriptionDates(context)
  ) {
    throw new InvalidArgumentError('Change subscription dates from the Orca desktop app.')
  }
}
