// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { isInlineTraceSystemMessage, type ActivityTimelineItem } from '../activity/chatRenderParts'
import { hydrateRuntimeCapabilityChains } from '@shared/runtime/capabilities/runtimeCapabilityChatChain'
import { buildReplyTimeline } from '../activity/chatReplyTimeline'

export interface InterruptionAnchor {
  readonly messageId?: string
  readonly partKey?: string
  readonly itemKey?: string
  readonly toolCallId?: string
  readonly textLength?: number
}
export interface AnchoredInterruption { readonly id: string; readonly anchor: InterruptionAnchor }

export const interruptionEntryKey = (messageId: string, partKey: string) => JSON.stringify([messageId, partKey])

function calls(item: ActivityTimelineItem) {
  return 'toolCalls' in item ? item.toolCalls : 'toolCall' in item ? [item.toolCall] : []
}

export function captureInterruptionAnchor(messages: readonly ChatMessage[]): InterruptionAnchor {
  const message = hydrateRuntimeCapabilityChains([...messages]).filter(message => !isInlineTraceSystemMessage(message)).at(-1)
  if (!message) return {}
  const part = message.role === 'assistant' ? buildReplyTimeline([message]).at(-1)?.part : undefined
  const item = part?.type === 'activity-timeline' ? part.items.at(-1) : undefined
  return { messageId: message.id, partKey: part?.key,
    ...(item ? { itemKey: item.key, toolCallId: calls(item).at(-1)?.id } : {}),
    ...(part?.type === 'text' ? { textLength: part.content.length } : {}),
  }
}
