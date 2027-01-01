// SPDX-License-Identifier: MPL-2.0
import { localOptionsFor } from '../local/runtime-options'
import { gatewayCatalogHint } from '@shared/providers/capabilities/catalog'
import { claude56Limits } from '@shared/providers/capabilities/anthropic'
import { bailianResponsesInputLimit } from '@shared/providers/capabilities/qwen'
import type { ExecutionRoute } from '@shared/providers/executionRoute'
import { matchesOfficialAutoResponsesAllowlist } from '@shared/providers/openaiProtocol'
import type { ProviderConfig } from '../../ai/types'
import type { ApiProviderConfig } from '../../config/config-store'
import { resolveEndpointScopedContextWindowOverrides } from '../../config/endpoint-scoped-context-window-overrides'
import { resolveModelContextWindow, type ContextWindowOverride } from '@shared/providers/contextWindowOverrides'
import {
  buildContextWindowCapabilityIdentity,
  deriveContextWindowCapacity,
  fingerprintProviderEndpoint,
  type ContextWindowCapability,
} from '@shared/providers/modelCapabilities'
import { GOOGLE_VERTEX_PROVIDER_ID, resolveProviderCredentialRouteBaseUrl } from '@shared/providers/googleVertex'
import { readBundledMaintainedModelCatalogSnapshot } from '../catalog/bundled-maintained-model-catalog'
import { lookupGoogleVertexContextLimit } from '../catalog/google-vertex-models'
import type { ModelEntry } from '../catalog/model-fetcher'
import { currentProviderModelCatalogService, type ProviderModelCatalogSource } from '../catalog/provider-model-catalog'
import {
  resolveMainContextCapability,
  resolveMainGoogleVertexModelCapability,
} from './main-context-capability-registry'
import { resolveContextWindowOverflowObservation } from './context-window-overflow-observation-store'
import { GROK_5_BETA, isOfficialXaiEndpoint } from '@shared/providers/capabilities/xai'
import { longContextThreshold } from './long-context-pricing'
import {
  isTrustedMaintainedCatalogRoute,
  lookupMaintainedModelContextWindow,
} from '../catalog/maintained-model-catalog'

const CLI_PROVIDER_IDS: Readonly<Record<string, string>> = Object.freeze({
  claude_code: 'anthropic',
  codex: 'openai',
  grok_build: 'xai',
})

function routeDescriptor(route: ExecutionRoute, canonicalBaseUrl?: string, productRouteOverride?: string) {
  if (route.kind === 'direct_model') {
    return {
      routeKey: `api:${route.providerId}`,
      provider: route.providerId,
      backendType: route.backendType,
      productRoute: productRouteOverride ?? route.providerId,
      endpointFingerprint: fingerprintProviderEndpoint(canonicalBaseUrl),
    }
  }
  return {
    routeKey: `cli:${route.runtimeId}`,
    provider: CLI_PROVIDER_IDS[route.runtimeId] ?? route.runtimeId,
    backendType: route.runtimeId,
    productRoute: route.runtimeId,
    endpointFingerprint: fingerprintProviderEndpoint(`cli:${route.runtimeId}`),
  }
}

interface DispatchContextInput {
  executionRoute: ExecutionRoute
  modelId: string | undefined
  canonicalBaseUrl?: string
  actualProductRoute?: string
  endpointScopedOverrides?: Readonly<Record<string, ContextWindowOverride>>
  protocolAdapterId?: string | null
  protocolConfig?: Pick<ProviderConfig, 'openaiProtocol' | 'modelProtocols' | 'protocolAdapterId' | 'apiKey' | 'apiKeyEntryId'>
    & Pick<ApiProviderConfig, 'apiKeys' | 'keyRotationMode' | 'baseUrl' | 'contextWindowOverridesByEndpoint' | 'localRuntime'>
}

/**
 * Main-owned dispatch resolver. Renderer identity is only an untrusted lookup
 * selector: the registry supplies tokens/source, and the current Main endpoint
 * must match before a record can be used.
 */
export function resolveMainDispatchContextWindowCapability(input: DispatchContextInput): ContextWindowCapability {
  const modelId = input.modelId?.trim()
  if (!modelId) return { status: 'unknown', tokens: 0, source: 'unknown' }
  const channel = input.protocolConfig
  if (!channel || input.executionRoute.kind !== 'direct_model' || input.executionRoute.providerId !== 'qwen'
    || (input.actualProductRoute ?? 'qwen') !== 'qwen' || input.protocolAdapterId || channel.protocolAdapterId) {
    return resolveEndpointCapacity(input, modelId)
  }
  const catalog = currentProviderModelCatalogService()
  const { openaiProtocol, modelProtocols } = channel
  const sourceFor = (baseUrl: string | undefined, credentialIdentity: string, apiKey: string): ProviderModelCatalogSource => ({
    config: { baseUrl, apiKey, credentialIdentity,
      ...((openaiProtocol || modelProtocols) && { capabilityRoute: { baseUrl, openaiProtocol, modelProtocols } }) },
  })
  // A real overflow is reported by one selected credential. Use the same model
  // version as pool admission, even if the merged directory discarded it.
  if (channel.keyRotationMode !== 'round_robin' && channel.keyRotationMode !== 'failover') {
    const model = catalog && channel.apiKeyEntryId && channel.apiKey
      ? catalog.sourceModel('qwen', sourceFor(input.canonicalBaseUrl, channel.apiKeyEntryId, channel.apiKey), modelId)
      : undefined
    return resolveEndpointCapacity(input, modelId, model)
  }

  // Core compacts before credential selection. Only share the resulting budget,
  // never a credential's advertised total, user selection or overflow evidence.
  const sources: ProviderModelCatalogSource[] = []
  for (const credential of channel.apiKeys ?? []) {
    if (credential.enabled === false || !credential.apiKey?.trim()) continue
    try {
      const baseUrl = resolveProviderCredentialRouteBaseUrl({ provider: 'qwen', channelBaseUrl: channel.baseUrl, credential })
      sources.push(sourceFor(baseUrl, credential.id, credential.apiKey))
    } catch { continue }
  }
  if (!matchesOfficialAutoResponsesAllowlist('qwen', input.canonicalBaseUrl)
    && !sources.some(source => matchesOfficialAutoResponsesAllowlist('qwen', source.config.baseUrl))) return resolveEndpointCapacity(input, modelId)
  const pool = catalog?.healthySources('qwen', sources) ?? sources
  const primary = pool.find(source => source.config.baseUrl === input.canonicalBaseUrl)
  const read = (source?: ProviderModelCatalogSource) => {
    if (!catalog) return undefined
    return source ? catalog.sourceModel('qwen', source, modelId) ?? null : null
  }
  let resolved = resolveEndpointCapacity(input, modelId, read(primary))
  for (const source of pool) {
    if (source === primary) continue
    const { baseUrl: canonicalBaseUrl } = source.config
    const candidate = resolveEndpointCapacity({
      ...input, canonicalBaseUrl, endpointScopedOverrides: resolveEndpointScopedContextWindowOverrides(channel, canonicalBaseUrl),
    }, modelId, read(source))
    if (candidate.status !== 'known') continue
    if (resolved.status === 'unknown') {
      // A known pool ceiling does not establish a total for the primary endpoint.
      resolved = { ...resolved, status: 'known', source: candidate.source, tokens: candidate.tokens,
        autoCompactTriggerTokens: candidate.autoCompactTriggerTokens }
    } else {
      resolved.tokens = Math.min(resolved.tokens, candidate.tokens)
      resolved.autoCompactTriggerTokens = Math.min(
        resolved.autoCompactTriggerTokens ?? resolved.tokens, candidate.autoCompactTriggerTokens ?? candidate.tokens,
      )
    }
  }
  return resolved
}

function resolveEndpointCapacity(input: DispatchContextInput, modelId: string, sourceModel?: ModelEntry | null): ContextWindowCapability {
  const descriptor = routeDescriptor(
    input.executionRoute,
    input.canonicalBaseUrl,
    input.actualProductRoute,
  )
  const exactRegistered = resolveMainContextCapability(descriptor.routeKey, modelId, {
    provider: descriptor.provider,
    backendType: descriptor.backendType,
    productRoute: descriptor.productRoute,
    endpointFingerprint: descriptor.endpointFingerprint,
    model: modelId,
  }, sourceModel)
  const registered = exactRegistered ?? (
    input.executionRoute.kind === 'direct_model'
    && input.executionRoute.providerId === GOOGLE_VERTEX_PROVIDER_ID
    && descriptor.productRoute === GOOGLE_VERTEX_PROVIDER_ID
      ? resolveMainGoogleVertexModelCapability(modelId, input.canonicalBaseUrl)
      : undefined
  )
  const trustedRoute = input.executionRoute.kind === 'direct_model'
    && isTrustedMaintainedCatalogRoute({
      providerId: input.executionRoute.providerId,
      selectedBaseUrl: input.canonicalBaseUrl,
      productRoute: descriptor.productRoute,
    })
  const publishedLimit = !trustedRoute || input.executionRoute.kind !== 'direct_model' ? undefined
    : (descriptor.provider === 'xai' || descriptor.provider === 'xai_api') && modelId === GROK_5_BETA.id
      && !input.protocolAdapterId && !input.protocolConfig?.protocolAdapterId && isOfficialXaiEndpoint(input.canonicalBaseUrl)
      ? GROK_5_BETA
      : input.executionRoute.providerId === 'anthropic' ? claude56Limits(modelId)
        : input.executionRoute.providerId === GOOGLE_VERTEX_PROVIDER_ID || input.executionRoute.providerId === 'google'
          ? lookupGoogleVertexContextLimit(modelId) : undefined
  const inherited = !trustedRoute && !input.protocolAdapterId && descriptor.productRoute === descriptor.provider
    ? gatewayCatalogHint(descriptor.provider, modelId) : undefined
  const maintained = (trustedRoute || inherited) && input.executionRoute.kind === 'direct_model'
    ? lookupMaintainedModelContextWindow(
        readBundledMaintainedModelCatalogSnapshot(),
        inherited?.providerId ?? input.executionRoute.providerId,
        inherited?.modelId ?? modelId,
        inherited ? undefined : input.canonicalBaseUrl,
      )
    : undefined
  const identity = registered?.identity
    ? { ...registered.identity, endpointFingerprint: descriptor.endpointFingerprint }
    : buildContextWindowCapabilityIdentity({
        provider: descriptor.provider,
        backendType: descriptor.backendType,
        productRoute: descriptor.productRoute,
        endpointFingerprint: descriptor.endpointFingerprint,
        model: modelId,
        modelVersion: inherited ? modelId : maintained?.modelVersion ?? modelId,
      })
  const versionedOverrideKey = identity?.modelVersion && identity.modelVersion !== modelId
    ? `${modelId}@${identity.modelVersion}`
    : undefined
  const selection = input.executionRoute.kind === 'direct_model'
    && descriptor.productRoute === input.executionRoute.providerId
    ? (versionedOverrideKey ? input.endpointScopedOverrides?.[versionedOverrideKey] : undefined) ?? input.endpointScopedOverrides?.[modelId]
    : undefined
  const publishedCapacity = publishedLimit
    ? deriveContextWindowCapacity(
        'inputTokenLimit' in publishedLimit
          ? { effectiveTokens: publishedLimit.inputTokenLimit }
          : { baseTokens: publishedLimit.contextWindow },
      )
    : undefined
  const contextWindowOptions = registered?.contextWindowOptions ?? (publishedCapacity
    ? {
        ...(publishedCapacity.baseTokens ? { defaultTokens: publishedCapacity.baseTokens } : {}),
        defaultEffectiveTokens: publishedCapacity.effectiveTokens,
        maximumTokens: publishedCapacity.baseTokens ?? publishedCapacity.effectiveTokens,
        defaultAutoCompactTriggerTokens: publishedCapacity.autoCompactTriggerTokens,
        defaultSource: 'provider_catalog' as const,
      }
    : maintained
      ? { defaultTokens: maintained.contextWindow, maximumTokens: maintained.contextWindow, defaultSource: 'maintained_catalog' as const }
      : {})
  const selectedCapacity = selection === undefined ? undefined : resolveModelContextWindow({ ...contextWindowOptions, selection })
  // Dispatch may run before the first catalog projection, or just after clearing a saved override.
  const threshold = selection === undefined && input.executionRoute.kind === 'direct_model'
    && descriptor.productRoute === descriptor.provider && !input.protocolAdapterId && !input.protocolConfig?.protocolAdapterId
    && (!registered || registered.contextWindowOptions || registered.status === 'unknown')
    ? longContextThreshold(descriptor.provider, input.canonicalBaseUrl, modelId, contextWindowOptions) : undefined
  // A previous catalog projection may have priced the same model on a different transport.
  const restoredDefault = selection === undefined
    && (registered?.source === 'user_override' || threshold !== undefined || registered?.contextWindowOptions?.longContextThresholdTokens !== undefined)
    ? resolveModelContextWindow({ ...contextWindowOptions, selection: undefined, longContextThresholdTokens: threshold }) : undefined
  let resolved: ContextWindowCapability
  if (selectedCapacity && identity) {
    const capacity = selectedCapacity
    resolved = {
      status: 'known',
      tokens: capacity.effectiveTokens,
      ...(capacity.baseTokens ? { baseTokens: capacity.baseTokens } : {}),
      autoCompactTriggerTokens: capacity.autoCompactTriggerTokens,
      source: 'user_override',
      identity,
      ...(registered?.compactionCompatibilityId
        ? { compactionCompatibilityId: registered.compactionCompatibilityId }
        : {}),
    }
  } else if (typeof selection === 'object' && selection.mode === 'maximum' && !contextWindowOptions.maximumTokens) {
    resolved = { status: 'unknown', tokens: 0, source: 'unknown', ...(identity ? { identity } : {}) }
  } else if (restoredDefault && identity) {
    resolved = { status: 'known', tokens: restoredDefault.effectiveTokens, autoCompactTriggerTokens: restoredDefault.autoCompactTriggerTokens,
      ...(restoredDefault.baseTokens ? { baseTokens: restoredDefault.baseTokens } : {}),
      source: contextWindowOptions.defaultSource ?? 'provider_metadata', identity,
      ...(registered?.compactionCompatibilityId ? { compactionCompatibilityId: registered.compactionCompatibilityId } : {}),
    }
  } else if (registered?.status === 'known' && registered.source !== 'user_override') {
    resolved = {
      status: 'known',
      tokens: registered.tokens,
      ...(registered.baseTokens ? { baseTokens: registered.baseTokens } : {}),
      autoCompactTriggerTokens: registered.autoCompactTriggerTokens,
      source: registered.source,
      ...(identity ? { identity } : {}),
      ...(registered.compactionCompatibilityId
        ? { compactionCompatibilityId: registered.compactionCompatibilityId }
        : {}),
    }
  } else if (publishedCapacity && identity) {
    resolved = {
      status: 'known',
      tokens: publishedCapacity.effectiveTokens,
      ...(publishedCapacity.baseTokens ? { baseTokens: publishedCapacity.baseTokens } : {}),
      autoCompactTriggerTokens: publishedCapacity.autoCompactTriggerTokens,
      source: 'provider_catalog',
      identity,
    }
  } else if (maintained && identity) {
    const capacity = deriveContextWindowCapacity({ baseTokens: maintained.contextWindow })!
    resolved = {
      status: 'known',
      tokens: capacity.effectiveTokens,
      ...(capacity.baseTokens ? { baseTokens: capacity.baseTokens } : {}),
      autoCompactTriggerTokens: capacity.autoCompactTriggerTokens,
      source: 'maintained_catalog',
      identity,
    }
  } else {
    resolved = {
      status: 'unknown',
      tokens: 0,
      source: 'unknown',
      ...(identity ? { identity } : {}),
      ...(registered?.compactionCompatibilityId
        ? { compactionCompatibilityId: registered.compactionCompatibilityId }
        : {}),
    }
  }
  const local = input.protocolConfig?.localRuntime
  if (local?.engine === 'ollama' && !input.protocolAdapterId && identity) {
    const numCtx = localOptionsFor(local, modelId)?.numCtx
    const window = numCtx && deriveContextWindowCapacity({ baseTokens: numCtx })
    if (window && (resolved.status !== 'known' || window.effectiveTokens < resolved.tokens)) {
      const previous = resolved.status === 'known' ? resolved.autoCompactTriggerTokens : undefined
      resolved = { ...resolved, status: 'known', identity, source: 'user_override', baseTokens: window.baseTokens,
        tokens: window.effectiveTokens, autoCompactTriggerTokens: Math.min(previous ?? Infinity, window.autoCompactTriggerTokens) }
    }
  }
  const observation = resolveContextWindowOverflowObservation(resolved.identity)
  resolved = applyProviderOverflowObservation(resolved, observation)
  const channel = input.protocolConfig
  if (resolved.status !== 'known' || descriptor.provider !== 'qwen' || descriptor.productRoute !== 'qwen'
    || input.protocolAdapterId || channel?.protocolAdapterId) return resolved
  const total = registered?.contextWindowOptions?.defaultTokens
    ?? (registered?.status === 'known' && registered.source !== 'user_override' ? registered.baseTokens : undefined)
    ?? maintained?.contextWindow
  const window = observation?.limitKind === 'total' ? Math.min(total ?? Infinity, observation.maximumTokens) : total
  const effectiveTokens = bailianResponsesInputLimit({
    provider: descriptor.provider, baseUrl: input.canonicalBaseUrl, model: modelId,
    openaiProtocol: channel?.openaiProtocol, modelProtocols: channel?.modelProtocols,
  }, window)
  const limit = deriveContextWindowCapacity({ effectiveTokens })
  if (!limit || resolved.tokens <= limit.effectiveTokens) return resolved
  return { ...resolved, tokens: limit.effectiveTokens,
    autoCompactTriggerTokens: Math.min(resolved.autoCompactTriggerTokens ?? Infinity, limit.autoCompactTriggerTokens) }
}

function applyProviderOverflowObservation(
  capability: ContextWindowCapability,
  observation: ReturnType<typeof resolveContextWindowOverflowObservation>,
): ContextWindowCapability {
  if (!observation) return capability
  const capacity = deriveContextWindowCapacity(observation.limitKind === 'input'
    ? { effectiveTokens: observation.maximumTokens }
    : { baseTokens: observation.maximumTokens })!
  if (capability.status === 'known' && capability.tokens <= capacity.effectiveTokens) {
    return capability
  }
  return {
    status: 'known',
    tokens: capacity.effectiveTokens,
    ...(capacity.baseTokens ? { baseTokens: capacity.baseTokens } : {}),
    autoCompactTriggerTokens: capacity.autoCompactTriggerTokens,
    source: 'provider_overflow_observation',
    ...(capability.identity ? { identity: { ...capability.identity } } : {}),
    ...(capability.compactionCompatibilityId
      ? { compactionCompatibilityId: capability.compactionCompatibilityId }
      : {}),
  }
}
