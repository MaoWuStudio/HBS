// SPDX-License-Identifier: MPL-2.0
import { uuid } from '../schema/draftContent.ts'
import type { KeyframeGroup, Materials, Segment } from '../schema/draftContent.ts'
import { frameIndexToUs } from '../../../contracts-store/src/contracts/time.ts'
import type { CompiledVideoSegment, RationalRate } from '../../../contracts-store/src/index.ts'

export function keys(property: string, points: readonly { time: number; value: number }[]): KeyframeGroup {
  return {
    id: uuid(), material_id: '', property_type: property,
    keyframe_list: points.map(p => ({ id: uuid(), time_offset: p.time, values: [p.value], curveType: 'Line',
      graphID: '', left_control: { x: 0, y: 0 }, right_control: { x: 0, y: 0 } })),
  }
}

export function attachSplitMask(materials: Materials, segment: Segment, aspectRatio: number) {
  const config = { aspectRatio, centerX: 0, centerY: 0, width: 1, height: 1, rotation: 0, roundCorner: 0, invert: false, feather: 0 }
  const mask = { id: uuid(), type: 'mask', name: '矩形', resource_type: 'rectangle', resource_id: '6791700809454195207',
    config, platform: 'all', position_info: '', is_vip: false }
  materials.masks.push(mask)
  materials.common_mask.push({ ...mask, category: 'video', category_id: 'jichu', category_name: '基础',
    config: { ...config, expansion: 0 }, is_old_version: false, source_platform: 0, loader_work_space: '', panel: '', track_segment: '',
    text_config: { align_type: 15, bold_width: 0, char_spacing: 0, content: '', font_name: '', font_path: '',
      font_resource_id: '', font_size: 15, has_underline: false, italic_degree: 0, line_gap: 0, scale: 1 } })
  segment.extra_material_refs.push(mask.id)
}

export function applyCamera(segment: Segment, source: CompiledVideoSegment, fps: RationalRate) {
  const clip = segment.clip
  if (!clip) return
  const preset = source.effects.cameraPreset ?? 'none'
  const scale = source.effects.zoomScale ?? 1
  const duration = segment.target_timerange.duration
  const baseX = clip.scale.x
  const baseY = clip.scale.y
  if (preset === 'none' || duration === 0) {
    clip.scale = { x: baseX * scale, y: baseY * scale }
    return
  }
  if (!['slow_push', 'push', 'pull', 'react', 'press', 'spring'].includes(preset)) throw new Error('未知运镜 ' + preset)
  const times = [0]
  if (preset === 'react') {
    const middle = Math.ceil(duration / 2)
    if (middle > 1) times.push(middle - 1)
    if (middle < duration) times.push(middle)
  } else {
    for (let frame = 1; ; frame++) {
      const time = frameIndexToUs(frame, fps)
      if (time >= duration || preset === 'spring' && time > duration / 3) break
      times.push(time)
    }
  }
  times.push(duration)
  const points = times.map(time => {
    const t = time / duration
    const eased = 1 - (1 - t) ** 3
    let zoom = scale
    if (preset === 'slow_push') zoom = 1 + (scale - 1) * eased
    if (preset === 'push') zoom *= 1 + 0.14 * eased
    if (preset === 'pull') zoom *= 1 + 0.14 * (1 - eased)
    if (preset === 'react' && t >= 0.5) zoom *= 1.35
    if (preset === 'press') zoom *= 1 + 0.2 * eased
    if (preset === 'spring') {
      const q = Math.min(1, t * 3)
      zoom *= 1 + 0.1 * (1 - Math.cos(q * Math.PI * 2.5) * Math.exp(-3 * q))
    }
    return { time, zoom, eased }
  })
  segment.common_keyframes.push(keys('KFTypeScaleX', points.map(p => ({ time: p.time, value: p.zoom * baseX }))),
    keys('KFTypeScaleY', points.map(p => ({ time: p.time, value: p.zoom * baseY }))))
  if (preset === 'press') {
    segment.common_keyframes.push(keys('KFTypePositionX', points.map(p => ({ time: p.time, value: clip.transform.x - 0.12 * p.eased }))),
      keys('KFTypePositionY', points.map(p => ({ time: p.time, value: clip.transform.y + 0.06 * p.eased }))))
  }
}
