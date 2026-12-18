// SPDX-License-Identifier: MPL-2.0

import { useEffect, useSyncExternalStore } from 'react'
import {
  parseSessionNavigationOutlineResponse,
  type SessionNavigationOutline,
  type SessionNavigationOutlineRequest,
  type SessionNavigationTurnOutline,
} from '@shared/chat/sessionNavigationOutline'

export interface SessionNavigationOutlineLoader {
  loadSessionNavigationOutline?: (
    request: SessionNavigationOutlineRequest,
  ) => Promise<SessionNavigationOutline>
}

const MAX_CACHED_OUTLINES = 16
const EMPTY_TURNS: readonly SessionNavigationTurnOutline[] = Object.freeze([])

const cachedBySession = new Map<string, SessionNavigationOutline>()
const inFlightByLoader = new WeakMap<
  object,
  Map<string, Promise<SessionNavigationOutline | null>>
>()
const listeners = new Set<() => void>()

function emitChange(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function writeCachedOutline(outline: SessionNavigationOutline): void {
  if (!outline.sessionId) return
  const previous = cachedBySession.get(outline.sessionId)
  if (
    previous
    && previous.historyRevision === outline.historyRevision
    && previous.turns.length === outline.turns.length
    && previous.turns.every((turn, index) => (
      turn.id === outline.turns[index]?.id
      && turn.replyMessageId === outline.turns[index]?.replyMessageId
      && turn.endTimestamp === outline.turns[index]?.endTimestamp
      && turn.compactionBoundaryAfter === outline.turns[index]?.compactionBoundaryAfter
    ))
  ) {
    return
  }
  cachedBySession.delete(outline.sessionId)
  cachedBySession.set(outline.sessionId, outline)
  while (cachedBySession.size > MAX_CACHED_OUTLINES) {
    const oldestKey = cachedBySession.keys().next().value
    if (oldestKey === undefined) break
    cachedBySession.delete(oldestKey)
  }
  emitChange()
}

export function readCachedSessionNavigationOutline(
  sessionId: string | null | undefined,
): SessionNavigationOutline | undefined {
  if (!sessionId) return undefined
  return cachedBySession.get(sessionId)
}

export function seedSessionNavigationOutlineForTests(
  outline: SessionNavigationOutline,
): void {
  writeCachedOutline(outline)
}

export function resetSessionNavigationOutlineCacheForTests(): void {
  cachedBySession.clear()
  emitChange()
}

export function loadSessionNavigationOutlineCoalesced(
  loader: SessionNavigationOutlineLoader | null | undefined,
  sessionId: string,
): Promise<SessionNavigationOutline | null> {
  const normalizedId = sessionId.trim()
  if (!normalizedId || typeof loader?.loadSessionNavigationOutline !== 'function') {
    return Promise.resolve(null)
  }
  let inFlight = inFlightByLoader.get(loader)
  if (!inFlight) {
    inFlight = new Map()
    inFlightByLoader.set(loader, inFlight)
  }
  const existing = inFlight.get(normalizedId)
  if (existing) return existing

  const request = Promise.resolve()
    .then(() => loader.loadSessionNavigationOutline!({ sessionId: normalizedId }))
    .then((raw) => {
      const parsed = parseSessionNavigationOutlineResponse(raw)
      if (parsed && parsed.sessionId === normalizedId) {
        writeCachedOutline(parsed)
        return parsed
      }
      return null
    })
    .catch(() => null)
    .finally(() => {
      if (inFlight?.get(normalizedId) === request) {
        inFlight.delete(normalizedId)
      }
      if (inFlight?.size === 0 && inFlightByLoader.get(loader) === inFlight) {
        inFlightByLoader.delete(loader)
      }
    })

  inFlight.set(normalizedId, request)
  return request
}

export function useSessionNavigationOutline(input: {
  readonly sessionId: string | null
  readonly enabled: boolean
  readonly historyRevision?: number
  readonly hasMoreHistory?: boolean
}): readonly SessionNavigationTurnOutline[] {
  const { sessionId, enabled, historyRevision, hasMoreHistory } = input
  const cached = useSyncExternalStore(
    subscribe,
    () => (enabled && sessionId ? cachedBySession.get(sessionId) : undefined),
    () => undefined,
  )

  useEffect(() => {
    if (!enabled || !sessionId) return
    const loader = typeof window !== 'undefined'
      ? (window.workbench as SessionNavigationOutlineLoader | undefined)
      : undefined
    if (typeof loader?.loadSessionNavigationOutline !== 'function') return
    const needsLoad = !cached
      || (typeof historyRevision === 'number' && cached.historyRevision !== historyRevision)
      || (hasMoreHistory && cached.turns.length === 0)
    if (!needsLoad) return
    void loadSessionNavigationOutlineCoalesced(loader, sessionId)
  }, [cached, enabled, hasMoreHistory, historyRevision, sessionId])

  return cached?.turns ?? EMPTY_TURNS
}
