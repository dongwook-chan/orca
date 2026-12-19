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
  weeklyResetAvailable,
  saving,
  onChange
}: {
  strategy: AutomaticAccountSwitchStrategy
  weeklyResetAvailable: boolean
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
          strategy === 'weekly-reset'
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
            </SelectContent>
          </Select>
        }
      />
    </SearchableSetting>
  )
}
