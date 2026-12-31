// SPDX-License-Identifier: MPL-2.0
import { META_IMAGE } from '@shared/providers/capabilities/meta'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import { parseProviderErrorBody, providerErrorDetail } from '@shared/providers/provider-error-body'
import {
  classifyModalityEndpoint,
  QWEN_IMAGE,
  isModalityProviderId,
  stripModalityCatalogVendorPrefix,
  type ClassifiedModalityEndpoint,
  type ModalityProviderId,
} from '@shared/contracts/modalityRouting'
import {
  GOOGLE_VERTEX_PROVIDER_ID,
  resolveProviderCredentialRouteBaseUrl,
} from '@shared/providers/googleVertex'
import {
  getProviderApiKeyEntries,
  loadConfig,
  type ApiProviderConfig,
  type AppConfig,
} from '../config/config-store'
import { selectProviderCredential } from '../providers/auth/provider-credential-pool-service'
import { matchesGenerationService } from '../providers/local/runtime-options'

export function isLocalModalityEndpoint(baseUrl: unknown) {
  if (typeof baseUrl !== 'string') return false
  try {
    const url = new URL(baseUrl)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && isLoopbackProviderEndpoint(baseUrl)
  } catch { return false }
}

export interface ResolvedModalityChannel {
  readonly channelId: string
  readonly providerId: ModalityProviderId
  readonly providerConfig: ApiProviderConfig
  readonly endpoint: ClassifiedModalityEndpoint
}

export interface ModalityApiKeyAttempt {
  readonly credentialId: string
  readonly apiKey: string
  readonly effectiveBaseUrl?: string | undefined
  readonly endpoint: ClassifiedModalityEndpoint
}

export function collectModalityChannelSecrets(channel: ResolvedModalityChannel): string[] {
  return getProviderApiKeyEntries(channel.providerConfig)
    .map((entry) => entry.apiKey.trim())
    .filter(Boolean)
}

export function redactModalitySecret(message: string, secrets: readonly string[]): string {
  let sanitized = message
  for (const secret of secrets) {
    const trimmed = secret.trim()
    if (trimmed.length >= 4) {
      sanitized = sanitized.split(trimmed).join('[REDACTED]')
    }
  }
  return sanitized
}

export async function readUpstreamErrorDetail(response: Response, secrets: readonly string[]): Promise<string> {
  const raw = (await response.text().catch(() => '')).trim()
  if (!raw) return `HTTP ${response.status}`
  const detail = providerErrorDetail(parseProviderErrorBody(raw))
  const message = typeof detail?.message === 'string' && detail.message.trim() ? detail.message : raw
  return `HTTP ${response.status}: ${redactModalitySecret(message, secrets).slice(0, 600)}`
}

export function inferModalityProviderFromModel(modelId: string | undefined): ModalityProviderId | undefined {
  if (!modelId) return undefined
  const normalized = stripModalityCatalogVendorPrefix(modelId).trim().toLowerCase()
  if (!normalized) return undefined
  if (normalized === META_IMAGE) return 'meta_muse'
  if (normalized === QWEN_IMAGE) return 'qwen'
  if (
    normalized.startsWith('gemini-')
    || normalized.startsWith('imagen-')
  ) {
    return 'google'
  }
  if (
    normalized.startsWith('gpt-image-')
    || normalized.startsWith('chatgpt-image-')
    || normalized.startsWith('dall-e-')
    || normalized === 'gpt-6-luna'
  ) {
    return 'openai'
  }
  return undefined
}

export function inspectConfiguredModalityChannel(
  channelId: string,
  config: Readonly<Pick<AppConfig, 'providers' | 'providerApiKeyStoreUnavailable'>>,
  acceptEndpoint?: (endpoint: ClassifiedModalityEndpoint) => boolean,
): ResolvedModalityChannel | null {
  // Vertex AI is not an OpenAI-compatible Bearer relay; native Vertex image
  // generation is not implemented on this modality channel.
  if (channelId === GOOGLE_VERTEX_PROVIDER_ID) return null
  const providerConfig = Object.hasOwn(config.providers, channelId)
    ? config.providers[channelId]
    : undefined
  if (!providerConfig || providerConfig.modelPolicy?.disabled || providerConfig.localRuntimeUnavailable
    || providerConfig.authType === 'oauth' || providerConfig.protocolAdapterId) return null
  const providerId = isModalityProviderId(channelId) ? channelId : 'openai'
  const entries = config.providerApiKeyStoreUnavailable
    ? []
    : getProviderApiKeyEntries(providerConfig).filter((entry) => entry.enabled !== false && Boolean(entry.apiKey.trim()))
  if (entries.length === 0) {
    if (!isLocalModalityEndpoint(providerConfig.baseUrl)) return null
    const endpoint = classifyModalityEndpoint(channelId, providerConfig.baseUrl)
    if (endpoint.protocol === 'invalid' || endpoint.protocol === 'unconfigured' || !endpoint.supportsImageGeneration
      || (acceptEndpoint && !acceptEndpoint(endpoint))) {
      return null
    }
    return { channelId, providerId, providerConfig, endpoint }
  }
  let fallbackEndpoint: ClassifiedModalityEndpoint | null = null
  const fixedId = !allowsModalityKeyFailover(providerConfig) && providerConfig.activeApiKeyId
  for (const entry of entries) {
    if (fixedId && fixedId !== entry.id) continue
    let effectiveBaseUrl: string | undefined
    try {
      effectiveBaseUrl = resolveProviderCredentialRouteBaseUrl({
        provider: channelId,
        channelBaseUrl: providerConfig.baseUrl,
        credential: entry,
        credentialCount: entries.length,
      })
    } catch {
      // Isolate unreadable per-credential route errors so healthy siblings still work.
      continue
    }
    if (!matchesGenerationService(providerConfig, effectiveBaseUrl)) continue
    const endpoint = classifyModalityEndpoint(channelId, effectiveBaseUrl ?? providerConfig.baseUrl)
    if (endpoint.protocol === 'invalid' || endpoint.protocol === 'unconfigured' || !endpoint.supportsImageGeneration
      || (acceptEndpoint && !acceptEndpoint(endpoint))) {
      continue
    }
    if (endpoint.supportsImageEdit) {
      return { channelId, providerId, providerConfig, endpoint }
    }
    fallbackEndpoint ??= endpoint
  }
  if (!fallbackEndpoint) return null
  return { channelId, providerId, providerConfig, endpoint: fallbackEndpoint }
}

export interface ModalityCredentialRecovery {
  retryAt?: number
}

/** Validate the credential's actual endpoint before allocating a pool position. */
export function selectModalityCredential<Endpoint extends object>(
  channel: Pick<ResolvedModalityChannel, 'channelId' | 'providerConfig'>,
  sessionId: string | undefined,
  excluded: readonly string[],
  classify: (url: string | undefined) => Endpoint | null,
  recovery?: ModalityCredentialRecovery,
) {
  const { channelId, providerConfig } = channel
  if (providerConfig.modelPolicy?.disabled) return null
  const automatic = allowsModalityKeyFailover(providerConfig)
  if (excluded.length && !automatic) return null
  const entries = getProviderApiKeyEntries(providerConfig)
    .filter(entry => entry.enabled !== false && entry.apiKey.trim())
  if (!entries.length) {
    const baseUrl = providerConfig.baseUrl
    if (excluded.length || providerConfig.activeApiKeyId || typeof baseUrl !== 'string' || !isLocalModalityEndpoint(baseUrl)) return null
    const endpoint = classify(baseUrl)
    return endpoint && { credentialId: 'loopback', apiKey: '', effectiveBaseUrl: baseUrl, endpoint }
  }

  const candidates = new Map<string, { credentialId: string; apiKey: string; effectiveBaseUrl: string | undefined; endpoint: Endpoint }>()
  const skip = new Set(excluded)
  const pinned = !automatic && providerConfig.activeApiKeyId
  for (const entry of entries) {
    if (skip.has(entry.id) || (pinned && entry.id !== pinned)) continue
    try {
      const effectiveBaseUrl = resolveProviderCredentialRouteBaseUrl({
        provider: channelId, channelBaseUrl: providerConfig.baseUrl, credential: entry, credentialCount: entries.length,
      })
      const endpoint = matchesGenerationService(providerConfig, effectiveBaseUrl) ? classify(effectiveBaseUrl) : null
      if (endpoint) {
        candidates.set(entry.id, { credentialId: entry.id, apiKey: entry.apiKey.trim(), effectiveBaseUrl, endpoint })
        continue
      }
    } catch { /* Preserve other usable endpoints. */ }
    skip.add(entry.id)
  }
  if (!candidates.size) return null
  const first = candidates.values().next().value!
  const fixed = !automatic ? providerConfig.activeApiKeyId ?? first.credentialId : undefined
  if (fixed && !candidates.has(fixed)) return null
  let selection
  try {
    selection = selectProviderCredential(channelId, {
      ...providerConfig, authType: 'api_key', ...(fixed && { activeApiKeyId: fixed }),
    }, sessionId, { exclude: [...skip] })
  } catch {
    // An unreadable assignment store is distinct from the pool refusing a credential.
    return fixed ? candidates.get(fixed) ?? null : first
  }
  if (selection.reason === 'unavailable') {
    if (recovery && selection.retryAt !== undefined) {
      recovery.retryAt = Math.min(recovery.retryAt ?? Infinity, selection.retryAt)
    }
    return null
  }
  if (!selection.credentialId || (fixed && selection.credentialId !== fixed)) return null
  return candidates.get(selection.credentialId) ?? null
}

export function selectNextModalityApiKey(
  channel: ResolvedModalityChannel,
  sessionId: string | undefined,
  excludedCredentialIds: readonly string[],
  options?: {
    readonly requireImageEdit?: boolean | undefined
    readonly recovery?: ModalityCredentialRecovery
    readonly acceptEndpoint?: (endpoint: ClassifiedModalityEndpoint) => boolean
  },
): ModalityApiKeyAttempt | null {
  return selectModalityCredential(channel, sessionId, excludedCredentialIds, url => {
    if (isLocalModalityEndpoint(channel.providerConfig.baseUrl) && !isLocalModalityEndpoint(url ?? channel.providerConfig.baseUrl)) return null
    const endpoint = classifyModalityEndpoint(channel.channelId, url ?? channel.providerConfig.baseUrl)
    if (endpoint.protocol === 'invalid' || endpoint.protocol === 'unconfigured' || !endpoint.supportsImageGeneration
      || (options?.requireImageEdit && !endpoint.supportsImageEdit)
      || (options?.acceptEndpoint && !options.acceptEndpoint(endpoint))) return null
    return endpoint
  }, options?.recovery)
}

export function allowsModalityKeyFailover(config: ApiProviderConfig): boolean {
  return config.keyRotationMode === 'failover' || config.keyRotationMode === 'round_robin'
}

export function isRetryableCredentialHttpStatus(status: number): boolean {
  return status === 401 || status === 402 || status === 403 || status === 429
}

export function loadActiveModalityConfigSnapshot(): AppConfig {
  return loadConfig()
}

export { isModalityProviderId }
