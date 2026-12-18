// SPDX-License-Identifier: MPL-2.0
export type ProviderToolTransactionErrorCode =
  | 'duplicate_tool_call_id'
  | 'duplicate_tool_result'
  | 'missing_tool_result'
  | 'orphan_tool_result'
  | 'invalid_tool_call'
  | 'invalid_tool_result'

export class ProviderToolTransactionError extends Error {
  readonly code: ProviderToolTransactionErrorCode
  readonly messageIndex: number
  readonly toolCallId?: string | undefined

  constructor(
    code: ProviderToolTransactionErrorCode,
    message: string,
    messageIndex: number,
    toolCallId?: string,
  ) {
    super(message)
    this.name = 'ProviderToolTransactionError'
    this.code = code
    this.messageIndex = messageIndex
    this.toolCallId = toolCallId
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function assistantToolCallIds(message: Record<string, unknown>, messageIndex: number) {
  if (!Array.isArray(message.tool_calls)) return []
  const ids: string[] = []
  for (const call of message.tool_calls) {
    const id = isRecord(call) && typeof call.id === 'string' ? call.id.trim() : ''
    const fn = isRecord(call) && isRecord(call.function) ? call.function : undefined
    const name = fn && typeof fn.name === 'string' ? fn.name.trim() : ''
    // Invalid or empty JSON text can be a retained, paired argument failure.
    // The wire requires a string; execution validation belongs to the tool boundary.
    if (!id || !name || typeof fn?.arguments !== 'string') {
      throw new ProviderToolTransactionError(
        'invalid_tool_call',
        'Provider assistant tool call is malformed.',
        messageIndex,
        id || undefined,
      )
    }
    ids.push(id)
  }
  return ids
}

/**
 * Last-mile Provider protocol assertion. It is intentionally pure: callers
 * either send the exact validated message list or stop before network I/O.
 */
export function assertProviderToolTransactions(
  messages: readonly unknown[],
): void {
  let pending: Set<string> | null = null
  let settled = new Set<string>()

  const requirePendingSettled = (messageIndex: number) => {
    if (!pending || pending.size === settled.size) return
    const missing = [...pending].find((id) => !settled.has(id))
    throw new ProviderToolTransactionError(
      'missing_tool_result',
      `Provider tool call "${missing}" has no adjacent result.`,
      messageIndex,
      missing,
    )
  }

  for (const [messageIndex, value] of messages.entries()) {
    if (!isRecord(value) || typeof value.role !== 'string') continue
    if (value.role === 'assistant') {
      requirePendingSettled(messageIndex)
      const callIds = assistantToolCallIds(value, messageIndex)
      const nextPending = new Set(callIds)
      pending = callIds.length > 0 ? nextPending : null
      settled = new Set<string>()
      for (const id of callIds) {
        if (nextPending.size !== callIds.length) {
          throw new ProviderToolTransactionError(
            'duplicate_tool_call_id',
            `Provider tool call id "${id}" is duplicated within one assistant turn.`,
            messageIndex,
            id,
          )
        }
      }
      continue
    }
    if (value.role === 'tool') {
      const id = typeof value.tool_call_id === 'string' ? value.tool_call_id.trim() : ''
      if (!id || typeof value.content !== 'string') {
        throw new ProviderToolTransactionError(
          'invalid_tool_result',
          'Provider tool result is malformed.',
          messageIndex,
          id || undefined,
        )
      }
      if (!pending || !pending.has(id)) {
        throw new ProviderToolTransactionError(
          'orphan_tool_result',
          `Provider tool result "${id}" has no adjacent assistant call.`,
          messageIndex,
          id,
        )
      }
      if (settled.has(id)) {
        throw new ProviderToolTransactionError(
          'duplicate_tool_result',
          `Provider tool call "${id}" has more than one result.`,
          messageIndex,
          id,
        )
      }
      settled.add(id)
      continue
    }
    if (pending) {
      requirePendingSettled(messageIndex)
      pending = null
      settled = new Set<string>()
    }
  }
  requirePendingSettled(messages.length)
}
