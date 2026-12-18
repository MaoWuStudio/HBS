// SPDX-License-Identifier: MPL-2.0
import { z } from 'zod'
import { frameIndexToUs, parseCompiledTimeline, parseEditIntent, parseMediaFactIndex, parseRationalRate,
  RATE_30, usToAudioSampleSpan, usToNearestFrame } from '../../../contracts-store/src/index.ts'
import type { CompiledAudioSegment, CompiledTimeline, CompiledVideoSegment, EditIntent, MediaFactIndex, TimelineSegmentSource } from '../../../contracts-store/src/index.ts'
import { duckingEnvelope } from './audioDuckingEnvelope.ts'
import { morphSmoother } from './morphSmoother.ts'
import { microseconds } from './speechGuard.ts'
import { remapSubtitles, remapWords } from './subtitleRemapper.ts'
import { assetDuration, layoutOverlays } from './wordAnchoredOverlay.ts'

const optionsSchema = z.strictObject({
  fpsRate: z.unknown().optional(), sampleRate: z.int().positive().default(48_000),
  width: z.int().positive().optional(), height: z.int().positive().optional(),
  minCutUs: microseconds.default(0), minClipUs: microseconds.default(0),
  preGuardUs: microseconds.default(90_000), postGuardUs: microseconds.default(120_000),
})
type Options = z.output<typeof optionsSchema>
type Run = Pick<TimelineSegmentSource, 'assetId' | 'sourceStartUs' | 'sourceEndUs' | 'speed'>
export function sameRun(prev: Run, curr: Run) {
  return prev.assetId === curr.assetId && prev.speed === curr.speed && Math.abs(curr.sourceStartUs - prev.sourceEndUs) <= 1000
}

function retained(clip: TimelineSegmentSource, fact: MediaFactIndex | undefined, removed: ReadonlySet<string>, options: Options) {
  const words = (fact?.transcript.verbatimWords ?? []).filter(w => w.endUs > clip.sourceStartUs && w.startUs < clip.sourceEndUs)
    .sort((a, b) => a.startUs - b.startUs)
  const spans = []
  let pos = clip.sourceStartUs
  for (let i = 0; i < words.length; i++) {
    const first = words[i]!
    if (!removed.has(first.wordId)) continue
    const prev = words[i - 1]
    while (i + 1 < words.length && removed.has(words[i + 1]!.wordId)) i++
    const next = words[i + 1]
    // Keep breaths beside surviving speech, but never retain part of an explicitly removed word.
    const left = prev ? Math.min(first.startUs, prev.endUs + options.postGuardUs) : clip.sourceStartUs
    if (left > pos) spans.push({ startUs: pos, endUs: Math.min(left, clip.sourceEndUs) })
    pos = Math.max(pos, next ? Math.max(words[i]!.endUs, next.startUs - options.preGuardUs) : clip.sourceEndUs)
  }
  if (pos < clip.sourceEndUs) spans.push({ startUs: pos, endUs: clip.sourceEndUs })
  return morphSmoother(spans, options.minCutUs, options.minClipUs)
}

type MutableAudio = { -readonly [K in keyof CompiledAudioSegment]: CompiledAudioSegment[K] }
function adjustAudioCut(left: MutableAudio, right: MutableAudio, offset: number, facts: ReadonlyMap<string, MediaFactIndex>) {
  const a = left.speed ?? 1
  const b = right.speed ?? 1
  const limit = assetDuration(facts.get(left.assetId), 'audio') ?? left.sourceEndUs
  const shift = offset < 0 ? -Math.min(-offset, left.outputEndUs - left.outputStartUs, Math.floor(right.sourceStartUs / b))
    : Math.min(offset, right.outputEndUs - right.outputStartUs, Math.max(0, Math.floor((limit - left.sourceEndUs) / a)))
  left.outputEndUs += shift
  right.outputStartUs += shift
  left.sourceEndUs += Math.round(shift * a)
  right.sourceStartUs += Math.round(shift * b)
}

const dimensions = { '16:9': [1920,1080], '9:16': [1080,1920], '9:16_dual': [1080,1920], '4:3': [1440,1080], '1:1': [1080,1080] } as const

function compileSpine(intent: EditIntent, facts: ReadonlyMap<string, MediaFactIndex>, options: Options) {
  const video: CompiledVideoSegment[] = []
  const audio: MutableAudio[] = []
  const removed = new Set(intent.removedWordIds)
  const fpsRate = parseRationalRate(options.fpsRate ?? RATE_30)
  const clips = new Map(intent.clips.map(c => [c.clipId, c]))
  if (clips.size !== intent.clips.length) throw new Error('同一时间线中的 clipId 必须唯一')
  const warnings: CompiledTimeline['warnings'][number][] = []
  const seams: CompiledTimeline['seams'][number][] = []
  const seamByPair = new Map(intent.seams.map(s => [JSON.stringify([s.leftClipId, s.rightClipId]), s]))
  let endUs = 0
  for (const clip of intent.clips) {
    if (clip.status !== 'ready') throw new Error('片段等待素材就绪：' + clip.clipId)
    const fact = facts.get(clip.assetId)
    if (!fact) throw new Error('缺少素材事实：' + clip.assetId)
    const duration = assetDuration(fact)
    if (duration !== undefined && clip.sourceEndUs > duration) throw new Error('片段超出素材时长：' + clip.clipId)
    for (const range of retained(clip, fact, removed, options)) {
      const outputStartUs = endUs
      endUs += Math.round((range.endUs - range.startUs) / clip.speed)
      if (endUs === outputStartUs) continue
      const fields = { assetId: clip.assetId, clipId: clip.clipId, sourceStartUs: range.startUs, sourceEndUs: range.endUs,
        outputStartUs, outputEndUs: endUs, speed: clip.speed }
      const prev = video.at(-1)
      const continuous = !!prev && sameRun({ ...prev, speed: prev.speed ?? 1 }, fields)
      const push = endUs - outputStartUs > 5_000_000 && clip.cameraPreset === 'none' &&
        fact.signals.roiMotion.length > 0 && fact.signals.roiMotion.every(v => v === 0)
      const effects = { lutId: clip.lutId, lutIntensity: clip.lutIntensity, exposure: clip.exposure, contrast: clip.contrast,
        temperature: clip.temperature, cameraPreset: push ? 'slow_push' : clip.cameraPreset, zoomScale: push ? 1.08 : clip.zoomScale,
        ...(clip.chromaKey ? { chromaKey: clip.chromaKey } : {}),
        ...(clip.dualScreenSplitRatio !== undefined ? { dualScreenSplitRatio: clip.dualScreenSplitRatio } : {}) }
      video.push({ ...fields, segmentId: 'video-' + video.length, sameRunWithPrev: continuous, trackIndex: 0, effects })
      const row: MutableAudio = { ...fields, segmentId: 'audio-' + audio.length, startSample: 0, endSample: 0,
        fadeInUs: clip.fadeInUs ?? 5000, fadeOutUs: clip.fadeOutUs ?? 8000, skipFadeIn: continuous,
        skipFadeOut: false, muted: clip.muted, voiceDenoise: clip.voiceDenoise, volumeDb: clip.volumeDb }
      const lastAudio = audio.at(-1)
      if (prev && lastAudio) {
        lastAudio.skipFadeOut = continuous
        const specified = seamByPair.get(JSON.stringify([prev.clipId, clip.clipId]))
        const seam = specified ?? { seamId: 'cut-' + video.length, kind: 'hard' as const, leftClipId: prev.clipId,
          rightClipId: clip.clipId, offsetUs: 0, preGuardUs: options.preGuardUs, postGuardUs: options.postGuardUs }
        seams.push({ ...seam, outputTimeUs: outputStartUs })
        if (seam.kind === 'j_cut' || seam.kind === 'l_cut') {
          adjustAudioCut(lastAudio, row, (seam.kind === 'j_cut' ? -1 : 1) * Math.abs(seam.offsetUs), facts)
        }
        if (!continuous) {
          const first = fact.transcript.verbatimWords.find(w => !w.isPause && w.endUs > range.startUs && w.startUs < range.endUs)
          const margin = Math.min(seam.preGuardUs, first ? Math.max(0, first.startUs - range.startUs) : seam.preGuardUs)
          if (margin < 60_000) warnings.push({ code: 'tight_speech_guard', seamId: seam.seamId, outputTimeUs: outputStartUs, actualMarginUs: margin })
        }
      }
      audio.push(row)
    }
  }
  // Quantize only the final endpoint. Hundreds of independent cut roundings must not change the running time.
  const finalVideo = video.at(-1)
  const finalAudio = audio.at(-1)
  if (finalVideo && finalAudio) {
    const frames = Math.max(1, usToNearestFrame(endUs, fpsRate))
    const quantized = frameIndexToUs(frames, fpsRate)
    if (quantized >= finalVideo.outputStartUs && quantized >= finalAudio.outputStartUs) {
      endUs = quantized
      video[video.length - 1] = { ...finalVideo, outputEndUs: endUs }
      finalAudio.outputEndUs = endUs
    } else {
      endUs = frameIndexToUs(frames + 1, fpsRate)
      video[video.length - 1] = { ...finalVideo, outputEndUs: endUs }
      finalAudio.outputEndUs = endUs
    }
  }
  for (const a of audio) {
    const span = usToAudioSampleSpan(a.outputStartUs, a.outputEndUs, options.sampleRate)
    a.startSample = span.startSample
    a.endSample = span.endSample
  }
  return { video, audio, endUs, seams, warnings, fpsRate, removed }
}

export function compileTimeline(input: unknown, factInput: unknown, optionsInput: unknown = {}): CompiledTimeline {
  const intent = parseEditIntent(input)
  if (!Array.isArray(factInput)) throw new TypeError('需要素材事实列表')
  const list = factInput.map(parseMediaFactIndex)
  const facts = new Map(list.map(f => [f.assetId, f]))
  if (facts.size !== list.length) throw new Error('素材事实标识重复')
  const options = optionsSchema.parse(optionsInput)
  const spine = compileSpine(intent, facts, options)
  const words = remapWords(spine.audio, facts, spine.removed)
  const subtitles = remapSubtitles(words, spine.audio, facts, intent.captionStyle)
  const layered = layoutOverlays(intent.overlays, words, facts, spine.removed, spine.endUs)
  const speech = []
  const segmentsWithLegacySpeech = new Set<string>()
  for (const a of spine.audio) {
    if (a.muted || a.sourceEndUs <= a.sourceStartUs) continue
    const fact = facts.get(a.assetId)
    if (!fact) continue
    const vad = fact.signals.speechSpansUs
    if (vad === undefined) segmentsWithLegacySpeech.add(a.segmentId)
    const scale = (a.outputEndUs - a.outputStartUs) / (a.sourceEndUs - a.sourceStartUs)
    for (const event of vad ?? fact.acousticEvents.filter(e => e.kind === 'speech_burst')) {
      const start = Math.max(event.startUs, a.sourceStartUs)
      const end = Math.min(event.endUs, a.sourceEndUs)
      if (end > start) speech.push({ startUs: a.outputStartUs + Math.round((start - a.sourceStartUs) * scale),
        endUs: a.outputStartUs + Math.round((end - a.sourceStartUs) * scale) })
    }
  }
  for (const w of words) {
    if (segmentsWithLegacySpeech.has(w.segmentId) && !w.word.isPause) {
      speech.push({ startUs: w.outputStartUs, endUs: w.outputEndUs })
    }
  }
  const audio = [...spine.audio]
  for (const [i, track] of intent.bgmTracks.entries()) {
    if (!facts.has(track.assetId)) throw new Error('缺少背景音乐素材：' + track.assetId)
    const end = Math.min(track.endUs, spine.endUs)
    if (end <= track.startUs) continue
    const span = usToAudioSampleSpan(track.startUs, end, options.sampleRate)
    audio.push({ segmentId: 'music-' + i, clipId: 'music-' + i, assetId: track.assetId, sourceStartUs: 0,
      sourceEndUs: end - track.startUs, outputStartUs: track.startUs, outputEndUs: end,
      startSample: span.startSample, endSample: span.endSample, fadeInUs: 0, fadeOutUs: 0, skipFadeIn: true,
      skipFadeOut: true, volumeDb: track.volumeDb, duckingKeyframes: duckingEnvelope(speech, track.startUs, end) })
  }
  const [width, height] = dimensions[intent.aspect]
  return parseCompiledTimeline({ projectId: intent.projectId, intentRevision: intent.revision, totalDurationUs: spine.endUs,
    fpsRate: spine.fpsRate, sampleRate: options.sampleRate, width: options.width ?? width, height: options.height ?? height,
    aspect: intent.aspect, videoSegments: [...spine.video, ...layered.video], audioSegments: audio, subtitles,
    overlays: layered.overlays, seams: spine.seams, warnings: [...spine.warnings, ...layered.warnings] })
}
