import type { GlobalSettings } from '../../../../../shared/settings/global-settings-types'
import {
  hostAcceptsSettingWrite,
  resolveHostOwnedSetting
} from '../../../../../shared/settings/host-owned-settings'
import type { StoredWebRuntimeEnvironment } from '../../pairing/web-runtime-environment'
import { zcodePlanSiteOwner } from './web-zcode-plan-site'

const keys = [
  'automaticAccountSwitching',
  'automaticAccountSwitchStrategy',
  'automaticAccountFiveHourPercent',
  'automaticAccountWeeklyPercent',
  'automaticAccountReturn',
  'pausedAccounts',
  'reserveAccounts',
  'providerAccountOrder'
] as const

let snapshot: { owner: string | null; values: Record<string, unknown> } | undefined

export function strip(settings: Partial<GlobalSettings>): void {
  for (const key of keys) {
    delete settings[key]
  }
}

export function publish(
  environment: StoredWebRuntimeEnvironment,
  settings: Partial<GlobalSettings>
): void {
  const reported: Record<string, unknown> = { ...settings }
  const values = Object.fromEntries(keys.map((key) => [key, reported[key]]))
  snapshot = {
    owner: zcodePlanSiteOwner(environment),
    values: { ...values, hostSettingWrites: reported.hostSettingWrites }
  }
}

export function project(environment: StoredWebRuntimeEnvironment | null): Partial<GlobalSettings> {
  const values = snapshot?.owner === zcodePlanSiteOwner(environment) ? snapshot?.values : undefined
  return Object.fromEntries(keys.map((key) => [key, resolveHostOwnedSetting(values ?? {}, key)]))
}

export function updates(
  environment: StoredWebRuntimeEnvironment,
  patch: Partial<GlobalSettings>
): Partial<GlobalSettings> {
  const changed = keys.filter((key) => patch[key] !== undefined)
  const host = snapshot
  if (
    changed.length &&
    (!host ||
      host.owner !== zcodePlanSiteOwner(environment) ||
      changed.some((key) => !hostAcceptsSettingWrite(host.values, key)))
  ) {
    throw new Error('This host has not enabled writes to these account settings.')
  }
  return Object.fromEntries(changed.map((key) => [key, patch[key]]))
}
