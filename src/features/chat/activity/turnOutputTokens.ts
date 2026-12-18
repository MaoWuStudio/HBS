// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { normalizeProviderUsageMetadata } from '@shared/providers/messageMetadata'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'

import { isSupersededReplyMember } from './chatReplyTimeline'

const settledOutput = new WeakMap<ChatMessage, { tokens: number; estimated: boolean }>()

function messageOutput(message: ChatMessage) {
  const usage = normalizeProviderUsageMetadata(message.meta?.providerUsage)
  // Session/cumulative ledgers cannot be attributed to this reply.
  const measured = usage && usage.scope !== 'session' && usage.scope !== 'cumulative'
    ? usage.outputTokens : undefined
  const stats = message.meta?.providerStats
  const legacyOutput = !usage && stats && typeof stats === 'object' && 'outputTokens' in stats ? stats.outputTokens : undefined
  const reported = measured ?? (typeof legacyOutput === 'number' && Number.isFinite(legacyOutput) && legacyOutput >= 0 ? legacyOutput : undefined)
  // Provider tokenizers and output accounting differ. A reported snapshot,
  // including zero, always replaces the generic estimate for this message.
  if (reported !== undefined) return { tokens: reported, estimated: false }
  const text = message.content || message.segments?.filter((part) => part.type === 'text').map((part) => part.content).join('')
  const thinking = message.thinking || message.segments?.filter((part) => part.type === 'thinking').map((part) => part.content).join('')
  const visible = estimateTextTokens(text) + estimateTextTokens(thinking)
    + (message.toolCalls ?? []).reduce((sum, call) => sum + estimateTextTokens(call.name) + estimateTextTokens(call.argumentsJson ?? JSON.stringify(call.arguments)), 0)
  return { tokens: visible, estimated: visible > 0 || message.isComplete === false }
}

/** Only the effective assistant attempts after the latest user input count. */
export function countTurnOutputTokens(messages: readonly ChatMessage[]) {
  let start = messages.length
  while (start > 0 && messages[start - 1].role !== 'user') start--
  const members = messages.slice(start).filter(message => message.role === 'assistant')
  let tokens = 0, estimated = false
  for (const [index, message] of members.entries()) {
    if (isSupersededReplyMember(members, index)) continue
    let output = settledOutput.get(message)
    if (!output) {
      output = messageOutput(message)
      if (message.isComplete === true) settledOutput.set(message, output)
    }
    tokens += output.tokens
    estimated ||= output.estimated
  }
  return { tokens, estimated }
}
