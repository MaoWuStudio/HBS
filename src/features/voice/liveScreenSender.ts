// SPDX-License-Identifier: MPL-2.0

import { liveVideoProfiles, type LiveVideoProfile } from '@shared/providers/capabilities/liveVideo'

// Probe locally even when the provider's upload rate is lower.
const PROBE_INTERVAL_MS = 125
const MOTION_HOLD_MS = 1500
type Motion = 'idle' | 'small' | 'local' | 'large'

// Probe the original preview, not the encoded track. A single new frame can
// raise the limit even when the network sender is currently capped at 1 fps.
export class ScreenMotion {
  private level: Motion = 'large'
  private disabled = false
  private context?: CanvasRenderingContext2D
  private previous?: Uint8ClampedArray
  private lastProbe = -Infinity
  private large = -Infinity
  private local = -Infinity
  private small = -Infinity

  sample(source: HTMLVideoElement, now: number): Motion {
    if (this.disabled || now - this.lastProbe < PROBE_INTERVAL_MS) return this.level
    this.lastProbe = now
    try {
      this.level = this.read(source, now)
    } catch {
      // A preview readback failure must not disable the call or the HD tap.
      this.disabled = true
      this.level = 'large'
      console.warn('[LiveVoice] Screen motion sampling unavailable')
    }
    return this.level
  }

  private read(source: HTMLVideoElement, now: number): Motion {
    const width = 160, height = 90
    if (!this.context) {
      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      this.context = canvas.getContext('2d', { willReadFrequently: true }) ?? undefined
      if (!this.context) throw new Error('live_canvas_unavailable')
    }
    const ctx = this.context
    ctx.drawImage(source, 0, 0, width, height)
    const pixels = ctx.getImageData(0, 0, width, height).data
    const previous = this.previous
    this.previous = pixels
    let changed = 0
    if (previous) {
      for (let i = 0; i < pixels.length; i += 4) {
        // Ignore small channel differences introduced by resampling.
        if (Math.abs(pixels[i]! - previous[i]!) > 8 || Math.abs(pixels[i + 1]! - previous[i + 1]!) > 8
          || Math.abs(pixels[i + 2]! - previous[i + 2]!) > 8) changed++
      }
    }
    // Retain the strongest recent signal so a pause between wheel ticks
    // doesn't keep reconfiguring the encoder. No pixels enter diagnostics.
    if (!previous || changed >= width * height * 0.05) this.large = now
    else if (changed >= width * height * 0.003) this.local = now
    else if (changed > 0) this.small = now
    if (now - this.large < MOTION_HOLD_MS) return 'large'
    if (now - this.local < MOTION_HOLD_MS) return 'local'
    if (now - this.small < MOTION_HOLD_MS) return 'small'
    return 'idle'
  }
}

// A track replacement can keep its RTP counters; a new sender may restart
// above the previous baseline. Share an anonymous sequence, never the SSRC.
let nextVideoSeries = 0

export class LiveScreenSender {
  private pending = Promise.resolve()
  private track?: MediaStreamTrack
  private scale?: number
  private motion?: ScreenMotion
  private targetFps?: number
  private originalFps?: number
  private fpsControlled = false
  private measured?: { ssrc: number; time: number; bytes: number; encoded: number; encodeSeconds: number; sent: number }
  private sampling = false
  private series?: { id: number; ssrc: number }

  constructor(private readonly sender: RTCRtpSender, private readonly profile: LiveVideoProfile = liveVideoProfiles.openai) {}

  unbind() {
    this.track = undefined
    this.motion = undefined
    this.targetFps = undefined
    this.measured = undefined
    this.scale = undefined
  }

  bind(track?: MediaStreamTrack) {
    this.unbind()
    this.track = track
    if (track && this.profile.motion) this.motion = new ScreenMotion()
    const settings = track?.getSettings?.()
    this.resize(settings?.width, settings?.height)
  }

  observeFrame(source: HTMLVideoElement, now: number, output?: HTMLCanvasElement) {
    if (!this.track || !source.videoWidth || !source.videoHeight) return
    const level = this.motion?.sample(source, now)
    const fps = level && level !== 'large' ? this.profile.motion?.[level] : this.profile.maxFps
    this.resize(output?.width ?? source.videoWidth, output?.height ?? source.videoHeight, fps)
  }

  resize(width?: number, height?: number, fps = this.profile.maxFps) {
    const track = this.track
    const scale = track && width && height ? Math.max(1, Math.max(width, height) / this.profile.longEdge) : 1
    const target = track ? Math.min(this.profile.maxFps, fps) : undefined
    if ((this.scale === scale && this.targetFps === target) || !this.sender.getParameters || !this.sender.setParameters) return
    this.targetFps = target
    this.scale = scale
    this.pending = this.pending.then(async () => {
      if (track !== this.track || scale !== this.scale || this.targetFps !== target) return
      const parameters = this.sender.getParameters()
      const encoding = parameters.encodings[0]
      if (!encoding) return
      encoding.priority = 'low'
      if ('networkPriority' in encoding) encoding.networkPriority = 'low'
      if (scale !== 1 || encoding.scaleResolutionDownBy !== undefined) encoding.scaleResolutionDownBy = scale
      if (target !== undefined) {
        if (!this.fpsControlled) this.originalFps = encoding.maxFramerate
        encoding.maxFramerate = Math.min(target, this.originalFps ?? this.profile.maxFps)
      } else if (this.fpsControlled) {
        // The same transceiver may be reused for a camera.
        if (this.originalFps === undefined) delete encoding.maxFramerate
        else encoding.maxFramerate = this.originalFps
      }
      parameters.degradationPreference = 'maintain-resolution'
      await this.sender.setParameters(parameters)
      this.fpsControlled = target !== undefined
    }).catch(() => {
      // A rejected encoding hint must not tear down voice or reopen the picker.
      if (track === this.track && scale === this.scale) {
        console.warn('[LiveVoice] Video encoding preference unavailable')
      }
    })
  }

  async sample(callId: string) {
    const track = this.track
    if (!track || !this.sender.getStats || this.sampling) return
    this.sampling = true
    try {
      const report = await this.sender.getStats()
      if (this.track !== track || track.readyState === 'ended') return
      const settings = track.getSettings?.()
      const stats: Record<string, number> = {}
      let sentFrame = false
      if (this.targetFps !== undefined) stats.targetFps = this.targetFps
      const limit = this.sender.getParameters?.().encodings[0]?.maxFramerate
      if (limit !== undefined && Number.isFinite(limit)) stats.limitFps = limit
      if (settings?.width && settings?.height) {
        stats.captureWidth = settings.width
        stats.captureHeight = settings.height
      }
      report.forEach(stat => {
        if (stat.kind !== 'video') return
        if (stat.type === 'media-source') {
          if (Number.isFinite(stat.framesPerSecond)) stats.captureFps = stat.framesPerSecond
          return
        }
        if (stat.type !== 'outbound-rtp' || stat.active === false) return
        if (stat.frameWidth && stat.frameHeight) {
          stats.encodedWidth = stat.frameWidth
          stats.encodedHeight = stat.frameHeight
        }
        if (Number.isFinite(stat.framesPerSecond)) stats.encodedFps = stat.framesPerSecond
        if (Number.isSafeInteger(stat.framesSent) && stat.framesSent >= 0) {
          if (!this.series || this.series.ssrc !== stat.ssrc) this.series = { id: ++nextVideoSeries, ssrc: stat.ssrc }
          stats.senderSequence = this.series.id
          stats.framesSent = stat.framesSent
        }
        if (stat.qualityLimitationReason) {
          stats.cpuLimited = Number(stat.qualityLimitationReason === 'cpu')
          stats.bandwidthLimited = Number(stat.qualityLimitationReason === 'bandwidth')
        }
        const prev = this.measured
        const { ssrc, timestamp: time, bytesSent: bytes, framesEncoded: encoded, totalEncodeTime: encodeSeconds } = stat
        this.measured = { ssrc, time, bytes, encoded, encodeSeconds, sent: stat.framesSent }
        if (prev && prev.ssrc === ssrc && time > prev.time && bytes >= prev.bytes) {
          // A sender can outlive the previous source. Its cumulative counter alone is not evidence.
          if (stat.framesSent > prev.sent) sentFrame = true
          stats.kbps = Math.round(8 * (bytes - prev.bytes) / (time - prev.time))
          if (encoded > prev.encoded && encodeSeconds >= prev.encodeSeconds) {
            stats.encodeMs = Math.round(10000 * (encodeSeconds - prev.encodeSeconds) / (encoded - prev.encoded)) / 10
          }
        }
      })
      if (Object.keys(stats).length) await window.workbench.liveVoiceMedia({ type: 'rtc-video-stats', callId, stats })
      return sentFrame && this.track === track
    } catch {
      // Stats are optional during renegotiation.
    } finally { this.sampling = false }
  }
}
