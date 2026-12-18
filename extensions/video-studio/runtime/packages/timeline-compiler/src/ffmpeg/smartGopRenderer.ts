// SPDX-License-Identifier: MPL-2.0
import { parseCompiledTimeline, parseMediaFactIndex } from '../../../contracts-store/src/index.ts'
import type { CompiledVideoSegment } from '../../../contracts-store/src/index.ts'

export type GopPiece = { assetId: string; clipId: string; sourceStartUs: number; sourceEndUs: number; mode: 'copy' | 'encode' }
function needsFilter(segment: CompiledVideoSegment) {
  const e = segment.effects
  return segment.cropNorm !== undefined || segment.transform !== undefined || (segment.speed ?? 1) !== 1 ||
    e.chromaKey !== undefined || e.dualScreenSplitRatio !== undefined || !!(e.lutId && e.lutIntensity !== 0) ||
    !!e.exposure || !!e.contrast || !!e.temperature || (e.zoomScale ?? 1) !== 1 || !!(e.cameraPreset && e.cameraPreset !== 'none')
}

/** Source-relative boundaries. A copy range starts at a known IDR/GOP and ends just before the next. */
export function planSmartGop(input: unknown, factsInput: unknown): GopPiece[] {
  const t = parseCompiledTimeline(input)
  if (!Array.isArray(factsInput)) throw new TypeError('需要素材事实列表')
  const facts = new Map(factsInput.map(parseMediaFactIndex).map(f => [f.assetId, f]))
  const pieces: GopPiece[] = []
  for (const segment of t.videoSegments.filter(v => v.trackIndex === 0)) {
    const { sourceStartUs: start, sourceEndUs: end, assetId, clipId } = segment
    const add = (a: number, b: number, mode: GopPiece['mode']) => {
      if (b > a) pieces.push({ assetId, clipId, sourceStartUs: a, sourceEndUs: b, mode })
    }
    const overlaps = (r: { outputStartUs: number; outputEndUs: number }) =>
      r.outputStartUs < segment.outputEndUs && segment.outputStartUs < r.outputEndUs
    const fact = facts.get(assetId)
    const stream = fact?.streams.find(s => s.kind === 'video')
    if (!fact || !stream || stream.codec !== 'h264' || stream.width !== t.width || stream.height !== t.height ||
      t.aspect === '9:16_dual' || needsFilter(segment) || t.overlays.some(overlaps) || t.subtitles.some(overlaps) ||
      t.videoSegments.some(s => s.trackIndex > 0 && overlaps(s)) || t.seams.some(s => ['dissolve','ai_bridge'].includes(s.kind)
        && (s.leftClipId === clipId || s.rightClipId === clipId))) {
      add(start, end, 'encode')
      continue
    }
    const keys = fact.keyframesUs.filter(k => k >= start && k <= end).sort((a, b) => a - b)
    if (stream.durationUs === end && keys.at(-1) !== end) keys.push(end)
    const left = keys[0]
    const right = keys.at(-1)
    if (left === undefined || right === undefined || left >= right) {
      add(start, end, 'encode')
      continue
    }
    add(start, left, 'encode')
    add(left, right, 'copy')
    add(right, end, 'encode')
  }
  return pieces
}
