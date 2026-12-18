// SPDX-License-Identifier: MPL-2.0
import { projectWebSourceUrl } from '@shared/runtime/readback/webSourceUrl'
import { WEB_SEARCH_DEFAULT_RESULT_COUNT, WEB_SEARCH_MAX_RESULTS } from '@shared/tools/webSearchLimits'

export const RUNTIME_WEB_SEARCH_POLICY_VERSION = '2026-06-14.runtime-web-search-policy.v1' as const

export interface RuntimeWebSearchNormalizedResult {
  sourceId: string
  title: string
  url: string
  snippet: string
  publishedAt?: string
  providerRank: number
  /**
   * 服务商给的站点图标地址。只在 Host 内部从服务商流到执行器，取完图就换成内嵌图片，
   * 不会出现在交给上层的结果里——渲染侧的白名单本来也不放行 http 图标地址。
   */
  faviconUrl?: string
}

export interface RuntimeWebSearchQueryAllowDecision {
  schemaVersion: typeof RUNTIME_WEB_SEARCH_POLICY_VERSION
  status: 'allowed'
  reasonCode: 'web_search_query_allowed'
  query: string
  maxResults: number
  policy: {
    status: 'allowed'
    safeSummary: string
  }
}

export interface RuntimeWebSearchQueryBlockDecision {
  schemaVersion: typeof RUNTIME_WEB_SEARCH_POLICY_VERSION
  status: 'blocked'
  reasonCode: 'web_search_query_empty'
  safeSummary: string
  nextAllowedActions: string[]
}

export type RuntimeWebSearchQueryDecision =
  | RuntimeWebSearchQueryAllowDecision
  | RuntimeWebSearchQueryBlockDecision

export function evaluateRuntimeWebSearchQueryPolicy(input: {
  query?: unknown
  maxResults?: unknown
}): RuntimeWebSearchQueryDecision {
  const rawQuery = typeof input.query === 'string' ? input.query : ''
  if (!rawQuery.trim()) {
    return blockQuery(
      'web_search_query_empty',
      'Web search requires a non-empty query string.',
    )
  }

  return {
    schemaVersion: RUNTIME_WEB_SEARCH_POLICY_VERSION,
    status: 'allowed',
    reasonCode: 'web_search_query_allowed',
    query: rawQuery.trim(),
    maxResults: normalizeMaxResults(input.maxResults),
    policy: {
      status: 'allowed',
      safeSummary: 'Web search query is ready for provider dispatch.',
    },
  }
}

export function sanitizeRuntimeWebSearchResult(
  value: unknown,
  options: { providerRank?: unknown } = {},
): RuntimeWebSearchNormalizedResult | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return null
  }
  const record = value as Record<string, unknown>
  const url = sanitizeSearchResultUrl(record.url)
  if (!url) {
    return null
  }
  const title = normalizedText(record.title) ?? url
  const snippet = normalizedText(record.snippet) ?? ''
  const publishedAt = normalizePublishedAt(record.publishedAt)
  const providerRank = normalizeProviderRank(options.providerRank ?? record.providerRank)
  const faviconUrl = sanitizeSearchResultFaviconUrl(record.faviconUrl ?? record.favicon)

  return {
    // Provider normalization may already have hidden credentials. Keep its
    // opaque identity when the Host validates the normalized result again.
    sourceId: typeof record.sourceId === 'string' && /^web-search-source:[0-9a-f]+$/u.test(record.sourceId)
      ? record.sourceId : `web-search-source:${fnv1a32(new URL(record.url as string).toString())}`,
    title,
    url,
    snippet,
    ...(publishedAt ? { publishedAt } : {}),
    providerRank,
    ...(faviconUrl ? { faviconUrl } : {}),
  }
}

export function sanitizeRuntimeWebSearchResults(
  values: unknown,
  options: { maxResults?: unknown } = {},
): RuntimeWebSearchNormalizedResult[] {
  if (!Array.isArray(values)) {
    return []
  }
  const maxResults = normalizeMaxResults(options.maxResults)
  const results: RuntimeWebSearchNormalizedResult[] = []
  for (const value of values) {
    const result = sanitizeRuntimeWebSearchResult(value, {
      providerRank: results.length + 1,
    })
    if (result) {
      results.push(result)
    }
    if (results.length >= maxResults) {
      break
    }
  }
  return results
}

function normalizeMaxResults(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return WEB_SEARCH_DEFAULT_RESULT_COUNT
  }
  return Math.max(1, Math.min(WEB_SEARCH_MAX_RESULTS, Math.trunc(value)))
}

function normalizedText(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  const text = value.trim().replace(/\s+/g, ' ')
  if (!text) {
    return null
  }
  return text
}

function normalizePublishedAt(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) {
    return undefined
  }
  return date.toISOString()
}

function normalizeProviderRank(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 1
  }
  return Math.min(1000, Math.trunc(value))
}

function sanitizeSearchResultUrl(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return null
  }
  if (isBlockedSearchResultHost(url.hostname)) {
    return null
  }
  return projectWebSourceUrl(url.toString()) ?? null
}

/** 图标地址比结果地址收得更紧：只要 https，并且过同一张主机黑名单。 */
function sanitizeSearchResultFaviconUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 2048) {
    return null
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password) {
    return null
  }
  if (isBlockedSearchResultHost(url.hostname)) {
    return null
  }
  url.hash = ''
  return url.toString()
}

function isBlockedSearchResultHost(hostname: string): boolean {
  const host = hostname.trim().replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
  if (!host || !host.includes('.')) {
    return true
  }
  if (
    host === 'localhost'
    || host === 'metadata.google.internal'
    || host === '169.254.169.254'
    || host === 'metadata'
  ) {
    return true
  }
  if (isPrivateIPv4(host) || isPrivateIPv6(host)) {
    return true
  }
  return false
}

function isPrivateIPv4(host: string): boolean {
  const parts = host.split('.')
  if (parts.length !== 4) return false
  const octets = parts.map((part) => Number(part))
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false
  }
  const [a, b] = octets
  return a === 10
    || a === 127
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || a >= 224
}

function isPrivateIPv6(host: string): boolean {
  const normalized = host.toLowerCase()
  if (normalized === '::1' || normalized === '::') {
    return true
  }
  const first = Number.parseInt(normalized.split(':')[0] || '0', 16)
  if (!Number.isFinite(first)) {
    return false
  }
  return (first & 0xfe00) === 0xfc00
    || (first & 0xffc0) === 0xfe80
    || (first & 0xff00) === 0xff00
}

function blockQuery(
  reasonCode: RuntimeWebSearchQueryBlockDecision['reasonCode'],
  safeSummary: string,
): RuntimeWebSearchQueryBlockDecision {
  return {
    schemaVersion: RUNTIME_WEB_SEARCH_POLICY_VERSION,
    status: 'blocked',
    reasonCode,
    safeSummary,
    nextAllowedActions: [
      'Provide a non-empty query string.',
    ],
  }
}

function fnv1a32(value: string) {
  let hash = 0x811c9dc5
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}
