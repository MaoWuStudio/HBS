// SPDX-License-Identifier: MPL-2.0
import type { ChatCompletionDelta } from './chat-completion'
import { arkReasoningParts } from '../../../shared/providers/capabilities/volcengine'
import { modelCall, Output, type Decoder, type ModelTurn } from './turn'
import { mapResponsesUsage } from './usage'
import { isRecord } from './values'

export function responsesOutputText(
  output: readonly unknown[],
): Readonly<{ observed: boolean; refusalObserved: boolean; text: string; outputText: string }> {
  const chunks: string[] = []
  const outputText: string[] = []
  let observed = false
  let refusalObserved = false
  for (const item of output) {
    if (!isRecord(item) || item.type !== 'message' || !Array.isArray(item.content)) continue
    for (const entry of item.content) {
      if (!isRecord(entry)) continue
      if (entry.type === 'output_text' && typeof entry.text === 'string') {
        observed = true
        chunks.push(entry.text)
        outputText.push(entry.text)
      } else if (entry.type === 'refusal' && typeof entry.refusal === 'string') {
        observed = true
        refusalObserved = true
        chunks.push(entry.refusal)
      }
    }
  }
  return Object.freeze({ observed, refusalObserved, text: chunks.join(''), outputText: outputText.join('') })
}

// A relay may echo request data even in its error fields. Never propagate an
// arbitrary message, code, raw frame or headers into the session transcript.
const diagnosticCodes = new Set([
  'server_error', 'internal_error', 'stream_error', 'invalid_request_error', 'invalid_api_key',
  'model_not_found', 'context_length_exceeded', 'rate_limit_exceeded', 'rate_limit_error',
  'insufficient_quota', 'usage_limit_reached', 'server_is_overloaded', 'overloaded_error',
  'model_at_capacity', 'service_unavailable',
])

function providerFailure(frame: Record<string, unknown>, response: Record<string, unknown> | undefined) {
  const error = isRecord(response?.error) ? response.error : isRecord(frame.error) ? frame.error : frame
  const code = [error.code, error.type, frame.code].find(
    (item): item is string => typeof item === 'string' && diagnosticCodes.has(item),
  )
  const status = [error, response, frame].flatMap(item => [item?.status, item?.status_code]).find(
    (item): item is number => typeof item === 'number' && Number.isInteger(item) && item >= 400 && item < 600,
  )
  const kind = frame.type === 'response.failed' || response?.status === 'failed' ? 'response.failed' : 'error'
  const detail = [kind, code, status].filter(value => value !== undefined).join(', ')
  return Object.assign(new Error(`Responses provider failure (${detail}).`), {
    name: 'ResponsesProviderError', code, upstreamStatus: status,
  })
}

/** Native Responses output is authoritative. Stream fragments are display-only. */
export class ResponsesDecoder implements Decoder {
  private readonly output = new Output()
  private readonly drafts = new Map<unknown, { id: string; name: string }>()
  private terminal?: ModelTurn

  constructor(private readonly arkReasoning = false) {}

  accept(payload: unknown, streaming: boolean): ChatCompletionDelta[] {
    if (!isRecord(payload) || this.terminal) throw new Error('Invalid Responses event.')
    const response = streaming ? (isRecord(payload.response) ? payload.response : undefined) : payload
    if (payload.error || payload.type === 'error' || payload.type === 'response.failed'
      || response?.status === 'failed' || response?.error) throw providerFailure(payload, response)
    const events: ChatCompletionDelta[] = []
    if (!streaming || payload.type === 'response.completed' || payload.type === 'response.incomplete') {
      if (!response || !Array.isArray(response.output)
        || (response.status !== 'completed' && response.status !== 'incomplete')
        || (streaming && payload.type !== 'response.' + response.status)
        || (response.status === 'completed' && response.incomplete_details != null)) {
        throw new Error('Invalid terminal Responses payload.')
      }
      const incomplete = response.status === 'incomplete'
      const reason = isRecord(response.incomplete_details) ? response.incomplete_details.reason : undefined
      if (incomplete && reason !== 'max_output_tokens' && reason !== 'length' && reason !== 'content_filter') {
        throw new Error('Unrecognized incomplete response.')
      }
      const { text, observed } = responsesOutputText(response.output)
      let reasoning = ''
      for (const item of response.output) {
        if (!isRecord(item)) throw new TypeError('Invalid Responses output item.')
        if (item.type === 'message') {
          if (!Array.isArray(item.content)) throw new Error('Missing assistant message content.')
        } else if (item.type === 'reasoning') {
          const parts = this.arkReasoning && reason !== 'content_filter' && arkReasoningParts(item.content)
          if (parts) reasoning += parts.join('')
          else if (Array.isArray(item.summary)) {
            for (const block of item.summary) if (isRecord(block) && typeof block.text === 'string') reasoning += block.text
          }
        } else if (item.type === 'function_call' && !incomplete) {
          if (item.status != null && item.status !== 'completed') throw new Error('Unsettled Responses function call.')
          this.output.calls.push(modelCall(item.call_id, item.name, item.arguments))
        }
      }
      if (!incomplete && !observed && !this.output.calls.length) throw new Error('Missing Responses answer.')
      if (reasoning.startsWith(this.output.reasoning)) {
        this.output.append(events, reasoning.slice(this.output.reasoning.length), true)
      }
      if (!text.startsWith(this.output.text) && (!incomplete || text)) throw new Error('Responses text changed on completion.')
      this.output.append(events, text.slice(this.output.text.length))
      const usage = mapResponsesUsage(response.usage)
      if (usage) {
        const { reasoningTokens, audioInputTokens: _audio, serverSideToolUsage: _tools, costInUsdTicks: _cost, ...counts } = usage
        this.output.usage = { ...counts, ...(reasoningTokens === undefined ? {} : { reasoningOutputTokens: reasoningTokens }) }
      }
      this.terminal = this.output.settle(incomplete ? reason === 'content_filter' ? 'content_filter' : 'length' : 'stop')
    } else if (payload.type === 'response.output_text.delta' || payload.type === 'response.refusal.delta') {
      this.output.append(events, payload.delta)
    } else if (payload.type === 'response.reasoning_summary_text.delta' || payload.type === 'response.reasoning_text.delta') {
      this.output.append(events, payload.delta, true)
    } else if (payload.type === 'response.output_item.added') {
      const item = payload.item
      if (isRecord(item) && item.type === 'function_call' && typeof item.call_id === 'string' && typeof item.name === 'string') {
        const call = { id: item.call_id, name: item.name }
        if (typeof item.id === 'string') this.drafts.set(item.id, call)
        if (typeof payload.output_index === 'number') this.drafts.set(payload.output_index, call)
      }
    } else if (payload.type === 'response.function_call_arguments.delta') {
      const call = this.drafts.get(payload.item_id) ?? this.drafts.get(payload.output_index)
      if (call && typeof payload.delta === 'string') {
        events.push({ type: 'tool_call_delta', callId: call.id, name: call.name, argumentsDelta: payload.delta })
      }
    }
    return events
  }

  finish(): ModelTurn {
    if (!this.terminal) throw new Error('Responses stream ended before a terminal response.')
    return this.terminal
  }
}
