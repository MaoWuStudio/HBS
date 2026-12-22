// SPDX-License-Identifier: MPL-2.0
import { vi } from 'vitest'
import {
  UTF8_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
  createHarnessCore,
  createInMemoryHarnessStorage,
  createModelHarnessCompactor,
  type HarnessContextCheckpoint,
  type HarnessExternalContext,
  type HarnessHostedToolDescriptor,
  type HarnessInputTokenEstimator,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessSessionSnapshot,
} from '@hongbaoshu/harness-core'
import type { ChatChunk, DirectModelChatParams } from '../../../ai/types'
import { type HarnessCoreRuntimeBinding } from '../provider-manager-harness-model-adapter'
import type { BindDurableHbsHarnessCoreRuntime, DurableHbsHarnessCoreRuntimeBindingInput } from '../durable-hbs-harness-core-runtime'
import { projectHbsChatMessageToHarnessContent } from '../provider-manager-harness-message-codec'
import {
  createHarnessCoreAwareProviderStreamFactory,
  type HarnessCoreAnswerSampleObservation,
  type HarnessCoreContextCompactionTelemetryAttempt,
  type HarnessCoreAwareProviderStreamFactoryOptions,
} from '../provider-manager-harness-core-dispatch'

export const ROUTE = Object.freeze({
  kind: 'direct_model' as const,
  backendType: 'native_agent' as const,
  providerId: 'anthropic',
  modelId: 'claude-test',
  authOwner: 'host' as const,
})

export const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

export function params(
  overrides: Partial<DirectModelChatParams> = {},
): DirectModelChatParams {
  return {
    messages: [{ role: 'user', content: 'hello' }],
    sessionId: 'session-1',
    model: 'claude-test',
    hostExecutionRoute: ROUTE,
    hostContextWindowCapability: {
      status: 'known',
      tokens: 20_000,
      source: 'user_override',
    },
    allowedTools: [],
    capabilityEntries: [],
    mcpServerAssets: [],
    requiresStructuredTools: false,
    ...overrides,
  }
}

export async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of source) values.push(value)
  return values
}

export function chunks(values: readonly ChatChunk[]): AsyncGenerator<ChatChunk> {
  return (async function* () {
    for (const value of values) yield value
  })()
}

export function rawModel(
  events: readonly HarnessModelEvent[],
  requests: HarnessModelRequest[] = [],
  capabilities?: HarnessModel['capabilities'],
): HarnessModel {
  return Object.freeze({
    ...(capabilities === undefined ? {} : { capabilities }),
    async *stream(request: HarnessModelRequest) {
      requests.push(request)
      for (const event of events) yield event
    },
  })
}

export function contextCheckpoint(
  overrides: Partial<HarnessContextCheckpoint> = {},
): HarnessContextCheckpoint {
  return Object.freeze({
    id: 'checkpoint-1',
    createdAt: 2,
    sourceMessageCount: 1,
    sourceMessageIds: Object.freeze(['historical-user-1']),
    summary: Object.freeze([{ type: 'text' as const, text: 'retained summary' }]),
    estimatedTokensBefore: 500,
    estimatedTokensAfter: 120,
    ...overrides,
  })
}

export function completedSession(
  checkpoints: readonly HarnessContextCheckpoint[] = Object.freeze([]),
): HarnessSessionSnapshot {
  return Object.freeze({
    schemaVersion: 1,
    id: 'session-1',
    revision: 3,
    createdAt: 1,
    updatedAt: 4,
    messages: Object.freeze([]),
    turns: Object.freeze([{
      id: 'turn-1',
      status: 'completed' as const,
      startedAt: 2,
      completedAt: 4,
      inputMessageId: 'user-1',
      assistantMessageId: 'assistant-1',
      outputMessageIds: Object.freeze(['assistant-1']),
    }]),
    contextCheckpoints: Object.freeze([...checkpoints]),
  })
}

export async function bindRuntime(
  input: Readonly<DurableHbsHarnessCoreRuntimeBindingInput>,
  maxAttempts = 1,
): Promise<HarnessCoreRuntimeBinding> {
  const runtime = createHarnessCore({
    model: input.answerModel,
    storage: createInMemoryHarnessStorage(),
    tools: [],
    compactor: createModelHarnessCompactor(input.summaryModel),
    inputTokenEstimator: input.inputTokenEstimator,
    planningInputTokenEstimator: input.planningInputTokenEstimator,
    config: { retry: { maxAttempts } },
  })
  return {
    runtime,
    turnInput: {
      sessionId: input.sessionId,
      turnId: input.turnId,
      inputMessageId: input.inputMessageId,
      assistantMessageId: input.assistantMessageId,
      message: projectHbsChatMessageToHarnessContent(input.currentUserMessage),
      context: input.externalContext,
      ...(input.hostedTools === undefined ? {} : { hostedTools: input.hostedTools }),
      ...(input.model === undefined ? {} : { modelId: input.model }),
      ...(input.systemPrompt === undefined ? {} : { systemPrompt: input.systemPrompt }),
      ...(input.systemPromptCachePrefixLength === undefined
        ? {} : { systemPromptCachePrefixLength: input.systemPromptCachePrefixLength }),
      ...(input.inputCapacityTokens === undefined
        ? {} : { inputCapacityTokens: input.inputCapacityTokens }),
      ...(input.autoCompactTriggerTokens === undefined
        ? {} : { autoCompactTriggerTokens: input.autoCompactTriggerTokens }),
      ...(input.initialInputTokenEstimate === undefined
        ? {} : { initialInputTokenEstimate: input.initialInputTokenEstimate }),
      ...(input.automaticTokenCompaction === undefined
        ? {} : { automaticTokenCompaction: input.automaticTokenCompaction }),
      ...(input.maxOutputTokens === undefined
        ? {} : { maxOutputTokens: input.maxOutputTokens }),
      ...(input.speedTier === undefined ? {} : { speedTier: input.speedTier }),
      ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    },
  }
}

export function durableTurn(
  overrides: Partial<NonNullable<
    Parameters<typeof createHarnessCoreAwareProviderStreamFactory>[0]['durableTurn']
  >> = {},
) {
  return {
    bindRuntime,
    turnId: 'turn-1',
    inputMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
    runtimeAuthorityGeneration: 1,
    ...overrides,
  }
}

export function factory(input: Readonly<{
  createParams?: () => DirectModelChatParams
  model?: HarnessModel
  leaseError?: ChatChunk
  transcriptHistoryProvenance?: 'host_history' | 'observed_core_v1'
  hasRawHarnessModel?: boolean
  includeDurableTurn?: boolean
  bindRuntime?: BindDurableHbsHarnessCoreRuntime
  externalContext?: readonly HarnessExternalContext[]
  providerName?: string
  providerImageTokenUpperBound?: number
  planningInputTokenEstimator?: Readonly<HarnessInputTokenEstimator>
  hasLegacyRuntimeTaskNotificationPrompt?: boolean
  onFirstAnswerSampleAccepted?: () => unknown
  onFirstAnswerSampleCommitted?: () => unknown
  authorizeAnswerRequest?: (request: Readonly<HarnessModelRequest>) => void
  authorizeSummaryRequest?: HarnessCoreAwareProviderStreamFactoryOptions['authorizeSummaryRequest']
  observeModelRequest?: HarnessCoreAwareProviderStreamFactoryOptions['observeModelRequest']
  onRequestProgress?: HarnessCoreAwareProviderStreamFactoryOptions['onRequestProgress']
  hostedTools?: readonly HarnessHostedToolDescriptor[]
  onAnswerSamplePrepared?: (observation: HarnessCoreAnswerSampleObservation) => void
  onAnswerSampleObserved?: HarnessCoreAwareProviderStreamFactoryOptions['onAnswerSampleObserved']
  onContextCompacted?: (checkpoint: HarnessContextCheckpoint) => void | Promise<void>
  startContextCompactionTelemetry?: () => HarnessCoreContextCompactionTelemetryAttempt
}> = {}) {
  const release = vi.fn()
  const acquire = vi.fn(() => ({
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.leaseError === undefined ? {} : { error: input.leaseError }),
    ownerIdentity: 'owner-1',
    toolCallReferenceProtocol: 'anthropic-messages' as const,
    release,
  }))
  const bind = input.bindRuntime ?? bindRuntime
  const result = createHarnessCoreAwareProviderStreamFactory({
    providerManager: {
      acquireHarnessCoreSessionModelLease: acquire,
    },
    createParams: input.createParams ?? (() => params()),
    providerHistoryOwnership: 'host_full',
    transcriptHistoryProvenance: input.transcriptHistoryProvenance ?? 'host_history',
    providerName: input.providerName ?? 'anthropic-messages',
    hasRawHarnessModel: input.hasRawHarnessModel ?? true,
    planningInputTokenEstimator: input.planningInputTokenEstimator
      ?? UTF8_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
    continuation: false,
    hasDirectToolPromptProjection: false,
    externalContext: input.externalContext ?? Object.freeze([]),
    ...(input.providerImageTokenUpperBound === undefined
      ? {} : { providerImageTokenUpperBound: input.providerImageTokenUpperBound }),
    ...(input.hasLegacyRuntimeTaskNotificationPrompt === undefined
      ? {}
      : {
          hasLegacyRuntimeTaskNotificationPrompt:
            input.hasLegacyRuntimeTaskNotificationPrompt,
        }),
    ...(input.onFirstAnswerSampleAccepted === undefined
      ? {} : { onFirstAnswerSampleAccepted: input.onFirstAnswerSampleAccepted }),
    ...(input.onFirstAnswerSampleCommitted === undefined
      ? {} : { onFirstAnswerSampleCommitted: input.onFirstAnswerSampleCommitted }),
    ...(input.authorizeAnswerRequest === undefined ? {} : { authorizeAnswerRequest: input.authorizeAnswerRequest }),
    ...(input.authorizeSummaryRequest === undefined ? {} : { authorizeSummaryRequest: input.authorizeSummaryRequest }),
    ...(input.observeModelRequest === undefined ? {} : { observeModelRequest: input.observeModelRequest }),
    onRequestProgress: input.onRequestProgress,
    ...(input.onAnswerSamplePrepared === undefined
      ? {} : { onAnswerSamplePrepared: input.onAnswerSamplePrepared }),
    ...(input.onAnswerSampleObserved === undefined
      ? {} : { onAnswerSampleObserved: input.onAnswerSampleObserved }),
    ...(input.onContextCompacted === undefined
      ? {} : { onContextCompacted: input.onContextCompacted }),
    ...(input.startContextCompactionTelemetry === undefined
      ? {} : { startContextCompactionTelemetry: input.startContextCompactionTelemetry }),
    hasPersistedContextReplacement: false,
    ...(input.includeDurableTurn === false
      ? {}
      : {
          durableTurn: durableTurn({
            ...(input.hostedTools === undefined ? {} : { hostedTools: input.hostedTools }),
            bindRuntime: bind,
          }),
        }),
  })
  return { result, acquire, release }
}
