// SPDX-License-Identifier: MPL-2.0
import type { HbsModalitySttRequest, HbsModalitySttResult } from '@hongbaoshu/frontend-api/plugin'

function object(raw: unknown): raw is Record<string, unknown> {
  return typeof raw === 'object' && raw !== null && !Array.isArray(raw)
}

export function transcriptionOptions(input: Record<string, unknown>) {
  const { timestamps, language, prompt, vocabulary } = input
  if (timestamps !== undefined && timestamps !== 'none' && timestamps !== 'segment' && timestamps !== 'word')
    throw new Error('invalid_transcription_timestamps')
  if ((language !== undefined && typeof language !== 'string') || (prompt !== undefined && typeof prompt !== 'string')
    || (vocabulary !== undefined && (!Array.isArray(vocabulary) || !vocabulary.every(v => typeof v === 'string'))))
    throw new Error('invalid_transcription_options')
  const hint = [prompt, vocabulary?.join(', ')].filter(Boolean).join('\n')
  return {
    ...(timestamps && { timestamps: timestamps as HbsModalitySttRequest['timestamps'] }),
    ...(language && { language }),
    ...(hint && { prompt: hint }),
  }
}

function time(value: unknown) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('invalid_transcription_time')
  return value
}

function timing(item: Record<string, unknown>) {
  const startMs = time(item.startMs), endMs = time(item.endMs)
  if (endMs < startMs) throw new Error('invalid_transcription_time')
  if (item.speaker !== undefined && typeof item.speaker !== 'string') throw new Error('invalid_transcription_speaker')
  return { startMs, endMs, ...(item.speaker !== undefined && { speaker: item.speaker }) }
}

function rows(value: unknown) {
  if (value === undefined) return
  if (!Array.isArray(value) || !value.every(object)) throw new Error('invalid_transcription_output')
  return value
}

/** Only normalized milliseconds cross the capability boundary. A text-only
 * response is valid for dictation, but cannot satisfy a subtitle request. */
export function parseTranscription(value: unknown, timestamps?: unknown): HbsModalitySttResult {
  if (!object(value) || typeof value.text !== 'string' ||
    (value.language !== undefined && typeof value.language !== 'string')) throw new Error('invalid_transcription_output')
  const segments = rows(value.segments)?.map(item => {
    if (typeof item.text !== 'string' || !item.text.trim()) throw new Error('invalid_transcription_segment')
    return { text: item.text, ...timing(item) }
  })
  const words = rows(value.words)?.map(item => {
    if (typeof item.word !== 'string' || !item.word.trim()) throw new Error('invalid_transcription_word')
    return { word: item.word, ...timing(item) }
  })
  const acousticEvents = rows(value.acousticEvents)?.map(item => {
    if (typeof item.kind !== 'string' || !item.kind.trim()) throw new Error('invalid_transcription_event')
    const startMs = item.startMs === undefined ? undefined : time(item.startMs)
    const endMs = item.endMs === undefined ? undefined : time(item.endMs)
    if (startMs !== undefined && endMs !== undefined && endMs < startMs) throw new Error('invalid_transcription_time')
    return { kind: item.kind, ...(startMs !== undefined && { startMs }), ...(endMs !== undefined && { endMs }) }
  })
  if ((timestamps === 'segment' && !segments?.length) || (timestamps === 'word' && !words?.length))
    throw new Error('missing_transcription_timeline')
  return {
    text: value.text,
    ...(value.language && { language: value.language }),
    ...(segments && { segments }), ...(words && { words }), ...(acousticEvents && { acousticEvents }),
  }
}
