// SPDX-License-Identifier: MPL-2.0
import type { CompiledTimeline, CompiledVideoSegment, MediaFactIndex, WordAnchoredBrollOverlay } from '../../../contracts-store/src/index.ts'
import type { WordOccurrence } from './subtitleRemapper.ts'

type Fit = WordAnchoredBrollOverlay['fitMode']
type Range = { startUs: number; endUs: number }
export function assetDuration(fact: MediaFactIndex | undefined, kind?: string) {
  const streams = fact?.streams.filter(s => !kind || s.kind === kind) ?? []
  return streams.reduce<number | undefined>((previous, stream) => stream.durationUs === undefined
    ? previous : Math.max(previous ?? 0, stream.durationUs), undefined)
}

function fitSlices(source: Range, duration: number, alternative: Range) {
  const available = source.endUs - source.startUs
  const mode: Fit = available >= duration ? 'trim' : available >= duration * 0.8 ? 'slow_0_8x' : 'split_pair'
  function slice(range: Range, length: number, speed: number) {
    const used = Math.round(length * speed)
    const startUs = range.startUs + Math.floor((range.endUs - range.startUs - used) / 2)
    return { startUs, endUs: startUs + used, length, speed }
  }
  if (mode !== 'split_pair' || duration < 2) return { mode, slices: [slice(source, duration, mode === 'slow_0_8x' ? 0.8 : 1)] }
  const first = Math.ceil(duration / 2)
  return { mode, slices: [slice(source, first, Math.min(1, available / first)),
    slice(alternative, duration - first, Math.min(1, (alternative.endUs - alternative.startUs) / (duration - first)))] }
}

export function layoutOverlays(overlays: readonly WordAnchoredBrollOverlay[], words: readonly WordOccurrence[],
  facts: ReadonlyMap<string, MediaFactIndex>, removed: ReadonlySet<string>, duration: number) {
  const compiled: CompiledTimeline['overlays'][number][] = []
  const video: CompiledVideoSegment[] = []
  const warnings: CompiledTimeline['warnings'][number][] = []
  const seenWords = new Set<string>()
  for (const fact of facts.values()) for (const word of fact.transcript.verbatimWords) seenWords.add(word.wordId)
  const ordered = [...words].sort((a, b) => a.outputStartUs - b.outputStartUs)
  for (const [index, overlay] of overlays.entries()) {
    const starts = ordered.filter(w => w.word.wordId === overlay.anchorStartWordId)
    const ends = ordered.filter(w => w.word.wordId === overlay.anchorEndWordId)
    const ranges = starts.flatMap((word, i) => {
      const following = starts[i + 1]
      const end = ends.find(w => w.outputEndUs >= word.outputEndUs && (!following || w.outputStartUs < following.outputStartUs))
      return end ? [{ startUs: word.outputStartUs, endUs: end.outputEndUs }] : []
    })
    if (!ranges.length && ![overlay.anchorStartWordId, overlay.anchorEndWordId].some(id => seenWords.has(id) || removed.has(id))) {
      const endUs = Math.min(duration, overlay.fallbackEndUs)
      if (endUs > overlay.fallbackStartUs) ranges.push({ startUs: overlay.fallbackStartUs, endUs })
    }
    if (!ranges.length) warnings.push({ code: 'overlay_anchor_removed', overlayId: overlay.overlayId })
    for (const [n, range] of ranges.entries()) {
      const length = range.endUs - range.startUs
      const fact = overlay.assetId ? facts.get(overlay.assetId) : undefined
      const available = assetDuration(fact, 'video') ?? assetDuration(fact)
      let fitMode = overlay.fitMode
      if (overlay.assetId && (available || overlay.kind === 'image')) {
        const shots = [...(fact?.visualCatalog?.shots ?? [])].filter(s => s.endUs > s.startUs)
          .sort((a, b) => (b.endUs - b.startUs) - (a.endUs - a.startUs) || a.startUs - b.startUs)
        const selected = shots[0] ?? { startUs: 0, endUs: available || length }
        const { mode, slices } = fitSlices(selected, length, shots[1] ?? selected)
        fitMode = mode
        let pos = range.startUs
        for (const [part, s] of slices.entries()) {
          const push = length > 5_000_000 && (overlay.kind === 'image' || fact?.signals.roiMotion.every(v => v === 0) && fact.signals.roiMotion.length > 0)
          video.push({ segmentId: `overlay-${index}-${n}-${part}`, clipId: overlay.overlayId, assetId: overlay.assetId,
            sourceStartUs: s.startUs, sourceEndUs: s.endUs, outputStartUs: pos, outputEndUs: pos + s.length,
            sameRunWithPrev: false, trackIndex: index + 1, speed: s.speed, effects: push ? { cameraPreset: 'slow_push', zoomScale: 1.08 } : {} })
          pos += s.length
        }
      }
      compiled.push({ ...overlay, fitMode, outputStartUs: range.startUs, outputEndUs: range.endUs })
    }
  }
  return { overlays: compiled, video, warnings }
}
