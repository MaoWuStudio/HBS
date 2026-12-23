// SPDX-License-Identifier: MPL-2.0
import { DOUBAO_VOICE_ENDPOINT } from '../providerDefaults'
import { resolveOfficialQwenHostname } from '../openaiProtocol'
import { isOfficialXaiEndpoint } from './xai'

export const QWEN_OMNI_WORKSPACE = 'qwen3.8-omni-flash-realtime'
export const QWEN_OMNI_PUBLIC = 'qwen3.5-omni-flash-realtime'
export const SEEDUPLEX = 'doubao-seeduplex-3.0'
export const SEED_REALTIME = 'doubao-seed-realtime-1.0'
export const GROK_VOICE = 'grok-voice-3.0'
export const QWEN_IMAGE_BASE64_LIMIT = 256 * 1024

// The ordinary chat listings may omit the separately documented speech services.
// Order also defines the preference among enabled, automatic call targets.
export const realtimeModels = {
  qwen: [
    { id: QWEN_OMNI_WORKSPACE, label: 'Qwen3.8 Omni Flash Realtime', voice: 'Tina', video: true },
    { id: QWEN_OMNI_PUBLIC, label: 'Qwen3.5 Omni Flash Realtime', voice: 'Tina', video: true },
    { id: 'qwen-audio-3.1-realtime-flash', label: 'Qwen Audio 3.1 Realtime Flash', voice: 'longanqian_v3.1', video: false },
    { id: 'qwen-audio-3.1-realtime-plus', label: 'Qwen Audio 3.1 Realtime Plus', voice: 'longanqian_v3.1', video: false },
  ],
  doubao_voice: [
    { id: SEEDUPLEX, label: 'Doubao Seeduplex 3.0', voice: 'zh_female_vv_jupiter_bigtts', video: false },
    { id: SEED_REALTIME, label: 'Doubao Seed Realtime 1.0', voice: 'zh_female_vv_jupiter_bigtts', video: true },
  ],
  xai: [{ id: GROK_VOICE, label: 'Grok Voice 3.0', voice: 'eve', video: false }],
} as const

export type RealtimeChannel = keyof typeof realtimeModels
export function isRealtimeChannel(id: unknown): id is RealtimeChannel {
  return id === 'qwen' || id === 'xai' || id === 'doubao_voice'
}

export function realtimePreset(provider: RealtimeChannel, settings?: { qwenModel?: string; doubaoVoiceModel?: string }) {
  if (provider === 'xai') return GROK_VOICE
  if (provider === 'doubao_voice') return settings?.doubaoVoiceModel || SEEDUPLEX
  return settings?.qwenModel || QWEN_OMNI_PUBLIC
}

export function realtimeModel(provider: string, model: string) {
  return isRealtimeChannel(provider) ? realtimeModels[provider].find(item => item.id === model) : undefined
}

// https://help.aliyun.com/zh/model-studio/omni-realtime-websocket-access
// https://docs.grok.com/developers/model-capabilities/audio/speech-to-speech
export function realtimeEndpoint(provider: RealtimeChannel, baseUrl?: string) {
  if (provider === 'doubao_voice') {
    if (!baseUrl || baseUrl.replace(/\/+$/u, '') === DOUBAO_VOICE_ENDPOINT) {
      return DOUBAO_VOICE_ENDPOINT.replace('https:', 'wss:') + '/realtime'
    }
    return
  }
  if (provider === 'xai') {
    if (isOfficialXaiEndpoint(baseUrl) || baseUrl?.replace(/\/+$/u, '') === 'https://api.grok.com/v1') {
      return 'wss://api.grok.com/v1/realtime'
    }
    return
  }
  const host = resolveOfficialQwenHostname(baseUrl)
  if (host && /^(?:dashscope(?:-intl)?|[a-z0-9-]+\.(?:cn-beijing|ap-southeast-1)\.maas)\.aliyuncs\.com$/u.test(host)) {
    return 'wss://' + host + '/api-ws/v1/realtime'
  }
}

export function supportsRealtimeEndpoint(provider: RealtimeChannel, model: string, baseUrl?: string) {
  const url = realtimeEndpoint(provider, baseUrl)
  return !!url && !!realtimeModel(provider, model) && (model !== QWEN_OMNI_WORKSPACE || url.includes('.maas.aliyuncs.com/'))
}
