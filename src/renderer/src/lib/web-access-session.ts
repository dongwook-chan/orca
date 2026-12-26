export const ACCESS_PATH = '/orca-access.html'
export type AccessState = 'ready' | 'sign-in' | 'denied' | 'server' | 'offline' | 'unreachable'

export function webAccessEnabled(): boolean {
  return (
    typeof window !== 'undefined' &&
    !!import.meta.env.VITE_ORCA_ACCESS_ORIGIN &&
    window.location.origin === import.meta.env.VITE_ORCA_ACCESS_ORIGIN
  )
}

// Only the Access gateway redirects this fixed, same-origin static page.
export async function readAccessState(response: Response): Promise<AccessState> {
  if (response.type === 'opaqueredirect' || response.status === 401) {
    return 'sign-in'
  }
  if (response.status === 403) {
    return 'denied'
  }
  if (response.status >= 500) {
    return 'server'
  }
  if (response.status === 200 && (await response.text()).includes('<title>Orca Access</title>')) {
    return 'ready'
  }
  return 'unreachable'
}

let state: AccessState = 'ready'
let pending: Promise<AccessState> | undefined
const listeners = new Set<() => void>()

export function currentAccessState(): AccessState {
  return state
}

export function subscribeAccessState(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

async function probe(): Promise<AccessState> {
  if (!navigator.onLine) {
    return 'offline'
  }
  try {
    const response = await fetch(ACCESS_PATH, {
      cache: 'no-store',
      credentials: 'same-origin',
      redirect: 'manual',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(8000)
    })
    return await readAccessState(response)
  } catch {
    return navigator.onLine ? 'unreachable' : 'offline'
  }
}

export function checkWebAccess(): Promise<AccessState> {
  if (!webAccessEnabled()) {
    return Promise.resolve('ready')
  }
  pending ??= probe().then((next) => {
    pending = undefined
    if (next !== state) {
      state = next
      for (const listener of listeners) {
        listener()
      }
    }
    return state
  })
  return pending
}

// Keep a suspended panel mounted until the protected scripts can be requested again.
export function waitForWebSignIn(): Promise<void> {
  return new Promise((resolve) => {
    if (state !== 'sign-in') {
      resolve()
      return
    }
    const stop = subscribeAccessState(() => {
      if (state !== 'sign-in') {
        stop()
        resolve()
      }
    })
  })
}
