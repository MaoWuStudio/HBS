// SPDX-License-Identifier: MPL-2.0
import { isLocalLiveChannelId, type LocalLiveChannelId } from '@shared/contracts/voiceRouting'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import { defaultPersonaVoice, localLiveProfile, localLiveProtocols, type LocalLiveRouteUpdate } from '@shared/contracts/localLiveVoice'
import { LocalLiveCapabilityCheck } from './LocalLiveCapabilityCheck'
import { isSpeechChannel, MIMO_ASR, speechPreset, speechVoice, speechVoices, type SpeechChannel } from '@shared/providers/capabilities/speech'
import { isRealtimeChannel, realtimePreset, realtimeModel } from '@shared/providers/capabilities/realtimeVoice'
import { voiceRouteExecution } from '@shared/contracts/sessionVoiceRoutes'
import { META_IMAGE, META_LIVE } from '@shared/providers/capabilities/meta'
import {
  DEFAULT_GEMINI_API_LIVE_MODEL,
  isCustomModalityChannelId,
  sessionVoiceChannel,
  toGoogleLiveTranscribeModel,
} from '@shared/contracts/voiceRouting'
import { createElement, type MouseEvent, type ReactNode } from 'react'
import { CircleAlert } from 'lucide-react'
import type { AgentProfile } from '@shared/agents/agentProfiles'
import { sessionModalityChannel } from '@shared/runtime/sessionExecutionRoute'
import { GenerationRouting } from './GenerationRouting'
import type { generationOverride } from '@shared/contracts/generationScopes'
import type { GenerationParameters } from '@shared/contracts/generationParameters'
import {
  CURATED_DEEPSEEK_STT_MODELS,
  CURATED_DEEPSEEK_TTS_MODELS,
  CURATED_GOOGLE_LIVE_MODELS, curatedGoogleVideoModels, CURATED_OPENAI_VIDEO_MODELS,
  CURATED_GOOGLE_STT_MODELS,
  CURATED_GOOGLE_TTS_MODELS,
  CURATED_OPENAI_LIVE_MODELS,
  CURATED_OPENAI_STT_MODELS,
  CURATED_OPENAI_TTS_MODELS,
  DEEPSEEK_TTS_VOICES,
  DEFAULT_DEEPSEEK_STT_MODEL,
  DEFAULT_DEEPSEEK_TTS_MODEL,
  DEFAULT_DEEPSEEK_TTS_VOICE,
  DEFAULT_GOOGLE_IMAGE_MODEL,
  QWEN_IMAGE,
  DEFAULT_GOOGLE_LIVE_MODEL,
  DEFAULT_GOOGLE_STT_MODEL,
  DEFAULT_GOOGLE_TTS_MODEL,
  DEFAULT_GOOGLE_TTS_VOICE,
  DEFAULT_LIVE_VOICE_RECORDING_MODE,
  DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
  DEFAULT_LIVE_VOICE_TRANSCRIPT_MODE,
  DEFAULT_OPENAI_IMAGE_MODEL,
  DEFAULT_OPENAI_LIVE_MODEL,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  DEFAULT_TEXT_TO_SPEECH_CACHE_MODE,
  doesVoiceChannelSupportStreamingStt,
  GOOGLE_IMAGE_MODELS,
  GOOGLE_TTS_VOICES,
  LIVE_VOICE_RECORDING_MODES,
  LIVE_VOICE_RECORDING_SCOPES,
  LIVE_VOICE_TRANSCRIPT_MODES,
  supportsLiveModelForChannel,
  supportsLiveVideoInput,
  supportsVideoModelForChannel,
  type Model3dExecutionPreference,
  videoExecutionForChannel,
  type VideoGenerationExecutionPreference,
  normalizeLiveVoiceExecutionPreference,
  normalizeLiveVoiceRecordingMode,
  normalizeLiveVoiceRecordingScope,
  normalizeLiveVoiceTranscriptMode,
  normalizeSpeechToTextExecutionPreference,
  normalizeTextToSpeechCacheMode,
  normalizeTextToSpeechExecutionPreference,
  OPENAI_IMAGE_MODELS,
  OPENAI_TTS_VOICES,
  resolveLiveVoiceRecordingMode,
  resolveLiveVoiceRecordingScope,
  resolveLiveVoiceTranscriptMode,
  resolveTextToSpeechCacheMode,
  TEXT_TO_SPEECH_CACHE_MODES,
  type CuratedVoicePersonaOption,
  type DiscoveredModalityCatalogDto,
  type DiscoveredModalityModelDto,
  type LiveVoiceExecutionPreference,
  type ModalityCapabilityKind,
  type ModalityChannelStatusDto,
  type ModalitySettingsSnapshotDto,
  type ModalitySettingsUpdatePayload,
  type SpeechToTextExecutionPreference,
  type TextToSpeechExecutionPreference,
  type VoiceChannelStatusDto,
  type VoiceProviderId,
} from '@shared/contracts/modalityRouting'
import type { WorkbenchState } from '@/app/workbenchStoreTypes'
import { ProviderIcon } from '@/components/brand/ProviderIcon'
import { segList, type PrototypeFormBlockInput, type PrototypeFormRowInput } from '@/features/configuration/prototypeFormModel'
import { publishLiveVoiceTranscriptMode } from '@/features/voice/liveVoiceTranscriptPreferences'
import type { PrototypeText } from '@/i18n/usePrototypeText'
import type { ModalityPickerChannelOption, ModalityPickerModelItem, ModalitySlotId } from './ModalityModelPicker'
import type { PrototypeAgentSection } from './prototypeAgentModelNavigation'

function describeVoiceChannelStatus(
  channel: VoiceChannelStatusDto | undefined,
  uiText: PrototypeText,
): string {
  if (!channel || !channel.configured || !channel.hasEnabledApiKey) {
    return uiText('尚未配置可用凭证')
  }
  if (channel.baseUrlUnavailable) {
    return uiText('端点地址暂不可读')
  }
  if (channel.protocol === 'invalid') {
    return uiText('端点地址无效')
  }
  return ''
}

function describeImageChannelStatus(
  channel: ModalityChannelStatusDto | undefined,
  uiText: PrototypeText,
): string {
  if (!channel || !channel.configured || !channel.hasEnabledApiKey) {
    return uiText('尚未配置可用 API 密钥')
  }
  if (channel.baseUrlUnavailable) {
    return uiText('端点地址暂不可读')
  }
  if (channel.protocol === 'invalid') {
    return uiText('端点地址无效')
  }
  return ''
}

function mergeModels(
  curated: readonly ModalityPickerModelItem[],
  discovered: readonly DiscoveredModalityModelDto[],
  capability: ModalityCapabilityKind,
): ModalityPickerModelItem[] {
  const byId = new Map<string, ModalityPickerModelItem>()
  for (const item of curated) {
    byId.set(item.id.toLowerCase(), item)
  }
  for (const item of discovered) {
    if (!item.capabilities.includes(capability)) continue
    const key = item.id.toLowerCase()
    if (!byId.has(key)) {
      byId.set(key, {
        id: item.id,
        label: item.label,
        ...(item.inputModalities && { inputModalities: item.inputModalities }),
        ...(item.note ? { note: item.note } : {}),
      })
    }
  }
  return [...byId.values()]
}

export function buildModalityPickerChannels(
  slot: ModalitySlotId,
  modalitySettings: ModalitySettingsSnapshotDto | null,
  discoveredCatalog: DiscoveredModalityCatalogDto | null,
  uiText: PrototypeText,
): ModalityPickerChannelOption[] {
  const discoveredByChannel = new Map(
    (discoveredCatalog?.channels ?? []).map((channel) => [channel.channelId, channel]),
  )
  const voiceChannels = modalitySettings?.voice?.channels
  const modChannels = modalitySettings?.channels
  const result: ModalityPickerChannelOption[] = []

  const project = () => result.flatMap(entry => {
    const channel = discoveredByChannel.get(entry.channelId)
    if (channel?.disabled) return []
    if (!channel?.governed) return [entry]
    const resolved = entry.defaultModelId && channel.automaticTargets?.[entry.defaultModelId]
    return [{
      ...entry, isLocal: channel.local === true, models: mergeModels([], channel.models, slot),
      ...(entry.defaultModelId && channel.automaticDefaults && {
        automaticAllowed: channel.automaticDefaults.includes(resolved || entry.defaultModelId),
        ...(resolved && resolved !== entry.defaultModelId && { defaultModelId: resolved,
          defaultModelLabel: channel.models.find(row => row.id === resolved)?.label ?? resolved }),
      }),
    }]
  })

  const appendPluginProviders = (targetSlot: 'stt' | 'tts' | 'image' | 'video' | 'model3d') => {
    for (const entry of discoveredCatalog?.modalityProviders ?? []) {
      if (result.some((item) => item.channelId === entry.channelId)) continue
      if (!entry.provider.modalities.includes(targetSlot)) continue
      const declaredModels = (entry.provider.models ?? [])
        .filter((model) => !model.modalities || model.modalities.includes(targetSlot))
        .map((model): ModalityPickerModelItem => ({
          id: model.id,
          label: model.label,
        }))
      if (targetSlot === 'model3d' && entry.provider.models?.length && !declaredModels.length) continue
      result.push({
        channelId: entry.channelId,
        displayName: entry.provider.label,
        providerFamily: 'plugin',
        kind: 'plugin',
        isLocal: Boolean(entry.provider.local),
        isRelay: false,
        ready: true,
        statusHint: '',
        models: declaredModels.length > 0
          ? declaredModels
          : [{ id: 'default', label: uiText('默认模型') }],
      })
    }
  }

  if (slot === 'stt' || slot === 'tts' || slot === 'live') {
    const resolveCuratedLabel = (
      curated: readonly { readonly id: string; readonly label: string }[],
      modelId: string,
    ): string => curated.find((item) => item.id.toLowerCase() === modelId.toLowerCase())?.label ?? modelId
    const stt = modalitySettings?.voice?.speechToText
    const isStreamingStt = slot === 'stt' && (stt?.effectiveStreaming ?? stt?.streaming)
    const googleDefaultVoiceModelId = slot === 'stt'
      ? (isStreamingStt ? (toGoogleLiveTranscribeModel(DEFAULT_GOOGLE_STT_MODEL) ?? DEFAULT_GOOGLE_STT_MODEL) : DEFAULT_GOOGLE_STT_MODEL)
      : slot === 'tts'
        ? DEFAULT_GOOGLE_TTS_MODEL
        : DEFAULT_GOOGLE_LIVE_MODEL
    const openaiDefaultVoiceModelId = slot === 'stt'
      ? DEFAULT_OPENAI_STT_MODEL
      : slot === 'tts'
        ? DEFAULT_OPENAI_TTS_MODEL
        : DEFAULT_OPENAI_LIVE_MODEL
    const deepseekDefaultVoiceModelId = slot === 'stt' ? DEFAULT_DEEPSEEK_STT_MODEL : DEFAULT_DEEPSEEK_TTS_MODEL

    const vertexStatus = voiceChannels?.['google-vertex']
    const vertexDiscovered = discoveredByChannel.get('google-vertex')
    const vertexDefaultAllowed = slot !== 'stt' || !vertexDiscovered?.governed
      || vertexDiscovered.automaticDefaults?.includes(vertexDiscovered.automaticTargets?.[googleDefaultVoiceModelId] ?? googleDefaultVoiceModelId) !== false
    const vertexCurated = slot === 'stt'
      ? CURATED_GOOGLE_STT_MODELS
      : slot === 'tts'
        ? CURATED_GOOGLE_TTS_MODELS
        : CURATED_GOOGLE_LIVE_MODELS
    result.push({
      channelId: 'google-vertex',
      displayName: vertexDiscovered?.displayName ?? 'Google Vertex AI',
      ...(vertexDefaultAllowed && {
        defaultModelId: googleDefaultVoiceModelId,
        defaultModelLabel: resolveCuratedLabel(vertexCurated, googleDefaultVoiceModelId),
      }),
      providerFamily: 'google',
      kind: 'builtin',
      isRelay: false,
      ready: Boolean(
        slot === 'stt'
          ? vertexStatus?.supportsSpeechToText
          : slot === 'tts'
            ? vertexStatus?.supportsTextToSpeech
            : vertexStatus?.supportsLiveVoice,
      ),
      statusHint: describeVoiceChannelStatus(vertexStatus, uiText),
      models: mergeModels(vertexCurated, vertexDiscovered?.models ?? [], slot)
        .filter(item => slot !== 'live' || supportsLiveModelForChannel('google-vertex', item.id)),
    })

    const googleStatus = voiceChannels?.google
    const googleDiscovered = discoveredByChannel.get('google')
    const googleCurated = slot === 'stt'
      ? CURATED_GOOGLE_STT_MODELS
      : slot === 'tts'
        ? CURATED_GOOGLE_TTS_MODELS
        : CURATED_GOOGLE_LIVE_MODELS
    const googleVoiceIsRelay = Boolean(googleDiscovered?.isRelay)
    const apiDefault = slot === 'live' ? DEFAULT_GEMINI_API_LIVE_MODEL : googleDefaultVoiceModelId
    result.push({
      channelId: 'google',
      displayName: googleDiscovered?.displayName ?? 'Google Gemini',
      defaultModelId: apiDefault,
      ...(!googleVoiceIsRelay ? { defaultModelLabel: resolveCuratedLabel(googleCurated, apiDefault) } : {}),
      providerFamily: 'google',
      kind: 'builtin',
      isRelay: googleVoiceIsRelay,
      ready: Boolean(
        slot === 'stt'
          ? googleStatus?.supportsSpeechToText
          : slot === 'tts'
            ? googleStatus?.supportsTextToSpeech
            : googleStatus?.supportsLiveVoice,
      ),
      statusHint: describeVoiceChannelStatus(googleStatus, uiText),
      models: mergeModels(googleCurated, googleDiscovered?.models ?? [], slot)
        .filter(item => slot !== 'live' || supportsLiveModelForChannel('google', item.id)),
    })

    if (slot === 'stt' || slot === 'tts') {
      const deepseekStatus = voiceChannels?.deepseek
      const deepseekDiscovered = discoveredByChannel.get('deepseek')
      const deepseekCurated = slot === 'stt' ? CURATED_DEEPSEEK_STT_MODELS : CURATED_DEEPSEEK_TTS_MODELS
      result.push({
        channelId: 'deepseek',
        displayName: deepseekDiscovered?.displayName ?? 'DeepSeek',
        defaultModelId: deepseekDefaultVoiceModelId,
        defaultModelLabel: resolveCuratedLabel(deepseekCurated, deepseekDefaultVoiceModelId),
        providerFamily: 'deepseek',
        kind: 'builtin',
        isRelay: false,
        ready: Boolean(
          slot === 'stt' ? deepseekStatus?.supportsSpeechToText : deepseekStatus?.supportsTextToSpeech,
        ),
        statusHint: describeVoiceChannelStatus(deepseekStatus, uiText),
        models: mergeModels(deepseekCurated, deepseekDiscovered?.models ?? [], slot),
      })
    }

    const openaiStatus = voiceChannels?.openai
    const openaiDiscovered = discoveredByChannel.get('openai')
    const openaiIsRelay = openaiStatus?.protocol === 'openai_compatible_relay' || Boolean(openaiDiscovered?.isRelay)
    if (!(openaiIsRelay && (slot === 'tts' || slot === 'live'))) {
      const openaiCurated = slot === 'stt'
        ? CURATED_OPENAI_STT_MODELS
        : slot === 'tts'
          ? CURATED_OPENAI_TTS_MODELS
          : CURATED_OPENAI_LIVE_MODELS
      result.push({
        channelId: 'openai',
        displayName: openaiDiscovered?.displayName ?? 'OpenAI',
        defaultModelId: openaiDefaultVoiceModelId,
        ...(!openaiIsRelay ? { defaultModelLabel: resolveCuratedLabel(openaiCurated, openaiDefaultVoiceModelId) } : {}),
        providerFamily: 'openai',
        kind: 'builtin',
        isRelay: openaiIsRelay,
        ready: Boolean(
          slot === 'stt'
            ? openaiStatus?.supportsSpeechToText
            : slot === 'tts'
              ? openaiStatus?.supportsTextToSpeech
              : openaiStatus?.supportsLiveVoice,
        ),
        statusHint: describeVoiceChannelStatus(openaiStatus, uiText),
        models: mergeModels(openaiCurated, openaiDiscovered?.models ?? [], slot),
      })
    }

    if (slot === 'live') {
      for (const channel of discoveredByChannel.values()) {
        const id = channel.channelId
        if (!isLocalLiveChannelId(id) || channel.disabled || !channel.supportsLiveVoice
          || (isCustomModalityChannelId(id) && !channel.local && !isLoopbackProviderEndpoint(voiceChannels?.[id]?.baseUrl))
          || !voiceChannels?.[id]?.supportsLiveVoice || !channel.configured) continue
        const models = mergeModels([], channel.models, 'live')
        if (!models.length) continue
        result.push({ channelId: id, displayName: channel.displayName, providerFamily: 'openai',
          kind: 'custom-api', isLocal: true, isRelay: false, ready: true, automaticAllowed: false,
          statusHint: '', models, directoryOnly: true })
      }
      for (const channelId of ['qwen', 'xai', 'doubao_voice'] as const) {
        const channel = discoveredByChannel.get(channelId)
        if (!channel?.supportsLiveVoice || !channel.hasEnabledApiKey || channel.isRelay) continue
        const defaultModelId = realtimePreset(channelId)
        result.push({
          channelId, displayName: channel.displayName, providerFamily: channelId, kind: 'builtin',
          defaultModelId, defaultModelLabel: realtimeModel(channelId, defaultModelId)?.label ?? defaultModelId,
          isRelay: false, ready: true, statusHint: '', models: mergeModels([], channel.models, 'live'),
        })
      }
    }
    const meta = discoveredByChannel.get('meta_muse')
    if (slot === 'live' && meta?.supportsLiveVoice && meta.hasEnabledApiKey) {
      result.push({
        channelId: 'meta_muse', displayName: meta.displayName, providerFamily: 'meta_muse', kind: 'builtin',
        defaultModelId: META_LIVE, defaultModelLabel: 'Muse Realtime Voice',
        isRelay: false, ready: true, statusHint: uiText('按连接时长计费，静默也计费。'),
        models: mergeModels([], meta.models, 'live'),
      })
    }
    if (slot === 'stt' || slot === 'tts') {
      for (const channelId of ['xiaomi_mimo', 'minimax'] as const) {
        const channel = discoveredByChannel.get(channelId)
        const preset = speechPreset(channelId, slot)
        if (!channel || !preset || channel.isRelay || !channel.hasEnabledApiKey
          || !(slot === 'stt' ? channel.supportsSpeechToText : channel.supportsTextToSpeech)) continue
        const models = mergeModels([], channel.models, slot)
        result.push({ channelId, displayName: channel.displayName, providerFamily: channelId, kind: 'builtin',
          defaultModelId: preset, defaultModelLabel: models.find(item => item.id === preset)?.label ?? preset,
          isRelay: false, ready: true, statusHint: '', models })
      }
      for (const extra of discoveredCatalog?.channels ?? []) {
        if (result.some((item) => item.channelId === extra.channelId)) continue
        const supported = slot === 'stt' ? extra.supportsSpeechToText : extra.supportsTextToSpeech
        if (!supported) continue
        const slotModels = mergeModels([], extra.models, slot)
        const isLocal = extra.local === true
        result.push({
          channelId: extra.channelId,
          displayName: extra.displayName,
          providerFamily: extra.providerFamily,
          kind: 'custom-api',
          isLocal,
          isRelay: extra.isRelay,
          ready: extra.hasEnabledApiKey && supported,
          statusHint: '',
          models: slotModels,
        })
      }
      appendPluginProviders(slot)
    }

    const projected = project()
    if (slot === 'live') {
      // An explicit Realtime registration can be absent from a chat catalog.
      // Keep admission scoped to the exact deployment, even for a provider alias.
      const profiles = modalitySettings?.voice?.live?.modelProfiles
      for (const item of modalitySettings?.voice?.liveCallModels ?? []) {
        const id = item.channelId
        if (!isLocalLiveChannelId(id) || !voiceChannels?.[id]?.supportsLiveVoice) continue
        const profile = profiles?.find(p => p.channelId === id && p.model === item.model)
        if (!profile) continue
        const channel = discoveredByChannel.get(profile.providerId ?? id)
        if (channel?.disabled) continue
        const isLocal = isLoopbackProviderEndpoint(voiceChannels[id]?.baseUrl)
        const existing = projected.findIndex(entry => entry.channelId === id)
        const entry = projected[existing]
        if (entry?.models.some(m => m.id === item.model)) continue
        const label = channel?.models.find(m => m.id === item.model)?.label ?? item.model
        const row = { id: item.model, label }
        if (entry) projected[existing] = { ...entry, models: [...entry.models, row] }
        else projected.push({ channelId: id, displayName: channel?.displayName || profile.providerId || id, providerFamily: 'openai',
          kind: 'custom-api', isLocal, isRelay: !isLocal, ready: true, automaticAllowed: false,
          statusHint: '', models: [row], directoryOnly: true })
      }
    }
    return projected
  }

  if (slot === 'audio') {
    for (const channel of discoveredByChannel.values()) {
      if (channel.disabled || !channel.local && channel.channelId !== 'volcengine') continue
      const models = mergeModels([], channel.models, 'audio')
      if (!models.length) continue
      result.push({ channelId: channel.channelId, displayName: channel.displayName, providerFamily: channel.providerFamily,
        kind: channel.local ? 'custom-api' : 'builtin', isLocal: !!channel.local, isRelay: false, directoryOnly: true,
        ready: channel.configured && channel.hasEnabledApiKey, statusHint: '', models })
    }
    return result
  }

  if (slot === 'model3d') {
    const channelId = 'tencent_hunyuan'
    const channel = discoveredByChannel.get(channelId)
    const models = channel?.supportsModel3dGeneration && !channel.disabled
      ? mergeModels([], channel.models, 'model3d') : []
    const ready = Boolean(channel?.configured && channel.hasEnabledApiKey && models.length)
    result.push({
      channelId, displayName: channel?.displayName || uiText('腾讯混元'), providerFamily: channelId,
      kind: 'builtin', isRelay: false, ready,
      statusHint: '',
      models: ready ? models : [],
    })
    for (const extra of discoveredCatalog?.channels ?? []) {
      if (extra.disabled || !extra.local || !extra.supportsModel3dGeneration || extra.channelId === channelId) continue
      const models = mergeModels([], extra.models, 'model3d')
      if (!models.length) continue
      result.push({
        channelId: extra.channelId, displayName: extra.displayName, providerFamily: extra.providerFamily,
        kind: 'custom-api', isLocal: true, isRelay: false, ready: extra.configured,
        directoryOnly: true, statusHint: '', models,
      })
    }
    appendPluginProviders('model3d')
    return result
  }

  if (slot === 'video') {
    const ids = new Set(['google-vertex', 'google', 'openai', 'volcengine', ...(discoveredCatalog?.videoChannels ?? [])])
    for (const channel of discoveredCatalog?.channels ?? []) {
      if (channel.acceptsVideoModelId || channel.supportsVideoGeneration
        || (channel.local && channel.models.some(m => m.capabilities.includes('video')))) ids.add(channel.channelId)
    }
    for (const channelId of ids) {
      if (channelId.startsWith('plugin:')) continue
      const channel = discoveredByChannel.get(channelId)
      if (channel?.disabled || (channel?.generationOnly && !channel.supportsVideoGeneration)) continue
      const google = channelId === 'google' || channelId === 'google-vertex'
      const openai = channelId === 'openai'
      const ark = channelId === 'volcengine'
      const builtin = google || openai || ark
      const fallback = google ? voiceChannels?.[channelId] : openai ? modChannels?.openai : undefined
      const configured = channel ?? fallback
      const candidates = google ? curatedGoogleVideoModels(channelId) : openai ? CURATED_OPENAI_VIDEO_MODELS : []
      const models = mergeModels(channel?.governed || channel?.isRelay ? [] : candidates, channel?.models ?? [], slot)
        .filter(item => supportsVideoModelForChannel(channelId, item.id))
      const ready = Boolean(configured?.configured && configured.hasEnabledApiKey && channel?.acceptsVideoModelId !== false
        && (models.length || (!google && discoveredCatalog?.videoChannels?.includes(channelId))))
      const name = channelId === 'google-vertex' ? 'Google Vertex AI' : google ? 'Google Gemini'
        : openai ? 'OpenAI' : ark ? 'Volcengine' : channelId
      result.push({
        channelId, displayName: channel?.displayName ?? name,
        providerFamily: channel?.providerFamily ?? (google ? 'google' : ark ? 'volcengine' : 'openai'),
        isLocal: channel?.local === true, isRelay: channel?.isRelay ?? !builtin,
        kind: builtin ? 'builtin' : 'custom-api',
        ready, models, directoryOnly: channel?.generationOnly === true,
        manualVideo: channel?.acceptsVideoModelId === true && !ready,
        statusHint: ready ? '' : channel?.acceptsVideoModelId
          ? uiText('输入自定义模型 ID…') : uiText('尚未配置可用凭证'),
      })
    }
    appendPluginProviders('video')
    return result
  }

  const googleStatus = modChannels?.google
  const googleDiscovered = discoveredByChannel.get('google')
  const googleIsRelay = googleStatus?.protocol === 'openai_compatible_relay'
  const googleDefaultImageLabel = GOOGLE_IMAGE_MODELS.find(
    (item) => item.id.toLowerCase() === DEFAULT_GOOGLE_IMAGE_MODEL.toLowerCase(),
  )?.label ?? DEFAULT_GOOGLE_IMAGE_MODEL
  result.push({
    channelId: 'google',
    displayName: googleDiscovered?.displayName ?? 'Google Gemini',
    defaultModelId: DEFAULT_GOOGLE_IMAGE_MODEL,
    ...(!googleIsRelay ? { defaultModelLabel: googleDefaultImageLabel } : {}),
    providerFamily: 'google',
    kind: 'builtin',
    isRelay: googleIsRelay,
    ready: Boolean(googleStatus?.supportsImageGeneration),
    statusHint: describeImageChannelStatus(googleStatus, uiText),
    models: mergeModels(GOOGLE_IMAGE_MODELS, googleDiscovered?.models ?? [], slot),
  })

  const openaiStatus = modChannels?.openai
  const openaiDiscovered = discoveredByChannel.get('openai')
  const openaiIsRelay = openaiStatus?.protocol === 'openai_compatible_relay'
  const openaiDefaultImageLabel = OPENAI_IMAGE_MODELS.find(
    (item) => item.id.toLowerCase() === DEFAULT_OPENAI_IMAGE_MODEL.toLowerCase(),
  )?.label ?? DEFAULT_OPENAI_IMAGE_MODEL
  result.push({
    channelId: 'openai',
    displayName: openaiDiscovered?.displayName ?? 'OpenAI',
    defaultModelId: DEFAULT_OPENAI_IMAGE_MODEL,
    ...(!openaiIsRelay ? { defaultModelLabel: openaiDefaultImageLabel } : {}),
    providerFamily: 'openai',
    kind: 'builtin',
    isRelay: openaiIsRelay,
    ready: Boolean(openaiStatus?.supportsImageGeneration),
    statusHint: describeImageChannelStatus(openaiStatus, uiText),
    models: mergeModels(OPENAI_IMAGE_MODELS, openaiDiscovered?.models ?? [], slot),
  })

  for (const extra of discoveredCatalog?.channels ?? []) {
    if (result.some((item) => item.channelId === extra.channelId)) continue
    if (!extra.supportsImageGeneration) continue
    const imgModels = mergeModels([], extra.models, 'image')
    const isLocal = extra.local === true
    result.push({
      channelId: extra.channelId,
      displayName: extra.displayName,
      providerFamily: extra.providerFamily,
      kind: 'custom-api',
      isLocal,
      isRelay: extra.isRelay,
      ready: extra.hasEnabledApiKey && extra.supportsImageGeneration,
      directoryOnly: extra.generationOnly === true,
      statusHint: '',
      ...(extra.channelId === 'meta_muse' && !extra.isRelay && { defaultModelId: META_IMAGE, defaultModelLabel: 'Muse Image 2' }),
      ...(extra.channelId === 'qwen' && { defaultModelId: QWEN_IMAGE, defaultModelLabel: 'Qwen Image 3.5' }),
      models: imgModels,
    })
  }

  appendPluginProviders('image')
  return project()
}

export interface ResolvedSlotSelection {
  readonly execution: VideoGenerationExecutionPreference | Model3dExecutionPreference | LiveVoiceExecutionPreference | SpeechChannel | 'deepseek'
  readonly selectedChannelId?: string | undefined
  readonly selectedModelId?: string | undefined
  readonly activeChannel?: ModalityPickerChannelOption | undefined
  readonly activeModel?: ModalityPickerModelItem | undefined
}

export function resolveModalitySlotSelection(
  slot: ModalitySlotId,
  modalitySettings: ModalitySettingsSnapshotDto | null,
  channels: readonly ModalityPickerChannelOption[],
  session?: ModalityRoutingBlocksInput['session'],
  voiceExecution?: unknown,
): ResolvedSlotSelection {
  const voice = modalitySettings?.voice
  const pickActive = (selectedChannelId: string | undefined, selectedModelId: string | undefined) => {
    const activeChannel = selectedChannelId ? channels.find((c) => c.channelId === selectedChannelId) : undefined
    const activeModel = activeChannel && selectedModelId
      ? activeChannel.models.find((m) => m.id.toLowerCase() === selectedModelId.toLowerCase())
      : undefined
    return { activeChannel, activeModel }
  }
  const automatic = (): ResolvedSlotSelection => {
    const provider = sessionModalityChannel(session?.metadata)
    const preferred = provider && slot !== 'image' ? sessionVoiceChannel(provider) : provider
    const streaming = slot === 'stt' && (voice?.speechToText.effectiveStreaming ?? voice?.speechToText.streaming)
    const candidates = channels.filter(channel => {
      if (!channel.ready || !channel.defaultModelId) return false
      if (slot === 'image') return true
      if (channel.automaticAllowed === false) return false
      if (!streaming) return true
      return doesVoiceChannelSupportStreamingStt(Object.values(voice?.channels ?? {}).find(item => item?.channelId === channel.channelId))
    })
    const channel = provider ? candidates.find(item => item.channelId === preferred)
      : slot === 'image' ? candidates.find(item => !item.isRelay) ?? candidates[0] : candidates[0]
    if (!channel || channel.automaticAllowed === false) return { execution: 'auto' }
    const selectedChannelId = channel.channelId
    const selectedModelId = channel.defaultModelId
    return { execution: 'auto', selectedChannelId, selectedModelId, ...pickActive(selectedChannelId, selectedModelId) }
  }

  if (slot === 'stt') {
    const execution = normalizeSpeechToTextExecutionPreference(voiceExecution) ?? voice?.speechToText.execution ?? 'auto'
    if (execution === 'auto') return automatic()
    if (isCustomModalityChannelId(execution)) {
      const selectedChannelId = voice?.speechToText.execution === execution ? voice.speechToText.channelId ?? execution : execution
      const selectedModelId = voice?.speechToText.openaiModel
      return { execution, selectedChannelId, selectedModelId, ...pickActive(selectedChannelId, selectedModelId) }
    }
    if (execution === 'xiaomi_mimo') {
      return { execution, selectedChannelId: execution, selectedModelId: MIMO_ASR, ...pickActive(execution, MIMO_ASR) }
    }
    const storedChannel = voice?.speechToText.execution === execution ? voice.speechToText.channelId : undefined
    const selectedChannelId = execution === 'google'
      ? storedChannel ?? (voice?.channels['google-vertex']?.supportsSpeechToText ? 'google-vertex' : 'google')
      : execution === 'deepseek'
        ? 'deepseek'
        : execution === 'openai'
          ? storedChannel ?? 'openai'
          : undefined
    const selectedModelId = execution === 'google'
      ? (voice?.speechToText.googleModel ?? DEFAULT_GOOGLE_STT_MODEL)
      : execution === 'deepseek'
        ? DEFAULT_DEEPSEEK_STT_MODEL
        : execution === 'openai'
          ? (voice?.speechToText.openaiModel ?? DEFAULT_OPENAI_STT_MODEL)
          : undefined
    return { execution, selectedChannelId, selectedModelId, ...pickActive(selectedChannelId, selectedModelId) }
  }

  if (slot === 'tts') {
    const execution = normalizeTextToSpeechExecutionPreference(voiceExecution) ?? voice?.textToSpeech.execution ?? 'auto'
    if (execution === 'auto') return automatic()
    if (isCustomModalityChannelId(execution)) {
      const selectedChannelId = voice?.textToSpeech.execution === execution ? voice.textToSpeech.channelId ?? execution : execution
      const selectedModelId = voice?.textToSpeech.openaiModel
      return { execution, selectedChannelId, selectedModelId, ...pickActive(selectedChannelId, selectedModelId) }
    }
    if (isSpeechChannel(execution)) {
      const selected = speechPreset(execution, 'tts', voice?.textToSpeech)
      return { execution, selectedChannelId: execution, selectedModelId: selected, ...pickActive(execution, selected) }
    }
    const storedChannel = voice?.textToSpeech.execution === execution ? voice.textToSpeech.channelId : undefined
    const selectedChannelId = execution === 'google'
      ? storedChannel ?? (voice?.channels['google-vertex']?.supportsTextToSpeech ? 'google-vertex' : 'google')
      : execution === 'deepseek'
        ? 'deepseek'
        : execution === 'openai'
          ? storedChannel ?? 'openai'
          : undefined
    const selectedModelId = execution === 'google'
      ? (voice?.textToSpeech.googleModel ?? DEFAULT_GOOGLE_TTS_MODEL)
      : execution === 'deepseek'
        ? DEFAULT_DEEPSEEK_TTS_MODEL
        : execution === 'openai'
          ? (voice?.textToSpeech.openaiModel ?? DEFAULT_OPENAI_TTS_MODEL)
          : undefined
    return { execution, selectedChannelId, selectedModelId, ...pickActive(selectedChannelId, selectedModelId) }
  }

  if (slot === 'live') {
    const execution = normalizeLiveVoiceExecutionPreference(voiceExecution) ?? voice?.live?.execution ?? 'auto'
    if (execution === 'auto') return automatic()
    if (isLocalLiveChannelId(execution)) {
      const model = voice?.live?.localRoutes?.[execution]?.model ?? voice?.channels[execution]?.localLiveModel
      return { execution, selectedChannelId: execution, selectedModelId: model, ...pickActive(execution, model) }
    }
    if (isRealtimeChannel(execution)) {
      const model = realtimePreset(execution, voice?.live)
      return { execution, selectedChannelId: execution, selectedModelId: model, ...pickActive(execution, model) }
    }
    if (execution === 'meta_muse') return { execution, selectedChannelId: execution, selectedModelId: META_LIVE, ...pickActive(execution, META_LIVE) }
    const storedChannel = voice?.live?.execution === execution ? voice.live.channelId : undefined
    const selectedChannelId = execution === 'google'
      ? storedChannel ?? (voice?.channels['google-vertex']?.supportsLiveVoice ? 'google-vertex' : 'google')
      : execution === 'openai'
        ? storedChannel ?? 'openai'
        : undefined
    const selectedModelId = execution === 'google'
      ? (voice?.live?.googleModel ?? DEFAULT_GOOGLE_LIVE_MODEL)
      : execution === 'openai'
        ? (voice?.live?.openaiModel ?? DEFAULT_OPENAI_LIVE_MODEL)
        : undefined
    return { execution, selectedChannelId, selectedModelId, ...pickActive(selectedChannelId, selectedModelId) }
  }

  if (slot === 'model3d') {
    const execution = modalitySettings?.model3dGeneration?.execution ?? 'auto'
    if (execution === 'auto' || execution === 'off') return { execution }
    const selectedModelId = modalitySettings?.model3dGeneration?.model ?? modalitySettings?.model3dRoute?.model
    return { execution, selectedChannelId: execution, selectedModelId, ...pickActive(execution, selectedModelId) }
  }

  if (slot === 'video') {
    const video = modalitySettings?.videoGeneration
    const rawExecution = video?.execution ?? 'auto'
    const storedChannel = video?.channelId
    if (rawExecution === 'off') return { execution: 'off' }
    if (rawExecution === 'auto' && !storedChannel) return { execution: 'auto' }
    const execution = storedChannel ? videoExecutionForChannel(storedChannel) : rawExecution
    const selectedChannelId = storedChannel ?? rawExecution
    const selectedModelId = video?.model ?? (modalitySettings?.videoRoute?.channelId === selectedChannelId
      ? modalitySettings.videoRoute.model : undefined)
    return { execution, selectedChannelId, selectedModelId, ...pickActive(selectedChannelId, selectedModelId) }
  }

  const execution = modalitySettings?.imageGeneration.execution ?? 'auto'
  if (execution === 'auto') return automatic()
  if (isCustomModalityChannelId(execution)) {
    const selectedChannelId = modalitySettings?.imageGeneration.channelId ?? execution
    const selectedModelId = modalitySettings?.imageGeneration.openaiModel
    return { execution, selectedChannelId, selectedModelId, ...pickActive(selectedChannelId, selectedModelId) }
  }
  if (execution === 'qwen') {
    const selectedModelId = modalitySettings?.imageGeneration.qwenModel ?? QWEN_IMAGE
    return { execution, selectedChannelId: execution, selectedModelId, ...pickActive(execution, selectedModelId) }
  }
  if (execution === 'meta_muse') {
    const selectedModelId = modalitySettings?.imageGeneration.metaModel ?? META_IMAGE
    return { execution, selectedChannelId: execution, selectedModelId, ...pickActive(execution, selectedModelId) }
  }
  const storedChannel = modalitySettings?.imageGeneration.channelId
  const selectedChannelId = execution === 'google'
    ? 'google'
    : execution === 'openai'
      ? storedChannel ?? 'openai'
      : undefined
  const selectedModelId = execution === 'google'
    ? (modalitySettings?.imageGeneration.googleModel ?? DEFAULT_GOOGLE_IMAGE_MODEL)
    : execution === 'openai'
      ? (modalitySettings?.imageGeneration.openaiModel ?? DEFAULT_OPENAI_IMAGE_MODEL)
      : undefined
  return { execution, selectedChannelId, selectedModelId, ...pickActive(selectedChannelId, selectedModelId) }
}

export function renderPickerButtonValue(
  resolved: Omit<ResolvedSlotSelection, 'execution'> & { execution: ResolvedSlotSelection['execution'] | 'model' },
  uiText: PrototypeText,
): ReactNode {
  if (resolved.execution === 'off') {
    return uiText('已关闭')
  }
  const channelLabel = resolved.activeChannel?.displayName
    ?? (resolved.selectedChannelId === 'google-vertex'
      ? 'Google Vertex AI'
      : resolved.selectedChannelId === 'google'
        ? 'Google Gemini'
        : resolved.selectedChannelId === 'deepseek'
          ? 'DeepSeek'
          : resolved.selectedChannelId === 'openai'
            ? 'OpenAI'
            : resolved.selectedChannelId ?? '')
  if (resolved.execution === 'auto') {
    return [uiText('自动跟随会话渠道'), channelLabel].filter(Boolean).join(' · ')
  }
  const modelText = resolved.activeModel?.label ?? resolved.selectedModelId ?? ''
  return createElement(
    'span',
    { style: { display: 'inline-flex', alignItems: 'center', gap: 6 } },
    createElement(ProviderIcon, {
      provider: `${resolved.selectedChannelId ?? resolved.execution} ${channelLabel}`,
      model: resolved.selectedModelId,
      variant: 'color',
      size: 13,
    }),
    createElement('span', null, modelText ? `${channelLabel} · ${modelText}` : channelLabel),
  )
}

function unsupportedSetting(unrecognized: boolean, uiText: PrototypeText) {
  return unrecognized ? uiText('当前版本无法识别已保存的选择；暂按自动选择处理，原值保留。选择下方选项后才替换原值。') : ''
}

function withInfo(label: string, tip: string) {
  return createElement('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
    label, createInfoTipButton(label, tip))
}

function createInfoTipButton(ariaLabel: string, tooltip: string): ReactNode {
  return createElement(
    'button',
    {
      type: 'button',
      'aria-label': ariaLabel,
      'aria-description': tooltip,
      'data-hbs-tooltip': tooltip,
      style: {
        display: 'inline-flex',
        alignItems: 'center',
        justifyContent: 'center',
        width: 20,
        height: 20,
        color: 'var(--text-tertiary)',
        cursor: 'help',
        flex: 'none',
      },
    },
    createElement(CircleAlert, { size: 13, 'aria-hidden': true }),
  )
}

export interface ModalityRoutingBlocksInput {
  readonly route: '语音' | '生图' | '视频' | '3D' | '音频'
  readonly videoTarget?: { channelId: string; modelId: string } | undefined
  readonly model3dTarget?: { channelId: string; modelId: string } | undefined
  readonly modalitySettings: ModalitySettingsSnapshotDto | null
  readonly discoveredCatalog?: DiscoveredModalityCatalogDto | null | undefined
  readonly profile: AgentProfile | null | undefined
  readonly sessionProfile?: AgentProfile | null
  readonly session: WorkbenchState['sessions'][number] | null
  readonly busy: boolean
  readonly popup: string | null
  readonly setPopup: (popup: string | null) => void
  readonly onOpenModalityPicker: (slot: ModalitySlotId, anchor: HTMLElement) => void
  readonly uiText: PrototypeText
  readonly onSectionChange: (section: PrototypeAgentSection) => void
  readonly onOpenVoiceSettings?: (() => void) | undefined
  readonly onUpdateSettings: (patch: ModalitySettingsUpdatePayload) => Promise<boolean> | void
  readonly onUpdateProfile: (updater: (profile: AgentProfile) => AgentProfile) => Promise<boolean> | void
  readonly onRefreshCatalog?: (() => void) | undefined
  readonly refreshing?: boolean
  readonly onPatchSession: (patch: ReturnType<typeof generationOverride> & {
    imageGenerationParameters?: GenerationParameters
    videoGenerationParameters?: GenerationParameters
    speechToTextExecution?: SpeechToTextExecutionPreference
    textToSpeechExecution?: TextToSpeechExecutionPreference
    liveVoiceExecution?: LiveVoiceExecutionPreference
    speechToTextRoute?: null
    textToSpeechRoute?: null
    liveVoiceRoute?: null
  }) => Promise<boolean> | void
}

function resolveEffectiveVoicePersonaProvider(selection: ResolvedSlotSelection): VoiceProviderId {
  const execution = selection.execution === 'auto' ? selection.activeChannel?.providerFamily : selection.execution
  if (isSpeechChannel(execution)) return execution
  if (execution === 'deepseek') return 'deepseek'
  if (execution === 'openai' || isCustomModalityChannelId(execution)) return 'openai'
  return 'google'
}

function buildDynamicVoicePersonaRow(input: {
  popupKey: string
  label: string
  provider: VoiceProviderId
  selectedVoiceId: string
  popup: string | null
  setPopup: (popup: string | null) => void
  uiText: PrototypeText
  onSelectVoice: (voiceId: string) => void
}): PrototypeFormRowInput {
  const { popupKey, label, provider, selectedVoiceId, popup, setPopup, uiText, onSelectVoice } = input
  const voices: readonly CuratedVoicePersonaOption[] = isSpeechChannel(provider) ? speechVoices[provider] : provider === 'deepseek'
    ? DEEPSEEK_TTS_VOICES
    : provider === 'openai'
      ? OPENAI_TTS_VOICES
      : GOOGLE_TTS_VOICES
  const providerBadge = provider === 'minimax' ? 'MiniMax' : provider === 'xiaomi_mimo' ? 'MiMo' : provider === 'deepseek'
    ? 'DeepSeek'
    : provider === 'openai'
      ? 'OpenAI'
      : 'Gemini / Vertex'
  const matched = voices.find((item) => item.id === selectedVoiceId)
  return {
    label: `${label} · ${providerBadge}`,
    isSelect: true,
    value: matched ? `${matched.label} (${matched.id})` : selectedVoiceId,
    ddClose: () => setPopup(null),
    ddOpen: popup === popupKey,
    click: () => setPopup(popup === popupKey ? null : popupKey),
    ddOptions: voices.map((persona) => ({
      name: `${persona.label} (${persona.id})`,
      active: selectedVoiceId === persona.id,
      click: () => {
        setPopup(null)
        onSelectVoice(persona.id)
      },
    })),
  }
}

function buildScopeOverrideSelectRow<T extends string>(input: {
  popupKey: string
  label: string
  options: readonly { value: T; label: string }[]
  rawValue: unknown
  normalize: (value: unknown) => T | undefined
  popup: string | null
  setPopup: (popup: string | null) => void
  uiText: PrototypeText
  onChange: (next: T) => void
}): PrototypeFormRowInput {
  const normalized = input.normalize(input.rawValue)
  const unrecognized = input.rawValue !== undefined && !normalized
  const effective = normalized ?? ('auto' as T)
  const activeOption = input.options.find((opt) => opt.value === effective)
  return {
    label: input.uiText(input.label),
    desc: unsupportedSetting(unrecognized, input.uiText),
    isSelect: true,
    value: activeOption ? input.uiText(activeOption.label) : String(effective),
    ddClose: () => input.setPopup(null),
    ddOpen: input.popup === input.popupKey,
    click: () => input.setPopup(input.popup === input.popupKey ? null : input.popupKey),
    ddOptions: input.options.map((opt) => ({
      name: input.uiText(opt.label),
      active: !unrecognized && effective === opt.value,
      click: () => {
        input.setPopup(null)
        input.onChange(opt.value)
      },
    })),
  }
}

export interface ResolvedLiveVideoModelDisplay {
  readonly off: boolean
  readonly savedId: string
  readonly savedNotEnabled: boolean
  readonly activeLiveProvider: 'google' | 'openai' | 'xai' | 'qwen' | 'doubao_voice' | LocalLiveChannelId
  readonly chosen: { readonly id: string; readonly label: string }
  readonly options: readonly { readonly id: string; readonly label: string }[]
  readonly enabledCount: number
}

export function resolveLiveVideoModelDisplay(
  modalitySettings: ModalitySettingsSnapshotDto | null,
  discoveredCatalog: DiscoveredModalityCatalogDto | null,
  uiText: PrototypeText,
  session?: ModalityRoutingBlocksInput['session'],
  precomputedChannels?: readonly ModalityPickerChannelOption[],
  precomputedSelection?: ResolvedSlotSelection,
): ResolvedLiveVideoModelDisplay {
  const voice = modalitySettings?.voice
  const liveChannels = precomputedChannels ?? buildModalityPickerChannels('live', modalitySettings, discoveredCatalog, uiText)
  const liveSelection = precomputedSelection ?? resolveModalitySlotSelection('live', modalitySettings, liveChannels, session)
  if (liveSelection.execution === 'off') {
    const closed = { id: '', label: uiText('已关闭') }
    return {
      off: true,
      savedId: '',
      savedNotEnabled: false,
      activeLiveProvider: 'google',
      chosen: closed,
      options: [closed],
      enabledCount: 0,
    }
  }
  const callChannel = liveSelection.selectedChannelId
  if (isLocalLiveChannelId(callChannel)) {
    const id = liveSelection.selectedModelId ?? ''
    const video = voice?.liveCallModels?.find(item => item.channelId === callChannel && item.model === id)?.video
      ?? supportsLiveVideoInput(callChannel, id, voice?.live?.localRoutes?.[callChannel], liveSelection.activeModel?.inputModalities)
    const chosen = video ? { id, label: liveSelection.activeModel?.label ?? id } : { id: '', label: uiText('仅音频') }
    const missing = video && !!discoveredCatalog && !liveSelection.activeModel
    return { off: !video, activeLiveProvider: callChannel, chosen, options: [chosen], savedId: chosen.id,
      savedNotEnabled: missing, enabledCount: video && !missing ? 1 : 0 }
  }
  if (isRealtimeChannel(callChannel)) {
    const profile = realtimeModel(callChannel, liveSelection.selectedModelId ?? '')
    const chosen = profile?.video
      ? { id: profile.id, label: profile.label }
      : { id: '', label: uiText('当前渠道暂不支持此用途') }
    const missing = !!profile?.video && !!discoveredCatalog && !liveSelection.activeModel
    return {
      off: !profile?.video, activeLiveProvider: callChannel, chosen, options: [chosen],
      savedId: chosen.id, savedNotEnabled: missing, enabledCount: chosen.id && !missing ? 1 : 0,
    }
  }
  const activeLiveProvider = resolveEffectiveVoicePersonaProvider(liveSelection) === 'openai' ? 'openai' : 'google'
  const videoOptions = liveChannels
    .filter(channel => !isRealtimeChannel(channel.channelId) && !isLocalLiveChannelId(channel.channelId) && (liveSelection.execution === 'auto' || channel.providerFamily === activeLiveProvider))
    .flatMap(channel => channel.models.filter(model => supportsLiveVideoInput(channel.channelId, model.id)))
  const dedupedEnabled = [...new Map(videoOptions.map(m => [m.id, { id: m.id, label: m.label }])).values()]
  const autoOption = { id: '', label: uiText('自动') }
  const savedId = voice?.live?.videoModel?.trim() ?? ''
  if (!savedId) {
    return {
      off: false,
      savedId: '',
      savedNotEnabled: false,
      activeLiveProvider,
      chosen: autoOption,
      options: [autoOption, ...dedupedEnabled],
      enabledCount: dedupedEnabled.length,
    }
  }
  const enabledMatch = dedupedEnabled.find(m => m.id.toLowerCase() === savedId.toLowerCase())
  if (enabledMatch) {
    return {
      off: false,
      savedId,
      savedNotEnabled: false,
      activeLiveProvider,
      chosen: enabledMatch,
      options: [autoOption, ...dedupedEnabled],
      enabledCount: dedupedEnabled.length,
    }
  }
  const curatedLabel = [...CURATED_OPENAI_LIVE_MODELS, ...CURATED_GOOGLE_LIVE_MODELS]
    .find(item => item.id.toLowerCase() === savedId.toLowerCase())?.label ?? savedId
  const catalogLoaded = discoveredCatalog !== null
  const fallbackOption = {
    id: savedId,
    label: catalogLoaded ? `${curatedLabel} · ${uiText('运行时未启用')}` : curatedLabel,
  }
  return {
    off: false,
    savedId,
    savedNotEnabled: catalogLoaded,
    activeLiveProvider,
    chosen: fallbackOption,
    options: [autoOption, fallbackOption, ...dedupedEnabled],
    enabledCount: dedupedEnabled.length,
  }
}

function buildVoiceRoutingBlocks(input: ModalityRoutingBlocksInput): PrototypeFormBlockInput[] {
  const {
    modalitySettings,
    discoveredCatalog = null,
    profile,
    session,
    busy,
    popup,
    setPopup,
    onOpenModalityPicker,
    uiText,
    onOpenVoiceSettings,
    onSectionChange,
    onUpdateSettings,
    onUpdateProfile,
    onPatchSession,
  } = input
  const voice = modalitySettings?.voice
  const blocks: PrototypeFormBlockInput[] = []

  // 1. Speech-to-Text (STT)
  const sttChannels = buildModalityPickerChannels('stt', modalitySettings, discoveredCatalog, uiText)
  const sttSelection = resolveModalitySlotSelection('stt', modalitySettings, sttChannels, session)

  const sttStreamingAssessment = ((): { supported: boolean; lockReason?: string } => {
    if (sttSelection.selectedChannelId === 'xiaomi_mimo') return { supported: false }
    if (sttSelection.execution === 'deepseek') {
      return {
        supported: false,
        lockReason: uiText('DeepSeek ASR（/v1/tools/asr）仅提供整段音频 HTTP 识别接口，不支持实时流式传输，已自动锁定为非流式。'),
      }
    }
    if (sttSelection.activeChannel?.kind === 'plugin' || sttSelection.activeChannel?.kind === 'custom-api' || isCustomModalityChannelId(sttSelection.execution)) {
      return {
        supported: false,
        lockReason: uiText('当前自定义或插件语音渠道仅支持整段音频识别，已自动锁定为非流式。'),
      }
    }
    if (sttSelection.execution !== 'auto' && sttSelection.activeChannel?.isRelay) {
      return {
        supported: false,
        lockReason: uiText('当前兼容中转通道不支持 Realtime WebSocket 流式识别，已自动锁定为非流式。'),
      }
    }
    if (sttSelection.execution === 'openai' && voice && !doesVoiceChannelSupportStreamingStt(voice.channels.openai)) {
      if (voice.channels.openai.protocol === 'openai_compatible_relay') {
        return {
          supported: false,
          lockReason: uiText('当前兼容中转通道不支持 Realtime WebSocket 流式识别，已自动锁定为非流式。'),
        }
      }
    }
    if (sttSelection.execution === 'auto' && voice) {
      const anyReady = Object.values(voice.channels).some((ch) => ch?.supportsSpeechToText)
      const anyStreamingReady =
        doesVoiceChannelSupportStreamingStt(voice.channels['google-vertex']) && voice.channels['google-vertex'].hasEnabledApiKey
        || doesVoiceChannelSupportStreamingStt(voice.channels.google) && voice.channels.google.hasEnabledApiKey
        || doesVoiceChannelSupportStreamingStt(voice.channels.openai) && voice.channels.openai.hasEnabledApiKey
      if (anyReady && !anyStreamingReady) {
        return {
          supported: false,
          lockReason: uiText('当前已就绪的语音渠道仅支持整段上传识别，暂不支持实时流式传输，已自动锁定为非流式。'),
        }
      }
    }
    return { supported: true }
  })()

  const rawSttStreaming = Boolean(voice?.speechToText.streaming)
  const effectiveSttStreaming = rawSttStreaming && sttStreamingAssessment.supported
  const sttModeLabel: ReactNode = sttStreamingAssessment.lockReason
    ? createElement(
        'span',
        { style: { display: 'inline-flex', alignItems: 'center', gap: 5 } },
        uiText('识别方式'),
        createInfoTipButton(uiText('关于流式识别限制'), sttStreamingAssessment.lockReason),
      )
    : uiText('识别方式')

  const sttRows: PrototypeFormRowInput[] = [
    {
      label: uiText('识别模型'),
      desc: unsupportedSetting(voice?.speechToText.preferenceRecognized === false, uiText),
      isSelect: true,
      value: renderPickerButtonValue(sttSelection, uiText),
      valColor: sttSelection.execution === 'off' ? 'var(--text-tertiary)' : 'var(--text-primary)',
      click: (event: MouseEvent<HTMLElement>) => {
        setPopup(null)
        onOpenModalityPicker('stt', event.currentTarget)
      },
    },
  ]

  if (sttSelection.execution !== 'off') {
    sttRows.push({
      label: sttModeLabel,
      isSeg: true,
      segs: segList(
        ['batch', 'stream'],
        effectiveSttStreaming ? 'stream' : 'batch',
        (mode) => {
          if (mode === 'stream' && !sttStreamingAssessment.supported) return
          onUpdateSettings({ voice: { speechToText: { streaming: mode === 'stream' } } })
        },
        (mode) => uiText(mode === 'stream' ? '流式' : '非流式'),
      ).map((seg, idx) => ({
        ...seg,
        dis: busy || !modalitySettings || (idx === 1 && !sttStreamingAssessment.supported),
        why: idx === 1 && sttStreamingAssessment.lockReason ? sttStreamingAssessment.lockReason : '',
      })),
    })
  }

  const voiceRoutingNote = uiText(
    '自动跟随会话渠道时，听写、通话和朗读只使用当前渠道。缺少可用模型时，可手动选择其他渠道。Gemini API 通话默认使用 Gemini Live 1。',
  )
  blocks.push({
    title: uiText('语音识别（STT）'),
    titleMeta: createInfoTipButton(uiText('关于语音路由'), voiceRoutingNote),
    isCard: true,
    rows: sttRows,
  })

  // 2. Text-to-Speech (TTS)
  const ttsChannels = buildModalityPickerChannels('tts', modalitySettings, discoveredCatalog, uiText)
  const ttsSelection = resolveModalitySlotSelection('tts', modalitySettings, ttsChannels, session)
  const ttsRows: PrototypeFormRowInput[] = [
    {
      label: uiText('朗读模型'),
      desc: unsupportedSetting(voice?.textToSpeech.preferenceRecognized === false, uiText),
      isSelect: true,
      value: renderPickerButtonValue(ttsSelection, uiText),
      valColor: ttsSelection.execution === 'off' ? 'var(--text-tertiary)' : 'var(--text-primary)',
      click: (event: MouseEvent<HTMLElement>) => {
        setPopup(null)
        onOpenModalityPicker('tts', event.currentTarget)
      },
    },
  ]

  if (ttsSelection.execution !== 'off') {
    const activePluginTtsProvider = ttsSelection.selectedChannelId?.startsWith('plugin:')
      ? discoveredCatalog?.modalityProviders?.find((item) => item.channelId === ttsSelection.selectedChannelId)?.provider
      : undefined
    const activeTtsProvider = resolveEffectiveVoicePersonaProvider(ttsSelection)
    const activeTtsVoiceId = isSpeechChannel(activeTtsProvider) ? speechVoice(activeTtsProvider, voice?.textToSpeech)
      : activeTtsProvider === 'deepseek'
      ? (voice?.textToSpeech.deepseekVoice ?? DEFAULT_DEEPSEEK_TTS_VOICE)
      : activeTtsProvider === 'openai'
        ? (voice?.textToSpeech.openaiVoice ?? DEFAULT_OPENAI_TTS_VOICE)
        : (voice?.textToSpeech.googleVoice ?? DEFAULT_GOOGLE_TTS_VOICE)
    const effectiveTtsCacheMode = resolveTextToSpeechCacheMode(
      voice?.textToSpeech.cacheMode,
      DEFAULT_TEXT_TO_SPEECH_CACHE_MODE,
    )
    const ttsPersonaRow: PrototypeFormRowInput = activePluginTtsProvider?.voices?.length
      ? (() => {
          const pluginVoices = activePluginTtsProvider.voices
          const selectedId = voice?.textToSpeech.openaiVoice ?? pluginVoices[0].id
          const matched = pluginVoices.find((item) => item.id === selectedId)
          return {
            label: `${uiText('朗读音色')} · ${activePluginTtsProvider.label}`,
            isSelect: true,
            value: matched ? `${matched.label} (${matched.id})` : selectedId,
            ddClose: () => setPopup(null),
            ddOpen: popup === 'voice-tts-active-persona',
            click: () => setPopup(popup === 'voice-tts-active-persona' ? null : 'voice-tts-active-persona'),
            ddOptions: pluginVoices.map((item) => ({
              name: `${item.label} (${item.id})`,
              active: selectedId === item.id,
              click: () => {
                setPopup(null)
                onUpdateSettings({ voice: { textToSpeech: { openaiVoice: item.id } } })
              },
            })),
          }
        })()
      : buildDynamicVoicePersonaRow({
          popupKey: 'voice-tts-active-persona',
          label: uiText('朗读音色'),
          provider: activeTtsProvider,
          selectedVoiceId: activeTtsVoiceId,
          popup,
          setPopup,
          uiText,
          onSelectVoice: (voiceId) => {
            onUpdateSettings({
              voice: {
                textToSpeech:
                  activeTtsProvider === 'minimax' ? { minimaxVoice: voiceId }
                    : activeTtsProvider === 'xiaomi_mimo' ? { mimoVoice: voiceId }
                    : activeTtsProvider === 'deepseek'
                    ? { deepseekVoice: voiceId }
                    : activeTtsProvider === 'openai'
                      ? { openaiVoice: voiceId }
                      : { googleVoice: voiceId },
              },
            })
          },
        })
    ttsRows.push(
      ttsPersonaRow,
      {
        label: withInfo(uiText('音频缓存'), effectiveTtsCacheMode === 'memory'
          ? uiText('已合成的朗读音频仅保留在运行内存中，当前使用期间免重复合成，退出应用自动释放。')
          : uiText('已合成的朗读音频保存在本地缓存目录（默认），重启后重听无需重新合成。')),
        isSeg: true,
        segs: segList(
          TEXT_TO_SPEECH_CACHE_MODES,
          effectiveTtsCacheMode,
          (cacheMode) => {
            const normalized = normalizeTextToSpeechCacheMode(cacheMode)
            if (!normalized) return
            onUpdateSettings({ voice: { textToSpeech: { cacheMode: normalized } } })
          },
          (cacheMode) => uiText(cacheMode === 'memory' ? '仅内存' : '本地持久化'),
        ).map((seg) => ({
          ...seg,
          dis: busy || !modalitySettings,
        })),
      },
    )
  }

  blocks.push({
    title: uiText('语音朗读（TTS）'),
    isCard: true,
    rows: ttsRows,
  })

  // 3. Live Full-Duplex Voice Call
  const liveChannels = buildModalityPickerChannels('live', modalitySettings, discoveredCatalog, uiText)
  const liveSelection = resolveModalitySlotSelection('live', modalitySettings, liveChannels, session)
  const liveRows: PrototypeFormRowInput[] = [
    {
      label: uiText('纯语音默认模型'),
      desc: liveSelection.activeChannel?.channelId === 'meta_muse' || liveSelection.execution === 'meta_muse'
        ? uiText('按连接时长计费，静默也计费。')
        : unsupportedSetting(voice?.live?.preferenceRecognized === false, uiText),
      isSelect: true,
      value: renderPickerButtonValue(liveSelection, uiText),
      valColor: liveSelection.execution === 'off' ? 'var(--text-tertiary)' : 'var(--text-primary)',
      click: (event: MouseEvent<HTMLElement>) => {
        setPopup(null)
        onOpenModalityPicker('live', event.currentTarget)
      },
    },
  ]

  if (liveSelection.execution !== 'off') {
    const metaLive = liveSelection.activeChannel?.channelId === 'meta_muse' || liveSelection.execution === 'meta_muse'
    const muse = discoveredCatalog?.channels.find(row => row.channelId === 'meta_muse')
    if (metaLive || (liveSelection.execution === 'auto' && muse?.hasEnabledApiKey && muse.supportsLiveVoice)) {
      const model = voice?.live?.metaResponsesModel
      const targets = [{ id: '', label: uiText('当前会话智能体') }, ...(muse?.metaResponsesModels ?? [])]
      const selected = targets.find(item => item.id === (model ?? ''))
      liveRows.push({
        label: uiText('Meta 语音委派'), isSelect: true, locked: busy,
        desc: targets.length === 1 && !model
          ? uiText('在 Meta Muse 渠道启用推理模型后，可选择由 Meta 接手语音任务。')
          : uiText('选择 Muse 模型后，Meta 使用同一密钥处理对话，模型用量与联网搜索另行计费。'),
        value: selected?.label ?? model ?? '',
        click: () => setPopup(popup === 'meta-voice-delegation' ? null : 'meta-voice-delegation'),
        ddOpen: popup === 'meta-voice-delegation', ddClose: () => setPopup(null),
        ddOptions: targets.map(target => ({ name: target.label, active: target.id === selected?.id, live: true, click: () => {
          setPopup(null)
          onUpdateSettings({ voice: { live: { metaResponsesModel: target.id || null } } })
        } })),
      })
      if (model) liveRows.push({
        label: uiText('Meta 委派联网搜索'), isSeg: true,
        segs: segList(['off', 'on'] as const, voice?.live?.metaResponsesWebSearch ? 'on' : 'off', value => {
          onUpdateSettings({ voice: { live: { metaResponsesWebSearch: value === 'on' } } })
        }, value => value === 'on' ? uiText('开启') : uiText('关闭')),
      })
    }
    const activeLiveProvider = resolveEffectiveVoicePersonaProvider(liveSelection)
    const localId = isLocalLiveChannelId(liveSelection.execution) ? liveSelection.execution : undefined
    if (localId && liveSelection.selectedModelId && (!isCustomModalityChannelId(localId) || isLoopbackProviderEndpoint(voice?.channels[localId]?.baseUrl))) {
      const model = liveSelection.selectedModelId
      const route = voice?.live?.localRoutes?.[localId]
      const profile = localLiveProfile(model, route, liveSelection.activeModel?.inputModalities)
      const channel = voice?.channels[localId]
      const known = channel?.localLiveModel === model ? channel.localLiveCapabilities : undefined
      const map = profile.format === 'map'
      const videoSetting = !map && (route?.model !== model || route.video === undefined) ? 'auto' : profile.video ? 'video' : 'audio'
      const update = (patch: Omit<LocalLiveRouteUpdate, 'model'>) => {
        const next = { ...(route?.model === model ? route : {}), model, ...patch }
        onUpdateSettings({ voice: { live: { localRoutes: { [localId]: next } } } })
      }
      const protocolNames = {
        duplex: uiText('双工 16k'), server_vad: 'VAD 16k', realtime: 'Realtime 24k', 'map.realtime': 'MAP · MiniCPM',
        moshi: 'Moshi', personaplex: 'PersonaPlex',
      }
      liveRows.push({
        label: uiText('实时协议'), isSelect: true, locked: busy,
        value: protocolNames[profile.automaticProtocol && known?.protocol || profile.mode],
        desc: profile.format === 'moshi' ? uiText('双工对话和标注回复。此协议不接收画面，不提供用户转写或工具调用。') : undefined,
        click: () => setPopup(popup === 'local-live-protocol' ? null : 'local-live-protocol'),
        ddOpen: popup === 'local-live-protocol', ddClose: () => setPopup(null),
        ddOptions: localLiveProtocols.map(protocol => ({
          name: protocolNames[protocol], active: profile.mode === protocol,
          click: () => { setPopup(null); update({ protocol }) },
        })),
      })
      if (profile.format !== 'moshi') liveRows.push({
        label: uiText('画面输入'), isSeg: true,
        desc: map && profile.video ? uiText('画面模式需要每秒一帧。选择共享来源后开始发送音频，停止共享时一起暂停。')
          : uiText('仅在通话中选择共享来源后发送画面。'),
        segs: segList(map ? ['audio', 'video'] : ['auto', 'audio', 'video'], videoSetting,
          value => update({ video: value === 'auto' ? 'auto' : value === 'video' }),
          value => uiText(value === 'auto' ? '自动' : value === 'video' ? '支持共享画面' : '仅音频')),
      }, {
        label: uiText('通话指令'), isSeg: true,
        desc: map ? uiText('MAP 直连需要原生工具。使用转写桥接时请选择双工 16k。')
          : profile.automaticTools ? uiText('根据服务目录和通话握手选择原生工具或用户转写。两者均不可用时仅对话。')
          : profile.tools ? uiText('服务需支持 Realtime 工具调用') : uiText('服务需返回用户语音的最终转写'),
        segs: segList(['auto', 'transcript', 'native'], profile.automaticTools ? 'auto' : profile.tools ? 'native' : 'transcript', toolMode => {
          if (toolMode === 'auto' || toolMode === 'native' || toolMode === 'transcript') update({ toolMode })
        }, value => uiText(value === 'auto' ? '自动识别' : value === 'native' ? '原生工具' : '用户转写'))
          .map((item, i) => map && i === 1 ? { ...item, dis: true } : item),
      })
      if (channel?.baseUrl && profile.format !== 'moshi') liveRows.push({
        label: uiText('服务能力'), isRO: true,
        desc: uiText('仅与本机服务握手，不发送录音、画面或会话，不执行工具。可能触发模型加载。'),
        roValue: createElement(LocalLiveCapabilityCheck, {
          key: JSON.stringify([localId, model, channel.baseUrl, profile.mode, profile.video, known]),
          provider: localId, model, baseUrl: channel.baseUrl, known, disabled: busy,
        }),
      })
      const providerField = (field: 'mapReferenceWav' | 'personaVoice' | 'personaPrompt',
        label: string, desc: string, placeholder: string) => liveRows.push({
        label, desc, isRO: true,
        roValue: createElement('input', {
          key: JSON.stringify([localId, model, field, profile[field]]),
          className: 'hbs-configuration-43', 'aria-label': label,
          defaultValue: profile[field] ?? '', placeholder, autoComplete: 'off',
          disabled: busy, style: { width: '240px', maxWidth: '32vw', height: '28px', borderRadius: '7px',
            background: 'var(--surface-2)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)', padding: '0 10px' },
          onBlur: (e: React.FocusEvent<HTMLInputElement>) => {
            const value = e.currentTarget.value.trim() || (field === 'personaVoice' ? defaultPersonaVoice : '')
            if (value !== (profile[field] ?? '')) update({ [field]: value })
          },
          onKeyDown: (e: React.KeyboardEvent<HTMLInputElement>) => { if (e.key === 'Enter') e.currentTarget.blur() },
        }),
      })
      if (map) providerField('mapReferenceWav', uiText('MAP 参考音频'),
        uiText('通话时向本机服务发送工作区内的 16 kHz 单声道 WAV。留空时请开启标注回复。'), uiText('WAV 文件绝对路径'))
      if (profile.mode === 'personaplex') {
        providerField('personaVoice', uiText('服务端音色'), uiText('填写服务端音色目录中的文件名。'), defaultPersonaVoice)
        providerField('personaPrompt', uiText('角色提示词'), uiText('可选。内容会写入连接地址，服务端可能记录。请勿填写隐私或密钥。'), '')
      }
    }
    const fixedVoice = !!localId || metaLive || isRealtimeChannel(liveSelection.execution) || isRealtimeChannel(liveSelection.activeChannel?.channelId)
    if (!fixedVoice) {
      const videoDisplay = resolveLiveVideoModelDisplay(
        modalitySettings,
        discoveredCatalog,
        uiText,
        session,
        liveChannels,
        liveSelection,
      )
      const showManageModelsOption = videoDisplay.savedNotEnabled || (discoveredCatalog !== null && videoDisplay.enabledCount === 0)
      liveRows.push({
        label: uiText('实时画面模型'),
        isSelect: true,
        value: videoDisplay.chosen.label,
        valColor: videoDisplay.savedNotEnabled ? 'var(--text-tertiary)' : 'var(--text-primary)',
        locked: busy,
        click: () => setPopup(popup === 'live-video-model' ? null : 'live-video-model'),
        ddOpen: popup === 'live-video-model',
        ddClose: () => setPopup(null),
        ddOptions: [
          ...videoDisplay.options.map(m => ({
            name: m.label,
            active: videoDisplay.chosen.id.toLowerCase() === m.id.toLowerCase(),
            live: true,
            click: () => {
              setPopup(null)
              onUpdateSettings({ voice: { live: { videoModel: m.id || null } } })
            },
          })),
          ...(showManageModelsOption
            ? [{
                name: uiText('去「模型与渠道」›'),
                active: false,
                click: () => {
                  setPopup(null)
                  onSectionChange('exec')
                },
              }]
            : []),
        ],
      })
    }
    if (!fixedVoice && (activeLiveProvider === 'openai' || liveSelection.execution === 'auto')) liveRows.push({
      label: uiText('接话积极度'), isSeg: true,
      desc: uiText('自动按回复方式区分：语音聊天为中、批注回复为高；手动选择后统一按所选档位生效。'),
      segs: segList(['auto', 'low', 'medium', 'high'] as const, voice?.live?.speechEagerness ?? 'auto', value => {
        if (value === 'auto') onUpdateSettings({ voice: { live: { speechEagerness: null } } })
        else if (value === 'low' || value === 'medium' || value === 'high') onUpdateSettings({ voice: { live: { speechEagerness: value } } })
      }, value => value === 'auto' ? uiText('自动') : value === 'low' ? uiText('低') : value === 'high' ? uiText('高') : uiText('中')),
    })
    const activeLiveVoiceId = activeLiveProvider === 'openai'
      ? (voice?.live?.openaiVoice ?? voice?.textToSpeech.openaiVoice ?? DEFAULT_OPENAI_TTS_VOICE)
      : (voice?.live?.googleVoice ?? voice?.textToSpeech.googleVoice ?? DEFAULT_GOOGLE_TTS_VOICE)
    const effectiveTranscriptMode = resolveLiveVoiceTranscriptMode(
      voice?.live?.transcriptMode,
      DEFAULT_LIVE_VOICE_TRANSCRIPT_MODE,
    )
    const effectiveRecordingMode = resolveLiveVoiceRecordingMode(
      voice?.live?.recordingMode,
      DEFAULT_LIVE_VOICE_RECORDING_MODE,
    )
    const effectiveRecordingScope = resolveLiveVoiceRecordingScope(
      voice?.live?.recordingScope,
      DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
    )
    if (!fixedVoice) liveRows.push(
      buildDynamicVoicePersonaRow({
        popupKey: 'voice-live-active-persona',
        label: uiText('通话音色'),
        provider: activeLiveProvider,
        selectedVoiceId: activeLiveVoiceId,
        popup,
        setPopup,
        uiText,
        onSelectVoice: (voiceId) => {
          onUpdateSettings({
            voice: {
              live: activeLiveProvider === 'openai'
                ? { openaiVoice: voiceId }
                : { googleVoice: voiceId },
            },
          })
        },
      }),
    )
    liveRows.push(
      {
        label: uiText('通话记录展示'),
        isSeg: true,
        segs: segList(
          LIVE_VOICE_TRANSCRIPT_MODES,
          effectiveTranscriptMode,
          (mode) => {
            const normalized = normalizeLiveVoiceTranscriptMode(mode)
            if (!normalized) return
            publishLiveVoiceTranscriptMode(normalized)
            onUpdateSettings({ voice: { live: { transcriptMode: normalized } } })
          },
          (mode) => uiText(mode === 'bubbles' ? '逐句气泡' : '聚合记录卡'),
        ).map((seg) => ({
          ...seg,
          dis: busy || !modalitySettings,
        })),
      },
      {
        label: withInfo(uiText('通话原声缓存'), effectiveRecordingMode === 'memory'
          ? uiText('通话录音仅保留在本次运行内存中，退出应用后自动释放。')
          : effectiveRecordingMode === 'transcript_only'
            ? uiText('不录制通话音频，仅保留文字记录；单句重听时回退使用语音朗读（TTS）合成。')
            : uiText('将通话录音与时间轴保存在应用本地缓存（默认），支持整通倍速回放与单句原声点播，永久删除会话时自动清理。')),
        isSeg: true,
        segs: segList(
          LIVE_VOICE_RECORDING_MODES,
          effectiveRecordingMode,
          (mode) => {
            const normalized = normalizeLiveVoiceRecordingMode(mode)
            if (!normalized) return
            onUpdateSettings({ voice: { live: { recordingMode: normalized } } })
          },
          (mode) =>
            uiText(
              mode === 'memory'
                ? '仅内存'
                : mode === 'transcript_only'
                  ? '仅文字'
                  : '本地持久化',
            ),
        ).map((seg) => ({
          ...seg,
          dis: busy || !modalitySettings,
        })),
      },
    )
    if (effectiveRecordingMode !== 'transcript_only') {
      liveRows.push({
        label: withInfo(uiText('录音轨道范围'), effectiveRecordingScope === 'assistant_only'
          ? uiText('仅录制助手实际播放的回复原声，不采集我方麦克风音轨。')
          : uiText('混合录制我方麦克风与助手实际播放的原声（默认），静音期间自动保持静默。')),
        isSeg: true,
        segs: segList(
          LIVE_VOICE_RECORDING_SCOPES,
          effectiveRecordingScope,
          (scope) => {
            const normalized = normalizeLiveVoiceRecordingScope(scope)
            if (!normalized) return
            onUpdateSettings({ voice: { live: { recordingScope: normalized } } })
          },
          (scope) => uiText(scope === 'assistant_only' ? '仅助手' : '双人混音'),
        ).map((seg) => ({
          ...seg,
          dis: busy || !modalitySettings,
        })),
      })
    }
  }

  blocks.push({
    title: uiText('实时语音通话（Live）'),
    isCard: true,
    rows: liveRows,
  })

  // 4. Optional Per-Agent / Per-Session Scope Overrides (compact, non-intrusive)
  if (profile || session) {
    const hasActiveOverride = Boolean(
      voiceRouteExecution(session?.metadata, 'stt') || voiceRouteExecution(session?.metadata, 'tts') || voiceRouteExecution(session?.metadata, 'live')
      || (profile?.speechToTextExecution && profile.speechToTextExecution !== 'auto')
      || (profile?.textToSpeechExecution && profile.textToSpeechExecution !== 'auto')
      || (profile?.liveVoiceExecution && profile.liveVoiceExecution !== 'auto')
      || (session?.metadata?.speechToTextExecution && session.metadata.speechToTextExecution !== 'auto')
      || (session?.metadata?.textToSpeechExecution && session.metadata.textToSpeechExecution !== 'auto')
      || (session?.metadata?.liveVoiceExecution && session.metadata.liveVoiceExecution !== 'auto'),
    )
    const overridesExpanded = hasActiveOverride || popup?.startsWith('voice-scope-') === true
    if (!overridesExpanded) {
      blocks.push({
        isBtns: true,
        btns2: [
          {
            label: uiText('设置 Agent 与当前会话语音覆盖…'),
            click: () => setPopup('voice-scope-open'),
          },
        ],
      })
    } else {
      const sttTtsOptions: readonly { value: SpeechToTextExecutionPreference; label: string }[] = [
        { value: 'auto', label: '自动跟随会话渠道' },
        { value: 'google', label: '优先 Gemini / Vertex' },
        { value: 'deepseek', label: '优先 DeepSeek' },
        { value: 'xiaomi_mimo', label: 'Xiaomi MiMo' },
        { value: 'openai', label: '优先 OpenAI' },
        { value: 'off', label: '已关闭' },
      ]
      const ttsOptions: readonly { value: TextToSpeechExecutionPreference; label: string }[] = [
        ...sttTtsOptions, { value: 'minimax', label: 'MiniMax' },
      ]
      const liveOptions: readonly { value: LiveVoiceExecutionPreference; label: string }[] = [
        ...liveChannels.flatMap(channel => isLocalLiveChannelId(channel.channelId) && channel.ready
          ? [{ value: channel.channelId, label: channel.displayName }] : []),
        { value: 'meta_muse', label: 'Meta Muse' },
        { value: 'qwen', label: 'Qwen' },
        { value: 'xai', label: 'xAI' },
        { value: 'doubao_voice', label: '豆包语音' },
        { value: 'auto', label: '自动跟随会话渠道' },
        { value: 'google', label: '优先 Gemini / Vertex' },
        { value: 'openai', label: '优先 OpenAI' },
        { value: 'off', label: '已关闭' },
      ]
      const overrideRows: PrototypeFormRowInput[] = []
      if (profile) {
        overrideRows.push(
          buildScopeOverrideSelectRow({
            popupKey: 'voice-scope-agent-stt',
            label: 'Agent 默认 · 语音识别',
            options: sttTtsOptions,
            rawValue: profile.speechToTextExecution,
            normalize: normalizeSpeechToTextExecutionPreference,
            popup,
            setPopup,
            uiText,
            onChange: (speechToTextExecution) =>
              onUpdateProfile((current) => ({ ...current, speechToTextExecution })),
          }),
          buildScopeOverrideSelectRow({
            popupKey: 'voice-scope-agent-tts',
            label: 'Agent 默认 · 语音朗读',
            options: ttsOptions,
            rawValue: profile.textToSpeechExecution,
            normalize: normalizeTextToSpeechExecutionPreference,
            popup,
            setPopup,
            uiText,
            onChange: (textToSpeechExecution) =>
              onUpdateProfile((current) => ({ ...current, textToSpeechExecution })),
          }),
          buildScopeOverrideSelectRow({
            popupKey: 'voice-scope-agent-live',
            label: 'Agent 默认 · 实时通话',
            options: liveOptions,
            rawValue: profile.liveVoiceExecution,
            normalize: normalizeLiveVoiceExecutionPreference,
            popup,
            setPopup,
            uiText,
            onChange: (liveVoiceExecution) =>
              onUpdateProfile((current) => ({ ...current, liveVoiceExecution })),
          }),
        )
      }
      if (session) {
        overrideRows.push(
          buildScopeOverrideSelectRow({
            popupKey: 'voice-scope-sess-stt',
            label: '当前会话 · 语音识别',
            options: sttTtsOptions,
            rawValue: voiceRouteExecution(session.metadata, 'stt') ?? session.metadata?.speechToTextExecution,
            normalize: normalizeSpeechToTextExecutionPreference,
            popup,
            setPopup,
            uiText,
            onChange: (speechToTextExecution) => onPatchSession({ speechToTextExecution, speechToTextRoute: null }),
          }),
          buildScopeOverrideSelectRow({
            popupKey: 'voice-scope-sess-tts',
            label: '当前会话 · 语音朗读',
            options: ttsOptions,
            rawValue: voiceRouteExecution(session.metadata, 'tts') ?? session.metadata?.textToSpeechExecution,
            normalize: normalizeTextToSpeechExecutionPreference,
            popup,
            setPopup,
            uiText,
            onChange: (textToSpeechExecution) => onPatchSession({ textToSpeechExecution, textToSpeechRoute: null }),
          }),
          buildScopeOverrideSelectRow({
            popupKey: 'voice-scope-sess-live',
            label: '当前会话 · 实时通话',
            options: liveOptions,
            rawValue: voiceRouteExecution(session.metadata, 'live') ?? session.metadata?.liveVoiceExecution,
            normalize: normalizeLiveVoiceExecutionPreference,
            popup,
            setPopup,
            uiText,
            onChange: (liveVoiceExecution) => onPatchSession({ liveVoiceExecution, liveVoiceRoute: null }),
          }),
        )
      }
      blocks.push({
        title: uiText('Agent 与当前会话覆盖'),
        ...(!hasActiveOverride
          ? {
              titleAct: uiText('收起'),
              titleActClick: () => setPopup(null),
            }
          : {}),
        isCard: true,
        rows: overrideRows,
      })
    }
  }

  if (onOpenVoiceSettings) {
    blocks.push({ isBtns: true, btns2: [{ label: uiText('前往语音设置 ›'), click: onOpenVoiceSettings }] })
  }

  return blocks
}

export function buildModalityRoutingBlocks(input: ModalityRoutingBlocksInput): PrototypeFormBlockInput[] {
  if (input.route === '语音') {
    return buildVoiceRoutingBlocks(input)
  }
  const kind = input.route === '音频' ? 'audio' : input.route === '3D' ? 'model3d' : input.route === '视频' ? 'video' : 'image'
  const channels = buildModalityPickerChannels(kind, input.modalitySettings, input.discoveredCatalog ?? null, input.uiText)
  const key = JSON.stringify([kind, input.profile?.id, input.session?.id])
  // An Agent or conversation may follow its channel even when the global choice is fixed.
  const autoImage = kind === 'image' ? resolveModalitySlotSelection(kind, null, channels, input.session) : undefined
  return [{ content: createElement(GenerationRouting, { key, kind, channels, input, autoImage }) }]
}
