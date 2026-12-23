// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel, speechServices } from '../providers/capabilities/speech'
import { isRealtimeChannel, realtimeModel } from '../providers/capabilities/realtimeVoice'
import { isCustomModalityChannelId, isLiveVoiceProviderId, isVoiceProviderId } from './voiceRouting'

export const voiceRouteKeys = { stt: 'speechToTextRoute', live: 'liveVoiceRoute', tts: 'textToSpeechRoute' } as const
export type VoiceSlot = keyof typeof voiceRouteKeys
export type SessionVoiceRoute = 'auto' | 'off' | { channelId: string; model: string }
type Metadata = Readonly<Record<string, unknown>> | null | undefined

function parse(slot: VoiceSlot, value: unknown): SessionVoiceRoute {
  if (value === 'auto' || value === 'off') return value
  if (value && typeof value === 'object' && !Array.isArray(value) && 'channelId' in value && 'model' in value
    && Object.keys(value).every(k => k === 'channelId' || k === 'model')) {
    const { channelId, model } = value
    if (typeof channelId === 'string' && typeof model === 'string' && model && model.trim() === model && !/[\0\r\n]/u.test(model)
      && (!isSpeechChannel(channelId) || speechServices[channelId].some(item => item.kind === slot && item.id === model))
      && (!isRealtimeChannel(channelId) || !!realtimeModel(channelId, model))
      && (channelId === 'google-vertex' || (slot === 'live' ? isLiveVoiceProviderId(channelId)
        : isVoiceProviderId(channelId) || isCustomModalityChannelId(channelId)))) return { channelId, model }
  }
  throw new TypeError('voice_route_invalid')
}

export function validateSessionVoiceRoutes(metadata: Metadata) {
  for (const slot of Object.keys(voiceRouteKeys) as VoiceSlot[]) {
    const value = metadata?.[voiceRouteKeys[slot]]
    if (value != null) parse(slot, value)
  }
}

/** Absent overrides preserve the execution snapshot captured at session creation. */
export function sessionVoiceRoute(metadata: Metadata, slot: VoiceSlot) {
  const value = metadata?.[voiceRouteKeys[slot]]
  if (value == null) return undefined
  try { return parse(slot, value) }
  catch { return 'off' as const }
}

export function voiceRouteExecution(metadata: Metadata, slot: VoiceSlot) {
  const route = sessionVoiceRoute(metadata, slot)
  if (typeof route !== 'object') return route
  return route.channelId === 'google-vertex' ? 'google' : route.channelId
}
