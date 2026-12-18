// SPDX-License-Identifier: MPL-2.0
import { parseAcousticEvent, parseDualTranscript } from '../../../contracts-store/src/contracts/facts.ts'
import type { AcousticEvent, VerbatimWord } from '../../../contracts-store/src/contracts/facts.ts'
import { record, textField } from '../toolchain/process.ts'

const fillers = new Set(['嗯', '呃', '那个', '就是说', 'uh', 'um'])
const kinds = new Set(['laughter', 'applause', 'scream', 'music', 'silence', 'speech_burst'])
const normalized = (s: string) => s.trim().toLowerCase()
function micro(value: unknown, scale: number) {
  if (typeof value !== 'number' || value < 0 || !Number.isFinite(value)) throw new TypeError('词时间戳无效')
  const result = Math.round(value * scale)
  if (!Number.isSafeInteger(result)) throw new RangeError('词时间戳超出范围')
  return result
}
function array(input: unknown) {
  if (input === undefined) return []
  if (!Array.isArray(input)) throw new TypeError('词、句与声学事件应为数组')
  return input.map(v => record(v))
}
function tokens(text: string) {
  const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
  return Array.from(segmenter.segment(text), part => part.segment).filter(part => part.trim())
}

interface WordSeed { text: string; startUs: number; endUs: number; sentenceId: string; speakerId?: string }
function align(text: string, start: number, end: number, sentenceId: string, speaker?: string): WordSeed[] {
  if (end < start) throw new RangeError('句尾早于句首')
  const words = tokens(text)
  const weights = words.map(word => Array.from(word).length)
  const total = weights.reduce((a, b) => a + b, 0)
  let offset = 0
  const boundary = () => start + Number(BigInt(end - start) * BigInt(offset) / BigInt(total))
  return words.map((word, i) => {
    const startUs = boundary()
    offset += weights[i]!
    return { text: word, startUs, endUs: boundary(), sentenceId, ...(speaker ? { speakerId: speaker } : {}) }
  })
}

function markTranscript(seeds: WordSeed[], prefix: string) {
  const words = seeds.map((w, i) => ({
    ...w, sentenceId: prefix + w.sentenceId, wordId: prefix + 'w' + (i + 1), isFiller: fillers.has(normalized(w.text)),
    isRepetition: false, isPause: /^\s*$/.test(w.text)
  }))
  // Providers can split a filler or a spoken retake cue across separate timed words.
  const cues = ['不对我重说一遍', '不对我重新说一遍', '让我重说一遍']
  const phrases = [...fillers, ...cues]
  const retake = new Set<string>()
  for (let first = 0; first < words.length; first++) {
    let phrase = ''
    for (let last = first; last < words.length; last++) {
      const w = words[last]!
      if (w.speakerId !== words[first]!.speakerId || w.sentenceId !== words[first]!.sentenceId) break
      phrase += normalized(w.text)
      if (!phrases.some(candidate => candidate.startsWith(phrase))) break
      if (fillers.has(phrase) || cues.includes(phrase)) {
        for (let i = first; i <= last; i++) {
          if (fillers.has(phrase)) words[i]!.isFiller = true
          else retake.add(words[i]!.wordId)
        }
        break
      }
    }
  }
  // Detect a restarted phrase of any length, ignoring filler tokens between its two readings.
  const spoken = words.filter(w => !w.isFiller && !w.isPause && !retake.has(w.wordId))
  const seen = new Map<string, number>()
  for (let i = 0; i < spoken.length; i++) {
    const word = spoken[i]!
    const key = JSON.stringify([word.speakerId, normalized(word.text)])
    const prev = seen.get(key)
    seen.set(key, i)
    if (prev === undefined || i + (i - prev) > spoken.length) continue
    let same = true
    for (let j = 0; j < i - prev; j++) {
      const a = spoken[prev + j]!, b = spoken[i + j]!
      if (normalized(a.text) !== normalized(b.text) || a.speakerId !== b.speakerId) { same = false; break }
    }
    if (same) for (let j = prev; j < i; j++) spoken[j]!.isRepetition = true
  }
  return parseDualTranscript({
    verbatimWords: words,
    displayWords: words.filter(w => !w.isFiller && !w.isRepetition && !w.isPause && !retake.has(w.wordId))
      .map(w => ({ wordId: 'd-' + w.wordId, text: w.text, sourceWordIds: [w.wordId] }))
  })
}

function nearestWords(words: readonly VerbatimWord[], start: number, end: number) {
  const matched = words.filter(w => w.endUs > start && w.startUs < end)
  if (matched.length) return matched.map(w => w.wordId)
  let distance = Infinity, best: VerbatimWord | undefined
  for (const w of words) {
    const d = Math.max(0, start - w.endUs, w.startUs - end)
    if (d < distance) { distance = d; best = w }
  }
  return best ? [best.wordId] : []
}

function assetPrefix(assetId?: string) {
  return assetId === undefined ? '' : assetId.length + ':' + textField(assetId, '素材标识') + ':'
}

export function buildDualTranscript(input: unknown, assetId?: string) {
  const raw = record(input)
  const prefix = assetPrefix(assetId)
  const segments = array(raw.segments).map((s, i) => ({
    sentenceId: 's' + (i + 1), text: textField(s.text, '句文本'),
    startUs: micro(s.startMs, 1000), endUs: micro(s.endMs, 1000), ...(typeof s.speaker === 'string' ? { speaker: s.speaker } : {})
  }))
  const events = [...array(raw.acousticEvents)]
  const words = array(raw.words)
  const seeds: WordSeed[] = []
  if (words.length) {
    let segmentIndex = 0
    for (const w of words) {
      const text = textField(w.word, '转写词')
      const startUs = micro(w.startMs, 1000), endUs = micro(w.endMs, 1000)
      if (endUs < startUs) throw new RangeError('词尾早于词首')
      const inline = /^<\|([^|]+)\|>$/.exec(text)
      if (inline) { events.push({ kind: inline[1], startMs: w.startMs, endMs: w.endMs }); continue }
      while (segmentIndex + 1 < segments.length && segments[segmentIndex]!.endUs <= startUs) segmentIndex++
      const segment = segments[segmentIndex]
      const speaker = typeof w.speaker === 'string' ? w.speaker : segment?.speaker
      seeds.push({ text, startUs, endUs, sentenceId: segment?.sentenceId ?? 's1', ...(speaker ? { speakerId: speaker } : {}) })
    }
  } else for (const s of segments) seeds.push(...align(s.text, s.startUs, s.endUs, s.sentenceId, s.speaker))
  if (!words.length && !segments.length && typeof raw.text === 'string' && raw.text.trim()) {
    throw new Error('转写缺少词或句时间，无法生成有时间锚点的逐字稿')
  }
  const transcript = markTranscript(seeds, prefix)
  const acousticEvents: AcousticEvent[] = []
  const unmappedAcousticEvents: { raw: Record<string, unknown>; wordIds: readonly string[] }[] = []
  for (const [i, event] of events.entries()) {
    const kind = normalized(textField(event.kind, '声学事件')).replace(/^<\|(.+)\|>$/, '$1')
    const startMs = event.startMs ?? event.endMs
    const timed = startMs !== undefined
    const start = timed ? micro(startMs, 1000) : 0
    const end = timed ? micro(event.endMs ?? startMs, 1000) : 0
    if (end < start) throw new RangeError('声学事件区间无效')
    const wordIds = timed ? nearestWords(transcript.verbatimWords, start, end) : []
    if (!kinds.has(kind) || !timed) { unmappedAcousticEvents.push({ raw: { ...event }, wordIds }); continue }
    acousticEvents.push(parseAcousticEvent({
      id: prefix + 'event-' + (i + 1), kind, startUs: start, endUs: end,
      confidence: event.confidence ?? 1, wordIds
    }))
  }
  return { transcript, acousticEvents, unmappedAcousticEvents }
}

export function alignTtsSentences(input: unknown, assetId?: string) {
  const sentences = array(input)
  const seeds: WordSeed[] = []
  let cursor = 0
  for (const s of sentences) {
    const start = cursor
    const duration = micro(s.durationUs, 1)
    const sentenceId = textField(s.sentenceId, '句标识')
    const text = textField(s.text, '句文本')
    const timings = array(s.wordTimings)
    if (timings.length) {
      let last = 0
      let char = 0
      for (const w of timings) {
        const startUs = w.startUs === undefined ? micro(w.startMs, 1000) : micro(w.startUs, 1)
        const endUs = w.endUs === undefined ? micro(w.endMs, 1000) : micro(w.endUs, 1)
        if (startUs < last || endUs < startUs || endUs > duration) throw new RangeError('TTS 词时间超出句区间')
        const token = textField(w.text ?? w.word, 'TTS 词')
        const offset = text.toLowerCase().indexOf(token.toLowerCase(), char)
        if (offset < 0) throw new Error('TTS 实际词时标与该句已知文本不匹配')
        seeds.push(...align(text.slice(char,offset),start + last,start + startUs,sentenceId))
        seeds.push({ text: text.slice(offset,offset+token.length), sentenceId, startUs: start + startUs, endUs: start + endUs })
        char = offset + token.length
        last = endUs
      }
      seeds.push(...align(text.slice(char),start + last,start + duration,sentenceId))
    } else seeds.push(...align(text, start, start + duration, sentenceId))
    cursor = micro(start + duration + micro(s.breathPauseUs ?? 0, 1), 1)
  }
  return markTranscript(seeds, assetPrefix(assetId))
}
