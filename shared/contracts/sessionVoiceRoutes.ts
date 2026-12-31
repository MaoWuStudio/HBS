// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel, speechServices } from '../providers/capabilities/speech'
import { isRealtimeChannel, realtimeModel } from '../providers/capabilities/realtimeVoice'
import {
  isCustomModalityChannelId, isLiveVoiceProviderId, isLocalLiveChannelId, isVoiceProviderId, normalizeLiveVoiceExecutionPreference,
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

function resolveLiveCallTargetContext(
  models: VoiceSettingsSnapshotDto['liveCallModels'],
  rawExecution: unknown,
  provider: string | undefined,
  settings: { channelId?: string | undefined; videoModel?: string | undefined } | undefined,
  metadata: Metadata,
) {
  const route = sessionVoiceRoute(metadata, 'live')
  if (route === 'off') return { route } as const
  if (typeof route === 'object') {
    const primary = models?.find(item => item.channelId === route.channelId && item.model === route.model)
    return { route, models, primary, auto: false } as const
  }
  const execution = normalizeLiveVoiceExecutionPreference(rawExecution)
  if (!models?.length || !execution || execution === 'off') return { route } as const
  const auto = execution === 'auto'
  const google = settings?.channelId === 'google' || settings?.channelId === 'google-vertex' ? settings.channelId : undefined
  const channel = auto ? provider && sessionVoiceChannel(provider) : execution === 'google' ? google : execution
  if (auto && provider && !channel) return { route } as const
  const eligible = models.filter(item => {
    if (channel) return item.channelId === channel
    if (execution === 'google') return item.channelId === 'google' || item.channelId === 'google-vertex'
    return true
  })
  const primary = eligible.find(item => auto ? item.automaticVoice : item.fixedVoice)
  return { route, auto, models, primary, eligible } as const
}

/** Both the picker and the dialer bind to the same capability slots. */
export function resolveLiveCallModes(
  models: VoiceSettingsSnapshotDto['liveCallModels'],
  rawExecution: unknown,
  provider: string | undefined,
  settings: { channelId?: string | undefined; videoModel?: string | undefined } | undefined,
  metadata: Metadata,
): { audio: LiveCallRoute; video: LiveCallRoute } | undefined {
  const ctx = resolveLiveCallTargetContext(models, rawExecution, provider, settings, metadata)
  const audio = ctx.primary
  if (!ctx.models || !audio) return
  // Single-model transports never inherit another route's video preference,
  // even if a loopback deployment happens to share a cloud model's ID.
  if (isLocalLiveChannelId(audio.channelId) || isRealtimeChannel(audio.channelId)) {
    return audio.video ? { audio, video: audio } : undefined
  }
  const selectedVideo = settings?.videoModel?.trim()
  const video = ctx.models.find(item => item.video && item.channelId === audio.channelId
    && (selectedVideo ? item.model === selectedVideo : item.defaultVideo && !audio.video))
    ?? (ctx.auto && selectedVideo
      ? ctx.models.find(item => item.video && item.model === selectedVideo && !isLocalLiveChannelId(item.channelId)) : undefined)
    ?? (audio.video ? audio : undefined)
  if (!video) return
  return { audio, video }
}

/** Single-option call model resolution shared by the composer picker and routing logic. */
export function resolveSingleLiveCallRoute(
  models: VoiceSettingsSnapshotDto['liveCallModels'],
  rawExecution: unknown,
  provider: string | undefined,
  settings: { channelId?: string | undefined; videoModel?: string | undefined } | undefined,
  metadata: Metadata,
): { readonly channelId: string; readonly model: string } | undefined {
  const ctx = resolveLiveCallTargetContext(models, rawExecution, provider, settings, metadata)
  if (ctx.route === 'off') return undefined
  if (typeof ctx.route === 'object') return ctx.route
  if (ctx.primary) return ctx.primary
  const selectedVideo = settings?.videoModel?.trim()
  return ctx.eligible?.find(item => item.video && (selectedVideo ? item.model === selectedVideo : item.defaultVideo))
}
