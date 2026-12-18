// SPDX-License-Identifier: MPL-2.0
import { WEB_SEARCH_SERVICES } from '@shared/contracts/webSearch'
import type { RuntimeWebSearchProvider, RuntimeWebSearchProviderFailureReasonCode, RuntimeWebSearchProviderSearchResult } from './runtime-web-search-provider'
import { evaluateRuntimeWebSearchQueryPolicy, sanitizeRuntimeWebSearchResults } from './runtime-web-search-policy'

type ExaFetch = (input: string | URL, init?: RequestInit) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>

/** Native Exa Search: credentials stay in the Host request header, never in a URL. */
export function createExaRuntimeWebSearchProvider(options: { fetchImpl?: ExaFetch; timeoutMs?: number } = {}): RuntimeWebSearchProvider {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch?.bind(globalThis)
  return {
    id: 'exa', displayName: WEB_SEARCH_SERVICES.exa.displayName, status: 'available',
    async search(input) {
      const query = evaluateRuntimeWebSearchQueryPolicy(input)
      if (query.status === 'blocked') return { ...query, results: [] }
      if (!fetchImpl) return failure('web_search_provider_unavailable')
      if (!input.apiKey?.trim()) return failure('web_search_provider_auth_failed')
      const timeoutMs = input.timeoutMs ?? options.timeoutMs
      const timeout = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)
      const signal = timeout && input.signal ? AbortSignal.any([input.signal, timeout]) : timeout ?? input.signal
      try {
        signal?.throwIfAborted()
        const response = await fetchImpl(WEB_SEARCH_SERVICES.exa.endpoint, {
          method: 'POST', redirect: 'error', signal,
          headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-api-key': input.apiKey },
          body: JSON.stringify({ query: query.query, type: 'auto', numResults: query.maxResults,
            contents: { highlights: true },
            ...(input.allowedDomains?.length ? { includeDomains: input.allowedDomains } : {}),
            ...(input.blockedDomains?.length ? { excludeDomains: input.blockedDomains } : {}),
          }),
        })
        if (!response.ok) return failure(response.status === 401 || response.status === 403 ? 'web_search_provider_auth_failed'
          : response.status === 402 ? 'web_search_provider_quota_exceeded'
            : response.status === 429 ? 'web_search_provider_rate_limited'
              : response.status === 408 ? 'web_search_provider_timed_out'
                : response.status >= 500 ? 'web_search_provider_unavailable' : 'web_search_provider_http_failed', response.status)
        let payload: unknown
        try { payload = await response.json() } catch {
          return failure(timeout?.aborted && !input.signal?.aborted ? 'web_search_provider_timed_out' : 'web_search_provider_malformed_response', response.status)
        }
        signal?.throwIfAborted()
        if (!isRecord(payload) || !Array.isArray(payload.results)) return failure('web_search_provider_malformed_response', response.status)
        const results = payload.results.filter(isRecord).map((entry, index) => ({
          url: entry.url, title: entry.title,
          // A URL without extracted content is still a search result. Keep all supplied highlights.
          snippet: Array.isArray(entry.highlights) ? entry.highlights.filter((value): value is string => typeof value === 'string').join('\n') : '',
          publishedAt: entry.publishedDate, faviconUrl: entry.favicon, providerRank: index + 1,
        }))
        return { status: 'completed', reasonCode: 'web_search_provider_completed', providerId: 'exa',
          results: sanitizeRuntimeWebSearchResults(results, { maxResults: query.maxResults }) }
      } catch {
        return failure(timeout?.aborted && !input.signal?.aborted ? 'web_search_provider_timed_out' : 'web_search_provider_network_failed')
      }
    },
  }
}

function failure(reasonCode: RuntimeWebSearchProviderFailureReasonCode, statusCode?: number): Extract<RuntimeWebSearchProviderSearchResult, { status: 'failed' }> {
  return { status: 'failed', reasonCode, ...(statusCode === undefined ? {} : { statusCode }), results: [] }
}
function isRecord(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value) }
