// SPDX-License-Identifier: MPL-2.0
import {
  evaluateRuntimeWebSearchQueryPolicy,
  sanitizeRuntimeWebSearchResults,
  type RuntimeWebSearchNormalizedResult,
  type RuntimeWebSearchQueryBlockDecision,
} from './runtime-web-search-policy'
import { createBraveRuntimeWebSearchProvider } from './runtime-web-search-brave-provider'
import { createExaRuntimeWebSearchProvider } from './runtime-web-search-exa-provider'
import { createJsonSearchProvider } from './runtime-web-search-json-provider'

export type RuntimeWebSearchProviderStatus = 'disabled' | 'available'

export interface RuntimeWebSearchProviderSearchInput {
  signal?: AbortSignal
  timeoutMs?: number
  page?: number
  query?: unknown
  type?: unknown
  image?: unknown
  maxResults?: unknown
  apiKey?: string
  /** Normalized public domains supplied by the Host executor. */
  allowedDomains?: readonly string[]
  blockedDomains?: readonly string[]
}

export interface RuntimeWebSearchProviderDisabledResult {
  status: 'disabled'
  reasonCode: 'web_search_provider_disabled'
  safeSummary: string
  results: []
}

export interface RuntimeWebSearchProviderBlockedResult {
  status: 'blocked'
  reasonCode: RuntimeWebSearchQueryBlockDecision['reasonCode']
  safeSummary: string
  results: []
}

export interface RuntimeWebSearchProviderCompletedResult {
  status: 'completed'
  reasonCode: 'web_search_provider_completed'
  providerId: string
  results: RuntimeWebSearchNormalizedResult[]
  nextPage?: number
}

export type RuntimeWebSearchProviderFailureReasonCode =
  | 'web_search_provider_auth_failed'
  | 'web_search_provider_rate_limited'
  | 'web_search_provider_quota_exceeded'
  | 'web_search_provider_network_failed'
  | 'web_search_provider_timed_out'
  | 'web_search_provider_http_failed'
  | 'web_search_provider_unavailable'
  | 'web_search_provider_malformed_response'

export interface RuntimeWebSearchProviderFailedResult {
  status: 'failed'
  reasonCode: RuntimeWebSearchProviderFailureReasonCode
  statusCode?: number
  results: []
}

export type RuntimeWebSearchProviderSearchResult =
  | RuntimeWebSearchProviderDisabledResult
  | RuntimeWebSearchProviderBlockedResult
  | RuntimeWebSearchProviderCompletedResult
  | RuntimeWebSearchProviderFailedResult

export interface RuntimeWebSearchProvider {
  id: string
  displayName: string
  status: RuntimeWebSearchProviderStatus
  search(input: RuntimeWebSearchProviderSearchInput): Promise<RuntimeWebSearchProviderSearchResult>
}

export interface RuntimeWebSearchProviderRegistry {
  defaultProviderId: string
  providers: RuntimeWebSearchProvider[]
}

export function createDisabledRuntimeWebSearchProvider(
  id = 'disabled',
): RuntimeWebSearchProvider {
  return {
    id,
    displayName: 'Disabled Web Search Provider',
    status: 'disabled',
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
      return {
        status: 'disabled',
        reasonCode: 'web_search_provider_disabled',
        safeSummary: 'Web search providers are disabled in this runtime.',
        results: [],
      }
    },
  }
}

export function createRuntimeWebSearchProviderRegistry(input: {
  providers?: RuntimeWebSearchProvider[]
  defaultProviderId?: string
} = {}): RuntimeWebSearchProviderRegistry {
  const providers = input.providers?.length
    ? [...input.providers]
    : [createDisabledRuntimeWebSearchProvider(), createJsonSearchProvider('deepseek'), createBraveRuntimeWebSearchProvider(), createExaRuntimeWebSearchProvider(), createJsonSearchProvider('serper'), createJsonSearchProvider('tavily')]
  const defaultProviderId = input.defaultProviderId && providers.some((provider) => provider.id === input.defaultProviderId)
    ? input.defaultProviderId
    : providers[0].id
  return {
    defaultProviderId,
    providers,
  }
}

export function resolveRuntimeWebSearchProvider(
  registry: RuntimeWebSearchProviderRegistry,
  providerId?: string,
): RuntimeWebSearchProvider {
  const resolvedProviderId = providerId ?? registry.defaultProviderId
  return registry.providers.find((provider) => provider.id === resolvedProviderId)
    ?? createDisabledRuntimeWebSearchProvider(resolvedProviderId)
}

export function makeStaticRuntimeWebSearchProvider(input: {
  id: string
  displayName?: string
  results: unknown[]
}): RuntimeWebSearchProvider {
  return {
    id: input.id,
    displayName: input.displayName ?? input.id,
    status: 'available',
    async search(searchInput) {
      const queryDecision = evaluateRuntimeWebSearchQueryPolicy(searchInput)
      if (queryDecision.status === 'blocked') {
        return {
          status: 'blocked',
          reasonCode: queryDecision.reasonCode,
          safeSummary: queryDecision.safeSummary,
          results: [],
        }
      }
      return {
        status: 'completed',
        reasonCode: 'web_search_provider_completed',
        providerId: input.id,
        results: sanitizeRuntimeWebSearchResults(input.results, {
          maxResults: queryDecision.maxResults,
        }),
      }
    },
  }
}
