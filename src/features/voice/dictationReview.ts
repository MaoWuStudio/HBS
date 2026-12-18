// SPDX-License-Identifier: MPL-2.0
import type { DictationReviewRequest, DictationReviewResult } from '@shared/contracts/dictationReview'

type Input = Omit<DictationReviewRequest, 'requestId'> & { signal: AbortSignal }
type Work = { text: string; phase: Input['phase']; cancel: () => void; result: Promise<DictationReviewResult> }
const active = new Map<string, Work>()

/** One local queue per capture. Superseded revisions never start a second concurrent sample. */
export async function reviewDictation(input: Input): Promise<DictationReviewResult> {
  const { signal, ...request } = input
  const host = window.workbench
  const original = { status: 'original', text: input.text } as const
  const cancelled = { ...original, status: 'cancelled' } as const
  if (signal.aborted) return cancelled
  if (!host?.reviewDictation) return original
  const key = JSON.stringify([input.recordingId, input.sessionId, input.workspacePath])
  const last = active.get(key)
  if (last?.phase === 'final' && input.phase === 'stable') return cancelled
  if (last && last.text === input.text && last.phase === input.phase) return last.result
  last?.cancel()
  const requestId = crypto.randomUUID()
  const controller = new AbortController()
  const stop = AbortSignal.any([signal, controller.signal])
  const cancel = () => host.cancelDictationReview?.(requestId)
  const result = (async (): Promise<DictationReviewResult> => {
    if (last) await last.result
    if (stop.aborted) return cancelled
    stop.addEventListener('abort', cancel, { once: true })
    try {
      const review = await host.reviewDictation({ ...request, requestId })
      return stop.aborted ? cancelled : review
    } catch {
      return stop.aborted ? cancelled : { ...original, status: 'unavailable', reason: '整理未完成，保留原始听写。' }
    } finally {
      stop.removeEventListener('abort', cancel)
    }
  })()
  const work = { phase: input.phase, text: input.text, result, cancel: () => controller.abort() }
  active.set(key, work)
  try { return await result } finally { if (active.get(key) === work) active.delete(key) }
}
