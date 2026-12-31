// SPDX-License-Identifier: MPL-2.0
import { DOUBAO_VOICE_ENDPOINT } from '../providerDefaults'
import { resolveOfficialQwenHostname } from '../openaiProtocol'
import { liveVideoProfiles, type LiveVideoProfile } from './liveVideo'
import { isOfficialXaiEndpoint } from './xai'

// A new model can reuse an existing wire profile. Model IDs alone don't tell us
// where Qwen accepts the voice field or which service version Seed expects.
const qwenWorkspace = { protocol: 'qwen-omni-workspace', voice: 'Tina', video: true, frames: liveVideoProfiles.qwenOmni } as const
const qwenPublic = { protocol: 'qwen-omni', voice: 'Tina', video: true, frames: liveVideoProfiles.qwenOmni } as const
const qwenAudio = { protocol: 'qwen-audio', voice: 'longanqian_v3.1', video: false } as const
const doubaoBase = DOUBAO_VOICE_ENDPOINT.replace('https:', 'wss:')
const doubaoVoice = 'zh_female_vv_jupiter_bigtts'
const seeduplex = { protocol: 'seeduplex', voice: doubaoVoice, video: false, url: doubaoBase + '/duplex/realtime/dialogue' } as const
const seedRealtime = { protocol: 'seed-realtime', voice: doubaoVoice, video: true, frames: liveVideoProfiles.seedRealtime, url: doubaoBase + '/realtime' } as const
const grokVoice = { protocol: 'grok-voice', voice: 'eve', video: false } as const

const QWEN_OMNI_PUBLIC = 'qwen3.5-omni-flash-realtime'
const SEEDUPLEX = 'doubao-seeduplex-3.0'
const GROK_VOICE = 'grok-voice-3.0'

export const META_DEFAULT_LIVE_VOICE = 'jade' as const

export interface GoogleLiveModelCapabilities {
  readonly supportsToolScheduling: boolean
  readonly thinkingLevel?: 'LOW'
  readonly multiTurnHistorySeeding: boolean
}

export function resolveGoogleLiveModelCapabilities(modelId: string): GoogleLiveModelCapabilities {
  const id = modelId.trim().toLowerCase()
  const isExtendedThinking = id === 'gemini-3.8-live-extended-thinking'
  return {
    supportsToolScheduling: !isExtendedThinking,
    ...(isExtendedThinking ? { thinkingLevel: 'LOW' as const } : {}),
    multiTurnHistorySeeding: id === 'gemini-4-live',
  }
}

export function resolveRealtimeTranscriptionModel(channel: Exclude<RealtimeChannel, 'doubao_voice'>): string {
  return channel === 'qwen' ? 'qwen3-asr-flash-realtime' : 'grok-transcribe'
}

export function usesOpenAiTranscribeLanguageArray(modelId: string): boolean {
  return modelId.trim().toLowerCase() === 'gpt-live-transcribe'
}

export function usesBridgeScreenReplyCheckpoint(input: {
  readonly provider?: string | undefined
  readonly protocol?: string | undefined
  readonly model?: string | undefined
}): boolean {
  return input.provider === 'doubao_voice'
    || input.protocol === 'qwen-live'
    || input.provider === 'meta_muse'
    || input.model === 'gemini-live-duplex-1'
}

// The ordinary chat listings may omit the separately documented speech services.
// Order also defines the preference among enabled, automatic call targets.
export const realtimeModels = {
  qwen: [
    { id: 'qwen3.8-omni-flash-realtime', label: 'Qwen3.8 Omni Flash Realtime', ...qwenWorkspace },
    { id: QWEN_OMNI_PUBLIC, label: 'Qwen3.5 Omni Flash Realtime', ...qwenPublic },
    { id: 'qwen-audio-3.1-realtime-flash', label: 'Qwen Audio 3.1 Realtime Flash', ...qwenAudio },
    { id: 'qwen-audio-3.1-realtime-plus', label: 'Qwen Audio 3.1 Realtime Plus', ...qwenAudio },
    { id: 'qwen-audio-4-live', label: 'Qwen Audio 4 Live', protocol: 'qwen-live', voice: 'zhixia', video: false },
  ],
  doubao_voice: [
    { id: SEEDUPLEX, label: 'Doubao Seeduplex 3.0', ...seeduplex, sessionModel: '1.2.6.1' },
    { id: 'doubao-seed-realtime-1.0', label: 'Doubao Seed Realtime 1.0', ...seedRealtime, sessionModel: '1.3.0.0' },
  ],
  xai: [{ id: GROK_VOICE, label: 'Grok Voice 3.0', ...grokVoice }],
} as const

export type RealtimeChannel = keyof typeof realtimeModels
export function isRealtimeChannel(id: unknown): id is RealtimeChannel {
  return typeof id === 'string' && Object.hasOwn(realtimeModels, id)
}

const channels = Object.keys(realtimeModels).filter(isRealtimeChannel)
export function realtimeChannelForModel(model: string) {
  return channels.find(channel => realtimeModel(channel, model))
}

export function realtimePreset(provider: RealtimeChannel, settings?: { qwenModel?: string; doubaoVoiceModel?: string }) {
  if (provider === 'xai') return GROK_VOICE
  if (provider === 'doubao_voice') return settings?.doubaoVoiceModel || SEEDUPLEX
  return settings?.qwenModel || QWEN_OMNI_PUBLIC
}

export function realtimeModel(provider: string, model: string) {
  return isRealtimeChannel(provider) ? realtimeModels[provider].find(item => item.id === model) : undefined
}

/** Resolve pacing after admission, including calls which switch to a video model on first share. */
export function liveVideoProfile(provider: string, model: string, duplexRtc = false): LiveVideoProfile {
  if (provider === 'openai') return liveVideoProfiles.openai
  if (provider === 'google' || provider === 'google-vertex') return duplexRtc ? liveVideoProfiles.geminiRtc : liveVideoProfiles.gemini
  const profile = realtimeModel(provider, model)
  return profile?.video ? profile.frames : liveVideoProfiles.local
}

// https://help.aliyun.com/zh/model-studio/omni-realtime-websocket-access
// https://docs.grok.com/developers/model-capabilities/audio/speech-to-speech
export function realtimeEndpoint(provider: RealtimeChannel, baseUrl?: string) {
  if (provider === 'doubao_voice') {
    if (!baseUrl || baseUrl.replace(/\/+$/u, '') === DOUBAO_VOICE_ENDPOINT) {
      return seedRealtime.url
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
  const profile = realtimeModel(provider, model)
  return !!url && !!profile && (profile.protocol !== 'qwen-omni-workspace' && profile.protocol !== 'qwen-live'
    || url.includes('.maas.aliyuncs.com/'))
}
