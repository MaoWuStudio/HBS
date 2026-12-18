// SPDX-License-Identifier: MPL-2.0
import type { DispatchChatParams } from './chat-dispatch-support'
import type { RuntimeContextBudgetMetadata } from '@shared/providers/messageMetadata'
import type { resolveModelAwareRuntimeContextBudget } from '@shared/runtime/context/runtimeContextBudget'
import { normalizeToolSurfaceEntryContext } from '@shared/tools/toolSurfaceScenarioActivation'

export function buildRuntimeContextBudgetMetadata(
  budget: ReturnType<typeof resolveModelAwareRuntimeContextBudget>,
  providerHistoryOwnership: 'host_full' | 'provider_thread',
  params: Pick<DispatchChatParams, 'reasoningConfig' | 'toolSurfaceContext'>,
): RuntimeContextBudgetMetadata {
  return {
    version: 1,
    source: 'chat_handler',
    contextWindowTokens: budget.contextWindowTokens,
    ...(budget.inputBudgetTokens === undefined ? {} : { inputBudgetTokens: budget.inputBudgetTokens, effectiveInputBudgetTokens: budget.effectiveInputBudgetTokens }),
    ...(budget.baseContextWindowTokens
      ? { baseContextWindowTokens: budget.baseContextWindowTokens }
      : {}),
    autoCompactTriggerTokens: budget.autoCompactTriggerTokens,
    autoCompactHistoryTriggerTokens: budget.autoCompactHistoryTriggerTokens,
    contextWindowStatus: budget.contextWindowStatus,
    contextWindowSource: budget.contextWindowSource,
    ...(budget.contextWindowIdentity ? { contextWindowIdentity: budget.contextWindowIdentity } : {}),
    availableHistoryBudgetTokens: budget.availableHistoryBudgetTokens,
    overheadTokens: budget.overheadTokens,
    estimatedHistoryTokens: budget.estimatedHistoryTokens,
    estimatedPromptTokens: budget.estimatedPromptTokens,
    systemPromptTokenEstimate: budget.systemPromptTokenEstimate,
    liveToolsSchemaTokenEstimate: budget.liveToolsSchemaTokenEstimate,
    providerHistoryOwnership,
    ...(params.reasoningConfig?.tier ? { reasoningTier: params.reasoningConfig.tier } : {}),
    toolSurfacePlanMode: normalizeToolSurfaceEntryContext(params.toolSurfaceContext).planMode === true,
  }
}
