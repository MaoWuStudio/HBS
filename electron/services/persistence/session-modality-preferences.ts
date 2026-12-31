// SPDX-License-Identifier: MPL-2.0
import type { AgentProfile } from '@shared/agents/agentProfiles'
import { resolveSessionAgentProfile } from '@shared/agents/agentAssetAssembly'
import { sessionModalityChannel } from '@shared/runtime/sessionExecutionRoute'
import { isLocalLiveChannelId } from '@shared/contracts/voiceRouting'
import { readLocalLiveRoute } from '@shared/contracts/localLiveVoice'
import { sessionVoiceRoute, voiceRouteExecution } from '@shared/contracts/sessionVoiceRoutes'
import type { AppConfig } from '../config/config-store'
import type { PersistedVoiceSettings } from '../config/modality-settings'

export function sessionVoiceProvider(metadata: Readonly<Record<string, unknown>> | null, config: AppConfig, active?: unknown) {
  const profile = resolveSessionAgentProfile(metadata, config.agentProfiles ?? [])
  return sessionModalityChannel(metadata, typeof active === 'string' ? active : undefined, profile?.apiProvider)
}

/** Resolve on the request copy. Never write a chat's destination to account-wide preferences. */
export function scopedVoiceConfig<T extends Pick<AppConfig, 'voiceSettings'>>(config: T, metadata: Readonly<Record<string, unknown>> | null | undefined): T {
  let voice: PersistedVoiceSettings | undefined
  for (const [slot, key] of [['stt', 'speechToText'], ['live', 'live'], ['tts', 'textToSpeech']] as const) {
    const route = sessionVoiceRoute(metadata, slot)
    if (!route) continue
    voice ??= { ...config.voiceSettings }
    const settings: NonNullable<PersistedVoiceSettings[typeof key]> = { ...voice[key], execution: voiceRouteExecution(metadata, slot) }
    if (typeof route === 'object') {
      settings.channelId = route.channelId
      if (slot === 'live' && isLocalLiveChannelId(route.channelId)) {
        const routes = voice.live?.localRoutes
        const raw: unknown = routes?.[route.channelId]
        const saved = readLocalLiveRoute(raw)
        // Keep an unreadable profile intact so the dialer can reject it instead of silently using defaults.
        if (raw === undefined || saved && saved.model !== route.model) {
          settings.localRoutes = { ...routes, [route.channelId]: { model: route.model } }
        }
      } else if (slot === 'tts' && settings.execution === 'minimax') settings.minimaxModel = route.model
      else if (settings.execution === 'xiaomi_mimo') { /* MiMo has one fixed model per operation. */ }
      else if (slot === 'live' && settings.execution === 'doubao_voice') settings.doubaoVoiceModel = route.model
      else if (slot === 'live' && settings.execution === 'qwen') settings.qwenModel = route.model
      else if (settings.execution === 'google') settings.googleModel = route.model
      else if (settings.execution !== 'xai') settings.openaiModel = route.model
    } else delete settings.channelId
    voice[key] = settings
  }
  return voice ? { ...config, voiceSettings: voice } : config
}

/** Raw future values remain intact; resolution into a supported enum is a separate operation. */
export function inheritSessionImageGenerationExecution(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  profiles: AgentProfile[],
  globalDefault: unknown,
): unknown {
  if (metadata?.imageGenerationExecution !== undefined) return metadata.imageGenerationExecution
  const profile = resolveSessionAgentProfile(metadata, profiles)
  return profile?.imageGenerationExecution !== undefined
    ? profile.imageGenerationExecution
    : globalDefault === undefined ? 'auto' : globalDefault
}

export function inheritSessionSpeechToTextExecution(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  profiles: AgentProfile[],
  globalDefault: unknown,
): unknown {
  const route = voiceRouteExecution(metadata, 'stt')
  if (route !== undefined) return route
  if (metadata?.speechToTextExecution !== undefined) return metadata.speechToTextExecution
  const profile = resolveSessionAgentProfile(metadata, profiles)
  return profile?.speechToTextExecution !== undefined
    ? profile.speechToTextExecution
    : globalDefault === undefined ? 'auto' : globalDefault
}

export function inheritSessionTextToSpeechExecution(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  profiles: AgentProfile[],
  globalDefault: unknown,
): unknown {
  const route = voiceRouteExecution(metadata, 'tts')
  if (route !== undefined) return route
  if (metadata?.textToSpeechExecution !== undefined) return metadata.textToSpeechExecution
  const profile = resolveSessionAgentProfile(metadata, profiles)
  return profile?.textToSpeechExecution !== undefined
    ? profile.textToSpeechExecution
    : globalDefault === undefined ? 'auto' : globalDefault
}

export function inheritSessionLiveVoiceExecution(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
  profiles: AgentProfile[],
  globalDefault: unknown,
): unknown {
  const route = voiceRouteExecution(metadata, 'live')
  if (route !== undefined) return route
  if (metadata?.liveVoiceExecution !== undefined) return metadata.liveVoiceExecution
  const profile = resolveSessionAgentProfile(metadata, profiles)
  return profile?.liveVoiceExecution !== undefined
    ? profile.liveVoiceExecution
    : globalDefault === undefined ? 'auto' : globalDefault
}
