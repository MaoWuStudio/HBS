// SPDX-License-Identifier: MPL-2.0
import { readChatCompletionError } from '../../../shared/providers/openai-compatible/openai-compatible-provider-turn'
import { usesArkReasoningContent } from '../../../shared/providers/capabilities/volcengine'
import { VOLCENGINE_DEFAULT_BASE_URL } from '../../../shared/providers/providerDefaults'
import { AnthropicMessagesStreamBudget, normalizeAnthropicMessagesToolTurn } from './anthropic-messages-tool-turn'
import { ChatCompletionDecoder, type ChatCompletionDelta } from './chat-completion'
import { GoogleFunctionCallStream, type GeminiFunctionCall } from './google-stream'
import type { ModelProtocol } from './request'
import { ResponsesDecoder } from './responses'
import { modelCall, Output, type Decoder, type ModelTurn } from './turn'
import { anthropicUsage, GoogleUsageAccumulator } from './usage'
import { isRecord, tokenCount } from './values'

class ChatDecoder implements Decoder {
  private readonly decoder = new ChatCompletionDecoder()

  accept(value: unknown, streaming: boolean) {
    if (readChatCompletionError(value, streaming) !== undefined) throw new Error('Chat Completions provider error.')
    return streaming ? this.decoder.ingestChunk(value) : this.decoder.ingestCompletion(value)
  }

  finish() {
    const turn = this.decoder.finalize()
    const reason = turn.rawFinishReason === 'content_filter' ? 'content_filter' : turn.finishReason
    if (!turn.protocolValid || !turn.rawFinishReason ||
      (reason !== 'stop' && reason !== 'tool_calls' && reason !== 'length' && reason !== 'content_filter')) {
      throw new Error('Invalid or incomplete Chat Completions turn.')
    }
    const output = new Output()
    output.text = turn.content
    output.reasoning = turn.reasoningContent
    for (const call of turn.toolCalls) output.calls.push(modelCall(call.id, call.name, call.argumentsJson))
    if (turn.usage) {
      const { reasoningTokens, ...counts } = turn.usage
      output.usage = { ...counts, ...(reasoningTokens === undefined ? {} : { reasoningOutputTokens: reasoningTokens }) }
    }
    return output.settle(reason)
  }
}

class AnthropicDecoder implements Decoder {
  private readonly budget = new AnthropicMessagesStreamBudget()
  private readonly output = new Output()
  private readonly blocks = new Map<number, { block: Record<string, unknown>; args: string; closed: boolean }>()
  private readonly usage: Record<string, unknown> = Object.create(null)
  private reason: unknown
  private stopped = false
  private started = false

  accept(value: unknown, streaming: boolean): ChatCompletionDelta[] {
    if (!isRecord(value) || value.error || value.type === 'error' || this.stopped) throw new Error('Invalid Messages response.')
    const events: ChatCompletionDelta[] = []
    if (!streaming) {
      if (value.stop_reason === 'schema_enforcement_failed') throw new Error('schema_enforcement_failed')
      this.budget.assertFinalMessage(value)
      if (!Array.isArray(value.content)) throw new Error('Missing Messages content.')
      for (const [index, block] of value.content.entries()) {
        if (!isRecord(block)) throw new TypeError('Invalid message block.')
        this.blocks.set(index, { block, args: '', closed: true })
        if (block.type === 'text') this.output.append(events, block.text)
        if (block.type === 'thinking') this.output.append(events, block.thinking, true)
      }
      this.reason = value.stop_reason
      if (isRecord(value.usage)) Object.assign(this.usage, value.usage)
      this.stopped = true
    } else if (value.type === 'message_start') {
      if (this.started || !isRecord(value.message)) throw new Error('Invalid Messages start.')
      this.started = true
      if (isRecord(value.message.usage)) Object.assign(this.usage, value.message.usage)
    } else if (value.type === 'ping') {
      return events
    } else if (!this.started) {
      throw new Error('Missing Messages start.')
    } else if (value.type === 'message_delta' && isRecord(value.delta)) {
      this.reason = value.delta.stop_reason ?? this.reason
      if (isRecord(value.usage)) Object.assign(this.usage, value.usage)
    } else if (value.type === 'message_stop') {
      this.stopped = true
    } else if (value.type === 'content_block_start' || value.type === 'content_block_delta' || value.type === 'content_block_stop') {
      const index = tokenCount(value.index)
      if (index === undefined) throw new Error('Invalid message block index.')
      const state = this.blocks.get(index)
      const delta = this.budget.observe(value)
      if (value.type === 'content_block_start') {
        if (state || !isRecord(value.content_block)) throw new Error('Invalid message block start.')
        const block = { ...value.content_block }
        this.blocks.set(index, { block, args: '', closed: false })
        if (block.type === 'text' && block.text) this.output.append(events, block.text)
        if (block.type === 'thinking' && block.thinking) this.output.append(events, block.thinking, true)
      } else if (!state || state.closed) {
        throw new Error('Message block is not open.')
      } else if (value.type === 'content_block_stop') {
        state.closed = true
      } else if (delta) {
        this.output.append(events, delta.content, delta.type === 'thinking')
      } else if (isRecord(value.delta) && value.delta.type === 'input_json_delta') {
        const fragment = value.delta.partial_json
        if (typeof fragment !== 'string' || state.block.type !== 'tool_use' || typeof state.block.id !== 'string'
          || typeof state.block.name !== 'string') throw new Error('Invalid input_json_delta.')
        state.args += fragment
        events.push({ type: 'tool_call_delta', callId: state.block.id, name: state.block.name, argumentsDelta: fragment })
      }
    }
    return events
  }

  finish() {
    if (!this.stopped) throw new Error('Messages stream ended before message_stop.')
    const usage = anthropicUsage(this.usage, true)
    if (usage) this.output.usage = usage.usage
    const settle = (reason: ModelTurn['finishReason']) => ({
      ...this.output.settle(reason),
      ...(usage ? { usageFinal: usage.final } : {}),
    })
    if (this.reason === 'max_tokens' || this.reason === 'model_context_window_exceeded') return settle('length')
    if (this.reason === 'refusal') return settle('content_filter')
    if (this.reason === 'schema_enforcement_failed') throw new Error('schema_enforcement_failed')
    const content = Array.from(this.blocks.values(), ({ block, args, closed }) => {
      if (!closed) throw new Error('Unclosed Messages block.')
      if (!args) return block
      // SyntaxError messages can quote private fragments of streamed tool input.
      try { return { ...block, input: JSON.parse(args) as unknown } }
      catch { throw new SyntaxError('Invalid Messages tool input JSON.') }
    })
    const turn = normalizeAnthropicMessagesToolTurn({ content, stop_reason: this.reason })
    if (turn.terminationStatus !== 'completed' || (turn.finishReason !== 'stop' && turn.finishReason !== 'tool_calls')) {
      throw new Error('Invalid Messages terminal state.')
    }
    for (const call of turn.toolCalls) {
      if (call.status !== 'ready' && !call.issues.every(issue => issue === 'arguments_not_object')) {
        throw new Error('Invalid Messages tool input.')
      }
      const parsed = modelCall(call.id, call.name, call.argumentsJson)
      this.output.calls.push(call.status === 'ready' ? parsed : { ...parsed, arguments: null })
    }
    return settle(turn.finishReason)
  }
}

class GoogleDecoder implements Decoder {
  private readonly output = new Output()
  private readonly signatures: (string | null)[] = []
  private readonly ids: (string | null)[] = []
  private counter = 0
  private readonly allocate = (id?: string) => id || 'google_call_' + this.counter++
  private readonly functions = new GoogleFunctionCallStream(this.allocate)
  private reason?: string
  private readonly usage = new GoogleUsageAccumulator()

  accept(value: unknown): ChatCompletionDelta[] {
    if (!isRecord(value) || value.error) throw new Error('Invalid GenerateContent response.')
    this.usage.observe(value.usageMetadata)
    if (isRecord(value.promptFeedback) && value.promptFeedback.blockReason) this.reason = 'SAFETY'
    const candidate = Array.isArray(value.candidates) ? value.candidates[0] : undefined
    if (candidate === undefined) return []
    if (!isRecord(candidate) || this.reason) throw new Error('Invalid GenerateContent candidate.')
    if (typeof candidate.finishReason === 'string') this.reason = candidate.finishReason
    const events: ChatCompletionDelta[] = []
    const parts = isRecord(candidate.content) ? candidate.content.parts : []
    if (!Array.isArray(parts)) throw new Error('Invalid GenerateContent parts.')
    for (const part of parts) {
      if (!isRecord(part)) throw new Error('Invalid GenerateContent part.')
      if (typeof part.text === 'string') this.output.append(events, part.text, part.thought === true)
      const call = part.functionCall
      if (call !== undefined && (!isRecord(call) || (call.name !== undefined && typeof call.name !== 'string')
        || (call.id !== undefined && typeof call.id !== 'string')
        || (call.args !== undefined && !isRecord(call.args))
        || (call.partialArgs !== undefined && (!Array.isArray(call.partialArgs) || !call.partialArgs.every(isRecord))))) {
        throw new Error('Invalid GenerateContent function call.')
      }
      // Non-call parts are boundaries too, even when the next call has the same name.
      for (const item of this.functions.consume([{
        ...(call === undefined ? {} : { functionCall: call as GeminiFunctionCall }),
        ...(typeof part.thoughtSignature === 'string' ? { thoughtSignature: part.thoughtSignature } : {}),
      }])) {
        if ('delta' in item) {
          events.push({ type: 'tool_call_delta', callId: item.callId, name: item.name, argumentsDelta: item.delta })
        } else {
          const fc = item.part.functionCall
          if (!fc) continue
          const id = item.callId ?? this.allocate(fc.id)
          this.output.calls.push(modelCall(id, fc.name, JSON.stringify(fc.args ?? {})))
          this.signatures.push(item.part.thoughtSignature ?? null)
          this.ids.push(fc.id ?? null)
        }
      }
    }
    return events
  }

  finish(): ModelTurn {
    this.output.usage = this.usage.event(true, false)?.usage
    if (this.reason === 'MAX_TOKENS') return this.output.settle('length')
    if (this.reason && ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY', 'MODEL_ARMOR'].includes(this.reason)) {
      return this.output.settle('content_filter')
    }
    if (this.reason !== 'STOP' || this.functions.hasUnsettledCalls) throw new Error('Unfinished GenerateContent turn.')
    return this.output.settle('stop', this.ids.length ? { signatures: this.signatures, ids: this.ids } : undefined)
  }
}

function trimTrailingSlashes(url: string): string {
  let end = url.length
  while (end > 0 && url.charCodeAt(end - 1) === 47) end--
  return end === url.length ? url : url.slice(0, end)
}

export function createDecoder(protocol: ModelProtocol, route?: {
  model: string
  provider?: string | undefined
  url?: string | undefined
  reasoning?: boolean | undefined
}): Decoder {
  switch (protocol) {
    case 'chat_completions': return new ChatDecoder()
    case 'responses': return new ResponsesDecoder(Boolean(route && route.reasoning !== false
      && usesArkReasoningContent(route.model) && (route.url === undefined
        ? route.provider === 'volcengine'
        : trimTrailingSlashes(route.url) === VOLCENGINE_DEFAULT_BASE_URL + '/responses')))
    case 'anthropic_messages': return new AnthropicDecoder()
    case 'google_generate_content': return new GoogleDecoder()
  }
}
