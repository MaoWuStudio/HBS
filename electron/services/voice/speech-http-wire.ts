// SPDX-License-Identifier: MPL-2.0
import type { VoiceTranscribeRequestDto } from '@shared/contracts/voiceRouting'
import { parseTranscription } from './transcription-contract'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

type Timestamps = VoiceTranscribeRequestDto['timestamps']
export type TranscriptionProtocol = 'compatible' | 'deepseek' | 'audio.cpp'

/** File ownership, credentials and the base endpoint stay in the host. */
export function transcriptionForm(file: Blob, input: {
  protocol: TranscriptionProtocol
  fileName: string
  model: string
  timestamps?: Timestamps
  language?: string
  prompt?: string
}) {
  const body = new FormData()
  body.append('file', file, input.fileName)
  if (input.protocol === 'deepseek') return { body, suffix: '' }
  body.append('model', input.model)
  const timing = input.timestamps === 'word' || input.timestamps === 'segment' ? input.timestamps : undefined
  if (input.protocol === 'compatible') {
    body.append('response_format', timing ? 'verbose_json' : 'json')
    if (timing) body.append('timestamp_granularities[]', timing)
  }
  if (input.language?.trim()) body.append('language', input.language.trim())
  if (input.prompt?.trim()) body.append('prompt', input.prompt.trim())
  return { body, suffix: timing && input.protocol === 'audio.cpp' ? '/details' : '' }
}

export function transcriptionDetails(payload: unknown, text: string, timestamps?: Timestamps, sampleOffsets = false) {
  const required = timestamps === 'word' || timestamps === 'segment'
  const ms = (milliseconds: unknown, seconds: unknown) => {
    if (milliseconds !== undefined) return typeof milliseconds === 'number' ? milliseconds : NaN
    return typeof seconds === 'number' && seconds >= 0 ? Math.round(seconds * 1000) : NaN
  }
  // audio.cpp reports offsets in the response's timebase, independent of the uploaded WAV.
  const sampleRate = isRecord(payload) ? payload.sample_rate : undefined
  const sampleMs = (offset: unknown) => typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0
    && typeof sampleRate === 'number' && Number.isSafeInteger(sampleRate) && sampleRate > 0
    ? Math.round(offset * 1000 / sampleRate) : NaN
  const entries = (value: unknown) => Array.isArray(value) ? value.flatMap(item => {
    if (!isRecord(item)) return []
    const startMs = sampleOffsets ? sampleMs(item.start_sample) : ms(item.startMs, item.start)
    const endMs = sampleOffsets ? sampleMs(item.end_sample) : ms(item.endMs, item.end)
    if (sampleOffsets && typeof item.end_sample === 'number' && typeof item.start_sample === 'number'
      && item.end_sample < item.start_sample) return []
    if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || startMs < 0 || endMs < startMs ||
      (item.speaker !== undefined && typeof item.speaker !== 'string')) return []
    return [{ item, startMs, endMs, ...(typeof item.speaker === 'string' && { speaker: item.speaker }) }]
  }) : []
  const words = entries(isRecord(payload) && payload.words).flatMap(({ item, ...time }) => typeof item.word === 'string' ? [{ word: item.word, ...time }] : [])
  const segments = entries(isRecord(payload) && payload.segments).flatMap(({ item, ...time }) => typeof item.text === 'string' ? [{ text: item.text, ...time }] : [])
  const reported = isRecord(payload) && Array.isArray(payload.acousticEvents) ? payload.acousticEvents.flatMap(item =>
    isRecord(item) && typeof item.kind === 'string' ? [{ kind: item.kind,
      ...(typeof item.startMs === 'number' && item.startMs >= 0 && { startMs: item.startMs }),
      ...(typeof item.endMs === 'number' && item.endMs >= 0 && { endMs: item.endMs }) }] : []) : []
  const acousticEvents = reported.length ? reported : [...text.matchAll(/<\|(LAUGHTER|APPLAUSE|MUSIC)\|>/gu)].map(match => ({ kind: match[1]! }))
  const details = { ...(words.length && { words }), ...(segments.length && { segments }), ...(acousticEvents.length && { acousticEvents }) }
  if (required) {
    // Reject a partial timeline even if some entries survived decoding.
    const list = isRecord(payload) && (timestamps === 'segment' ? payload.segments : payload.words)
    if (Array.isArray(list) && list.length !== (timestamps === 'segment' ? segments : words).length)
      throw new Error('invalid_transcription_time')
    parseTranscription({ text, ...details }, timestamps)
  }
  return details
}

export function decodeTranscription(payload: unknown, protocol: TranscriptionProtocol, timestamps?: Timestamps) {
  if (isRecord(payload) && payload.error) throw new Error('voice_invalid_response')
  const text = isRecord(payload) && typeof payload.text === 'string' ? payload.text.trim()
    : protocol === 'compatible' && typeof payload === 'string' ? payload.trim() : undefined
  if (text === undefined) throw new Error('voice_invalid_response')
  if (protocol === 'deepseek') {
    const duration = isRecord(payload) && payload.duration_ms
    return { text, ...(typeof duration === 'number' && Number.isFinite(duration) && { durationMs: Math.max(0, Math.round(duration)) }) }
  }
  const timing = isRecord(payload) && payload.timing
  const duration = protocol === 'audio.cpp' && isRecord(timing) && timing.audio_duration_ms
  return {
    text, ...transcriptionDetails(payload, text, timestamps, protocol === 'audio.cpp'),
    ...(typeof duration === 'number' && Number.isFinite(duration) && duration >= 0 && { durationMs: Math.round(duration) }),
  }
}

type SpeechOptions =
  | { protocol: 'official'; voice: string; directions: string }
  | { protocol: 'compatible'; voice: string; voiceProfileId?: string; referenceText?: string; referenceAudioPath?: string }
  | { protocol: 'audio.cpp'; voice?: string; referenceText?: string; referenceAudioPath?: string; language?: string; styleHint?: string }

/** Map only the fields supported by this deployment. Never spread the original IPC payload. */
export function speechBody(input: { model: string; text: string; speed?: number }, options: SpeechOptions) {
  const common = { model: input.model, input: input.text, speed: input.speed }
  switch (options.protocol) {
    case 'official':
      return { ...common, voice: options.voice, ...(options.directions && { instructions: options.directions }) }
    case 'compatible':
      return { ...common, voice: options.voice, voiceProfileId: options.voiceProfileId,
        referenceText: options.referenceText, referenceAudioPath: options.referenceAudioPath }
    case 'audio.cpp':
      return { ...common, ...(options.referenceAudioPath ? { voice_ref: options.referenceAudioPath } : { voice: options.voice }),
        reference_text: options.referenceText, language: options.language, instructions: options.styleHint }
  }
}

export function decodeSpeechEnvelope(data: unknown) {
  if (!isRecord(data) || data.error || typeof data.audioBase64 !== 'string' || !data.audioBase64.trim()
    || typeof data.mimeType !== 'string' || !data.mimeType.trim()) throw new Error('语音响应无效。')
  return { audioBase64: data.audioBase64, mimeType: data.mimeType, wordTimings: transcriptionDetails({ words: data.wordTimings }, '').words }
}
