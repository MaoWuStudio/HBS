// SPDX-License-Identifier: MPL-2.0
import type { LiveVoiceRecordingScope } from '@shared/contracts/modalityRouting'
import { resampleFloat32Mono } from './wavRecorder'

export interface AudioDeviceOption {
  readonly deviceId: string
  readonly label: string
}

export interface RecordedAudioSpan {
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

interface ScheduledEnvelopeSegment {
  readonly startAt: number
  readonly endAt: number
  readonly level: number
}

const PCM_CAPTURE_WORKLET_SOURCE = `
class HbsLivePcmCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._buffer = new Float32Array(2048);
    this._offset = 0;
  }
  process(inputs) {
    const input = inputs[0];
    const channel = input && input[0];
    if (!channel || channel.length === 0) return true;
    let idx = 0;
    while (idx < channel.length) {
      const space = this._buffer.length - this._offset;
      const copyCount = Math.min(space, channel.length - idx);
      this._buffer.set(channel.subarray(idx, idx + copyCount), this._offset);
      this._offset += copyCount;
      idx += copyCount;
      if (this._offset >= this._buffer.length) {
        const chunk = this._buffer.slice(0);
        this.port.postMessage(chunk, [chunk.buffer]);
        this._offset = 0;
      }
    }
    return true;
  }
}
registerProcessor('hbs-live-pcm-capture', HbsLivePcmCaptureProcessor);
`

const PCM_CAPTURE_WORKLET_DATA_URL = `data:text/javascript;charset=utf-8,${encodeURIComponent(PCM_CAPTURE_WORKLET_SOURCE)}`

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

export class GaplessPcmPlayer {
  private ctx: AudioContext | null = null
  private masterGain: GainNode | null = null
  private nextStartTime = 0
  private readonly activeSources = new Set<AudioBufferSourceNode>()
  private readonly envelopes: ScheduledEnvelopeSegment[] = []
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

  private ensureContext(): AudioContext | null {
    if (this.disposed || typeof window === 'undefined') return null
    if (!this.ctx) {
      const AudioCtx = window.AudioContext
        ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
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
      this.openAssistantSpan = null
      this.recordingDest = dest
      this.recordingScope = scope
      this.recordingMimeType = recorder.mimeType || preferredMime || 'audio/webm'
      this.recordingStartCtxTime = ctx.currentTime
      this.recordingStartPerfMs = typeof performance !== 'undefined' ? performance.now() : Date.now()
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
    const nowPerf = typeof performance !== 'undefined' ? performance.now() : Date.now()
    return Math.max(0, Math.round(nowPerf - this.recordingStartPerfMs))
  }

  consumeAssistantSpan(): RecordedAudioSpan | null {
    if (this.openAssistantSpan) {
      const span = this.openAssistantSpan
      this.openAssistantSpan = null
      return span.endMs > span.startMs ? span : null
    }
    while (this.sealedAssistantSpans.length > 0) {
      const span = this.sealedAssistantSpans.shift()!
      if (span.endMs > span.startMs) return span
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

  enqueuePcm16Base64(pcmBase64: string, sampleRate = 24_000): void {
    if (this.disposed || !pcmBase64) return
    const ctx = this.ensureContext()
    if (!ctx) return
    const floatSamples = decodeBase64Pcm16ToFloat32(pcmBase64)
    if (floatSamples.length === 0) return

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

    const now = ctx.currentTime
    const startAt = Math.max(now + 0.01, this.nextStartTime)
    const endAt = startAt + audioBuffer.duration
    this.nextStartTime = endAt
    this.activeSources.add(source)
    this.envelopes.push({
      startAt,
      endAt,
      level: computeNormalizedRms(floatSamples, 4.2),
    })

    if (this.recordingActive) {
      const startMs = Math.max(0, Math.round((startAt - this.recordingStartCtxTime) * 1000))
      const endMs = Math.max(startMs, Math.round((endAt - this.recordingStartCtxTime) * 1000))
      if (this.openAssistantSpan) {
        this.openAssistantSpan.endMs = Math.max(this.openAssistantSpan.endMs, endMs)
      } else {
        this.openAssistantSpan = { startMs, endMs, peaks: [] }
      }
      if (!this.openAssistantSpan.peaks) {
        this.openAssistantSpan.peaks = []
      }
      appendSamplesToPeaks(this.openAssistantSpan.peaks, floatSamples, sampleRate, 4.2)
    }

    source.onended = () => {
      this.activeSources.delete(source)
      try {
        source.disconnect()
      } catch {
        // Ignore disconnect errors.
      }
    }
    source.start(startAt)
  }

  setMuted(nextMuted: boolean): void {
    this.muted = nextMuted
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
    return this.applySinkId(this.sinkDeviceId)
  }

  isPlaying(): boolean {
    return this.activeSources.size > 0
  }

  getOutputLevel(): number {
    if (this.disposed || this.muted || !this.ctx || this.activeSources.size === 0) {
      return 0
    }
    const now = this.ctx.currentTime
    while (this.envelopes.length > 0 && this.envelopes[0]!.endAt < now - 0.02) {
      this.envelopes.shift()
    }
    for (const seg of this.envelopes) {
      if (now >= seg.startAt - 0.02 && now <= seg.endAt + 0.02) {
        return seg.level
      }
    }
    return this.envelopes[0]?.level ?? 0
  }

  getRemainingPlaybackMs(): number {
    if (this.disposed || !this.ctx || this.activeSources.size === 0) return 0
    return Math.max(0, (this.nextStartTime - this.ctx.currentTime) * 1000)
  }

  flush(): void {
    if (this.recordingActive && this.openAssistantSpan) {
      const prevDuration = Math.max(1, this.openAssistantSpan.endMs - this.openAssistantSpan.startMs)
      const cutMs = this.getRecordingElapsedMs()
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
    this.nextStartTime = this.ctx ? this.ctx.currentTime : 0
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.flush()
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
  readonly setMuted: (muted: boolean) => void
  readonly getStream?: (() => MediaStream) | undefined
  readonly stop: () => Promise<void>
}

export async function listAudioMediaDevices(uiText?: (key: string) => string): Promise<{
  readonly inputs: readonly AudioDeviceOption[]
  readonly outputs: readonly AudioDeviceOption[]
}> {
  const label = uiText ?? ((s: string) => s)
  const fallbackInputs: AudioDeviceOption[] = [{ deviceId: 'default', label: label('默认麦克风') }]
  const fallbackOutputs: AudioDeviceOption[] = [{ deviceId: 'default', label: label('默认扬声器') }]
  if (typeof navigator === 'undefined' || typeof navigator.mediaDevices?.enumerateDevices !== 'function') {
    return { inputs: fallbackInputs, outputs: fallbackOutputs }
  }
  try {
    const raw = await navigator.mediaDevices.enumerateDevices()
    const inputs: AudioDeviceOption[] = []
    const outputs: AudioDeviceOption[] = []
    let micIdx = 1
    let spkIdx = 1
    for (const device of raw) {
      if (!device.deviceId) continue
      if (device.kind === 'audioinput') {
        inputs.push({
          deviceId: device.deviceId,
          label: device.label.trim() || (device.deviceId === 'default' ? label('默认麦克风') : `${label('麦克风')} ${micIdx++}`),
        })
      } else if (device.kind === 'audiooutput') {
        outputs.push({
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
    return { inputs: fallbackInputs, outputs: fallbackOutputs }
  }
}

export async function startLivePcmMicStream(input: {
  readonly targetSampleRate: number
  readonly deviceId?: string | undefined
  readonly initialMuted?: boolean | undefined
  readonly onChunk: (pcmBase64: string, sampleRate: number) => void
  readonly onLevel?: ((rms: number) => void) | undefined
}): Promise<LivePcmMicController> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('当前环境不支持麦克风实时采集。')
  }
  const baseAudioConstraints: MediaTrackConstraints = {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  }
  let stream: MediaStream
  if (input.deviceId && input.deviceId !== 'default') {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...baseAudioConstraints,
          deviceId: { exact: input.deviceId },
        },
      })
    } catch {
      stream = await navigator.mediaDevices.getUserMedia({ audio: baseAudioConstraints })
    }
  } else {
    stream = await navigator.mediaDevices.getUserMedia({ audio: baseAudioConstraints })
  }

  const AudioCtx = window.AudioContext
    ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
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
    if (stopped || muted) {
      input.onLevel?.(0)
      return
    }
    if (channelData.length === 0) return
    input.onLevel?.(computeNormalizedRms(channelData, 4))

    const resampled = resampleFloat32Mono(channelData, sourceRate, input.targetSampleRate)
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
      await audioContext.audioWorklet.addModule(PCM_CAPTURE_WORKLET_DATA_URL)
      const workletNode = new AudioWorkletNode(audioContext, 'hbs-live-pcm-capture')
      workletNode.port.onmessage = (event: MessageEvent<unknown>) => {
        if (event.data instanceof Float32Array) {
          handleSamples(event.data)
        }
      }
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
    getStream: () => stream,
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
