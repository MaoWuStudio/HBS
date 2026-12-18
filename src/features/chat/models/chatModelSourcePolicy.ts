// SPDX-License-Identifier: MPL-2.0
import type { ModelOption } from '@/store'
import { isExternalAgentBackend, type ExternalAgentBackendType } from '@shared/providers/executionRoute'

export type LegacyCliChatBackend = ExternalAgentBackendType

export function isChatModelSource(
  model: Pick<ModelOption, 'channelType' | 'backendType'>,
): boolean {
  return model.channelType === 'api' && model.backendType === 'native_agent'
}

export function filterChatModelSources<T extends Pick<ModelOption, 'channelType' | 'backendType'>>(
  models: readonly T[],
): T[] {
  return models.filter(isChatModelSource)
}

export function pickPreferredChatModel<T extends Pick<ModelOption, 'channelType' | 'backendType' | 'available'>>(
  models: readonly T[],
): T | undefined {
  return models.find((model) => model.available && isChatModelSource(model))
}

export function resolveLegacyCliChatBackend(
  ...candidates: unknown[]
): LegacyCliChatBackend | null {
  for (const candidate of candidates) {
    if (isExternalAgentBackend(candidate)) return candidate
  }
  return null
}
