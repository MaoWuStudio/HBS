// SPDX-License-Identifier: MPL-2.0
import {
  DEFAULT_DEEPSEEK_STT_MODEL, DEFAULT_DEEPSEEK_TTS_MODEL,
  DEFAULT_GOOGLE_IMAGE_MODEL, DEFAULT_GOOGLE_LIVE_MODEL, DEFAULT_GOOGLE_STT_MODEL, DEFAULT_GOOGLE_TTS_MODEL,
  DEFAULT_OPENAI_IMAGE_MODEL, DEFAULT_OPENAI_LIVE_MODEL, DEFAULT_OPENAI_STT_MODEL, DEFAULT_OPENAI_TTS_MODEL,
} from '../contracts/modalityRouting'
import { toGoogleLiveTranscribeModel } from '../contracts/voiceRouting'
import type { DirectoryCapability, ProviderModelPolicy } from './modelDirectory'
import { catalogProduct, compareModelPreference, referenceOnly } from './catalogSelection'
import { isRetiringModel, type ProviderCatalogModel } from './providerModelCatalog'

type AutomaticModel = readonly [DirectoryCapability, string]

const googleVoice: AutomaticModel[] = [
  ['stt', DEFAULT_GOOGLE_STT_MODEL],
  ['stt-stream', toGoogleLiveTranscribeModel(DEFAULT_GOOGLE_STT_MODEL) ?? DEFAULT_GOOGLE_STT_MODEL],
  ['tts', DEFAULT_GOOGLE_TTS_MODEL],
  ['live', DEFAULT_GOOGLE_LIVE_MODEL],
]

/** IDs used by the automatic executors. A preset does not establish availability. */
export const automaticModalityModels: ReadonlyMap<string, readonly AutomaticModel[]> = new Map<string, AutomaticModel[]>([
  ['google-vertex', googleVoice],
  ['google', [...googleVoice, ['image', DEFAULT_GOOGLE_IMAGE_MODEL]]],
  ['deepseek', [['stt', DEFAULT_DEEPSEEK_STT_MODEL], ['tts', DEFAULT_DEEPSEEK_TTS_MODEL]]],
  ['openai', [
    ['stt', DEFAULT_OPENAI_STT_MODEL], ['tts', DEFAULT_OPENAI_TTS_MODEL],
    ['live', DEFAULT_OPENAI_LIVE_MODEL], ['image', DEFAULT_OPENAI_IMAGE_MODEL],
  ]],
])

type Row = Pick<ProviderCatalogModel, 'id' | 'capabilities' | 'availability' | 'lifecycle' | 'shutdownDate' | 'ollamaCloud'>

/** Follow a known executor track, never an unrelated product or another channel.
 * A deliberately fixed setting does not call this resolver. */
export function automaticModalityTarget(provider: string, purpose: DirectoryCapability, preset: string,
  rows: readonly Row[], enabled: ReadonlySet<string>, policy?: ProviderModelPolicy) {
  if (policy?.disabled) return
  const eligible = rows.filter(row => (!referenceOnly(row) || !policy?.selection || policy.selection.pinned?.includes(row.id)) && !('incompleteScope' in row && row.incompleteScope) && enabled.has(row.id) && row.capabilities?.includes(purpose)
    && !row.ollamaCloud && !isRetiringModel(row) && row.lifecycle !== 'retired'
    && (!row.availability || row.availability === 'current')
    && !policy?.manualOnly?.includes(row.id) && !policy?.selection?.excluded?.includes(row.id))
  const fixed = eligible.find(row => row.id === preset)
  if (policy?.selection?.preset !== 'current') return fixed?.id
  const product = (id: string) => catalogProduct(provider, { id, capabilities: [purpose] })
  const track = product(preset)
  const matches = eligible.filter(({ id }) => {
    const candidate = product(id)
    return candidate.branchId === track.branchId && candidate.variantKind === 'general' && !candidate.preview
  })
  return matches.sort((a, b) => compareModelPreference(provider, a, b, policy))[0]?.id ?? fixed?.id
}
