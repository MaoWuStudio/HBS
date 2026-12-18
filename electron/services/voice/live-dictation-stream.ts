// SPDX-License-Identifier: MPL-2.0
import { joinDictationSegments, type DictationFinishResult, type LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { beginAsrAttempt } from './dictation-usage'

type Snapshot = Extract<LiveVoiceEventDto, { type: 'transcript' }> & { itemId: string; revision: number; order: number }

function durationMs(value: unknown) {
  if (typeof value !== 'string' || !/^\d+(?:\.\d+)?s$/u.test(value)) return undefined
  const ms = Number(value.slice(0, -1)) * 1000
  return Number.isFinite(ms) ? Math.round(ms) : undefined
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  return undefined
}

/** One mic capture and one wire. No retries, chat actions or persistent transcript. */
export class LiveDictationStream {
  private readonly snapshots = new Map<string, Snapshot>()
  private readonly previous = new Map<string, string | null>()
  private readonly eventIds = new Set<string>()
  private readonly revisions = new Set<string>()
  private readonly googleOffsets = new Map<number, string>()
  private googleIndex = 0
  private googlePrefix = ''
  private tail: string | undefined
  private closeAttempt?: (status: string) => void
  private finishing = false
  private done = false
  private resolve!: (result: DictationFinishResult) => void
  private readonly result = new Promise<DictationFinishResult>(resolve => { this.resolve = resolve })

  constructor(private readonly input: {
    callId: string
    sessionId?: string | undefined
    model: string
    provider: string
    emit: (event: LiveVoiceEventDto) => void
  }) {}

  get accepting() { return !this.finishing && !this.done }

  send(write: (first: boolean) => void) {
    if (!this.accepting) return
    const first = !this.closeAttempt
    try {
      if (first) {
        const { sessionId, provider, model } = this.input
        this.closeAttempt = beginAsrAttempt('stream', { provider, model, sessionId: sessionId ?? null })
      }
      write(first)
    } catch (error) {
      this.fail(error instanceof Error && error.message === 'usage_budget' ? 'usage_budget' : 'send_failed')
    }
  }

  finish(commit: () => void) {
    if (this.accepting) {
      this.finishing = true
      if (!this.closeAttempt) this.fail('no_audio')
      else {
        try { commit() } catch { this.fail('commit_failed') }
      }
    }
    return this.result
  }

  fail(reason: string) {
    this.settle(reason === 'cancelled' ? 'cancelled' : 'unknown', reason)
  }

  private settle(status: DictationFinishResult['status'], reason?: string) {
    if (this.done) return
    this.done = true
    const text = joinDictationSegments([...this.snapshots.values()])
    this.closeAttempt?.(status)
    this.resolve({
      status, text, ...(reason ? { reason } : {}),
      ...(this.revisions.size ? { revisions: [...this.revisions] } : {}),
    })
  }

  private update(itemId: string, text: string, final: boolean, source: 'local' | 'provider', startMs?: number, endMs?: number) {
    const last = this.snapshots.get(itemId)
    const previousItemId = this.previous.get(itemId)
    if (last?.final && !final) return
    if (last && last.text === text && last.final === final && last.previousItemId === previousItemId) return
    if (last?.text.trim() && !text.startsWith(last.text)) this.revisions.add(last.text)
    const snapshot: Snapshot = {
      type: 'transcript', callId: this.input.callId, role: 'user',
      itemId, itemSource: source, previousItemId, order: last?.order ?? this.snapshots.size,
      revision: (last?.revision ?? 0) + 1, text, final, startMs, endMs,
    }
    this.snapshots.set(itemId, snapshot)
    this.input.emit(snapshot)
  }

  /** A completed transcript can race its commit receipt. Only the terminal commit chain is evidence. */
  openAI(event: Record<string, unknown>) {
    if (this.done) return
    const type = event.type
    const commit = type === 'input_audio_buffer.committed'
    if (!commit && type !== 'conversation.item.input_audio_transcription.delta'
      && type !== 'conversation.item.input_audio_transcription.completed'
      && type !== 'conversation.item.input_audio_transcription.failed') return
    if (typeof event.event_id === 'string' && event.event_id) {
      if (this.eventIds.has(event.event_id)) return
      this.eventIds.add(event.event_id)
    }
    const id = event.item_id
    if (typeof id !== 'string' || !id.trim()) return this.fail('missing_item')
    const last = this.snapshots.get(id)
    if (commit) {
      const prev = typeof event.previous_item_id === 'string' ? event.previous_item_id : null
      if (this.previous.has(id)) {
        if (this.previous.get(id) !== prev) this.fail('conflicting_commit')
        return
      }
      this.previous.set(id, prev)
      if (this.finishing && !Array.from(this.previous.values()).includes(id)) this.tail = id
      if (last) this.update(id, last.text, last.final, 'provider')
    } else if (type === 'conversation.item.input_audio_transcription.delta') {
      if (typeof event.delta === 'string') this.update(id, (last?.text ?? '') + event.delta, false, 'provider')
      return
    } else if (type === 'conversation.item.input_audio_transcription.completed') {
      if (typeof event.transcript !== 'string' || !event.transcript.trim()) return this.fail('empty_final')
      this.update(id, event.transcript, true, 'provider')
    } else {
      return this.fail('transcription_failed')
    }
    if (!this.tail) return
    let cursor: string | null = this.tail
    const seen = new Set<string>()
    while (cursor) {
      if (seen.has(cursor)) return this.fail('invalid_order')
      if (!this.previous.has(cursor) || !this.snapshots.get(cursor)?.final) return
      seen.add(cursor)
      cursor = this.previous.get(cursor) ?? null
    }
    if (seen.size === this.previous.size && seen.size === this.snapshots.size) this.settle('complete')
  }

  /** One explicitly bounded utterance. The assistant's turnComplete is unrelated to input transcription. */
  google(content: Record<string, unknown>, dedicated: boolean) {
    if (this.done) return
    const preview = record(content.interimInputTranscription ?? content.interim_input_transcription)
    const input = record(content.inputTranscription ?? content.input_transcription)
    const localId = 'utterance-' + this.googleIndex
    if (typeof preview?.text === 'string') this.update(localId, this.googlePrefix + preview.text, false, 'local')
    if (!input) return
    const startMs = durationMs(input.startOffset ?? input.start_offset)
    const endMs = durationMs(input.endOffset ?? input.end_offset)
    const id = startMs === undefined ? localId : this.googleOffsets.get(startMs) ?? localId
    const text = typeof input.text === 'string' ? input.text : ''
    if (!dedicated) this.googlePrefix += text
    const final = input.finished === true || (dedicated && input.finished !== false)
    const transcript = dedicated ? text : this.googlePrefix
    if (final && !transcript.trim()) return this.fail('empty_final')
    if (!transcript) return
    if (startMs !== undefined) this.googleOffsets.set(startMs, id)
    this.update(id, transcript, final, 'local', startMs, endMs)
    if (!final || id !== localId) return
    this.googlePrefix = ''
    this.googleIndex++
    if (this.finishing) this.settle('complete')
  }
}
