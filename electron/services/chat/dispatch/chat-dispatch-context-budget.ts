// SPDX-License-Identifier: MPL-2.0
import type { DispatchChatParams } from './chat-dispatch-support'
import type { ChatMessage as AccountingChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import {
  estimateProviderVisibleContext,
  type ProviderVisibleContextAnchorSource,
  type ProviderVisibleContextAccountingEstimate,
  type ProviderUsageAnchorMode,
} from '@shared/runtime/context/providerVisibleContextAccounting'
import {
  resolveProviderVisibleContextAnchor,
  resolveProviderVisibleContextFixedOverhead,
} from '@shared/runtime/context/providerVisibleContextAnchor'
import {
  resolveModelAwareRuntimeContextBudget,
} from '@shared/runtime/context/runtimeContextBudget'
import type { RuntimePromptMessage } from '@shared/runtime/context/runtimePromptTokenEstimate'
import { resolveMainProviderWireOutputBudget } from '../../providers/protocol/provider-tool-result-budget'

function positiveInteger(value: unknown): number | undefined {
  const numeric = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(numeric) && numeric > 0
    ? Math.floor(numeric)
    : undefined
}

export interface ChatDispatchProviderUsageBaseline {
  tokens: number
  mode: ProviderUsageAnchorMode
  source: ProviderVisibleContextAnchorSource
}

/**
 * Feeds Core only a Provider-anchored first-request estimate. A plain Host
 * estimate is intentionally omitted: Core can estimate its own checkpoint-
 * aware projection, while Main may still hold the complete canonical history.
 */
export function resolveChatDispatchInitialInputTokenEstimate(
  contextEstimate: Pick<
    ProviderVisibleContextAccountingEstimate,
    'estimatedProviderPromptTokens' | 'usageSource'
  >,
): number | undefined {
  if (contextEstimate.usageSource === 'estimated') return undefined
  return Math.max(1, Math.ceil(contextEstimate.estimatedProviderPromptTokens))
}

/**
 * Converts the newest identity-matched Provider measurement into the token
 * baseline for the request being assembled. Only the suffix after that
 * measurement is estimated locally. Fixed system/tool overhead is replaced
 * with the current turn's overhead when the previous measurement recorded it.
 */
export function resolveChatDispatchProviderUsageBaseline(input: {
  historyMessages: readonly RuntimePromptMessage[]
  accountingMessages?: readonly AccountingChatMessage[]
  systemPromptTokenEstimate: number
  liveToolsSchemaTokenEstimate: number
  contextWindowCapability: Readonly<ContextWindowCapability>
  params: Pick<DispatchChatParams, 'model' | 'backendType' | 'apiProvider'>
}): ChatDispatchProviderUsageBaseline | undefined {
  const accountingMessages = input.accountingMessages
  if (!accountingMessages || accountingMessages.length !== input.historyMessages.length) {
    return undefined
  }
  const identity = {
    modelId: input.params.model,
    backendType: input.params.backendType,
    contextWindowIdentity: input.contextWindowCapability.identity,
  }
  const anchor = resolveProviderVisibleContextAnchor(accountingMessages, identity)
  if (!anchor) return undefined

  const deltaMessages = input.historyMessages.slice(
    anchor.includeAnchorMessageInDelta ? anchor.index : anchor.index + 1,
  )
  const deltaEstimate = estimateProviderVisibleContext({
    messages: deltaMessages,
    imageTokenModel: {
      provider: input.params.apiProvider ?? input.contextWindowCapability.identity?.provider,
      model: input.params.model,
    },
    systemPromptTokenEstimate: 0,
    liveToolsSchemaTokenEstimate: 0,
    contextWindowTokens: input.contextWindowCapability.tokens,
    contextWindowStatus: input.contextWindowCapability.status,
    contextWindowSource: input.contextWindowCapability.source,
  })
  const priorFixedOverhead = resolveProviderVisibleContextFixedOverhead(
    accountingMessages.slice(0, anchor.index + 1),
    identity,
  )
  const currentFixedOverhead = input.systemPromptTokenEstimate
    + input.liveToolsSchemaTokenEstimate
  const adjustedAnchorTokens = priorFixedOverhead
    ? Math.max(
        0,
        anchor.tokens + currentFixedOverhead
          - priorFixedOverhead.systemPromptTokens - priorFixedOverhead.toolsSchemaTokens,
      )
    : anchor.tokens
  // Legacy usage rows may not carry the fixed-overhead snapshot needed to
  // replace the old system/tool prefix with the current one. The Provider
  // number is still valuable as a measured floor, but treating it as an exact
  // total could under-count a newly enlarged canonical prompt.
  const mode = !priorFixedOverhead && currentFixedOverhead > 0
    ? 'floor'
    : anchor.mode
  const estimatedDeltaTokens = deltaEstimate.estimatedProviderPromptTokens
  return {
    tokens: adjustedAnchorTokens + estimatedDeltaTokens,
    mode,
    source: anchor.countSource === 'provider_usage' && estimatedDeltaTokens > 0
      ? 'provider_usage_with_estimated_delta'
      : anchor.countSource,
  }
}

export function resolveChatDispatchContextBudget(input: {
  historyMessages: readonly RuntimePromptMessage[]
  accountingMessages?: readonly AccountingChatMessage[]
  systemPrompt: string
  systemPromptTokenEstimate: number
  liveToolsSchemaTokenEstimate: number
  contextWindowCapability: Readonly<ContextWindowCapability>
  params: Pick<
    DispatchChatParams,
    | 'model'
    | 'modelLabel'
    | 'providerLabel'
    | 'apiProvider'
    | 'backendType'
    | 'reasoningConfig'
    | 'contextInputPolicy'
  >
  configuredMaxOutputTokens?: unknown
}) {
  const providerUsageBaseline = resolveChatDispatchProviderUsageBaseline(input)
  const contextEstimate = estimateProviderVisibleContext({
    messages: input.historyMessages,
    imageTokenModel: {
      provider: input.params.apiProvider ?? input.contextWindowCapability.identity?.provider,
      model: input.params.model,
    },
    systemPrompt: input.systemPrompt,
    systemPromptTokenEstimate: input.systemPromptTokenEstimate,
    liveToolsSchemaTokenEstimate: input.liveToolsSchemaTokenEstimate,
    contextWindowTokens: input.contextWindowCapability.tokens,
    contextWindowStatus: input.contextWindowCapability.status,
    contextWindowSource: input.contextWindowCapability.source,
    ...(providerUsageBaseline
      ? {
          providerUsageAnchorTokens: providerUsageBaseline.tokens,
          providerUsageAnchorMode: providerUsageBaseline.mode,
          providerUsageAnchorSource: providerUsageBaseline.source,
        }
      : {}),
  })
  const rawProviderExpandedHistoryTokenEstimate = contextEstimate.nativeToolResultTokens
    + contextEstimate.runtimeSyntheticToolResultTokens
  // The Provider baseline owns the total. Preserve the component distinction
  // for reserve accounting without allowing raw local components to inflate it.
  const providerExpandedHistoryTokenEstimate = Math.min(
    contextEstimate.estimatedHistoryTokens,
    rawProviderExpandedHistoryTokenEstimate,
  )
  const historyMessageTokenEstimate = Math.max(
    0,
    contextEstimate.estimatedHistoryTokens - providerExpandedHistoryTokenEstimate,
  )
  const buildBudget = (
    outputReserveTokenEstimate?: number,
    reasoningReserveTokenEstimate = input.params.reasoningConfig?.budgetTokens,
  ) => resolveModelAwareRuntimeContextBudget({
    ...(input.params.contextInputPolicy?.inputBudgetTokens == null ? {} : { inputBudgetTokens: input.params.contextInputPolicy.inputBudgetTokens }),
    model: {
      modelId: input.params.model,
      name: input.params.modelLabel,
      provider: input.params.providerLabel,
      providerId: input.params.apiProvider,
      channelName: input.params.providerLabel,
      backendType: input.params.backendType,
      contextWindow: input.contextWindowCapability.tokens,
      ...(input.contextWindowCapability.status === 'known'
        ? {
            advertisedContextWindow: input.contextWindowCapability.baseTokens,
            autoCompactTriggerTokens: input.contextWindowCapability.autoCompactTriggerTokens,
          }
        : {}),
      contextWindowStatus: input.contextWindowCapability.status,
      contextWindowSource: input.contextWindowCapability.source,
      contextWindowIdentity: input.contextWindowCapability.identity,
      endpointFingerprint: input.contextWindowCapability.identity?.endpointFingerprint,
      productRoute: input.contextWindowCapability.identity?.productRoute,
      modelVersion: input.contextWindowCapability.identity?.modelVersion,
    },
    systemPromptTokenEstimate: input.systemPromptTokenEstimate,
    liveToolsSchemaTokenEstimate: input.liveToolsSchemaTokenEstimate,
    outputReserveTokenEstimate,
    reasoningReserveTokenEstimate,
    providerExpandedHistoryTokenEstimate,
    historyMessageTokenEstimate,
  })
  const initialBudget = buildBudget()
  const wireOutputBudget = resolveMainProviderWireOutputBudget({
    configuredMaxOutputTokens: positiveInteger(input.configuredMaxOutputTokens),
    outputReserveTokens: initialBudget.outputReserveTokens,
    reasoningReserveTokens: initialBudget.reasoningReserveTokens,
  })
  const resolvedBudget = buildBudget(
    wireOutputBudget.outputReserveTokens,
    wireOutputBudget.reasoningReserveTokens,
  )
  return {
    contextEstimate,
    budget: resolvedBudget,
    maxOutputTokens: wireOutputBudget.maxOutputTokens,
  }
}
