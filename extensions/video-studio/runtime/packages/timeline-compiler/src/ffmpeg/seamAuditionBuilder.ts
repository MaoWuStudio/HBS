// SPDX-License-Identifier: MPL-2.0
import { parseCompiledTimeline } from '../../../contracts-store/src/index.ts'

export function buildSeamAudition(input: unknown) {
  const t = parseCompiledTimeline(input)
  const primary = t.videoSegments.filter(s => s.trackIndex === 0)
  const continuous = new Set(primary.filter(s => s.sameRunWithPrev).map(s => s.outputStartUs))
  const ranges = []
  const markers = []
  let totalDurationUs = 0
  for (const seam of t.seams) {
    if (seam.kind !== 'hard' || continuous.has(seam.outputTimeUs)) continue
    const startUs = Math.max(0, seam.outputTimeUs - 1_200_000)
    const endUs = Math.min(t.totalDurationUs, seam.outputTimeUs + 1_200_000)
    ranges.push({ sourceStartUs: startUs, sourceEndUs: endUs, outputStartUs: totalDurationUs })
    markers.push({ timeSec: (totalDurationUs + seam.outputTimeUs - startUs) / 1e6,
      label: '接缝 ' + (markers.length + 1), seamId: seam.seamId })
    totalDurationUs += endUs - startUs
  }
  return { totalDurationUs, ranges, markers }
}
