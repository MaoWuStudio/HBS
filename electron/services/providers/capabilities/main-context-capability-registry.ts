// SPDX-License-Identifier: MPL-2.0
import type {
  CanonicalContextWindowSource,
  ContextWindowCapabilityIdentity,
} from '@shared/providers/modelCapabilities'
import {
  deriveContextWindowCapacity,
  fingerprintProviderEndpoint,
} from '@shared/providers/modelCapabilities'
import { resolveExecutionRoute } from '@shared/providers/executionRoute'
import { GOOGLE_VERTEX_PROVIDER_ID, tryReadGoogleVertexEndpoint } from '@shared/providers/googleVertex'
import { officialDualProtocolEndpoints } from '@shared/providers/openaiProtocol'
import { isOfficialAnthropicMessagesBaseUrl, resolveOfficialOpenAICodexEndpoint, resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import type { ModelReasoningCapability } from '@shared/runtime/reasoningRuntime'
import type { ModelEntry } from '../catalog/model-fetcher'
import type { ModelContextWindowOptions } from '@shared/providers/contextWindowOverrides'

export type MainContextCapabilityRouteIdentity = Readonly<Pick<
  ContextWindowCapabilityIdentity,
  'provider' | 'backendType' | 'productRoute' | 'endpointFingerprint' | 'model'
>>

export type MainContextCapabilityRecord =
  | Readonly<{
      routeKey: string
      modelId: string
      status: 'known'
      tokens: number
      baseTokens?: number
      autoCompactTriggerTokens: number
      contextWindowOptions?: Readonly<ModelContextWindowOptions>
      source: CanonicalContextWindowSource
      identity: Readonly<ContextWindowCapabilityIdentity>
      officialCatalogFingerprint?: string
      advertisedContextWindow?: number
      catalogIdentity?: string
      compactionCompatibilityId?: string
      reasoningCapability?: Readonly<ModelReasoningCapability>
      arkWebSearch?: boolean
      codexReasoningEffortUpdates?: boolean
      anthropicTools?: ModelEntry['anthropicTools']
      inputModalities?: readonly string[]
      maxOutputTokens?: number
    }>
  | Readonly<{
      routeKey: string
      modelId: string
      status: 'unknown'
      tokens: 0
      contextWindowOptions?: Readonly<ModelContextWindowOptions>
      source: 'unknown'
      identity: Readonly<ContextWindowCapabilityIdentity>
      officialCatalogFingerprint?: string
      compactionCompatibilityId?: string
      reasoningCapability?: Readonly<ModelReasoningCapability>
      arkWebSearch?: boolean
      codexReasoningEffortUpdates?: boolean
      anthropicTools?: ModelEntry['anthropicTools']
      inputModalities?: readonly string[]
      maxOutputTokens?: number
    }>

export interface MainContextCapabilitySnapshotStats {
  revision: number
  routeCount: number
  entryCount: number
  ignoredAliasCount: number
  skippedEntryCount: number
}

interface RegistrySnapshot {
  revision: number
  routeCount: number
  records: ReadonlyMap<string, MainContextCapabilityRecord>
}

let currentSnapshot: RegistrySnapshot = {
  revision: 0,
  routeCount: 0,
  records: new Map(),
}

function isExactIdentityPart(value: unknown): value is string {
  return typeof value === 'string'
    && value.length > 0
    && value.trim() === value
    && !/[\u0000-\u001f\u007f]/.test(value)
}

function parseCanonicalRouteKey(routeKey: string) {
  const match = /^(api|cli):(.+)$/.exec(routeKey)
  if (
    !match
    || !isExactIdentityPart(match[2])
    || match[2] !== match[2].toLowerCase()
  ) {
    return undefined
  }
  return { kind: match[1] as 'api' | 'cli', routeId: match[2] }
}

function isFullContextIdentity(
  identity: ContextWindowCapabilityIdentity | undefined,
  modelId: string,
): identity is ContextWindowCapabilityIdentity {
  return Boolean(identity)
    && isExactIdentityPart(identity?.provider)
    && isExactIdentityPart(identity?.backendType)
    && identity?.backendType !== 'unknown-backend'
    && isExactIdentityPart(identity?.productRoute)
    && identity?.productRoute !== 'unknown-route'
    && typeof identity?.endpointFingerprint === 'string'
    && /^ep_[0-9a-f]{16}$/.test(identity.endpointFingerprint)
    && identity?.model === modelId
    && isExactIdentityPart(identity?.modelVersion)
}

function identityMatchesRoute(
  identity: MainContextCapabilityRouteIdentity,
  route: { kind: 'api' | 'cli'; routeId: string },
) {
  return route.kind === 'api'
    ? identity.provider === route.routeId
    : identity.backendType === route.routeId
}

function canonicalKnownSource(model: ModelEntry): CanonicalContextWindowSource | undefined {
  switch (model.contextWindowSource) {
    case 'provider_metadata':
    case 'provider_catalog':
    case 'maintained_catalog':
    case 'user_override':
      return model.contextWindowSource
    default:
      return undefined
  }
}

function boundedCatalogIdentity(value: unknown) {
  return isExactIdentityPart(value) ? value : undefined
}

function cloneReasoningCapability(
  capability: ModelReasoningCapability | undefined,
): Readonly<ModelReasoningCapability> | undefined {
  if (!capability) return undefined
  return Object.freeze({
    ...capability,
    supportedTiers: Object.freeze([...capability.supportedTiers]),
    ...(capability.codexReasoningLevelByTier
      ? { codexReasoningLevelByTier: Object.freeze({ ...capability.codexReasoningLevelByTier }) }
      : {}),
  })
}

function cloneInputModalities(modalities: readonly string[] | undefined) {
  return modalities === undefined ? undefined : Object.freeze([...modalities])
}

// A projected identity can have a shared first-party catalog without changing
// the exact URL used for context windows. Keep this association out of IPC and storage.
const officialCatalogFingerprints = new WeakMap<ContextWindowCapabilityIdentity, string>()

function officialCatalogFingerprint(provider: string, endpoint?: string) {
  const base = provider === 'openai-codex' ? resolveOfficialOpenAICodexEndpoint(endpoint)
    : provider === 'moonshotai' ? officialDualProtocolEndpoints(provider, endpoint)?.openai : undefined
  return base ? fingerprintProviderEndpoint(base) : undefined
}

export function bindOfficialCatalogEndpoint(identity: ContextWindowCapabilityIdentity, endpoint?: string) {
  const fingerprint = officialCatalogFingerprint(identity.provider, endpoint)
  if (fingerprint) officialCatalogFingerprints.set(identity, fingerprint)
}

function createRecord(
  routeKey: string,
  route: { kind: 'api' | 'cli'; routeId: string },
  model: ModelEntry,
): MainContextCapabilityRecord | undefined {
  if (!isExactIdentityPart(model.id)) return undefined
  if (!isFullContextIdentity(model.contextWindowIdentity, model.id)) return undefined
  if (!identityMatchesRoute(model.contextWindowIdentity, route)) return undefined

  const identity = Object.freeze({ ...model.contextWindowIdentity })
  const catalog = officialCatalogFingerprints.get(model.contextWindowIdentity)
  const catalogIdentity = boundedCatalogIdentity(model.contextWindowCatalogIdentity)
  const compactionCompatibilityId = boundedCatalogIdentity(model.compactionCompatibilityId)
  const reasoningCapability = cloneReasoningCapability(model.reasoningCapability)
  const arkWebSearch = model.availability !== 'removed' && typeof model.arkWebSearch === 'boolean'
    ? { arkWebSearch: model.arkWebSearch } : {}
  const codexUpdates = model.availability !== 'removed' && typeof model.codexReasoningEffortUpdates === 'boolean'
    ? { codexReasoningEffortUpdates: model.codexReasoningEffortUpdates } : {}
  const anthropicTools = model.anthropicTools && model.availability !== 'removed'
    ? { anthropicTools: Object.freeze({ ...model.anthropicTools }) } : {}
  const inputModalities = cloneInputModalities(model.inputModalities)
  const maxOutputTokens = typeof model.maxOutputTokens === 'number' && Number.isSafeInteger(model.maxOutputTokens) && model.maxOutputTokens > 0
    ? { maxOutputTokens: model.maxOutputTokens } : {}
  const contextWindowOptions = model.contextWindowOptions && Object.freeze({ ...model.contextWindowOptions,
    ...(typeof model.contextWindowOptions.selection === 'object' ? { selection: Object.freeze({ ...model.contextWindowOptions.selection }) } : {}),
  })
  const source = canonicalKnownSource(model)
  const tokens = typeof model.contextWindow === 'number'
    && Number.isFinite(model.contextWindow)
    && model.contextWindow > 0
    ? Math.round(model.contextWindow)
    : 0

  if (model.contextWindowStatus === 'known' && tokens > 0 && source) {
    if (source === 'maintained_catalog' && !catalogIdentity) return undefined
    const advertisedContextWindow = typeof model.advertisedContextWindow === 'number'
      && Number.isFinite(model.advertisedContextWindow)
      && model.advertisedContextWindow > 0
      ? Math.round(model.advertisedContextWindow)
      : undefined
    const capacity = deriveContextWindowCapacity({
      baseTokens: advertisedContextWindow,
      effectiveTokens: tokens,
    })!
    return Object.freeze({
      routeKey,
      modelId: model.id,
      status: 'known' as const,
      tokens,
      ...(contextWindowOptions ? { contextWindowOptions } : {}),
      ...(capacity.baseTokens ? { baseTokens: capacity.baseTokens } : {}),
      autoCompactTriggerTokens: model.autoCompactTriggerTokens
        ?? capacity.autoCompactTriggerTokens,
      source,
      identity,
      ...(advertisedContextWindow ? { advertisedContextWindow } : {}),
      ...(catalogIdentity ? { catalogIdentity } : {}),
      ...(compactionCompatibilityId ? { compactionCompatibilityId } : {}),
      ...(reasoningCapability ? { reasoningCapability } : {}),
      ...(inputModalities === undefined ? {} : { inputModalities }),
      ...(catalog && { officialCatalogFingerprint: catalog }),
      ...anthropicTools, ...arkWebSearch, ...codexUpdates,
      ...maxOutputTokens,
    })
  }

  return Object.freeze({
    routeKey,
    modelId: model.id,
    status: 'unknown' as const,
    tokens: 0 as const,
    ...(contextWindowOptions ? { contextWindowOptions } : {}),
    source: 'unknown' as const,
    identity,
    ...(compactionCompatibilityId ? { compactionCompatibilityId } : {}),
    ...(reasoningCapability ? { reasoningCapability } : {}),
    ...(inputModalities === undefined ? {} : { inputModalities }),
    ...(catalog && { officialCatalogFingerprint: catalog }),
    ...anthropicTools, ...arkWebSearch, ...codexUpdates,
    ...maxOutputTokens,
  })
}

function registryRecordKey(routeKey: string, modelId: string) {
  return `${routeKey}\0${modelId}`
}

/**
 * Replaces the complete Main-owned snapshot in one assignment. Compatibility
 * aliases (`openai`, `anthropic`, etc.) are ignored; only canonical route keys
 * participate, so aliases cannot duplicate or overwrite route capabilities.
 */
export function replaceMainContextCapabilitySnapshot(
  modelCatalogs: Readonly<Record<string, readonly ModelEntry[]>>,
): MainContextCapabilitySnapshotStats {
  const nextRecords = new Map<string, MainContextCapabilityRecord>()
  const routes = new Set<string>()
  let ignoredAliasCount = 0
  let skippedEntryCount = 0

  for (const [routeKey, models] of Object.entries(modelCatalogs)) {
    const route = parseCanonicalRouteKey(routeKey)
    if (!route) {
      ignoredAliasCount += 1
      continue
    }
    routes.add(routeKey)
    for (const model of models) {
      const record = createRecord(routeKey, route, model)
      if (!record) {
        skippedEntryCount += 1
        continue
      }
      const key = registryRecordKey(routeKey, record.modelId)
      if (nextRecords.has(key)) {
        skippedEntryCount += 1
        continue
      }
      nextRecords.set(key, record)
    }
  }

  const revision = currentSnapshot.revision + 1
  currentSnapshot = {
    revision,
    routeCount: routes.size,
    records: nextRecords,
  }
  return {
    revision,
    routeCount: routes.size,
    entryCount: nextRecords.size,
    ignoredAliasCount,
    skippedEntryCount,
  }
}

/**
 * Exact canonical route + model lookup bound to the Main-owned route identity.
 * Model version remains registry-owned discovery data; callers must not copy it
 * from renderer state merely to complete a lookup.
 */
export function resolveMainContextCapability(
  routeKey: string,
  modelId: string,
  expectedIdentity: MainContextCapabilityRouteIdentity | undefined,
  // A missing credential-specific row (null) must not inherit a merged row.
  sourceModel?: ModelEntry | null,
): MainContextCapabilityRecord | undefined {
  const route = parseCanonicalRouteKey(routeKey)
  if (
    !route
    || !isExactIdentityPart(modelId)
    || !expectedIdentity
    || !isExactIdentityPart(expectedIdentity.provider)
    || !isExactIdentityPart(expectedIdentity.backendType)
    || !isExactIdentityPart(expectedIdentity.productRoute)
    || !/^ep_[0-9a-f]{16}$/.test(expectedIdentity.endpointFingerprint)
    || expectedIdentity.model !== modelId
    || !identityMatchesRoute(expectedIdentity, route)
  ) {
    return undefined
  }
  const record = sourceModel === undefined
    ? currentSnapshot.records.get(registryRecordKey(routeKey, modelId))
    : sourceModel && createRecord(routeKey, route, sourceModel)
  return record
    && record.identity.provider === expectedIdentity.provider
    && record.identity.backendType === expectedIdentity.backendType
    && record.identity.productRoute === expectedIdentity.productRoute
    && record.identity.endpointFingerprint === expectedIdentity.endpointFingerprint
    && record.identity.model === expectedIdentity.model
    ? record
    : undefined
}

/**
 * Resolves the registered Vertex Model Garden capability across multi-project
 * Google Vertex AI credential pools, provided `canonicalBaseUrl` is a verified
 * official Google Cloud Vertex AI OpenAPI endpoint.
 */
export function resolveMainGoogleVertexModelCapability(
  modelId: string,
  canonicalBaseUrl: string | undefined,
): MainContextCapabilityRecord | undefined {
  if (!isExactIdentityPart(modelId) || !tryReadGoogleVertexEndpoint(canonicalBaseUrl)) {
    return undefined
  }
  const record = currentSnapshot.records.get(registryRecordKey(`api:${GOOGLE_VERTEX_PROVIDER_ID}`, modelId))
  return record
    && record.identity.provider === GOOGLE_VERTEX_PROVIDER_ID
    && record.identity.backendType === 'native_agent'
    && record.identity.productRoute === GOOGLE_VERTEX_PROVIDER_ID
    && record.identity.model === modelId
    ? record
    : undefined
}

/** Main-owned model discovery metadata for ephemeral Provider requests. */
export function resolveMainModelReasoningCapability(input: Readonly<{
  backendType?: string | null
  apiProvider?: string | null
  model?: string | null
  endpoint?: string | null
}>): Readonly<ModelReasoningCapability> | undefined {
  const route = resolveExecutionRoute(input)
  if (!route?.modelId) return undefined
  const routeKey = route.kind === 'direct_model'
    ? `api:${route.providerId}`
    : `cli:${route.backendType}`
  const record = currentSnapshot.records.get(registryRecordKey(routeKey, route.modelId))
  if (input.endpoint !== undefined && route.kind === 'direct_model') {
    const canonicalEndpoint = resolveProviderRouteBaseUrl(route.providerId, input.endpoint)
    const vertexCompatible = route.providerId === GOOGLE_VERTEX_PROVIDER_ID
      && Boolean(tryReadGoogleVertexEndpoint(canonicalEndpoint))
    if (record?.identity.endpointFingerprint !== fingerprintProviderEndpoint(canonicalEndpoint) && !vertexCompatible) {
      return undefined
    }
  }
  return record?.reasoningCapability
}

function readDirectModelCapability(input: Readonly<{
  provider?: string | null
  model?: string | null
  endpoint?: string | null
}>, matchCatalog = false): MainContextCapabilityRecord | undefined {
  const provider = input.provider?.trim().toLowerCase()
  const model = input.model?.trim()
  if (!provider || !model) return undefined
  const canonicalEndpoint = resolveProviderRouteBaseUrl(provider, input.endpoint)
  const record = currentSnapshot.records.get(registryRecordKey(`api:${provider}`, model))
  const vertexCompatible = provider === GOOGLE_VERTEX_PROVIDER_ID
    && Boolean(tryReadGoogleVertexEndpoint(canonicalEndpoint))
  const sameCatalog = matchCatalog && record?.officialCatalogFingerprint
    && record.officialCatalogFingerprint === officialCatalogFingerprint(provider, canonicalEndpoint)
  if (
    !record
    || record.identity.provider !== provider
    || record.identity.backendType !== 'native_agent'
    || record.identity.productRoute !== provider
    || (record.identity.endpointFingerprint !== fingerprintProviderEndpoint(canonicalEndpoint) && !vertexCompatible && !sameCatalog)
  ) return undefined
  return record
}

/** Exact Main-owned Provider model metadata for direct-model image capability resolution. */
export function resolveMainModelInputModalities(input: Parameters<typeof readDirectModelCapability>[0]): readonly string[] | undefined {
  return readDirectModelCapability(input)?.inputModalities
}

export function resolveMainArkWebSearch(model?: string | null, endpoint?: string | null): boolean | undefined {
  return readDirectModelCapability({ provider: 'volcengine', model, endpoint })?.arkWebSearch
}

export function resolveMainCodexReasoningEffortUpdates(model: string, endpoint?: string): boolean | undefined {
  return readDirectModelCapability({ provider: 'openai-codex', model, endpoint }, true)?.codexReasoningEffortUpdates
}

export function resolveMainClaudeCapabilities(model?: string | null, endpoint?: string | null) {
  if (!isOfficialAnthropicMessagesBaseUrl(endpoint)) return undefined
  return readDirectModelCapability({ provider: 'anthropic', model, endpoint })
}

export function resolveMainModelVersion(input: Parameters<typeof readDirectModelCapability>[0]) {
  return readDirectModelCapability(input)?.identity.modelVersion
}

export function resolveMainModelMaxOutputTokens(input: Parameters<typeof readDirectModelCapability>[0] & {
  matchOfficialCatalog?: boolean
}): number | undefined {
  return readDirectModelCapability(input, input.matchOfficialCatalog)?.maxOutputTokens
}

export function clearMainContextCapabilitySnapshotForTest() {
  currentSnapshot = {
    revision: 0,
    routeCount: 0,
    records: new Map(),
  }
}
