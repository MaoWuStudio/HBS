// SPDX-License-Identifier: MPL-2.0

// 地爬的 OpenAI WebRTC 屏幕上行只缩小编码副本。4K 桌面按 16:9 发 1056×594，
// 降低持续编码和上行开销。预览、录制与高清取帧仍读原始轨道，小窗口不放大。
// 1/3/5/8 FPS 是本地按画面变化选择的发送上限，不等于模型实际采样率。
export const SCREEN_LONG_EDGE = 1056
export const MAX_SCREEN_FPS = 8
const PROBE_INTERVAL_MS = 1000 / MAX_SCREEN_FPS
const MOTION_HOLD_MS = 1500

// Probe the original preview, not the encoded track. A single new frame can
// raise the limit even when the network sender is currently capped at 1 fps.
export class ScreenMotion {
  private fps = MAX_SCREEN_FPS
  private disabled = false
  private context?: CanvasRenderingContext2D
  private previous?: Uint8ClampedArray
  private lastProbe = -Infinity
  private large = -Infinity
  private local = -Infinity
  private small = -Infinity

  sample(source: HTMLVideoElement, now: number): number {
    if (this.disabled || now - this.lastProbe < PROBE_INTERVAL_MS) return this.fps
    this.lastProbe = now
    try {
      this.fps = this.read(source, now)
    } catch {
      // A preview readback failure must not disable the call or the HD tap.
      this.disabled = true
      this.fps = MAX_SCREEN_FPS
      console.warn('[LiveVoice] Screen motion sampling unavailable')
    }
    return this.fps
  }

  private read(source: HTMLVideoElement, now: number) {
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
    if (now - this.large < MOTION_HOLD_MS) return MAX_SCREEN_FPS
    if (now - this.local < MOTION_HOLD_MS) return 5
    if (now - this.small < MOTION_HOLD_MS) return 3
    return 1
  }
}

export class LiveScreenSender {
  private pending = Promise.resolve()
  private track?: MediaStreamTrack
  private scale?: number
  private motion?: ScreenMotion
  private targetFps?: number
  private originalFps?: number
  private fpsControlled = false
  private measured?: { ssrc: number; time: number; bytes: number; encoded: number; encodeSeconds: number }
  private sampling = false

  constructor(private readonly sender: RTCRtpSender, private readonly maxFps = MAX_SCREEN_FPS) {}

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
    if (track) this.motion = new ScreenMotion()
    const settings = track?.getSettings?.()
    this.resize(settings?.width, settings?.height)
  }

  observeFrame(source: HTMLVideoElement, now: number, output?: HTMLCanvasElement) {
    if (!this.track || !source.videoWidth || !source.videoHeight) return
    this.resize(output?.width ?? source.videoWidth, output?.height ?? source.videoHeight, this.motion?.sample(source, now))
  }

  resize(width?: number, height?: number, fps = MAX_SCREEN_FPS) {
    const track = this.track
    const scale = track && width && height ? Math.max(1, Math.max(width, height) / SCREEN_LONG_EDGE) : 1
    const target = track ? Math.min(this.maxFps, fps) : undefined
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
        encoding.maxFramerate = Math.min(target, this.originalFps ?? MAX_SCREEN_FPS)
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
        if (Number.isFinite(stat.framesSent)) stats.framesSent = stat.framesSent
        if (stat.qualityLimitationReason) {
          stats.cpuLimited = Number(stat.qualityLimitationReason === 'cpu')
          stats.bandwidthLimited = Number(stat.qualityLimitationReason === 'bandwidth')
        }
        const prev = this.measured
        const { ssrc, timestamp: time, bytesSent: bytes, framesEncoded: encoded, totalEncodeTime: encodeSeconds } = stat
        this.measured = { ssrc, time, bytes, encoded, encodeSeconds }
        if (prev && prev.ssrc === ssrc && time > prev.time && bytes >= prev.bytes) {
          stats.kbps = Math.round(8 * (bytes - prev.bytes) / (time - prev.time))
          if (encoded > prev.encoded && encodeSeconds >= prev.encodeSeconds) {
            stats.encodeMs = Math.round(10000 * (encodeSeconds - prev.encodeSeconds) / (encoded - prev.encoded)) / 10
          }
        }
      })
      if (Object.keys(stats).length) await window.workbench.liveVoiceMedia({ type: 'rtc-video-stats', callId, stats })
    } catch {
      // Stats are optional during renegotiation.
    } finally { this.sampling = false }
  }
}
