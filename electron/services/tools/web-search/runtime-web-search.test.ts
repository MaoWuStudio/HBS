// SPDX-License-Identifier: MPL-2.0
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WEB_SEARCH_SERVICES } from '@shared/contracts/webSearch'
import { projectWebSources } from '@shared/runtime/readback/webSources'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { projectRuntimeCapabilityExecutionForModel } from '../../ai/direct-api-host-tools/runtime-capability-model-projection'
import { projectRuntimeHarnessToolResult } from '../../harness/runtime-control/runtime-capability-harness-adapter'
import { ownerOnlySecretStoreTestHooks } from '../../persistence/owner-only-secret-store'
import { installDirectApiHostToolRuntimePort } from '../../providers/direct-api/runtime-tool-loop/direct-api-host-tool-runtime-port'
import { safeRuntimeWebSearchCapabilityDataForModel } from '../../providers/direct-api/runtime-tool-loop/runtime-capability-provider-projection'
import { createBraveRuntimeWebSearchProvider } from './runtime-web-search-brave-provider'
import { createExaRuntimeWebSearchProvider } from './runtime-web-search-exa-provider'
import { runInternalRuntimeWebSearch, type RuntimeWebSearchExecutorInput } from './runtime-web-search-executor'
import { createJsonSearchProvider } from './runtime-web-search-json-provider'
import { createRuntimeWebSearchProviderRegistry, makeStaticRuntimeWebSearchProvider } from './runtime-web-search-provider'
import { RUNTIME_WEB_SEARCH_PROVIDER_CONFIG_VERSION } from './runtime-web-search-provider-config'
import {
  createDefaultRuntimeWebSearchProviderSettings,
  isRuntimeWebSearchProviderEnabled,
  lookupRuntimeWebSearchProviderSettingsForScope,
  resetRuntimeWebSearchProviderSettingsForTests,
  storeRuntimeWebSearchProviderSettingsForScope,
} from './runtime-web-search-provider-settings'
import {
  deleteRuntimeWebSearchSecretForScope,
  lookupRuntimeWebSearchSecretForScope,
  resetRuntimeWebSearchSecretsForTests,
  storeRuntimeWebSearchSecretForScope,
} from './runtime-web-search-secret-store'

function webResponse(results: unknown[] = []) {
  return { ok: true, status: 200, json: async () => ({ web: { results } }) }
}

function webResult(host: string, pageAge?: string) {
  return {
    title: 'Documentation', url: 'https://' + host + '/docs', description: 'Search snippet.',
    ...(pageAge ? { page_age: pageAge } : {}),
  }
}

function createSearchHarness() {
  const fetch = vi.fn(async (_url: string | URL, _init?: RequestInit): Promise<Pick<Response, 'ok' | 'status' | 'json'>> => webResponse())
  const provider = createBraveRuntimeWebSearchProvider({ fetchImpl: fetch })
  const search = (input: Partial<RuntimeWebSearchExecutorInput> = {}) => runInternalRuntimeWebSearch({
    query: 'public docs',
    providerId: 'brave',
    providerRegistry: createRuntimeWebSearchProviderRegistry({ providers: [provider], defaultProviderId: 'brave' }),
    providerConfigs: [{ providerId: 'brave', status: 'enabled', maxResults: 10, apiKeyRef: 'secret:web-search:brave:domain-tests' }],
    secretResolver: () => ({ status: 'resolved', providerId: 'brave', apiKey: 'test-search-secret' }),
    ...input,
  })
  return { fetch, search }
}

describe('standalone web search executor and domain constraints', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('only starts a deadline when explicitly requested, and passes user cancellation to Brave', async () => {
    const { fetch, search } = createSearchHarness()
    const timeout = vi.spyOn(AbortSignal, 'timeout')
    const controller = new AbortController()
    await search({ signal: controller.signal })
    expect(timeout).not.toHaveBeenCalled()
    expect(fetch.mock.calls[0]?.[1]?.signal).toBe(controller.signal)
    await search({ timeoutMs: 60_000 })
    expect(timeout).toHaveBeenCalledExactlyOnceWith(60_000)
    expect(await search({ timeoutMs: 0 })).toMatchObject({ status: 'blocked', reasonCode: 'web_search_timeout_invalid' })
    expect(fetch).toHaveBeenCalledTimes(2)
  })

  it('exposes the next page only when Brave reports more results and its offset allows it', async () => {
    const { fetch, search } = createSearchHarness()
    fetch.mockResolvedValue({
      ok: true, status: 200,
      json: async () => ({ query: { more_results_available: true }, web: { results: [webResult('example.org')] } }),
    })
    expect(await search({ maxResults: 2 })).toMatchObject({ status: 'completed', nextPage: 1 })
    expect(await search({ maxResults: 2, page: 1 })).toMatchObject({ status: 'completed', nextPage: 2, results: [{ providerRank: 1 }] })
    expect((fetch.mock.calls[1]![0] as URL).searchParams.get('offset')).toBe('1')
    expect(await search({ page: 9 })).not.toHaveProperty('nextPage')
    expect(await search({ page: 10 })).toMatchObject({ status: 'blocked', reasonCode: 'web_search_page_invalid' })
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it.each([8, 20])('honors an explicit %i-result request with the default provider limit', async maxResults => {
    const { search, fetch } = createSearchHarness()
    const results = Array.from({ length: 20 }, (_, index) => webResult(`result-${index + 1}.example.org`))
    fetch.mockResolvedValue(webResponse(results))
    const result = await search({ maxResults, providerConfigs: [{ providerId: 'brave', status: 'enabled', apiKeyRef: 'secret:web-search:brave:domain-tests' }] })
    expect(result).toMatchObject({ status: 'completed', requestedMaxResults: maxResults, effectiveMaxResults: maxResults, resultCount: maxResults })
    expect(result.results.map(item => item.url)).toEqual(results.slice(0, maxResults).map(item => item.url))
    expect((fetch.mock.calls[0]![0] as URL).searchParams.get('count')).toBe(String(maxResults))
    expect(fetch).toHaveBeenCalledOnce()
  })

  it.each([
    'How to configure .env and .git in Node.js',
    'HTTP Authorization: header syntax and process.env.API_KEY',
    'Linux /etc/passwd file format and C:\\Users\\example\\project',
    'Example password=placeholder and Bearer example-token',
    '```js\nconst example = 1;\nexport { example };\n```',
    '文档 😀 '.repeat(150),
  ])('passes the complete query through Host and Brave: %s', async query => {
    const { search, fetch } = createSearchHarness()
    expect(await search({ query })).toMatchObject({ status: 'completed' })
    expect((fetch.mock.calls[0]![0] as URL).searchParams.get('q')).toBe(query.trim())
    expect(fetch).toHaveBeenCalledOnce()
  })

  it.each(['', '  ', 42, null, {}])('rejects an empty or non-string query: %j', async query => {
    const { search, fetch } = createSearchHarness()
    expect(await search({ query })).toMatchObject({ status: 'blocked', reasonCode: 'web_search_query_empty' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('reports an upstream length rejection without truncating or replaying the query', async () => {
    const { search, fetch } = createSearchHarness()
    const query = 'long query '.repeat(200)
    fetch.mockResolvedValue({ ok: false, status: 422, json: async () => ({ error: { code: 'VALIDATION' } }) })
    expect(await search({ query })).toMatchObject({ status: 'failed', reasonCode: 'web_search_provider_http_failed', statusCode: 422 })
    expect((fetch.mock.calls[0]![0] as URL).searchParams.get('q')).toBe(query.trim())
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('preserves public URL identity and anchors while stripping credentials and distinguishing redacted sources', async () => {
    const { search, fetch } = createSearchHarness()
    const urls = [
      'https://example.org/docs?postcode=SW1A&source_code=abc&author=Alice&token_count=42#section',
      'https://example.org/docs?postcode=EC1A&source_code=def#section',
      'https://user:password@example.org/docs?q=process.env.API_KEY',
      'https://example.org/docs?access_token=private-one',
      'https://example.org/docs?access_token=private-two',
    ]
    fetch.mockResolvedValue(webResponse(urls.map(url => ({ ...webResult('example.org'), url }))))
    const result = await search()
    expect(result.results.map(item => item.url)).toEqual([
      urls[0], urls[1],
      'https://example.org/docs?[redacted]',
      'https://example.org/docs?[redacted]',
      'https://example.org/docs?[redacted]',
    ])
    expect(new Set(result.results.map(item => item.sourceId)).size).toBe(5)
    expect(JSON.stringify(result)).not.toContain('private-')
    expect(JSON.stringify(result)).not.toContain('user:password')
    const sources = projectWebSources(JSON.parse(JSON.stringify(result.results)))
    expect(sources).toHaveLength(5)
    expect(sources.map(source => source.openable)).toEqual([true, true, false, false, false])
  })

  it('delivers complete Unicode search results through model and PTC projection and JSON readback', async () => {
    const { search, fetch } = createSearchHarness()
    const title = 't'.repeat(3999) + '😀 title-tail'
    const snippet = 's'.repeat(3999) + '😀' + 's'.repeat(30_000) + ' snippet-tail'
    const url = 'https://example.org/docs?q=' + 'x'.repeat(5000) + 'url-tail'
    const expected = Array.from({ length: 20 }, (_, index) => ({ title, url: `${url}&result=${index + 1}`, description: snippet }))
    fetch.mockResolvedValue(webResponse(expected))
    const host = await search({
      maxResults: 20,
      providerConfigs: [{ providerId: 'brave', status: 'enabled', maxResults: 20, apiKeyRef: 'secret:web-search:brave:domain-tests' }],
    })
    installDirectApiHostToolRuntimePort({
      resolveCurrentRevision: () => ({ state: 'not_applicable' }),
      shouldIgnorePreviousObservationFailure: () => false,
      projectRuntimeHarnessToolResult,
      runtimeCapabilityRecoveryGuardPolicy: () => ({ action: 'reobserve', repeatPolicy: 'idempotent_read' }),
      projectRuntimeCommandOutputPreview: input => ({ maxOutputPreviewBytes: input.maxOutputPreviewBytes, outputPreviewBytes: 0, outputPreviewTruncated: false }),
    })
    const capability = createBuiltinCapability('web_search')
    const projection = projectRuntimeCapabilityExecutionForModel({
      toolCallId: 'search', revisionRef: null, runtimeCapability: capability,
      execution: {
        request: { capability, args: { query: 'public docs' }, sessionId: 'search-integrity', backendType: 'native_agent' },
        result: {
          ok: true, status: 'completed', capabilityId: capability.id, capabilityName: 'web_search',
          startedAt: '2026-10-20T00:00:00Z', completedAt: '2026-10-20T00:00:01Z', durationMs: 1000,
          auditEvents: [], output: { ok: true, toolName: 'web_search', data: host },
        },
      },
    })
    expect(JSON.parse(JSON.stringify(projection.programData))).toMatchObject({
      resultCount: 20,
      results: expected.map(item => ({ title: item.title, snippet: item.description, url: item.url })),
    })
    expect(JSON.stringify(projection.resultForModel)).toContain(`${url}&result=20`)
    expect(JSON.stringify(projection.resultForModel)).toContain(snippet)
    expect(JSON.stringify(projection.resultForModel)).toContain(url)
  })

  it('reports the configured candidate limit without changing the actual result count', async () => {
    const { search, fetch } = createSearchHarness()
    fetch.mockResolvedValue(webResponse([webResult('example.org')]))
    const result = await search({
      maxResults: 8,
      providerConfigs: [{ providerId: 'brave', status: 'enabled', maxResults: 5, apiKeyRef: 'secret:web-search:brave:domain-tests' }],
    })
    expect(result).toMatchObject({ status: 'completed', requestedMaxResults: 8, effectiveMaxResults: 5, resultCount: 1 })
    expect((fetch.mock.calls[0]![0] as URL).searchParams.get('count')).toBe('5')
    expect(fetch).toHaveBeenCalledOnce()
  })

  it.each([
    { name: 'no domain constraints', filters: {}, rules: null },
    { name: 'normalized allowlist', filters: { allowedDomains: [' .EXAMPLE.ORG. ', 'example.org', 'docs.example.net'] }, rules: '$discard\n$boost,site=example.org\n$boost,site=docs.example.net' },
    { name: 'blocklist', filters: { blockedDomains: [' .BLOCKED.ORG. '] }, rules: '$discard,site=blocked.org' },
    { name: 'overlapping allowlist and blocklist', filters: { allowedDomains: ['example.org'], blockedDomains: ['example.org'] }, rules: '$discard\n$boost,site=example.org\n$discard,site=example.org' },
  ])('sends $name to Brave without rewriting the query', async ({ filters, rules }) => {
    const { fetch, search } = createSearchHarness()
    const query = '"alpha beta" OR gamma NOT site:other.org'
    const result = await search({ query, maxResults: 1, ...filters })
    expect(result).toMatchObject({ status: 'completed', resultCount: 0, results: [] })
    expect(fetch).toHaveBeenCalledOnce()
    const request = fetch.mock.calls[0]![0] as URL
    expect(request.origin + request.pathname).toBe('https://api.search.brave.com/res/v1/web/search')
    expect(request.searchParams.get('q')).toBe(query)
    expect(request.searchParams.get('count')).toBe('1')
    expect(request.searchParams.getAll('goggles')).toEqual(rules === null ? [] : [rules])
    expect(request.searchParams.has('freshness')).toBe(false)
  })

  it('retains local subdomain checks and blocklist precedence when upstream returns outside URLs', async () => {
    const { fetch, search } = createSearchHarness()
    fetch.mockResolvedValue(webResponse([
      webResult('example.org'), webResult('docs.example.org'), webResult('blocked.example.org'),
      webResult('child.blocked.example.org'), webResult('evil-example.org'), webResult('example.org.evil.com'),
      webResult('docs.example.net'),
    ]))
    const result = await search({ maxResults: 10, allowedDomains: ['example.org', 'example.net'], blockedDomains: ['blocked.example.org'] })
    expect(result).toMatchObject({ status: 'completed', resultCount: 3 })
    expect(result.results.map(row => new URL(row.url).hostname)).toEqual(['example.org', 'docs.example.org', 'docs.example.net'])
    expect((fetch.mock.calls[0]![0] as URL).searchParams.get('goggles')).toBe('$discard\n$boost,site=example.org\n$boost,site=example.net\n$discard,site=blocked.example.org')
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('sends every admitted domain while preserving a long query', async () => {
    const { fetch, search } = createSearchHarness()
    const allowedDomains = Array.from({ length: 20 }, (_, index) => 'allowed' + index + '.example.org')
    const blockedDomains = Array.from({ length: 20 }, (_, index) => 'blocked' + index + '.example.org')
    const query = 'q'.repeat(240)
    expect((await search({ query, allowedDomains, blockedDomains })).status).toBe('completed')
    const request = fetch.mock.calls[0]![0] as URL
    expect(request.searchParams.get('q')).toBe(query)
    const rules = request.searchParams.get('goggles')!.split('\n')
    expect(rules).toHaveLength(41)
    for (const domain of allowedDomains) expect(rules).toContain('$boost,site=' + domain)
    for (const domain of blockedDomains) expect(rules).toContain('$discard,site=' + domain)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('normalizes IDN and punycode domain filters and matches IDN result hostnames', async () => {
    const { fetch, search } = createSearchHarness()
    fetch.mockResolvedValue(webResponse([
      webResult('münchen.de'), webResult('清华大学.中国'), webResult('blocked.清华大学.中国'), webResult('other.org'),
    ]))
    const result = await search({
      maxResults: 10,
      allowedDomains: [' .MÜNCHEN.DE. ', '清华大学.中国'],
      blockedDomains: ['blocked.清华大学.中国'],
    })
    expect(result).toMatchObject({ status: 'completed', resultCount: 2 })
    expect(result.results.map(row => new URL(row.url).hostname)).toEqual(['xn--mnchen-3ya.de', 'xn--xkry9kk1bz66a.xn--fiqs8s'])
    expect((fetch.mock.calls[0]![0] as URL).searchParams.get('goggles')).toBe(
      '$discard\n$boost,site=xn--mnchen-3ya.de\n$boost,site=xn--xkry9kk1bz66a.xn--fiqs8s\n$discard,site=blocked.xn--xkry9kk1bz66a.xn--fiqs8s',
    )
  })

  it.each(['https://example.org/path', 'example.org\n$discard', '*.example.org', 'example.org?query=1', 'example.org#hash'])('rejects invalid domain %j before dispatch', async domain => {
    const { fetch, search } = createSearchHarness()
    expect(await search({ allowedDomains: [domain] })).toMatchObject({ status: 'blocked', reasonCode: 'web_search_domain_filter_blocked' })
    expect(fetch).not.toHaveBeenCalled()
  })

  it('keeps rolling known-date filtering and unknown dates without an upstream freshness filter', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-19T00:00:00.000Z'))
    const { fetch, search } = createSearchHarness()
    fetch.mockResolvedValue(webResponse([
      webResult('fresh.example.org', '2026-10-18T12:00:00.000Z'),
      webResult('boundary.example.org', '2026-10-18T00:00:00.000Z'),
      webResult('old.example.org', '2026-10-17T23:59:59.999Z'),
      webResult('unknown.example.org'), webResult('invalid.example.org', 'not-a-date'),
    ]))
    const result = await search({ maxResults: 10, allowedDomains: ['example.org'], recency: 1 })
    expect(result.status).toBe('completed')
    expect(result.results.map(row => new URL(row.url).hostname)).toEqual([
      'fresh.example.org', 'boundary.example.org', 'unknown.example.org', 'invalid.example.org',
    ])
    expect(result.results.slice(2).every(row => row.publishedAt === undefined)).toBe(true)
    expect((fetch.mock.calls[0]![0] as URL).searchParams.has('freshness')).toBe(false)
  })

  it('accepts multi-year recency windows, up to 100 results, and non-blocking favicon resolution', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-10-19T00:00:00.000Z'))
    const { fetch, search } = createSearchHarness()
    const manyResults = Array.from({ length: 100 }, (_, index) => ({
      ...webResult(`host-${index + 1}.example.org`, '2025-05-01T00:00:00.000Z'),
      meta_url: { favicon: `https://host-${index + 1}.example.org/favicon.ico` },
    }))
    fetch.mockResolvedValue(webResponse(manyResults))
    const slowFaviconResolver = vi.fn(() => new Promise<string | undefined>((resolve) => {
      setTimeout(() => resolve('data:image/png;base64,slow'), 10_000)
    }))

    const pending = search({
      maxResults: 100, recency: 730, faviconResolver: slowFaviconResolver,
      providerConfigs: [{ providerId: 'brave', status: 'enabled', maxResults: 100, apiKeyRef: 'secret:web-search:brave:domain-tests' }],
    })
    await vi.advanceTimersByTimeAsync(200)
    const result = await pending
    expect(result).toMatchObject({ status: 'completed', requestedMaxResults: 100, effectiveMaxResults: 100, resultCount: 100 })
    expect(slowFaviconResolver).toHaveBeenCalledWith(expect.objectContaining({ background: true }))
  })

  it.each([
    { status: 401, body: {}, reason: 'auth_failed' },
    { status: 403, body: {}, reason: 'auth_failed' },
    { status: 402, body: {}, reason: 'http_failed' },
    { status: 402, body: { error: { code: 'QUOTA_LIMITED' } }, reason: 'quota_exceeded' },
    { status: 429, body: { error: { code: 'RATE_LIMITED' } }, reason: 'rate_limited' },
    { status: 429, body: { error: { code: 'QUOTA_LIMITED' } }, reason: 'quota_exceeded' },
    { status: 429, body: { error: { code: 'UNKNOWN' } }, reason: 'rate_limited' },
    { status: 408, body: {}, reason: 'timed_out' },
    { status: 503, body: {}, reason: 'unavailable' },
    { status: 400, body: {}, reason: 'http_failed' },
    { status: 404, body: {}, reason: 'http_failed' },
    { status: 414, body: {}, reason: 'http_failed' },
    { status: 422, body: {}, reason: 'http_failed' },
  ])('preserves HTTP $status as $reason without replaying the search', async ({ status, body, reason }) => {
    const { fetch, search } = createSearchHarness()
    fetch.mockResolvedValue({ ok: false, status, json: async () => body })
    const result = await search()
    expect(result).toMatchObject({ status: 'failed', reasonCode: 'web_search_provider_' + reason, statusCode: status, results: [] })
    if (reason === 'http_failed') expect('safeSummary' in result && result.safeSummary).toContain('HTTP ' + status)
    expect(fetch).toHaveBeenCalledOnce()
  })

  it.each([401, 429, 503, 422])('retains HTTP %s when its error body is not JSON', async status => {
    const { fetch, search } = createSearchHarness()
    fetch.mockResolvedValue({ ok: false, status, json: async () => { throw new SyntaxError('HTML error page') } })
    const result = await search()
    expect(result).toMatchObject({ status: 'failed', statusCode: status })
    expect(result.reasonCode).not.toBe('web_search_provider_malformed_response')
    expect(fetch).toHaveBeenCalledOnce()
  })

  it.each([
    { name: 'invalid JSON', json: async () => { throw new SyntaxError('Invalid JSON') } },
    { name: 'an unrecognized envelope', json: async () => ({ unexpected: true }) },
  ])('reports a successful HTTP response with $name as malformed', async ({ json }) => {
    const { fetch, search } = createSearchHarness()
    fetch.mockResolvedValue({ ok: true, status: 200, json })
    expect(await search()).toMatchObject({ status: 'failed', reasonCode: 'web_search_provider_malformed_response', statusCode: 200 })
  })

  it.each(['headers', 'body'])('distinguishes the deadline while waiting for response %s from a network failure', async phase => {
    const { fetch, search } = createSearchHarness()
    fetch.mockImplementation(async (_url, init) => {
      const waitForAbort = () => new Promise<never>((_resolve, reject) => {
        init!.signal!.addEventListener('abort', () => reject(new DOMException('Deadline', 'AbortError')), { once: true })
      })
      return phase === 'headers' ? waitForAbort() : { ok: true, status: 200, json: waitForAbort }
    })
    expect(await search({ timeoutMs: 20 })).toMatchObject({ status: 'failed', reasonCode: 'web_search_provider_timed_out' })
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('retains transport failures without fabricating HTTP status and keeps legitimate empty results completed', async () => {
    const { fetch, search } = createSearchHarness()
    fetch.mockRejectedValueOnce(new TypeError('Connection closed'))
    const failed = await search()
    expect(failed).toMatchObject({ status: 'failed', reasonCode: 'web_search_provider_network_failed' })
    expect(failed).not.toHaveProperty('statusCode')

    fetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ type: 'search', query: {}, mixed: {} }) })
    expect(await search()).toMatchObject({ status: 'completed', resultCount: 0, results: [] })
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

describe('web search favicon integration and model projection', () => {
  const enabledMockConfig = {
    schemaVersion: RUNTIME_WEB_SEARCH_PROVIDER_CONFIG_VERSION,
    providerId: 'mock', displayName: 'Mock Search', status: 'enabled' as const, maxResults: 5,
    audit: { logProviderId: true, logResultCount: true, logQueryText: false },
  }
  const makeRow = (host: string, favicon?: string) => ({
    title: `${host} title`, url: `https://${host}/a`,
    snippet: 'A sufficiently long snippet for result normalization.',
    ...(favicon ? { favicon } : {}),
  })
  const searchWith = (results: unknown[], faviconResolver?: RuntimeWebSearchExecutorInput['faviconResolver']) => runInternalRuntimeWebSearch({
    query: 'GPT-6 Astra', providerId: 'mock',
    providerRegistry: createRuntimeWebSearchProviderRegistry({ providers: [makeStaticRuntimeWebSearchProvider({ id: 'mock', results })], defaultProviderId: 'mock' }),
    providerConfigs: [enabledMockConfig],
    ...(faviconResolver ? { faviconResolver } : {}),
  })

  it('resolves HTTPS favicons inline, drops non-HTTPS/private URLs, strips faviconUrl, and isolates resolver errors', async () => {
    const resolver = vi.fn(async ({ key }: { key: string }) => `data:image/png;base64,${key}`)
    const search = await searchWith([
      makeRow('a.example.com', 'https://cdn.example.com/a.png'),
      makeRow('b.example.com', 'http://cdn.example.com/b.png'),
      makeRow('c.example.com', 'https://127.0.0.1/c.png'),
    ], resolver)
    const rows = search.status === 'completed' ? search.results : []
    expect(rows.map(row => row.favicon)).toEqual(['data:image/png;base64,a.example.com', undefined, undefined])
    expect(rows.every(row => !('faviconUrl' in row))).toBe(true)
    expect(resolver.mock.calls.map(([call]) => call.key)).toEqual(['a.example.com'])

    const withoutResolver = await searchWith([makeRow('a.example.com', 'https://cdn.example.com/a.png')])
    expect(withoutResolver.status === 'completed' ? withoutResolver.results[0]?.favicon : 'bad').toBeUndefined()

    const failing = await searchWith([makeRow('a.example.com', 'https://cdn.example.com/a.png')], async () => { throw new Error('offline') })
    const failingRow = failing.status === 'completed' ? failing.results[0] : undefined
    expect(failingRow?.title).toBe('a.example.com title')
    expect(failingRow?.favicon).toBeUndefined()
  })

  it('excludes favicon fields from model projection', () => {
    const projected = safeRuntimeWebSearchCapabilityDataForModel({
      toolName: 'web_search',
      data: {
        status: 'completed',
        results: [{
          sourceId: 'web-search-source:1', title: '标题', url: 'https://a.example.com/a', snippet: '摘要',
          favicon: 'data:image/png;base64,AAAA', faviconUrl: 'https://cdn.example.com/a.png',
        }],
      },
    })
    const rows = (projected?.results ?? []) as Record<string, unknown>[]
    expect(rows).toHaveLength(1)
    expect(rows[0]?.favicon).toBeUndefined()
    expect(rows[0]?.faviconUrl).toBeUndefined()
    expect(rows[0]?.title).toBe('标题')
  })
})

describe('native Host search providers (Exa, Serper, Tavily, DeepSeek)', () => {
  const response = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body })
  afterEach(() => vi.unstubAllGlobals())

  describe('DeepSeek standalone search', () => {
    const search = (options: RuntimeWebSearchExecutorInput) => runInternalRuntimeWebSearch({
      providerId: 'deepseek',
      providerConfigs: [{ providerId: 'deepseek', status: 'enabled', apiKeyRef: 'secret:web-search:deepseek:main' }],
      secretResolver: () => ({ status: 'resolved', providerId: 'deepseek', apiKey: 'private-fixture-key' }),
      ...options,
    })

    it('keeps long text queries, site operators and string content intact', async () => {
      const fetch = vi.fn().mockResolvedValue(response({ type: 'text', results: [{ url: 'https://example.org', content: 'text only' }] }))
      vi.stubGlobal('fetch', fetch)
      const query = '资料😀'.repeat(100)
      const result = await search({ type: 'text', query, allowedDomains: ['example.org'] })
      expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ query: query + ' site:example.org', count: 5, need_content: false })
      expect(result.results[0]?.snippet).toBe('text only')
    })

    it('preserves page attribution, ordered image segments and opaque links until expiry', async () => {
      const url = 'https://images.example.org/original%2Fab?sig=xyz%2F123'
      const thumbnail = 'https://images.example.org/thumb'
      const page = 'https://news.example.org/article'
      const originurl = 'https://cdn.example.org/original'
      const segments = [{ type: 'text', text: 'caption' }, { type: 'image', img_url: originurl, img_alt: 'bird' }]
      const fetch = vi.fn().mockResolvedValue(response({ type: 'text_to_image', results: [{
        url: page, date: '2026-12-25T08:00:00+08:00', image: { url, thumbnail_url: thumbnail, originurl, image_alt: 'bird', secret: 'private' },
        content: [...segments, { type: 'image', img_url: 'http://127.0.0.1/a' }, { type: 'image', img_url: 'javascript:alert(1)' }],
      }, { url: 'https://other.example.com/a', image: { url } }] }))
      vi.stubGlobal('fetch', fetch)
      const result = await search({ query: 'bird', type: 'text_to_image', allowedDomains: ['news.example.org'] })
      expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ type: 'text_to_image', query: 'bird', count: 5, need_content: true })
      expect(result.results).toHaveLength(1)
      expect(result.results[0]?.publishedAt).toBe('2026-12-25T00:00:00.000Z')
      const project = () => safeRuntimeWebSearchCapabilityDataForModel({ toolName: 'web_search', data: result })
      expect(project()?.results).toMatchObject([{ url: page, image: { url, thumbnail_url: thumbnail, originurl, image_alt: 'bird' }, content: segments }])
      expect(JSON.stringify(result)).not.toContain('private')
      const expiresAt = result.results[0]?.image?.expiresAt
      expect(Date.parse(expiresAt!)).toBeCloseTo(Date.now() + 7 * 86_400_000, -4)
      const now = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(expiresAt!))
      try {
        const expired = project()
        expect(expired?.results).toMatchObject([{ url: page, image: { expired: true, originurl }, content: segments }])
        expect(JSON.stringify(expired)).not.toContain('images.example.org')
      } finally { now.mockRestore() }
      expect(fetch).toHaveBeenCalledOnce()
    })

    it.each([
      { url: 'https://images.example.org/a.png', region: { x_min: 0.1, y_max: 0.9 } },
      { base64: 'AQIDBA==' },
    ])('permits image-only queries and sends just the selected fields', async image => {
      const fetch = vi.fn().mockResolvedValue(response({ type: 'image_to_image', results: [] }))
      vi.stubGlobal('fetch', fetch)
      expect(await search({ type: 'image_to_image', image: { ...image, extra: 'private' } })).toMatchObject({ status: 'completed' })
      expect(JSON.parse(fetch.mock.calls[0][1].body)).toEqual({ type: 'image_to_image', image, count: 5, need_content: true })
    })

    it('rejects unsupported or malformed image searches before dispatch', async () => {
      const fetch = vi.fn()
      vi.stubGlobal('fetch', fetch)
      const url = 'https://images.example.org/image'
      for (const image of [undefined, {}, { url, base64: 'AAAA' }, { base64: 'data:image/png;base64,AAAA' },
        { url: 'https://user:pass@example.org/' }, { url: 'http://localhost/private' },
        { url, region: { x_min: 1 } }, { url, region: { y_min: 0.7, y_max: 0.6 } }, { url, region: { x_max: 2 } }]) {
        expect(await search({ type: 'image_to_image', image })).toMatchObject({ reasonCode: 'web_search_image_invalid' })
      }
      expect(await search({ query: 'cat', image: { url } })).toMatchObject({ reasonCode: 'web_search_image_invalid' })
      expect(await search({ type: 'text_to_image' })).toMatchObject({ reasonCode: 'web_search_query_empty' })
      expect(await search({ type: 'unknown', query: 'cat' })).toMatchObject({ reasonCode: 'web_search_type_invalid' })
      expect(await search({ providerId: 'brave', type: 'image_to_image', image: { url } })).toMatchObject({ reasonCode: 'web_search_image_unsupported' })
      expect(fetch).not.toHaveBeenCalled()
    })
  })

  describe('Exa', () => {
    it('uses native search and Host credentials, preserving highlights and metadata-only results', async () => {
      const fetch = vi.fn().mockResolvedValue(response({
        results: [
          { title: 'Result', url: 'https://example.com/a', highlights: ['first', 'second'], publishedDate: '2026-10-24' },
          { title: 'Metadata only', url: 'https://example.com/b' },
        ],
      }))
      vi.stubGlobal('fetch', fetch)
      const result = await runInternalRuntimeWebSearch({
        query: 'MCP search', maxResults: 5, allowedDomains: ['example.com'], providerId: 'exa',
        providerConfigs: [{ providerId: 'exa', status: 'enabled', apiKeyRef: 'secret:web-search:exa:main', maxResults: 5 }],
        secretResolver: () => ({ status: 'resolved', providerId: 'exa', apiKey: 'private-test-key' }),
      })
      expect(result.status).toBe('completed')
      expect(result.results).toHaveLength(2)
      expect(result.results[0].snippet).toBe('first second')
      expect(JSON.stringify(result)).not.toContain('private-test-key')
      const [url, init] = fetch.mock.calls[0]
      expect(url).toBe('https://api.exa.ai/search')
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: { 'x-api-key': 'private-test-key' } })
      expect(JSON.parse(init.body)).toEqual({ query: 'MCP search', type: 'auto', numResults: 5, contents: { highlights: true }, includeDomains: ['example.com'] })
    })

    it.each([[401, 'auth_failed'], [402, 'quota_exceeded'], [429, 'rate_limited'], [503, 'unavailable']])('reports HTTP %s without exposing error-body secrets', async (status, reason) => {
      const provider = createExaRuntimeWebSearchProvider({ fetchImpl: vi.fn().mockResolvedValue(response({ error: 'private-test-key' }, Number(status))) })
      const result = await provider.search({ query: 'search', apiKey: 'private-test-key' })
      expect(result).toMatchObject({ status: 'failed', reasonCode: `web_search_provider_${reason}`, statusCode: status })
      expect(JSON.stringify(result)).not.toContain('private-test-key')
    })

    it('distinguishes empty results from malformed responses, honors cancellation, and reports missing adapters', async () => {
      const fetch = vi.fn().mockResolvedValueOnce(response({ results: [] })).mockResolvedValueOnce(response({ unexpected: [] }))
      const provider = createExaRuntimeWebSearchProvider({ fetchImpl: fetch })
      expect(await provider.search({ query: 'none', apiKey: 'key' })).toMatchObject({ status: 'completed', results: [] })
      expect(await provider.search({ query: 'none', apiKey: 'key' })).toMatchObject({ reasonCode: 'web_search_provider_malformed_response' })

      const abortedFetch = vi.fn()
      await createExaRuntimeWebSearchProvider({ fetchImpl: abortedFetch }).search({ query: 'search', apiKey: 'key', signal: AbortSignal.abort() })
      expect(abortedFetch).not.toHaveBeenCalled()

      expect(await runInternalRuntimeWebSearch({
        query: 'search', providerId: 'bing',
        providerConfigs: [{ providerId: 'bing', status: 'enabled', apiKeyRef: 'secret:web-search:bing:main' }],
      })).toMatchObject({ status: 'failed', reasonCode: 'web_search_provider_unavailable' })
    })
  })

  describe.each(['serper', 'tavily', 'deepseek'] as const)('%s', id => {
    it('uses the advertised endpoint and secret, applies domain filters, and retains metadata-only results', async () => {
      const raw = id === 'serper' ? { organic: [{ title: 'One', link: 'https://example.org/a', snippet: 'Summary' }, { link: 'https://example.org/b' }, { link: 'https://blocked.example.org/no' }] }
        : id === 'deepseek' ? { results: [{ title: 'One', url: 'https://example.org/a', snippet: '', summary: 'Summary', site_icon: 'https://cdn.example.org/icon.png' }, { url: 'https://example.org/b' }, { url: 'https://blocked.example.org/no' }] }
          : { results: [{ title: 'One', url: 'https://example.org/a', content: 'Summary' }, { url: 'https://example.org/b' }, { url: 'https://blocked.example.org/no' }] }
      const fetch = vi.fn().mockResolvedValue(response(raw))
      vi.stubGlobal('fetch', fetch)
      const result = await runInternalRuntimeWebSearch({
        providerId: id, query: 'cats', maxResults: 20, allowedDomains: ['example.org'], blockedDomains: ['blocked.example.org'],
        providerConfigs: [{ providerId: id, status: 'enabled', maxResults: 20, apiKeyRef: `secret:web-search:${id}:main` }],
        secretResolver: () => ({ status: 'resolved', providerId: id, apiKey: 'private-fixture-key' }),
      })
      expect(result.status).toBe('completed')
      expect(result.results).toHaveLength(2)
      expect(result.results[0].snippet).toBe('Summary')
      expect(result.results[1].snippet).toBe('')
      expect(JSON.stringify(result)).not.toContain('private-fixture-key')
      const [url, init] = fetch.mock.calls[0]
      expect(url).toBe(WEB_SEARCH_SERVICES[id].endpoint)
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', headers: id === 'serper' ? { 'X-API-KEY': 'private-fixture-key' } : { Authorization: 'Bearer private-fixture-key' } })
      expect(JSON.parse(init.body)).toMatchObject(id === 'serper' ? { q: 'cats (site:example.org) -site:blocked.example.org', num: 20 }
        : id === 'deepseek' ? { query: 'cats site:example.org -site:blocked.example.org', count: 20, need_content: false }
          : { query: 'cats', max_results: 20, search_depth: 'basic', auto_parameters: false, include_domains: ['example.org'], exclude_domains: ['blocked.example.org'] })
    })

    it.each([[401, 'auth_failed'], [403, 'auth_failed'], [402, 'quota_exceeded'], [429, 'rate_limited'], [408, 'timed_out'], [503, 'unavailable'], [422, 'http_failed']])('reports HTTP %s without exposing server bodies', async (status, reason) => {
      const provider = createJsonSearchProvider(id, { fetchImpl: vi.fn().mockResolvedValue(response({ message: 'private-fixture-key' }, Number(status))) })
      expect(await provider.search({ query: 'cats', apiKey: 'private-fixture-key' })).toEqual({ status: 'failed', reasonCode: `web_search_provider_${reason}`, statusCode: status, results: [] })
    })

    it('keeps the omitted count at five and distinguishes empty, invalid JSON and malformed success', async () => {
      const fetch = vi.fn().mockResolvedValueOnce(response(id === 'serper' ? { organic: [] } : { results: [] }))
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => { throw new SyntaxError('private') } })
        .mockResolvedValueOnce(response({ unknown: [] }))
      const provider = createJsonSearchProvider(id, { fetchImpl: fetch })
      expect(await provider.search({ query: 'cats', apiKey: 'key' })).toMatchObject({ status: 'completed', results: [] })
      expect(JSON.parse(fetch.mock.calls[0][1].body)[id === 'serper' ? 'num' : id === 'deepseek' ? 'count' : 'max_results']).toBe(5)
      for (let i = 0; i < 2; i++) expect(await provider.search({ query: 'cats', apiKey: 'key' })).toMatchObject({ reasonCode: 'web_search_provider_malformed_response' })
    })

    it('honors user cancellation and transport timeouts without retrying', async () => {
      const fetch = vi.fn(async (_url, init) => new Promise<never>((_resolve, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })))
      const provider = createJsonSearchProvider(id, { fetchImpl: fetch, timeoutMs: 10 })
      await provider.search({ query: 'cats', apiKey: 'key', signal: AbortSignal.abort() })
      expect(fetch).not.toHaveBeenCalled()
      expect(await provider.search({ query: 'cats', apiKey: 'key' })).toMatchObject({ reasonCode: 'web_search_provider_timed_out' })
      expect(fetch).toHaveBeenCalledOnce()
    })
  })

  it('recognizes Serper answer-only responses and Tavily usage-limit errors', async () => {
    expect(await createJsonSearchProvider('serper', { fetchImpl: async () => response({ searchParameters: { type: 'search', q: 'test' } }) }).search({ query: 'test', apiKey: 'key' })).toMatchObject({ status: 'completed', results: [] })
    for (const status of [432, 433]) expect(await createJsonSearchProvider('tavily', { fetchImpl: async () => response({}, status) }).search({ query: 'test', apiKey: 'key' })).toMatchObject({ reasonCode: 'web_search_provider_quota_exceeded' })
  })
})

describe('web search settings and owner-only secret persistence', () => {
  let runDirectory = ''
  let authPath = ''
  const hardenAcl = vi.fn()

  beforeEach(() => {
    const testRoot = path.join(process.cwd(), '.tmp', 'test-artifacts')
    mkdirSync(testRoot, { recursive: true })
    runDirectory = mkdtempSync(path.join(testRoot, 'runtime-web-search-secrets-'))
    authPath = path.join(runDirectory, 'auth.json')
    hardenAcl.mockReset()
    ownerOnlySecretStoreTestHooks.setSecretStorePath(authPath)
    ownerOnlySecretStoreTestHooks.setWindowsAclHardener(hardenAcl)
    resetRuntimeWebSearchSecretsForTests()
    resetRuntimeWebSearchProviderSettingsForTests()
  })

  afterEach(() => {
    ownerOnlySecretStoreTestHooks.setWriteFailure()
    ownerOnlySecretStoreTestHooks.setWindowsAclHardener()
    ownerOnlySecretStoreTestHooks.setSecretStorePath()
    resetRuntimeWebSearchSecretsForTests()
    resetRuntimeWebSearchProviderSettingsForTests()
    rmSync(runDirectory, { recursive: true, force: true })
  })

  it('requires an enabled active provider and retains more than 100 scoped settings without eviction', () => {
    expect(isRuntimeWebSearchProviderEnabled(createDefaultRuntimeWebSearchProviderSettings())).toBe(false)
    expect(isRuntimeWebSearchProviderEnabled({
      activeProviderId: 'brave',
      providerConfigs: [{ providerId: 'brave', status: 'enabled', apiKeyRef: 'secret:web-search:brave:main-key' }],
    })).toBe(true)

    for (let index = 0; index < 125; index += 1) {
      expect(storeRuntimeWebSearchProviderSettingsForScope({
        sessionId: `session-${index}`,
        settings: {
          activeProviderId: 'brave',
          providerConfigs: [{ providerId: 'brave', status: 'enabled', maxResults: (index % 20) + 1, apiKeyRef: `secret:web-search:brave:key-${index}` }],
        },
      })).toMatchObject({ ok: true })
    }
    for (const index of [0, 1, 50, 100, 124]) {
      const resolved = lookupRuntimeWebSearchProviderSettingsForScope({ sessionId: `session-${index}` })
      expect(resolved.activeProviderId).toBe('brave')
      expect(resolved.providerConfigs.find(item => item.providerId === 'brave')).toMatchObject({
        status: 'enabled', maxResults: (index % 20) + 1, apiKeyRef: `secret:web-search:brave:key-${index}`,
      })
    }
  })

  it('hydrates scoped secrets from disk after cache reset and enforces scope precedence', () => {
    expect(storeRuntimeWebSearchSecretForScope({
      sessionId: 'session-1', workspacePath: 'D:\\Projects\\Alpha', apiKeyRef: 'secret:web-search:brave:main-key', apiKey: 'restart-secret-value',
    })).toEqual({ ok: true, providerId: 'brave', hasSecret: true })
    expect(existsSync(authPath)).toBe(true)

    resetRuntimeWebSearchSecretsForTests()
    ownerOnlySecretStoreTestHooks.setWindowsAclHardener(hardenAcl)
    expect(lookupRuntimeWebSearchSecretForScope({
      sessionId: 'session-1', workspacePath: 'd:/projects/alpha/', providerId: 'brave', apiKeyRef: 'secret:web-search:brave:main-key',
    })).toEqual({ status: 'resolved', providerId: 'brave', apiKey: 'restart-secret-value' })
    if (process.platform === 'win32') {
      expect(hardenAcl).toHaveBeenCalled()
      expect(hardenAcl.mock.calls.some(([target]) => target === authPath)).toBe(true)
    }

    storeRuntimeWebSearchSecretForScope({ workspacePath: 'D:/Projects/Alpha', apiKeyRef: 'secret:web-search:brave:main-key', apiKey: 'workspace-secret' })
    storeRuntimeWebSearchSecretForScope({ workspacePath: 'D:/Projects/Beta', apiKeyRef: 'secret:web-search:brave:main-key', apiKey: 'beta-secret' })
    expect(lookupRuntimeWebSearchSecretForScope({
      sessionId: 'session-1', workspacePath: 'D:/Projects/Alpha', providerId: 'brave', apiKeyRef: 'secret:web-search:brave:main-key',
    })).toMatchObject({ status: 'resolved', apiKey: 'restart-secret-value' })
    expect(lookupRuntimeWebSearchSecretForScope({
      sessionId: 'another-session', workspacePath: 'D:/Projects/Alpha', providerId: 'brave', apiKeyRef: 'secret:web-search:brave:main-key',
    })).toMatchObject({ status: 'resolved', apiKey: 'workspace-secret' })
  })

  it('deletes scoped secrets durably and keeps previous durable secret when write fails', () => {
    storeRuntimeWebSearchSecretForScope({ sessionId: 'session-delete', apiKeyRef: 'secret:web-search:tavily:main-key', apiKey: 'delete-me-secret' })
    expect(deleteRuntimeWebSearchSecretForScope({ sessionId: 'session-delete', apiKeyRef: 'secret:web-search:tavily:main-key' })).toEqual({ ok: true, providerId: 'tavily', removed: true })
    resetRuntimeWebSearchSecretsForTests()
    expect(lookupRuntimeWebSearchSecretForScope({ sessionId: 'session-delete', providerId: 'tavily', apiKeyRef: 'secret:web-search:tavily:main-key' }))
      .toMatchObject({ status: 'blocked', reasonCode: 'web_search_secret_not_found' })
    expect(readFileSync(authPath, 'utf8')).not.toContain('delete-me-secret')

    storeRuntimeWebSearchSecretForScope({ sessionId: 'session-failure', apiKeyRef: 'secret:web-search:serper:main-key', apiKey: 'stable-runtime-secret' })
    ownerOnlySecretStoreTestHooks.setWriteFailure(() => { throw new Error('simulated_owner_store_failure') })
    expect(storeRuntimeWebSearchSecretForScope({ sessionId: 'session-failure', apiKeyRef: 'secret:web-search:serper:main-key', apiKey: 'rejected-runtime-secret' }))
      .toMatchObject({ ok: false, reasonCode: 'web_search_secret_store_unavailable' })
    expect(deleteRuntimeWebSearchSecretForScope({ sessionId: 'session-failure', apiKeyRef: 'secret:web-search:serper:main-key' }))
      .toMatchObject({ ok: false, reasonCode: 'web_search_secret_store_unavailable' })
    ownerOnlySecretStoreTestHooks.setWriteFailure()
    resetRuntimeWebSearchSecretsForTests()
    expect(lookupRuntimeWebSearchSecretForScope({ sessionId: 'session-failure', providerId: 'serper', apiKeyRef: 'secret:web-search:serper:main-key' }))
      .toMatchObject({ status: 'resolved', apiKey: 'stable-runtime-secret' })
  })

  it('serializes concurrent scoped updates and retains more than 100 user secrets without eviction', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, async (_, index) => (
      storeRuntimeWebSearchSecretForScope({ sessionId: `session-${index}`, apiKeyRef: 'secret:web-search:exa:main-key', apiKey: `concurrent-secret-${index}` })
    )))
    expect(results.every(result => result.ok)).toBe(true)

    for (let index = 0; index < 125; index += 1) {
      expect(storeRuntimeWebSearchSecretForScope({
        sessionId: `session-bulk-${index}`, apiKeyRef: 'secret:web-search:brave:main-key', apiKey: `bulk-secret-${index}`,
      })).toEqual({ ok: true, providerId: 'brave', hasSecret: true })
    }
    resetRuntimeWebSearchSecretsForTests()
    for (let index = 0; index < 12; index += 1) {
      expect(lookupRuntimeWebSearchSecretForScope({ sessionId: `session-${index}`, providerId: 'exa', apiKeyRef: 'secret:web-search:exa:main-key' }))
        .toMatchObject({ status: 'resolved', apiKey: `concurrent-secret-${index}` })
    }
    for (const index of [0, 1, 50, 100, 124]) {
      expect(lookupRuntimeWebSearchSecretForScope({ sessionId: `session-bulk-${index}`, providerId: 'brave', apiKeyRef: 'secret:web-search:brave:main-key' }))
        .toEqual({ status: 'resolved', providerId: 'brave', apiKey: `bulk-secret-${index}` })
    }
  })
})
