// SPDX-License-Identifier: MPL-2.0
import { isChatModelSource } from '@/features/chat/models/chatModelSourcePolicy'
import type { ProviderSourceKind } from '@shared/providers/providerSourceKind'
import {
  resolveSelectedModelOption,
  type BackendType,
  type ModelOption,
} from '@/store'

export interface LegacyModelState {
  readonly favorite?: boolean
  readonly id: string
  readonly name: string
  readonly description?: string
  readonly source: Readonly<{
    id: string
    name: string
    kind?: ProviderSourceKind
  }>
}

export interface LegacyModelsProjection {
  readonly selectedModelId: string | null
  readonly items: readonly LegacyModelState[]
}

const LEGACY_PLACEHOLDER_MODEL_ID = 'default::sonnet'

function publicLegacyModelOptions(availableModels: readonly ModelOption[]): ModelOption[] {
  return availableModels.filter((model) => (
    model.id !== LEGACY_PLACEHOLDER_MODEL_ID
    && model.available === true
    && isChatModelSource(model)
  ))
}

export function resolvePublicLegacyModelOption(
  availableModels: readonly ModelOption[],
  selectedModel: string,
  selectedBackendType: BackendType,
): ModelOption | undefined {
  if (selectedBackendType !== 'native_agent') return undefined
  return resolveSelectedModelOption(
    publicLegacyModelOptions(availableModels),
    selectedModel,
    selectedBackendType,
  )
}

export function projectLegacyModels(
  availableModels: readonly ModelOption[],
  selectedModel: string,
  selectedBackendType: BackendType,
): LegacyModelsProjection {
  const publicModels = publicLegacyModelOptions(availableModels)
  const resolvedSelection = resolvePublicLegacyModelOption(
    publicModels,
    selectedModel,
    selectedBackendType,
  )
  const items = Object.freeze(publicModels.map((model) => Object.freeze({
    id: model.id,
    name: model.name,
    ...(model.favorite && { favorite: true }),
    description: model.modelId,
    source: Object.freeze({
      id: model.providerId ?? model.provider,
      name: model.channelName,
      ...(model.sourceKind ? { kind: model.sourceKind } : {}),
    }),
  })))

  return Object.freeze({
    selectedModelId: resolvedSelection?.id ?? null,
    items,
  })
}
