// SPDX-License-Identifier: MPL-2.0
import { diagnosticKey } from '../harness/runtime-events/diagnostic-events'
import { recordDiagnostic } from '../harness/runtime-events/diagnostic-journal'

export interface WrittenVideoFrame {
  wire: 'jpeg' | 'duplex' | 'map'
  maxFps: number
  reused?: boolean
  changes?: boolean
}

const validCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const positive = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : undefined

/** Call-scoped transport evidence. Never stores pixels, packet strings, SSRCs or window metadata.
 * WebSocket sends are local writes, RTC counts are browser observations. Neither is a provider ACK. */
export class LiveVideoDiagnostics {
  private readonly call: string
  private readonly session?: string
  private wire?: WrittenVideoFrame['wire'] | 'rtc'
  private attempts = 0
  private sent = 0
  private reused = 0
  private changes = 0
  private first?: number
  private last?: number
  private observedAt?: number
  private elapsed = 0
  private counted = 0
  private interval?: { at: number; frames: number; reused: number }
  private rtcSender?: { series: number; frames: number }
  private cap?: number
  private limit?: number
  private target?: number
  private ended = false

  constructor(callId: string, sessionId: string | undefined) {
    this.call = diagnosticKey(callId)
    if (sessionId) this.session = diagnosticKey(sessionId)
  }

  configure(limit: number | undefined) { this.cap = positive(limit) }

  /** The renderer can submit several candidates before a single PCM unit consumes one. */
  offer() { this.attempts++ }

  written(frame: WrittenVideoFrame) {
    if (this.ended) return
    if (frame.reused) this.reused++
    if (frame.changes) this.changes++
    this.measure(frame.wire, 1, frame.maxFps)
  }

  rtc(stats: unknown) {
    if (this.ended || !stats || typeof stats !== 'object' || !('framesSent' in stats) || !validCount(stats.framesSent)) return
    const series = 'senderSequence' in stats && validCount(stats.senderSequence) ? stats.senderSequence : 0
    const previous = this.rtcSender
    // Sequence-aware senders change series when the counter restarts. A
    // lower value within one such series is an out-of-order sample.
    if (previous && (series < previous.series
      || (series > 0 && series === previous.series && stats.framesSent < previous.frames))) return
    const same = previous && previous.series === series && previous.frames <= stats.framesSent
    const delta = stats.framesSent - (same ? previous.frames : 0)
    if (!Number.isSafeInteger(this.sent + delta)) return
    this.rtcSender = { series, frames: stats.framesSent }
    this.measure('rtc', delta, 'limitFps' in stats ? positive(stats.limitFps) : undefined,
      'targetFps' in stats ? positive(stats.targetFps) : undefined, !same)
  }

  private measure(wire: LiveVideoDiagnostics['wire'], delta: number, limit?: number, target?: number, reset = false) {
    const at = Date.now()
    if (delta > 0) {
      this.first ??= at
      this.last = at
      this.sent += delta
    }
    const baseline = reset || wire !== this.wire
    // Exclude unmatched first samples, sender replacements and time spent
    // waiting for hangup after the final observed send/statistics report.
    if (!baseline && this.observedAt !== undefined) {
      this.elapsed += Math.max(0, at - this.observedAt)
      this.counted += delta
    }
    this.observedAt = at
    this.wire = wire
    this.limit = limit
    this.target = target
    // The first RTC report can include several frames from before the sample.
    if (baseline) this.interval = undefined
    if (!this.interval || at - this.interval.at >= 1000) this.report('sample', at)
  }

  finish() {
    if (this.ended) return
    this.ended = true
    if (this.wire || this.attempts) this.report('final', Date.now())
  }

  private report(videoStage: 'sample' | 'final', at: number) {
    const previous = this.interval
    const ms = videoStage === 'final' ? this.elapsed : previous ? at - previous.at : 0
    const frames = videoStage === 'final' ? this.counted : previous ? this.sent - previous.frames : 0
    const reused = videoStage === 'final' ? this.reused : previous ? this.reused - previous.reused : 0
    this.interval = { at, frames: this.sent, reused: this.reused }
    const freshLimit = this.cap && this.limit ? Math.min(this.cap, this.limit) : this.cap ?? this.limit
    const audioPaced = this.wire === 'map' || this.wire === 'duplex'
    recordDiagnostic({
      kind: 'voice_video', call: this.call, session: this.session, videoStage, videoWire: this.wire,
      framesSent: this.sent, videoFirstAt: this.first, videoLastAt: this.last,
      // Audio-paced connections may have to repeat an old image per unit.
      videoLimitFps: audioPaced ? this.limit : freshLimit,
      videoTargetFps: this.target,
      ...(this.wire !== 'rtc' && {
        videoFrameAttempts: this.attempts, framesReused: this.reused, changeSheetsSent: this.changes,
        freshFramesSent: this.sent - this.reused, videoFreshLimitFps: freshLimit,
        ...(ms > 0 && { videoFreshFps: Math.round(1_000_000 * Math.max(0, frames - reused) / ms) / 1000 }),
      }),
      ...(ms > 0 && { videoIntervalMs: ms, videoIntervalFrames: frames, videoMeasuredFps: Math.round(1_000_000 * frames / ms) / 1000 }),
    })
  }
}
