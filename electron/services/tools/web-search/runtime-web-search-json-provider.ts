// SPDX-License-Identifier: MPL-2.0
import { WEB_SEARCH_SERVICES } from '@shared/contracts/webSearch'
import { evaluateRuntimeWebSearchQueryPolicy, sanitizeRuntimeWebSearchResults, type RuntimeWebSearchQueryAllowDecision } from './runtime-web-search-policy'
import type { RuntimeWebSearchProvider, RuntimeWebSearchProviderFailureReasonCode, RuntimeWebSearchProviderSearchInput } from './runtime-web-search-provider'

type SearchFetch = (input: string | URL, init?: RequestInit) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>
type SearchInput = RuntimeWebSearchProviderSearchInput & { query: string; maxResults: number }
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)
const failure = (reasonCode: RuntimeWebSearchProviderFailureReasonCode, statusCode?: number) => ({ status: 'failed' as const, reasonCode, ...(statusCode === undefined ? {} : { statusCode }), results: [] as [] })

/** The POST transport is shared; each service still owns its wire request and result mapping. */
export function createJsonSearchProvider(id: 'serper' | 'tavily' | 'deepseek', options: { fetchImpl?: SearchFetch; timeoutMs?: number } = {}): RuntimeWebSearchProvider {
  const metadata = WEB_SEARCH_SERVICES[id], fetchImpl = options.fetchImpl ?? globalThis.fetch?.bind(globalThis)
  return { id, displayName: metadata.displayName, status: 'available', async search(input) {
    const query = evaluateRuntimeWebSearchQueryPolicy(input)
    if (query.status === 'blocked') return { ...query, results: [] }
    if (!fetchImpl) return failure('web_search_provider_unavailable')
    if (!input.apiKey?.trim()) return failure('web_search_provider_auth_failed')
    const timeoutMs = input.timeoutMs ?? options.timeoutMs
    const timeout = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)
    const signal = timeout && input.signal ? AbortSignal.any([input.signal, timeout]) : timeout ?? input.signal
    try {
      signal?.throwIfAborted()
      const request = { ...input, query: query.query, maxResults: query.maxResults }
      const body = id === 'serper' ? serperRequest(request) : id === 'deepseek' ? deepseekRequest(request, query) : tavilyRequest(request)
      const response = await fetchImpl(metadata.endpoint, { method: 'POST', redirect: 'error', signal,
        headers: { 'Content-Type': 'application/json', Accept: 'application/json',
          ...(id === 'serper' ? { 'X-API-KEY': input.apiKey } : { Authorization: `Bearer ${input.apiKey}` }) },
        body: JSON.stringify(body),
      })
      if (!response.ok) return failure(response.status === 401 || response.status === 403 ? 'web_search_provider_auth_failed'
        : response.status === 402 || id === 'tavily' && [432, 433].includes(response.status) ? 'web_search_provider_quota_exceeded'
          : response.status === 429 ? 'web_search_provider_rate_limited' : response.status === 408 ? 'web_search_provider_timed_out'
            : response.status >= 500 ? 'web_search_provider_unavailable' : 'web_search_provider_http_failed', response.status)
      let payload: unknown
      try { payload = await response.json() } catch { return failure(timeout?.aborted && !input.signal?.aborted ? 'web_search_provider_timed_out' : 'web_search_provider_malformed_response', response.status) }
      signal?.throwIfAborted()
      if (!record(payload)) return failure('web_search_provider_malformed_response', response.status)
      const rows = id === 'serper' ? payload.organic : payload.results
      const imageSearch = id === 'deepseek' && query.type !== 'text'
      if (id === 'deepseek' && (imageSearch || payload.type !== undefined) && payload.type !== query.type) {
        return failure('web_search_provider_malformed_response', response.status)
      }
      // DeepSeek temporary URLs are valid for seven days. They are never fetched here.
      const expiresAt = imageSearch ? new Date(Date.now() + 7 * 86_400_000).toISOString() : undefined
      // Serper may omit organic for a successful no-hit/answer-only response.
      const emptySerper = id === 'serper' && rows === undefined && record(payload.searchParameters) && payload.searchParameters.type === 'search'
      if (!Array.isArray(rows) && !emptySerper) return failure('web_search_provider_malformed_response', response.status)
      const results = (Array.isArray(rows) ? rows : []).filter(record).map((entry, index) => ({
        title: entry.title, url: id === 'serper' ? entry.link : entry.url,
        snippet: id === 'serper' ? entry.snippet : id === 'deepseek'
          ? (typeof entry.snippet === 'string' && entry.snippet.trim() ? entry.snippet
            : entry.summary || (typeof entry.content === 'string' ? entry.content : undefined))
          : entry.content,
        ...(imageSearch && record(entry.image) ? { image: { ...entry.image, expiresAt }, content: entry.content } : {}),
        publishedAt: id === 'serper' ? entry.date : id === 'deepseek' ? entry.date ?? entry.published_at : entry.published_date,
        faviconUrl: id === 'deepseek' ? (entry.site_icon ?? entry.favicon) : entry.favicon,
        providerRank: index + 1,
      }))
      return { status: 'completed', reasonCode: 'web_search_provider_completed', providerId: id, results: sanitizeRuntimeWebSearchResults(results, { maxResults: query.maxResults }) }
    } catch { return failure(timeout?.aborted && !input.signal?.aborted ? 'web_search_provider_timed_out' : 'web_search_provider_network_failed') }
  } }
}

function serperRequest(input: SearchInput) {
  // Serper uses Google query operators for domain restrictions. Host also validates returned domains.
  const terms = [input.query, ...(input.allowedDomains?.length ? [`(${input.allowedDomains.map(domain => `site:${domain}`).join(' OR ')})`] : []),
    ...(input.blockedDomains ?? []).map(domain => `-site:${domain}`)]
  return { q: terms.join(' '), num: input.maxResults }
}
function deepseekRequest(input: SearchInput, query: RuntimeWebSearchQueryAllowDecision) {
  const count = Math.min(50, input.maxResults)
  // site: operators are text-only. The Host still checks each result page's domain.
  if (query.type !== 'text') {
    return { type: query.type, query: query.query || undefined, image: query.image, count, need_content: true }
  }
  const terms = [input.query, ...(input.allowedDomains?.length ? input.allowedDomains.map(domain => `site:${domain}`) : []),
    ...(input.blockedDomains ?? []).map(domain => `-site:${domain}`)].join(' ')
  return { query: terms, count, need_content: false }
}
function tavilyRequest(input: SearchInput) {
  return { query: input.query, max_results: input.maxResults, search_depth: 'basic', topic: 'general', auto_parameters: false,
    include_answer: false, include_raw_content: false, include_favicon: true, include_published_date: true,
    ...(input.allowedDomains?.length ? { include_domains: input.allowedDomains } : {}),
    ...(input.blockedDomains?.length ? { exclude_domains: input.blockedDomains } : {}) }
}
