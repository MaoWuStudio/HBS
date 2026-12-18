// SPDX-License-Identifier: MPL-2.0
import { parseRuntimeUrl } from '@shared/runtime/runtimeUrl'
import { isOfficialQwenHost } from '@shared/providers/openaiProtocol'
import { resolveCompatibleModelPolicy } from '@shared/providers/capabilities/resolve'
import { GOOGLE_VERTEX_PROVIDER_ID, readGoogleVertexEndpoint } from '@shared/providers/googleVertex'
import {
  OPENAI_CODEX_FALLBACK_MODELS,
  resolveProviderRouteBaseUrl,
} from '@shared/providers/providerDefaults'
import type {
  ProviderVisionCapability,
  ProviderVisionCapabilityInput,
} from '@shared/providers/providerVisionCapability'
import {
  RUNTIME_PROMPT_IMAGE_MEDIA_TYPES,
  isRuntimePromptImageMediaType,
  type RuntimePromptImageMediaType,
} from '@shared/runtime/context/runtimePromptImage'
import { resolveMainModelInputModalities } from '../providers/capabilities/main-context-capability-registry'
import { lookupOfficialGoogleModelInputModalities } from '../providers/catalog/google-vertex-models'
import { peekMainMaintainedModelCatalog } from '../providers/catalog/main-maintained-model-catalog'
import { isTrustedMaintainedCatalogRoute, lookupMaintainedModel } from '../providers/catalog/maintained-model-catalog'

export const PROVIDER_VISION_PROJECTION_VERSION = 3 as const

export interface ProviderVisionOverrideInput {
  capabilityOverride?: ProviderVisionCapability | null
  mediaTypesOverride?: readonly RuntimePromptImageMediaType[] | null
}

export interface ProviderVisionModelMetadataInput {
  /** Exact Provider-owned model metadata. Presence, including an empty array, is authoritative. */
  inputModalities?: readonly string[] | null
}

export function resolveProviderVisionCapability(
  input: ProviderVisionCapabilityInput & ProviderVisionModelMetadataInput,
): ProviderVisionCapability {
  const provider = normalizeIdentifier(input.provider)
  const model = normalizeIdentifier(input.model)

  if (!provider || !model) return 'unknown'
  const providerModalities = normalizeInputModalities(input.inputModalities)
    ?? resolveMainModelInputModalities({
      provider,
      model: input.model,
      endpoint: input.endpoint,
    })
  if (providerModalities !== undefined) {
    return providerModalities.includes('image') ? 'supported' : 'unsupported'
  }
  if (resolveCompatibleModelPolicy({ provider, baseUrl: input.endpoint ?? undefined }, model).vision) return 'supported'
  if (!isOfficialProviderEndpoint(provider, input.endpoint)
    && !isTrustedMaintainedCatalogRoute({ providerId: provider, selectedBaseUrl: input.endpoint ?? undefined })) return 'unknown'
  if (
    provider === 'openai-codex'
    && OPENAI_CODEX_FALLBACK_MODELS.some((candidate) => candidate === model)
  ) return 'supported'
  if (
    (provider === 'google' || provider === GOOGLE_VERTEX_PROVIDER_ID)
    && isOfficialProviderEndpoint(provider, input.endpoint)
  ) {
    const officialGoogleModalities = lookupOfficialGoogleModelInputModalities(model)
    if (officialGoogleModalities !== undefined) {
      return officialGoogleModalities.includes('image') ? 'supported' : 'unsupported'
    }
  }
  const maintained = lookupMaintainedModel(
    peekMainMaintainedModelCatalog(),
    provider,
    input.model?.trim() ?? '',
    input.endpoint ?? undefined,
  )
  return maintained?.inputModalities === undefined
    ? 'unknown'
    : maintained.inputModalities.includes('image')
      ? 'supported'
      : 'unsupported'
}

export function isProviderImageMediaTypeSupported(
  input: ProviderVisionCapabilityInput & ProviderVisionModelMetadataInput & { mediaType: string },
): boolean {
  if (resolveProviderVisionCapability(input) === 'unsupported') return false
  return isRuntimePromptImageMediaType(input.mediaType)
}

export function resolveProviderPromptImageSupport(
  input: ProviderVisionCapabilityInput
    & ProviderVisionOverrideInput
    & ProviderVisionModelMetadataInput
    & { enabled: boolean },
): {
  capability: ProviderVisionCapability
  mediaTypes?: RuntimePromptImageMediaType[]
} {
  const detectedCapability = resolveProviderVisionCapability(input)
  const capabilityOverride = normalizeCapabilityOverride(input.capabilityOverride)
  const capability = input.enabled
    ? capabilityOverride ?? detectedCapability
    : 'unsupported'
  const mediaTypesOverride = normalizeMediaTypesOverride(input.mediaTypesOverride)
  // These are original formats the Host can read. The actual endpoint's wire
  // formats are handled by provider-manager-image-preparation, after tool reads.
  return {
    capability,
    ...(capability !== 'unsupported'
      ? {
          mediaTypes: mediaTypesOverride ?? [...RUNTIME_PROMPT_IMAGE_MEDIA_TYPES],
        }
      : {}),
  }
}

/**
 * Stable provider-transcript partition for the exact image projection rules.
 * This remains separate from protocol profile versions so capability/catalog
 * changes cannot replay durable tool images under a different projection.
 */
export function createProviderVisionProjectionIdentity(input: Readonly<{
  capability: ProviderVisionCapability | undefined
  mediaTypes?: readonly RuntimePromptImageMediaType[]
}>): string {
  const capability = normalizeCapabilityOverride(input.capability) ?? 'unsupported'
  const mediaTypes = capability !== 'unsupported'
    ? input.mediaTypes === undefined
      ? '*'
      : normalizeMediaTypesOverride(input.mediaTypes)?.join(',') || 'none'
    : 'none'
  return `vision-projection@${PROVIDER_VISION_PROJECTION_VERSION}:${capability}:${mediaTypes}`
}

function normalizeCapabilityOverride(value: unknown): ProviderVisionCapability | undefined {
  return value === 'supported' || value === 'unsupported' || value === 'unknown'
    ? value
    : undefined
}

function normalizeMediaTypesOverride(
  value: readonly RuntimePromptImageMediaType[] | null | undefined,
): RuntimePromptImageMediaType[] | undefined {
  if (!Array.isArray(value)) return undefined
  const requested = new Set(value.filter(isRuntimePromptImageMediaType))
  return RUNTIME_PROMPT_IMAGE_MEDIA_TYPES.filter((mediaType) => requested.has(mediaType))
}

function normalizeInputModalities(value: readonly string[] | null | undefined) {
  if (!Array.isArray(value) || value.length > 32) return undefined
  const modalities = new Set<string>()
  for (const item of value) {
    if (typeof item !== 'string') return undefined
    const normalized = item.trim().toLowerCase()
    if (!normalized || normalized.length > 64) return undefined
    modalities.add(normalized)
  }
  return [...modalities].sort()
}

function isOfficialProviderHostname(provider: string, host: string, canonicalHost: string): boolean {
  switch (provider) {
    case 'qwen':
      return isOfficialQwenHost(host)
    case 'moonshotai':
      return host === 'api.moonshot.cn' || host === 'api.moonshot.ai'
    case 'minimax':
      return host === 'api.minimax.cn' || host === 'api.minimaxi.com' || host === 'api.minimax.io'
    case 'zhipuai':
      return host === 'open.bigmodel.cn' || host === 'api.z.ai'
    case 'volcengine':
      return /^ark\.[a-z0-9-]+\.volces\.com$/u.test(host) || /^ark\.[a-z0-9-]+\.bytepluses\.com$/u.test(host)
    default:
      return host === canonicalHost
  }
}

function isOfficialProviderEndpoint(
  provider: string,
  endpoint: string | null | undefined,
): boolean {
  if (provider === GOOGLE_VERTEX_PROVIDER_ID) {
    try {
      readGoogleVertexEndpoint(endpoint ?? undefined)
      return true
    } catch {
      return false
    }
  }
  const canonicalEndpoint = resolveProviderRouteBaseUrl(provider, undefined)
  if (!canonicalEndpoint) return false
  const canonicalUrl = parseRuntimeUrl(canonicalEndpoint)
  const selectedUrl = typeof endpoint === 'string' && endpoint.trim()
    ? parseRuntimeUrl(endpoint.trim())
    : canonicalUrl
  return Boolean(
    canonicalUrl
    && selectedUrl
    && canonicalUrl.protocol === 'https:'
    && selectedUrl.protocol === 'https:'
    && isOfficialProviderHostname(
      provider,
      selectedUrl.hostname.toLowerCase(),
      canonicalUrl.hostname.toLowerCase(),
    ),
  )
}

function normalizeIdentifier(value: string | null | undefined): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : ''
}
