// SPDX-License-Identifier: MPL-2.0
import { mergeMessageMeta } from '@/hooks/streamParser'
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'

export const PENDING_MESSAGE_METADATA_SESSION_LIMIT = 64
export const PENDING_MESSAGE_METADATA_TARGET_LIMIT = 256

type MessageMetadata = Record<string, unknown>

interface TargetMetadataEntry {
  readonly sessionId: string
  readonly messageId: string
  readonly metadata: MessageMetadata
}

function targetKey(sessionId: string, messageId: string): string {
  return JSON.stringify([sessionId, messageId])
}

export function createPendingMessageMetadataBuffer() {
  const bySession = new BoundedLruMap<string, MessageMetadata>(
    PENDING_MESSAGE_METADATA_SESSION_LIMIT,
  )
  const byTarget = new BoundedLruMap<string, TargetMetadataEntry>(
    PENDING_MESSAGE_METADATA_TARGET_LIMIT,
  )

  const get = (sessionId: string, messageId?: string | null): MessageMetadata | undefined => {
    if (messageId) {
      return byTarget.get(targetKey(sessionId, messageId))?.metadata
    }
    return bySession.get(sessionId)
  }

  const queue = (
    sessionId: string,
    metadata: MessageMetadata,
    messageId?: string | null,
  ): void => {
    const current = get(sessionId, messageId)
    const merged = current
      ? mergeMessageMeta(current, metadata)
      : metadata
    if (!merged) return
    if (messageId) {
      byTarget.set(targetKey(sessionId, messageId), {
        sessionId,
        messageId,
        metadata: merged,
      })
      return
    }
    bySession.set(sessionId, merged)
  }

  const take = (
    sessionId: string,
    messageId: string,
    baseMetadata?: MessageMetadata,
  ): MessageMetadata | undefined => {
    let merged = baseMetadata
    const targetMetadata = get(sessionId, messageId)
    if (targetMetadata) {
      byTarget.delete(targetKey(sessionId, messageId))
      merged = mergeMessageMeta(merged, targetMetadata)
    }
    const sessionMetadata = get(sessionId)
    if (sessionMetadata) {
      bySession.delete(sessionId)
      merged = mergeMessageMeta(merged, sessionMetadata)
    }
    return merged
  }

  const clearSession = (sessionId: string): void => {
    if (!sessionId) return
    bySession.delete(sessionId)
    byTarget.deleteMatching((entry) => entry.sessionId === sessionId)
  }

  const clear = (): void => {
    bySession.clear()
    byTarget.clear()
  }

  return {
    get,
    queue,
    take,
    clearSession,
    clear,
    get sizes() {
      return Object.freeze({
        sessions: bySession.size,
        targets: byTarget.size,
      })
    },
  }
}
