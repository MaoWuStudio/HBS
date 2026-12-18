// SPDX-License-Identifier: MPL-2.0
import type { SubtitleCue } from '../../../contracts-store/src/index.ts'
import type { Materials, Segment } from '../schema/draftContent.ts'
import { neutralClip, segmentFor, uuid } from '../schema/draftContent.ts'
import { presetFor } from '../schema/nonVipPresets.ts'

function fill(color: readonly number[]) {
  return { alpha: 1, content: { render_type: 'solid', solid: { alpha: 1, color } } }
}

const speakers = [[1, 0.87, 0.3], [0.4, 0.9, 1], [1, 0.65, 0.86], [0.65, 1, 0.66]]
function speakerColor(speakerId: string) {
  let hash = 0
  for (const char of speakerId) hash = (Math.imul(hash, 31) + char.codePointAt(0)!) >>> 0
  return speakers[hash % speakers.length]!
}

export function subtitleSegments(materials: Materials, cue: SubtitleCue): Segment[] {
  if (!cue.text || cue.outputStartUs === cue.outputEndUs) return []
  const preset = presetFor(cue.styleId)
  const baseColor = cue.styleId === 'speaker' && cue.speakerId ? speakerColor(cue.speakerId) : preset.color
  const style = (left: number, right: number, active: boolean) => ({
    range: [left, right], fill: fill(active ? [1, 0.82, 0.22] : baseColor), size: preset.size, bold: preset.bold,
    italic: false, underline: false, strokes: preset.strokes.map(s => ({ ...fill(s.color), width: s.width })),
  })
  const results: Segment[] = []
  function append(start: number, end: number, from = 0, to = 0) {
    if (end <= start) return
    const styles = []
    if (from > 0) styles.push(style(0, from, false))
    if (to > from) styles.push(style(from, to, true))
    if (to < cue.text.length) styles.push(style(to, cue.text.length, false))
    const id = uuid()
    materials.texts.push({ id, type: 'subtitle', content: JSON.stringify({ text: cue.text, styles }), is_vip: false,
      alignment: 1, typesetting: 0, check_flag: 7, global_alpha: 1, letter_spacing: 0, line_spacing: 0.02,
      line_feed: 1, line_max_width: 0.9, background_alpha: preset.background ? 1 : 0,
      background_color: preset.background ?? '', background_style: 1,
    })
    const length = end - start
    const segment = segmentFor(id, { start: 0, duration: length }, { start, duration: length }, 1)
    segment.clip = neutralClip()
    segment.clip.transform.y = -0.72
    results.push(segment)
  }
  let position = 0
  let clock = cue.outputStartUs
  if (cue.styleId === 'ktv') {
    for (const word of cue.words) {
      const from = cue.text.indexOf(word.text, position)
      if (!word.text || from < 0) continue
      const to = from + word.text.length
      position = to
      const start = Math.max(clock, word.outputStartUs)
      const end = Math.min(cue.outputEndUs, word.outputEndUs)
      if (end <= start) continue
      append(clock, start)
      append(start, end, from, to)
      clock = end
    }
  }
  append(clock, cue.outputEndUs)
  return results
}
