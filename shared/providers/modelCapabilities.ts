// SPDX-License-Identifier: MPL-2.0
import {
  resolveProviderRouteBaseUrl,
} from './providerDefaults'
import {
  isProviderStructuredToolsEvidence,
  type ProviderStructuredToolsAvailability,
  type ProviderStructuredToolsCapabilityProjection,
  type ProviderStructuredToolsEvidence,
} from './providerStructuredToolsCapability'
import { parseRuntimeUrl } from '../runtime/runtimeUrl'

export type ContextWindowSource =
  | 'provider_metadata'
  | 'provider_overflow_observation'
  | 'provider_catalog'
  | 'maintained_catalog'
  | 'user_override'
  | 'unknown'
  // Legacy values remain readable while persisted renderer state migrates.
  | 'known_catalog'
  | 'heuristic'
  | 'fallback'

export type ContextWindowStatus = 'known' | 'unknown'
export type CanonicalContextWindowSource =
  | 'provider_metadata'
  | 'provider_overflow_observation'
  | 'provider_catalog'
  | 'maintained_catalog'
  | 'user_override'

export type ProviderContextWindowOverflowAdapter =
  | 'openai-compatible'
  | 'google-openai-compatible'
  | 'google-generate-content'
  | 'openai-codex'
  | 'anthropic-messages'
  | 'xai-responses'

/**
 * Bounded, provider-neutral evidence extracted from a confirmed context
 * overflow. Raw Provider errors and messages are deliberately excluded.
 */
export interface ProviderContextWindowOverflowEvidence {
  readonly schemaVersion: 1
  readonly adapter: ProviderContextWindowOverflowAdapter
  readonly evidenceKind: 'structured_field' | 'strict_message'
  readonly limitKind: 'input' | 'total'
  readonly maximumTokens: number
  readonly requestedTokens?: number
}

/**
 * Provider-capacity accounting follows Codex's 95% usable-window and 90%
 * automatic-compaction relation. The absolute threshold is passed to Harness
 * Core independently so it is not multiplied by the usable-window reserve.
 */
export const EFFECTIVE_CONTEXT_WINDOW_RATIO = 0.95
export const AUTO_COMPACT_BASE_WINDOW_RATIO = 0.9
export const AUTO_COMPACT_EFFECTIVE_WINDOW_RATIO = (
  AUTO_COMPACT_BASE_WINDOW_RATIO / EFFECTIVE_CONTEXT_WINDOW_RATIO
)

export interface DerivedContextWindowCapacity {
  effectiveTokens: number
  autoCompactTriggerTokens: number
  baseTokens?: number
}

function normalizeContextWindowTokenCount(value: unknown): number | undefined {
  const numeric = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(numeric) && numeric > 0
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.floor(numeric))
    : undefined
}

export function deriveContextWindowCapacity(input: {
  baseTokens?: unknown
  /** Explicit provider-effective capacity. It is never reduced by another 5%. */
  effectiveTokens?: unknown
}): DerivedContextWindowCapacity | undefined {
  const baseTokens = normalizeContextWindowTokenCount(input.baseTokens)
  const explicitEffectiveTokens = normalizeContextWindowTokenCount(input.effectiveTokens)
  if (!baseTokens && !explicitEffectiveTokens) return undefined

  const effectiveTokens = explicitEffectiveTokens
    ? Math.min(explicitEffectiveTokens, baseTokens ?? explicitEffectiveTokens)
    : Math.floor(baseTokens! * EFFECTIVE_CONTEXT_WINDOW_RATIO)
  const autoCompactTriggerTokens = explicitEffectiveTokens
    ? Math.floor(effectiveTokens * AUTO_COMPACT_EFFECTIVE_WINDOW_RATIO)
    : Math.floor(baseTokens! * AUTO_COMPACT_BASE_WINDOW_RATIO)
  return {
    effectiveTokens,
    autoCompactTriggerTokens: Math.min(effectiveTokens, autoCompactTriggerTokens),
    ...(baseTokens ? { baseTokens } : {}),
  }
}

export type ContextWindowCapability =
  | {
      status: 'known'
      /** Effective provider input capacity after the single capacity reserve. */
      tokens: number
      /** Raw/base provider window when known. */
      baseTokens?: number
      /** Provider-visible input size that starts automatic compaction. */
      autoCompactTriggerTokens?: number
      source: CanonicalContextWindowSource
      identity?: ContextWindowCapabilityIdentity
      /** Provider-declared compaction compatibility hash/version, when available. */
      compactionCompatibilityId?: string
    }
  | {
      status: 'unknown'
      tokens: 0
      source: 'unknown'
      identity?: ContextWindowCapabilityIdentity
      compactionCompatibilityId?: string
    }

/**
 * Route-scoped identity for a context-window claim. Endpoint values are always
 * fingerprinted so capability records cannot collide across compatible APIs or
 * leak credentials embedded in custom URLs.
 */
export interface ContextWindowCapabilityIdentity {
  provider: string
  backendType: string
  productRoute: string
  endpointFingerprint: string
  model: string
  modelVersion: string
}

/** Exact route identity comparison; model names alone are never sufficient. */
export function contextWindowCapabilityIdentityEquals(
  left: ContextWindowCapabilityIdentity | null | undefined,
  right: ContextWindowCapabilityIdentity | null | undefined,
): boolean {
  if (!left || !right) return false
  return left.provider === right.provider
    && left.backendType === right.backendType
    && left.productRoute === right.productRoute
    && left.endpointFingerprint === right.endpointFingerprint
    && left.model === right.model
    && left.modelVersion === right.modelVersion
}

export function buildContextWindowCapabilityIdentity(input: {
  provider?: unknown
  backendType?: unknown
  productRoute?: unknown
  endpoint?: unknown
  endpointFingerprint?: unknown
  model?: unknown
  modelVersion?: unknown
}): ContextWindowCapabilityIdentity | undefined {
  const provider = capabilityIdentityPart(input.provider)?.toLowerCase()
  const model = capabilityIdentityPart(input.model)
  if (!provider || !model) return undefined

  const suppliedFingerprint = capabilityIdentityPart(input.endpointFingerprint)
  const endpointFingerprint = suppliedFingerprint && /^ep_[0-9a-f]{16}$/.test(suppliedFingerprint)
    ? suppliedFingerprint
    : fingerprintProviderEndpoint(input.endpoint)

  return {
    provider,
    backendType: capabilityIdentityPart(input.backendType)?.toLowerCase() ?? 'unknown-backend',
    productRoute: capabilityIdentityPart(input.productRoute)?.toLowerCase() ?? 'unknown-route',
    endpointFingerprint,
    model,
    modelVersion: capabilityIdentityPart(input.modelVersion) ?? model,
  }
}

type ProviderStructuredToolsModelOption = {
  modelId: string
  providerId?: string
  channelType?: string
  endpointFingerprint?: string
  structuredToolsCapability?: ProviderStructuredToolsCapabilityProjection
  protocolProfile?: string
  protocolVersion?: string
}

function capabilityIdentityPart(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed || undefined
}

function normalizeProviderEndpointForFingerprint(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) return '__provider_default_endpoint__'
  const trimmed = value.trim()
  const parsed = parseRuntimeUrl(trimmed)
  if (parsed) {
    parsed.username = ''
    parsed.password = ''
    parsed.hash = ''
    return parsed.toString()
  }
  // The fingerprint is an identity partition, not an authorization check.
  // Keep malformed custom endpoints opaque; hash their full identity. Raw text is
  // never returned in the projection.
  return trimmed
}

/** Stable, non-secret endpoint partition shared by main and renderer metadata. */
export function fingerprintProviderEndpoint(value: unknown): string {
  const normalized = normalizeProviderEndpointForFingerprint(value)
  let hash = 0xcbf29ce484222325n
  const prime = 0x100000001b3n
  for (let index = 0; index < normalized.length; index += 1) {
    hash ^= BigInt(normalized.charCodeAt(index))
    hash = BigInt.asUintN(64, hash * prime)
  }
  return `ep_${hash.toString(16).padStart(16, '0')}`
}

export function resolveProviderStructuredToolsEndpoint(provider: unknown, endpoint: unknown) {
  if (typeof endpoint === 'string' && endpoint.trim()) return endpoint
  const normalizedProvider = capabilityIdentityPart(provider)?.toLowerCase()
  return resolveProviderRouteBaseUrl(normalizedProvider, undefined) ?? endpoint
}

export function buildProviderStructuredToolsCapabilityProjection(input: {
  provider: unknown
  model: unknown
  endpoint?: unknown
  endpointFingerprint?: unknown
  protocolProfile?: unknown
  protocolVersion?: unknown
  structuredToolsAvailability: ProviderStructuredToolsAvailability
  evidence?: ProviderStructuredToolsEvidence | undefined
  observedAt?: number | undefined
  reprobeAfter?: number | undefined
}): ProviderStructuredToolsCapabilityProjection | undefined {
  const provider = capabilityIdentityPart(input.provider)?.toLowerCase()
  const model = capabilityIdentityPart(input.model)
  const suppliedFingerprint = capabilityIdentityPart(input.endpointFingerprint)
  const endpointFingerprint = suppliedFingerprint && /^ep_[0-9a-f]{16}$/.test(suppliedFingerprint)
    ? suppliedFingerprint
    : fingerprintProviderEndpoint(resolveProviderStructuredToolsEndpoint(provider, input.endpoint))
  if (!provider || !model) return undefined
  const protocolProfile = capabilityIdentityPart(input.protocolProfile) ?? 'openai-compatible'
  const protocolVersion = capabilityIdentityPart(input.protocolVersion) ?? '1'
  return {
    provider,
    model,
    endpointFingerprint,
    protocolProfile,
    protocolVersion,
    transportAvailability: 'available',
    structuredToolsAvailability: input.structuredToolsAvailability,
    ...(input.evidence ? { evidence: input.evidence } : {}),
    ...(typeof input.observedAt === 'number' && Number.isFinite(input.observedAt) && input.observedAt >= 0
      ? { observedAt: Math.floor(input.observedAt) }
      : {}),
    ...(typeof input.reprobeAfter === 'number' && Number.isFinite(input.reprobeAfter) && input.reprobeAfter >= 0
      ? { reprobeAfter: Math.floor(input.reprobeAfter) }
      : {}),
  }
}

export function normalizeProviderStructuredToolsCapabilityProjection(
  value: unknown,
): ProviderStructuredToolsCapabilityProjection | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const availability = record.structuredToolsAvailability
  if (
    availability !== 'unknown'
    && availability !== 'available'
    && availability !== 'unavailable'
    && availability !== 'probing'
  ) {
    return undefined
  }
  const evidence = isProviderStructuredToolsEvidence(record.evidence)
    ? record.evidence
    : undefined
  return buildProviderStructuredToolsCapabilityProjection({
    provider: record.provider,
    model: record.model,
    endpointFingerprint: record.endpointFingerprint,
    protocolProfile: record.protocolProfile,
    protocolVersion: record.protocolVersion,
    structuredToolsAvailability: availability,
    evidence,
    observedAt: typeof record.observedAt === 'number' ? record.observedAt : undefined,
    reprobeAfter: typeof record.reprobeAfter === 'number' ? record.reprobeAfter : undefined,
  })
}

export function applyProviderStructuredToolsCapabilityToModelOptions<
  T extends ProviderStructuredToolsModelOption,
>(
  models: T[],
  rawCapability: unknown,
): T[] {
  const capability = normalizeProviderStructuredToolsCapabilityProjection(rawCapability)
  if (!capability) return models
  let changed = false
  const next = models.map((model) => {
    const endpointFingerprint = model.endpointFingerprint
      ?? model.structuredToolsCapability?.endpointFingerprint
    if (
      model.channelType !== 'api'
      || model.providerId?.trim().toLowerCase() !== capability.provider
      || model.modelId !== capability.model
      || endpointFingerprint !== capability.endpointFingerprint
      || (model.protocolProfile !== undefined && model.protocolProfile !== capability.protocolProfile)
      || (model.protocolVersion !== undefined && model.protocolVersion !== capability.protocolVersion)
    ) {
      return model
    }
    if (
      model.structuredToolsCapability?.structuredToolsAvailability === capability.structuredToolsAvailability
      && model.structuredToolsCapability?.observedAt === capability.observedAt
      && model.structuredToolsCapability?.reprobeAfter === capability.reprobeAfter
      && model.structuredToolsCapability?.evidence === capability.evidence
      && model.structuredToolsCapability?.protocolProfile === capability.protocolProfile
      && model.structuredToolsCapability?.protocolVersion === capability.protocolVersion
    ) {
      return model
    }
    changed = true
    return {
      ...model,
      endpointFingerprint: capability.endpointFingerprint,
      structuredToolsCapability: capability,
    }
  })
  return changed ? next : models
}
