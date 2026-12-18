// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '../../chat/workbenchMessageProtocol'
import { resolveConversationAutoCompactTrigger, resolveConversationInputBudget } from '../../chat/conversationContextPolicy'
import { estimateRuntimePromptImagesFromAttachments } from './runtimePromptImage'
import {
  buildContextWindowCapabilityIdentity,
  deriveContextWindowCapacity,
  type ContextWindowCapability,
  type ContextWindowCapabilityIdentity,
  type ContextWindowSource,
  type ContextWindowStatus,
} from '../../providers/modelCapabilities'
import {
  estimateRuntimePromptMessageTokens,
  estimateRuntimePromptTokens,
  type RuntimePromptMessage,
} from './runtimePromptTokenEstimate'

export interface RuntimeContextBudgetModel {
  contextWindowOptions?: import('../../providers/contextWindowOverrides').ModelContextWindowOptions
  modelId?: string | null
  name?: string | null
  provider?: string | null
  providerId?: string | null
  channelName?: string | null
  backendType?: string | null
  contextWindow?: number | null
  advertisedContextWindow?: number | null
  autoCompactTriggerTokens?: number | null
  contextWindowSource?: ContextWindowSource | null
  contextWindowStatus?: ContextWindowStatus | null
  contextWindowIdentity?: ContextWindowCapabilityIdentity | null
  endpointFingerprint?: string | null
  productRoute?: string | null
  modelVersion?: string | null
}

export type RuntimeContextWindowSource = ContextWindowCapability['source']
export type RuntimeContextWindowCapabilityResolution = ContextWindowCapability

export interface RuntimeContextWindowCapabilityCandidates {
  /** Capability returned by the selected provider/CLI/app-server/gateway route. */
  routeContextWindowTokens?: number
  /** Versioned provider-owned catalog value. */
  providerCatalogContextWindowTokens?: number
  /** Maintained third-party catalog value, such as models.dev. */
  maintainedCatalogContextWindowTokens?: number
  /** User override scoped by the selected endpoint + model identity. */
  userOverrideContextWindowTokens?: number
  identity?: ContextWindowCapabilityIdentity
}

export interface RuntimeContextBudgetEstimate {
  estimatedTokens: number
  contextWindowTokens: number
  contextWindowStatus: ContextWindowStatus
  contextWindowSource: RuntimeContextWindowSource
  ratio: number
  percent: number
  percentLabel: string
  tone: 'safe' | 'warn' | 'critical' | 'unknown'
  shortLabel: string
  tooltip: string
}

export interface ModelAwareRuntimeContextBudgetEstimate {
  inputBudgetTokens?: number
  effectiveInputBudgetTokens?: number
  contextWindowTokens: number
  baseContextWindowTokens?: number
  autoCompactTriggerTokens: number
  autoCompactHistoryTriggerTokens: number
  contextWindowStatus: ContextWindowStatus
  contextWindowSource: RuntimeContextWindowSource
  contextWindowIdentity?: ContextWindowCapabilityIdentity
  availableHistoryBudgetTokens: number
  overheadTokens: number
  estimatedHistoryTokens: number
  estimatedPromptTokens: number
  outputReserveTokens: number
  reasoningReserveTokens: number
  systemPromptTokenEstimate: number
  liveToolsSchemaTokenEstimate: number
  providerExpandedHistoryTokenEstimate: number
}

function normalizeKnownContextWindow(value: unknown) {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric) || numeric <= 0) return 0
  return Math.min(Number.MAX_SAFE_INTEGER, Math.round(numeric))
}

function resolveRuntimeContextWindowIdentity(model?: RuntimeContextBudgetModel | null) {
  return model?.contextWindowIdentity ?? buildContextWindowCapabilityIdentity({
    provider: model?.providerId ?? model?.provider,
    backendType: model?.backendType,
    productRoute: model?.productRoute ?? model?.channelName,
    endpointFingerprint: model?.endpointFingerprint,
    model: model?.modelId ?? model?.name,
    modelVersion: model?.modelVersion ?? model?.modelId,
  })
}

export function resolveRuntimeContextWindowCapability(
  model?: RuntimeContextBudgetModel | null,
  candidates: RuntimeContextWindowCapabilityCandidates = {},
): RuntimeContextWindowCapabilityResolution {
  const identity = candidates.identity ?? resolveRuntimeContextWindowIdentity(model)
  const modelTokens = model?.contextWindowStatus === 'unknown'
    ? 0
    : normalizeKnownContextWindow(model?.contextWindow)
  const modelSource = model?.contextWindowSource
  const knownCapability = (
    tokens: number,
    source: Exclude<RuntimeContextWindowSource, 'unknown'>,
    preserveModelContract = false,
  ): RuntimeContextWindowCapabilityResolution => {
    const baseTokens = preserveModelContract
      ? normalizeKnownContextWindow(model?.advertisedContextWindow)
      : 0
    const capacity = deriveContextWindowCapacity({
      ...(baseTokens ? { baseTokens } : {}),
      effectiveTokens: tokens,
    })!
    const explicitTriggerTokens = preserveModelContract
      ? normalizeKnownContextWindow(model?.autoCompactTriggerTokens)
      : 0
    return {
      status: 'known',
      tokens,
      ...(capacity.baseTokens ? { baseTokens: capacity.baseTokens } : {}),
      autoCompactTriggerTokens: explicitTriggerTokens
        ? Math.min(tokens, explicitTriggerTokens)
        : capacity.autoCompactTriggerTokens,
      source,
      ...(identity ? { identity } : {}),
    }
  }

  const candidateRouteTokens = normalizeKnownContextWindow(candidates.routeContextWindowTokens)
  const modelRouteTokens = !modelSource || modelSource === 'provider_metadata' ? modelTokens : 0
  const routeTokens = candidateRouteTokens || modelRouteTokens
  if (routeTokens > 0) {
    return knownCapability(routeTokens, 'provider_metadata', !candidateRouteTokens && modelRouteTokens > 0)
  }

  const candidateUserOverrideTokens = normalizeKnownContextWindow(candidates.userOverrideContextWindowTokens)
  const modelUserOverrideTokens = modelSource === 'user_override' ? modelTokens : 0
  const userOverrideTokens = candidateUserOverrideTokens || modelUserOverrideTokens
  if (userOverrideTokens > 0) {
    return knownCapability(
      userOverrideTokens,
      'user_override',
      !candidateUserOverrideTokens && modelUserOverrideTokens > 0,
    )
  }

  const candidateProviderCatalogTokens = normalizeKnownContextWindow(candidates.providerCatalogContextWindowTokens)
  const modelProviderCatalogTokens = modelSource === 'provider_catalog' || modelSource === 'known_catalog'
    ? modelTokens
    : 0
  const providerCatalogTokens = candidateProviderCatalogTokens || modelProviderCatalogTokens
  if (providerCatalogTokens > 0) {
    return knownCapability(
      providerCatalogTokens,
      'provider_catalog',
      !candidateProviderCatalogTokens && modelProviderCatalogTokens > 0,
    )
  }

  const candidateMaintainedCatalogTokens = normalizeKnownContextWindow(candidates.maintainedCatalogContextWindowTokens)
  const modelMaintainedCatalogTokens = modelSource === 'maintained_catalog' ? modelTokens : 0
  const maintainedCatalogTokens = candidateMaintainedCatalogTokens || modelMaintainedCatalogTokens
  if (maintainedCatalogTokens > 0) {
    return knownCapability(
      maintainedCatalogTokens,
      'maintained_catalog',
      !candidateMaintainedCatalogTokens && modelMaintainedCatalogTokens > 0,
    )
  }

  return { status: 'unknown', tokens: 0, source: 'unknown', ...(identity ? { identity } : {}) }
}

export function resolveRuntimeContextWindowTokens(
  model?: RuntimeContextBudgetModel | null,
  options: RuntimeContextWindowCapabilityCandidates = {},
) {
  return resolveRuntimeContextWindowCapability(model, options).tokens
}

function reserveTokens(input: {
  explicit?: number
}) {
  if (typeof input.explicit === 'number' && Number.isFinite(input.explicit) && input.explicit >= 0) {
    return Math.round(input.explicit)
  }
  return 0
}

export function resolveModelAwareRuntimeContextBudget(input: {
  inputBudgetTokens?: number
  model?: RuntimeContextBudgetModel | null
  contextWindowCandidates?: RuntimeContextWindowCapabilityCandidates
  systemPromptTokenEstimate?: number
  liveToolsSchemaTokenEstimate?: number
  outputReserveTokenEstimate?: number
  reasoningReserveTokenEstimate?: number
  providerExpandedHistoryTokenEstimate?: number
  historyMessageTokenEstimate?: number
}): ModelAwareRuntimeContextBudgetEstimate {
  const contextWindowCapability = resolveRuntimeContextWindowCapability(
    input.model,
    input.contextWindowCandidates,
  )
  const contextWindowTokens = contextWindowCapability.tokens
  const effectiveInputBudgetTokens = resolveConversationInputBudget(contextWindowCapability, input.inputBudgetTokens) ?? 0
  const budgetKnown = contextWindowCapability.status === 'known' || input.inputBudgetTokens !== undefined
  const outputReserveTokens = reserveTokens({
    explicit: input.outputReserveTokenEstimate,
  })
  const reasoningReserveTokens = reserveTokens({
    explicit: input.reasoningReserveTokenEstimate,
  })
  const systemPromptTokenEstimate = Math.max(0, Math.round(input.systemPromptTokenEstimate ?? 0))
  const liveToolsSchemaTokenEstimate = Math.max(0, Math.round(input.liveToolsSchemaTokenEstimate ?? 0))
  const providerExpandedHistoryTokenEstimate = Math.max(0, Math.round(input.providerExpandedHistoryTokenEstimate ?? 0))
  const historyMessageTokenEstimate = Math.max(0, Math.round(input.historyMessageTokenEstimate ?? 0))
  // `contextWindowTokens` is already the provider-effective input capacity.
  // Output/reasoning accounting describes the wire response ceiling; it must not be
  // subtracted again from input capacity. Only provider-visible fixed input is
  // removed to obtain the history budget.
  const overheadTokens = systemPromptTokenEstimate + liveToolsSchemaTokenEstimate
  const availableHistoryBudgetTokens = budgetKnown
    ? Math.max(0, effectiveInputBudgetTokens - overheadTokens)
    : 0
  const autoCompactTriggerTokens = resolveConversationAutoCompactTrigger(
    contextWindowCapability, input.inputBudgetTokens,
  ) ?? 0
  const autoCompactHistoryTriggerTokens = budgetKnown
    ? Math.min(
        availableHistoryBudgetTokens,
        Math.max(0, autoCompactTriggerTokens - overheadTokens),
      )
    : 0
  const estimatedHistoryTokens = historyMessageTokenEstimate + providerExpandedHistoryTokenEstimate
  return {
    contextWindowTokens,
    ...(input.inputBudgetTokens === undefined ? {} : { inputBudgetTokens: input.inputBudgetTokens, effectiveInputBudgetTokens }),
    ...(contextWindowCapability.status === 'known' && contextWindowCapability.baseTokens
      ? { baseContextWindowTokens: contextWindowCapability.baseTokens }
      : {}),
    autoCompactTriggerTokens,
    autoCompactHistoryTriggerTokens,
    contextWindowStatus: contextWindowCapability.status,
    contextWindowSource: contextWindowCapability.source,
    ...(contextWindowCapability.identity ? { contextWindowIdentity: contextWindowCapability.identity } : {}),
    availableHistoryBudgetTokens,
    overheadTokens,
    estimatedHistoryTokens,
    estimatedPromptTokens: overheadTokens + estimatedHistoryTokens,
    outputReserveTokens,
    reasoningReserveTokens,
    systemPromptTokenEstimate,
    liveToolsSchemaTokenEstimate,
    providerExpandedHistoryTokenEstimate,
  }
}

function formatTokenCount(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 10_000) return `${Math.round(value / 1000)}k`
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
  return String(value)
}

function formatPercentLabel(ratio: number) {
  if (!Number.isFinite(ratio) || ratio <= 0) return '0%'
  const percent = ratio * 100
  if (percent < 0.1) return '<0.1%'
  if (percent < 10) {
    return `${percent.toFixed(1).replace(/\.0$/, '')}%`
  }
  return `${Math.round(percent)}%`
}

function chatMessageToPromptMessage(message: ChatMessage): RuntimePromptMessage {
  return {
    role: message.role === 'system' ? 'system' : message.role === 'assistant' ? 'assistant' : 'user',
    ...(message.role === 'user'
      ? { images: message.images ?? estimateRuntimePromptImagesFromAttachments(message.attachments) }
      : {}),
    content: [
      message.content,
      typeof message.thinking === 'string' ? message.thinking : '',
      message.toolCalls?.map((toolCall) => [
        toolCall.name,
        JSON.stringify(toolCall.arguments ?? {}),
        toolCall.result ?? '',
      ].join(' ')).join('\n') ?? '',
    ].filter(Boolean).join('\n'),
  }
}

export function estimateVisibleRuntimeContextBudget(input: {
  messages: ChatMessage[]
  draftText?: string
  model?: RuntimeContextBudgetModel | null
  contextWindowCandidates?: RuntimeContextWindowCapabilityCandidates
  additionalTokenEstimate?: number
  label?: string
  tooltipDetail?: string
}): RuntimeContextBudgetEstimate {
  const messageTokens = estimateRuntimePromptMessageTokens(
    input.messages.map(chatMessageToPromptMessage),
    {
      provider: input.model?.providerId ?? input.model?.contextWindowIdentity?.provider ?? input.model?.provider,
      model: input.model?.modelId,
    },
  )
  const draftTokens = estimateRuntimePromptTokens(input.draftText, input.model?.modelId)
  const estimatedTokens = Math.max(0, messageTokens + draftTokens + (input.additionalTokenEstimate ?? 0))
  const contextWindowCapability = resolveRuntimeContextWindowCapability(input.model, input.contextWindowCandidates)
  const contextWindowTokens = contextWindowCapability.tokens
  const ratio = contextWindowTokens > 0 ? estimatedTokens / contextWindowTokens : 0
  const percent = Math.max(0, Math.min(999, Math.round(ratio * 100)))
  const percentLabel = contextWindowCapability.status === 'known' ? formatPercentLabel(ratio) : 'unknown'
  const tone = contextWindowCapability.status === 'unknown'
    ? 'unknown'
    : ratio >= 0.85 ? 'critical' : ratio >= 0.65 ? 'warn' : 'safe'
  const windowLabel = contextWindowCapability.status === 'known'
    ? formatTokenCount(contextWindowTokens)
    : 'unknown'
  const shortLabel = `${input.label?.trim() || 'Context'} ${formatTokenCount(estimatedTokens)}/${windowLabel} (${percentLabel})`
  return {
    estimatedTokens,
    contextWindowTokens,
    contextWindowStatus: contextWindowCapability.status,
    contextWindowSource: contextWindowCapability.source,
    ratio,
    percent,
    percentLabel,
    tone,
    shortLabel,
    tooltip: `${shortLabel}. ${input.tooltipDetail?.trim() || 'Estimated from visible conversation, draft text, and tool summaries.'}`,
  }
}
