// SPDX-License-Identifier: MPL-2.0
import { useCallback, useSyncExternalStore } from 'react'

export interface PendingRetryEntry {
  readonly sessionId: string
  readonly targetMessageId: string
  readonly startedAt: number
  readonly phase: 'requesting' | 'admitted'
}

const entries = new Map<string, PendingRetryEntry>()
const listeners = new Set<() => void>()

function emit(): void {
  for (const listener of listeners) listener()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export function beginPendingRetry(
  sessionId: string,
  targetMessageId: string,
  startedAt = Date.now(),
): void {
  const normalizedSession = sessionId.trim()
  const normalizedTarget = targetMessageId.trim()
  if (!normalizedSession || !normalizedTarget) return
  const existing = entries.get(normalizedSession)
  if (existing && existing.targetMessageId === normalizedTarget && existing.phase === 'requesting') {
    return
  }
  entries.set(normalizedSession, {
    sessionId: normalizedSession,
    targetMessageId: normalizedTarget,
    startedAt: existing?.targetMessageId === normalizedTarget ? existing.startedAt : startedAt,
    phase: 'requesting',
  })
  emit()
}

export function admitPendingRetry(sessionId: string, targetMessageId: string): void {
  const current = entries.get(sessionId)
  if (!current || current.targetMessageId !== targetMessageId || current.phase === 'admitted') return
  entries.set(sessionId, { ...current, phase: 'admitted' })
  emit()
}

export function clearPendingRetry(sessionId: string, targetMessageId?: string): void {
  const current = entries.get(sessionId)
  if (!current) return
  if (targetMessageId !== undefined && current.targetMessageId !== targetMessageId) return
  entries.delete(sessionId)
  emit()
}

export function resetAllPendingRetries(): void {
  if (entries.size === 0) return
  entries.clear()
  emit()
}

export function readPendingRetry(sessionId: string | null): PendingRetryEntry | null {
  if (!sessionId) return null
  return entries.get(sessionId) ?? null
}

export function usePendingRetry(sessionId: string | null): PendingRetryEntry | null {
  const getSnapshot = useCallback(() => readPendingRetry(sessionId), [sessionId])
  return useSyncExternalStore(subscribe, getSnapshot, () => null)
}
