// SPDX-License-Identifier: MPL-2.0
import type { LiveVideoSource, LiveVoiceRecordingMode } from '@shared/contracts/voiceRouting'
import { refreshCallVideo } from './liveVoiceRecordingPlayback'

export interface LocalVideoRecording {
  sessionId: string
  callId: string
  startedAt: number
  mode: Exclude<LiveVoiceRecordingMode, 'transcript_only'>
}

const MAX_RECORDING_DIMENSION = 1280

// Sample a separate canvas track. Changing constraints on the capture device would
// also lower the resolution or cadence of the caller's real-time stream.
export function recordSharedVideo(call: LocalVideoRecording, source: LiveVideoSource, stream: MediaStream, index: number) {
  const startedAt = Date.now()
  const camera = source.kind === 'camera'
  const fps = camera ? 12 : 2
  const video = document.createElement('video')
  video.muted = true
  let sampled: MediaStream | undefined
  let recorder: MediaRecorder | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let waitTimer: ReturnType<typeof setInterval> | undefined
  let drawOnce: (() => void) | undefined
  let encoderStarted = false
  let closed = false
  let durationMs = 0
  const chunks: Blob[] = []

  const clearWaiters = () => {
    clearInterval(waitTimer)
    waitTimer = undefined
    video.onloadedmetadata = null
    video.onresize = null
  }

  const releaseMedia = () => {
    clearInterval(timer)
    timer = undefined
    clearWaiters()
    sampled?.getTracks().forEach(track => track.stop())
    sampled = undefined
    video.srcObject = null
  }

  const finish = () => {
    if (closed) return
    closed = true
    durationMs = Math.max(0, Date.now() - startedAt)
    clearInterval(timer)
    timer = undefined
    clearWaiters()
    if (recorder?.state === 'recording') {
      try {
        drawOnce?.()
        recorder.stop()
        return
      } catch {
        chunks.length = 0
      }
    }
    releaseMedia()
  }

  const fail = () => {
    chunks.length = 0
    closed = true
    clearInterval(timer)
    timer = undefined
    clearWaiters()
    try { if (recorder?.state === 'recording') recorder.stop() } catch { /* Ignore teardown error. */ }
    releaseMedia()
    console.warn('[LiveVoice] 本地画面录制失败，通话继续')
  }

  try {
    const mimeType = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']
      .find(type => MediaRecorder.isTypeSupported(type))
    if (!mimeType) { fail(); return finish }

    const startEncoder = () => {
      if (closed || encoderStarted) return
      const rawW = video.videoWidth
      const rawH = video.videoHeight
      if (!rawW || !rawH) return
      encoderStarted = true
      clearWaiters()
      const canvas = document.createElement('canvas')
      const scale = Math.min(1, MAX_RECORDING_DIMENSION / Math.max(rawW, rawH))
      canvas.width = Math.max(2, Math.round(rawW * scale) & ~1)
      canvas.height = Math.max(2, Math.round(rawH * scale) & ~1)
      const ctx = canvas.getContext('2d', { alpha: false })
      if (!ctx) { fail(); return }
      const draw = () => {
        try { ctx.drawImage(video, 0, 0, canvas.width, canvas.height) } catch { fail() }
      }
      drawOnce = draw
      try {
        sampled = canvas.captureStream(fps)
        recorder = new MediaRecorder(sampled, { mimeType, videoBitsPerSecond: camera ? 600_000 : 450_000 })
      } catch {
        fail()
        return
      }
      recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data) }
      recorder.onerror = fail
      recorder.onstop = () => {
        closed = true
        if (!durationMs) durationMs = Math.max(0, Date.now() - startedAt)
        releaseMedia()
        if (!chunks.length) return
        const blob = new Blob(chunks, { type: mimeType })
        chunks.length = 0
        void blob.arrayBuffer().then(async buffer => {
          const saved = await window.workbench.saveLiveVideoSegment({
            sessionId: call.sessionId, callId: call.callId, mode: call.mode, index, mimeType,
            sourceKind: source.kind === 'browser' ? 'tab' : source.kind, title: source.name,
            startOffsetMs: Math.max(0, startedAt - call.startedAt), durationMs, bytes: new Uint8Array(buffer),
          })
          if (!saved.ok) throw new Error('video_save_failed')
          await refreshCallVideo(call.sessionId, call.callId)
        }).catch(() => console.warn('[LiveVoice] 无法保存本地画面片段'))
      }
      recorder.start(1000)
      timer = setInterval(draw, 1000 / fps)
      draw()
    }

    video.srcObject = stream
    void video.play().then(() => {
      if (closed) return
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        startEncoder()
        return
      }
      video.onloadedmetadata = startEncoder
      video.onresize = startEncoder
      waitTimer = setInterval(startEncoder, 50)
    }).catch(() => { if (!closed) fail() })
  } catch { fail() }
  return finish
}
