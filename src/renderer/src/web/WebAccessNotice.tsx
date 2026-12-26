import { useEffect, useSyncExternalStore } from 'react'
import { ShieldAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslate, type Translate } from '@/i18n/use-translate'
import { installWindowVisibilityInterval } from '@/lib/window-activity/window-visibility-interval'
import {
  ACCESS_PATH,
  checkWebAccess,
  currentAccessState,
  subscribeAccessState,
  type AccessState
} from '@/lib/web-access-session'

function describe(state: Exclude<AccessState, 'ready'>, t: Translate): string {
  switch (state) {
    case 'sign-in':
      return t(
        'app.webAccess.signIn',
        'Cloudflare sign-in required. Some features may be unavailable.'
      )
    case 'denied':
      return t('app.webAccess.denied', 'Access denied. Check your account permissions.')
    case 'offline':
      return t('app.webAccess.offline', 'You are offline. Check your internet connection.')
    case 'server':
      return t('app.webAccess.server', 'The Orca server or gateway is unavailable.')
    case 'unreachable':
      return t('app.webAccess.unreachable', 'Could not check your Orca connection.')
  }
}

function refresh(): void {
  void checkWebAccess()
}

export function WebAccessNotice(): React.JSX.Element | null {
  const t = useTranslate()
  const state = useSyncExternalStore(subscribeAccessState, currentAccessState)
  const healthy = state === 'ready'
  useEffect(() => {
    const stop = installWindowVisibilityInterval({ intervalMs: 300_000, run: refresh })
    window.addEventListener('focus', refresh)
    window.addEventListener('online', refresh)
    window.addEventListener('offline', refresh)
    window.addEventListener('pageshow', refresh)
    window.addEventListener('vite:preloadError', refresh)
    return () => {
      stop()
      window.removeEventListener('focus', refresh)
      window.removeEventListener('online', refresh)
      window.removeEventListener('offline', refresh)
      window.removeEventListener('pageshow', refresh)
      window.removeEventListener('vite:preloadError', refresh)
    }
  }, [])

  useEffect(() => {
    if (!healthy) {
      return installWindowVisibilityInterval({
        intervalMs: 5000,
        run: refresh,
        runOnVisible: () => {}
      })
    }
    return undefined
  }, [healthy])

  if (state === 'ready') {
    return null
  }
  return (
    <div
      role="alert"
      className="fixed inset-x-3 top-[max(0.75rem,env(safe-area-inset-top))] z-[1000] mx-auto flex max-w-lg items-center gap-3 rounded-lg border border-border bg-popover p-3 text-sm text-popover-foreground shadow-floating"
    >
      <ShieldAlert className="size-4 shrink-0" aria-hidden />
      <p className="min-w-0 flex-1">{describe(state, t)}</p>
      {state === 'sign-in' ? (
        <Button asChild size="sm">
          <a href={ACCESS_PATH} target="_blank" rel="noopener noreferrer">
            {t('app.webAccess.authenticate', 'Sign in again')}
          </a>
        </Button>
      ) : (
        <Button size="sm" variant="outline" onClick={refresh}>
          {t('app.webAccess.retry', 'Retry')}
        </Button>
      )}
    </div>
  )
}
