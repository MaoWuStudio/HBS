// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage, ContentSegment } from '../chat/workbenchMessageProtocol'

export function projectAssistantTextFromSegments(
  segments: readonly ContentSegment[] | undefined,
): string | undefined {
  if (!Array.isArray(segments)) return undefined
  return segments.flatMap((segment) => (
    segment.type === 'text' ? [segment.content] : []
  )).join('')
}

/**
 * For a freshly assembled message, structured segments are the canonical
 * payload and flat content is only their UI/storage projection.
 */
export function projectCanonicalAssistantText<T extends ChatMessage>(message: T): T {
  if (message.role !== 'assistant') return message
  const projectedContent = projectAssistantTextFromSegments(message.segments)
  if (projectedContent === undefined || projectedContent === message.content) {
    return message
  }
  return {
    ...message,
    content: projectedContent,
  }
}
