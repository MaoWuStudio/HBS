// SPDX-License-Identifier: MPL-2.0
import type {
  ChatMessage,
  HistoryMessage,
  ProviderHistorySegment,
  ToolCall,
} from '../../chat/workbenchMessageProtocol'
import {
  getRuntimeCapabilityChainItems,
  type RuntimeCapabilityChainItem,
} from '../capabilities/runtimeCapabilityChatChain'
import {
  parseRuntimeCapabilityModelVisibleResult,
  projectRuntimeCapabilityResultToSyntheticToolCall,
  type RuntimeCapabilityModelVisibleResult,
} from '../../providers/runtimeCapabilityResultTranscript'
import {
  providerToolCallIdentityKey,
  validateProviderToolCallReference,
} from '../../providers/providerToolCallReference'
import { CONTEXT_COMPACTION_SUMMARY_MARKER } from './contextCompactionMarker'
import { estimateModelJsonTokens, estimateModelTextTokens, estimateModelSystemTokens, resolveTextTokenFamily, type TextTokenFamily } from './providerTextTokenEstimate'
import {
  estimateRuntimePromptImagesFromAttachments,
  type RuntimePromptImage,
} from './runtimePromptImage'
import {
  estimateProviderImageTokens,
  type ProviderImageTokenEstimate,
  type ProviderImageTokenModel,
} from './providerImageTokenEstimate'
import { resolveCanonicalToolWireName } from '../../tools/canonicalToolRegistry'
import type {
  ContextWindowSource,
  ContextWindowStatus,
} from '../../providers/modelCapabilities'
import type { RuntimeContextBudgetMetadata } from '../../providers/messageMetadata'

export type ProviderVisibleAccountingMessage = {
  role: 'system' | 'user' | 'assistant'
  content: string
  /** Display accounting for a projected checkpoint; never a transcript mutation. */
  isCompactionSummary?: boolean
  images?: RuntimePromptImage[]
  toolCalls?: ToolCall[]
}

export type ProviderUsageAnchorMode = 'floor' | 'authoritative' | 'measured_input_only'
export type ProviderVisibleContextAnchorSource =
  | 'provider_usage'
  | 'provider_usage_with_estimated_delta'
  | 'request_estimate'
export type ProviderVisibleContextUsageSource =
  | 'provider_usage'
  | 'provider_usage_with_estimated_delta'
  | 'provider_usage_floor'
  | 'estimated'

export interface ProviderVisibleContextAccountingEstimate {
  /** Local per-image estimates; completed Provider usage owns the prompt total. */
  imageTokenEstimates?: readonly ProviderImageTokenEstimate[]
  visibleMessageTokens: number
  systemPromptTokens: number
  liveToolsSchemaTokens: number
  nativeToolResultTokens: number
  runtimeSyntheticToolResultTokens: number
  compactionSummaryTokens: number
  activeWorksetTokens: number
  estimatedProviderPromptTokens: number
  estimatedHistoryTokens: number
  contextWindowTokens: number
  contextWindowStatus: ContextWindowStatus
  advertisedContextWindowTokens?: number
  contextWindowSource: ContextWindowSource
  availableHistoryBudgetTokens?: number
  budgetBasis: 'context_window' | 'unknown'
  runtimeContextBudget?: RuntimeContextBudgetMetadata
  usageSource: ProviderVisibleContextUsageSource
  ratio: number
  percent: number
  percentLabel: string
  tone: 'safe' | 'warn' | 'critical' | 'unknown'
  shortLabel: string
  tooltip: string
}

export interface ProviderVisibleContextAccountingInput {
  messages: readonly ProviderVisibleAccountingMessage[]
  imageTokenModel?: Readonly<ProviderImageTokenModel>
  systemPrompt?: string
  /**
   * 系统提示的 token 数直供口径。渲染进程拿不到系统提示原文，只能复用主进程
   * 派发时算好的数字，故与 liveToolsSchemaTokenEstimate 对称提供。
   */
  systemPromptTokenEstimate?: number
  liveToolsSchema?: unknown
  liveToolsSchemaTokenEstimate?: number
  contextWindowTokens?: number
  advertisedContextWindowTokens?: number
  contextWindowSource?: ContextWindowSource
  contextWindowStatus?: ContextWindowStatus
  /** Latest validated Main-authored snapshot; it owns reserve and compaction budget semantics. */
  runtimeContextBudget?: RuntimeContextBudgetMetadata
  activeWorksetMessages?: readonly ProviderVisibleAccountingMessage[]
  /** A later estimate of the assembled request supersedes the preliminary Host budget. */
  dispatchedPromptTokenEstimate?: number
  providerUsageAnchorTokens?: number
  providerUsageAnchorMode?: ProviderUsageAnchorMode
  /**
   * 锚的计数来源必须与 identity 匹配强度分开传递。缺省按 estimate 处理，
   * 避免只有 request identity、没有 provider telemetry 时误标为 provider usage。
   */
  providerUsageAnchorSource?: ProviderVisibleContextAnchorSource
  label?: string
  tooltipDetail?: string
}

export interface ProviderVisibleHistoryProjectionOptions {
  includeStructuredToolHistory?: boolean
  stopAtIndex?: number
  excludeLastMessageId?: string
  excludeLastContent?: string
}

type TerminalToolCall = ToolCall & { status: 'completed' | 'failed' }
type RuntimeCapabilityResultProjection = {
  result: RuntimeCapabilityModelVisibleResult
  providerToolCallRef?: RuntimeCapabilityChainItem['providerToolCallRef']
}

const RETAINED_RUNTIME_SUMMARY_MARKER = '[HongBaoShu retained runtime summary]'
function normalizeFiniteTokenEstimate(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value)
    : undefined
}

function normalizeContextWindow(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : 0
}

function normalizeOptionalContextWindow(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.round(value)
    : undefined
}

function formatTokenCount(value: number) {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 10_000) return `${Math.round(value / 1000)}k`
  if (value >= 1000) return `${(value / 1000).toFixed(1)}k`
  return String(value)
}

function formatPercentLabel(ratio: number) {
  if (ratio === Number.POSITIVE_INFINITY) return 'exhausted'
  if (!Number.isFinite(ratio) || ratio <= 0) return '0%'
  const percent = ratio * 100
  if (percent < 0.1) return '<0.1%'
  if (percent < 10) {
    return `${percent.toFixed(1).replace(/\.0$/, '')}%`
  }
  return `${Math.round(percent)}%`
}

function isTerminalHistoryToolCall(toolCall: ToolCall): toolCall is TerminalToolCall {
  return toolCall.status === 'completed' || toolCall.status === 'failed'
}

function normalizeHistoryToolCall(toolCall: ToolCall): ToolCall | null {
  if (toolCall.parentCallId !== undefined) return null
  const id = typeof toolCall.id === 'string' ? toolCall.id.trim() : ''
  const name = typeof toolCall.name === 'string' ? toolCall.name.trim() : ''
  if (!id || !name || !isTerminalHistoryToolCall(toolCall)) {
    return null
  }
  const executionProvenance = toolCall.executionProvenance === 'provider_observed'
    ? toolCall.executionProvenance
    : undefined
  const providerName = executionProvenance && typeof toolCall.providerName === 'string'
    ? toolCall.providerName.trim().slice(0, 128) || undefined
    : undefined
  const referenceValidation = validateProviderToolCallReference(
    toolCall.providerToolCallRef,
    {
      fieldPresent: Object.prototype.hasOwnProperty.call(toolCall, 'providerToolCallRef'),
      toolCallId: id,
    },
  )
  if (referenceValidation.status === 'invalid') return null
  const providerToolCallRef = referenceValidation.status === 'valid'
    ? referenceValidation.reference
    : undefined

  return {
    id,
    name,
    arguments: toolCall.arguments && typeof toolCall.arguments === 'object' && !Array.isArray(toolCall.arguments)
      ? toolCall.arguments
      : {},
    ...(typeof toolCall.argumentsJson === 'string' ? { argumentsJson: toolCall.argumentsJson } : {}),
    status: toolCall.status,
    ...(typeof toolCall.result === 'string' ? { result: toolCall.result } : {}),
    ...(providerToolCallRef ? { providerToolCallRef } : {}),
    ...(executionProvenance ? { executionProvenance } : {}),
    ...(providerName ? { providerName } : {}),
  }
}

function modelContentForHistoryMessage(message: ChatMessage): string {
  return message.role === 'user'
    && typeof message.meta?.modelContent === 'string'
    && message.meta.modelContent.trim()
    ? message.meta.modelContent
    : message.content
}

function isRuntimeCapabilityModelVisibleResultAligned(
  message: ChatMessage,
  item: RuntimeCapabilityChainItem,
  result: RuntimeCapabilityModelVisibleResult,
): boolean {
  const chainIdentityMatches = result.chainItemId
    ? result.chainItemId === item.id
    : result.executionId === item.id

  return message.id === result.messageId
    && chainIdentityMatches
    && item.capabilityId === result.capabilityId
    && resolveCanonicalToolWireName(item.capabilityName)
      === resolveCanonicalToolWireName(result.capabilityName)
    && item.status === result.status
    && item.ok === result.ok
    && (!item.capabilityKind || !result.capabilityKind || item.capabilityKind === result.capabilityKind)
}

function runtimeCapabilityModelVisibleResultsForHistoryMessage(message: ChatMessage): RuntimeCapabilityResultProjection[] {
  if (message.role !== 'assistant') {
    return []
  }
  return getRuntimeCapabilityChainItems(message)
    .flatMap((item) => {
      const result = item.modelVisibleResult
      return result && isRuntimeCapabilityModelVisibleResultAligned(message, item, result)
        ? [{
          result,
          providerToolCallRef: item.providerToolCallRef,
        }]
        : []
    })
}

type RuntimeCapabilityResultHistoryPlan = {
  byMessageId: Map<string, RuntimeCapabilityResultProjection[]>
}

function runtimeCapabilityResultMapForHistoryMessages(
  messages: ChatMessage[],
): RuntimeCapabilityResultHistoryPlan {
  const projections = messages.flatMap(runtimeCapabilityModelVisibleResultsForHistoryMessage)
  const byMessageId = new Map<string, RuntimeCapabilityResultProjection[]>()
  for (const projection of projections) {
    const results = byMessageId.get(projection.result.messageId) ?? []
    results.push(projection)
    byMessageId.set(projection.result.messageId, results)
  }
  return { byMessageId }
}

function runtimeCapabilityToolCallsForHistoryMessage(results: RuntimeCapabilityResultProjection[] | undefined): ToolCall[] {
  return (results ?? []).map((projection) => (
    projectRuntimeCapabilityResultToSyntheticToolCall(
      projection.result,
      projection.providerToolCallRef
        ? { providerToolCallRef: projection.providerToolCallRef }
        : undefined,
    )
  ))
}

function runtimeCapabilityReferenceToolCallsForHistoryMessage(
  message: ChatMessage,
  existingToolCalls: readonly ToolCall[],
): ToolCall[] {
  const existingIdentities = new Set(existingToolCalls.map((toolCall) => (
    providerToolCallIdentityKey(toolCall.id, toolCall.providerToolCallRef)
  )))
  const references: ToolCall[] = []
  for (const item of getRuntimeCapabilityChainItems(message)) {
    if (item.status !== 'completed' && item.status !== 'failed') continue
    const validation = validateProviderToolCallReference(item.providerToolCallRef, {
      fieldPresent: Object.prototype.hasOwnProperty.call(item, 'providerToolCallRef'),
    })
    if (validation.status !== 'valid') continue
    const identity = providerToolCallIdentityKey(
      validation.reference.toolCallId,
      validation.reference,
    )
    if (existingIdentities.has(identity)) continue
    existingIdentities.add(identity)
    references.push({
      id: validation.reference.toolCallId,
      name: item.capabilityName,
      arguments: {},
      status: item.status,
      providerToolCallRef: validation.reference,
    })
  }
  return references
}

function providerToolCallReferenceIdentity(
  value: unknown,
  fieldPresent: boolean,
): string | undefined {
  const validation = validateProviderToolCallReference(value, { fieldPresent })
  if (validation.status === 'invalid') return 'invalid-provider-tool-call-reference'
  return validation.status === 'valid'
    ? [
      validation.reference.protocol,
      validation.reference.transcriptKey,
      String(validation.reference.turnSequence),
      validation.reference.toolCallId,
    ].join('\u0000')
    : undefined
}

function providerTranscriptReplayIsAtomic(
  message: ChatMessage,
  retainedToolCalls: readonly ToolCall[],
) {
  const expectedReferenceIds = new Set([
    ...(message.toolCalls ?? []).map((toolCall) => (
      providerToolCallReferenceIdentity(
        toolCall.providerToolCallRef,
        Object.prototype.hasOwnProperty.call(toolCall, 'providerToolCallRef'),
      )
    )),
    ...getRuntimeCapabilityChainItems(message).map((item) => (
      providerToolCallReferenceIdentity(
        item.providerToolCallRef,
        Object.prototype.hasOwnProperty.call(item, 'providerToolCallRef'),
      )
    )),
  ].filter((identity): identity is string => Boolean(identity)))
  const retainedReferenceIds = new Set(retainedToolCalls.map((toolCall) => (
    providerToolCallReferenceIdentity(
      toolCall.providerToolCallRef,
      Object.prototype.hasOwnProperty.call(toolCall, 'providerToolCallRef'),
    )
  )).filter((identity): identity is string => Boolean(identity)))
  return [...expectedReferenceIds].every((identity) => retainedReferenceIds.has(identity))
}

function indexUniqueProviderToolCalls(toolCalls: readonly ToolCall[]) {
  const byIdentity = new Map<string, ToolCall>()
  const ambiguousIdentities = new Set<string>()
  for (const toolCall of toolCalls) {
    const identity = providerToolCallIdentityKey(
      toolCall.id,
      toolCall.providerToolCallRef,
    )
    if (byIdentity.has(identity) || ambiguousIdentities.has(identity)) {
      byIdentity.delete(identity)
      ambiguousIdentities.add(identity)
    } else {
      byIdentity.set(identity, toolCall)
    }
  }
  return { byIdentity, ambiguousIdentities }
}

function providerHistorySegmentsForMessage(
  message: ChatMessage,
  toolCalls: readonly ToolCall[],
): ProviderHistorySegment[] | undefined {
  if (message.role !== 'assistant' || !Array.isArray(message.segments)) return undefined
  const retainedToolCallByIdentity = indexUniqueProviderToolCalls(toolCalls).byIdentity
  const retainedToolCallsById = new Map<string, ToolCall[]>()
  for (const toolCall of toolCalls) {
    const matches = retainedToolCallsById.get(toolCall.id) ?? []
    matches.push(toolCall)
    retainedToolCallsById.set(toolCall.id, matches)
  }
  const runtimeToolCallByChainItemId = new Map(getRuntimeCapabilityChainItems(message).flatMap((item) => {
    const chainItemId = item.id
    const reference = item.providerToolCallRef
    const toolCall = reference
      ? retainedToolCallByIdentity.get(providerToolCallIdentityKey(reference.toolCallId, reference))
      : undefined
    return chainItemId && toolCall
      ? [[chainItemId, toolCall] as const]
      : []
  }))
  const segments: ProviderHistorySegment[] = []
  for (const segment of message.segments) {
    if (segment.type === 'text') {
      segments.push({ type: 'text', content: segment.content })
    } else if (segment.type === 'tool') {
      const referenceValidation = validateProviderToolCallReference(
        segment.providerToolCallRef,
        {
          fieldPresent: Object.prototype.hasOwnProperty.call(segment, 'providerToolCallRef'),
          toolCallId: segment.toolCallId,
        },
      )
      if (referenceValidation.status === 'invalid') continue
      const providerToolCallRef = referenceValidation.status === 'valid'
        ? referenceValidation.reference
        : undefined
      const exact = retainedToolCallByIdentity.get(providerToolCallIdentityKey(
        segment.toolCallId,
        providerToolCallRef,
      ))
      const legacyCandidates = retainedToolCallsById.get(segment.toolCallId) ?? []
      const retainedToolCall = exact
        ?? (referenceValidation.status === 'absent' && legacyCandidates.length === 1
          ? legacyCandidates[0]
          : undefined)
      if (retainedToolCall) {
        segments.push({
          type: 'tool',
          toolCallId: retainedToolCall.id,
          ...(retainedToolCall.providerToolCallRef
            ? { providerToolCallRef: retainedToolCall.providerToolCallRef }
            : {}),
        })
      }
    } else if (segment.type === 'runtime-capability') {
      const retainedToolCall = runtimeToolCallByChainItemId.get(segment.itemId)
      if (retainedToolCall) {
        segments.push({
          type: 'tool',
          toolCallId: retainedToolCall.id,
          ...(retainedToolCall.providerToolCallRef
            ? { providerToolCallRef: retainedToolCall.providerToolCallRef }
            : {}),
        })
      }
    }
  }
  return segments.some((segment) => segment.type === 'tool') ? segments : undefined
}

function serializeHistoryMessage(
  message: ChatMessage,
  includeStructuredToolHistory: boolean,
  runtimeCapabilityResults?: RuntimeCapabilityResultProjection[],
  allowProviderTranscriptReplay = true,
): HistoryMessage | null {
  if ((message.role !== 'user' && message.role !== 'assistant') || !message.isComplete) {
    return null
  }

  const content = modelContentForHistoryMessage(message)
  const nativeToolCalls = includeStructuredToolHistory && message.role === 'assistant'
    ? (message.toolCalls ?? []).map(normalizeHistoryToolCall).filter((toolCall): toolCall is ToolCall => Boolean(toolCall))
    : []
  const runtimeToolCalls = includeStructuredToolHistory
    ? runtimeCapabilityToolCallsForHistoryMessage(runtimeCapabilityResults)
    : []
  const runtimeReferenceToolCalls = includeStructuredToolHistory
    ? runtimeCapabilityReferenceToolCallsForHistoryMessage(
        message,
        [...nativeToolCalls, ...runtimeToolCalls],
      )
    : []
  const retainedToolCallCandidates = [
    ...nativeToolCalls,
    ...runtimeToolCalls,
    ...runtimeReferenceToolCalls,
  ]
  const retainedToolCallIndex = indexUniqueProviderToolCalls(retainedToolCallCandidates)
  const retainedToolCalls = retainedToolCallCandidates.filter((toolCall) => (
    !retainedToolCallIndex.ambiguousIdentities.has(providerToolCallIdentityKey(
      toolCall.id,
      toolCall.providerToolCallRef,
    ))
  ))
  const providerTranscriptReplayAllowed = allowProviderTranscriptReplay
    && providerTranscriptReplayIsAtomic(message, retainedToolCalls)
  const toolCalls = retainedToolCalls.filter((toolCall) => (
    providerTranscriptReplayAllowed || !toolCall.providerToolCallRef
  ))
  const images = message.role === 'user'
    ? message.images?.map((image) => ({ ...image }))
      ?? estimateRuntimePromptImagesFromAttachments(message.attachments)
    : []
  if (!content && images.length === 0 && toolCalls.length === 0) {
    return null
  }
  const segments = providerTranscriptReplayAllowed
    ? providerHistorySegmentsForMessage(
      message,
      toolCalls,
    )
    : undefined

  return {
    id: message.id,
    role: message.role,
    content,
    ...(images.length > 0 ? { images } : {}),
    ...(toolCalls.length > 0 ? { toolCalls } : {}),
    ...(segments ? { segments } : {}),
  }
}

export function projectProviderVisibleHistoryFromChatMessages(
  storeMessages: readonly ChatMessage[],
  options: ProviderVisibleHistoryProjectionOptions = {},
): HistoryMessage[] {
  const includeStructuredToolHistory = options.includeStructuredToolHistory ?? true
  const upperBound = typeof options.stopAtIndex === 'number'
    ? Math.min(storeMessages.length, options.stopAtIndex + 1)
    : storeMessages.length
  const sourceMessages = storeMessages.slice(0, upperBound)
  const lastSourceMessage = sourceMessages[sourceMessages.length - 1]
  const excludeLastMessageId = options.excludeLastMessageId?.trim()
  const shouldExcludeLastById = Boolean(
    excludeLastMessageId
    && lastSourceMessage
    && lastSourceMessage.id === excludeLastMessageId,
  )
  const shouldExcludeLastByContent = Boolean(
    !excludeLastMessageId
    && options.excludeLastContent
    && lastSourceMessage
    && (
      lastSourceMessage.content === options.excludeLastContent
      || modelContentForHistoryMessage(lastSourceMessage) === options.excludeLastContent
    ),
  )
  const historySourceMessages = shouldExcludeLastById || shouldExcludeLastByContent
    ? sourceMessages.slice(0, -1)
    : sourceMessages
  const runtimeCapabilityResultHistoryPlan = includeStructuredToolHistory
    ? runtimeCapabilityResultMapForHistoryMessages(historySourceMessages)
    : {
      byMessageId: new Map<string, RuntimeCapabilityResultProjection[]>(),
    }

  return historySourceMessages
    .map((message) => serializeHistoryMessage(
      message,
      includeStructuredToolHistory,
      runtimeCapabilityResultHistoryPlan.byMessageId.get(message.id),
    ))
    .filter((message): message is HistoryMessage => Boolean(message))
}

function isCompactionSummaryMessage(message: ProviderVisibleAccountingMessage): boolean {
  return message.isCompactionSummary === true || message.role === 'system'
    && (
      message.content.includes(CONTEXT_COMPACTION_SUMMARY_MARKER)
      || message.content.includes(RETAINED_RUNTIME_SUMMARY_MARKER)
    )
}

function matchesToolCallArguments(actual: unknown, expected: Record<string, unknown>) {
  if (!actual || typeof actual !== 'object' || Array.isArray(actual)) {
    return false
  }
  const actualRecord = actual as Record<string, unknown>
  const actualKeys = Object.keys(actualRecord)
  const expectedKeys = Object.keys(expected)
  return actualKeys.length === expectedKeys.length
    && expectedKeys.every((key) => actualRecord[key] === expected[key])
}

function isSyntheticRuntimeToolCall(toolCall: ToolCall): boolean {
  if (typeof toolCall.result !== 'string' || !toolCall.result.trim()) {
    return false
  }
  try {
    const record = parseRuntimeCapabilityModelVisibleResult(JSON.parse(toolCall.result))
    if (!record) {
      return false
    }
    const expected = projectRuntimeCapabilityResultToSyntheticToolCall(record)
    return toolCall.id === expected.id
      && toolCall.name === expected.name
      && toolCall.status === expected.status
      && matchesToolCallArguments(toolCall.arguments, expected.arguments)
  } catch {
    return false
  }
}

function isAccountingRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parsePromptImageDetail(value: unknown): RuntimePromptImage['detail'] | undefined {
  return value === 'low' || value === 'high' || value === 'original' || value === 'auto'
    ? value
    : undefined
}

function estimateToolResultImageTokens(
  toolCall: ToolCall,
  imageTokenModel?: Readonly<ProviderImageTokenModel>,
): ProviderImageTokenEstimate | null {
  if (toolCall.status !== 'completed' || typeof toolCall.result !== 'string' || !toolCall.result.trim()) {
    return null
  }
  try {
    const parsed: unknown = JSON.parse(toolCall.result)
    if (!isAccountingRecord(parsed)) {
      return null
    }
    let cur: Record<string, unknown> = parsed
    for (let depth = 0; depth < 2; depth += 1) {
      if (isAccountingRecord(cur.data)) {
        cur = cur.data
      } else {
        break
      }
    }
    const canonicalName = resolveCanonicalToolWireName(toolCall.name) ?? toolCall.name
    const hasExplicitImage = cur.imageAvailable === true
    const hasGeneratedImage = canonicalName === 'generate_image'
      && isAccountingRecord(cur.artifact)
      && cur.artifact.kind === 'image'
    if (!hasExplicitImage && !hasGeneratedImage) {
      return null
    }
    const artifactRecord = isAccountingRecord(cur.artifact) ? cur.artifact : undefined
    const width = typeof cur.width === 'number' && cur.width > 0
      ? cur.width
      : typeof artifactRecord?.width === 'number' && artifactRecord.width > 0
        ? artifactRecord.width
        : undefined
    const height = typeof cur.height === 'number' && cur.height > 0
      ? cur.height
      : typeof artifactRecord?.height === 'number' && artifactRecord.height > 0
        ? artifactRecord.height
        : undefined
    const argDetail = isAccountingRecord(toolCall.arguments)
      ? parsePromptImageDetail(toolCall.arguments.detail)
      : undefined
    const detail = parsePromptImageDetail(cur.detail) ?? argDetail
    return estimateProviderImageTokens({
      ...imageTokenModel,
      image: {
        ...(width !== undefined ? { width } : {}),
        ...(height !== undefined ? { height } : {}),
        ...(detail !== undefined ? { detail } : {}),
      },
    })
  } catch {
    return null
  }
}

function estimateProviderToolPairTokens(toolCall: ToolCall, family: TextTokenFamily): number {
  const result = typeof toolCall.result === 'string' ? toolCall.result : JSON.stringify({
    status: toolCall.status,
    reasonCode: 'historical_tool_result_missing',
    safeSummary: 'The historical tool call has no persisted result content.',
  })
  return estimateModelJsonTokens(JSON.stringify(toolCall.arguments ?? {}), family)
    + estimateModelTextTokens(toolCall.name + (family === 'codex' ? 'functions' : ''), family)
    + estimateModelTextTokens(result, family)
    + (family === 'codex' ? estimateModelTextTokens(toolCall.id, family) : 0)
}

function estimateMessages(
  messages: readonly ProviderVisibleAccountingMessage[],
  imageTokenModel?: Readonly<ProviderImageTokenModel>,
  imageTokenEstimates?: ProviderImageTokenEstimate[],
  countTextTokens?: (content: string) => number,
) {
  const family = resolveTextTokenFamily(imageTokenModel?.model)
  let visibleMessageTokens = 0
  let nativeToolResultTokens = 0
  let runtimeSyntheticToolResultTokens = 0
  let compactionSummaryTokens = 0

  for (const message of messages) {
    const imageTokens = (message.images ?? []).reduce((sum, image) => {
      const estimate = estimateProviderImageTokens({ ...imageTokenModel, image })
      imageTokenEstimates?.push(estimate)
      return sum + estimate.tokens
    }, 0)
    const contentTokens = (countTextTokens?.(message.content) ?? estimateModelTextTokens(message.content, family))
      + imageTokens
    if (isCompactionSummaryMessage(message)) {
      compactionSummaryTokens += contentTokens
    } else {
      visibleMessageTokens += contentTokens
    }

    if (message.role !== 'assistant') {
      continue
    }
    for (const toolCall of message.toolCalls ?? []) {
      const normalized = normalizeHistoryToolCall(toolCall)
      if (!normalized) {
        continue
      }
      const toolImageEstimate = estimateToolResultImageTokens(normalized, imageTokenModel)
      if (toolImageEstimate) {
        imageTokenEstimates?.push(toolImageEstimate)
      }
      const toolTokens = estimateProviderToolPairTokens(normalized, family) + (toolImageEstimate?.tokens ?? 0)
      if (isSyntheticRuntimeToolCall(normalized)) {
        runtimeSyntheticToolResultTokens += toolTokens
      } else {
        nativeToolResultTokens += toolTokens
      }
    }
  }

  return {
    visibleMessageTokens,
    nativeToolResultTokens,
    runtimeSyntheticToolResultTokens,
    compactionSummaryTokens,
  }
}

export function estimateProviderVisibleContext(
  input: ProviderVisibleContextAccountingInput,
  countTextTokens?: (content: string) => number,
): ProviderVisibleContextAccountingEstimate {
  const imageTokenEstimates: ProviderImageTokenEstimate[] = []
  const messageEstimate = estimateMessages(input.messages, input.imageTokenModel, imageTokenEstimates, countTextTokens)
  return finishProviderVisibleContext(input, messageEstimate, imageTokenEstimates)
}

/** Cache immutable history accounting while an editor changes only its next input. */
export function prepareProviderVisibleContext(
  input: ProviderVisibleContextAccountingInput,
  countHistoryTextTokens?: (content: string) => number,
) {
  const historyImages: ProviderImageTokenEstimate[] = []
  const history = estimateMessages(input.messages, input.imageTokenModel, historyImages, countHistoryTextTokens)
  return (
    additionalMessages: readonly ProviderVisibleAccountingMessage[],
    anchor: Pick<ProviderVisibleContextAccountingInput, 'providerUsageAnchorTokens' | 'providerUsageAnchorMode' | 'providerUsageAnchorSource'> = {},
  ): ProviderVisibleContextAccountingEstimate => {
    const additionalImages: ProviderImageTokenEstimate[] = []
    const additional = estimateMessages(additionalMessages, input.imageTokenModel, additionalImages)
    return finishProviderVisibleContext({ ...input, ...anchor }, {
      visibleMessageTokens: history.visibleMessageTokens + additional.visibleMessageTokens,
      nativeToolResultTokens: history.nativeToolResultTokens + additional.nativeToolResultTokens,
      runtimeSyntheticToolResultTokens: history.runtimeSyntheticToolResultTokens + additional.runtimeSyntheticToolResultTokens,
      compactionSummaryTokens: history.compactionSummaryTokens + additional.compactionSummaryTokens,
    }, historyImages.length || additionalImages.length ? [...historyImages, ...additionalImages] : [])
  }
}

function finishProviderVisibleContext(
  input: ProviderVisibleContextAccountingInput,
  messageEstimate: ReturnType<typeof estimateMessages>,
  imageTokenEstimates: ProviderImageTokenEstimate[],
): ProviderVisibleContextAccountingEstimate {
  const family = resolveTextTokenFamily(input.imageTokenModel?.model)
  const systemPromptTokens = normalizeFiniteTokenEstimate(input.systemPromptTokenEstimate)
    ?? input.runtimeContextBudget?.systemPromptTokenEstimate
    ?? estimateModelSystemTokens(input.systemPrompt, family)
  const liveToolsSchemaTokens = normalizeFiniteTokenEstimate(input.liveToolsSchemaTokenEstimate)
    ?? input.runtimeContextBudget?.liveToolsSchemaTokenEstimate
    ?? (input.liveToolsSchema === undefined ? 0 : estimateModelJsonTokens(JSON.stringify(input.liveToolsSchema), family))
  const activeWorksetTokens = input.activeWorksetMessages?.length
    ? Object.values(estimateMessages(input.activeWorksetMessages, input.imageTokenModel))
      .reduce((sum, value) => sum + value, 0)
    : 0
  const rawEstimatedProviderPromptTokens = systemPromptTokens
    + liveToolsSchemaTokens
    + messageEstimate.visibleMessageTokens
    + messageEstimate.nativeToolResultTokens
    + messageEstimate.runtimeSyntheticToolResultTokens
    + messageEstimate.compactionSummaryTokens
  const providerUsageAnchorTokens = normalizeFiniteTokenEstimate(input.providerUsageAnchorTokens)
  const providerUsageAnchorMode = input.providerUsageAnchorMode ?? 'floor'
  const providerUsageAnchorSource: ProviderVisibleContextAnchorSource =
    input.providerUsageAnchorSource === 'provider_usage'
      || input.providerUsageAnchorSource === 'provider_usage_with_estimated_delta'
      ? input.providerUsageAnchorSource
      : 'request_estimate'
  const runtimeEstimatedProviderPromptTokens = normalizeFiniteTokenEstimate(
    input.runtimeContextBudget?.estimatedPromptTokens,
  )
  const requestEstimatedProviderPromptTokens = normalizeFiniteTokenEstimate(input.dispatchedPromptTokenEstimate)
    ?? runtimeEstimatedProviderPromptTokens
    ?? rawEstimatedProviderPromptTokens
  const estimatedProviderPromptTokens = providerUsageAnchorTokens === undefined
    ? requestEstimatedProviderPromptTokens
    : providerUsageAnchorMode === 'authoritative' || providerUsageAnchorMode === 'measured_input_only'
      ? providerUsageAnchorTokens
      : Math.max(requestEstimatedProviderPromptTokens, providerUsageAnchorTokens)
  const contextWindowTokens = normalizeContextWindow(
    input.runtimeContextBudget?.contextWindowTokens ?? input.contextWindowTokens,
  )
  const advertisedContextWindowTokens = normalizeOptionalContextWindow(input.advertisedContextWindowTokens)
  const contextWindowStatus: ContextWindowStatus = input.runtimeContextBudget?.contextWindowStatus
    ?? (input.contextWindowStatus === 'unknown'
      || contextWindowTokens === 0
      ? 'unknown'
      : 'known')
  const contextWindowSource: ContextWindowSource = input.runtimeContextBudget?.contextWindowSource
    ?? input.contextWindowSource
    ?? (contextWindowStatus === 'known' ? 'provider_metadata' : 'unknown')
  const usageSource: ProviderVisibleContextUsageSource = providerUsageAnchorTokens === undefined
    || providerUsageAnchorSource === 'request_estimate'
    ? 'estimated'
    : providerUsageAnchorMode !== 'authoritative'
      ? 'provider_usage_floor'
      : providerUsageAnchorSource
  const estimatedHistoryTokens = Math.max(
    0,
    estimatedProviderPromptTokens - systemPromptTokens - liveToolsSchemaTokens,
  )
  const availableHistoryBudgetTokens = input.runtimeContextBudget?.contextWindowStatus === 'known'
    ? input.runtimeContextBudget.availableHistoryBudgetTokens
    : undefined
  const budgetBasis = contextWindowStatus === 'known' ? 'context_window' : 'unknown'
  const ratio = contextWindowTokens > 0
    ? estimatedProviderPromptTokens / contextWindowTokens
    : 0
  const percentLabel = budgetBasis === 'unknown' ? 'unknown' : formatPercentLabel(ratio)
  const percent = Math.max(0, Math.min(999, Math.round(ratio * 100)))
  const tone = budgetBasis === 'unknown'
    ? 'unknown'
    : ratio >= 0.85 ? 'critical' : ratio >= 0.65 ? 'warn' : 'safe'
  const contextWindowLabel = contextWindowStatus === 'known'
    ? formatTokenCount(contextWindowTokens)
    : 'unknown'
  const shortLabel = `${input.label?.trim() || 'Provider context'} ${formatTokenCount(estimatedProviderPromptTokens)}/${contextWindowLabel} (${percentLabel})`
  const tooltip = [
    input.tooltipDetail?.trim() || 'Estimated from provider-visible messages, synthetic runtime tool results, system prompt, and live tool schema.',
    `usageSource=${usageSource}`,
    `budgetBasis=${budgetBasis}`,
    `contextWindowSource=${contextWindowSource}`,
    ...(contextWindowStatus === 'known'
      && advertisedContextWindowTokens
      && advertisedContextWindowTokens > contextWindowTokens
      ? [`advertisedContextWindow=${formatTokenCount(advertisedContextWindowTokens)}`]
      : []),
    `messages=${formatTokenCount(messageEstimate.visibleMessageTokens)}`,
    `runtimeTools=${formatTokenCount(messageEstimate.runtimeSyntheticToolResultTokens)}`,
    `nativeTools=${formatTokenCount(messageEstimate.nativeToolResultTokens)}`,
    `system=${formatTokenCount(systemPromptTokens)}`,
    `toolsSchema=${formatTokenCount(liveToolsSchemaTokens)}`,
    `compaction=${formatTokenCount(messageEstimate.compactionSummaryTokens)}`,
    ...(input.runtimeContextBudget
      ? [
          `historyBudget=${formatTokenCount(input.runtimeContextBudget.availableHistoryBudgetTokens)}`,
        ]
      : []),
    ...(providerUsageAnchorTokens === undefined
      ? []
      : [`usageAnchor=${formatTokenCount(providerUsageAnchorTokens)}:${providerUsageAnchorSource}:${providerUsageAnchorMode}`]),
  ].join(' | ')

  return {
    ...messageEstimate,
    ...(imageTokenEstimates.length > 0 ? { imageTokenEstimates } : {}),
    systemPromptTokens,
    liveToolsSchemaTokens,
    activeWorksetTokens,
    estimatedProviderPromptTokens,
    estimatedHistoryTokens,
    contextWindowTokens,
    contextWindowStatus,
    ...(contextWindowStatus === 'known'
      && advertisedContextWindowTokens
      && advertisedContextWindowTokens > contextWindowTokens
      ? { advertisedContextWindowTokens }
      : {}),
    contextWindowSource,
    ...(availableHistoryBudgetTokens !== undefined ? { availableHistoryBudgetTokens } : {}),
    budgetBasis,
    ...(input.runtimeContextBudget ? { runtimeContextBudget: input.runtimeContextBudget } : {}),
    usageSource,
    ratio,
    percent,
    percentLabel,
    tone,
    shortLabel,
    tooltip,
  }
}
