// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { RendererHistoryMessage } from '@shared/chat/rendererMessagePage'

/**
 * Applies a recovery page as Main's durable authority, never as a live-stream
 * reconciliation. Only a completed, sequenced prefix outside a paginated
 * latest page can survive; Renderer-only and incomplete rows are revoked.
 */
export function mergeAuthoritativeSessionHistoryPageMessages(
  current: ChatMessage[],
  rows: readonly RendererHistoryMessage[],
  page?: {
    hasMore?: boolean
    firstHistorySequence?: number | null
    lastHistorySequence?: number | null
  },
): ChatMessage[] {
  const restored = [...rows]
  const firstHistorySequence = Number.isSafeInteger(page?.firstHistorySequence)
    && page!.firstHistorySequence! > 0
    ? page!.firstHistorySequence!
    : null
  if (page?.hasMore !== true || firstHistorySequence === null) return restored

  const restoredIds = new Set(restored.map((message) => message.id))
  const completedDurablePrefix = current.filter((message) => (
    message.isComplete === true
    && Number.isSafeInteger(message.historySequence)
    && message.historySequence! > 0
    && message.historySequence! < firstHistorySequence
    && !restoredIds.has(message.id)
  ))
  return [...completedDurablePrefix, ...restored]
}

// A batch receipt replaces the individual IPC events. The bridge still retires
// transient streaming state before the store publishes the durable pages.
const listeners = new Set<(ids: readonly string[]) => void>()

export function onSessionHistoriesRecovered(listener: (ids: readonly string[]) => void): () => void {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function retireRecoveredSessionStreams(ids: readonly string[]): void {
  for (const listener of listeners) listener(ids)
}
