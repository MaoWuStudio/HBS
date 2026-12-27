// SPDX-License-Identifier: MPL-2.0
import { domainToASCII } from 'node:url'
import { isValidHostTimerDelayMs } from '@shared/runtime/hostTimerDelay'
import { BRAVE_WEB_SEARCH_LAST_PAGE } from '@shared/tools/webSearchLimits'
import {
  evaluateRuntimeWebSearchQueryPolicy,
  sanitizeRuntimeWebSearchResults,
  type RuntimeWebSearchNormalizedResult,
  type RuntimeWebSearchQueryBlockDecision,
} from './runtime-web-search-policy'
import {
  createRuntimeWebSearchProviderRegistry,
  resolveRuntimeWebSearchProvider,
  type RuntimeWebSearchProviderFailureReasonCode,
  type RuntimeWebSearchProviderRegistry,
} from './runtime-web-search-provider'
import {
  createDefaultRuntimeWebSearchProviderConfigRegistry,
  evaluateRuntimeWebSearchProviderConfig,
  type RuntimeWebSearchProviderConfig,
  type RuntimeWebSearchProviderConfigBlockDecision,
  type RuntimeWebSearchProviderConfigProjection,
  projectRuntimeWebSearchProviderConfig,
} from './runtime-web-search-provider-config'
import {
  resolveRuntimeWebSearchProviderSettings,
  type RuntimeWebSearchProviderSettingsReasonCode,
} from './runtime-web-search-provider-settings'
import type {
  RuntimeWebSearchSecretLookupReasonCode,
  RuntimeWebSearchSecretResolver,
} from './runtime-web-search-secret-store'
import type { RuntimeFaviconResolver } from '../favicon/runtime-favicon-resolver'

export const RUNTIME_WEB_SEARCH_EXECUTOR_VERSION = '2026-06-14.runtime-web-search-executor.v1' as const

export interface RuntimeWebSearchExecutorInput {
  signal?: AbortSignal
  query?: unknown
  type?: unknown
  image?: unknown
  maxResults?: unknown
  timeoutMs?: unknown
  page?: unknown
  allowedDomains?: unknown
  blockedDomains?: unknown
  recency?: unknown
  providerId?: unknown
  providerRegistry?: RuntimeWebSearchProviderRegistry
  providerConfigs?: unknown[]
  providerSettings?: unknown
  secretResolver?: RuntimeWebSearchSecretResolver
  /** 不传就不取图标，执行器本身不发网络请求，测试里保持纯净。 */
  faviconResolver?: RuntimeFaviconResolver
}

/**
 * 交给上层的结果：内部的 faviconUrl 已经换成取好的内嵌图片。
 * favicon 不在模型侧白名单上，所以它进消息库和渲染进程，不进模型上下文。
 */
export interface RuntimeWebSearchPresentedResult extends Omit<RuntimeWebSearchNormalizedResult, 'faviconUrl'> {
  favicon?: string
}

export interface RuntimeWebSearchExecutorProviderProjection {
  providerId: RuntimeWebSearchProviderConfigProjection['providerId']
  displayName: string
  providerStatus: 'available' | 'disabled'
  configStatus: 'enabled' | 'disabled'
  maxResults: number
}

export interface RuntimeWebSearchExecutorCompletedResult {
  schemaVersion: typeof RUNTIME_WEB_SEARCH_EXECUTOR_VERSION
  status: 'completed'
  reasonCode: 'web_search_completed'
  provider: RuntimeWebSearchExecutorProviderProjection
  resultCount: number
  requestedMaxResults: number
  effectiveMaxResults: number
  nextPage?: number
  results: RuntimeWebSearchPresentedResult[]
}

export interface RuntimeWebSearchExecutorBlockedResult {
  schemaVersion: typeof RUNTIME_WEB_SEARCH_EXECUTOR_VERSION
  status: 'blocked'
  reasonCode:
    | RuntimeWebSearchQueryBlockDecision['reasonCode']
    | RuntimeWebSearchProviderConfigBlockDecision['reasonCode']
    | RuntimeWebSearchProviderSettingsReasonCode
    | RuntimeWebSearchSecretLookupReasonCode
    | 'web_search_domain_filter_blocked'
    | 'web_search_recency_blocked'
    | 'web_search_timeout_invalid'
    | 'web_search_page_invalid'
    | 'web_search_paging_unsupported'
    | 'web_search_image_unsupported'
  safeSummary: string
  provider?: RuntimeWebSearchExecutorProviderProjection
  results: []
}

export interface RuntimeWebSearchExecutorDisabledResult {
  schemaVersion: typeof RUNTIME_WEB_SEARCH_EXECUTOR_VERSION
  status: 'disabled'
  reasonCode: 'web_search_provider_disabled'
  safeSummary: string
  provider: RuntimeWebSearchExecutorProviderProjection
  results: []
}

export interface RuntimeWebSearchExecutorFailedResult {
  schemaVersion: typeof RUNTIME_WEB_SEARCH_EXECUTOR_VERSION
  status: 'failed'
  reasonCode: RuntimeWebSearchProviderFailureReasonCode | 'web_search_provider_failed'
  safeSummary: string
  statusCode?: number
  provider: RuntimeWebSearchExecutorProviderProjection
  results: []
}

export type RuntimeWebSearchExecutorResult =
  | RuntimeWebSearchExecutorCompletedResult
  | RuntimeWebSearchExecutorBlockedResult
  | RuntimeWebSearchExecutorDisabledResult
  | RuntimeWebSearchExecutorFailedResult

export async function runInternalRuntimeWebSearch(
  input: RuntimeWebSearchExecutorInput,
): Promise<RuntimeWebSearchExecutorResult> {
  const queryDecision = evaluateRuntimeWebSearchQueryPolicy(input)
  if (queryDecision.status === 'blocked') {
    return {
      schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION,
      status: 'blocked',
      reasonCode: queryDecision.reasonCode,
      safeSummary: queryDecision.safeSummary,
      results: [],
    }
  }

  const filterDecision = normalizeSearchFilters({
    allowedDomains: input.allowedDomains,
    blockedDomains: input.blockedDomains,
    recency: input.recency,
  })
  if (filterDecision.status === 'blocked') {
    return {
      schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION,
      status: 'blocked',
      reasonCode: filterDecision.reasonCode,
      safeSummary: filterDecision.safeSummary,
      results: [],
    }
  }

  const providerRegistry = input.providerRegistry ?? createRuntimeWebSearchProviderRegistry()
  const settingsDecision = resolveRuntimeWebSearchProviderSettings(input.providerSettings)
  if (settingsDecision.status === 'blocked') {
    return {
      schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION,
      status: 'blocked',
      reasonCode: settingsDecision.reasonCode,
      safeSummary: settingsDecision.safeSummary,
      results: [],
    }
  }
  const hasHostSettings = input.providerSettings !== undefined
  const requestedProviderId = hasHostSettings
    ? settingsDecision.settings.activeProviderId
    : normalizeProviderIdInput(input.providerId)
  const provider = resolveRuntimeWebSearchProvider(providerRegistry, requestedProviderId)
  if (queryDecision.type !== 'text' && provider.id !== 'deepseek') {
    return {
      schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION, status: 'blocked',
      reasonCode: 'web_search_image_unsupported', safeSummary: 'Image search requires the standalone DeepSeek search service.',
      results: [],
    }
  }
  const configInput = selectProviderConfigInput(
    provider.id,
    hasHostSettings ? settingsDecision.settings.providerConfigs : input.providerConfigs,
  )
  const configDecision = evaluateRuntimeWebSearchProviderConfig(configInput)
  if (configDecision.status === 'blocked') {
    return {
      schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION,
      status: 'blocked',
      reasonCode: configDecision.reasonCode,
      safeSummary: configDecision.safeSummary,
      results: [],
    }
  }

  const providerProjection = projectExecutorProvider(
    configDecision.config,
    provider.status,
  )
  const timeoutMs = input.timeoutMs === null ? undefined : input.timeoutMs
  const page = input.page === null ? undefined : input.page
  if (timeoutMs !== undefined && !isValidHostTimerDelayMs(timeoutMs)) {
    return {
      schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION, status: 'blocked',
      reasonCode: 'web_search_timeout_invalid', safeSummary: 'timeoutMs must be a positive integer within the Host timer range.',
      provider: providerProjection, results: [],
    }
  }
  if (page !== undefined && (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 0 || page > BRAVE_WEB_SEARCH_LAST_PAGE)) {
    return {
      schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION, status: 'blocked',
      reasonCode: 'web_search_page_invalid', safeSummary: `Brave search page must be an integer from 0 to ${BRAVE_WEB_SEARCH_LAST_PAGE}.`,
      provider: providerProjection, results: [],
    }
  }
  if (page !== undefined && page > 0 && provider.id !== 'brave') {
    return {
      schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION, status: 'blocked',
      reasonCode: 'web_search_paging_unsupported', safeSummary: 'The configured search service does not support search page offsets.',
      provider: providerProjection, results: [],
    }
  }
  if (configDecision.config.status === 'enabled' && provider.id !== 'disabled' && provider.status !== 'available') {
    return { schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION, status: 'failed',
      reasonCode: 'web_search_provider_unavailable', safeSummary: 'This search service has no installed runtime adapter.',
      provider: providerProjection, results: [] }
  }
  if (configDecision.config.status !== 'enabled' || provider.status !== 'available') {
    return {
      schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION,
      status: 'disabled',
      reasonCode: 'web_search_provider_disabled',
      safeSummary: 'Web search providers are disabled in this runtime.',
      provider: providerProjection,
      results: [],
    }
  }

  const maxResults = Math.min(queryDecision.maxResults, configDecision.config.maxResults)
  const secretDecision = await resolveProviderSecret(configDecision.config, input.secretResolver)
  if (secretDecision.status === 'blocked') {
    return {
      schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION,
      status: 'blocked',
      reasonCode: secretDecision.reasonCode,
      safeSummary: secretDecision.safeSummary,
      provider: providerProjection,
      results: [],
    }
  }
  try {
    const providerResult = await provider.search({
      ...(input.signal ? { signal: input.signal } : {}),
      query: queryDecision.query || undefined,
      ...(queryDecision.type === 'text' ? {} : { type: queryDecision.type, image: queryDecision.image }),
      maxResults,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      ...(page === undefined ? {} : { page }),
      allowedDomains: filterDecision.filters.allowedDomains,
      blockedDomains: filterDecision.filters.blockedDomains,
      ...(secretDecision.apiKey ? { apiKey: secretDecision.apiKey } : {}),
    })
    if (providerResult.status === 'blocked') {
      return {
        schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION,
        status: 'blocked',
        reasonCode: providerResult.reasonCode,
        safeSummary: 'Web search query was blocked by policy.',
        provider: providerProjection,
        results: [],
      }
    }
    if (providerResult.status === 'disabled') {
      return {
        schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION,
        status: 'disabled',
        reasonCode: 'web_search_provider_disabled',
        safeSummary: 'Web search providers are disabled in this runtime.',
        provider: providerProjection,
        results: [],
      }
    }
    if (providerResult.status === 'failed') {
      return {
        schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION,
        status: 'failed',
        reasonCode: providerResult.reasonCode,
        safeSummary: safeProviderFailureSummary(providerResult.reasonCode, providerResult.statusCode),
        ...(providerResult.statusCode !== undefined ? { statusCode: providerResult.statusCode } : {}),
        provider: providerProjection,
        results: [],
      }
    }

    const results = filterRuntimeWebSearchResults(sanitizeRuntimeWebSearchResults(providerResult.results as unknown[], {
      maxResults,
    }), filterDecision.filters)
    const presented = await attachResultFavicons(results, input.faviconResolver, input.signal)
    return {
      schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION,
      status: 'completed',
      reasonCode: 'web_search_completed',
      provider: providerProjection,
      resultCount: presented.length,
      requestedMaxResults: queryDecision.maxResults,
      effectiveMaxResults: maxResults,
      ...(providerResult.nextPage === undefined ? {} : { nextPage: providerResult.nextPage }),
      results: presented,
    }
  } catch {
    return {
      schemaVersion: RUNTIME_WEB_SEARCH_EXECUTOR_VERSION,
      status: 'failed',
      reasonCode: 'web_search_provider_failed',
      safeSummary: 'Web search provider execution failed before producing safe results.',
      provider: providerProjection,
      results: [],
    }
  }
}

function withoutFaviconUrl(result: RuntimeWebSearchNormalizedResult): RuntimeWebSearchPresentedResult {
  const { faviconUrl: _internalOnly, ...rest } = result
  return rest
}

/**
 * 图标按结果站点的主机名做键，所以同一次搜索里同域名的多条只发一次请求，
 * 跨搜索也命中同一份进程内缓存。并发发出去，服务商的图标都在同一个 CDN 上。
 */
const SEARCH_FAVICON_LOOKUP_BUDGET_MS = 150

async function attachResultFavicons(
  results: RuntimeWebSearchNormalizedResult[],
  resolver: RuntimeFaviconResolver | undefined,
  signal: AbortSignal | undefined,
): Promise<RuntimeWebSearchPresentedResult[]> {
  if (!resolver) {
    return results.map(withoutFaviconUrl)
  }
  const icons = await Promise.all(results.map(async (result) => {
    if (!result.faviconUrl) {
      return undefined
    }
    let host: string
    try {
      host = new URL(result.url).hostname
    } catch {
      return undefined
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        Promise.resolve(resolver({
          key: host,
          url: result.faviconUrl,
          background: true,
          ...(signal ? { signal } : {}),
        })).catch(() => undefined),
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => resolve(undefined), SEARCH_FAVICON_LOOKUP_BUDGET_MS)
          timer.unref?.()
        }),
      ])
    } catch {
      return undefined
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }))
  return results.map((result, index) => {
    const base = withoutFaviconUrl(result)
    const favicon = icons[index]
    return favicon ? { ...base, favicon } : base
  })
}

type RuntimeWebSearchProviderSecretDecision =
  | {
      status: 'resolved'
      apiKey?: string
    }
  | {
      status: 'blocked'
      reasonCode: RuntimeWebSearchSecretLookupReasonCode
      safeSummary: string
    }

async function resolveProviderSecret(
  config: RuntimeWebSearchProviderConfig,
  resolver: RuntimeWebSearchSecretResolver | undefined,
): Promise<RuntimeWebSearchProviderSecretDecision> {
  if (!config.apiKeyRef) {
    return {
      status: 'resolved',
    }
  }
  if (!resolver) {
    return {
      status: 'blocked',
      reasonCode: 'web_search_secret_store_unavailable',
      safeSummary: 'Web Search API key lookup is unavailable in this runtime.',
    }
  }
  try {
    const decision = await resolver({
      providerId: config.providerId,
      apiKeyRef: config.apiKeyRef,
    })
    if (decision.status === 'blocked') {
      return {
        status: 'blocked',
        reasonCode: decision.reasonCode,
        safeSummary: decision.safeSummary,
      }
    }
    if (decision.providerId !== config.providerId) {
      return {
        status: 'blocked',
        reasonCode: 'web_search_secret_ref_mismatch',
        safeSummary: 'Web Search secret refs must be scoped to the selected provider.',
      }
    }
    return {
      status: 'resolved',
      apiKey: decision.apiKey,
    }
  } catch {
    return {
      status: 'blocked',
      reasonCode: 'web_search_secret_store_unavailable',
      safeSummary: 'Web Search API key lookup is unavailable in this runtime.',
    }
  }
}

function safeProviderFailureSummary(reasonCode: RuntimeWebSearchProviderFailureReasonCode, statusCode?: number): string {
  switch (reasonCode) {
    case 'web_search_provider_auth_failed':
      return 'Web search provider authentication or access authorization failed.'
    case 'web_search_provider_rate_limited':
      return 'Web search provider rate limit was reached.'
    case 'web_search_provider_quota_exceeded':
      return 'Web search provider quota was exceeded.'
    case 'web_search_provider_network_failed':
      return 'Web search provider network request failed.'
    case 'web_search_provider_timed_out':
      return 'Web search provider request timed out.'
    case 'web_search_provider_http_failed':
      return statusCode === undefined
        ? 'Web search provider returned an unsuccessful HTTP response.'
        : 'Web search provider returned HTTP ' + statusCode + '.'
    case 'web_search_provider_unavailable':
      return 'Web search provider is temporarily unavailable.'
    case 'web_search_provider_malformed_response':
      return 'Web search provider returned an unsupported response.'
  }
}

type RuntimeWebSearchFilters = {
  allowedDomains: string[]
  blockedDomains: string[]
  recencyDays?: number
}

type RuntimeWebSearchFilterDecision =
  | {
      status: 'allowed'
      filters: RuntimeWebSearchFilters
    }
  | {
      status: 'blocked'
      reasonCode: 'web_search_domain_filter_blocked' | 'web_search_recency_blocked'
      safeSummary: string
    }

function normalizeSearchFilters(input: {
  allowedDomains: unknown
  blockedDomains: unknown
  recency: unknown
}): RuntimeWebSearchFilterDecision {
  const allowedDomains = normalizeDomainFilterList(input.allowedDomains)
  const blockedDomains = normalizeDomainFilterList(input.blockedDomains)
  if (!allowedDomains || !blockedDomains) {
    return {
      status: 'blocked',
      reasonCode: 'web_search_domain_filter_blocked',
      safeSummary: 'Web search domain filters must be short public domain names.',
    }
  }
  const recencyDays = normalizeRecencyDays(input.recency)
  if (input.recency != null && recencyDays === null) {
    return {
      status: 'blocked',
      reasonCode: 'web_search_recency_blocked',
      safeSummary: 'Web search recency must be a positive day count.',
    }
  }
  return {
    status: 'allowed',
    filters: {
      allowedDomains,
      blockedDomains,
      ...(typeof recencyDays === 'number' ? { recencyDays } : {}),
    },
  }
}

function normalizeDomainFilterList(value: unknown): string[] | null {
  if (value == null) return []
  if (!Array.isArray(value) || value.length > 20) return null
  const normalized: string[] = []
  for (const item of value) {
    const domain = normalizePublicDomainFilter(item)
    if (!domain) return null
    if (!normalized.includes(domain)) {
      normalized.push(domain)
    }
  }
  return normalized
}

function normalizePublicDomainFilter(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim().replace(/^\.+/, '').replace(/\.+$/, '')
  if (!trimmed || /[\u0000-\u001f\u007f\s/\\:*?#@]/u.test(trimmed)) return null
  const normalized = domainToASCII(trimmed).toLowerCase()
  if (!normalized || normalized.length > 253) return null
  const labels = normalized.split('.')
  if (labels.length < 2) return null
  if (labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    return null
  }
  const tld = labels.at(-1)
  if (!tld || (!/^[a-z]{2,63}$/.test(tld) && !/^xn--[a-z0-9-]{1,58}[a-z0-9]$/.test(tld))) {
    return null
  }
  if (normalized === 'localhost' || normalized.endsWith('.localhost') || normalized.endsWith('.local')) {
    return null
  }
  return normalized
}

function normalizeRecencyDays(value: unknown): number | undefined | null {
  if (value == null) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  const days = Math.trunc(value)
  return days >= 1 ? days : null
}

function filterRuntimeWebSearchResults(
  results: RuntimeWebSearchNormalizedResult[],
  filters: RuntimeWebSearchFilters,
): RuntimeWebSearchNormalizedResult[] {
  const newestAllowedTimestamp = filters.recencyDays
    ? Date.now() - filters.recencyDays * 24 * 60 * 60 * 1000
    : undefined
  return results.filter((result) => {
    const hostname = hostnameForResult(result.url)
    if (!hostname) return false
    if (filters.allowedDomains.length > 0 && !filters.allowedDomains.some((domain) => domainMatches(hostname, domain))) {
      return false
    }
    if (filters.blockedDomains.some((domain) => domainMatches(hostname, domain))) {
      return false
    }
    if (newestAllowedTimestamp !== undefined && result.publishedAt) {
      const timestamp = Date.parse(result.publishedAt)
      if (Number.isFinite(timestamp) && timestamp < newestAllowedTimestamp) {
        return false
      }
    }
    return true
  })
}

function hostnameForResult(urlValue: string): string | null {
  try {
    return new URL(urlValue).hostname.toLowerCase()
  } catch {
    return null
  }
}

function domainMatches(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`)
}

function normalizeProviderIdInput(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const trimmed = value.trim()
  return trimmed ? trimmed : undefined
}

function selectProviderConfigInput(
  providerId: string,
  providerConfigs: unknown[] | undefined,
): { [key: string]: unknown } {
  const configs = providerConfigs?.length
    ? providerConfigs
    : createDefaultRuntimeWebSearchProviderConfigRegistry()
  const matchedConfig = configs.find((config) => {
    if (!config || typeof config !== 'object') {
      return false
    }
    return (config as { providerId?: unknown }).providerId === providerId
  })
  return (matchedConfig as { [key: string]: unknown } | undefined) ?? {
    providerId,
    status: 'disabled',
  }
}

function projectExecutorProvider(
  config: RuntimeWebSearchProviderConfig,
  providerStatus: 'available' | 'disabled',
): RuntimeWebSearchExecutorProviderProjection {
  const projection = projectRuntimeWebSearchProviderConfig(config)
  return {
    providerId: projection.providerId,
    displayName: projection.displayName,
    providerStatus,
    configStatus: projection.status,
    maxResults: projection.maxResults,
  }
}
