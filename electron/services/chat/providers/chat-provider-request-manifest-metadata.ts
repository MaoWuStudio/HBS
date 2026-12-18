// SPDX-License-Identifier: MPL-2.0
import type {
  ProviderContextAccountingMetadata,
  ProviderDispatchRecordMetadata,
  ProviderMessageMetadata,
} from '@shared/providers/messageMetadata'
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import type { RuntimePromptMessage } from '@shared/runtime/context/runtimePromptTokenEstimate'
import type { estimateProviderVisibleContext } from '@shared/runtime/context/providerVisibleContextAccounting'
import type { resolveModelAwareRuntimeContextBudget } from '@shared/runtime/context/runtimeContextBudget'
import type { ProviderRequestManifest } from '../../providers/protocol/provider-request-manifest'
import {
  buildChatDispatchContextAccountingRequest,
  readProviderHistorySource,
  resolveProviderDispatchRecordSourceFromManifestProtocol,
  type DispatchChatParams,
} from '../dispatch/chat-dispatch-support'

export function buildProviderRequestManifestMetadata(input: {
  manifest: ProviderRequestManifest
  params: DispatchChatParams
  runtimeMessages: RuntimePromptMessage[]
  retainedMessageCount: number
  compacted: boolean
  providerVisibleContextEstimate: ReturnType<typeof estimateProviderVisibleContext>
  runtimeContextBudget: ReturnType<typeof resolveModelAwareRuntimeContextBudget>
  contextWindowCapability: ContextWindowCapability
}): ProviderMessageMetadata {
  const { manifest } = input
  const wireEstimate = manifest.promptTokenEstimate
  const providerHistorySource = readProviderHistorySource(input.params.providerHistorySource)
  const providerDispatchRecord: ProviderDispatchRecordMetadata = {
    source: resolveProviderDispatchRecordSourceFromManifestProtocol(manifest.protocol),
    stage: 'request',
    ...(providerHistorySource ? { providerHistorySource } : {}),
    ...(input.params.model ? { model: input.params.model } : {}),
    ...(input.params.apiProvider ? { provider: input.params.apiProvider } : {}),
    ...(input.params.backendType ? { backendType: input.params.backendType } : {}),
    ...(input.contextWindowCapability.identity
      ? { contextWindowIdentity: input.contextWindowCapability.identity }
      : {}),
    operation: manifest.operation,
    estimatedPromptTokens: wireEstimate.promptTokens,
    tokenCountSource: wireEstimate.source,
    systemPromptTokens: wireEstimate.systemTokens,
    toolsSchemaTokens: wireEstimate.toolsTokens,
    visibleMessageTokens: wireEstimate.messageTokens,
    contextWindowTokens: input.runtimeContextBudget.contextWindowTokens,
    historyMessageCount: manifest.messageCount,
    retainedMessageCount: manifest.messageCount,
    omittedMessageCount: 0,
    requestSerializedMessageChars: manifest.serializedMessageChars,
    requestToolCallCount: manifest.toolCallCount,
    ...(manifest.maxTokensSent === undefined ? {} : { maxTokensSent: manifest.maxTokensSent }),
    requestHostedItemCount: manifest.hostedItemCount,
    requestDeclaredHostedToolCount: manifest.declaredHostedToolCount,
    requestMessagesHash: manifest.messagesHash,
    requestSystemHash: manifest.systemHash,
    requestToolsHash: manifest.toolsHash,
    compacted: input.compacted,
  }
  const requestAccounting: ProviderContextAccountingMetadata = {
    ...buildChatDispatchContextAccountingRequest({
      params: input.params,
      runtimeMessages: input.runtimeMessages,
      retainedMessageCount: input.retainedMessageCount,
      compacted: input.compacted,
      providerVisibleContextEstimate: input.providerVisibleContextEstimate,
      runtimeContextBudget: input.runtimeContextBudget,
    }),
    estimatedPromptTokens: wireEstimate.promptTokens,
    tokenCountSource: wireEstimate.source,
    systemPromptTokens: wireEstimate.systemTokens,
    toolsSchemaTokens: wireEstimate.toolsTokens,
    visibleMessageTokens: wireEstimate.messageTokens,
    historyMessageCount: manifest.messageCount,
    retainedMessageCount: manifest.messageCount,
  }
  return { providerDispatchRecord, contextAccounting: requestAccounting }
}
