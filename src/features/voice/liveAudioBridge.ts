// SPDX-License-Identifier: MPL-2.0
import type { LiveVoiceRecordingScope } from '@shared/contracts/modalityRouting'
import {
  buildLiveAudioTrackConstraints,
  classifyLiveAudioCaptureProfile,
  type LiveAudioCaptureProfile,
} from './audioDeviceProfile'
import { resampleFloat32Mono } from './wavRecorder'
import { LivePcmOutput, workletUrl, type PlaybackSegment } from './livePcmOutput'
import { LivePcmSchedule } from './livePcmSchedule'

export interface AudioDeviceOption {
  readonly deviceId: string
  readonly label: string
  /** Physical endpoint behind a system alias, when the browser identifies one unambiguously. */
  readonly endpointId?: string
}

export interface RecordedAudioSpan {
  playbackId?: number
  startMs: number
  endMs: number
  peaks?: number[] | undefined
}

export interface FinalizedCallRecording {
  readonly blob: Blob
  readonly mimeType: string
  readonly durationMs: number
  readonly recordingScope: LiveVoiceRecordingScope
}

// Also used for the final quiet window before closing a remote Live track.
export const REMOTE_SPEECH_HOLD_MS = 240

function computeNormalizedRms(samples: Float32Array, gain = 4): number {
  if (samples.length === 0) return 0
  let sumSquares = 0
  for (let i = 0; i < samples.length; i += 1) {
    const sample = samples[i]!
    sumSquares += sample * sample
  }
  const rms = Math.sqrt(sumSquares / samples.length)
  return Math.min(1, rms * gain)
}

function appendSamplesToPeaks(
  target: number[],
  samples: Float32Array,
  sampleRate: number,
  gain = 4.2,
): void {
  if (samples.length === 0 || target.length >= 1_200) return
  const safeRate = sampleRate > 0 ? sampleRate : 24_000
  const windowSize = Math.max(256, Math.round(safeRate * 0.28))
  for (let offset = 0; offset < samples.length && target.length < 1_200; offset += windowSize) {
    const slice = samples.subarray(offset, Math.min(samples.length, offset + windowSize))
    const normalized = computeNormalizedRms(slice, gain)
    target.push(Math.min(100, Math.max(0, Math.round(normalized * 100))))
  }
}

export function decodeBase64Pcm16ToFloat32(base64: string): Float32Array {
  const bytes = Uint8Array.fromBase64(base64)
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const sampleCount = Math.floor(bytes.length / 2)
  const output = new Float32Array(sampleCount)
  for (let i = 0; i < sampleCount; i += 1) {
    output[i] = view.getInt16(i * 2, true) / 0x8000
  }
  return output
}

export function encodeFloat32ToBase64Pcm16(samples: Float32Array): string {
  const bytes = new Uint8Array(samples.length * 2)
  const view = new DataView(bytes.buffer)
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!))
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
    view.setInt16(i * 2, int16, true)
  }
  return bytes.toBase64()
}

export class PcmBufferQueue {
  private next = 0
  private readonly active = new Set<AudioBufferSourceNode>()

  enqueue(context: AudioContext, target: AudioNode, samples: Float32Array, sampleRate: number): void {
    if (samples.length === 0) return
    const buffer = context.createBuffer(1, samples.length, sampleRate)
    buffer.getChannelData(0).set(samples)
    const source = context.createBufferSource()
    source.buffer = buffer
    source.connect(target)
    // Re-anchor an accumulated scheduling lead after device sleep or clock drift.
    if (this.next - context.currentTime > Math.max(0.35, 3 * buffer.duration)) {
      this.clear()
    }
    this.active.add(source)
    source.onended = () => { this.active.delete(source) }
    this.next = Math.max(context.currentTime, this.next)
    source.start(this.next)
    this.next += buffer.duration
  }

  clear(): void {
    for (const node of this.active) {
      node.onended = null
      try { node.stop?.() } catch { /* Ignore already-stopped nodes. */ }
    }
    this.active.clear()
    this.next = 0
  }
}


export class GaplessPcmPlayer {
  private ctx: AudioContext | null = null
  private masterGain: GainNode | null = null
  private nextStartTime = 0
  private readonly schedule = new LivePcmSchedule()
  private output?: LivePcmOutput
  private lastCutMs = 0
  private readonly activeSources = new Set<AudioBufferSourceNode>()
  private readonly envelopes: PlaybackSegment[] = []
  private muted = false
  private sinkDeviceId = 'default'
  private disposed = false

  private recordingDest: MediaStreamAudioDestinationNode | null = null
  private recordingMicSource: MediaStreamAudioSourceNode | null = null
  private mediaRecorder: MediaRecorder | null = null
  private recordedChunks: Blob[] = []
  private recordingMimeType = 'audio/webm'
  private recordingScope: LiveVoiceRecordingScope = 'both'
  private recordingStartCtxTime = 0
  private recordingStartPerfMs = 0
  private recordingActive = false
  private openAssistantSpan: RecordedAudioSpan | null = null
  private readonly sealedAssistantSpans: RecordedAudioSpan[] = []
  private readonly recordedPlayback = new Map<number, RecordedAudioSpan>()

  private ensureContext(): AudioContext | null {
    if (this.disposed || typeof window === 'undefined') return null
    if (!this.ctx) {
      const AudioCtx = window.AudioContext
      if (!AudioCtx) return null
      this.ctx = new AudioCtx()
      if (typeof this.ctx.createGain === 'function') {
        this.masterGain = this.ctx.createGain()
        this.masterGain.gain.value = this.muted ? 0 : 1
        this.masterGain.connect(this.ctx.destination)
      }
      if (this.sinkDeviceId && this.sinkDeviceId !== 'default') {
        void this.applySinkId(this.sinkDeviceId)
      }
    }
    if (this.ctx.state === 'suspended') {
      void this.ctx.resume().catch(() => {})
    }
    return this.ctx
  }

  private async applySinkId(deviceId: string): Promise<boolean> {
    const ctxWithSink = this.ctx as (AudioContext & { setSinkId?: (id: string) => Promise<void> }) | null
    if (!ctxWithSink || typeof ctxWithSink.setSinkId !== 'function') return false
    try {
      await ctxWithSink.setSinkId(deviceId === 'default' ? '' : deviceId)
      return true
    } catch {
      return false
    }
  }

  startCallRecording(scope: LiveVoiceRecordingScope): boolean {
    if (this.disposed || this.recordingActive || typeof window === 'undefined') return false
    if (typeof MediaRecorder !== 'function') return false
    const ctx = this.ensureContext()
    if (!ctx || typeof ctx.createMediaStreamDestination !== 'function') return false
    try {
      const dest = ctx.createMediaStreamDestination()
      const preferredMime = typeof MediaRecorder.isTypeSupported === 'function'
        ? MediaRecorder.isTypeSupported('audio/webm;codecs=opus')
          ? 'audio/webm;codecs=opus'
          : MediaRecorder.isTypeSupported('audio/webm')
            ? 'audio/webm'
            : ''
        : ''
      const recorder = preferredMime
        ? new MediaRecorder(dest.stream, { mimeType: preferredMime })
        : new MediaRecorder(dest.stream)
      this.recordedChunks = []
      this.sealedAssistantSpans.length = 0
      this.recordedPlayback.clear()
      this.openAssistantSpan = null
      this.recordingDest = dest
      this.recordingScope = scope
      this.recordingMimeType = recorder.mimeType || preferredMime || 'audio/webm'
      this.recordingStartCtxTime = ctx.currentTime
      this.recordingStartPerfMs = performance.now()
      recorder.ondataavailable = (ev: BlobEvent) => {
        if (ev.data && ev.data.size > 0) {
          this.recordedChunks.push(ev.data)
        }
      }
      recorder.start(250)
      this.mediaRecorder = recorder
      this.recordingActive = true
      return true
    } catch {
      this.cleanupRecordingNodes()
      return false
    }
  }

  private remote?: MediaStreamAudioSourceNode
  private remoteAnalyser?: AnalyserNode
  private remoteAnalyserBuf?: Float32Array<ArrayBuffer>
  private remoteAudio?: HTMLAudioElement
  private remoteGate?: GainNode
  private remoteSpeaking = false
  private remoteInterrupted = false
  private remoteLastSound = -1

  private detachRemoteStreamNodes(): void {
    try {
      this.remote?.disconnect()
    } catch {
      // Ignore disconnect errors.
    }
    this.remote = undefined
    try {
      this.remoteAnalyser?.disconnect()
    } catch {
      // Ignore disconnect errors.
    }
    this.remoteAnalyser = undefined
    this.remoteAnalyserBuf = undefined
    this.remoteGate?.disconnect()
    this.remoteGate = undefined
    this.remoteSpeaking = this.remoteInterrupted = false
    this.remoteLastSound = -1
    if (this.remoteAudio) {
      this.remoteAudio.pause()
      this.remoteAudio.srcObject = null
      this.remoteAudio = undefined
    }
  }

  attachRemoteStream(stream: MediaStream | null) {
    this.detachRemoteStreamNodes()
    if (!stream || this.disposed) return
    // A handoff to Live must not play the remainder of the old WebSocket reply.
    if (this.nextStartTime > 0) this.flush()
    const ctx = this.ensureContext()
    if (!ctx || typeof ctx.createMediaStreamSource !== 'function') return
    this.remote = ctx.createMediaStreamSource(stream)
    const gate = this.remoteGate = ctx.createGain()
    this.remote.connect(gate)
    if (this.recordingDest) gate.connect(this.recordingDest)
    // Let Chromium play the negotiated track directly. Web Audio only meters and
    // records it, unless the device or autoplay policy prevents native playout.
    const audio = this.remoteAudio = document.createElement('audio')
    audio.muted = this.muted
    audio.srcObject = stream
    void this.playRemote(audio, gate)
    if (typeof ctx.createAnalyser === 'function') {
      try {
        const analyser = ctx.createAnalyser()
        // Cover the interval between 80 ms meter ticks, including short syllables.
        analyser.fftSize = 4096
        this.remote.connect(analyser)
        this.remoteAnalyser = analyser
        this.remoteAnalyserBuf = new Float32Array(new ArrayBuffer(analyser.fftSize * 4))
      } catch {
        this.remoteAnalyser = undefined
        this.remoteAnalyserBuf = undefined
      }
    }
  }

  private async playRemote(audio: HTMLAudioElement, gate: GainNode) {
    try {
      if (this.sinkDeviceId !== 'default') await audio.setSinkId(this.sinkDeviceId)
      if (audio !== this.remoteAudio) return
      await audio.play()
    } catch {
      if (audio !== this.remoteAudio || !this.ctx) return
      audio.pause()
      audio.srcObject = null
      this.remoteAudio = undefined
      gate.connect(this.masterGain ?? this.ctx.destination)
    }
  }

  private interruptRemote(interrupted: boolean) {
    this.remoteInterrupted = interrupted
    if (this.remoteAudio) this.remoteAudio.muted = this.muted || interrupted
    if (this.remoteGate) this.remoteGate.gain.value = interrupted ? 0 : 1
  }

  private sampleRemote(now: number) {
    if (!this.remoteAnalyser || !this.remoteAnalyserBuf) return 0
    this.remoteAnalyser.getFloatTimeDomainData(this.remoteAnalyserBuf)
    const level = computeNormalizedRms(this.remoteAnalyserBuf, 4.2)
    if (level >= 0.015) this.remoteLastSound = now
    const speaking = this.remoteLastSound >= 0 && (now - this.remoteLastSound) * 1000 < REMOTE_SPEECH_HOLD_MS
    if (!speaking && this.remoteInterrupted) this.interruptRemote(false)
    this.remoteSpeaking = speaking && !this.remoteInterrupted
    if (!this.remoteSpeaking || level < 0.015) return 0
    if (this.recordingActive) {
      const endMs = this.getRecordingElapsedMs()
      if (this.openAssistantSpan?.playbackId !== undefined) {
        this.sealedAssistantSpans.push(this.openAssistantSpan)
        this.openAssistantSpan = null
      }
      this.openAssistantSpan ??= { startMs: Math.max(0, endMs - 80), endMs, peaks: [] }
      this.openAssistantSpan.endMs = endMs
      const peaks = this.openAssistantSpan.peaks
      if (peaks && peaks.length < 1_200) peaks.push(Math.round(level * 100))
    }
    return this.muted ? 0 : level
  }

  attachRecordingMicStream(stream: MediaStream | null): void {
    if (this.recordingMicSource) {
      try {
        this.recordingMicSource.disconnect()
      } catch {
        // Ignore disconnect errors.
      }
      this.recordingMicSource = null
    }
    if (
      !this.recordingActive
      || this.recordingScope !== 'both'
      || !stream
      || !this.ctx
      || !this.recordingDest
      || typeof this.ctx.createMediaStreamSource !== 'function'
    ) {
      return
    }
    try {
      const micSource = this.ctx.createMediaStreamSource(stream)
      micSource.connect(this.recordingDest)
      this.recordingMicSource = micSource
    } catch {
      this.recordingMicSource = null
    }
  }

  isRecording(): boolean {
    return this.recordingActive
  }

  getRecordingElapsedMs(): number {
    if (!this.recordingActive) return 0
    if (this.ctx) {
      const ctxDeltaMs = Math.round((this.ctx.currentTime - this.recordingStartCtxTime) * 1000)
      if (ctxDeltaMs > 0) return ctxDeltaMs
    }
    return Math.max(0, Math.round(performance.now() - this.recordingStartPerfMs))
  }

  recordedAssistantSpan(playbackId: number) {
    return this.recordedPlayback.get(playbackId)
  }

  consumeAssistantSpan(remote = false): RecordedAudioSpan | null {
    while (this.sealedAssistantSpans.length > 0) {
      const span = this.sealedAssistantSpans.shift()!
      if (remote && span.playbackId !== undefined) continue
      if (span.endMs > span.startMs) return span
    }
    if (this.openAssistantSpan) {
      const span = this.openAssistantSpan
      this.openAssistantSpan = null
      if (remote && span.playbackId !== undefined) return null
      return span.endMs > span.startMs ? span : null
    }
    return null
  }

  private cleanupRecordingNodes(): void {
    this.recordingActive = false
    if (this.recordingMicSource) {
      try {
        this.recordingMicSource.disconnect()
      } catch {
        // Ignore disconnect errors.
      }
      this.recordingMicSource = null
    }
    if (this.recordingDest) {
      try {
        this.recordingDest.disconnect()
      } catch {
        // Ignore disconnect errors.
      }
      this.recordingDest = null
    }
    this.mediaRecorder = null
  }

  async stopCallRecording(): Promise<FinalizedCallRecording | null> {
    if (!this.recordingActive || !this.mediaRecorder) {
      this.cleanupRecordingNodes()
      return null
    }
    if (this.openAssistantSpan) {
      this.sealedAssistantSpans.push(this.openAssistantSpan)
      this.openAssistantSpan = null
    }
    const recorder = this.mediaRecorder
    const mimeType = this.recordingMimeType || 'audio/webm'
    const scope = this.recordingScope
    const elapsedMs = this.getRecordingElapsedMs()
    const maxScheduledMs = this.ctx
      ? Math.max(0, Math.round((this.nextStartTime - this.recordingStartCtxTime) * 1000))
      : 0
    const durationMs = Math.max(elapsedMs, maxScheduledMs)

    if (recorder.state !== 'inactive') {
      await new Promise<void>((resolve) => {
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          clearTimeout(safetyTimer)
          resolve()
        }
        const safetyTimer = setTimeout(finish, 400)
        recorder.onstop = finish
        recorder.onerror = finish
        try {
          recorder.stop()
        } catch {
          finish()
        }
      })
    }

    const chunks = this.recordedChunks.splice(0)
    this.cleanupRecordingNodes()
    if (chunks.length === 0) return null
    const blob = new Blob(chunks, { type: mimeType })
    if (blob.size === 0) return null
    return {
      blob,
      mimeType,
      durationMs,
      recordingScope: scope,
    }
  }

  preparePlayback(callId: string, onAudio: () => void) {
    const ctx = this.ensureContext()
    if (!ctx || this.output) return
    this.output = new LivePcmOutput(callId, part => {
      if (this.disposed) return
      this.scheduled(part)
      onAudio()
    }, at => this.cutPlayback(at, false))
    void this.output.connect(ctx, this.masterGain ?? ctx.destination, this.recordingDest)
  }

  afterAudio(sequence: number, run: () => void) {
    if (this.output) this.output.after(sequence, run)
    else run()
  }

  getLastCutMs() { return this.lastCutMs }

  enqueuePcm16Base64(pcmBase64: string, sampleRate = 24_000, playbackId?: number): void {
    if (this.disposed || !pcmBase64) return
    const ctx = this.ensureContext()
    if (!ctx) return
    const floatSamples = decodeBase64Pcm16ToFloat32(pcmBase64)
    if (floatSamples.length === 0) return

    const now = ctx.currentTime
    const isUnderrunOrFresh = this.nextStartTime <= now
    const level = computeNormalizedRms(floatSamples, 4.2)
    if (isUnderrunOrFresh && floatSamples.length >= 240) {
      const ramp = Math.min(Math.round(sampleRate * 0.002), floatSamples.length)
      for (let i = 0; i < ramp; i += 1) {
        floatSamples[i] = floatSamples[i]! * (i / ramp)
      }
    }

    const audioBuffer = ctx.createBuffer(1, floatSamples.length, sampleRate)
    audioBuffer.getChannelData(0).set(floatSamples)

    const source = ctx.createBufferSource()
    source.buffer = audioBuffer
    if (this.masterGain) {
      source.connect(this.masterGain)
    } else if (!this.muted) {
      source.connect(ctx.destination)
    }
    if (this.recordingActive && this.recordingDest) {
      try {
        source.connect(this.recordingDest)
      } catch {
        // Ignore recording tap errors so live playback is never disrupted.
      }
    }

    const startAt = this.schedule.start(now, this.nextStartTime || -1)
    const endAt = startAt + audioBuffer.duration
    this.schedule.scheduled(endAt)
    this.activeSources.add(source)
    this.scheduled({ startAt, endAt, level, playbackId, queuedAt: now }, floatSamples, sampleRate)

    source.onended = () => {
      this.activeSources.delete(source)
      source.disconnect()
    }
    source.start(startAt)
  }

  private scheduled(part: PlaybackSegment, samples?: Float32Array, rate = 24_000) {
    const { startAt, endAt, level } = part
    this.nextStartTime = endAt
    this.envelopes.push(part)
    this.output?.track(part)
    if (this.recordingActive) {
      const startMs = Math.max(0, Math.round((startAt - this.recordingStartCtxTime) * 1000))
      const endMs = Math.max(startMs, Math.round((endAt - this.recordingStartCtxTime) * 1000))
      if (this.openAssistantSpan && this.openAssistantSpan.playbackId !== part.playbackId) {
        this.sealedAssistantSpans.push(this.openAssistantSpan)
        this.openAssistantSpan = null
      }
      if (this.openAssistantSpan) {
        this.openAssistantSpan.endMs = Math.max(this.openAssistantSpan.endMs, endMs)
      } else {
        this.openAssistantSpan = { startMs, endMs, peaks: [] }
        if (part.playbackId !== undefined) {
          this.openAssistantSpan.playbackId = part.playbackId
          this.recordedPlayback.set(part.playbackId, this.openAssistantSpan)
        }
      }
      if (!this.openAssistantSpan.peaks) {
        this.openAssistantSpan.peaks = []
      }
      if (samples) appendSamplesToPeaks(this.openAssistantSpan.peaks, samples, rate, 4.2)
      else if (this.openAssistantSpan.peaks.length < 1_200) this.openAssistantSpan.peaks.push(Math.round(level * 100))
    }
  }

  setMuted(nextMuted: boolean): void {
    this.muted = nextMuted
    if (this.remoteAudio) this.remoteAudio.muted = nextMuted || this.remoteInterrupted
    if (this.masterGain) {
      this.masterGain.gain.value = nextMuted ? 0 : 1
    }
  }

  isMuted(): boolean {
    return this.muted
  }

  async setSinkId(deviceId: string): Promise<boolean> {
    this.sinkDeviceId = deviceId || 'default'
    if (!this.ctx) return true
    const audio = this.remoteAudio
    if (audio) {
      try {
        await audio.setSinkId(this.sinkDeviceId === 'default' ? '' : this.sinkDeviceId)
      } catch {
        return false
      }
    }
    const applied = await this.applySinkId(this.sinkDeviceId)
    return !!audio || applied
  }

  isPlaying(): boolean {
    return this.getRemainingPlaybackMs() > 0 || this.remoteSpeaking
  }

  getOutputLevel(): number {
    if (this.disposed || !this.ctx) return 0
    if (this.remote) return this.sampleRemote(this.ctx.currentTime)
    if (this.nextStartTime > this.ctx.currentTime) {
      const now = this.ctx.currentTime
      while (this.envelopes.length > 0 && this.envelopes[0]!.endAt < now - 0.02) {
        this.envelopes.shift()
      }
      if (this.muted) return 0
      for (const seg of this.envelopes) {
        if (now >= seg.startAt - 0.02 && now <= seg.endAt + 0.02) {
          return seg.level
        }
      }
      return this.envelopes[0]?.level ?? 0
    }
    this.envelopes.length = 0
    return 0
  }

  getRemainingPlaybackMs(): number {
    if (this.disposed || !this.ctx) return 0
    if (this.remote) {
      if (this.remoteLastSound < 0 || this.remoteInterrupted || this.ctx.state === 'suspended') return 0
      return Math.max(0, REMOTE_SPEECH_HOLD_MS - (this.ctx.currentTime - this.remoteLastSound) * 1000)
    }
    return Math.max(0, (this.nextStartTime - this.ctx.currentTime) * 1000)
  }

  flush(): void {
    if (this.remoteAnalyser && this.ctx && !this.remoteInterrupted) {
      this.remoteLastSound = this.ctx.currentTime
      this.interruptRemote(true)
      this.remoteSpeaking = false
    }
    this.flushPcm()
  }

  // A delayed WebSocket/VAD cut must not silence a newly attached WebRTC track.
  flushPcm(): void {
    this.cutPlayback(this.ctx?.currentTime ?? 0, true)
  }

  private cutPlayback(at: number, local: boolean): void {
    this.output?.flush(at, local)
    this.lastCutMs = Math.max(0, Math.round((at - this.recordingStartCtxTime) * 1000))
    // Multiple items may already be scheduled ahead of the playback cursor.
    for (let i = this.sealedAssistantSpans.length - 1; i >= 0; i--) {
      const span = this.sealedAssistantSpans[i]!
      if (span.endMs <= this.lastCutMs) break
      span.endMs = Math.max(span.startMs, this.lastCutMs)
    }
    if (this.recordingActive && this.openAssistantSpan) {
      const prevDuration = Math.max(1, this.openAssistantSpan.endMs - this.openAssistantSpan.startMs)
      const cutMs = this.lastCutMs
      this.openAssistantSpan.endMs = Math.max(
        this.openAssistantSpan.startMs,
        Math.min(this.openAssistantSpan.endMs, cutMs),
      )
      const nextDuration = Math.max(0, this.openAssistantSpan.endMs - this.openAssistantSpan.startMs)
      if (this.openAssistantSpan.peaks && this.openAssistantSpan.peaks.length > 0 && nextDuration < prevDuration) {
        const keepCount = Math.max(
          1,
          Math.round((nextDuration / prevDuration) * this.openAssistantSpan.peaks.length),
        )
        this.openAssistantSpan.peaks = this.openAssistantSpan.peaks.slice(0, keepCount)
      }
      if (this.openAssistantSpan.endMs > this.openAssistantSpan.startMs) {
        this.sealedAssistantSpans.push(this.openAssistantSpan)
      }
      this.openAssistantSpan = null
    }
    for (const source of [...this.activeSources]) {
      try {
        source.onended = null
        source.stop()
        source.disconnect()
      } catch {
        // Ignore already-stopped nodes.
      }
    }
    this.activeSources.clear()
    this.envelopes.length = 0
    this.schedule.reset()
    this.nextStartTime = 0
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.output?.dispose()
    this.output = undefined
    this.flush()
    this.detachRemoteStreamNodes()
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      try {
        this.mediaRecorder.onstop = null
        this.mediaRecorder.stop()
      } catch {
        // Ignore stop errors during dispose.
      }
    }
    this.cleanupRecordingNodes()
    if (this.masterGain) {
      try {
        this.masterGain.disconnect()
      } catch {
        // Ignore disconnect errors.
      }
      this.masterGain = null
    }
    if (this.ctx) {
      const closing = this.ctx
      this.ctx = null
      void closing.close().catch(() => {})
    }
  }
}

export interface LivePcmMicController {
  readonly contextSampleRate?: number | undefined
  readonly mixShare?: (stream?: MediaStream) => void
  readonly setMuted: (muted: boolean) => void
  readonly getStream?: (() => MediaStream) | undefined
  readonly stop: () => Promise<void>
}

export async function listAudioMediaDevices(uiText?: (key: string) => string): Promise<{
  readonly inputs: readonly AudioDeviceOption[]
  readonly outputs: readonly AudioDeviceOption[]
  readonly unavailable?: boolean
}> {
  const label = uiText ?? ((s: string) => s)
  const fallbackInputs: AudioDeviceOption[] = [{ deviceId: 'default', label: label('默认麦克风') }]
  const fallbackOutputs: AudioDeviceOption[] = [{ deviceId: 'default', label: label('默认扬声器') }]
  if (typeof navigator === 'undefined' || typeof navigator.mediaDevices?.enumerateDevices !== 'function') {
    return { inputs: fallbackInputs, outputs: fallbackOutputs, unavailable: true }
  }
  try {
    const raw = await navigator.mediaDevices.enumerateDevices()
    const inputs: AudioDeviceOption[] = []
    const outputs: AudioDeviceOption[] = []
    let micIdx = 1
    let spkIdx = 1
    for (const device of raw) {
      if (!device.deviceId) continue
      const endpoints = device.deviceId === 'default' && device.groupId
        ? raw.filter(other => other.kind === device.kind && other.groupId === device.groupId
          && other.deviceId && other.deviceId !== 'default' && other.deviceId !== 'communications')
        : []
      const endpoint = endpoints.length === 1 ? { endpointId: endpoints[0]!.deviceId } : {}
      if (device.kind === 'audioinput') {
        inputs.push({
          ...endpoint,
          deviceId: device.deviceId,
          label: device.label.trim() || (device.deviceId === 'default' ? label('默认麦克风') : `${label('麦克风')} ${micIdx++}`),
        })
      } else if (device.kind === 'audiooutput') {
        outputs.push({
          ...endpoint,
          deviceId: device.deviceId,
          label: device.label.trim() || (device.deviceId === 'default' ? label('默认扬声器') : `${label('扬声器')} ${spkIdx++}`),
        })
      }
    }
    return {
      inputs: inputs.length > 0 ? inputs : fallbackInputs,
      outputs: outputs.length > 0 ? outputs : fallbackOutputs,
    }
  } catch {
    return { inputs: fallbackInputs, outputs: fallbackOutputs, unavailable: true }
  }
}

async function resolveEnumeratedDeviceLabels(
  deviceId: string | undefined,
  knownInputLabel: string | undefined,
  knownOutputLabel: string | undefined,
): Promise<{ readonly inputLabel: string; readonly outputLabel: string }> {
  let inputLabel = knownInputLabel?.trim() ?? ''
  let outputLabel = knownOutputLabel?.trim() ?? ''
  if ((inputLabel && outputLabel) || typeof navigator === 'undefined' || typeof navigator.mediaDevices?.enumerateDevices !== 'function') {
    return { inputLabel, outputLabel }
  }
  try {
    const devices = await navigator.mediaDevices.enumerateDevices()
    if (!inputLabel) {
      const inputs = devices.filter((d) => d.kind === 'audioinput')
      const matchedInput = deviceId && deviceId !== 'default'
        ? inputs.find((d) => d.deviceId === deviceId)
        : (inputs.find((d) => d.deviceId === 'default') ?? inputs[0])
      inputLabel = matchedInput?.label?.trim() ?? ''
    }
    if (!outputLabel) {
      const outputs = devices.filter((d) => d.kind === 'audiooutput')
      const matchedOutput = outputs.find((d) => d.deviceId === 'default') ?? outputs[0]
      outputLabel = matchedOutput?.label?.trim() ?? ''
    }
  } catch {
    // Ignore device enumeration failure before permission grant.
  }
  return { inputLabel, outputLabel }
}

export async function startLivePcmMicStream(input: {
  readonly targetSampleRate: number
  /** A reconnect must not silently open a different microphone. */
  readonly requireSelectedDevice?: boolean
  readonly deviceId?: string | undefined
  readonly inputDeviceLabel?: string | undefined
  readonly outputDeviceLabel?: string | undefined
  readonly initialMuted?: boolean | undefined
  readonly needsPcm?: () => boolean
  /** Keep the capture clock for transports that require continuous PCM, including while muted. */
  readonly silenceWhileMuted?: boolean
  readonly onChunk: (pcmBase64: string, sampleRate: number) => void
  readonly onLevel?: ((rms: number) => void) | undefined
}): Promise<LivePcmMicController> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('当前环境不支持麦克风实时采集。')
  }
  const resolvedLabels = await resolveEnumeratedDeviceLabels(
    input.deviceId,
    input.inputDeviceLabel,
    input.outputDeviceLabel,
  )
  let desiredProfile: LiveAudioCaptureProfile = classifyLiveAudioCaptureProfile({
    inputLabel: resolvedLabels.inputLabel,
    outputLabel: resolvedLabels.outputLabel,
  })
  const baseAudioConstraints = buildLiveAudioTrackConstraints(desiredProfile)
  let stream: MediaStream
  if (input.deviceId && input.deviceId !== 'default') {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...baseAudioConstraints,
          deviceId: { exact: input.deviceId },
        },
      })
    } catch (error) {
      if (input.requireSelectedDevice) throw error
      stream = await navigator.mediaDevices.getUserMedia({ audio: baseAudioConstraints })
    }
  } else {
    stream = await navigator.mediaDevices.getUserMedia({ audio: baseAudioConstraints })
  }

  const grantedTrack = stream.getAudioTracks?.()[0]
  const grantedLabel = grantedTrack?.label?.trim() || resolvedLabels.inputLabel
  if (grantedLabel && grantedLabel !== resolvedLabels.inputLabel) {
    const postGrantProfile = classifyLiveAudioCaptureProfile({
      inputLabel: grantedLabel,
      outputLabel: resolvedLabels.outputLabel,
    })
    if (
      postGrantProfile.echoCancellation !== desiredProfile.echoCancellation
      || postGrantProfile.noiseSuppression !== desiredProfile.noiseSuppression
      || postGrantProfile.autoGainControl !== desiredProfile.autoGainControl
    ) {
      desiredProfile = postGrantProfile
      await grantedTrack?.applyConstraints?.(buildLiveAudioTrackConstraints(postGrantProfile)).catch(() => {})
    }
  }

  const applied = stream.getAudioTracks?.()[0]?.getSettings?.()
  if (
    (desiredProfile.echoCancellation && applied?.echoCancellation === false)
    || (desiredProfile.noiseSuppression && applied?.noiseSuppression === false)
    || (desiredProfile.autoGainControl && applied?.autoGainControl === false)
  ) {
    console.warn('[LiveVoice] Microphone processing differs from requested settings', {
      echoCancellation: applied.echoCancellation, noiseSuppression: applied.noiseSuppression, autoGainControl: applied.autoGainControl,
    })
  }
  const AudioCtx = window.AudioContext
  if (!AudioCtx) {
    for (const track of stream.getTracks()) track.stop()
    throw new Error('当前环境不支持 Web Audio 实时音频流。')
  }

  const audioContext = new AudioCtx()
  if (audioContext.state === 'suspended') {
    await audioContext.resume().catch(() => {})
  }
  const sourceRate = audioContext.sampleRate || 48_000
  const sourceNode = audioContext.createMediaStreamSource(stream)
  let captureNode: AudioNode
  let share: MediaStreamAudioSourceNode | undefined
  const muteGain = audioContext.createGain()
  muteGain.gain.value = 0

  let muted = Boolean(input.initialMuted)
  let stopped = false

  if (muted) {
    const tracks = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : stream.getTracks()
    for (const track of tracks) {
      track.enabled = false
    }
  }

  const handleSamples = (channelData: Float32Array) => {
    if (stopped) {
      input.onLevel?.(0)
      return
    }
    if (channelData.length === 0) return
    if (muted) {
      input.onLevel?.(0)
      if (!share && !input.silenceWhileMuted) return
    } else {
      input.onLevel?.(computeNormalizedRms(channelData, 4))
    }

    if (input.needsPcm && !input.needsPcm()) return
    // A worklet frame queued before setMuted can still contain real microphone samples.
    const samples = muted && !share ? new Float32Array(channelData.length) : channelData
    const resampled = resampleFloat32Mono(samples, sourceRate, input.targetSampleRate)
    if (resampled.length === 0) return
    const pcmBase64 = encodeFloat32ToBase64Pcm16(resampled)
    input.onChunk(pcmBase64, input.targetSampleRate)
  }

  let cleanupNode: (() => void) | null = null

  if (
    audioContext.audioWorklet
    && typeof audioContext.audioWorklet.addModule === 'function'
    && typeof AudioWorkletNode === 'function'
  ) {
    try {
      await audioContext.audioWorklet.addModule(workletUrl)
      const workletNode = new AudioWorkletNode(audioContext, 'hbs-live-pcm-capture')
      workletNode.port.onmessage = (event: MessageEvent<unknown>) => {
        if (event.data instanceof Float32Array) {
          handleSamples(event.data)
        }
      }
      captureNode = workletNode
      sourceNode.connect(workletNode)
      workletNode.connect(muteGain)
      muteGain.connect(audioContext.destination)
      cleanupNode = () => {
        workletNode.port.onmessage = null
        try {
          sourceNode.disconnect()
          workletNode.disconnect()
          muteGain.disconnect()
        } catch {
          // Ignore teardown disconnect errors.
        }
      }
    } catch {
      cleanupNode = null
    }
  }

  if (!cleanupNode) {
    const processorNode = audioContext.createScriptProcessor(2048, 1, 1)
    processorNode.onaudioprocess = (event) => {
      handleSamples(event.inputBuffer.getChannelData(0))
    }
    captureNode = processorNode
    sourceNode.connect(processorNode)
    processorNode.connect(muteGain)
    muteGain.connect(audioContext.destination)
    cleanupNode = () => {
      processorNode.onaudioprocess = null
      try {
        sourceNode.disconnect()
        processorNode.disconnect()
        muteGain.disconnect()
      } catch {
        // Ignore teardown disconnect errors.
      }
    }
  }

  return {
    contextSampleRate: audioContext.sampleRate,
    getStream: () => stream,
    mixShare: shared => {
      share?.disconnect()
      share = undefined
      if (!stopped && shared) {
        share = audioContext.createMediaStreamSource(shared)
        share.connect(captureNode)
      }
    },
    setMuted: (nextMuted: boolean) => {
      muted = nextMuted
      const tracks = typeof stream.getAudioTracks === 'function' ? stream.getAudioTracks() : stream.getTracks()
      for (const track of tracks) {
        track.enabled = !nextMuted
      }
      if (nextMuted) input.onLevel?.(0)
    },
    stop: async () => {
      if (stopped) return
      stopped = true
      share?.disconnect()
      cleanupNode?.()
      for (const track of stream.getTracks()) {
        try {
          track.stop()
        } catch {
          // Ignore track stop errors.
        }
      }
      await audioContext.close().catch(() => {})
    },
  }
}
