// SPDX-License-Identifier: MPL-2.0
import { WEB_SEARCH_SERVICES } from '@shared/contracts/webSearch'
import { WEB_SEARCH_MAX_RESULTS } from '@shared/tools/webSearchLimits'

export const RUNTIME_WEB_SEARCH_PROVIDER_CONFIG_VERSION = '2026-06-14.runtime-web-search-provider-config.v1' as const

export type RuntimeWebSearchKnownProviderId =
  | 'deepseek'
  | 'brave'
  | 'tavily'
  | 'exa'
  | 'serper'
  | 'bing'
  | 'mock'
  | 'disabled'

export type RuntimeWebSearchProviderConfigStatus = 'disabled' | 'enabled'

export interface RuntimeWebSearchProviderConfig {
  schemaVersion: typeof RUNTIME_WEB_SEARCH_PROVIDER_CONFIG_VERSION
  providerId: RuntimeWebSearchKnownProviderId
  displayName: string
  status: RuntimeWebSearchProviderConfigStatus
  apiKeyRef?: string
  endpoint?: string
  region?: string
  maxResults: number
  audit: {
    logProviderId: boolean
    logResultCount: boolean
    logQueryText: boolean
  }
}

export interface RuntimeWebSearchProviderConfigAllowDecision {
  schemaVersion: typeof RUNTIME_WEB_SEARCH_PROVIDER_CONFIG_VERSION
  status: 'allowed'
  reasonCode: 'web_search_provider_config_allowed'
  config: RuntimeWebSearchProviderConfig
}

export interface RuntimeWebSearchProviderConfigBlockDecision {
  schemaVersion: typeof RUNTIME_WEB_SEARCH_PROVIDER_CONFIG_VERSION
  status: 'blocked'
  reasonCode:
    | 'web_search_provider_config_provider_blocked'
    | 'web_search_provider_config_status_blocked'
    | 'web_search_provider_config_raw_secret_blocked'
    | 'web_search_provider_config_key_ref_required'
    | 'web_search_provider_config_key_ref_blocked'
    | 'web_search_provider_config_key_ref_mismatch'
    | 'web_search_provider_config_endpoint_blocked'
    | 'web_search_provider_config_metadata_blocked'
  safeSummary: string
  nextAllowedActions: string[]
}

export type RuntimeWebSearchProviderConfigDecision =
  | RuntimeWebSearchProviderConfigAllowDecision
  | RuntimeWebSearchProviderConfigBlockDecision

export interface RuntimeWebSearchProviderConfigProjection {
  schemaVersion: typeof RUNTIME_WEB_SEARCH_PROVIDER_CONFIG_VERSION
  providerId: RuntimeWebSearchKnownProviderId
  displayName: string
  status: RuntimeWebSearchProviderConfigStatus
  hasApiKeyRef: boolean
  endpointHost?: string
  region?: string
  maxResults: number
  audit: RuntimeWebSearchProviderConfig['audit']
}

const KNOWN_PROVIDER_IDS = new Set<RuntimeWebSearchKnownProviderId>([
  'deepseek',
  'brave',
  'tavily',
  'exa',
  'serper',
  'bing',
  'mock',
  'disabled',
])
const PROVIDERS_REQUIRING_API_KEY = new Set<RuntimeWebSearchKnownProviderId>([
  'deepseek',
  'brave',
  'tavily',
  'exa',
  'serper',
  'bing',
])
const MAX_DISPLAY_NAME_LENGTH = 80
const MAX_REGION_LENGTH = 48
const CONTROL_CHAR_RE = /[\0-\x1F\x7F]/
const RAW_SECRET_FIELD_NAMES = new Set([
  'apiKey',
  'api_key',
  'apikey',
  'token',
  'accessToken',
  'access_token',
  'secret',
  'password',
  'authorization',
  'headers',
  'cookie',
  'cookies',
])
const SECRET_REF_RE = /^secret:web-search:[a-z0-9][a-z0-9-]{1,31}:[a-z0-9][a-z0-9_.:-]{3,95}$/i
const RAW_SECRET_VALUE_RE = /(?:sk-[a-z0-9]{10,}|bearer\s+[a-z0-9._~+/-]+=*|gh[pousr]_[a-z0-9_]{20,}|akia[0-9a-z]{16}|-----begin [a-z ]*private key-----|secret_[a-z0-9_]+)/i

export function createDefaultRuntimeWebSearchProviderConfigRegistry(): RuntimeWebSearchProviderConfig[] {
  return (Object.keys(WEB_SEARCH_SERVICES) as RuntimeWebSearchKnownProviderId[]).map(id => makeDisabledConfig(id, WEB_SEARCH_SERVICES[id].displayName))
}

export function evaluateRuntimeWebSearchProviderConfig(input: {
  providerId?: unknown
  displayName?: unknown
  status?: unknown
  apiKeyRef?: unknown
  endpoint?: unknown
  region?: unknown
  maxResults?: unknown
  audit?: unknown
  [key: string]: unknown
}): RuntimeWebSearchProviderConfigDecision {
  const rawSecretField = findRawSecretField(input)
  if (rawSecretField) {
    return blockConfig(
      'web_search_provider_config_raw_secret_blocked',
      'Web search provider config must reference secrets by keyRef, not include raw credentials.',
    )
  }

  const providerId = normalizeProviderId(input.providerId)
  if (!providerId) {
    return blockConfig(
      'web_search_provider_config_provider_blocked',
      'Web search provider config must use a known provider id.',
    )
  }

  const status = normalizeStatus(input.status)
  if (!status) {
    return blockConfig(
      'web_search_provider_config_status_blocked',
      'Web search provider config status must be enabled or disabled.',
    )
  }

  const displayName = normalizeBoundedText(input.displayName, MAX_DISPLAY_NAME_LENGTH)
    ?? defaultProviderDisplayName(providerId)
  const region = normalizeBoundedText(input.region, MAX_REGION_LENGTH)
  const maxResults = normalizeMaxResults(input.maxResults)
  const audit = normalizeAudit(input.audit)
  const endpoint = normalizeEndpoint(input.endpoint)
  if (endpoint === null) {
    return blockConfig(
      'web_search_provider_config_endpoint_blocked',
      'Web search provider endpoint must be an https public origin without credentials, query, or fragment.',
    )
  }

  const apiKeyRef = normalizeApiKeyRef(input.apiKeyRef)
  if (input.apiKeyRef != null && !apiKeyRef) {
    return blockConfig(
      'web_search_provider_config_key_ref_blocked',
      'Web search provider apiKeyRef must be a host-owned secret reference, not raw key material.',
    )
  }
  if (apiKeyRef && providerIdFromApiKeyRef(apiKeyRef) !== providerId) {
    return blockConfig(
      'web_search_provider_config_key_ref_mismatch',
      'Web search provider apiKeyRef must be scoped to the selected provider.',
    )
  }
  if (status === 'enabled' && PROVIDERS_REQUIRING_API_KEY.has(providerId) && !apiKeyRef) {
    return blockConfig(
      'web_search_provider_config_key_ref_required',
      'This web search provider requires a host-owned apiKeyRef before it can be enabled.',
    )
  }
  if ((displayName && CONTROL_CHAR_RE.test(displayName)) || (region && CONTROL_CHAR_RE.test(region))) {
    return blockConfig(
      'web_search_provider_config_metadata_blocked',
      'Web search provider metadata must be short text without control characters.',
    )
  }

  return {
    schemaVersion: RUNTIME_WEB_SEARCH_PROVIDER_CONFIG_VERSION,
    status: 'allowed',
    reasonCode: 'web_search_provider_config_allowed',
    config: {
      schemaVersion: RUNTIME_WEB_SEARCH_PROVIDER_CONFIG_VERSION,
      providerId,
      displayName,
      status,
      ...(apiKeyRef ? { apiKeyRef } : {}),
      ...(endpoint ? { endpoint } : {}),
      ...(region ? { region } : {}),
      maxResults,
      audit,
    },
  }
}

export function projectRuntimeWebSearchProviderConfig(
  value: RuntimeWebSearchProviderConfig,
): RuntimeWebSearchProviderConfigProjection {
  return {
    schemaVersion: RUNTIME_WEB_SEARCH_PROVIDER_CONFIG_VERSION,
    providerId: value.providerId,
    displayName: value.displayName,
    status: value.status,
    hasApiKeyRef: Boolean(value.apiKeyRef),
    ...(value.endpoint ? { endpointHost: new URL(value.endpoint).host } : {}),
    ...(value.region ? { region: value.region } : {}),
    maxResults: value.maxResults,
    audit: { ...value.audit },
  }
}

function makeDisabledConfig(
  providerId: RuntimeWebSearchKnownProviderId,
  displayName: string,
): RuntimeWebSearchProviderConfig {
  return {
    schemaVersion: RUNTIME_WEB_SEARCH_PROVIDER_CONFIG_VERSION,
    providerId,
    displayName,
    status: 'disabled',
    maxResults: WEB_SEARCH_MAX_RESULTS,
    audit: defaultAudit(),
  }
}

function normalizeProviderId(value: unknown): RuntimeWebSearchKnownProviderId | null {
  if (typeof value !== 'string') {
    return 'disabled'
  }
  const id = value.trim().toLowerCase()
  return KNOWN_PROVIDER_IDS.has(id as RuntimeWebSearchKnownProviderId)
    ? id as RuntimeWebSearchKnownProviderId
    : null
}

function normalizeStatus(value: unknown): RuntimeWebSearchProviderConfigStatus | null {
  if (value == null) return 'disabled'
  return value === 'enabled' || value === 'disabled' ? value : null
}

function normalizeBoundedText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const text = value.trim().replace(/\s+/g, ' ')
  if (!text) {
    return undefined
  }
  return text.length > maxLength ? text.slice(0, maxLength) : text
}

function normalizeMaxResults(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return WEB_SEARCH_MAX_RESULTS
  }
  return Math.max(1, Math.min(WEB_SEARCH_MAX_RESULTS, Math.trunc(value)))
}

function normalizeAudit(value: unknown): RuntimeWebSearchProviderConfig['audit'] {
  const record = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
  return {
    logProviderId: record.logProviderId !== false,
    logResultCount: record.logResultCount !== false,
    logQueryText: false,
  }
}

function normalizeApiKeyRef(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const keyRef = value.trim()
  if (!keyRef || RAW_SECRET_VALUE_RE.test(keyRef)) {
    return undefined
  }
  return SECRET_REF_RE.test(keyRef) ? keyRef : undefined
}

function providerIdFromApiKeyRef(value: string): string | null {
  const match = /^secret:web-search:([a-z0-9][a-z0-9-]{1,31}):/i.exec(value)
  return match ? match[1].toLowerCase() : null
}

function normalizeEndpoint(value: unknown): string | undefined | null {
  if (value == null) return undefined
  if (typeof value !== 'string') {
    return null
  }
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (
    url.protocol !== 'https:'
    || url.username
    || url.password
    || url.search
    || url.hash
    || isBlockedEndpointHost(url.hostname)
  ) {
    return null
  }
  return `${url.protocol}//${url.host}${url.pathname === '/' ? '' : url.pathname.replace(/\/+$/, '')}`
}

function isBlockedEndpointHost(hostname: string): boolean {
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
  return isPrivateIPv4(host) || isPrivateIPv6(host)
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

function findRawSecretField(input: Record<string, unknown>): string | null {
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null) continue
    if (RAW_SECRET_FIELD_NAMES.has(key)) {
      return key
    }
    if (typeof value === 'string' && RAW_SECRET_VALUE_RE.test(value) && key !== 'apiKeyRef') {
      return key
    }
  }
  return null
}

function defaultProviderDisplayName(providerId: RuntimeWebSearchKnownProviderId): string {
  return WEB_SEARCH_SERVICES[providerId].displayName
}

function defaultAudit(): RuntimeWebSearchProviderConfig['audit'] {
  return {
    logProviderId: true,
    logResultCount: true,
    logQueryText: false,
  }
}

function blockConfig(
  reasonCode: RuntimeWebSearchProviderConfigBlockDecision['reasonCode'],
  safeSummary: string,
): RuntimeWebSearchProviderConfigBlockDecision {
  return {
    schemaVersion: RUNTIME_WEB_SEARCH_PROVIDER_CONFIG_VERSION,
    status: 'blocked',
    reasonCode,
    safeSummary,
    nextAllowedActions: [
      'Keep Web Search provider settings host-owned and disabled by default.',
      'Store API keys outside model-visible config and reference them by apiKeyRef only.',
      'Do not expose raw provider credentials, headers, cookies, or custom request fields.',
    ],
  }
}
