// SPDX-License-Identifier: MPL-2.0
import { useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import type { InstructionPredictionMode } from '@shared/agents/instructionPrediction'
import type { SuggestionPosition } from './composerSuggestion'
import { onPredictionHistoryInvalidated, type PredictionBinding } from './predictionHistoryActions'

interface ActiveComposerPrediction extends SuggestionPosition {
  readonly requestId: string
  readonly mode: InstructionPredictionMode
  readonly candidates: readonly string[]
  readonly index: number
  readonly history?: PredictionBinding
  readonly receipt?: string
  readonly diagnostics?: string[]
  readonly inserted?: string
  readonly consumedPrefix?: string
  readonly suggestedText?: string
  readonly continuation?: boolean
}

interface PendingFeedback {
  readonly requestId: string
  readonly kind: 'accepted' | 'dismissed'
  readonly suggestedText: string
  readonly anchorId?: string
  readonly candidateId?: string
  readonly insertionStart?: number
  readonly insertedText?: string
  readonly partial?: boolean
  readonly acceptedDraft?: string
}

/** Per mounted composer and per session. A late response writes only to its original slot.
 * Nothing from this store is serialized, including the draft used to compare a completion. */
class PredictionSession {
  context?: string
  foreground = false
  restored = false
  restoration = 0
  unshown?: string
  feedback: PendingFeedback | null = null
  private snapshot: { active: ActiveComposerPrediction | null; requestId: string | null } = { active: null, requestId: null }
  private readonly listeners = new Set<() => void>()

  constructor(readonly sessionId: string | null) {}
  read = () => this.snapshot
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  publish = (active: ActiveComposerPrediction | null, requestId: string | null = null) => {
    if (active === this.snapshot.active && requestId === this.snapshot.requestId) return
    this.snapshot = { active, requestId }
    for (const listener of this.listeners) listener()
  }
  cancel = () => {
    this.restoration++
    const id = this.snapshot.requestId
    if (id) {
      this.publish(null)
      void window.workbench?.cancelInstructionPrediction?.(id)?.catch(() => {})
    }
  }
  invalidate() {
    this.cancel()
    this.publish(null)
    this.unshown = undefined
    this.feedback = null
    this.restored = true
  }
}

export function useComposerPredictionSession(sessionId: string | null, scope: string, context: string | null, policy: string) {
  const sessions = useMemo(() => new Map<string, PredictionSession>(), [])
  const key = JSON.stringify([scope, sessionId])
  const slot = useMemo(() => sessions.get(key) ?? new PredictionSession(sessionId), [sessions, key, sessionId])
  const snapshot = useSyncExternalStore(slot.subscribe, slot.read)
  useLayoutEffect(() => {
    sessions.set(key, slot)
    return () => {
      slot.foreground = false
      slot.restoration++
      if (!slot.read().active && !slot.read().requestId && !slot.feedback) sessions.delete(key)
    }
  }, [sessions, slot, key, policy])
  useLayoutEffect(() => {
    if (context && slot.context && slot.context !== context) slot.invalidate()
    if (context) slot.context = context
    slot.foreground = Boolean(context)
  }, [slot, context, policy])
  useLayoutEffect(() => {
    const forget = (id: string) => {
      for (const entry of sessions.values()) if (entry.sessionId === id) entry.invalidate()
    }
    const remove = onPredictionHistoryInvalidated(forget)
    const unsubscribe = window.workbench?.onComposerDraftDeleted?.(({ sessionIds }) => sessionIds.forEach(forget))
    return () => {
      remove()
      unsubscribe?.()
      for (const entry of sessions.values()) entry.invalidate()
      sessions.clear()
    }
  }, [sessions, policy])
  return { slot, ...snapshot, sessions }
}
