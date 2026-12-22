// SPDX-License-Identifier: MPL-2.0
import { LivePcmSchedule } from './livePcmSchedule'

declare const sampleRate: number
declare const currentFrame: number
declare class AudioWorkletProcessor { readonly port: MessagePort }
declare function registerProcessor(name: string, processor: typeof AudioWorkletProcessor): void

class LivePcmCapture extends AudioWorkletProcessor {
  private readonly buffer = new Float32Array(2048)
  private offset = 0

  process(inputs: Float32Array[][]): boolean {
    const channel = inputs[0]?.[0]
    if (!channel) return true
    for (let i = 0; i < channel.length; i++) {
      this.buffer[this.offset++] = channel[i]!
      if (this.offset === this.buffer.length) {
        const chunk = this.buffer.slice()
        this.port.postMessage(chunk, [chunk.buffer])
        this.offset = 0
      }
    }
    return true
  }
}

type Packet = { type: 'pcm'; pcm: Int16Array; rate: number; sequence: number; playbackId?: number }
type Cut = { type: 'cut'; sequence: number }

class LivePcmPlayback extends AudioWorkletProcessor {
  private readonly schedule = new LivePcmSchedule()
  private ring = new Float32Array(sampleRate)
  private head = 0
  private size = 0
  private startFrame = 0
  private phase = 0
  private previous = 0
  private rate = 0
  private ramp = 0
  private input?: MessagePort
  private stopped = false

  constructor() {
    super()
    this.port.onmessage = ({ data, ports }: MessageEvent<string>) => {
      if (data === 'attach' && ports[0]) {
        this.input = ports[0]
        this.input.onmessage = (event: MessageEvent<Packet | Cut>) => {
          if (event.data.type === 'cut') this.clear(event.data.sequence)
          else this.enqueue(event.data)
        }
        this.input.postMessage('ready')
      } else if (data === 'dispose') {
        this.input?.close()
        this.stopped = true
      } else if (data === 'flush') this.clear(0)
    }
  }

  private clear(sequence: number) {
    this.head = this.size = this.rate = this.phase = this.ramp = 0
    this.schedule.reset()
    if (sequence) this.port.postMessage({ type: 'cut', sequence, at: currentFrame / sampleRate })
  }

  private grow(required: number) {
    if (required <= this.ring.length) return
    const next = new Float32Array(Math.max(required, this.ring.length * 2))
    const first = Math.min(this.size, this.ring.length - this.head)
    next.set(this.ring.subarray(this.head, this.head + first))
    next.set(this.ring.subarray(0, this.size - first), first)
    this.ring = next
    this.head = 0
  }

  private enqueue({ pcm, rate, sequence, playbackId }: Packet) {
    const now = currentFrame / sampleRate
    const frame = Math.round(this.schedule.start(now) * sampleRate)
    if (this.size === 0) {
      if (this.startFrame < currentFrame || !this.rate || frame > currentFrame) {
        this.ramp = Math.round(sampleRate * 0.002)
        this.rate = 0
      }
      this.startFrame = frame
    }
    if (this.rate !== rate) {
      this.rate = rate
      this.phase = 0
      this.previous = pcm[0]! / 32768
    }
    const before = this.size
    this.grow(before + Math.ceil(pcm.length * sampleRate / rate))
    let tail = (this.head + before) % this.ring.length
    let energy = 0
    // Integer phase carries fractional samples across packets, including 24 → 44.1 kHz.
    // Delay interpolation by one input sample so the next packet is never required.
    for (let i = 0; i < pcm.length; i++) {
      const value = pcm[i]! / 32768
      energy += value * value
      while (this.phase < sampleRate) {
        let out = this.previous + (value - this.previous) * this.phase / sampleRate
        if (this.ramp > 0) out *= 1 - this.ramp-- / Math.round(sampleRate * 0.002)
        this.ring[tail++] = out
        if (tail === this.ring.length) tail = 0
        this.size++
        this.phase += rate
      }
      this.phase -= sampleRate
      this.previous = value
    }
    const startAt = (this.startFrame + before) / sampleRate
    const endAt = (this.startFrame + this.size) / sampleRate
    this.schedule.scheduled(endAt)
    this.port.postMessage({ type: 'queued', sequence, playbackId, startAt, endAt, queuedAt: now,
      level: Math.min(1, Math.sqrt(energy / pcm.length) * 4.2) })
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.stopped) return false
    const out = outputs[0]?.[0]
    if (!out || !this.size) return true
    const offset = Math.max(0, this.startFrame - currentFrame)
    const count = Math.min(out.length - offset, this.size)
    if (count <= 0) return true
    for (let i = 0; i < count; i++) {
      out[offset + i] = this.ring[this.head++]!
      if (this.head === this.ring.length) this.head = 0
    }
    this.size -= count
    this.startFrame += count
    return true
  }
}

registerProcessor('hbs-live-pcm-capture', LivePcmCapture)
registerProcessor('hbs-live-pcm-playback', LivePcmPlayback)
