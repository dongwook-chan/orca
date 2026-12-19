import { z } from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import type { AutomaticAccountSwitchSettings } from './host-owned-settings'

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
export function usageSelectionEnabled(settings: AutomaticAccountSwitchSettings): boolean {
  const valid = (value: number | null | undefined) =>
    value != null && Number.isInteger(value) && value >= 1 && value <= 99
  return (
    settings.automaticAccountSwitching === true &&
    (settings.automaticAccountSwitchStrategy === 'weekly-reset' ||
      valid(settings.automaticAccountFiveHourPercent) ||
      valid(settings.automaticAccountWeeklyPercent))
  )
}
