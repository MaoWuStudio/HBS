// SPDX-License-Identifier: MPL-2.0
import type { JsonObject } from './json.js'
import type { HarnessToolResolverContext } from './runtimeApi.js'
import type { HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION } from './sessionSchema.js'
import type {
  ObjectJsonSchema,
  SchemaValidationIssue,
  SchemaValidationResult,
} from './schema.js'

export type { JsonObject, JsonPrimitive, JsonValue } from './json.js'

export type HarnessMessageRole = 'system' | 'user' | 'assistant' | 'tool'

export interface HarnessTextPart {
  readonly type: 'text'
  readonly text: string
}

export type HarnessImageSource =
  | {
      readonly type: 'base64'
      readonly mediaType: string
      readonly data: string
    }
  | {
      readonly type: 'url'
      readonly url: string
      readonly mediaType?: string
    }

export interface HarnessImagePart {
  readonly type: 'image'
  readonly source: HarnessImageSource
  readonly detail?: 'auto' | 'low' | 'high' | 'original'
  readonly name?: string
  /** When present, must be a positive safe integer. */
  readonly width?: number
  /** When present, must be a positive safe integer. */
  readonly height?: number
}

export type HarnessDocumentContentLayer = 'page_image' | 'page_text'

export type HarnessSpreadsheetContentLayer = 'data' | 'formulas' | 'visual'

export type HarnessVideoContentLayer = 'frames' | 'audio' | 'transcript'

export type HarnessVideoProcessingMode = 'auto' | 'static' | 'agentic'

export interface HarnessDocumentPageSlice {
  /** 1-indexed inclusive start page. */
  readonly startPage?: number
  /** 1-indexed inclusive end page (>= startPage when both are set). */
  readonly endPage?: number
  readonly contentLayers?: readonly HarnessDocumentContentLayer[]
}

export interface HarnessSpreadsheetSlice {
  /** 1-indexed worksheet index in workbook order. */
  readonly sheetIndex?: number
  /** Cell range in A1 notation (for example "A1:D10"). */
  readonly visibleCells?: string
  readonly contentLayers?: readonly HarnessSpreadsheetContentLayer[]
}

export interface HarnessMediaClipSlice {
  /** Non-negative start offset in seconds. */
  readonly startOffsetSeconds?: number
  /** Non-negative end offset in seconds (>= startOffsetSeconds when both are set). */
  readonly endOffsetSeconds?: number
}

export interface HarnessVideoSlice extends HarnessMediaClipSlice {
  /** Frame sampling rate in (0, 24]. */
  readonly fps?: number
  readonly processing?: HarnessVideoProcessingMode
  readonly contentLayers?: readonly HarnessVideoContentLayer[]
}

export interface HarnessFileSlice {
  readonly pages?: Readonly<HarnessDocumentPageSlice>
  readonly spreadsheet?: Readonly<HarnessSpreadsheetSlice>
  readonly audio?: Readonly<HarnessMediaClipSlice>
  readonly video?: Readonly<HarnessVideoSlice>
}

export type HarnessFileSource =
  | {
      readonly type: 'base64'
      readonly mediaType: string
      readonly data: string
    }
  | {
      readonly type: 'url'
      readonly url: string
      readonly mediaType: string
      /** When present, must be a non-negative safe integer. */
      readonly byteLength?: number
      readonly sha256?: string
    }

export interface HarnessFilePart {
  readonly type: 'file'
  readonly source: HarnessFileSource
  readonly name?: string
  readonly detail?: 'auto' | 'low' | 'high' | 'original'
  readonly slice?: Readonly<HarnessFileSlice>
}

export type HarnessContentPart = HarnessTextPart | HarnessImagePart | HarnessFilePart

export interface HarnessToolCall {
  readonly id: string
  readonly name: string
  /** null retains a complete call whose raw arguments are invalid JSON or not an object. */
  readonly arguments: JsonObject | null
  readonly argumentsJson: string
  /** The Provider explicitly allowed this call's result to arrive in a later response. */
  readonly async?: boolean
}

export interface HarnessToolResultReference {
  readonly callId: string
  readonly toolName: string
  readonly status: HarnessToolResultStatus
  readonly isError: boolean
}

/** Opaque protocol state. Only its originating adapter decides whether it can be replayed. */
export interface HarnessProviderContinuation {
  readonly schemaVersion: 1
  readonly provider: string
  readonly protocol: string
  readonly modelId?: string
  readonly data: JsonObject
}

/** Public assistant output in arrival order; native continuation state is never a part. */
export type HarnessAssistantPart =
  | Readonly<{ type: 'text' | 'reasoning'; text: string }>
  | Readonly<{ type: 'tool_call'; callId: string }>
  | Readonly<{ type: 'provider_activity'; activityId: string }>

export interface HarnessProviderActivitySource {
  readonly url: string
  readonly title?: string
  readonly snippet?: string
}

/** Observations of remote execution, never instructions for the Host tool loop. */
export interface HarnessProviderActivity {
  readonly id: string
  readonly tool: string
  readonly provider: string
  readonly protocol: string
  readonly status: 'running' | 'waiting_for_continuation' | 'completed' | 'failed' | 'incomplete' | 'cancelled'
  readonly declared: boolean
  readonly requestId?: string
  readonly nativeId?: string
  readonly responseId?: string
  readonly nativeType?: string
  readonly rawStatus?: string
  readonly action?: string
  readonly query?: string
  readonly sources?: readonly HarnessProviderActivitySource[]
  /** Public structured evidence only. Opaque replay data stays in continuation. */
  readonly details?: JsonObject
}

export interface HarnessIncompleteOutcome {
  readonly status: 'incomplete'
  readonly reason: string
  readonly message?: string
  readonly retryable: boolean
}

/** Durable input boundary before one Provider request, including settled Host results. */
export interface HarnessSamplingCheckpoint {
  readonly requestId: string
  readonly messageIds: readonly string[]
  readonly contextCheckpointIds: readonly string[]
  readonly modelTurn: number
  readonly attempt: number
  /** Ephemeral context must survive an explicit retry even after its Host queue was consumed. */
  readonly context?: readonly HarnessExternalContext[]
  readonly retryOf?: string
}

export interface HarnessMessage {
  readonly delivery?: 'async'
  readonly id: string
  readonly role: HarnessMessageRole
  readonly content: readonly HarnessContentPart[]
  readonly createdAt: number
  /** Assistant-only reasoning retained for transcript/UI use, never model projection. */
  readonly reasoning?: string
  readonly assistantParts?: readonly HarnessAssistantPart[]
  readonly providerActivities?: readonly HarnessProviderActivity[]
  readonly outcome?: Readonly<HarnessIncompleteOutcome>
  /** Retained Host activity or failed sampling, visible in history and omitted from model input. */
  readonly modelVisibility?: 'history_only'
  readonly providerContinuation?: Readonly<HarnessProviderContinuation>
  /** Assistant-only provider finish reason, never model projection. */
  readonly finishReason?: string
  /** Ordered assistant-only model metadata observations, never model projection. */
  readonly modelMetadata?: readonly JsonObject[]
  /** Validated terminal structured output retained independently from provider text. */
  readonly finalOutput?: Readonly<HarnessFinalOutput>
  readonly toolCalls?: readonly HarnessToolCall[]
  readonly toolResult?: Readonly<HarnessToolResultReference>
  readonly metadata?: JsonObject
}

export interface HarnessModelMessage {
  readonly role: HarnessMessageRole
  readonly content: readonly HarnessContentPart[]
  readonly providerContinuation?: Readonly<HarnessProviderContinuation>
  readonly toolCalls?: readonly HarnessToolCall[]
  readonly toolResult?: Readonly<HarnessToolResultReference>
}

export interface HarnessExternalContext {
  readonly id?: string
  readonly label?: string
  readonly content: readonly HarnessContentPart[]
  readonly metadata?: JsonObject
}

export type HarnessToolInputSchema = ObjectJsonSchema | JsonObject

export interface HarnessToolDefinition {
  readonly name: string
  readonly description?: string
  readonly inputSchema: HarnessToolInputSchema
  /** Request native asynchronous execution where the Provider supports it. */
  readonly async?: boolean
}

/**
 * A Provider-executed tool the Host selected for this turn. Core relays it to
 * the answer model unchanged and never executes, lowers, or replays it; the
 * adapter that owns `profileId` decides the wire shape and rejects a profile
 * that does not belong to its Provider route.
 */
export interface HarnessHostedToolDescriptor {
  readonly capability: string
  readonly profileId: string
  readonly options?: JsonObject
}

export type HarnessToolResultStatus =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'indeterminate'

export interface HarnessToolResult {
  readonly status: HarnessToolResultStatus
  readonly content: readonly HarnessContentPart[]
  readonly metadata?: JsonObject
  readonly retryable?: boolean
}

export type HarnessSchemaIssue = SchemaValidationIssue
export type HarnessSchemaValidationResult = SchemaValidationResult

export interface HarnessToolExecutionContext {
  /** Core-owned context projection and explicit compaction, retaining durable history. */
  readonly contextWindow?: Readonly<{ read: () => JsonObject; compact: () => Promise<JsonObject> }>
  /** Ephemeral display progress; never a tool result or model-history message. */
  readonly reportProgress?: (progress: JsonObject) => void
  /** User-visible information emitted during work; does not complete the turn. */
  readonly emitMessage?: (text: string) => Promise<void>
  /** By default waits for all selected handles. A first-result wait observes the calls pending at sampling. */
  readonly waitForTools?: (taskHandles?: readonly string[], options?: Readonly<{ until: 'first'; timeoutSeconds?: number }>) =>
    Promise<Readonly<{ status: 'completed' | 'interrupted'; callIds: readonly string[] }>>
  readonly async?: boolean
  /** Suspend only the execution deadline while the Host awaits an explicit user decision.
   * Parent cancellation remains active. Never wrap file/network work in this callback. */
  readonly waitForUser?: <T>(wait: () => Promise<T>) => Promise<T>
  /** Host execution owner only. Report before preparation, then immediately before
   * target dispatch. Once started, the fact cannot be reset by a later wait. */
  readonly reportTargetState?: (state: 'not_started' | 'started') => void
  readonly sessionId: string
  readonly turnId: string
  /** One-based model invocation within the current Harness turn. */
  readonly modelTurn: number
  readonly callId: string
  readonly parentCallId?: string
  readonly arguments: JsonObject
  readonly signal: AbortSignal
  /** For parallel-safe readers only. Release the shared execution gate once
   * remaining work uses only a private snapshot. Does not settle the call. */
  readonly releaseReadLock?: () => void
  /** Host orchestration only. Child calls retain this turn's schema, budget and execution owner. */
  readonly invokeTool?: (call: Readonly<HarnessToolCall>, signal?: AbortSignal) => Promise<Readonly<HarnessToolResult>>
  /** Same-session retained results; callers must project metadata before disclosure. */
  readonly readToolResult?: (callId: string) => Readonly<HarnessToolResult & { toolName?: string }> | undefined
  /** Every lifecycle-active tool in this model step, including programmatic tools. */
  readonly availableToolNames?: readonly string[]
}

export interface HarnessTool extends HarnessToolDefinition {
  /** Host-owned transcript metadata for this tool, including failures before handler entry.
   * Result-specific metadata wins. Never part of a model tool definition. */
  readonly resultMetadata?: JsonObject
  /** Defaults to direct. Programmatic tools stay active for Host orchestration
   * but are omitted from model definitions and cannot be called directly by the model. */
  readonly modelVisibility?: 'direct' | 'programmatic'
  /** By default any native async call can overlap the next sample. In named
   * mode the Host waits for calls without a task_handle, preserving wire IDs. */
  readonly asyncSampling?: 'named'
  /** Optional host framing for independently authorized commands. Never a model
   * declaration. Ordinary argument deltas remain inert. Each committed unit goes
   * through the same availability, validation, budget, scheduler and executor. */
  openCommandStream?(context: Readonly<{
    sessionId: string
    turnId: string
    modelTurn: number
    callId: string
    signal: AbortSignal
    execute(args: JsonObject): Promise<Readonly<HarnessToolResult>>
  }>): {
    append(delta: string): void
    finish(call: Readonly<HarnessToolCall>): Promise<Readonly<HarnessToolResult>>
    cancel(): Promise<void>
  } | undefined
  /** A Host-owned full JSON Schema validator replaces Core's restricted subset. */
  readonly schemaValidation?: 'host'
  readonly concurrency?: 'serial' | 'parallel_safe'
  /** An orchestration container owns top-level order but never holds a leaf execution gate. */
  readonly executionKind?: 'orchestration' | 'interaction'
  /** Host lifecycle gate, evaluated before each model request. It does not grant execution authority. */
  isAvailable?(context: Readonly<HarnessToolResolverContext>): boolean | Promise<boolean>
  validate?(
    argumentsValue: JsonObject,
  ): HarnessSchemaValidationResult | Promise<HarnessSchemaValidationResult>
  execute(context: HarnessToolExecutionContext): HarnessToolResult | Promise<HarnessToolResult>
}

export interface HarnessModelUsage {
  /** Per-request cumulative snapshots. Omitted fields are unknown, not zero.
   * Cache counts are input details; reasoning is an output detail. Adapters
   * normalize disjoint native cache buckets into inputTokens before emitting. */
  /** Billing totals can include internal Provider samplings and are not a live prompt anchor. */
  readonly inputTokensScope?: 'request_input' | 'billing'
  /** Provider-reported original prompt size when billing spans multiple internal requests. */
  readonly requestInputTokens?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedInputTokens?: number
  /** Present only for partial cache observations. Excludes unpaired continuation inputs. */
  readonly cacheMeasuredInputTokens?: number
  readonly cacheWriteInputTokens?: number
  /** Write breakdown, already included in cacheWriteInputTokens. */
  readonly cacheWriteTokensByTtl?: Readonly<Partial<Record<'5m' | '30m' | '1h' | '12h', number>>>
  readonly reasoningOutputTokens?: number
  readonly totalTokens?: number
}

export interface HarnessModelCacheHint {
  /** Stable Provider cache identity. Content-prefix shape is described separately below. */
  readonly key: string
  readonly stablePrefixMessageCount: number
}

export type HarnessReasoningEffort =
  | 'none'
  | 'minimal'
  | 'low'
  | 'medium'
  | 'high'
  | 'xhigh'
  | 'max'

export type HarnessReasoningSummary = 'auto' | 'concise' | 'detailed' | 'none'

/** Provider-neutral controls for one answer-model sampling contract. */
export interface HarnessReasoningOptions {
  readonly enabled: boolean
  readonly effort: HarnessReasoningEffort
  readonly budgetTokens?: number
  readonly summary?: HarnessReasoningSummary
}

/** Provider-neutral strict-object output requested for one Harness turn. */
export interface HarnessFinalOutputContract {
  readonly name: string
  readonly jsonSchema: ObjectJsonSchema
  /** Keep the caller's admitted tools available while investigating before
   * the final JSON. Omitted contracts remain answer-only. */
  readonly toolMode?: 'available'
}

/** Core-validated, detached, immutable structured output. */
export interface HarnessFinalOutput {
  /** Retained validation evidence so storage decoding can re-establish this type. */
  readonly contract: Readonly<HarnessFinalOutputContract>
  readonly value: JsonObject
  readonly canonicalJson: string
}

export interface HarnessModelCapabilities {
  readonly asyncToolCalls?: boolean
  readonly toolCalls: boolean
  readonly reasoning: boolean
  /** Only an explicit true value admits a structured-final-output turn. */
  readonly finalOutputJsonSchema?: boolean
}

export interface HarnessModelRequest {
  readonly sessionId: string
  readonly turnId: string
  readonly requestId?: string
  readonly modelId?: string
  readonly systemPrompt?: string
  /** UTF-16 offset of a reusable system prefix. Zero means none; absent leaves adapter defaults. */
  readonly systemPromptCachePrefixLength?: number
  readonly messages: readonly HarnessModelMessage[]
  /** Projected `messages` index where the current turn begins (0..messages.length). */
  readonly turnStartMessageIndex?: number
  /** In-process translation of transcript boundaries for step-local Host context after compaction. */
  readonly messageTimeline?: Readonly<{
    sourceMessageCount: number
    project(sourceMessageCount: number): number
  }>
  readonly context: readonly HarnessExternalContext[]
  /** Request-local user instruction projected after external context. */
  readonly trailingUserInstruction?: string
  /** Only the built-in compactor's own instruction, without custom text or user focus. */
  readonly internalCompactionInstruction?: true
  readonly tools: readonly HarnessToolDefinition[]
  /** Provider-executed tools for this sampling only; absent means none were selected. */
  readonly hostedTools?: readonly HarnessHostedToolDescriptor[]
  readonly cacheHint: HarnessModelCacheHint
  /** Host-selected processing speed for answer sampling. The adapter maps supported tiers to its protocol. */
  readonly speedTier?: 'standard' | 'fast' | 'ultrafast' | 'flex'
  readonly reasoning?: Readonly<HarnessReasoningOptions>
  readonly finalOutput?: Readonly<HarnessFinalOutputContract>
  readonly maxOutputTokens?: number
  readonly signal: AbortSignal
  /** In-process input channel. The adapter reports acceptance only after upstream acknowledgement. */
  readonly steering?: Readonly<{
    subscribe: (listener: () => void) => () => void
    receive: () => Promise<readonly HarnessSteeringInput[]>
  }>
}

export type HarnessModelFailure = Readonly<{
  kind: 'context_window_exceeded' | 'network_unreachable'
}>

export type HarnessModelEvent =
  | Readonly<{
      type: 'steering'
      inputs: readonly HarnessSteeringInput[]
      /** Deferred inputs were already accepted. Boundary inputs were never sent. Both remain owned by Core. */
      status: 'accepted' | 'applied' | 'failed' | 'unknown' | 'deferred' | 'boundary'
      message?: string
    }>
  | Readonly<{ type: 'provider_activity'; activity: Readonly<HarnessProviderActivity>; replaySafe?: boolean }>
  | Readonly<{
      type: 'provider_continuation'
      continuation: HarnessProviderContinuation
    }>
  | Readonly<{
      /** Display-only progress. It never authorizes tool execution. */
      type: 'tool_call_delta'
      callId: string
      name?: string
      argumentsDelta: string
    }>
  | Readonly<{
      type: 'text_delta'
      delta: string
    }>
  | Readonly<{
      type: 'reasoning_delta'
      delta: string
    }>
  | Readonly<{
      type: 'tool_call'
      call: HarnessToolCall
    }>
  | Readonly<{
      type: 'usage'
      usage: HarnessModelUsage
      /** The Provider reported its terminal usage, independent of output validity. */
      final?: boolean
    }>
  | Readonly<{
      type: 'metadata'
      metadata: JsonObject
      /** Host diagnostics with no Provider output or side effect; safe to retain across a request retry. */
      replaySafe?: boolean
    }>
  | Readonly<{
      type: 'final_output'
      value: JsonObject
    }>
  | Readonly<{
      type: 'done'
      finishReason?: string
      readonly nextAction?: 'complete' | 'host_tools' | 'provider_continuation' | 'incomplete'
      /** The Provider interrupted this sample and abandoned its unconfirmed tool progress. */
      readonly discardUnfinishedToolDrafts?: true
      readonly outcome?: Readonly<HarnessIncompleteOutcome>
    }>
  | Readonly<{
      type: 'error'
      message: string
      code?: string
      retryable?: boolean
      /** Upstream minimum wait before retrying this request; not a turn deadline. */
      retryAfterMs?: number
      failure?: HarnessModelFailure
    }>

export interface HarnessModel {
  /** Absence means unknown and must not be treated as admission evidence. */
  readonly capabilities?: Readonly<HarnessModelCapabilities>
  stream(request: HarnessModelRequest): AsyncIterable<HarnessModelEvent>
  /** Release request transport state after the Host turn is durably terminal. */
  releaseTurn?(sessionId: string, turnId: string): void
}

/**
 * Core-visible input whose provider token cost must be bounded synchronously.
 * An estimator may implement provider-specific serialization and tokenization;
 * Core never imports a provider SDK.
 */
export interface HarnessInputTokenEstimation {
  readonly messages: readonly HarnessModelMessage[]
  readonly context: readonly HarnessExternalContext[]
  readonly systemPrompt?: string
  readonly tools: readonly HarnessToolDefinition[]
  readonly finalOutput?: Readonly<HarnessFinalOutputContract>
  readonly accounting: Readonly<{
    /** Compatibility hint available to injected estimators; Core's default ignores it. */
    approximateCharactersPerToken: number
    /** Fallback structural cost used by Core's UTF-8-byte policy. */
    messageOverheadTokens: number
    /** Fallback per-image cost used by Core's UTF-8-byte policy. */
    imageTokenEstimate: number
  }>
}

/**
 * Synchronous boundary between provider-neutral Core and provider tokenization.
 *
 * Both methods must be synchronous, deterministic, non-negative, and monotonic
 * when whole messages or text are appended. The consuming boundary defines the
 * required accuracy: compaction-request fitting requires a conservative bound,
 * while trigger and retention planning may use a best-effort approximation.
 * Core keeps those roles separate so an approximation never becomes final
 * admission evidence by accident.
 */
export interface HarnessInputTokenEstimator {
  estimateInputTokens(input: Readonly<HarnessInputTokenEstimation>): number
  estimateTextTokens(
    text: string,
    accounting: HarnessInputTokenEstimation['accounting'],
  ): number
}

export interface HarnessCompactionRequest {
  readonly focusInstruction?: string
  readonly sessionId: string
  /** Optional shared prompt-cache routing identity; defaults to `sessionId`. */
  readonly cacheIdentity?: string
  readonly turnId: string
  readonly modelId?: string
  readonly systemPrompt?: string
  readonly systemPromptCachePrefixLength?: number
  /** Planning hint for the summary request; an estimate above it does not prove overflow. */
  readonly inputCapacityTokens: number
  /** Optional caller-owned model request limit; absent leaves output sizing to the model adapter. */
  readonly maxOutputTokens?: number
  /** Same reasoning settings as the corresponding normal model request. */
  readonly reasoning?: Readonly<HarnessReasoningOptions>
  /** Number of leading messages that carry an earlier checkpoint summary. */
  readonly previousSummaryMessageCount: 0 | 1
  /** Number of model-visible source messages offered after the carry summary; history-only records are excluded. */
  readonly sourceMessageCount: number
  readonly tokenAccounting: Readonly<{
    approximateCharactersPerToken: number
    messageOverheadTokens: number
    imageTokenEstimate: number
  }>
  /** Conservative planning estimate; it must not independently reject the request. */
  readonly inputTokenEstimator: HarnessInputTokenEstimator
  /** Best-effort estimator used for summary targets and reduction checks. */
  readonly planningInputTokenEstimator?: HarnessInputTokenEstimator
  /** Same Provider-visible external context used by the corresponding answer projection. */
  readonly context: readonly HarnessExternalContext[]
  /** Same ordered Provider-visible tool definitions used by the corresponding answer projection. */
  readonly tools: readonly HarnessToolDefinition[]
  readonly messages: readonly HarnessModelMessage[]
  /** Advisory summary-size target; it is not a wire output cap or acceptance gate. */
  readonly targetTokens: number
  readonly signal: AbortSignal
}

export interface HarnessCompactionResult {
  readonly summary: readonly HarnessContentPart[]
  /**
   * Prefix of the offered model-visible source that the summary actually covers. The
   * omitted suffix remains in the transcript and the next model projection.
   */
  readonly coveredSourceMessageCount?: number
  /** A smaller source batch succeeded after this compactor observed provider overflow. */
  readonly reducedAfterProviderOverflow?: true
  readonly metadata?: JsonObject
}

export interface HarnessCompactor {
  /** The compactor owns model timeout, cancellation, and iterator cleanup. */
  readonly managesModelLifecycle?: boolean
  compact(request: HarnessCompactionRequest): Promise<HarnessCompactionResult>
}

export interface HarnessContextCheckpoint {
  readonly id: string
  readonly createdAt: number
  readonly sourceMessageCount: number
  readonly sourceMessageIds: readonly string[]
  readonly summary: readonly HarnessContentPart[]
  /** Persisted tool-only checkpoints retain their original coverage semantics when read. New compaction does not produce them. */
  readonly sourceProjection?: 'tool_results'
  readonly estimatedTokensBefore: number
  readonly estimatedTokensAfter: number
  readonly metadata?: JsonObject
}

export type HarnessTurnStatus = 'running' | 'completed' | 'failed' | 'cancelled'

export interface HarnessTurnSnapshot {
  readonly id: string
  readonly status: HarnessTurnStatus
  readonly startedAt: number
  readonly completedAt?: number
  readonly inputMessageId: string
  /** Additional user inputs retained in this turn, including native steering. */
  readonly steeringMessageIds?: readonly string[]
  /** Reserved ID for this turn's terminal assistant outcome. */
  readonly assistantMessageId?: string
  /** Host-supplied metadata reserved for the terminal assistant outcome. */
  readonly assistantMetadata?: JsonObject
  readonly outputMessageIds: readonly string[]
  readonly outcome?: Readonly<HarnessIncompleteOutcome>
  readonly samplingCheckpoint?: Readonly<HarnessSamplingCheckpoint>
  /** Last durable streaming observation, committed or recovered into messages by Core. */
  readonly pendingAssistant?: Readonly<HarnessMessage>
  /** Previous failed request, when this attempt reuses its user input and checkpoint. */
  readonly retryOf?: string
  /** Previous settled turn resumed by a Host event or explicit interrupted-work resumption. */
  readonly continuationOf?: string
  /** Identifies the live runtime owner; another runtime must not auto-recover it. */
  readonly runtimeId?: string
  readonly modelId?: string
  readonly error?: Readonly<{
    code?: string
    message: string
    retryable?: boolean
  }>
}

export interface HarnessSessionSnapshot {
  readonly schemaVersion: typeof HARNESS_SESSION_SNAPSHOT_SCHEMA_VERSION
  readonly id: string
  readonly revision: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly modelId?: string
  readonly systemPrompt?: string
  readonly systemPromptCachePrefixLength?: number
  readonly messages: readonly HarnessMessage[]
  readonly turns: readonly HarnessTurnSnapshot[]
  readonly contextCheckpoints: readonly HarnessContextCheckpoint[]
  readonly metadata?: JsonObject
}

/**
 * Source-side compare-and-swap precondition for one atomic session import.
 *
 * `source_revision.token` is deliberately opaque to Core. A storage adapter
 * that bridges another durable authority owns both its interpretation and the
 * atomic source-CAS/target-create transaction.
 */
export type HarnessSessionImportExpectedSource =
  | Readonly<{ kind: 'absent' }>
  | Readonly<{ kind: 'source_revision'; token: string }>

/** Untrusted public input for importing one complete session snapshot. */
export interface HarnessSessionImportInput {
  readonly snapshot: unknown
  readonly expectedSource: HarnessSessionImportExpectedSource
  readonly signal?: AbortSignal
}

/** Fully decoded input passed only across the dedicated storage import port. */
export interface HarnessStorageImportInput {
  readonly snapshot: HarnessSessionSnapshot
  readonly expectedSource: HarnessSessionImportExpectedSource
  readonly signal: AbortSignal
}

export type HarnessSessionHistoryRewriteOperation =
  | 'edit_resend'
  | 'regenerate'
  | 'revert'

/** Fully decoded input for one destructive, compare-and-swap history rewrite. */
export interface HarnessStorageHistoryRewriteInput {
  readonly snapshot: HarnessSessionSnapshot
  readonly expectedRevision: number
  readonly retainedMessageCount: number
  readonly operation: HarnessSessionHistoryRewriteOperation
  /** The user-selected audit boundary, even when a safe rewrite cuts earlier. */
  readonly boundaryMessageId: string
  readonly signal: AbortSignal
}

export interface HarnessStorage {
  load(sessionId: string): Promise<HarnessSessionSnapshot | null>
  /** Optional validated transcript view backed by immutable storage for the active turn. */
  loadForTurn?(sessionId: string): Promise<HarnessSessionSnapshot | null>
  /** Optional same-revision payload release after an exact successful commit. */
  deferPersistedToolResult?(snapshot: HarnessSessionSnapshot, messageId: string): HarnessSessionSnapshot
  save(
    snapshot: HarnessSessionSnapshot,
    expectedRevision: number | null,
  ): Promise<void>
  /**
   * Atomically verifies `expectedSource` and creates the revision-zero target.
   * Rejection must leave both source and target authority unchanged. Once the
   * durable commit occurs, implementations must resolve even if `signal`
   * aborts so callers never observe an ambiguous failed import.
   */
  importSession?(input: Readonly<HarnessStorageImportInput>): Promise<void>
  /**
   * Atomically replaces one session with a planned, revision-incremented
   * transcript prefix. Rejection must leave the previous revision unchanged.
   * Once the durable commit occurs, implementations must resolve even if
   * `signal` aborts so callers never observe an ambiguous failed rewrite.
   */
  rewriteSessionHistory?(
    input: Readonly<HarnessStorageHistoryRewriteInput>,
  ): Promise<void>
  delete(sessionId: string, expectedRevision: number): Promise<void>
  list(): Promise<readonly HarnessSessionSnapshot[]>
}

export interface HarnessRuntimeServices {
  readonly now: () => number
  readonly createId: (
    kind: 'runtime' | 'message' | 'turn' | 'compaction',
  ) => string
  readonly sleep: (milliseconds: number, signal: AbortSignal) => Promise<void>
}

export interface HarnessSteeringInput {
  readonly id: string
  readonly message: readonly HarnessContentPart[]
  readonly metadata?: JsonObject
  readonly context?: readonly HarnessExternalContext[]
}

export interface HarnessSteeringBoundary {
  readonly sessionId: string
  readonly turnId: string
  readonly session: HarnessSessionSnapshot
  readonly signal: AbortSignal
}

export interface HarnessTurnInput {
  /** Host owns the activity lifetime. A restart
   * atomically masks the preceding transcript when appending a fresh input. */
  readonly historyBoundary?: Readonly<{ mode: 'append' | 'restart'; expectedRevision: number | null }>
  /** Declaration-only prefix inherited by a fork. The current Host resolver still owns every invocation. */
  readonly forkToolDeclarations?: readonly HarnessToolDefinition[]
  readonly speedTier?: HarnessModelRequest['speedTier']
  /** Trusted Host extensions; callbacks never grant tool authority or own goal scheduling. */
  readonly lifecycle?: Readonly<{
    beforeTurn?: (boundary: Readonly<HarnessSteeringBoundary>) => readonly HarnessExternalContext[] | Promise<readonly HarnessExternalContext[]>
    /** Derive model-facing context from retained history. Checkpoints keep the original turn's context for retry. */
    projectContext?: (input: Readonly<Pick<HarnessModelRequest, 'messages' | 'context'> & {
      messageTimeline: NonNullable<HarnessModelRequest['messageTimeline']>
    }>) => readonly HarnessExternalContext[]
    beforeModelRequest?: (boundary: Readonly<HarnessSteeringBoundary> & { readonly requestId: string }) => readonly HarnessExternalContext[] | Promise<readonly HarnessExternalContext[]>
    /** Synchronous policy context derived from the final input, including late steering. */
    finalizeModelRequest?: (boundary: Readonly<HarnessSteeringBoundary> & { readonly requestId: string }) => readonly HarnessExternalContext[]
    /** Optional Host receipt after a single synchronous call has durably succeeded.
     * Return undefined to keep sampling. Stop hooks and pending input take priority. */
    toolReceipt?: (boundary: Readonly<HarnessSteeringBoundary> & { readonly call: Readonly<HarnessToolCall> }) => string | undefined
    beforeStop?: (boundary: Readonly<HarnessSteeringBoundary> & { readonly lastAssistantText: string; readonly stopHookActive: boolean }) => readonly HarnessExternalContext[] | Promise<readonly HarnessExternalContext[]>
  }>
  readonly subscribeSteering?: (sessionId: string, listener: () => void) => () => void
  readonly sessionId: string
  /** Optional shared prompt-cache routing identity; defaults to `sessionId`. */
  readonly cacheIdentity?: string
  /** Optional host-bound durable identity for this turn. */
  readonly turnId?: string
  /** Explicitly retry this failed Provider request from its durable input checkpoint. */
  readonly retryOf?: string
  /**
   * Continue the latest successfully completed turn after a Host runtime event.
   * Reuses its exact user input without appending another user message. The Host
   * supplies the new event through context and owns whether resumption is wanted.
   */
  readonly continueFromTurnId?: string
  /** Host-authorized resumption after a failed/cancelled turn; never automatic by default. */
  readonly allowInterruptedContinuation?: boolean
  /** Optional host-bound durable identity for the input message. */
  readonly inputMessageId?: string
  /**
   * Reuses an unowned user message already at the transcript tail. Requires an
   * explicit `inputMessageId` and byte-equivalent canonical content; Core adds
   * only the new running turn and never rewrites or appends the user message.
   */
  readonly reuseInputMessage?: boolean
  /** Host admission projection after validating the original, unowned input tail. */
  readonly reusedInputText?: Readonly<Record<string, string>>
  /** Host formatting at assistant message commit, after streaming has settled. */
  readonly formatAssistantText?: (text: string) => string
  /** Optional host-bound durable identity for the terminal assistant outcome. */
  readonly assistantMessageId?: string
  /** Host-supplied metadata for the terminal assistant outcome, not the user input. */
  readonly assistantMetadata?: JsonObject
  /**
   * Trusted in-process Host seam called at most once immediately before Core
   * commits the terminal assistant outcome. Its JSON object is shallow-merged
   * over `assistantMetadata`, then cloned, bounded, and persisted by Core.
   */
  readonly resolveTerminalAssistantMetadata?: () => JsonObject | undefined
  /**
   * Host-owned pending input. Core polls at sampling boundaries; native steering
   * may claim it during sampling through the in-process channel. A returned item
   * is not a receipt. input_accepted follows durable retention; ordinary input
   * also enters a sampling checkpoint, while native delivery has separate status
   * observations. Hosts retain input until the receipt or durable recovery.
   */
  readonly receiveSteering?: (boundary: Readonly<HarnessSteeringBoundary>) =>
    readonly HarnessSteeringInput[] | Promise<readonly HarnessSteeringInput[]>
  readonly message: readonly HarnessContentPart[]
  readonly modelId?: string
  /** Total model context window. Core subtracts its output reserve from this value. */
  readonly contextWindowTokens?: number
  /**
   * Effective provider-visible input capacity after all output/safety reserves.
   * Local estimates use this as a compaction target. The Provider remains the
   * authority when no exact count for the final serialized request is available.
   */
  readonly inputCapacityTokens?: number
  /**
   * Absolute provider-visible input size that starts automatic compaction.
   * Hosts should derive this independently from the hard input capacity.
   */
  readonly autoCompactTriggerTokens?: number
  /**
   * One-shot best estimate for the first answer projection of this turn. A host
   * may derive it from the latest Provider usage plus an estimated local delta.
   * Core uses it only to decide whether automatic compaction should start.
   */
  readonly initialInputTokenEstimate?: number
  /**
   * Disables only estimate-triggered automatic token compaction for this turn.
   * Manual compaction, retained-media safety, and Provider-overflow recovery
   * remain available. Defaults to true for backwards compatibility.
   */
  readonly automaticTokenCompaction?: boolean
  readonly maxOutputTokens?: number
  readonly compactionMaxOutputTokens?: number
  readonly reasoning?: Readonly<HarnessReasoningOptions>
  readonly finalOutput?: Readonly<HarnessFinalOutputContract>
  /**
   * Provider-executed tools the Host selected for this turn. Only the answer
   * projection receives them; compaction and other Core-issued model requests
   * carry their own tool contracts and never inherit these.
   */
  readonly hostedTools?: readonly HarnessHostedToolDescriptor[]
  readonly systemPrompt?: string
  /** Requires systemPrompt; replacing the prompt without this hint clears the previous boundary. */
  readonly systemPromptCachePrefixLength?: number
  readonly context?: readonly HarnessExternalContext[]
  readonly metadata?: JsonObject
  readonly signal?: AbortSignal
}

/** Provider-neutral inputs for an explicit, non-turn session compaction. */
export interface HarnessSessionCompactionInput {
  readonly focusInstruction?: string
  readonly sessionId: string
  /** Optional shared prompt-cache routing identity; defaults to `sessionId`. */
  readonly cacheIdentity?: string
  /** Total model context window. Core reserves its configured answer output budget. */
  readonly contextWindowTokens?: number
  /** Effective provider-visible answer input capacity. */
  readonly inputCapacityTokens?: number
  /** Optional compatibility override for callers that explicitly own the model request limit. */
  readonly compactionMaxOutputTokens?: number
  /** Same reasoning settings as the corresponding normal model request. */
  readonly reasoning?: Readonly<HarnessReasoningOptions>
  /** Ephemeral context included in the compaction request and its budget accounting. */
  readonly context?: readonly HarnessExternalContext[]
  /** Optional exact Provider-visible tool surface for an out-of-turn compaction request. */
  readonly tools?: readonly HarnessToolDefinition[]
  readonly signal?: AbortSignal
}

export interface HarnessSessionCompactionResult {
  readonly status: 'compacted' | 'unchanged'
  readonly session: HarnessSessionSnapshot
  readonly checkpoint?: HarnessContextCheckpoint
}

interface HarnessEventBase {
  readonly sequence: number
  readonly sessionId: string
  readonly turnId: string
  readonly timestamp: number
}

export type HarnessEvent =
  | (HarnessEventBase & Readonly<{ type: 'tool_progress'; callId: string; modelTurn: number; parentCallId?: string; progress: JsonObject }>)
  | (HarnessEventBase & Readonly<{ type: 'assistant_message'; message: HarnessMessage }>)
  | (HarnessEventBase & Readonly<{ type: 'steering'; inputIds: readonly string[]; status: 'accepted' | 'applied' | 'failed' | 'unknown'; message?: string }>)
  | (HarnessEventBase & Readonly<{ type: 'tools_waiting'; callIds: readonly string[] }>)
  | (HarnessEventBase & Readonly<{
      type: 'input_accepted'
      inputMessage: HarnessMessage
      session: HarnessSessionSnapshot
    }>)
  | (HarnessEventBase & Readonly<{ type: 'provider_activity'; activity: Readonly<HarnessProviderActivity> }>)
  | (HarnessEventBase & Readonly<{
      type: 'turn_started'
      inputMessage: HarnessMessage
    }>)
  | (HarnessEventBase & Readonly<{
      type: 'context_compacted'
      checkpoint: HarnessContextCheckpoint
    }>)
  | (HarnessEventBase & Readonly<{
      type: 'model_started'
      requestId: string
      attempt: number
      modelTurn: number
      /** Diagnostic request position; retries are distinct from new user turns. */
      requestKind?: 'session_start' | 'turn_start' | 'continuation' | 'retry'
      /** First sampling to observe a checkpoint not present in the previous sampling. */
      afterCompaction?: boolean
    }>)
  | (HarnessEventBase & Readonly<{
      type: 'text_delta'
      delta: string
    }>)
  | (HarnessEventBase & Readonly<{
      type: 'reasoning_delta'
      delta: string
    }>)
  | (HarnessEventBase & Readonly<{
      type: 'tool_call_delta'
      callId: string
      name?: string
      argumentsDelta: string
    }>)
  | (HarnessEventBase & Readonly<{
      type: 'tool_call'
      call: HarnessToolCall
      parentCallId?: string
    }>)
  | (HarnessEventBase & Readonly<{
      type: 'tool_result'
      modelTurn?: number
      call: HarnessToolCall
      result: HarnessToolResult
      parentCallId?: string
    }>)
  | (HarnessEventBase & Readonly<{
      type: 'usage'
      usage: HarnessModelUsage
      requestId: string
      final?: boolean
    }>)
  | (HarnessEventBase & Readonly<{
      type: 'model_metadata'
      metadata: JsonObject
    }>)
  | (HarnessEventBase & Readonly<{
      type: 'final_output'
      output: Readonly<HarnessFinalOutput>
    }>)
  | (HarnessEventBase & Readonly<{
      type: 'attempt_reset'
      requestId: string
      attempt: number
      modelTurn: number
      reason: 'transient_retry' | 'context_overflow_compaction'
    }>)
  | (HarnessEventBase & Readonly<{
      type: 'retry_scheduled'
      attempt: number
      delayMs: number
      code?: string
      message?: string
      retryAt?: number
    }>)
  | (HarnessEventBase & Readonly<{
      type: 'turn_completed'
      finishReason?: string
      outcome?: Readonly<HarnessIncompleteOutcome>
      session: HarnessSessionSnapshot
    }>)
  | (HarnessEventBase & Readonly<{
      type: 'turn_failed'
      code?: string
      message: string
      /** Final model failure retryability after Core's bounded retry policy settles. */
      retryable?: boolean
      details?: JsonObject
      session: HarnessSessionSnapshot
    }>)
  | (HarnessEventBase & Readonly<{
      type: 'turn_cancelled'
      session: HarnessSessionSnapshot
    }>)
