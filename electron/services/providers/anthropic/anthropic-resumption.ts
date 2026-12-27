// SPDX-License-Identifier: MPL-2.0
import type Anthropic from '@anthropic-ai/sdk'
import { createHash } from 'node:crypto'
import { anthropicUsage } from '@hongbaoshu/ai'
import { isJsonObject } from '@hongbaoshu/harness-core'
import { isRecord, type AnthropicMessage, type AnthropicWireRequest as Request } from './harness-contract'

export const RESUMPTION_BETA = 'resumption-2026-10-08'

type Usage = Record<string, unknown>
type Block = AnthropicMessage['content'][number]

// Within a response, message_delta replaces counters. Only distinct requests
// are added here. Missing native buckets must leave the final tally partial.
function addUsage(previous: Usage, current: Usage): Usage {
  const total = { ...previous }
  for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens',
    'ephemeral_5m_input_tokens', 'ephemeral_1h_input_tokens', 'thinking_tokens', 'web_search_requests']) {
    const value = current[key]
    const prior = previous[key] ?? 0
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && typeof prior === 'number') {
      total[key] = prior + value
    }
  }
  for (const key of ['cache_creation', 'output_tokens_details', 'server_tool_use']) {
    const value = current[key]
    const prior = previous[key]
    if (isRecord(value)) total[key] = addUsage(isRecord(prior) ? prior : {}, value)
  }
  return total
}

function appendBlocks(messages: Request['messages'], blocks: Block[]): Request['messages'] {
  if (!blocks.length) return messages
  const prefix = [...messages]
  const content: Anthropic.Messages.ContentBlockParam[] = [...blocks] as Anthropic.Messages.ContentBlockParam[]
  while (prefix.at(-1)?.role === 'assistant') {
    const last = prefix.pop()!.content
    if (typeof last === 'string') {
      if (last) content.unshift({ type: 'text', text: last })
    } else content.unshift(...last)
  }
  return [...prefix, { role: 'assistant', content }]
}

/** One live assistant turn. Tokens never enter the transcript or public metadata.
 * https://platform.claude.com/docs/en/build-with-claude/resumption-requests
 */
export class AnthropicResumption {
  private readonly blocks: Block[] = []
  private readonly calls = new Set<string>()
  private readonly seenTokens = new Set<string>()
  private requestInputTokens?: number
  private latestToken?: string
  private containerId?: string
  private incompleteIndex?: number
  private readonly openCalls = new Map<number, string>()
  private stopped = false
  private prior: Usage = {}
  private remaining: number
  private completeUsage = true
  active = false
  interrupted?: { reason: string; message: string }
  partialText = ''
  partialThinking = ''

  constructor(private readonly initial: Request, extraTokens: number) {
    this.remaining = extraTokens
  }

  request(token?: string) {
    const body = this.initial
    return {
      ...body,
      messages: appendBlocks(body.messages, this.blocks),
      ...(token && { max_tokens: Math.min(body.max_tokens ?? this.remaining, this.remaining) }),
      ...(this.containerId && { container: isRecord(body.container) ? { ...body.container, id: this.containerId } : this.containerId }),
      resumption: { type: 'enabled' as const, ...(token && { token }) },
    }
  }

  // The beta SDK rebuilds blocks from *every* delta and moves incomplete
  // blocks out of content. Only the live projection suppresses replay.
  project(event: unknown): boolean {
    if (!isRecord(event)) return false
    if (event.type === 'message_stop') this.stopped = true
    if (event.type === 'content_block_stop') {
      if (typeof event.index !== 'number' || !Number.isSafeInteger(event.index) || event.index < 0) {
        throw new Error('Invalid Claude block index.')
      }
      const json = this.openCalls.get(event.index)
      this.openCalls.delete(event.index)
      if (event.incomplete === true) this.incompleteIndex = event.index
      else if (json) {
        // The SDK's lazy parser accepts JSON prefixes. Validate only completed
        // calls, including their replayed bytes, before resending or executing.
        let parsed: unknown
        try { parsed = JSON.parse(json) } catch { /* Reject without exposing the arguments. */ }
        if (!isJsonObject(parsed)) throw new Error('Claude returned invalid tool arguments during resumption.')
      }
    }
    if (event.type === 'content_block_start') {
      this.active = true
      const block = event.content_block
      if (isRecord(block) && (block.type === 'tool_use' || block.type === 'server_tool_use')) {
        if (typeof event.index !== 'number' || this.openCalls.has(event.index)) throw new Error('Invalid Claude tool block index.')
        this.openCalls.set(event.index, '')
      }
      // Never expose a tool draft before its entire turn is confirmed.
      return false
    }
    if (event.type === 'content_block_delta') {
      this.active = true
      if (isRecord(event.delta) && event.delta.type === 'input_json_delta') {
        if (typeof event.index !== 'number' || typeof event.delta.partial_json !== 'string' || !this.openCalls.has(event.index)) {
          throw new Error('Unexpected Claude tool argument delta.')
        }
        this.openCalls.set(event.index, this.openCalls.get(event.index)! + event.delta.partial_json)
        return false
      }
      if (event.replayed === true) return false
    }
    return true
  }

  usage(current: Usage, final: boolean) {
    const event = anthropicUsage(addUsage(this.prior, current), final && this.completeUsage)
    if (!event || !this.seenTokens.size) return event
    // Core anchors context on the first prompt, not the sum of rebilled prefixes.
    return { ...event, usage: { ...event.usage, inputTokensScope: 'billing' as const,
      ...(this.requestInputTokens !== undefined && { requestInputTokens: this.requestInputTokens }) } }
  }

  readonly redact = (text: string) => {
    return this.latestToken ? text.replaceAll(this.latestToken, '[REDACTED]') : text
  }

  /** Return a new body only for an authenticated pause of this exact request. */
  advance(message: AnthropicMessage, usage: Usage, streaming: boolean) {
    this.active = true
    if (streaming && !this.stopped) throw new Error('Claude stream ended before message_stop.')
    if (this.openCalls.size) throw new Error('Claude stream ended before a tool block was closed.')
    this.stopped = false
    const reason: string | null = message.stop_reason
    const paused = reason === 'max_tokens' || reason === 'server_timeout' || reason === 'pause_turn'
    const incomplete = Array.isArray(message.incomplete_content) ? message.incomplete_content : []
    if (!paused && (this.incompleteIndex !== undefined || incomplete.length)) {
      throw new Error('Unexpected incomplete Claude block at a terminal stop.')
    }
    if (this.incompleteIndex !== undefined && this.incompleteIndex !== message.content.length) {
      throw new Error('Claude incomplete block was not separated from its complete blocks.')
    }
    this.incompleteIndex = undefined
    for (const block of message.content) {
      if (block.type === 'tool_use') {
        if (this.calls.has(block.id) || !block.id || !block.name || (paused && !isJsonObject(block.input))) {
          throw new Error('Claude returned a duplicate or invalid tool call during resumption.')
        }
        this.calls.add(block.id)
      }
      this.blocks.push(block)
    }
    const measuredUsage = anthropicUsage(usage, true)
    this.completeUsage &&= measuredUsage?.final === true
    if (!this.seenTokens.size) this.requestInputTokens = measuredUsage?.usage.inputTokens
    if (!paused) return

    const details: unknown = message.stop_details
    const state = isRecord(details) ? details.resumption : undefined
    const token = isRecord(state) && state.type === 'available' && typeof state.token === 'string' && state.token.trim()
      ? state.token : undefined
    const output = usage.output_tokens
    const measured = typeof output === 'number' && Number.isSafeInteger(output) && output >= 0
    if (this.seenTokens.size && measured) this.remaining -= output
    const thinking = this.initial.thinking
    const exhausted = this.remaining <= 0 || (thinking?.type === 'enabled' && this.remaining <= thinking.budget_tokens)
    // Tokens can grow with the incomplete block. Keep only the current one in memory.
    const fingerprint = token && createHash('sha256').update(token).digest('hex')
    if (!token || !fingerprint || exhausted || !measured || (this.seenTokens.size && !output) || this.seenTokens.has(fingerprint)) {
      const partial: unknown = incomplete[0]
      if (isRecord(partial)) {
        if (partial.type === 'incomplete_text' && typeof partial.text === 'string') this.partialText = partial.text
        if (partial.type === 'incomplete_thinking' && typeof partial.thinking === 'string') this.partialThinking = partial.thinking
      }
      this.interrupted = {
        reason,
        message: !token ? 'Claude paused without a usable resumption token.'
          : exhausted ? 'Claude reached the additional output budget for this reply.'
            : 'Claude resumption stopped because output progress could not be verified.',
      }
      return
    }
    if (typeof message.container?.id === 'string') this.containerId = message.container.id
    this.seenTokens.add(fingerprint)
    this.latestToken = token
    this.prior = addUsage(this.prior, usage)
    return this.request(token)
  }

  finish(message: AnthropicMessage, current: Usage): AnthropicMessage {
    const details = message.stop_details
    return {
      ...message,
      content: this.blocks,
      // The beta refusal union can include a token scoped to a different model.
      stop_details: details?.type === 'refusal'
        ? { type: 'refusal', category: details.category, explanation: details.explanation } : null,
      usage: { ...message.usage, ...addUsage(this.prior, current) },
    }
  }
}
