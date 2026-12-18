// SPDX-License-Identifier: MPL-2.0
import { isProviderToolWireName } from '../../../shared/providers/providerToolProtocol'
import type { ChatCompletionDelta } from './chat-completion'
import type { ModelUsage } from './usage'
import { isRecord } from './values'

type Json = null | boolean | number | string | JsonMap | readonly Json[]
interface JsonMap { readonly [key: string]: Json }

export interface ModelCall {
  readonly id: string
  readonly name: string
  readonly argumentsJson: string
  readonly arguments: JsonMap | null
}

export interface ModelTurn {
  readonly text: string
  readonly reasoning: string
  readonly toolCalls: readonly ModelCall[]
  readonly usage?: ModelUsage
  readonly usageFinal?: boolean
  readonly finishReason: 'stop' | 'length' | 'content_filter' | 'tool_calls'
  readonly native?: JsonMap
}

export interface Decoder {
  accept(payload: unknown, streaming: boolean): readonly ChatCompletionDelta[]
  finish(): ModelTurn
}

export function modelCall(id: unknown, name: unknown, json: unknown): ModelCall {
  if (typeof id !== 'string' || !id.trim() || id !== id.trim() || !isProviderToolWireName(name)
    || typeof json !== 'string') throw new TypeError('Invalid provider tool call.')
  let value: unknown
  try {
    value = JSON.parse(json, (_key, child: unknown) => {
      if (typeof child === 'number' && !Number.isFinite(child)) throw new TypeError('Non-finite tool argument.')
      return child
    })
  } catch {
    value = null
  }
  // Preserve bad arguments for model correction. Never substitute an executable empty object.
  return { id, name, argumentsJson: json, arguments: isRecord(value) ? value as JsonMap : null }
}

export class Output {
  text = ''
  reasoning = ''
  readonly calls: ModelCall[] = []
  usage: ModelUsage | undefined

  append(events: ChatCompletionDelta[], value: unknown, reasoning = false) {
    if (typeof value !== 'string') throw new TypeError('Invalid provider text.')
    if (!value) return
    if (reasoning) this.reasoning += value
    else this.text += value
    events.push({ type: reasoning ? 'reasoning_delta' : 'text_delta', delta: value })
  }

  settle(finishReason: ModelTurn['finishReason'], native?: JsonMap): ModelTurn {
    const partial = finishReason === 'length' || finishReason === 'content_filter'
    if (!partial && finishReason === 'tool_calls' && !this.calls.length) throw new Error('Missing tool calls.')
    if (new Set(this.calls.map(call => call.id)).size !== this.calls.length) throw new Error('Duplicate tool call ID.')
    return {
      text: this.text, reasoning: this.reasoning,
      finishReason: !partial && this.calls.length ? 'tool_calls' : finishReason,
      toolCalls: partial ? [] : this.calls,
      ...(native && !partial ? { native } : {}),
      ...(this.usage ? { usage: this.usage } : {}),
    }
  }
}
