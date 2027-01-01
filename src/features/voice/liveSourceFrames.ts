// SPDX-License-Identifier: MPL-2.0
import { encodeLiveJpeg, type LiveFrameScheduler, liveFrameSize } from '@shared/live/liveFrameScheduler'
import type { LiveVideoProfile } from '@shared/providers/capabilities/liveVideo'
import type { LiveGuidePatch, LiveVideoSource } from '@shared/contracts/voiceRouting'
import { LiveFrameChanges } from './liveFrameChanges'
import type { LiveScreenSender } from './liveScreenSender'

const RTC_HD_TAP_POLL_MS = 500

function encodeFrame(canvas: HTMLCanvasElement, profile: LiveVideoProfile) {
  let small: HTMLCanvasElement | undefined
  return encodeLiveJpeg(profile, canvas.width, canvas.height, (quality, width, height) => {
    if (width === canvas.width && height === canvas.height) return canvas.toDataURL('image/jpeg', quality).split(',')[1]!
    small ??= document.createElement('canvas')
    small.width = width
    small.height = height
    const context = small.getContext('2d')
    if (!context) throw new Error('live_frame_invalid')
    context.drawImage(canvas, 0, 0, width, height)
    return small.toDataURL('image/jpeg', quality).split(',')[1]!
  })
}

interface SourceFrameOptions {
  callId: string
  model: string
  profile: LiveVideoProfile
  framesClock: LiveFrameScheduler
  localVideoChanges?: boolean
  localVideoCandidateFps?: number
  maxVideoFps?: number
  video?: RTCRtpSender
  sharedTrack?: MediaStreamTrack
  screenSender?: LiveScreenSender
  current(): boolean
  frameState?: (stream: MediaStream, state: 'ready' | 'sending') => void
  badge(model: string): void
  failed(): void
  stop(): void
}

// This loop borrows the call's clock and senders. All mutable image state,
// refresh requests and the temporary annotated track belong to one selection.
export function startLiveSourceFrames(stream: MediaStream, target: LiveVideoSource, options: SourceFrameOptions) {
  const { callId, profile, framesClock, video, sharedTrack, screenSender } = options
  const gate = target.kind !== 'camera'
  const rtc = !profile.jpeg
  if (rtc && !window.workbench.pushLiveVideoFrameTap) return
  let disposed = false
  const current = () => !disposed && options.current()
  // Local adapters may replace an unsent JPEG more often than the wire can send.
  const history = gate && options.localVideoChanges ? new LiveFrameChanges() : undefined
  const candidateFps = history ? 10 : options.localVideoCandidateFps
  const sampling = candidateFps ? { ...profile, maxFps: Math.min(candidateFps, options.maxVideoFps ?? Infinity) } : profile
  const pollMs = rtc ? RTC_HD_TAP_POLL_MS : Math.min(RTC_HD_TAP_POLL_MS, 1000 / sampling.maxFps)
  const source = document.createElement('video')
  source.muted = true
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('live_canvas_unavailable')
  const hd = document.createElement('canvas')
  const hdContext = hd.getContext('2d')
  const guideKey = target.kind === 'screen' || target.kind === 'window' ? crypto.randomUUID() : undefined
  let guide: { image: HTMLImageElement; box: NonNullable<LiveGuidePatch['box']> } | undefined
  let loadingGuide: HTMLImageElement | undefined
  let revision = 0
  let dirty = false
  let painted: { canvas: HTMLCanvasElement; ctx: CanvasRenderingContext2D; track: MediaStreamTrack } | undefined
  let lastPaint = -Infinity
  let unavailable = false
  const paint = (ctx: CanvasRenderingContext2D, w: number, h: number) => {
    if (!guide) return
    const [x, y, width, height] = guide.box
    ctx.drawImage(guide.image, x * w, y * h, width * w, height * h)
  }
  const drawFrame = (output: HTMLCanvasElement, ctx: CanvasRenderingContext2D, width: number, height: number) => {
    // Setting either dimension resets the backing store, even for equal sizes.
    if (output.width !== width) output.width = width
    if (output.height !== height) output.height = height
    // Replace even transparent pixels before compositing the current guide.
    ctx.globalCompositeOperation = 'copy'
    ctx.drawImage(source, 0, 0, width, height)
    ctx.globalCompositeOperation = 'source-over'
    paint(ctx, width, height)
  }
  // Preserve the raw preview and recording, and use the raw sender outside
  // annotated intervals. Never copy a 4K canvas at the monitor refresh rate.
  const renderRtc = (now: number) => {
    if (!rtc || unavailable || !video || !sharedTrack || (!dirty && now - lastPaint < 1000 / profile.maxFps)) return
    if (!guide) {
      if (painted) {
        painted.track.stop()
        painted = undefined
        void video.replaceTrack(sharedTrack).catch(() => {
          if (current() && !painted) options.failed()
        })
        screenSender?.bind(sharedTrack)
      }
      return
    }
    const { width: w, height: h } = liveFrameSize(profile, source.videoWidth, source.videoHeight)
    if (!painted) {
      const output = document.createElement('canvas')
      output.width = w
      output.height = h
      const ctx = output.getContext('2d')
      if (!ctx || !output.captureStream) return
      let track: MediaStreamTrack | undefined
      try { track = output.captureStream(profile.maxFps).getVideoTracks()[0] } catch { /* Keep the raw video and HD tap available. */ }
      if (!track) {
        unavailable = true
        console.warn('[LiveVoice] Screen guide capture unavailable')
        return
      }
      painted = { canvas: output, ctx, track }
      void video.replaceTrack(track).then(() => {
        if (current() && painted?.track === track) screenSender?.bind(track)
      }).catch(() => {
        if (painted?.track !== track) return
        track.stop()
        painted = undefined
        if (!current()) return
        unavailable = true
        screenSender?.bind(sharedTrack)
        console.warn('[LiveVoice] Could not attach screen guides')
      })
    }
    const { canvas: output, ctx } = painted
    drawFrame(output, ctx, w, h)
    lastPaint = now
  }
  let previous: Uint32Array | undefined
  let sourceWidth = 0
  let sourceHeight = 0
  let firstFrame = true
  let firstSend = true
  let sendingModel = false
  let checkedAt = -Infinity
  let pendingChange = false
  let nextSlot: ReturnType<typeof setTimeout> | undefined
  const pendingRefreshes: string[] = []
  // The HD encoder owns exactly one batch of refreshes. While it is busy,
  // remember that the source changed, never enqueue intermediate canvases.
  let activeRefreshes: string[] | undefined
  let pendingHd = false
  const needsHdSample = () => !activeRefreshes && (pendingHd || pendingRefreshes.length > 0)
  const ackUnchanged = (ids: string[]) => {
    for (const refreshId of ids.splice(0)) {
      window.workbench.pushLiveVideoFrameTap?.({ callId, refreshId, unchanged: true })
    }
  }

  const sample = (now: number) => {
    if (gate && rtc) {
      if (guide || painted) renderRtc(now)
      screenSender?.observeFrame(source, now, painted?.canvas)
    }
    history?.expire(now)
    const jpegReady = !rtc && !framesClock.waitMs(now)
    if (!needsHdSample() && !dirty && !(pendingChange && (jpegReady || nextSlot === undefined)) && now - checkedAt < pollMs) return
    checkedAt = now
    const guidesChanged = dirty
    dirty = false
    if (sourceWidth !== source.videoWidth || sourceHeight !== source.videoHeight || guidesChanged) {
      // The scaled canvas can be the same size after a DPI or resolution change.
      sourceWidth = source.videoWidth
      sourceHeight = source.videoHeight
      history?.clear()
      previous = undefined
    }
    const size = liveFrameSize(profile, source.videoWidth, source.videoHeight)
    drawFrame(canvas, context, size.width, size.height)
    let changed = true
    if (gate) {
      const pixels = new Uint32Array(context.getImageData(0, 0, canvas.width, canvas.height).data.buffer)
      if (guidesChanged || !previous || previous.length !== pixels.length) {
        changed = true
      } else {
        changed = false
        for (let i = 0; i < pixels.length; i++) {
          if (pixels[i] !== previous[i]) { changed = true; break }
        }
      }
      if (changed) previous = pixels
    }
    if (changed) {
      pendingHd = true
      if (!rtc) pendingChange = true
    } else if (!pendingHd && !activeRefreshes && pendingRefreshes.length) {
      ackUnchanged(pendingRefreshes)
    }
    return jpegReady
  }

  const publishHd = async () => {
    const refreshes = pendingRefreshes.splice(0)
    activeRefreshes = refreshes
    pendingHd = false
    try {
      if (hdContext && window.workbench.pushLiveVideoFrameTap) {
        // 为按需观察、任务交接和标注保留独立高清帧（16:9 下最高 1920×1080）。
        // 从原始画面取样，坐标以这张图的实际宽高为准，不提高通话推流分辨率。
        const hdRatio = Math.min(1, 1920 / Math.max(source.videoWidth, source.videoHeight))
        drawFrame(hd, hdContext, Math.max(1, Math.round(source.videoWidth * hdRatio)), Math.max(1, Math.round(source.videoHeight * hdRatio)))
        const capturedAt = Date.now()
        // Only use async toBlob in real browser engines (jsdom exposes a no-op toBlob stub).
        let encodedHd: string | null
        if (typeof OffscreenCanvas === 'function' && typeof hd.toBlob === 'function') {
          const blob = await new Promise<Blob | null>(resolve => hd.toBlob(resolve, 'image/jpeg', 0.88))
          if (!current()) return
          const bytes = await blob?.arrayBuffer()
          if (!current()) return
          encodedHd = bytes ? new Uint8Array(bytes).toBase64() : null
        } else {
          encodedHd = hd.toDataURL('image/jpeg', 0.88).split(',')[1] ?? null
        }
        if (!current()) return
        if (encodedHd) {
          const first = refreshes.shift()
          window.workbench.pushLiveVideoFrameTap({ callId, ...(guideKey && { guideKey }),
            ...(first && { refreshId: first }),
            ...(target.kind === 'browser' && { tabAudioAvailable: !!stream.getAudioTracks?.().length }), frame: {
              sourceKind: target.kind === 'browser' ? 'tab' : target.kind, title: target.name,
              width: hd.width, height: hd.height, capturedAt,
              mimeType: 'image/jpeg', data: encodedHd,
            } })
        }
      }
      if (refreshes.length) ackUnchanged(refreshes)
      if (!current()) return
      if (firstFrame) {
        firstFrame = false
        options.frameState?.(stream, 'ready')
        if (current() && !firstSend) options.frameState?.(stream, 'sending')
      }
    } catch {
      if (current()) options.stop()
    } finally {
      activeRefreshes = undefined
      if (current() && needsHdSample()) tick()
    }
  }

  const scheduleModel = () => {
    if (!pendingChange || sendingModel || nextSlot !== undefined || !current()) return
    nextSlot = setTimeout(() => {
      nextSlot = undefined
      tick()
    }, framesClock.waitMs())
  }
  const sendModel = async (now: number) => {
    clearTimeout(nextSlot)
    nextSlot = undefined
    pendingChange = false
    sendingModel = true
    try {
      const data = encodeFrame(canvas, profile)
      const sheet = previous && history?.capture(previous, canvas.width, canvas.height, now)
      const changes = sheet && encodeFrame(sheet, profile)
      if (!current()) return
      framesClock.sent(sampling)
      const reply = await window.workbench.liveVoiceMedia({ type: 'frame', callId, data,
        ...(changes && { changes }) })
      if (!current()) return
      // The transport clock can lag our capture clock. Keep the change
      // pending even if this was the last different frame before idle.
      if (reply.frameRetryMs !== undefined) {
        pendingChange = true
        framesClock.retryAfter(reply.frameRetryMs)
      } else if (firstSend) {
        firstSend = false
        if (!firstFrame) options.frameState?.(stream, 'sending')
      }
      if (current() && reply.model && reply.model !== options.model) options.badge(reply.model)
    } catch {
      if (current()) options.stop()
    } finally {
      sendingModel = false
      if (current() && needsHdSample()) tick()
      scheduleModel()
    }
  }

  function tick(refreshId?: string) {
    if (!current()) return
    if (refreshId) pendingRefreshes.push(refreshId)
    if (sendingModel || (rtc && activeRefreshes)) return
    if (!source.videoWidth || !source.videoHeight) {
      if (!activeRefreshes && pendingRefreshes.length) ackUnchanged(pendingRefreshes)
      return
    }
    try {
      const now = performance.now()
      const jpegReady = sample(now)
      if (jpegReady === undefined || !current()) return
      // Even toBlob can perform a synchronous GPU readback. Dispatch the
      // eligible JPEG before drawing or encoding the independent HD copy.
      if (jpegReady && pendingChange) void sendModel(now)
      if (current() && pendingHd && !activeRefreshes) void publishHd()
      // Re-sample the current frame at the transport deadline, without a FIFO.
      scheduleModel()
    } catch {
      if (current()) options.stop()
    }
  }

  const detachGuide = () => {
    if (!loadingGuide) return
    loadingGuide.onload = null
    loadingGuide.onerror = null
    loadingGuide = undefined
  }
  const applyGuides = (patch: LiveGuidePatch) => {
    if (!guideKey || patch.key !== guideKey || !current()) return
    detachGuide()
    const version = ++revision
    const apply = (next: typeof guide) => {
      if (!current() || version !== revision) return
      detachGuide()
      guide = next
      dirty = true
      tick()
    }
    const box = patch.box
    if (!patch.png || !box) return apply(undefined)
    const image = new Image()
    loadingGuide = image
    image.onload = () => apply({ image, box })
    image.onerror = () => apply(undefined)
    image.src = 'data:image/png;base64,' + patch.png
  }

  // Observe incoming changes promptly. The timer also lets an idle capture
  // settle to 1 fps when the OS stops producing duplicate frames.
  let callback: number | undefined
  const next = () => {
    if (!current()) return
    tick()
    if (current()) callback = source.requestVideoFrameCallback(next)
  }
  source.srcObject = stream
  if (gate && typeof source.requestVideoFrameCallback === 'function') callback = source.requestVideoFrameCallback(next)
  const timer = setInterval(tick, pollMs)
  const dispose = () => {
    if (disposed) return
    disposed = true
    clearInterval(timer)
    clearTimeout(nextSlot)
    if (callback !== undefined) source.cancelVideoFrameCallback(callback)
    revision++
    detachGuide()
    painted?.track.stop()
    painted = undefined
    guide = undefined
    previous = undefined
    history?.clear()
    source.srcObject = null
    canvas.width = hd.width = 0
    if (activeRefreshes) ackUnchanged(activeRefreshes)
    if (pendingRefreshes.length) ackUnchanged(pendingRefreshes)
  }
  try {
    void source.play().then(() => tick()).catch(() => { if (current()) options.stop() })
  } catch (error) {
    dispose()
    throw error
  }
  return { applyGuides, refresh: tick, dispose }
}
