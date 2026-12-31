// SPDX-License-Identifier: MPL-2.0
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { RENDERER_MESSAGE_PAGE_SIZE, type RendererMessagePage, type RendererMessagePageRequest } from '@shared/chat/rendererMessagePage'
import {
  countTranscriptVisualUnits,
  extendSliceToTurnBoundaries,
  readChatMessageCoalescedVoiceCallId,
  sliceTranscriptByTurnAtomicWindow,
} from '@shared/chat/transcriptVisualUnits'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { MessageHistoryPageState } from '@/app/workbenchStoreTypes'
import { loadRendererMessagePageCoalesced } from '@/features/sessions/sessionMessagePageRequests'
import { useWorkbenchStore } from '@/store'
import { lastTranscriptUserIndex, useSettledTurnTranscript } from './settledTurnTranscript'
import {
  forgetEphemeralSessionViewOnUnmount,
  peekSessionViewMemory,
  updateSessionViewMemory,
} from './sessionViewMemory'

export const RETAINED_TRANSCRIPT_MESSAGE_COUNT = RENDERER_MESSAGE_PAGE_SIZE * 3
const MIN_RETAINED_TRANSCRIPT_TURNS = 6

interface TranscriptWindow {
  sessionId: string
  revision: number
  messages: readonly ChatMessage[]
  hasOlder: boolean
  hasNewer: boolean
}

type Direction = 'older' | 'newer'

function fromPage(sessionId: string, page: RendererMessagePage): TranscriptWindow {
  return { sessionId, revision: page.historyRevision, messages: page.messages, hasOlder: page.hasMore, hasNewer: page.hasNewer === true }
}

const CHAT_MESSAGE_TURN_ACCESSORS = {
  getId: (message: ChatMessage) => message.id,
  getRole: (message: ChatMessage) => message.role,
  getCallId: readChatMessageCoalescedVoiceCallId,
} as const

function extendWindow(
  current: TranscriptWindow,
  page: RendererMessagePage,
  direction: Direction,
  anchorId?: string | null,
): TranscriptWindow {
  const concatenated = direction === 'older' ? [...page.messages, ...current.messages] : [...current.messages, ...page.messages]
  const messages = [...new Map(concatenated.map(message => [message.id, message])).values()]
  const sliced = sliceTranscriptByTurnAtomicWindow(
    messages,
    {
      maxUnits: RETAINED_TRANSCRIPT_MESSAGE_COUNT,
      minTurns: MIN_RETAINED_TRANSCRIPT_TURNS,
      keep: direction === 'older' ? 'head' : 'tail',
      anchorId,
    },
    CHAT_MESSAGE_TURN_ACCESSORS,
  )
  return {
    ...current,
    messages: sliced.items,
    hasOlder: direction === 'older' ? page.hasMore || sliced.evictedHead : current.hasOlder || sliced.evictedHead,
    hasNewer: direction === 'newer' ? page.hasNewer === true || sliced.evictedTail : current.hasNewer || sliced.evictedTail,
  }
}

function attachLiveTail(window: TranscriptWindow, liveMessages: readonly ChatMessage[]): readonly ChatMessage[] {
  if (window.hasNewer) return window.messages
  const lastId = window.messages.at(-1)?.id
  const lastIndex = lastId ? liveMessages.findIndex(message => message.id === lastId) : -1
  if (lastIndex < 0 || lastIndex >= liveMessages.length - 1) return window.messages
  const seen = new Set(window.messages.map(message => message.id))
  const suffix = liveMessages.slice(lastIndex + 1).filter(message => !seen.has(message.id))
  return suffix.length ? [...window.messages, ...suffix] : window.messages
}

function hasOutpacedLiveTail(window: TranscriptWindow, liveMessages: readonly ChatMessage[], historyRevision?: number): boolean {
  if (window.hasNewer || liveMessages.length === 0) return false
  const lastId = window.messages.at(-1)?.id
  if (lastId && liveMessages.some(message => message.id === lastId)) return false
  return (historyRevision ?? -1) > window.revision
}

function settledMessage(message: ChatMessage): boolean {
  return Number.isSafeInteger(message.historySequence) && message.historySequence! > 0 && message.isComplete === true
    && !message.toolCalls?.some(call => call.status === 'running' || call.status === 'pending')
}

function parkAtAnchor(source: TranscriptWindow, index: number, settledEnd = source.messages.length): TranscriptWindow {
  const bounded = source.messages.slice(0, settledEnd)
  const rawStart = Math.max(0, index - RENDERER_MESSAGE_PAGE_SIZE)
  const rawEnd = Math.min(rawStart + RETAINED_TRANSCRIPT_MESSAGE_COUNT, bounded.length)
  const aligned = extendSliceToTurnBoundaries(bounded, rawStart, rawEnd, CHAT_MESSAGE_TURN_ACCESSORS)
  return {
    ...source,
    messages: bounded.slice(aligned.startIndex, aligned.endIndex),
    hasOlder: source.hasOlder || aligned.startIndex > 0,
    hasNewer: true,
  }
}

function hasReadingSelection(): boolean {
  return window.getSelection()?.isCollapsed === false || Boolean(document.activeElement?.closest('[data-hbs-message-block]'))
}

/** The renderer keeps its live tail and an independent, discardable reading window. */
export function useSessionTranscriptWindow(input: {
  sessionId: string | null
  scope?: string
  visible: boolean
  enabled: boolean
  messages: readonly ChatMessage[]
  history?: MessageHistoryPageState
}) {
  const scope = input.scope ?? 'main'
  const loader = typeof window === 'undefined' ? undefined : window.workbench
  const enabled = input.enabled && loader?.supportsBidirectionalMessagePages === true && typeof loader.loadMessagePage === 'function'
  const [windowState, setWindow] = useState<TranscriptWindow | null>(null)
  const handoff = useSettledTurnTranscript(input, enabled && input.visible && !windowState ? loader : undefined, RETAINED_TRANSCRIPT_MESSAGE_COUNT)
  const live = { ...input, scope, enabled, loader, messages: handoff.messages,
    history: input.history && handoff.hasOlder !== undefined ? { ...input.history, hasMore: handoff.hasOlder } : input.history }
  const current = useRef(live)
  current.current = live
  const retained = useRef(windowState)
  const [loading, setLoading] = useState(false)
  const [selectionEpoch, setSelectionEpoch] = useState(0)
  const pending = useRef<{ token: object; explicit: boolean } | null>(null)
  const readingAnchor = useRef<string | null>(null)
  const visitedSessionsRef = useRef(new Set<string>())
  const previousSessionRef = useRef<{
    sessionId: string | null
    enabled: boolean
    messages: readonly ChatMessage[]
    history?: MessageHistoryPageState
  }>({ sessionId: null, enabled: false, messages: [] })
  const publish = useCallback((window: TranscriptWindow | null) => {
    retained.current = window
    setWindow(window)
  }, [])
  const returnToLatest = useCallback(() => {
    pending.current = null
    readingAnchor.current = null
    setLoading(false)
    publish(null)
  }, [publish])
  const persistWindowMemory = useCallback((
    sessionId: string | null,
    wasEnabled: boolean,
    messages: readonly ChatMessage[],
    history?: MessageHistoryPageState,
  ) => {
    if (!wasEnabled || !sessionId) return
    const activeWindow = retained.current?.sessionId === sessionId ? retained.current : null
    updateSessionViewMemory(scope, sessionId, {
      detachedWindow: activeWindow,
      readingAnchorMessageId: readingAnchor.current,
      ...(history?.historyRevision !== undefined ? { historyRevision: history.historyRevision } : {}),
      expandedTail: !activeWindow && messages.length > 0
        ? { revision: history?.historyRevision ?? -1, messages, hasOlder: history?.hasMore === true }
        : null,
    })
  }, [scope])

  useLayoutEffect(() => {
    const prev = previousSessionRef.current
    if (prev.sessionId && prev.sessionId !== input.sessionId) {
      persistWindowMemory(prev.sessionId, prev.enabled, prev.messages, prev.history)
    }
    previousSessionRef.current = {
      sessionId: input.sessionId,
      enabled,
      messages: current.current.messages,
      history: current.current.history,
    }
    pending.current = null
    setLoading(false)
    if (enabled && input.sessionId) {
      visitedSessionsRef.current.add(`${scope}\0${input.sessionId}`)
      const saved = peekSessionViewMemory(scope, input.sessionId)
      if (saved?.detachedWindow && saved.detachedWindow.sessionId === input.sessionId) {
        readingAnchor.current = saved.readingAnchorMessageId
        publish(saved.detachedWindow)
      } else if (
        saved
        && !saved.followingLatest
        && saved.expandedTail
        && saved.expandedTail.messages.length > current.current.messages.length
        && (current.current.history?.historyRevision === undefined
          || saved.expandedTail.revision === current.current.history.historyRevision)
        && (!saved.readingAnchorMessageId
          || (!current.current.messages.some(row => row.id === saved.readingAnchorMessageId)
            && saved.expandedTail.messages.some(row => row.id === saved.readingAnchorMessageId)))
      ) {
        readingAnchor.current = saved.readingAnchorMessageId
        publish({
          sessionId: input.sessionId,
          revision: saved.expandedTail.revision,
          messages: saved.expandedTail.messages,
          hasOlder: saved.expandedTail.hasOlder,
          hasNewer: false,
        })
      } else {
        readingAnchor.current = saved?.readingAnchorMessageId ?? null
        publish(null)
      }
    } else {
      readingAnchor.current = null
      publish(null)
    }
    return () => { pending.current = null }
  }, [enabled, input.sessionId, loader, persistWindowMemory, publish, scope])

  useLayoutEffect(() => {
    if (previousSessionRef.current.sessionId === input.sessionId) {
      previousSessionRef.current = {
        sessionId: input.sessionId,
        enabled,
        messages: live.messages,
        history: live.history,
      }
    }
  }, [enabled, input.sessionId, live.history, live.messages])

  useEffect(() => () => {
    const latest = current.current
    if (latest.enabled && latest.sessionId) {
      const activeWindow = retained.current?.sessionId === latest.sessionId ? retained.current : null
      updateSessionViewMemory(latest.scope, latest.sessionId, {
        detachedWindow: activeWindow,
        readingAnchorMessageId: readingAnchor.current,
        ...(latest.history?.historyRevision !== undefined ? { historyRevision: latest.history.historyRevision } : {}),
        expandedTail: !activeWindow && latest.messages.length > 0
          ? { revision: latest.history?.historyRevision ?? -1, messages: latest.messages, hasOlder: latest.history?.hasMore === true }
          : null,
      })
      visitedSessionsRef.current.add(`${latest.scope}\0${latest.sessionId}`)
    }
    const state = useWorkbenchStore.getState()
    const persistedIds = new Set(state.sessions.map(session => session.id))
    for (const entry of visitedSessionsRef.current) {
      const sep = entry.indexOf('\0')
      const entryScope = sep >= 0 ? entry.slice(0, sep) : latest.scope
      const sid = sep >= 0 ? entry.slice(sep + 1) : entry
      forgetEphemeralSessionViewOnUnmount(entryScope, sid, persistedIds.has(sid))
    }
    visitedSessionsRef.current.clear()
  }, [])

  const previousHandoff = useRef<TranscriptWindow | null>(null)
  useLayoutEffect(() => {
    const prior = previousHandoff.current
    previousHandoff.current = input.sessionId && input.history?.historyRevision !== undefined
      && handoff.hasOlder !== undefined && !handoff.settling
      ? { sessionId: input.sessionId, revision: input.history.historyRevision,
          messages: handoff.messages, hasOlder: handoff.hasOlder, hasNewer: false }
      : null
    const anchor = readingAnchor.current
    if (!enabled || !input.visible || retained.current || previousHandoff.current || !prior
      || prior.sessionId !== input.sessionId || !anchor || input.messages.some(row => row.id === anchor)) return
    const index = prior.messages.findIndex(row => row.id === anchor)
    if (index < 0) return
    publish(parkAtAnchor(prior, index))
  }, [enabled, handoff.hasOlder, handoff.messages, handoff.settling, input.history?.historyRevision,
    input.messages, input.sessionId, input.visible, publish])

  const request = useCallback(async (cursor: Pick<RendererMessagePageRequest, 'aroundMessageId' | 'beforeMessageId' | 'afterMessageId'>,
    resolve: (page: RendererMessagePage) => TranscriptWindow | null | undefined, explicit = false): Promise<boolean> => {
    const begin = current.current
    if (!begin.enabled || !begin.visible || !begin.loader || !begin.sessionId || (pending.current && !explicit)) return false
    const token = {}
    pending.current = { token, explicit }
    setLoading(true)
    try {
      const page = await loadRendererMessagePageCoalesced(begin.loader, { sessionId: begin.sessionId, limit: RENDERER_MESSAGE_PAGE_SIZE, ...cursor })
      const now = current.current
      if (pending.current?.token !== token || now.sessionId !== begin.sessionId || !now.enabled || !now.visible) return false
      if (page.historyRevision < (now.history?.historyRevision ?? -1)) return false
      const next = resolve(page)
      if (next === undefined) return false
      publish(next)
      return true
    } catch {
      return false
    } finally {
      if (pending.current?.token === token) { pending.current = null; setLoading(false) }
    }
  }, [publish])

  const around = useCallback(async (id: string) => {
    const begin = current.current
    if (!begin.sessionId || !begin.enabled) return false
    if (begin.messages.some(message => message.id === id)) {
      returnToLatest()
      return true
    }
    const sessionId = begin.sessionId
    const found = await request({ aroundMessageId: id }, (page) => page.messages.some(message => message.id === id) ? fromPage(sessionId, page) : undefined, true)
    if (found) readingAnchor.current = id
    return found
  }, [request, returnToLatest])

  const loadEdge = useCallback(async (direction: Direction, anchor?: string, canCommit?: (messages: readonly ChatMessage[]) => boolean) => {
    const begin = current.current
    if (!begin.sessionId || !begin.enabled) return false
    const window = retained.current?.sessionId === begin.sessionId ? retained.current : null
    const liveOutpaced = window ? hasOutpacedLiveTail(window, begin.messages, begin.history?.historyRevision) : false
    if (direction === 'older' ? !(window?.hasOlder ?? begin.history?.hasMore) : !(window?.hasNewer || liveOutpaced)) return false
    const rows = window?.messages ?? begin.messages.filter(message => Number.isSafeInteger(message.historySequence))
    const cursor = direction === 'older' ? rows[0]?.id : rows.at(-1)?.id
    if (!cursor) return false
    const base = window
      ? (direction === 'newer' && liveOutpaced ? { ...window, revision: -1 } : window)
      : { sessionId: begin.sessionId, revision: begin.history?.historyRevision ?? -1, messages: rows, hasOlder: true, hasNewer: false }
    if (anchor) readingAnchor.current = anchor
    return request(direction === 'older' ? { beforeMessageId: cursor } : { afterMessageId: cursor }, (page) => {
      if (!page.messages.length) {
        if (direction === 'newer' && liveOutpaced && (!canCommit || canCommit(current.current.messages))) return null
        return
      }
      if (base.revision >= 0 && base.revision !== page.historyRevision) return
      const next = extendWindow({ ...base, revision: page.historyRevision }, page, direction, anchor ?? readingAnchor.current)
      if (canCommit && !canCommit(attachLiveTail(next, current.current.messages))) return
      return next
    })
  }, [request])

  // Live events can extend the tail for hours. Compact settled rows one page
  // at a time. Preserve the complete active turn and any unsaved projection.
  // If the reader is watching the evicted prefix, keep that view detached.
  useLayoutEffect(() => {
    const { sessionId, history, messages } = input
    if (!enabled || !input.visible || !sessionId || history?.loading || history?.historyRevision === undefined
      || countTranscriptVisualUnits(messages, readChatMessageCoalescedVoiceCallId) <= RETAINED_TRANSCRIPT_MESSAGE_COUNT + RENDERER_MESSAGE_PAGE_SIZE) return
    if (hasReadingSelection()) return
    const retainedTail = sliceTranscriptByTurnAtomicWindow(
      messages,
      {
        maxUnits: RETAINED_TRANSCRIPT_MESSAGE_COUNT,
        minTurns: MIN_RETAINED_TRANSCRIPT_TURNS,
        keep: 'tail',
      },
      CHAT_MESSAGE_TURN_ACCESSORS,
    )
    if (!retainedTail.evictedHead) return
    const requestedCut = messages.length - retainedTail.items.length
    const protectedIndex = messages.findIndex(message => !settledMessage(message))
    const trailingTurn = lastTranscriptUserIndex(messages)
    const cut = Math.min(requestedCut, protectedIndex < 0 ? requestedCut : protectedIndex, trailingTurn < 0 ? requestedCut : trailingTurn)
    if (cut <= 0) return
    const state = useWorkbenchStore.getState()
    const present = state.currentSessionId === sessionId ? state.messages : state.messagesBySession[sessionId]
    if (present !== messages) return
    const anchorIndex = readingAnchor.current ? messages.findIndex(message => message.id === readingAnchor.current) : -1
    if (!retained.current && anchorIndex >= 0 && anchorIndex < cut) {
      publish(parkAtAnchor({ sessionId, revision: history.historyRevision, messages, hasOlder: history.hasMore, hasNewer: false },
        anchorIndex, protectedIndex < 0 ? messages.length : protectedIndex))
    }
    const tail = messages.slice(cut)
    state.setMessagesForSession(sessionId, tail, { ...history, hasMore: true, oldestMessageId: tail[0]?.id ?? null, firstHistorySequence: tail[0]?.historySequence ?? null })
  }, [enabled, input.history, input.messages, input.sessionId, input.visible, publish, selectionEpoch])

  const selectionCanBlockWork = enabled && input.visible && (
    countTranscriptVisualUnits(input.messages, readChatMessageCoalescedVoiceCallId) > RETAINED_TRANSCRIPT_MESSAGE_COUNT + RENDERER_MESSAGE_PAGE_SIZE
    || Boolean(windowState && windowState.revision < (input.history?.historyRevision ?? -1))
  )
  useLayoutEffect(() => {
    if (!selectionCanBlockWork) return
    let active = true
    const recheck = () => queueMicrotask(() => { if (active && !hasReadingSelection()) setSelectionEpoch(value => value + 1) })
    document.addEventListener('selectionchange', recheck)
    document.addEventListener('focusout', recheck)
    return () => {
      active = false
      document.removeEventListener('selectionchange', recheck)
      document.removeEventListener('focusout', recheck)
    }
  }, [selectionCanBlockWork])

  // Re-read the same position against a new durable revision. A rewind may
  // remove that position; only then return to the valid live tail.
  useLayoutEffect(() => {
    const revision = input.history?.historyRevision
    if (!enabled || !input.visible || revision === undefined || !windowState || windowState.revision >= revision || pending.current?.explicit || hasReadingSelection()) return
    const anchor = readingAnchor.current ?? windowState.messages.at(Math.floor(windowState.messages.length / 2))?.id
    if (!anchor) return
    const sessionId = windowState.sessionId
    void request({ aroundMessageId: anchor }, (page) => {
      if (hasReadingSelection()) return
      return page.messages.some(message => message.id === anchor) ? fromPage(sessionId, page) : null
    }, true)
  }, [enabled, input.history?.historyRevision, input.visible, request, selectionEpoch, windowState])

  const detached = enabled && windowState?.sessionId === input.sessionId ? windowState : null
  const messages = useMemo(
    () => (detached ? attachLiveTail(detached, input.messages) : handoff.messages),
    [detached, input.messages, handoff.messages],
  )
  const hasNewer = detached
    ? detached.hasNewer || hasOutpacedLiveTail(detached, input.messages, input.history?.historyRevision)
    : false
  const rememberAnchor = useCallback((id: string | null) => { readingAnchor.current = id }, [])
  return { enabled, detached: detached !== null, messages, loading: loading || handoff.settling, settling: handoff.settling,
    hasOlder: detached?.hasOlder ?? live.history?.hasMore === true, hasNewer,
    around, loadEdge, returnToLatest, rememberAnchor }
}
