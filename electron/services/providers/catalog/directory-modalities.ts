// SPDX-License-Identifier: MPL-2.0
import {
  CURATED_DEEPSEEK_STT_MODELS,
  CURATED_DEEPSEEK_TTS_MODELS,
  CURATED_GOOGLE_LIVE_MODELS,
  CURATED_GOOGLE_STT_MODELS,
  CURATED_GOOGLE_TTS_MODELS,
  curatedGoogleVideoModels,
  CURATED_OPENAI_LIVE_MODELS,
  CURATED_OPENAI_STT_MODELS,
  CURATED_OPENAI_TTS_MODELS,
  CURATED_OPENAI_VIDEO_MODELS,
  GOOGLE_IMAGE_MODELS,
  HUNYUAN_3D_MODELS,
  inferModalityModelFamily,
  OPENAI_IMAGE_MODELS,
  supportsLiveModelForChannel,
  supportsVideoModelForChannel,
  type DiscoveredModalityModelDto,
  type ModalityCapabilityKind,
} from '@shared/contracts/modalityRouting'

export function buildCuratedBaselineForChannel(
  channelId: string,
  isRelay: boolean,
): DiscoveredModalityModelDto[] {
  if (channelId === 'tencent_hunyuan') return HUNYUAN_3D_MODELS.map(item => ({ ...item, capabilities: ['model3d'] }))
  if (isRelay) return []
  if (channelId === 'google-vertex' || channelId === 'google') {
    const byId = new Map<string, { label: string; note?: string | undefined; caps: Set<ModalityCapabilityKind> }>()
    const add = (id: string, label: string, note: string, cap: ModalityCapabilityKind) => {
      const existing = byId.get(id)
      if (existing) {
        existing.caps.add(cap)
      } else {
        byId.set(id, { label, note, caps: new Set([cap]) })
      }
    }
    if (channelId === 'google') {
      for (const m of GOOGLE_IMAGE_MODELS) add(m.id, m.label, m.note, 'image')
    }
    for (const m of CURATED_GOOGLE_STT_MODELS) add(m.id, m.label, m.note, 'stt')
    for (const m of CURATED_GOOGLE_TTS_MODELS) add(m.id, m.label, m.note, 'tts')
    for (const m of CURATED_GOOGLE_LIVE_MODELS) {
      if (supportsLiveModelForChannel(channelId, m.id)) add(m.id, m.label, m.note, 'live')
    }
    for (const m of curatedGoogleVideoModels(channelId)) add(m.id, m.label, m.note, 'video')
    return [...byId.entries()].map(([id, item]) => ({
      id,
      label: item.label,
      ...(item.note ? { note: item.note } : {}),
      capabilities: [...item.caps],
      curated: true,
    }))
  }

  if (channelId === 'deepseek') {
    return [
      ...CURATED_DEEPSEEK_STT_MODELS.map((m) => ({
        id: m.id,
        label: m.label,
        note: m.note,
        capabilities: ['stt'] as const,
        curated: true,
      })),
      ...CURATED_DEEPSEEK_TTS_MODELS.map((m) => ({
        id: m.id,
        label: m.label,
        note: m.note,
        capabilities: ['tts'] as const,
        curated: true,
      })),
    ]
  }

  if (channelId === 'openai') {
    const byId = new Map<string, { label: string; note?: string | undefined; caps: Set<ModalityCapabilityKind> }>()
    const add = (id: string, label: string, note: string, cap: ModalityCapabilityKind) => {
      const existing = byId.get(id)
      if (existing) {
        existing.caps.add(cap)
      } else {
        byId.set(id, { label, note, caps: new Set([cap]) })
      }
    }
    for (const m of OPENAI_IMAGE_MODELS) add(m.id, m.label, m.note, 'image')
    for (const m of CURATED_OPENAI_STT_MODELS) add(m.id, m.label, m.note, 'stt')
    for (const m of CURATED_OPENAI_TTS_MODELS) add(m.id, m.label, m.note, 'tts')
    for (const m of CURATED_OPENAI_LIVE_MODELS) add(m.id, m.label, m.note, 'live')
    for (const m of CURATED_OPENAI_VIDEO_MODELS) add(m.id, m.label, m.note, 'video')
    return [...byId.entries()].map(([id, item]) => ({
      id,
      label: item.label,
      ...(item.note ? { note: item.note } : {}),
      capabilities: [...item.caps],
      curated: true,
    }))
  }

  return []
}

export function filterCapabilitiesForChannel(
  channelId: string,
  rawCapabilities: readonly ModalityCapabilityKind[],
  modelId: string,
  channelFlags: {
    isRelay: boolean
    supportsImageGeneration: boolean
    supportsSpeechToText: boolean
    supportsTextToSpeech: boolean
    supportsLiveVoice: boolean
    supportsVideoGeneration: boolean
    supportsModel3dGeneration?: boolean
  },
): ModalityCapabilityKind[] {
  const family = inferModalityModelFamily(modelId)
  return rawCapabilities.filter((cap) => {
    if (cap === 'image') return channelFlags.supportsImageGeneration
    if (cap === 'stt') {
      if (!channelFlags.supportsSpeechToText) return false
      if (channelFlags.isRelay) {
        // OpenAI-compatible relays expose /audio/transcriptions (OpenAI multipart format).
        return family === 'openai' || /(?:transcribe|whisper)/iu.test(modelId)
      }
      return true
    }
    if (cap === 'tts') return channelFlags.supportsTextToSpeech
    if (cap === 'live') return channelFlags.supportsLiveVoice && supportsLiveModelForChannel(channelId, modelId)
    if (cap === 'video') return channelFlags.supportsVideoGeneration && supportsVideoModelForChannel(channelId, modelId)
    if (cap === 'model3d') return channelFlags.supportsModel3dGeneration && HUNYUAN_3D_MODELS.some(item => item.id === modelId)
    return false
  })
}
