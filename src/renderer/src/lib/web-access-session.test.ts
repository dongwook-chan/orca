import { expect, it } from 'vitest'
import { readAccessState } from './web-access-session'

it('requires the protected return page before clearing a sign-in warning', async () => {
  const redirect = new Response()
  Object.defineProperty(redirect, 'type', { value: 'opaqueredirect' })
  expect(await readAccessState(redirect)).toBe('sign-in')
  expect(await readAccessState(new Response('Login'))).toBe('unreachable')
  expect(await readAccessState(new Response(null, { status: 403 }))).toBe('denied')
  expect(await readAccessState(new Response(null, { status: 502 }))).toBe('server')
  expect(await readAccessState(new Response('<title>Orca Access</title>'))).toBe('ready')
})
