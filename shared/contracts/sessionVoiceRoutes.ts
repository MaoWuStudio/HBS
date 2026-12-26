// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel, speechServices } from '../providers/capabilities/speech'
import { isRealtimeChannel, realtimeModel } from '../providers/capabilities/realtimeVoice'
import {
  isCustomModalityChannelId, isLiveVoiceProviderId, isVoiceProviderId, normalizeLiveVoiceExecutionPreference,
  sessionVoiceChannel, type LiveCallRoute, type VoiceSettingsSnapshotDto,
} from './voiceRouting'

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

/** Both the picker and the dialer bind to the same capability slots. */
export function resolveLiveCallModes(
  models: VoiceSettingsSnapshotDto['liveCallModels'],
  rawExecution: unknown,
  provider: string | undefined,
  settings: { channelId?: string | undefined; videoModel?: string | undefined } | undefined,
  metadata: Metadata,
): { audio: LiveCallRoute; video: LiveCallRoute } | undefined {
  const execution = normalizeLiveVoiceExecutionPreference(rawExecution)
  if (!models?.length || !execution || execution === 'off') return
  const route = sessionVoiceRoute(metadata, 'live')
  if (route === 'off') return
  const auto = execution === 'auto'
  const google = settings?.channelId === 'google' || settings?.channelId === 'google-vertex' ? settings.channelId : undefined
  const channel = auto ? provider && sessionVoiceChannel(provider) : execution === 'google' ? google : execution
  if (auto && provider && !channel) return
  const audio = models.find(item => {
    if (typeof route === 'object') return item.channelId === route.channelId && item.model === route.model
    if (channel && channel !== item.channelId) return false
    if (execution === 'google' && item.channelId === 'openai') return false
    return auto ? item.automaticVoice : item.fixedVoice
  })
  if (!audio) return
  // Only automatic routing offers explicit video selections across provider families.
  const selectedVideo = settings?.videoModel?.trim()
  const video = models.find(item => item.video && item.channelId === audio.channelId && (!selectedVideo || item.model === selectedVideo))
    ?? (auto && selectedVideo ? models.find(item => item.video && item.model === selectedVideo) : undefined)
  if (!video || video.model === audio.model) return
  return { audio, video }
}
