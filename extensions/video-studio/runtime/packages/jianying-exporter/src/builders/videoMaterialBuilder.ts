// SPDX-License-Identifier: MPL-2.0
import { basename } from 'node:path'
import type { CompiledVideoSegment, MediaAssetRecord } from '../../../contracts-store/src/index.ts'
import { addSpeed, neutralClip, segmentFor, uuid } from '../schema/draftContent.ts'
import type { Materials, VideoMaterial } from '../schema/draftContent.ts'

export type Rect = NonNullable<CompiledVideoSegment['cropNorm']>
const fullFrame: Rect = { x: 0, y: 0, w: 1, h: 1 }

export function buildVideo(materials: Materials, source: CompiledVideoSegment, asset: MediaAssetRecord, path: string, crop = source.cropNorm ?? fullFrame) {
  const materialId = uuid()
  const right = crop.x + crop.w
  const bottom = crop.y + crop.h
  const material: VideoMaterial = {
    id: materialId, material_id: materialId, local_material_id: '', material_name: basename(path),
    type: asset.role === 'still' ? 'photo' : 'video', path, width: asset.width, height: asset.height,
    duration: asset.role === 'still' ? Math.max(asset.durationUs, source.sourceEndUs) : asset.durationUs,
    has_audio: asset.channels > 0, crop_ratio: 'free', crop_scale: 1,
    crop: { upper_left_x: crop.x, upper_left_y: crop.y, upper_right_x: right, upper_right_y: crop.y,
      lower_left_x: crop.x, lower_left_y: bottom, lower_right_x: right, lower_right_y: bottom },
    category_name: 'local', category_id: '', check_flag: 63487, is_vip: false,
  }
  materials.videos.push(material)
  const target = { start: source.outputStartUs, duration: source.outputEndUs - source.outputStartUs }
  const segment = segmentFor(materialId, { start: source.sourceStartUs, duration: source.sourceEndUs - source.sourceStartUs }, target, 0)
  addSpeed(materials, segment, source.speed ?? 1)
  const clip = neutralClip()
  if (source.transform) {
    clip.scale = { x: source.transform.scaleX, y: source.transform.scaleY }
    clip.transform = { x: source.transform.x, y: source.transform.y }
    clip.rotation = source.transform.rotationDeg
  }
  segment.clip = clip
  return segment
}
