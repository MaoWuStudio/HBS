// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { buildChatContextBreakdown } from './chatContextBreakdown'
import { projectMessagesAfterContextReset } from '@shared/chat/chatContextReset'
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import { estimateModelTextTokens, resolveTextTokenFamily, type TextTokenFamily } from '@shared/runtime/context/providerTextTokenEstimate'
import { normalizeProviderDispatchRecordMetadata } from '@shared/providers/messageMetadata'
import {
  estimateProviderVisibleContext,
  prepareProviderVisibleContext,
  projectProviderVisibleHistoryFromChatMessages,
  type ProviderUsageAnchorMode,
  type ProviderVisibleAccountingMessage,
  type ProviderVisibleContextAccountingEstimate,
  type ProviderVisibleContextAnchorSource,
} from '@shared/runtime/context/providerVisibleContextAccounting'
import {
  providerVisibleContextIdentityCompatible,
  providerVisibleRuntimeContextBudgetConflictsWithCapability,
  resolveProviderVisibleContextAnchor,
  resolveProviderVisibleCheckpointProjection,
  resolveProviderVisibleRuntimeContextBudget,
} from '@shared/runtime/context/providerVisibleContextAnchor'
import {
  resolveRuntimeContextWindowCapability,
  type RuntimeContextBudgetModel,
} from '@shared/runtime/context/runtimeContextBudget'

type ReasoningTier = 'off' | 'low' | 'mid' | 'high' | 'xhigh' | 'max'

function unknownContextWindowCapability(
  catalogCapability: ContextWindowCapability,
): ContextWindowCapability {
  return {
    status: 'unknown',
    tokens: 0,
    source: 'unknown',
    ...(catalogCapability.identity ? { identity: catalogCapability.identity } : {}),
  }
}

export type ChatInputContextBudgetInput = Readonly<{
  messages: readonly ChatMessage[]
  draft: string
  model: RuntimeContextBudgetModel
  currentModelId?: string | null
  selectedBackendType?: string | null
  reasoningTier: ReasoningTier
  toolSurfacePlanMode: boolean
  visibleHistoryComplete: boolean
  generating?: boolean
  label: string
}>

export function estimateChatInputContextBudget(input: ChatInputContextBudgetInput) {
  return prepareChatInputContextBudget(input)(input.draft)
}

/** Keep counts for the exact model-visible text used in the latest history calculation. */
export function createChatInputContextBudgetPreparer() {
  let retained = new Map<string, number>()
  let retainedFamily: TextTokenFamily | undefined
  return (input: Omit<ChatInputContextBudgetInput, 'draft'>) => {
    const family = resolveTextTokenFamily(input.currentModelId ?? input.model.modelId)
    if (family !== retainedFamily) retained.clear()
    retainedFamily = family
    const current = new Map<string, number>()
    const prepared = prepareChatInputContextBudget(input, (content) => {
      const tokens = current.get(content) ?? retained.get(content) ?? estimateModelTextTokens(content, family)
      current.set(content, tokens)
      return tokens
    })
    retained = current
    return prepared
  }
}

/** Rebuild when history or the selected request contract changes, never for a keystroke. */
export function prepareChatInputContextBudget(
  input: Omit<ChatInputContextBudgetInput, 'draft'>,
  countHistoryTextTokens?: (content: string) => number,
) {
  const messages = projectMessagesAfterContextReset(input.messages)
  const imageTokenModel = {
    provider: input.model.providerId ?? input.model.contextWindowIdentity?.provider ?? input.model.provider,
    model: input.currentModelId ?? input.model.modelId,
  }
  const catalogCapability = resolveRuntimeContextWindowCapability(input.model)
  const checkpoint = resolveProviderVisibleCheckpointProjection(messages)
  // A full-summary checkpoint on the loaded tail page replaces all earlier
  // unloaded pages, so `summary + uncoveredMessages` is the complete prompt history.
  const effectiveHistoryComplete = input.visibleHistoryComplete
    || Boolean(checkpoint && checkpoint.fold.sourceProjection !== 'tool_results')
  const activeMessages = checkpoint?.tailMessages ?? messages
  const accountingMessages = checkpoint?.accountingMessages ?? activeMessages
  const selection = {
    reasoningTier: input.reasoningTier,
    toolSurfacePlanMode: input.toolSurfacePlanMode,
  }
  const activeRuntimeContextBudget = resolveProviderVisibleRuntimeContextBudget(
    accountingMessages,
    catalogCapability,
    selection,
  )
  // A checkpoint replaces historical input, while the matching route's fixed
  // system/tool costs and window still apply. Its old usage total does not.
  const runtimeContextBudget = activeRuntimeContextBudget ?? resolveProviderVisibleRuntimeContextBudget(
    messages,
    catalogCapability,
    selection,
  )
  const routeConflict = providerVisibleRuntimeContextBudgetConflictsWithCapability(
    messages,
    catalogCapability,
  )
  // Once idle, a saved model-window selection or newly-known catalog capacity
  // describes the next request. Keep historical usage/overhead anchors, but do
  // not stay stuck on an old or pre-discovery unknown window size.
  const useSelectedWindow = !input.generating
    && Boolean(runtimeContextBudget)
    && !routeConflict
    && (
      (catalogCapability.status === 'known' && (
        runtimeContextBudget!.contextWindowStatus === 'unknown'
        || Boolean(input.model.contextWindowOptions) && runtimeContextBudget!.contextWindowTokens !== catalogCapability.tokens
      ))
      || (
        catalogCapability.status === 'unknown'
        && typeof input.model.contextWindowOptions?.selection === 'object'
        && input.model.contextWindowOptions.selection.mode === 'maximum'
      )
    )
  const contextWindowCapability: ContextWindowCapability = useSelectedWindow ? catalogCapability : runtimeContextBudget
    ? runtimeContextBudget.contextWindowStatus === 'known'
      && runtimeContextBudget.contextWindowSource !== 'unknown'
      ? {
        status: runtimeContextBudget.contextWindowStatus,
        tokens: runtimeContextBudget.contextWindowTokens,
        source: runtimeContextBudget.contextWindowSource,
        ...(runtimeContextBudget.contextWindowIdentity
          ? { identity: runtimeContextBudget.contextWindowIdentity }
          : {}),
        }
      : unknownContextWindowCapability(catalogCapability)
    : routeConflict || !effectiveHistoryComplete
      ? unknownContextWindowCapability(catalogCapability)
      : catalogCapability
  const contextWindowTokens = contextWindowCapability.tokens
  const contextWindowStatus = contextWindowCapability.status
  const contextWindowSource = contextWindowStatus === 'known'
    ? contextWindowCapability.source
    : 'unknown'

  // A request/usage anchor is only reusable when the latest Main budget also
  // matches the current route, reasoning tier, and tool-surface selection.
  const anchor = activeRuntimeContextBudget
    ? resolveProviderVisibleContextAnchor(accountingMessages, {
        modelId: imageTokenModel.model ?? undefined,
        backendType: input.selectedBackendType ?? input.model.backendType ?? undefined,
        contextWindowIdentity: contextWindowCapability.identity,
      }, 'display')
    : undefined
  let providerUsageAnchorTokens: number | undefined
  let providerUsageAnchorMode: ProviderUsageAnchorMode | undefined
  let providerUsageAnchorSource: ProviderVisibleContextAnchorSource | undefined
  let suffix: ProviderVisibleContextAccountingEstimate | undefined
  const anchorMessage = anchor && accountingMessages[anchor.index]
  const anchorBudget = anchorMessage ? resolveProviderVisibleRuntimeContextBudget([anchorMessage], catalogCapability, selection) : undefined
  const record = anchorMessage && normalizeProviderDispatchRecordMetadata(anchorMessage.meta?.providerDispatchRecord)
  const wire = record && record.stage === 'request' && record.source !== 'chat_dispatch'
    && record.model === imageTokenModel.model && record.backendType === (input.selectedBackendType ?? input.model.backendType)
    && providerVisibleContextIdentityCompatible(record.contextWindowIdentity, contextWindowCapability.identity)
    && record.systemPromptTokens !== undefined && record.toolsSchemaTokens !== undefined
    ? record : undefined
  // Older Interactions manifests priced the full logical input in the total,
  // but their message component could cover only the transmitted cursor delta.
  const legacyInteractions = wire?.source === 'google_interactions' && wire.tokenCountSource === 'utf8_approximation'
  const completeWireMessages = !legacyInteractions || (effectiveHistoryComplete && !checkpoint && anchor
    && !accountingMessages.slice(0, anchor.index).some(message => message.role === 'assistant'))
  const dispatchedPromptTokenEstimate = anchor?.stage === 'request' ? wire?.estimatedPromptTokens : undefined
  if (anchor) {
    const projectedDelta: ProviderVisibleAccountingMessage[] = [
      ...projectProviderVisibleHistoryFromChatMessages(
        activeMessages.slice(anchor.includeAnchorMessageInDelta ? anchor.index : anchor.index + 1),
      ),
    ]
    suffix = estimateProviderVisibleContext({
      messages: projectedDelta,
      imageTokenModel,
      contextWindowTokens,
      contextWindowStatus,
      contextWindowSource,
      label: input.label,
    }, countHistoryTextTokens)
    providerUsageAnchorTokens = (dispatchedPromptTokenEstimate ?? anchor.tokens) + suffix.estimatedProviderPromptTokens
    providerUsageAnchorMode = anchor.mode
    providerUsageAnchorSource = anchor.countSource
  } else if (checkpoint?.fold.trigger === 'manual'
    && !activeRuntimeContextBudget
    && runtimeContextBudget
    && typeof checkpoint.fold.replacementTokens === 'number'
    && Number.isFinite(checkpoint.fold.replacementTokens)
    && checkpoint.fold.replacementTokens >= 0) {
    // Manual Core compaction covers all effective history, so this Main
    // estimate already includes the new summary and fixed request prefix.
    // Summary-generation usage measures the old input and is never consulted.
    const delta = [...projectProviderVisibleHistoryFromChatMessages(checkpoint.uncoveredMessages)]
    suffix = estimateProviderVisibleContext({
      messages: delta,
      imageTokenModel,
      label: input.label,
    }, countHistoryTextTokens)
    providerUsageAnchorTokens = checkpoint.fold.replacementTokens + suffix.estimatedProviderPromptTokens
    providerUsageAnchorMode = 'authoritative'
    providerUsageAnchorSource = 'request_estimate'
  }

  const projectedHistory: ProviderVisibleAccountingMessage[] = [
    ...(checkpoint ? [{ role: 'user' as const, content: checkpoint.fold.summary, isCompactionSummary: true }] : []),
    ...projectProviderVisibleHistoryFromChatMessages(activeMessages),
  ]
  const estimate = prepareProviderVisibleContext({
    messages: projectedHistory,
    imageTokenModel,
    contextWindowTokens,
    contextWindowStatus,
    advertisedContextWindowTokens: input.model.advertisedContextWindow ?? undefined,
    contextWindowSource,
    dispatchedPromptTokenEstimate,
    runtimeContextBudget: useSelectedWindow || checkpoint && !activeRuntimeContextBudget
      ? undefined
      : runtimeContextBudget,
    ...(runtimeContextBudget
      ? {
          systemPromptTokenEstimate: wire?.systemPromptTokens ?? anchorBudget?.systemPromptTokenEstimate ?? runtimeContextBudget.systemPromptTokenEstimate,
          liveToolsSchemaTokenEstimate: wire?.toolsSchemaTokens ?? anchorBudget?.liveToolsSchemaTokenEstimate ?? runtimeContextBudget.liveToolsSchemaTokenEstimate,
        }
      : {}),
    label: input.label,
  }, countHistoryTextTokens)
  const requestMessages = (completeWireMessages ? wire?.visibleMessageTokens : undefined)
    ?? (!effectiveHistoryComplete || anchor?.mode === 'measured_input_only'
      ? (anchor ? anchorBudget : activeRuntimeContextBudget)?.estimatedHistoryTokens : undefined)
  return (value: string) => {
    const draft = value.trim()
    const additional: ProviderVisibleAccountingMessage[] = draft ? [{ role: 'user', content: draft }] : []
    const draftTokens = draft ? estimateProviderVisibleContext({ messages: additional, imageTokenModel }).estimatedProviderPromptTokens : 0
    const draftOnlyAnchor = providerUsageAnchorTokens === undefined && activeRuntimeContextBudget && draft
    const tokens = providerUsageAnchorTokens !== undefined
      ? providerUsageAnchorTokens + draftTokens
      : draftOnlyAnchor ? activeRuntimeContextBudget.estimatedPromptTokens + draftTokens
        : useSelectedWindow ? activeRuntimeContextBudget?.estimatedPromptTokens : undefined
    const result = estimate(additional, {
      providerUsageAnchorTokens: tokens,
      providerUsageAnchorMode: providerUsageAnchorMode ?? (draftOnlyAnchor || Boolean(useSelectedWindow && activeRuntimeContextBudget) ? 'floor' : undefined),
      providerUsageAnchorSource: anchor?.countSource === 'provider_usage' && (suffix?.estimatedProviderPromptTokens ?? 0) + draftTokens > 0
        ? 'provider_usage_with_estimated_delta'
        : providerUsageAnchorSource ?? (draftOnlyAnchor ? 'request_estimate' : undefined),
    })
    return {
      ...result,
      breakdown: buildChatContextBreakdown(result, {
        requestMessages,
        aggregateMessages: anchor?.mode === 'measured_input_only',
        suffix,
        draftTokens: tokens === undefined ? 0 : draftTokens,
      }),
      // Keep the last dispatch evidence intact when only the next-turn denominator changed.
      ...(useSelectedWindow && activeRuntimeContextBudget ? { runtimeContextBudget: activeRuntimeContextBudget } : {}),
    }
  }
}
