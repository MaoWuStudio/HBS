// SPDX-License-Identifier: MPL-2.0
import type { HarnessImagePart, HarnessModelMessage } from '@hongbaoshu/harness-core'
import { imagePreparationIdentity } from '../../providers/assets/verified-image-digest'
import { perceptionHeader } from '../../voice/voice-delegation-rules'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// The caller owns this map for a single visible request. Only retained inline
// images can become anchors; an eviction placeholder or URL is not evidence.
function priorFrame(
  frames: Map<string, string>, image: HarnessImagePart, scope: readonly unknown[], label: string,
): string | undefined {
  if (image.source.type !== 'base64' || !image.source.data || !image.width || !image.height) return
  const digest = imagePreparationIdentity(image)
  if (!digest.startsWith('bytes:')) return
  const key = JSON.stringify([scope, image.source.mediaType, image.width, image.height, image.detail, digest])
  const prior = frames.get(key)
  if (!prior) frames.set(key, label)
  return prior
}

function rectangle(value: unknown): boolean {
  return Array.isArray(value) && value.length === 4 && value.every(Number.isFinite)
}

export function desktopScreenshot(
  frames: Map<string, string>, image: HarnessImagePart, snapshot: string, observation: Record<string, unknown>, crop: unknown,
): string | undefined {
  const { window_id: window, canvas_rect_px: canvas, sent_image_size_px: size } = observation
  if ('image_reference' in observation || typeof window !== 'string' || !window) return
  if (crop != null && (!record(crop) || crop.status !== 'ok' || crop.window_id !== window
    || crop.snapshot_id !== snapshot || !rectangle(crop.crop_box_px))) return
  // A semantic post_observation can carry a separate inspect_visual result.
  // Its raster belongs to the crop, not to the full window or its UIA tree.
  if (record(crop) && crop.crop_image_size_px !== undefined) {
    const dimensions = crop.crop_image_size_px
    const area = observation.canvas_size_px
    if (!Array.isArray(dimensions) || dimensions.length !== 2 || dimensions[0] !== image.width || dimensions[1] !== image.height
      || !Array.isArray(area) || area.length !== 2 || !area.every(n => Number.isSafeInteger(n) && n > 0)
      || !rectangle(crop.crop_box_norm) || typeof crop.crop_id !== 'string' || !crop.crop_id
      || typeof crop.coordinate_space !== 'string' || !crop.coordinate_space) return
    return priorFrame(frames, image, [
      'post_visual', window, observation.monitor_id, observation.exe_name, observation.class_name, observation.surface_used,
      observation.coordinate_space, canvas, area, observation.scope_ref, crop.coordinate_space, crop.crop_box_px, crop.crop_box_norm,
    ], snapshot)
  }
  if (observation.has_image !== true || !rectangle(canvas) || !Array.isArray(size) || size[0] !== image.width || size[1] !== image.height) return
  return priorFrame(frames, image, [
    'desktop', window, observation.monitor_id, observation.exe_name, observation.class_name, observation.surface_used,
    observation.coordinate_space, canvas, observation.scope_ref, observation.crop_box_px,
    record(crop) && [crop.coordinate_space, crop.crop_box_px, crop.crop_box_norm],
  ], snapshot)
}

export function projectLiveScreenshot(
  message: HarnessModelMessage, frames: Map<string, string>, call: string, perception: string,
): HarnessModelMessage {
  const image = message.content.at(-1)
  if (image?.type !== 'image' || (image.name !== 'live.jpg' && image.name !== 'live.png')
    || message.content.slice(0, -1).some(part => part.type !== 'text') || !perception.startsWith(perceptionHeader)) return message
  let payload: unknown
  try { payload = JSON.parse(perception.slice(perceptionHeader.length, -'</live_perception>'.length)) }
  catch { return message }
  if (!record(payload) || !record(payload.target)) return message
  const { source, window_id: window, monitor_id: monitor, capturedAt } = payload.target
  const target = source === 'screen' ? monitor : source === 'window' ? window : undefined
  if (typeof target !== 'string' || !target || !Number.isSafeInteger(capturedAt)) return message
  const prior = priorFrame(frames, image, ['live', call, source, window, monitor, image.name], 'capturedAt=' + capturedAt)
  if (!prior) return message
  const text = '\n[本次 ' + image.name + ' 与本通话此前 ' + prior + ' 的画面完全相同，沿用该图。当前状态以本次观察为准。]'
  return { ...message, content: [...message.content.slice(0, -1), { type: 'text', text }] }
}
