// SPDX-License-Identifier: MPL-2.0
/**
 * Whitelist for provider/UI message metadata carried by typed `message_metadata`.
 * Execution facts must stay in tool_call/tool_result/runtime event channels.
 */
import type { ProviderReasoningDiagnosticMetadata } from './providerReasoningDiagnosticMetadata'
import { normalizeCacheWritesByTtl, type CacheUsage } from './cacheUsage'
import { normalizeProviderRecoveryState, type ProviderRecoveryState } from './providerRecovery'
import { normalizeProjectMemoryState, type ProjectMemoryState } from '../workspace/projectMemory'
import { normalizeProviderHostedSearchAuthorizationMetadata, type ProviderHostedSearchAuthorizationMetadata } from './providerHostedSearchAuthorization'
import { normalizeProviderWebCitations, type ProviderWebCitations } from './providerWebCitations'
import { projectWebSources, type WebSource } from '../runtime/readback/webSources'
import {
  normalizeProviderActivities, normalizeProviderTurnOutcome, normalizeProviderHostedActivityCounts, normalizeProviderReportedUsage,
  type ProviderActivity, type ProviderTurnOutcome, type ProviderHostedActivityCounts, type ProviderReportedUsage,
} from './providerActivity'
import {
  buildContextWindowCapabilityIdentity,
  normalizeProviderStructuredToolsCapabilityProjection,
  type CanonicalContextWindowSource,
  type ContextWindowCapabilityIdentity,
  type ContextWindowStatus,
} from './modelCapabilities'
import type { ProviderStructuredToolsCapabilityProjection } from './providerStructuredToolsCapability'
import {
  PROVIDER_INPUT_TOKEN_COUNT_SOURCES,
  type ProviderInputTokenCountSource,
} from './providerTokenCountSource'

export interface ProviderStatsMetadata {
  source?: string
  summary?: string
  reasonCode?: string
  phase?: string
  provider?: string
  model?: string
  backendType?: string
  requestId?: string
  requestedProvider?: string
  requestedModel?: string
  requestedBackendType?: string
  runtimeAdapter?: string
  runtimeTransport?: string
  runtimeStatus?: string
  toolSurfaceStatus?: string
  runtimeCommands?: number
  sharedRuntimeVisible?: string
  status?: string
  toolCalls?: number
  durationMs?: number
  totalTokens?: number
  inputTokens?: number
  outputTokens?: number
  cachedInputTokens?: number
  cacheReadInputTokens?: number
  cacheCreationInputTokens?: number
  cacheWriteInputTokens?: number
  reasoningTokens?: number
  cacheMissInputTokens?: number
  models?: string[]
}

export interface ProviderTokenUsageMetadata {
  /** Canonical full prompt input, including any cache-read/creation buckets. */
  inputTokens?: number
  /** Canonical model output, including reasoning when the protocol reports it as a subset. */
  outputTokens?: number
  cacheReadInputTokens?: number
  /** Only present for a partial set of paired cache observations. */
  cacheMeasuredInputTokens?: number
  cacheCreationInputTokens?: number
  cacheWriteInputTokens?: number
  cacheWriteTokensByTtl?: CacheUsage['writes']
  reasoningTokens?: number
  totalTokens?: number
}

export interface ProviderModelUsageMetadata extends ProviderTokenUsageMetadata {
  modelCalls?: number
  contextWindowTokens?: number
  maxOutputTokens?: number
  costUsd?: number
  costUsdTicks?: number
}

export type ProviderUsageScope = 'request' | 'turn' | 'operation' | 'session' | 'cumulative'
export type ProviderUsageRawInputTokenSemantics =
  | 'includes_cache_read_and_creation'
  | 'excludes_cache_read_and_creation'
  | 'provider_defined'
export type ProviderUsageRawOutputTokenSemantics =
  | 'includes_reasoning'
  | 'excludes_reasoning'
  | 'provider_defined'
export type ProviderUsageTotalTokenSemantics =
  | 'input_plus_output'
  | 'disjoint_prompt_buckets_plus_output'
  | 'provider_reported'
export type ProviderUsageLiveContextSemantics = 'current_request_input'
export type ProviderUsageEventSemantics = 'final_snapshot' | 'cumulative_snapshot' | 'delta'
export type ProviderRequestKind = 'session_start' | 'turn_start' | 'continuation' | 'retry'

/** One observed Provider request, retained independently from the turn total. */
export interface ProviderRequestUsageMetadata extends ProviderTokenUsageMetadata {
  requestSequence: number
  /** Host observation of model_started, used to assign multi-day turns to dates. */
  startedAt?: number
  providerRequestId?: string
  provider?: string
  model?: string
  requestKind?: ProviderRequestKind
  afterCompaction?: boolean
  /** Local wire-prefix comparison for this request, not a Provider miss reason. */
  cacheAttribution?: ProviderCacheAttributionMetadata
}

/**
 * Canonical provider usage contract. `liveContextTokens` is the only field in
 * this contract that is authoritative for live context accounting. Generic
 * totals and cumulative ledgers are billing/display facts, never prompt anchors.
 */
export interface ProviderUsageMetadata extends ProviderTokenUsageMetadata {
  source: string
  scope: ProviderUsageScope
  provider?: string
  model?: string
  /** Host-local sequence for one provider request within the enclosing turn. */
  requestSequence?: number
  /** Provider- or Host-authored identity for one provider request. */
  providerRequestId?: string
  /** Declares whether this event replaces a snapshot or contributes a delta. */
  usageEventSemantics?: ProviderUsageEventSemantics
  requestKind?: ProviderRequestKind
  afterCompaction?: boolean
  rawInputTokenSemantics: ProviderUsageRawInputTokenSemantics
  rawOutputTokenSemantics: ProviderUsageRawOutputTokenSemantics
  totalTokenSemantics: ProviderUsageTotalTokenSemantics
  liveContextTokens?: number
  liveContextSemantics?: ProviderUsageLiveContextSemantics
  last?: ProviderTokenUsageMetadata
  cumulative?: ProviderTokenUsageMetadata
  /** Observed request snapshots; missing cache measurements stay unknown. */
  requests?: ProviderRequestUsageMetadata[]
  modelUsage?: Record<string, ProviderModelUsageMetadata>
  /** Bounded, JSON-safe provider fields retained for protocol diagnosis. */
  raw?: Record<string, unknown>
}

export interface ResponsesWebSocketSample {
  /** Host-generated connection generation; contains no endpoint or credential. */
  connectionId: string
  mode: 'full' | 'delta' | 'automatic'
  reason: 'no_previous_response' | 'options_changed' | 'history_changed' | 'context_changed' | 'matched' | 'steered'
  fullInputItems: number
  sentInputItems: number
  /** Send to first response event, excluding connect time. */
  firstResponseEventMs?: number
}

/** Selected HBS tiers. A change alone does not establish why the provider hit or missed. */
export interface ReasoningTierChange {
  from: typeof PROVIDER_REASONING_TIERS[number]
  to: typeof PROVIDER_REASONING_TIERS[number]
  previousCacheMeasuredInputTokens?: number
  previousCacheReadInputTokens?: number
}

export function normalizeReasoningTierChange(value: unknown): ReasoningTierChange | undefined {
  if (!isRecord(value)) return undefined
  const from = readEnum(value.from, PROVIDER_REASONING_TIERS)
  const to = readEnum(value.to, PROVIDER_REASONING_TIERS)
  if (!from || !to || from === to) return undefined
  const measured = value.previousCacheMeasuredInputTokens
  const cached = value.previousCacheReadInputTokens
  if (typeof measured !== 'number' || !Number.isSafeInteger(measured)
    || typeof cached !== 'number' || !Number.isSafeInteger(cached) || cached < 0 || cached > measured) return { from, to }
  return { from, to, previousCacheMeasuredInputTokens: measured, previousCacheReadInputTokens: cached }
}

export interface ProviderCacheAttributionMetadata {
  source: 'chat_dispatch_system_prompt' | 'chat_dispatch_provider_payload'
  cacheMissInputTokens?: number
  cacheMissInputTokensSource?: 'provider_reported' | 'derived_from_input_minus_cache_read'
  cachedInputTokens?: number
  cacheCreationInputTokens?: number
  inputTokens?: number
  cacheMissRatio?: number
  cacheReadRatio?: number
  expectedStableThrough?: number
  changedSystemPromptBlockIds?: string[]
  stablePrefixBlockIds?: string[]
  firstDifferentSection?: 'tools' | 'system' | 'messages' | 'provider_options'
  firstDifferentMessageIndex?: number
  firstDifferentMessageRole?: string
  messagePrefixStatus?: 'append_only' | 'rewritten'
  websocket?: ResponsesWebSocketSample
  previousSectionHash?: string
  currentSectionHash?: string
  previousMessageHash?: string
  currentMessageHash?: string
  /** Final request cache key hash; absent means this wire field was not observed. */
  promptCacheKeyHash?: string
  /** Final request options hash, excluding message/system content, tools, and cache key. */
  wireOptionsHash?: string
  /** Changes compared with the previous observed request on this session and model route. */
  previousWireRequestObserved?: boolean
  changedWireOptionKeys?: string[]
  wireOptionsChanged?: boolean
  promptCacheKeyChanged?: boolean
  previousRouteRequestIntervalMs?: number
  previousRouteInputTokens?: number
  reasoningTierChange?: ReasoningTierChange
  /** Previous measured input less the part covered by this request's cache reads, floored at zero. */
  unreusedPreviousInputTokens?: number
}

/** Only protocol field names enter diagnostics. Extension-defined names and values stay private. */
const cacheDiagnosticWireOptions = new Set([
  'model', 'stream', 'stream_options', 'store', 'previous_response_id', 'previous_interaction_id',
  'continuation_token', 'anthropic_version',
  'reasoning', 'reasoning_effort', 'thinking', 'enable_thinking', 'thinking_budget', 'extra_body', 'image',
  'generationConfig', 'generation_config', 'safetySettings',
  'toolConfig', 'tool_config', 'tool_choice', 'parallel_tool_calls', 'max_output_tokens', 'max_tokens',
  'max_completion_tokens', 'temperature', 'top_p', 'top_k', 'frequency_penalty', 'presence_penalty',
  'stop', 'stop_sequences', 'service_tier', 'serviceTier', 'speed',
  'cache_control',
  'prompt_cache_options', 'prompt_cache_retention', 'cachedContent', 'cached_content', 'response_format', 'response_modalities',
  'response_mime_type', 'text', 'include', 'metadata', 'client_metadata', 'context_management', 'output_config',
])

export function cacheDiagnosticWireOptionName(key: string): string {
  return cacheDiagnosticWireOptions.has(key) ? key : 'other'
}

export interface ProviderDispatchRecordMetadata {
  source: 'chat_dispatch' | 'openai_compatible' | 'openai_responses' | 'anthropic_messages' | 'google_generate_content' | 'google_interactions'
  stage: 'request' | 'context_retry'
  providerHistorySource?: 'persisted-merged' | 'store-only' | 'store-page-fallback'
  model?: string
  provider?: string
  backendType?: string
  contextWindowIdentity?: ContextWindowCapabilityIdentity
  operation?: string
  estimatedPromptTokens?: number
  /** Provenance of estimatedPromptTokens; component splits remain local diagnostics. */
  tokenCountSource?: ProviderInputTokenCountSource
  systemPromptTokens?: number
  toolsSchemaTokens?: number
  visibleMessageTokens?: number
  contextWindowTokens?: number
  maxTokensSent?: number
  historyMessageCount?: number
  retainedMessageCount?: number
  firstMessageId?: string
  lastMessageId?: string
  compacted?: boolean
  contextRetryUsed?: boolean
  originalMessageCount?: number
  retryMessageCount?: number
  omittedMessageCount?: number
  requestSerializedMessageChars?: number
  requestToolCallCount?: number
  requestHostedItemCount?: number
  requestDeclaredHostedToolCount?: number
  requestMessagesHash?: string
  requestSystemHash?: string
  requestToolsHash?: string
}

export interface ProviderContextAccountingMetadata {
  source: 'chat_handler'
  stage: 'request' | 'usage' | 'context_retry'
  providerHistorySource?: 'persisted-merged' | 'store-only' | 'store-page-fallback'
  provider?: string
  model?: string
  backendType?: string
  requestId?: string
  /** Main observation time; separates pre-checkpoint accounting from retained text. */
  observedAt?: number
  contextWindowIdentity?: ContextWindowCapabilityIdentity
  assistantDeltaCoverage?: 'whole_message' | 'unbounded_tool_loop'
  estimatedPromptTokens?: number
  /** Provenance of estimatedPromptTokens or anchorTokens, according to stage. */
  tokenCountSource?: ProviderInputTokenCountSource
  anchorTokens?: number
  systemPromptTokens?: number
  toolsSchemaTokens?: number
  visibleMessageTokens?: number
  contextWindowTokens?: number
  historyMessageCount?: number
  retainedMessageCount?: number
  compacted?: boolean
  contextRetryUsed?: boolean
  originalMessageCount?: number
  retryMessageCount?: number
}

export interface RuntimeContextBudgetMetadata {
  version: 1
  source: 'chat_handler'
  contextWindowTokens: number
  inputBudgetTokens?: number
  effectiveInputBudgetTokens?: number
  baseContextWindowTokens?: number
  autoCompactTriggerTokens?: number
  autoCompactHistoryTriggerTokens?: number
  contextWindowStatus: ContextWindowStatus
  contextWindowSource: CanonicalContextWindowSource | 'unknown'
  contextWindowIdentity?: ContextWindowCapabilityIdentity
  availableHistoryBudgetTokens: number
  overheadTokens: number
  estimatedHistoryTokens: number
  estimatedPromptTokens: number
  systemPromptTokenEstimate: number
  liveToolsSchemaTokenEstimate: number
  providerHistoryOwnership?: 'host_full' | 'provider_thread'
  reasoningTier?: 'off' | 'low' | 'mid' | 'high' | 'xhigh' | 'max'
  toolSurfacePlanMode?: boolean
}

export interface ProviderToolResultOptimizationCallMetadata {
  callId: string
  toolName: string
  modelTurn: number
  beforeBytes: number
  afterBytes: number
  beforeEstimatedTokens: number
  afterEstimatedTokens: number
}

/**
 * Cumulative accounting for tool results that the Direct API result projector
 * actually truncated. This is Provider payload optimization, not conversation
 * context compaction; absence means no truncation evidence was produced.
 */
export interface ProviderToolResultOptimizationMetadata {
  version: 1
  source: 'direct_api_tool_result_projection'
  callCount: number
  beforeBytes: number
  afterBytes: number
  beforeEstimatedTokens: number
  afterEstimatedTokens: number
  /** Bounded call references; aggregate counters cover all `callCount` calls. */
  calls: ProviderToolResultOptimizationCallMetadata[]
}

export interface MessageContextCompactionFold {
  id?: string
  segmentId?: string
  title?: string
  summary?: string
  retained?: string[]
  omitted?: string[]
  recoveryPoints?: string[]
  decisions?: string[]
  risks?: string[]
  nextSteps?: string[]
  files?: string[]
  refs?: string[]
  channel?: string
  trigger?: string
  createdAt?: string
  sourceMessageCount?: number
  sourceProjection?: 'tool_results'
  retainedMessageCount?: number
  sourceTokens?: number
  summaryTokens?: number
  replacementTokens?: number
  savedTokens?: number
  durationMs?: number
}

export type ContextCompactionTelemetryTrigger =
  | 'manual'
  | 'proactive'
  | 'overflow_retry'
  | 'auto_budget'
export type ContextCompactionTelemetryOutcome = 'succeeded' | 'skipped' | 'failed'
export type ContextCompactionCheckpointStatus =
  | 'persisted'
  | 'failed'
  | 'not_attempted'
  | 'unavailable'

export interface ContextCompactionTelemetryTokenStats {
  inputTokensBefore?: number
  inputTokensAfter?: number
  sourceTokens?: number
  retainedTokens?: number
  summaryTokens?: number
}

/**
 * The summary request usage is deliberately narrower than ProviderUsageMetadata:
 * only counters and request identity may cross the metadata boundary. Prompt and
 * generated summary bodies are never telemetry.
 */
export interface ContextCompactionSummaryUsageMetadata extends ProviderTokenUsageMetadata {
  requestSequence?: number
  providerRequestId?: string
  usageEventSemantics?: ProviderUsageEventSemantics
}

export interface ContextCompactionTelemetryMetadata {
  attemptId: string
  segmentId?: string
  trigger: ContextCompactionTelemetryTrigger
  outcome: ContextCompactionTelemetryOutcome
  failureReason?: string
  tokenStats?: ContextCompactionTelemetryTokenStats
  durationMs?: number
  checkpointStatus: ContextCompactionCheckpointStatus
  firstPostInputTokens?: number
  summaryUsage?: ContextCompactionSummaryUsageMetadata
}

export interface CodexTurnPlanMetadata {
  source: 'codex_turn_plan'
  explanation?: string | null
  plan: Array<{
    step: string
    status: string
  }>
}

export type ProviderCredentialRoutingMetadata = {
  provider: string
  credentialId: string
  reason: 'fixed' | 'sticky' | 'preferred' | 'round_robin' | 'low_quota' | 'all_low' | 'failover'
} | {
  provider: string
  credentialId?: string
  reason: 'unavailable'
}

export interface ProviderMessageMetadata extends Record<string, unknown> {
  imagePreparation?: ProviderImagePreparationMetadata
  providerCredentialRouting?: ProviderCredentialRoutingMetadata
  providerActivities?: readonly ProviderActivity[]
  openaiCacheDiagnostics?: { status: string; reason?: string; comparison_reusable_tokens?: number; cache_missed_tokens?: number }
  openaiReasoningDeadline?: string
  openaiAudioSeconds?: number
  openaiAudioEstimatedTokens?: number
  openaiAudioInputTokens?: number
  providerVisitedSources?: readonly WebSource[]
  providerHostedActivityCounts?: ProviderHostedActivityCounts
  providerReportedUsage?: ProviderReportedUsage
  turnOutcome?: ProviderTurnOutcome
  retryCheckpointId?: string
  retryOf?: string
  providerHostedSearchAuthorization?: ProviderHostedSearchAuthorizationMetadata
  providerWebCitations?: ProviderWebCitations
  providerStats?: ProviderStatsMetadata
  providerSafetyBuffering?: boolean | null
  /** Transient renderer projection only. Excluded from normalized history and provider replay. */
  providerThinkingTitle?: string | null
  hasCompletedToolSteps?: boolean
  providerRecovery?: ProviderRecoveryState | null
  projectMemory?: ProjectMemoryState
  providerUsage?: ProviderUsageMetadata
  providerCacheAttribution?: ProviderCacheAttributionMetadata
  providerDispatchRecord?: ProviderDispatchRecordMetadata
  contextAccounting?: ProviderContextAccountingMetadata
  runtimeContextBudget?: RuntimeContextBudgetMetadata
  providerToolResultOptimization?: ProviderToolResultOptimizationMetadata
  providerReasoningDiagnostic?: ProviderReasoningDiagnosticMetadata
  contextCompactionFold?: MessageContextCompactionFold
  contextCompactionFolds?: MessageContextCompactionFold[]
  contextCompactionTelemetry?: ContextCompactionTelemetryMetadata
  codexTurnPlan?: CodexTurnPlanMetadata
  providerStructuredToolsCapability?: ProviderStructuredToolsCapabilityProjection
}

export interface ProviderImagePreparationMetadata {
  source: 'hbs'
  originalsRetained: true
  count: number
  originalBytes: number
  sentBytes: number
}

export function normalizeProviderImagePreparationMetadata(value: unknown): ProviderImagePreparationMetadata | undefined {
  if (!isRecord(value) || value.source !== 'hbs' || value.originalsRetained !== true) return undefined
  const { count, originalBytes, sentBytes } = value
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count <= 0
      || typeof originalBytes !== 'number' || !Number.isSafeInteger(originalBytes) || originalBytes <= 0
      || typeof sentBytes !== 'number' || !Number.isSafeInteger(sentBytes) || sentBytes <= 0) return undefined
  return { source: 'hbs', originalsRetained: true, count, originalBytes, sentBytes }
}

const MAX_TEXT_LENGTH = 512
const MAX_LIST_ITEMS = 24
const MAX_MODEL_ITEMS = 12
const MAX_PLAN_ITEMS = 24

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function readString(value: unknown, maxLength = MAX_TEXT_LENGTH): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.length > maxLength ? trimmed.slice(0, maxLength) : trimmed
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function readNumberInRange(value: unknown, min: number, max: number): number | undefined {
  const number = readNumber(value)
  return number !== undefined && number >= min && number <= max ? number : undefined
}

function readContextCompactionSummary(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return value.trim() ? value : undefined
}

function readSafeIntegerInRange(value: unknown, min: number, max: number): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max
    ? value as number
    : undefined
}

function readBoundedIdentifier(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed && trimmed.length <= maxLength ? trimmed : undefined
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function readEnum<const T extends readonly string[]>(value: unknown, allowed: T): T[number] | undefined {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? value as T[number]
    : undefined
}

function readStringList(value: unknown, limit = MAX_LIST_ITEMS): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const items = value
    .map((item) => readString(item))
    .filter((item): item is string => Boolean(item))
    .slice(0, limit)
  return items.length > 0 ? items : undefined
}

function assignString(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  key: string,
  maxLength = MAX_TEXT_LENGTH,
) {
  const value = readString(source[key], maxLength)
  if (value !== undefined) {
    target[key] = value
  }
}

function assignIdentity(target: Record<string, unknown>, source: Record<string, unknown>, key: string) {
  const value = source[key]
  if (typeof value === 'string' && value.trim()) target[key] = value
}

function assignNumber(target: Record<string, unknown>, source: Record<string, unknown>, key: string) {
  const value = readNumber(source[key])
  if (value !== undefined) {
    target[key] = value
  }
}

function assignBoolean(target: Record<string, unknown>, source: Record<string, unknown>, key: string) {
  const value = readBoolean(source[key])
  if (value !== undefined) {
    target[key] = value
  }
}

export function normalizeProviderStatsMetadata(value: unknown): ProviderStatsMetadata | undefined {
  if (!isRecord(value)) return undefined

  const stats: ProviderStatsMetadata = {}
  for (const key of [
    'source',
    'summary',
    'reasonCode',
    'phase',
    'provider',
    'model',
    'backendType',
    'requestId',
    'requestedProvider',
    'requestedModel',
    'requestedBackendType',
    'runtimeAdapter',
    'runtimeTransport',
    'runtimeStatus',
    'toolSurfaceStatus',
    'sharedRuntimeVisible',
    'status',
  ]) {
    assignString(stats as Record<string, unknown>, value, key)
  }

  const runtimeCommandsNumber = readNumber(value.runtimeCommands)
  if (runtimeCommandsNumber !== undefined) {
    stats.runtimeCommands = runtimeCommandsNumber
  }

  for (const key of [
    'toolCalls',
    'durationMs',
    'totalTokens',
    'inputTokens',
    'outputTokens',
    'cachedInputTokens',
    'cacheReadInputTokens',
    'cacheCreationInputTokens',
    'cacheWriteInputTokens',
    'reasoningTokens',
    'cacheMissInputTokens',
  ]) {
    assignNumber(stats as Record<string, unknown>, value, key)
  }

  const models = readStringList(value.models, MAX_MODEL_ITEMS)
  if (models) {
    stats.models = models
  }

  return Object.keys(stats).length > 0 ? stats : undefined
}

const PROVIDER_USAGE_SCOPES = ['request', 'turn', 'operation', 'session', 'cumulative'] as const
const PROVIDER_USAGE_RAW_INPUT_SEMANTICS = [
  'includes_cache_read_and_creation',
  'excludes_cache_read_and_creation',
  'provider_defined',
] as const
const PROVIDER_USAGE_RAW_OUTPUT_SEMANTICS = [
  'includes_reasoning',
  'excludes_reasoning',
  'provider_defined',
] as const
const PROVIDER_USAGE_TOTAL_SEMANTICS = [
  'input_plus_output',
  'disjoint_prompt_buckets_plus_output',
  'provider_reported',
] as const
const PROVIDER_USAGE_LIVE_CONTEXT_SEMANTICS = ['current_request_input'] as const
const PROVIDER_USAGE_EVENT_SEMANTICS = ['final_snapshot', 'cumulative_snapshot', 'delta'] as const
const PROVIDER_REQUEST_KINDS = ['session_start', 'turn_start', 'continuation', 'retry'] as const
const PROVIDER_USAGE_TOKEN_FIELDS = [
  'inputTokens',
  'outputTokens',
  'cacheReadInputTokens',
  'cacheMeasuredInputTokens',
  'cacheCreationInputTokens',
  'cacheWriteInputTokens',
  'reasoningTokens',
  'totalTokens',
] as const
const MAX_PROVIDER_USAGE_TOKENS = Number.MAX_SAFE_INTEGER
const MAX_PROVIDER_USAGE_MODELS = 24
const MAX_PROVIDER_USAGE_RAW_KEYS = 48
const MAX_PROVIDER_USAGE_RAW_DEPTH = 4
const MAX_PROVIDER_REQUEST_ID_LENGTH = 256

function normalizeProviderTokenUsageMetadata(value: unknown): ProviderTokenUsageMetadata | undefined {
  if (!isRecord(value)) return undefined
  const usage: ProviderTokenUsageMetadata = {}
  for (const key of PROVIDER_USAGE_TOKEN_FIELDS) {
    // Keep legacy rounded totals, but never turn fractional cache counters into reported zeroes.
    const number = readNumberInRange(value[key], 0, MAX_PROVIDER_USAGE_TOKENS)
    if (number !== undefined && (!key.startsWith('cache') || Number.isSafeInteger(number))) usage[key] = Math.floor(number)
  }
  if (value.cacheMeasuredInputTokens !== undefined && usage.cacheMeasuredInputTokens === undefined) delete usage.cacheReadInputTokens
  const writes = normalizeCacheWritesByTtl(value.cacheWriteTokensByTtl)
  if (writes) usage.cacheWriteTokensByTtl = writes
  return Object.keys(usage).length > 0 ? usage : undefined
}

export function normalizeProviderRequestUsageMetadata(value: unknown): ProviderRequestUsageMetadata | undefined {
  if (!isRecord(value)) return undefined
  const requestSequence = readSafeIntegerInRange(value.requestSequence, 1, Number.MAX_SAFE_INTEGER)
  if (requestSequence === undefined) return undefined
  const usage: ProviderRequestUsageMetadata = {
    requestSequence,
    ...normalizeProviderTokenUsageMetadata(value),
  }
  const startedAt = readNumberInRange(value.startedAt, 0, Number.MAX_SAFE_INTEGER)
  if (startedAt !== undefined) usage.startedAt = Math.floor(startedAt)
  const providerRequestId = readBoundedIdentifier(value.providerRequestId, MAX_PROVIDER_REQUEST_ID_LENGTH)
  if (providerRequestId) usage.providerRequestId = providerRequestId
  const provider = readString(value.provider, 128)
  if (provider) usage.provider = provider
  const model = readString(value.model, 256)
  if (model) usage.model = model
  const requestKind = readEnum(value.requestKind, PROVIDER_REQUEST_KINDS)
  if (requestKind) usage.requestKind = requestKind
  if (typeof value.afterCompaction === 'boolean') usage.afterCompaction = value.afterCompaction
  const cacheAttribution = normalizeProviderCacheAttributionMetadata(value.cacheAttribution)
  if (cacheAttribution) usage.cacheAttribution = cacheAttribution
  return usage
}

function normalizeProviderModelUsageMetadata(value: unknown): ProviderModelUsageMetadata | undefined {
  if (!isRecord(value)) return undefined
  const usage: ProviderModelUsageMetadata = {
    ...normalizeProviderTokenUsageMetadata(value),
  }
  for (const key of ['modelCalls', 'contextWindowTokens', 'maxOutputTokens', 'costUsdTicks'] as const) {
    const number = readNumberInRange(value[key], 0, MAX_PROVIDER_USAGE_TOKENS)
    if (number !== undefined) usage[key] = Math.floor(number)
  }
  const costUsd = readNumberInRange(value.costUsd, 0, Number.MAX_SAFE_INTEGER)
  if (costUsd !== undefined) usage.costUsd = costUsd
  return Object.keys(usage).length > 0 ? usage : undefined
}

function normalizeProviderUsageRawValue(value: unknown, depth = 0): unknown {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') return value.slice(0, MAX_TEXT_LENGTH)
  if (depth >= MAX_PROVIDER_USAGE_RAW_DEPTH) return undefined
  if (Array.isArray(value)) {
    return value
      .slice(0, MAX_LIST_ITEMS)
      .map((entry) => normalizeProviderUsageRawValue(entry, depth + 1))
      .filter((entry) => entry !== undefined)
  }
  if (!isRecord(value)) return undefined
  const result: Record<string, unknown> = {}
  let visitedKeys = 0
  for (const rawKey in value) {
    if (!Object.hasOwn(value, rawKey)) continue
    if (visitedKeys >= MAX_PROVIDER_USAGE_RAW_KEYS) break
    visitedKeys += 1
    const key = rawKey.slice(0, 128)
    const normalized = normalizeProviderUsageRawValue(value[rawKey], depth + 1)
    if (normalized !== undefined) result[key] = normalized
  }
  return Object.keys(result).length > 0 ? result : undefined
}

export function normalizeProviderUsageMetadata(value: unknown): ProviderUsageMetadata | undefined {
  if (!isRecord(value)) return undefined
  const source = readString(value.source, 128)
  const scope = readEnum(value.scope, PROVIDER_USAGE_SCOPES)
  const rawInputTokenSemantics = readEnum(value.rawInputTokenSemantics, PROVIDER_USAGE_RAW_INPUT_SEMANTICS)
  const rawOutputTokenSemantics = readEnum(value.rawOutputTokenSemantics, PROVIDER_USAGE_RAW_OUTPUT_SEMANTICS)
  const totalTokenSemantics = readEnum(value.totalTokenSemantics, PROVIDER_USAGE_TOTAL_SEMANTICS)
  if (!source || !scope || !rawInputTokenSemantics || !rawOutputTokenSemantics || !totalTokenSemantics) {
    return undefined
  }

  const usage: ProviderUsageMetadata = {
    source,
    scope,
    rawInputTokenSemantics,
    rawOutputTokenSemantics,
    totalTokenSemantics,
    ...normalizeProviderTokenUsageMetadata(value),
  }
  const provider = readString(value.provider, 128)
  if (provider) usage.provider = provider
  const model = readString(value.model, 256)
  if (model) usage.model = model

  const requestSequence = readSafeIntegerInRange(value.requestSequence, 0, Number.MAX_SAFE_INTEGER)
  if (requestSequence !== undefined) usage.requestSequence = requestSequence
  const providerRequestId = readBoundedIdentifier(value.providerRequestId, MAX_PROVIDER_REQUEST_ID_LENGTH)
  if (providerRequestId) usage.providerRequestId = providerRequestId
  const usageEventSemantics = readEnum(value.usageEventSemantics, PROVIDER_USAGE_EVENT_SEMANTICS)
  if (usageEventSemantics) usage.usageEventSemantics = usageEventSemantics
  const requestKind = readEnum(value.requestKind, PROVIDER_REQUEST_KINDS)
  if (requestKind) usage.requestKind = requestKind
  if (typeof value.afterCompaction === 'boolean') usage.afterCompaction = value.afterCompaction

  const liveContextTokens = readNumberInRange(value.liveContextTokens, 0, MAX_PROVIDER_USAGE_TOKENS)
  const liveContextSemantics = readEnum(value.liveContextSemantics, PROVIDER_USAGE_LIVE_CONTEXT_SEMANTICS)
  if (liveContextTokens !== undefined && liveContextSemantics) {
    usage.liveContextTokens = Math.floor(liveContextTokens)
    usage.liveContextSemantics = liveContextSemantics
  }

  const last = normalizeProviderTokenUsageMetadata(value.last)
  if (last) usage.last = last
  const cumulative = normalizeProviderTokenUsageMetadata(value.cumulative)
  if (cumulative) usage.cumulative = cumulative
  if (Array.isArray(value.requests)) {
    const requests = value.requests
      .map(normalizeProviderRequestUsageMetadata)
      .filter((request): request is ProviderRequestUsageMetadata => request !== undefined)
    if (requests.length > 0) usage.requests = requests
  }
  reconcileProviderTurnCacheCounters(usage)

  if (isRecord(value.modelUsage)) {
    const modelUsage: Record<string, ProviderModelUsageMetadata> = {}
    let visitedModels = 0
    for (const rawModel in value.modelUsage) {
      if (!Object.hasOwn(value.modelUsage, rawModel)) continue
      if (visitedModels >= MAX_PROVIDER_USAGE_MODELS) break
      visitedModels += 1
      const normalized = normalizeProviderModelUsageMetadata(value.modelUsage[rawModel])
      const modelName = readString(rawModel, 256)
      if (modelName && normalized) modelUsage[modelName] = normalized
    }
    if (Object.keys(modelUsage).length > 0) usage.modelUsage = modelUsage
  }

  const raw = normalizeProviderUsageRawValue(value.raw)
  if (isRecord(raw)) usage.raw = raw
  return usage
}

/** A turn cache total is known only when every contributing request reported its bucket. */
export function reconcileProviderTurnCacheCounters(usage: ProviderUsageMetadata): void {
  if (usage.scope !== 'turn' || !usage.requests?.length) return
  // These details describe individual requests. Never present the final hop as the entire turn.
  delete usage.cacheWriteTokensByTtl
  delete usage.cacheMeasuredInputTokens
  const lastSequence = usage.requestSequence ?? usage.requests.length
  const complete = usage.requests.length === lastSequence
    && new Set(usage.requests.map(request => request.requestSequence)).size === lastSequence
    && usage.requests.every(request => request.requestSequence <= lastSequence)
  for (const key of ['inputTokens', 'cacheReadInputTokens', 'cacheWriteInputTokens', 'cacheCreationInputTokens'] as const) {
    let total: number | undefined = complete ? 0 : undefined
    for (const request of usage.requests) {
      const count = request[key]
      if (total === undefined || count === undefined || key === 'cacheReadInputTokens' && request.cacheMeasuredInputTokens !== undefined) {
        total = undefined
        break
      }
      total += count
    }
    if (total === undefined) {
      delete usage[key]
      if (usage.cumulative) delete usage.cumulative[key]
    } else {
      usage[key] = total
      if (usage.cumulative) usage.cumulative[key] = total
    }
  }
}

function replaceCacheMeasurements<K extends string>(
  target: Partial<Record<NoInfer<K>, number>>,
  values: Record<K, number | undefined>,
  existingOnly = false,
): void {
  for (const key in values) {
    if (existingOnly && !Object.hasOwn(target, key)) continue
    const value = values[key]
    if (value === undefined) delete target[key]
    else target[key] = value
  }
}

/** Apply the accepted usage snapshot to live and persisted cache diagnostics. */
export function reconcileProviderCacheStats(
  usage: ProviderUsageMetadata,
  stats?: ProviderStatsMetadata,
  attribution?: Partial<ProviderCacheAttributionMetadata>,
): void {
  const { inputTokens, cacheReadInputTokens, cacheWriteInputTokens, cacheCreationInputTokens } = usage
  const validPair = usage.cacheMeasuredInputTokens === undefined
    && inputTokens !== undefined && cacheReadInputTokens !== undefined && cacheReadInputTokens <= inputTokens
  const cacheMissInputTokens = validPair ? inputTokens - cacheReadInputTokens : undefined
  const hasDenominator = validPair && inputTokens > 0
  if (stats) {
    replaceCacheMeasurements(stats, {
      inputTokens, cachedInputTokens: cacheReadInputTokens, cacheReadInputTokens,
      cacheWriteInputTokens, cacheCreationInputTokens, cacheMissInputTokens,
    }, true)
  }
  if (!attribution) return
  if (cacheMissInputTokens === undefined) delete attribution.cacheMissInputTokensSource
  else if (attribution.cacheMissInputTokens !== cacheMissInputTokens || attribution.cacheMissInputTokensSource !== 'provider_reported') {
    attribution.cacheMissInputTokensSource = 'derived_from_input_minus_cache_read'
  }
  replaceCacheMeasurements(attribution, {
    inputTokens, cachedInputTokens: cacheReadInputTokens, cacheMissInputTokens,
    cacheCreationInputTokens: cacheCreationInputTokens ?? cacheWriteInputTokens,
    cacheReadRatio: hasDenominator ? cacheReadInputTokens / inputTokens : undefined,
    cacheMissRatio: hasDenominator ? (inputTokens - cacheReadInputTokens) / inputTokens : undefined,
  })
}

const PROVIDER_CACHE_ATTRIBUTION_SOURCES = [
  'chat_dispatch_system_prompt',
  'chat_dispatch_provider_payload',
] as const
const PROVIDER_CACHE_ATTRIBUTION_SECTIONS = [
  'tools',
  'system',
  'messages',
  'provider_options',
] as const
const PROVIDER_CACHE_ATTRIBUTION_MESSAGE_PREFIX_STATUSES = [
  'append_only',
  'rewritten',
] as const
const PROVIDER_CACHE_ATTRIBUTION_MISS_INPUT_TOKEN_SOURCES = [
  'provider_reported',
  'derived_from_input_minus_cache_read',
] as const

export function normalizeProviderCacheAttributionMetadata(
  value: unknown,
): ProviderCacheAttributionMetadata | undefined {
  if (!isRecord(value)) return undefined

  const source = readEnum(value.source, PROVIDER_CACHE_ATTRIBUTION_SOURCES)
  if (!source) return undefined

  const attribution: ProviderCacheAttributionMetadata = { source }
  const ws = value.websocket
  if (isRecord(ws)) {
    const mode = readEnum(ws.mode, ['full', 'delta', 'automatic'] as const)
    const reason = readEnum(ws.reason, ['no_previous_response', 'options_changed', 'history_changed', 'context_changed', 'matched', 'steered'] as const)
    if (typeof ws.connectionId === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(ws.connectionId)
        && mode && reason && typeof ws.fullInputItems === 'number' && Number.isSafeInteger(ws.fullInputItems) && ws.fullInputItems >= 0
        && typeof ws.sentInputItems === 'number' && Number.isSafeInteger(ws.sentInputItems) && ws.sentInputItems >= 0 && ws.sentInputItems <= ws.fullInputItems) {
      attribution.websocket = { connectionId: ws.connectionId, mode, reason, fullInputItems: ws.fullInputItems, sentInputItems: ws.sentInputItems,
        ...(typeof ws.firstResponseEventMs === 'number' && Number.isFinite(ws.firstResponseEventMs) && ws.firstResponseEventMs >= 0 ? { firstResponseEventMs: ws.firstResponseEventMs } : {}) }
    }
  }
  for (const key of [
    'cacheMissInputTokens',
    'cachedInputTokens',
    'cacheCreationInputTokens',
    'inputTokens',
    'expectedStableThrough',
  ]) {
    assignNumber(attribution as unknown as Record<string, unknown>, value, key)
  }

  const cacheMissRatio = readNumberInRange(value.cacheMissRatio, 0, 1)
  if (cacheMissRatio !== undefined) {
    attribution.cacheMissRatio = cacheMissRatio
  }

  const cacheReadRatio = readNumberInRange(value.cacheReadRatio, 0, 1)
  if (cacheReadRatio !== undefined) {
    attribution.cacheReadRatio = cacheReadRatio
  }

  const cacheMissInputTokensSource = readEnum(
    value.cacheMissInputTokensSource,
    PROVIDER_CACHE_ATTRIBUTION_MISS_INPUT_TOKEN_SOURCES,
  )
  if (cacheMissInputTokensSource) {
    attribution.cacheMissInputTokensSource = cacheMissInputTokensSource
  }

  const firstDifferentSection = readEnum(value.firstDifferentSection, PROVIDER_CACHE_ATTRIBUTION_SECTIONS)
  if (firstDifferentSection) {
    attribution.firstDifferentSection = firstDifferentSection
  }

  const firstDifferentMessageIndex = readNumberInRange(value.firstDifferentMessageIndex, 0, 10_000)
  if (firstDifferentMessageIndex !== undefined) {
    attribution.firstDifferentMessageIndex = Math.floor(firstDifferentMessageIndex)
  }

  const messagePrefixStatus = readEnum(
    value.messagePrefixStatus,
    PROVIDER_CACHE_ATTRIBUTION_MESSAGE_PREFIX_STATUSES,
  )
  if (messagePrefixStatus) {
    attribution.messagePrefixStatus = messagePrefixStatus
  }

  if (Array.isArray(value.changedWireOptionKeys)) {
    attribution.changedWireOptionKeys = [...new Set(value.changedWireOptionKeys
      .filter((key): key is string => typeof key === 'string').map(cacheDiagnosticWireOptionName))].sort()
  }
  if (typeof value.promptCacheKeyChanged === 'boolean') attribution.promptCacheKeyChanged = value.promptCacheKeyChanged
  if (typeof value.previousWireRequestObserved === 'boolean') attribution.previousWireRequestObserved = value.previousWireRequestObserved
  if (typeof value.wireOptionsChanged === 'boolean') attribution.wireOptionsChanged = value.wireOptionsChanged
  const tierChange = normalizeReasoningTierChange(value.reasoningTierChange)
  if (tierChange) attribution.reasoningTierChange = tierChange
  for (const key of ['previousRouteRequestIntervalMs', 'previousRouteInputTokens', 'unreusedPreviousInputTokens'] as const) {
    const count = value[key]
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) attribution[key] = count
  }

  assignString(attribution as unknown as Record<string, unknown>, value, 'firstDifferentMessageRole', 64)
  for (const key of [
    'previousSectionHash',
    'currentSectionHash',
    'previousMessageHash',
    'currentMessageHash',
  ]) {
    assignString(attribution as unknown as Record<string, unknown>, value, key, 128)
  }

  for (const key of ['promptCacheKeyHash', 'wireOptionsHash'] as const) {
    const hash = value[key]
    if (typeof hash === 'string' && /^sha256:[a-f0-9]{64}$/.test(hash)) {
      attribution[key] = hash
    }
  }

  for (const key of ['changedSystemPromptBlockIds', 'stablePrefixBlockIds']) {
    const list = readStringList(value[key])
    if (list) {
      const attributionRecord = attribution as unknown as Record<string, unknown>
      attributionRecord[key] = list
    }
  }

  return Object.keys(attribution).length > 1 ? attribution : undefined
}

const PROVIDER_DISPATCH_RECORD_SOURCES = [
  'chat_dispatch',
  'openai_compatible',
  'openai_responses',
  'anthropic_messages',
  'google_generate_content',
  'google_interactions',
] as const
const PROVIDER_DISPATCH_RECORD_STAGES = ['request', 'context_retry'] as const
const PROVIDER_DISPATCH_RECORD_HISTORY_SOURCES = ['persisted-merged', 'store-only', 'store-page-fallback'] as const
const PROVIDER_CONTEXT_ACCOUNTING_SOURCES = ['chat_handler'] as const
const PROVIDER_CONTEXT_ACCOUNTING_STAGES = ['request', 'usage', 'context_retry'] as const
const RUNTIME_CONTEXT_WINDOW_SOURCES = [
  'provider_metadata',
  'provider_overflow_observation',
  'provider_catalog',
  'maintained_catalog',
  'user_override',
  'unknown',
] as const
const MAX_PROVIDER_DISPATCH_COUNT = 10_000_000
const MAX_PROVIDER_DISPATCH_TOKENS = Number.MAX_SAFE_INTEGER
const MAX_PROVIDER_DISPATCH_CHARS = 512 * 1024 * 1024

function assignBoundedInteger(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  key: string,
  max = MAX_PROVIDER_DISPATCH_COUNT,
) {
  const value = readNumberInRange(source[key], 0, max)
  if (value !== undefined) {
    target[key] = Math.floor(value)
  }
}

export function normalizeProviderDispatchRecordMetadata(
  value: unknown,
): ProviderDispatchRecordMetadata | undefined {
  if (!isRecord(value)) return undefined

  const source = readEnum(value.source, PROVIDER_DISPATCH_RECORD_SOURCES)
  const stage = readEnum(value.stage, PROVIDER_DISPATCH_RECORD_STAGES)
  if (!source || !stage) return undefined

  const record: ProviderDispatchRecordMetadata = { source, stage }
  const providerHistorySource = readEnum(value.providerHistorySource, PROVIDER_DISPATCH_RECORD_HISTORY_SOURCES)
  if (providerHistorySource) {
    record.providerHistorySource = providerHistorySource
  }

  for (const key of ['model', 'provider', 'backendType', 'operation']) {
    assignIdentity(record as unknown as Record<string, unknown>, value, key)
  }
  const contextWindowIdentity = isRecord(value.contextWindowIdentity)
    ? buildContextWindowCapabilityIdentity(value.contextWindowIdentity)
    : undefined
  if (contextWindowIdentity) record.contextWindowIdentity = contextWindowIdentity
  const tokenCountSource = readEnum(value.tokenCountSource, PROVIDER_INPUT_TOKEN_COUNT_SOURCES)
  if (tokenCountSource) record.tokenCountSource = tokenCountSource

  for (const key of [
    'estimatedPromptTokens',
    'systemPromptTokens',
    'toolsSchemaTokens',
    'visibleMessageTokens',
    'contextWindowTokens',
    'maxTokensSent',
  ]) {
    assignBoundedInteger(record as unknown as Record<string, unknown>, value, key, MAX_PROVIDER_DISPATCH_TOKENS)
  }

  for (const key of [
    'historyMessageCount',
    'retainedMessageCount',
    'originalMessageCount',
    'retryMessageCount',
    'omittedMessageCount',
    'requestToolCallCount',
    'requestHostedItemCount',
    'requestDeclaredHostedToolCount',
  ]) {
    assignBoundedInteger(record as unknown as Record<string, unknown>, value, key)
  }

  assignBoundedInteger(
    record as unknown as Record<string, unknown>,
    value,
    'requestSerializedMessageChars',
    MAX_PROVIDER_DISPATCH_CHARS,
  )

  for (const key of [
    'firstMessageId',
    'lastMessageId',
    'requestMessagesHash',
    'requestSystemHash',
    'requestToolsHash',
  ]) {
    assignIdentity(record as unknown as Record<string, unknown>, value, key)
  }

  for (const key of ['compacted', 'contextRetryUsed']) {
    assignBoolean(record as unknown as Record<string, unknown>, value, key)
  }

  return Object.keys(record).length > 2 ? record : undefined
}

export function normalizeProviderContextAccountingMetadata(
  value: unknown,
): ProviderContextAccountingMetadata | undefined {
  if (!isRecord(value)) return undefined

  const source = readEnum(value.source, PROVIDER_CONTEXT_ACCOUNTING_SOURCES)
  const stage = readEnum(value.stage, PROVIDER_CONTEXT_ACCOUNTING_STAGES)
  if (!source || !stage) return undefined

  const accounting: ProviderContextAccountingMetadata = { source, stage }
  assignBoundedInteger(accounting as unknown as Record<string, unknown>, value, 'observedAt', Number.MAX_SAFE_INTEGER)
  const providerHistorySource = readEnum(value.providerHistorySource, PROVIDER_DISPATCH_RECORD_HISTORY_SOURCES)
  if (providerHistorySource) {
    accounting.providerHistorySource = providerHistorySource
  }

  for (const key of ['provider', 'model', 'backendType', 'requestId']) {
    assignIdentity(accounting as unknown as Record<string, unknown>, value, key)
  }
  const contextWindowIdentity = isRecord(value.contextWindowIdentity)
    ? buildContextWindowCapabilityIdentity(value.contextWindowIdentity)
    : undefined
  if (contextWindowIdentity) accounting.contextWindowIdentity = contextWindowIdentity
  const tokenCountSource = readEnum(value.tokenCountSource, PROVIDER_INPUT_TOKEN_COUNT_SOURCES)
  if (tokenCountSource) accounting.tokenCountSource = tokenCountSource
  const assistantDeltaCoverage = readEnum(
    value.assistantDeltaCoverage,
    ['whole_message', 'unbounded_tool_loop'] as const,
  )
  if (assistantDeltaCoverage) accounting.assistantDeltaCoverage = assistantDeltaCoverage

  for (const key of [
    'estimatedPromptTokens',
    'anchorTokens',
    'systemPromptTokens',
    'toolsSchemaTokens',
    'visibleMessageTokens',
    'contextWindowTokens',
  ]) {
    assignBoundedInteger(accounting as unknown as Record<string, unknown>, value, key, MAX_PROVIDER_DISPATCH_TOKENS)
  }

  for (const key of [
    'historyMessageCount',
    'retainedMessageCount',
    'originalMessageCount',
    'retryMessageCount',
  ]) {
    assignBoundedInteger(accounting as unknown as Record<string, unknown>, value, key)
  }

  for (const key of ['compacted', 'contextRetryUsed']) {
    assignBoolean(accounting as unknown as Record<string, unknown>, value, key)
  }

  return Object.keys(accounting).length > 2 ? accounting : undefined
}

export function normalizeRuntimeContextBudgetMetadata(
  value: unknown,
): RuntimeContextBudgetMetadata | undefined {
  if (!isRecord(value) || value.version !== 1 || value.source !== 'chat_handler') return undefined
  const contextWindowStatus = readEnum(value.contextWindowStatus, ['known', 'unknown'] as const)
  const contextWindowSource = readEnum(value.contextWindowSource, RUNTIME_CONTEXT_WINDOW_SOURCES)
  if (!contextWindowStatus || !contextWindowSource) return undefined

  const numericKeys = [
    'contextWindowTokens',
    'availableHistoryBudgetTokens',
    'overheadTokens',
    'estimatedHistoryTokens',
    'estimatedPromptTokens',
    'systemPromptTokenEstimate',
    'liveToolsSchemaTokenEstimate',
  ] as const
  type NumericKey = (typeof numericKeys)[number]
  const numeric: Partial<Record<NumericKey, number>> = {}
  for (const key of numericKeys) {
    const parsed = readNumberInRange(value[key], 0, MAX_PROVIDER_DISPATCH_TOKENS)
    if (parsed === undefined) return undefined
    numeric[key] = Math.floor(parsed)
  }
  const normalizedNumeric = numeric as Record<NumericKey, number>
  if (
    (contextWindowStatus === 'known' && normalizedNumeric.contextWindowTokens === 0)
    || (contextWindowStatus === 'known' && contextWindowSource === 'unknown')
    || (contextWindowStatus === 'unknown' && normalizedNumeric.contextWindowTokens !== 0)
    || (contextWindowStatus === 'unknown' && contextWindowSource !== 'unknown')
  ) return undefined

  const providerHistoryOwnership = readEnum(
    value.providerHistoryOwnership,
    ['host_full', 'provider_thread'] as const,
  )
  const reasoningTier = readEnum(value.reasoningTier, ['off', 'low', 'mid', 'high', 'xhigh', 'max'] as const)
  const toolSurfacePlanMode = readBoolean(value.toolSurfacePlanMode)

  const identity = isRecord(value.contextWindowIdentity)
    ? buildContextWindowCapabilityIdentity(value.contextWindowIdentity)
    : undefined
  const baseContextWindowTokens = readNumberInRange(
    value.baseContextWindowTokens,
    0,
    MAX_PROVIDER_DISPATCH_TOKENS,
  )
  const autoCompactTriggerTokens = readNumberInRange(
    value.autoCompactTriggerTokens,
    0,
    MAX_PROVIDER_DISPATCH_TOKENS,
  )
  const autoCompactHistoryTriggerTokens = readNumberInRange(
    value.autoCompactHistoryTriggerTokens,
    0,
    MAX_PROVIDER_DISPATCH_TOKENS,
  )
  const inputBudgetTokens = readSafeIntegerInRange(value.inputBudgetTokens, 1, Number.MAX_SAFE_INTEGER)
  const effectiveInputBudgetTokens = readSafeIntegerInRange(value.effectiveInputBudgetTokens, 1, Number.MAX_SAFE_INTEGER)
  return {
    version: 1,
    source: 'chat_handler',
    contextWindowTokens: normalizedNumeric.contextWindowTokens,
    ...(inputBudgetTokens === undefined ? {} : { inputBudgetTokens }),
    ...(effectiveInputBudgetTokens === undefined ? {} : { effectiveInputBudgetTokens }),
    ...(baseContextWindowTokens !== undefined
      ? { baseContextWindowTokens: Math.floor(baseContextWindowTokens) }
      : {}),
    ...(autoCompactTriggerTokens !== undefined
      ? { autoCompactTriggerTokens: Math.floor(autoCompactTriggerTokens) }
      : {}),
    ...(autoCompactHistoryTriggerTokens !== undefined
      ? { autoCompactHistoryTriggerTokens: Math.floor(autoCompactHistoryTriggerTokens) }
      : {}),
    contextWindowStatus,
    contextWindowSource,
    ...(identity ? { contextWindowIdentity: identity } : {}),
    availableHistoryBudgetTokens: normalizedNumeric.availableHistoryBudgetTokens,
    overheadTokens: normalizedNumeric.overheadTokens,
    estimatedHistoryTokens: normalizedNumeric.estimatedHistoryTokens,
    estimatedPromptTokens: normalizedNumeric.estimatedPromptTokens,
    systemPromptTokenEstimate: normalizedNumeric.systemPromptTokenEstimate,
    liveToolsSchemaTokenEstimate: normalizedNumeric.liveToolsSchemaTokenEstimate,
    ...(providerHistoryOwnership ? { providerHistoryOwnership } : {}),
    ...(reasoningTier ? { reasoningTier } : {}),
    ...(toolSurfacePlanMode !== undefined ? { toolSurfacePlanMode } : {}),
  }
}

const MAX_PROVIDER_TOOL_RESULT_OPTIMIZATION_CALL_REFS = 24
const MAX_PROVIDER_TOOL_RESULT_OPTIMIZATION_CALL_ID_LENGTH = 512
const MAX_PROVIDER_TOOL_RESULT_OPTIMIZATION_TOOL_NAME_LENGTH = 256

function normalizeProviderToolResultOptimizationCall(
  value: unknown,
): ProviderToolResultOptimizationCallMetadata | undefined {
  if (!isRecord(value)) return undefined
  const callId = readBoundedIdentifier(
    value.callId,
    MAX_PROVIDER_TOOL_RESULT_OPTIMIZATION_CALL_ID_LENGTH,
  )
  const toolName = readBoundedIdentifier(
    value.toolName,
    MAX_PROVIDER_TOOL_RESULT_OPTIMIZATION_TOOL_NAME_LENGTH,
  )
  const modelTurn = readSafeIntegerInRange(value.modelTurn, 1, Number.MAX_SAFE_INTEGER)
  const beforeBytes = readSafeIntegerInRange(value.beforeBytes, 1, Number.MAX_SAFE_INTEGER)
  const afterBytes = readSafeIntegerInRange(value.afterBytes, 0, Number.MAX_SAFE_INTEGER)
  const beforeEstimatedTokens = readSafeIntegerInRange(
    value.beforeEstimatedTokens,
    0,
    Number.MAX_SAFE_INTEGER,
  )
  const afterEstimatedTokens = readSafeIntegerInRange(
    value.afterEstimatedTokens,
    0,
    Number.MAX_SAFE_INTEGER,
  )
  if (
    !callId
    || !toolName
    || modelTurn === undefined
    || beforeBytes === undefined
    || afterBytes === undefined
    || beforeEstimatedTokens === undefined
    || afterEstimatedTokens === undefined
    || afterBytes >= beforeBytes
  ) return undefined
  return {
    callId,
    toolName,
    modelTurn,
    beforeBytes,
    afterBytes,
    beforeEstimatedTokens,
    afterEstimatedTokens,
  }
}

export function normalizeProviderToolResultOptimizationMetadata(
  value: unknown,
): ProviderToolResultOptimizationMetadata | undefined {
  if (
    !isRecord(value)
    || value.version !== 1
    || value.source !== 'direct_api_tool_result_projection'
  ) return undefined
  const callCount = readSafeIntegerInRange(value.callCount, 1, Number.MAX_SAFE_INTEGER)
  const beforeBytes = readSafeIntegerInRange(value.beforeBytes, 1, Number.MAX_SAFE_INTEGER)
  const afterBytes = readSafeIntegerInRange(value.afterBytes, 0, Number.MAX_SAFE_INTEGER)
  const beforeEstimatedTokens = readSafeIntegerInRange(
    value.beforeEstimatedTokens,
    0,
    Number.MAX_SAFE_INTEGER,
  )
  const afterEstimatedTokens = readSafeIntegerInRange(
    value.afterEstimatedTokens,
    0,
    Number.MAX_SAFE_INTEGER,
  )
  const rawCalls = Array.isArray(value.calls) ? value.calls : []
  const allCalls = rawCalls
    .map(normalizeProviderToolResultOptimizationCall)
    .filter((call): call is ProviderToolResultOptimizationCallMetadata => Boolean(call))
  if (
    callCount === undefined
    || beforeBytes === undefined
    || afterBytes === undefined
    || beforeEstimatedTokens === undefined
    || afterEstimatedTokens === undefined
    || afterBytes >= beforeBytes
    || allCalls.length === 0
    || allCalls.length !== rawCalls.length
    || allCalls.length > callCount
  ) return undefined

  const listedTotals = allCalls.reduce((totals, call) => ({
    beforeBytes: totals.beforeBytes + call.beforeBytes,
    afterBytes: totals.afterBytes + call.afterBytes,
    beforeEstimatedTokens: totals.beforeEstimatedTokens + call.beforeEstimatedTokens,
    afterEstimatedTokens: totals.afterEstimatedTokens + call.afterEstimatedTokens,
  }), {
    beforeBytes: 0,
    afterBytes: 0,
    beforeEstimatedTokens: 0,
    afterEstimatedTokens: 0,
  })
  const exactCallSet = callCount === allCalls.length
  if (
    (exactCallSet && (
      beforeBytes !== listedTotals.beforeBytes
      || afterBytes !== listedTotals.afterBytes
      || beforeEstimatedTokens !== listedTotals.beforeEstimatedTokens
      || afterEstimatedTokens !== listedTotals.afterEstimatedTokens
    ))
    || (!exactCallSet && (
      beforeBytes < listedTotals.beforeBytes
      || afterBytes < listedTotals.afterBytes
      || beforeEstimatedTokens < listedTotals.beforeEstimatedTokens
      || afterEstimatedTokens < listedTotals.afterEstimatedTokens
    ))
  ) return undefined

  return {
    version: 1,
    source: 'direct_api_tool_result_projection',
    callCount,
    beforeBytes,
    afterBytes,
    beforeEstimatedTokens,
    afterEstimatedTokens,
    calls: allCalls.slice(0, MAX_PROVIDER_TOOL_RESULT_OPTIMIZATION_CALL_REFS),
  }
}

const PROVIDER_REASONING_DIAGNOSTIC_SOURCES = ['deepseek', 'chat_handler'] as const
const PROVIDER_REASONING_DIAGNOSTIC_STAGES = ['request', 'response', 'projection'] as const
const PROVIDER_REASONING_REQUEST_SHAPES = [
  'none',
  'claude-effort',
  'codex-reasoning-level',
  'codex-responses-reasoning',
  'openai-responses-reasoning',
  'openai-chat-reasoning',
  'gemini-thinking-budget',
  'deepseek-reasoning-content',
  'provider-managed-hidden',
] as const
const PROVIDER_REASONING_REQUEST_TYPES = ['enabled', 'disabled', 'not_sent'] as const
const PROVIDER_REASONING_EFFORTS = ['low', 'high', 'max'] as const
const PROVIDER_REASONING_TIERS = ['off', 'low', 'mid', 'high', 'xhigh', 'max'] as const
const PROVIDER_REASONING_PROJECTION_POLICIES = ['raw_provider_thinking_not_forwarded_to_chat'] as const
const PROVIDER_FINISH_REASONS = [
  'stop',
  'tool_calls',
  'length',
  'end_turn_false',
  'cancelled',
  'error',
  'unknown',
] as const

export function normalizeProviderReasoningDiagnosticMetadata(
  value: unknown,
): ProviderReasoningDiagnosticMetadata | undefined {
  if (!isRecord(value)) return undefined

  const diagnostic: ProviderReasoningDiagnosticMetadata = {}
  const source = readEnum(value.source, PROVIDER_REASONING_DIAGNOSTIC_SOURCES)
  if (source) diagnostic.source = source
  const stage = readEnum(value.stage, PROVIDER_REASONING_DIAGNOSTIC_STAGES)
  if (stage) diagnostic.stage = stage
  const requestShape = readEnum(value.requestShape, PROVIDER_REASONING_REQUEST_SHAPES)
  if (requestShape) diagnostic.requestShape = requestShape
  const thinkingRequestType = readEnum(value.thinkingRequestType, PROVIDER_REASONING_REQUEST_TYPES)
  if (thinkingRequestType) diagnostic.thinkingRequestType = thinkingRequestType
  const reasoningEffort = readEnum(value.reasoningEffort, PROVIDER_REASONING_EFFORTS)
  if (reasoningEffort) diagnostic.reasoningEffort = reasoningEffort
  const reasoningTier = readEnum(value.reasoningTier, PROVIDER_REASONING_TIERS)
  if (reasoningTier) diagnostic.reasoningTier = reasoningTier
  const projectionPolicy = readEnum(value.projectionPolicy, PROVIDER_REASONING_PROJECTION_POLICIES)
  if (projectionPolicy) diagnostic.projectionPolicy = projectionPolicy
  const finishReason = readEnum(value.finishReason, PROVIDER_FINISH_REASONS)
  if (finishReason) diagnostic.finishReason = finishReason

  for (const key of [
    'requestEnabled',
    'nativeToolLoop',
    'hostRuntimeCapabilityExecutorReady',
    'stream',
    'responseHasReasoning',
    'thinkingChunkEmitted',
    'truncated',
    'streamEndedWithoutFinishReason',
    'projectionReceived',
    'projectionForwarded',
  ]) {
    assignBoolean(diagnostic as Record<string, unknown>, value, key)
  }

  for (const key of [
    'turnIndex',
    'nativeToolCount',
    'runtimeCapabilityToolCount',
    'allowedToolCount',
    'capabilityEntryCount',
    'reasoningChunkCount',
    'reasoningCharCount',
    'thinkingChunkCount',
    'maxTokens',
  ]) {
    assignNumber(diagnostic as Record<string, unknown>, value, key)
  }

  return Object.keys(diagnostic).length > 0 ? diagnostic : undefined
}

export function normalizeContextCompactionFold(value: unknown): MessageContextCompactionFold | undefined {
  if (!isRecord(value)) return undefined

  const fold: MessageContextCompactionFold = {}
  if (value.sourceProjection === 'tool_results') fold.sourceProjection = 'tool_results'
  for (const key of [
    'id',
    'segmentId',
    'title',
    'channel',
    'trigger',
    'createdAt',
  ]) {
    assignString(fold as Record<string, unknown>, value, key)
  }
  const summary = readContextCompactionSummary(value.summary)
  if (summary !== undefined) fold.summary = summary

  for (const key of [
    'retained',
    'omitted',
    'recoveryPoints',
    'decisions',
    'risks',
    'nextSteps',
    'files',
    'refs',
  ]) {
    const list = readStringList(value[key])
    if (list) {
      const foldRecord = fold as Record<string, unknown>
      foldRecord[key] = list
    }
  }

  for (const key of [
    'sourceMessageCount',
    'retainedMessageCount',
    'sourceTokens',
    'summaryTokens',
    'replacementTokens',
    'savedTokens',
    'durationMs',
  ]) {
    assignNumber(fold as Record<string, unknown>, value, key)
  }

  return Object.keys(fold).length > 0 ? fold : undefined
}

const CONTEXT_COMPACTION_TELEMETRY_TRIGGERS = [
  'manual',
  'proactive',
  'overflow_retry',
  'auto_budget',
] as const
const CONTEXT_COMPACTION_TELEMETRY_OUTCOMES = ['succeeded', 'skipped', 'failed'] as const
const CONTEXT_COMPACTION_CHECKPOINT_STATUSES = [
  'persisted',
  'failed',
  'not_attempted',
  'unavailable',
] as const
const CONTEXT_COMPACTION_TOKEN_STAT_FIELDS = [
  'inputTokensBefore',
  'inputTokensAfter',
  'sourceTokens',
  'retainedTokens',
  'summaryTokens',
] as const
const MAX_CONTEXT_COMPACTION_ATTEMPT_ID_LENGTH = 128
const MAX_CONTEXT_COMPACTION_SEGMENT_ID_LENGTH = 256
const MAX_CONTEXT_COMPACTION_FAILURE_REASON_LENGTH = 256
const SAFE_CONTEXT_COMPACTION_IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/
const SAFE_CONTEXT_COMPACTION_FAILURE_REASON = /^[a-z0-9][a-z0-9._:-]*$/

function readSafeContextCompactionValue(
  value: unknown,
  maxLength: number,
  pattern: RegExp = SAFE_CONTEXT_COMPACTION_IDENTIFIER,
): string | undefined {
  const identifier = readBoundedIdentifier(value, maxLength)
  return identifier && pattern.test(identifier) ? identifier : undefined
}

function normalizeContextCompactionSummaryUsage(
  value: unknown,
): ContextCompactionSummaryUsageMetadata | undefined {
  if (!isRecord(value)) return undefined
  const usage: ContextCompactionSummaryUsageMetadata = {
    ...normalizeProviderTokenUsageMetadata(value),
  }
  const requestSequence = readSafeIntegerInRange(value.requestSequence, 0, Number.MAX_SAFE_INTEGER)
  if (requestSequence !== undefined) usage.requestSequence = requestSequence
  const providerRequestId = readSafeContextCompactionValue(
    value.providerRequestId,
    MAX_PROVIDER_REQUEST_ID_LENGTH,
  )
  if (providerRequestId) usage.providerRequestId = providerRequestId
  const usageEventSemantics = readEnum(value.usageEventSemantics, PROVIDER_USAGE_EVENT_SEMANTICS)
  if (usageEventSemantics) usage.usageEventSemantics = usageEventSemantics
  return Object.keys(usage).length > 0 ? usage : undefined
}

export function normalizeContextCompactionTelemetryMetadata(
  value: unknown,
): ContextCompactionTelemetryMetadata | undefined {
  if (!isRecord(value)) return undefined
  const attemptId = readSafeContextCompactionValue(
    value.attemptId,
    MAX_CONTEXT_COMPACTION_ATTEMPT_ID_LENGTH,
  )
  const trigger = readEnum(value.trigger, CONTEXT_COMPACTION_TELEMETRY_TRIGGERS)
  const outcome = readEnum(value.outcome, CONTEXT_COMPACTION_TELEMETRY_OUTCOMES)
  const checkpointStatus = readEnum(value.checkpointStatus, CONTEXT_COMPACTION_CHECKPOINT_STATUSES)
  if (!attemptId || !trigger || !outcome || !checkpointStatus) return undefined

  const telemetry: ContextCompactionTelemetryMetadata = {
    attemptId,
    trigger,
    outcome,
    checkpointStatus,
  }
  const segmentId = readSafeContextCompactionValue(
    value.segmentId,
    MAX_CONTEXT_COMPACTION_SEGMENT_ID_LENGTH,
  )
  if (segmentId) telemetry.segmentId = segmentId
  const failureReason = readSafeContextCompactionValue(
    value.failureReason,
    MAX_CONTEXT_COMPACTION_FAILURE_REASON_LENGTH,
    SAFE_CONTEXT_COMPACTION_FAILURE_REASON,
  )
  if (failureReason) telemetry.failureReason = failureReason

  if (isRecord(value.tokenStats)) {
    const tokenStats: ContextCompactionTelemetryTokenStats = {}
    for (const key of CONTEXT_COMPACTION_TOKEN_STAT_FIELDS) {
      const number = readNumberInRange(value.tokenStats[key], 0, MAX_PROVIDER_USAGE_TOKENS)
      if (number !== undefined) tokenStats[key] = Math.floor(number)
    }
    if (Object.keys(tokenStats).length > 0) telemetry.tokenStats = tokenStats
  }

  const durationMs = readNumberInRange(value.durationMs, 0, MAX_PROVIDER_USAGE_TOKENS)
  if (durationMs !== undefined) telemetry.durationMs = Math.floor(durationMs)
  const firstPostInputTokens = readNumberInRange(
    value.firstPostInputTokens,
    0,
    MAX_PROVIDER_USAGE_TOKENS,
  )
  if (firstPostInputTokens !== undefined) {
    telemetry.firstPostInputTokens = Math.floor(firstPostInputTokens)
  }
  const summaryUsage = normalizeContextCompactionSummaryUsage(value.summaryUsage)
  if (summaryUsage) telemetry.summaryUsage = summaryUsage

  return telemetry
}

export function normalizeCodexTurnPlanMetadata(value: unknown): CodexTurnPlanMetadata | undefined {
  if (!isRecord(value)) return undefined

  const rawPlan = Array.isArray(value.plan) ? value.plan : []
  const plan = rawPlan
    .map((entry) => {
      if (!isRecord(entry)) return null
      const step = readString(entry.step)
      if (!step) return null
      return {
        step,
        status: readString(entry.status, 64) ?? 'pending',
      }
    })
    .filter((entry): entry is { step: string; status: string } => Boolean(entry))
    .slice(0, MAX_PLAN_ITEMS)

  const explanation = readString(value.explanation)
  return {
    source: 'codex_turn_plan',
    ...(explanation !== undefined ? { explanation } : { explanation: null }),
    plan,
  }
}

export function normalizeProviderMessageMetadata(value: unknown): ProviderMessageMetadata | undefined {
  if (!isRecord(value)) return undefined

  const metadata: ProviderMessageMetadata = {}
  const imagePreparation = normalizeProviderImagePreparationMetadata(value.imagePreparation)
  if (imagePreparation) metadata.imagePreparation = imagePreparation
  const routing = value.providerCredentialRouting
  if (isRecord(routing)) {
    // These are identities, not display text: never truncate or normalize one
    // into a different account/provider identifier.
    const provider = typeof routing.provider === 'string' && routing.provider.length > 0 && routing.provider === routing.provider.trim() ? routing.provider : undefined
    const credentialId = typeof routing.credentialId === 'string' && routing.credentialId.length > 0 && routing.credentialId === routing.credentialId.trim() ? routing.credentialId : undefined
    const reason = routing.reason
    if (provider && reason === 'unavailable') {
      metadata.providerCredentialRouting = { provider, reason, ...(credentialId === undefined ? {} : { credentialId }) }
    } else if (provider && credentialId && (reason === 'fixed' || reason === 'sticky' || reason === 'preferred'
        || reason === 'round_robin' || reason === 'low_quota' || reason === 'all_low' || reason === 'failover')) {
      metadata.providerCredentialRouting = { provider, credentialId, reason }
    }
  }
  const diagnostics = value.openaiCacheDiagnostics
  if (isRecord(diagnostics) && typeof diagnostics.status === 'string'
    && ['cache_hit', 'cache_miss', 'comparison_response_not_found', 'unavailable'].includes(diagnostics.status)) {
    const cache: NonNullable<ProviderMessageMetadata['openaiCacheDiagnostics']> = { status: diagnostics.status }
    if (typeof diagnostics.reason === 'string' && /^[a-z_]+$/.test(diagnostics.reason)) cache.reason = diagnostics.reason
    for (const key of ['comparison_reusable_tokens', 'cache_missed_tokens'] as const) {
      const tokens = readNumber(diagnostics[key])
      if (tokens !== undefined && tokens >= 0 && Number.isSafeInteger(tokens)) cache[key] = tokens
    }
    metadata.openaiCacheDiagnostics = cache
  }
  if (typeof value.openaiReasoningDeadline === 'string' && Number.isFinite(Date.parse(value.openaiReasoningDeadline))) {
    metadata.openaiReasoningDeadline = new Date(value.openaiReasoningDeadline).toISOString()
  }
  for (const key of ['openaiAudioSeconds', 'openaiAudioEstimatedTokens', 'openaiAudioInputTokens'] as const) {
    const count = readNumber(value[key])
    if (count !== undefined && count >= 0) metadata[key] = count
  }
  const providerActivities = normalizeProviderActivities(value.providerActivities)
  if (providerActivities) metadata.providerActivities = providerActivities
  if (Array.isArray(value.providerVisitedSources)) metadata.providerVisitedSources = projectWebSources(value.providerVisitedSources)
  const providerHostedActivityCounts = normalizeProviderHostedActivityCounts(value.providerHostedActivityCounts)
  if (providerHostedActivityCounts) metadata.providerHostedActivityCounts = providerHostedActivityCounts
  const providerReportedUsage = normalizeProviderReportedUsage(value.providerReportedUsage)
  if (providerReportedUsage) metadata.providerReportedUsage = providerReportedUsage
  const turnOutcome = normalizeProviderTurnOutcome(value.turnOutcome)
  if (turnOutcome) metadata.turnOutcome = turnOutcome
  if (typeof value.retryCheckpointId === 'string' && value.retryCheckpointId) metadata.retryCheckpointId = value.retryCheckpointId
  if (typeof value.retryOf === 'string' && value.retryOf.trim()) metadata.retryOf = value.retryOf.trim()
  const providerHostedSearchAuthorization = normalizeProviderHostedSearchAuthorizationMetadata(value.providerHostedSearchAuthorization)
  if (providerHostedSearchAuthorization) metadata.providerHostedSearchAuthorization = providerHostedSearchAuthorization
  const providerWebCitations = normalizeProviderWebCitations(value.providerWebCitations)
  if (providerWebCitations) metadata.providerWebCitations = providerWebCitations
  const providerStats = normalizeProviderStatsMetadata(value.providerStats)
  if (typeof value.providerSafetyBuffering === 'boolean' || value.providerSafetyBuffering === null) metadata.providerSafetyBuffering = value.providerSafetyBuffering
  if (value.hasCompletedToolSteps === true) metadata.hasCompletedToolSteps = true
  const providerRecovery = normalizeProviderRecoveryState(value.providerRecovery)
  const projectMemory = normalizeProjectMemoryState(value.projectMemory)
  if (projectMemory !== undefined) metadata.projectMemory = projectMemory
  if (providerRecovery !== undefined) metadata.providerRecovery = providerRecovery
  if (providerStats) {
    metadata.providerStats = providerStats
  }

  const providerUsage = normalizeProviderUsageMetadata(value.providerUsage)
  if (providerUsage) {
    metadata.providerUsage = providerUsage
  }

  const providerCacheAttribution = normalizeProviderCacheAttributionMetadata(value.providerCacheAttribution)
  if (providerCacheAttribution) {
    metadata.providerCacheAttribution = providerCacheAttribution
  }
  if (providerUsage?.scope === 'turn' && providerUsage.requests) reconcileProviderCacheStats(providerUsage, providerStats, providerCacheAttribution)

  const providerDispatchRecord = normalizeProviderDispatchRecordMetadata(value.providerDispatchRecord)
  if (providerDispatchRecord) {
    metadata.providerDispatchRecord = providerDispatchRecord
  }

  const contextAccounting = normalizeProviderContextAccountingMetadata(value.contextAccounting)
  if (contextAccounting) {
    metadata.contextAccounting = contextAccounting
  }

  const runtimeContextBudget = normalizeRuntimeContextBudgetMetadata(value.runtimeContextBudget)
  if (runtimeContextBudget) {
    metadata.runtimeContextBudget = runtimeContextBudget
  }

  const providerToolResultOptimization = normalizeProviderToolResultOptimizationMetadata(
    value.providerToolResultOptimization,
  )
  if (providerToolResultOptimization) {
    metadata.providerToolResultOptimization = providerToolResultOptimization
  }

  const providerReasoningDiagnostic = normalizeProviderReasoningDiagnosticMetadata(value.providerReasoningDiagnostic)
  if (providerReasoningDiagnostic) {
    metadata.providerReasoningDiagnostic = providerReasoningDiagnostic
  }

  const providerStructuredToolsCapability = normalizeProviderStructuredToolsCapabilityProjection(
    value.providerStructuredToolsCapability,
  )
  if (providerStructuredToolsCapability) {
    metadata.providerStructuredToolsCapability = providerStructuredToolsCapability
  }

  const contextCompactionFold = normalizeContextCompactionFold(value.contextCompactionFold)
  if (contextCompactionFold) {
    metadata.contextCompactionFold = contextCompactionFold
  }

  if (Array.isArray(value.contextCompactionFolds)) {
    const folds = value.contextCompactionFolds
      .map(normalizeContextCompactionFold)
      .filter((fold): fold is MessageContextCompactionFold => Boolean(fold))
    if (folds.length > 0) {
      metadata.contextCompactionFolds = folds
    }
  }

  const contextCompactionTelemetry = normalizeContextCompactionTelemetryMetadata(
    value.contextCompactionTelemetry,
  )
  if (contextCompactionTelemetry) {
    metadata.contextCompactionTelemetry = contextCompactionTelemetry
  }

  const codexTurnPlan = normalizeCodexTurnPlanMetadata(value.codexTurnPlan)
  if (codexTurnPlan) {
    metadata.codexTurnPlan = codexTurnPlan
  }

  return Object.keys(metadata).length > 0 ? metadata : undefined
}
