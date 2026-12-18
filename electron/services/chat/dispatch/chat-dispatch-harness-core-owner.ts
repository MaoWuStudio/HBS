// SPDX-License-Identifier: MPL-2.0
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import {
  resolveHarnessCoreMigrationScope,
  type ExecutionRoute,
  type HarnessCoreMigrationScope,
} from '@shared/providers/executionRoute'
import type { ProviderVisionCapability } from '@shared/providers/providerVisionCapability'
import type { RuntimePromptImageMediaType } from '@shared/runtime/context/runtimePromptImage'
import type { ChatMessage } from '../../ai/types'
import {
  isHarnessCoreHostToolDispatchEligible,
  isHarnessCoreModelOnlyDispatchEligible,
} from '../../harness/chat/provider-manager-harness-model-adapter'
import type { DispatchChatParams } from './chat-dispatch-support'
import type { HarnessSessionTranscriptOwner } from '../history/chat-session-transcript-owner-admission'

export type ChatDispatchContextOwner = 'harness_core' | 'legacy'

/** The route-level migration scope is authoritative before transcript mutation. */
export function resolveChatDispatchHarnessCoreMigrationScope(input: Readonly<{
  executionRoute: ExecutionRoute
  providerName?: string
}>): HarnessCoreMigrationScope {
  return resolveHarnessCoreMigrationScope(input.executionRoute)
}

export function admitChatDispatchContextOwner(input: Readonly<{
  params: Pick<DispatchChatParams, 'continuation' | 'userMessageId' | 'model'>
  observedTranscriptOwner: HarnessSessionTranscriptOwner
  executionRoute: ExecutionRoute
  providerHistoryOwnership: 'host_full' | 'provider_thread'
  providerName?: string
  hasRawHarnessModel: boolean
  hasRawHarnessCoreToolModel: boolean
  providerVisionCapability?: ProviderVisionCapability
  providerImageMediaTypes?: readonly RuntimePromptImageMediaType[]
  providerImageTokenUpperBound?: number
  messages: readonly ChatMessage[]
  providerAllowedTools: readonly string[]
  capabilityEntries: readonly unknown[]
  mcpServerAssets?: readonly unknown[]
  hasPersistedContextReplacement: boolean
  structuredToolsRequestIntent: Readonly<{ required: boolean }>
  hostDirectToolPromptProjection?: Readonly<{
    toolNames: readonly string[]
    guidance?: string
  }>
  runtimeTaskNotificationPrompt?: string
  contextWindowCapability: Pick<ContextWindowCapability, 'status' | 'identity'>
  hasIssuedHarnessCoreToolBinding?: boolean
}>): ChatDispatchContextOwner {
  if (resolveChatDispatchHarnessCoreMigrationScope(input) === 'legacy_compatibility') {
    return 'legacy'
  }
  const transcriptHistoryProvenance = input.observedTranscriptOwner === 'core_v1'
    ? 'observed_core_v1' as const
    : 'host_history' as const
  if (input.hasIssuedHarnessCoreToolBinding) {
    if (!input.hasRawHarnessCoreToolModel) return 'legacy'
    const capabilityNames = input.capabilityEntries.map((entry) => (
      entry
      && typeof entry === 'object'
      && !Array.isArray(entry)
      && typeof (entry as Record<string, unknown>).name === 'string'
        ? (entry as Record<string, string>).name
        : ''
    ))
    return isHarnessCoreHostToolDispatchEligible({
      executionRouteKind: input.executionRoute.kind,
      providerHistoryOwnership: input.providerHistoryOwnership,
      transcriptHistoryProvenance,
      hasRawHarnessModel: input.hasRawHarnessModel,
      providerName: input.providerName,
      providerModelId: input.params.model ?? input.executionRoute.modelId ?? input.contextWindowCapability.identity?.model,
      ...(input.providerVisionCapability === undefined
        ? {} : { providerVisionCapability: input.providerVisionCapability }),
      ...(input.providerImageMediaTypes === undefined
        ? {} : { providerImageMediaTypes: input.providerImageMediaTypes }),
      ...(input.providerImageTokenUpperBound === undefined
        ? {} : { providerImageTokenUpperBound: input.providerImageTokenUpperBound }),
      messages: input.messages,
      allowedTools: input.providerAllowedTools,
      capabilityNames,
      mcpServerAssetCount: input.mcpServerAssets?.length ?? 0,
      continuation: Boolean(input.params.continuation),
      hasCanonicalUserTurnIdentity: Boolean(input.params.userMessageId?.trim()),
      hasPersistedContextReplacement: input.hasPersistedContextReplacement,
      hasLegacyRuntimeTaskNotificationPrompt: Boolean(input.runtimeTaskNotificationPrompt),
      contextWindowStatus: input.contextWindowCapability.status,
      hasIssuedHostToolBinding: true,
    }) ? 'harness_core' : 'legacy'
  }
  return isHarnessCoreModelOnlyDispatchEligible({
    executionRouteKind: input.executionRoute.kind,
    providerHistoryOwnership: input.providerHistoryOwnership,
    transcriptHistoryProvenance,
    hasRawHarnessModel: input.hasRawHarnessModel,
    providerName: input.providerName,
    providerModelId: input.params.model ?? input.executionRoute.modelId ?? input.contextWindowCapability.identity?.model,
    ...(input.providerVisionCapability === undefined
      ? {} : { providerVisionCapability: input.providerVisionCapability }),
    ...(input.providerImageMediaTypes === undefined
      ? {} : { providerImageMediaTypes: input.providerImageMediaTypes }),
    ...(input.providerImageTokenUpperBound === undefined
      ? {} : { providerImageTokenUpperBound: input.providerImageTokenUpperBound }),
    messages: input.messages,
    allowedTools: input.providerAllowedTools,
    capabilityEntryCount: input.capabilityEntries.length,
    mcpServerAssetCount: input.mcpServerAssets?.length ?? 0,
    continuation: Boolean(input.params.continuation),
    hasCanonicalUserTurnIdentity: Boolean(input.params.userMessageId?.trim()),
    hasPersistedContextReplacement: input.hasPersistedContextReplacement,
    requiresStructuredTools: input.structuredToolsRequestIntent.required,
    hasDirectToolPromptProjection: Boolean(
      input.hostDirectToolPromptProjection?.toolNames.length
      || input.hostDirectToolPromptProjection?.guidance?.trim(),
    ),
    hasLegacyRuntimeTaskNotificationPrompt: Boolean(input.runtimeTaskNotificationPrompt),
    contextWindowStatus: input.contextWindowCapability.status,
  }) ? 'harness_core' : 'legacy'
}
