import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import type { AutomaticAccountSwitchSettings } from './host-owned-settings'

export const SwitchStrategySchema = lazyZodSchema(() =>
  z.enum(['rotation', 'fixed', 'weekly-reset', 'subscription-expiry', 'external-usage'])
)
export type AutomaticAccountSwitchStrategy = z.output<typeof SwitchStrategySchema>
export function usesRankedOrder(
  settings: AutomaticAccountSwitchSettings,
  provider: 'claude' | 'codex'
) {
  const strategy = settings.automaticAccountSwitchStrategy
  return (
    strategy === 'weekly-reset' ||
    strategy === 'subscription-expiry' ||
    (provider === 'codex' && strategy === 'external-usage')
  )
}

export type AccountReturnSource = {
  id: string
  since: number
  resetAt?: number
  proactive?: true
  integration?: string
  buckets?: string[]
}
export type PendingAccountReturn = {
  activeId: string
  sources: AccountReturnSource[]
  profileSelectionId?: string
}
export const UsageThresholdSchema = lazyZodSchema(() => z.number().int().min(1).max(99).nullable())
export function usageSelectionEnabled(
  settings: AutomaticAccountSwitchSettings,
  provider: 'claude' | 'codex'
): boolean {
  const valid = (value: number | null | undefined) =>
    value != null && Number.isInteger(value) && value >= 1 && value <= 99
  return (
    settings.automaticAccountSwitching === true &&
    (usesRankedOrder(settings, provider) ||
      valid(settings.automaticAccountFiveHourPercent) ||
      valid(settings.automaticAccountWeeklyPercent))
  )
}
