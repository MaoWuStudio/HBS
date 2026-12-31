// SPDX-License-Identifier: MPL-2.0
import { BoundedLruMap } from '@shared/runtime/boundedLruMap'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { PrototypeMessageProjection } from '@/frontends/default/chat/prototypeMessageProjection'

export const MAX_RETAINED_SESSION_VIEWS = 8

export interface SavedReadingAnchor {
  id: string
  offset: number
  messageId?: string
  screenOffset?: number
  pageAlignment?: boolean
}

export interface SavedTranscriptWindow {
  sessionId: string
  revision: number
  messages: readonly ChatMessage[]
  hasOlder: boolean
  hasNewer: boolean
}

export interface SavedExpandedTail {
  revision: number
  messages: readonly ChatMessage[]
  hasOlder: boolean
}

export interface SessionViewMemoryEntry {
  readonly sessionId: string
  initializedViewport: boolean
  historyRevision?: number
  followingLatest: boolean
  readingAnchor: SavedReadingAnchor | null
  scrollTop: number
  readonly measured: Map<string, number>
  readonly presentation: Map<string, unknown>
  detachedWindow: SavedTranscriptWindow | null
  expandedTail: SavedExpandedTail | null
  readingAnchorMessageId: string | null
  projection?: PrototypeMessageProjection
}

const sessionViewMemory = new BoundedLruMap<string, SessionViewMemoryEntry>(MAX_RETAINED_SESSION_VIEWS)

function memoryKey(scope: string, sessionId: string): string {
  return `${scope}:${sessionId}`
}

export function peekSessionViewMemory(
  scope: string,
  sessionId: string | null | undefined,
): SessionViewMemoryEntry | undefined {
  if (!sessionId) return undefined
  return sessionViewMemory.get(memoryKey(scope, sessionId))
}

export function getOrCreateSessionViewMemory(
  scope: string,
  sessionId: string,
): SessionViewMemoryEntry {
  const key = memoryKey(scope, sessionId)
  const existing = sessionViewMemory.get(key)
  if (existing) return existing
  const created: SessionViewMemoryEntry = {
    sessionId,
    initializedViewport: false,
    followingLatest: true,
    readingAnchor: null,
    scrollTop: 0,
    measured: new Map<string, number>(),
    presentation: new Map<string, unknown>(),
    detachedWindow: null,
    expandedTail: null,
    readingAnchorMessageId: null,
  }
  sessionViewMemory.set(key, created)
  return created
}

export function updateSessionViewMemory(
  scope: string,
  sessionId: string,
  patch: Partial<Omit<SessionViewMemoryEntry, 'sessionId' | 'measured' | 'presentation'>>,
): SessionViewMemoryEntry {
  const entry = getOrCreateSessionViewMemory(scope, sessionId)
  Object.assign(entry, patch)
  return entry
}

export function forgetSessionViewMemory(sessionIds: Iterable<string>): void {
  const targets = new Set<string>()
  for (const id of sessionIds) {
    if (typeof id === 'string' && id) targets.add(id)
  }
  if (targets.size === 0) return
  for (const [key, entry] of [...sessionViewMemory.entriesIterator()]) {
    if (targets.has(entry.sessionId)) {
      sessionViewMemory.delete(key)
    }
  }
}

export function forgetEphemeralSessionViewOnUnmount(
  scope: string,
  sessionId: string | null | undefined,
  isPersistedInStore: boolean,
): void {
  if (!sessionId || isPersistedInStore) return
  sessionViewMemory.delete(memoryKey(scope, sessionId))
}

export function resetSessionViewMemoryForTests(): void {
  sessionViewMemory.clear()
}
