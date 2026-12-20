import { translate } from '@/i18n/i18n'
import { createLocalizedCatalog } from '@/i18n/localized-catalog'
import { translateSearchKeyword } from '../search/settings-search-keywords'

export const getRunningSessionSwitchSearchEntries = createLocalizedCatalog(() => {
  const shared = [
    ...translateSearchKeyword('auto.components.settings.accounts.search.06662af91e', 'account'),
    ...translateSearchKeyword('auto.components.settings.accounts.search.5b3f18ef4a', 'switch'),
    ...translateSearchKeyword('accounts.claude.switchSessions.keyword.restart', 'restart'),
    ...translateSearchKeyword('accounts.claude.switchSessions.keyword.running', 'running'),
    ...translateSearchKeyword('auto.components.settings.accounts.search.9c4e40cf6b', 'session')
  ]
  return {
    claude: {
      title: translate('accounts.claude.switchSessions.settingTitle', 'Running Claude terminals'),
      description: translate(
        'accounts.claude.switchSessions.settingDescription',
        'Idle sessions resume on the new account. You can restart busy sessions manually.'
      ),
      keywords: [
        ...translateSearchKeyword('auto.components.settings.accounts.search.e14049e1a8', 'claude'),
        ...shared
      ]
    },
    antigravity: {
      title: translate(
        'accounts.antigravity.switchSessions.settingTitle',
        'Running Antigravity terminals'
      ),
      description: translate(
        'accounts.antigravity.switchSessions.settingDescription',
        'Idle sessions with saved chats resume on the new account. Other sessions keep running until you restart them.'
      ),
      keywords: [
        ...translateSearchKeyword('accounts.antigravity.keyword.antigravity', 'antigravity'),
        ...translateSearchKeyword('accounts.antigravity.keyword.agy', 'agy'),
        ...shared
      ]
    }
  }
})

export const getAutomaticSwitchSearchEntry = createLocalizedCatalog(() => ({
  title: translate('accounts.automaticSwitch.title', 'Switch accounts automatically'),
  keywords: [
    translate('accounts.subscription.order', 'Soonest subscription end'),
    translate('accounts.subscription.label', 'Subscription end date'),
    translate('accounts.subscription.search', 'Subscription expiry expiration paid through'),
    translate('accounts.reserve.set', 'Keep in reserve'),
    translate('accounts.earlyUsage', '5-hour weekly usage threshold'),
    translate('accounts.automaticSwitch.return', 'Return to a higher-priority account'),
    translate('accounts.automaticSwitch.strategy', 'Switching order'),
    translate('accounts.automaticSwitch.rotation', 'Rotate in order'),
    translate('accounts.automaticSwitch.fixed', 'Fixed priority'),
    translate('accounts.automaticSwitch.externalUsage', 'Highest external usage'),
    translate('accounts.automaticSwitch.externalSearch', 'Codex idle weekly usage estimate'),
    translate('accounts.automaticSwitch.weeklyReset', 'Soonest weekly reset')
  ]
}))
