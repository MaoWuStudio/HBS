// SPDX-License-Identifier: MPL-2.0
// Runs only in the sandboxed, network-isolated capture window. No page script or preload.
async function startCapture({ rect, viewport, fps, maxEdge, audio, cameraId }) {
  const stream = cameraId ? await navigator.mediaDevices.getUserMedia({
    video: { deviceId: { exact: cameraId }, width: { ideal: maxEdge }, frameRate: { ideal: fps } }, audio: false,
  }) : await navigator.mediaDevices.getDisplayMedia({
    video: { frameRate: { ideal: fps, max: fps } }, audio,
  })
  const video = document.createElement('video')
  video.muted = true
  video.srcObject = stream
  await video.play()
  if (cameraId) {
    viewport = { width: video.videoWidth, height: video.videoHeight }
    rect = { ...viewport, x: 0, y: 0 }
  }
  const sx = video.videoWidth / viewport.width
  const sy = video.videoHeight / viewport.height
  const x = rect.x * sx, y = rect.y * sy
  const w = rect.width * sx, h = rect.height * sy
  const scale = Math.min(1, maxEdge / Math.max(w, h))
  const canvas = document.createElement('canvas')
  const width = canvas.width = Math.max(1, Math.round(w * scale))
  const height = canvas.height = Math.max(1, Math.round(h * scale))
  const ctx = canvas.getContext('2d', { alpha: false })
  const paint = () => ctx.drawImage(video, x, y, w, h, 0, 0, width, height)
  const output = canvas.captureStream(fps)
  const track = stream.getAudioTracks()[0]
  let audible = false
  let context
  let peakNode
  if (track) {
    try {
      context = new AudioContext()
      await context.resume()
      const meter = new Blob([`
        registerProcessor('peak', class extends AudioWorkletProcessor {
          constructor() {
            super()
            this.armed = true
            this.port.onmessage = () => { this.armed = true }
          }
          process(inputs) {
            if (this.armed && inputs[0]) {
              for (const channel of inputs[0]) {
                for (const sample of channel) {
                  if (Math.abs(sample) > 0.0001) {
                    this.armed = false
                    this.port.postMessage(true)
                    return true
                  }
                }
              }
            }
            return true
          }
        })
      `], { type: 'text/javascript' })
      await context.audioWorklet.addModule(URL.createObjectURL(meter))
      peakNode = new AudioWorkletNode(context, 'peak', { numberOfOutputs: 0 })
      peakNode.port.onmessage = () => { audible = true }
      context.createMediaStreamSource(new MediaStream([track])).connect(peakNode)
      output.addTrack(track)
    } catch { /* Video remains available even without audio analysis. */ }
  }
  const hasTrack = output.getAudioTracks().length !== 0
  const mimeType = hasTrack ? 'video/webm;codecs=vp8,opus' : 'video/webm;codecs=vp8'
  const timer = setInterval(paint, 1000 / fps)
  let recorder
  let chunks
  let stopped
  let segStarted
  function openSegment() {
    audible = false
    peakNode?.port.postMessage(true)
    const nextRecorder = new MediaRecorder(output, { mimeType })
    const nextChunks = []
    nextRecorder.ondataavailable = event => { if (event.data.size) nextChunks.push(event.data) }
    const nextStopped = new Promise((resolve, reject) => {
      nextRecorder.onstop = resolve
      nextRecorder.onerror = () => reject(new Error('browser_recording_encoder_failed'))
    })
    recorder = nextRecorder
    chunks = nextChunks
    stopped = nextStopped
    segStarted = performance.now()
    nextRecorder.start(1000)
    paint()
  }
  openSegment()
  async function sealSegment(final) {
    const minMs = Math.ceil(1000 / fps) + 20
    const elapsed = performance.now() - segStarted
    if (elapsed < minMs) {
      await new Promise(resolve => setTimeout(resolve, minMs - elapsed))
      paint()
    }
    const oldRecorder = recorder
    const oldChunks = chunks
    const oldStopped = stopped
    const oldAudible = audible
    const durationMs = Math.max(1, Math.round(performance.now() - segStarted))
    if (final) {
      clearInterval(timer)
    } else {
      openSegment()
    }
    oldRecorder.stop()
    await oldStopped
    if (final) {
      for (const t of [...stream.getTracks(), ...output.getTracks()]) t.stop()
      await context?.close()
    }
    const data = new Blob(oldChunks)
    window.readChunk = offset => data.slice(offset, offset + 1024 * 1024).arrayBuffer()
    return { size: data.size, durationMs, width, height, audioCapture:
      !audio ? 'disabled' : !hasTrack ? 'unavailable' : oldAudible ? 'captured' : 'silent_stripped' }
  }
  window.checkpointCapture = () => sealSegment(false)
  window.finishCapture = () => sealSegment(true)
  return !!track
}
