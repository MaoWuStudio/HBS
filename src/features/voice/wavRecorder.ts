// SPDX-License-Identifier: MPL-2.0
import { classifyLiveAudioCaptureProfile } from './audioDeviceProfile'

const TARGET_SAMPLE_RATE = 16_000

export interface ActiveWavRecording {
  readonly stop: () => Promise<{ wavBase64: string; durationMs: number; sampleCount: number }>
  readonly cancel: () => void
}

export function resampleFloat32Mono(
  input: Float32Array,
  sourceRate: number,
  targetRate = TARGET_SAMPLE_RATE,
): Float32Array {
  if (input.length === 0 || sourceRate <= 0 || targetRate <= 0 || sourceRate === targetRate) {
    return input
  }
  const ratio = sourceRate / targetRate
  const outputLength = Math.max(1, Math.round(input.length / ratio))
  const output = new Float32Array(outputLength)
  for (let i = 0; i < outputLength; i += 1) {
    const start = Math.floor(i * ratio)
    const end = Math.min(input.length, Math.max(start + 1, Math.floor((i + 1) * ratio)))
    let sum = 0
    for (let j = start; j < end; j += 1) {
      sum += input[j]!
    }
    output[i] = sum / (end - start)
  }
  return output
}

export function encodeMonoWav16(samples: Float32Array, sampleRate = TARGET_SAMPLE_RATE): Uint8Array {
  const dataLength = samples.length * 2
  const buffer = new ArrayBuffer(44 + dataLength)
  const view = new DataView(buffer)
  const writeAscii = (offset: number, value: string) => {
    for (let i = 0; i < value.length; i += 1) {
      view.setUint8(offset + i, value.charCodeAt(i))
    }
  }
  writeAscii(0, 'RIFF')
  view.setUint32(4, 36 + dataLength, true)
  writeAscii(8, 'WAVE')
  writeAscii(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  writeAscii(36, 'data')
  view.setUint32(40, dataLength, true)

  let offset = 44
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!))
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
    view.setInt16(offset, int16, true)
    offset += 2
  }
  return new Uint8Array(buffer)
}

export function encodeMonoPcm16(samples: Float32Array): Uint8Array {
  const buffer = new ArrayBuffer(samples.length * 2)
  const view = new DataView(buffer)
  for (let i = 0; i < samples.length; i += 1) {
    const clamped = Math.max(-1, Math.min(1, samples[i]!))
    const int16 = clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff)
    view.setInt16(i * 2, int16, true)
  }
  return new Uint8Array(buffer)
}

export interface StartWavRecordingOptions {
  readonly signal?: AbortSignal
  readonly deviceId?: string | undefined
  readonly onLevel?: ((rms: number) => void) | undefined
  readonly onPcm16Chunk?: ((pcmBase64: string, sampleRate: number) => void) | undefined
}

export async function startWavRecording(options: StartWavRecordingOptions = {}): Promise<ActiveWavRecording> {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
    throw new Error('当前环境不支持麦克风录音。')
  }
  options.signal?.throwIfAborted()
  const baseAudioConstraints: MediaTrackConstraints = {
    channelCount: 1,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
  }
  let stream: MediaStream
  if (options.deviceId && options.deviceId !== 'default') {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          ...baseAudioConstraints,
          deviceId: { exact: options.deviceId },
        },
      })
    } catch {
      options.signal?.throwIfAborted()
      stream = await navigator.mediaDevices.getUserMedia({ audio: baseAudioConstraints })
    }
  } else {
    stream = await navigator.mediaDevices.getUserMedia({ audio: baseAudioConstraints })
  }

  const grantedTrack = stream.getAudioTracks?.()[0]
  if (grantedTrack?.label) {
    const profile = classifyLiveAudioCaptureProfile({ inputLabel: grantedTrack.label, outputLabel: '耳机' })
    if (!profile.noiseSuppression || !profile.autoGainControl) {
      void grantedTrack.applyConstraints?.({
        echoCancellation: false,
        noiseSuppression: profile.noiseSuppression,
        autoGainControl: profile.autoGainControl,
      }).catch(() => {})
    }
  }

  // Permission may arrive after a session switch or a cancelled hold. Release the
  // tracks even if context construction/resume fails before we have a recorder.
  let context: AudioContext | undefined
  const release = () => {
    for (const track of stream.getTracks()) {
      try { track.stop() } catch { /* The device may already have gone away. */ }
    }
    void context?.close().catch(() => {})
  }
  try {
    options.signal?.throwIfAborted()
    const AudioCtx = window.AudioContext
      ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext
    if (!AudioCtx) throw new Error('当前环境不支持 Web Audio 音频编码。')
    context = new AudioCtx()
    if (context.state === 'suspended') {
      options.signal?.addEventListener('abort', release, { once: true })
      await context.resume()
      options.signal?.throwIfAborted()
    }
    return connectRecorder(stream, context, options)
  } catch (error) {
    if (!options.signal?.aborted || !context) release()
    throw error
  } finally {
    options.signal?.removeEventListener('abort', release)
  }
}

function connectRecorder(stream: MediaStream, audioContext: AudioContext, options: StartWavRecordingOptions): ActiveWavRecording {
  const sourceRate = audioContext.sampleRate || 48_000
  const sourceNode = audioContext.createMediaStreamSource(stream)
  const processorNode = audioContext.createScriptProcessor(2048, 1, 1)
  const muteGain = audioContext.createGain()
  muteGain.gain.value = 0

  const chunks: Float32Array[] = []
  let totalInputSamples = 0
  const startedAt = Date.now()
  let cleanedUp = false

  processorNode.onaudioprocess = (event) => {
    if (cleanedUp) return
    const channelData = event.inputBuffer.getChannelData(0)
    if (channelData.length === 0) return
    const copy = new Float32Array(channelData.length)
    copy.set(channelData)
    chunks.push(copy)
    totalInputSamples += copy.length
    if (options.onLevel) {
      let sumSquares = 0
      for (let i = 0; i < channelData.length; i += 1) {
        const sample = channelData[i]!
        sumSquares += sample * sample
      }
      const rms = Math.sqrt(sumSquares / channelData.length)
      options.onLevel(Math.min(1, rms * 4.5))
    }
    if (options.onPcm16Chunk) {
      const resampled = resampleFloat32Mono(copy, sourceRate, TARGET_SAMPLE_RATE)
      const pcmBytes = encodeMonoPcm16(resampled)
      options.onPcm16Chunk(pcmBytes.toBase64(), TARGET_SAMPLE_RATE)
    }
  }

  sourceNode.connect(processorNode)
  processorNode.connect(muteGain)
  muteGain.connect(audioContext.destination)

  const cleanup = async () => {
    if (cleanedUp) return
    cleanedUp = true
    options.signal?.removeEventListener('abort', cancel)
    processorNode.onaudioprocess = null
    try {
      sourceNode.disconnect()
      processorNode.disconnect()
      muteGain.disconnect()
    } catch {
      // Ignore node disconnect errors during teardown.
    }
    for (const track of stream.getTracks()) {
      try {
        track.stop()
      } catch {
        // Ignore stopped track errors.
      }
    }
    await audioContext.close().catch(() => {})
  }

  const cancel = () => { void cleanup() }
  options.signal?.addEventListener('abort', cancel, { once: true })
  return {
    stop: async () => {
      const durationMs = Math.max(0, Date.now() - startedAt)
      await cleanup()
      const merged = new Float32Array(totalInputSamples)
      let cursor = 0
      for (const chunk of chunks) {
        merged.set(chunk, cursor)
        cursor += chunk.length
      }
      const resampled = resampleFloat32Mono(merged, sourceRate, TARGET_SAMPLE_RATE)
      const wavBytes = encodeMonoWav16(resampled, TARGET_SAMPLE_RATE)
      return {
        wavBase64: wavBytes.toBase64(),
        durationMs,
        sampleCount: resampled.length,
      }
    },
    cancel,
  }
}
