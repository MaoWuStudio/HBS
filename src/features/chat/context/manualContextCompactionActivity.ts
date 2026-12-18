// SPDX-License-Identifier: MPL-2.0
import { useSyncExternalStore } from 'react'

export interface ManualContextCompactionActivity {
  operationId: number
  sessionId: string
  startedAt: number
}

export interface ManualContextCompactionActivitySnapshot {
  bySession: Readonly<Record<string, ManualContextCompactionActivity>>
  autoBySession: Readonly<Record<string, boolean>>
}

const listeners = new Set<() => void>()
let nextOperationId = 1
let snapshot: ManualContextCompactionActivitySnapshot = Object.freeze({
  bySession: Object.freeze({}),
  autoBySession: Object.freeze({}),
})

function publish(
  bySession: Record<string, ManualContextCompactionActivity>,
  autoBySession: Record<string, boolean> = { ...snapshot.autoBySession },
) {
  snapshot = Object.freeze({
    bySession: Object.freeze(bySession),
    autoBySession: Object.freeze(autoBySession),
  })
  listeners.forEach((listener) => listener())
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

const subscribeWhileInactive = () => () => undefined

export function beginManualContextCompactionActivity(
  sessionId: string,
  startedAt = Date.now(),
): ManualContextCompactionActivity {
  const existing = snapshot.bySession[sessionId]
  if (existing) {
    // The returned object is intentionally not the activity stored in the snapshot.
    // Object identity acts as the ownership token, so a rejected concurrent caller's
    // finally block cannot finish the operation that was already running.
    return Object.freeze({ ...existing })
  }
  const activity = Object.freeze({
    operationId: nextOperationId,
    sessionId,
    startedAt,
  })
  nextOperationId += 1
  publish({
    ...snapshot.bySession,
    [sessionId]: activity,
  })
  return activity
}

export function finishManualContextCompactionActivity(
  activity: ManualContextCompactionActivity,
): void {
  if (snapshot.bySession[activity.sessionId] !== activity) {
    return
  }
  const next = { ...snapshot.bySession }
  delete next[activity.sessionId]
  publish(next)
}

export function getManualContextCompactionActivitySnapshot(): ManualContextCompactionActivitySnapshot {
  return snapshot
}

export function useManualContextCompactionActivities(active = true): ManualContextCompactionActivitySnapshot {
  return useSyncExternalStore(
    active ? subscribe : subscribeWhileInactive,
    getManualContextCompactionActivitySnapshot,
    getManualContextCompactionActivitySnapshot,
  )
}

/** Non-hook read for command handlers that must reject a second run before it reaches Host. */
export function readManualContextCompactionActivity(
  sessionId: string | null | undefined,
): ManualContextCompactionActivity | undefined {
  return sessionId ? snapshot.bySession[sessionId] : undefined
}

export function useManualContextCompactionActivity(
  sessionId: string | null | undefined,
): ManualContextCompactionActivity | undefined {
  const activities = useManualContextCompactionActivities()
  return sessionId ? activities.bySession[sessionId] : undefined
}

export function setAutoContextCompactionActivity(
  sessionId: string | null | undefined,
  active: boolean,
): void {
  const normalized = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!normalized) return
  const current = Boolean(snapshot.autoBySession[normalized])
  if (current === active) return
  const nextAuto = { ...snapshot.autoBySession }
  if (active) {
    nextAuto[normalized] = true
  } else {
    delete nextAuto[normalized]
  }
  publish({ ...snapshot.bySession }, nextAuto)
}

export function readAutoContextCompactionActivity(
  sessionId: string | null | undefined,
): boolean {
  return sessionId ? Boolean(snapshot.autoBySession[sessionId]) : false
}

export function useAutoContextCompactionActivity(
  sessionId: string | null | undefined,
): boolean {
  const activities = useManualContextCompactionActivities(Boolean(sessionId))
  return sessionId ? Boolean(activities.autoBySession[sessionId]) : false
}

export const __manualContextCompactionActivityTestHooks = {
  reset() {
    nextOperationId = 1
    publish({}, {})
  },
}
