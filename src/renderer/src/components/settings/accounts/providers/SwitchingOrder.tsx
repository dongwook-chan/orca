import type { AutomaticAccountSwitchStrategy } from '../../../../../../shared/settings/host-owned-settings'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { useTranslate } from '@/i18n/use-translate'
import { SettingsRow } from '../../form-controls/SettingsFormControls'
import { SearchableSetting } from '../../section-layout/SearchableSetting'

export function SwitchingOrder({
  strategy,
  externalUsageAvailable,
  weeklyResetAvailable,
  subscriptionAvailable,
  saving,
  onChange
}: {
  strategy: AutomaticAccountSwitchStrategy
  weeklyResetAvailable: boolean
  externalUsageAvailable: boolean
  subscriptionAvailable: boolean
  saving: boolean
  onChange: (strategy: AutomaticAccountSwitchStrategy) => void
}) {
  const t = useTranslate()
  const strategyLabel = t('accounts.automaticSwitch.strategy', 'Switching order')
  return (
    <SearchableSetting title={strategyLabel} forceVisible>
      <SettingsRow
        label={strategyLabel}
        description={
          strategy === 'external-usage'
            ? t(
                'accounts.automaticSwitch.externalUsageHelp',
                'Codex estimates weekly usage growth while this host is idle, in percentage points per hour over 7 days. Under 6 observed hours, it uses the median rate or zero if none qualify. Earlier weekly resets break ties.'
              )
            : strategy === 'subscription-expiry'
              ? t(
                  'accounts.subscription.orderHelp',
                  'Set the last paid day on each account below. New Claude and Codex launches and eligible limit switches prefer the earliest date through the end of that day in UTC.'
                )
              : strategy === 'weekly-reset'
                ? t(
                    'accounts.automaticSwitch.weeklyResetHelp',
                    'New Claude and Codex launches prefer accounts with at least 5% left in both windows.'
                  )
                : strategy === 'fixed'
                  ? t(
                      'accounts.automaticSwitch.fixedHelp',
                      'Start at the top of the saved list each time.'
                    )
                  : t(
                      'accounts.automaticSwitch.rotationHelp',
                      'Start after the current account and wrap around to the top.'
                    )
        }
        control={
          <Select
            value={strategy}
            disabled={saving}
            onValueChange={(value) => {
              if (
                value === 'fixed' ||
                value === 'rotation' ||
                (externalUsageAvailable && value === 'external-usage') ||
                (subscriptionAvailable && value === 'subscription-expiry') ||
                (weeklyResetAvailable && value === 'weekly-reset')
              ) {
                onChange(value)
              }
            }}
          >
            <SelectTrigger size="sm" aria-label={strategyLabel}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="rotation">
                {t('accounts.automaticSwitch.rotation', 'Rotate in order')}
              </SelectItem>
              <SelectItem value="fixed">
                {t('accounts.automaticSwitch.fixed', 'Fixed priority')}
              </SelectItem>
              {weeklyResetAvailable && (
                <SelectItem value="weekly-reset">
                  {t('accounts.automaticSwitch.weeklyReset', 'Soonest weekly reset')}
                </SelectItem>
              )}
              {externalUsageAvailable && (
                <SelectItem value="external-usage">
                  {t('accounts.automaticSwitch.externalUsage', 'Highest external usage')}
                </SelectItem>
              )}
              {subscriptionAvailable && (
                <SelectItem value="subscription-expiry">
                  {t('accounts.subscription.order', 'Soonest subscription end')}
                </SelectItem>
              )}
            </SelectContent>
          </Select>
        }
      />
    </SearchableSetting>
  )
}
