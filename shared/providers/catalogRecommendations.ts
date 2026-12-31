// SPDX-License-Identifier: MPL-2.0
import { speechServices } from './capabilities/speech'
import { realtimeModels } from './capabilities/realtimeVoice'
import { QWEN_IMAGE } from '../contracts/modalityRouting'
import type { OFFICIAL_API_PROVIDER_PRESETS } from './providerDefaults'
import { isChatCatalogModel } from './modelDirectory'
import type { ProviderCatalogModel } from './providerModelCatalog'

type Provider = typeof OFFICIAL_API_PROVIDER_PRESETS[number]['id'] | 'doubao_voice'
type Model = Pick<ProviderCatalogModel, 'id'> & Partial<ProviderCatalogModel>
type Purpose = 'chat' | 'stt' | 'tts' | 'live' | 'image' | 'video' | 'model3d' | 'companion'
type Tracks = Partial<Record<Purpose, readonly string[]>>

// # matches a release number, never an arbitrary suffix. Match the wire IDs
// actually supplied by the channel. Products sharing a family remain distinct.
const gemini: Tracks = {
  chat: ['gemini-#-helium', 'gemini-#-neon', 'gemini-#-carbon'],
  stt: ['gemini-transcribe-#', 'gemini-transcribe-live-#'],
  tts: ['gemini-#-flash-tts'],
  video: ['gemini-omni-#-flash'],
}
const recommendations: Record<Provider, Tracks> = {
  openai: {
    chat: ['gpt-#-astra', 'gpt-#-sol', 'gpt-#-terra', 'gpt-#-luna'],
    image: ['gpt-image-#-flare', 'gpt-image-#-sunburst'],
    live: ['gpt-realtime-#', 'gpt-realtime-#-mini', 'gpt-live-#'],
    stt: ['gpt-transcribe', 'gpt-transcribe-#'],
    // This companion is used by Realtime, not an independent dictation target.
    companion: ['gpt-live-transcribe'],
  },
  google: { ...gemini, image: ['gemini-nano-banana-#'], live: ['gemini-live-1'] },
  'google-vertex': { ...gemini, live: ['gemini-#-live'] },
  deepseek: { chat: ['deepseek-v#-flash', 'deepseek-v#-pro'], stt: ['deepseek-asr'], tts: ['deepseek-tts'] },
  anthropic: { chat: ['claude-opus-#', 'claude-sonnet-#', 'claude-haiku-#', 'claude-fable-#'] },
  xai: { chat: ['grok-#', 'grok-#-fast'], live: ['grok-voice-#'] },
  qwen: {
    chat: ['qwen#-max', 'qwen#-plus', 'qwen#-flash'],
    live: ['qwen-audio-#-live', 'qwen-audio-#-realtime-plus', 'qwen-audio-#-realtime-flash', 'qwen#-omni-flash-realtime'],
    image: ['qwen-image-#'],
  },
  moonshotai: { chat: ['kimi-k#', 'kimi-k#-pro', 'kimi-k#-pro-highspeed'] },
  zhipuai: { chat: ['glm-#', 'glm-#-flash', 'glm-#-flashx'] },
  minimax: { tts: ['speech-#-turbo', 'speech-#-hd'], chat: ['minimax-m#', 'minimax-m#-highspeed', 'minimax-m#-flash'] },
  doubao_voice: { live: ['doubao-seeduplex-#', 'doubao-seed-realtime-#'] },
  volcengine: {
    chat: ['doubao-seed-#-pro', 'doubao-seed-#-lite', 'doubao-seed-#-turbo'],
    video: ['doubao-seedance-#', 'doubao-seedance-#-fast', 'doubao-seedance-#-flash'],
  },
  tencent_hunyuan: { chat: ['hy#', 'hy#-flash'], model3d: ['hy-3d-#', 'hy-3d-#-flash'] },
  xiaomi_mimo: { stt: ['mimo-v#-asr'], tts: ['mimo-v#-tts'], chat: ['mimo-v#-pro', 'mimo-v#-pro-ultraspeed', 'mimo-v#-flash'] },
  meta_muse: {
    chat: ['muse-ember-#', 'muse-wonder-#', 'muse-spark-#'],
    image: ['muse-image-#'], video: ['muse-video-#'], live: ['muse-realtime-voice-#'],
  },
}

// These channels expose dedicated services separately from their chat listing.
// Only the named built-in services may use the host's scoped reference rows.
const separateServices: Partial<Record<Provider, readonly string[]>> = {
  qwen: [QWEN_IMAGE, ...realtimeModels.qwen.map(item => item.id)],
  doubao_voice: realtimeModels.doubao_voice.map(item => item.id),
  xai: realtimeModels.xai.map(item => item.id),
  minimax: speechServices.minimax.map(row => row.id),
  xiaomi_mimo: speechServices.xiaomi_mimo.map(row => row.id),
  deepseek: ['deepseek-asr', 'deepseek-tts'],
  meta_muse: ['muse-image-2.0', 'muse-video-2.0', 'muse-realtime-voice-1.0'],
  tencent_hunyuan: ['hy-3d-3.6', 'hy-3d-3.6-flash'],
  'google-vertex': ['gemini-4-live', 'gemini-3.8-flash-tts', 'gemini-3.5-transcribe', 'gemini-3.5-transcribe-live', 'gemini-omni-1.2-flash'],
}

export function recommendedService(provider: string, id: string) {
  return Object.hasOwn(separateServices, provider) && separateServices[provider as Provider]?.includes(id) === true
}

export function initialCatalogPreset(provider: string, direct: boolean) {
  if (!direct) return 'rules'
  return Object.hasOwn(recommendations, provider) ? 'recommended' : 'current'
}

const releaseNumber = /\d+(?:[.-]\d+)*(?![\da-z])/u

function trackName(id: string) {
  if (id === 'gemini-helium') return 'gemini-#-helium'
  if (id === 'deepseek-flash') return 'deepseek-v#-flash'
  if (id === 'gemini-live-1') return id
  if (/^qwen-(?:max|plus|flash)$/u.test(id)) return id.replace('qwen-', 'qwen#-')
  const track = id.replace(releaseNumber, '#')
  if (track === 'gemini-#-transcribe') return 'gemini-transcribe-#'
  if (track === 'gemini-#-transcribe-live') return 'gemini-transcribe-live-#'
  return track
}

export function recommendedTrack(provider: string, row: Model, reference: boolean) {
  if (!Object.hasOwn(recommendations, provider)) return
  const direct = provider as Provider
  const service = recommendedService(provider, row.id)
  // MiniMax and GLM have a curated reference directory in lieu of a model
  // listing. Listing chat choices does not verify account permissions.
  if (reference && !service && direct !== 'minimax' && direct !== 'zhipuai') return
  const id = row.id.toLowerCase().replace(direct === 'google-vertex' ? /^google\//u : /^models\//u, '')
  if (id.includes('#')) return
  const bare = id.replace(/[-_]20\d{2}-?\d{2}-?\d{2}$/u, '').replace(/-\d{6}$/u, '')
  const track = trackName(bare)
  const rules = recommendations[direct]
  for (const purpose of Object.keys(rules) as Purpose[]) {
    if (!rules[purpose]?.includes(track)) continue
    if (purpose === 'chat' ? !isChatCatalogModel(row)
      : purpose === 'companion' ? row.declaredOperations?.stt === false
        : !row.capabilities?.includes(purpose)) continue
    const rolling = bare === 'gemini-helium' || bare === 'deepseek-flash'
    return { track, rolling, release: bare.match(releaseNumber)?.[0]?.replaceAll('-', '.') }
  }
}
