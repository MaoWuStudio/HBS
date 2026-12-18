// SPDX-License-Identifier: MPL-2.0
import { WEB_SEARCH_SERVICES } from '@shared/contracts/webSearch'
import { BRAVE_WEB_SEARCH_LAST_PAGE, WEB_SEARCH_DEFAULT_RESULT_COUNT, WEB_SEARCH_MAX_RESULTS } from '@shared/tools/webSearchLimits'
import type {
  RuntimeWebSearchProvider,
  RuntimeWebSearchProviderFailureReasonCode,
  RuntimeWebSearchProviderSearchInput,
  RuntimeWebSearchProviderSearchResult,
} from './runtime-web-search-provider'
import {
  evaluateRuntimeWebSearchQueryPolicy,
  sanitizeRuntimeWebSearchResults,
} from './runtime-web-search-policy'

const BRAVE_WEB_SEARCH_ENDPOINT = WEB_SEARCH_SERVICES.brave.endpoint

type BraveWebSearchFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Pick<Response, 'ok' | 'status' | 'json'>>

interface BraveWebSearchProviderOptions {
  fetchImpl?: BraveWebSearchFetch
  timeoutMs?: number
}

export function createBraveRuntimeWebSearchProvider(
  options: BraveWebSearchProviderOptions = {},
): RuntimeWebSearchProvider {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch?.bind(globalThis)

  return {
    id: 'brave',
    displayName: WEB_SEARCH_SERVICES.brave.displayName,
    status: 'available',
    async search(input) {
      const queryDecision = evaluateRuntimeWebSearchQueryPolicy(input)
      if (queryDecision.status === 'blocked') {
        return {
          status: 'blocked',
          reasonCode: queryDecision.reasonCode,
          safeSummary: queryDecision.safeSummary,
          results: [],
        }
      }
      if (!fetchImpl) {
        return providerFailure('web_search_provider_unavailable')
      }
      const apiKey = normalizeApiKey(input.apiKey)
      if (!apiKey) {
        return providerFailure('web_search_provider_auth_failed')
      }
      const requestUrl = buildBraveWebSearchUrl({
        ...queryDecision,
        allowedDomains: input.allowedDomains,
        blockedDomains: input.blockedDomains,
        page: input.page,
      })
      const timeoutMs = input.timeoutMs ?? options.timeoutMs
      const timeout = timeoutMs === undefined ? undefined : AbortSignal.timeout(timeoutMs)
      const signal = timeout && input.signal ? AbortSignal.any([input.signal, timeout]) : timeout ?? input.signal
      try {
        signal?.throwIfAborted()
        const response = await fetchImpl(requestUrl, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'X-Subscription-Token': apiKey,
          },
          signal,
        })
        if (!response.ok) {
          let payload: unknown
          try {
            payload = await response.json()
          } catch {
            // A non-JSON error body must not erase the HTTP failure we observed.
          }
          return providerFailure(mapBraveStatusToFailure(response.status, payload), response.status)
        }
        let payload: unknown
        try {
          payload = await response.json()
        } catch {
          return providerFailure(timeout?.aborted && !input.signal?.aborted
            ? 'web_search_provider_timed_out' : 'web_search_provider_malformed_response', response.status)
        }
        const rawResults = extractBraveWebResults(payload)
        if (!rawResults) {
          return providerFailure('web_search_provider_malformed_response', response.status)
        }
        signal?.throwIfAborted()
        const page = input.page ?? 0
        const hasMore = isRecord(payload) && isRecord(payload.query) && payload.query.more_results_available === true
        return {
          status: 'completed',
          reasonCode: 'web_search_provider_completed',
          providerId: 'brave',
          results: sanitizeRuntimeWebSearchResults(
            rawResults.map((result, index) => mapBraveResult(result, index)),
            { maxResults: input.maxResults },
          ),
          ...(hasMore && page < BRAVE_WEB_SEARCH_LAST_PAGE ? { nextPage: page + 1 } : {}),
        }
      } catch {
        return providerFailure(timeout?.aborted && !input.signal?.aborted
          ? 'web_search_provider_timed_out' : 'web_search_provider_network_failed')
      }
    },
  }
}

function buildBraveWebSearchUrl(input: {
  query: string
  maxResults: number
} & Pick<RuntimeWebSearchProviderSearchInput, 'allowedDomains' | 'blockedDomains' | 'page'>): URL {
  const url = new URL(BRAVE_WEB_SEARCH_ENDPOINT)
  url.searchParams.set('q', input.query)
  url.searchParams.set('count', String(normalizeCount(input.maxResults)))
  if (input.page !== undefined) url.searchParams.set('offset', String(input.page))
  // Native Goggles keep domain rules separate from query operators and the q
  // length budget. Generic discard forms an allowlist; site discards win over boosts.
  // https://api-dashboard.search.brave.com/documentation/resources/goggles
  const allowedDomains = input.allowedDomains ?? []
  const rules = [
    ...(allowedDomains.length > 0 ? ['$discard', ...allowedDomains.map(domain => '$boost,site=' + domain)] : []),
    ...(input.blockedDomains ?? []).map(domain => '$discard,site=' + domain),
  ]
  if (rules.length > 0) url.searchParams.set('goggles', rules.join('\n'))
  return url
}

function extractBraveWebResults(payload: unknown): Record<string, unknown>[] | null {
  if (!isRecord(payload)) {
    return null
  }
  const web = payload.web
  // Brave legitimately omits the optional `web` section when a successful
  // search has no web hits. The query and mixed sections are the response
  // envelope evidence that distinguishes that case from an arbitrary
  // malformed object.
  if (
    web === undefined
    && typeof payload.type === 'string'
    && isRecord(payload.query)
    && isRecord(payload.mixed)
  ) {
    return []
  }
  if (!isRecord(web)) {
    return null
  }
  const results = web.results
  if (!Array.isArray(results)) {
    return null
  }
  return results.filter((result): result is Record<string, unknown> => (
    Boolean(result) && typeof result === 'object' && !Array.isArray(result)
  ))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function mapBraveResult(result: Record<string, unknown>, index: number) {
  const publishedAt = stringValue(result.page_age)
    ?? stringValue(result.age)
  // Brave 每条结果本来就带站点图标，之前整个丢掉了，界面只能退回首字母色块。
  const metaUrl = isRecord(result.meta_url) ? result.meta_url : undefined
  const profile = isRecord(result.profile) ? result.profile : undefined
  const faviconUrl = stringValue(metaUrl?.favicon) ?? stringValue(profile?.img)
  return {
    title: stringValue(result.title),
    url: stringValue(result.url),
    snippet: stringValue(result.description) ?? stringValue(result.snippet),
    ...(publishedAt ? { publishedAt } : {}),
    providerRank: index + 1,
    ...(faviconUrl ? { faviconUrl } : {}),
  }
}

function mapBraveStatusToFailure(status: number, payload: unknown): RuntimeWebSearchProviderFailureReasonCode {
  if (status === 401 || status === 403) {
    return 'web_search_provider_auth_failed'
  }
  const errorCode = isRecord(payload) && isRecord(payload.error) ? payload.error.code : undefined
  if ((status === 402 || status === 429) && errorCode === 'QUOTA_LIMITED') {
    return 'web_search_provider_quota_exceeded'
  }
  if (status === 429) {
    return 'web_search_provider_rate_limited'
  }
  if (status >= 500) {
    return 'web_search_provider_unavailable'
  }
  if (status === 408) {
    return 'web_search_provider_timed_out'
  }
  return 'web_search_provider_http_failed'
}

function providerFailure(
  reasonCode: RuntimeWebSearchProviderFailureReasonCode,
  statusCode?: number,
): Extract<RuntimeWebSearchProviderSearchResult, { status: 'failed' }> {
  return {
    status: 'failed',
    reasonCode,
    ...(statusCode !== undefined ? { statusCode } : {}),
    results: [],
  }
}

function normalizeApiKey(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const apiKey = value.trim()
  return apiKey ? apiKey : null
}

function normalizeCount(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return WEB_SEARCH_DEFAULT_RESULT_COUNT
  }
  return Math.max(1, Math.min(WEB_SEARCH_MAX_RESULTS, Math.trunc(value)))
}

function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}
