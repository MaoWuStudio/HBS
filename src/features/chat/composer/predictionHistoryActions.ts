// SPDX-License-Identifier: MPL-2.0
import type { PredictionEvent, PredictionBatch } from '@shared/agents/predictionHistory'
import type { InstructionPredictionResult } from '@shared/agents/instructionPrediction'

export type PredictionBinding = NonNullable<Extract<InstructionPredictionResult, { status: 'ok' }>['history']>

export function observeCandidate(sessionId: string | null | undefined, anchorId: string | undefined,
  id: string | undefined, event: PredictionEvent) {
  if (!sessionId || !anchorId || !id) return
  void window.workbench?.predictionHistory?.({
    sessionId, messageId: anchorId, change: { action: 'observe', id, event },
  }).catch(() => {})
}

export function restoredCandidate(batch: PredictionBatch) {
  return {
    requestId: batch.requestId, baseDraft: '', start: 0, end: 0, mode: batch.mode,
    candidates: batch.candidates.map(row => row.text),
    diagnostics: ['本机恢复 · 未重新请求模型', batch.model, new Date(batch.createdAt).toLocaleString()],
    history: { anchorId: batch.anchorId, candidateIds: batch.candidates.map(row => row.id), model: batch.model },
    index: Math.max(0, batch.candidates.findIndex(row => row.event === 'switched')),
  }
}

export type HistoryTarget = {
  messageId: string
  branch?: (id: string, text: string) => Promise<void>
}

const receivers = new Map<string, (target: HistoryTarget | null) => void>()
const invalidations = new Set<(sessionId: string) => void>()

export function onPredictionHistoryInvalidated(listener: (sessionId: string) => void) {
  invalidations.add(listener)
  return () => { invalidations.delete(listener) }
}

export function invalidatePredictionPreviews(sessionId: string) {
  for (const listener of invalidations) listener(sessionId)
}

// Keep no copy of an unsent draft. Only a mounted composer can supply the
// current value, and only for its own session and surface.
const draftReaders = new Map<string, () => string>()
export function bindPredictionDraft(id: string, scope: string, read: () => string) {
  const key = JSON.stringify([scope, id])
  draftReaders.set(key, read)
  return () => { if (draftReaders.get(key) === read) draftReaders.delete(key) }
}
export function readPredictionDraft(id: string, side: boolean) {
  return draftReaders.get(JSON.stringify([side ? 'side' : 'main', id]))?.() ?? ''
}

export function receivePredictionHistory(sessionId: string, scope: string, receive: (target: HistoryTarget | null) => void) {
  const key = JSON.stringify([scope, sessionId])
  receivers.set(key, receive)
  return () => { if (receivers.get(key) === receive) receivers.delete(key) }
}

export function invalidatePredictionHistory(sessionId: string) {
  invalidatePredictionPreviews(sessionId)
  for (const scope of ['main', 'side']) receivers.get(JSON.stringify([scope, sessionId]))?.(null)
}

export function openPredictionHistory(sessionId: string, scope: string, target: HistoryTarget) {
  const receiver = receivers.get(JSON.stringify([scope, sessionId]))
  if (!receiver) return false
  receiver(target)
  return true
}
