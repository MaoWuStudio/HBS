// SPDX-License-Identifier: MPL-2.0
import { LIVE_AUDIO_CODECS, LIVE_RTC_SAMPLE_MS, type LiveAudioCaptureStats, type LiveAudioEncodingStats } from '@shared/contracts/voiceRouting'

function audioSettings(track: MediaStreamTrack) {
  try { return track.getSettings?.() } catch { return undefined }
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

// The browser exposes the effective track settings, not necessarily the
// hardware's native format. Keep IDs, labels and requested defaults out.
export function captureStats(track: MediaStreamTrack, contextSampleRate?: number): LiveAudioCaptureStats {
  const settings = audioSettings(track)
  const out: LiveAudioCaptureStats = {}
  if (positive(contextSampleRate)) out.contextSampleRate = contextSampleRate
  if (settings) {
    if (positive(settings.sampleRate)) out.micSampleRate = settings.sampleRate
    if (positive(settings.channelCount)) out.micChannels = settings.channelCount
    if (positive(settings.sampleSize)) out.micSampleSize = settings.sampleSize
    for (const key of ['echoCancellation', 'noiseSuppression', 'autoGainControl'] as const) {
      const flag = settings[key]
      if (typeof flag === 'boolean') out[key] = flag
    }
  }
  return out
}

export class LiveAudioUplink {
  private last?: { track: MediaStreamTrack; ssrc: number; codec: string | undefined; time: number; bytes: number }

  sample(track: MediaStreamTrack | null, report: RTCStatsReport): LiveAudioEncodingStats {
    const stats: LiveAudioEncodingStats = {}
    const prior = this.last
    this.last = undefined
    if (!track) return stats
    const settings = audioSettings(track)
    if (positive(settings?.sampleRate)) stats.trackSampleRate = settings.sampleRate
    if (positive(settings?.channelCount)) stats.trackChannels = settings.channelCount

    // Follow the outbound stream's codecId. A report can also contain unused
    // codecs and a different codec for received audio.
    report.forEach(row => {
      if (row.type !== 'outbound-rtp' || row.kind !== 'audio' || row.active === false) return
      const { codecId, ssrc, bytesSent: bytes, timestamp: time } = row as RTCOutboundRtpStreamStats
      const codec: unknown = codecId ? report.get?.(codecId) : undefined
      if (codec && typeof codec === 'object' && 'type' in codec && codec.type === 'codec'
        && 'mimeType' in codec && typeof codec.mimeType === 'string') {
        const name = codec.mimeType.toLowerCase().replace(/^audio\//u, '')
        stats.codec = LIVE_AUDIO_CODECS.find(value => value === name) ?? 'other'
        if ('clockRate' in codec && positive(codec.clockRate)) stats.rtpClockHz = codec.clockRate
        if ('channels' in codec && positive(codec.channels)) stats.codecChannels = codec.channels
        // Opus /48000/2 alone says nothing about stereo in the media.
        if (stats.codec === 'opus' && 'sdpFmtpLine' in codec && typeof codec.sdpFmtpLine === 'string') {
          const stereo = /(?:^|;)\s*stereo=([01])\s*(?:;|$)/iu.exec(codec.sdpFmtpLine)
          if (stereo) stats.opusStereo = stereo[1] === '1'
        }
      }
      if (!Number.isFinite(time) || !Number.isSafeInteger(ssrc) || typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return
      this.last = { track, ssrc, codec: codecId, time, bytes }
      if (prior?.track === track && prior.ssrc === ssrc && prior.codec === codecId
        && time > prior.time && bytes >= prior.bytes) {
        stats.payloadKbps = Math.round(80 * (bytes - prior.bytes) / (time - prior.time)) / 10
      }
    })
    return stats
  }
}

export interface RtcUplinkMixState {
  readonly context: AudioContext
  readonly output: MediaStreamAudioDestinationNode
}

export interface RtcUplinkMicTiming {
  readonly lastSample?: number | undefined
  readonly lastSignal?: number | undefined
  readonly sinceInput?: number | undefined
}

export interface RtcUplinkMonitorOptions {
  readonly callId: string
  readonly sender: RTCRtpSender
  readonly isActive: () => boolean
  readonly getMix: () => RtcUplinkMixState | undefined
  readonly getMic: () => MediaStreamTrack | undefined
  readonly consumeMicPeak: () => number
  readonly getMicTiming: () => RtcUplinkMicTiming
  readonly clearMicSinceInput: () => void
  readonly onTick?: (() => void) | undefined
  readonly onInputIssue?: ((issue: 'weak' | 'stalled' | null) => void) | undefined
  readonly onRecover: (reason: 'clock_frozen' | 'zero_uplink_energy') => void
}

export function startRtcUplinkMonitor(options: RtcUplinkMonitorOptions): (() => void) | undefined {
  const { sender } = options
  if (!sender.getStats) return
  let stopped = false
  let reading = false
  let previous: {
    track: MediaStreamTrack
    mic: MediaStreamTrack
    at: number
    contextTime: number
    packetsSent: number | null
    energy: number | null
    weakSince?: number | undefined
  } | undefined
  const uplink = new LiveAudioUplink()
  let stallStrikes = 0
  let lastQueue: { packets: number; delay: number } | undefined
  const sample = async () => {
    if (stopped || reading || !options.isActive()) return
    options.onTick?.()
    reading = true
    try {
      const track = sender.track
      const mix = options.getMix()
      const mic = options.getMic()
      const level = options.consumeMicPeak()
      const micPeak = Math.round(level * 100)
      const report = await sender.getStats()
      if (stopped || !options.isActive() || sender.track !== track || mix !== options.getMix() || mic !== options.getMic()) {
        previous = undefined
        stallStrikes = 0
        return
      }
      let packetsSent: number | null = null
      let packetsLost: number | null = null
      let totalAudioEnergy: number | null = null
      let roundTripMs: number | undefined
      let sendQueueMs: number | undefined
      report.forEach(stat => {
        if (stat.kind !== 'audio') return
        if (stat.type === 'outbound-rtp') {
          packetsSent = stat.packetsSent ?? null
          if (packetsSent !== null && Number.isFinite(stat.totalPacketSendDelay)) {
            if (lastQueue && packetsSent > lastQueue.packets && stat.totalPacketSendDelay >= lastQueue.delay) {
              sendQueueMs = Math.round(1000 * (stat.totalPacketSendDelay - lastQueue.delay) / (packetsSent - lastQueue.packets))
            }
            lastQueue = { packets: packetsSent, delay: stat.totalPacketSendDelay }
          }
        }
        if (stat.type === 'remote-inbound-rtp') {
          packetsLost = stat.packetsLost ?? null
          if (Number.isFinite(stat.roundTripTime)) roundTripMs = Math.round(stat.roundTripTime * 1000)
        }
        if (stat.type === 'media-source') totalAudioEnergy = stat.totalAudioEnergy ?? null
      })
      const micEnabled = !!mic?.enabled
      if (!micEnabled || track !== mic) options.clearMicSinceInput()
      const source = !track ? 'none' : track === mic ? 'mic' : 'mix'
      const mixRunning = mix ? mix.context.state === 'running' : null
      let recoveredReason: 'clock_frozen' | 'zero_uplink_energy' | undefined
      let issue: 'weak' | 'stalled' | null = null
      if (micEnabled && !mic.muted && track && (track === mic || (mix && mixRunning && track === mix.output.stream.getAudioTracks()[0]))) {
        const at = Date.now()
        const contextTime = mix?.context.currentTime ?? 0
        // Only a sustained low, non-zero level following untranscribed activity
        // is worth a passive meter hint. Silence never triggers a reconnect.
        const weakSince = track === mic && micPeak > 0 && level < 0.035 ? options.getMicTiming().sinceInput : undefined
        if (previous?.track === track && previous.mic === mic && at - previous.at >= 1_000) {
          const flatEnergy = totalAudioEnergy !== null && previous.energy !== null && totalAudioEnergy - previous.energy < 1e-6
          const stalledPackets = packetsSent !== null && previous.packetsSent !== null && packetsSent <= previous.packetsSent
          if (track !== mic && contextTime - previous.contextTime <= 0.01 && (totalAudioEnergy === null || flatEnergy)) {
            recoveredReason = 'clock_frozen'
          } else if (micPeak >= 12 && (stalledPackets || flatEnergy)) {
            if (++stallStrikes >= 2) {
              if (track === mic) issue = 'stalled'
              else recoveredReason = 'zero_uplink_energy'
            }
          } else stallStrikes = 0
          if (weakSince !== undefined && previous.weakSince === weakSince && !flatEnergy && !stalledPackets) issue = 'weak'
        } else stallStrikes = 0
        previous = { track, mic, at, contextTime, packetsSent, energy: totalAudioEnergy, weakSince }
      } else {
        previous = undefined
        stallStrikes = 0
      }
      options.onInputIssue?.(issue)
      // Recovery and subsequent samples cannot wait for diagnostic IPC.
      try {
        const encoding = uplink.sample(track, report)
        const sampleAt = performance.now()
        const timing = options.getMicTiming()
        void window.workbench.liveVoiceMedia({
          type: 'rtc-audio-stats', callId: options.callId,
          source, micEnabled, micPeak, mixRunning, packetsSent, packetsLost, totalAudioEnergy,
          ...(Object.keys(encoding).length && { encoding }),
          ...(roundTripMs !== undefined && { roundTripMs }),
          ...(sendQueueMs !== undefined && { sendQueueMs }),
          ...(timing.lastSample !== undefined && { micSampleAgeMs: Math.round(sampleAt - timing.lastSample) }),
          ...(timing.lastSignal !== undefined && { micIdleMs: Math.round(sampleAt - timing.lastSignal) }),
          ...(timing.sinceInput !== undefined && { micWithoutTranscriptMs: Math.round(sampleAt - timing.sinceInput) }),
          ...(recoveredReason ? { recoveredReason } : {}),
        }).catch(() => {})
      } finally {
        if (recoveredReason) {
          previous = undefined
          stallStrikes = 0
          options.onRecover(recoveredReason)
        }
      }
    } catch {
      previous = undefined
      stallStrikes = 0
    } finally { reading = false }
  }
  void sample()
  const timer = setInterval(() => void sample(), LIVE_RTC_SAMPLE_MS)
  return () => { stopped = true; clearInterval(timer) }
}
