// SPDX-License-Identifier: MPL-2.0
import { customRealtimeUrl, localLiveProfile, localRealtimeUrl, readLocalLiveRoute } from '@shared/contracts/localLiveVoice'
import { classifyVoiceChannelEndpoint, isLocalLiveChannelId, type ClassifiedVoiceEndpoint } from '@shared/contracts/voiceRouting'
import { decideModel } from '@shared/providers/modelDirectory'
import { providerAdmission } from '../providers/catalog/model-admission'
import type { ApiProviderConfig } from './provider-api-key-config'

export function voiceEndpoint(id: string, channel: ApiProviderConfig, url: unknown): ClassifiedVoiceEndpoint {
  const endpoint = classifyVoiceChannelEndpoint(id, url)
  if (!isLocalLiveChannelId(id)) return endpoint
  const runtime = channel.localRuntime
  const direct = !channel.protocolAdapterId && channel.authType !== 'oauth' && !channel.localRuntimeUnavailable
    && !channel.modelPolicy?.disabled && !channel.modelPolicyUnavailable && !channel.modelAllowlistUnavailable
  const registeredUrl = localRealtimeUrl(channel.baseUrl)
  const remote = !runtime && customRealtimeUrl(id, channel.baseUrl)
  const bound = remote ? remote === endpoint.realtimeWsUrl : !!registeredUrl && !!localRealtimeUrl(url)
  const allowed = direct && endpoint.protocol === 'openai_compatible_relay' && bound
    && (runtime?.engine !== 'generation' || runtime.generationProtocol === 'live' && endpoint.realtimeWsUrl === registeredUrl)
    && runtime?.engine !== 'ollama'
  if (runtime?.engine === 'generation' && runtime.generationProtocol === 'live') {
    return { ...endpoint, supportsSpeechToText: false, supportsTextToSpeech: false, supportsStreamingStt: false,
      supportsLiveVoice: allowed && endpoint.supportsLiveVoice, realtimeWsUrl: allowed ? endpoint.realtimeWsUrl : undefined }
  }
  return allowed ? endpoint : { ...endpoint, supportsLiveVoice: false, realtimeWsUrl: undefined }
}

export function localLiveTarget(id: string, channel: ApiProviderConfig, saved: unknown, explicit?: string) {
  if (!isLocalLiveChannelId(id) || !voiceEndpoint(id, channel, channel.baseUrl).supportsLiveVoice) return
  const runtime = channel.localRuntime
  const registered = runtime?.engine === 'generation' ? runtime.generationModels ?? {} : undefined
  const route = readLocalLiveRoute(saved)
  if (saved !== undefined && !route) return
  const remote = customRealtimeUrl(id, channel.baseUrl)
  if (remote && (!route || !saved || typeof saved !== 'object' || !('remoteEnabled' in saved) || saved.remoteEnabled !== true
    || explicit !== undefined && explicit !== route.model)) return
  const admission = providerAdmission(id, channel)
  const model = explicit ?? route?.model ?? (registered
    ? Object.keys(registered).find(name => registered[name]?.enabled)
    : channel.defaultModel ?? channel.modelAllowlist?.find(name => admission.decide(name, 'live').available))
  if (!model || !readLocalLiveRoute({ model })) return
  if (registered && (!Object.hasOwn(registered, model) || !registered[model]?.enabled || registered[model].kind !== 'live')) return
  // A custom model may be absent from a general chat catalog's live capability list.
  // Require explicit registration and still enforce the channel's ordinary model policy.
  const decision = registered ? decideModel(channel, model) : admission.decide(model, remote ? undefined : 'live')
  if (!decision.available) return
  const inputs = admission.inputModalities(model) ?? registered?.[model]?.inputModalities
  const profile = localLiveProfile(model, route, inputs)
  if (remote && (profile.format === 'map' || profile.format === 'moshi')) return
  // Registration hints can suggest a protocol. A model name alone cannot establish video input.
  const video = profile.video && (inputs !== undefined || (route?.model === model && route.video === true))
  return { id, model, decision, ...profile, video, remote }
}
