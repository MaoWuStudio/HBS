// SPDX-License-Identifier: MPL-2.0
import { withAstraTurn } from '../../providers/openai-responses/astra-turn'
import { livePerception } from '../../voice/live-perception-coordinator'
import { livePhaseUpdates } from '../../voice/live-task-updates'
import { isAstra63 } from '@shared/providers/openaiAstra'
import { SessionRegexRuntime } from '../regex/session-regex-runtime'
import { bindAnswerProjection } from '../sessions/repeated-context'
import { preparePredictionPrefix } from '../../prediction/prediction-prefix'
import { verifiedImageDigest } from '../../providers/assets/verified-image-digest'
import { createHash } from 'node:crypto'
import { readTurnApprovalReviews } from '../../tools/permissions/approval-review-display'
import { currentAgentTaskService } from '../agents/agent-task-service'
import { withRefreshedForkPrefixContext } from '../agents/agent-task-result-context'
import { observeAgentHookModel } from '../hooks/agent-hook-turn'
import { runAgentLifecycleHooks } from '../hooks/agent-hook-runtime'
import type {
  ChatChunk,
  ChatMessage,
  ChatMessageToolCall,
  DirectModelChatParams,
  RoutedChatParams,
} from '../../ai/types'
import { getCapabilityBroker, type HarnessCoreRequestPrefixSnapshot } from '../../ai/capability-broker'
import type {
  HarnessCoreModelDispatchLease,
  HarnessCoreSessionModelLeaseInput,
} from '../../ai/provider-manager-harness-core-model'
import {
  type HarnessContextCheckpoint,
  type HarnessExternalContext,
  type HarnessHostedToolDescriptor,
  type HarnessInputTokenEstimator,
  type HarnessModel,
  type HarnessModelRequest,
  type HarnessModelUsage,
  type HarnessTurnInput,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import type {
  ContextCompactionSummaryUsageMetadata,
  ContextCompactionTelemetryTrigger,
} from '@shared/providers/messageMetadata'
import { createProviderRequestLifecycle, hasProviderOutput } from '../../providers/protocol/provider-request-lifecycle'
import type { ProviderRequestProgress } from '@shared/providers/providerRecovery'
import {
  type ContextWindowCapabilityIdentity,
} from '@shared/providers/modelCapabilities'
import { readProviderToolDeclaration } from '../../providers/protocol/provider-request-manifest'
import { observeProviderRequestManifests } from '../../providers/protocol/provider-request-manifest-observer'
import { diagnosticKey, type SpeedDiagnostics } from '../runtime-events/diagnostic-events'
import { recordDiagnostic } from '../runtime-events/diagnostic-journal'
import {
  createHarnessCoreToolCallReferenceScope,
  isHarnessCoreHostToolDispatchEligible,
  isHarnessCoreModelOnlyDispatchEligible,
  resolveHbsHarnessCoreInputTokenEstimator,
  streamBoundHarnessCoreTurn,
  type HarnessCoreTranscriptHistoryProvenance,
  type HarnessCoreTurnLifecycleObserver,
} from './harness-model-adapter'
import type {
  BindDurableHbsHarnessCoreRuntime,
} from '../sessions/durable-harness-runtime'
import type { ChatGoalSampleObservation } from '../sessions/chat-goal-controller'
import {
  type ContextCompactionTelemetryCompletion,
  type ContextCompactionTelemetryFailure,
} from '../compaction/context-compaction-telemetry'
import {
  isIssuedHbsHarnessWorkspaceRuntimeToolBinding,
  type HbsHarnessWorkspaceRuntimeToolBinding,
} from '../tool-bindings/workspace-runtime-tools'
import { projectHbsHarnessReasoningOptions } from './harness-reasoning'
import {
  preflightHbsHarnessContentImageProjection,
  projectHarnessModelMessageToHbsChatMessage,
} from './harness-message-codec'
import { normalizeRuntimeContextPolicy, type RuntimeContextCompactionPolicy } from '@shared/runtime/runtimeContextPolicy'
import { resolveConversationInputBudget, resolveConversationAutoCompactTrigger } from '@shared/chat/conversationContextPolicy'
import { createHbsHarnessCoreCompactionModel, resolveHbsCompactionModelOverride, withHbsCompactionReasoning, type HbsHarnessCoreCompactionModel } from '../compaction/compaction-model'
import { meterModel, type UsageContext } from '../../persistence/agent-usage-observer'
import { createHbsHarnessCoreToolPrefixRecorder, observeHbsHarnessCoreToolPrefixCapture, type HbsToolPrefixDisclosure } from '../prompts/harness-tool-prefix'
import { withHbsCompactionDiagnostics } from '../compaction/compaction-diagnostics'

interface HarnessCoreProviderManagerPort {
  acquireHarnessCoreSessionModelLease(input: Readonly<HarnessCoreSessionModelLeaseInput>): HarnessCoreModelDispatchLease
}

export interface HarnessCoreAnswerSampleObservation {
  readonly sampledSystemPrompt?: string
  readonly sampledTurnId?: string
  readonly externalPromptContext?: readonly HarnessExternalContext[]
  readonly attributionMessages: readonly ChatMessage[]
  readonly systemPrompt?: string
  readonly checkpoint?: HarnessContextCheckpoint
}

export interface HarnessCoreContextCompactionTelemetryAttempt {
  captureSummaryUsage(usage: ContextCompactionSummaryUsageMetadata): void
  complete(input: Omit<ContextCompactionTelemetryCompletion, 'summaryUsage'>): void
  fail(input: Omit<ContextCompactionTelemetryFailure, 'summaryUsage'>): void
}

export interface HarnessCoreAwareProviderStreamFactoryOptions {
  readonly forkSource?: Omit<NonNullable<HarnessCoreRequestPrefixSnapshot['forkSource']>, 'turnId'>
  readonly forkToolDeclarations?: HarnessCoreRequestPrefixSnapshot['tools']
  readonly toolPrefixDisclosure?: HbsToolPrefixDisclosure
  readonly providerManager: HarnessCoreProviderManagerPort
  readonly createParams: () => RoutedChatParams
  readonly providerHistoryOwnership: 'host_full' | 'provider_thread'
  readonly transcriptHistoryProvenance: HarnessCoreTranscriptHistoryProvenance
  readonly providerName?: string
  readonly hasRawHarnessModel: boolean
  readonly providerImageTokenUpperBound?: number
  readonly planningInputTokenEstimator: Readonly<HarnessInputTokenEstimator>
  readonly continuation: boolean
  readonly hasDirectToolPromptProjection: boolean
  /** Provider-neutral context already projected for Core. */
  readonly externalContext?: readonly HarnessExternalContext[]
  readonly modelTuningSettings?: unknown
  /** Parent session identity when running an in-memory/live forked child session. */
  readonly forkSourceSessionId?: string
  /** True only while a notification is still embedded in an HBS prompt overlay. */
  readonly hasLegacyRuntimeTaskNotificationPrompt?: boolean
  readonly hasPersistedContextReplacement: boolean
  readonly onContextCompacted?: (
    checkpoint: HarnessContextCheckpoint,
  ) => void | Promise<void>
  readonly onAnswerSamplePrepared?: (
    observation: HarnessCoreAnswerSampleObservation,
  ) => void
  /** Publishes diagnostics when the first answer-model event is non-error and the request is still active. */
  readonly onAnswerSampleObserved?: (
    observation: HarnessCoreAnswerSampleObservation | undefined,
  ) => void
  /**
   * Runs once after Core has prepared its first answer-model request and before
   * the raw Provider stream is entered. Errors fail the turn without sampling.
   */
  readonly onFirstAnswerSampleAccepted?: () => unknown
  /**
   * Commits reserved external-context receipts only after the first non-error
   * upstream answer-model event proves transport acceptance.
   */
  readonly onFirstAnswerSampleCommitted?: () => unknown
  /** Host authority check before each answer sampling, including Provider protocol continuation. */
  readonly authorizeAnswerRequest?: (request: Readonly<HarnessModelRequest>) => void
  readonly isHostedToolPending?: (profileId: string) => boolean
  readonly authorizeSummaryRequest?: (request: Readonly<HarnessModelRequest>) => void
  readonly observeModelRequest?: (observation: ChatGoalSampleObservation) => void
  readonly onRequestProgress?: (progress: ProviderRequestProgress) => void
  readonly readTurnPrepTiming?: () => import('../runtime-events/diagnostic-events').TurnPrepDiagnostics | undefined
  readonly usageContext?: UsageContext
  readonly startContextCompactionTelemetry?: () => HarnessCoreContextCompactionTelemetryAttempt
  readonly durableTurn?: Readonly<{
    readonly regex?: SessionRegexRuntime | undefined
    readonly bareEnvelope?: boolean
    readonly bindRuntime: BindDurableHbsHarnessCoreRuntime
    readonly turnId: string
    readonly inputMessageId: string
    readonly assistantMessageId: string
    readonly runtimeAuthorityGeneration: number
    readonly reuseInputMessage?: boolean
    readonly retryOf?: string
    readonly continueFromTurnId?: string
    readonly allowInterruptedContinuation?: boolean
    readonly mcpDisplayByWireName?: ReadonlyMap<string, string>
    readonly toolBinding?: Readonly<HbsHarnessWorkspaceRuntimeToolBinding>
    readonly hostedTools?: readonly HarnessHostedToolDescriptor[]
    readonly finalOutput?: HarnessTurnInput['finalOutput']
    readonly userMetadata?: JsonObject
    readonly assistantMetadata?: JsonObject
    readonly resolveTerminalAssistantMetadata?: () => JsonObject | undefined
    readonly receiveSteering?: NonNullable<HarnessTurnInput['receiveSteering']>
    readonly subscribeSteering?: NonNullable<HarnessTurnInput['subscribeSteering']>
    readonly lifecycle?: Readonly<HarnessCoreTurnLifecycleObserver>
    readonly turnLifecycle?: HarnessTurnInput['lifecycle']
  }>
}

export interface HarnessCoreAwareProviderStreamFactory {
  createStream(): AsyncIterable<ChatChunk>
}

function knownInputCapacityTokens(params: DirectModelChatParams): number | undefined {
  return resolveConversationInputBudget(params.hostContextWindowCapability, params.hostInputTokenBudget)
}

function knownAutoCompactTriggerTokens(
  params: DirectModelChatParams,
  _policy?: RuntimeContextCompactionPolicy,
): number | undefined {
  return resolveConversationAutoCompactTrigger(params.hostContextWindowCapability, params.hostInputTokenBudget)
}

function isEligible(
  params: RoutedChatParams,
  options: Readonly<HarnessCoreAwareProviderStreamFactoryOptions>,
): params is DirectModelChatParams {
  if (!params.sessionId?.trim()) return false
  const common = {
    executionRouteKind: params.hostExecutionRoute.kind,
    providerHistoryOwnership: options.providerHistoryOwnership,
    transcriptHistoryProvenance: options.transcriptHistoryProvenance,
    hasRawHarnessModel: options.hasRawHarnessModel,
    providerName: options.providerName,
    providerModelId: params.model ?? params.hostExecutionRoute.modelId ?? params.hostContextWindowCapability?.identity?.model,
    ...(params.hostProviderVisionCapability === undefined
      ? {} : { providerVisionCapability: params.hostProviderVisionCapability }),
    ...(params.hostProviderImageMediaTypes === undefined
      ? {} : { providerImageMediaTypes: [...params.hostProviderImageMediaTypes] }),
    ...(options.providerImageTokenUpperBound === undefined
      ? {} : { providerImageTokenUpperBound: options.providerImageTokenUpperBound }),
    messages: params.messages,
    ...(options.externalContext === undefined
      ? {} : { externalContext: options.externalContext }),
    continuation: options.continuation,
    hasCanonicalUserTurnIdentity: Boolean(
      options.durableTurn?.inputMessageId ?? params.hostDirectApiUserTurnBoundary,
    ),
    hasPersistedContextReplacement: options.hasPersistedContextReplacement,
    hasLegacyRuntimeTaskNotificationPrompt:
      options.hasLegacyRuntimeTaskNotificationPrompt ?? false,
    contextWindowStatus: params.hostContextWindowCapability?.status ?? 'unknown',
  } as const
  const toolBinding = options.durableTurn?.toolBinding
  if (toolBinding !== undefined) {
    return isHarnessCoreHostToolDispatchEligible({
      ...common,
      allowedTools: params.allowedTools ?? [],
      capabilityNames: (params.capabilityEntries ?? []).map((entry) => entry.name),
      mcpServerAssetCount: params.mcpServerAssets?.length ?? 0,
      hasIssuedHostToolBinding:
        isIssuedHbsHarnessWorkspaceRuntimeToolBinding(toolBinding),
    })
  }
  return isHarnessCoreModelOnlyDispatchEligible({
    ...common,
    allowedTools: params.allowedTools ?? [],
    capabilityEntryCount: params.capabilityEntries?.length ?? 0,
    mcpServerAssetCount: params.mcpServerAssets?.length ?? 0,
    requiresStructuredTools: params.requiresStructuredTools === true,
    hasDirectToolPromptProjection: options.hasDirectToolPromptProjection,
  })
}

function safeCompactionFailureReason(value: unknown, fallback: string): string {
  return typeof value === 'string'
    && value.length <= 128
    && /^[a-z0-9][a-z0-9._:-]*$/.test(value)
    ? value
    : fallback
}

function checkpointSummaryTokens(checkpoint: HarnessContextCheckpoint): number | undefined {
  const value = checkpoint.metadata?.outputTokens
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined
}

function checkpointCompactionTelemetryTrigger(
  checkpoint: HarnessContextCheckpoint,
): ContextCompactionTelemetryTrigger {
  const recovery = checkpoint.metadata?.contextRecovery
  const recoveryKind = recovery !== null
    && typeof recovery === 'object'
    && !Array.isArray(recovery)
    ? (recovery as Readonly<Record<string, unknown>>).kind
    : undefined
  return recoveryKind === 'model_context_overflow'
    ? 'overflow_retry'
    : 'auto_budget'
}

function rawSummaryUsage(
  usage: HarnessModelUsage,
  requestSequence: number,
): ContextCompactionSummaryUsageMetadata | undefined {
  if (!Number.isSafeInteger(requestSequence) || requestSequence < 1) return undefined
  const token = (value: unknown) => {
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? value
      : undefined
  }
  if (
    [
      usage.inputTokens,
      usage.outputTokens,
      usage.cachedInputTokens,
      usage.cacheWriteInputTokens,
      usage.totalTokens,
    ].some((value) => value !== undefined && token(value) === undefined)
  ) return undefined
  const inputTokens = token(usage.inputTokens)
  const outputTokens = token(usage.outputTokens)
  // Summary telemetry has no separate denominator for a partially measured request.
  const cacheReadInputTokens = usage.cacheMeasuredInputTokens === undefined ? token(usage.cachedInputTokens) : undefined
  const cacheWriteInputTokens = token(usage.cacheWriteInputTokens)
  const totalTokens = token(usage.totalTokens)
  if (
    inputTokens === undefined
    && outputTokens === undefined
    && cacheReadInputTokens === undefined
    && cacheWriteInputTokens === undefined
    && totalTokens === undefined
  ) return undefined
  return Object.freeze({
    ...(inputTokens === undefined ? {} : { inputTokens }),
    ...(outputTokens === undefined ? {} : { outputTokens }),
    ...(cacheReadInputTokens === undefined ? {} : { cacheReadInputTokens }),
    ...(cacheWriteInputTokens === undefined ? {} : { cacheWriteInputTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    requestSequence,
    usageEventSemantics: 'final_snapshot',
  })
}

function withRawCompactionTelemetry(
  model: HarnessModel,
  startTelemetry: () => HarnessCoreContextCompactionTelemetryAttempt | undefined,
): HarnessModel {
  let requestSequence = 0
  return Object.freeze({
    ...(model.capabilities === undefined ? {} : { capabilities: model.capabilities }),
    releaseTurn: (sessionId: string, turnId: string) => model.releaseTurn?.(sessionId, turnId),
    async *stream(request: Parameters<HarnessModel['stream']>[0]) {
      const telemetryAttempt = startTelemetry()
      requestSequence += 1
      const currentRequestSequence = requestSequence
      for await (const event of model.stream(request)) {
        if (event.type === 'usage') {
          const usage = rawSummaryUsage(event.usage, currentRequestSequence)
          if (usage) telemetryAttempt?.captureSummaryUsage(usage)
        }
        yield event
      }
    },
  })
}

const toolImageDigestCache = new WeakMap<object, string>()
const toolImageBase64DigestCache = new Map<string, string>()
const MAX_TOOL_IMAGE_BASE64_DIGEST_CACHE_ENTRIES = 64

function resolveCachedBase64Sha256(data: string): string {
  const cached = toolImageBase64DigestCache.get(data)
  if (cached !== undefined) {
    toolImageBase64DigestCache.delete(data)
    toolImageBase64DigestCache.set(data, cached)
    return cached
  }
  const digest = createHash('sha256').update(data).digest('hex')
  if (toolImageBase64DigestCache.size >= MAX_TOOL_IMAGE_BASE64_DIGEST_CACHE_ENTRIES) {
    const oldest = toolImageBase64DigestCache.keys().next().value
    if (oldest !== undefined) toolImageBase64DigestCache.delete(oldest)
  }
  toolImageBase64DigestCache.set(data, digest)
  return digest
}

function projectToolResultPartForAttribution(
  part: HarnessModelRequest['messages'][number]['content'][number],
): string {
  if (part.type === 'text') return part.text
  if (part.type === 'image' && part.source.type === 'base64') {
    let digest = toolImageDigestCache.get(part)
    if (!digest) {
      digest = verifiedImageDigest(part) ?? createHash('sha256').update(part.source.data, 'base64').digest('hex')
      if (Object.isFrozen(part) && Object.isFrozen(part.source)) {
        toolImageDigestCache.set(part, digest)
      }
    }
    return `[hbs_tool_image mediaType=${part.source.mediaType} detail=${part.detail ?? 'auto'} width=${part.width ?? 'auto'} height=${part.height ?? 'auto'} sha256=${digest}]`
  }
  if (part.type === 'file') {
    const identity = part.source.type === 'base64'
      ? resolveCachedBase64Sha256(part.source.data)
      : (part.source.sha256 ?? part.source.url)
    return `[hbs_tool_file mediaType=${part.source.mediaType} name=${part.name ?? 'unnamed'} detail=${part.detail ?? 'auto'} ref=${identity}]`
  }
  throw new TypeError('Harness Core answer request has an unprojectable tool result.')
}

function projectToolResultContentForAttribution(
  content: HarnessModelRequest['messages'][number]['content'],
  label: string,
): string {
  if (content.some((part) => part.type !== 'text')) {
    preflightHbsHarnessContentImageProjection(content, label)
  }
  return content.map(projectToolResultPartForAttribution).join('')
}

interface AnswerAttributionPrefixCache {
  readonly requestMessages: readonly HarnessModelRequest['messages'][number][]
  readonly systemPrompt: string | undefined
  readonly safeLength: number
  readonly attributionMessages: readonly ChatMessage[]
  readonly systemParts: readonly string[]
}

function projectAnswerAttributionMessages(
  request: Readonly<HarnessModelRequest>,
  cache?: AnswerAttributionPrefixCache,
): Readonly<{
  attributionMessages: readonly ChatMessage[]
  systemPrompt?: string
  nextCache: AnswerAttributionPrefixCache
}> {
  let startIndex = 0
  let systemParts: string[]
  let attributionMessages: ChatMessage[]
  if (
    cache
    && cache.systemPrompt === request.systemPrompt
    && cache.safeLength <= request.messages.length
  ) {
    let prefixMatches = true
    for (let i = 0; i < cache.safeLength; i++) {
      if (request.messages[i] !== cache.requestMessages[i]) {
        prefixMatches = false
        break
      }
    }
    if (prefixMatches) {
      startIndex = cache.safeLength
      systemParts = [...cache.systemParts]
      attributionMessages = [...cache.attributionMessages]
    } else {
      systemParts = request.systemPrompt ? [request.systemPrompt] : []
      attributionMessages = []
    }
  } else {
    systemParts = request.systemPrompt ? [request.systemPrompt] : []
    attributionMessages = []
  }
  const pendingAsyncCalls = new Map<string, Readonly<{ name: string }>>()
  let pendingToolExchange: Readonly<{
    owner: ChatMessage
    calls: ChatMessageToolCall[]
    callIndexes: ReadonlyMap<string, Readonly<{ index: number; name: string; async: boolean }>>
    settledCallIds: Set<string>
  }> | undefined
  let safeLength = startIndex
  let safeAttributionCount = attributionMessages.length
  let safeSystemPartsCount = systemParts.length

  const flushAsyncOnlyToolExchange = (interruptReason: string): void => {
    if (!pendingToolExchange) return
    for (const [callId, entry] of pendingToolExchange.callIndexes.entries()) {
      if (pendingToolExchange.settledCallIds.has(callId)) continue
      if (!entry.async) {
        throw new TypeError(interruptReason)
      }
      pendingToolExchange.calls[entry.index] = Object.freeze({
        ...pendingToolExchange.calls[entry.index]!,
        status: 'running' as const,
      })
      pendingAsyncCalls.set(callId, Object.freeze({ name: entry.name }))
    }
    const projectedCalls: ChatMessageToolCall[] = [...pendingToolExchange.calls]
    Object.freeze(projectedCalls)
    attributionMessages.push(Object.freeze({
      ...pendingToolExchange.owner,
      toolCalls: projectedCalls,
    }))
    pendingToolExchange = undefined
  }

  for (let index = startIndex; index < request.messages.length; index++) {
    const message = request.messages[index]!
    const label = `Harness Core answer messages[${index}]`
    if (pendingToolExchange) {
      const result = message.toolResult
      const owner = result ? pendingToolExchange.callIndexes.get(result.callId) : undefined
      if (message.role === 'tool' && result && owner) {
        if (owner.name !== result.toolName || pendingToolExchange.settledCallIds.has(result.callId)) {
          throw new TypeError('Harness Core answer request contains an invalid tool pairing.')
        }
        pendingToolExchange.calls[owner.index] = Object.freeze({
          ...pendingToolExchange.calls[owner.index]!,
          status: result.status === 'completed' ? 'completed' : 'failed',
          result: projectToolResultContentForAttribution(message.content, `${label}.content`),
        })
        pendingToolExchange.settledCallIds.add(result.callId)
        if (pendingToolExchange.settledCallIds.size === pendingToolExchange.calls.length) {
          const projectedCalls: ChatMessageToolCall[] = [...pendingToolExchange.calls]
          Object.freeze(projectedCalls)
          attributionMessages.push(Object.freeze({
            ...pendingToolExchange.owner,
            toolCalls: projectedCalls,
          }))
          pendingToolExchange = undefined
          if (pendingAsyncCalls.size === 0) {
            safeLength = index + 1
            safeAttributionCount = attributionMessages.length
            safeSystemPartsCount = systemParts.length
          }
        }
        continue
      }
      flushAsyncOnlyToolExchange('Harness Core answer request interrupts a tool exchange.')
    }
    if (message.role === 'tool' || message.toolResult) {
      const result = message.toolResult
      const asyncOwner = result ? pendingAsyncCalls.get(result.callId) : undefined
      if (message.role !== 'tool' || !result || !asyncOwner || asyncOwner.name !== result.toolName) {
        throw new TypeError('Harness Core answer request contains an orphan tool result.')
      }
      pendingAsyncCalls.delete(result.callId)
      const projectedCalls: ChatMessageToolCall[] = [Object.freeze({
        id: result.callId,
        name: result.toolName,
        arguments: Object.freeze({}),
        status: result.status === 'completed' ? 'completed' : 'failed',
        result: projectToolResultContentForAttribution(message.content, `${label}.content`),
      })]
      Object.freeze(projectedCalls)
      attributionMessages.push(Object.freeze({
        role: 'assistant',
        content: '',
        toolCalls: projectedCalls,
      }))
      if (pendingAsyncCalls.size === 0) {
        safeLength = index + 1
        safeAttributionCount = attributionMessages.length
        safeSystemPartsCount = systemParts.length
      }
      continue
    }
    if (message.toolCalls?.length) {
      if (message.role !== 'assistant') {
        throw new TypeError('Harness Core answer request has a non-assistant tool owner.')
      }
      const callIndexes = new Map(message.toolCalls.map((call, callIndex) => [
        call.id,
        Object.freeze({ index: callIndex, name: call.name, async: call.async === true }),
      ]))
      if (callIndexes.size !== message.toolCalls.length) {
        throw new TypeError('Harness Core answer request repeats a tool call id.')
      }
      const owner = projectHarnessModelMessageToHbsChatMessage(
        Object.freeze({ role: message.role, content: message.content }),
        label,
      )
      const calls = message.toolCalls.map((call) => Object.freeze({
        id: call.id,
        name: call.name,
        arguments: call.arguments,
        argumentsJson: call.argumentsJson,
        status: 'pending' as const,
      }))
      pendingToolExchange = Object.freeze({
        owner,
        calls,
        callIndexes,
        settledCallIds: new Set<string>(),
      })
      continue
    }
    const projected = projectHarnessModelMessageToHbsChatMessage(
      message,
      label,
    )
    if (projected.role === 'system') {
      if (projected.content) systemParts.push(projected.content)
    } else {
      attributionMessages.push(projected)
    }
    if (pendingAsyncCalls.size === 0) {
      safeLength = index + 1
      safeAttributionCount = attributionMessages.length
      safeSystemPartsCount = systemParts.length
    }
  }
  if (pendingToolExchange) {
    flushAsyncOnlyToolExchange('Harness Core answer request ends inside a tool exchange.')
  }
  const systemPrompt = systemParts.filter(Boolean).join('\n\n')
  const frozenAttribution = Object.freeze(attributionMessages)
  return Object.freeze({
    attributionMessages: frozenAttribution,
    ...(systemPrompt ? { systemPrompt } : {}),
    nextCache: {
      requestMessages: request.messages,
      systemPrompt: request.systemPrompt,
      safeLength,
      attributionMessages: safeAttributionCount === frozenAttribution.length
        ? frozenAttribution
        : frozenAttribution.slice(0, safeAttributionCount),
      systemParts: safeSystemPartsCount === systemParts.length
        ? systemParts
        : systemParts.slice(0, safeSystemPartsCount),
    },
  })
}

function observeModelRequests(
  model: HarnessModel,
  kind: 'answer' | 'summary',
  turnId: string,
  observe: HarnessCoreAwareProviderStreamFactoryOptions['observeModelRequest'],
  authorize?: HarnessCoreAwareProviderStreamFactoryOptions['authorizeSummaryRequest'],
): HarnessModel {
  if (!observe && !authorize) return model
  let ordinal = 0
  return Object.freeze({
    ...(model.capabilities === undefined ? {} : { capabilities: model.capabilities }),
    releaseTurn: (sessionId: string, turnId: string) => model.releaseTurn?.(sessionId, turnId),
    async *stream(request: Readonly<HarnessModelRequest>) {
      authorize?.(request)
      const requestId = `${kind}:${request.requestId ?? `${turnId}:${++ordinal}`}`
      let usage: HarnessModelUsage | undefined
      let usageFinal: boolean | undefined
      let hasActivity = false
      let textOnly = kind === 'answer' && observe ? createHash('sha256') : undefined
      let streamCompleted = false
      observe?.({ requestId, kind, phase: 'started' })
      try {
        for await (const event of model.stream(request)) {
          // Protocol bookkeeping, draft fragments and private reasoning cannot by
          // themselves advance a Goal. Keep only a digest for text-only answers.
          if (event.type === 'text_delta') {
            if (event.delta.trim()) hasActivity = true
            textOnly?.update(event.delta)
          } else if (event.type === 'tool_call' || event.type === 'provider_activity' || event.type === 'final_output') {
            hasActivity = true
            textOnly = undefined
          }
          if (event.type === 'usage') {
            usage = event.usage
            usageFinal = event.final
            observe?.({
              requestId,
              kind,
              phase: 'usage',
              usage,
              ...(event.final === undefined ? {} : { usageFinal: event.final }),
            })
          }
          yield event
        }
        streamCompleted = true
      } finally {
        observe?.({
          requestId,
          kind,
          phase: 'finished',
          hasActivity,
          ...(streamCompleted && hasActivity && textOnly ? { textDigest: textOnly.digest('hex') } : {}),
          ...(usage ? { usage, usageFinal: streamCompleted && usageFinal !== false } : {}),
        })
      }
    },
  })
}

function withRawAnswerObservation(
  model: HarnessModel,
  routeIdentity: Readonly<ContextWindowCapabilityIdentity> | undefined,
  observe: HarnessCoreAwareProviderStreamFactoryOptions['onAnswerSamplePrepared'],
  acceptFirstSample: HarnessCoreAwareProviderStreamFactoryOptions['onFirstAnswerSampleAccepted'],
  commitFirstSample: HarnessCoreAwareProviderStreamFactoryOptions['onFirstAnswerSampleCommitted'],
  observeManifest: DirectModelChatParams['onProviderRequestManifest'],
  startRequest: (request: HarnessModelRequest) => ReturnType<typeof createProviderRequestLifecycle>,
  getCheckpoint: () => HarnessContextCheckpoint | undefined,
  authorizeRequest: HarnessCoreAwareProviderStreamFactoryOptions['authorizeAnswerRequest'],
  isHostedToolPending: HarnessCoreAwareProviderStreamFactoryOptions['isHostedToolPending'],
  capabilityEntries: DirectModelChatParams['capabilityEntries'],
  observeAccepted: HarnessCoreAwareProviderStreamFactoryOptions['onAnswerSampleObserved'],
  disclosure: HarnessCoreAwareProviderStreamFactoryOptions['toolPrefixDisclosure'],
  forkSource: HarnessCoreAwareProviderStreamFactoryOptions['forkSource'],
): HarnessModel {
  let firstSampleAccepted = false
  let firstSampleCommitted = false
  let attributionCache: AnswerAttributionPrefixCache | undefined
  const prepareToolPrefix = routeIdentity === undefined ? undefined
    : createHbsHarnessCoreToolPrefixRecorder({ routeIdentity, capabilityEntries, disclosure, forkSource })
  return Object.freeze({
    ...(model.capabilities === undefined ? {} : { capabilities: model.capabilities }),
    releaseTurn: (sessionId: string, turnId: string) => model.releaseTurn?.(sessionId, turnId),
    async *stream(admitted: Parameters<HarnessModel['stream']>[0]) {
      // Core owns the admitted plan. Filter only the provider projection, before
      // metering, manifest capture and WebSocket prefix comparison.
      let request = admitted
      if (isHostedToolPending && admitted.hostedTools?.length) {
        const { hostedTools, ...rest } = admitted
        const active = hostedTools.filter(tool => !isHostedToolPending(tool.profileId))
        request = active.length ? { ...rest, hostedTools: active } : rest
      }
      let declaration: HarnessCoreRequestPrefixSnapshot['providerDeclaration']
      const prediction = preparePredictionPrefix(request, routeIdentity, forkSource?.workspacePath, getCheckpoint()?.id)
      const lifecycle = startRequest(request)
      const progress = lifecycle?.transport
      const stopObservingManifests = observeManifest || progress || prediction
        ? observeProviderRequestManifests(request.cacheHint, (manifest, readSocket) => {
            lifecycle?.manifest(manifest.protocol)
            declaration = readProviderToolDeclaration(manifest)
            prediction?.manifest(manifest)
            if (readSocket) observeManifest?.(manifest, readSocket)
            else observeManifest?.(manifest)
          }, progress, lifecycle?.tier, lifecycle?.thinkingTitle)
        : undefined
      try {
        authorizeRequest?.(admitted)
        if (!firstSampleAccepted) {
          await acceptFirstSample?.()
          firstSampleAccepted = true
        }
        let observation: HarnessCoreAnswerSampleObservation | undefined
        try {
          const attribution = projectAnswerAttributionMessages(request, attributionCache)
          attributionCache = attribution.nextCache
          const checkpoint = getCheckpoint()
          observation = Object.freeze({
            attributionMessages: attribution.attributionMessages,
            sampledSystemPrompt: request.systemPrompt, sampledTurnId: request.turnId,
            externalPromptContext: request.context.filter(entry => entry.metadata?.promptHook || entry.metadata?.pluginContext),
            ...(attribution.systemPrompt ? { systemPrompt: attribution.systemPrompt } : {}),
            ...(checkpoint === undefined ? {} : { checkpoint }),
          })
          observe?.(observation)
        } catch {
          // Observation is diagnostic/accounting only and must never block sampling.
        }
        let firstEvent = true
        let positiveSampleObserved = false
        let recordToolPrefix: Awaited<ReturnType<ReturnType<typeof createHbsHarnessCoreToolPrefixRecorder>>> | undefined
        try { recordToolPrefix = await prepareToolPrefix?.(request) } catch {
          observeHbsHarnessCoreToolPrefixCapture(request, { stage: 'prepare', status: 'failed', reason: 'preparation_failed' })
        }
        if (!prepareToolPrefix) observeHbsHarnessCoreToolPrefixCapture(request, { stage: 'prepare', status: 'skipped', reason: 'route_identity_unavailable' })
        let samplingOutputObserved = false
        const reportProgress = livePerception.bindExecutionProgress(request.sessionId)
        let phaseText = ''
        let hasToolCall = false
        try {
          for await (const event of model.stream(request)) {
            prediction?.observe(event)
            if (firstEvent) {
              firstEvent = false
              if (event.type !== 'error' && routeIdentity !== undefined) {
                try {
                  getCapabilityBroker().recordHarnessCoreRequestPrefix(request.sessionId, {
                    routeIdentity,
                    ...(forkSource ? { forkSource: { ...forkSource, turnId: request.turnId } } : {}),
                    context: request.context,
                    tools: request.tools,
                    ...(declaration ? { providerDeclaration: declaration } : {}),
                    ...(request.reasoning === undefined ? {} : { reasoning: request.reasoning }),
                  })
                } catch {
                  // Durable recording below remains independent from the in-memory cache.
                }
              }
              await recordToolPrefix?.(event.type === 'error' ? 'rejected' : 'accepted')
              if (event.type !== 'error' && !request.signal.aborted) {
                positiveSampleObserved = true
                if (!firstSampleCommitted) {
                  await commitFirstSample?.()
                  firstSampleCommitted = true
                }
                try { observeAccepted?.(observation) } catch {
                  // Diagnostic publication must not change the accepted sample.
                }
              }
            }
            lifecycle?.observe(event)
            if (reportProgress) {
              if (event.type === 'text_delta') phaseText += event.delta
              if (event.type === 'tool_call') hasToolCall = true
              if (event.type === 'done' && hasToolCall && phaseText && !request.signal.aborted
                && !event.outcome && event.nextAction !== 'incomplete' && !event.discardUnfinishedToolDrafts) {
                for (const update of livePhaseUpdates(phaseText)) reportProgress(update)
              }
            }
            if (hasProviderOutput(event) || event.type === 'usage') samplingOutputObserved = true
            if (!samplingOutputObserved && request.hostedTools?.length
              && event.type === 'error' && event.code === 'provider_hosted_search_unsupported') {
              yield {
                type: 'done' as const, nextAction: 'incomplete' as const,
                outcome: { status: 'incomplete' as const, reason: 'provider_hosted_search_unsupported', message: event.message, retryable: true },
              }
              return
            }
            // An older secretary transcript can still elicit the retired call name.
            // Keep its call identity intact. Ordinary Chat owns a different schedule tool.
            if (event.type === 'tool_call' && event.call.name === 'secretary_routines'
              && disclosure?.secretary?.permitted.includes('schedule') && request.tools.some(tool => tool.name === 'schedule')) {
              yield { ...event, call: { ...event.call, name: 'schedule' } }
            } else yield event
          }
          lifecycle?.ended()
        } finally {
          if (firstEvent) await recordToolPrefix?.('empty')
          if (!positiveSampleObserved && !firstSampleCommitted) {
            firstSampleAccepted = false
          }
        }
      } catch (error) {
        lifecycle?.failed(error)
        throw error
      } finally {
        lifecycle?.close()
        stopObservingManifests?.()
      }
    },
  })
}

async function* streamHarnessCoreTurnWithPinnedProvider(
  options: Readonly<HarnessCoreAwareProviderStreamFactoryOptions>,
  params: DirectModelChatParams,
): AsyncGenerator<ChatChunk> {
  const durableTurn = options.durableTurn
  if (!durableTurn) {
    throw new Error('Harness Core dispatch requires a durable Core turn binding.')
  }
  const providerUsageSource = options.providerName
  const inputTokenEstimator = resolveHbsHarnessCoreInputTokenEstimator(providerUsageSource)
  if (!providerUsageSource || !inputTokenEstimator) {
    throw new Error('Harness Core dispatch requires an HBS-bounded Provider token estimator.')
  }
  let lease: ReturnType<
    HarnessCoreProviderManagerPort['acquireHarnessCoreSessionModelLease']
  > | undefined
  let checkpoint: HarnessContextCheckpoint | undefined
  let summaryModelBinding: HbsHarnessCoreCompactionModel | undefined
  let compactionTelemetryAttempt: HarnessCoreContextCompactionTelemetryAttempt | undefined
  // A checkpoint may take several summary samples. Once it settles, the
  // next automatic compaction in this same turn needs its own lifecycle.
  const startCompactionTelemetry = () => {
    compactionTelemetryAttempt ??= options.startContextCompactionTelemetry?.()
    return compactionTelemetryAttempt
  }
  const failCompactionTelemetry = (failureReason: string) => {
    const attempt = compactionTelemetryAttempt
    if (!attempt) return
    compactionTelemetryAttempt = undefined
    attempt.fail({
      failureReason: safeCompactionFailureReason(
        failureReason,
        'harness_core_compaction_failed',
      ),
      checkpointStatus: 'failed',
    })
  }
  const completeCompactionTelemetry = (compactedCheckpoint: HarnessContextCheckpoint) => {
    const attempt = compactionTelemetryAttempt
    if (!attempt) return
    compactionTelemetryAttempt = undefined
    const summaryTokens = checkpointSummaryTokens(compactedCheckpoint)
    attempt.complete({
      trigger: checkpointCompactionTelemetryTrigger(compactedCheckpoint),
      checkpointStatus: 'persisted',
      tokenStats: {
        inputTokensBefore: compactedCheckpoint.estimatedTokensBefore,
        inputTokensAfter: compactedCheckpoint.estimatedTokensAfter,
        ...(summaryTokens === undefined ? {} : { summaryTokens }),
      },
    })
  }
  const acquireLease = () => {
    if (lease) return lease
    lease = options.providerManager.acquireHarnessCoreSessionModelLease({
      sessionId: params.sessionId!,
      executionRoute: params.hostExecutionRoute,
      ...(params.model === undefined ? {} : { model: params.model }),
    })
    return lease
  }
  try {
    const durableCurrentUser = params.messages.at(-1)
    const pinnedLease = acquireLease()
    if (!pinnedLease.model) {
      yield pinnedLease.error ?? Object.freeze({
        type: 'error' as const,
        code: 'harness_core_raw_model_unavailable',
        content: 'The retained Provider no longer exposes a raw HarnessModel lease.',
      })
      return
    }
    const providerUsageModel = params.model ?? params.hostExecutionRoute.modelId
    let retryRequestId: string | undefined
    let currentRequest: Parameters<typeof createProviderRequestLifecycle>[1]
    let speedReceipt: SpeedDiagnostics = {}
    const reasoning = projectHbsHarnessReasoningOptions(params.reasoningConfig)
    const compactionPolicy = normalizeRuntimeContextPolicy(params.runtimeContextPolicy).compaction
    const autoCompactTriggerTokens = knownAutoCompactTriggerTokens(params, compactionPolicy)
    const summaryOverride = resolveHbsCompactionModelOverride(compactionPolicy?.summaryModel, {
      ...params.hostExecutionRoute, modelId: providerUsageModel ?? params.hostContextWindowCapability?.identity?.model,
    })
    if (summaryOverride) {
      summaryModelBinding = createHbsHarnessCoreCompactionModel({
        sessionId: params.sessionId!,
        summaryModel: summaryOverride, regex: durableTurn.regex,
      })
    }
    const regex = durableTurn.regex ?? new SessionRegexRuntime(params.sessionId!, { workspacePath: params.cwd,
      modelId: providerUsageModel, apiProvider: params.hostExecutionRoute.providerId, backendType: params.hostExecutionRoute.backendType })
    const restrictGoogleMedia = params.disabledMediaRoutes?.includes('google')
      ? (await import('../../providers/google-generate-content/file-media')).withoutGoogleMediaRead
      : (model: HarnessModel) => model
    const summaryBaseModel = restrictGoogleMedia(summaryModelBinding?.model ?? regex.model(pinnedLease.model))
    const agentTaskService = currentAgentTaskService()
    const rawSummaryModel = withRefreshedForkPrefixContext(
      withRawCompactionTelemetry(
        withHbsCompactionReasoning(withHbsCompactionDiagnostics(observeModelRequests(meterModel(summaryBaseModel, options.usageContext, {
          kind: 'summary', provider: summaryOverride?.apiProvider ?? params.hostExecutionRoute.providerId,
          model: summaryOverride?.model ?? providerUsageModel,
          sampled: summaryModelBinding?.sampled,
        }), 'summary', durableTurn.turnId, options.observeModelRequest, options.authorizeSummaryRequest), {
          ...(compactionPolicy?.summaryModel?.model ? { modelId: compactionPolicy.summaryModel.model } : {}),
          prefix: { source: 'answer_request' },
        }), compactionPolicy, {
          backendType: params.hostExecutionRoute.backendType, apiProvider: params.hostExecutionRoute.providerId, model: providerUsageModel,
          thinkingTier: params.reasoningConfig?.tier,
        }, options.modelTuningSettings),
        startCompactionTelemetry,
      ),
      agentTaskService,
    )
    const answerModel = params.astra || isAstra63(providerUsageModel)
      ? withAstraTurn(pinnedLease.model, durableTurn.inputMessageId, params.astra,
          durableTurn.allowInterruptedContinuation ? durableTurn.continueFromTurnId : undefined,
          params.disabledMediaRoutes?.includes('openai'))
      : restrictGoogleMedia(pinnedLease.model)
    const projected = bindAnswerProjection(params.hostExecutionRoute.providerId, answerModel, regex, durableTurn.turnLifecycle)
    const rawAnswerModel = withRefreshedForkPrefixContext(
      withRawAnswerObservation(
        observeModelRequests(meterModel(projected.answerModel, options.usageContext, {
          kind: 'answer', provider: params.hostExecutionRoute.providerId, model: providerUsageModel,
          isRetry: id => id !== undefined && id === retryRequestId,
        }), 'answer', durableTurn.turnId, options.observeModelRequest),
        params.hostContextWindowCapability?.identity,
        options.onAnswerSamplePrepared,
        options.onFirstAnswerSampleAccepted,
        options.onFirstAnswerSampleCommitted,
        params.onProviderRequestManifest,
        request => createProviderRequestLifecycle(request, currentRequest, options.onRequestProgress, timing => {
          speedReceipt = { requestedSpeedTier: request.speedTier ?? 'standard', wireServiceTier: timing.wireServiceTier,
            observedServiceTier: timing.observedServiceTier }
          recordDiagnostic({ kind: 'provider_timing', session: diagnosticKey(request.sessionId),
            turn: diagnosticKey(request.sessionId, request.turnId), ...speedReceipt, ...timing,
            hostedToolCount: request.hostedTools?.length ?? 0 })
        }),
        () => checkpoint,
        options.authorizeAnswerRequest,
        options.isHostedToolPending,
        params.capabilityEntries,
        options.onAnswerSampleObserved,
        options.toolPrefixDisclosure,
        options.forkSource,
      ),
      agentTaskService,
    )
    const onContextCompacted = async (compactedCheckpoint: HarnessContextCheckpoint) => {
      checkpoint = compactedCheckpoint
      completeCompactionTelemetry(compactedCheckpoint)
      await options.onContextCompacted?.(compactedCheckpoint)
      try {
        await runAgentLifecycleHooks({ event: 'PostCompact', cwd: params.cwd, sessionId: params.sessionId!, turnId: durableTurn.turnId,
          invocationId: compactedCheckpoint.id, signal: params.signal, payload: { trigger: 'auto', model: params.model } })
      } catch (hookError) {
        console.warn('[HarnessCoreDispatch] PostCompact hook failed after compaction checkpoint settled:', hookError)
      }
    }
    const toolCallReferenceScope = pinnedLease.toolCallReferenceProtocol === undefined
      ? undefined
      : createHarnessCoreToolCallReferenceScope({
          protocol: pinnedLease.toolCallReferenceProtocol,
          sessionId: params.sessionId!,
          turnId: durableTurn.turnId,
          ...(pinnedLease.ownerIdentity === undefined
            ? {} : { ownerIdentity: pinnedLease.ownerIdentity }),
        })
    const binding = durableCurrentUser?.role === 'user'
      ? await durableTurn.bindRuntime(Object.freeze({
          authority: 'hbs_core_durable' as const,
          sessionId: params.sessionId!,
          turnId: durableTurn.turnId,
          inputMessageId: durableTurn.inputMessageId,
          assistantMessageId: durableTurn.assistantMessageId,
          ...(durableTurn.subscribeSteering === undefined ? {} : { subscribeSteering: durableTurn.subscribeSteering }),
          ...(durableTurn.receiveSteering === undefined ? {} : { receiveSteering: durableTurn.receiveSteering }),
          runtimeAuthorityGeneration: durableTurn.runtimeAuthorityGeneration,
          ...(projected.lifecycle === undefined ? {} : { lifecycle: projected.lifecycle }),
          ...(durableTurn.reuseInputMessage === true
            ? { reuseInputMessage: true } : {}),
          ...(durableTurn.retryOf === undefined ? {} : { retryOf: durableTurn.retryOf }),
          ...(durableTurn.continueFromTurnId === undefined ? {} : { continueFromTurnId: durableTurn.continueFromTurnId }),
          ...(durableTurn.allowInterruptedContinuation === true ? { allowInterruptedContinuation: true } : {}),
          regex,
          currentUserMessage: durableCurrentUser,
          externalContext: options.externalContext ?? Object.freeze([]),
          ...(durableTurn.userMetadata === undefined
            ? {} : { userMetadata: durableTurn.userMetadata }),
          ...(durableTurn.assistantMetadata === undefined
            ? {} : { assistantMetadata: durableTurn.assistantMetadata }),
          resolveTerminalAssistantMetadata: () => {
            const metadata = durableTurn.resolveTerminalAssistantMetadata?.()
            const reviews = readTurnApprovalReviews(params.sessionId!, durableTurn.turnId, params.signal?.aborted === true)
            return reviews.length ? { ...metadata, hbsApprovalReviews: JSON.parse(JSON.stringify(reviews)) } : metadata
          },
          answerModel: observeAgentHookModel(rawAnswerModel, params.cwd, false, durableTurn.bareEnvelope),
          summaryModel: observeAgentHookModel(rawSummaryModel, params.cwd, 'auto'),
          ...(compactionPolicy === undefined ? {} : { compactionPolicy }),
          ...(durableTurn.toolBinding === undefined
            ? {} : { resolveTools: durableTurn.toolBinding.resolveTools }),
          ...(durableTurn.hostedTools === undefined
            ? {} : { hostedTools: durableTurn.hostedTools }),
          ...(options.forkToolDeclarations ? { forkToolDeclarations: options.forkToolDeclarations } : {}),
          ...(durableTurn.finalOutput === undefined
            ? {} : { finalOutput: durableTurn.finalOutput }),
          inputTokenEstimator,
          planningInputTokenEstimator: options.planningInputTokenEstimator,
          ...(params.model === undefined ? {} : { model: params.model }),
          ...(params.systemPrompt === undefined ? {} : { systemPrompt: params.systemPrompt }),
          ...(params.systemPromptCachePrefixLength === undefined
            ? {} : { systemPromptCachePrefixLength: params.systemPromptCachePrefixLength }),
          ...(knownInputCapacityTokens(params) === undefined
            ? {} : { inputCapacityTokens: knownInputCapacityTokens(params) }),
          ...(autoCompactTriggerTokens === undefined ? {} : { autoCompactTriggerTokens }),
          ...(params.hostInitialInputTokenEstimate === undefined
            ? {} : { initialInputTokenEstimate: params.hostInitialInputTokenEstimate }),
          automaticTokenCompaction:
            knownInputCapacityTokens(params) !== undefined && compactionPolicy?.enabled !== false && (compactionPolicy?.mode ?? 'host_summary') === 'host_summary',
          ...(params.hostMaxOutputTokens === undefined
            ? {} : { maxOutputTokens: params.hostMaxOutputTokens }),
          ...(reasoning === undefined ? {} : { reasoning }),
          ...(params.speedTier === undefined ? {} : { speedTier: params.speedTier }),
          ...(params.signal === undefined ? {} : { signal: params.signal }),
        }))
      : undefined
    checkpoint = binding?.recoveredCheckpoint
    const coreStream = binding === undefined
      ? (async function* invalidDurableCurrentUser() {
          yield {
            type: 'error' as const,
            code: 'hbs_harness_core_current_user_required',
            content: 'Harness Core durable dispatch requires one current user message.',
          }
        })()
      : streamBoundHarnessCoreTurn({
          readSpeedReceipt: () => speedReceipt,
          ...(options.readTurnPrepTiming ? { readTurnPrepTiming: options.readTurnPrepTiming } : {}),
          onModelStarted: event => {
            livePerception.beginDesktopDecision(event.sessionId)
            speedReceipt = { requestedSpeedTier: params.speedTier ?? 'standard' }
            currentRequest = event
            retryRequestId = event.requestKind === 'retry' ? event.requestId : undefined
          },
          mcpDisplayByWireName: durableTurn.mcpDisplayByWireName,
          binding,
          ...(toolCallReferenceScope === undefined ? {} : { toolCallReferenceScope }),
          rawProviderUsageBinding: Object.freeze({
            source: providerUsageSource,
            provider: params.hostExecutionRoute.providerId,
            ...(providerUsageModel ? { model: providerUsageModel } : {}),
          }),
          onContextCompacted,
          ...durableTurn.lifecycle,
        })
    for await (const chunk of coreStream) {
      if (chunk.type === 'error') {
        failCompactionTelemetry(chunk.code ?? 'harness_core_compaction_failed')
      }
      yield chunk
    }
  } catch (error) {
    failCompactionTelemetry(
      params.signal?.aborted
        ? 'user_cancelled'
        : 'harness_core_compaction_stream_failed',
    )
    throw error
  } finally {
    failCompactionTelemetry(
      params.signal?.aborted
        ? 'user_cancelled'
        : 'harness_core_compaction_stream_closed',
    )
    try {
      summaryModelBinding?.release()
    } finally {
      lease?.release()
    }
  }
}

/**
 * Creates the Core-only stream for an already admitted native-model turn.
 * Legacy compatibility runtimes have their own Backend entry points and never
 * enter this factory.
 */
export function createHarnessCoreAwareProviderStreamFactory(
  options: Readonly<HarnessCoreAwareProviderStreamFactoryOptions>,
): HarnessCoreAwareProviderStreamFactory {
  return Object.freeze({
    createStream(): AsyncIterable<ChatChunk> {
      const params = options.createParams()
      if (!options.durableTurn) {
        throw new Error('Harness Core dispatch requires a durable Core turn binding.')
      }
      if (!isEligible(params, options)) {
        throw new Error('Harness Core dispatch eligibility changed after turn admission.')
      }
      return streamHarnessCoreTurnWithPinnedProvider(options, params)
    },
  })
}
