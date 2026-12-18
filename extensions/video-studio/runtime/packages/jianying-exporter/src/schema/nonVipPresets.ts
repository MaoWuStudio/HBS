// SPDX-License-Identifier: MPL-2.0
type Rgb = readonly [number, number, number]
export interface CaptionPreset {
  isVip: false
  is_vip: false
  color: Rgb
  strokes: readonly { color: Rgb; width: number }[]
  size: number
  bold: boolean
  background?: string
}
const white: Rgb = [1, 1, 1]
const black: Rgb = [0, 0, 0]
const gold: Rgb = [1, 0.82, 0.22]

export const captionPresets = {
  variety: { isVip: false, is_vip: false, color: gold, size: 10, bold: true,
    strokes: [{ color: black, width: 0.105 }, { color: white, width: 0.045 }] },
  doc: { isVip: false, is_vip: false, color: black, size: 8, bold: false, strokes: [], background: '#FFFFFF' },
  ktv: { isVip: false, is_vip: false, color: white, size: 10, bold: true, strokes: [{ color: black, width: 0.06 }] },
  speaker: { isVip: false, is_vip: false, color: white, size: 9, bold: true, strokes: [{ color: black, width: 0.05 }] },
  gold: { isVip: false, is_vip: false, color: gold, size: 9, bold: true, strokes: [], background: '#211D16' },
  clear: { isVip: false, is_vip: false, color: white, size: 8, bold: false, strokes: [] },
} as const satisfies Record<string, CaptionPreset>

export function presetFor(id: string): CaptionPreset {
  if (!Object.hasOwn(captionPresets, id)) throw new Error('未识别的本地字幕样式 ' + id)
  return captionPresets[id as keyof typeof captionPresets]
}
