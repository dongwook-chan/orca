import { createHash } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { lstat, mkdir, open } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import * as z from 'zod'
import { waitForPromiseWithSignal } from '../../../../shared/concurrency/abort-signal-reason'
import { TELEGRAM_BOT_TOKEN_PATTERN } from '../../../../shared/connector-bot-telegram-contract'
import { lazyZodSchema } from '../../../../shared/schema/lazy-zod-schema'
import { abortSignalWithTimeout } from '../../../lib/abort-signal-with-timeout'
import { mainSessionFetch } from '../../../network/main-session-fetch'
import {
  DEFAULT_TELEGRAM_API_BASE_URL,
  TelegramBotApiClient
} from '../../../telegram/telegram-bot-api'
import { writeAtomicStateFile } from '../../../telegram/telegram-state-file'
import { getManagedAccountDisplayName } from '../../../../shared/agent-accounts/managed-account-display-names'
import type { AuthAlerts, AuthHost, AuthIncident, AuthMonitor } from '../contract'

type AlertKind = Parameters<AuthAlerts['notify']>[1]

const AlertConfig = lazyZodSchema(() =>
  z.strictObject({
    botToken: z.string().regex(TELEGRAM_BOT_TOKEN_PATTERN),
    ownerUserId: z.number().int().positive(),
    messageThreadId: z.number().int().positive().optional()
  })
)

const messages = {
  rejected: '인증이 거절되었습니다.',
  unresolved: '최초 거절 후 10분 이상 지났고 인증이 다시 거절되었습니다. 로그인을 확인해 주세요.',
  'restore-required': '긴급 경고 — 보안 설정 원복을 확인하지 못했습니다. 즉시 설정을 확인해 주세요.'
} satisfies Record<AlertKind, string>

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

// The owner must be able to tell which login to renew. The full address stays out of Telegram.
function accountName(host: AuthHost, { accountId }: AuthIncident): string {
  const settings = host.store.getSettings()
  const email = settings.codexManagedAccounts.find((account) => account.id === accountId)?.email
  return (
    getManagedAccountDisplayName(settings.managedAccountDisplayNames, 'codex', accountId) ??
    (email?.split('@')[0] || `#${digest(accountId).slice(0, 10)}`)
  )
}

function message(host: AuthHost, incident: AuthIncident, kind: AlertKind): string {
  const account =
    incident.provider === 'codex'
      ? `Codex 계정 ${accountName(host, incident)}`
      : 'Antigravity 기본 계정'
  const kst = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Seoul',
    dateStyle: 'short',
    timeStyle: 'medium'
  })
  return `[Orca] ${account}\n${messages[kind]}\n최초 거절 ${kst.format(incident.detectedAt)} KST\n알림 ${kst.format(Date.now())} KST`
}

function isPrivate(stat: Stats): boolean {
  return stat.uid === process.getuid?.() && (stat.mode & 0o077) === 0
}

async function readConfig(path: string, signal: AbortSignal): Promise<z.infer<typeof AlertConfig>> {
  if (!isAbsolute(path) || !constants.O_NOFOLLOW || !process.getuid) {
    throw new Error('Private alert configuration required')
  }
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || !isPrivate(stat) || stat.size > 4096) {
      throw new Error('Invalid alert configuration file')
    }
    return AlertConfig.parse(JSON.parse(await file.readFile({ encoding: 'utf8', signal })))
  } finally {
    await file.close()
  }
}

async function alreadyHandled(directory: string, receipt: string): Promise<boolean> {
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const dir = await lstat(directory)
  if (!dir.isDirectory() || !isPrivate(dir)) {
    throw new Error('Invalid alert state directory')
  }
  try {
    const stat = await lstat(receipt)
    if (!stat.isFile() || !isPrivate(stat)) {
      throw new Error('Invalid alert receipt')
    }
    return true
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
      return false
    }
    throw error
  }
}

function accountRevision(host: AuthHost, incident: AuthIncident): number | undefined {
  if (incident.provider === 'antigravity') {
    return incident.accountId === 'native' ? 0 : undefined
  }
  return host.store
    .getSettings()
    .codexManagedAccounts.find(
      (account) =>
        account.id === incident.accountId && (account.managedHomeRuntime ?? 'host') === 'host'
    )?.lastAuthenticatedAt
}

// orcad holds the profile lock across processes. Join overlapping calls within the host.
const sending = new Map<string, Promise<void>>()

export function createAuthAlerts(host: AuthHost, monitor: AuthMonitor): AuthAlerts {
  const directory = join(host.stateDir, 'alerts')

  async function deliver(
    incident: AuthIncident,
    kind: AlertKind,
    receipt: string,
    path: string
  ): Promise<void> {
    let stage = 'configuration'
    try {
      const config = await readConfig(path, host.signal)
      stage = 'state'
      if ((await alreadyHandled(directory, receipt)) || host.signal.aborted) {
        return
      }
      // A security setting may still need restoring even after account removal.
      if (kind !== 'restore-required') {
        const revision = accountRevision(host, incident)
        if (revision === undefined) {
          return
        }
        if (kind === 'unresolved') {
          stage = 'verification'
          const verdict = await waitForPromiseWithSignal(
            monitor.verify(incident),
            abortSignalWithTimeout(host.signal, 30_000)
          )
          if (verdict === 'valid') {
            stage = 'state'
            await writeAtomicStateFile(receipt, JSON.stringify({ resolvedAt: Date.now() }))
            return
          }
          if (
            verdict !== 'rejected' ||
            host.signal.aborted ||
            accountRevision(host, incident) !== revision
          ) {
            return
          }
        }
      }

      stage = 'delivery'
      const client = new TelegramBotApiClient({
        token: config.botToken,
        apiBaseUrl: DEFAULT_TELEGRAM_API_BASE_URL,
        fetchFn: (url, init) => mainSessionFetch(url, { ...init, redirect: 'error' }),
        requestTimeoutMs: 15_000
      })
      const sent = await client.sendMessage({
        chatId: config.ownerUserId,
        chatType: 'private',
        messageThreadId: config.messageThreadId,
        text: message(host, incident, kind),
        signal: host.signal
      })
      if (
        sent.chat.type !== 'private' ||
        sent.chat.id !== config.ownerUserId ||
        (config.messageThreadId !== undefined && sent.message_thread_id !== config.messageThreadId)
      ) {
        throw new Error('Unexpected Telegram destination')
      }
      stage = 'state'
      await writeAtomicStateFile(receipt, JSON.stringify({ sentAt: Date.now() }))
    } catch {
      if (!host.signal.aborted) {
        throw new Error(`Auth alert ${stage} failed`)
      }
    }
  }

  return {
    async notify(incident, kind) {
      const path = process.env.ORCA_AUTH_ALERTS_CONFIG
      if (
        !path ||
        host.signal.aborted ||
        !Number.isSafeInteger(incident.detectedAt) ||
        (kind === 'unresolved' && Date.now() - incident.detectedAt < 10 * 60_000)
      ) {
        return
      }
      const receipt = join(directory, `${digest(JSON.stringify([incident.incidentId, kind]))}.json`)
      const pending = sending.get(receipt)
      if (pending) {
        return pending
      }
      const delivery = deliver(incident, kind, receipt, path).finally(() => sending.delete(receipt))
      sending.set(receipt, delivery)
      return delivery
    }
  }
}
