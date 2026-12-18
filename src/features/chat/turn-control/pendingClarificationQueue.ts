// SPDX-License-Identifier: MPL-2.0
import type { ClarificationRequest } from '@shared/tools/clarification'

export interface PendingClarificationEntry {
  key: string
  sessionId: string
  request: ClarificationRequest
}

export interface PendingClarificationQueue {
  entries: Record<string, PendingClarificationEntry>
  order: string[]
}

export function createEmptyPendingClarificationQueue(): PendingClarificationQueue {
  return { entries: {}, order: [] }
}

export function pendingClarificationKey(sessionId: string, requestId: string) {
  return JSON.stringify([sessionId, requestId])
}

export function enqueuePendingClarification(
  queue: PendingClarificationQueue,
  sessionId: string,
  request: ClarificationRequest,
): PendingClarificationQueue {
  const key = pendingClarificationKey(sessionId, request.id)
  if (queue.entries[key]) return queue
  return {
    entries: {
      ...queue.entries,
      [key]: { key, sessionId, request },
    },
    order: [...queue.order, key],
  }
}

export function removePendingClarification(
  queue: PendingClarificationQueue,
  sessionId: string,
  requestId: string,
): PendingClarificationQueue {
  const key = pendingClarificationKey(sessionId, requestId)
  if (!queue.entries[key]) return queue
  const entries = { ...queue.entries }
  delete entries[key]
  return {
    entries,
    order: queue.order.filter((candidate) => candidate !== key),
  }
}

export function findPendingClarification(
  queue: PendingClarificationQueue,
  sessionId: string,
  requestId: string,
): PendingClarificationEntry | null {
  return queue.entries[pendingClarificationKey(sessionId, requestId)] ?? null
}

export function selectCurrentPendingClarification(
  queue: PendingClarificationQueue,
): PendingClarificationEntry | null {
  for (const key of queue.order) {
    const entry = queue.entries[key]
    if (entry) return entry
  }
  return null
}
