// SPDX-License-Identifier: MPL-2.0
import type { LiveVoiceTaskResult } from '@shared/contracts/voiceRouting'
import type { LiveVoiceDelegateResult, LiveVoiceSessionUpdate, PersistLiveVoiceTurnFn } from './live-voice-session-service'

/** One per call, across transports. Provider tool IDs are scoped to their wire.
 * Only the host request ID can correlate admission, steering and final delivery. */
export class LiveDelegationReceipts {
  private readonly settled = new Set<string>()
  private readonly linked = new Set<string>()
  private readonly early = new Map<string, () => void>()
  private readonly results = new Map<string, LiveVoiceTaskResult>()
  private admitting = 0
  private followup: string | undefined
  private atSpeech: string | undefined

  get pending() { return this.followup }
  get target() { return this.atSpeech ?? this.followup }

  /** Put newly completed work on a real transcript turn. Never synthesize an
   * assistant utterance, repeat a hidden reference, or persist an unrelated chat. */
  withResults(callId: string, persist: PersistLiveVoiceTurnFn): PersistLiveVoiceTurnFn {
    return async input => {
      const turn = input.liveVoiceCallTurn
      if (turn?.callId !== callId || !this.results.size) return persist(input)
      const taskResults = [...this.results.values()]
      const saved = await persist({ ...input, liveVoiceCallTurn: { ...turn, taskResults } })
      if (saved) {
        for (const item of taskResults) {
          if (this.results.get(item.requestId) === item) this.results.delete(item.requestId)
        }
      }
      return saved
    }
  }

  speechBoundary() { this.atSpeech = this.followup }

  accepted(receipt: LiveVoiceDelegateResult) {
    const { delivery, requestId } = receipt
    if (receipt.ok && requestId && !this.settled.has(requestId)
      && (delivery === 'started' || delivery === 'steered' || delivery === 'queued')) {
      this.followup = requestId
    }
  }

  withdrawn(pending: string | undefined) {
    if (this.followup === pending) this.followup = undefined
  }

  finished(id: unknown) {
    return typeof id === 'string' && this.settled.has(id)
  }

  reportsWork(receipt: Record<string, unknown>) {
    return receipt.ok === true && !receipt.desktopHandoff && !this.finished(receipt.requestId)
      && receipt.delivery !== 'queued' && receipt.delivery !== 'already_in_progress' && receipt.delivery !== 'hangup_requested'
  }

  /** Client delegates receive the actual result on their wire ID. A fast host
   * can finish before it tells us which ID owns it. Hold only such unbound
   * results until the adapter installs the association, never a known job. */
  beginClient() {
    this.admitting++
    return (requestId?: unknown) => {
      this.admitting--
      if (typeof requestId === 'string' && requestId) {
        if (!this.finished(requestId)) this.linked.add(requestId)
        const deliver = this.early.get(requestId)
        this.early.delete(requestId)
        deliver?.()
      }
      if (!this.admitting) {
        const rest = [...this.early.values()]
        this.early.clear()
        for (const deliver of rest) deliver()
      }
    }
  }

  forward(update: LiveVoiceSessionUpdate, deliver: () => void) {
    const id = update.answeredRequestId ?? update.requestId
    if (id && update.kind !== 'chat' && update.background === undefined && this.finished(id)) {
      const alreadyBound = this.linked.delete(id)
      if (!alreadyBound && this.admitting) {
        this.early.set(id, deliver)
        return
      }
    }
    deliver()
  }

  /** Called after the host has verified both the update and its evidence belong to this call. */
  observe(update: LiveVoiceSessionUpdate) {
    if (update.background !== undefined || update.kind === 'chat') return true
    const { requestId, answeredRequestId } = update
    if (requestId && this.settled.has(requestId)) return false
    const id = answeredRequestId ?? requestId
    if (id && update.callId && update.triggerVoiceResponse && update.summary.trim()
      && (update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled')
      && (update.kind === 'completed' || update.kind === 'failed' || update.kind === 'cancelled' || update.kind === 'incomplete')) {
      this.results.set(id, { requestId: id, status: update.status, summary: update.summary.trim() })
    }
    if (answeredRequestId) {
      if (update.kind === 'progress' && this.settled.has(answeredRequestId)) return false
      this.withdrawn(answeredRequestId)
      // A steering input may have been answered while the parent keeps running.
      if (answeredRequestId !== requestId) this.settled.add(answeredRequestId)
    }
    if (requestId && (update.kind === 'completed' || update.kind === 'failed' || update.kind === 'cancelled'
      || update.kind === 'waiting' || update.kind === 'incomplete' && update.status === 'failed')) {
      this.settled.add(requestId)
      this.withdrawn(requestId)
    }
    return true
  }
}
