// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel, speechServices } from '@shared/providers/capabilities/speech'
import { isRealtimeChannel, realtimeModels } from '@shared/providers/capabilities/realtimeVoice'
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
  QWEN_IMAGE,
  HUNYUAN_3D_MODELS,
  inferModalityModelFamily,
  OPENAI_IMAGE_MODELS,
  supportsLiveModelForChannel,
  supportsVideoModelForChannel,
  type DiscoveredModalityModelDto,
  type ModalityCapabilityKind,
} from '@shared/contracts/modalityRouting'
import { META_MEDIA } from '@shared/providers/capabilities/meta'
import type { DirectoryCapability } from '@shared/providers/modelDirectory'

// Operation identifiers only. Never use catalog-supplied addresses as destinations.
export function catalogOperation(value: unknown): DirectoryCapability | undefined {
  if (typeof value !== 'string') return
  switch (value.trim().toLowerCase().replace(/^\/?(?:v1\/)?/u, '').replace(/[-_]/gu, '')) {
    case 'chat': case 'chat/completions': case 'chatcompletions': return 'chat'
    case 'live': case 'realtimevoice': case 'bidigeneratecontent': return 'live'
    case 'stt': case 'asr': case 'speechtotext': case 'transcription': case 'audio/transcriptions': return 'stt'
    case 'tts': case 'texttospeech': case 'synthesizespeech': case 'audio/speech': return 'tts'
    case 'image': case 'imagegeneration': case 'generateimage': case 'images/generations': return 'image'
    case 'imageedit': case 'editimage': case 'images/edits': return 'image-edit'
    case 'video': case 'videogeneration': case 'generatevideo': return 'video'
  }
}

export function readDeclaredOperations(raw: Record<string, unknown>, inputs?: readonly string[], outputs?: readonly string[]) {
  const result: Partial<Record<DirectoryCapability, boolean>> = {}
  const add = (value: unknown, supported: boolean) => {
    // Responses also hosts media-only models. Its URL alone says nothing about text output.
    if (typeof value === 'string' && /^\/?(?:v1\/)?responses$/iu.test(value.trim()) && outputs?.includes('text')) value = 'chat'
    // The realtime endpoint also serves dedicated transcription models.
    if (typeof value === 'string' && /^\/?(?:v1\/)?realtime$/iu.test(value.trim())
      && inputs?.includes('audio') && outputs?.includes('audio')) value = 'live'
    const kind = catalogOperation(value)
    if (kind && result[kind] !== false) result[kind] = supported
  }
  add(raw.model_type ?? raw.modelType ?? raw.type, true)
  for (const list of [raw.supported_endpoints, raw.supportedEndpoints, raw.capabilities]) {
    if (Array.isArray(list)) for (const item of list) add(item, true)
  }
  const fields = raw.capabilities
  if (fields && typeof fields === 'object' && !Array.isArray(fields)) {
    for (const [key, value] of Object.entries(fields)) {
      const flag: unknown = value && typeof value === 'object' && 'supported' in value ? value.supported : value
      if (typeof flag === 'boolean') add(key, flag)
    }
  }
  return Object.keys(result).length ? result : undefined
}

export function buildCuratedBaselineForChannel(
  channelId: string,
  isRelay: boolean,
): DiscoveredModalityModelDto[] {
  if (channelId === 'tencent_hunyuan') return HUNYUAN_3D_MODELS.map(item => ({ ...item, capabilities: ['model3d'] }))
  if (channelId === 'qwen') return [
    { id: QWEN_IMAGE, label: 'Qwen Image 3.5', capabilities: ['image'], curated: true },
    ...(!isRelay ? realtimeModels.qwen.map(({ id, label }) => ({ id, label, capabilities: ['live' as const], curated: true })) : []),
  ]
  if (isRelay) return []
  if (isSpeechChannel(channelId)) return speechServices[channelId].map(({ id, label, kind }) => ({ id, label, capabilities: [kind], curated: true }))
  if (isRealtimeChannel(channelId)) return realtimeModels[channelId].map(({ id, label }) => ({ id, label, capabilities: ['live'], curated: true }))
  if (channelId === 'meta_muse') return META_MEDIA.map(({ id, label, kind }) => ({ id, label, capabilities: [kind], curated: true }))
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
