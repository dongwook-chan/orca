// macctl evaluates these self-contained functions only in its tagged Safari tabs.
export const devicePage = String.raw`({ email, code, selected, consent, filled, submitted }) => {
  if (location.origin !== 'https://auth.openai.com' || document.readyState !== 'complete' || !document.body) return 'wait'
  const visible = el => el.getClientRects().length && getComputedStyle(el).visibility === 'visible'
  const all = selector => [...document.querySelectorAll(selector)].filter(visible)
  const title = document.title
  if (title.startsWith('Signed in to Codex')) return 'done'
  const consentPage = title.startsWith('Sign in to Codex')
  if (all('input[type="email"],input[type="password"],input[autocomplete="one-time-code"],[role="alertdialog"]').length ||
      /challenge|mfa|password|verif/i.test(location.pathname) ||
      (/consent/i.test(location.pathname) && !consentPage)) return 'manual'
  const buttons = all('button').filter(b => !b.disabled)
  const emails = document.body.innerText.toLowerCase().match(/[\w.+%-]+@[\w.-]+\.[a-z]{2,}/g) || []
  const proceed = buttons.filter(b => b.innerText.trim() === 'Continue')
  if (consentPage) {
    if (consent) return 'wait'
    if (!emails.length || emails.some(value => value !== email) || proceed.length !== 1) return 'manual'
    proceed[0].click()
    return 'consent'
  }
  if (!selected && location.pathname === '/choose-an-account' && title.startsWith('Welcome back') &&
      document.body.innerText.toLowerCase().includes('codex')) {
    const choices = buttons.filter(b => b.innerText.toLowerCase().split(/\s+/).includes(email) ||
      [...b.querySelectorAll('span,div')].some(x => visible(x) && x.textContent.trim().toLowerCase() === email))
    if (choices.length !== 1) return 'manual'
    choices[0].click()
    return 'selected'
  }
  if (!code || submitted || !title.includes('grant access to Codex CLI')) return 'wait'
  if ((!selected && emails.length !== 1) || emails.some(value => value !== email)) return 'manual'
  const inputs = all('input[name^="character_"]')
  const value = code.replace('-', '')
  if (inputs.length !== value.length || inputs.some((x,i) => x.name !== 'character_' + (i+1))) return 'wait'
  if (!filled) {
    if (inputs.some(x => x.value)) return 'manual'
    for (const [i,x] of inputs.entries()) {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(x, value[i])
      x.dispatchEvent(new InputEvent('input', { bubbles: true, data: value[i], inputType: 'insertText' }))
    }
    return 'filled'
  }
  if (inputs.map(x => x.value).join('') !== value || document.querySelector('[name="user_code"]')?.value !== code ||
      proceed.length !== 1) return 'manual'
  proceed[0].click()
  return 'submitted'
}`

export const deviceCodeProjection = String.raw`({label, disable, afterDocument}) => {
  if (location.origin !== 'https://chatgpt.com' || location.pathname !== '/settings/security' ||
      new URLSearchParams(location.search).has('view') || !document.body || performance.timeOrigin === afterDocument) return null
  const visible = x => x.getClientRects().length && getComputedStyle(x).visibility === 'visible'
  if ([...document.querySelectorAll('input[type="password"],input[type="email"],input[autocomplete="one-time-code"]')].some(visible))
    return {state: 'login_required'}
  const text = x => x?.textContent.trim().replace(/\s+/g, ' ')
  const labels = [...document.body.querySelectorAll('*')].filter(x => visible(x) && text(x) === label && ![...x.children].some(y => text(y) === label))
  if (labels.length !== 1) return null
  const switches = [...document.querySelectorAll('[role="switch"],input[type="checkbox"]')].filter(visible)
  const name = x => x.getAttribute('aria-labelledby')?.trim().split(/\s+/).map(id => text(document.getElementById(id))).join(' ') ||
    x.getAttribute('aria-label') || [...(x.labels || [])].map(text).join(' ')
  let matches = switches.filter(x => name(x) === label)
  for (let el = labels[0], n = 0; !matches.length && n < 3 && el.parentElement && el.parentElement !== document.body; el = el.parentElement, n++) {
    matches = switches.filter(x => el.parentElement.contains(x) && !el.contains(x))
    if (matches.some(x => name(x) || text([...el.parentElement.children].find(y => y.contains(x))))) return null
  }
  if (matches.length !== 1) return null
  const control = matches[0]
  if (control.closest('[inert],[aria-hidden="true"]')) return null
  const checked = control.matches('input[type="checkbox"]') ? String(control.checked) : control.getAttribute('aria-checked')
  const documentTime = performance.timeOrigin
  if (checked === 'false') return {state:'off', documentTime}
  if (checked !== 'true') return null
  if (afterDocument !== undefined) return null
  if (!disable) return {state:'on', documentTime}
  if (control.closest(':disabled,[aria-disabled="true"]') ||
      [...document.querySelectorAll('[role="alertdialog"],[aria-modal="true"]')].some(x => visible(x) && !x.contains(control))) return null
  control.click()
  return {state:'clicked', documentTime}
}`
