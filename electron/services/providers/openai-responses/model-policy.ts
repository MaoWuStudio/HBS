// SPDX-License-Identifier: MPL-2.0
import { resolveOfficialOpenAICodexEndpoint, resolveOfficialOpenAIEndpoint } from '@shared/providers/providerDefaults'
import { officialOpenAIParameterPolicy, openAIChatFunctionToolPolicy } from '@shared/providers/capabilities/openai'
import { resolveDirectModelProtocol } from '@shared/providers/directModelProtocol'
import {
  isModernOpenAIGptModel,
  supportsNativeApplyPatchModel,
} from '@shared/providers/modelIdentity'
import type { ProviderConfig } from '../../ai/types'
import type { HarnessReasoningEffort, HarnessReasoningOptions } from '@hongbaoshu/harness-core'

export { isModernOpenAIGptModel }

export function canProjectOpenAIRequestSampling(
  config: Readonly<ProviderConfig>,
  model: string,
  reasoningEffort?: HarnessReasoningEffort,
): boolean {
  if (config.provider.trim().toLowerCase() === 'openai-codex') return false
  if (!isOfficialOpenAIAPIRoute(config)) return true
  const policy = officialOpenAIParameterPolicy({ model, endpoint: config.baseUrl })
  if (policy) {
    return policy.temperature === 'always'
      || (policy.temperature === 'explicit_none' && reasoningEffort === 'none')
      || (policy.temperature === 'without_reasoning' && (reasoningEffort ?? 'none') === 'none')
  }
  return !isModernOpenAIGptModel(model)
}

export function projectOpenAIRequestTemperature(
  config: Readonly<ProviderConfig>,
  model: string,
  reasoningEffort?: HarnessReasoningEffort,
): number | undefined {
  if (typeof config.temperature !== 'number') return undefined
  return canProjectOpenAIRequestSampling(config, model, reasoningEffort) ? config.temperature : undefined
}

export function projectOpenAIRequestTopP(
  config: Readonly<ProviderConfig>,
  model: string,
  reasoningEffort?: HarnessReasoningEffort,
): number | undefined {
  if (typeof config.topP !== 'number') return undefined
  return canProjectOpenAIRequestSampling(config, model, reasoningEffort) ? config.topP : undefined
}

export function isOfficialOpenAIAPIRoute(config: Readonly<Pick<ProviderConfig, 'provider' | 'baseUrl'>>): boolean {
  return config.provider.trim().toLowerCase() === 'openai'
    && resolveOfficialOpenAIEndpoint(config.baseUrl) !== undefined
}

/** Only host-owned tool requests may choose this default. Explicit efforts keep the normal wire validation. */
export function defaultOpenAIChatToolReasoning(
  config: Readonly<ProviderConfig>,
  model = config.model,
): HarnessReasoningOptions | undefined {
  if (config.protocolAdapterId || !isOfficialOpenAIAPIRoute(config)
    || resolveDirectModelProtocol(config) !== 'openai-chat-completions') return
  const policy = openAIChatFunctionToolPolicy(model)
  if (policy === 'none_by_default' || policy === 'reasoning_none') return { enabled: false, effort: 'none' }
}

export function isOfficialOpenAICodexRoute(config: Readonly<Pick<ProviderConfig, 'provider' | 'baseUrl'>>): boolean {
  return config.provider.trim().toLowerCase() === 'openai-codex'
    && resolveOfficialOpenAICodexEndpoint(config.baseUrl) !== undefined
}

export function supportsOpenAIFreeformApplyPatchModel(model: string): boolean {
  return supportsNativeApplyPatchModel(model)
}

export function supportsOpenAIFreeformApplyPatchRoute(
  config: Readonly<Pick<ProviderConfig, 'provider' | 'baseUrl'>>,
  model: string,
): boolean {
  return (isOfficialOpenAIAPIRoute(config) || isOfficialOpenAICodexRoute(config))
    && supportsOpenAIFreeformApplyPatchModel(model)
}
