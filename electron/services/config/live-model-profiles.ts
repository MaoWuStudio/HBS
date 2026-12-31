// SPDX-License-Identifier: MPL-2.0
import { isLiveVoiceProviderId, isLocalLiveChannelId, type LiveModelProfile } from '@shared/contracts/voiceRouting'
import { readLocalLiveRoute, type LocalLiveCapabilities, type LocalLiveRoute } from '@shared/contracts/localLiveVoice'
import { supportsLiveVideoInput } from '@shared/contracts/modalityRouting'
import { liveVideoProfile } from '@shared/providers/capabilities/realtimeVoice'
import { OFFICIAL_API_PROVIDER_PRESETS } from '@shared/providers/providerDefaults'
import type { ApiProviderConfig } from './provider-api-key-config'
import type { PersistedVoiceSettings } from './modality-settings'

type Live = PersistedVoiceSettings['live']
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
const fields = ['channelId', 'providerId', 'model', 'protocol', 'video', 'toolMode', 'maxVideoFps', 'maxVideoLongEdge', 'remove']

function parse(raw: unknown): LiveModelProfile | undefined {
  if (!record(raw)) return
  const { channelId, providerId, maxVideoFps, maxVideoLongEdge } = raw
  if (channelId !== 'google-vertex' && !isLiveVoiceProviderId(channelId)) return
  const route = readLocalLiveRoute(raw)
  if (!route) return
  if (providerId !== undefined && (typeof providerId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/u.test(providerId)
    || channelId !== 'api_' + providerId || OFFICIAL_API_PROVIDER_PRESETS.some(item => item.id === providerId)
    || isLiveVoiceProviderId(providerId))) return
  if (maxVideoFps !== undefined && (typeof maxVideoFps !== 'number' || !Number.isFinite(maxVideoFps) || maxVideoFps <= 0)) return
  if (maxVideoLongEdge !== undefined && (typeof maxVideoLongEdge !== 'number' || !Number.isSafeInteger(maxVideoLongEdge) || maxVideoLongEdge <= 0)) return
  const { model, protocol, video, toolMode } = route
  if (!isLocalLiveChannelId(channelId)) {
    if (protocol || toolMode || video && !supportsLiveVideoInput(channelId, model)) return
    const limits = liveVideoProfile(channelId, model)
    if (maxVideoFps && maxVideoFps > limits.maxFps || maxVideoLongEdge && maxVideoLongEdge > limits.longEdge) return
  }
  return { channelId, model, ...(providerId && { providerId }), ...(protocol && { protocol }),
    ...(video !== undefined && { video }), ...(toolMode && { toolMode }),
    ...(maxVideoFps && { maxVideoFps }), ...(maxVideoLongEdge && { maxVideoLongEdge }) }
}

export function readLiveProfiles(live: Live): LiveModelProfile[] {
  return Array.isArray(live?.modelProfiles) ? live.modelProfiles.flatMap((raw: unknown) => parse(raw) ?? []) : []
}

export function liveProfile(live: Live, channelId: string, model: string) {
  return readLiveProfiles(live).find(p => p.channelId === channelId && p.model === model)
}

/** Keep credential lookup on the configured provider. Only the voice view sees these aliases. */
export function withLiveModelProviders<T extends { providers: Readonly<Record<string, ApiProviderConfig>>; voiceSettings?: PersistedVoiceSettings }>(config: T): T {
  let providers: Record<string, ApiProviderConfig> | undefined
  for (const { providerId, channelId } of readLiveProfiles(config.voiceSettings?.live)) {
    if (!providerId) continue
    providers ??= { ...config.providers }
    // A stale registration must never fall through to a different credential
    // store whose literal name happens to match the synthetic voice ID.
    if (!Object.hasOwn(config.providers, providerId) || Object.hasOwn(config.providers, channelId)) {
      delete providers[channelId]
    } else {
      providers[channelId] = config.providers[providerId]!
    }
  }
  return providers ? { ...config, providers } : config
}

function apply(profile: LiveModelProfile, previous?: LocalLiveRoute) {
  const { model, protocol, toolMode, video } = profile
  const route: LocalLiveRoute = { ...previous, model }
  if (protocol) route.protocol = protocol
  else delete route.protocol
  if (toolMode) route.toolMode = toolMode
  else delete route.toolMode
  if (video !== undefined) route.video = video
  else delete route.video
  return route
}

export function liveRouteForModel(live: Live, channelId: string, model?: string): unknown {
  const raw: unknown = live?.localRoutes?.[channelId]
  const saved = readLocalLiveRoute(raw)
  if (raw !== undefined && !saved) return raw
  const selected = model ?? saved?.model
  const profile = readLiveProfiles(live).find(item => item.channelId === channelId && (selected === undefined ? channelId.startsWith('api_') : item.model === selected))
  if (!profile) return saved
  return { ...apply(profile, saved?.model === profile.model ? saved : undefined), remoteEnabled: true }
}

/** A profile edit must not change the active voice route or the protocol of another model. */
export function updateLiveProfile(live: NonNullable<Live>, raw: unknown) {
  const profile = parse(raw)
  if (!profile || !record(raw) || Object.keys(raw).some(k => !fields.includes(k))
    || raw.remove !== undefined && typeof raw.remove !== 'boolean') throw new TypeError('invalid_live_model_profile')
  const { channelId, model } = profile
  const previous: unknown[] = Array.isArray(live.modelProfiles) ? live.modelProfiles : []
  // The first registration supplies the default for an unpinned custom channel.
  // Replace in place, retaining fields owned by newer versions.
  const next: unknown[] = []
  let matched = false
  for (const item of previous) {
    if (!record(item) || item.channelId !== channelId || item.model !== model) {
      next.push(item)
      continue
    }
    if (!raw.remove && !matched) {
      const extra = Object.fromEntries(Object.entries(item).filter(([key]) => !fields.includes(key)))
      next.push({ ...extra, ...profile })
    }
    matched = true
  }
  if (!raw.remove && !matched) next.push(profile)
  live.modelProfiles = next
  const route = live.localRoutes?.[channelId]
  if (route?.model === model && isLocalLiveChannelId(channelId)) {
    live.localRoutes = { ...live.localRoutes, [channelId]: apply(raw.remove ? { channelId, model } : profile, route) }
  }
}

/** Updating a legacy routing shortcut only changes the supplied fields. */
export function syncLiveRoute(live: NonNullable<Live>, channelId: string, route: LocalLiveRoute, autoVideo: boolean) {
  const profile = liveProfile(live, channelId, route.model)
  if (!profile) return
  if (route.protocol) profile.protocol = route.protocol
  if (route.toolMode) profile.toolMode = route.toolMode
  if (autoVideo) delete profile.video
  else if (route.video !== undefined) profile.video = route.video
  updateLiveProfile(live, profile)
}

export function videoLimits(profile: LiveModelProfile | undefined, caps?: LocalLiveCapabilities, clockFps?: number) {
  const maxVideoFps = Math.min(profile?.maxVideoFps ?? Infinity, caps?.maxVideoFps ?? Infinity, clockFps ?? Infinity)
  const maxVideoLongEdge = Math.min(profile?.maxVideoLongEdge ?? Infinity, caps?.maxVideoLongEdge ?? Infinity)
  return { ...(Number.isFinite(maxVideoFps) && { maxVideoFps }), ...(Number.isFinite(maxVideoLongEdge) && { maxVideoLongEdge }) }
}
