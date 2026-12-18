// SPDX-License-Identifier: MPL-2.0
import {
  resolveEffectiveReasoningTier,
  resolveReasoningCapability,
  type ConfigurableReasoningTier,
  type ReasoningCapability,
  type ReasoningTier,
} from '@shared/runtime/reasoningRuntime'
import type {
  OrchestratorModelCandidate,
  OrchestratorReasoningPreference,
} from '@shared/agents/orchestratorSettings'
import type { ModelOption } from '@/store'
import { isChatModelSource } from './chatModelSourcePolicy'
import { orderModelSources } from './modelSelectorPreferences'

const LEGACY_PLACEHOLDER_MODEL_ID = 'default::sonnet'

const TIER_LABELS: Readonly<Record<ConfigurableReasoningTier, string>> = Object.freeze({
  low: '低',
  mid: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
})

const TIER_ORDER: readonly ConfigurableReasoningTier[] = ['low', 'mid', 'high', 'xhigh', 'max']

export interface OrchestratorReasoningChoice {
  readonly tier: ReasoningTier
  readonly label: string
}

export interface OrchestratorModelReasoningSummary {
  readonly capability: ReasoningCapability
  readonly effectiveTier: ReasoningTier
  readonly tierLabel: string
  readonly tierChoices: readonly OrchestratorReasoningChoice[]
}

export function listSelectableOrchestratorModels(
  availableModels: readonly ModelOption[],
  channelOrder: readonly string[],
): ModelOption[] {
  const selectable = availableModels.filter((model) => (
    model.id !== LEGACY_PLACEHOLDER_MODEL_ID
    && model.available === true
    && isChatModelSource(model)
    && Boolean(model.providerId?.trim())
  ))
  if (selectable.length === 0) return []

  const sources = [...new Map(
    selectable.map((model) => [
      model.providerId!,
      { id: model.providerId!, name: model.channelName || model.provider },
    ]),
  ).values()]
  const orderedSources = orderModelSources(sources, channelOrder)
  const rank = new Map(orderedSources.map((source, index) => [source.id, index]))

  return [...selectable].sort((a, b) => (
    (rank.get(a.providerId!) ?? Number.MAX_SAFE_INTEGER)
    - (rank.get(b.providerId!) ?? Number.MAX_SAFE_INTEGER)
  ))
}

export function toOrchestratorModelCandidates(
  models: readonly ModelOption[],
): OrchestratorModelCandidate[] {
  return models
    .filter((model) => Boolean(model.providerId?.trim()) && Boolean(model.modelId?.trim()))
    .map((model) => {
      const capability = resolveReasoningCapability({
        backendType: model.backendType ?? 'native_agent',
        provider: model.provider,
        apiProvider: model.providerId,
        model: model.modelId,
        modelCapability: model.reasoningCapability,
        endpointFingerprint: model.endpointFingerprint,
      })
      return {
        provider: model.providerId!,
        model: model.modelId,
        supportedThinkingTiers: capability.supportedTiers,
      }
    })
}

export function formatOrchestratorModelLabel(
  model: ModelOption,
  allModels: readonly ModelOption[],
): string {
  const duplicateCount = allModels.reduce(
    (count, candidate) => (candidate.name === model.name ? count + 1 : count),
    0,
  )
  if (duplicateCount > 1 && model.channelName) {
    return `${model.name} (${model.channelName})`
  }
  return model.name
}

export function describeOrchestratorModelReasoning(
  model: ModelOption | undefined,
  slot: Readonly<{
    provider: string
    model: string
    thinkingTier?: OrchestratorReasoningPreference
  }>,
  uiText: (text: string) => string,
): OrchestratorModelReasoningSummary {
  const capability = resolveReasoningCapability({
    backendType: model?.backendType ?? 'native_agent',
    provider: model?.provider,
    apiProvider: slot.provider,
    model: slot.model,
    modelCapability: model?.reasoningCapability,
    endpointFingerprint: model?.endpointFingerprint,
  })
  if (capability.requestShape === 'none' || capability.supportedTiers.length === 0) {
    return {
      capability,
      effectiveTier: 'off',
      tierLabel: '',
      tierChoices: [],
    }
  }

  const tierChoices: OrchestratorReasoningChoice[] = []
  if (capability.offMode !== 'unsupported') {
    tierChoices.push({ tier: 'off', label: uiText('关闭') })
  }
  for (const tier of TIER_ORDER) {
    if (capability.supportedTiers.includes(tier)) {
      tierChoices.push({ tier, label: uiText(TIER_LABELS[tier]) })
    }
  }

  const requested: ReasoningTier = slot.thinkingTier && slot.thinkingTier !== 'default'
    ? slot.thinkingTier
    : 'mid'
  const effectiveTier = resolveEffectiveReasoningTier(requested, capability)
  const tierLabel = effectiveTier === 'off'
    ? (capability.offMode === 'unsupported' ? '' : uiText('关闭'))
    : uiText(TIER_LABELS[effectiveTier])

  return {
    capability,
    effectiveTier,
    tierLabel,
    tierChoices,
  }
}
