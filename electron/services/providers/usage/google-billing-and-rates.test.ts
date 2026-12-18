// @vitest-environment jsdom
// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mergeGoogleBillingFrames } from '@shared/providers/googleBilling'

interface FakeBillingWindow {
  emit: (name: string, ...args: unknown[]) => boolean
  hide: ReturnType<typeof vi.fn>
  show: ReturnType<typeof vi.fn>
  webContents: {
    emit: (name: string, ...args: unknown[]) => boolean
    setWebRTCIPHandlingPolicy: ReturnType<typeof vi.fn>
    setWindowOpenHandler: ReturnType<typeof vi.fn>
  }
}

const billingRuntime = vi.hoisted(() => ({
  windows: [] as FakeBillingWindow[],
  options: [] as Record<string, unknown>[],
  url: '',
  redirect: '',
  page: {} as unknown,
  balance: {} as unknown,
  clearStorage: vi.fn(),
  clearAuth: vi.fn(),
  permissions: vi.fn(),
  load: vi.fn(),
}))

const studioFixture = vi.hoisted(() => ({
  active: false,
  create: vi.fn(),
  page: vi.fn(),
  visit: vi.fn(),
  close: vi.fn(),
}))

vi.mock('electron', async () => {
  const { EventEmitter: EE } = await import('node:events')
  const { createElectronMock } = await import('../../../test-support/electron-mock')
  class Window extends EE {
    destroyed = false
    show = vi.fn(); focus = vi.fn(); hide = vi.fn()
    webContents = Object.assign(new EE(), {
      getURL: () => billingRuntime.url, isLoading: () => false, reload: vi.fn(), setWebRTCIPHandlingPolicy: vi.fn(), setWindowOpenHandler: vi.fn(),
      mainFrame: { url: 'https://aistudio.google.com/billing', framesInSubtree: [] as unknown[], executeJavaScript: async () => billingRuntime.page },
    })
    constructor(options: Record<string, unknown>) {
      super()
      if (studioFixture.active) return studioFixture.create(options) as unknown as this
      billingRuntime.options.push(options); billingRuntime.windows.push(this)
      this.webContents.mainFrame.framesInSubtree = [
        this.webContents.mainFrame,
        { url: 'https://payments.google.com/embedded', executeJavaScript: async () => billingRuntime.balance },
        { url: 'https://unrelated.example/', executeJavaScript: () => { throw new Error('must not read unrelated frames') } },
      ]
    }
    async loadURL(url: string) {
      billingRuntime.load(url); billingRuntime.url = billingRuntime.redirect || url
      this.webContents.emit('did-start-navigation', {}, billingRuntime.url, false, true)
    }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true; this.emit('closed') }
  }
  return createElectronMock({
    BrowserWindow: Window,
    session: { fromPartition: () => ({ setPermissionRequestHandler: billingRuntime.permissions, clearStorageData: billingRuntime.clearStorage, clearAuthCache: billingRuntime.clearAuth }) },
  }).electronMock
})

import { GoogleBillingBrowser } from './google-billing-browser'
import { GoogleBillingService } from './google-billing-service'
import { GoogleLocalRates } from './google-local-rates'
import { readGoogleStudioDashboardRates, studioRateReading } from './google-studio-rate-browser'
import { ProviderQuotaService } from './provider-quota-service'
import { beginGoogleRateRequest, clearSessionRateLimits, installDashboardRateTracker, trackChatRateRoute } from './provider-rate-observations'
import { readVertexTimeSeries } from './vertex-dashboard-rates'

const accountId = 'ABCDEF-123456-ABC123'
const collectorScript = fs.readFileSync(path.resolve('public/google-billing/collector.js'), 'utf8')

describe('embedded Google account browser', () => {
  const browsers: GoogleBillingBrowser[] = []
  const owners: GoogleBillingService[] = []
  const directories: string[] = []
  const make = () => { const browser = new GoogleBillingBrowser(() => collectorScript); browsers.push(browser); return browser }

  beforeEach(() => {
    studioFixture.active = false
    billingRuntime.windows = []; billingRuntime.options = []; billingRuntime.redirect = ''; billingRuntime.url = ''
    billingRuntime.page = { kind: 'billing', accountId, projectId: 'project-a' }
    billingRuntime.balance = { kind: 'balance', accountId, balanceText: 'US$11.17', locale: 'zh' }
    vi.clearAllMocks()
  })
  afterEach(() => {
    for (const owner of owners.splice(0)) owner.stop()
    for (const browser of browsers.splice(0)) browser.stop()
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true })
    document.body.innerHTML = ''
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('isolates remote pages and captures only the matching billing and payment frames', async () => {
    const browser = make()
    await browser.open('connection-a')
    expect(billingRuntime.options[0]).toMatchObject({ webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, partition: 'persist:hbs-google-billing-connection-a' } })
    expect(billingRuntime.windows[0].webContents.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp')
    const childContents = { on: vi.fn(), setWebRTCIPHandlingPolicy: vi.fn(), setWindowOpenHandler: vi.fn() }
    billingRuntime.windows[0].webContents.emit('did-create-window', { webContents: childContents })
    expect(childContents.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp')
    expect(billingRuntime.windows[0].show).toHaveBeenCalledOnce()
    const popup = billingRuntime.windows[0].webContents.setWindowOpenHandler.mock.calls[0][0]
    expect(popup({ url: 'https://accounts.google.com/signin' })).toMatchObject({ action: 'allow', overrideBrowserWindowOptions: { webPreferences: { nodeIntegration: false, sandbox: true } } })
    expect(popup({ url: 'https://unrelated.example' })).toEqual({ action: 'deny' })
    await expect(browser.capture('connection-a', accountId, 'project-a')).resolves.toEqual({ accountId, projectId: 'project-a', balanceText: 'US$11.17', locale: 'zh' })
    const preventDefault = vi.fn()
    billingRuntime.windows[0].webContents.emit('will-navigate', { preventDefault }, 'file:///C:/private')
    expect(preventDefault).toHaveBeenCalledOnce()
    billingRuntime.windows[0].emit('close', { preventDefault })
    expect(billingRuntime.windows[0].hide).toHaveBeenCalledOnce()
    await browser.signOut('connection-a')
    expect(billingRuntime.clearStorage).toHaveBeenCalledOnce(); expect(billingRuntime.clearAuth).toHaveBeenCalledOnce()
  })
  it('reports Google embedded-login rejection instead of fabricating a balance or retrying a bypass', async () => {
    billingRuntime.redirect = 'https://accounts.google.com/signin'; billingRuntime.page = { kind: 'login', blocked: true }
    const browser = make()
    await expect(browser.capture('connection-a')).rejects.toThrow('google_billing_embedded_login_blocked')
    expect(billingRuntime.options).toHaveLength(1)
    expect(billingRuntime.options[0]).not.toHaveProperty('userAgent')
  })
  it('allows the Google session handoff in the same isolated window but still blocks unrelated pages', async () => {
    const browser = make()
    await browser.open('connection-a')
    const contents = billingRuntime.windows[0].webContents
    const handoff = 'https://accounts.youtube.com/accounts/SetSID?sidt=private-fixture&continue=https%3A%2F%2Faistudio.google.com%2Fbilling'
    for (const event of ['will-navigate', 'will-redirect']) {
      const preventDefault = vi.fn()
      contents.emit(event, { preventDefault }, handoff)
      expect(preventDefault).not.toHaveBeenCalled()
    }
    const popup = contents.setWindowOpenHandler.mock.calls[0][0]
    expect(popup({ url: handoff })).toMatchObject({ action: 'allow', overrideBrowserWindowOptions: { webPreferences: { partition: 'persist:hbs-google-billing-connection-a' } } })
    for (const url of ['https://accounts.youtube.com/watch', 'https://accounts.youtube.com.attacker.test/accounts/SetSID', 'http://accounts.youtube.com/accounts/SetSID', 'file:///C:/private']) {
      const preventDefault = vi.fn()
      contents.emit('will-redirect', { preventDefault }, url)
      expect(preventDefault).toHaveBeenCalledOnce()
    }
  })
  it('completes the Japan and other official regional session handoffs without treating them as rejected logins', async () => {
    const browser = make(); await browser.open('connection-a')
    const contents = billingRuntime.windows[0].webContents
    for (const origin of ['https://accounts.google.co.jp', 'https://accounts.google.com.hk', 'https://accounts.google.co.uk', 'https://accounts.google.de']) {
      const preventDefault = vi.fn()
      contents.emit('will-redirect', { preventDefault }, origin + '/SetSID?sidt=fixture-only', false, true)
      expect(preventDefault).not.toHaveBeenCalled()
    }
    for (const origin of ['https://accounts.google.co.jp.attacker.test', 'https://accounts.google.fake', 'https://attacker.google.co.jp', 'http://accounts.google.co.jp', 'https://accounts.google.co.jp:8443']) {
      const preventDefault = vi.fn()
      contents.emit('will-redirect', { preventDefault }, origin + '/SetSID', false, true)
      expect(preventDefault).toHaveBeenCalledOnce()
    }
    contents.emit('did-redirect-navigation', {}, 'https://accounts.google.co.jp/SetSID', false, true)
    billingRuntime.url = 'https://accounts.google.co.jp/SetSID'
    billingRuntime.page = { kind: 'unrelated' }
    const pending = browser.capture('connection-a', undefined, undefined, false)
    await new Promise(done => setTimeout(done, 0))
    billingRuntime.url = `https://aistudio.google.com/billing?billing=${accountId}`
    billingRuntime.page = { kind: 'billing', accountId }
    contents.emit('did-start-navigation', {}, billingRuntime.url, false, true)
    await expect(pending).resolves.toMatchObject({ accountId, balanceText: 'US$11.17' })
    expect(browser.status('connection-a')).toEqual({})
    expect(billingRuntime.windows[0].hide).toHaveBeenCalledOnce()
    await browser.open('connection-a')
    expect(billingRuntime.windows[0].show).toHaveBeenCalledTimes(2)
    await browser.capture('connection-a', undefined, undefined, false)
    expect(billingRuntime.windows[0].hide).toHaveBeenCalledOnce()
  })
  it('does not mark the top-level login blocked because of an embedded payment redirect', async () => {
    const browser = make(); await browser.open('connection-a')
    const contents = billingRuntime.windows[0].webContents, preventDefault = vi.fn()
    contents.emit('will-redirect', { preventDefault }, 'https://payments.google.com/embedded?fixture=only', false, false)
    expect(preventDefault).not.toHaveBeenCalled()
    expect(browser.status('connection-a')).toEqual({})
    contents.emit('will-redirect', { preventDefault }, 'file:///C:/private', false, false)
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(browser.status('connection-a')).toEqual({})
  })
  it('exposes only the origin of a blocked redirect and preserves it when reading the stuck login page', async () => {
    const browser = make()
    await browser.open('connection-a')
    billingRuntime.url = 'https://accounts.google.com/signin/challenge/ipp'
    const contents = billingRuntime.windows[0].webContents
    contents.emit('will-redirect', { preventDefault: vi.fn() }, 'https://accounts.example.test/SetSID?sidt=secret&email=private@example.com#token')
    expect(browser.status('connection-a')).toEqual({ error: 'google_billing_navigation_blocked', diagnostic: 'blocked_origin=https://accounts.example.test' })
    await expect(browser.capture('connection-a')).rejects.toThrow('google_billing_navigation_blocked')
    expect(JSON.stringify(browser.status('connection-a'))).not.toMatch(/sidt|secret|email|token|private/u)
    contents.emit('did-start-navigation', {}, 'https://aistudio.google.com/billing', false, true)
    expect(browser.status('connection-a')).toEqual({})
  })
  it('notifies the account owner after billing navigation and reads that page without another reload', async () => {
    const changed = vi.fn(), browser = new GoogleBillingBrowser(() => collectorScript, changed); browsers.push(browser)
    await browser.open('connection-a', false)
    const contents = billingRuntime.windows[0].webContents
    billingRuntime.url = 'https://accounts.google.com/signin/challenge/ipp'
    contents.emit('did-stop-loading'); expect(changed).not.toHaveBeenCalled()
    billingRuntime.url = `https://aistudio.google.com/billing?billing=${accountId}`
    contents.emit('did-stop-loading'); expect(changed).toHaveBeenCalledWith('connection-a')
    contents.emit('did-navigate-in-page', {}, billingRuntime.url, false); expect(changed).toHaveBeenCalledOnce()
    contents.emit('did-navigate-in-page', {}, billingRuntime.url, true); expect(changed).toHaveBeenCalledTimes(2)
    const loads = billingRuntime.load.mock.calls.length
    await expect(browser.capture('connection-a', undefined, undefined, false)).resolves.toMatchObject({ accountId, balanceText: 'US$11.17' })
    expect(billingRuntime.load).toHaveBeenCalledTimes(loads)
  })
  it('bounds an unresponsive page read by the existing capture deadline instead of leaving the management dialog busy forever', async () => {
    vi.useFakeTimers()
    const browser = make(); await browser.open('connection-a')
    billingRuntime.url = 'https://accounts.google.com/signin/challenge/ipp'
    billingRuntime.page = new Promise(() => {})
    const rejected = expect(browser.capture('connection-a')).rejects.toThrow('google_billing_page_not_ready')
    await vi.advanceTimersByTimeAsync(25_001); await rejected
    expect(browser.status('connection-a')).toEqual({ error: 'google_billing_page_not_ready', diagnostic: 'page_read_timeout' })
    expect(vi.getTimerCount()).toBe(0)
    billingRuntime.page = { kind: 'login', blocked: false }
    await expect(browser.capture('connection-a')).rejects.toThrow('google_billing_sign_in_required')
    expect(browser.status('connection-a')).toEqual({})
  })
  it('distinguishes a renderer freeze and a network failure from a missing login', async () => {
    const browser = make(); await browser.open('connection-a')
    billingRuntime.windows[0].emit('unresponsive')
    expect(browser.status('connection-a').error).toBe('google_billing_browser_unresponsive')
    billingRuntime.windows[0].emit('responsive'); expect(browser.status('connection-a')).toEqual({})
    const contents = billingRuntime.windows[0].webContents
    contents.emit('did-fail-load', {}, -3, 'aborted', 'https://accounts.google.com', true)
    expect(browser.status('connection-a')).toEqual({})
    contents.emit('did-fail-load', {}, -105, 'could contain private values', 'https://accounts.google.com/signin?email=private@example.com', true)
    expect(browser.status('connection-a')).toEqual({ error: 'google_billing_page_load_failed', diagnostic: 'net_error=-105; origin=https://accounts.google.com' })
    await expect(browser.capture('connection-a', undefined, undefined, false)).rejects.toThrow('google_billing_page_load_failed')
  })
  it('does not report the old login page after authentication completes during a read', async () => {
    const browser = make(); await browser.open('connection-a')
    billingRuntime.url = 'https://accounts.google.com/signin/challenge/ipp'
    let resolve!: (page: unknown) => void
    billingRuntime.page = new Promise(done => { resolve = done })
    const pending = browser.capture('connection-a')
    await new Promise(done => setTimeout(done, 0))
    billingRuntime.url = `https://aistudio.google.com/billing?billing=${accountId}`
    billingRuntime.page = { kind: 'billing', accountId }
    billingRuntime.windows[0].webContents.emit('did-start-navigation', {}, billingRuntime.url, false, true)
    resolve({ kind: 'login', blocked: false })
    await expect(pending).resolves.toMatchObject({ accountId, balanceText: 'US$11.17' })
  })
  it('waits for the payment frame and refuses a permanently mismatched account', async () => {
    vi.useFakeTimers(); billingRuntime.balance = { kind: 'pending' }
    const browser = make(), pending = browser.capture('connection-a', accountId)
    await vi.advanceTimersByTimeAsync(500)
    billingRuntime.balance = { kind: 'balance', accountId, balanceText: 'US$0.00', locale: 'en' }
    await vi.advanceTimersByTimeAsync(300)
    expect((await pending).balanceText).toBe('US$0.00')
    billingRuntime.balance = { kind: 'balance', accountId: 'ABCDEF-123456-ABC124', balanceText: 'US$99.00', locale: 'en' }
    const rejected = expect(browser.capture('connection-a', accountId)).rejects.toThrow('google_billing_account_mismatch')
    await vi.advanceTimersByTimeAsync(26000); await rejected
  })
  it('recognizes the account after login through the browser callback without reloading or associating a key automatically', async () => {
    const root = path.resolve('.tmp/test-artifacts/google-login-20261005/unit'); fs.mkdirSync(root, { recursive: true })
    const directory = fs.mkdtempSync(path.join(root, 'owner-')); directories.push(directory)
    const owner = new GoogleBillingService({ directory, assetsDirectory: path.resolve('public/google-billing'), keys: () => [{ id: 'key-one', name: 'Key one', identity: 'one' }] }); owners.push(owner)
    const id = (await owner.command({ action: 'create_embedded' })).connections[0].id
    billingRuntime.url = 'https://accounts.google.com/signin/challenge/ipp'
    const contents = billingRuntime.windows[0].webContents
    contents.emit('did-stop-loading')
    expect(owner.snapshot().connections[0].connected).toBe(false)
    let resolve!: (page: unknown) => void
    billingRuntime.page = new Promise(done => { resolve = done })
    billingRuntime.url = `https://aistudio.google.com/billing?billing=${accountId}`
    const loads = billingRuntime.load.mock.calls.length
    contents.emit('did-stop-loading'); contents.emit('did-stop-loading')
    expect(owner.snapshot().connections[0].connected).toBe(false)
    resolve({ kind: 'billing', accountId, projectId: 'project-a' })
    await vi.waitFor(() => expect(owner.snapshot().connections[0]).toMatchObject({ id, connected: true }))
    expect(billingRuntime.load).toHaveBeenCalledTimes(loads)
    expect(owner.snapshot().accounts[0].observations[0]).toMatchObject({ currency: 'USD', amount: '11.17' })
    expect(owner.snapshot().keys[0].accountId).toBeUndefined()
  })
  it('does not restore a disconnected connection from a pending automatic account read', async () => {
    const root = path.resolve('.tmp/test-artifacts/google-login-20261005/unit'); fs.mkdirSync(root, { recursive: true })
    const directory = fs.mkdtempSync(path.join(root, 'owner-')); directories.push(directory)
    const owner = new GoogleBillingService({ directory, assetsDirectory: path.resolve('public/google-billing'), keys: () => [] }); owners.push(owner)
    const id = (await owner.command({ action: 'create_embedded' })).connections[0].id
    let resolve!: (page: unknown) => void
    billingRuntime.page = new Promise(done => { resolve = done })
    billingRuntime.windows[0].webContents.emit('did-stop-loading')
    await owner.command({ action: 'disconnect', connectionId: id })
    resolve({ kind: 'billing', accountId })
    await new Promise(done => setTimeout(done, 0))
    expect(owner.snapshot().connections).toMatchObject([{ connected: false, paused: true }])
    expect(owner.snapshot().accounts).toHaveLength(0)
  })
})

describe('shared extension and embedded page collector', () => {
  const collect = new Function('location', 'document', `return (${collectorScript})`) as (location: { origin: string; pathname: string; href: string }, document: Document) => unknown

  afterEach(() => {
    document.body.innerHTML = ''
    vi.restoreAllMocks()
  })

  it('extracts the balance card without sending transactions, card information or the full page', () => {
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockReturnValue([{ width: 100 }] as unknown as DOMRectList)
    document.documentElement.lang = 'zh'
    document.body.innerHTML = `<div class="b3-balance-card-headline">US$11.17</div><div>交易 US$777.00</div><div>private@example.com · card 1234</div><div>Cloud Prepay ${accountId}</div>`
    const payment = collect({ origin: 'https://payments.google.com', pathname: '/embedded', href: 'https://payments.google.com/embedded?secret=not-exported' }, document)
    document.body.innerHTML = `<button>ID：${accountId}</button>`
    const billing = collect({ origin: 'https://aistudio.google.com', pathname: '/billing', href: `https://aistudio.google.com/billing?billing=${accountId}&project=project-a` }, document)
    const result = mergeGoogleBillingFrames([billing, payment])
    expect(result.balanceText).toBe('US$11.17')
    expect(JSON.stringify(result)).not.toMatch(/777|private|card|secret/u)
  })
  it('does not query untrusted lookalike origins or use a missing balance as zero', () => {
    document.body.innerHTML = '<div>US$55.00</div>'
    expect(collect({ origin: 'https://payments.google.com.attacker.example', pathname: '/', href: '' }, document)).toEqual({ kind: 'unrelated' })
    expect(collect({ origin: 'https://payments.google.com', pathname: '/', href: '' }, document)).toEqual({ kind: 'pending' })
  })
})

describe('Google billing account owner', () => {
  const root = path.resolve('.tmp/test-artifacts/google-billing-built-in-20261010/unit')
  const directories: string[] = []
  const services: GoogleBillingService[] = []
  const capture = { accountId, projectId: 'project-a', balanceText: 'US$11.17', locale: 'en' }
  const legacyId = '00000000-0000-4000-8000-000000000001'
  const otherAccountId = 'ABCDEF-123456-ABC124'

  function setup(stored?: unknown) {
    fs.mkdirSync(root, { recursive: true }); const directory = fs.mkdtempSync(path.join(root, 'owner-')); directories.push(directory)
    let keys = [{ id: 'one', name: 'Key one', identity: 'key-one' }, { id: 'two', name: 'Key two', identity: 'key-two' }]
    let now = 1000
    const browser = { open: vi.fn().mockResolvedValue(undefined), capture: vi.fn().mockResolvedValue(capture), status: vi.fn().mockReturnValue({}), close: vi.fn(), signOut: vi.fn().mockResolvedValue(undefined), stop: vi.fn() }
    if (stored) fs.writeFileSync(path.join(directory, 'google-billing.json'), JSON.stringify(stored))
    const options = { directory, assetsDirectory: path.resolve('public/google-billing'), browser, keys: () => keys, now: () => now }
    const service = new GoogleBillingService(options); services.push(service)
    return { service, browser, directory, options, setKeys: (next: typeof keys) => { keys = next }, setNow: (next: number) => { now = next } }
  }
  function legacyDocument() {
    return {
      version: 1, port: 54321,
      connections: [{ id: legacyId, kind: 'extension', name: 'Edge / Chrome', tokenHash: '1'.repeat(64) }],
      observations: [{ accountId, projectId: 'project-a', currency: 'USD', amount: '12.00', observedAt: 900, connectionId: legacyId }],
      bindings: ['one', 'two'].map(keyId => ({ keyId, keyIdentity: `key-${keyId}`, accountId, connectionId: legacyId })),
    }
  }

  afterEach(() => {
    for (const service of services.splice(0)) service.stop()
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  it('pins a key to the bound project independently of later balance reads on the same billing account', async () => {
    const { service, browser, options } = setup()
    const id = (await service.command({ action: 'create_embedded' })).connections[0].id
    await service.command({ action: 'capture', connectionId: id })
    await service.command({ action: 'bind', keyIds: ['one'], connectionId: id, accountId, projectId: 'project-a' })
    browser.capture.mockResolvedValueOnce({ ...capture, projectId: 'project-b' })
    await service.command({ action: 'capture', connectionId: id })
    expect((await service.command({ action: 'bind', keyIds: ['two'], connectionId: id, accountId, projectId: 'project-a' })).error).toBe('google_billing_account_unobserved')
    await service.command({ action: 'bind', keyIds: ['two'], connectionId: id, accountId, projectId: 'project-b' })
    const restored = new GoogleBillingService(options); services.push(restored)
    expect(restored.dashboardBinding('one')?.projectId).toBe('project-a')
    expect(restored.dashboardBinding('two')?.projectId).toBe('project-b')
    await restored.command({ action: 'disconnect', connectionId: id })
    expect(restored.dashboardBinding('one')).toBeUndefined()
  })
  it('counts one account once across built-in connections and multiple bound keys', async () => {
    const { service, browser } = setup()
    const first = (await service.command({ action: 'create_embedded' })).connections[0].id
    await service.command({ action: 'capture', connectionId: first })
    const second = (await service.command({ action: 'create_embedded' })).connections[1].id
    browser.capture.mockResolvedValueOnce({ ...capture, balanceText: 'US$12.00' })
    await service.command({ action: 'capture', connectionId: second })
    await service.command({ action: 'bind', keyIds: ['one', 'two'], accountId, connectionId: first })
    expect(service.snapshot().accounts).toHaveLength(1)
    expect(service.snapshot().accounts[0].observations).toHaveLength(2)
    expect(service.quotaSources()).toHaveLength(1)
    expect(service.quotaSources()[0]).toMatchObject({ credentialIds: ['one', 'two'], seedObservation: { observedAt: 1000, reading: { balances: [{ amount: '12.00' }] } } })
    browser.capture.mockRejectedValueOnce(new Error('google_billing_sign_in_required'))
    expect(await service.quotaSources()[0].query()).toMatchObject({ reading: { balances: [{ amount: '11.17', currency: 'USD' }] }, observedAt: 1000 })
    expect(browser.capture).toHaveBeenLastCalledWith(second, accountId, 'project-a', true)
  })
  it('restores observations without claiming they were refreshed when both connections are offline', async () => {
    const { service, browser, directory, options, setNow } = setup()
    const id = (await service.command({ action: 'create_embedded' })).connections[0].id
    await service.command({ action: 'capture', connectionId: id }); await service.command({ action: 'bind', keyIds: ['one'], accountId, connectionId: id })
    setNow(9000); browser.capture.mockRejectedValue(new Error('google_billing_sign_in_required'))
    const restored = new GoogleBillingService(options); services.push(restored)
    expect(await restored.quotaSources()[0].query()).toMatchObject({ observedAt: 1000, staleReason: 'google_billing_unavailable', reading: { balances: [{ amount: '11.17' }] } })
    expect(fs.existsSync(path.join(directory, 'google-billing.json'))).toBe(true)
  })
  it('does not carry an account association over to a replaced API key', async () => {
    const { service, setKeys } = setup()
    const id = (await service.command({ action: 'create_embedded' })).connections[0].id
    await service.command({ action: 'capture', connectionId: id }); await service.command({ action: 'bind', keyIds: ['one'], accountId, connectionId: id })
    setKeys([{ id: 'one', name: 'Replacement', identity: 'changed' }])
    expect(service.quotaSources()).toHaveLength(0); expect(service.snapshot().keys[0].accountId).toBeUndefined()
  })
  it('keeps one account row while dropping disabled, removed and replaced credential associations', async () => {
    const { service, setKeys } = setup()
    const id = (await service.command({ action: 'create_embedded' })).connections[0].id
    await service.command({ action: 'capture', connectionId: id })
    await service.command({ action: 'bind', keyIds: ['one', 'two'], accountId, connectionId: id })
    const initial = service.quotaSources()[0]
    setKeys([{ id: 'two', name: 'Still enabled', identity: 'key-two' }])
    expect(service.quotaSources()).toHaveLength(1)
    expect(service.quotaSources()[0]).toMatchObject({ id: initial.id, credentialIds: ['two'] })
    setKeys([{ id: 'one', name: 'Replaced', identity: 'new-one' }, { id: 'two', name: 'Still enabled', identity: 'key-two' }])
    expect(service.quotaSources()[0].credentialIds).toEqual(['two'])
    expect(service.hasUnboundKeys()).toBe(true)
  })
  it('publishes fresh page measurements independently of binding ownership and notifies changes', async () => {
    const { service: prior, options, browser, setNow } = setup()
    prior.stop()
    const changed = vi.fn(), service = new GoogleBillingService({ ...options, onChanged: changed }); services.push(service)
    const id = (await service.command({ action: 'create_embedded' })).connections[0].id
    await service.command({ action: 'capture', connectionId: id })
    await service.command({ action: 'bind', keyIds: ['one'], accountId, connectionId: id })
    const identity = service.quotaSources()[0].identity
    changed.mockClear(); setNow(2000)
    browser.capture.mockResolvedValueOnce({ ...capture, balanceText: 'US$9.00' })
    await service.command({ action: 'capture', connectionId: id })
    expect(changed).toHaveBeenCalledOnce()
    expect(service.quotaSources()[0]).toMatchObject({ identity, credentialIds: ['one'], seedObservation: { observedAt: 2000, reading: { balances: [{ amount: '9.00' }] } } })
    changed.mockClear(); browser.capture.mockRejectedValue(new Error('google_billing_sign_in_required'))
    await service.command({ action: 'capture', connectionId: id })
    expect(changed).toHaveBeenCalledOnce()
    expect(service.quotaSources()[0].seedObservation).toMatchObject({ observedAt: 2000, staleReason: 'google_billing_unavailable' })
    await service.command({ action: 'capture', connectionId: id })
    expect(changed).toHaveBeenCalledOnce()
    changed.mockClear()
    await service.command({ action: 'unbind', keyId: 'one' })
    expect(changed).toHaveBeenCalledOnce()
    expect(service.quotaSources()).toEqual([])
  })
  it('feeds a captured account into the unified quota cache and refreshes exactly once on explicit request', async () => {
    const { service, browser, setNow, options } = setup()
    const id = (await service.command({ action: 'create_embedded' })).connections[0].id
    await service.command({ action: 'capture', connectionId: id })
    await service.command({ action: 'bind', keyIds: ['one', 'two'], accountId, connectionId: id })
    const quotas = new ProviderQuotaService(() => service.quotaSources(), options.now)
    expect((await quotas.read({ provider: 'google' })).channels).toMatchObject([{ credentialIds: ['one', 'two'], reading: { balances: [{ amount: '11.17' }] } }])
    expect(browser.capture).toHaveBeenCalledOnce()
    setNow(2000); browser.capture.mockResolvedValueOnce({ ...capture, balanceText: 'US$10.00' })
    await service.command({ action: 'capture', connectionId: id })
    expect(quotas.peek('google').channels[0]).toMatchObject({ observedAt: 2000, reading: { balances: [{ amount: '10.00' }] } })
    expect((await quotas.read({ provider: 'google' })).channels[0].reading?.balances[0].amount).toBe('10.00')
    expect(browser.capture).toHaveBeenCalledTimes(2)
    browser.capture.mockImplementationOnce(async () => { setNow(3000); return { ...capture, balanceText: 'US$9.00' } })
    expect((await quotas.read({ provider: 'google', force: true })).channels[0]).toMatchObject({ observedAt: 3000, reading: { balances: [{ amount: '9.00' }] } })
    expect(browser.capture).toHaveBeenCalledTimes(3)
  })
  it('reports a blocked navigation origin without changing the saved account or key associations', async () => {
    const { service, browser } = setup()
    const id = (await service.command({ action: 'create_embedded' })).connections[0].id
    await service.command({ action: 'capture', connectionId: id })
    await service.command({ action: 'bind', keyIds: ['one'], accountId, connectionId: id })
    browser.status.mockReturnValue({ error: 'google_billing_navigation_blocked', diagnostic: 'blocked_origin=https://accounts.example.test' })
    expect(service.snapshot().connections[0]).toMatchObject({ connected: false, error: 'google_billing_navigation_blocked', diagnostic: 'blocked_origin=https://accounts.example.test' })
    expect(service.snapshot().keys[0].accountId).toBe(accountId)
    expect(service.snapshot().accounts[0].observations[0].amount).toBe('11.17')
  })
  it('rejects a late observation after its connection has been revoked', async () => {
    const { service, browser } = setup()
    const id = (await service.command({ action: 'create_embedded' })).connections[0].id
    let resolve!: (value: typeof capture) => void
    browser.capture.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    const pending = service.command({ action: 'capture', connectionId: id })
    await service.command({ action: 'disconnect', connectionId: id }); resolve(capture)
    expect((await pending).error).toBe('google_billing_connection_missing')
    expect(service.snapshot().accounts).toHaveLength(0)
  })
  it('preserves unknown future records and rejects overwriting an externally changed file', async () => {
    const { service, directory, options } = setup(), file = path.join(directory, 'google-billing.json')
    const future = '{"version":3,"future":"preserve"}'
    fs.writeFileSync(file, future)
    expect((await service.command({ action: 'create_embedded' })).error).toBe('google_billing_store_changed')
    const restored = new GoogleBillingService(options); services.push(restored)
    expect((await restored.command({ action: 'create_embedded' })).error).toBe('google_billing_store_version_unsupported')
    expect(fs.readFileSync(file, 'utf8')).toBe(future)
  })
  it('retains legacy balances, timestamps and key associations without opening any browser or rewriting old data', async () => {
    const prior = legacyDocument(), { service, browser, directory } = setup(prior)
    const before = fs.readFileSync(path.join(directory, 'google-billing.json'), 'utf8')
    expect(service.snapshot().connections[0]).toMatchObject({ kind: 'extension', connected: false, reconnectRequired: true })
    expect(service.snapshot().keys.map(key => key.accountId)).toEqual([accountId, accountId])
    expect(await service.quotaSources()[0].query()).toMatchObject({ observedAt: 900, staleReason: 'google_billing_reconnect_required', reading: { balances: [{ amount: '12.00' }] } })
    expect(browser.open).not.toHaveBeenCalled(); expect(browser.capture).not.toHaveBeenCalled()
    expect(fs.readFileSync(path.join(directory, 'google-billing.json'), 'utf8')).toBe(before)
  })
  it('recovers a legacy connection only after the built-in browser verifies the same account', async () => {
    const { service, browser, directory, setNow } = setup(legacyDocument())
    expect((await service.command({ action: 'reconnect', connectionId: legacyId })).connections[0].reconnectRequired).toBe(true)
    expect(browser.open).toHaveBeenCalledWith(legacyId, true, accountId, 'project-a')
    setNow(2000)
    const state = await service.command({ action: 'capture', connectionId: legacyId, accountId })
    expect(state.error).toBeUndefined()
    expect(state.connections[0]).toMatchObject({ id: legacyId, kind: 'embedded', connected: true, reconnectRequired: false })
    expect(state.keys.map(key => key.accountId)).toEqual([accountId, accountId])
    expect(service.quotaSources()).toHaveLength(1)
    expect(service.quotaSources()[0].seedObservation).toMatchObject({ observedAt: 2000, reading: { balances: [{ amount: '11.17' }] } })
    expect(service.quotaSources()[0].seedObservation).not.toHaveProperty('staleReason')
    const stored = JSON.parse(fs.readFileSync(path.join(directory, 'google-billing.json'), 'utf8'))
    expect(stored.version).toBe(3); expect(stored.bindings).toEqual(legacyDocument().bindings)
  })
  it('does not migrate a legacy account when the built-in window reports a different account', async () => {
    const { service, browser, directory } = setup(legacyDocument())
    const before = fs.readFileSync(path.join(directory, 'google-billing.json'), 'utf8')
    await service.command({ action: 'reconnect', connectionId: legacyId })
    browser.capture.mockResolvedValueOnce({ ...capture, accountId: otherAccountId })
    expect((await service.command({ action: 'capture', connectionId: legacyId })).error).toBe('google_billing_account_mismatch')
    expect(service.snapshot().connections[0]).toMatchObject({ kind: 'extension', connected: false, reconnectRequired: true })
    expect(service.snapshot().accounts[0].observations[0]).toMatchObject({ observedAt: 900, amount: '12.00' })
    expect(fs.readFileSync(path.join(directory, 'google-billing.json'), 'utf8')).toBe(before)
  })
  it('recovers existing key ownership when a new built-in connection verifies the retained account', async () => {
    const { service } = setup(legacyDocument())
    const id = (await service.command({ action: 'create_embedded' })).connections[1].id
    await service.command({ action: 'capture', connectionId: id })
    expect(service.snapshot().keys.map(key => key.preferredConnectionId)).toEqual([id, id])
    expect(service.snapshot().accounts).toHaveLength(1)
    expect(service.snapshot().accounts[0].observations).toHaveLength(2)
    expect(service.quotaSources()).toHaveLength(1)
    expect(service.quotaSources()[0].credentialIds).toEqual(['one', 'two'])
  })
  it('does not attach retained keys to a different newly logged-in account', async () => {
    const { service, browser } = setup(legacyDocument())
    const id = (await service.command({ action: 'create_embedded' })).connections[1].id
    browser.capture.mockResolvedValueOnce({ ...capture, accountId: otherAccountId })
    await service.command({ action: 'capture', connectionId: id })
    expect(service.snapshot().keys.map(key => key.preferredConnectionId)).toEqual([legacyId, legacyId])
    expect(service.quotaSources()[0].seedObservation).toMatchObject({ staleReason: 'google_billing_reconnect_required', reading: { balances: [{ amount: '12.00' }] } })
  })
  it('pauses reads without signing out or deleting balances and preserves the pause across restart', async () => {
    const { service, browser, options } = setup()
    const id = (await service.command({ action: 'create_embedded' })).connections[0].id
    await service.command({ action: 'capture', connectionId: id })
    await service.command({ action: 'bind', accountId, connectionId: id, keyIds: ['one'] })
    await service.command({ action: 'disconnect', connectionId: id })
    expect(browser.signOut).not.toHaveBeenCalled()
    browser.capture.mockClear()
    const restored = new GoogleBillingService(options); services.push(restored)
    expect(restored.snapshot().connections[0]).toMatchObject({ paused: true, connected: false })
    expect(await restored.quotaSources()[0].query()).toMatchObject({ staleReason: 'google_billing_paused', observedAt: 1000, reading: { balances: [{ amount: '11.17' }] } })
    expect(browser.capture).not.toHaveBeenCalled()
    const state = await restored.command({ action: 'sign_out', connectionId: id })
    expect(browser.signOut).toHaveBeenCalledWith(id)
    expect(state.accounts[0].observations[0].amount).toBe('11.17'); expect(state.keys[0].accountId).toBe(accountId)
  })
  it('rejects late results after disconnection and reopening without poisoning the new connection', async () => {
    const { service, browser, setNow } = setup()
    const id = (await service.command({ action: 'create_embedded' })).connections[0].id
    let resolve!: (value: typeof capture) => void
    browser.capture.mockImplementationOnce(() => new Promise(done => { resolve = done }))
    const pending = service.command({ action: 'capture', connectionId: id })
    await service.command({ action: 'disconnect', connectionId: id })
    expect((await service.command({ action: 'open_embedded', connectionId: id })).error).toBeUndefined()
    setNow(2000); browser.capture.mockResolvedValueOnce({ ...capture, balanceText: 'US$9.00' })
    await service.command({ action: 'capture', connectionId: id })
    resolve(capture)
    expect((await pending).error).toBe('google_billing_connection_missing')
    expect(service.snapshot().connections[0]).toMatchObject({ connected: true, error: undefined })
    expect(service.snapshot().accounts[0].observations[0]).toMatchObject({ observedAt: 2000, amount: '9.00' })
  })
  it('persists and reloads domain-scoped GCP projectIds without corrupting the billing store', async () => {
    const domainProject = 'example.com:my-billing-proj'
    const { service, browser, options } = setup()
    browser.capture.mockResolvedValueOnce({ ...capture, projectId: domainProject })
    const id = (await service.command({ action: 'create_embedded' })).connections[0].id
    await service.command({ action: 'capture', connectionId: id })
    const bound = await service.command({ action: 'bind', accountId, connectionId: id, keyIds: ['one'], projectId: domainProject })
    expect(bound.error).toBeUndefined()
    const restored = new GoogleBillingService(options)
    services.push(restored)
    expect(restored.snapshot().error).toBeUndefined()
    expect(restored.dashboardBinding('one')?.projectId).toBe(domainProject)
  })
})

describe('Google provider local and Vertex throughput rates', () => {
  afterEach(() => vi.useRealTimers())

  it('tracks the actual credential selected by the pool for the next request within a turn', () => {
    vi.useFakeTimers()
    const id = 'rerouted', model = 'gemini-3.8-flash', tracker = { track: vi.fn(), read: vi.fn() }
    const detach = installDashboardRateTracker(tracker, 'google-vertex')
    const endpoint = (project: string) => 'https://aiplatform.googleapis.com/v1/projects/' + project + '/locations/global/endpoints/openapi'
    try {
      trackChatRateRoute(id, { provider: 'google-vertex', baseUrl: endpoint('first-project'), apiKeyEntryId: 'first', model })
      beginGoogleRateRequest({ sessionId: id, provider: 'google-vertex', baseUrl: endpoint('second-project'), credentialId: 'second', model })
      expect(tracker.track).toHaveBeenCalledTimes(2)
      expect(tracker.track).toHaveBeenLastCalledWith(id, expect.objectContaining({ credentialId: 'second', model }))
      expect(tracker.track.mock.calls[0][1].endpointFingerprint).not.toBe(tracker.track.mock.calls[1][1].endpointFingerprint)
    } finally { clearSessionRateLimits(id); detach(); vi.runAllTimers() }
  })

  it('counts individual local requests across sessions and expires each at its own start plus 60 seconds', () => {
    vi.useFakeTimers()
    const changed = vi.fn(), rates = new GoogleLocalRates(changed)
    const a = { provider: 'google', model: 'gemini-3.8-flash', sessionId: 'a', credentialId: 'key-a' }
    const first = rates.begin(a, 'project-one')!
    first(4); first(4); first(7)
    vi.advanceTimersByTime(40_000)
    const b = { ...a, sessionId: 'b', credentialId: 'key-b' }
    const second = rates.begin(b, 'project-one')!
    expect(rates.read('b')).toMatchObject({ requests: 2, inputTokens: 7, incomplete: true })
    second(3)
    rates.begin({ ...a, sessionId: 'c' }, 'unrelated')!(19)
    expect(rates.read('a')).toMatchObject({ requests: 2, inputTokens: 10, incomplete: false })
    expect(rates.read('c')).toMatchObject({ requests: 1, inputTokens: 19 })
    changed.mockClear()
    vi.advanceTimersByTime(20_000)
    first(200)
    expect(changed).toHaveBeenCalledWith('b')
    expect(rates.read('a')).toMatchObject({ requests: 1, inputTokens: 3 })
    vi.advanceTimersByTime(40_000)
    expect(rates.read('a')).toMatchObject({ requests: 0, inputTokens: 0 })
    rates.detach('a')
    expect(rates.read('a')).toBeUndefined()
  })

  it('retains AI Studio rounding, reported zero and unavailable fields without manufacturing a peak time', () => {
    expect(studioRateReading('5 / 3M')).toEqual({ usage: 5, limit: undefined, display: '5 / 3M' })
    expect(studioRateReading('0 / 2,000')).toEqual({ usage: 0, limit: 2000, display: '0 / 2,000' })
    expect(studioRateReading('1.5K / Unlimited')).toEqual({ usage: undefined, limit: undefined, display: '1.5K / Unlimited' })
    expect(studioRateReading('—')).toBeUndefined()
    expect(studioRateReading('5 / project name')).toBeUndefined()
  })

  it('requests aligned project-only Vertex throughput and keeps the most recent official sample per metric across pages', async () => {
    const series = (time: string, count: string) => ({
      resource: { labels: { model_user_id: 'gemini-3.8-flash' } },
      points: [{ interval: { endTime: time }, value: { int64Value: count } }],
    })
    const request = vi.fn(async (input: URL | RequestInfo) => {
      const url = new URL(String(input)), filter = url.searchParams.get('filter')!
      expect(url.origin).toBe('https://monitoring.googleapis.com')
      expect(filter).toContain('project = "project-one"')
      expect(url.searchParams.get('aggregation.alignmentPeriod')).toBe('60s')
      if (filter.includes('model_invocation_count')) return Response.json({ timeSeries: [series('2026-11-27T03:01:00Z', '1')] })
      expect(filter).toContain('metric.labels.type = "input"')
      return url.searchParams.has('pageToken')
        ? Response.json({ timeSeries: [series('2026-11-27T03:00:00Z', '9')] })
        : Response.json({ timeSeries: [series('2026-11-27T03:02:00Z', '0')], nextPageToken: 'next' })
    })
    const result = await readVertexTimeSeries('project-one', {}, new AbortController().signal, request)
    expect(result.models.get('gemini-3.8-flash')).toEqual({
      tpm: { usage: 0, observedAt: Date.parse('2026-11-27T03:02:00Z') },
      rpm: { usage: 1, observedAt: Date.parse('2026-11-27T03:01:00Z') },
    })
    expect(request).toHaveBeenCalledTimes(3)
  })

  it('separates monitoring IAM refusal from inference and respects monitoring cooldowns', async () => {
    const read = (status: number) => readVertexTimeSeries('project-one', {}, new AbortController().signal, async () => new Response(null, { status, headers: { 'Retry-After': '120' } }))
    await expect(read(403)).rejects.toMatchObject({ status: 'authorization_required' })
    await expect(read(429)).rejects.toMatchObject({ status: 'rate_limited', retryAfterMs: 120000 })
  })
})

describe('Google AI Studio dashboard rate browser', () => {
  const binding = { organizationId: 'billing', connectionId: 'login', projectId: 'verified-project' }
  const rpc = 'https://alkalimakersuite-pa.clients6.google.com/$rpc/google.internal.alkali.applications.makersuite.v1.MakerSuiteService/'
  let debug: EventEmitter
  function message(method: string, data: object) { debug.emit('message', {}, method, { frameId: 'main', loaderId: 'page', ...data }) }
  function request(id: string, method: string) { message('Network.requestWillBeSent', { requestId: id, request: { method: 'POST', url: rpc + method } }) }

  beforeEach(() => {
    vi.resetAllMocks()
    studioFixture.active = true
    debug = Object.assign(new EventEmitter(), { attach: vi.fn(), sendCommand: async () => ({}) })
    const webContents = Object.assign(new EventEmitter(), {
      debugger: debug, mainFrame: { executeJavaScript: studioFixture.page },
      setWebRTCIPHandlingPolicy: vi.fn(), setWindowOpenHandler: vi.fn(), session: { setPermissionRequestHandler: vi.fn() },
    })
    const window = Object.assign(new EventEmitter(), {
      webContents, isDestroyed: () => false,
      destroy: () => { studioFixture.close(); window.emit('closed') },
      loadURL: async (url: string) => {
        if (url === 'about:blank') return
        message('Page.frameNavigated', { frame: { id: 'main', loaderId: 'page' } })
        await studioFixture.visit(url)
      },
    })
    studioFixture.create.mockReturnValue(window)
  })
  afterEach(() => { studioFixture.active = false })

  it('waits for outstanding chart RPCs before reading peak usage, with site units and no invented timestamp', async () => {
    studioFixture.page.mockResolvedValue([{ model: 'gemini-3.8-flash', rpm: '2 / 2K', tpm: '10 / 3M', rpd: '3 / 100K' }])
    studioFixture.visit.mockImplementation((raw: string) => {
      expect(new URL(raw).searchParams.get('project')).toBe('verified-project')
      request('limit', 'ListModelRateLimits'); request('requests', 'FetchMetricTimeSeries'); request('tokens', 'FetchMetricTimeSeries')
      for (const id of ['limit', 'requests']) message('Network.loadingFinished', { requestId: id })
      message('Page.lifecycleEvent', { name: 'networkAlmostIdle' })
      expect(studioFixture.page).not.toHaveBeenCalled()
      message('Network.loadingFinished', { requestId: 'tokens' })
      message('Page.lifecycleEvent', { name: 'networkIdle' })
    })
    const result = await readGoogleStudioDashboardRates(binding, new AbortController().signal)
    expect(result.models.get('gemini-3.8-flash')).toMatchObject({ tpm: { display: '10 / 3M' }, rpm: { usage: 2 }, rpd: { usage: 3 } })
    expect(result.models.get('gemini-3.8-flash')?.tpm?.observedAt).toBeUndefined()
    expect(studioFixture.create).toHaveBeenCalledWith(expect.objectContaining({ webPreferences: expect.objectContaining({ partition: 'persist:hbs-google-billing-login', sandbox: true }) }))
    expect(studioFixture.close).toHaveBeenCalledOnce()
  })

  it('preserves explicit server cooldowns when the official chart request is rate limited', async () => {
    studioFixture.visit.mockImplementation(() => {
      request('tokens', 'FetchMetricTimeSeries')
      message('Network.responseReceived', { requestId: 'tokens', response: { status: 429, headers: { 'Retry-After': '1200' } } })
    })
    await expect(readGoogleStudioDashboardRates(binding, new AbortController().signal)).rejects.toMatchObject({ status: 'rate_limited', retryAfterMs: 1200000 })
    expect(studioFixture.page).not.toHaveBeenCalled()
  })
})
