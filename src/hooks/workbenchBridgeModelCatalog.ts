// SPDX-License-Identifier: MPL-2.0
import { isHunyuan3dModel } from '@shared/contracts/modalityRouting'
import { decideModel, isChatCatalogModel, type DirectoryCapability, type ModelSelectionSettings } from '@shared/providers/modelDirectory'
import { resolveSelectedModelOption } from '@/store'
import type { BackendInfo, BackendType, ModelOption } from '@/store'
import { filterChatModelSources } from '@/features/chat/models/chatModelSourcePolicy'
import type {
  ContextWindowCapabilityIdentity,
  ContextWindowSource,
  ContextWindowStatus,
} from '@shared/providers/modelCapabilities'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import { resolveProviderModelCatalogEnabledIds, resolveProviderModelCatalogSelectionMode } from '@shared/providers/providerModelCatalog'
import { resolveProviderSourceKind } from '@shared/providers/providerSourceKind'
import type { ProviderAuthType } from '@shared/contracts/providerConfig'
import { resolveModelServiceTierRoute, type ModelServiceTierRoute } from '@shared/providers/modelServiceTier'
import type { ProviderStructuredToolsCapabilityProjection } from '@shared/providers/providerStructuredToolsCapability'
import type { ModelReasoningCapability } from '@shared/runtime/reasoningRuntime'
import {
  backendProviderMap,
  backendToProviderKey,
  backendTypeMap,
  isBridgeModelAllowed,
  normalizeBridgeModelAllowlist,
  resolveApiChannelName,
  resolveApiModelStructuredToolsCapability,
  resolveApiProviderLabel,
} from './workbenchBridgeSupport'

export interface BridgeCatalogModel {
  id: string
  displayName: string
  ollamaCloud?: boolean
  isDefault?: boolean
  isPreview?: boolean
  supportsThinking?: boolean
  contextWindow?: number
  advertisedContextWindow?: number
  autoCompactTriggerTokens?: number
  contextWindowOptions?: ModelOption['contextWindowOptions']
  contextWindowSource?: ContextWindowSource
  contextWindowStatus?: ContextWindowStatus
  contextWindowIdentity?: ContextWindowCapabilityIdentity
  modelVersion?: string
  releaseDate?: string
  reasoningCapability?: ModelReasoningCapability
  arkWebSearch?: boolean
  structuredToolsCapability?: ProviderStructuredToolsCapabilityProjection
  capabilities?: readonly DirectoryCapability[]
  catalogDefaultEnabled?: boolean
  catalogSource?: 'official_reference'
}

export interface BridgeCatalogProvider extends ModelSelectionSettings {
  name: string
  displayName?: string
  configured: boolean
  defaultModel?: string
  endpoint?: string | null
  serviceTierRoute?: ModelServiceTierRoute | null
  authType?: ProviderAuthType | null
  modelAllowlist?: string[]
  modelAllowlistMode?: 'implicit' | 'explicit'
  models?: BridgeCatalogModel[]
}

export interface BridgeCatalogBackend extends BackendInfo {
  models?: BridgeCatalogModel[]
}

export interface WorkbenchWelcomePayload {
  version: string
  providers?: BridgeCatalogProvider[]
  backends?: BridgeCatalogBackend[]
  defaultBackend?: string
}

export interface WorkbenchModelsUpdatePayload {
  models: Record<string, BridgeCatalogModel[]>
  providers: BridgeCatalogProvider[]
}

export interface BridgeModelCatalogProjection {
  availableModels: ModelOption[]
  modelCatalog: ModelOption[]
}

interface CliModelSource {
  id: string
  name: string
  available: boolean
  subscriptionType?: string
  modelAllowlist?: string[]
}

function projectCliModels(
  target: BridgeModelCatalogProjection,
  backend: CliModelSource,
  models: readonly BridgeCatalogModel[],
) {
  const backendType = backendTypeMap[backend.id]
  if (!backendType) return

  const providerId = backendToProviderKey[backend.id]
  const modelAllowlist = normalizeBridgeModelAllowlist(backend.modelAllowlist)
  const subscriptionLabel = backend.subscriptionType ? ` (${backend.subscriptionType})` : ''
  const channelName = `${backend.name}${subscriptionLabel}`
  const provider = backendProviderMap[backend.id] ?? backend.name

  for (const model of models) {
    const option: ModelOption = {
      id: `${backend.id}::${model.id}`,
      modelId: model.id,
      name: model.displayName,
      provider,
      providerId,
      channelName,
      channelType: 'cli',
      backendType,
      available: backend.available,
      supportsThinking: model.supportsThinking ?? false,
      ...(typeof model.contextWindow === 'number' ? { contextWindow: model.contextWindow } : {}),
      ...(model.contextWindowOptions ? { contextWindowOptions: model.contextWindowOptions } : {}),
      ...(model.autoCompactTriggerTokens ? { autoCompactTriggerTokens: model.autoCompactTriggerTokens } : {}),
      ...(typeof model.advertisedContextWindow === 'number'
        ? { advertisedContextWindow: model.advertisedContextWindow }
        : {}),
      ...(model.contextWindowSource ? { contextWindowSource: model.contextWindowSource } : {}),
      ...(model.contextWindowStatus ? { contextWindowStatus: model.contextWindowStatus } : {}),
      ...(model.contextWindowIdentity ? { contextWindowIdentity: model.contextWindowIdentity } : {}),
      productRoute: backend.id,
      ...(model.modelVersion ? { modelVersion: model.modelVersion } : {}),
      ...(model.releaseDate ? { releaseDate: model.releaseDate } : {}),
      ...(model.reasoningCapability ? { reasoningCapability: model.reasoningCapability } : {}),
    }
    target.modelCatalog.push(option)
    if (isBridgeModelAllowed(model.id, modelAllowlist)) {
      target.availableModels.push(option)
    }
  }
}

function catalogSpeedRoute(provider: BridgeCatalogProvider) {
  return provider.serviceTierRoute === undefined
    ? resolveModelServiceTierRoute({ provider: provider.name, baseUrl: provider.endpoint })
    : provider.serviceTierRoute
}

function projectApiModels(
  target: BridgeModelCatalogProjection,
  providerSource: BridgeCatalogProvider,
  models: readonly BridgeCatalogModel[],
  previousEnabledModelIds?: readonly string[],
  retainedModelIds?: readonly string[],
) {
  if (!providerSource.configured || providerSource.modelPolicy?.disabled) return

  const published = models.every(model => model.catalogDefaultEnabled !== undefined)
  const enabledIds = new Set(resolveProviderModelCatalogEnabledIds({
    models, configuredModelIds: providerSource.modelAllowlist,
    previousEnabledModelIds: published ? undefined : previousEnabledModelIds,
    retainedModelIds: providerSource.modelPolicy?.selection ? undefined : retainedModelIds,
    modelAllowlistMode: providerSource.modelAllowlistMode,
  }))
  const channelName = resolveApiChannelName(providerSource.name, providerSource.displayName)
  const provider = resolveApiProviderLabel(providerSource.name, providerSource.displayName)
  const sourceKind = resolveProviderSourceKind(providerSource.authType, providerSource.endpoint, providerSource.name)
  const serviceTierRoute = catalogSpeedRoute(providerSource)

  for (const model of models) {
    if (isHunyuan3dModel(providerSource.name, model.id) || !isChatCatalogModel(model)) continue
    const structuredToolsCapability = resolveApiModelStructuredToolsCapability({
      provider: providerSource.name,
      model: model.id,
      endpoint: providerSource.endpoint,
      capability: model.structuredToolsCapability,
    })
    const option: ModelOption = {
      id: `api_${providerSource.name}::${model.id}`,
      ...(providerSource.modelPolicy?.favorites?.includes(model.id) && { favorite: true }),
      modelId: model.id,
      name: model.displayName,
      provider,
      providerId: providerSource.name,
      channelName,
      channelType: 'api',
      sourceKind: model.ollamaCloud ? 'api' : sourceKind,
      backendType: 'native_agent',
      available: true,
      ...(model.catalogSource === 'official_reference' ? { catalogSource: model.catalogSource } : {}),
      supportsThinking: model.supportsThinking ?? false,
      ...(typeof model.contextWindow === 'number' ? { contextWindow: model.contextWindow } : {}),
      ...(model.contextWindowOptions ? { contextWindowOptions: model.contextWindowOptions } : {}),
      ...(model.autoCompactTriggerTokens ? { autoCompactTriggerTokens: model.autoCompactTriggerTokens } : {}),
      ...(typeof model.advertisedContextWindow === 'number'
        ? { advertisedContextWindow: model.advertisedContextWindow }
        : {}),
      ...(model.contextWindowSource ? { contextWindowSource: model.contextWindowSource } : {}),
      ...(model.contextWindowStatus ? { contextWindowStatus: model.contextWindowStatus } : {}),
      ...(model.contextWindowIdentity ? { contextWindowIdentity: model.contextWindowIdentity } : {}),
      productRoute: providerSource.name,
      ...(serviceTierRoute ? { serviceTierRoute } : {}),
      ...(model.modelVersion ? { modelVersion: model.modelVersion } : {}),
      ...(model.releaseDate ? { releaseDate: model.releaseDate } : {}),
      ...(model.reasoningCapability ? { reasoningCapability: model.reasoningCapability } : {}),
      ...(typeof model.arkWebSearch === 'boolean' && { arkWebSearch: model.arkWebSearch }),
      endpointFingerprint: model.contextWindowIdentity?.endpointFingerprint
        ?? structuredToolsCapability?.endpointFingerprint
        ?? fingerprintProviderEndpoint(providerSource.endpoint),
      ...(structuredToolsCapability ? { structuredToolsCapability } : {}),
    }
    target.modelCatalog.push(option)
    if (enabledIds.has(model.id) && decideModel(providerSource, model.id).visible) {
      target.availableModels.push(option)
    }
  }
}

function projectApiDefaultModel(
  target: BridgeModelCatalogProjection,
  providerSource: BridgeCatalogProvider,
  modelId: string,
) {
  if (isHunyuan3dModel(providerSource.name, modelId) || !isChatCatalogModel({ id: modelId }) || !decideModel(providerSource, modelId).visible) return
  const structuredToolsCapability = resolveApiModelStructuredToolsCapability({
    provider: providerSource.name,
    model: modelId,
    endpoint: providerSource.endpoint,
  })
  const serviceTierRoute = catalogSpeedRoute(providerSource)
  const option: ModelOption = {
    id: `api_${providerSource.name}::${modelId}`,
    ...(providerSource.modelPolicy?.favorites?.includes(modelId) && { favorite: true }),
    modelId,
    name: modelId,
    provider: resolveApiProviderLabel(providerSource.name, providerSource.displayName),
    providerId: providerSource.name,
    channelName: resolveApiChannelName(providerSource.name, providerSource.displayName),
    channelType: 'api',
    sourceKind: resolveProviderSourceKind(providerSource.authType, providerSource.endpoint, providerSource.name),
    ...(serviceTierRoute ? { serviceTierRoute } : {}),
    backendType: 'native_agent',
    available: true,
    endpointFingerprint: structuredToolsCapability?.endpointFingerprint
      ?? fingerprintProviderEndpoint(providerSource.endpoint),
    ...(structuredToolsCapability ? { structuredToolsCapability } : {}),
  }
  target.modelCatalog.push(option)
  if (resolveProviderModelCatalogEnabledIds({
    models: [{ id: modelId }], configuredModelIds: providerSource.modelAllowlist, modelAllowlistMode: providerSource.modelAllowlistMode,
  }).includes(modelId)) {
    target.availableModels.push(option)
  }
}

function createEmptyProjection(): BridgeModelCatalogProjection {
  return {
    availableModels: [],
    modelCatalog: [],
  }
}

export function buildWelcomeModelCatalog(
  payload: Pick<WorkbenchWelcomePayload, 'backends' | 'providers'>,
): BridgeModelCatalogProjection {
  const projection = createEmptyProjection()

  for (const backend of payload.backends ?? []) {
    if (backend.models?.length) {
      projectCliModels(projection, backend, backend.models)
    }
  }

  for (const provider of payload.providers ?? []) {
    if (!provider.configured) continue
    if (provider.models?.length) {
      projectApiModels(projection, provider, provider.models)
    } else if (provider.defaultModel) {
      projectApiDefaultModel(projection, provider, provider.defaultModel)
    }
  }

  return projection
}

export function buildUpdatedModelCatalog(
  payload: WorkbenchModelsUpdatePayload,
  currentBackends: readonly BackendInfo[] | null | undefined,
  previousAvailableModels?: readonly ModelOption[],
  selectedModel?: string,
): BridgeModelCatalogProjection {
  const projection = createEmptyProjection()

  for (const backend of currentBackends ?? []) {
    const providerId = backendToProviderKey[backend.id]
    const models = payload.models[`cli:${backend.id}`]
      // A provider-only alias belongs to its API when that explicit route exists.
      // Never turn API models into a missing CLI catalog during background discovery.
      ?? (providerId && !payload.models[`api:${providerId}`] ? payload.models[providerId] : undefined)
    if (models?.length) {
      projectCliModels(projection, backend, models)
    }
  }

  for (const provider of payload.providers ?? []) {
    const models = payload.models[`api:${provider.name}`] ?? payload.models[provider.name]
    const prefix = `api_${provider.name}::`
    const previousIds = previousAvailableModels?.filter((model) => model.id.startsWith(prefix)).map((model) => model.modelId)
    const currentId = selectedModel?.startsWith(prefix) ? selectedModel.slice(prefix.length) : undefined
    if (models?.length) {
      projectApiModels(projection, provider, models, previousIds, currentId ? [currentId] : [])
    }
    if (provider.configured) {
      const implicit = resolveProviderModelCatalogSelectionMode(provider.modelAllowlist, provider.modelAllowlistMode) === 'implicit'
      const retainedIds = new Set([
        ...(implicit ? provider.modelPolicy?.selection ? provider.modelPolicy.selection.pinned ?? [] : previousIds ?? [] : provider.modelAllowlist ?? []),
        ...(provider.defaultModel ? [provider.defaultModel] : []), ...(currentId && !provider.modelPolicy?.selection ? [currentId] : []),
      ])
      for (const id of retainedIds) {
        if (id && !models?.some((model) => model.id === id)) projectApiDefaultModel(projection, provider, id)
      }
    }
  }

  return projection
}

export function resolveCatalogSelectedModel(
  availableModels: ModelOption[],
  selectedModel: string,
  selectedBackendType: BackendType,
  startupProviders?: readonly BridgeCatalogProvider[],
): string | null {
  if (selectedBackendType === 'native_agent' && selectedModel === 'default::sonnet' && startupProviders) {
    const ids = new Set(startupProviders.flatMap(provider =>
      provider.configured && provider.defaultModel && decideModel(provider, provider.defaultModel).automatic
        ? [`api_${provider.name}::${provider.defaultModel}`] : []))
    const defaults = filterChatModelSources(availableModels).filter(model => model.available && ids.has(model.id))
    return defaults.length === 1 ? defaults[0]!.id : null
  }
  const resolvedCurrentModel = resolveSelectedModelOption(
    filterChatModelSources(availableModels),
    selectedModel,
    selectedBackendType,
  )
  return resolvedCurrentModel?.available && resolvedCurrentModel.id !== selectedModel ? resolvedCurrentModel.id : null
}
