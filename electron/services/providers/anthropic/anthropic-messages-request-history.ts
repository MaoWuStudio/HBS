// SPDX-License-Identifier: MPL-2.0
import type Anthropic from '@anthropic-ai/sdk'

type AnthropicMessageParam = Anthropic.Messages.MessageParam

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function contentBlocks(message: AnthropicMessageParam): readonly Record<string, unknown>[] {
  if (!Array.isArray(message.content)) return []
  return message.content.flatMap((block) => isRecord(block) ? [block] : [])
}

/** A call needs its first result immediately. Only an explicitly running result
 * permits a second result, and only after another assistant response. */
export function prepareAnthropicMessagesRequestHistory(
  messages: readonly AnthropicMessageParam[],
  asyncTools = false,
): AnthropicMessageParam[] {
  const seen = new Set<string>()
  const required = new Set<string>()
  const running = new Map<string, number>()
  let assistant = -1
  function incomplete(): never {
    throw new Error(`Anthropic request history contains an incomplete or malformed tool transaction at message ${assistant}.`)
  }
  for (const [index, message] of messages.entries()) {
    if (required.size && message.role !== 'user') incomplete()
    if (message.role === 'assistant') {
      assistant = index
      for (const block of contentBlocks(message)) {
        if (block.type !== 'tool_use') continue
        const id = block.id
        if (typeof id !== 'string' || !id || id !== id.trim() || required.has(id)) incomplete()
        if (seen.has(id)) throw new Error(`Anthropic request history contains duplicate tool_use id "${id}".`)
        seen.add(id)
        required.add(id)
      }
      continue
    }
    if (message.role !== 'user') continue
    for (const block of contentBlocks(message)) {
      if (block.type !== 'tool_result') continue
      const id = block.tool_use_id
      if (typeof id === 'string' && required.delete(id)) {
        if (block.status === 'running') {
          if (!asyncTools || block.is_error !== undefined) incomplete()
          running.set(id, assistant)
        }
      } else if (typeof id === 'string' && (running.get(id) ?? Infinity) < assistant && block.status !== 'running') {
        running.delete(id)
      } else {
        if (required.size) incomplete()
        throw new Error(`Anthropic request history contains orphaned or malformed tool results at message ${index}.`)
      }
    }
    if (required.size) incomplete()
  }
  if (required.size) incomplete()

  const splitLeadingThinking = (content: AnthropicMessageParam['content']) => {
    const blocks = typeof content === 'string' ? [{ type: 'text' as const, text: content }] : content
    let split = 0
    while (split < blocks.length && (blocks[split]?.type === 'thinking' || blocks[split]?.type === 'redacted_thinking')) {
      split += 1
    }
    return { thinking: blocks.slice(0, split), rest: blocks.slice(split) }
  }

  const merged: AnthropicMessageParam[] = []
  for (const message of messages) {
    const previous = merged.at(-1)
    if (previous?.role === 'assistant' && message.role === 'assistant'
        && (typeof previous.content === 'string' || previous.content.every(block => block.type === 'text' || block.type === 'thinking' || block.type === 'redacted_thinking'))) {
      const prev = splitLeadingThinking(previous.content)
      const next = splitLeadingThinking(message.content)
      merged[merged.length - 1] = {
        role: 'assistant',
        content: [...prev.thinking, ...next.thinking, ...prev.rest, ...next.rest],
      }
    } else merged.push(message)
  }
  return merged
}
