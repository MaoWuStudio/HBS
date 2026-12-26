// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { findCredentialQuotaChannel, type ProviderQuotaReading } from '@shared/providers/providerQuota'

const claudeFiles = vi.hoisted(() => ({ read: vi.fn(), mkdir: vi.fn() }))
const claudeCli = vi.hoisted(() => ({ spawn: vi.fn(), terminate: vi.fn(), resolve: vi.fn(), once: vi.fn(), remove: vi.fn() }))
const quotaRuntime = vi.hoisted(() => ({
  config: { providers: {} as Record<string, unknown> },
  fetch: vi.fn(),
  credentials: vi.fn(),
  accounts: vi.fn(),
  codexFetch: vi.fn(),
  xaiFetch: vi.fn(),
}))

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>()
  return { ...actual, readFileSync: claudeFiles.read, mkdirSync: claudeFiles.mkdir }
})
vi.mock('node:child_process', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: claudeCli.spawn,
}))
vi.mock('../cli/process-utils', async (importOriginal) => ({
  ...await importOriginal<typeof import('../cli/process-utils')>(),
  resolveCliSpawnCommand: claudeCli.resolve,
  terminateChildProcess: claudeCli.terminate,
}))
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  app: { once: claudeCli.once, removeListener: claudeCli.remove },
  net: { fetch: quotaRuntime.fetch },
}).electronMock)
vi.mock('../../config/config-store', () => ({
  loadConfig: () => quotaRuntime.config,
  getProviderApiKeyEntries: (config: { apiKeys?: unknown[] }) => config.apiKeys ?? [],
}))
vi.mock('../auth/provider-auth-store', () => ({
  loadProviderOAuthCredentials: quotaRuntime.credentials,
  listProviderOAuthCredentials: quotaRuntime.accounts,
}))
vi.mock('../auth/openai-codex-oauth-fetch', () => ({ createOpenAICodexOAuthFetch: quotaRuntime.codexFetch }))
vi.mock('../auth/xai-oauth-fetch', () => ({ createXaiOAuthFetch: quotaRuntime.xaiFetch }))

import { readClaudeQuota, readClaudeQuotaCredentials, refreshClaudeQuotaCredentials } from './claude-subscription-usage'
import { fetchProviderQuotaJson, ProviderQuotaError, readCodexQuota, readDeepSeekQuota, readGrokQuota } from './provider-quota-adapters'
import { ProviderQuotaService } from './provider-quota-service'
import { chatRateScope, clearSessionRateLimits, readSessionRateLimits, responseRateObserver, trackChatRateRoute } from './provider-rate-observations'

describe('Claude subscription quota', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    claudeFiles.read.mockReset().mockImplementation(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) })
    claudeCli.resolve.mockImplementation((command, args) => ({ command, args }))
  })
  afterEach(() => { vi.useRealTimers() })

  it('uses only the selected CLI profile and invalidates observations after login replacement', () => {
    claudeFiles.read.mockReturnValue(JSON.stringify({ claudeAiOauth: { accessToken: 'account-a', refreshToken: 'never-copy', expiresAt: 900000 } }))
    const first = readClaudeQuotaCredentials({ CLAUDE_CONFIG_DIR: 'F:/chosen' }, 'F:/unrelated')!
    expect(claudeFiles.read).toHaveBeenCalledWith(path.join('F:/chosen', '.credentials.json'), 'utf8')
    expect(first).not.toHaveProperty('refreshToken')
    claudeFiles.read.mockReturnValue(JSON.stringify({ claudeAiOauth: { accessToken: 'account-b', expiresAt: 900000 } }))
    expect(readClaudeQuotaCredentials({ CLAUDE_CONFIG_DIR: 'F:/chosen' })!.identity).not.toBe(first.identity)
  })

  it('does not borrow another profile or subscription when explicit API credentials are configured', () => {
    expect(readClaudeQuotaCredentials({ CLAUDE_CONFIG_DIR: 'F:/empty-profile' }, 'F:/other-account')).toBeNull()
    expect(claudeFiles.read.mock.calls.every(([filename]) => String(filename).startsWith('F:'))).toBe(true)
    expect(claudeFiles.read.mock.calls.some(([filename]) => String(filename).includes('other-account'))).toBe(false)
    claudeFiles.read.mockClear()
    expect(() => readClaudeQuotaCredentials({ ANTHROPIC_API_KEY: 'api-key' })).toThrow('not_integrated')
    expect(claudeFiles.read).not.toHaveBeenCalled()
  })

  it.skipIf(process.platform !== 'win32')('honors Windows case-insensitive configured CLI variables', () => {
    claudeFiles.read.mockReturnValue(JSON.stringify({ claudeAiOauth: { accessToken: 'selected' } }))
    readClaudeQuotaCredentials({ CLAUDE_CONFIG_DIR: 'F:/old', claude_config_dir: 'F:/selected' })
    expect(claudeFiles.read).toHaveBeenCalledWith(path.join('F:/selected', '.credentials.json'), 'utf8')
    expect(() => readClaudeQuotaCredentials({ anthropic_api_key: 'key' })).toThrow('not_integrated')
  })

  it('reports invalid or expired credentials without trying to refresh the CLI login', async () => {
    claudeFiles.read.mockReturnValue('{ invalid')
    expect(() => readClaudeQuotaCredentials({})).toThrow('credentials_invalid')
    const fetch = vi.fn<typeof globalThis.fetch>()
    await expect(readClaudeQuota(fetch, { access: 'expired', identity: 'login', expiresAt: 99 }, 100)).rejects.toMatchObject({ reason: 'credentials_expired' })
    expect(fetch).not.toHaveBeenCalled()
    await expect(readClaudeQuota(fetch, { access: 'expired', identity: 'login', expiresAt: 99, refreshable: true }, 100)).rejects.toMatchObject({ reason: 'credentials_expired', status: 'refresh_required' })
    expect(claudeCli.spawn).not.toHaveBeenCalled()
  })

  it('cancels a quota read without changing the selected CLI credentials or invoking recovery', async () => {
    const controller = new AbortController()
    const transport = vi.fn<typeof fetch>(async (_url, options) => new Promise<Response>((_resolve, reject) => {
      options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason), { once: true })
    }))
    const credentials = { access: 'fixture-token', identity: 'selected' }
    const pending = readClaudeQuota(transport, credentials, Date.now(), controller.signal)
    const checked = expect(pending).rejects.toThrow('stopped')
    controller.abort(new Error('stopped'))
    await checked
    expect(credentials).toEqual({ access: 'fixture-token', identity: 'selected' })
    expect(claudeCli.spawn).not.toHaveBeenCalled()
  })

  it('lets the installed CLI refresh its own login only on explicit recovery', async () => {
    const child = new EventEmitter()
    claudeFiles.read
      .mockReturnValueOnce(JSON.stringify({ claudeAiOauth: { accessToken: 'old', refreshToken: 'owned-by-cli', expiresAt: 1 } }))
      .mockReturnValue(JSON.stringify({ claudeAiOauth: { accessToken: 'new', refreshToken: 'rotated-by-cli', expiresAt: Date.now() + 3600000 } }))
    claudeCli.spawn.mockImplementation(() => { queueMicrotask(() => child.emit('close', 0)); return child })
    await refreshClaudeQuotaCredentials({ CLAUDE_CONFIG_DIR: 'F:/selected-profile' }, 'F:/owned-probe')
    expect(claudeCli.resolve).toHaveBeenCalledWith('claude', expect.arrayContaining(['--safe-mode', '--print', '/usage', '--no-session-persistence', '--tools', '']))
    expect(claudeCli.spawn).toHaveBeenCalledWith('claude', expect.any(Array), expect.objectContaining({ env: { CLAUDE_CONFIG_DIR: 'F:/selected-profile' }, cwd: 'F:/owned-probe', windowsHide: true, stdio: 'ignore', shell: false }))
    expect(JSON.stringify(claudeCli.spawn.mock.calls)).not.toMatch(/owned-by-cli|rotated-by-cli/u)
    expect(claudeCli.remove).toHaveBeenCalledWith('will-quit', expect.any(Function))
  })

  it('terminates the owned probe on shutdown and keeps failure separate from logout', async () => {
    vi.useFakeTimers()
    const child = new EventEmitter()
    claudeFiles.read.mockReturnValue(JSON.stringify({ claudeAiOauth: { accessToken: 'old', refreshToken: 'refresh', expiresAt: 1 } }))
    claudeCli.spawn.mockReturnValue(child)
    const pending = refreshClaudeQuotaCredentials({}, 'F:/owned-probe')
    const rejected = expect(pending).rejects.toMatchObject({ reason: 'cli_refresh_failed', status: 'refresh_required' })
    claudeCli.once.mock.calls.find(([event]) => event === 'will-quit')![1]()
    await rejected
    expect(claudeCli.terminate).toHaveBeenCalledExactlyOnceWith(child)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('offers CLI recovery when an apparently fresh access token is rejected', async () => {
    await expect(readClaudeQuota(vi.fn(async () => new Response('', { status: 401 })), { access: 'rejected', identity: 'login', refreshable: true })).rejects.toMatchObject({ status: 'refresh_required' })
    expect(claudeCli.spawn).not.toHaveBeenCalled()
  })

  it('reads known windows, tolerates absent windows, and never turns unknown usage into zero', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify({ five_hour: { utilization: 0, resets_at: '2026-09-20T12:00:00Z' }, seven_day: { utilization: 73, resets_at: null }, seven_day_opus: null })))
    const result = await readClaudeQuota(fetch, { access: 'token', identity: 'login' })
    expect(result.windows).toEqual([{ id: 'five_hour', usedPercent: 0, durationSeconds: 18000, resetsAt: Date.parse('2026-09-20T12:00:00Z') }, { id: 'seven_day', usedPercent: 73, durationSeconds: 604800 }])
    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({ Authorization: 'Bearer token' })
    await expect(readClaudeQuota(vi.fn(async () => new Response('{}')), { access: 'token', identity: 'login' })).rejects.toMatchObject({ reason: 'not_reported' })
  })
})

describe('quota request lifetime', () => {
  const quotaRequests = [
    { name: 'DeepSeek', body: { balance_infos: [{ currency: 'CNY', total_balance: '12.00' }] }, read: (fetch: typeof globalThis.fetch, signal?: AbortSignal) => readDeepSeekQuota(fetch, 'fixture-key', signal) },
    { name: 'Codex', body: { rate_limit: { primary_window: { used_percent: 10 } } }, read: readCodexQuota },
    { name: 'Grok', body: { config: { creditUsagePercent: 10, prepaidBalance: {} } }, read: (fetch: typeof globalThis.fetch, signal?: AbortSignal) => readGrokQuota(fetch, undefined, signal) },
  ]
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  it('uses the longest applicable reset header without retrying on every UI refresh', async () => {
    const fetch = vi.fn(async () => new Response('', { status: 429, headers: { 'retry-after-ms': '500', 'x-ratelimit-remaining-requests': '0', 'x-ratelimit-reset-requests': '2m3.5s', 'x-ratelimit-remaining-tokens': '12', 'x-ratelimit-reset-tokens': '1h' } }))
    await expect(fetchProviderQuotaJson('https://quota.test', fetch)).rejects.toMatchObject({ reason: 'rate_limited', retryAfterMs: 123500 })
    expect(fetch).toHaveBeenCalledOnce()
  })
  it.each(quotaRequests)('accepts a slow valid $name response without a local deadline', async ({ body, read }) => {
    vi.useFakeTimers()
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('deadline', 'TimeoutError')), ms)
      return controller.signal
    })
    const transport = vi.fn<typeof fetch>(async (_url, init) => await new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(Response.json(body)), 60_000)
      init?.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal?.reason) }, { once: true })
    }))
    const pending = read(transport)
    await vi.advanceTimersByTimeAsync(60_001)
    expect(await pending).toMatchObject({ balances: expect.any(Array), windows: expect.any(Array) })
    expect(transport).toHaveBeenCalledOnce()
  })
  it.each(quotaRequests)('passes cancellation through the $name request without a network-error disguise', async ({ read }) => {
    const controller = new AbortController()
    const transport = vi.fn<typeof fetch>(async (_url, init) => await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    }))
    const pending = read(transport, controller.signal)
    const checked = expect(pending).rejects.toThrow('caller stopped')
    controller.abort(new Error('caller stopped'))
    await checked
    expect(transport).toHaveBeenCalledOnce()
  })
  it('honors an explicit caller deadline and cancellation while reading a response body', async () => {
    const timeout = AbortSignal.timeout(10)
    const pending = fetchProviderQuotaJson('https://quota.test', async (_url, init) => await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true })
    }), undefined, timeout)
    await expect(pending).rejects.toMatchObject({ name: 'TimeoutError' })
    const controller = new AbortController()
    const body = fetchProviderQuotaJson('https://quota.test', async () => new Response(new ReadableStream({
      start(stream) {
        controller.signal.addEventListener('abort', () => stream.error(controller.signal.reason), { once: true })
      },
    })), undefined, controller.signal)
    const checked = expect(body).rejects.toThrow('body stopped')
    await Promise.resolve(); await Promise.resolve()
    controller.abort(new Error('body stopped'))
    await checked
    const transport = vi.fn<typeof fetch>()
    await expect(readCodexQuota(transport, controller.signal)).rejects.toThrow('body stopped')
    expect(transport).not.toHaveBeenCalled()
  })
})

describe('provider quota readback', () => {
  const json = (value: unknown) => vi.fn<typeof globalThis.fetch>(async () => new Response(JSON.stringify(value)))
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

  it('preserves currency and decimal precision, including a real zero', async () => {
    const fetch = json({ is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '19.38', granted_balance: '0.00', topped_up_balance: '19.38' }, { currency: 'USD', total_balance: '0.00' }] })
    const reading = await readDeepSeekQuota(fetch, 'secret-key')
    expect(reading.balances).toEqual([{ id: 'CNY', currency: 'CNY', amount: '19.38', granted: '0.00', paid: '19.38' }, { id: 'USD', currency: 'USD', amount: '0.00' }])
    expect(fetch).toHaveBeenCalledWith('https://api.deepseek.com/user/balance', expect.objectContaining({ headers: { Authorization: 'Bearer secret-key' }, redirect: 'error' }))
    expect(JSON.stringify(reading)).not.toContain('secret-key')
  })
  it('keeps DeepSeek currencies stable when successive responses change their order', async () => {
    const balances = [{ currency: 'CNY', total_balance: '90.10' }, { currency: 'USD', total_balance: '0.00' }]
    const transport = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(json({ is_available: true, balance_infos: balances }))
      .mockImplementationOnce(json({ is_available: true, balance_infos: [...balances].reverse() }))
    const first = await readDeepSeekQuota(transport, 'key')
    const refreshed = await readDeepSeekQuota(transport, 'key')
    expect(refreshed).toEqual(first)
    expect(refreshed.balances.map(balance => [balance.currency, balance.amount])).toEqual([['CNY', '90.10'], ['USD', '0.00']])
  })
  it('keeps Codex primary windows as weekly when reported weekly, and credits as credits', async () => {
    const reading = await readCodexQuota(json({ plan_type: 'pro', rate_limit: { primary_window: { used_percent: 62, limit_window_seconds: 604800, reset_at: 1789806886 }, secondary_window: null }, credits: { balance: '0', has_credits: false, unlimited: false } }))
    expect(reading.windows).toEqual([{ id: 'codex:primary_window', usedPercent: 62, durationSeconds: 604800, resetsAt: 1789806886000 }])
    expect(reading.balances).toEqual([{ id: 'extra_credits', amount: '0', unit: 'credits' }])
  })
  it('retains separate Codex pools and unknown fields without inventing usage', async () => {
    const reading = await readCodexQuota(json({ rate_limit: { primary_window: { used_percent: 0, limit_window_seconds: 18000 } }, additional_rate_limits: [{ limit_name: 'Astra', metered_feature: 'astra', rate_limit: { secondary_window: { used_percent: 104, limit_window_seconds: 604800 } } }], credits: { unlimited: true, balance: null } }))
    expect(reading.windows.map(window => window.usedPercent)).toEqual([0, 104])
    expect(reading.balances).toEqual([])
    expect(reading.unlimitedCredits).toBe(true)
    await expect(readCodexQuota(json({ rate_limit: null, credits: null }))).rejects.toMatchObject({ reason: 'not_reported' })
  })
  it('reports enterprise spend_control reached state and optional individual limits', async () => {
    const reachedOnly = await readCodexQuota(json({ plan_type: 'enterprise_cbp_usage_based', rate_limit: null, additional_rate_limits: null, credits: null, spend_control: { reached: true, individual_limit: null } }))
    expect(reachedOnly).toEqual({ windows: [], balances: [], plan: 'enterprise_cbp_usage_based', spendControlReached: true })
    const withIndividual = await readCodexQuota(json({ plan_type: 'enterprise_cbp_usage_based', rate_limit: null, credits: null, spend_control: { reached: false, individual_limit: { unit: 'usd', limit: '25000', used: '8000', remaining: '17000', used_percent: 32, remaining_percent: 68, reset_at: 789 } } }))
    expect(withIndividual).toEqual({ windows: [{ id: 'codex:spend_control', usedPercent: 32, resetsAt: 789000 }], balances: [], plan: 'enterprise_cbp_usage_based', spendControlReached: false })
    await expect(readCodexQuota(json({ plan_type: 'enterprise_cbp_usage_based', rate_limit: null, credits: null, spend_control: { reached: false, individual_limit: null } }))).rejects.toMatchObject({ reason: 'not_reported' })
  })
  it('reads Grok included subscription separately from zero purchased credits', async () => {
    const fetch = json({ config: { creditUsagePercent: 4, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', end: '2026-09-20T10:51:50Z' }, prepaidBalance: {}, isUnifiedBillingUser: true } })
    const reading = await readGrokQuota(fetch, 'user-id')
    expect(reading.windows[0]).toMatchObject({ usedPercent: 4, durationSeconds: 604800, resetsAt: Date.parse('2026-09-20T10:51:50Z') })
    expect(reading.balances[0]).toEqual({ id: 'purchased_credits', currency: 'USD', amount: '0.00' })
    expect(fetch.mock.calls[0][1]?.headers).toMatchObject({ 'x-userid': 'user-id', 'X-XAI-Token-Auth': 'xai-grok-cli' })
  })
  it('keeps Grok legacy billing and cent precision compatible', async () => {
    const reading = await readGrokQuota(json({ config: { monthlyLimit: { val: '10000' }, used: { val: '2500' }, prepaidBalance: { val: '900719925474099399' } } }))
    expect(reading.windows[0].usedPercent).toBe(25)
    expect(reading.balances[0].amount).toBe('9007199254740993.99')
  })
  it.each([[401, 'sign_in_required'], [403, 'forbidden'], [503, 'upstream']] as const)('categorizes HTTP %s without exposing the response body', async (status, reason) => {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('private upstream body', { status }))
    await expect(readCodexQuota(fetch)).rejects.toMatchObject({ reason, message: reason })
  })
  it('respects Retry-After and rejects unusable balances', async () => {
    await expect(fetchProviderQuotaJson('https://example.test', vi.fn(async () => new Response('', { status: 429, headers: { 'Retry-After': '120' } })))).rejects.toMatchObject({ reason: 'rate_limited', retryAfterMs: 120000 })
    await expect(readDeepSeekQuota(json({ balance_infos: [{ currency: 'CNY' }] }), 'key')).rejects.toMatchObject({ reason: 'invalid_response' })
    await expect(readGrokQuota(json({ config: null }))).rejects.toMatchObject({ reason: 'invalid_response' })
  })
})

describe('Main provider quota owner', () => {
  const reading = (amount: string): ProviderQuotaReading => ({ balances: [{ id: 'CNY', currency: 'CNY', amount }], windows: [] })
  type QuotaQuery = ReturnType<NonNullable<ConstructorParameters<typeof ProviderQuotaService>[0]>>[number]['query']
  const source = (identity: string, query: QuotaQuery) => ({ id: 'provider', provider: 'deepseek', identity, name: identity, source: 'deepseek_balance' as const, query })
  const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(yes => { resolve = yes }); return { promise, resolve } }

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('ANTHROPIC_API_KEY', '')
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', '')
    vi.stubEnv('ANTHROPIC_BASE_URL', '')
    claudeFiles.read.mockReset().mockImplementation(() => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) })
    quotaRuntime.config.providers = {}
    quotaRuntime.credentials.mockReturnValue(null)
    quotaRuntime.accounts.mockImplementation((provider: string) => { const credentials = quotaRuntime.credentials(provider); return credentials ? [credentials] : [] })
  })
  afterEach(() => { vi.unstubAllEnvs() })

  it('binds only explicitly grouped Token Plan keys to a stable subscription or seat without estimating credits', async () => {
    const baseUrl = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/'
    const apiKeys = [
      { id: 'a', apiKey: 'secret-a', quotaGroup: 'personal' },
      { id: 'b', apiKey: 'secret-b', quotaGroup: 'personal', baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic' },
      { id: 'c', apiKey: 'secret-c', quotaGroup: 'team' },
      { id: 'd', apiKey: 'secret-d', quotaGroup: 'personal', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
      { id: 'e', apiKey: 'secret-e' },
    ]
    quotaRuntime.config.providers = { qwen: { baseUrl, apiKeys } }
    const owner = new ProviderQuotaService()
    const read = async () => (await owner.read({ provider: 'qwen' })).channels
    const rows = await read()
    expect(rows).toHaveLength(4)
    const group = findCredentialQuotaChannel(rows, 'qwen', 'a', 'key')!
    expect(group).toMatchObject({ credentialIds: ['a', 'b'], status: 'not_integrated' })
    expect(group.reading).toBeUndefined()
    expect(findCredentialQuotaChannel(rows, 'qwen', 'b', 'key')).toBe(group)
    quotaRuntime.config.providers.openai = { baseUrl, apiKeys: apiKeys.slice(0, 2) }
    expect((await owner.read({ provider: 'openai' })).channels).toMatchObject([{ credentialIds: ['a', 'b'], source: 'none' }])
    apiKeys[0]!.apiKey = 'replacement'
    expect((await read())[0]?.id).toBe(group.id)
    apiKeys.shift()
    expect((await read())[0]).toMatchObject({ id: group.id, credentialIds: ['b'] })
    quotaRuntime.config.providers.qwen = { baseUrl, apiKeys, protocolAdapterId: 'third-party' }
    expect((await read()).every(row => !row.credentialIds)).toBe(true)
    expect(quotaRuntime.fetch).not.toHaveBeenCalled()
    owner.stop()
  })

  it('publishes each channel independently while a slow balance remains pending', async () => {
    const fast = deferred<ProviderQuotaReading>(), slow = deferred<ProviderQuotaReading>()
    const fastQuery = vi.fn(() => fast.promise), slowQuery = vi.fn(() => slow.promise)
    const owner = new ProviderQuotaService(() => [source('a', fastQuery), { ...source('b', slowQuery), id: 'slow', provider: 'google' }], () => 1000)
    const changed = vi.fn(), stop = owner.subscribe(changed)
    const initial = await owner.read({ mode: 'background' })
    expect(initial.channels).toMatchObject([{ status: 'loading', refreshing: true }, { status: 'loading', refreshing: true }])
    expect(initial.channels.every(channel => channel.observedAt === undefined)).toBe(true)
    fast.resolve(reading('12'))
    await owner.read({ provider: 'deepseek' })
    expect(changed).toHaveBeenCalledExactlyOnceWith('deepseek')
    const partial = await owner.read({ mode: 'cached' })
    expect(partial.channels).toMatchObject([{ status: 'ready', refreshing: false, reading: reading('12') }, { status: 'loading', refreshing: true }])
    expect(fastQuery).toHaveBeenCalledOnce(); expect(slowQuery).toHaveBeenCalledOnce()
    slow.resolve(reading('8'))
    await owner.read({ provider: 'google' })
    expect(changed).toHaveBeenLastCalledWith('google')
    expect((await owner.read({ mode: 'cached' })).channels.every(channel => !channel.refreshing)).toBe(true)
    stop()
    await owner.read({ force: true, provider: 'deepseek' })
    expect(changed).toHaveBeenCalledTimes(2)
  })
  it('keeps old balances and observation times while refreshing only the requested channel', async () => {
    let now = 1000
    const pending = deferred<ProviderQuotaReading>()
    const query = vi.fn<QuotaQuery>().mockResolvedValueOnce(reading('10')).mockImplementationOnce(() => pending.promise)
    const other = vi.fn(async () => reading('3'))
    const owner = new ProviderQuotaService(() => [source('a', query), { ...source('b', other), id: 'other', provider: 'xai' }], () => now)
    await owner.read(); now = 61001
    const waiting = await owner.read({ mode: 'background', provider: 'deepseek', force: true })
    expect(waiting.channels[0]).toMatchObject({ observedAt: 1000, reading: reading('10'), refreshing: true })
    expect(other).toHaveBeenCalledOnce()
    const shared = await owner.read({ mode: 'cached' })
    expect(shared.channels[1]).toMatchObject({ observedAt: 1000, reading: reading('3'), refreshing: false })
    pending.resolve(reading('9'))
    await owner.read({ provider: 'deepseek' })
    expect((await owner.read({ mode: 'cached' })).channels[0]).toMatchObject({ observedAt: 61001, refreshing: false, reading: reading('9') })
  })
  it('reduces UI web captures without extending the credential pool freshness or blocking manual refresh', async () => {
    let now = 1000
    const query = vi.fn(async () => reading('10'))
    const owner = new ProviderQuotaService(() => [{ ...source('web', query), provider: 'google', source: 'google_web' }], () => now)
    await owner.read()
    now += 61000
    await owner.read({ mode: 'background' })
    expect(query).toHaveBeenCalledOnce()
    expect(owner.peek('google').channels[0].nextRefreshAt).toBeLessThan(now)
    await owner.read({ provider: 'google' })
    expect(query).toHaveBeenCalledTimes(2)
    await owner.read({ mode: 'background', provider: 'google', force: true })
    expect(query).toHaveBeenCalledTimes(3)
  })
  it('cached UI reads remove obsolete identities without initiating a probe', async () => {
    const fresh = vi.fn(async () => reading('2'))
    let sources = [source('old', async () => reading('999'))]
    const owner = new ProviderQuotaService(() => sources)
    await owner.read()
    const oldId = owner.peekUsageBalances('deepseek').channels[0].id
    sources = [source('new', fresh)]
    expect(owner.peekUsageBalances('deepseek').channels).toEqual([])
    expect((await owner.read({ mode: 'cached' })).channels).toEqual([])
    expect(fresh).not.toHaveBeenCalled()
    await owner.read({ mode: 'background' })
    expect(fresh).toHaveBeenCalledOnce()
    await owner.read()
    expect(owner.peekUsageBalances('deepseek').channels[0].id).not.toBe(oldId)
  })
  it('cancels the old account request when credentials change without publishing its late result', async () => {
    let oldSignal: AbortSignal | undefined
    const old = deferred<ProviderQuotaReading>()
    let sources = [source('old', signal => { oldSignal = signal; return old.promise })]
    const owner = new ProviderQuotaService(() => sources)
    const changed = vi.fn()
    owner.subscribe(changed)
    await owner.read({ mode: 'background' })
    sources = [source('new', async () => reading('3'))]
    expect((await owner.read({ mode: 'cached' })).channels).toEqual([])
    expect(oldSignal?.aborted).toBe(true)
    old.resolve(reading('999'))
    await owner.read()
    expect(owner.peek('deepseek').channels[0]).toMatchObject({ reading: reading('3'), status: 'ready' })
    expect(changed).toHaveBeenCalledExactlyOnceWith('deepseek')
  })
  it('cancels removed channels and aborts outstanding HTTP reads when the owner stops', async () => {
    let requestSignal: AbortSignal | undefined
    const pending: QuotaQuery = signal => new Promise((_resolve, reject) => {
      requestSignal = signal
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
    })
    let sources = [source('current', pending)]
    const owner = new ProviderQuotaService(() => sources)
    const changed = vi.fn()
    owner.subscribe(changed)
    await owner.read({ mode: 'background' })
    sources = []
    expect((await owner.read({ mode: 'cached' })).channels).toEqual([])
    expect(requestSignal?.aborted).toBe(true)
    sources = [source('current', pending)]
    const readingPromise = owner.read()
    const checked = expect(readingPromise).rejects.toMatchObject({ name: 'AbortError' })
    owner.stop()
    await checked
    expect(requestSignal?.aborted).toBe(true)
    expect(changed).not.toHaveBeenCalled()
    await expect(owner.read()).rejects.toMatchObject({ name: 'AbortError' })
  })
  it('forwards account-scoped lifetime cancellation to the configured quota transport', async () => {
    quotaRuntime.config.providers = { deepseek: { apiKeys: [{ id: 'key', apiKey: 'fixture-key' }] } }
    let requestSignal: AbortSignal | null | undefined
    quotaRuntime.fetch.mockImplementation(async (_url, options) => new Promise((_resolve, reject) => {
      requestSignal = options.signal
      requestSignal!.addEventListener('abort', () => reject(requestSignal!.reason), { once: true })
    }))
    const owner = new ProviderQuotaService()
    const pending = owner.read()
    const checked = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(requestSignal?.aborted).toBe(false)
    owner.stop()
    await checked
    expect(requestSignal?.aborted).toBe(true)
  })
  it('reads each OAuth account through its own bound transport without exposing credentials', async () => {
    quotaRuntime.config.providers = { 'openai-codex': { authType: 'oauth', oauthAccounts: [{ id: 'second', name: 'Backup', enabled: true }] } }
    quotaRuntime.accounts.mockReturnValue([{ provider: 'openai-codex', credentialId: 'first', access: 'private-first' }, { provider: 'openai-codex', credentialId: 'second', access: 'private-second' }])
    quotaRuntime.codexFetch.mockImplementation(({ credentialId }: { credentialId: string }) => async () => new Response(JSON.stringify({ rate_limit: { primary_window: { used_percent: credentialId === 'first' ? 10 : 40 } } }), { status: 200 }))
    const snapshot = await new ProviderQuotaService().read({ provider: 'openai-codex' })
    expect(snapshot.channels.map(channel => [channel.id, channel.reading?.windows[0].usedPercent])).toEqual([['openai-codex:oauth:first', 10], ['openai-codex:oauth:second', 40]])
    expect(snapshot.channels[1].name).toBe('Backup')
    expect(JSON.stringify(snapshot)).not.toContain('private-')
  })
  it('does not enumerate other providers when selecting one credential pool', async () => {
    quotaRuntime.config.providers = { deepseek: { apiKeys: [] }, 'openai-codex': { authType: 'oauth' }, google: { apiKeys: [] } }
    const quotaSources = vi.fn(() => [])
    const owner = new ProviderQuotaService(undefined, Date.now, undefined, { quotaSources })
    owner.peek('deepseek')
    await owner.read({ provider: 'deepseek' })
    expect(quotaRuntime.accounts).not.toHaveBeenCalled()
    expect(quotaSources).not.toHaveBeenCalled()
    await owner.read({ mode: 'cached' })
    expect(quotaRuntime.accounts).toHaveBeenCalledWith('openai-codex')
    expect(quotaSources).toHaveBeenCalledOnce()
  })
  it('keeps healthy quota channels when a subscription vault cannot be read', async () => {
    quotaRuntime.config.providers = { xai: { authType: 'oauth', activeOAuthCredentialId: 'saved-account' }, 'openai-codex': { authType: 'oauth' } }
    const saved = structuredClone(quotaRuntime.config.providers)
    quotaRuntime.accounts.mockImplementation((provider: string) => {
      if (provider === 'xai') throw new Error('private vault failure')
      return [{ provider, credentialId: 'healthy', access: 'private-token' }]
    })
    quotaRuntime.codexFetch.mockImplementation(() => async () => new Response(JSON.stringify({ rate_limit: { primary_window: { used_percent: 20 } } }), { status: 200 }))
    const snapshot = await new ProviderQuotaService().read({ force: true })
    expect(snapshot.channels).toMatchObject([
      { id: 'xai', status: 'unavailable', reason: 'credential_store_unavailable' },
      { id: 'openai-codex:oauth:healthy', status: 'ready', reading: { windows: [{ usedPercent: 20 }] } },
    ])
    expect(quotaRuntime.xaiFetch).not.toHaveBeenCalled()
    expect(quotaRuntime.config.providers).toEqual(saved)
    expect(JSON.stringify(snapshot)).not.toMatch(/private vault failure|private-token/u)
  })
  it('preserves a web observation timestamp and unavailable refresh state through the public quota read', async () => {
    const owner = new ProviderQuotaService(() => [{ ...source('web-account', async () => reading('11.17')), query: async () => ({ reading: reading('11.17'), observedAt: 1000, staleReason: 'google_billing_unavailable' as const }), provider: 'google', source: 'google_web' }], () => 9000)
    expect((await owner.read({ provider: 'google' })).channels[0]).toMatchObject({ status: 'stale', observedAt: 1000, checkedAt: 9000, reading: reading('11.17') })
  })
  it('maps a shared Google account once and marks only unmatched enabled keys as awaiting billing', async () => {
    quotaRuntime.config.providers = {
      google: {
        apiKeys: [
          { id: 'one', apiKey: 'private-one' }, { id: 'two', apiKey: 'private-two' },
          { id: 'unbound', apiKey: 'private-unbound' }, { id: 'paused', apiKey: 'private-paused', enabled: false },
        ],
      },
    }
    const observed = { reading: { windows: [], balances: [{ id: 'prepaid', currency: 'USD', amount: '11.17' }] }, observedAt: 1000 }
    const query = vi.fn(async () => observed)
    const accounts = [{ id: 'google:billing:account', provider: 'google', name: 'Gemini', source: 'google_web' as const, identity: 'current-binding', credentialIds: ['one', 'two'], billingUrl: 'https://aistudio.google.com/billing', seedObservation: observed, query }]
    const owner = new ProviderQuotaService(undefined, () => 1000, undefined, { quotaSources: () => accounts })
    const snapshot = await owner.read({ provider: 'google' })
    expect(snapshot.channels).toHaveLength(2)
    const account = snapshot.channels[0]
    expect(account).toMatchObject({ credentialIds: ['one', 'two'], reading: observed.reading })
    expect(snapshot.channels[1]).toMatchObject({ credentialIds: ['unbound'], status: 'connection_required', reason: 'google_billing_not_connected' })
    expect(findCredentialQuotaChannel(snapshot.channels, 'google', 'one', 'key')).toBe(account)
    expect(findCredentialQuotaChannel(snapshot.channels, 'google', 'two', 'key')).toBe(account)
    expect(findCredentialQuotaChannel(snapshot.channels, 'google', 'paused', 'key')).toBeUndefined()
    expect(findCredentialQuotaChannel(snapshot.channels, 'other', 'one', 'key')).toBeUndefined()
    expect(query).not.toHaveBeenCalled()
    expect(quotaRuntime.fetch).not.toHaveBeenCalled()
    expect(JSON.stringify(snapshot)).not.toContain('private-')
    accounts[0] = { ...accounts[0], identity: 'after-key-replacement', credentialIds: ['two'] }
    const replaced = await owner.read({ provider: 'google' })
    expect(findCredentialQuotaChannel(replaced.channels, 'google', 'one', 'key')).toMatchObject({ status: 'connection_required', credentialIds: ['one', 'unbound'] })
    expect(findCredentialQuotaChannel(replaced.channels, 'google', 'one', 'key')?.reading).toBeUndefined()
    expect(findCredentialQuotaChannel(replaced.channels, 'google', 'two', 'key')?.reading).toEqual(observed.reading)
  })
  it('reuses new billing observations immediately without a second capture or changing credential ownership', async () => {
    let observed = { reading: reading('11.17'), observedAt: 1000 }, now = 1000
    const query = vi.fn(async () => { observed = { reading: reading('8.00'), observedAt: ++now }; return observed })
    const owner = new ProviderQuotaService(() => [{ ...source('same-binding', query), provider: 'google', source: 'google_web', credentialIds: ['key'], seedObservation: observed }], () => now)
    expect((await owner.read()).channels[0]).toMatchObject({ observedAt: 1000, reading: reading('11.17') })
    observed = { reading: reading('10.00'), observedAt: ++now }
    expect(owner.peek('google').channels[0]).toMatchObject({ observedAt: 1001, reading: reading('10.00') })
    expect((await owner.read()).channels[0].reading).toEqual(reading('10.00'))
    expect(query).not.toHaveBeenCalled()
    expect((await owner.read({ force: true })).channels[0]).toMatchObject({ reading: reading('8.00'), observedAt: 1002 })
    expect(query).toHaveBeenCalledOnce()
  })
  it('does not let a pending older quota query overwrite a newer billing-page capture', async () => {
    const pending = deferred<{ reading: ProviderQuotaReading; observedAt: number }>()
    let observed = { reading: reading('11.17'), observedAt: 1000 }
    const query = vi.fn(() => pending.promise)
    const owner = new ProviderQuotaService(() => [{ ...source('binding', query), provider: 'google', source: 'google_web', seedObservation: observed }], () => 3000)
    const request = owner.read({ force: true })
    observed = { reading: reading('9.00'), observedAt: 2000 }
    expect(owner.peek('google').channels[0].reading).toEqual(reading('9.00'))
    pending.resolve({ reading: reading('10.00'), observedAt: 1500 })
    expect((await request).channels[0]).toMatchObject({ observedAt: 2000, reading: reading('9.00') })
    expect(query).toHaveBeenCalledOnce()
  })
  it('shares observations with the overview while querying only the selected provider and preserving separate keys', async () => {
    const first = vi.fn(async () => reading('1')), second = vi.fn(async () => reading('2')), other = vi.fn(async () => reading('3'))
    const owner = new ProviderQuotaService(() => [source('first', first), { ...source('second', second), id: 'second' }, { ...source('other', other), id: 'other', provider: 'xai' }])
    expect((await owner.read({ provider: 'deepseek' })).channels.map(channel => channel.reading?.balances[0].amount)).toEqual(['1', '2'])
    expect(other).not.toHaveBeenCalled()
    await owner.read({ provider: 'xai' })
    await owner.read()
    expect(first).toHaveBeenCalledOnce(); expect(second).toHaveBeenCalledOnce(); expect(other).toHaveBeenCalledOnce()
    expect((await owner.read({ provider: 'removed-provider' })).channels).toEqual([])
  })
  it('keeps the provider filter when a pending popup read encounters a replaced account', async () => {
    const gate = deferred<ProviderQuotaReading>(), other = vi.fn(async () => reading('3'))
    let selected = source('old', () => gate.promise)
    const owner = new ProviderQuotaService(() => [selected, { ...source('other', other), id: 'other', provider: 'xai' }])
    const pending = owner.read({ provider: 'deepseek' })
    selected = source('new', async () => reading('8'))
    gate.resolve(reading('999'))
    expect((await pending).channels).toMatchObject([{ provider: 'deepseek', reading: reading('8') }])
    expect(other).not.toHaveBeenCalled()
  })
  it('coalesces concurrent refreshes and caches the provider observation with its timestamp', async () => {
    let now = 1000
    const gate = deferred<ProviderQuotaReading>(), query = vi.fn(() => gate.promise)
    const owner = new ProviderQuotaService(() => [source('a', query)], () => now)
    const first = owner.read(), second = owner.read({ force: true })
    expect(query).toHaveBeenCalledOnce()
    gate.resolve(reading('0.00'))
    expect((await first).channels[0]).toMatchObject({ status: 'ready', observedAt: 1000, reading: reading('0.00') })
    await second; now = 2000; await owner.read()
    expect(query).toHaveBeenCalledOnce()
  })
  it('keeps a timestamped value through network failure but removes it on rejected authorization', async () => {
    let now = 1000
    const query = vi.fn<() => Promise<ProviderQuotaReading>>().mockResolvedValueOnce(reading('19.38')).mockRejectedValueOnce(new ProviderQuotaError('network')).mockRejectedValueOnce(new ProviderQuotaError('sign_in_required', 'sign_in_required'))
    const owner = new ProviderQuotaService(() => [source('a', query)], () => now)
    await owner.read(); now = 61001
    expect((await owner.read()).channels[0]).toMatchObject({ status: 'stale', reason: 'network', observedAt: 1000, checkedAt: 61001 })
    const last = (await owner.read({ force: true })).channels[0]
    expect(last.status).toBe('sign_in_required'); expect(last.reading).toBeUndefined()
  })
  it('discards late data from a replaced login for every concurrent reader', async () => {
    const old = deferred<ProviderQuotaReading>(), fresh = vi.fn(async () => reading('8.00'))
    let sources = [source('old-account', () => old.promise)]
    const owner = new ProviderQuotaService(() => sources)
    const pending = owner.read()
    sources = [source('new-account', fresh)]
    const latest = await owner.read()
    old.resolve(reading('999.00'))
    expect((await pending).channels).toEqual(latest.channels)
    expect(fresh).toHaveBeenCalledOnce()
    expect(JSON.stringify(latest)).not.toContain('999.00')
  })
  it('honors server retry timing even for manual refresh and keeps other providers usable', async () => {
    let now = 0
    const limited = vi.fn<() => Promise<ProviderQuotaReading>>().mockRejectedValueOnce(new ProviderQuotaError('rate_limited', 'unavailable', 120000)).mockResolvedValue(reading('2'))
    const owner = new ProviderQuotaService(() => [source('limited', limited), { ...source('healthy', async () => reading('3')), id: 'healthy' }], () => now)
    expect((await owner.read()).channels.map(item => item.status)).toEqual(['unavailable', 'ready'])
    now = 61000; await owner.read({ force: true }); expect(limited).toHaveBeenCalledOnce()
    now = 120001; expect((await owner.read()).channels[0].status).toBe('ready')
  })
  it('resolves real configured sources without sending Gemini or gateway keys to billing endpoints', async () => {
    quotaRuntime.config.providers = {
      deepseek: { displayName: 'DS', baseUrl: 'https://api.deepseek.com', apiKeys: [{ id: 'a', name: 'A', apiKey: 'ds-secret' }] },
      google: { apiKeys: [{ id: 'b', name: 'B', apiKey: 'google-secret' }] },
      custom: { baseUrl: 'https://private.example', apiKeys: [{ id: 'c', name: 'C', apiKey: 'private-secret' }] },
    }
    quotaRuntime.fetch.mockResolvedValue(new Response(JSON.stringify({ balance_infos: [{ currency: 'CNY', total_balance: '19.38' }] })))
    const result = await new ProviderQuotaService().read()
    expect(result.channels.map(item => item.status)).toEqual(['ready', 'not_integrated', 'not_integrated'])
    expect(quotaRuntime.fetch).toHaveBeenCalledOnce()
    expect(JSON.stringify(result)).not.toMatch(/ds-secret|google-secret|private-secret/u)
  })
  it('queries a selected subscription through its pinned Host OAuth transport', async () => {
    quotaRuntime.config.providers = { 'openai-codex': { authType: 'oauth' } }
    quotaRuntime.credentials.mockReturnValue({ credentialId: 'owner', access: 'private', provider: 'openai-codex' })
    const fetch = vi.fn(async () => new Response(JSON.stringify({ rate_limit: { primary_window: { used_percent: 11 } } })))
    quotaRuntime.codexFetch.mockReturnValue(fetch)
    const result = await new ProviderQuotaService().read()
    expect(quotaRuntime.codexFetch).toHaveBeenCalledWith({ credentialId: 'owner' })
    expect(result.channels[0].reading?.windows[0].usedPercent).toBe(11)
    expect(JSON.stringify(result)).not.toContain('private')
  })
  it('coalesces explicit CLI recovery, rereads its new credentials, and never repairs during polling', async () => {
    let fresh = false
    const gate = deferred<void>()
    const recover = vi.fn(async () => { await gate.promise; fresh = true })
    const sources = () => [{ ...source(fresh ? 'new' : 'old', async () => { if (!fresh) throw new ProviderQuotaError('credentials_expired', 'refresh_required'); return reading('3') }), id: 'claude-code', recovery: 'claude_cli_refresh' as const }]
    const owner = new ProviderQuotaService(sources, Date.now, recover)
    expect((await owner.read()).channels[0].status).toBe('refresh_required')
    expect(recover).not.toHaveBeenCalled()
    const first = owner.refreshClaude(), second = owner.refreshClaude()
    expect(recover).toHaveBeenCalledOnce()
    gate.resolve()
    expect((await first).channels[0].status).toBe('ready')
    expect((await second).channels[0].name).toBe('new')
  })
  it('reports CLI recovery failures on the affected row without losing other balances', async () => {
    const owner = new ProviderQuotaService(() => [
      { ...source('claude', async () => { throw new ProviderQuotaError('credentials_expired', 'refresh_required') }), id: 'claude-code' },
      source('ds', async () => reading('9')),
    ], Date.now, async () => { throw new ProviderQuotaError('cli_refresh_unavailable', 'refresh_required') })
    const result = await owner.refreshClaude()
    expect(result.channels[0]).toMatchObject({ reason: 'cli_refresh_unavailable', status: 'refresh_required' })
    expect(result.channels[1]).toMatchObject({ status: 'ready', reading: reading('9') })
  })
  it('finishes safely if the CLI login is no longer configured when recovery fails', async () => {
    const owner = new ProviderQuotaService(() => [], Date.now, async () => { throw new ProviderQuotaError('sign_in_required', 'sign_in_required') })
    await expect(owner.refreshClaude()).resolves.toMatchObject({ channels: [] })
  })
})

describe('per-session provider rate headers', () => {
  it('shows only the active OpenAI key when the dashboard is unbound, including after a sampling-time credential change', () => {
    const sessionId = 'openai-unbound-rate-fallback'
    const route = { provider: 'openai', model: 'gpt-6-luna', apiKeyEntryId: 'first' }
    const second = { ...route, apiKeyEntryId: 'second' }
    const rate = (remaining: string) => new Headers({ 'x-ratelimit-limit-requests': '25', 'x-ratelimit-remaining-requests': remaining })
    try {
      trackChatRateRoute(sessionId, route)
      const firstResponse = responseRateObserver(chatRateScope(route, sessionId))
      firstResponse(rate('23'), 200)
      expect(readSessionRateLimits(sessionId).chat?.credentialId).toBe('first')
      trackChatRateRoute(sessionId, second)
      expect(readSessionRateLimits(sessionId).chat).toBeUndefined()
      const secondResponse = responseRateObserver(chatRateScope(second, sessionId))
      secondResponse(rate('17'), 200)
      firstResponse(rate('22'), 200)
      expect(readSessionRateLimits(sessionId)).toMatchObject({ chat: { credentialId: 'second', buckets: [{ metric: 'RPM', remaining: 17 }] } })
      responseRateObserver(chatRateScope(route, sessionId))(rate('0'), 200)
      secondResponse(rate('16'), 200)
      expect(readSessionRateLimits(sessionId)).toMatchObject({ chat: { credentialId: 'first', buckets: [{ metric: 'RPM', remaining: 0 }] } })
    } finally { clearSessionRateLimits(sessionId) }
  })

  it('reads native Anthropic request, input and output token limits independently', () => {
    const id = 'anthropic-header-regression'
    responseRateObserver({ sessionId: id, provider: 'anthropic', model: 'claude' })(new Headers({
      'anthropic-ratelimit-requests-limit': '50', 'anthropic-ratelimit-requests-remaining': '0',
      'anthropic-ratelimit-requests-reset': '2026-11-27T07:30:00Z', 'retry-after': '3',
      'anthropic-ratelimit-input-tokens-limit': '30000', 'anthropic-ratelimit-input-tokens-remaining': '27000',
      'anthropic-ratelimit-output-tokens-limit': '5000', 'anthropic-ratelimit-output-tokens-remaining': '4000',
    }), 429)
    const sample = readSessionRateLimits(id).chat!
    expect(sample.buckets).toEqual(expect.arrayContaining([
      expect.objectContaining({ metric: 'RPM', limit: 50, remaining: 0, resetsAt: Date.parse('2026-11-27T07:30:00Z') }),
      expect.objectContaining({ metric: 'inputTPM', limit: 30000, remaining: 27000 }),
      expect.objectContaining({ metric: 'outputTPM', limit: 5000, remaining: 4000 }),
    ]))
    expect(sample.retryAt).toBe(sample.observedAt + 3000)
    clearSessionRateLimits(id)
  })

  it('preserves partial and zero buckets, compound resets, daily and project scopes without copying raw fields', () => {
    const scope = { sessionId: 'main', provider: 'relay', model: 'model' }
    responseRateObserver(scope)(new Headers({
      'x-ratelimit-remaining-tokens': '0', 'x-ratelimit-reset-tokens': '1m12.5s',
      'x-ratelimit-limit-project-tokens': '500', 'x-ratelimit-limit-tokens-per-day': '9000',
      'x-ratelimit-limit-requests-per-day': 'broken', 'x-ratelimit-remaining-images': '-1',
      'anthropic-ratelimit-output-tokens-reset': '2026-11-26T08:00:00Z', authorization: 'private-value',
    }), 200)
    const sample = readSessionRateLimits('main').chat!
    expect(sample.buckets).toEqual([
      { metric: 'tokens', remaining: 0, resetsAt: sample.observedAt + 72_500 },
      { metric: 'TPD', limit: 9000 }, { metric: 'projectTokens', limit: 500 },
      { metric: 'outputTPM', resetsAt: Date.parse('2026-11-26T08:00:00Z') },
    ])
    expect(JSON.stringify(sample)).not.toContain('private-value')
    expect(readSessionRateLimits('side')).toEqual({})
    const late = responseRateObserver(scope)
    clearSessionRateLimits('main')
    late(new Headers({ 'x-ratelimit-limit-tokens': '2' }))
    expect(readSessionRateLimits('main')).toEqual({})
  })
})
