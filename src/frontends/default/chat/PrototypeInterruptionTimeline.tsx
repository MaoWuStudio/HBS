// SPDX-License-Identifier: MPL-2.0
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useState } from 'react'
import type { HbsApprovalView, HbsClarificationsView } from '@hongbaoshu/frontend-api/experimental'
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import { anchorInterruption, observeInterruptionTimeline, useInterruptionAnchors, useInterruptionPresentation } from '@/features/chat/turn-control/interruptionPresentation'
import { captureInterruptionAnchor, type AnchoredInterruption } from '@/features/chat/turn-control/interruptionTimeline'
import type { ReplyTimelineEntry } from '@/features/chat/activity/chatReplyTimeline'
import './PrototypeInterruptions.css'

type Placement = typeof import('@/features/chat/turn-control/placeInterruptionAnchors')['placeInterruptionAnchors']
let placement: Placement | undefined
const NO_PLACEMENT = new Map<string, string[]>()

/** Only pending requests need to split the chat timeline; keep this out of normal startup. */
export function useInterruptionPlacement(timeline: readonly ReplyTimelineEntry[], requests: readonly AnchoredInterruption[]) {
  const [place, setPlace] = useState<Placement | undefined>(() => placement)
  const needed = requests.length > 0
  useEffect(() => {
    if (!needed || place) return
    let active = true
    void import('@/features/chat/turn-control/placeInterruptionAnchors').then(module => {
      placement = module.placeInterruptionAnchors
      if (active) setPlace(() => placement)
    })
    return () => { active = false }
  }, [needed, place])
  return useMemo(() => needed && place ? place(timeline, requests) : { entries: timeline, after: NO_PLACEMENT }, [needed, place, timeline, requests])
}

export interface PendingInterruption {
  id: string
  kind: 'approval' | 'clarification'
  title: string
  initiallyCollapsed: boolean
}

export function pendingInterruptionEntries(approval: HbsApprovalView | null, questions: HbsClarificationsView): PendingInterruption[] {
  return [
    ...(questions.pending ?? (questions.current ? [questions.current] : [])).map((request, index) => ({
      id: request.id, kind: 'clarification' as const, title: request.questions[0]?.title || request.questions[0]?.prompt || '', initiallyCollapsed: index > 0,
    })),
    ...(approval ? [{ id: approval.id, kind: 'approval' as const, title: approval.title, initiallyCollapsed: false }] : []),
  ]
}

export function useInterruptionTimeline(sessionId: string | null, messages: readonly ChatMessage[], requests: readonly PendingInterruption[], enabled: boolean): AnchoredInterruption[] {
  const readAnchor = useInterruptionAnchors()
  useLayoutEffect(() => {
    if (sessionId && enabled) return observeInterruptionTimeline(sessionId)
  }, [sessionId, enabled])
  useLayoutEffect(() => {
    if (!enabled) return
    for (const request of requests) if (!readAnchor(request.id)) anchorInterruption(request.id, captureInterruptionAnchor(messages), request.initiallyCollapsed)
  }, [enabled, readAnchor, requests, messages])
  return useMemo(() => enabled ? requests.flatMap(request => {
    const anchor = readAnchor(request.id)
    return anchor ? [{ id: request.id, anchor }] : []
  }) : [], [enabled, readAnchor, requests])
}

export function focusInterruptionCapsule(id: string) {
  const capsule = [...document.querySelectorAll<HTMLButtonElement>('[data-hbs-interruption-capsule]')]
    .find(element => element.dataset.hbsInterruptionCapsule === id)
  capsule?.focus({ preventScroll: true })
}

const CapsuleContent = lazy(() => import('./PrototypeInterruptionCapsule').then(module => ({ default: module.PrototypeInterruptionCapsuleContent })))

export function PrototypeInterruptionCapsule(props: { request: PendingInterruption; peers?: readonly string[]; standalone?: boolean }) {
  const presentation = useInterruptionPresentation(props.request.id, props.request.initiallyCollapsed)
  if (!presentation.draft.collapsed) return null
  return <Suspense fallback={<button type="button" className="prototype-interruption-capsule" data-kind={props.request.kind} data-hbs-interruption-capsule={props.request.id} aria-expanded={false}
    ref={element => {
      if (!element) return
      return () => {
        if (document.activeElement === element) queueMicrotask(() => {
          if (document.activeElement === document.body) focusInterruptionCapsule(props.request.id)
        })
      }
    }} onClick={() => presentation.expand(props.peers ?? [])}>{props.request.title}</button>}><CapsuleContent {...props} /></Suspense>
}
