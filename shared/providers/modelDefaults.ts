// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel, MINIMAX_TURBO, MIMO_ASR, MIMO_TTS, speechServices } from './capabilities/speech'
import { isRealtimeChannel, realtimeModels, realtimePreset } from './capabilities/realtimeVoice'
import {
  DEFAULT_DEEPSEEK_STT_MODEL, DEFAULT_DEEPSEEK_TTS_MODEL,
  DEFAULT_GOOGLE_IMAGE_MODEL, DEFAULT_GOOGLE_LIVE_MODEL, DEFAULT_GOOGLE_STT_MODEL, DEFAULT_GOOGLE_TTS_MODEL,
  DEFAULT_OPENAI_IMAGE_MODEL, DEFAULT_OPENAI_LIVE_MODEL, DEFAULT_OPENAI_STT_MODEL, DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_VIDEO_LIVE_MODEL, QWEN_IMAGE, classifyModalityModelCapabilities, supportsLiveVideoInput, type ModalityCapabilityKind,
} from '../contracts/modalityRouting'
import { META_MEDIA } from './capabilities/meta'
import { DEFAULT_GEMINI_API_LIVE_MODEL, toGoogleLiveTranscribeModel } from '../contracts/voiceRouting'
import { recommendedService } from './catalogRecommendations'
import type { ProviderModelPolicy } from './modelDirectory'
import { catalogProduct, compareModelPreference, referenceOnly } from './catalogSelection'
import { isRetiringModel, type ProviderCatalogModel } from './providerModelCatalog'

export type AutomaticPurpose = ModalityCapabilityKind | 'stt-stream' | 'image-edit'
type AutomaticModel = readonly [AutomaticPurpose, string]

const googleVoice: AutomaticModel[] = [
  ['stt', DEFAULT_GOOGLE_STT_MODEL],
  ['stt-stream', toGoogleLiveTranscribeModel(DEFAULT_GOOGLE_STT_MODEL) ?? DEFAULT_GOOGLE_STT_MODEL],
  ['tts', DEFAULT_GOOGLE_TTS_MODEL],
]

/** IDs used by the automatic executors. A preset does not establish availability. */
export const automaticModalityModels: ReadonlyMap<string, readonly AutomaticModel[]> = new Map<string, AutomaticModel[]>([
  ['minimax', [['tts', MINIMAX_TURBO]]],
  ['xiaomi_mimo', [['stt', MIMO_ASR], ['tts', MIMO_TTS]]],
  ['qwen', [['live', realtimePreset('qwen')], ['image', QWEN_IMAGE], ['image-edit', QWEN_IMAGE]]],
  ['xai', [['live', realtimePreset('xai')]]],
  ['doubao_voice', [['live', realtimePreset('doubao_voice')]]],
  ['meta_muse', META_MEDIA.map(({ kind, id }) => [kind, id] as const)],
  ['google-vertex', [...googleVoice, ['live', DEFAULT_GOOGLE_LIVE_MODEL]]],
  ['google', [...googleVoice, ['live', DEFAULT_GEMINI_API_LIVE_MODEL], ['image', DEFAULT_GOOGLE_IMAGE_MODEL]]],
  ['deepseek', [['stt', DEFAULT_DEEPSEEK_STT_MODEL], ['tts', DEFAULT_DEEPSEEK_TTS_MODEL]]],
  ['openai', [
    ['stt', DEFAULT_OPENAI_STT_MODEL], ['tts', DEFAULT_OPENAI_TTS_MODEL],
    ['live', DEFAULT_OPENAI_LIVE_MODEL], ['image', DEFAULT_OPENAI_IMAGE_MODEL],
  ]],
])

export function isAutomaticModalityPreset(provider: string, id: string) {
  return provider === 'openai' && id === DEFAULT_OPENAI_VIDEO_LIVE_MODEL
    || automaticModalityModels.get(provider)?.some(([, preset]) => preset === id) === true
}

/** Follow a known executor track, never an unrelated product or another channel.
 * A deliberately fixed setting does not call this resolver. */
export function automaticModalityTarget(provider: string, purpose: AutomaticPurpose, preset: string,
  rows: readonly (Pick<ProviderCatalogModel, 'id'> & Partial<ProviderCatalogModel>)[], enabled: ReadonlySet<string>, policy?: ProviderModelPolicy,
  mode?: 'implicit' | 'explicit') {
  if (policy?.disabled) return
  const explicit = mode === 'explicit'
  const video = provider === 'openai' && preset === DEFAULT_OPENAI_VIDEO_LIVE_MODEL
  const candidates = [...rows]
  const explicitLive = explicit && (purpose === 'live' && provider !== 'meta_muse'
    || isSpeechChannel(provider) && (purpose === 'tts' || purpose === 'stt'))
  if (explicitLive) {
    // Before the first snapshot a frozen list may mix chat, live and transcription IDs.
    const known = new Set(rows.map(row => row.id))
    for (const id of enabled) if (!known.has(id)) {
      candidates.push({ id, capabilities: classifyModalityModelCapabilities({ id, providerHint: provider }) })
    }
  }
  const eligible = candidates.filter(row => enabled.has(row.id) && row.capabilities?.includes(purpose) && !row.incompleteScope
    && (!referenceOnly(row) || explicit || !policy?.selection || policy.selection.pinned?.includes(row.id)
      || policy.selection.preset === 'recommended' && recommendedService(provider, row.id))
    && (!video || supportsLiveVideoInput(provider, row.id))
    && !row.ollamaCloud && !isRetiringModel(row) && row.lifecycle !== 'retired'
    && (!row.availability || row.availability === 'current')
    && !policy?.manualOnly?.includes(row.id) && !policy?.selection?.excluded?.includes(row.id))
  if (isSpeechChannel(provider)) {
    return speechServices[provider].find(model => model.kind === purpose && eligible.some(row => row.id === model.id))?.id
  }
  if (isRealtimeChannel(provider) && purpose === 'live') {
    return realtimeModels[provider].find(model => eligible.some(row => row.id === model.id))?.id
  }
  const fixed = eligible.find(row => row.id === preset)
  if (provider === 'google' && purpose === 'live' && preset === DEFAULT_GEMINI_API_LIVE_MODEL) return fixed?.id
  if (explicitLive && !fixed) {
    // For speech, prefer another enabled Realtime model before a video-native Live model.
    // A screen-sharing request already restricts eligible candidates to video inputs.
    return eligible.sort((a, b) => (provider === 'openai'
      ? Number(supportsLiveVideoInput(provider, a.id)) - Number(supportsLiveVideoInput(provider, b.id)) : 0)
      || compareModelPreference(provider, a, b, policy))[0]?.id
  }
  if (explicit || !policy?.selection || policy.selection.preset === 'rules' || provider === 'deepseek' || provider === 'meta_muse') return fixed?.id
  // Keep the actual catalog rows (including a disabled predecessor) so that
  // declared product lines and versions survive a change of wire ID.
  const track = catalogProduct(provider, rows.find(row => row.id === preset && !row.incompleteScope) ?? { id: preset }, purpose)
  const matches = eligible.filter(row => {
    const candidate = catalogProduct(provider, row, purpose)
    return candidate.branchId === track.branchId && candidate.variantKind === 'general' && !candidate.preview
  })
  if (!matches.length && !fixed && provider === 'openai' && purpose === 'stt' && preset === DEFAULT_OPENAI_STT_MODEL) {
    const fallbackStt = eligible.filter(row => {
      const candidate = catalogProduct(provider, row, purpose)
      return candidate.variantKind === 'general' && !candidate.preview
        && /^(?:gpt-(?:[a-z0-9.]+-)?transcribe|whisper-\d+)$/iu.test(row.id)
    })
    return fallbackStt.sort((a, b) => compareModelPreference(provider, a, b, policy))[0]?.id
  }
  return matches.sort((a, b) => compareModelPreference(provider, a, b, policy))[0]?.id ?? fixed?.id
}
