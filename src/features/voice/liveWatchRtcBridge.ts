// SPDX-License-Identifier: MPL-2.0
import type { LiveWatchPacket } from '@shared/live/liveIslandState'
import { liveFrameSize } from '@shared/live/liveFrameScheduler'
import { LIVE_WATCH_FPS, liveVideoProfiles } from '@shared/providers/capabilities/liveVideo'
import { decodeBase64Pcm16ToFloat32, PcmBufferQueue } from './liveAudioBridge'

type WatchBridge = Pick<typeof window.workbench, 'onLiveWatchPacket' | 'sendLiveWatchMedia'>

// Only generated send-only tracks. No local devices, playback or speaker connection.
class WatchPeer {
  private readonly peer = new RTCPeerConnection()
  private readonly canvas = document.createElement('canvas')
  private audio?: AudioContext
  private resuming = false
  private output?: MediaStreamAudioDestinationNode
  private readonly audioQueue = new PcmBufferQueue()
  private closed = false
  private stream?: MediaStream
  private revision = 0

  constructor(readonly id: string, private readonly bridge: WatchBridge) {}

  async start() {
    const { peer, bridge, id: callId } = this
    const events = peer.createDataChannel('oai-events')
    events.onmessage = ({ data }) => {
      if (this.closed || typeof data !== 'string') return
      try {
        const event: unknown = JSON.parse(data)
        if (!isEvent(event)) return
        void bridge.sendLiveWatchMedia({ callId, type: 'rtc', event }).then(({ command }) => {
          if (!this.closed && command && events.readyState === 'open') events.send(JSON.stringify(command))
        }).catch(() => this.fail())
      } catch { this.fail() }
    }
    events.onclose = events.onerror = () => this.fail()
    peer.onconnectionstatechange = () => {
      if (peer.connectionState === 'failed' || peer.connectionState === 'closed') this.fail()
    }
    this.audio = new AudioContext()
    this.output = this.audio.createMediaStreamDestination()
    this.canvas.width = 640
    this.canvas.height = 360
    this.canvas.getContext('2d')
    this.stream = this.canvas.captureStream(Math.min(LIVE_WATCH_FPS, liveVideoProfiles.openai.maxFps))
    peer.addTransceiver(this.output.stream.getAudioTracks()[0]!, { direction: 'sendonly' })
    peer.addTransceiver(this.stream.getVideoTracks()[0]!, { direction: 'sendonly' })
    const offer = await peer.createOffer()
    if (this.closed) return
    await peer.setLocalDescription(offer)
    if (this.closed) return
    if (!offer.sdp) throw new Error('live_watch_offer_invalid')
    const { sdp } = await bridge.sendLiveWatchMedia({ callId, type: 'offer', sdp: offer.sdp })
    if (this.closed) return
    if (!sdp) throw new Error('live_watch_answer_invalid')
    await peer.setRemoteDescription({ type: 'answer', sdp })
  }

  async draw({ data, pcm, sampleRate = 16000 }: Extract<LiveWatchPacket, { type: 'frame' }>) {
    if (this.closed) return
    const revision = ++this.revision
    const img = new Image()
    img.src = 'data:image/jpeg;base64,' + data
    await img.decode()
    if (this.closed || revision !== this.revision) return
    const { width, height } = liveFrameSize(liveVideoProfiles.openai, img.width, img.height)
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width
      this.canvas.height = height
    }
    const context = this.canvas.getContext('2d')
    if (!context) throw new Error('live_watch_canvas_unavailable')
    context.drawImage(img, 0, 0, width, height)
    const track = this.stream?.getVideoTracks()[0] as CanvasCaptureMediaStreamTrack | undefined
    track?.requestFrame?.()
    if (!pcm || !this.audio || !this.output) return
    if (this.audio.state === 'suspended') {
      // A suspended browser may leave resume pending. Keep video moving and
      // never accumulate a queue of stale PCM buffers or resume promises.
      if (this.resuming) return
      this.resuming = true
      try { await this.audio.resume() } finally { this.resuming = false }
      if (this.closed || revision !== this.revision || (this.audio.state as AudioContextState) !== 'running') return
    }
    const samples = decodeBase64Pcm16ToFloat32(pcm)
    this.audioQueue.enqueue(this.audio, this.output, samples, sampleRate)
  }

  fail() {
    if (this.closed) return
    this.close()
    void this.bridge.sendLiveWatchMedia({ type: 'failed', callId: this.id }).catch(() => {})
  }

  close() {
    if (this.closed) return
    this.closed = true
    this.audioQueue.clear()
    this.stream?.getTracks().forEach(track => track.stop())
    this.output?.stream.getTracks().forEach(track => track.stop())
    this.peer.close()
    this.canvas.width = this.canvas.height = 0
    void this.audio?.close().catch(() => {})
  }
}

function isEvent(raw: unknown): raw is Record<string, unknown> {
  return !!raw && typeof raw === 'object' && 'type' in raw && typeof raw.type === 'string'
}

export function installLiveWatchRtcBridge(bridge: WatchBridge) {
  let current: WatchPeer | undefined
  let disposed = false
  const detach = bridge.onLiveWatchPacket(packet => {
    if (disposed) return
    if (packet.type === 'open') {
      current?.close()
      try {
        const peer = current = new WatchPeer(packet.id, bridge)
        void peer.start().catch(() => peer.fail())
      } catch {
        void bridge.sendLiveWatchMedia({ type: 'failed', callId: packet.id }).catch(() => {})
      }
    } else if (current && current.id === packet.id) {
      const peer = current
      if (packet.type === 'close') { peer.close(); current = undefined }
      else if (packet.type === 'frame') void peer.draw(packet).catch(() => peer.fail())
    }
  })
  return () => {
    if (disposed) return
    disposed = true
    detach()
    // A local bridge replacement can leave the document alive. Notify Main
    // for that case as well as releasing tracks if the document is unloading.
    current?.fail()
    current = undefined
  }
}
