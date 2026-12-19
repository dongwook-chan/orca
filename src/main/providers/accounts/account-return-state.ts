import { z } from 'zod'
import { lazyZodSchema } from '../../../shared/schema/lazy-zod-schema'
import {
  automaticAccountSwitchAfter,
  type AccountReturnSource,
  type AutomaticAccountSwitchProvider,
  type AutomaticAccountSwitchSettings
} from '../../../shared/settings/host-owned-settings'

const pendingSchema = lazyZodSchema(() => {
  const source = z.object({
    id: z.string().min(1),
    since: z.number().positive(),
    resetAt: z.number().positive().optional(),
    proactive: z.literal(true).optional(),
    integration: z.string().min(1).optional(),
    buckets: z.array(z.string()).max(64).optional()
  })
  const pending = z
    .object({
      activeId: z.string().min(1),
      sources: z.array(source).min(1).max(256),
      profileSelectionId: z.uuid().optional()
    })
    .optional()
  return z.object({ claude: pending, codex: pending, opencode: pending, devin: pending })
})

export function accountReturnEnabled(settings: AutomaticAccountSwitchSettings): boolean {
  return (
    settings.automaticAccountSwitching === true &&
    settings.automaticAccountSwitchStrategy === 'fixed' &&
    settings.automaticAccountReturn === true
  )
}

export function loadPendingReturns(settings: AutomaticAccountSwitchSettings) {
  if (accountReturnEnabled(settings) && settings.pendingAccountReturns) {
    return pendingSchema.safeParse(settings.pendingAccountReturns).data
  }
  return undefined
}

/** Carry only displaced accounts still above the destination, including across an onward hop. */
export function accountReturnAfterMove(
  settings: AutomaticAccountSwitchSettings,
  provider: AutomaticAccountSwitchProvider,
  ordered: readonly { id: string }[],
  from: string | null,
  to: string,
  source?: AccountReturnSource,
  profileSelectionId?: string
): Pick<AutomaticAccountSwitchSettings, 'pendingAccountReturns'> {
  if (!accountReturnEnabled(settings)) {
    return {}
  }
  const previous = settings.pendingAccountReturns?.[provider]
  const carried = previous?.activeId === from ? previous.sources : []
  const sources = new Map(carried.map((entry) => [entry.id, entry]))
  if (source) {
    sources.set(source.id, source)
  }
  const floor = automaticAccountSwitchAfter(settings, provider)
  const index = ordered.findIndex((account) => account.id === to)
  const higher = ordered.slice(0, Math.max(0, index)).flatMap(({ id }) => {
    const entry = sources.get(id)
    return entry && entry.since > floor ? [entry] : []
  })
  if (!higher.length && !previous) {
    return {}
  }
  const next = { ...settings.pendingAccountReturns }
  if (higher.length) {
    next[provider] = {
      activeId: to,
      sources: higher,
      ...(profileSelectionId && { profileSelectionId })
    }
  } else {
    delete next[provider]
  }
  return { pendingAccountReturns: next }
}
