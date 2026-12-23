// SPDX-License-Identifier: MPL-2.0
import { MINIMAX_DEFAULT_BASE_URL, MIMO_DEFAULT_BASE_URL } from '../providerDefaults'
import { isOfficialMiniMaxEndpoint } from './minimax'
import { isOfficialMimoEndpoint } from './xiaomi'

export const MIMO_ASR = 'mimo-v2.5-asr'
export const MIMO_TTS = 'mimo-v2.5-tts'
export const MINIMAX_TURBO = 'speech-2.8-turbo'
export const MINIMAX_HD = 'speech-2.8-hd'

export const speechServices = {
  xiaomi_mimo: [
    { id: MIMO_ASR, label: 'MiMo V2.5 ASR', kind: 'stt' },
    { id: MIMO_TTS, label: 'MiMo V2.5 TTS', kind: 'tts' },
  ],
  minimax: [
    { id: MINIMAX_TURBO, label: 'MiniMax Speech 2.8 Turbo', kind: 'tts' },
    { id: MINIMAX_HD, label: 'MiniMax Speech 2.8 HD', kind: 'tts' },
  ],
} as const
export type SpeechChannel = keyof typeof speechServices
export function isSpeechChannel(value: unknown): value is SpeechChannel {
  return value === 'xiaomi_mimo' || value === 'minimax'
}
export function speechPreset(provider: SpeechChannel, kind: 'stt' | 'tts', settings?: { minimaxModel?: string }) {
  if (provider === 'xiaomi_mimo') return kind === 'stt' ? MIMO_ASR : MIMO_TTS
  return kind === 'tts' ? settings?.minimaxModel || MINIMAX_TURBO : undefined
}
export function speechEndpoint(provider: SpeechChannel, baseUrl?: string) {
  if (provider === 'xiaomi_mimo') return isOfficialMimoEndpoint(baseUrl) ? MIMO_DEFAULT_BASE_URL : undefined
  const url = baseUrl?.trim() || MINIMAX_DEFAULT_BASE_URL
  return isOfficialMiniMaxEndpoint(url) ? 'https://' + url.split('/')[2] + '/v1' : undefined
}
export const speechVoices = {
  xiaomi_mimo: ['mimo_default', '冰糖', '茉莉', '苏打', '白桦', 'Mia', 'Chloe', 'Milo', 'Dean']
    .map(id => ({ provider: 'xiaomi_mimo' as const, id, label: id === 'mimo_default' ? 'MiMo' : id, note: '' })),
  minimax: [
    ['female-chengshu', '成熟女声'], ['male-qn-qingse', '青涩青年'], ['female-yujie', '御姐'],
    ['female-shaonv', '少女'], ['English_expressive_narrator', 'Expressive Narrator'],
  ].map(([id, label]) => ({ provider: 'minimax' as const, id: id!, label: label!, note: '' })),
}
export function speechVoice(provider: SpeechChannel, settings?: { mimoVoice?: string; minimaxVoice?: string }) {
  return (provider === 'minimax' ? settings?.minimaxVoice : settings?.mimoVoice) || speechVoices[provider][0]!.id
}
