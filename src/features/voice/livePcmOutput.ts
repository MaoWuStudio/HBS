// SPDX-License-Identifier: MPL-2.0
import { VOICE_IPC_CHANNELS } from '@shared/contracts/voiceRouting'
import workletUrl from './livePcmWorklet.ts?worker&url'

export { workletUrl }

export interface PlaybackSegment {
  startAt: number
  endAt: number
  queuedAt: number
  level: number
  playbackId?: number
}

type PlaybackUpdate = { sequence: number } & (
  | { type: 'cut'; at: number }
  | ({ type: 'queued' } & PlaybackSegment)
)

/** Synchronize turn boundaries on IPC with the audio clock on a separate MessagePort. */
export class LivePcmOutput {
  private node?: AudioWorkletNode
  private sequence = 0
  private readonly pending: { sequence: number; run: () => void }[] = []
  private readonly items = new Map<number, { played: number; parts: PlaybackSegment[] }>()
  private disposed = false

  constructor(
    private readonly callId: string,
    private readonly queued: (part: PlaybackSegment) => void,
    private readonly cut: (time: number) => void,
  ) {}

  async connect(ctx: AudioContext, destination: AudioNode, recording: AudioNode | null) {
    if (!ctx.audioWorklet || typeof AudioWorkletNode !== 'function' || !window.workbench?.openLiveVoicePlayback) return
    try {
      await ctx.audioWorklet.addModule(workletUrl)
      if (this.disposed) return
      const node = this.node = new AudioWorkletNode(ctx, 'hbs-live-pcm-playback', {
        numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [1],
      })
      node.connect(destination)
      if (recording) node.connect(recording)
      node.port.onmessage = ({ data }: MessageEvent<PlaybackUpdate>) => {
        if (this.disposed || this.node !== node) return
        if (data.type === 'cut') this.cut(data.at)
        else this.queued(data)
        this.sequence = data.sequence
        this.drain()
      }
      node.onprocessorerror = () => this.detach()
      window.addEventListener('message', this.attach)
      window.workbench.openLiveVoicePlayback(this.callId)
    } catch {
      // Until the processor acknowledges the port, Main continues sending audio_out.
      this.detach()
    }
  }

  private readonly attach = (event: MessageEvent<unknown>) => {
    const data = event.data
    if (event.source !== window || !data || typeof data !== 'object'
      || !('type' in data) || data.type !== VOICE_IPC_CHANNELS.livePlayback
      || !('callId' in data) || data.callId !== this.callId || !event.ports[0]) return
    window.removeEventListener('message', this.attach)
    this.node?.port.postMessage('attach', [event.ports[0]])
  }

  after(sequence: number, run: () => void) {
    if (!this.node || sequence <= this.sequence) run()
    else this.pending.push({ sequence, run })
  }

  private drain() {
    while (this.pending.length && (!this.node || this.pending[0]!.sequence <= this.sequence)) {
      this.pending.shift()!.run()
    }
  }

  track(part: PlaybackSegment) {
    if (part.playbackId === undefined) return
    // A busy renderer may receive this *after* the audio thread has cut playback.
    // Only retire samples that had already played when the packet was queued.
    for (const [id, item] of this.items) {
      while (item.parts.length && item.parts[0]!.endAt <= part.queuedAt) {
        const prev = item.parts.shift()!
        item.played += prev.endAt - prev.startAt
      }
      if (!item.parts.length && id !== part.playbackId) this.items.delete(id)
    }
    const item = this.items.get(part.playbackId) ?? { played: 0, parts: [] }
    item.parts.push(part)
    this.items.set(part.playbackId, item)
  }

  flush(at: number, local: boolean) {
    if (local) this.node?.port.postMessage('flush')
    for (const [playbackId, { played, parts }] of this.items) {
      if (!parts.length || parts[parts.length - 1]!.endAt <= at) continue
      const duration = parts.reduce((sum, part) => sum + Math.max(0, Math.min(at, part.endAt) - part.startAt), played)
      void window.workbench?.liveVoiceMedia?.({
        type: 'truncate', callId: this.callId, playbackId, playedMs: Math.floor(duration * 1000 + 1e-6),
      }).catch(() => {})
    }
    this.items.clear()
  }

  private detach() {
    window.removeEventListener('message', this.attach)
    if (this.node) {
      window.workbench?.closeLiveVoicePlayback?.(this.callId)
      this.node.port.postMessage('dispose')
      this.node.port.close()
      this.node.disconnect()
      this.node = undefined
    }
    this.drain()
  }

  dispose() {
    this.disposed = true
    this.pending.length = 0
    this.items.clear()
    this.detach()
  }
}
