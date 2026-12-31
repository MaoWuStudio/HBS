// SPDX-License-Identifier: MPL-2.0
import { LIVE_RTC_SAMPLE_MS } from '@shared/contracts/voiceRouting'
import type { LiveIslandSnapshot } from '@shared/live/liveIslandState'
import type { ProviderRequestProgress } from '@shared/providers/providerRecovery'

// Presentation thresholds only. These do not change retries or request timeouts.
const RESPONSE_HINT_MS = 6_000
const RTC_STALE_MS = LIVE_RTC_SAMPLE_MS * 2.5
const BACKLOG_MS = 2_000

export class LiveDelayMonitor {
  private previous: { at: number; sent: number; lost?: number; poor: boolean } | undefined
  private rtcSlow = false
  private socketSlow = false
  private rtcExpiry?: ReturnType<typeof setTimeout>
  private socketExpiry?: ReturnType<typeof setTimeout>
  private request: ProviderRequestProgress | undefined
  private pending?: ReturnType<typeof setTimeout>
  private response: 'waiting' | 'model' | undefined
  private voiceTimer: ReturnType<typeof setTimeout> | undefined
  private voiceSlow = false
  private socketEpoch = 0

  constructor(private readonly changed: () => void) {}

  get hint(): LiveIslandSnapshot['delayHint'] {
    if (this.rtcSlow || this.socketSlow) return 'network'
    return this.voiceSlow ? 'model' : this.response
  }

  get waitingForVoice() { return this.voiceSlow }

  // A response must be acknowledged by the voice provider. Silence or a
  // microphone transcript alone does not imply a reply is expected.
  voiceResponse(waiting: boolean) {
    if (waiting) {
      if (this.voiceTimer || this.voiceSlow) return
      this.voiceTimer = setTimeout(() => {
        this.voiceSlow = true
        this.changed()
      }, RESPONSE_HINT_MS)
    } else if (this.voiceTimer || this.voiceSlow) {
      clearTimeout(this.voiceTimer)
      this.voiceTimer = undefined
      if (this.voiceSlow) {
        this.voiceSlow = false
        this.changed()
      }
    }
  }

  sampleRtc(sample: Record<string, unknown>) {
    const { packetsSent, packetsLost, roundTripMs, sendQueueMs } = sample
    if (typeof packetsSent !== 'number' || !Number.isSafeInteger(packetsSent) || packetsSent < 0) return
    const now = Date.now()
    const prior = this.previous
    const lost = typeof packetsLost === 'number' && Number.isSafeInteger(packetsLost) && packetsLost >= 0 ? packetsLost : undefined
    const sent = packetsSent
    const fresh = prior && now - prior.at < RTC_STALE_MS && sent > prior.sent
    const loss = fresh && prior.lost !== undefined && lost !== undefined && sent - prior.sent >= 20
      ? (lost - prior.lost) / (sent - prior.sent) : 0
    const poor = loss >= 0.05 || (typeof roundTripMs === 'number' && Number.isFinite(roundTripMs) && roundTripMs >= 400)
      || (typeof sendQueueMs === 'number' && Number.isFinite(sendQueueMs) && sendQueueMs >= 150)
    this.previous = { at: now, sent, ...(lost !== undefined && { lost }), poor }
    const slow = !!fresh && prior.poor && poor && now - prior.at >= LIVE_RTC_SAMPLE_MS / 2
    clearTimeout(this.rtcExpiry)
    if (slow) this.rtcExpiry = setTimeout(() => {
      this.rtcSlow = false
      this.changed()
    }, RTC_STALE_MS)
    if (this.rtcSlow !== slow) {
      this.rtcSlow = slow
      this.changed()
    }
  }

  // Inspect outstanding bytes before each send. A single large JPEG is not a slow link.
  bindSocket() {
    const epoch = ++this.socketEpoch
    let since: number | undefined
    let last = 0
    const update = (slow: boolean) => {
      if (epoch !== this.socketEpoch || slow === this.socketSlow) return
      this.socketSlow = slow
      this.changed()
    }
    clearTimeout(this.socketExpiry)
    update(false)
    return (buffered: number) => {
      if (epoch !== this.socketEpoch) return
      if (!Number.isFinite(buffered) || buffered < 64 * 1024) {
        since = undefined
        if (this.socketSlow) {
          clearTimeout(this.socketExpiry)
          update(false)
        }
        return
      }
      const now = Date.now()
      if (since === undefined || now - last > BACKLOG_MS) since = now
      last = now
      if (now - since >= BACKLOG_MS) {
        update(true)
        clearTimeout(this.socketExpiry)
        this.socketExpiry = setTimeout(() => update(false), BACKLOG_MS)
      }
    }
  }

  progress(next: ProviderRequestProgress) {
    if (next.status !== 'sent' && (this.request?.requestId !== next.requestId || this.request.wire !== next.wire)) return
    this.clearRequest()
    if (next.status !== 'sent' && next.status !== 'connected') return
    // Connection establishment can take the entire wait. Only attribute time
    // after a provider acknowledgement to the first model output.
    this.request = next
    this.pending = setTimeout(() => {
      this.response = next.status === 'connected' ? 'model' : 'waiting'
      this.changed()
    }, RESPONSE_HINT_MS)
  }

  clearRequest() {
    clearTimeout(this.pending)
    this.request = undefined
    if (this.response) {
      this.response = undefined
      this.changed()
    }
  }

  reset() {
    this.socketEpoch++
    this.voiceResponse(false)
    clearTimeout(this.rtcExpiry)
    clearTimeout(this.socketExpiry)
    this.previous = undefined
    this.rtcSlow = this.socketSlow = false
    this.clearRequest()
  }
}
