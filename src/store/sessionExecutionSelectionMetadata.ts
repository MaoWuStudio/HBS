// SPDX-License-Identifier: MPL-2.0
import type { BackendType, ModelOption } from '@/app/workbenchStoreTypes'
import { stripSessionExecutionRouteAuthorityMetadata } from '@shared/runtime/sessionExecutionRoute'

export interface SessionExecutionSelectionMetadataInput {
  readonly previous: Readonly<Record<string, unknown>> | null | undefined
  readonly selectedModel: string
  readonly selectedBackendType: BackendType
  readonly selectedModelOption?: Pick<
    ModelOption,
    'id' | 'name' | 'providerId' | 'channelName'
  >
}

/** Builds the Renderer-owned execution preference projection from one complete metadata baseline. */
export function buildSessionExecutionSelectionMetadata(
  input: SessionExecutionSelectionMetadataInput,
): Record<string, unknown> {
  const nativeApiProvider = input.selectedBackendType === 'native_agent'
    ? input.selectedModelOption?.providerId
    : undefined
  const nextMetadata: Record<string, unknown> = {
    ...stripSessionExecutionRouteAuthorityMetadata(
      input.previous as Record<string, unknown> | null | undefined,
    ),
    preferredBackendType: input.selectedBackendType,
    preferredModelId: input.selectedModelOption?.id ?? input.selectedModel,
    ...(nativeApiProvider ? { preferredApiProvider: nativeApiProvider } : {}),
    ...(input.selectedModelOption?.name
      ? { preferredModelLabel: input.selectedModelOption.name }
      : {}),
    ...(input.selectedModelOption?.channelName
      ? { preferredProviderLabel: input.selectedModelOption.channelName }
      : {}),
  }

  if (!nativeApiProvider) {
    delete nextMetadata.preferredApiProvider
  }
  return nextMetadata
}
