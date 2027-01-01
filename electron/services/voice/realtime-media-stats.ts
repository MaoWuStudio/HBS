// SPDX-License-Identifier: MPL-2.0
import { LIVE_AUDIO_CODECS } from '@shared/contracts/voiceRouting'
import { isLiveRecord } from './live-wire-utils'

// Only return validated counters and media format fields. Raw RTC reports can
// contain device names, network addresses and transcript content.
export function readRtcVideoStats(raw: unknown) {
  if (!isLiveRecord(raw)) throw new Error('live_media_invalid')
  const stats: Record<string, number> = {}
  for (const key of ['captureWidth', 'captureHeight', 'captureFps', 'targetFps', 'limitFps', 'encodedWidth', 'encodedHeight', 'encodedFps',
    'framesSent', 'kbps', 'encodeMs', 'cpuLimited', 'bandwidthLimited']) {
    const value = raw[key]
    if (value === undefined) continue
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('live_media_invalid')
    stats[key] = value
  }
  return stats
}

export function readRtcAudioStats(payload: Readonly<Record<string, unknown>>, rtc: boolean) {
  const { recoveredReason } = payload
  if (recoveredReason !== undefined && recoveredReason !== 'clock_frozen' && recoveredReason !== 'zero_uplink_energy') {
    throw new Error('live_media_invalid')
  }
  if (!rtc) return
  const { source, micEnabled, mixRunning, micPeak, packetsSent, packetsLost, totalAudioEnergy, roundTripMs, sendQueueMs } = payload
  if ((source !== 'mic' && source !== 'mix' && source !== 'none')
    || typeof micEnabled !== 'boolean' || (mixRunning !== null && typeof mixRunning !== 'boolean')
    || typeof micPeak !== 'number' || !Number.isFinite(micPeak)
    || ![payload.micSampleAgeMs, payload.micIdleMs].every(value => value === undefined
      || (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0))
    || ![packetsSent, packetsLost, totalAudioEnergy].every(value => value === null || Number.isFinite(value))
    || ![roundTripMs, sendQueueMs, payload.micWithoutTranscriptMs].every(value => value === undefined || Number.isFinite(value))) {
    throw new Error('live_media_invalid')
  }
  const encoding: Record<string, string | number | boolean> = {}
  if (payload.encoding !== undefined) {
    const format = payload.encoding
    if (!isLiveRecord(format)) throw new Error('live_media_invalid')
    if (format.codec !== undefined) {
      const codec = LIVE_AUDIO_CODECS.find(name => name === format.codec)
      if (!codec) throw new Error('live_media_invalid')
      encoding.codec = codec
    }
    if (format.opusStereo !== undefined) {
      if (typeof format.opusStereo !== 'boolean') throw new Error('live_media_invalid')
      encoding.opusStereo = format.opusStereo
    }
    for (const key of ['rtpClockHz', 'codecChannels', 'trackSampleRate', 'trackChannels', 'payloadKbps']) {
      const n = format[key]
      if (n === undefined) continue
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0
        || (key !== 'payloadKbps' && (!Number.isSafeInteger(n) || n === 0))) throw new Error('live_media_invalid')
      encoding[key] = n
    }
  }
  return {
    source, micEnabled, micPeak, mixRunning, packetsSent, packetsLost, totalAudioEnergy,
    roundTripMs, sendQueueMs, ...encoding,
    micSampleAgeMs: payload.micSampleAgeMs, micIdleMs: payload.micIdleMs,
    ...(payload.micWithoutTranscriptMs !== undefined && { micWithoutTranscriptMs: payload.micWithoutTranscriptMs }),
    ...(recoveredReason ? { recoveredReason } : {}),
  }
}
