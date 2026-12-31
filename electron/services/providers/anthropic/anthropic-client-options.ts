// SPDX-License-Identifier: MPL-2.0
import { isMiniMaxMessagesProvider } from './minimax-messages-policy'
import type { ClientOptions } from '@anthropic-ai/sdk'
import { GOOGLE_VERTEX_PROVIDER_ID } from '@shared/providers/googleVertex'
import { isOfficialAnthropicMessagesBaseUrl } from '@shared/providers/providerDefaults'

export const ANTHROPIC_API_VERSION_2026_10_21 = '2026-10-21' as const
export const ANTHROPIC_LEGACY_API_VERSION = '2023-06-01' as const

const MAX_BEARER_RELAY_CACHE_SIZE = 128
const bearerPreferredAnthropicEndpoints = new Set<string>()

function rememberBearerPreferredAnthropicEndpoint(key: string): void {
  if (bearerPreferredAnthropicEndpoints.has(key)) return
  if (bearerPreferredAnthropicEndpoints.size >= MAX_BEARER_RELAY_CACHE_SIZE) {
    const oldest = bearerPreferredAnthropicEndpoints.values().next().value
    if (oldest !== undefined) bearerPreferredAnthropicEndpoints.delete(oldest)
  }
  bearerPreferredAnthropicEndpoints.add(key)
}

export function clearAnthropicRelayAuthCacheForTests(): void {
  bearerPreferredAnthropicEndpoints.clear()
}

/** Select the Models response contract containing per-model output capacity and capabilities. */
export const ANTHROPIC_MODEL_METADATA_HEADERS = { 'anthropic-version': ANTHROPIC_API_VERSION_2026_10_21 }

export function isOfficialAnthropicMessagesEndpoint(baseUrl?: string): boolean {
  return isOfficialAnthropicMessagesBaseUrl(baseUrl)
}

/**
 * Official Anthropic endpoints speak API 2026-10-21 (Bearer auth, no legacy
 * sampling parameters). Third-party Anthropic-compatible gateways stay on
 * 2023-06-01 + x-api-key until they advertise the newer contract.
 */
export function usesAnthropicApiVersion20261021(
  config: Readonly<{ provider?: string; baseUrl?: string; keyless?: boolean }>,
): boolean {
  return !config.keyless
    && (config.provider ?? 'anthropic').trim().toLowerCase() === 'anthropic'
    && isOfficialAnthropicMessagesEndpoint(config.baseUrl)
}

/**
 * `@anthropic-ai/sdk` appends `/v1/messages` and `/v1/models` to `baseURL`.
 * Strip a trailing `/v1` segment so endpoints configured as `.../v1` or
 * `.../anthropic/v1` do not resolve to `.../v1/v1/messages`.
 */
export function normalizeAnthropicSdkBaseUrl(baseUrl?: string): string | undefined {
  const trimmed = baseUrl?.trim()
  if (!trimmed) return undefined
  const withoutTrailingSlash = trimmed.replace(/\/+$/u, '')
  const stripped = withoutTrailingSlash.replace(/\/v1$/iu, '')
  return stripped || withoutTrailingSlash
}

function anthropicRelayAuthFallbackKey(provider: string, baseUrl?: string): string | undefined {
  const normalizedProvider = provider.trim().toLowerCase()
  if (
    normalizedProvider === GOOGLE_VERTEX_PROVIDER_ID
    || isMiniMaxMessagesProvider(normalizedProvider)
    || normalizedProvider === 'moonshotai'
    || usesAnthropicApiVersion20261021({ provider: normalizedProvider, baseUrl })
  ) {
    return undefined
  }
  return normalizeAnthropicSdkBaseUrl(baseUrl)?.toLowerCase()
}

/**
 * Select the wire auth and API version contract per endpoint:
 * - Official Anthropic API: SDK 1.x native `2026-10-21` + `Authorization: Bearer`.
 * - Google Vertex AI: GCP OAuth Bearer + `vertex-2023-10-16` in request body.
 * - MiniMax / Moonshot: provider-specific Bearer auth.
 * - Other Anthropic-compatible gateways: `2023-06-01` + `x-api-key` (or `Authorization: Bearer` once learned).
 */
export function anthropicClientWireOptions(
  apiKey: string,
  provider = 'anthropic',
  baseUrl?: string,
): Pick<ClientOptions, 'apiKey' | 'authToken' | 'defaultHeaders'> {
  const normalizedProvider = provider.trim().toLowerCase()
  if (normalizedProvider === GOOGLE_VERTEX_PROVIDER_ID) {
    return {
      apiKey: null,
      authToken: null,
      defaultHeaders: { Authorization: null, 'x-api-key': null, 'anthropic-version': null },
    }
  }
  if (isMiniMaxMessagesProvider(normalizedProvider)) {
    return {
      apiKey: null,
      authToken: apiKey,
      defaultHeaders: { Authorization: `Bearer ${apiKey}`, 'x-api-key': null, 'anthropic-version': null },
    }
  }
  if (normalizedProvider === 'moonshotai') {
    return {
      apiKey: null,
      authToken: apiKey,
      defaultHeaders: { Authorization: `Bearer ${apiKey}`, 'x-api-key': null, 'anthropic-version': ANTHROPIC_LEGACY_API_VERSION },
    }
  }
  if (usesAnthropicApiVersion20261021({ provider: normalizedProvider, baseUrl })) {
    return {
      apiKey,
      authToken: null,
      defaultHeaders: {
        'anthropic-version': ANTHROPIC_API_VERSION_2026_10_21,
        'x-api-key': null,
      },
    }
  }
  const relayKey = anthropicRelayAuthFallbackKey(normalizedProvider, baseUrl)
  if (relayKey && bearerPreferredAnthropicEndpoints.has(relayKey)) {
    return {
      apiKey: null,
      authToken: apiKey,
      defaultHeaders: {
        'anthropic-version': ANTHROPIC_LEGACY_API_VERSION,
        'x-api-key': null,
        Authorization: `Bearer ${apiKey}`,
      },
    }
  }
  return {
    apiKey,
    authToken: null,
    defaultHeaders: {
      'anthropic-version': ANTHROPIC_LEGACY_API_VERSION,
      'x-api-key': apiKey,
      Authorization: null,
    },
  }
}

function withAnthropicAuthHeader(
  init: RequestInit | undefined,
  mode: 'x-api-key' | 'bearer',
  apiKey: string,
): RequestInit {
  const headers = new Headers(init?.headers)
  if (mode === 'bearer') {
    headers.delete('x-api-key')
    headers.set('authorization', `Bearer ${apiKey}`)
  } else {
    headers.delete('authorization')
    headers.set('x-api-key', apiKey)
  }
  return { ...init, headers }
}

/**
 * Custom Anthropic-compatible relays default to `x-api-key`, but a minority
 * only accept `Authorization: Bearer`. On an HTTP 401 before streaming starts,
 * retry once with the alternate auth header and cache the working convention
 * per normalized relay base URL so subsequent calls succeed on the first try.
 */
export function createAnthropicRelayAuthFallbackFetch(
  baseFetch: typeof fetch,
  config: Readonly<{ apiKey?: string; provider?: string; baseUrl?: string }>,
): typeof fetch {
  const apiKey = config.apiKey
  if (!apiKey) return baseFetch
  const relayKey = anthropicRelayAuthFallbackKey(config.provider ?? 'anthropic', config.baseUrl)
  if (!relayKey) return baseFetch
  const bearerValue = `Bearer ${apiKey}`
  return async (input, init) => {
    if (input instanceof Request || init?.body instanceof ReadableStream) {
      return baseFetch(input, init)
    }
    const headers = new Headers(init?.headers)
    const sentXApiKey = headers.get('x-api-key') === apiKey && !headers.has('authorization')
    const sentBearer = headers.get('authorization') === bearerValue && !headers.has('x-api-key')
    if (!sentXApiKey && !sentBearer) {
      return baseFetch(input, init)
    }
    const initialMode: 'x-api-key' | 'bearer' = sentXApiKey && bearerPreferredAnthropicEndpoints.has(relayKey)
      ? 'bearer'
      : sentBearer
        ? 'bearer'
        : 'x-api-key'
    const firstInit = initialMode === (sentBearer ? 'bearer' : 'x-api-key')
      ? init
      : withAnthropicAuthHeader(init, initialMode, apiKey)
    const firstResponse = await baseFetch(input, firstInit)
    if (firstResponse.status !== 401 || init?.signal?.aborted) {
      return firstResponse
    }
    const fallbackMode: 'x-api-key' | 'bearer' = initialMode === 'x-api-key' ? 'bearer' : 'x-api-key'
    const retryResponse = await baseFetch(input, withAnthropicAuthHeader(init, fallbackMode, apiKey))
    if (retryResponse.status !== 401 && retryResponse.status !== 403) {
      if (fallbackMode === 'bearer') rememberBearerPreferredAnthropicEndpoint(relayKey)
      else bearerPreferredAnthropicEndpoints.delete(relayKey)
      void firstResponse.body?.cancel().catch(() => {})
      return retryResponse
    }
    if (initialMode === 'bearer') bearerPreferredAnthropicEndpoints.delete(relayKey)
    void retryResponse.body?.cancel().catch(() => {})
    return firstResponse
  }
}
