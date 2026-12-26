// SPDX-License-Identifier: MPL-2.0
import { LIVE_RTC_SAMPLE_MS } from '@shared/contracts/voiceRouting'

type Timing = { startMs: number; endMs: number }

export const LIVE_SPEECH_PAUSE_MS = 800

function ms(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

/** One GPT-Live connection. The provider's offsets, the receiver's monotonic
 * clock and microphone activity are separate observations. Never log content. */
export class LiveRtcTimeline {
  private readonly seen = new Set<string>()
  private sequence = 0
  private input: Timing | undefined
  private output: Timing | undefined
  private replyMs = 0
  private consumedThrough = -1
  private inputLagMs: number | undefined
  private outputLagMs: number | undefined
  private ipcMs: number | undefined
  private micIdleMs: number | undefined
  private rejected = false
  unverified = false

  // Sealing a suspect caption must not authorize a retry under a new call ID.
  get blocksDelegation() { return this.rejected || this.unverified }

  constructor(private readonly connection: number) {}

  accept(event: Record<string, unknown>) {
    const id = event.event_id
    if (typeof id !== 'string' || !id) return true
    if (this.seen.has(id)) return false
    this.seen.add(id)
    return true
  }

  startsNewOutput(event: Record<string, unknown>) {
    const start = ms(event.start_ms)
    return this.output && start !== undefined && start - this.output.endMs >= LIVE_RTC_SAMPLE_MS
  }

  startsNewInput(event: Record<string, unknown>, packet: Record<string, unknown>) {
    const start = ms(event.start_ms)
    const elapsed = ms(packet.elapsedMs)
    const idle = ms(packet.micIdleMs)
    if (!this.input || start === undefined || start < this.input.endMs) return false
    // Some connections emit only deltas. Use the provider clock, never
    // packet arrival order or the time spent waiting for IPC.
    if (start - this.input.endMs >= LIVE_RTC_SAMPLE_MS) return true
    if (packet.micSilent === true || elapsed === undefined || idle === undefined || idle >= LIVE_RTC_SAMPLE_MS) return false
    if (this.unverified) return elapsed - start < LIVE_RTC_SAMPLE_MS
    // A sustained reply inside the gap separates follow-ups. Count only
    // covered speech, excluding overlaps, pauses and short acknowledgements.
    const end = ms(event.end_ms)
    return end !== undefined && end >= start && elapsed - end < LIVE_RTC_SAMPLE_MS
      && this.replyMs > LIVE_SPEECH_PAUSE_MS && !!this.output && this.output.endMs <= start
      && typeof event.delta === 'string' && !!event.delta.trim()
  }

  observe(user: boolean, event: Record<string, unknown>, packet: Record<string, unknown>) {
    const startMs = ms(event.start_ms)
    const endMs = ms(event.end_ms)
    const elapsed = ms(packet.elapsedMs)
    const received = ms(packet.receivedAt)
    if (received !== undefined) this.ipcMs = Math.max(0, Date.now() - received)
    if (user) {
      this.replyMs = 0
      if (packet.micSilent === true) this.unverified = true
      if (typeof event.delta === 'string' && event.delta.trim()) this.rejected = false
    }
    if (startMs === undefined || endMs === undefined || startMs > endMs) return
    const lag = elapsed === undefined ? undefined : Math.max(0, elapsed - endMs)
    const previous = user ? this.input : this.output
    const span = { startMs: Math.min(previous?.startMs ?? startMs, startMs), endMs: Math.max(previous?.endMs ?? endMs, endMs) }
    if (user) {
      this.inputLagMs = lag
      this.micIdleMs = ms(packet.micIdleMs)
      // A pause by itself says nothing about transcript correctness. A first
      // fragment arriving after a whole quiet sampling period is suspect if
      // it also trails the session or maps entirely into that silence.
      if (!previous && elapsed !== undefined && this.micIdleMs !== undefined && this.micIdleMs >= LIVE_RTC_SAMPLE_MS
        && (elapsed - endMs >= LIVE_RTC_SAMPLE_MS || startMs >= elapsed - this.micIdleMs + LIVE_RTC_SAMPLE_MS)) {
        this.unverified = true
      }
      if (endMs <= this.consumedThrough) this.unverified = true
      this.input = span
    } else {
      if (this.input && typeof event.delta === 'string' && event.delta.trim()) {
        this.replyMs += Math.max(0, endMs - Math.max(startMs, this.input.endMs, previous?.endMs ?? 0))
      }
      this.outputLagMs = lag
      this.output = span
    }
  }

  caption(user: boolean) {
    return {
      itemId: `rtc-${this.connection}-${this.sequence}-${user ? 'in' : 'out'}`,
      ...(user ? this.input : this.output),
      ...(user && this.unverified && { unverified: true }),
    }
  }

  canStopScroll(event: Record<string, unknown>, packet: Record<string, unknown>) {
    const elapsed = ms(packet.elapsedMs)
    const idle = ms(packet.micIdleMs)
    const end = ms(event.end_ms)
    const start = ms(event.start_ms)
    return !this.unverified && end !== undefined && start !== undefined && start <= end && this.input?.endMs === end
      && idle !== undefined && idle < LIVE_RTC_SAMPLE_MS && elapsed !== undefined
      && Math.abs(elapsed - end) < LIVE_RTC_SAMPLE_MS
  }

  get alreadyResponding() {
    return this.input !== undefined && this.output !== undefined && this.output.startMs >= this.input.endMs
  }

  delegation(event: Record<string, unknown>, packet: Record<string, unknown>) {
    const offset = ms(event.offset_ms)
    const elapsed = ms(packet.elapsedMs)
    return {
      ...this.stats(),
      micIdleMs: ms(packet.micIdleMs),
      ...(offset !== undefined && { offsetMs: offset }),
      ...(elapsed !== undefined && offset !== undefined && { delegationLagMs: Math.max(0, elapsed - offset) }),
      beforeInput: offset !== undefined && (this.input ? offset < this.input.startMs : offset <= this.consumedThrough),
    }
  }

  stats() {
    return {
      inputLagMs: this.inputLagMs, outputLagMs: this.outputLagMs, ipcMs: this.ipcMs, inputMicIdleMs: this.micIdleMs,
      inputEndMs: this.input?.endMs, unverified: this.unverified,
    }
  }

  seal() {
    if (this.input) this.consumedThrough = Math.max(this.consumedThrough, this.input.endMs)
    this.input = this.output = undefined
    this.replyMs = 0
    if (this.unverified) this.rejected = true
    this.unverified = false
    this.sequence++
  }
}
