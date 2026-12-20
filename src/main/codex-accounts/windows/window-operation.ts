import { setTimeout as wait } from 'node:timers/promises'
import type { Store } from '../../persistence/loading-store/store'
import type { HostAccountMutationQueue } from '../../providers/accounts/host-account-mutation-queue'
import type { RateLimitService } from '../../rate-limits/service/rate-limit-service'
import type { CodexManagedHomePath } from '../managed-homes/codex-managed-home-path'
import {
  canOpenCodexWindow,
  codexWindowState,
  type CodexWindowProgress,
  type CodexWindowOutcome,
  type CodexWindowRequest,
  type CodexWindowTarget
} from '../../../shared/agent-usage/rate-limits/codex-window'
import type { ProviderRateLimits } from '../../../shared/agent-usage/rate-limits/rate-limit-types'

export type SetStage = (stage: Exclude<CodexWindowProgress['stage'], 'done'>) => void

export async function openIdleWindow(
  read: () => Promise<ProviderRateLimits | null>,
  send: () => Promise<boolean>,
  stage: SetStage
): Promise<CodexWindowOutcome> {
  if (!canOpenCodexWindow(await read())) {
    return 'skipped'
  }
  stage('sending')
  if (!(await send())) {
    return 'skipped'
  }
  stage('verifying')
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await wait(6000)
    }
    const reading = await read().catch(() => null)
    if (codexWindowState(reading) === 'started') {
      return 'confirmed'
    }
  }
  return 'unconfirmed'
}

type RunAccount = (target: CodexWindowTarget, stage: SetStage) => Promise<CodexWindowOutcome>

export class CodexWindowOperations {
  private readonly jobs = new Map<string, CodexWindowProgress>()
  private busy = false

  constructor(private readonly runAccount: RunAccount) {}

  status(requestId: string): CodexWindowProgress | null {
    const job = this.jobs.get(requestId)
    return job ? { stage: job.stage, results: [...job.results] } : null
  }

  start({ requestId, targets }: CodexWindowRequest): CodexWindowProgress {
    const previous = this.status(requestId)
    if (previous) {
      return previous
    }
    if (this.busy) {
      throw new Error('A Codex window request is already running.')
    }
    if (new Set(targets.map((t) => t.accountId)).size !== targets.length) {
      throw new Error('Duplicate Codex account.')
    }
    const job: CodexWindowProgress = { stage: 'checking', results: [] }
    const oldest = this.jobs.keys().next().value
    if (this.jobs.size >= 100 && oldest) {
      this.jobs.delete(oldest)
    }
    this.jobs.set(requestId, job)
    this.busy = true
    void this.run(job, targets)
    return { stage: job.stage, results: [] }
  }

  private async run(job: CodexWindowProgress, targets: CodexWindowTarget[]): Promise<void> {
    try {
      for (const target of targets) {
        job.stage = 'checking'
        let outcome: CodexWindowOutcome
        try {
          outcome = await this.runAccount(target, (stage) => {
            job.stage = stage
          })
        } catch {
          // Never return CLI diagnostics, credentials or filesystem paths to a paired client.
          outcome = 'failed'
        }
        job.results.push({ accountId: target.accountId, outcome })
      }
    } finally {
      job.stage = 'done'
      this.busy = false
    }
  }
}

export function createWindowOperations(
  store: Store,
  rateLimits: RateLimitService,
  paths: CodexManagedHomePath,
  mutations: HostAccountMutationQueue
): CodexWindowOperations {
  return new CodexWindowOperations((target, stage) =>
    mutations.person(async () => {
      const { openManagedWindow } = await import('./managed-window')
      return openManagedWindow(store, rateLimits, paths, target, stage)
    })
  )
}
