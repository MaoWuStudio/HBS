// SPDX-License-Identifier: MPL-2.0
import type {
  LiveVoiceEventDto,
  LiveVoiceRecordingScope,
  LiveVoiceRecordingSpanDto,
} from '@shared/contracts/modalityRouting'
import type {
  FinalizedCallRecording,
  GaplessPcmPlayer,
  RecordedAudioSpan,
} from './liveAudioBridge'

export const LIVE_SPEECH_ONSET_RMS = 0.035
export const LIVE_METER_DEADBAND = 0.015
export const LIVE_METER_TICK_MS = 80
export const LIVE_DELEGATION_COMPLETE_CLEAR_MS = 3_500
export const LIVE_TRANSCRIPT_MEMORY_LIMIT = 40
export const LIVE_HANGUP_REMAINING_FLOOR_MS = 25
export const LIVE_HANGUP_DRAIN_PAD_MS = 120

export const PEAK_BIN_MS = 240
export const PEAK_TARGET_BIN_MS = 280
export const MAX_RECORDING_PEAKS = 1_200
export const SPEECH_SPAN_LEAD_MS = 220
export const SPEECH_SPAN_TAIL_MS = 160
export const SPEECH_SPAN_TRAIL_MS = 420

type TurnRecording = NonNullable<Extract<LiveVoiceEventDto, { type: 'turn_sealed' }>['recording']>

export class LiveCallRecordingTracker {
  private openUserSpeechSpan: RecordedAudioSpan | null = null
  private lastUserPeakSampleMs = -1_000
  private readonly sealedUserSpeechSpans: RecordedAudioSpan[] = []
  private readonly recordedTurnSpans: LiveVoiceRecordingSpanDto[] = []
  private readonly sealedTurnSpanIndices = new Set<number>()
  private readonly timedTurns = new Map<number, { recording: TurnRecording; userText: string; assistantText: string }>()
  // RMS samples are presentation data only. They never select a transcript's position.
  private readonly timedMicPeaks: number[] = []
  private nextFallbackTurnIndex = 0

  compactSpanPeaks(rawPeaks: readonly number[] | undefined, durationMs: number): readonly number[] | undefined {
    if (!rawPeaks || rawPeaks.length === 0) return undefined
    const targetMax = Math.min(240, Math.max(8, Math.round(Math.max(500, durationMs) / PEAK_TARGET_BIN_MS)))
    if (rawPeaks.length <= targetMax) {
      return rawPeaks.map((v) => Math.min(100, Math.max(0, Math.round(v))))
    }
    const resampled: number[] = []
    for (let i = 0; i < targetMax; i += 1) {
      const startIdx = Math.floor((i * rawPeaks.length) / targetMax)
      const endIdx = Math.max(startIdx + 1, Math.floor(((i + 1) * rawPeaks.length) / targetMax))
      let maxVal = 0
      for (let j = startIdx; j < endIdx && j < rawPeaks.length; j += 1) {
        if (rawPeaks[j]! > maxVal) maxVal = rawPeaks[j]!
      }
      resampled.push(Math.min(100, Math.max(0, Math.round(maxVal))))
    }
    return resampled
  }

  recordMicLevel(
    rms: number,
    elapsedMs: number,
    useLocalSpans: boolean,
    recordingScope: LiveVoiceRecordingScope,
  ): void {
    if (!useLocalSpans && recordingScope === 'both') {
      const bin = Math.floor(elapsedMs / PEAK_BIN_MS)
      this.timedMicPeaks[bin] = Math.max(this.timedMicPeaks[bin] ?? 0, Math.min(100, Math.round(rms * 100)))
    } else if (useLocalSpans && rms >= LIVE_SPEECH_ONSET_RMS) {
      const peakVal = Math.min(100, Math.max(0, Math.round(rms * 100)))
      if (this.openUserSpeechSpan) {
        this.openUserSpeechSpan.endMs = Math.max(this.openUserSpeechSpan.endMs, elapsedMs + SPEECH_SPAN_TAIL_MS)
        if (!this.openUserSpeechSpan.peaks) {
          this.openUserSpeechSpan.peaks = []
        }
        if (elapsedMs - this.lastUserPeakSampleMs >= PEAK_BIN_MS && this.openUserSpeechSpan.peaks.length < MAX_RECORDING_PEAKS) {
          this.openUserSpeechSpan.peaks.push(peakVal)
          this.lastUserPeakSampleMs = elapsedMs
        } else if (this.openUserSpeechSpan.peaks.length > 0) {
          const tail = this.openUserSpeechSpan.peaks.length - 1
          if (peakVal > this.openUserSpeechSpan.peaks[tail]!) {
            this.openUserSpeechSpan.peaks[tail] = peakVal
          }
        }
      } else {
        this.openUserSpeechSpan = {
          startMs: Math.max(0, elapsedMs - SPEECH_SPAN_LEAD_MS),
          endMs: elapsedMs + SPEECH_SPAN_TAIL_MS,
          peaks: [peakVal],
        }
        this.lastUserPeakSampleMs = elapsedMs
      }
    } else if (this.openUserSpeechSpan) {
      if (
        elapsedMs <= this.openUserSpeechSpan.endMs + SPEECH_SPAN_TRAIL_MS
        && elapsedMs - this.lastUserPeakSampleMs >= PEAK_BIN_MS
        && (this.openUserSpeechSpan.peaks?.length ?? 0) < MAX_RECORDING_PEAKS
      ) {
        this.openUserSpeechSpan.peaks?.push(Math.min(100, Math.max(4, Math.round(rms * 100))))
        this.lastUserPeakSampleMs = elapsedMs
      }
    }
  }

  sealOpenUserSpeechSpan(): void {
    if (!this.openUserSpeechSpan) return
    if (this.openUserSpeechSpan.endMs > this.openUserSpeechSpan.startMs) {
      this.sealedUserSpeechSpans.push(this.openUserSpeechSpan)
    }
    this.openUserSpeechSpan = null
  }

  private consumeUserSpeechSpan(): RecordedAudioSpan | null {
    this.sealOpenUserSpeechSpan()
    while (this.sealedUserSpeechSpans.length > 0) {
      const span = this.sealedUserSpeechSpans.shift()!
      if (span.endMs > span.startMs) return span
    }
    return null
  }

  captureTurnAudioSpans(
    rawTurnIndex: number | undefined,
    userText: string,
    assistantText: string,
    options: {
      readonly recording?: TurnRecording | undefined
      readonly recordingScope: LiveVoiceRecordingScope
      readonly player: Pick<GaplessPcmPlayer, 'consumeAssistantSpan'> | null
      readonly usesRtc?: boolean | undefined
    },
  ): void {
    const { recording, recordingScope, player, usesRtc } = options
    const turnIndex = typeof rawTurnIndex === 'number' && Number.isSafeInteger(rawTurnIndex) && rawTurnIndex >= 0
      ? rawTurnIndex
      : this.nextFallbackTurnIndex++
    if (turnIndex >= this.nextFallbackTurnIndex) {
      this.nextFallbackTurnIndex = turnIndex + 1
    }
    const timed = this.timedTurns.get(turnIndex)
    if (recording || timed) {
      // Wait until playback stops to resolve the actual (possibly cut) audio.
      // An unmatched item keeps its transcript without consuming the next item.
      this.timedTurns.set(turnIndex, {
        recording: recording ?? timed!.recording,
        userText: userText || timed?.userText || '',
        assistantText: assistantText || timed?.assistantText || '',
      })
      return
    }
    if (this.sealedTurnSpanIndices.has(turnIndex)) {
      // A revised transcript belongs to the already captured audio. Never
      // consume a second span for a correction or for the persistence receipt.
      for (const [index, span] of this.recordedTurnSpans.entries()) {
        if (span.turnIndex !== turnIndex) continue
        const text = span.role === 'user' ? userText : assistantText
        if (text.trim() && text !== span.text) this.recordedTurnSpans[index] = { ...span, text }
      }
      return
    }
    this.sealedTurnSpanIndices.add(turnIndex)

    if (userText.trim()) {
      const userSpan = this.consumeUserSpeechSpan()
      if (userSpan && recordingScope === 'both') {
        const peaks = this.compactSpanPeaks(userSpan.peaks, userSpan.endMs - userSpan.startMs)
        this.recordedTurnSpans.push({
          role: 'user',
          turnIndex,
          startMs: userSpan.startMs,
          endMs: userSpan.endMs,
          text: userText,
          ...(peaks ? { peaks } : {}),
        })
      }
    }

    if (assistantText.trim()) {
      const assistantSpan = player?.consumeAssistantSpan(usesRtc) ?? null
      if (assistantSpan) {
        const peaks = this.compactSpanPeaks(assistantSpan.peaks, assistantSpan.endMs - assistantSpan.startMs)
        this.recordedTurnSpans.push({
          role: 'assistant',
          turnIndex,
          startMs: assistantSpan.startMs,
          endMs: assistantSpan.endMs,
          text: assistantText,
          ...(peaks ? { peaks } : {}),
        })
      }
    }
  }

  truncateAssistantAt(cutMs: number): void {
    for (let i = this.recordedTurnSpans.length - 1; i >= 0; i -= 1) {
      const span = this.recordedTurnSpans[i]!
      if (span.role === 'assistant') {
        if (cutMs <= span.startMs) {
          this.recordedTurnSpans.splice(i, 1)
          continue
        }
        if (span.endMs > cutMs) {
          const prevDuration = Math.max(1, span.endMs - span.startMs)
          const nextDuration = cutMs - span.startMs
          const nextPeaks = span.peaks && span.peaks.length > 0
            ? span.peaks.slice(0, Math.max(1, Math.round((nextDuration / prevDuration) * span.peaks.length)))
            : undefined
          this.recordedTurnSpans[i] = {
            ...span,
            endMs: cutMs,
            ...(nextPeaks ? { peaks: nextPeaks } : {}),
          }
        }
        break
      }
    }
  }

  finalizeSpans(
    player: Pick<GaplessPcmPlayer, 'recordedAssistantSpan'> | null,
    finalizedRecording: FinalizedCallRecording | null,
  ): LiveVoiceRecordingSpanDto[] {
    // Legacy voice providers have no item timings. Only reorder their labels.
    const spansSnapshot = [...this.recordedTurnSpans]
    for (const role of ['user', 'assistant'] as const) {
      const labels = this.recordedTurnSpans.filter(span => span.role === role).sort((a, b) => a.turnIndex - b.turnIndex)
      let next = 0
      for (const [index, span] of spansSnapshot.entries()) {
        if (span.role !== role) continue
        const label = labels[next++]!
        if (label !== span) spansSnapshot[index] = { ...span, turnIndex: label.turnIndex, text: label.text }
      }
    }
    if (finalizedRecording) {
      for (const [turnIndex, { recording, userText, assistantText }] of this.timedTurns) {
        const { user, playbackId } = recording
        if (user && finalizedRecording.recordingScope === 'both' && userText.trim()) {
          const endMs = Math.min(user.endMs, finalizedRecording.durationMs)
          if (endMs > user.startMs) {
            const bins = this.timedMicPeaks.slice(Math.floor(user.startMs / PEAK_BIN_MS), Math.ceil(endMs / PEAK_BIN_MS))
            const peaks = this.compactSpanPeaks(Array.from(bins, value => value ?? 0), endMs - user.startMs)
            spansSnapshot.push({ role: 'user', turnIndex, text: userText, startMs: user.startMs, endMs, ...(peaks && { peaks }) })
          }
        }
        const audio = playbackId !== undefined ? player?.recordedAssistantSpan(playbackId) : undefined
        if (audio && assistantText.trim()) {
          const endMs = Math.min(audio.endMs, finalizedRecording.durationMs)
          if (endMs <= audio.startMs) continue
          const peaks = this.compactSpanPeaks(audio.peaks, endMs - audio.startMs)
          spansSnapshot.push({
            role: 'assistant',
            turnIndex,
            text: assistantText,
            startMs: audio.startMs,
            endMs,
            ...(peaks && { peaks }),
          })
        }
      }
      spansSnapshot.sort((a, b) => a.startMs - b.startMs)
    }
    return spansSnapshot
  }

  reset(): void {
    this.openUserSpeechSpan = null
    this.lastUserPeakSampleMs = -1_000
    this.sealedUserSpeechSpans.length = 0
    this.recordedTurnSpans.length = 0
    this.sealedTurnSpanIndices.clear()
    this.timedTurns.clear()
    this.timedMicPeaks.length = 0
    this.nextFallbackTurnIndex = 0
  }
}
