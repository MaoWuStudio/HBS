// SPDX-License-Identifier: MPL-2.0
import { useCallback, useSyncExternalStore } from 'react'
import type { InterruptionAnchor } from './interruptionTimeline'

interface Presentation {
  readonly index: number
  readonly collapsed: boolean
  readonly answers: Record<string, { optionIds: string[]; otherText: string }>
  readonly approvalSelection?: readonly string[]
  readonly anchor?: InterruptionAnchor
  readonly focusOnOpen?: boolean
}
const drafts = new Map<string, Presentation>()
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
let revision = 0
const publish = () => { revision++; for (const listener of listeners) listener() }
const readRevision = () => revision
const timelineViews = new Map<string, number>()
const EMPTY: Presentation = { index: 0, collapsed: false, answers: {} }
const COLLAPSED: Presentation = { ...EMPTY, collapsed: true }

function read(id: string, initiallyCollapsed = false) {
  return drafts.get(id) ?? (initiallyCollapsed ? COLLAPSED : EMPTY)
}

export function forgetInterruptionPresentation(id: string) {
  if (drafts.delete(id)) publish()
}

export function observeInterruptionTimeline(sessionId: string) {
  timelineViews.set(sessionId, (timelineViews.get(sessionId) ?? 0) + 1)
  publish()
  return () => {
    const remaining = (timelineViews.get(sessionId) ?? 1) - 1
    if (remaining) timelineViews.set(sessionId, remaining)
    else timelineViews.delete(sessionId)
    publish()
  }
}

export function useInterruptionTimelineAvailable(sessionId: string | null) {
  useSyncExternalStore(subscribe, readRevision, readRevision)
  return Boolean(sessionId && timelineViews.has(sessionId))
}

/** Freeze the arrival position before later model output can move the pending entry. */
export function anchorInterruption(id: string, anchor: InterruptionAnchor, initiallyCollapsed: boolean) {
  const current = read(id, initiallyCollapsed)
  if (current.anchor) return
  drafts.set(id, { ...current, anchor })
  publish()
}

export function useInterruptionAnchors() {
  const version = useSyncExternalStore(subscribe, readRevision, readRevision)
  return useCallback((id: string) => drafts.get(id)?.anchor, [version])
}

/** Request identity already includes the session; switching views never submits or discards an answer. */
export function useInterruptionPresentation(id: string | null, initiallyCollapsed = false) {
  const snapshot = () => id ? read(id, initiallyCollapsed) : EMPTY
  const draft = useSyncExternalStore(subscribe, snapshot, snapshot)
  const update = useCallback((value: Partial<Presentation>) => {
    if (!id) return
    drafts.set(id, { ...read(id, initiallyCollapsed), ...value }); publish()
  }, [id, initiallyCollapsed])
  const clear = () => { if (id) forgetInterruptionPresentation(id) }
  const expand = (peers: readonly string[]) => {
    if (!id) return
    for (const peer of peers) if (peer !== id) drafts.set(peer, { ...read(peer), collapsed: true, focusOnOpen: false })
    drafts.set(id, { ...read(id, initiallyCollapsed), collapsed: false, focusOnOpen: true })
    publish()
  }
  return { draft, update, clear, expand }
}
