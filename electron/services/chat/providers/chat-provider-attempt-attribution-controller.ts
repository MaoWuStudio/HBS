// SPDX-License-Identifier: MPL-2.0
import type { ContextWindowCapability } from '@shared/providers/modelCapabilities'
import type { ProviderMessageMetadata, ProviderUsageMetadata } from '@shared/providers/messageMetadata'
import type { RuntimePromptMessage } from '@shared/runtime/context/runtimePromptTokenEstimate'
import type { ChatMessage } from '../../ai/types'
import type { ProviderRequestManifest } from '../../providers/protocol/provider-request-manifest'
import type { ProviderRequestManifestObserver } from '../../providers/protocol/provider-request-manifest-observer'
import type { HarnessContextCheckpoint } from '@hongbaoshu/harness-core'
import type { DispatchChatParams } from '../dispatch/chat-dispatch-support'
import type { resolveChatDispatchContextBudget } from '../dispatch/chat-dispatch-context-budget'
import {
  buildChatDispatchProviderPayloadManifest,
  observeChatDispatchProviderWirePayloadSignature,
  type ChatDispatchProviderPayloadFirstDiff,
} from '../dispatch/chat-dispatch-provider-payload-signature'
import {
  buildChatProviderManifestAttemptMetadata,
  buildInitialChatProviderAttemptMetadata,
  createProviderAttemptMetadataBuffer,
  type ProviderManifestMetadataInput,
} from './chat-provider-attempt-metadata-buffer'

type InitialAttemptMetadataInput = Parameters<
  typeof buildInitialChatProviderAttemptMetadata
>[0]

type ProviderWireCacheHashes = Pick<ProviderRequestManifest, 'promptCacheKeyHash' | 'wireOptionsHash'>
type ReadWebSocketSample = Parameters<ProviderRequestManifestObserver>[1]

export type ChatProviderAttemptAttribution = Pick<
  InitialAttemptMetadataInput,
  | 'runtimeMessages'
  | 'retainedMessageCount'
  | 'compacted'
  | 'providerVisibleContextEstimate'
  | 'runtimeContextBudget'
>

export function createChatProviderAttemptAttributionController(input: Readonly<{
  params: DispatchChatParams
  sourceMessageCount: number
  providerHistoryOwnership: InitialAttemptMetadataInput['providerHistoryOwnership']
  contextWindowCapability: ContextWindowCapability
  providerOptions: NonNullable<Parameters<
    typeof observeChatDispatchProviderWirePayloadSignature
  >[0]['providerOptions']>
  initialAttempt: ChatProviderAttemptAttribution
  emit: (metadata: ProviderMessageMetadata) => void
}>) {
  let currentAttempt = input.initialAttempt
  let usageGeneration: number | undefined
  let coreAnswerAttemptPrepared = false
  let wireSample: ReturnType<typeof observeChatDispatchProviderWirePayloadSignature> | undefined
  let providerWireCacheHashes: ProviderWireCacheHashes | undefined
  let readWebSocketSample: ReadWebSocketSample
  const initialMetadata = (attempt: ChatProviderAttemptAttribution) => (
    buildInitialChatProviderAttemptMetadata({
      params: input.params,
      sourceMessageCount: input.sourceMessageCount,
      providerHistoryOwnership: input.providerHistoryOwnership,
      providerPayloadManifest: buildChatDispatchProviderPayloadManifest({
        messages: attempt.runtimeMessages,
      }),
      ...attempt,
    })
  )
  const buffer = createProviderAttemptMetadataBuffer<
    ProviderManifestMetadataInput & { readWebSocket?: ReadWebSocketSample },
    Readonly<{
      sample: ReturnType<typeof observeChatDispatchProviderWirePayloadSignature>
      wireCacheHashes: ProviderWireCacheHashes
      readWebSocket?: ReadWebSocketSample
    }>
  >({
    initialMetadata: initialMetadata(currentAttempt),
    materializeManifest: (manifestInput) => ({
      observation: {
        readWebSocket: manifestInput.readWebSocket,
        sample: observeChatDispatchProviderWirePayloadSignature({
          sessionId: input.params.sessionId,
          usageGeneration,
          routeIdentity: input.contextWindowCapability.identity,
          manifest: manifestInput.manifest,
          providerOptions: input.providerOptions,
        }),
        wireCacheHashes: {
          promptCacheKeyHash: manifestInput.manifest.promptCacheKeyHash,
          wireOptionsHash: manifestInput.manifest.wireOptionsHash,
        },
      },
      metadata: buildChatProviderManifestAttemptMetadata(
        manifestInput,
        input.providerHistoryOwnership,
      ),
    }),
    emit: input.emit,
  })

  return Object.freeze({
    beginCoreAnswerAttempt(attempt: ChatProviderAttemptAttribution, generation?: number): void {
      currentAttempt = attempt
      usageGeneration = generation
      coreAnswerAttemptPrepared = true
      wireSample = undefined
      providerWireCacheHashes = undefined
      readWebSocketSample = undefined
      buffer.beginAttempt(initialMetadata(attempt))
    },
    replaceManifest(manifest: ProviderRequestManifest, readWebSocket?: ReadWebSocketSample): void {
      buffer.replaceManifest({
        manifest,
        readWebSocket,
        params: input.params,
        runtimeMessages: [...currentAttempt.runtimeMessages],
        retainedMessageCount: currentAttempt.retainedMessageCount,
        compacted: currentAttempt.compacted,
        providerVisibleContextEstimate: currentAttempt.providerVisibleContextEstimate,
        runtimeContextBudget: currentAttempt.runtimeContextBudget,
        contextWindowCapability: input.contextWindowCapability,
      })
    },
    flush(): void {
      const flushed = buffer.flush()
      if (flushed.manifestMaterialized) {
        wireSample = flushed.observation?.sample
        providerWireCacheHashes = flushed.observation?.wireCacheHashes
        readWebSocketSample = flushed.observation?.readWebSocket
      }
    },
    canFlushCoreAttempt(): boolean {
      return coreAnswerAttemptPrepared
    },
    providerPayloadFirstDiff(): ChatDispatchProviderPayloadFirstDiff | undefined {
      return wireSample?.firstDiff
    },
    providerWireCacheEvidence(usage?: ProviderUsageMetadata) {
      const websocket = readWebSocketSample?.()
      if (!providerWireCacheHashes) return undefined
      const request = usage?.requests?.find(item => item.requestSequence === usage.requestSequence)
      return {
        ...providerWireCacheHashes,
        ...wireSample?.compareUsage(request, usage?.liveContextTokens),
        ...(websocket ? { websocket } : {}),
      }
    },
  })
}

export function projectHarnessCoreAnswerAttribution(input: Readonly<{
  messages: readonly ChatMessage[]
  systemPrompt?: string
  checkpoint?: HarnessContextCheckpoint
  resolveDispatchContextBudget: (
    messages: readonly RuntimePromptMessage[],
    accountingMessages?: undefined,
    systemPrompt?: string,
  ) => Omit<ReturnType<typeof resolveChatDispatchContextBudget>, 'maxOutputTokens'> & {
    readonly maxOutputTokens: number | undefined
  }
}>) {
  const runtimeMessages = [...input.messages]
  const systemPrompt = input.systemPrompt ?? ''
  const dispatchContextBudget = input.resolveDispatchContextBudget(
    runtimeMessages,
    undefined,
    systemPrompt,
  )
  return Object.freeze({
    runtimeMessages,
    systemPrompt,
    dispatchContextBudget,
    attribution: Object.freeze({
      runtimeMessages,
      retainedMessageCount: runtimeMessages.length,
      compacted: Boolean(input.checkpoint),
      providerVisibleContextEstimate: dispatchContextBudget.contextEstimate,
      runtimeContextBudget: dispatchContextBudget.budget,
    } satisfies ChatProviderAttemptAttribution),
  })
}
