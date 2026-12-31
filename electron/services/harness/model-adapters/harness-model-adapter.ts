// SPDX-License-Identifier: MPL-2.0
import { bindApprovalReviewDisplayScope, bindApprovalReviewToolOwner } from '../../tools/permissions/approval-review-display'
import { currentChatTurnControlService } from '../sessions/chat-turn-control-service'
import { livePerception } from '../../voice/live-perception-coordinator'
import { emitNativeRuntimeObservation } from '../../providers/diagnostics/native-runtime-observer'
import { observeChatDiagnostics } from '../runtime-events/chat-diagnostics'
import { diagnosticKey } from '../runtime-events/diagnostic-events'
import { recordDiagnostic } from '../runtime-events/diagnostic-journal'
import { createHash } from 'node:crypto'
import { normalizeProviderActivity } from '@shared/providers/providerActivity'
import { projectModelTokens } from '../../persistence/agent-usage-observer'
import { normalizeProviderMessageMetadata, type ProviderRequestUsageMetadata } from '@shared/providers/messageMetadata'
import { projectCoreToolResultForDisplay } from '@shared/runtime/readback/toolCallDisplay'
import { committedToolResult, type CommittedToolResult } from '../../persistence/renderer-tool-result-text'

import { readToolCallProgress } from '@shared/tools/toolCallProgress'
import {
  isJsonObject,
  UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
  type HarnessContextCheckpoint,
  type HarnessContentPart,
  type HarnessCore,
  type HarnessEvent,
  type HarnessExternalContext,
  type HarnessFilePart,
  type HarnessInputTokenEstimator,
  type HarnessTurnInput,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { classifyGoogleMultimodalFileMimeType } from '@shared/providers/googleMultimodalFiles'
import type {
  ProviderToolCallReference,
  ProviderToolCallReferenceProtocol,
} from '@shared/providers/providerToolCallReferenceContract'
import { normalizeProviderStructuredToolsCapabilityProjection } from '@shared/providers/modelCapabilities'
import { createProviderToolCallReference } from '@shared/providers/providerToolCallReference'
import type { ProviderStructuredToolsCapabilityProjection } from '@shared/providers/providerStructuredToolsCapability'
import {
  providerVisionCapabilityAllowsImageAttempt,
  type ProviderVisionCapability,
} from '@shared/providers/providerVisionCapability'
import type {
  RuntimePromptImageDetail,
  RuntimePromptImageMediaType,
} from '@shared/runtime/context/runtimePromptImage'
import { usesUnifiedOpenAIImageBudget } from '@shared/runtime/context/providerImagePolicy'
import {
  parseRuntimeRecoveryPolicy,
  type RuntimeRecoveryPolicy,
} from '@shared/runtime/recoveryPolicy'
import type { ChatChunk, ChatMessage } from '../../ai/types'
import { estimateProviderImageTokens } from '@shared/runtime/context/providerImageTokenEstimate'
import { estimateModelPdfTokens, estimateModelTextTokens, estimateModelSystemTokens, resolveTextTokenFamily } from '@shared/runtime/context/providerTextTokenEstimate'
import { estimateProviderJsonTokens, estimateProviderToolDefinitionTokens } from '../../providers/protocol/provider-wire-json'
import { isModernOpenAIGptModel } from '../../providers/openai-responses/model-policy'
import { resolveProviderVisionCapability } from '../../providers/capabilities/provider-vision-capability'
import {
  preflightHbsChatMessageImageProjection,
  preflightHbsHarnessContentImageProjection,
  type HbsHarnessImageProjectionPreflight,
} from './harness-message-codec'

const PROVIDER_METADATA_KIND = 'hbs_provider_metadata'
const PROVIDER_ERROR_KIND = 'hbs_provider_error'

export const HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND = 10_000

/**
 * Retains the legacy image-accounting hint for existing dispatch callers.
 * Neither its presence nor its value affects Core admission or compaction.
 * Despite the historical name, this is not an authoritative model upper bound;
 * Provider/model-aware planning uses createHbsHarnessCorePlanningInputTokenEstimator.
 */
export function resolveHbsHarnessCoreImageTokenUpperBound(input: Readonly<{
  providerName?: string
  provider?: string | null
  model?: string | null
  endpoint?: string | null
}>): number | undefined {
  const provider = input.provider?.trim().toLowerCase()
  const providerMatchesTransport = (
    input.providerName === 'anthropic-messages' && provider === 'anthropic'
  ) || (
    input.providerName === 'openai-codex-oauth' && provider === 'openai-codex'
  ) || (
    input.providerName === 'google-generate-content' && (provider === 'google' || provider === 'google-vertex')
  )
  return providerMatchesTransport && resolveProviderVisionCapability({
      provider: input.provider,
      model: input.model,
      endpoint: input.endpoint,
    }) === 'supported'
    ? HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND
    : undefined
}

/**
 * Compatibility estimator for callers without Provider/model-aware planning.
 * It preserves the legacy one-token-per-UTF-8-byte and 10,000-per-image values.
 * These estimates do not validate request capacity or image support. Chat
 * planning injects the Provider/model estimator separately; completed Provider
 * usage remains authoritative and actual overflow is handled at the model boundary.
 */
export const HBS_HARNESS_CORE_INPUT_TOKEN_ESTIMATOR = Object.freeze<HarnessInputTokenEstimator>({
  estimateInputTokens(input) {
    return UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR.estimateInputTokens({
      ...input,
      accounting: Object.freeze({
        ...input.accounting,
        imageTokenEstimate: HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND,
      }),
    })
  },
  estimateTextTokens(text, accounting) {
    return UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR.estimateTextTokens(text, accounting)
  },
})

function addPlanningTokenEstimate(total: number, next: number): number {
  return total >= Number.MAX_SAFE_INTEGER - next
    ? Number.MAX_SAFE_INTEGER
    : total + next
}

function estimateGeminiPlanningFileTokens(part: Readonly<HarnessFilePart>): number {
  const classified = classifyGoogleMultimodalFileMimeType(part.source.mediaType, part.name)
  if (!classified) return estimateModelPdfTokens(part.source.mediaType, 'gemini') ?? 0
  const byteLength = part.source.type === 'url'
    ? (typeof part.source.byteLength === 'number' && Number.isFinite(part.source.byteLength) && part.source.byteLength > 0
        ? part.source.byteLength
        : undefined)
    : Math.floor((part.source.data.length * 3) / 4)

  if (classified.category === 'paginated_document') {
    const perPage = part.detail === 'low'
      ? 280
      : part.detail === 'high' || part.detail === 'original'
        ? 1_120
        : 560
    const startPage = part.slice?.pages?.startPage
    const endPage = part.slice?.pages?.endPage
    if (startPage !== undefined && endPage !== undefined && endPage >= startPage) {
      return (endPage - startPage + 1) * perPage
    }
    if (classified.mimeType === 'application/pdf') {
      return estimateModelPdfTokens(part.source.mediaType, 'gemini') ?? 25_800
    }
    return 10 * perPage
  }

  if (classified.category === 'spreadsheet' || classified.category === 'csv_document') {
    if (byteLength !== undefined) {
      return Math.max(1_120, Math.min(25_800, Math.ceil(byteLength / 4)))
    }
    return 2_240
  }

  if (classified.category === 'audio') {
    const start = part.slice?.audio?.startOffsetSeconds ?? 0
    const end = part.slice?.audio?.endOffsetSeconds
    if (end !== undefined && end > start) {
      return Math.ceil((end - start) * 32)
    }
    if (byteLength !== undefined) {
      return Math.max(960, Math.ceil((byteLength / 16_000) * 32))
    }
    return 1_920
  }

  const frameTokens = part.detail === 'high' || part.detail === 'original' ? 280 : 70
  const fps = typeof part.slice?.video?.fps === 'number'
    && Number.isFinite(part.slice.video.fps)
    && part.slice.video.fps > 0
    ? part.slice.video.fps
    : 1
  const includesAudio = !part.slice?.video?.contentLayers
    || part.slice.video.contentLayers.includes('audio')
  const tokensPerSecond = fps * frameTokens + (includesAudio ? 32 : 0)
  const start = part.slice?.video?.startOffsetSeconds ?? 0
  const end = part.slice?.video?.endOffsetSeconds
  const seconds = end !== undefined && end > start ? (end - start) : 60
  return Math.ceil(seconds * tokensPerSecond)
}

/**
 * Creates the best-effort estimator used only for automatic compaction and
 * history-retention planning. Count the selected model's content, direct tool
 * schemas and media. The adapter observes the final protocol projection later.
 */
export function createHbsHarnessCorePlanningInputTokenEstimator(input: Readonly<{
  provider?: string | null
  model?: string | null
  sessionId?: string
}>): Readonly<HarnessInputTokenEstimator> {
  let reportedMissingDimensions = false
  const family = resolveTextTokenFamily(input.model)
  const countText = (text?: string) => estimateModelTextTokens(text, family, true)
  const textPartTokens = new WeakMap<object, number>()
  const callTokens = new WeakMap<object, { name: string; json: string; tokens: number }>()
  let previousSystem: { prompt: string | undefined; tokens: number } | undefined
  return Object.freeze<HarnessInputTokenEstimator>({
    estimateInputTokens(estimation) {
      if (!previousSystem || previousSystem.prompt !== estimation.systemPrompt) {
        previousSystem = { prompt: estimation.systemPrompt, tokens: estimateModelSystemTokens(estimation.systemPrompt, family) }
      }
      let estimate = previousSystem.tokens
        + estimateProviderToolDefinitionTokens(estimation.tools, family)
        + (estimation.finalOutput && family !== 'gemini' ? estimateProviderJsonTokens(estimation.finalOutput.jsonSchema, family) : 0)
      for (const message of estimation.messages) {
        for (const call of message.toolCalls ?? []) {
          let entry = callTokens.get(call)
          if (!entry || entry.name !== call.name || entry.json !== call.argumentsJson) {
            entry = { name: call.name, json: call.argumentsJson, tokens: countText(call.name) + countText(call.argumentsJson) }
            callTokens.set(call, entry)
          }
          estimate += entry.tokens
        }
        if (message.toolResult) estimate += countText(message.toolResult.callId)
      }
      const contents = [
        ...estimation.messages.map((message) => message.content),
        ...estimation.context.map((entry) => entry.content),
      ]
      let missingImageDimensions = 0
      let estimatedImageTokens = 0
      const onMissingDimensions = () => { missingImageDimensions++ }
      for (const content of contents) {
        for (const part of content) {
          if (part.type === 'text') {
            const cached = textPartTokens.get(part)
            const tokens = cached ?? countText(part.text)
            if (cached === undefined && Object.isFrozen(part)
                && Object.getOwnPropertyDescriptor(part, 'text')?.value === part.text) textPartTokens.set(part, tokens)
            estimate += tokens
          }
          if (part.type === 'file') {
            const fileTokens = family === 'gemini'
              ? estimateGeminiPlanningFileTokens(part)
              : (estimateModelPdfTokens(part.source.mediaType, family) ?? 0)
            estimate = addPlanningTokenEstimate(estimate, fileTokens)
          }
          if (part.type !== 'image') continue
          const before = missingImageDimensions
          const { tokens } = estimateProviderImageTokens({
            provider: input.provider, model: input.model, image: part, onMissingDimensions,
          })
          if (missingImageDimensions !== before) estimatedImageTokens = addPlanningTokenEstimate(estimatedImageTokens, tokens)
          estimate = addPlanningTokenEstimate(estimate, tokens)
        }
      }
      // Planning may revisit the same history for a pressure check and for
      // several retention candidates. Record only the first affected estimate.
      if (missingImageDimensions && input.sessionId && !reportedMissingDimensions) {
        reportedMissingDimensions = true
        recordDiagnostic({ kind: 'image_estimate_fallback', session: diagnosticKey(input.sessionId),
          modelFamily: input.model?.split('/').at(-1)?.match(/^[a-z]+/iu)?.[0].toLowerCase(),
          missingImageDimensions, estimatedImageTokens })
      }
      return estimate
    },
    estimateTextTokens: countText,
  })
}

export function resolveHbsHarnessCoreInputTokenEstimator(
  providerName: string | undefined,
): Readonly<HarnessInputTokenEstimator> | undefined {
  return providerName?.trim()
    ? HBS_HARNESS_CORE_INPUT_TOKEN_ESTIMATOR
    : undefined
}

export interface HarnessCoreRuntimeBinding {
  readonly runtime: Pick<HarnessCore, 'runTurn' | 'getSession'>
  readonly takeToolReceipt?: (sessionId: string, turnId: string, callId: string, name: string) => CommittedToolResult | undefined
  readonly turnInput: Readonly<HarnessTurnInput>
  /** Checkpoint already selected by the recovered durable Core session. */
  readonly recoveredCheckpoint?: HarnessContextCheckpoint
}

export type HarnessCoreTranscriptHistoryProvenance =
  | 'host_history'
  | 'observed_core_v1'

export interface HarnessCoreModelOnlyEligibilityInput {
  readonly executionRouteKind: 'direct_model' | 'external_agent'
  readonly providerHistoryOwnership: 'host_full' | 'provider_thread'
  /**
   * Only a transcript already observed as Core-owned may treat HBS history as
   * a presentation projection and validate the current user tail in isolation.
   * A newly selected, still-unassigned session remains `host_history` until
   * Core durably claims it.
   */
  readonly transcriptHistoryProvenance: HarnessCoreTranscriptHistoryProvenance
  readonly hasRawHarnessModel: boolean
  readonly providerName?: string
  readonly providerModelId?: string
  readonly providerVisionCapability?: ProviderVisionCapability
  readonly providerImageMediaTypes?: readonly RuntimePromptImageMediaType[]
  /** Legacy compatibility hint; intentionally ignored by admission. */
  readonly providerImageTokenUpperBound?: number
  readonly messages: readonly ChatMessage[]
  readonly externalContext?: readonly HarnessExternalContext[]
  readonly allowedTools: readonly string[]
  readonly capabilityEntryCount: number
  readonly mcpServerAssetCount: number
  readonly continuation: boolean
  readonly hasCanonicalUserTurnIdentity: boolean
  readonly hasPersistedContextReplacement: boolean
  readonly requiresStructuredTools: boolean
  readonly hasDirectToolPromptProjection: boolean
  /** True only when HBS still injects a notification through its legacy prompt overlay. */
  readonly hasLegacyRuntimeTaskNotificationPrompt?: boolean
  readonly contextWindowStatus: 'known' | 'unknown'
}

export interface HarnessCoreHostToolEligibilityInput extends Omit<
  HarnessCoreModelOnlyEligibilityInput,
  | 'capabilityEntryCount'
  | 'mcpServerAssetCount'
  | 'requiresStructuredTools'
  | 'hasDirectToolPromptProjection'
> {
  readonly capabilityNames: readonly string[]
  readonly mcpServerAssetCount: number
  readonly hasIssuedHostToolBinding: boolean
}

export type HarnessCoreTurnStartedEvent = Extract<HarnessEvent, { type: 'turn_started' }>
export type HarnessCoreTurnCompletedEvent = Extract<HarnessEvent, { type: 'turn_completed' }>
export type HarnessCoreTurnFailedEvent = Extract<HarnessEvent, { type: 'turn_failed' }>
export type HarnessCoreTurnCancelledEvent = Extract<HarnessEvent, { type: 'turn_cancelled' }>

export interface HarnessCoreTurnLifecycleObserver {
  readonly onInputAccepted?: (event: Extract<HarnessEvent, { type: 'input_accepted' }>) => void | Promise<void>
  readonly onTurnStarted?: (event: HarnessCoreTurnStartedEvent) => void | Promise<void>
  readonly onTurnCompleted?: (event: HarnessCoreTurnCompletedEvent) => void | Promise<void>
  readonly onTurnFailed?: (event: HarnessCoreTurnFailedEvent) => void | Promise<void>
  readonly onTurnCancelled?: (event: HarnessCoreTurnCancelledEvent) => void | Promise<void>
}

export interface HarnessCoreToolCallReferenceScope {
  readonly protocol: ProviderToolCallReferenceProtocol
  readonly transcriptKey: string
}

export interface HarnessCoreRawProviderUsageBinding {
  readonly source: string
  readonly provider: string
  readonly model?: string
}

export function createHarnessCoreToolCallReferenceScope(input: Readonly<{
  protocol: ProviderToolCallReferenceProtocol
  sessionId: string
  turnId: string
  ownerIdentity?: string
}>): Readonly<HarnessCoreToolCallReferenceScope> {
  const transcriptKey = `sha256:${createHash('sha256').update(JSON.stringify([
    'harness-core-tool-call-scope-v1',
    input.ownerIdentity ?? null,
    input.sessionId,
    input.turnId,
  ])).digest('hex')}`
  return Object.freeze({ protocol: input.protocol, transcriptKey })
}

export interface StreamBoundHarnessCoreTurnOptions extends HarnessCoreTurnLifecycleObserver {
  readonly readSpeedReceipt?: () => import('../runtime-events/diagnostic-events').SpeedDiagnostics
  readonly readTurnPrepTiming?: () => import('../runtime-events/diagnostic-events').TurnPrepDiagnostics | undefined
  readonly onModelStarted?: (event: Extract<HarnessEvent, { type: 'model_started' }>) => void
  readonly mcpDisplayByWireName?: ReadonlyMap<string, string>
  readonly binding: Readonly<HarnessCoreRuntimeBinding>
  readonly toolCallReferenceScope?: Readonly<HarnessCoreToolCallReferenceScope>
  /** Present only when Core owns a raw Provider model rather than the legacy sample adapter. */
  readonly rawProviderUsageBinding?: Readonly<HarnessCoreRawProviderUsageBinding>
  readonly onContextCompacted?: (
    checkpoint: HarnessContextCheckpoint,
  ) => void | Promise<void>
}

interface ProviderErrorEnvelope {
  readonly status?: number
  readonly recoveryPolicy?: RuntimeRecoveryPolicy
  readonly modelCapability?: ProviderStructuredToolsCapabilityProjection
}

function createScopedToolCallReference(
  scope: Readonly<HarnessCoreToolCallReferenceScope> | undefined,
  modelTurn: number | undefined,
  callId: string,
): ProviderToolCallReference | undefined {
  if (!scope) return undefined
  if (!Number.isSafeInteger(modelTurn) || (modelTurn as number) < 1) {
    throw new Error('Harness Core emitted a tool event outside a started model turn.')
  }
  return createProviderToolCallReference({
    protocol: scope.protocol,
    transcriptKey: scope.transcriptKey,
    turnSequence: modelTurn as number,
    toolCallId: callId,
  })
}

function hasCanonicalTextOnlySegments(message: ChatMessage): boolean {
  if (!message.segments?.length) return true
  let projectedContent = ''
  for (const segment of message.segments) {
    if (segment.type !== 'text' || typeof segment.content !== 'string') return false
    projectedContent += segment.content
  }
  return projectedContent === message.content
}

function selectHarnessCoreAdmissionMessages(
  input: Readonly<HarnessCoreModelOnlyEligibilityInput>,
): readonly ChatMessage[] {
  if (input.transcriptHistoryProvenance === 'host_history') return input.messages
  if (input.transcriptHistoryProvenance !== 'observed_core_v1') return []
  const currentUser = input.messages.at(-1)
  return currentUser ? [currentUser] : []
}

function externalContextImageProjection(
  context: readonly HarnessExternalContext[] | undefined,
  initialProjection: Readonly<HbsHarnessImageProjectionPreflight>,
): HbsHarnessImageProjectionPreflight | null {
  try {
    const content: HarnessContentPart[] = []
    for (const entry of context ?? []) {
      if (!entry || !Array.isArray(entry.content)) return null
      content.push(...entry.content)
    }
    return preflightHbsHarnessContentImageProjection(
      Object.freeze(content),
      'Harness Core externalContext image content',
      initialProjection,
    )
  } catch {
    return null
  }
}

function providerAcceptsHarnessCoreImageDetails(
  providerName: string | undefined,
  modelId: string | undefined,
  details: readonly RuntimePromptImageDetail[],
): boolean {
  if (providerName !== 'openai-codex-oauth' || isModernOpenAIGptModel(modelId ?? '')) return true
  // The final wire projection also checks the subscription endpoint.
  const unified = usesUnifiedOpenAIImageBudget('openai-codex', modelId)
  return details.every(detail => detail === 'auto' || (unified && (detail === 'high' || detail === 'original')))
}

export function isHarnessCoreModelOnlyDispatchEligible(
  input: Readonly<HarnessCoreModelOnlyEligibilityInput>,
): boolean {
  if (
    input.executionRouteKind !== 'direct_model'
    || input.providerHistoryOwnership !== 'host_full'
    || !input.hasRawHarnessModel
    || !resolveHbsHarnessCoreInputTokenEstimator(input.providerName)
    || input.continuation
    || !input.hasCanonicalUserTurnIdentity
    || input.hasPersistedContextReplacement
    || input.requiresStructuredTools
    || input.hasDirectToolPromptProjection
    || (input.hasLegacyRuntimeTaskNotificationPrompt ?? false)
    || input.allowedTools.length > 0
    || input.capabilityEntryCount > 0
    || input.mcpServerAssetCount > 0
    || input.messages.length === 0
    || input.messages.at(-1)?.role !== 'user'
  ) return false
  const admissionMessages = selectHarnessCoreAdmissionMessages(input)
  if (admissionMessages.length === 0) return false
  const messageImageProjections: HbsHarnessImageProjectionPreflight[] = []
  try {
    admissionMessages.forEach((message, index) => {
      messageImageProjections.push(preflightHbsChatMessageImageProjection(
        message,
        `Harness Core admission message[${index}]`,
      ))
    })
  } catch {
    return false
  }
  const currentImageProjection = messageImageProjections.at(-1)
  if (!currentImageProjection) return false
  const externalImageProjection = externalContextImageProjection(
    input.externalContext,
    currentImageProjection,
  )
  if (externalImageProjection === null) return false
  const imageMediaTypes = [
    ...messageImageProjections
      .slice(0, -1)
      .flatMap((projection) => projection.mediaTypes),
    ...externalImageProjection.mediaTypes,
  ]
  const imageDetails = [
    ...messageImageProjections
      .slice(0, -1)
      .flatMap((projection) => projection.details),
    ...externalImageProjection.details,
  ]
  const hasImages = imageMediaTypes.length > 0
  if (hasImages && (
    !providerVisionCapabilityAllowsImageAttempt(input.providerVisionCapability)
    || input.providerImageMediaTypes === undefined
    || !providerAcceptsHarnessCoreImageDetails(input.providerName, input.providerModelId, imageDetails)
  )) return false
  const allowedImageMediaTypes = hasImages
    ? new Set(input.providerImageMediaTypes)
    : null
  return imageMediaTypes.every((mediaType) => (
    allowedImageMediaTypes?.has(mediaType) ?? false
  )) && admissionMessages.every((message) => (
    !message.toolCalls?.length
    && hasCanonicalTextOnlySegments(message)
    && typeof message.content === 'string'
  ))
}

/**
 * Admits a Host-bound tool turn without importing HBS history into Core. Only
 * a transcript already observed as Core-owned may validate the current user
 * tail in isolation; legacy and not-yet-claimed sessions validate their full
 * Host history. The issued Host binding is still revalidated by the dispatch
 * boundary before Core receives a resolver.
 */
export function isHarnessCoreHostToolDispatchEligible(
  input: Readonly<HarnessCoreHostToolEligibilityInput>,
): boolean {
  if (
    !input.hasIssuedHostToolBinding
    || !input.hasRawHarnessModel
    || input.mcpServerAssetCount !== 0
    || input.allowedTools.length === 0
  ) return false
  const allowedTools = new Set(input.allowedTools)
  const capabilityNames = new Set(input.capabilityNames)
  if (
    allowedTools.size !== input.allowedTools.length
    || capabilityNames.size !== input.capabilityNames.length
    || allowedTools.size !== capabilityNames.size
    || [...allowedTools].some((name) => !capabilityNames.has(name))
  ) return false
  return isHarnessCoreModelOnlyDispatchEligible({
    ...input,
    allowedTools: [],
    capabilityEntryCount: 0,
    mcpServerAssetCount: 0,
    requiresStructuredTools: false,
    hasDirectToolPromptProjection: false,
  })
}

function readEnvelope(
  metadata: JsonObject,
): Readonly<{ kind: string; value: unknown }> | null {
  return typeof metadata.kind === 'string' && Object.prototype.hasOwnProperty.call(metadata, 'value')
    ? { kind: metadata.kind, value: metadata.value }
    : null
}

function readProviderErrorEnvelope(value: unknown): ProviderErrorEnvelope {
  if (!isJsonObject(value)) return {}
  return {
    ...(typeof value.status === 'number' ? { status: value.status } : {}),
    ...(value.recoveryPolicy === undefined
      ? {} : { recoveryPolicy: parseRuntimeRecoveryPolicy(value.recoveryPolicy) ?? undefined }),
    ...(value.modelCapability === undefined
      ? {} : {
          modelCapability: normalizeProviderStructuredToolsCapabilityProjection(
            value.modelCapability,
          ) ?? undefined,
        }),
  }
}

function rawProviderUsageChunk(
  usage: Extract<HarnessEvent, { type: 'usage' }>['usage'],
  binding: Readonly<HarnessCoreRawProviderUsageBinding>,
  requestSequence: number,
  requestMetadata: Pick<ProviderRequestUsageMetadata, 'providerRequestId' | 'requestKind' | 'afterCompaction' | 'startedAt'>,
  contextInputKnown = true,
): Extract<ChatChunk, { type: 'metadata' }> | null {
  const source = binding.source.trim()
  const provider = binding.provider.trim()
  const model = binding.model?.trim() || undefined
  if (!source || !provider) {
    throw new TypeError('Raw Harness Core Provider usage requires a source and provider binding.')
  }
  if (!Number.isSafeInteger(requestSequence) || requestSequence < 1) {
    throw new TypeError('Raw Harness Core Provider usage requires an active model turn.')
  }
  const {
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    reasoningOutputTokens,
    totalTokens,
  } = usage
  if (
    inputTokens === undefined
    && outputTokens === undefined
    && cachedInputTokens === undefined
    && cacheWriteInputTokens === undefined
    && reasoningOutputTokens === undefined
    && totalTokens === undefined
  ) return null
  const contextTokens = usage.requestInputTokens ?? (usage.inputTokensScope === 'billing' ? undefined : inputTokens)
  const summary = inputTokens !== undefined && outputTokens !== undefined
    ? `${inputTokens} in · ${outputTokens} out`
    : undefined
  const requestUsage: ProviderRequestUsageMetadata = {
    requestSequence,
    ...requestMetadata,
    provider,
    ...(model === undefined ? {} : { model }),
    ...projectModelTokens(usage),
  }
  return {
    type: 'metadata',
    content: '',
    meta: {
      providerStats: {
        source,
        provider,
        ...(model === undefined ? {} : { model }),
        ...(summary === undefined ? {} : { summary }),
        ...(inputTokens === undefined ? {} : { inputTokens }),
        ...(outputTokens === undefined ? {} : { outputTokens }),
        ...(cachedInputTokens === undefined
          ? {}
          : {
              cachedInputTokens,
              cacheReadInputTokens: cachedInputTokens,
            }),
        ...(totalTokens === undefined ? {} : { totalTokens }),
        ...(cacheWriteInputTokens === undefined ? {} : { cacheWriteInputTokens }),
        ...(reasoningOutputTokens === undefined ? {} : { reasoningTokens: reasoningOutputTokens }),
      },
      providerUsage: {
        source,
        scope: 'request',
        ...requestUsage,
        usageEventSemantics: 'final_snapshot',
        rawInputTokenSemantics: 'provider_defined',
        rawOutputTokenSemantics: 'provider_defined',
        totalTokenSemantics: 'provider_reported',
        ...(contextTokens === undefined || !contextInputKnown ? {} : {
          liveContextTokens: contextTokens, liveContextSemantics: 'current_request_input' as const,
        }),
        requests: [requestUsage],
      },
    },
  }
}

export async function* streamBoundHarnessCoreTurn(
  options: Readonly<StreamBoundHarnessCoreTurnOptions>,
): AsyncGenerator<ChatChunk> {
  let errorEnvelope: ProviderErrorEnvelope = {}
  let observedTurnId = options.binding.turnInput.turnId
  const observeDiagnostics = observeChatDiagnostics({ ...options.toolCallReferenceScope, readSpeedReceipt: options.readSpeedReceipt, readTurnPrepTiming: options.readTurnPrepTiming, model: options.rawProviderUsageBinding?.model })
  let activeModelTurn: number | undefined
  let requestSequence = 0
  let requestMetadata: Pick<ProviderRequestUsageMetadata, 'providerRequestId' | 'requestKind' | 'afterCompaction' | 'startedAt'> = {}
  let opaqueProviderContext = false
  let currentUsage: Extract<HarnessEvent, { type: 'usage' }>['usage'] | undefined
  let terminalObserved = false
  let hasCompletedToolSteps = false
  let recovering = false
  let detachReviewScope: (() => void) | undefined
  try {
    for await (const event of options.binding.runtime.runTurn(options.binding.turnInput)) {
      emitNativeRuntimeObservation(event.sessionId, { kind: 'core_event', event })
      if (event.type !== 'turn_failed') observeDiagnostics(event, errorEnvelope.status)
      observedTurnId = event.turnId
      if (recovering && (event.type === 'model_metadata' && event.metadata.kind !== PROVIDER_ERROR_KIND
        || ['usage', 'final_output', 'assistant_message', 'text_delta', 'reasoning_delta', 'tool_call_delta', 'tool_call', 'provider_activity', 'turn_completed', 'turn_failed', 'turn_cancelled'].includes(event.type))) {
        recovering = false
        yield { type: 'metadata', content: '', meta: { providerRecovery: null } }
      }
      if (event.type === 'turn_started') {
        livePerception.desktopInputAccepted(event.sessionId, event.inputMessage.id)
        if (options.toolCallReferenceScope) detachReviewScope = bindApprovalReviewDisplayScope(event.sessionId, event.turnId, options.toolCallReferenceScope)
        await options.onTurnStarted?.(event)
      } else if (event.type === 'input_accepted') {
        livePerception.desktopInputAccepted(event.sessionId, event.inputMessage.id)
        await options.onInputAccepted?.(event)
      } else if (event.type === 'steering') {
        currentChatTurnControlService()?.observeSteering(event)
      } else if (event.type === 'model_started') {
        options.onModelStarted?.(event)
        errorEnvelope = {}
        yield { type: 'attempt_started', content: '', modelTurn: event.modelTurn, attempt: event.attempt, ...(event.requestId && { requestId: event.requestId }) }
        if (recovering) yield { type: 'metadata', content: '', meta: { providerRecovery: { status: 'retrying', attempt: event.attempt, turnSequence: event.modelTurn } } }
        currentChatTurnControlService()?.observeToolWait(event.sessionId, [])
        activeModelTurn = event.modelTurn
        requestSequence += 1
        requestMetadata = {
          startedAt: event.timestamp,
          ...(event.requestId === undefined ? {} : { providerRequestId: event.requestId }),
          ...(event.requestKind === undefined ? {} : { requestKind: event.requestKind }),
          ...(event.afterCompaction === undefined ? {} : { afterCompaction: event.afterCompaction }),
        }
        opaqueProviderContext = false
        currentUsage = undefined
      } else if (event.type === 'attempt_reset') {
        yield { type: 'attempt_reset', content: '', modelTurn: event.modelTurn, attempt: event.attempt, reason: event.reason, ...(event.requestId && { requestId: event.requestId }) }
      } else if (event.type === 'text_delta') {
        yield { type: 'text', content: event.delta }
      } else if (event.type === 'final_output') {
        yield { type: 'text', content: event.output.canonicalJson }
      } else if (event.type === 'assistant_message') {
        yield { type: 'text', content: `\n\n${event.message.content.filter(part => part.type === 'text').map(part => part.text).join('')}\n\n` }
      } else if (event.type === 'tools_waiting') {
        currentChatTurnControlService()?.observeToolWait(event.sessionId, event.callIds)
      } else if (event.type === 'context_compacted') {
        await options.onContextCompacted?.(event.checkpoint)
      } else if (event.type === 'reasoning_delta') {
        yield { type: 'thinking', content: event.delta }
      } else if (event.type === 'retry_scheduled') {
        recovering = true
        yield {
          type: 'metadata',
          content: '',
          meta: {
            providerRecovery: { status: 'waiting', attempt: event.attempt, ...(activeModelTurn ? { turnSequence: activeModelTurn } : {}),
              retryAt: event.retryAt ?? event.timestamp + event.delayMs,
              ...(event.code === undefined ? {} : { code: event.code }),
              ...(event.message === undefined ? {} : { message: event.message }),
            },
            providerStats: {
              source: 'harness_core',
              summary: `Model attempt ${event.attempt} scheduled after ${event.delayMs} ms.`,
              phase: 'model_retry',
              runtimeStatus: 'retry_scheduled',
              ...(event.code === undefined ? {} : { status: event.code }),
              durationMs: event.delayMs,
            },
          },
        }
      } else if (event.type === 'usage') {
        currentUsage = event.usage
        opaqueProviderContext ||= event.usage.inputTokensScope === 'billing' && event.usage.requestInputTokens === undefined
        const chunk = options.rawProviderUsageBinding === undefined
          ? null
          : rawProviderUsageChunk(
              event.usage,
              options.rawProviderUsageBinding,
              requestSequence,
              requestMetadata,
              !opaqueProviderContext,
            )
        if (chunk) yield chunk
      } else if (event.type === 'model_metadata') {
        const publicMetadata = normalizeProviderMessageMetadata(event.metadata)
        if (publicMetadata) yield { type: 'metadata', content: '', meta: publicMetadata }
        const envelope = readEnvelope(event.metadata)
        if (envelope?.kind === PROVIDER_METADATA_KIND && isJsonObject(envelope.value)) {
          yield { type: 'metadata', content: '', meta: envelope.value }
        } else if (envelope?.kind === PROVIDER_ERROR_KIND) {
          errorEnvelope = readProviderErrorEnvelope(envelope.value)
        }
      } else if (event.type === 'provider_activity') {
        if (!opaqueProviderContext && currentUsage && options.rawProviderUsageBinding) {
          // A late remote observation can reveal internal sampling after usage
          // arrived. Replace that same snapshot without inventing a prompt anchor.
          const correction = rawProviderUsageChunk(currentUsage, options.rawProviderUsageBinding, requestSequence, requestMetadata, false)
          if (correction) yield correction
        }
        opaqueProviderContext = true
        const providerActivity = normalizeProviderActivity(event.activity)
        if (providerActivity) yield { type: 'provider_activity', content: '', providerActivity }
      } else if (event.type === 'tool_call_delta') {
        const displayJson = event.name && options.mcpDisplayByWireName?.get(event.name)
        const providerToolCallRef = createScopedToolCallReference(
          options.toolCallReferenceScope, activeModelTurn, event.callId,
        )
        yield {
          type: 'tool_call_delta', content: '', callId: event.callId,
          ...(event.name === undefined ? {} : { toolName: event.name }),
          ...(displayJson ? { displayJson } : {}),
          argumentsDelta: event.argumentsDelta,
          ...(providerToolCallRef === undefined ? {} : { providerToolCallRef }),
        }
      } else if (event.type === 'tool_call') {
        const displayJson = options.mcpDisplayByWireName?.get(event.call.name)
        const providerToolCallRef = event.parentCallId === undefined ? createScopedToolCallReference(
          options.toolCallReferenceScope,
          activeModelTurn,
          event.call.id,
        ) : undefined
        yield {
          type: 'tool_call',
          content: '',
          callId: event.call.id,
          ...(event.parentCallId === undefined ? {} : { parentCallId: event.parentCallId }),
          toolName: event.call.name,
          ...(displayJson ? { displayJson } : {}),
          arguments: event.call.arguments,
          argumentsJson: event.call.argumentsJson,
          ...(providerToolCallRef === undefined ? {} : { providerToolCallRef }),
        }
      } else if (event.type === 'tool_progress') {
        const progress = readToolCallProgress(event.progress)
        if (progress) {
          const providerToolCallRef = event.parentCallId === undefined
            ? createScopedToolCallReference(options.toolCallReferenceScope, event.modelTurn, event.callId) : undefined
          yield { type: 'tool_progress', content: '', callId: event.callId, progress,
            ...(providerToolCallRef === undefined ? {} : { providerToolCallRef }) }
        }
      } else if (event.type === 'tool_result') {
        const providerToolCallRef = event.parentCallId === undefined ? createScopedToolCallReference(
          options.toolCallReferenceScope,
          event.modelTurn ?? activeModelTurn,
          event.call.id,
        ) : undefined
        const presentation = projectCoreToolResultForDisplay(event.result)
        const receipt = event.parentCallId === undefined && presentation.success
          ? options.binding.takeToolReceipt?.(event.sessionId, event.turnId, event.call.id, event.call.name) : undefined
        const resultModelTurn = event.modelTurn ?? activeModelTurn
        const reviewEvent = resultModelTurn === undefined || event.parentCallId !== undefined ? undefined : await bindApprovalReviewToolOwner({
          sessionId: event.sessionId, turnId: event.turnId, modelTurn: resultModelTurn, callId: event.call.id,
          readSession: () => options.binding.runtime.getSession(event.sessionId),
        })
        hasCompletedToolSteps ||= presentation.success
        const storedDisplayJson = presentation.displayJson
        const displayJson = reviewEvent && reviewEvent.review.state !== 'judging' ? JSON.stringify({ ...(storedDisplayJson ? JSON.parse(storedDisplayJson) : {}), approvalReview: reviewEvent.review }) : storedDisplayJson
        yield {
          type: 'tool_result',
          content: '',
          callId: event.call.id,
          ...(event.parentCallId === undefined ? {} : { parentCallId: event.parentCallId }),
          ...presentation,
          ...(receipt ? { [committedToolResult]: receipt } : {}),
          ...(displayJson ? { displayJson } : {}),
          ...(providerToolCallRef === undefined ? {} : { providerToolCallRef }),
          ...(presentation.success ? {} : { error: presentation.result }),
        }
      } else if (event.type === 'turn_completed') {
        await options.onTurnCompleted?.(event)
        terminalObserved = true
        const turn = event.session.turns.find((turn) => turn.id === event.turnId)
        const retryCheckpointId = event.outcome?.retryable ? turn?.samplingCheckpoint?.requestId : undefined
        if (event.outcome !== undefined) yield {
          type: 'metadata', content: '', meta: {
            turnOutcome: event.outcome,
            ...(hasCompletedToolSteps ? { hasCompletedToolSteps: true } : {}),
            ...(retryCheckpointId === undefined ? {} : { retryCheckpointId }),
          },
        }
        yield {
          type: 'done',
          content: '',
          ...(event.outcome === undefined ? {} : { outcome: event.outcome }),
          ...(retryCheckpointId === undefined ? {} : { retryCheckpointId }),
          ...(event.finishReason === 'stop' || event.finishReason === 'length'
            ? { finishReason: event.finishReason }
            : {}),
        }
        return
      } else if (event.type === 'turn_failed') {
        await options.onTurnFailed?.(event)
        terminalObserved = true
        const turn = event.session.turns.find((candidate) => candidate.id === event.turnId)
        const retryCheckpointId = turn?.error?.retryable === true ? turn.samplingCheckpoint?.requestId : undefined
        if (retryCheckpointId !== undefined || hasCompletedToolSteps) {
          yield { type: 'metadata', content: '', meta: { ...(retryCheckpointId ? { retryCheckpointId } : {}), ...(hasCompletedToolSteps ? { hasCompletedToolSteps: true } : {}) } }
        }
        if (event.details) {
          const envelope = readEnvelope(event.details)
          if (envelope?.kind === PROVIDER_ERROR_KIND) {
            errorEnvelope = readProviderErrorEnvelope(envelope.value)
          }
        }
        observeDiagnostics(event, errorEnvelope.status, errorEnvelope.recoveryPolicy?.kind)
        yield {
          type: 'error',
          code: event.code,
          content: event.message,
          ...(errorEnvelope.status === undefined ? {} : { status: errorEnvelope.status }),
          ...(errorEnvelope.recoveryPolicy === undefined
            ? {} : { recoveryPolicy: errorEnvelope.recoveryPolicy }),
          ...(errorEnvelope.modelCapability === undefined
            ? {} : { modelCapability: errorEnvelope.modelCapability }),
        }
        return
      } else if (event.type === 'turn_cancelled') {
        await options.onTurnCancelled?.(event)
        terminalObserved = true
        yield { type: 'error', code: 'user_cancelled', content: '生成已停止' }
        return
      }
    }
  } finally {
    currentChatTurnControlService()?.observeToolWait(options.binding.turnInput.sessionId, [])
    detachReviewScope?.()
    if (!terminalObserved && observedTurnId) {
      const session = await options.binding.runtime.getSession(
        options.binding.turnInput.sessionId,
      )
      const turn = session?.turns.find((candidate) => candidate.id === observedTurnId)
      if (session && turn && turn.status !== 'running') {
        const base = {
          sequence: Number.MAX_SAFE_INTEGER,
          sessionId: session.id,
          turnId: turn.id,
          timestamp: turn.completedAt ?? session.updatedAt,
          session,
        }
        if (turn.status === 'completed') {
          const assistant = turn.assistantMessageId
            ? session.messages.find((message) => message.id === turn.assistantMessageId)
            : undefined
          await options.onTurnCompleted?.({
            ...base,
            type: 'turn_completed',
            ...(turn.outcome === undefined ? {} : { outcome: turn.outcome }),
            ...(assistant?.finishReason === undefined
              ? {} : { finishReason: assistant.finishReason }),
          })
        } else if (turn.status === 'failed') {
          await options.onTurnFailed?.({
            ...base,
            type: 'turn_failed',
            ...(turn.error?.code === undefined ? {} : { code: turn.error.code }),
            message: turn.error?.message ?? 'Harness Core turn failed.',
          })
        } else {
          await options.onTurnCancelled?.({ ...base, type: 'turn_cancelled' })
        }
      }
    }
  }
}
