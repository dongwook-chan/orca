import { useEffect, useRef, useState } from 'react'
import { useTranslate } from '@/i18n/use-translate'
import { Button } from '../../../ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle
} from '../../../ui/dialog'
import { LoadingSpinner } from '../../../ui/LoadingSpinner'
import { getProviderAccountRuntime } from '../../../provider-accounts/provider-account-visibility'
import type { AccountsPaneSectionModel } from '../accounts-pane-types'
import { getObservedAccountUsage } from '../../../../../../shared/agent-usage/rate-limits/account-usage-observations'
import {
  canOpenCodexWindow,
  type CodexWindowProgress,
  type CodexWindowTarget
} from '../../../../../../shared/agent-usage/rate-limits/codex-window'
import { CODEX_WINDOW_RUNTIME_CAPABILITY } from '../../../../../../shared/remote-runtime/protocol/account-runtime-capabilities'
import { createNonSecureContextUuid } from '../../../../../../shared/identifiers/non-secure-context-uuid'
import { callRuntimeRpc } from '@/runtime/rpc/calls/runtime-rpc-call'
import {
  runtimeEnvironmentCapabilityProof,
  type RuntimeCapabilityProof
} from '@/runtime/rpc/compatibility/runtime-capability-proof'
import { getCodexAccountAuthWarning } from '../../../../../../shared/agent-accounts/codex/codex-account-auth-warning'
import { getCodexAccountDisplayLabel } from '../../../../../../shared/agent-accounts/codex-account-display-label'

type Candidate = { label: string; target: CodexWindowTarget }

function eligibleAccounts(model: AccountsPaneSectionModel): Candidate[] {
  return model.visibleCodexAccounts.flatMap((account) => {
    const slot = getProviderAccountRuntime(account)
    const accountId = account.id
    const reading = getObservedAccountUsage(model.codexAccountUsage, { accountId, ...slot })
    if (
      model.codexAccountsLoaded === false ||
      !canOpenCodexWindow(reading) ||
      (slot.runtime === 'wsl' && !slot.wslDistro) ||
      model.pausedAccounts?.isPaused('codex', accountId) ||
      (!model.isRemoteAccountScope &&
        getCodexAccountAuthWarning({
          limits: model.codexRateLimits,
          target: model.codexRateLimitTarget,
          runtime: model.accountRuntime,
          activeAccountId: model.activeCodexAccountId,
          accountId
        }))
    ) {
      return []
    }
    const label = [
      getCodexAccountDisplayLabel(account, model.codexAccounts.accounts),
      slot.wslDistro
    ]
      .filter(Boolean)
      .join(' · ')
    return [{ label, target: { accountId, accountRevision: account.updatedAt, ...slot } }]
  })
}

export function useCodexWindowActions(model: AccountsPaneSectionModel) {
  const owner = model.accountOwner
  const environmentId = owner.kind === 'environment' ? owner.environmentId : null
  const [proof, setProof] = useState<RuntimeCapabilityProof>()
  const [selection, setSelection] = useState<Candidate[]>([])
  const [progress, setProgress] = useState<CodexWindowProgress | 'lost' | null>(null)
  const submitted = useRef(false)
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])
  const t = useTranslate()
  useEffect(() => {
    if (!environmentId) {
      return
    }
    let active = true
    void runtimeEnvironmentCapabilityProof(environmentId, CODEX_WINDOW_RUNTIME_CAPABILITY)
      .then((value) => {
        if (active) {
          setProof(value)
        }
      })
      .catch(() => {})
    return () => {
      active = false
    }
  }, [environmentId])
  const supported = owner.kind === 'local' || proof?.supported
  const candidates = supported ? eligibleAccounts(model) : []
  const running = progress !== null && progress !== 'lost' && progress.stage !== 'done'
  const disabled =
    model.accountRuntimeUnavailable ||
    model.wslCapabilitiesLoading ||
    model.codexAction !== 'idle' ||
    running
  const ask = (accounts: Candidate[]) => {
    submitted.current = false
    setProgress(null)
    setSelection(accounts)
  }
  const confirm = async () => {
    if (submitted.current || disabled || !selection.length) {
      return
    }
    submitted.current = true
    const requestId = createNonSecureContextUuid()
    const options = {
      expectedEnvironmentPairingRevision: proof?.pairingRevision,
      expectedEnvironmentRuntimeId: proof?.runtimeId
    }
    setProgress({ stage: 'checking', results: [] })
    try {
      let job = await callRuntimeRpc<CodexWindowProgress>(
        owner,
        'accounts.openCodexWindows',
        { requestId, targets: selection.map((item) => item.target) },
        options
      )
      setProgress(job)
      while (job.stage !== 'done') {
        await new Promise((resolve) => setTimeout(resolve, 1500))
        if (!mounted.current) {
          return
        }
        const status = await callRuntimeRpc<CodexWindowProgress | null>(
          owner,
          'accounts.codexWindowStatus',
          { requestId },
          options
        )
        if (!status) {
          setProgress('lost')
          return
        }
        job = status
        setProgress(job)
      }
    } catch {
      setProgress('lost')
    }
  }
  return {
    forAccount: (id: string) => {
      const entry = candidates.find((candidate) => candidate.target.accountId === id)
      return entry ? { disabled, onSelect: () => ask([entry]) } : undefined
    },
    controls: (
      <>
        {candidates.length > 0 && !running && (
          <div className="flex justify-end py-2">
            <Button
              type="button"
              size="toolbar"
              variant="outline"
              disabled={disabled}
              onClick={() => ask(candidates)}
            >
              {t('accounts.window.all', 'Open all unstarted 5-hour windows ({{total}})', {
                total: candidates.length
              })}
            </Button>
          </div>
        )}
        {selection.length > 0 &&
          (progress ? (
            <CodexWindowResults
              accounts={selection}
              progress={progress}
              onDismiss={() => setSelection([])}
            />
          ) : (
            <CodexWindowDialog
              accounts={selection}
              host={model.accountRuntimeSentenceLabel}
              disabled={disabled}
              onConfirm={() => void confirm()}
              onCancel={() => setSelection([])}
            />
          ))}
      </>
    )
  }
}

export function CodexWindowDialog({
  accounts,
  host,
  disabled,
  onConfirm,
  onCancel
}: {
  accounts: Candidate[]
  host: string
  disabled: boolean
  onConfirm: () => void
  onCancel: () => void
}) {
  const t = useTranslate()
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) {
          onCancel()
        }
      }}
    >
      <DialogContent surface="security" showCloseButton={false} scrollable>
        <DialogHeader>
          <DialogTitle>
            {accounts.length === 1
              ? t('accounts.window.single', 'Open 5-hour window')
              : t('accounts.window.title', 'Open 5-hour windows ({{total}})', {
                  total: accounts.length
                })}
          </DialogTitle>
          <DialogDescription>
            {t(
              'accounts.window.cost',
              'Orca will send a short request to each listed account on {{host}}. This uses real Codex quota. Your active account and running sessions stay unchanged.',
              { host }
            )}
          </DialogDescription>
        </DialogHeader>
        <ul className="max-h-56 space-y-1 overflow-y-auto text-sm [overflow-wrap:anywhere] scrollbar-sleek">
          {accounts.map((item) => (
            <li key={item.target.accountId}>{item.label}</li>
          ))}
        </ul>
        <DialogFooter>
          <Button variant="ghost" onClick={onCancel}>
            {t('accounts.window.cancel', 'Cancel')}
          </Button>
          <Button disabled={disabled} onClick={onConfirm}>
            {t('accounts.window.confirm', 'Send request')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

export function CodexWindowResults({
  accounts,
  progress,
  onDismiss
}: {
  accounts: Candidate[]
  progress: CodexWindowProgress | 'lost'
  onDismiss: () => void
}) {
  const t = useTranslate()
  const stages = {
    checking: t('accounts.window.checking', 'Checking usage'),
    sending: t('accounts.window.sending', 'Sending request'),
    verifying: t('accounts.window.verifying', 'Checking window'),
    done: t('accounts.window.done', '5-hour window results')
  }
  const labels = {
    confirmed: t('accounts.window.confirmed', 'Confirmed'),
    unconfirmed: t('accounts.window.unconfirmed', 'Replied, start unconfirmed'),
    skipped: t('accounts.window.skipped', 'Skipped'),
    failed: t('accounts.window.failed', 'Failed')
  }
  const running = progress !== 'lost' && progress.stage !== 'done'
  const current = running ? accounts[progress.results.length] : null
  return (
    <div className="space-y-1 py-2 text-xs" role="status">
      <div className="flex items-center gap-2">
        {running && <LoadingSpinner className="size-3.5" />}
        <span className="min-w-0 flex-1 font-medium [overflow-wrap:anywhere]">
          {progress === 'lost'
            ? t(
                'accounts.window.lost',
                'Could not get the result. Refresh usage before trying again.'
              )
            : current
              ? t('accounts.window.step', '{{stage}} ({{index}}/{{total}}) · {{account}}', {
                  stage: stages[progress.stage],
                  index: progress.results.length + 1,
                  total: accounts.length,
                  account: current.label
                })
              : stages.done}
        </span>
        {!running && (
          <Button variant="ghost" size="toolbar" onClick={onDismiss}>
            {t('accounts.window.dismiss', 'Dismiss')}
          </Button>
        )}
      </div>
      {progress !== 'lost' &&
        progress.results.map(({ accountId, outcome }, index) => (
          <div
            key={accountId}
            className="flex flex-wrap justify-between gap-x-2 [overflow-wrap:anywhere]"
          >
            <span className="text-muted-foreground">{accounts[index]?.label}</span>
            <span
              className={
                outcome === 'failed'
                  ? 'text-destructive'
                  : outcome === 'unconfirmed'
                    ? 'text-status-warning-foreground'
                    : undefined
              }
            >
              {labels[outcome]}
            </span>
          </div>
        ))}
    </div>
  )
}
