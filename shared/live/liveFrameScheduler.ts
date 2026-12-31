// SPDX-License-Identifier: MPL-2.0
import type { LiveVideoProfile } from '../providers/capabilities/liveVideo'

/** One monotonic clock per call on each side of IPC. A late frame earns no burst credit. */
export class LiveFrameScheduler {
  private nextAt = -Infinity

  waitMs(now = performance.now()) {
    return Math.max(0, Math.ceil(this.nextAt - now))
  }

  sent(profile: LiveVideoProfile) {
    this.retryAfter(1000 / profile.maxFps)
  }

  // A rejected IPC attempt did not consume a slot. Re-sample at the wire's deadline.
  retryAfter(delayMs: number) {
    this.nextAt = performance.now() + delayMs
  }
}

export function liveFrameSize(profile: LiveVideoProfile, width: number, height: number) {
  const scale = Math.min(1, profile.longEdge / Math.max(width, height))
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }
}

/** Canvas and nativeImage use the same quality ladder. Always rescale from the original. */
export function encodeLiveJpeg(profile: LiveVideoProfile, width: number, height: number,
  encode: (quality: number, width: number, height: number) => string) {
  if (!profile.jpeg) throw new Error('live_frame_invalid')
  const { quality, retry } = profile.jpeg
  const source = liveFrameSize(profile, width, height)
  let scale = 1
  const size = (n: number) => Math.max(1, Math.round(n * scale))
  const render = (q: number) => encode(q, size(source.width), size(source.height))
  let data = render(quality)
  if (!retry) return data
  for (const q of retry.qualities) {
    if (data.length <= retry.base64Target) return data
    data = render(q)
  }
  if (retry.resizeQuality !== undefined) {
    while (data.length > retry.base64Target && (size(source.width) > 1 || size(source.height) > 1)) {
      scale *= 0.75
      data = render(retry.resizeQuality)
    }
  }
  return data
}
