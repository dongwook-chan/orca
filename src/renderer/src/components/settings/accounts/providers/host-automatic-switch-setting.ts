import {
  SubscriptionDatesSchema,
  type SubscriptionDates
} from '../../../../../../shared/settings/subscription-dates'
import type { HostSettings } from '../../host-scope/host-settings-read'
import type { HostSettingsReply } from '../../host-scope/use-host-setting'
import type { ReserveAccounts } from '../../../../../../shared/settings/reserve-accounts'
import type { PausedAccounts } from '../../../../../../shared/settings/paused-accounts'
import {
  hostAcceptsSettingWrite,
  readHostOwnedSetting,
  type AutomaticAccountSwitchStrategy
} from '../../../../../../shared/settings/host-owned-settings'

type HostAutomaticSwitchState = {
  fiveHour?: number | null
  weekly?: number | null
  dates?: SubscriptionDates
  weeklyResetAvailable: boolean
  externalUsageAvailable: boolean
  enabled: boolean
  returnOnRecovery?: boolean
  strategy?: AutomaticAccountSwitchStrategy
  reserveAccounts?: ReserveAccounts
  pausedAccounts?: PausedAccounts
}

export const readSetting = (
  settings: HostSettingsReply,
  reply: HostSettings
): HostAutomaticSwitchState | undefined => {
  const enabled = readHostOwnedSetting(settings, 'automaticAccountSwitching')
  if (enabled === undefined) {
    return undefined
  }
  return {
    enabled,
    dates: SubscriptionDatesSchema.safeParse(reply.accountSubscriptionDates).data,
    externalUsageAvailable:
      'supportsExternalUsageOrder' in settings && settings.supportsExternalUsageOrder === true,
    weeklyResetAvailable:
      'supportsWeeklyResetOrder' in settings && settings.supportsWeeklyResetOrder === true,
    fiveHour: hostAcceptsSettingWrite(settings, 'automaticAccountFiveHourPercent')
      ? readHostOwnedSetting(settings, 'automaticAccountFiveHourPercent')
      : undefined,
    weekly: hostAcceptsSettingWrite(settings, 'automaticAccountWeeklyPercent')
      ? readHostOwnedSetting(settings, 'automaticAccountWeeklyPercent')
      : undefined,
    returnOnRecovery: hostAcceptsSettingWrite(settings, 'automaticAccountReturn')
      ? readHostOwnedSetting(settings, 'automaticAccountReturn')
      : undefined,
    strategy: hostAcceptsSettingWrite(settings, 'automaticAccountSwitchStrategy')
      ? readHostOwnedSetting(settings, 'automaticAccountSwitchStrategy')
      : undefined,
    reserveAccounts: hostAcceptsSettingWrite(settings, 'reserveAccounts')
      ? readHostOwnedSetting(settings, 'reserveAccounts')
      : undefined,
    pausedAccounts: hostAcceptsSettingWrite(settings, 'pausedAccounts')
      ? readHostOwnedSetting(settings, 'pausedAccounts')
      : undefined
  }
}
