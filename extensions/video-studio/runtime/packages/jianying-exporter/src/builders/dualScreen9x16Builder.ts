// SPDX-License-Identifier: MPL-2.0
import type { CompiledTimeline, CompiledVideoSegment, MediaAssetRecord } from '../../../contracts-store/src/index.ts'
import { uuid } from '../schema/draftContent.ts'
import type { Materials } from '../schema/draftContent.ts'
import { buildVideo } from './videoMaterialBuilder.ts'
import type { Rect } from './videoMaterialBuilder.ts'
import { attachSplitMask } from './keyframeAndMaskBuilder.ts'

function regionCrop(region: Rect, width: number, height: number, targetAspect: number): Rect {
  const cropW = Math.min(region.w, region.h * height * targetAspect / width)
  const cropH = Math.min(region.h, region.w * width / (height * targetAspect))
  return { x: region.x + (region.w - cropW) / 2, y: region.y + (region.h - cropH) / 2, w: cropW, h: cropH }
}

export function splitVideo(materials: Materials, timeline: CompiledTimeline, source: CompiledVideoSegment, asset: MediaAssetRecord,
  path: string, ratio: number) {
  if (asset.width <= 0 || asset.height <= 0) throw new Error('双屏需要有效的画面尺寸')
  const area = source.cropNorm ?? { x: 0, y: 0, w: 1, h: 1 }
  const panels = [
    { fraction: ratio, centerY: 1 - ratio, sourceY: area.y },
    { fraction: 1 - ratio, centerY: -ratio, sourceY: area.y + area.h * ratio },
  ]
  return panels.filter(panel => panel.fraction > 0).map((panel, i) => {
    const aspect = timeline.width / (timeline.height * panel.fraction)
    const crop = regionCrop({ ...area, y: panel.sourceY, h: area.h * panel.fraction }, asset.width, asset.height, aspect)
    const segment = buildVideo(materials, source, asset, path, crop)
    if (!segment.clip) throw new Error('双屏缺少画面变换')
    segment.clip.transform.y += panel.centerY
    attachSplitMask(materials, segment, aspect)
    if (i === 0) {
      const canvas = { id: uuid(), type: 'canvas_blur', blur: 0.375, color: '', source_platform: 0 }
      materials.canvases.push(canvas)
      segment.extra_material_refs.push(canvas.id)
    }
    return segment
  })
}
