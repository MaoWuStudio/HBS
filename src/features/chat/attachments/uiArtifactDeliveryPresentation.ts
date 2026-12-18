// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import {
  collectChatDeliveredUiArtifacts,
  PUBLISH_UI_TOOL_NAME,
  type ChatDeliveredUiArtifact,
} from '@shared/chat/chatUiArtifactDelivery'
import { replyPartToolCallIds, type ReplyTimelineEntry } from '@/features/chat/activity/chatReplyTimeline'

export interface TurnUiArtifactDelivery {
  readonly messageId: string
  readonly toolCallId: string
  readonly artifacts: readonly ChatDeliveredUiArtifact[]
}

export function collectTurnUiArtifactDeliveries(messages: readonly ChatMessage[]): TurnUiArtifactDelivery[] {
  const deliveries: TurnUiArtifactDelivery[] = []
  const seenCalls = new Set<string>()
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    for (const call of message.toolCalls ?? []) {
      if (
        call.status !== 'completed'
        || seenCalls.has(call.id)
        || (call.name !== PUBLISH_UI_TOOL_NAME && !call.displayJson?.includes('"uiArtifact"'))
      ) {
        continue
      }
      const artifacts = collectChatDeliveredUiArtifacts([call])
      if (!artifacts.length) continue
      seenCalls.add(call.id)
      deliveries.push({ messageId: message.id, toolCallId: call.id, artifacts })
    }
  }
  return deliveries
}

export function placeUiArtifactDeliveries(
  entries: readonly ReplyTimelineEntry[],
  deliveries: readonly TurnUiArtifactDelivery[],
): { byEntryKey: Map<string, ChatDeliveredUiArtifact[]>; unplaced: ChatDeliveredUiArtifact[] } {
  if (!deliveries.length) return { byEntryKey: new Map(), unplaced: [] }
  const entryByToolCallId = new Map<string, string>()
  for (const { part } of entries) {
    for (const id of replyPartToolCallIds(part)) entryByToolCallId.set(id, part.key)
  }
  const byEntryKey = new Map<string, ChatDeliveredUiArtifact[]>()
  const unplaced: ChatDeliveredUiArtifact[] = []
  for (const delivery of deliveries) {
    const key = entryByToolCallId.get(delivery.toolCallId)
    if (!key) {
      unplaced.push(...delivery.artifacts)
      continue
    }
    byEntryKey.set(key, [...(byEntryKey.get(key) ?? []), ...delivery.artifacts])
  }
  return { byEntryKey, unplaced }
}
