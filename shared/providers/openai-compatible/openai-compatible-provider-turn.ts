// SPDX-License-Identifier: MPL-2.0
import type { ProviderTurnFinishReason } from '../providerTurnSettlementContract'
import {
  PROVIDER_TOOL_WIRE_NAME_MAX_LENGTH,
  isProviderToolWireName,
  isRecoverableProviderToolArgumentIssue,
  type ProviderMalformedToolCall as NeutralProviderMalformedToolCall,
  type ProviderReadyToolCall as NeutralProviderReadyToolCall,
  type ProviderToolTurn as NeutralProviderToolTurn,
} from '../providerToolProtocol'

export interface OpenAICompatibleProviderTurnLimits {
  maxContentChars: number | null
  maxReasoningChars: number | null
  maxToolCallIndex: number | null
  maxToolCallIdChars: number | null
  maxToolNameChars: number
  maxToolArgumentsChars: number | null
  maxToolArgumentsJsonDepth: number | null
  maxToolArgumentsJsonNodes: number | null
  maxChoicesPerPayload: number | null
  maxFinishReasonChars: number | null
  maxEvidenceEntries: number | null
}

export const DEFAULT_OPENAI_COMPATIBLE_PROVIDER_TURN_LIMITS = Object.freeze({
  // Output budgets are caller choices, not an inferred Provider protocol ceiling.
  maxContentChars: null,
  maxReasoningChars: null,
  maxToolCallIndex: null,
  maxToolCallIdChars: null,
  maxToolNameChars: PROVIDER_TOOL_WIRE_NAME_MAX_LENGTH,
  maxToolArgumentsChars: null,
  maxToolArgumentsJsonDepth: null,
  maxToolArgumentsJsonNodes: null,
  maxChoicesPerPayload: null,
  maxFinishReasonChars: null,
  maxEvidenceEntries: null,
}) satisfies Readonly<OpenAICompatibleProviderTurnLimits>

export type ProviderTurnSource = 'stream' | 'non_stream' | 'unknown'

export type ProviderTurnTerminationStatus =
  | 'completed'
  | 'cancelled'
  | 'early_eof'
  | 'timeout'
  | 'error'

export interface ProviderTurnFinalizeOptions {
  status?: ProviderTurnTerminationStatus
  errorCode?: string
}

export interface ProviderTurnUsage {
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
  cachedInputTokens?: number
  cacheWriteInputTokens?: number
  cacheWriteTokensByTtl?: Readonly<Partial<Record<'5m' | '30m' | '1h' | '12h', number>>>
  reasoningTokens?: number
}

/** TTL details partition a write total, including on gateways that emit both aliases. */
export function readCacheWriteTokensByTtl(raw: unknown): ProviderTurnUsage['cacheWriteTokensByTtl'] {
  if (!isRecord(raw)) return undefined
  const writes: Partial<Record<'5m' | '30m' | '1h' | '12h', number>> = {}
  for (const ttl of ['5m', '30m', '1h', '12h'] as const) {
    const count = raw[`ttl_${ttl}_tokens`] ?? raw[`ephemeral_${ttl}_input_tokens`]
      ?? raw[`input_cache_write_${ttl}_tokens`]
    if (isNonNegativeSafeInteger(count)) writes[ttl] = count
  }
  return Object.keys(writes).length ? Object.freeze(writes) : undefined
}

export type ProviderToolCallIssue =
  | 'missing_id'
  | 'invalid_id'
  | 'id_conflict'
  | 'id_limit_exceeded'
  | 'unsupported_type'
  | 'missing_name'
  | 'invalid_name'
  | 'name_conflict'
  | 'name_limit_exceeded'
  | 'missing_arguments'
  | 'invalid_arguments'
  | 'arguments_limit_exceeded'
  | 'arguments_invalid_json'
  | 'arguments_not_object'
  | 'arguments_json_depth_exceeded'
  | 'arguments_json_nodes_exceeded'

export interface ReadyProviderToolCall extends NeutralProviderReadyToolCall {}

export interface MalformedProviderToolCall
  extends Omit<NeutralProviderMalformedToolCall, 'issues'> {
  issues: readonly [ProviderToolCallIssue, ...ProviderToolCallIssue[]]
}

export type ProviderToolCall = ReadyProviderToolCall | MalformedProviderToolCall

export type ProviderLimitField =
  | 'content'
  | 'reasoning_content'
  | 'tool_calls'
  | 'tool_call_index'
  | 'tool_call_id'
  | 'tool_name'
  | 'tool_arguments'
  | 'choices'
  | 'finish_reason'

export type ProviderMalformedPayloadIssue =
  | 'choices_not_array'
  | 'choice_not_object'
  | 'choice_index_invalid'
  | 'selected_choice_duplicated'
  | 'selected_choice_missing'
  | 'delta_missing'
  | 'message_missing'
  | 'message_role_invalid'
  | 'content_not_string'
  | 'refusal_not_string'
  | 'reasoning_not_string'
  | 'tool_calls_not_array'
  | 'tool_call_not_object'
  | 'legacy_function_call'
  | 'payload_after_finish'
  | 'finish_reason_not_string'

export type ProviderUsageField =
  | 'usage'
  | 'prompt_tokens'
  | 'completion_tokens'
  | 'total_tokens'
  | 'prompt_tokens_details'
  | 'completion_tokens_details'
  | 'cached_tokens'
  | 'prompt_cache_hit_tokens'
  | 'cache_read_input_tokens'
  | 'cache_read_tokens'
  | 'cache_write_tokens'
  | 'cache_creation_input_tokens'
  | 'cache_creation_tokens'
  | 'reasoning_tokens'

export type ProviderProtocolEvidence =
  | {
      kind: 'malformed_payload'
      severity: 'error'
      issue: ProviderMalformedPayloadIssue
      choiceIndex?: number
    }
  | {
      kind: 'malformed_tool_call'
      severity: 'warning' | 'error'
      toolCallIndex: number | null
      issue: ProviderToolCallIssue | 'invalid_index'
    }
  | {
      kind: 'limit_exceeded'
      severity: 'error'
      field: ProviderLimitField
      limit: number
      observedAtLeast: number
      toolCallIndex?: number
    }
  | {
      kind: 'finish_reason'
      severity: 'warning' | 'error'
      issue: 'missing' | 'unknown' | 'conflicting' | 'normalized'
      rawFinishReason?: string
      normalizedFinishReason?: ProviderTurnFinishReason
    }
  | {
      kind: 'finish_payload_mismatch'
      severity: 'error'
      mismatch:
        | 'tool_calls_finish_without_tool_calls'
        | 'tool_calls_finish_without_ready_tool_calls'
        | 'tool_calls_payload_with_non_tool_finish'
        | 'tool_calls_payload_without_finish'
      finishReason: ProviderTurnFinishReason
      toolCallCount: number
      readyToolCallCount: number
    }
  | {
      kind: 'malformed_usage'
      severity: 'warning' | 'error'
      field: ProviderUsageField
      issue: 'not_object' | 'invalid_number' | 'missing_tokens' | 'total_mismatch' | 'detail_exceeds_total'
    }
  | {
      kind: 'transport'
      severity: 'warning' | 'error'
      status: Exclude<ProviderTurnTerminationStatus, 'completed'>
      errorCode?: string
    }

export type ProviderTurnDeltaEvent =
  | { type: 'content_delta'; delta: string }
  | { type: 'reasoning_delta'; delta: string }
  | {
      type: 'tool_call_delta'
      index: number
      delta: {
        id?: string
        type?: 'function'
        name?: string
        arguments?: string
      }
    }
  | {
      type: 'finish_reason'
      finishReason: ProviderTurnFinishReason
      rawFinishReason: string
    }
  | { type: 'usage'; usage: ProviderTurnUsage }
  | { type: 'protocol_evidence'; evidence: ProviderProtocolEvidence }

export interface ProviderTurn extends NeutralProviderToolTurn {
  source: ProviderTurnSource
  choiceIndex: number
  content: string
  reasoningContent: string
  refusalObserved: boolean
  toolCalls: readonly ProviderToolCall[]
  toolCallsTruncated?: true
  finishReason: ProviderTurnFinishReason
  rawFinishReason?: string
  usage?: ProviderTurnUsage
  terminationStatus: ProviderTurnTerminationStatus
  protocolEvidence: readonly ProviderProtocolEvidence[]
  protocolValid: boolean
  evidenceTruncated: boolean
}

export interface OpenAICompatibleProviderTurnAssemblerOptions {
  choiceIndex?: number
  limits?: Partial<OpenAICompatibleProviderTurnLimits>
}

interface BoundedAppendResult {
  accepted: string
  truncated: boolean
  observedLength: number
}

class BoundedTextAccumulator {
  private chunks: string[] = []
  private charCount = 0

  constructor(private readonly maxChars: number | null) {}

  get length() {
    return this.charCount
  }

  append(value: string): BoundedAppendResult {
    const observedLength = this.charCount + value.length
    if (!value || (this.maxChars !== null && this.charCount >= this.maxChars)) {
      return {
        accepted: '',
        truncated: value.length > 0,
        observedLength,
      }
    }
    const accepted = this.maxChars === null ? value : value.slice(0, this.maxChars - this.charCount)
    if (accepted) {
      if (this.chunks.length >= 1_024) {
        this.chunks = [this.chunks.join('')]
      }
      this.chunks.push(accepted)
      this.charCount += accepted.length
    }
    return {
      accepted,
      truncated: accepted.length !== value.length,
      observedLength,
    }
  }

  read() {
    if (this.chunks.length === 0) return ''
    if (this.chunks.length > 1) {
      this.chunks = [this.chunks.join('')]
    }
    return this.chunks[0]!
  }
}

interface MutableProviderToolCall {
  index: number
  id: string
  name: string
  arguments: BoundedTextAccumulator
  issues: Set<ProviderToolCallIssue>
}

type MutableDelta = {
  id?: string
  type?: 'function'
  name?: string
  arguments?: string
}

const NORMALIZED_FINISH_REASONS = new Set<ProviderTurnFinishReason>([
  'stop',
  'tool_calls',
  'length',
  'end_turn_false',
  'cancelled',
  'error',
  'unknown',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** A successful HTTP response can carry an error beside a valid-looking tool call. */
export function readChatCompletionError(payload: unknown, streaming: boolean): unknown | undefined {
  if (!isRecord(payload)) return undefined
  if (payload.error) return payload.error
  if (!Array.isArray(payload.choices)) return undefined
  for (const [offset, choice] of payload.choices.entries()) {
    if (!isRecord(choice) || (choice.index === undefined ? offset : choice.index) !== 0) continue
    const message = streaming ? choice.delta : choice.message
    if (isRecord(message) && message.error) return message.error
  }
  return undefined
}

function toolArgumentsComplexityIssue(
  value: Readonly<Record<string, unknown>>,
  limits: Readonly<OpenAICompatibleProviderTurnLimits>,
): ProviderToolCallIssue | undefined {
  if (limits.maxToolArgumentsJsonDepth === null && limits.maxToolArgumentsJsonNodes === null) return undefined
  const pending: Array<{ value: unknown; depth: number }> = [{ value, depth: 0 }]
  let nodes = 0
  while (pending.length > 0) {
    const current = pending.pop()!
    nodes += 1
    if (limits.maxToolArgumentsJsonNodes !== null && nodes > limits.maxToolArgumentsJsonNodes) {
      return 'arguments_json_nodes_exceeded'
    }
    if (limits.maxToolArgumentsJsonDepth !== null && current.depth > limits.maxToolArgumentsJsonDepth) {
      return 'arguments_json_depth_exceeded'
    }
    if (!current.value || typeof current.value !== 'object') continue
    const children = Array.isArray(current.value)
      ? current.value
      : Object.values(current.value as Record<string, unknown>)
    for (const child of children) {
      pending.push({ value: child, depth: current.depth + 1 })
    }
  }
  return undefined
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value >= 0
}

function normalizeFinishReason(raw: string): {
  finishReason: ProviderTurnFinishReason
  normalization?: 'unknown' | 'normalized'
} {
  if (NORMALIZED_FINISH_REASONS.has(raw as ProviderTurnFinishReason)) {
    return { finishReason: raw as ProviderTurnFinishReason }
  }
  if (raw === 'content_filter') {
    return { finishReason: 'error', normalization: 'normalized' }
  }
  return { finishReason: 'unknown', normalization: 'unknown' }
}

function requirePositiveInteger(name: string, value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer.`)
  }
  return value
}

function resolveLimits(
  override: Partial<OpenAICompatibleProviderTurnLimits> | undefined,
): Readonly<OpenAICompatibleProviderTurnLimits> {
  const limits = {
    ...DEFAULT_OPENAI_COMPATIBLE_PROVIDER_TURN_LIMITS,
    ...override,
  }
  for (const [name, value] of Object.entries(limits)) {
    if (name !== 'maxToolNameChars' && value === null) continue
    requirePositiveInteger(name, value)
  }
  return Object.freeze(limits)
}

/**
 * Builds one provider-neutral turn from either ChatCompletion chunks or one
 * non-streaming ChatCompletion. The assembler never executes tool calls: it
 * only labels fully formed function calls as `ready` after JSON-object
 * validation.
 */
export class OpenAICompatibleProviderTurnAssembler {
  readonly choiceIndex: number
  readonly limits: Readonly<OpenAICompatibleProviderTurnLimits>

  private readonly content: BoundedTextAccumulator
  private readonly reasoning: BoundedTextAccumulator
  private readonly toolCalls = new Map<number, MutableProviderToolCall>()
  private readonly streamToolCallIndexById = new Map<string, number>()
  private activeRemappedZeroSlot: number | undefined
  private readonly evidence: ProviderProtocolEvidence[] = []
  private readonly evidenceKeys = new Set<string>()
  private source: ProviderTurnSource = 'unknown'
  private usage: ProviderTurnUsage | undefined
  private rawFinishReason: string | undefined
  private normalizedFinishReason: ProviderTurnFinishReason | undefined
  private choiceObserved = false
  private finalized = false
  private evidenceWasTruncated = false
  private protocolErrorObserved = false
  private contentLimitRecorded = false
  private reasoningLimitRecorded = false
  private finishLimitRecorded = false
  private nonStreamCompletionObserved = false
  private refusalObserved = false

  constructor(options: OpenAICompatibleProviderTurnAssemblerOptions = {}) {
    const choiceIndex = options.choiceIndex ?? 0
    if (!isNonNegativeSafeInteger(choiceIndex)) {
      throw new RangeError('choiceIndex must be a non-negative safe integer.')
    }
    this.choiceIndex = choiceIndex
    this.limits = resolveLimits(options.limits)
    this.content = new BoundedTextAccumulator(this.limits.maxContentChars)
    this.reasoning = new BoundedTextAccumulator(this.limits.maxReasoningChars)
  }

  ingestChunk(rawChunk: unknown): readonly ProviderTurnDeltaEvent[] {
    this.assertOpen()
    this.assertSource('stream')
    const events: ProviderTurnDeltaEvent[] = []
    if (!isRecord(rawChunk)) {
      this.recordEvidence({
        kind: 'malformed_payload',
        severity: 'error',
        issue: 'choices_not_array',
      }, events)
      return events
    }
    this.ingestUsage(rawChunk.usage, events)
    if ((rawChunk.choices === undefined || rawChunk.choices === null) && rawChunk.usage !== undefined && rawChunk.usage !== null) {
      return events
    }
    this.ingestChoices(rawChunk.choices, 'stream', events)
    return events
  }

  ingestCompletion(rawCompletion: unknown): readonly ProviderTurnDeltaEvent[] {
    this.assertOpen()
    this.assertSource('non_stream')
    if (this.nonStreamCompletionObserved) {
      throw new Error('Only one non-streaming ChatCompletion may be ingested per assembler.')
    }
    this.nonStreamCompletionObserved = true
    const events: ProviderTurnDeltaEvent[] = []
    if (!isRecord(rawCompletion)) {
      this.recordEvidence({
        kind: 'malformed_payload',
        severity: 'error',
        issue: 'choices_not_array',
      }, events)
      return events
    }
    this.ingestUsage(rawCompletion.usage, events)
    this.ingestChoices(rawCompletion.choices, 'non_stream', events)
    return events
  }

  finalize(options: ProviderTurnFinalizeOptions = {}): ProviderTurn {
    this.assertOpen()
    this.finalized = true
    const terminationStatus = options.status ?? 'completed'
    if (terminationStatus !== 'completed') {
      this.recordEvidence({
        kind: 'transport',
        severity: terminationStatus === 'cancelled' ? 'warning' : 'error',
        status: terminationStatus,
        ...(options.errorCode ? { errorCode: options.errorCode.slice(0, 256) } : {}),
      })
    }
    if (!this.choiceObserved) {
      this.recordEvidence({
        kind: 'malformed_payload',
        severity: 'error',
        issue: 'selected_choice_missing',
        choiceIndex: this.choiceIndex,
      })
    }
    if (!this.normalizedFinishReason) {
      this.recordEvidence({
        kind: 'finish_reason',
        severity: 'error',
        issue: 'missing',
      })
    }

    // A terminal output limit or content filter does not settle a tool batch.
    const toolCallsTruncated = this.toolCalls.size > 0
      && (this.rawFinishReason === 'length' || this.rawFinishReason === 'content_filter' || this.rawFinishReason === 'sensitive')
    const toolCalls = toolCallsTruncated ? [] : this.finalizeToolCalls()
    const readyToolCallCount = toolCalls.filter((toolCall) => toolCall.status === 'ready').length
    const recoverableToolCallCount = toolCalls.filter((call) => call.status === 'malformed'
      && call.issues.every(isRecoverableProviderToolArgumentIssue)).length
    if (this.normalizedFinishReason === 'stop' && (readyToolCallCount > 0 || recoverableToolCallCount > 0)) {
      this.normalizedFinishReason = 'tool_calls'
      this.recordEvidence({
        kind: 'finish_reason',
        severity: 'warning',
        issue: 'normalized',
        ...(this.rawFinishReason ? { rawFinishReason: this.rawFinishReason } : {}),
        normalizedFinishReason: 'tool_calls',
      })
    }
    this.recordFinishPayloadEvidence(toolCalls.length, readyToolCallCount, recoverableToolCallCount)

    const finishReason = terminationStatus === 'cancelled'
      ? 'cancelled'
      : terminationStatus === 'timeout' || terminationStatus === 'error'
        ? 'error'
        : terminationStatus === 'early_eof'
          ? 'unknown'
          : this.normalizedFinishReason ?? 'unknown'

    const protocolValid = !this.protocolErrorObserved

    return {
      source: this.source,
      choiceIndex: this.choiceIndex,
      content: this.content.read(),
      reasoningContent: this.reasoning.read(),
      refusalObserved: this.refusalObserved,
      toolCalls,
      ...(toolCallsTruncated ? { toolCallsTruncated: true as const } : {}),
      finishReason,
      ...(this.rawFinishReason ? { rawFinishReason: this.rawFinishReason } : {}),
      ...(this.usage ? { usage: { ...this.usage } } : {}),
      terminationStatus,
      protocolEvidence: [...this.evidence],
      protocolValid,
      evidenceTruncated: this.evidenceWasTruncated,
    }
  }

  private assertOpen() {
    if (this.finalized) {
      throw new Error('Provider turn assembler has already been finalized.')
    }
  }

  private assertSource(source: Exclude<ProviderTurnSource, 'unknown'>) {
    if (this.source !== 'unknown' && this.source !== source) {
      throw new Error('Streaming and non-streaming provider payloads cannot be mixed in one turn.')
    }
    this.source = source
  }

  private ingestChoices(
    rawChoices: unknown,
    source: Exclude<ProviderTurnSource, 'unknown'>,
    events: ProviderTurnDeltaEvent[],
  ) {
    if (!Array.isArray(rawChoices)) {
      this.recordEvidence({
        kind: 'malformed_payload',
        severity: 'error',
        issue: 'choices_not_array',
      }, events)
      return
    }
    if (this.limits.maxChoicesPerPayload !== null && rawChoices.length > this.limits.maxChoicesPerPayload) {
      this.recordEvidence({
        kind: 'limit_exceeded',
        severity: 'error',
        field: 'choices',
        limit: this.limits.maxChoicesPerPayload,
        observedAtLeast: rawChoices.length,
      }, events)
    }

    let selectedChoice: Record<string, unknown> | undefined
    const inspectedCount = this.limits.maxChoicesPerPayload === null ? rawChoices.length : Math.min(rawChoices.length, this.limits.maxChoicesPerPayload)
    for (let offset = 0; offset < inspectedCount; offset += 1) {
      const rawChoice: unknown = rawChoices[offset]
      if (!isRecord(rawChoice)) {
        this.recordEvidence({
          kind: 'malformed_payload',
          severity: 'error',
          issue: 'choice_not_object',
        }, events)
        continue
      }
      const normalizedChoiceIndex = rawChoice.index === undefined
        ? offset
        : rawChoice.index
      if (!isNonNegativeSafeInteger(normalizedChoiceIndex)) {
        this.recordEvidence({
          kind: 'malformed_payload',
          severity: 'error',
          issue: 'choice_index_invalid',
        }, events)
        continue
      }
      if (normalizedChoiceIndex !== this.choiceIndex) continue
      if (selectedChoice) {
        this.recordEvidence({
          kind: 'malformed_payload',
          severity: 'error',
          issue: 'selected_choice_duplicated',
          choiceIndex: this.choiceIndex,
        }, events)
        continue
      }
      selectedChoice = rawChoice
    }

    if (!selectedChoice) return
    this.choiceObserved = true
    if (source === 'stream') {
      this.ingestStreamChoice(selectedChoice, events)
    } else {
      this.ingestNonStreamChoice(selectedChoice, events)
    }
  }

  private ingestStreamChoice(choice: Record<string, unknown>, events: ProviderTurnDeltaEvent[]) {
    if (!isRecord(choice.delta)) {
      if (
        (choice.delta !== undefined && choice.delta !== null)
        || (choice.finish_reason === undefined || choice.finish_reason === null)
      ) {
        this.recordEvidence({
          kind: 'malformed_payload',
          severity: 'error',
          issue: 'delta_missing',
          choiceIndex: this.choiceIndex,
        }, events)
      }
      this.ingestFinishReason(choice.finish_reason, events)
      return
    }
    const delta = choice.delta
    const reasoning = delta.reasoning_content ?? (typeof delta.reasoning === 'string' ? delta.reasoning : undefined)
    const hasNonEmptyStringOrInvalid = (value: unknown) => (
      value !== undefined && value !== null && (typeof value !== 'string' || value.length > 0)
    )
    const hasPayload = hasNonEmptyStringOrInvalid(delta.content)
      || hasNonEmptyStringOrInvalid(delta.refusal)
      || hasNonEmptyStringOrInvalid(reasoning)
      || (delta.tool_calls !== undefined && delta.tool_calls !== null && (!Array.isArray(delta.tool_calls) || delta.tool_calls.length > 0))
      || (delta.function_call !== undefined && delta.function_call !== null)
    if (this.rawFinishReason && hasPayload) {
      this.recordEvidence({
        kind: 'malformed_payload',
        severity: 'error',
        issue: 'payload_after_finish',
        choiceIndex: this.choiceIndex,
      }, events)
    }
    this.ingestContent(delta.content, events)
    this.ingestRefusal(delta.refusal, events)
    this.ingestReasoning(reasoning, events)
    this.ingestToolCallArray(delta.tool_calls, 'stream', events)
    if (delta.function_call !== undefined && delta.function_call !== null) {
      this.recordEvidence({
        kind: 'malformed_payload',
        severity: 'error',
        issue: 'legacy_function_call',
        choiceIndex: this.choiceIndex,
      }, events)
    }
    this.ingestFinishReason(choice.finish_reason, events)
  }

  private ingestNonStreamChoice(choice: Record<string, unknown>, events: ProviderTurnDeltaEvent[]) {
    if (!isRecord(choice.message)) {
      this.recordEvidence({
        kind: 'malformed_payload',
        severity: 'error',
        issue: 'message_missing',
        choiceIndex: this.choiceIndex,
      }, events)
      this.ingestFinishReason(choice.finish_reason, events)
      return
    }
    const message = choice.message
    if (message.role !== undefined && message.role !== null && message.role !== 'assistant') {
      this.recordEvidence({
        kind: 'malformed_payload',
        severity: 'error',
        issue: 'message_role_invalid',
        choiceIndex: this.choiceIndex,
      }, events)
    }
    // A complete message has no delta chronology. Project its reasoning before
    // the visible answer and tool calls so Core retains that presentation order.
    this.ingestReasoning(message.reasoning_content ?? (typeof message.reasoning === 'string' ? message.reasoning : undefined), events)
    this.ingestContent(message.content, events)
    this.ingestRefusal(message.refusal, events)
    this.ingestToolCallArray(message.tool_calls, 'non_stream', events)
    if (message.function_call !== undefined && message.function_call !== null) {
      this.recordEvidence({
        kind: 'malformed_payload',
        severity: 'error',
        issue: 'legacy_function_call',
        choiceIndex: this.choiceIndex,
      }, events)
    }
    this.ingestFinishReason(choice.finish_reason, events)
  }

  private ingestContent(rawContent: unknown, events: ProviderTurnDeltaEvent[]) {
    if (rawContent === null || rawContent === undefined) return
    if (typeof rawContent !== 'string') {
      this.recordEvidence({
        kind: 'malformed_payload',
        severity: 'error',
        issue: 'content_not_string',
        choiceIndex: this.choiceIndex,
      }, events)
      return
    }
    const append = this.content.append(rawContent)
    if (append.accepted) {
      events.push({ type: 'content_delta', delta: append.accepted })
    }
    if (append.truncated && !this.contentLimitRecorded && this.limits.maxContentChars !== null) {
      this.contentLimitRecorded = true
      this.recordEvidence({
        kind: 'limit_exceeded',
        severity: 'error',
        field: 'content',
        limit: this.limits.maxContentChars,
        observedAtLeast: append.observedLength,
      }, events)
    }
  }

  private ingestRefusal(rawRefusal: unknown, events: ProviderTurnDeltaEvent[]) {
    if (rawRefusal === null || rawRefusal === undefined) return
    this.refusalObserved = true
    if (typeof rawRefusal !== 'string') {
      this.recordEvidence({
        kind: 'malformed_payload',
        severity: 'error',
        issue: 'refusal_not_string',
        choiceIndex: this.choiceIndex,
      }, events)
      return
    }
    // Refusals are user-visible assistant output for ordinary chat, but retain
    // explicit evidence so structured-output consumers can reject them even if
    // a Provider also supplies syntactically valid JSON content.
    this.ingestContent(rawRefusal, events)
  }

  private ingestReasoning(rawReasoning: unknown, events: ProviderTurnDeltaEvent[]) {
    if (rawReasoning === null || rawReasoning === undefined) return
    if (typeof rawReasoning !== 'string') {
      this.recordEvidence({
        kind: 'malformed_payload',
        severity: 'error',
        issue: 'reasoning_not_string',
        choiceIndex: this.choiceIndex,
      }, events)
      return
    }
    const append = this.reasoning.append(rawReasoning)
    if (append.accepted) {
      events.push({ type: 'reasoning_delta', delta: append.accepted })
    }
    if (append.truncated && !this.reasoningLimitRecorded && this.limits.maxReasoningChars !== null) {
      this.reasoningLimitRecorded = true
      this.recordEvidence({
        kind: 'limit_exceeded',
        severity: 'error',
        field: 'reasoning_content',
        limit: this.limits.maxReasoningChars,
        observedAtLeast: append.observedLength,
      }, events)
    }
  }

  private ingestToolCallArray(
    rawToolCalls: unknown,
    source: Exclude<ProviderTurnSource, 'unknown'>,
    events: ProviderTurnDeltaEvent[],
  ) {
    if (rawToolCalls === null || rawToolCalls === undefined) return
    if (!Array.isArray(rawToolCalls)) {
      this.recordEvidence({
        kind: 'malformed_payload',
        severity: 'error',
        issue: 'tool_calls_not_array',
        choiceIndex: this.choiceIndex,
      }, events)
      return
    }
    // A payload may carry many fragments for one logical index. Consume every
    // fragment in order; argument budgets apply to the assembled call itself.
    for (let offset = 0; offset < rawToolCalls.length; offset += 1) {
      const rawToolCall: unknown = rawToolCalls[offset]
      if (!isRecord(rawToolCall)) {
        this.recordEvidence({
          kind: 'malformed_payload',
          severity: 'error',
          issue: 'tool_call_not_object',
          choiceIndex: this.choiceIndex,
        }, events)
        continue
      }
      const rawIndex = source === 'non_stream' ? offset : rawToolCall.index
      if (!isNonNegativeSafeInteger(rawIndex)) {
        this.recordEvidence({
          kind: 'malformed_tool_call',
          severity: 'error',
          toolCallIndex: null,
          issue: 'invalid_index',
        }, events)
        continue
      }
      let index: number = rawIndex
      if (source === 'stream' && index === 0) {
        const rawId = typeof rawToolCall.id === 'string' && rawToolCall.id ? rawToolCall.id : undefined
        const rawFnName = isRecord(rawToolCall.function)
          && typeof rawToolCall.function.name === 'string'
          && rawToolCall.function.name
          ? rawToolCall.function.name
          : undefined
        if (rawId) {
          const knownSlot = this.streamToolCallIndexById.get(rawId)
          if (knownSlot !== undefined) {
            index = knownSlot
            this.activeRemappedZeroSlot = knownSlot === 0 ? undefined : knownSlot
          } else {
            const existingAtSlot = this.toolCalls.get(0)
            if (existingAtSlot && existingAtSlot.id && existingAtSlot.id !== rawId && rawFnName) {
              let nextSlot = 1
              while (this.toolCalls.has(nextSlot)) nextSlot += 1
              this.activeRemappedZeroSlot = nextSlot
              index = nextSlot
            } else {
              this.activeRemappedZeroSlot = undefined
            }
            this.streamToolCallIndexById.set(rawId, index)
          }
        } else if (this.activeRemappedZeroSlot !== undefined) {
          index = this.activeRemappedZeroSlot
        }
      }
      if (this.limits.maxToolCallIndex !== null && index > this.limits.maxToolCallIndex) {
        this.recordEvidence({
          kind: 'limit_exceeded',
          severity: 'error',
          field: 'tool_call_index',
          limit: this.limits.maxToolCallIndex,
          observedAtLeast: index,
          toolCallIndex: index,
        }, events)
        continue
      }
      const toolCall = this.getOrCreateToolCall(index)
      if (!toolCall) continue
      const acceptedDelta: MutableDelta = {}

      if (rawToolCall.type !== undefined && rawToolCall.type !== 'function') {
        this.addToolIssue(toolCall, 'unsupported_type', events)
      } else if (rawToolCall.type === 'function') {
        acceptedDelta.type = 'function'
      }

      this.ingestToolStringField(toolCall, 'id', rawToolCall.id, acceptedDelta, events)
      if (isRecord(rawToolCall.function)) {
        this.ingestToolStringField(toolCall, 'name', rawToolCall.function.name, acceptedDelta, events)
        this.ingestToolArguments(toolCall, rawToolCall.function.arguments, acceptedDelta, events)
      } else if (rawToolCall.function !== undefined && rawToolCall.function !== null) {
        this.addToolIssue(toolCall, 'invalid_name', events)
        this.addToolIssue(toolCall, 'invalid_arguments', events)
      }

      if (Object.keys(acceptedDelta).length > 0) {
        events.push({
          type: 'tool_call_delta',
          index,
          delta: acceptedDelta,
        })
      }
    }
  }

  private getOrCreateToolCall(index: number) {
    const existing = this.toolCalls.get(index)
    if (existing) return existing
    const toolCall: MutableProviderToolCall = {
      index,
      id: '',
      name: '',
      arguments: new BoundedTextAccumulator(this.limits.maxToolArgumentsChars),
      issues: new Set<ProviderToolCallIssue>(),
    }
    this.toolCalls.set(index, toolCall)
    return toolCall
  }

  private ingestToolStringField(
    toolCall: MutableProviderToolCall,
    field: 'id' | 'name',
    rawValue: unknown,
    acceptedDelta: MutableDelta,
    events: ProviderTurnDeltaEvent[],
  ) {
    if (rawValue === null || rawValue === undefined) return
    const invalidIssue: ProviderToolCallIssue = field === 'id' ? 'invalid_id' : 'invalid_name'
    const conflictIssue: ProviderToolCallIssue = field === 'id' ? 'id_conflict' : 'name_conflict'
    const limitIssue: ProviderToolCallIssue = field === 'id' ? 'id_limit_exceeded' : 'name_limit_exceeded'
    const maxChars = field === 'id' ? this.limits.maxToolCallIdChars : this.limits.maxToolNameChars
    if (typeof rawValue !== 'string') {
      this.addToolIssue(toolCall, invalidIssue, events)
      return
    }
    const bounded = maxChars === null ? rawValue : rawValue.slice(0, maxChars)
    if (maxChars !== null && rawValue.length > maxChars) {
      this.addToolIssue(toolCall, limitIssue, events)
      this.recordEvidence({
        kind: 'limit_exceeded',
        severity: 'error',
        field: field === 'id' ? 'tool_call_id' : 'tool_name',
        limit: maxChars,
        observedAtLeast: rawValue.length,
        toolCallIndex: toolCall.index,
      }, events)
    }
    if (!bounded) return
    if (toolCall[field] && toolCall[field] !== bounded) {
      this.addToolIssue(toolCall, conflictIssue, events)
      return
    }
    if (!toolCall[field]) {
      toolCall[field] = bounded
      acceptedDelta[field] = bounded
    }
  }

  private ingestToolArguments(
    toolCall: MutableProviderToolCall,
    rawArguments: unknown,
    acceptedDelta: MutableDelta,
    events: ProviderTurnDeltaEvent[],
  ) {
    if (rawArguments === null || rawArguments === undefined) return
    if (typeof rawArguments !== 'string') {
      this.addToolIssue(toolCall, 'invalid_arguments', events)
      return
    }
    const append = toolCall.arguments.append(rawArguments)
    if (append.accepted) {
      acceptedDelta.arguments = append.accepted
    }
    if (append.truncated && this.limits.maxToolArgumentsChars !== null) {
      this.addToolIssue(toolCall, 'arguments_limit_exceeded', events)
      this.recordEvidence({
        kind: 'limit_exceeded',
        severity: 'error',
        field: 'tool_arguments',
        limit: this.limits.maxToolArgumentsChars,
        observedAtLeast: append.observedLength,
        toolCallIndex: toolCall.index,
      }, events)
    }
  }

  private addToolIssue(
    toolCall: MutableProviderToolCall,
    issue: ProviderToolCallIssue,
    events?: ProviderTurnDeltaEvent[],
  ) {
    if (toolCall.issues.has(issue)) return
    toolCall.issues.add(issue)
    this.recordEvidence({
      kind: 'malformed_tool_call',
      severity: isRecoverableProviderToolArgumentIssue(issue) ? 'warning' : 'error',
      toolCallIndex: toolCall.index,
      issue,
    }, events)
  }

  private ingestFinishReason(rawFinishReason: unknown, events: ProviderTurnDeltaEvent[]) {
    if (rawFinishReason === null || rawFinishReason === undefined) return
    if (typeof rawFinishReason !== 'string') {
      this.recordEvidence({
        kind: 'malformed_payload',
        severity: 'error',
        issue: 'finish_reason_not_string',
        choiceIndex: this.choiceIndex,
      }, events)
      return
    }
    let boundedRawFinishReason = rawFinishReason
    if (this.limits.maxFinishReasonChars !== null && rawFinishReason.length > this.limits.maxFinishReasonChars) {
      boundedRawFinishReason = rawFinishReason.slice(0, this.limits.maxFinishReasonChars)
      if (!this.finishLimitRecorded) {
        this.finishLimitRecorded = true
        this.recordEvidence({
          kind: 'limit_exceeded',
          severity: 'error',
          field: 'finish_reason',
          limit: this.limits.maxFinishReasonChars,
          observedAtLeast: rawFinishReason.length,
        }, events)
      }
    }
    const normalized = normalizeFinishReason(rawFinishReason)
    if (this.rawFinishReason && this.rawFinishReason !== boundedRawFinishReason) {
      this.recordEvidence({
        kind: 'finish_reason',
        severity: 'error',
        issue: 'conflicting',
        rawFinishReason: boundedRawFinishReason,
        normalizedFinishReason: normalized.finishReason,
      }, events)
      return
    }
    if (this.rawFinishReason) return
    this.rawFinishReason = boundedRawFinishReason
    this.normalizedFinishReason = normalized.finishReason
    if (normalized.normalization) {
      this.recordEvidence({
        kind: 'finish_reason',
        severity: 'warning',
        issue: normalized.normalization,
        rawFinishReason: boundedRawFinishReason,
        normalizedFinishReason: normalized.finishReason,
      }, events)
    }
    events.push({
      type: 'finish_reason',
      finishReason: normalized.finishReason,
      rawFinishReason: boundedRawFinishReason,
    })
  }

  private ingestUsage(rawUsage: unknown, events: ProviderTurnDeltaEvent[]) {
    if (rawUsage === null || rawUsage === undefined) return
    if (!isRecord(rawUsage)) {
      this.recordEvidence({
        kind: 'malformed_usage',
        severity: 'error',
        field: 'usage',
        issue: 'not_object',
      }, events)
      return
    }
    const nextUsage: ProviderTurnUsage = { ...this.usage }
    let observedTokenField = false
    let acceptedTokenField = false
    const ingestNumber = (
      rawField: unknown,
      rawFieldName: ProviderUsageField,
      normalizedField: Exclude<keyof ProviderTurnUsage, 'cacheWriteTokensByTtl'>,
    ): boolean => {
      if (rawField === null || rawField === undefined) return false
      observedTokenField = true
      if (!isNonNegativeSafeInteger(rawField)) {
        this.recordEvidence({
          kind: 'malformed_usage',
          severity: 'error',
          field: rawFieldName,
          issue: 'invalid_number',
        }, events)
        return false
      }
      nextUsage[normalizedField] = rawField
      acceptedTokenField = true
      return true
    }

    ingestNumber(rawUsage.prompt_tokens, 'prompt_tokens', 'inputTokens')
    ingestNumber(rawUsage.completion_tokens, 'completion_tokens', 'outputTokens')
    ingestNumber(rawUsage.total_tokens, 'total_tokens', 'totalTokens')

    let acceptedCachedTokens = false
    let acceptedCacheWriteTokens = false
    if (rawUsage.prompt_tokens_details !== null && rawUsage.prompt_tokens_details !== undefined) {
      if (isRecord(rawUsage.prompt_tokens_details)) {
        acceptedCachedTokens = ingestNumber(rawUsage.prompt_tokens_details.cached_tokens, 'cached_tokens', 'cachedInputTokens')
        if (!acceptedCachedTokens) {
          acceptedCachedTokens = ingestNumber(rawUsage.prompt_tokens_details.cache_read_input_tokens, 'cache_read_input_tokens', 'cachedInputTokens')
        }
        acceptedCacheWriteTokens = ingestNumber(rawUsage.prompt_tokens_details.cache_write_tokens, 'cache_write_tokens', 'cacheWriteInputTokens')
        const writes = readCacheWriteTokensByTtl(rawUsage.prompt_tokens_details.cache_write_tokens_details
          ?? rawUsage.prompt_tokens_details.cache_creation ?? rawUsage.prompt_tokens_details)
        if (writes) nextUsage.cacheWriteTokensByTtl = writes
        if (!acceptedCacheWriteTokens) {
          acceptedCacheWriteTokens = ingestNumber(rawUsage.prompt_tokens_details.cache_creation_input_tokens, 'cache_creation_input_tokens', 'cacheWriteInputTokens')
        }
        if (!acceptedCacheWriteTokens) {
          acceptedCacheWriteTokens = ingestNumber(rawUsage.prompt_tokens_details.cache_creation_tokens, 'cache_creation_tokens', 'cacheWriteInputTokens')
        }
      } else {
        this.recordEvidence({
          kind: 'malformed_usage',
          severity: 'error',
          field: 'prompt_tokens_details',
          issue: 'not_object',
        }, events)
      }
    }
    if (!acceptedCachedTokens) {
      acceptedCachedTokens = ingestNumber(rawUsage.prompt_cache_hit_tokens, 'prompt_cache_hit_tokens', 'cachedInputTokens')
    }
    if (!acceptedCachedTokens) {
      acceptedCachedTokens = ingestNumber(rawUsage.cached_tokens, 'cached_tokens', 'cachedInputTokens')
    }
    if (!acceptedCachedTokens) {
      acceptedCachedTokens = ingestNumber(rawUsage.cache_read_input_tokens, 'cache_read_input_tokens', 'cachedInputTokens')
    }
    if (!acceptedCachedTokens) {
      ingestNumber(rawUsage.cache_read_tokens, 'cache_read_tokens', 'cachedInputTokens')
    }
    if (!acceptedCacheWriteTokens) {
      acceptedCacheWriteTokens = ingestNumber(rawUsage.cache_write_tokens, 'cache_write_tokens', 'cacheWriteInputTokens')
    }
    if (!acceptedCacheWriteTokens) {
      acceptedCacheWriteTokens = ingestNumber(rawUsage.cache_creation_input_tokens, 'cache_creation_input_tokens', 'cacheWriteInputTokens')
    }
    if (!acceptedCacheWriteTokens) {
      ingestNumber(rawUsage.cache_creation_tokens, 'cache_creation_tokens', 'cacheWriteInputTokens')
    }
    if (rawUsage.completion_tokens_details !== null && rawUsage.completion_tokens_details !== undefined) {
      if (isRecord(rawUsage.completion_tokens_details)) {
        ingestNumber(rawUsage.completion_tokens_details.reasoning_tokens, 'reasoning_tokens', 'reasoningTokens')
      } else {
        this.recordEvidence({
          kind: 'malformed_usage',
          severity: 'error',
          field: 'completion_tokens_details',
          issue: 'not_object',
        }, events)
      }
    }

    if (!observedTokenField) {
      this.recordEvidence({
        kind: 'malformed_usage',
        severity: 'error',
        field: 'usage',
        issue: 'missing_tokens',
      }, events)
      return
    }
    if (!acceptedTokenField) return

    if (
      nextUsage.inputTokens !== undefined
      && nextUsage.outputTokens !== undefined
      && nextUsage.totalTokens !== undefined
      && nextUsage.inputTokens + nextUsage.outputTokens !== nextUsage.totalTokens
    ) {
      this.recordEvidence({
        kind: 'malformed_usage',
        severity: 'warning',
        field: 'total_tokens',
        issue: 'total_mismatch',
      }, events)
    }
    if (
      nextUsage.cachedInputTokens !== undefined
      && nextUsage.inputTokens !== undefined
      && nextUsage.cachedInputTokens > nextUsage.inputTokens
    ) {
      this.recordEvidence({
        kind: 'malformed_usage',
        severity: 'error',
        field: 'cached_tokens',
        issue: 'detail_exceeds_total',
      }, events)
    }
    if (
      nextUsage.reasoningTokens !== undefined
      && nextUsage.outputTokens !== undefined
      && nextUsage.reasoningTokens > nextUsage.outputTokens
    ) {
      this.recordEvidence({
        kind: 'malformed_usage',
        severity: 'error',
        field: 'reasoning_tokens',
        issue: 'detail_exceeds_total',
      }, events)
    }

    this.usage = nextUsage
    events.push({ type: 'usage', usage: { ...nextUsage } })
  }

  private finalizeToolCalls(): ProviderToolCall[] {
    return [...this.toolCalls.values()]
      .sort((left, right) => left.index - right.index)
      .map((toolCall): ProviderToolCall => {
        if (!toolCall.id) this.addToolIssue(toolCall, 'missing_id')
        if (!toolCall.name) this.addToolIssue(toolCall, 'missing_name')
        if (toolCall.name && !isProviderToolWireName(toolCall.name)) {
          this.addToolIssue(toolCall, 'invalid_name')
        }
        const argumentsJson = toolCall.arguments.read()
        if (!argumentsJson) this.addToolIssue(toolCall, 'missing_arguments')

        let parsedArguments: Readonly<Record<string, unknown>> | undefined
        if (argumentsJson) {
          try {
            const parsed: unknown = JSON.parse(argumentsJson)
            if (isRecord(parsed)) {
              const complexityIssue = toolArgumentsComplexityIssue(parsed, this.limits)
              if (complexityIssue) {
                this.addToolIssue(toolCall, complexityIssue)
              } else {
                parsedArguments = parsed
              }
            } else {
              this.addToolIssue(toolCall, 'arguments_not_object')
            }
          } catch {
            this.addToolIssue(toolCall, 'arguments_invalid_json')
          }
        }

        const base = {
          index: toolCall.index,
          id: toolCall.id,
          name: toolCall.name,
          argumentsJson,
        }
        const issues = [...toolCall.issues]
        if (issues.length === 0 && parsedArguments) {
          return {
            ...base,
            status: 'ready',
            issues: [],
            parsedArguments,
          }
        }
        const firstIssue = issues[0] ?? 'missing_arguments'
        return {
          ...base,
          status: 'malformed',
          issues: [firstIssue, ...issues.slice(1)],
        }
      })
  }

  private recordFinishPayloadEvidence(toolCallCount: number, readyToolCallCount: number, recoverableToolCallCount: number) {
    if (this.normalizedFinishReason === 'tool_calls') {
      if (toolCallCount === 0) {
        this.recordEvidence({
          kind: 'finish_payload_mismatch',
          severity: 'error',
          mismatch: 'tool_calls_finish_without_tool_calls',
          finishReason: 'tool_calls',
          toolCallCount,
          readyToolCallCount,
        })
      } else if (readyToolCallCount === 0 && recoverableToolCallCount === 0) {
        this.recordEvidence({
          kind: 'finish_payload_mismatch',
          severity: 'error',
          mismatch: 'tool_calls_finish_without_ready_tool_calls',
          finishReason: 'tool_calls',
          toolCallCount,
          readyToolCallCount,
        })
      }
      return
    }
    if (toolCallCount === 0) return
    this.recordEvidence({
      kind: 'finish_payload_mismatch',
      severity: 'error',
      mismatch: this.normalizedFinishReason
        ? 'tool_calls_payload_with_non_tool_finish'
        : 'tool_calls_payload_without_finish',
      finishReason: this.normalizedFinishReason ?? 'unknown',
      toolCallCount,
      readyToolCallCount,
    })
  }

  private recordEvidence(
    evidence: ProviderProtocolEvidence,
    events?: ProviderTurnDeltaEvent[],
  ) {
    // Usage and diagnostics do not determine whether an assistant/tool transaction is complete.
    if (evidence.kind === 'malformed_usage') evidence = { ...evidence, severity: 'warning' }
    if (evidence.severity === 'error') this.protocolErrorObserved = true
    const key = JSON.stringify(evidence)
    if (this.evidenceKeys.has(key)) return
    if (this.limits.maxEvidenceEntries !== null && this.evidence.length >= this.limits.maxEvidenceEntries) {
      this.evidenceWasTruncated = true
      return
    }
    this.evidenceKeys.add(key)
    this.evidence.push(evidence)
    events?.push({ type: 'protocol_evidence', evidence })
  }
}

export function assembleOpenAICompatibleCompletion(
  completion: unknown,
  options: OpenAICompatibleProviderTurnAssemblerOptions = {},
  finalizeOptions: ProviderTurnFinalizeOptions = {},
): ProviderTurn {
  const assembler = new OpenAICompatibleProviderTurnAssembler(options)
  assembler.ingestCompletion(completion)
  return assembler.finalize(finalizeOptions)
}
