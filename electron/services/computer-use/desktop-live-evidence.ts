// SPDX-License-Identifier: MPL-2.0
import type { LiveVideoFrame } from '@shared/live/liveIslandState'

type Frame = Pick<LiveVideoFrame, 'width' | 'height' | 'data'>

// Maximum fraction of frame width or height that the changed bounding box may span.
const MAX_DIRTY_BBOX_FRACTION = 0.25
// Patch half-size divisor relative to the shorter frame dimension around each click point.
const LOCAL_PATCH_RADIUS_DIVISOR = 12
// Maximum per-pixel, per-channel difference allowed between shared and native frames.
const MAX_CHANNEL_DIFF = 48
// Minimum peak-to-peak contrast required in at least one RGB channel inside the local patch.
const MIN_LOCAL_CONTRAST = 32
// Maximum average per-channel difference across the local patch.
const MAX_MEAN_CHANNEL_DIFF = 4

// Only plain left clicks can carry across a small, remote repaint. Never
// grant a drag, key, repeat or other stateful operation on this evidence.
export async function stableLiveClicks(original: Frame, latest: Frame, native: Frame, args: Record<string, unknown>) {
  if (latest.width !== original.width || latest.height !== original.height
    || Math.abs(native.width * original.height - native.height * original.width) > native.width + native.height) return false
  const steps: unknown[] = Array.isArray(args.batch) ? args.batch : [args]
  if (!steps.length || args.batch && (args.action || args.point)) return false
  const { width, height } = original
  const points: [number, number][] = []
  for (const step of steps) {
    if (!step || typeof step !== 'object' || Array.isArray(step)) return false
    const s = step as Record<string, unknown>
    if (s.action !== 'click' || s.button && s.button !== 'left' || s.modifiers || s.keys || s.to_point
      || !Array.isArray(s.point) || s.point.length !== 2 || !s.point.every(v => Number.isFinite(v) && v >= 0 && v <= 1000)) return false
    points.push([Math.floor(s.point[0] * width / 1000), Math.floor(s.point[1] * height / 1000)])
  }
  const { default: sharp } = await import('sharp')
  // Native crops can be downsampled. Compare both sources on the coarser
  // grid and antialias edges, without filtering the share-to-share check.
  const cols = Math.min(width, native.width), rows = Math.min(height, native.height)
  const pixels = async (frame: Frame, compare = false) => {
    const image = sharp(Buffer.from(frame.data, 'base64'))
    const size = await image.metadata()
    if (size.width !== frame.width || size.height !== frame.height) throw Error('live_frame_size')
    if (compare) image.resize(cols, rows, { fit: 'fill' }).blur(1)
    return image.toColourspace('srgb').removeAlpha().raw().toBuffer()
  }
  const [a, b] = await Promise.all([pixels(original), pixels(latest)])
  try {
    // Constrain the entire changed area, not just the count of changed pixels.
    let left = width, top = height, right = -1, bottom = -1
    for (let i = 0; i < a.length; i++) {
      if (a[i] === b[i]) continue
      const p = Math.floor(i / 3)
      const x = p % width, y = Math.floor(p / width)
      left = Math.min(left, x)
      top = Math.min(top, y)
      right = Math.max(right, x)
      bottom = Math.max(bottom, y)
    }
    if (right - left > width * MAX_DIRTY_BBOX_FRACTION || bottom - top > height * MAX_DIRTY_BBOX_FRACTION) return false
    const radius = Math.ceil(Math.min(width, height) / LOCAL_PATCH_RADIUS_DIVISOR)
    if (points.some(([x, y]) => x >= width || y >= height
      || x + radius >= left && x - radius <= right && y + radius >= top && y - radius <= bottom)) return false
  } finally {
    a.fill(0)
    b.fill(0)
  }
  const [shared, current] = await Promise.all([pixels(latest, true), pixels(native, true)])
  try {
    const radius = Math.ceil(Math.min(cols, rows) / LOCAL_PATCH_RADIUS_DIVISOR)
    for (const [px, py] of points) {
      const x = Math.floor(px * cols / width), y = Math.floor(py * rows / height)
      let rMin = 255, rMax = 0, gMin = 255, gMax = 0, bMin = 255, bMax = 0
      let error = 0, count = 0
      for (let v = Math.max(0, y - radius); v <= Math.min(rows - 1, y + radius); v++) {
        for (let u = Math.max(0, x - radius); u <= Math.min(cols - 1, x + radius); u++) {
          const start = (v * cols + u) * 3
          const r = shared[start]!
          const g = shared[start + 1]!
          const b = shared[start + 2]!
          rMin = Math.min(rMin, r)
          rMax = Math.max(rMax, r)
          gMin = Math.min(gMin, g)
          gMax = Math.max(gMax, g)
          bMin = Math.min(bMin, b)
          bMax = Math.max(bMax, b)
          for (let i = start; i < start + 3; i++) {
            const d = Math.abs(shared[i]! - current[i]!)
            if (d > MAX_CHANNEL_DIFF) return false
            error += d
            count++
          }
        }
      }
      const contrast = Math.max(rMax - rMin, gMax - gMin, bMax - bMin)
      if (contrast < MIN_LOCAL_CONTRAST || error > count * MAX_MEAN_CHANNEL_DIFF) return false
    }
    return true
  } finally {
    shared.fill(0)
    current.fill(0)
  }
}
