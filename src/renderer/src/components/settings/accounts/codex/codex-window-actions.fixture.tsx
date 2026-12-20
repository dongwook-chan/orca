import { defineFixture } from '../../../../component-fixtures/component-fixture'
import { CodexWindowDialog, CodexWindowResults } from './codex-window-actions'

const accounts = [
  'alex@example.org',
  'kiran@example.org',
  'dev@example.org',
  'ops@example.org'
].map((label) => ({
  label,
  target: { accountId: label, accountRevision: 1, runtime: 'host' as const, wslDistro: null }
}))
function dialog(width: number, count: number) {
  return defineFixture({
    width,
    render: () => (
      <CodexWindowDialog
        accounts={accounts.slice(0, count)}
        host="this device"
        disabled={false}
        onConfirm={() => {}}
        onCancel={() => {}}
      />
    )
  })
}
function progress(width: number, done: boolean) {
  const outcomes = ['confirmed', 'unconfirmed', 'failed', 'skipped'] as const
  return defineFixture({
    width,
    render: () => (
      <div className="bg-background p-4 text-foreground">
        <CodexWindowResults
          accounts={accounts}
          onDismiss={() => {}}
          progress={{
            stage: done ? 'done' : 'verifying',
            results: accounts.slice(0, done ? 4 : 1).map((account, index) => ({
              accountId: account.target.accountId,
              outcome: outcomes[index]
            }))
          }}
        />
      </div>
    )
  })
}
export const single = dialog(640, 1)
export const singleNarrow = dialog(360, 1)
export const batch = dialog(640, 4)
export const batchNarrow = dialog(360, 4)
export const running = progress(640, false)
export const runningNarrow = progress(360, false)
export const results = progress(640, true)
export const resultsNarrow = progress(360, true)
