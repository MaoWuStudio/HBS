// @vitest-environment jsdom
// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ApiProviderConfig } from '../../config/provider-api-key-config'
import { ownerOnlySecretStoreTestHooks, readOwnerOnlySecretStoreDocument, updateOwnerOnlySecretStoreDocument } from '../../persistence/owner-only-secret-store'
import { parseOpenAIBillingRequest } from '@shared/providers/openaiBilling'
import { parseOpenAIWebBalanceObservation, parseOpenAIWebBalanceRequest } from '@shared/providers/openaiBillingWeb'

interface FakeWebWindow {
  emit: (name: string, ...args: unknown[]) => boolean
  show: ReturnType<typeof vi.fn>; hide: ReturnType<typeof vi.fn>
  isDestroyed: () => boolean
  webContents: {
    emit: (name: string, ...args: unknown[]) => boolean
    setWebRTCIPHandlingPolicy: ReturnType<typeof vi.fn>
    setWindowOpenHandler: ReturnType<typeof vi.fn>
    mainFrame: { executeJavaScript: ReturnType<typeof vi.fn> }
  }
}

const billingRuntime = vi.hoisted(() => ({
  config: { providers: {} as Record<string, ApiProviderConfig> },
  fetch: vi.fn<typeof fetch>(),
  copy: vi.fn(),
}))

const webRuntime = vi.hoisted(() => ({
  windows: [] as FakeWebWindow[],
  options: [] as Record<string, unknown>[],
  keys: [{ id: 'chat', identity: 'identity-one' }],
  project: 'proj_one',
  organization: 'org-one',
  redirect: '',
  amount: '198.96',
  capture: vi.fn(),
  load: vi.fn(),
  clearStorage: vi.fn(),
  clearAuth: vi.fn(),
  permissions: vi.fn(),
  completed: vi.fn(),
  networkError: vi.fn(),
}))

const rateBrowserFixture = vi.hoisted(() => ({
  active: false,
  create: vi.fn(),
  load: vi.fn(),
  body: vi.fn(),
  command: vi.fn(),
  pageState: vi.fn(),
  destroy: vi.fn(),
  permission: vi.fn(),
}))

vi.mock('electron', async () => {
  const { EventEmitter: EE } = await import('node:events')
  const { createElectronMock } = await import('../../../test-support/electron-mock')
  class Window extends EE {
    url = ''; destroyed = false; visible = false
    show = vi.fn(() => { this.visible = true }); focus = vi.fn(); hide = vi.fn(() => { this.visible = false }); setTitle = vi.fn()
    isVisible() { return this.visible }
    webContents = Object.assign(new EE(), {
      getURL: () => this.url, setWebRTCIPHandlingPolicy: vi.fn(), setWindowOpenHandler: vi.fn(),
      mainFrame: { executeJavaScript: vi.fn(async (): Promise<unknown> => webRuntime.capture(this.url, webRuntime.windows.indexOf(this))) },
    })
    constructor(options: Record<string, unknown>) {
      super()
      if (rateBrowserFixture.active) return rateBrowserFixture.create(options) as unknown as this
      webRuntime.options.push(options); webRuntime.windows.push(this)
    }
    async loadURL(url: string) {
      webRuntime.load(url); this.url = webRuntime.redirect || url
      this.webContents.emit('did-start-navigation', {}, this.url, false, true)
      this.webContents.emit('did-stop-loading')
    }
    isDestroyed() { return this.destroyed }
    destroy() { this.destroyed = true; this.emit('closed') }
  }
  return createElectronMock({
    net: { fetch: billingRuntime.fetch },
    clipboard: { writeText: billingRuntime.copy },
    BrowserWindow: Window,
    session: {
      fromPartition: () => ({
        setPermissionRequestHandler: (...args: unknown[]) => rateBrowserFixture.active ? rateBrowserFixture.permission(...args) : webRuntime.permissions(...args),
        clearStorageData: webRuntime.clearStorage,
        clearAuthCache: webRuntime.clearAuth,
        webRequest: { onCompleted: webRuntime.completed, onErrorOccurred: webRuntime.networkError },
      }),
    },
  }).electronMock
})
vi.mock('../../config/config-store', () => ({
  loadConfig: () => billingRuntime.config,
  getProviderApiKeyEntries: (config?: ApiProviderConfig) => config?.apiKeys ?? [],
}))
vi.mock('./claude-subscription-usage', () => ({ readClaudeQuotaCredentials: () => null }))

import { readOpenAICosts } from './openai-billing-adapter'
import { OpenAIBillingService } from './openai-billing-service'
import { collectOpenAIBillingPage } from './openai-billing-web-collector'
import { OpenAIBillingWebService } from './openai-billing-web-service'
import { parseDashboardModelRates, readOpenAIDashboardRates } from './openai-dashboard-rate-browser'
import { DashboardRateError, type DashboardBinding } from './dashboard-rate-types'
import { ProviderDashboardRateCache } from './provider-dashboard-rate-cache'
import { ProviderDashboardRateService } from './provider-dashboard-rate-service'
import { ProviderQuotaService } from './provider-quota-service'
import { clearSessionRateLimits, installDashboardRateTracker, readSessionRateLimits, trackChatRateRoute } from './provider-rate-observations'

describe('official OpenAI costs adapter', () => {
  const now = Date.UTC(2026, 10, 9, 3, 12, 34), start = Date.UTC(2026, 10, 1) / 1000
  const result = (value: number, currency = 'usd') => ({ object: 'organization.costs.result', amount: { value, currency } })
  const bucket = (day: number, results: unknown[]) => ({ object: 'bucket', start_time: start + day * 86400, end_time: start + (day + 1) * 86400, results })
  const page = (data: unknown[], next_page: string | null = null) => ({ object: 'page', data, has_more: next_page !== null, next_page })
  const response = (payload: unknown) => new Response(JSON.stringify(payload))

  it('separates full list totals from actual input and cache charges across pages', async () => {
    const line = (token_type: string, value: number, price: number) =>
      ({ ...result(value), token_type, list_amount: { value: price, currency: 'usd' } })
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(page([bucket(0, [line('input', 0.1, 0.2), { ...result(2, 'eur'), list_amount: null }])], 'next')))
      .mockResolvedValueOnce(response(page([bucket(1, [line('input_cache_write_30m', 0.2, 0.3),
        line('input_cache_write_12h', 0.3, 0.4), { ...result(1, 'eur'), list_amount: { currency: 'eur', value: 2 } }])])))
    expect((await readOpenAICosts(transport, { adminKey: 'test' }, now)).costs?.amounts).toEqual([
      { currency: 'EUR', amount: '3' }, { currency: 'USD', amount: '0.6', listAmount: '0.9' },
    ])
  })

  it('reads all pages for the selected scope and adds decimals without converting costs into balances', async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(page([bucket(0, [result(0.1), result(1e-8, 'eur')])], 'next / cursor')))
      .mockResolvedValueOnce(response(page([bucket(1, [result(0.2), result(-0.02), result(0, 'eur')])])))
    const reading = await readOpenAICosts(transport, { adminKey: 'private-admin-fixture', projectId: 'proj_123', apiKeyId: 'key_456' }, now)
    expect(reading).toEqual({
      balances: [], windows: [], costs: {
        startTime: start * 1000, endTime: now, scope: 'api_key', projectId: 'proj_123', apiKeyId: 'key_456',
        amounts: [{ currency: 'EUR', amount: '0.00000001' }, { currency: 'USD', amount: '0.28' }],
      },
    })
    const first = new URL(String(transport.mock.calls[0][0])), second = new URL(String(transport.mock.calls[1][0]))
    expect(first.origin + first.pathname).toBe('https://api.openai.com/v1/organization/costs')
    expect(Object.fromEntries(first.searchParams)).toMatchObject({ start_time: String(start), end_time: String(now / 1000), bucket_width: '1d', project_ids: 'proj_123', api_key_ids: 'key_456' })
    expect(second.searchParams.get('page')).toBe('next / cursor')
    expect(transport.mock.calls[0][1]).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer private-admin-fixture' } })
    expect(JSON.stringify(reading)).not.toContain('private-admin-fixture')
  })
  it.each([{ scope: 'organization' }, { projectId: 'proj_1', scope: 'project' }])('reports a successfully queried empty $scope without inventing a credit balance', async ({ scope, ...settings }) => {
    const reading = await readOpenAICosts(vi.fn(async () => response(page([]))), { adminKey: 'admin', ...settings }, now)
    expect(reading.costs).toMatchObject({ scope, amounts: [] })
    expect(reading.balances).toEqual([])
  })
  it('starts a new UTC month without querying an empty time range', async () => {
    const transport = vi.fn<typeof fetch>()
    expect((await readOpenAICosts(transport, { adminKey: 'admin' }, start * 1000)).costs).toMatchObject({ startTime: start * 1000, endTime: start * 1000, amounts: [] })
    expect(transport).not.toHaveBeenCalled()
  })
  it.each([401, 403])('reports billing authorization errors separately from the chat key (%s)', async status => {
    const transport = vi.fn(async () => new Response('private-key-and-upstream-body', { status }))
    await expect(readOpenAICosts(transport, { adminKey: 'admin' }, now)).rejects.toMatchObject({ reason: 'openai_billing_authorization', status: 'authorization_required', message: 'openai_billing_authorization' })
  })
  it('preserves the server rate limit and cancels pending reads through the owner signal', async () => {
    await expect(readOpenAICosts(vi.fn(async () => new Response('', { status: 429, headers: { 'retry-after': '120' } })), { adminKey: 'admin' }, now)).rejects.toMatchObject({ reason: 'rate_limited', retryAfterMs: 120000 })
    const controller = new AbortController()
    const transport = vi.fn<typeof fetch>(async (_url, options) => { expect(options?.signal).toBe(controller.signal); controller.abort(); throw new Error('private') })
    await expect(readOpenAICosts(transport, { adminKey: 'admin' }, now, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })
  it.each([
    {}, page([bucket(0, [{ object: 'organization.costs.result' }])]), page([bucket(0, [result(1, '')])]),
    page([bucket(0, [{ ...result(1), amount: { value: null, currency: 'usd' } }])]),
    page([bucket(-1, [result(100)])]), page([bucket(0, [result(1)]), bucket(0, [result(1)])]),
    { ...page([]), has_more: true, next_page: null },
  ])('rejects unreported or malformed costs instead of showing zero', async payload => {
    await expect(readOpenAICosts(vi.fn(async () => response(payload)), { adminKey: 'admin' }, now)).rejects.toMatchObject({ reason: 'invalid_response' })
  })
  it('does not publish a partial total if a later page fails or repeats a cursor', async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValueOnce(response(page([bucket(0, [result(1)])], 'repeat'))).mockResolvedValueOnce(response(page([], 'repeat')))
    await expect(readOpenAICosts(transport, { adminKey: 'admin' }, now)).rejects.toMatchObject({ reason: 'invalid_response' })
    const failed = vi.fn<typeof fetch>().mockResolvedValueOnce(response(page([bucket(0, [result(99)])], 'second'))).mockResolvedValueOnce(new Response('', { status: 500 }))
    await expect(readOpenAICosts(failed, { adminKey: 'admin' }, now)).rejects.toMatchObject({ reason: 'upstream' })
  })
})

describe('OpenAI billing credential owner and quota integration', () => {
  let directory: string, service: OpenAIBillingService, config: ApiProviderConfig, now: number
  const owners: ProviderQuotaService[] = []
  const quota = () => { const owner = new ProviderQuotaService(undefined, () => now, undefined, undefined, service); owners.push(owner); return owner }
  const settings = () => service.command({ action: 'read', keyId: 'chat' }, config)
  const connect = (extra = {}) => service.command({ action: 'save', keyId: 'chat', revision: settings().revision, adminKey: 'private-admin-fixture', ...extra }, config)
  const costsResponse = (url: string | URL | Request, amount = 0.3) => {
    const start = Number(new URL(String(url)).searchParams.get('start_time'))
    return new Response(JSON.stringify({ object: 'page', data: [{ object: 'bucket', start_time: start, end_time: start + 86400, results: [{ object: 'organization.costs.result', amount: { currency: 'usd', value: amount } }] }], has_more: false, next_page: null }))
  }

  beforeEach(() => {
    const root = path.join(process.cwd(), '.tmp', 'test-artifacts', 'openai-billing-20261109')
    fs.mkdirSync(root, { recursive: true }); directory = fs.mkdtempSync(path.join(root, 'store-'))
    ownerOnlySecretStoreTestHooks.setSecretStorePath(path.join(directory, 'auth.json')); ownerOnlySecretStoreTestHooks.setWindowsAclHardener(() => {})
    config = { apiKeys: [{ id: 'chat', name: 'Chat key', apiKey: 'private-chat-fixture', enabled: true }] }
    billingRuntime.config.providers = { openai: config }; billingRuntime.fetch.mockReset().mockImplementation(async url => costsResponse(url))
    billingRuntime.copy.mockReset()
    now = Date.UTC(2026, 10, 9, 3, 12, 34); service = new OpenAIBillingService()
  })
  afterEach(() => {
    owners.splice(0).forEach(owner => owner.stop())
    ownerOnlySecretStoreTestHooks.setSecretStorePath(); ownerOnlySecretStoreTestHooks.setWindowsAclHardener()
    fs.rmSync(directory, { recursive: true, force: true })
  })

  it('stores the admin credential separately, projects metadata only, and preserves it during scope edits', async () => {
    updateOwnerOnlySecretStoreDocument(owner => ({ ...owner, sentinel: { keep: 'unchanged' } }))
    expect(settings().configured).toBe(false)
    const saved = connect({ projectId: 'proj_one', apiKeyId: 'key_one' })
    expect(saved).toMatchObject({ configured: true, projectId: 'proj_one', apiKeyId: 'key_one', bindingChanged: false })
    expect(JSON.stringify(saved)).not.toContain('private-')
    const edited = service.command({ action: 'save', keyId: 'chat', revision: saved.revision, projectId: 'proj_two' }, config)
    expect(edited).toMatchObject({ projectId: 'proj_two', apiKeyId: undefined })
    const snapshot = await quota().read()
    expect(snapshot.channels[0]).toMatchObject({ status: 'ready', source: 'openai_costs', reading: { balances: [], costs: { scope: 'project', projectId: 'proj_two', amounts: [{ currency: 'USD', amount: '0.3' }] } } })
    expect(JSON.stringify(snapshot)).not.toContain('private-')
    expect(billingRuntime.fetch.mock.calls[0][1]?.headers).toEqual({ Authorization: 'Bearer private-admin-fixture' })
    expect(config.apiKeys?.[0].apiKey).toBe('private-chat-fixture')
    expect(readOwnerOnlySecretStoreDocument().sentinel).toEqual({ keep: 'unchanged' })
    expect(new OpenAIBillingService().command({ action: 'read', keyId: 'chat' }, config)).toEqual(edited)
  })
  it('does not send the chat key to a billing API before separate access is configured', async () => {
    const snapshot = await quota().read()
    expect(snapshot.channels[0]).toMatchObject({ status: 'connection_required', reason: 'openai_billing_not_connected', billingUrl: expect.stringContaining('platform.openai.com') })
    expect(billingRuntime.fetch).not.toHaveBeenCalled()
  })
  it('rejects stale settings revisions and invalidates a binding when the chat key is replaced', async () => {
    const old = connect()
    service.command({ action: 'save', keyId: 'chat', revision: old.revision, projectId: 'proj_updated' }, config)
    expect(() => service.command({ action: 'remove', keyId: 'chat', revision: old.revision }, config)).toThrow('openai_billing_settings_changed')
    const current = settings()
    config.apiKeys![0].apiKey = 'replacement-chat-fixture'
    expect(() => service.command({ action: 'save', keyId: 'chat', revision: current.revision }, config)).toThrow('openai_billing_settings_changed')
    expect(settings()).toMatchObject({ configured: true, bindingChanged: true, projectId: 'proj_updated' })
    expect((await quota().read()).channels[0]).toMatchObject({ status: 'connection_required', reason: 'openai_billing_binding_changed' })
    expect(billingRuntime.fetch).not.toHaveBeenCalled()
    const rebound = settings()
    service.command({ action: 'save', keyId: 'chat', revision: rebound.revision, projectId: rebound.projectId }, config)
    expect((await quota().read()).channels[0].status).toBe('ready')
  })
  it('removes only the selected billing authorization and invalidates cached costs', async () => {
    connect()
    const owner = quota(); await owner.read()
    updateOwnerOnlySecretStoreDocument(owner => ({ ...owner, openaiBilling: { ...(owner.openaiBilling as object), credentials: { ...(owner.openaiBilling as { credentials: object }).credentials, damaged: { future: 'preserve-me' } } } }))
    expect(service.command({ action: 'remove', keyId: 'chat', revision: settings().revision }, config).configured).toBe(false)
    expect(owner.peek('openai').channels).toEqual([])
    expect((await owner.read()).channels[0].reason).toBe('openai_billing_not_connected')
    expect((readOwnerOnlySecretStoreDocument().openaiBilling as { credentials: object }).credentials).toEqual({ damaged: { future: 'preserve-me' } })
    expect(config.apiKeys?.[0].apiKey).toBe('private-chat-fixture')
  })
  it.each(['https://gateway.example/v1', 'https://api.openai.com/proxy/v1', 'https://api.openai.com.evil.example/v1', 'http://api.openai.com/v1'])('keeps administrative credentials away from a custom endpoint: %s', async baseUrl => {
    connect(); config.baseUrl = baseUrl
    expect((await quota().read()).channels[0]).toMatchObject({ status: 'not_integrated', reason: 'unsupported_endpoint' })
    expect(() => connect()).toThrow('openai_billing_endpoint_unsupported')
    expect(billingRuntime.fetch).not.toHaveBeenCalled()
  })
  it('isolates an unreadable billing record while keeping healthy credentials and retained data', async () => {
    connect()
    config.apiKeys!.push({ ...config.apiKeys![0], id: 'damaged', name: 'Damaged' })
    updateOwnerOnlySecretStoreDocument(owner => ({ ...owner, openaiBilling: { version: 1, credentials: { ...(owner.openaiBilling as { credentials: object }).credentials, damaged: { unknown: 'retain-this' } } } }))
    const snapshot = await quota().read()
    expect(snapshot.channels.map(channel => channel.status)).toEqual(['ready', 'unavailable'])
    expect(snapshot.channels[1].reason).toBe('credential_store_unavailable')
    expect(() => service.command({ action: 'read', keyId: 'damaged' }, config)).toThrow('openai_billing_store_unavailable')
    connect({ projectId: 'proj_new' })
    expect(JSON.stringify(readOwnerOnlySecretStoreDocument().openaiBilling)).toContain('retain-this')
  })
  it('preserves unknown store versions and refuses to overwrite them', () => {
    updateOwnerOnlySecretStoreDocument(owner => ({ ...owner, openaiBilling: { version: 2, credentials: { chat: 'future' } } }))
    expect(() => service.command({ action: 'save', keyId: 'chat', revision: 'old', adminKey: 'admin' }, config)).toThrow('openai_billing_store_unavailable')
    expect(readOwnerOnlySecretStoreDocument().openaiBilling).toEqual({ version: 2, credentials: { chat: 'future' } })
  })
  it('discards an old in-flight response after authorization changes and resets costs at the UTC month boundary', async () => {
    connect()
    let resolve!: (value: Response) => void
    const pending = new Promise<Response>(yes => { resolve = yes })
    billingRuntime.fetch.mockImplementationOnce(() => pending)
    const owner = quota(); await owner.read({ mode: 'background' })
    const oldSignal = billingRuntime.fetch.mock.calls[0][1]?.signal
    connect({ adminKey: 'replacement-admin-fixture' })
    expect(owner.peek('openai').channels).toEqual([]); expect(oldSignal?.aborted).toBe(true)
    resolve(costsResponse(billingRuntime.fetch.mock.calls[0][0], 999))
    expect((await owner.read()).channels[0].reading?.costs?.amounts[0].amount).toBe('0.3')
    now = Date.UTC(2026, 11, 1, 0, 0, 1)
    expect(owner.peek('openai').channels).toEqual([])
    expect((await owner.read()).channels[0].reading?.costs?.startTime).toBe(Date.UTC(2026, 11, 1))
  })
  it('keeps stale costs on transient failure but never retains costs under a rejected billing key', async () => {
    connect(); const owner = quota(); await owner.read()
    billingRuntime.fetch.mockResolvedValueOnce(new Response('', { status: 500 })); now += 600001
    expect((await owner.read()).channels[0]).toMatchObject({ status: 'stale', reading: { costs: { amounts: [{ amount: '0.3' }] } } })
    billingRuntime.fetch.mockResolvedValueOnce(new Response('', { status: 403 })); now += 600001
    const rejected = (await owner.read()).channels[0]
    expect(rejected).toMatchObject({ status: 'authorization_required', reason: 'openai_billing_authorization' }); expect(rejected.reading).toBeUndefined()
  })
  it('validates IPC inputs without accepting endpoints, extra fields or header injection', () => {
    for (const input of [null, [], { action: 'read', keyId: '' }, { action: 'read', keyId: 'chat', adminKey: 'secret' }, { action: 'save', keyId: 'chat', revision: 'r', adminKey: 'key\r\nx-header: secret' }, { action: 'save', keyId: 'chat', revision: 'r', baseUrl: 'https://evil.example' }]) {
      expect(() => parseOpenAIBillingRequest(input)).toThrow('openai_billing_input_invalid')
    }
  })
  it('copies the exact saved admin key only through Host and rejects stale copy targets', () => {
    const saved = connect()
    expect(saved.maskedKey).toBe('privat••••••••ture')
    const publicResult = service.command({ action: 'copy', keyId: 'chat', revision: saved.revision }, config)
    expect(billingRuntime.copy).toHaveBeenCalledExactlyOnceWith('private-admin-fixture')
    expect(JSON.stringify(publicResult)).not.toContain('private-admin-fixture')
    connect({ adminKey: 'replacement-admin' })
    expect(() => service.command({ action: 'copy', keyId: 'chat', revision: saved.revision }, config)).toThrow('openai_billing_settings_changed')
    expect(billingRuntime.copy).toHaveBeenCalledOnce()
  })
  it('shares one query for the same billing authorization and scope, and reuses it for ten minutes', async () => {
    connect()
    config.apiKeys!.push({ ...config.apiKeys![0], id: 'backup', name: 'Backup', apiKey: 'another-chat-key' })
    const saved = service.command({ action: 'read', keyId: 'backup' }, config)
    service.command({ action: 'save', keyId: 'backup', revision: saved.revision, adminKey: 'private-admin-fixture' }, config)
    const owner = quota(), snapshot = await owner.read()
    expect(snapshot.channels).toHaveLength(1)
    expect(snapshot.channels[0].credentialIds).toEqual(['backup', 'chat'])
    expect(billingRuntime.fetch).toHaveBeenCalledOnce()
    config.apiKeys!.reverse()
    now += 61000; await owner.read({ mode: 'background' }); await owner.read()
    expect(billingRuntime.fetch).toHaveBeenCalledOnce()
    now += 540000; await owner.read()
    expect(billingRuntime.fetch).toHaveBeenCalledTimes(2)
  })
  it('shares server cooldown across different scopes of the same admin key and manual refresh', async () => {
    connect(); const owner = quota()
    billingRuntime.fetch.mockResolvedValueOnce(new Response('', { status: 429, headers: { 'retry-after': '1200' } }))
    expect((await owner.read()).channels[0].reason).toBe('rate_limited')
    connect({ projectId: 'proj_changed' })
    now += 61000
    await owner.read({ force: true }); await owner.read({ mode: 'background', force: true })
    expect(billingRuntime.fetch).toHaveBeenCalledOnce()
    now += 1140000
    expect((await owner.read({ force: true })).channels[0].status).toBe('ready')
    expect(billingRuntime.fetch).toHaveBeenCalledTimes(2)
  })
})

describe('visible OpenAI billing page capture', () => {
  const innerText = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'innerText')
  const shell = (content: string) => { document.body.innerHTML = `<nav><a href="https://platform.openai.com/settings/proj_example">Back to project</a></nav><main>${content}</main>` }
  const balance = (label: string, amount: string, expiry = '') => `<div><span tabindex="0"><span>${label}</span><svg></svg></span><div class="flex"><div>${amount}</div></div><p>${expiry}<a href="/settings/organization/billing/credit-grants">View credit grants</a></p></div>`

  beforeEach(() => {
    vi.stubGlobal('location', { origin: 'https://platform.openai.com', pathname: '/settings/organization/billing/overview' })
    vi.spyOn(Element.prototype, 'getClientRects').mockReturnValue([{}] as unknown as DOMRectList)
    Object.defineProperty(HTMLElement.prototype, 'innerText', { configurable: true, get() { return this.textContent ?? '' } })
  })
  afterEach(() => {
    document.body.innerHTML = ''; vi.restoreAllMocks(); vi.unstubAllGlobals()
    if (innerText) Object.defineProperty(HTMLElement.prototype, 'innerText', innerText)
    else delete (HTMLElement.prototype as Partial<HTMLElement>).innerText
  })

  it.each([
    ['API credit balance', '$198.96', 'Next expiring credit: US$198.96 on December 7, 2026.'],
    ['API信用余额', '198.96美元', '下一笔到期额度：US$198.96，到期日期为 2026年12月7日。'],
  ])('reads actual available credit and expiry, not the month-to-date cost (%s)', (label, amount, expiry) => {
    shell(balance(label, amount, expiry) + '<aside>Month-to-date spend $0.03976475</aside>')
    expect(collectOpenAIBillingPage()).toEqual({ kind: 'balance', projectId: 'proj_example', currency: 'USD', amount: '198.96', expiringAmount: '198.96', expiresOn: '2026-12-07' })
    expect(Function(`return (${collectOpenAIBillingPage.toString()})()`)()).toEqual(collectOpenAIBillingPage())
  })
  it('accepts a reported zero and ignores hidden old route contents', () => {
    shell(`<div hidden>${balance('API credit balance', '$999')}</div>${balance('API credit balance', '$0.00')}`)
    expect(collectOpenAIBillingPage()).toMatchObject({ kind: 'balance', amount: '0.00' })
  })
  it('reads the visible organization ID together with the current project identity', () => {
    vi.stubGlobal('location', { origin: 'https://platform.openai.com', pathname: '/settings/organization/general' })
    shell('<div>Organization name<input type="text" value="Personal"></div><div>Organization ID<input readonly aria-label="Organization ID" value="org-example"></div>')
    expect(collectOpenAIBillingPage()).toEqual({ kind: 'organization', projectId: 'proj_example', organizationId: 'org-example', organizationName: 'Personal' })
  })
  it('does not guess a balance from spending, a missing project identity, or conflicting balance blocks', () => {
    shell('<div>Month-to-date spend $5.00</div>'); expect(collectOpenAIBillingPage()).toMatchObject({ kind: 'waiting' })
    shell(balance('API credit balance', '$10') + balance('API credit balance', '$20')); expect(collectOpenAIBillingPage()).toMatchObject({ kind: 'waiting' })
    shell(balance('API credit balance', '$10')); document.querySelector('nav')!.remove(); expect(collectOpenAIBillingPage()).toMatchObject({ kind: 'waiting' })
    shell(balance('API credit balance', '$10')); vi.stubGlobal('location', { origin: 'https://unrelated.example', pathname: '/settings/organization/billing/overview' }); expect(collectOpenAIBillingPage()).toMatchObject({ kind: 'waiting' })
  })
  it('rejects malformed persisted observations rather than converting them to a known balance', () => {
    const known = { organizationId: 'org-example', projectId: 'proj_example', currency: 'USD', amount: '198.96', observedAt: 1 }
    for (const patch of [{ amount: null }, { currency: '' }, { organizationId: 'example' }, { projectId: 'wrong' }, { expiresOn: '2026-02-31' }, { observedAt: NaN }]) {
      expect(() => parseOpenAIWebBalanceObservation({ ...known, ...patch })).toThrow('openai_balance_page_changed')
    }
  })
})

describe('OpenAI web balance ownership', () => {
  let directory: string, service: OpenAIBillingWebService
  const read = () => service.snapshot('chat')
  const command = (action: 'open' | 'refresh' | 'disconnect' | 'sign_out') => service.command({ action, keyId: 'chat', revision: read().revision })
  async function connect() {
    await command('open'); await vi.advanceTimersByTimeAsync(2000)
    await service.command({ action: 'bind', keyId: 'chat', revision: read().revision, organizationId: read().candidate!.organizationId })
  }

  beforeEach(() => {
    rateBrowserFixture.active = false
    vi.useFakeTimers(); vi.setSystemTime(new Date('2026-11-09T06:00:00Z')); vi.clearAllMocks()
    webRuntime.load.mockReset()
    webRuntime.windows = []; webRuntime.options = []; webRuntime.keys = [{ id: 'chat', identity: 'identity-one' }]
    webRuntime.project = 'proj_one'; webRuntime.organization = 'org-one'; webRuntime.redirect = ''; webRuntime.amount = '198.96'
    webRuntime.capture.mockImplementation((url: string) => url.endsWith('/general')
      ? { kind: 'organization', projectId: webRuntime.project, organizationId: webRuntime.organization, organizationName: 'Personal' }
      : { kind: 'balance', projectId: webRuntime.project, currency: 'USD', amount: webRuntime.amount, expiringAmount: webRuntime.amount, expiresOn: '2026-12-07' })
    const root = path.join(process.cwd(), '.tmp/test-artifacts/openai-billing-web-20261109')
    fs.mkdirSync(root, { recursive: true }); directory = fs.mkdtempSync(path.join(root, 'owner-'))
    service = new OpenAIBillingWebService({ directory, keys: () => webRuntime.keys })
  })
  afterEach(() => { service.stop(); vi.useRealTimers(); fs.rmSync(directory, { recursive: true, force: true }) })

  it('observes the real credit amount, verifies organization via its project, and waits for explicit association', async () => {
    await command('open'); await vi.advanceTimersByTimeAsync(2000)
    expect(read()).toMatchObject({ connected: false, candidate: { organizationId: 'org-one', projectId: 'proj_one', amount: '198.96', expiresOn: '2026-12-07' } })
    expect(webRuntime.load.mock.calls.map(([url]) => url)).toEqual(['https://platform.openai.com/settings/organization/billing/overview', 'https://platform.openai.com/settings/organization/general', 'https://platform.openai.com/settings/organization/billing/overview'])
    await expect(service.command({ action: 'bind', keyId: 'chat', revision: read().revision, organizationId: 'org-different' })).rejects.toThrow('openai_balance_organization_changed')
    await service.command({ action: 'bind', keyId: 'chat', revision: read().revision, organizationId: 'org-one' })
    expect(read()).toMatchObject({ connected: true, observation: { amount: '198.96' } }); expect(read().candidate).toBeUndefined()
    const count = webRuntime.load.mock.calls.length
    await vi.advanceTimersByTimeAsync(600_000)
    expect(webRuntime.load).toHaveBeenCalledTimes(count)
    const restored = new OpenAIBillingWebService({ directory, keys: () => webRuntime.keys })
    expect(restored.snapshot('chat').observation?.amount).toBe('198.96'); restored.stop()
    const sources = service.quotaSources()
    expect(sources).toHaveLength(1)
    expect(sources[0].source).toBe('openai_web')
    expect((await sources[0].query()).reading.balances).toEqual([{ id: 'openai_credit', currency: 'USD', amount: '198.96' }])
    expect(webRuntime.load).toHaveBeenCalledTimes(count)
  })
  it('uses an isolated sandboxed session and refuses remote access to Host capabilities', async () => {
    await command('open')
    expect(webRuntime.options[0]).toMatchObject({ webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, partition: expect.stringMatching(/^persist:hbs-openai-billing-/u) } })
    expect((webRuntime.options[0].webPreferences as Record<string, unknown>).preload).toBeUndefined()
    expect(webRuntime.windows[0].webContents.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp')
    const childContents = { on: vi.fn(), setWebRTCIPHandlingPolicy: vi.fn(), setWindowOpenHandler: vi.fn() }
    webRuntime.windows[0].webContents.emit('did-create-window', { webContents: childContents, once: vi.fn() })
    expect(childContents.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp')
    const callback = vi.fn(); webRuntime.permissions.mock.calls[0][0]({}, 'camera', callback); expect(callback).toHaveBeenCalledWith(false)
    const popup = webRuntime.windows[0].webContents.setWindowOpenHandler.mock.calls[0][0]
    expect(popup({ url: 'https://accounts.google.com/signin' })).toMatchObject({ action: 'allow', overrideBrowserWindowOptions: { webPreferences: { nodeIntegration: false, sandbox: true } } })
    expect(popup({ url: 'about:blank' })).toMatchObject({ action: 'allow', overrideBrowserWindowOptions: { webPreferences: { nodeIntegration: false, sandbox: true } } })
    for (const url of ['file:///C:/private', 'javascript:alert(1)', 'http://platform.openai.com']) {
      expect(popup({ url })).toEqual({ action: 'deny' })
      const preventDefault = vi.fn(); webRuntime.windows[0].webContents.emit('will-navigate', { preventDefault }, url); expect(preventDefault).toHaveBeenCalledOnce()
    }
  })
  it('keeps previous credit when the browser changes organization and never rebinds automatically', async () => {
    await connect()
    await vi.advanceTimersByTimeAsync(60_000)
    webRuntime.project = 'proj_other'; webRuntime.organization = 'org-other'; webRuntime.amount = '999'
    await command('refresh'); await vi.advanceTimersByTimeAsync(2000)
    expect(read()).toMatchObject({ connected: true, error: 'openai_balance_organization_changed', observation: { organizationId: 'org-one', amount: '198.96' } })
    expect(read().candidate).toBeUndefined()
  })
  it('does not accept an organization observation if the project changed during navigation', async () => {
    webRuntime.capture.mockImplementation((url: string) => url.endsWith('/general') ? { kind: 'organization', projectId: 'proj_other', organizationId: 'org-one' } : { kind: 'balance', projectId: 'proj_one', currency: 'USD', amount: '198.96' })
    await command('open'); await vi.advanceTimersByTimeAsync(2000)
    expect(read()).toMatchObject({ connected: false, error: 'openai_balance_organization_changed' }); expect(read().candidate).toBeUndefined()
  })
  it('preserves observations on disconnect/logout and rejects association after the local key changes', async () => {
    await connect(); await command('disconnect')
    expect(read()).toMatchObject({ connected: false, paused: true, observation: { amount: '198.96' } })
    expect(webRuntime.clearStorage).not.toHaveBeenCalled()
    await command('sign_out'); expect(webRuntime.clearStorage).toHaveBeenCalledOnce(); expect(webRuntime.clearAuth).toHaveBeenCalledOnce()
    const previous = read(); webRuntime.keys[0].identity = 'identity-replaced'
    expect(read().observation).toBeUndefined(); expect(read().error).toBe('openai_balance_key_changed')
    await expect(service.command({ action: 'bind', keyId: 'chat', revision: previous.revision, organizationId: 'org-one' })).rejects.toThrow('openai_balance_settings_changed')
  })
  it('reports login without reading the login page or trying to bypass authentication', async () => {
    webRuntime.redirect = 'https://auth.openai.com/log-in'
    await command('open'); await vi.advanceTimersByTimeAsync(2000)
    expect(read()).toMatchObject({ reading: false, error: 'openai_balance_sign_in_required' })
    expect(webRuntime.capture).not.toHaveBeenCalled()
  })
  it.each(['https://platform.openai.com/login?next=private', 'https://platform.openai.com/'])('leaves the authentication handoff at %s to the site instead of forcing another navigation', async url => {
    webRuntime.redirect = url
    await command('open'); await vi.advanceTimersByTimeAsync(5000)
    expect(webRuntime.load).toHaveBeenCalledOnce()
    expect(webRuntime.capture).not.toHaveBeenCalled()
    expect(read().error).toBe(url.includes('/login') ? 'openai_balance_sign_in_required' : 'openai_balance_open_overview')
  })
  it('exposes only sanitized load diagnostics without email addresses, query tokens or console bodies', async () => {
    webRuntime.redirect = 'https://platform.openai.com/login?email=private@example.com&token=secret'
    await command('open'); await vi.advanceTimersByTimeAsync(1000)
    webRuntime.networkError.mock.calls[0][1]({ error: 'net::ERR_CONNECTION_RESET private@example.com', resourceType: 'xhr', url: 'https://auth.openai.com/private@example.com?token=secret' })
    webRuntime.windows[0].webContents.emit('console-message', { level: 'error', message: 'TypeError private@example.com secret', sourceId: 'https://platform.openai.com/static/app.js?token=secret' })
    expect(read().diagnostic).toContain('ERR_CONNECTION_RESET')
    expect(read().diagnostic).toContain('TypeError')
    expect(read().diagnostic).not.toMatch(/private@example|secret|token=|app\.js/u)
  })
  it('preserves unknown store data and rejects arbitrary renderer URLs or scripts', async () => {
    const file = path.join(directory, 'openai-billing-web.json'), raw = JSON.stringify({ version: 99, connections: {}, future: 'keep' })
    fs.writeFileSync(file, raw)
    expect(read().error).toBe('openai_balance_store_unavailable')
    await expect(command('open')).rejects.toThrow('openai_balance_store_unavailable')
    expect(fs.readFileSync(file, 'utf8')).toBe(raw)
    for (const request of [{ action: 'open', keyId: 'chat', revision: 'r', url: 'https://example.com' }, { action: 'read', keyId: 'chat', script: 'arbitrary' }, { action: 'bind', keyId: 'chat', revision: 'r', organizationId: 'invalid' }]) {
      expect(() => parseOpenAIWebBalanceRequest(request)).toThrow('openai_balance_input_invalid')
    }
  })
  it('refreshes linked balances in the background, coalesces manual clicks and releases hidden pages', async () => {
    await connect()
    webRuntime.windows[0].emit('close', { preventDefault: vi.fn() })
    const count = webRuntime.load.mock.calls.length, observedAt = read().observation!.observedAt
    await command('refresh'); await command('refresh')
    await vi.advanceTimersByTimeAsync(14 * 60_000)
    expect(webRuntime.load).toHaveBeenCalledTimes(count)
    webRuntime.amount = '190.25'
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(read()).toMatchObject({ connected: true, reading: false, observation: { amount: '190.25' } })
    expect(read().observation!.observedAt).toBeGreaterThan(observedAt)
    expect(webRuntime.load).toHaveBeenCalledTimes(count + 3)
    expect(webRuntime.windows[0].isDestroyed()).toBe(true)
    expect(webRuntime.windows[0].show).toHaveBeenCalledOnce()
    expect(webRuntime.clearStorage).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(16 * 60_000)
    expect(webRuntime.options[2].webPreferences).toEqual(webRuntime.options[0].webPreferences)
    expect(webRuntime.windows[2].show).not.toHaveBeenCalled()
    expect(webRuntime.windows[2].isDestroyed()).toBe(true)
  })
  it('restores the schedule and login partition after restart without catch-up bursts', async () => {
    await connect(); const prefs = webRuntime.options[0].webPreferences
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    service.stop(); service = new OpenAIBillingWebService({ directory, keys: () => webRuntime.keys })
    webRuntime.load.mockClear()
    await vi.advanceTimersByTimeAsync(4 * 60_000)
    expect(webRuntime.load).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(webRuntime.windows[1].show).not.toHaveBeenCalled()
    expect(webRuntime.options[1].webPreferences).toEqual(prefs)
    service.stop(); vi.setSystemTime(Date.now() + 24 * 60 * 60_000)
    service = new OpenAIBillingWebService({ directory, keys: () => webRuntime.keys }); webRuntime.load.mockClear()
    await vi.advanceTimersByTimeAsync(61_000)
    expect(webRuntime.load).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(10 * 60_000)
    expect(webRuntime.load).toHaveBeenCalledTimes(3)
  })
  it('defers automatic navigation while the user has the billing window open', async () => {
    await connect(); webRuntime.load.mockClear()
    await vi.advanceTimersByTimeAsync(30 * 60_000)
    expect(webRuntime.load).not.toHaveBeenCalled()
    webRuntime.windows[0].emit('close', { preventDefault: vi.fn() })
    await vi.advanceTimersByTimeAsync(62_000)
    expect(webRuntime.load).toHaveBeenCalledTimes(3)
    expect(webRuntime.windows[1].show).not.toHaveBeenCalled()
  })
  it.each(['disconnect', 'sign_out', 'replaced', 'removed', 'unbound', 'stop'] as const)('does not auto-refresh %s connections', async action => {
    if (action === 'unbound') { await command('open'); await vi.advanceTimersByTimeAsync(2000) }
    else await connect()
    if (action === 'disconnect' || action === 'sign_out') await command(action)
    if (action === 'replaced') webRuntime.keys[0].identity = 'new-identity'
    if (action === 'removed') webRuntime.keys = []
    if (action === 'stop') service.stop()
    webRuntime.load.mockClear()
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
    expect(webRuntime.load).not.toHaveBeenCalled()
  })
  it('shares a single automatic organization reading between explicitly associated chat keys', async () => {
    await connect()
    webRuntime.keys.push({ id: 'second', identity: 'identity-two' })
    await service.command({ action: 'open', keyId: 'second', revision: service.snapshot('second').revision }); await vi.advanceTimersByTimeAsync(2000)
    await service.command({ action: 'bind', keyId: 'second', revision: service.snapshot('second').revision, organizationId: 'org-one' })
    for (const window of webRuntime.windows) window.emit('close', { preventDefault: vi.fn() })
    webRuntime.load.mockClear(); webRuntime.amount = '180'
    await vi.advanceTimersByTimeAsync(16 * 60_000)
    expect(webRuntime.load).toHaveBeenCalledTimes(3)
    expect(read().observation?.amount).toBe('180')
    expect(service.snapshot('second').observation?.amount).toBe('180')
    expect(service.snapshot('second').observation?.observedAt).toBe(read().observation?.observedAt)
  })
  it('keeps each login’s own dashboard project when organization credit is shared', async () => {
    await connect()
    webRuntime.keys.push({ id: 'second', identity: 'identity-two' }); webRuntime.project = 'proj_two'
    await service.command({ action: 'open', keyId: 'second', revision: service.snapshot('second').revision })
    await vi.advanceTimersByTimeAsync(2000)
    await service.command({ action: 'bind', keyId: 'second', revision: service.snapshot('second').revision, organizationId: 'org-one' })
    expect(service.dashboardBinding('chat')).toMatchObject({ projectId: 'proj_one', organizationId: 'org-one' })
    expect(service.dashboardBinding('second')).toMatchObject({ projectId: 'proj_two', organizationId: 'org-one' })
    await command('disconnect')
    expect(service.dashboardBinding('chat')).toBeUndefined()
  })
  it('reconfirms an ambiguous legacy project in its own web login before sharing dashboard data', async () => {
    await connect()
    webRuntime.keys.push({ id: 'second', identity: 'identity-two' }); webRuntime.project = 'proj_two'
    await service.command({ action: 'open', keyId: 'second', revision: service.snapshot('second').revision })
    await vi.advanceTimersByTimeAsync(2000)
    await service.command({ action: 'bind', keyId: 'second', revision: service.snapshot('second').revision, organizationId: 'org-one' })
    for (const window of webRuntime.windows) window.emit('close', { preventDefault: vi.fn() })
    const file = path.join(directory, 'openai-billing-web.json'), old = JSON.parse(fs.readFileSync(file, 'utf8'))
    delete old.connections.chat.projectId; delete old.connections.second.projectId
    old.connections.chat.observation.projectId = 'proj_two'
    fs.writeFileSync(file, JSON.stringify(old))
    webRuntime.project = 'proj_one'
    expect(service.dashboardBinding('chat')).toBeUndefined()
    await vi.advanceTimersByTimeAsync(125_000)
    expect(service.dashboardBinding('chat')?.projectId).toBe('proj_one')
  })
  it('honors server rate-limit cooldowns across manual actions and restart while preserving the balance', async () => {
    await connect()
    const completed = webRuntime.completed.mock.calls[0][1]
    completed({ statusCode: 429, resourceType: 'xhr', url: 'https://platform.openai.com/billing?token=private', responseHeaders: { 'Retry-After': ['18000'], 'Set-Cookie': ['private'] } })
    const blocked = read()
    expect(blocked.error).toBe('openai_balance_rate_limited')
    expect(blocked.nextRefreshAt).toBe(Date.now() + 18_000_000)
    expect(blocked.observation?.amount).toBe('198.96')
    expect(blocked.diagnostic).not.toMatch(/private|token|cookie/iu)
    webRuntime.load.mockClear()
    await command('refresh'); await command('open')
    service.stop(); service = new OpenAIBillingWebService({ directory, keys: () => webRuntime.keys })
    await vi.advanceTimersByTimeAsync(18_000_000 - 60_000)
    await command('refresh'); await command('open')
    expect(webRuntime.load).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(62_000)
    expect(webRuntime.load).toHaveBeenCalledTimes(3)
    expect(read().error).toBeUndefined()
    expect(read().observation!.observedAt).toBeGreaterThan(blocked.observation!.observedAt)
  })
  it('keeps the server cooldown when a rate-limited page also reports a load failure', async () => {
    await connect()
    webRuntime.completed.mock.calls[0][1]({ statusCode: 429, resourceType: 'mainFrame', url: 'https://platform.openai.com/settings/organization/billing/overview', responseHeaders: { 'Retry-After': ['7200'] } })
    const retryAt = read().refreshAvailableAt
    webRuntime.windows[0].webContents.emit('did-fail-load', {}, -379, 'HTTP response failed', 'https://platform.openai.com/settings/organization/billing/overview', true)
    webRuntime.windows[0].webContents.emit('did-stop-loading')
    await vi.advanceTimersByTimeAsync(1000)
    expect(read()).toMatchObject({ reading: false, error: 'openai_balance_rate_limited', refreshAvailableAt: retryAt, nextRefreshAt: retryAt })
    webRuntime.windows[0].emit('close', { preventDefault: vi.fn() }); webRuntime.load.mockClear()
    await command('open'); await command('refresh')
    expect(webRuntime.load).not.toHaveBeenCalled()
  })
  it('does not restart collection after a terminal load failure until a new navigation', async () => {
    await connect()
    webRuntime.windows[0].webContents.emit('did-fail-load', {}, -105, 'Name not resolved', 'https://platform.openai.com/settings/organization/billing/overview', true)
    webRuntime.capture.mockClear(); webRuntime.windows[0].webContents.emit('did-stop-loading')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(read()).toMatchObject({ reading: false, error: 'openai_balance_page_unavailable' })
    expect(webRuntime.capture).not.toHaveBeenCalled()
    await command('refresh'); await vi.advanceTimersByTimeAsync(2000)
    expect(read().error).toBeUndefined()
    expect(webRuntime.capture).toHaveBeenCalled()
  })
  it('discards a pending capture if that navigation fails before the capture returns', async () => {
    await connect(); await vi.advanceTimersByTimeAsync(60_000)
    const previous = read().observation
    let complete!: (value: unknown) => void
    webRuntime.capture.mockReturnValueOnce(new Promise<unknown>(resolve => { complete = resolve }))
    await command('refresh'); await vi.advanceTimersByTimeAsync(500)
    webRuntime.windows[0].webContents.emit('did-fail-load', {}, -105, 'Name not resolved', 'https://platform.openai.com/settings/organization/billing/overview', true)
    complete({ kind: 'balance', projectId: 'proj_one', currency: 'USD', amount: '999' }); await vi.advanceTimersByTimeAsync(1)
    expect(read()).toMatchObject({ reading: false, error: 'openai_balance_page_unavailable', observation: previous })
  })
  it('shares a rate limit even when the connection that encountered it is disconnected', async () => {
    await connect(); webRuntime.keys.push({ id: 'second', identity: 'identity-two' })
    await service.command({ action: 'open', keyId: 'second', revision: service.snapshot('second').revision }); await vi.advanceTimersByTimeAsync(2000)
    await service.command({ action: 'bind', keyId: 'second', revision: service.snapshot('second').revision, organizationId: 'org-one' })
    webRuntime.completed.mock.calls[0][1]({ statusCode: 429, resourceType: 'xhr', url: 'https://platform.openai.com/billing', responseHeaders: { 'Retry-After': ['7200'] } })
    const retryAt = read().refreshAvailableAt
    await command('disconnect')
    expect(service.snapshot('second')).toMatchObject({ error: 'openai_balance_rate_limited', refreshAvailableAt: retryAt })
    webRuntime.windows[1].emit('close', { preventDefault: vi.fn() }); webRuntime.load.mockClear()
    for (const action of ['refresh', 'open'] as const) await service.command({ action, keyId: 'second', revision: service.snapshot('second').revision })
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(webRuntime.load).not.toHaveBeenCalled()
    service.stop(); service = new OpenAIBillingWebService({ directory, keys: () => webRuntime.keys })
    expect(service.snapshot('second').refreshAvailableAt).toBe(retryAt)
  })
  it('keeps a slow organization isolated so another linked organization can still refresh', async () => {
    await connect()
    webRuntime.keys.push({ id: 'second', identity: 'identity-two' }); webRuntime.organization = 'org-two'; webRuntime.project = 'proj_two'
    await service.command({ action: 'open', keyId: 'second', revision: service.snapshot('second').revision }); await vi.advanceTimersByTimeAsync(2000)
    await service.command({ action: 'bind', keyId: 'second', revision: service.snapshot('second').revision, organizationId: 'org-two' })
    for (const window of webRuntime.windows) window.emit('close', { preventDefault: vi.fn() })
    webRuntime.capture.mockImplementation((url: string, index: number) => index === 2 ? { kind: 'waiting', reason: 'balance_label_count=0' }
      : url.endsWith('/general') ? { kind: 'organization', projectId: 'proj_two', organizationId: 'org-two' }
        : { kind: 'balance', projectId: 'proj_two', currency: 'USD', amount: '100' })
    await vi.advanceTimersByTimeAsync(18 * 60_000)
    expect(read()).toMatchObject({ reading: true, observation: { amount: '198.96' } })
    expect(service.snapshot('second')).toMatchObject({ reading: false, observation: { amount: '100' } })
    expect(webRuntime.windows).toHaveLength(4)
  })
  it('does not let an automatic login popup appear or continue retrying in the background', async () => {
    await connect(); service.stop(); service = new OpenAIBillingWebService({ directory, keys: () => webRuntime.keys })
    webRuntime.capture.mockReturnValue({ kind: 'waiting', reason: 'project_count=0' })
    await vi.advanceTimersByTimeAsync(16 * 60_000)
    const popup = webRuntime.windows[1].webContents.setWindowOpenHandler.mock.calls[0][0]
    expect(popup({ url: 'https://accounts.google.com/signin' })).toEqual({ action: 'deny' })
    await vi.advanceTimersByTimeAsync(1)
    expect(read().error).toBe('openai_balance_sign_in_required')
    expect(webRuntime.windows[1].isDestroyed()).toBe(true)
    const count = webRuntime.load.mock.calls.length
    await vi.advanceTimersByTimeAsync(2 * 60 * 60_000)
    expect(webRuntime.load).toHaveBeenCalledTimes(count)
  })
  it('backs off failed background loads and resets the cadence after recovery', async () => {
    await connect(); service.stop(); service = new OpenAIBillingWebService({ directory, keys: () => webRuntime.keys })
    webRuntime.load.mockImplementation(() => { throw new Error('offline') })
    await vi.advanceTimersByTimeAsync(16 * 60_000)
    for (const minutes of [30, 60, 120, 120]) {
      const next = read().nextRefreshAt!, count = webRuntime.load.mock.calls.length
      expect(next - Date.now()).toBeGreaterThanOrEqual((minutes - 1) * 60_000)
      expect(next - Date.now()).toBeLessThanOrEqual(minutes * 60_000)
      await vi.advanceTimersByTimeAsync(next - Date.now() - 1)
      expect(webRuntime.load).toHaveBeenCalledTimes(count)
      await vi.advanceTimersByTimeAsync(60_001)
      expect(webRuntime.load).toHaveBeenCalledTimes(count + 1)
      expect(read().observation?.amount).toBe('198.96')
    }
    webRuntime.load.mockReset(); webRuntime.amount = '175'
    await vi.advanceTimersByTimeAsync(read().nextRefreshAt! - Date.now() + 62_000)
    expect(read().error).toBeUndefined(); expect(read().observation?.amount).toBe('175')
    expect(read().nextRefreshAt! - read().observation!.observedAt).toBe(15 * 60_000)
  })
  it('pauses automatic requests on expired login and resumes only after the user signs in', async () => {
    await connect(); service.stop(); service = new OpenAIBillingWebService({ directory, keys: () => webRuntime.keys })
    webRuntime.redirect = 'https://auth.openai.com/log-in'
    await vi.advanceTimersByTimeAsync(16 * 60_000)
    expect(read()).toMatchObject({ reading: false, error: 'openai_balance_sign_in_required', observation: { amount: '198.96' } })
    expect(read().nextRefreshAt).toBeUndefined()
    expect(webRuntime.windows[1].show).not.toHaveBeenCalled(); expect(webRuntime.windows[1].isDestroyed()).toBe(true)
    const count = webRuntime.load.mock.calls.length
    service.stop(); service = new OpenAIBillingWebService({ directory, keys: () => webRuntime.keys })
    await vi.advanceTimersByTimeAsync(4 * 60 * 60_000)
    expect(webRuntime.load).toHaveBeenCalledTimes(count)
    webRuntime.redirect = ''; await command('open'); await vi.advanceTimersByTimeAsync(2000)
    expect(read().error).toBeUndefined()
    webRuntime.windows.at(-1)!.emit('close', { preventDefault: vi.fn() })
    webRuntime.amount = '170'; await vi.advanceTimersByTimeAsync(16 * 60_000)
    expect(read().observation?.amount).toBe('170')
  })
})

describe('isolated OpenAI usage page', () => {
  const binding = { connectionId: 'web-login', organizationId: 'org-one', projectId: 'proj_one' }
  const url = 'https://api.openai.com/v1/dashboard/organization/usage/rate_limits?view=utilization&include_model_summaries=true&project_ids%5B%5D=proj_one'
  let debug: EventEmitter, page: string

  function response(id: string, endpoint = url, org = binding.organizationId, status = 200, frameId = 'main') {
    const send = (method: string, fields: object) => debug.emit('message', {}, method, { requestId: id, frameId, ...fields })
    send('Network.requestWillBeSent', { documentURL: page, request: { url: endpoint, method: 'GET', headers: { 'OpenAI-Organization': org } } })
    send('Network.responseReceived', { response: { url: endpoint, status, headers: { 'retry-after': '1200' } } })
    send('Network.loadingFinished', {})
  }

  beforeEach(() => {
    vi.clearAllMocks(); rateBrowserFixture.active = true; page = ''
    debug = Object.assign(new EventEmitter(), {
      attach: vi.fn(),
      sendCommand: async (method: string, args?: unknown) => {
        rateBrowserFixture.command(method, args)
        if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } }
        if (method === 'Network.getResponseBody') return rateBrowserFixture.body(args)
      },
    })
    rateBrowserFixture.pageState.mockResolvedValue(undefined)
    const contents = Object.assign(new EventEmitter(), { debugger: debug, mainFrame: { executeJavaScript: rateBrowserFixture.pageState }, setWebRTCIPHandlingPolicy: vi.fn(), setWindowOpenHandler: vi.fn(), getURL: () => page, isDestroyed: () => false })
    rateBrowserFixture.create.mockReturnValue(Object.assign(new EventEmitter(), {
      webContents: contents, isDestroyed: () => false, destroy: rateBrowserFixture.destroy,
      loadURL: async (target: string) => { page = target; if (target !== 'about:blank') rateBrowserFixture.load(target) },
    }))
  })
  afterEach(() => { rateBrowserFixture.active = false })

  it('observes only the matching organization, project, view and main frame in the existing billing partition', async () => {
    rateBrowserFixture.body.mockResolvedValue({ body: JSON.stringify({ model_summaries: [{ model: 'gpt-6-luna', token_last_observation: { usage: 153, limit: 10000000, observed_at: 100 } }] }) })
    rateBrowserFixture.load.mockImplementation(() => {
      for (const [id, method, endpoint] of [['preflight', 'OPTIONS', url], ['chart', 'GET', url.replace('utilization', 'rejections')]]) {
        debug.emit('message', {}, 'Fetch.requestPaused', { requestId: id, request: { method, url: endpoint } })
      }
      debug.emit('message', {}, 'Network.requestWillBeSent', { requestId: 'old', frameId: 'main', documentURL: page, request: { url, method: 'GET', headers: { 'openai-organization': binding.organizationId } } })
      debug.emit('message', {}, 'Network.loadingFailed', { requestId: 'old', canceled: true })
      response('other-project', url.replace('proj_one', 'proj_two'))
      response('other-view', url.replace('utilization', 'rejections'))
      response('other-keys', url + '&api_key_ids%5B%5D=key-unrelated')
      response('subframe', url, 'org-one', 200, 'child')
      response('unrelated-origin', url.replace('api.openai.com', 'example.invalid'))
      response('correct')
    })
    const rates = await readOpenAIDashboardRates(binding, new AbortController().signal)
    expect(rateBrowserFixture.create).toHaveBeenCalledWith(expect.objectContaining({ show: false, webPreferences: expect.objectContaining({ partition: 'persist:hbs-openai-billing-web-login', sandbox: true, nodeIntegration: false }) }))
    expect(rateBrowserFixture.body).toHaveBeenCalledExactlyOnceWith({ requestId: 'correct' })
    expect(rateBrowserFixture.command).toHaveBeenCalledWith('Fetch.continueRequest', { requestId: 'preflight' })
    expect(rateBrowserFixture.command).toHaveBeenCalledWith('Fetch.failRequest', { requestId: 'chart', errorReason: 'BlockedByClient' })
    expect(rates.models.get('gpt-6-luna')?.tpm).toEqual({ usage: 153, limit: 10000000, observedAt: 100000 })
    expect(rateBrowserFixture.destroy).toHaveBeenCalledOnce()
  })
  it.each([['org-other', 200, 'authorization_required', 'organization_mismatch'], ['', 200, 'authorization_required', 'organization_missing'],
    ['org-one', 401, 'authorization_required', 'http_401'], ['org-one', 403, 'authorization_required', 'http_403'],
    ['org-one', 429, 'rate_limited', undefined]] as const)(
    'closes the read on organization %s and HTTP %i', async (org, status, reason, accessIssue) => {
      rateBrowserFixture.load.mockImplementation(() => response('test', url, org, status))
      await expect(readOpenAIDashboardRates(binding, new AbortController().signal)).rejects.toMatchObject({ status: reason, accessIssue, ...(status === 429 ? { retryAfterMs: 1200000 } : {}) })
      expect(rateBrowserFixture.body).not.toHaveBeenCalled()
      expect(rateBrowserFixture.destroy).toHaveBeenCalledOnce()
    })
  it('keeps reading the main usage document when an embedded frame redirects', async () => {
    const preventDefault = vi.fn()
    rateBrowserFixture.body.mockResolvedValue({ body: '{"model_summaries":[]}' })
    rateBrowserFixture.load.mockImplementation(() => {
      rateBrowserFixture.create.mock.results[0]!.value.webContents.emit('will-redirect', { isMainFrame: false, url: 'https://example.test/frame', preventDefault }, 'https://example.test/frame', false, false)
      response('main-rate')
    })
    await expect(readOpenAIDashboardRates(binding, new AbortController().signal)).resolves.toMatchObject({ truncated: false })
    expect(preventDefault).toHaveBeenCalledOnce()
    expect(rateBrowserFixture.body).toHaveBeenCalledExactlyOnceWith({ requestId: 'main-rate' })
  })
  it.each([['https://auth.openai.com/authorize', 'sign_in_redirect'], ['https://platform.openai.com/settings', 'unexpected_navigation']])(
    'reports the actual reason for leaving the main usage page', async (targetUrl, accessIssue) => {
      const preventDefault = vi.fn()
      rateBrowserFixture.load.mockImplementation(() => rateBrowserFixture.create.mock.results[0]!.value.webContents.emit('will-redirect', { isMainFrame: true, url: targetUrl, preventDefault }, targetUrl, false, true))
      await expect(readOpenAIDashboardRates(binding, new AbortController().signal)).rejects.toMatchObject({ status: 'authorization_required', accessIssue })
      expect(rateBrowserFixture.body).not.toHaveBeenCalled()
      expect(preventDefault).toHaveBeenCalledOnce()
    })
  it('closes a pending window on cancellation', async () => {
    const abort = new AbortController()
    rateBrowserFixture.load.mockImplementation(() => abort.abort())
    await expect(readOpenAIDashboardRates(binding, abort.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect(rateBrowserFixture.destroy).toHaveBeenCalledOnce()
  })
  it('reports a rate-limited usage page even when its chart never starts', async () => {
    rateBrowserFixture.load.mockImplementation(() => debug.emit('message', {}, 'Network.responseReceived', { requestId: 'doc', type: 'Document', frameId: 'main', response: { url: page, status: 429, headers: { 'retry-after': '90' } } }))
    await expect(readOpenAIDashboardRates(binding, new AbortController().signal)).rejects.toMatchObject({ status: 'rate_limited', retryAfterMs: 90000 })
    expect(rateBrowserFixture.body).not.toHaveBeenCalled()
  })
  it('ends a discarded chart on its own settled document rather than waiting indefinitely', async () => {
    rateBrowserFixture.pageState.mockResolvedValue('unavailable')
    rateBrowserFixture.load.mockImplementation(() => {
      debug.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'main', loaderId: 'usage', url: page } })
      response('ineligible', url.replace('proj_one', 'proj_another'))
      debug.emit('message', {}, 'Page.lifecycleEvent', { frameId: 'main', loaderId: 'usage', name: 'networkIdle' })
    })
    await expect(readOpenAIDashboardRates(binding, new AbortController().signal)).rejects.toMatchObject({ status: 'unavailable' })
    expect(rateBrowserFixture.body).not.toHaveBeenCalled()
  })
  it('keeps waiting for a valid request when the dashboard is briefly idle during startup', async () => {
    rateBrowserFixture.body.mockResolvedValue({ body: '{"model_summaries":[]}' })
    rateBrowserFixture.load.mockImplementation(async () => {
      debug.emit('message', {}, 'Page.frameNavigated', { frame: { id: 'main', loaderId: 'usage', url: page } })
      response('ineligible', url.replace('proj_one', 'proj_another'))
      debug.emit('message', {}, 'Page.lifecycleEvent', { frameId: 'main', loaderId: 'usage', name: 'networkIdle' })
      await Promise.resolve()
      response('later')
    })
    await expect(readOpenAIDashboardRates(binding, new AbortController().signal)).resolves.toMatchObject({ truncated: false })
    expect(rateBrowserFixture.body).toHaveBeenCalledExactlyOnceWith({ requestId: 'later' })
  })
})

describe('official account and project dashboard observations', () => {
  const project = (connectionId: string, projectId: string): DashboardBinding => ({ connectionId, organizationId: 'org-one', projectId })
  const data = () => parseDashboardModelRates({
    model_summaries: [
      { model: 'gpt-6-luna', token_last_observation: { usage: 153, limit: 10000000, observed_at: 100 }, request_last_observation: { usage: 1, limit: 10000, observed_at: 102 } },
      { model: 'gpt-6.2-sol', token_last_observation: null, request_last_observation: { usage: 0, limit: 50, observed_at: null } },
      { model: 'bad', token_last_observation: { usage: -1, limit: 50 } },
    ],
  })
  const quarter = 15 * 60_000
  const send = (session: string, key: string) => trackChatRateRoute(session, { provider: 'openai', apiKeyEntryId: key, model: 'gpt-6-luna' })
  let keys: Map<string, DashboardBinding>, service: ProviderDashboardRateService, detach: () => void
  const collect = vi.fn<(binding: DashboardBinding, signal: AbortSignal, models?: readonly string[]) => Promise<ReturnType<typeof data>>>()

  beforeEach(() => {
    vi.useFakeTimers()
    keys = new Map([['first', project('web-1', 'proj_A')], ['second', project('web-2', 'proj_A')], ['third', project('web-3', 'proj_B')]])
    collect.mockReset().mockResolvedValue(data())
    service = new ProviderDashboardRateService(id => keys.get(id), collect, () => {})
    detach = installDashboardRateTracker(service)
  })
  afterEach(() => { detach(); service.stop(); vi.useRealTimers() })

  it('restores the last authenticated project sample on the first read after restart and refreshes it in the background when due', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    const directory = fs.mkdtempSync(path.join(parent, 'dashboard-cache-'))
    const cache = new ProviderDashboardRateCache(directory)
    const checkedAt = Date.now(), bound = keys.get('first')!
    cache.write(bound, { ...data(), checkedAt })
    const restoreRoute = vi.fn(() => ({ credentialId: 'first', model: 'gpt-6-luna', endpointFingerprint: 'historical-identity' }))
    const restored = new ProviderDashboardRateService(id => keys.get(id), collect, () => {}, { cache, restoreRoute })
    try {
      expect(cache.read(project('another-login', 'proj_B'))).toBeUndefined()
      expect(restored.read('historical')?.tpm).toBeUndefined()
      expect(restoreRoute).not.toHaveBeenCalled()
      expect(restored.read('historical', 'gpt-6-luna')).toMatchObject({ status: 'ready', tpm: { usage: 153, observedAt: 100000 } })
      await vi.advanceTimersByTimeAsync(quarter - 1)
      expect(collect).not.toHaveBeenCalled()
      collect.mockRejectedValueOnce(new DashboardRateError('unavailable'))
      await vi.advanceTimersByTimeAsync(1)
      expect(collect).toHaveBeenCalledOnce()
      expect(restored.read('historical', 'gpt-6-luna')).toMatchObject({ status: 'unavailable', tpm: { usage: 153, observedAt: 100000 } })
      expect(cache.read(bound)?.checkedAt).toBe(checkedAt)
      restored.track('historical')
      expect(restored.read('historical', 'gpt-6-luna')).toBeUndefined()
      expect(restoreRoute).toHaveBeenCalledOnce()
      restored.stop()
      collect.mockResolvedValueOnce(data())
      const stale = new ProviderDashboardRateService(id => keys.get(id), collect, () => {}, { cache, restoreRoute })
      try {
        expect(stale.read('historical', 'gpt-6-luna')).toMatchObject({ tpm: { usage: 153, observedAt: 100000 } })
        await vi.advanceTimersByTimeAsync(0)
        expect(collect).toHaveBeenCalledTimes(2)
        expect(cache.read(bound)?.checkedAt).toBe(Date.now())
      } finally { stale.stop() }
    } finally { restored.stop(); fs.rmSync(directory, { recursive: true, force: true }) }
  })
  it('starts on send, shares a complete project snapshot across sessions/keys and keeps independent official timestamps', async () => {
    expect(readSessionRateLimits('a').dashboard).toBeUndefined()
    expect(collect).not.toHaveBeenCalled()
    send('a', 'first'); send('b', 'second')
    await vi.advanceTimersByTimeAsync(0)
    expect(collect).toHaveBeenCalledTimes(1)
    const recorded = { status: 'ready', tpm: { usage: 153, limit: 10000000, observedAt: 100000 }, rpm: { usage: 1, limit: 10000, observedAt: 102000 } }
    expect(readSessionRateLimits('a').dashboard).toMatchObject(recorded)
    expect(readSessionRateLimits('b').dashboard).toMatchObject(recorded)
    expect(readSessionRateLimits('a', 'gpt-6.2-sol').dashboard).toMatchObject({ rpm: { usage: 0, limit: 50 } })
    expect(readSessionRateLimits('a', 'gpt-6.2-sol').dashboard?.rpm?.observedAt).toBeUndefined()
    expect(readSessionRateLimits('a', 'bad').dashboard?.tpm).toEqual({ usage: undefined, limit: 50 })
    send('a', 'first')
    await vi.advanceTimersByTimeAsync(quarter - 1)
    expect(collect).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(collect).toHaveBeenCalledTimes(2)
    expect(readSessionRateLimits('a').dashboard).toMatchObject(recorded)
    clearSessionRateLimits('a'); clearSessionRateLimits('b')
    await vi.advanceTimersByTimeAsync(1000)
    send('c', 'second'); await vi.advanceTimersByTimeAsync(0)
    expect(readSessionRateLimits('c').dashboard).toMatchObject(recorded)
    expect(collect).toHaveBeenCalledTimes(2)
    clearSessionRateLimits('c')
    await vi.advanceTimersByTimeAsync(quarter * 2)
    expect(collect).toHaveBeenCalledTimes(2)
  })
  it('isolates projects, cancels work after a route change and discards late responses', async () => {
    let finish!: (models: ReturnType<typeof data>) => void
    collect.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    send('a', 'first'); send('b', 'third')
    await vi.advanceTimersByTimeAsync(0)
    expect(collect.mock.calls.map(([binding]) => binding.projectId)).toEqual(['proj_A', 'proj_B'])
    trackChatRateRoute('a', { provider: 'openai-codex', model: 'gpt-6-luna' })
    await vi.advanceTimersByTimeAsync(0)
    expect(collect.mock.calls[0][1].aborted).toBe(true)
    finish(data()); await vi.advanceTimersByTimeAsync(0)
    expect(readSessionRateLimits('a').dashboard).toBeUndefined()
    expect(readSessionRateLimits('b').dashboard?.status).toBe('ready')
    keys.delete('third')
    expect(readSessionRateLimits('b').dashboard).toBeUndefined()
    await vi.advanceTimersByTimeAsync(quarter)
    expect(collect).toHaveBeenCalledTimes(2)
  })
  it('requests admitted models together on the next refresh when the dashboard truncates its summary', async () => {
    collect.mockResolvedValueOnce({ models: new Map(), truncated: true })
    send('a', 'first')
    trackChatRateRoute('b', { provider: 'openai', apiKeyEntryId: 'second', model: 'gpt-6.2-sol' })
    await vi.advanceTimersByTimeAsync(0)
    expect(collect).toHaveBeenCalledTimes(1)
    expect(collect.mock.calls[0][2]).toEqual([])
    readSessionRateLimits('a', 'display-only')
    await vi.advanceTimersByTimeAsync(quarter)
    expect(collect.mock.calls[1][2]).toEqual(['gpt-6-luna', 'gpt-6.2-sol'])
    expect(readSessionRateLimits('a').dashboard?.tpm?.usage).toBe(153)
    expect(readSessionRateLimits('b').dashboard?.rpm?.usage).toBe(0)
  })
  it('respects dashboard backoff and preserves the last measurement across a transient failure', async () => {
    send('a', 'first'); await vi.advanceTimersByTimeAsync(0)
    collect.mockRejectedValueOnce(new DashboardRateError('rate_limited', 2 * quarter))
    await vi.advanceTimersByTimeAsync(quarter)
    expect(readSessionRateLimits('a').dashboard).toMatchObject({ status: 'rate_limited', tpm: { observedAt: 100000 } })
    send('b', 'second'); await vi.advanceTimersByTimeAsync(quarter)
    expect(collect).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(quarter)
    expect(collect).toHaveBeenCalledTimes(3)
    expect(readSessionRateLimits('b').dashboard?.status).toBe('ready')
  })
  it('reports the observed cause of a failed dashboard read and clears it after recovery', async () => {
    send('a', 'first')
    await vi.advanceTimersByTimeAsync(0)
    collect.mockRejectedValueOnce(new DashboardRateError('authorization_required', undefined, 'http_403'))
    await vi.advanceTimersByTimeAsync(quarter)
    const denied = readSessionRateLimits('a').dashboard
    expect(denied).toMatchObject({ status: 'authorization_required', accessIssue: 'http_403' })
    expect(denied?.tpm).toBeUndefined()
    await vi.advanceTimersByTimeAsync(quarter)
    expect(readSessionRateLimits('a').dashboard).toMatchObject({ status: 'ready', tpm: { usage: 153 } })
    expect(readSessionRateLimits('a').dashboard?.accessIssue).toBeUndefined()
  })
})
