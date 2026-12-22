// SPDX-License-Identifier: MPL-2.0

/** Realtime VAD offsets count uploaded PCM only. The recording clock keeps
 * running through mute, device changes and transport handoffs. No audio is retained. */
export class LiveRecordingClock {
  private samples = 0
  private readonly packets: { end: number; start: number; recordedEnd: number }[] = []

  constructor(private readonly rate: number) {}

  reset() {
    this.samples = 0
    this.packets.length = 0
  }

  append(samples: number, recordedEnd: number | undefined) {
    if (samples <= 0) return
    const start = this.samples
    this.samples += samples
    if (recordedEnd !== undefined) this.packets.push({ start, end: this.samples, recordedEnd })
  }

  locate(offsetMs: unknown, edge: 'start' | 'end'): number | undefined {
    if (typeof offsetMs !== 'number' || !Number.isFinite(offsetMs) || offsetMs < 0) return
    const pos = Math.round(offsetMs * this.rate / 1000)
    // Across a mute gap a start belongs to the next packet, an end to the preceding packet.
    const sample = edge === 'start' ? pos : pos - 1
    let low = 0, high = this.packets.length
    while (low < high) {
      const mid = Math.floor((low + high) / 2)
      if (this.packets[mid]!.end <= sample) low = mid + 1
      else high = mid
    }
    const packet = this.packets[low]
    if (!packet || sample < packet.start) return
    return Math.max(0, Math.round(packet.recordedEnd - (packet.end - pos) * 1000 / this.rate))
  }
}
