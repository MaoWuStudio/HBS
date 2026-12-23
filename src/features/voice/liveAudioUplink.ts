// SPDX-License-Identifier: MPL-2.0
import { LIVE_AUDIO_CODECS, type LiveAudioCaptureStats, type LiveAudioEncodingStats } from '@shared/contracts/voiceRouting'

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
