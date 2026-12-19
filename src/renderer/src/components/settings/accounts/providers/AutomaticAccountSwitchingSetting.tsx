import { isReserve, type ReserveAccounts } from '../../../../../../shared/settings/reserve-accounts'
import { useEffect, useRef, useState, useTransition } from 'react'
import { toast } from 'sonner'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue
} from '@/components/ui/select'
import { useTranslate } from '@/i18n/use-translate'
import { onAutomaticAccountSwitchChanged } from '@/runtime/rpc/subscriptions/runtime-client-events'
import { errorMessage } from '../../../../../../shared/errors/error-message'
import { toRuntimeExecutionHostId } from '../../../../../../shared/execution-host/execution-host'
import {
  hostAcceptsSettingWrite,
  readHostOwnedSetting,
  resolveHostOwnedSetting,
  type AutomaticAccountSwitchStrategy,
  type AutomaticAccountSwitchProvider
} from '../../../../../../shared/settings/host-owned-settings'
import type { PausedAccounts } from '../../../../../../shared/settings/paused-accounts'
import { useServerSettingValue, type HostSettingsReply } from '../../host-scope/use-host-setting'
import { SettingsRow, SettingsSwitchRow } from '../../form-controls/SettingsFormControls'
import { SettingsTitleWithBadge } from '../../form-controls/SettingsTitleWithBadge'
import { SearchableSetting } from '../../section-layout/SearchableSetting'
import type {
  AccountsPanePaused,
  AccountsPaneSectionModel,
  ReserveControl
} from '../accounts-pane-types'

const EMPTY_PAUSED_ACCOUNTS: PausedAccounts = {}

type ThresholdKey = 'automaticAccountFiveHourPercent' | 'automaticAccountWeeklyPercent'

type HostAutomaticSwitchState = {
  fiveHour?: number | null
  weekly?: number | null
  enabled: boolean
  returnOnRecovery?: boolean
  strategy?: AutomaticAccountSwitchStrategy
  reserveAccounts?: ReserveAccounts
  pausedAccounts?: PausedAccounts
}

const readSetting = (settings: HostSettingsReply): HostAutomaticSwitchState | undefined => {
  const enabled = readHostOwnedSetting(settings, 'automaticAccountSwitching')
  if (enabled === undefined) {
    return undefined
  }
  return {
    enabled,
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

export function useAutomaticAccountSwitching({
  available,
  environmentId,
  settings,
  updateSettingsOrThrow
}: {
  available: boolean
  environmentId: string | null
} & Pick<AccountsPaneSectionModel, 'settings' | 'updateSettingsOrThrow'>) {
  const t = useTranslate()
  const owner = available ? environmentId : null
  const updateFailedMessage = t(
    'accounts.automaticSwitch.saveFailed',
    'Could not save automatic account switching'
  )
  const { setting, retry, update } = useServerSettingValue({
    environmentId: owner,
    read: readSetting,
    updateFailedMessage
  })
  useEffect(
    () =>
      owner ? onAutomaticAccountSwitchChanged(retry, toRuntimeExecutionHostId(owner)) : undefined,
    [owner, retry]
  )
  const [localPendingPaused, setLocalPendingPaused] = useState<PausedAccounts | null>(null)
  const [savingReserve, startReserve] = useTransition()
  const localGenerationRef = useRef(0)

  if (!available || (owner && setting.state !== 'ready')) {
    return null
  }
  const remote = owner && setting.state === 'ready' ? setting.value : undefined
  const enabled = remote?.enabled ?? settings.automaticAccountSwitching === true
  const fiveHour = remote
    ? remote.fiveHour
    : resolveHostOwnedSetting(settings, 'automaticAccountFiveHourPercent')
  const weekly = remote
    ? remote.weekly
    : resolveHostOwnedSetting(settings, 'automaticAccountWeeklyPercent')
  const returnOnRecovery = remote
    ? remote.returnOnRecovery
    : resolveHostOwnedSetting(settings, 'automaticAccountReturn')
  const strategy = remote
    ? remote.strategy
    : resolveHostOwnedSetting(settings, 'automaticAccountSwitchStrategy')
  const pausedValue = remote
    ? remote.pausedAccounts
    : (localPendingPaused ?? settings.pausedAccounts ?? EMPTY_PAUSED_ACCOUNTS)

  const reserveAccounts = remote
    ? remote.reserveAccounts
    : resolveHostOwnedSetting(settings, 'reserveAccounts')
  const reserveControl: ReserveControl | undefined =
    enabled && reserveAccounts
      ? (provider, { id, createdAt }, busy) => {
          const reserved = isReserve({ reserveAccounts }, provider, { id, createdAt })
          return {
            reserved,
            disabled: busy || savingReserve,
            onToggle: () =>
              startReserve(() =>
                save({ reserveAccounts: { [provider]: [{ id, createdAt, reserve: !reserved }] } })
              )
          }
        }
      : undefined

  const pausedAccounts: AccountsPanePaused | undefined =
    enabled && pausedValue !== undefined
      ? {
          isPaused: (provider, id) => pausedValue[provider]?.includes(id) === true,
          toggle: (provider: AutomaticAccountSwitchProvider, id: string) => {
            const current = pausedValue[provider] ?? []
            const nextIds = current.includes(id)
              ? current.filter((entry) => entry !== id)
              : [...current, id]
            const nextMap: PausedAccounts = { ...pausedValue, [provider]: nextIds }
            const patch = { pausedAccounts: { [provider]: nextIds } }
            if (owner) {
              void update(patch, {
                enabled,
                strategy,
                returnOnRecovery,
                fiveHour,
                weekly,
                reserveAccounts,
                pausedAccounts: nextMap
              })
              return
            }
            const generation = ++localGenerationRef.current
            setLocalPendingPaused(nextMap)
            void Promise.resolve(updateSettingsOrThrow(patch))
              .catch((error) => {
                toast.error(updateFailedMessage, { description: errorMessage(error) })
              })
              .finally(() => {
                if (generation === localGenerationRef.current) {
                  setLocalPendingPaused(null)
                }
              })
          }
        }
      : undefined

  const save = async (
    patch:
      | Partial<Record<ThresholdKey, number | null>>
      | { reserveAccounts: ReserveAccounts }
      | { automaticAccountReturn: boolean }
      | { automaticAccountSwitching: boolean }
      | { automaticAccountSwitchStrategy: AutomaticAccountSwitchStrategy }
  ) => {
    try {
      await (owner ? update(patch) : updateSettingsOrThrow(patch))
    } catch {
      toast.error(updateFailedMessage)
    }
  }
  return {
    enabled,
    strategy,
    returnOnRecovery,
    fiveHour,
    weekly,
    saveThreshold: (key: ThresholdKey, percent: number | null) => save({ [key]: percent }),
    saveReturn: (on: boolean) => save({ automaticAccountReturn: on }),
    pausedAccounts,
    reserveControl,
    save: (on: boolean) => save({ automaticAccountSwitching: on }),
    saveStrategy: (next: AutomaticAccountSwitchStrategy) =>
      save({ automaticAccountSwitchStrategy: next })
  }
}

export function AutomaticAccountSwitchingSetting({
  label,
  switching: {
    enabled,
    strategy,
    fiveHour,
    weekly,
    saveThreshold,
    returnOnRecovery,
    saveReturn,
    reserveControl,
    save: saveSetting,
    saveStrategy
  }
}: {
  label: string
  switching: Pick<
    NonNullable<ReturnType<typeof useAutomaticAccountSwitching>>,
    | 'reserveControl'
    | 'enabled'
    | 'save'
    | 'strategy'
    | 'saveStrategy'
    | 'returnOnRecovery'
    | 'saveReturn'
    | 'fiveHour'
    | 'weekly'
    | 'saveThreshold'
  >
}): React.JSX.Element {
  const t = useTranslate()
  const [saving, startTransition] = useTransition()
  const threshold = (
    key: ThresholdKey,
    value: number | null | undefined,
    title: string,
    description: string
  ) =>
    enabled &&
    value !== undefined && (
      <SearchableSetting title={title} forceVisible>
        <SettingsRow
          label={title}
          description={description}
          control={
            <Select
              value={value === null ? 'off' : String(value)}
              disabled={saving}
              onValueChange={(next) =>
                startTransition(() => saveThreshold(key, next === 'off' ? null : Number(next)))
              }
            >
              <SelectTrigger size="sm" aria-label={title}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="off">{t('accounts.automaticSwitch.off', 'Off')}</SelectItem>
                {Array.from({ length: 99 }, (_, index) => 99 - index).map((percent) => (
                  <SelectItem key={percent} value={String(percent)}>
                    {percent}%
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
      </SearchableSetting>
    )
  const returnLabel = t('accounts.automaticSwitch.return', 'Return to a higher-priority account')
  const strategyLabel = t('accounts.automaticSwitch.strategy', 'Switching order')
  const badge = t('auto.hooks.useSettingsNavigationMetadata.40d80bad8a', 'Beta')
  return (
    <>
      <SearchableSetting id="accounts-automatic-switch" title={label} forceVisible>
        <SettingsSwitchRow
          label={
            <SettingsTitleWithBadge
              title={
                <>
                  <span className="@max-[440px]/providers:hidden">{label}</span>
                  <span className="@min-[440px]/providers:hidden">
                    {t('accounts.directory.autoShort', 'Auto-switch')}
                  </span>
                </>
              }
              badge={badge}
            />
          }
          description={
            enabled
              ? reserveControl
                ? t(
                    'accounts.reserve.help',
                    'Use the account menu to set a reserve. Orca switches to it only when all regular accounts reach their limits.'
                  )
                : t(
                    'accounts.directory.order',
                    'Drag accounts to change their order. You can still switch to paused accounts manually.'
                  )
              : t(
                  'accounts.directory.auto',
                  'Try the next eligible account when a usage limit is reached.'
                )
          }
          ariaLabel={label}
          checked={enabled}
          disabled={saving}
          onChange={() => startTransition(() => saveSetting(!enabled))}
        />
      </SearchableSetting>
      {enabled && strategy && (
        <SearchableSetting title={strategyLabel} forceVisible>
          <SettingsRow
            label={strategyLabel}
            description={
              strategy === 'fixed'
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
                  if (value === 'fixed' || value === 'rotation') {
                    startTransition(() => saveStrategy(value))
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
                </SelectContent>
              </Select>
            }
          />
        </SearchableSetting>
      )}
      {threshold(
        'automaticAccountFiveHourPercent',
        fiveHour,
        t('accounts.automaticSwitch.fiveHour', 'Switch at 5-hour usage'),
        t(
          'accounts.automaticSwitch.fiveHourHelp',
          'For new Claude and Codex launches, switch early if another saved account has more room.'
        )
      )}
      {threshold(
        'automaticAccountWeeklyPercent',
        weekly,
        t('accounts.automaticSwitch.weekly', 'Switch at weekly usage'),
        t(
          'accounts.automaticSwitch.weeklyHelp',
          'Either threshold can trigger a switch. Both accounts need recent usage for both periods.'
        )
      )}
      {enabled && strategy === 'fixed' && returnOnRecovery !== undefined && (
        <SearchableSetting title={returnLabel} forceVisible>
          <SettingsSwitchRow
            label={returnLabel}
            ariaLabel={returnLabel}
            description={t(
              'accounts.automaticSwitch.returnHelp',
              'After an automatic switch, use a recovered account for new work. Manual choices take priority. Excludes Antigravity.'
            )}
            checked={returnOnRecovery}
            disabled={saving}
            onChange={() => startTransition(() => saveReturn(!returnOnRecovery))}
          />
        </SearchableSetting>
      )}
    </>
  )
}
