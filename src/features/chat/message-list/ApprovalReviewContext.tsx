// SPDX-License-Identifier: MPL-2.0
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'
import type { ChatMessage, ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { projectHbsApprovalReviewEvent, type HbsApprovalReviewDisplay, type HbsApprovalReviewEvent } from '@shared/permissions/approvalReview'
import { readToolCallApprovalReview } from '@shared/runtime/readback/toolCallDisplay'
import { providerToolCallIdentityKey } from '@shared/providers/providerToolCallReference'

const key = (event: HbsApprovalReviewEvent) => providerToolCallIdentityKey(event.providerToolCallRef.toolCallId, event.providerToolCallRef)
const storedReview = (call: ToolCall) => readToolCallApprovalReview(call.displayJson)
const Context = createContext<(call: ToolCall) => HbsApprovalReviewDisplay | undefined>(storedReview)
const SessionReviews = createContext<{ calls: readonly ToolCall[]; lookup: (call: ToolCall) => HbsApprovalReviewDisplay | undefined; events: ReadonlyMap<string, HbsApprovalReviewEvent>; complete: boolean } | undefined>(undefined)

export function readMessageApprovalReviews(message: ChatMessage): HbsApprovalReviewEvent[] {
  const value = message.meta?.hbsApprovalReviews
  return Array.isArray(value) ? value.flatMap(item => { const event = projectHbsApprovalReviewEvent(item); return event ? [event] : [] }) : []
}

export function ApprovalReviewProvider({ sessionId, messages, live, children }: { sessionId: string | null; messages: readonly ChatMessage[]; live: boolean; children: ReactNode }) {
  const [snapshot, setSnapshot] = useState<{ sessionId: string | null; events: ReadonlyMap<string, HbsApprovalReviewEvent> }>({ sessionId: null, events: new Map() })
  const [loadedSession, setLoadedSession] = useState<string | null>(null)
  useEffect(() => {
    if (!sessionId) return
    let active = true
    const accept = (events: readonly HbsApprovalReviewEvent[]) => {
      if (!active) return
      setSnapshot(previous => {
        const next = new Map(previous.sessionId === sessionId ? previous.events : [])
        for (const value of events) {
          const event = projectHbsApprovalReviewEvent(value)
          if (event?.sessionId === sessionId && (next.get(key(event))?.revision ?? -1) <= event.revision) next.set(key(event), event)
        }
        return { sessionId, events: next }
      })
    }
    const unsubscribe = live ? window.workbench?.onApprovalReviewChanged?.(event => accept([event])) : undefined
    void window.workbench?.getApprovalReviews?.(sessionId).then(events => { accept(events); if (active) setLoadedSession(sessionId) }).catch(() => {})
    return () => { active = false; unsubscribe?.() }
  }, [sessionId, live])
  // Only the two inputs consumed by the review lookup can invalidate its subscribers.
  const selectReviewInputs = useMemo(() => {
    let previous: readonly ChatMessage[] = []
    return (rows: readonly ChatMessage[]) => {
      const relevant = rows.filter(row => row.toolCalls?.length || Array.isArray(row.meta?.hbsApprovalReviews))
      if (relevant.length !== previous.length || relevant.some((row, index) =>
        row.toolCalls !== previous[index]?.toolCalls || row.meta?.hbsApprovalReviews !== previous[index]?.meta?.hbsApprovalReviews)) previous = relevant
      return previous
    }
  }, [sessionId])
  const reviewRows = selectReviewInputs(messages)
  const lookup = useMemo(() => {
    const calls = reviewRows.flatMap(row => row.toolCalls ?? [])
    const events = new Map<string, HbsApprovalReviewEvent>()
    for (const message of reviewRows) for (const event of readMessageApprovalReviews(message)) if (event.sessionId === sessionId) events.set(key(event), event)
    if (snapshot.sessionId === sessionId) for (const [id, event] of snapshot.events) if ((events.get(id)?.revision ?? -1) < event.revision) events.set(id, event)
    if (!events.size) return { read: storedReview, events, calls }
    // Historical Core records can predate public tool references. Only unambiguous calls may use the terminal sidecar.
    const counts = new Map<string, number>()
    for (const call of calls) counts.set(call.id, (counts.get(call.id) ?? 0) + 1)
    const read = (call: ToolCall): HbsApprovalReviewDisplay | undefined => {
      const stored = readToolCallApprovalReview(call.displayJson)
      if (stored) return stored
      if (call.providerToolCallRef) return events.get(providerToolCallIdentityKey(call.id, call.providerToolCallRef))?.review
      const matching = [...events.values()].filter(event => event.providerToolCallRef.toolCallId === call.id)
      return counts.get(call.id) === 1 && matching.length === 1 ? matching[0].review : undefined
    }
    return { read, events, calls }
  }, [reviewRows, sessionId, snapshot])
  const complete = loadedSession === sessionId && sessionId !== null
  const sessionReviews = useMemo(() => ({ calls: lookup.calls, lookup: lookup.read, events: lookup.events, complete }), [complete, lookup])
  return <Context.Provider value={lookup.read}><SessionReviews.Provider value={sessionReviews}>{children}</SessionReviews.Provider></Context.Provider>
}

export function useApprovalReviewLookup() { return useContext(Context) }
export function useSessionApprovalReviews() { return useContext(SessionReviews) }
