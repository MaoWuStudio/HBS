// SPDX-License-Identifier: MPL-2.0
import { parseSubtitleCue } from '../../../contracts-store/src/index.ts'
import type { CompiledAudioSegment, MediaFactIndex, SubtitleCue, VerbatimWord } from '../../../contracts-store/src/index.ts'

export type WordOccurrence = Readonly<{
  clipId: string; segmentId: string; word: VerbatimWord; outputStartUs: number; outputEndUs: number
}>

export function remapWords(audio: readonly CompiledAudioSegment[], facts: ReadonlyMap<string, MediaFactIndex>, removed: ReadonlySet<string>) {
  const occurrences: WordOccurrence[] = []
  for (const segment of audio) {
    const sourceDuration = segment.sourceEndUs - segment.sourceStartUs
    if (sourceDuration <= 0) continue
    const scaledTime = (sourceUs: number) => segment.outputStartUs + Math.round(
      (sourceUs - segment.sourceStartUs) / sourceDuration * (segment.outputEndUs - segment.outputStartUs))
    for (const word of facts.get(segment.assetId)?.transcript.verbatimWords ?? []) {
      const start = Math.max(segment.sourceStartUs, word.startUs)
      const end = Math.min(segment.sourceEndUs, word.endUs)
      if (start >= end || removed.has(word.wordId)) continue
      occurrences.push({ clipId: segment.clipId, segmentId: segment.segmentId, word,
        outputStartUs: scaledTime(start), outputEndUs: scaledTime(end) })
    }
  }
  return occurrences
}

export function remapSubtitles(occurrences: readonly WordOccurrence[], audio: readonly CompiledAudioSegment[],
  facts: ReadonlyMap<string, MediaFactIndex>, styleId: string): SubtitleCue[] {
  const bySegment = Map.groupBy(occurrences, w => w.segmentId)
  const cues: SubtitleCue[] = []
  for (const segment of audio) {
    const words = bySegment.get(segment.segmentId) ?? []
    const byId = new Map(words.map(w => [w.word.wordId, w]))
    const display = facts.get(segment.assetId)?.transcript.displayWords ?? []
    const timed = display.length ? display.flatMap(d => {
      const source = d.sourceWordIds.flatMap(id => byId.get(id) ?? [])
      const first = source[0]
      if (!first) return []
      return [{ ...first, wordId: d.wordId, text: d.text, sourceIds: source.map(w => w.word.wordId),
        outputStartUs: source.reduce((a,w) => Math.min(a,w.outputStartUs),first.outputStartUs),
        outputEndUs: source.reduce((a,w) => Math.max(a,w.outputEndUs),first.outputEndUs) }]
    }) : words.filter(w => !w.word.isPause).map(w => ({ ...w, wordId: w.word.wordId, text: w.word.text, sourceIds: [w.word.wordId] }))
    for (const group of Map.groupBy(timed, w => JSON.stringify([w.word.sentenceId, w.word.speakerId])).values()) {
      group.sort((a, b) => a.outputStartUs - b.outputStartUs)
      const first = group[0]!
      const cueWords = group.map(({ wordId, text, outputStartUs, outputEndUs }) => ({ wordId, text, outputStartUs, outputEndUs }))
      const text = cueWords.map(w => w.text).reduce((result, part) =>
        /[A-Za-z0-9]$/u.test(result) && /^[A-Za-z0-9]/u.test(part) ? result + ' ' + part : result + part, '')
      cues.push({ cueId: 'cue-' + cues.length, clipId: segment.clipId, styleId, wordIds: group.flatMap(w => w.sourceIds),
        outputStartUs: first.outputStartUs, outputEndUs: group.reduce((a,w) => Math.max(a,w.outputEndUs),first.outputEndUs), words: cueWords,
        text, ...(first.word.speakerId ? { speakerId: first.word.speakerId } : {}) })
    }
  }
  return cues.sort((a, b) => a.outputStartUs - b.outputStartUs)
}

function timestamp(us: number) {
  const ms = Math.round(us / 1000)
  return [Math.floor(ms / 3600000), Math.floor(ms / 60000) % 60, Math.floor(ms / 1000) % 60]
    .map(v => String(v).padStart(2, '0')).join(':') + ',' + String(ms % 1000).padStart(3, '0')
}
export function formatSrt(input: unknown): string {
  if (!Array.isArray(input)) throw new TypeError('需要字幕列表')
  const cues = input.map(parseSubtitleCue).sort((a, b) => a.outputStartUs - b.outputStartUs)
  return cues.map((cue, i) => `${i + 1}\n${timestamp(cue.outputStartUs)} --> ${timestamp(cue.outputEndUs)}\n${cue.text}\n`).join('\n')
}
