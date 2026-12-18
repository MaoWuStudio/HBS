// SPDX-License-Identifier: MPL-2.0
interface MessageIdCarrier {
  readonly id: string
}

const MESSAGE_ID_INDEX_THRESHOLD = 32
const messageIdIndexes = new WeakMap<readonly MessageIdCarrier[], ReadonlyMap<string, number>>()

function buildMessageIdIndex(messages: readonly MessageIdCarrier[]): ReadonlyMap<string, number> {
  const positions = new Map<string, number>()
  for (let index = 0; index < messages.length; index += 1) {
    const id = messages[index]?.id
    if (id !== undefined && !positions.has(id)) {
      positions.set(id, index)
    }
  }
  return positions
}

export function findMessageIndexById<TMessage extends MessageIdCarrier>(
  messages: readonly TMessage[],
  messageId: string,
): number {
  if (messages.length < MESSAGE_ID_INDEX_THRESHOLD) {
    return messages.findIndex((message) => message.id === messageId)
  }

  let positions = messageIdIndexes.get(messages)
  if (!positions) {
    positions = buildMessageIdIndex(messages)
    messageIdIndexes.set(messages, positions)
  }
  return positions.get(messageId) ?? -1
}

export function findMessageById<TMessage extends MessageIdCarrier>(
  messages: readonly TMessage[],
  messageId: string,
): TMessage | undefined {
  const index = findMessageIndexById(messages, messageId)
  return index >= 0 ? messages[index] : undefined
}

/**
 * Carries an already-built index across an immutable array clone whose IDs and
 * ordering are unchanged. Callers must not use this after inserting, removing,
 * reordering, or renaming a message.
 */
export function inheritMessageIdIndex<TMessage extends MessageIdCarrier>(
  source: readonly TMessage[],
  target: readonly TMessage[],
): void {
  if (source === target || source.length !== target.length) return
  const positions = messageIdIndexes.get(source)
  if (positions) {
    messageIdIndexes.set(target, positions)
  }
}
