// SPDX-License-Identifier: MPL-2.0
import type { HbsBrowserAutofillSuggestions, HbsBrowserTextSnapshot } from '@hongbaoshu/frontend-api/plugin'
import { JSDOM } from 'jsdom'
import { describe, expect, it } from 'vitest'

import {
  formatAppVersionDisplay,
  normalizeBuildCommit,
  normalizeBuildDate,
  parseAppBuildInfo,
} from './app/appBuildInfo'
import {
  BROWSER_PAGE_CONTENT_SCRIPT,
  BROWSER_PRIVATE_FORM_OBSERVER_SCRIPT,
  wrapWithOriginalPageTextScript,
  type BrowserPageContentCommand,
} from './browser/browserPageContent'
import {
  exportAppearanceColorsToExtensionThemes,
  normalizeAppearanceColorOverrides,
  parseAppearanceColorRoleSettingInput,
  resolveAppearanceColorTokens,
  selectReadableForeground,
  wcagContrastRatio,
} from './settings/appearanceColorOverrides'
import { BUILTIN_SETTINGS, isAutoArchiveDays, readSettingPath, windowClosePreferences } from './settings/settingsRegistry'
import { quoteTerminalShellPath, quoteTerminalShellPaths } from './terminal/terminalPathQuoting'
import { placeAnchoredPopup } from './ui/popupPlacement'

describe('browser page content and form autofill script', () => {
  type TextResult = Pick<HbsBrowserTextSnapshot, 'version' | 'paragraphs'>

  function fixture(html: string, url = 'https://example.test') {
    const dom = new JSDOM(html, { url, runScripts: 'outside-only' })
    dom.window.HTMLElement.prototype.getClientRects = function () { return [{ x: 0, y: 0, width: 20, height: 20 }] as unknown as DOMRectList }
    const call = (command: BrowserPageContentCommand) => dom.window.eval(`${BROWSER_PAGE_CONTENT_SCRIPT}(${JSON.stringify(command)})`)
    return { dom, call }
  }

  it('translates text in place, preserves interaction, restores sources and never executes translated markup', () => {
    const { dom, call } = fixture('<p>Hello <a href="/next">world</a></p><input value="SYNTHETIC_SECRET"><pre>code</pre><script>secret</script>')
    const source = call({ action: 'text' }) as TextResult
    expect(source.paragraphs.map((row: { text: string }) => row.text)).toEqual(['Hello ', 'world'])
    call({ action: 'apply', version: source.version, paragraphs: source.paragraphs.map((row: { id: string; text: string }) => ({ id: row.id, source: row.text, text: '<img src=x onerror=alert(1)>' })) })
    expect(dom.window.document.querySelectorAll('img')).toHaveLength(0)
    expect(dom.window.document.querySelector('a')?.getAttribute('href')).toBe('/next')
    call({ action: 'restore' })
    expect(dom.window.document.querySelector('p')?.textContent).toBe('Hello world')
  })

  it('rejects stale paragraph and form identities after source edits or document replacement', () => {
    const first = fixture('<p>Before</p><form><input autocomplete="username"><input autocomplete="current-password" type="password"></form>')
    const source = first.call({ action: 'text' }) as TextResult
    const form = (first.call({ action: 'forms' }) as HbsBrowserAutofillSuggestions['forms'])[0]
    first.dom.window.document.querySelector('p')!.textContent = 'After'
    expect(() => first.call({ action: 'apply', version: source.version, paragraphs: source.paragraphs.map((row: { id: string; text: string }) => ({ id: row.id, source: row.text, text: '译文' })) })).toThrow('browser_translation_source_changed')
    const next = fixture('<form><input autocomplete="username"><input autocomplete="current-password" type="password"></form>')
    next.call({ action: 'forms' })
    expect(() => next.call({ action: 'fill', formId: form.id, kind: 'account', values: { username: 'test', password: 'synthetic' } })).toThrow('browser_autofill_form_changed')
  })

  it('fills only the selected semantic form, dispatches input events and never submits a payment', () => {
    const { dom, call } = fixture('<form id="login"><input autocomplete="username"><input autocomplete="current-password" type="password"><input autocomplete="new-password" type="password"></form><form id="payment"><input autocomplete="cc-number"><input autocomplete="cc-csc"><button>Pay</button></form>')
    const forms = call({ action: 'forms' }) as HbsBrowserAutofillSuggestions['forms']
    const form = forms.find(row => row.kind === 'card')!
    let submissions = 0
    dom.window.document.querySelector('#payment')!.addEventListener('submit', () => submissions++)
    expect(call({ action: 'fill', formId: form.id, kind: 'card', values: { number: '4111111111111111', cvv: '123' } })).toMatchObject({ filled: 2 })
    expect((dom.window.document.querySelector('[autocomplete="cc-csc"]') as HTMLInputElement).value).toBe('123')
    expect((dom.window.document.querySelector('[autocomplete="username"]') as HTMLInputElement).value).toBe('')
    expect(submissions).toBe(0)
  })

  it('keeps billing and shipping addresses distinct when filling a combined checkout form', () => {
    const { dom, call } = fixture('<form><input autocomplete="cc-number"><input id="bill" autocomplete="billing address-line1"><input id="ship" autocomplete="shipping address-line1"></form>')
    const forms = call({ action: 'forms' }) as HbsBrowserAutofillSuggestions['forms']
    const formId = forms.find(row => row.kind === 'card')!.id
    call({ action: 'fill', formId, kind: 'address', addressMode: 'billing', values: { line1: 'Synthetic billing' } })
    call({ action: 'fill', formId, kind: 'address', addressMode: 'shipping', values: { line1: 'Synthetic shipping' } })
    expect((dom.window.document.querySelector('#bill') as HTMLInputElement).value).toBe('Synthetic billing')
    expect((dom.window.document.querySelector('#ship') as HTMLInputElement).value).toBe('Synthetic shipping')
  })

  it('refuses GET and foreign-origin sign-in submission without sending credentials in a URL', () => {
    const { dom, call } = fixture('<form action="/business" method="get"><input autocomplete="username"><input autocomplete="current-password" type="password"><button>Sign in</button></form>')
    const form = (call({ action: 'forms' }) as HbsBrowserAutofillSuggestions['forms'])[0]
    expect(() => call({ action: 'submitLogin', formId: form.id, expectedOrigin: 'https://example.test' })).toThrow('browser_login_submit_needs_user')
    dom.window.document.querySelector('form')!.method = 'post'
    dom.window.document.querySelector('form')!.action = 'https://other.test/login'
    expect(() => call({ action: 'fill', formId: form.id, kind: 'account', values: { password: 'TEST_ONLY' } })).toThrow('browser_login_destination_changed')
    expect((dom.window.document.querySelector('[type=password]') as HTMLInputElement).value).toBe('')
  })

  it('keeps OTP values private while marking the password step complete', () => {
    const { call } = fixture('<form><input autocomplete="one-time-code" value="123456"></form>')
    expect(call({ action: 'privacy' })).toMatchObject({ populated: true, hasSensitiveForm: true, hasPasswordOrCardForm: false })
  })

  it('refuses a fill whose origin changed even when the new form stays on its own site', () => {
    const { dom, call } = fixture('<form><input autocomplete="username"><input type="password"></form>')
    const [form] = call({ action: 'forms' }) as HbsBrowserAutofillSuggestions['forms']
    expect(() => call({ action: 'fill', formId: form.id, kind: 'account', expectedOrigin: 'https://parent.test', values: { password: 'fixture' } })).toThrow('browser_autofill_origin_changed')
    expect((dom.window.document.querySelector('input[type=password]') as HTMLInputElement).value).toBe('')
  })

  it('detects passwordless phone + OTP sign-in forms and dial-code prefixes while never touching OTP inputs', () => {
    const { dom, call } = fixture(
      '<form id="sms-login"><div><span>+86</span><input id="phone" type="text"></div><input id="otp" type="text" inputmode="numeric" autocomplete="one-time-code" maxlength="6" placeholder="短信验证码"><button type="submit">登录</button></form>'
      + '<form id="contact"><input id="cname" placeholder="联系人姓名"><input id="ctel" type="tel" autocomplete="tel-national"></form>',
    )
    const forms = call({ action: 'forms' }) as HbsBrowserAutofillSuggestions['forms']
    const loginForm = forms.find(row => row.kind === 'account')!
    expect(loginForm).toMatchObject({ kind: 'account', fields: ['username'], login: true })

    expect(call({ action: 'fill', formId: loginForm.id, kind: 'address', values: { phone: '13800138000' } })).toMatchObject({ filled: 1 })
    expect((dom.window.document.querySelector('#phone') as HTMLInputElement).value).toBe('13800138000')
    expect((dom.window.document.querySelector('#otp') as HTMLInputElement).value).toBe('')

    const contactForm = forms.find(row => row.kind === 'address' && row.id !== loginForm.id)!
    expect(contactForm).toMatchObject({ kind: 'address', fields: ['name', 'phone'] })
    expect(call({ action: 'fill', formId: contactForm.id, kind: 'address', values: { name: '李四', phone: '13900139000' } })).toMatchObject({ filled: 2 })
    expect((dom.window.document.querySelector('#cname') as HTMLInputElement).value).toBe('李四')
    expect((dom.window.document.querySelector('#ctel') as HTMLInputElement).value).toBe('13900139000')
  })

  it('treats Google-style email-or-phone sign-in with webauthn autocomplete as account login and never as an address', () => {
    const { dom, call } = fixture(
      '<title>登录 - Google 账号</title><main><h1>登录</h1><form><input type="email" autocomplete="username webauthn" name="identifier" id="identifierId" aria-label="电子邮件地址或电话号码"></form><button id="next" type="button">下一步</button></main>',
      'https://accounts.google.com/v3/signin/identifier',
    )
    const forms = call({ action: 'forms' }) as HbsBrowserAutofillSuggestions['forms']
    expect(forms).toHaveLength(1)
    expect(forms[0]).toMatchObject({ kind: 'account', fields: ['username'], login: true })

    const fallback = fixture(
      '<form id="combo"><input type="email" name="identifier" aria-label="电子邮件地址或电话号码"><input type="text" placeholder="手机号/邮箱/用户名"></form>'
      + '<form id="signup"><input autocomplete="name"><input type="email" autocomplete="email"><input type="password" autocomplete="new-password"></form>',
    )
    const fallbackForms = fallback.call({ action: 'forms' }) as HbsBrowserAutofillSuggestions['forms']
    expect(fallbackForms.filter(row => row.kind === 'address')).toHaveLength(0)

    const observed: Array<Record<string, unknown>> = []
    ;(dom.window as unknown as { __hbsPrivateFormObservation?: (payload: string) => void }).__hbsPrivateFormObservation = payload => {
      observed.push(JSON.parse(payload) as Record<string, unknown>)
    }
    const handlers: Record<string, Array<(event: unknown) => void>> = {}
    const origAdd = dom.window.document.addEventListener.bind(dom.window.document)
    dom.window.document.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (typeof listener === 'function') (handlers[type] ??= []).push(listener as (event: unknown) => void)
      return origAdd(type, listener, options)
    }) as typeof dom.window.document.addEventListener
    dom.window.eval(BROWSER_PRIVATE_FORM_OBSERVER_SCRIPT)
    const input = dom.window.document.querySelector<HTMLInputElement>('#identifierId')!
    input.value = 'alice@gmail.com'
    const nextBtn = dom.window.document.querySelector('#next')!
    for (const fn of handlers.click ?? []) fn({ isTrusted: true, target: nextBtn })
    expect(observed.some(event => event.action === 'draft-username' && event.username === 'alice@gmail.com')).toBe(true)
    expect(observed.some(event => event.action === 'submitted' && event.kind === 'address')).toBe(false)
  })

  it('matches field focus to the exact form kind on combined card and address checkout forms', () => {
    const { dom } = fixture(
      '<form><input id="card" autocomplete="cc-number"><input id="bill" autocomplete="billing address-line1"></form>',
    )
    const observed: Array<Record<string, unknown>> = []
    ;(dom.window as unknown as { __hbsPrivateFormObservation?: (payload: string) => void }).__hbsPrivateFormObservation = payload => {
      observed.push(JSON.parse(payload) as Record<string, unknown>)
    }
    const handlers: Record<string, Array<(event: unknown) => void>> = {}
    const origAdd = dom.window.document.addEventListener.bind(dom.window.document)
    dom.window.document.addEventListener = ((type: string, listener: EventListenerOrEventListenerObject, options?: boolean | AddEventListenerOptions) => {
      if (typeof listener === 'function') (handlers[type] ??= []).push(listener as (event: unknown) => void)
      return origAdd(type, listener, options)
    }) as typeof dom.window.document.addEventListener
    dom.window.eval(BROWSER_PRIVATE_FORM_OBSERVER_SCRIPT)
    for (const selector of ['#bill', '#card']) {
      const el = dom.window.document.querySelector<HTMLElement>(selector)!
      el.getBoundingClientRect = () => ({ left: 10, top: 20, right: 210, bottom: 52, width: 200, height: 32, x: 10, y: 20, toJSON: () => ({}) }) as DOMRect
      for (const fn of handlers.focusin ?? []) fn({ isTrusted: true, target: el })
    }
    const focuses = observed.filter(event => event.action === 'field-focus')
    expect(focuses.map(event => [event.fieldName, event.kind])).toEqual([['bill', 'address'], ['card', 'card']])
  })

  it('registers four viewport priorities, shares block layout reads and filters zero-sized containers', () => {
    const { dom, call } = fixture('<p id="view">One <em>visible</em> block</p><p id="near">Near</p><main><p id="far">Far</p></main><footer id="last">Footer</footer><p id="zero">Hidden</p>')
    const reads = new Map<string, number>()
    dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
      reads.set(this.id, (reads.get(this.id) ?? 0) + 1)
      const y = this.id === 'view' ? 0 : this.id === 'near' ? 1000 : 5000
      return new dom.window.DOMRect(0, y, this.id === 'zero' ? 0 : 200, this.id === 'zero' ? 0 : 20)
    }
    dom.window.document.getElementById('zero')!.getClientRects = () => [] as unknown as DOMRectList
    const { paragraphs } = call({ action: 'text' }) as TextResult
    expect(paragraphs.map(p => p.priority)).toEqual([0, 0, 0, 1, 2, 3])
    expect(reads.get('view')).toBe(1)
    dom.window.close()
  })

  it('paints only registered nodes, observes additions and scroll changes, and restores bilingual and hover displays', async () => {
    const { dom, call } = fixture('<p id="body">The <a href="/docs">guide</a></p><nav><a id="navlink" href="/menu">Menu</a><button>Next</button></nav><p>Pending</p>')
    const original = dom.window.document.body.textContent
    const { paragraphs } = call({ action: 'text' }) as TextResult
    const mapped = paragraphs.map(p => ({ id: p.id, source: p.text, text: '译' + p.text.trim() }))
    call({ action: 'apply', partial: true, recordId: 'r', mode: 'bilingual', paragraphs: [] })
    const walker = dom.window.document.createTreeWalker.bind(dom.window.document)
    dom.window.document.createTreeWalker = () => { throw new Error('delta scanned document') }
    expect(call({ action: 'applyDelta', recordId: 'r', paragraphs: mapped.slice(0, 4) })).toEqual({ applied: 4 })
    dom.window.document.createTreeWalker = walker
    const block = dom.window.document.querySelector('[data-hbs-bilingual-block]')!
    expect(block.textContent).toContain('译guide')
    expect(dom.window.document.querySelector('a')?.textContent).toBe('guide')
    expect(dom.window.document.querySelector('button')?.textContent).toBe('译Next')
    expect(dom.window.eval(wrapWithOriginalPageTextScript('document.body.textContent'))).toBe(original)
    expect((call({ action: 'text' }) as TextResult).paragraphs.map(p => p.text)).toEqual(paragraphs.map(p => p.text))
    const scroll = call({ action: 'watchTranslation', recordId: 'r' }) as Promise<{ ids: string[] }>
    dom.window.dispatchEvent(new dom.window.Event('scroll'))
    expect((await scroll).ids).toContain(paragraphs[4].blockId)
    const added = call({ action: 'watchTranslation', recordId: 'r' }) as Promise<TextResult>
    const extra = dom.window.document.createElement('p')
    extra.textContent = 'New article'
    dom.window.document.body.append(extra)
    const change = await added
    expect(change.paragraphs.map((p: { text: string }) => p.text)).toEqual(['New article'])
    const delta = { id: change.paragraphs[0].id, source: 'New article', text: '新文章' }
    call({ action: 'applyDelta', recordId: 'r', paragraphs: [delta] })
    expect(extra.querySelector('[data-hbs-bilingual-block]')?.textContent).toBe('新文章')
    call({ action: 'apply', partial: true, mode: 'replace', hover: true, recordId: 'r', paragraphs: [...mapped, delta] })
    expect(dom.window.document.querySelector('[data-hbs-bilingual-block]')).toBeNull()
    extra.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 240))
    const tooltip = dom.window.document.querySelector<HTMLElement>('[data-hbs-translation-tooltip]')!
    expect(tooltip.style.pointerEvents).toBe('none')
    expect(tooltip.shadowRoot).toBeNull()
    dom.window.dispatchEvent(new dom.window.Event('scroll'))
    expect(dom.window.document.querySelector('[data-hbs-translation-tooltip]')).toBeNull()
    dom.window.document.getElementById('navlink')!.dispatchEvent(new dom.window.MouseEvent('mouseover', { bubbles: true }))
    await new Promise(resolve => setTimeout(resolve, 240))
    expect(dom.window.document.querySelector('[data-hbs-translation-tooltip]')).not.toBeNull()
    call({ action: 'restore' })
    expect(dom.window.document.body.textContent).toBe(original + 'New article')
    dom.window.close()
  })
})

describe('appearanceColorOverrides', () => {
  function hexToRgb(hex: string) {
    const clean = hex.replace('#', '')
    return {
      r: Number.parseInt(clean.slice(0, 2), 16),
      g: Number.parseInt(clean.slice(2, 4), 16),
      b: Number.parseInt(clean.slice(4, 6), 16),
    }
  }

  it('normalizes short and full hex values and rejects malformed color inputs', () => {
    expect(parseAppearanceColorRoleSettingInput('composerSendFill', ' #0af ')).toBe('#00AAFF')
    expect(parseAppearanceColorRoleSettingInput('composerSendFill', '#0d9488')).toBe('#0D9488')
    expect(parseAppearanceColorRoleSettingInput('chatBubbleFill', '#0d948833')).toBe('#0D948833')
    expect(parseAppearanceColorRoleSettingInput('composerSendFill', { common: '#0d9488' })).toBe('#0D9488')
    expect(parseAppearanceColorRoleSettingInput('composerSendFill', { dark: '#2dd4bf', light: null })).toEqual({ dark: '#2DD4BF' })
    expect(parseAppearanceColorRoleSettingInput('composerSendFill', { dark: null })).toBeNull()

    expect(() => parseAppearanceColorRoleSettingInput('composerSendFill', '#0d948833')).toThrow(/settings_appearance_color_invalid/)
    expect(() => parseAppearanceColorRoleSettingInput('composerSendFill', 'rgb(0, 150, 136)')).toThrow(/settings_appearance_color_invalid/)
    expect(() => parseAppearanceColorRoleSettingInput('composerSendFill', { unknownTheme: '#112233' })).toThrow(/settings_appearance_color_scope_invalid/)
  })

  it('guarantees WCAG AA >= 4.5:1 foreground contrast across light, mid-tone, and dark fills', () => {
    for (const sample of ['#000000', '#1E3A8A', '#0D9488', '#777777', '#808080', '#FACC15', '#E0F2FE', '#FFFFFF']) {
      const fg = selectReadableForeground(sample)
      expect(wcagContrastRatio(hexToRgb(fg), hexToRgb(sample))).toBeGreaterThanOrEqual(4.5)
    }
  })

  it('isolates composerSendFill from global --accent and suppresses glow on eink', () => {
    const lightTokens = resolveAppearanceColorTokens({
      resolvedThemePreset: 'light',
      overrides: { composerSendFill: '#0F766E' },
    })
    expect(lightTokens['--composer-send-bg']).toBe('#0F766E')
    expect(lightTokens['--composer-send-contrast']).toBe('#FFFFFF')
    expect(lightTokens['--accent']).toBeUndefined()

    const brightTealTokens = resolveAppearanceColorTokens({
      resolvedThemePreset: 'light',
      overrides: { composerSendFill: '#0D9488' },
    })
    expect(brightTealTokens['--composer-send-contrast']).toBe('#141414')

    const einkTokens = resolveAppearanceColorTokens({
      resolvedThemePreset: 'eink',
      overrides: { composerSendFill: '#EAEBE6' },
    })
    expect(einkTokens['--composer-send-shadow']).toBe('none')
    expect(einkTokens['--composer-send-border']).toBe('1px solid #1E1F1C')
  })

  it('applies per-theme precedence over common and protects bubble text contrast', () => {
    const overrides = normalizeAppearanceColorOverrides({
      workbenchBackground: { common: '#F4EFE6', dark: '#10141C' },
      chatBubbleFill: { light: '#1E3A8A', dark: '#2A3444' },
      accentPrimary: '#2563EB',
    })
    const light = resolveAppearanceColorTokens({ resolvedThemePreset: 'light', overrides })
    expect(light['--app-bg']).toBe('#F4EFE6')
    expect(light['--bubble']).toBe('#1E3A8A')
    expect(light['--bubble-text']).toBe('#FFFFFF')
    expect(light['--accent']).toBe('#2563EB')

    const dark = resolveAppearanceColorTokens({ resolvedThemePreset: 'dark', overrides })
    expect(dark['--app-bg']).toBe('#10141C')
    expect(dark['--bubble']).toBe('#2A3444')
    expect(dark['--bubble-text']).toBeUndefined()

    const exported = exportAppearanceColorsToExtensionThemes(overrides, { idPrefix: 'ocean', labelPrefix: '海风' })
    expect(exported.map((entry) => entry.baseTheme)).toEqual(['light', 'dark', 'paper', 'eink'])
    expect(exported.find((entry) => entry.baseTheme === 'dark')?.tokens['--app-bg']).toBe('#10141C')
  })

  it('applies explicit foregroundText override and derives secondary/tertiary text tokens', () => {
    const tokens = resolveAppearanceColorTokens({
      resolvedThemePreset: 'light',
      overrides: { surfacePrimary: '#FFFFFF', foregroundText: '#1A1C1F' },
    })
    expect(tokens['--surface-1']).toBe('#FFFFFF')
    expect(tokens['--text-primary']).toBe('#1A1C1F')
    expect(tokens['--text-secondary']).toMatch(/^#[0-9A-F]{6}$/u)
    expect(tokens['--text-tertiary']).toMatch(/^#[0-9A-F]{6}$/u)
  })

  it('keeps neutral contrast=45 untouched and scales border/text contrast for low and high values', () => {
    expect(resolveAppearanceColorTokens({ resolvedThemePreset: 'light', contrast: 45 })).toEqual({})

    const low = resolveAppearanceColorTokens({ resolvedThemePreset: 'light', contrast: 10 })
    const high = resolveAppearanceColorTokens({ resolvedThemePreset: 'light', contrast: 95 })
    const surface = hexToRgb('#FFFFFF')
    expect(wcagContrastRatio(hexToRgb(high['--border-strong']!), surface)).toBeGreaterThan(
      wcagContrastRatio(hexToRgb(low['--border-strong']!), surface),
    )
    expect(wcagContrastRatio(hexToRgb(high['--text-secondary']!), surface)).toBeGreaterThan(
      wcagContrastRatio(hexToRgb(low['--text-secondary']!), surface),
    )
  })
})

describe('shared settings behavior', () => {
  it('accepts the registered archive limits and the disabled value without coercing input', () => {
    const { min, max, default: disabled } = BUILTIN_SETTINGS['archiveSettings.autoArchiveDays']
    for (const days of [disabled, min, min + 0.5, max]) expect(isAutoArchiveDays(days)).toBe(true)
    for (const days of [min - 1, max + 1, NaN, Infinity, '7', undefined]) expect(isAutoArchiveDays(days)).toBe(false)
  })

  it('keeps the tray and reopen behavior in sync for both close actions', () => {
    expect(windowClosePreferences('hide')).toEqual({ closeAction: 'hide', minimizeToTray: true, reopenEntryPoint: 'system_tray' })
    expect(windowClosePreferences('quit')).toEqual({ closeAction: 'quit', minimizeToTray: false, reopenEntryPoint: 'titlebar_menu' })
  })

  it('preserves false and null and never reads missing or inherited entries', () => {
    const settings = { nested: { enabled: false, threshold: null } }
    expect(readSettingPath(settings, ['nested', 'enabled'])).toBe(false)
    expect(readSettingPath(settings, ['nested', 'threshold'])).toBeNull()
    expect(readSettingPath(settings, ['nested', 'threshold', 'value'])).toBeUndefined()
    expect(readSettingPath(settings, ['nested', 'constructor'])).toBeUndefined()
  })
})

describe('appBuildInfo', () => {
  it('normalizes valid calendar dates and rejects impossible dates', () => {
    expect(normalizeBuildDate('2026-11-20')).toBe('2026-11-20')
    expect(normalizeBuildDate(' 2026-02-28 ')).toBe('2026-02-28')
    expect(normalizeBuildDate('2026-02-30')).toBeUndefined()
    expect(normalizeBuildDate('2026/11/20')).toBeUndefined()
    expect(normalizeBuildDate(20261120)).toBeUndefined()
  })

  it('normalizes short and full hexadecimal commit hashes to 7 lowercase chars', () => {
    expect(normalizeBuildCommit('A1B2C3D')).toBe('a1b2c3d')
    expect(normalizeBuildCommit('ca33fd6843abcdef1234567890abcdef12345678')).toBe('ca33fd6')
    expect(normalizeBuildCommit('abc123')).toBeUndefined()
    expect(normalizeBuildCommit('not-a-sha')).toBeUndefined()
  })

  it('narrows untrusted IPC payloads into AppBuildInfoDto', () => {
    expect(parseAppBuildInfo({
      version: 'v0.2.0',
      buildDate: '2026-11-20',
      commit: 'CA33FD6843',
    })).toEqual({
      version: '0.2.0',
      buildDate: '2026-11-20',
      commit: 'ca33fd6',
    })
    expect(parseAppBuildInfo({ version: '0.1.0', buildDate: 'invalid', commit: 123 })).toEqual({
      version: '0.1.0',
    })
    expect(parseAppBuildInfo({ version: '1.0.0', packaged: false })).toEqual({ version: '1.0.0', packaged: false })
    expect(parseAppBuildInfo({ version: '1.0.0', packaged: 'false' })).toEqual({ version: '1.0.0' })
    expect(parseAppBuildInfo(null)).toBeNull()
    expect(parseAppBuildInfo({ version: '   ' })).toBeNull()
  })

  it('formats version strings with optional build date and short commit metadata', () => {
    expect(formatAppVersionDisplay({
      version: '0.2.0',
      buildDate: '2026-11-20',
      commit: 'a1b2c3d',
    })).toBe('v0.2.0 (2026-11-20 · a1b2c3d)')
    expect(formatAppVersionDisplay({
      version: 'v1.0.0',
      buildDate: '2026-11-20',
    })).toBe('v1.0.0 (2026-11-20)')
    expect(formatAppVersionDisplay({
      version: '0.3.0-beta.1',
      commit: '9F8E7D6C5B',
    })).toBe('v0.3.0-beta.1 (9f8e7d6)')
    expect(formatAppVersionDisplay({ version: '0.1.0' })).toBe('v0.1.0')
    expect(formatAppVersionDisplay({ version: '0.1.0', packaged: false }, '开发版')).toBe('开发版')
    expect(formatAppVersionDisplay({ version: '0.1.0', packaged: true }, '开发版')).toBe('v0.1.0')
    expect(formatAppVersionDisplay({ version: '' })).toBe('')
  })
})

describe('anchored popup viewport placement', () => {
  const viewport = { left: 0, top: 0, width: 390, height: 600 }
  const base = { viewport, width: 220, height: 160, side: 'bottom' as const, align: 'end' as const }

  it('flips a bottom-edge menu above the trigger without cutting off its final option', () => {
    const result = placeAnchoredPopup({ ...base, anchor: { left: 270, right: 370, top: 550, bottom: 578 } })
    expect(result.side).toBe('top')
    expect(result.top + base.height).toBeLessThanOrEqual(550)
    expect(result.maxHeight).toBeGreaterThanOrEqual(base.height)
  })

  it('keeps the preferred direction when its menu fits', () => {
    const result = placeAnchoredPopup({ ...base, anchor: { left: 30, right: 130, top: 100, bottom: 128 } })
    expect(result.side).toBe('bottom')
    expect(result.top).toBeGreaterThanOrEqual(128)
  })

  it('shrinks wide menus to a narrow viewport rather than preserving an overflowing minimum width', () => {
    const result = placeAnchoredPopup({ ...base, viewport: { ...viewport, width: 160 }, width: 280, anchor: { left: 100, right: 150, top: 20, bottom: 48 } })
    expect(result.left).toBeGreaterThanOrEqual(8)
    expect(result.left + result.width).toBeLessThanOrEqual(152)
  })

  it('limits a long menu to the larger side so every option can be reached by scrolling', () => {
    const result = placeAnchoredPopup({ ...base, height: 1200, anchor: { left: 80, right: 180, top: 200, bottom: 228 } })
    expect(result.side).toBe('bottom')
    expect(result.maxHeight).toBeLessThan(1200)
    expect(result.top + result.maxHeight).toBeLessThanOrEqual(592)
  })

  it('flips an upward menu down when the top edge has less room', () => {
    const result = placeAnchoredPopup({ ...base, side: 'top', anchor: { left: 10, right: 110, top: 8, bottom: 36 } })
    expect(result.side).toBe('bottom')
    expect(result.top).toBeGreaterThanOrEqual(36)
  })

  it('honors a visual viewport offset and an existing menu height limit', () => {
    const result = placeAnchoredPopup({ ...base, viewport: { left: 20, top: 100, width: 220, height: 250 }, maxHeight: 90, anchor: { left: 150, right: 230, top: 220, bottom: 248 } })
    expect(result.left).toBeGreaterThanOrEqual(28)
    expect(result.left + result.width).toBeLessThanOrEqual(232)
    expect(result.top).toBeGreaterThanOrEqual(108)
    expect(result.top + Math.min(160, result.maxHeight)).toBeLessThanOrEqual(342)
    expect(result.maxHeight).toBeLessThanOrEqual(90)
  })

  it('keeps a long popup within the viewport while its anchor scrolls beyond an edge', () => {
    const result = placeAnchoredPopup({ ...base, height: 1200, anchor: { left: 80, right: 180, top: -300, bottom: -272 } })
    expect(result.top).toBeGreaterThanOrEqual(8)
    expect(result.top + result.maxHeight).toBeLessThanOrEqual(592)
  })
})

describe('terminalPathQuoting', () => {
  it('preserves POSIX backslashes, quotes and trailing spaces across native shells', () => {
    expect(quoteTerminalShellPath('/work/report\\draft ', 'bash')).toBe("'/work/report\\draft '")
    expect(quoteTerminalShellPath("/work/a'b\\c", 'fish')).toBe("'/work/a\\'b\\\\c'")
  })

  it('quotes PowerShell paths with spaces, single quotes, or shell metacharacters', () => {
    expect(quoteTerminalShellPath('F:\\SampleProject\\README.md', 'pwsh')).toBe('F:\\SampleProject\\README.md')
    expect(quoteTerminalShellPath('F:\\My Project\\file name.ts', 'pwsh')).toBe("'F:\\My Project\\file name.ts'")
    expect(quoteTerminalShellPath("F:\\User's Dir\\$env.txt", 'pwsh')).toBe("'F:\\User''s Dir\\$env.txt'")
    expect(quoteTerminalShellPath('F:\\My Project\\a.ts', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')).toBe("'F:\\My Project\\a.ts'")
  })

  it('quotes cmd.exe paths safely', () => {
    expect(quoteTerminalShellPath('C:\\Program Files\\App\\run.bat', 'cmd.exe')).toBe('"C:\\Program Files\\App\\run.bat"')
    expect(quoteTerminalShellPath('F:\\repo\\main.ts', 'cmd')).toBe('F:\\repo\\main.ts')
  })

  it('converts Windows drive paths to /mnt/<drive> for WSL and escapes POSIX single quotes', () => {
    expect(quoteTerminalShellPath('F:\\SampleProject\\src\\App.tsx', 'wsl.exe')).toBe('/mnt/f/SampleProject/src/App.tsx')
    expect(quoteTerminalShellPath("F:\\My Work\\it's here.md", 'wsl')).toBe("'/mnt/f/My Work/it'\\''s here.md'")
    expect(quoteTerminalShellPaths(['/tmp/a b.txt', '/tmp/c.txt'], '/bin/zsh')).toBe("'/tmp/a b.txt' /tmp/c.txt")
  })
})
