// SPDX-License-Identifier: MPL-2.0
import { mapResponsesUsage, responsesOutputText as terminalContentFromOutputItems } from '@hongbaoshu/ai'
import { arkReasoningParts } from '@shared/providers/capabilities/volcengine'
export { mapResponsesUsage } from '@hongbaoshu/ai'
import { isResponsesBufferingFrame } from './types'
import type {
  Response,
  ResponseCustomToolCall,
  ResponseFunctionToolCall,
  ResponseOutputItem,
} from 'openai/resources/responses/responses'
import { isJsonObject, serializeCanonicalJson } from '@hongbaoshu/harness-core'
import {
  APPLY_PATCH_TOOL_NAME,
  wrapFreeformApplyPatchArguments,
} from './apply-patch-tool'
import {
  isProviderToolWireName,
  isRecoverableProviderToolArgumentIssue,
  type ProviderToolCall,
} from '@shared/providers/providerToolProtocol'
import {
  cloneBoundedJsonArray,
  OpenAIResponsesJsonValidationError,
} from './bounded-json'
import type {
  OpenAIResponsesProjectionEvent,
  OpenAIResponsesProtocolError,
  OpenAIResponsesProviderTurn,
  OpenAIResponsesStreamEvent,
  OpenAIResponsesTurnAssemblerOptions,
  OpenAIResponsesUsage,
} from './types'
import { ResponsesHostedActivities } from './hosted-activities'
import { projectResponsesVisitedSources } from '../protocol/provider-web-citations'
import type { WebSource } from '@shared/runtime/readback/webSources'

interface FunctionCallState {
  readonly kind: 'function' | 'custom'
  itemId: string | undefined
  readonly outputIndex: number
  callId: string
  name: string
  argumentsJson: string
  argumentLimitExceeded: boolean
  argumentsFinalized: boolean
  conflicting: boolean
  unfinished: boolean
  done: boolean
}

interface ResolvedAssemblerLimits {
  readonly maxContentChars: number | null
  readonly maxReasoningChars: number | null
  readonly maxToolCallIdChars: number | null
  readonly maxToolArgumentsChars: number | null
  readonly maxOutputItems: number | null
  readonly maxOutputItemsJsonDepth: number | null
  readonly maxOutputItemsJsonNodes: number | null
  readonly maxOutputItemsJsonBytes: number | null
}

export interface FinalizeOpenAIResponsesTurnOptions {
  readonly cancelled?: boolean
}

function positiveLimit(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer.`)
  }
  return value
}

function resolveLimits(options: Readonly<OpenAIResponsesTurnAssemblerOptions>): ResolvedAssemblerLimits {
  return {
    maxContentChars: options.maxContentChars == null ? null : positiveLimit(
      options.maxContentChars,
      options.maxContentChars,
      'maxContentChars',
    ),
    maxReasoningChars: options.maxReasoningChars == null ? null : positiveLimit(
      options.maxReasoningChars,
      options.maxReasoningChars,
      'maxReasoningChars',
    ),
    maxToolCallIdChars: options.maxToolCallIdChars == null ? null : positiveLimit(
      options.maxToolCallIdChars,
      options.maxToolCallIdChars,
      'maxToolCallIdChars',
    ),
    maxToolArgumentsChars: options.maxToolArgumentsChars == null ? null : positiveLimit(
      options.maxToolArgumentsChars,
      options.maxToolArgumentsChars,
      'maxToolArgumentsChars',
    ),
    maxOutputItems: options.maxOutputItems == null ? null : positiveLimit(
      options.maxOutputItems,
      options.maxOutputItems,
      'maxOutputItems',
    ),
    maxOutputItemsJsonDepth: options.maxOutputItemsJsonDepth == null ? null : positiveLimit(
      options.maxOutputItemsJsonDepth,
      options.maxOutputItemsJsonDepth,
      'maxOutputItemsJsonDepth',
    ),
    maxOutputItemsJsonNodes: options.maxOutputItemsJsonNodes == null ? null : positiveLimit(
      options.maxOutputItemsJsonNodes,
      options.maxOutputItemsJsonNodes,
      'maxOutputItemsJsonNodes',
    ),
    maxOutputItemsJsonBytes: options.maxOutputItemsJsonBytes == null ? null : positiveLimit(
      options.maxOutputItemsJsonBytes,
      options.maxOutputItemsJsonBytes,
      'maxOutputItemsJsonBytes',
    ),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value ? value : undefined
}

function isOutputLimit(reason: string | undefined): boolean {
  return reason === 'max_output_tokens' || reason === 'length'
}

function responseError(response: Response, fallback: string): OpenAIResponsesProtocolError {
  const code = optionalString(response.error?.code)
  const message = optionalString(response.error?.message) ?? fallback
  return { ...(code ? { code } : {}), message }
}

function terminalPayloadProtocolError(
  expectedStatus: 'completed' | 'incomplete' | 'failed',
  response: Readonly<Response>,
): OpenAIResponsesProtocolError | undefined {
  if (response.status !== expectedStatus) {
    return {
      code: 'response_terminal_payload_mismatch',
      message: 'OpenAI Responses terminal event did not match its response payload status.',
    }
  }
  if (
    expectedStatus === 'completed'
    && (response.error != null || response.incomplete_details != null)
  ) {
    return {
      code: 'response_terminal_payload_mismatch',
      message: 'OpenAI Responses completed payload carried failure or incomplete details.',
    }
  }
  return undefined
}

function functionCallItem(value: unknown): value is ResponseFunctionToolCall {
  return isRecord(value) && value.type === 'function_call'
}

function customToolCallItem(value: unknown): value is ResponseCustomToolCall {
  return isRecord(value) && value.type === 'custom_tool_call' && value.name === APPLY_PATCH_TOOL_NAME
}

/** Discard unconfirmed Codex calls from both dispatch and native replay at an interrupted terminal. */
export function withoutInterruptedToolDrafts(
  turn: OpenAIResponsesProviderTurn,
  allowedToolNames?: ReadonlySet<string>,
): OpenAIResponsesProviderTurn {
  if (turn.terminalStatus !== 'incomplete' || (turn.incompleteReason !== 'interrupted' && !turn.steered)) return turn
  const draftIds = new Set<string>()
  const retained = turn.toolCalls.filter(call => {
    if (call.status !== 'malformed' || !call.issues.includes('incomplete_call') || call.issues.includes('duplicate_call_id')
      || (allowedToolNames && !allowedToolNames.has(call.name))) return true
    draftIds.add(call.id)
    return false
  })
  if (!draftIds.size) return turn
  return {
    ...turn,
    toolCalls: retained,
    outputItems: turn.outputItems.filter(item => {
      if (!functionCallItem(item) && !customToolCallItem(item)) return true
      if (allowedToolNames && (item.type !== 'function_call' || !allowedToolNames.has(item.name))) return true
      return !draftIds.has(item.call_id ?? '')
    }),
  }
}

/** Select the answer for schema validation after the complete stream has reconciled. */
export function responsesStructuredAnswer(turn: Pick<OpenAIResponsesProviderTurn, 'content' | 'outputItems'>): string {
  const messages = turn.outputItems.filter(item => item.type === 'message')
  const hasFinalAnswer = messages.some(message => message.phase === 'final_answer')
  const answers = messages.filter(message => hasFinalAnswer ? message.phase === 'final_answer' : !message.phase)
  if (answers.some(message => message.status && message.status !== 'completed')) return ''
  if (!messages.some(message => message.phase)) return turn.content
  return terminalContentFromOutputItems(answers).outputText
}

function parseArguments(argumentsJson: string): Readonly<Record<string, unknown>> | null {
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    if (!isRecord(parsed)) return null
    return isJsonObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

function sameArguments(left: string, right: string): boolean {
  if (left === right) return true
  const parsedLeft = parseArguments(left)
  const parsedRight = parseArguments(right)
  return isJsonObject(parsedLeft) && isJsonObject(parsedRight)
    && serializeCanonicalJson(parsedLeft) === serializeCanonicalJson(parsedRight)
}

export class OpenAIResponsesTurnAssembler {
  private readonly limits: ResolvedAssemblerLimits
  private readonly content: string[] = []
  private readonly reasoning: string[] = []
  private contentChars = 0
  private reasoningChars = 0
  private readonly reasoningByPart = new Map<string, string>()
  private readonly callsByIndex = new Map<number, FunctionCallState>()
  private readonly callsById = new Map<string, FunctionCallState>()
  private readonly terminalCallPositions = new Map<number, number>()
  private readonly hosted = new ResponsesHostedActivities()
  private readonly completedOutputIndices = new Set<number>()
  private readonly streamedOutputItems = new Map<number, Readonly<ResponseOutputItem>>()
  private responseId: string | undefined
  private usage: OpenAIResponsesUsage | undefined
  private error: OpenAIResponsesProtocolError | undefined
  private postTerminalEventError: OpenAIResponsesProtocolError | undefined
  private topLevelErrorObserved = false
  private terminalStatus: 'completed' | 'incomplete' | 'failed' | undefined
  private endTurn: boolean | undefined
  private incompleteReason: string | undefined
  private protocolLimitExceeded = false
  private outputItems: readonly Readonly<ResponseOutputItem>[] | undefined
  private visitedSources: readonly WebSource[] = []
  private streamedContentObserved = false
  private completedContentObserved = false
  private readonly completedContent: string[] = []
  private terminalResponseContentObserved = false
  private terminalResponseContent = ''
  private refusalObserved = false

  constructor(private readonly options: Readonly<OpenAIResponsesTurnAssemblerOptions> = {}) {
    this.limits = resolveLimits(options)
  }

  accept(event: Readonly<OpenAIResponsesStreamEvent>): readonly OpenAIResponsesProjectionEvent[] {
    if (this.topLevelErrorObserved) return []
    if (this.terminalStatus !== undefined) {
      this.postTerminalEventError ??= {
        code: 'response_event_after_terminal',
        message: 'OpenAI Responses emitted an event after a terminal response event.',
      }
      return []
    }
    const raw = event as unknown as Record<string, unknown>
    if (raw.type === 'safety_buffering' || raw.type === 'response.metadata' || raw.type === 'codex.response.metadata') {
      return isResponsesBufferingFrame(raw) ? [{ type: 'safety_buffering' }] : []
    }
    const bufferingPrefix: readonly OpenAIResponsesProjectionEvent[] = isResponsesBufferingFrame(raw)
      ? [{ type: 'safety_buffering' }]
      : []
    const projected = this.acceptResponseEvent(event, raw)
    return bufferingPrefix.length ? [...bufferingPrefix, ...projected] : projected
  }

  private acceptResponseEvent(
    event: Readonly<OpenAIResponsesStreamEvent>,
    raw: Record<string, unknown>,
  ): readonly OpenAIResponsesProjectionEvent[] {
    if ((event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed')
      && this.responseId && event.response.id && event.response.id !== this.responseId) {
      this.error = { code: 'response_id_mismatch', message: 'Responses terminal ID did not match the active response.' }
      this.topLevelErrorObserved = true
      this.terminalStatus = 'failed'
      return [{ type: 'error', error: this.error }]
    }
    switch (event.type) {
      case 'response.created': {
        this.responseId = event.response.id || this.responseId
        return this.responseId
          ? [{ type: 'response_started', responseId: this.responseId }]
          : []
      }
      case 'response.output_text.delta':
        this.streamedContentObserved = true
        return this.appendContent(event.delta)
      case 'response.refusal.delta':
        this.streamedContentObserved = true
        this.refusalObserved = true
        return this.appendContent(event.delta)
      case 'response.output_text.done':
        return this.reconcileCompletedContent(event.text)
      case 'response.refusal.done':
        this.refusalObserved = true
        return this.reconcileCompletedContent(event.refusal)
      case 'response.reasoning_text.delta':
      case 'response.reasoning_summary_text.delta':
        return this.appendReasoning(event.delta, this.reasoningPartKey(raw))
      case 'response.reasoning_text.done':
      case 'response.reasoning_summary_text.done':
        return this.reconcileCompletedReasoning(event.text, this.reasoningPartKey(raw))
      case 'response.output_item.added':
        this.completedOutputIndices.delete(event.output_index)
        this.retainStreamedOutputItem(event.item, event.output_index)
        return functionCallItem(event.item)
          ? this.observeToolCall(event.item, 'function', event.output_index, false)
          : customToolCallItem(event.item)
            ? this.observeToolCall(event.item, 'custom', event.output_index, false)
            : this.hosted.observeItem(event.item, event.output_index)
      case 'response.function_call_arguments.delta':
        return this.appendFunctionArguments(event.item_id, event.output_index, event.delta, 'function')
      case 'response.function_call_arguments.done': {
        const call = this.findFunctionCall(event.item_id, event.output_index)
        if (call && call.kind === 'function') this.finalizeFunctionArguments(call, event.arguments)
        else if (call) this.recordFunctionCallConflict(call)
        return []
      }
      case 'response.custom_tool_call_input.delta':
        return this.appendFunctionArguments(event.item_id, event.output_index, event.delta, 'custom')
      case 'response.custom_tool_call_input.done': {
        const call = this.findFunctionCall(event.item_id, event.output_index)
        if (call && call.kind === 'custom') this.finalizeFunctionArguments(call, event.input)
        else if (call) this.recordFunctionCallConflict(call)
        return []
      }
      case 'response.output_item.done':
        this.retainStreamedOutputItem(event.item, event.output_index)
        if (this.streamedOutputItems.has(event.output_index)) this.completedOutputIndices.add(event.output_index)
        return functionCallItem(event.item)
          ? this.observeToolCall(event.item, 'function', event.output_index, true)
          : customToolCallItem(event.item)
            ? this.observeToolCall(event.item, 'custom', event.output_index, true)
            : this.hosted.observeItem(event.item, event.output_index, true)
      case 'response.completed':
        {
          const payloadError = terminalPayloadProtocolError('completed', event.response)
          if (payloadError) return this.rejectTerminalPayload(event.response, payloadError)
          const endTurn = (event.response as unknown as Record<string, unknown>).end_turn
          if (typeof endTurn === 'boolean') this.endTurn = endTurn
          const reconciled = this.reconcileResponse(event.response)
          this.terminalStatus = this.protocolLimitExceeded ? 'failed' : 'completed'
          return [...reconciled, ...this.terminalEvents(this.terminalStatus)]
        }
      case 'response.incomplete':
        {
          const payloadError = terminalPayloadProtocolError('incomplete', event.response)
          if (payloadError) return this.rejectTerminalPayload(event.response, payloadError)
          const reconciled = this.reconcileResponse(event.response)
          this.incompleteReason = optionalString(event.response.incomplete_details?.reason)
          this.terminalStatus = 'incomplete'
          return [...reconciled, ...this.terminalEvents('incomplete')]
        }
      case 'response.failed':
        {
          const payloadError = terminalPayloadProtocolError('failed', event.response)
          if (payloadError) return this.rejectTerminalPayload(event.response, payloadError)
          const reconciled = this.reconcileResponse(event.response)
          this.error = responseError(event.response, 'OpenAI Responses response failed.')
          this.terminalStatus = 'failed'
          return [
            ...reconciled,
            { type: 'error', error: this.error },
            ...this.terminalEvents('failed', false),
          ]
        }
      case 'error': {
        this.error = {
          ...(event.code ? { code: event.code } : {}),
          message: event.message || 'OpenAI Responses stream error.',
          ...(event.param ? { param: event.param } : {}),
        }
        this.topLevelErrorObserved = true
        this.terminalStatus = 'failed'
        return [{ type: 'error', error: this.error }]
      }
    }

    // Some compatible Responses implementations use the pre-standard summary
    // delta event name. Accept it without broadening the official SDK contract.
    if (raw.type === 'response.reasoning_summary.delta' && typeof raw.delta === 'string') {
      return this.appendReasoning(raw.delta, this.reasoningPartKey(raw))
    }
    return this.hosted.observeLifecycle(raw)
  }

  finalize(
    options: Readonly<FinalizeOpenAIResponsesTurnOptions> = {},
  ): OpenAIResponsesProviderTurn {
    if (this.outputItems === undefined) {
      this.outputItems = Object.freeze([...this.streamedOutputItems.entries()]
        .sort(([left], [right]) => left - right).map(([, item]) => item))
      this.visitedSources = projectResponsesVisitedSources(this.outputItems)
    }
    const content = this.content.join('')
    const completedContent = this.completedContent.join('')
    const completedContentMatches = !this.completedContentObserved
      || completedContent === content
    const terminalResponseContentMatches = !this.terminalResponseContentObserved
      || this.terminalResponseContent === content
    if (!completedContentMatches || !terminalResponseContentMatches) {
      this.protocolLimitExceeded = true
      this.error ??= {
        code: 'response_output_reconciliation_failed',
        message: 'OpenAI Responses streamed output did not match its terminal output evidence.',
      }
    }
    const terminalContentVerified = (
      this.completedContentObserved || this.terminalResponseContentObserved
    ) && completedContentMatches && terminalResponseContentMatches
    const toolCalls = this.finalizeToolCalls()
    const cancelled = options.cancelled === true
    const protocolInvalid = this.protocolLimitExceeded || this.postTerminalEventError !== undefined
    const terminalStatus = cancelled
      ? 'cancelled'
      : protocolInvalid
        ? 'failed'
      : this.terminalStatus ?? (this.error ? 'failed' : 'early_eof')
    const terminationStatus = terminalStatus === 'completed'
      ? 'completed'
      : terminalStatus === 'cancelled'
        ? 'cancelled'
        : terminalStatus === 'early_eof'
          ? 'early_eof'
          : terminalStatus === 'incomplete'
            ? 'incomplete_provider_turn'
            : 'error'
    const finishReason = terminalStatus === 'completed'
      ? (toolCalls.length > 0 ? 'tool_calls' : 'stop')
      : terminalStatus === 'cancelled'
        ? 'cancelled'
        : terminalStatus === 'incomplete' && isOutputLimit(this.incompleteReason)
          ? 'length'
          : 'error'
    const malformedToolCall = toolCalls.some((call) => call.status === 'malformed'
      && !call.issues.every(isRecoverableProviderToolArgumentIssue))
    const hostedActivities = this.hosted.snapshots()

    return {
      content,
      reasoningContent: this.reasoning.join(''),
      toolCalls,
      outputItems: this.outputItems,
      ...(this.incompleteReason === 'steered' ? { steered: true } : {}),
      ...(this.endTurn === undefined ? {} : { endTurn: this.endTurn }),
      hostedActivities,
      hostedActivitiesIncomplete: hostedActivities.some((activity) => activity.status === 'running'),
      visitedSources: this.visitedSources,
      terminalContentVerified,
      refusalObserved: this.refusalObserved,
      finishReason,
      terminationStatus,
      ...(this.responseId ? { responseId: this.responseId } : {}),
      ...(this.usage ? { usage: this.usage } : {}),
      ...(this.postTerminalEventError || this.error
        ? { error: this.postTerminalEventError ?? this.error }
        : {}),
      terminalStatus,
      ...(terminalStatus === 'incomplete' && this.incompleteReason ? { incompleteReason: this.incompleteReason } : {}),
      protocolValid: !protocolInvalid && !malformedToolCall && terminalStatus === 'completed',
    }
  }

  private appendContent(delta: string): OpenAIResponsesProjectionEvent[] {
    if (!delta) return []
    const accepted = this.limits.maxContentChars === null ? delta : delta.slice(0, Math.max(0, this.limits.maxContentChars - this.contentChars))
    if (accepted.length < delta.length) this.recordLimitError('response_output_limit_exceeded')
    if (!accepted) return []
    this.content.push(accepted)
    this.contentChars += accepted.length
    return [{ type: 'text_delta', delta: accepted }]
  }

  private reasoningPartKey(event: Record<string, unknown>): string {
    const isReasoningText = event.type === 'response.reasoning_text.delta' || event.type === 'response.reasoning_text.done'
    const kind = isReasoningText && this.options.terminalReasoning !== 'ark' ? 'content' : 'summary'
    const index = isReasoningText ? event.content_index : event.summary_index
    return `${kind}:${String(event.item_id ?? event.output_index ?? '')}:${String(index ?? 0)}`
  }

  private appendReasoning(delta: string, key: string): OpenAIResponsesProjectionEvent[] {
    if (!delta) return []
    const accepted = this.limits.maxReasoningChars === null ? delta : delta.slice(0, Math.max(0, this.limits.maxReasoningChars - this.reasoningChars))
    if (accepted.length < delta.length) this.recordLimitError('response_reasoning_limit_exceeded')
    if (!accepted) return []
    this.reasoning.push(accepted)
    this.reasoningByPart.set(key, (this.reasoningByPart.get(key) ?? '') + accepted)
    this.reasoningChars += accepted.length
    return [{ type: 'reasoning_delta', delta: accepted }]
  }

  private reconcileCompletedContent(value: string): OpenAIResponsesProjectionEvent[] {
    this.completedContentObserved = true
    this.completedContent.push(value)
    if (this.streamedContentObserved || !value) return []
    return this.appendContent(value)
  }

  private reconcileCompletedReasoning(value: string, key: string): OpenAIResponsesProjectionEvent[] {
    const previous = this.reasoningByPart.get(key) ?? ''
    if (!value.startsWith(previous)) {
      // Legacy subscription streams may end a displayed summary with one paragraph separator.
      if (this.options.legacyCodexResponse?.exposeReasoning && previous !== `${value}\n\n`) {
        this.recordReasoningMismatch()
      }
      return []
    }
    return this.appendReasoning(value.slice(previous.length), key)
  }

  private recordReasoningMismatch(): void {
    this.protocolLimitExceeded = true
    this.error ??= {
      code: 'response_output_reconciliation_failed',
      message: 'OpenAI Responses streamed reasoning did not match its terminal output evidence.',
    }
  }

  private findFunctionCall(itemId: string | undefined, outputIndex: number | undefined): FunctionCallState | undefined | null {
    const byId = itemId ? this.callsById.get(itemId) : undefined
    const byIndex = outputIndex === undefined ? undefined : this.callsByIndex.get(outputIndex)
    const call = byId ?? byIndex
    if (call && (
      (outputIndex !== undefined && call.outputIndex !== outputIndex)
      || (itemId && call.itemId && call.itemId !== itemId)
    )) {
      this.recordFunctionCallConflict(call)
      return null
    }
    if (call && itemId && !call.itemId) {
      call.itemId = itemId
      this.callsById.set(itemId, call)
    }
    return call
  }

  private observeToolCall(
    item: ResponseFunctionToolCall | ResponseCustomToolCall,
    kind: 'function' | 'custom',
    outputIndex: number,
    done: boolean,
  ): OpenAIResponsesProjectionEvent[] {
    const itemId = optionalString(item.id)
    let call = this.findFunctionCall(itemId, outputIndex)
    if (call === null) return []
    const events: OpenAIResponsesProjectionEvent[] = []
    const callId = optionalString(item.call_id) ?? ''
    const name = optionalString(item.name) ?? ''
    if (!call) {
      call = {
        kind,
        itemId,
        outputIndex,
        callId: '',
        name: '',
        argumentsJson: '',
        argumentLimitExceeded: false,
        argumentsFinalized: false,
        conflicting: false,
        unfinished: false,
        done: false,
      }
      this.callsByIndex.set(outputIndex, call)
      if (itemId) this.callsById.set(itemId, call)
    } else if (call.kind !== kind) {
      this.recordFunctionCallConflict(call)
      return []
    }
    if (
      (call.callId && (callId || done) && call.callId !== callId)
      || (call.name && (name || done) && call.name !== name)
    ) {
      this.recordFunctionCallConflict(call)
      return []
    }
    const started = Boolean(call.callId && call.name)
    call.callId ||= callId
    call.name ||= name
    const projectedItemId = call.itemId ?? `response-output-${outputIndex}`
    const projectedCallId = this.projectedCallId(call)
    if (!started && call.callId && call.name) {
      events.push({ type: 'function_call_start', itemId: projectedItemId, callId: projectedCallId, name: call.name })
    }
    const itemStatus = 'status' in item ? item.status : undefined
    if (done && itemStatus != null && itemStatus !== 'completed') call.unfinished = true
    const rawArguments = kind === 'custom'
      ? (item as ResponseCustomToolCall).input
      : (item as ResponseFunctionToolCall).arguments
    if (!done || call.unfinished) {
      if (!call.argumentsJson && !call.argumentsFinalized && typeof rawArguments === 'string') {
        this.replaceFunctionArguments(call, rawArguments)
      }
      return events
    }
    if (!this.finalizeFunctionArguments(call, rawArguments, true)) return events
    if (!call.done && !call.conflicting) {
      call.done = true
      const projectedArgumentsJson = call.kind === 'custom' && call.name === APPLY_PATCH_TOOL_NAME
        ? wrapFreeformApplyPatchArguments(call.argumentsJson).argumentsJson
        : call.argumentsJson
      events.push({
        type: 'function_call_done',
        itemId: projectedItemId,
        callId: projectedCallId,
        name: call.name,
        argumentsJson: projectedArgumentsJson,
      })
    }
    return events
  }

  private appendFunctionArguments(
    itemId: string,
    outputIndex: number,
    delta: string,
    expectedKind: 'function' | 'custom',
  ): OpenAIResponsesProjectionEvent[] {
    const call = this.findFunctionCall(itemId, outputIndex)
    if (!call || !delta) return []
    if (call.kind !== expectedKind || call.argumentsFinalized) {
      this.recordFunctionCallConflict(call)
      return []
    }
    const available = this.limits.maxToolArgumentsChars === null ? delta.length : Math.max(0, this.limits.maxToolArgumentsChars - call.argumentsJson.length)
    const accepted = delta.slice(0, available)
    call.argumentsJson += accepted
    if (accepted.length < delta.length) {
      call.argumentLimitExceeded = true
      this.recordLimitError('response_tool_arguments_limit_exceeded')
    }
    return accepted
      ? [{
          type: 'function_call_arguments_delta',
          itemId,
          ...(call.callId ? { callId: this.projectedCallId(call) } : {}),
          ...(call.name ? { name: call.name } : {}),
          delta: accepted,
        }]
      : []
  }

  private finalizeFunctionArguments(call: FunctionCallState, value: unknown, terminalItem = false): boolean {
    const candidate = typeof value === 'string' ? value : ''
    if (this.options.legacyCodexResponse) {
      const resolved = terminalItem && !candidate
        ? (call.kind === 'custom' ? call.argumentsJson : call.argumentsJson || '{}')
        : candidate
      this.replaceFunctionArguments(call, resolved)
      call.argumentsFinalized = true
      return true
    }
    const previous = call.argumentsJson
    // Deltas can be a partial prefix. Once a done event arrives, later
    // evidence must match the complete arguments.
    const matches = (!call.argumentsFinalized && candidate.startsWith(previous))
      || (call.kind === 'custom' ? previous === candidate : sameArguments(previous, candidate))
    if (!matches) {
      this.recordFunctionCallConflict(call)
      return false
    }
    this.replaceFunctionArguments(call, candidate)
    call.argumentsFinalized = true
    return true
  }

  private replaceFunctionArguments(call: FunctionCallState, value: string) {
    call.argumentLimitExceeded = this.limits.maxToolArgumentsChars !== null && value.length > this.limits.maxToolArgumentsChars
    call.argumentsJson = this.limits.maxToolArgumentsChars === null ? value : value.slice(0, this.limits.maxToolArgumentsChars)
    if (call.argumentLimitExceeded) {
      this.recordLimitError('response_tool_arguments_limit_exceeded')
    }
  }

  private reconcileResponse(response: Response): OpenAIResponsesProjectionEvent[] {
    const events: OpenAIResponsesProjectionEvent[] = []
    this.responseId = response.id || this.responseId
    this.usage = mapResponsesUsage(response.usage) ?? this.usage
    const rawOutput = (response as unknown as Record<string, unknown>).output
    const streamedEntries = rawOutput == null
      ? [...this.streamedOutputItems.entries()].filter(([index]) => this.completedOutputIndices.has(index)).sort(([a], [b]) => a - b)
      : undefined
    let output: readonly Readonly<ResponseOutputItem>[]
    try {
      output = cloneBoundedJsonArray<ResponseOutputItem>(
        streamedEntries ? streamedEntries.map(([, item]) => item) : rawOutput,
        {
          maxItems: this.limits.maxOutputItems,
          maxDepth: this.limits.maxOutputItemsJsonDepth,
          maxNodes: this.limits.maxOutputItemsJsonNodes,
          maxBytes: this.limits.maxOutputItemsJsonBytes,
        },
      )
      this.outputItems = output
    } catch (error) {
      this.outputItems = Object.freeze([])
      this.protocolLimitExceeded = true
      this.error = error instanceof OpenAIResponsesJsonValidationError
        ? {
            code: error.code === 'limit_exceeded'
              ? 'response_output_retention_limit_exceeded'
              : 'response_output_invalid_json',
            message: `${error.message} (${error.path})`,
          }
        : {
            code: 'response_output_invalid_json',
            message: 'OpenAI Responses output could not be retained safely.',
          }
      return events
    }
    this.visitedSources = projectResponsesVisitedSources(output, (response as unknown as Record<string, unknown>).citations)
    const reason = response.status === 'incomplete' ? optionalString(response.incomplete_details?.reason) : undefined
    const outputCutOff = isOutputLimit(reason) || reason === 'content_filter'
    // The terminal array is dense even when the stream used sparse wire indexes.
    const wireIndexById = new Map<string, number>()
    for (const [index, item] of this.streamedOutputItems) {
      if (isRecord(item) && typeof item.id === 'string') wireIndexById.set(item.id, index)
    }
    const wireIndexByCallId = new Map([...this.callsByIndex.values()].map(call => [call.callId, call.outputIndex]))
    const matchedIndexes = output.map((item, position) => streamedEntries?.[position]?.[0]
      ?? (isRecord(item) && typeof item.id === 'string' ? wireIndexById.get(item.id) : undefined)
      ?? ((functionCallItem(item) || customToolCallItem(item)) && item.call_id ? wireIndexByCallId.get(item.call_id) : undefined))
    const reservedIndexes = new Set(matchedIndexes)
    const exposeTerminalReasoning = this.options.terminalReasoning === 'content' && response.status === 'completed'
    const unmatchedReasoning = this.options.legacyCodexResponse?.exposeReasoning && response.status === 'completed'
      ? new Set(this.reasoningByPart.keys()) : undefined
    let nextUnobservedIndex = output.length
    for (const [position, item] of output.entries()) {
      if (!isRecord(item) || typeof item.type !== 'string') {
        this.protocolLimitExceeded = true
        this.error ??= {
          code: 'response_output_invalid_item',
          message: 'OpenAI Responses returned an invalid output item.',
        }
        continue
      }
      let outputIndex = matchedIndexes[position] ?? position
      // A terminal-only item can occupy the array position of a different, matched wire item.
      if (matchedIndexes[position] === undefined && reservedIndexes.has(position)) {
        while (this.streamedOutputItems.has(nextUnobservedIndex) || this.callsByIndex.has(nextUnobservedIndex)) nextUnobservedIndex++
        outputIndex = nextUnobservedIndex++
      }
      events.push(...this.hosted.observeItem(item, outputIndex, false, true))
      if (item.type === 'reasoning') {
        const reconcilePart = (kind: 'summary' | 'content', index: number, text: string) => {
          const key = `${kind}:${item.id ?? outputIndex}:${index}`
          if (!this.reasoningByPart.has(key)) {
            const alias = [`${kind}:${outputIndex}:${index}`, `${kind}::${index}`]
              .find((candidate) => this.reasoningByPart.has(candidate))
            if (alias !== undefined) {
              this.reasoningByPart.set(key, this.reasoningByPart.get(alias)!)
              this.reasoningByPart.delete(alias)
              unmatchedReasoning?.delete(alias)
            }
          }
          unmatchedReasoning?.delete(key)
          if (kind === 'summary' || exposeTerminalReasoning || this.reasoningByPart.has(key)) {
            events.push(...this.reconcileCompletedReasoning(text, key))
          }
        }
        // Ark may stream a summary delta and complete the same part as reasoning_text.
        const arkParts = this.options.terminalReasoning === 'ark'
          && (response.status === 'completed' || isOutputLimit(reason)) && arkReasoningParts(item.content)
        if (arkParts) {
          for (const [index, text] of arkParts.entries()) if (text) reconcilePart('summary', index, text)
        } else if (Array.isArray(item.summary)) {
          for (const [index, part] of item.summary.entries()) {
            if (part?.type === 'summary_text' && typeof part.text === 'string') reconcilePart('summary', index, part.text)
          }
        }
        if ((unmatchedReasoning || exposeTerminalReasoning) && Array.isArray(item.content)) {
          for (const [index, part] of item.content.entries()) {
            if (part?.type === 'reasoning_text' && typeof part.text === 'string') reconcilePart('content', index, part.text)
          }
        }
      }
      if (item.type === 'message' && !this.streamedContentObserved && !this.completedContentObserved) {
        for (const part of item.content) {
          if (part.type === 'output_text') events.push(...this.appendContent(part.text))
          else if (part.type === 'refusal') events.push(...this.appendContent(part.refusal))
        }
      }
      if (functionCallItem(item) || customToolCallItem(item)) {
        const kind = customToolCallItem(item) ? 'custom' : 'function'
        const prior = this.callsByIndex.get(outputIndex)
        // An interrupted snapshot can echo an unfinished item without a status.
        const confirmed = !this.options.requireInterruptedToolCompletion || (reason !== 'interrupted' && reason !== 'steered')
          || prior?.done === true || ('status' in item && item.status === 'completed')
        if (this.terminalCallPositions.has(outputIndex) && prior) this.recordFunctionCallConflict(prior)
        else events.push(...this.observeToolCall(item, kind, outputIndex, !outputCutOff && confirmed))
        this.terminalCallPositions.set(outputIndex, position)
      }
    }
    // An explicit terminal list is authoritative. An omitted list uses completed stream items above.
    if (response.status === 'completed' && Array.isArray(rawOutput)) {
      for (const call of this.callsByIndex.values()) {
        if (call.done && !this.terminalCallPositions.has(call.outputIndex)) this.recordFunctionCallConflict(call)
      }
    }
    if (response.status === 'completed' && [...this.callsByIndex.values()].some((call) => !call.done || call.unfinished)) {
      this.protocolLimitExceeded = true
      this.error ??= {
        code: 'response_tool_call_incomplete',
        message: 'OpenAI Responses ended before a function call completed.',
      }
    }
    if (unmatchedReasoning?.size) this.recordReasoningMismatch()
    if (this.options.legacyCodexResponse) {
      this.outputItems = output.map((item, position) => {
        if (functionCallItem(item) && !item.arguments) {
          const call = this.callsByIndex.get(matchedIndexes[position] ?? position)
          return call?.argumentsJson ? { ...item, arguments: call.argumentsJson } : item
        }
        if (customToolCallItem(item) && !item.input) {
          const call = this.callsByIndex.get(matchedIndexes[position] ?? position)
          return call?.argumentsJson ? { ...item, input: call.argumentsJson } : item
        }
        return item
      })
    }
    const outputContent = terminalContentFromOutputItems(output)
    this.refusalObserved ||= outputContent.refusalObserved
    const directOutputText = typeof response.output_text === 'string' && response.output_text
      ? response.output_text
      : undefined
    if (
      outputContent.observed
      && directOutputText !== undefined
      && outputContent.outputText !== directOutputText
    ) {
      this.protocolLimitExceeded = true
      this.error ??= {
        code: 'response_output_reconciliation_failed',
        message: 'OpenAI Responses terminal output fields disagreed.',
      }
    }
    const legacyTextOmitted = this.options.legacyCodexResponse && this.streamedContentObserved
      && response.status === 'completed' && Array.isArray(rawOutput)
    if (outputContent.observed || directOutputText !== undefined || legacyTextOmitted) {
      this.terminalResponseContentObserved = true
      this.terminalResponseContent = outputContent.observed
        ? outputContent.text
        : directOutputText ?? ''
      if (this.options.legacyCodexResponse && this.streamedContentObserved) {
        const prefix = this.content.join('')
        if (this.terminalResponseContent.startsWith(prefix)) events.push(...this.appendContent(this.terminalResponseContent.slice(prefix.length)))
      } else if (!outputContent.observed && !this.streamedContentObserved && !this.completedContentObserved) {
        events.push(...this.appendContent(this.terminalResponseContent))
      }
    }
    return events
  }

  /** Preserve added/done native items for interrupted streams; a terminal array replaces this exactly. */
  private retainStreamedOutputItem(item: ResponseOutputItem, outputIndex: number): void {
    try {
      if (this.limits.maxOutputItems !== null && !this.streamedOutputItems.has(outputIndex)
          && this.streamedOutputItems.size >= this.limits.maxOutputItems) {
        throw new OpenAIResponsesJsonValidationError('limit_exceeded', 'Responses output exceeds the configured item limit.', '$.output')
      }
      if (this.limits.maxOutputItemsJsonNodes === null && this.limits.maxOutputItemsJsonBytes === null) {
        const [cloned] = cloneBoundedJsonArray<ResponseOutputItem>([item], {
          maxItems: null,
          maxDepth: this.limits.maxOutputItemsJsonDepth,
          maxNodes: null,
          maxBytes: null,
        })
        this.streamedOutputItems.set(outputIndex, cloned!)
        // Sort/project once when a caller reads the result, not after each stream item.
        this.outputItems = undefined
        return
      }
      const next = new Map(this.streamedOutputItems)
      next.set(outputIndex, item)
      const output = cloneBoundedJsonArray<ResponseOutputItem>([...next.entries()]
        .sort(([left], [right]) => left - right).map(([, value]) => value), {
        maxItems: this.limits.maxOutputItems,
        maxDepth: this.limits.maxOutputItemsJsonDepth,
        maxNodes: this.limits.maxOutputItemsJsonNodes,
        maxBytes: this.limits.maxOutputItemsJsonBytes,
      })
      this.streamedOutputItems.clear()
      for (const [index, [key]] of [...next.entries()].sort(([left], [right]) => left - right).entries()) {
        this.streamedOutputItems.set(key, output[index]!)
      }
      this.outputItems = output
      this.visitedSources = projectResponsesVisitedSources(output)
    } catch (error) {
      this.protocolLimitExceeded = true
      this.error ??= {
        code: error instanceof OpenAIResponsesJsonValidationError && error.code === 'limit_exceeded'
          ? 'response_output_retention_limit_exceeded' : 'response_output_invalid_json',
        message: 'OpenAI Responses streamed output could not be retained safely.',
      }
    }
  }

  private terminalEvents(
    status: 'completed' | 'incomplete' | 'failed',
    includeError = true,
  ): OpenAIResponsesProjectionEvent[] {
    const events: OpenAIResponsesProjectionEvent[] = []
    if (includeError && this.error) events.push({ type: 'error', error: this.error })
    if (this.usage) events.push({ type: 'usage', usage: this.usage })
    events.push({
      type: 'response_terminal',
      status,
      ...(this.responseId ? { responseId: this.responseId } : {}),
    })
    return events
  }

  private rejectTerminalPayload(
    response: Readonly<Response>,
    error: OpenAIResponsesProtocolError,
  ): OpenAIResponsesProjectionEvent[] {
    this.responseId = response.id || this.responseId
    this.protocolLimitExceeded = true
    this.error = error
    this.terminalStatus = 'failed'
    return this.terminalEvents('failed')
  }

  private recordLimitError(code: string) {
    this.protocolLimitExceeded = true
    this.error ??= {
      code,
      message: 'OpenAI Responses payload exceeded an HBS protocol retention limit.',
    }
  }

  private recordFunctionCallConflict(call: FunctionCallState): void {
    call.conflicting = true
    this.protocolLimitExceeded = true
    this.error ??= {
      code: 'response_tool_call_reconciliation_failed',
      message: 'OpenAI Responses function call evidence disagreed.',
    }
  }

  private projectedCallId(call: FunctionCallState): string {
    return this.limits.maxToolCallIdChars === null ? call.callId : call.callId.slice(0, this.limits.maxToolCallIdChars)
  }

  private finalizeToolCalls(): ProviderToolCall[] {
    const calls = [...this.callsByIndex.values()]
      .sort((left, right) => (this.terminalCallPositions.get(left.outputIndex) ?? Number.MAX_SAFE_INTEGER)
        - (this.terminalCallPositions.get(right.outputIndex) ?? Number.MAX_SAFE_INTEGER) || left.outputIndex - right.outputIndex)
    const callIdCounts = new Map<string, number>()
    for (const call of calls) {
      if (call.callId) callIdCounts.set(call.callId, (callIdCounts.get(call.callId) ?? 0) + 1)
    }

    return calls.map((call, index): ProviderToolCall => {
      const issues: string[] = []
      if (call.conflicting) issues.push('conflicting_call_evidence')
      if (!call.done || call.unfinished) issues.push('incomplete_call')
      if (!call.callId) issues.push('missing_call_id')
      if (this.limits.maxToolCallIdChars !== null && call.callId.length > this.limits.maxToolCallIdChars) issues.push('call_id_limit_exceeded')
      if (call.callId && (callIdCounts.get(call.callId) ?? 0) > 1) issues.push('duplicate_call_id')
      if (!call.name) issues.push('missing_name')
      else if (!isProviderToolWireName(call.name)) issues.push('invalid_name')
      if (!call.argumentsJson) issues.push('missing_arguments')
      if (call.argumentLimitExceeded) issues.push('arguments_limit_exceeded')
      if (call.kind === 'custom') {
        if (call.name && call.name !== APPLY_PATCH_TOOL_NAME) issues.push('unsupported_custom_tool')
        const wrapped = call.argumentsJson && call.name === APPLY_PATCH_TOOL_NAME
          ? wrapFreeformApplyPatchArguments(call.argumentsJson)
          : undefined
        const base = {
          index,
          id: this.projectedCallId(call),
          name: call.name,
          argumentsJson: wrapped ? wrapped.argumentsJson : call.argumentsJson,
        }
        if (issues.length === 0 && wrapped) {
          return {
            ...base,
            status: 'ready',
            issues: [],
            parsedArguments: wrapped.parsedArguments,
          }
        }
        return {
          ...base,
          status: 'malformed',
          issues: [issues[0] ?? 'missing_arguments', ...issues.slice(1)],
        }
      }
      const parsedArguments = call.argumentsJson ? parseArguments(call.argumentsJson) : null
      if (call.argumentsJson && !parsedArguments) {
        try {
          JSON.parse(call.argumentsJson)
          issues.push('arguments_not_object')
        } catch {
          issues.push('arguments_invalid_json')
        }
      }

      const base = {
        index,
        id: this.projectedCallId(call),
        name: call.name,
        argumentsJson: call.argumentsJson,
      }
      if (issues.length === 0 && parsedArguments) {
        return {
          ...base,
          status: 'ready',
          issues: [],
          parsedArguments,
        }
      }
      return {
        ...base,
        status: 'malformed',
        issues: [issues[0] ?? 'arguments_invalid_json', ...issues.slice(1)],
      }
    })
  }
}
