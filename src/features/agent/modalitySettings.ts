// SPDX-License-Identifier: MPL-2.0
import type { ModalitySettingsSnapshotDto, ModalitySettingsUpdatePayload } from '@shared/contracts/modalityRouting'
import { isLocalLiveChannelId, isCustomModalityChannelId, type VoiceSettingsUpdatePayload } from '@shared/contracts/voiceRouting'
import { createConfigurationReadCache } from '@/features/configuration/configurationReadCache'
import { publishLiveVoiceTranscriptMode } from '@/features/voice/liveVoiceTranscriptPreferences'
import { publishVoicePersonalPreferences } from '@/features/voice/voicePersonalPreferences'
import type { ModalityPickerChannelOption } from './ModalityModelPicker'

export const modalityCache = createConfigurationReadCache<ModalitySettingsSnapshotDto>((bridge, invalidate) => {
  bridge.onConfigAck?.(ack => { if (ack.success && ack.modelCatalogInvalidated !== false) invalidate() })
  bridge.onSettingsChanged?.(event => { if (event.keys.some(key => key.startsWith('voice.'))) invalidate() })
})

export async function saveModalitySettings(patch: ModalitySettingsUpdatePayload) {
  const updated = await window.workbench.setModalitySettings(patch)
  modalityCache.write('modality', updated)
  publishLiveVoiceTranscriptMode(updated?.voice?.live?.transcriptMode)
  publishVoicePersonalPreferences(updated?.voice)
  return updated
}

type VoiceSlot = 'stt' | 'tts' | 'live'
export type VoiceChoice = { kind: 'auto' | 'off' }
  | { kind: 'model'; providerFamily: ModalityPickerChannelOption['providerFamily']; channelId: string; modelId: string }

/** Only patch the selected slot. Keep voices, streaming and other providers' model choices. */
export function voiceModelUpdate(slot: VoiceSlot, choice: VoiceChoice): ModalitySettingsUpdatePayload {
  const field = slot === 'stt' ? 'speechToText' : slot === 'tts' ? 'textToSpeech' : 'live'
  if (choice.kind !== 'model') return { voice: { [field]: { execution: choice.kind, channelId: null } } }
  const { channelId, providerFamily, modelId } = choice
  if (slot === 'live') {
    if (isLocalLiveChannelId(channelId)) return { voice: { live: {
      execution: channelId, channelId, localRoutes: { [channelId]: { model: modelId } },
    } } }
    if (channelId === 'doubao_voice') return { voice: { live: { execution: channelId, channelId, doubaoVoiceModel: modelId } } }
    if (channelId === 'qwen') return { voice: { live: { execution: channelId, channelId, qwenModel: modelId } } }
    if (channelId === 'xai') return { voice: { live: { execution: channelId, channelId } } }
    return { voice: { live: channelId === 'meta_muse' ? { execution: 'meta_muse', channelId }
      : providerFamily === 'openai' ? { execution: 'openai', channelId, openaiModel: modelId }
        : { execution: 'google', channelId, googleModel: modelId } } }
  }
  if (channelId === 'minimax' && slot === 'tts') return { voice: { textToSpeech: { execution: channelId, channelId, minimaxModel: modelId } } }
  if (channelId === 'xiaomi_mimo') return { voice: { [field]: { execution: channelId, channelId } } }
  const settings: VoiceSettingsUpdatePayload['speechToText'] = isCustomModalityChannelId(channelId)
    ? { execution: channelId, channelId, openaiModel: modelId }
    : providerFamily === 'google' ? { execution: 'google', channelId, googleModel: modelId }
      : providerFamily === 'deepseek' ? { execution: 'deepseek', channelId }
        : { execution: 'openai', channelId, openaiModel: modelId }
  return { voice: slot === 'stt' ? { speechToText: settings } : { textToSpeech: settings } }
}
