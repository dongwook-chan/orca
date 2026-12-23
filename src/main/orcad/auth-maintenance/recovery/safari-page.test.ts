import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { devicePage } from './safari-page'

const email = 'owner@example.test'

function page(options: {
  title: string
  path: string
  text?: string
  buttons?: string[]
  inputs?: { name: string; value: string }[]
  challenge?: boolean
}) {
  const clicks: string[] = []
  const visible = { getClientRects: () => [1], disabled: false, querySelectorAll: () => [] }
  const buttons = (options.buttons ?? []).map((innerText) => ({
    ...visible,
    innerText,
    click: () => clicks.push(innerText)
  }))
  const inputs = (options.inputs ?? []).map((input) => ({ ...visible, ...input }))
  const document = {
    readyState: 'complete',
    title: options.title,
    body: { innerText: options.text ?? '' },
    querySelector: () => ({ value: 'ABCD-EFGHJ' }),
    querySelectorAll: (selector: string) =>
      selector === 'button'
        ? buttons
        : selector.startsWith('input[name')
          ? inputs
          : options.challenge
            ? [visible]
            : []
  }
  const run = (args: Record<string, unknown> = {}): unknown =>
    runInNewContext(`(${devicePage})(args)`, {
      args: { email, code: null, ...args },
      document,
      location: { origin: 'https://auth.openai.com', pathname: options.path },
      getComputedStyle: () => ({ visibility: 'visible' })
    })
  return { run, clicks }
}

describe('Codex authorization page', () => {
  const consent = {
    title: 'Sign in to Codex with ChatGPT',
    path: '/sign-in-with-chatgpt/codex/consent'
  }

  it('continues the Codex consent once for the exact registered account', () => {
    const { run, clicks } = page({
      ...consent,
      text: `Signed in as ${email}`,
      buttons: ['Cancel', 'Continue']
    })
    expect(run({ selected: true })).toBe('consent')
    expect(run({ selected: true, consent: true })).toBe('wait')
    expect(clicks).toEqual(['Continue'])
  })

  it.each([
    ['another account', { ...consent, text: 'other@example.test', buttons: ['Continue'] }],
    ['two accounts', { ...consent, text: `${email} other@example.test`, buttons: ['Continue'] }],
    ['no visible account', { ...consent, text: 'Continue to Codex', buttons: ['Continue'] }],
    ['an ambiguous button', { ...consent, text: email, buttons: ['Continue', 'Continue'] }],
    ['a password prompt', { ...consent, text: email, buttons: ['Continue'], challenge: true }],
    [
      'another service',
      { title: 'Authorize Example', path: '/consent', text: email, buttons: ['Continue'] }
    ],
    ['a verification step', { title: 'Check your inbox', path: '/email-verification', text: email }]
  ])('stops for manual sign-in on %s', (_, options) => {
    const { run, clicks } = page(options)
    expect(run({ selected: true })).toBe('manual')
    expect(clicks).toEqual([])
  })

  it('selects only the registered account on the Codex chooser', () => {
    const chooser = {
      title: 'Welcome back - OpenAI',
      path: '/choose-an-account',
      text: 'Continue to Codex'
    }
    const matching = page({ ...chooser, buttons: [`Owner\n${email}`, 'Other\nother@example.test'] })
    expect(matching.run()).toBe('selected')
    expect(matching.clicks).toEqual([`Owner\n${email}`])
    expect(page({ ...chooser, buttons: ['Other\nother@example.test'] }).run()).toBe('manual')
  })

  it('submits the exact device code once after the account was selected', () => {
    const code = 'ABCD-EFGHJ'
    const { run, clicks } = page({
      title: 'Use your device code to grant access to Codex CLI - OpenAI',
      path: '/codex/device',
      buttons: ['Continue'],
      inputs: [...code.replace('-', '')].map((value, index) => ({
        name: `character_${index + 1}`,
        value
      }))
    })
    expect(run({ code, selected: true, filled: true })).toBe('submitted')
    expect(run({ code, selected: true, filled: true, submitted: true })).toBe('wait')
    expect(clicks).toEqual(['Continue'])
  })
})
