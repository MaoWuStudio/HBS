// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel, speechServices } from '@shared/providers/capabilities/speech'
import { isRealtimeChannel, liveVideoProfile, realtimeModel, realtimeModels, realtimePreset, supportsRealtimeEndpoint } from '@shared/providers/capabilities/realtimeVoice'
import { parseGenerationChoice } from '@shared/contracts/generationScopes'
import { classifyModalityModelCapabilities, inferModalityModelFamily, openAiSpeechProfile, supportsLiveModelForChannel, supportsLiveVideoInput } from '@shared/contracts/modalityRouting'
import { readGenerationParameters } from '@shared/contracts/generationParameters'
import { isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import { isMetaResponsesModel, isOfficialMetaEndpoint, META_IMAGE } from '@shared/providers/capabilities/meta'
import { automaticModalityModels } from '@shared/providers/modelDefaults'
import { localLiveTarget, voiceEndpoint } from './local-live-channel'
import { liveRouteForModel, readLiveProfiles, syncLiveRoute, updateLiveProfile, withLiveModelProviders } from './live-model-profiles'
import { knownLiveCapabilities, supportsLocalLiveVideo } from '../voice/local-live-discovery'
import { readLocalLiveRoute, type LocalLiveRoute } from '@shared/contracts/localLiveVoice'
import { isLiveVoiceProviderId, isLocalLiveChannelId, type LocalLiveChannelId } from '@shared/contracts/voiceRouting'
import { providerAdmission } from '../providers/catalog/model-admission'
import { parseDictationPolicy, resolveDictationPolicy, type DictationPolicy } from '@shared/contracts/dictationPolicy'
import { resolveProviderCredentialRouteBaseUrl } from '@shared/providers/googleVertex'
import {
  classifyModalityEndpoint,
  classifyVoiceChannelEndpoint,
  DEFAULT_DEEPSEEK_TTS_VOICE,
  DEFAULT_GOOGLE_IMAGE_MODEL,
  DEFAULT_GOOGLE_LIVE_MODEL,
  DEFAULT_GOOGLE_STT_MODEL,
  DEFAULT_GOOGLE_TTS_MODEL,
  DEFAULT_GOOGLE_TTS_VOICE,
  DEFAULT_LIVE_INTERACTION_REASONING_MODE,
  DEFAULT_LIVE_VIDEO_SHARE_POLICY,
  DEFAULT_LIVE_VOICE_RECORDING_MODE,
  DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
  DEFAULT_LIVE_VOICE_TRANSCRIPT_MODE,
  DEFAULT_OPENAI_IMAGE_MODEL,
  DEFAULT_OPENAI_LIVE_MODEL,
  DEFAULT_OPENAI_VIDEO_LIVE_MODEL,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  DEFAULT_TEXT_TO_SPEECH_CACHE_MODE,
  DEFAULT_VOICE_CAMERA_DEVICE_ID,
  DEFAULT_VOICE_MICROPHONE_DEVICE_ID,
  DEFAULT_VOICE_RECOGNITION_LANGUAGE,
  isRetiredOpenAIImageModel,
  MODALITY_PROVIDER_IDS,
  QWEN_IMAGE,
  normalizeImageGenerationExecutionPreference,
  normalizeVideoGenerationExecutionPreference,
  normalizeAudioExecution, normalizeModel3dExecution,
  HUNYUAN_3D_MODELS,
  normalizeLiveInteractionReasoningMode,
  normalizeLiveVideoSharePolicy,
  normalizeLiveVoiceExecutionPreference,
  normalizeLiveVoiceRecordingMode,
  normalizeLiveVoiceRecordingScope,
  normalizeLiveVoiceTranscriptMode,
  normalizeModalityModelId,
  normalizeSpeechToTextExecutionPreference,
  normalizeTextToSpeechCacheMode,
  normalizeTextToSpeechExecutionPreference,
  normalizeVoiceMicrophoneDeviceId,
  normalizeVoiceOptionId,
  normalizeVoiceRecognitionLanguage,
  normalizeVoiceVocabularyList,
  resolveImageGenerationExecutionPreference,
  resolveLiveInteractionReasoningMode,
  resolveLiveVideoSharePolicy,
  resolveLiveVoiceExecutionPreference,
  resolveLiveVoiceRecordingMode,
  resolveLiveVoiceRecordingScope,
  resolveLiveVoiceTranscriptMode,
  resolveSpeechToTextExecutionPreference,
  resolveTextToSpeechCacheMode,
  resolveTextToSpeechExecutionPreference,
  resolveVoiceRecognitionLanguage,
  VOICE_CHANNEL_IDS,
  supportsVertexTranscribe1,
  type LiveInteractionReasoningMode,
  type ModalityChannelStatusDto,
  type ModalityProviderId,
  type ModalitySettingsSnapshotDto,
  type VoiceChannelId,
  type VoiceChannelStatusDto,
  type VoiceSettingsSnapshotDto,
} from '@shared/contracts/modalityRouting'
import { isUnreadableProviderRouteEndpoint, UNREADABLE_PROVIDER_ROUTE_ENDPOINT } from '@shared/providers/providerDefaults'
import { getProviderApiKeyEntries, type ApiProviderConfig } from './provider-api-key-config'

interface PersistedImageGenerationSettings {
  metaModel?: string
  qwenModel?: string
  execution?: unknown
  channelId?: string
  openaiModel?: string
  googleModel?: string
  [key: string]: unknown
}

interface PersistedSpeechToTextSettings {
  dictationPolicy?: DictationPolicy
  execution?: unknown
  channelId?: string
  streaming?: boolean
  recognitionLanguage?: unknown
  dictationBufferEnabled?: boolean
  vocabulary?: string[]
  googleModel?: string
  openaiModel?: string
  [key: string]: unknown
}

interface PersistedTextToSpeechSettings {
  execution?: unknown
  channelId?: string
  cacheMode?: unknown
  googleModel?: string
  openaiModel?: string
  deepseekVoice?: string
  minimaxModel?: string
  minimaxVoice?: string
  mimoVoice?: string
  googleVoice?: string
  openaiVoice?: string
  [key: string]: unknown
}

interface PersistedLiveVoiceSettings {
  modelProfiles?: unknown[]
  localRoutes?: Record<string, LocalLiveRoute>
  qwenModel?: string
  doubaoVoiceModel?: string
  metaResponsesModel?: string
  metaResponsesWebSearch?: boolean
  videoModel?: string
  videoSharePolicy?: 'ask_per_call' | 'always_ask' | 'always_allow'
  interactionReasoningMode?: LiveInteractionReasoningMode
  speechEagerness?: 'low' | 'medium' | 'high'
  execution?: unknown
  channelId?: string
  transcriptMode?: unknown
  recordingScope?: unknown
  voiceAutoStartVideo?: boolean
  recordVideo?: boolean
  recordingMode?: unknown
  googleModel?: string
  openaiModel?: string
  googleVoice?: string
  openaiVoice?: string
  [key: string]: unknown
}

export interface PersistedVoiceSettings {
  microphoneDeviceId?: string
  cameraDeviceId?: string
  speechToText?: PersistedSpeechToTextSettings
  textToSpeech?: PersistedTextToSpeechSettings
  live?: PersistedLiveVoiceSettings
  [key: string]: unknown
}

export interface PersistedModalitySettings {
  videoGenerationSettings?: { execution?: unknown; channelId?: string; model?: string; [key: string]: unknown }
  audioGenerationSettings?: { execution?: unknown; channelId?: string; model?: string; [key: string]: unknown }
  model3dGenerationSettings?: { execution?: unknown; channelId?: string; model?: string; [key: string]: unknown }
  imageGenerationSettings?: PersistedImageGenerationSettings
  voiceSettings?: PersistedVoiceSettings
}

interface ChannelConfig {
  readonly providers: Readonly<Record<string, ApiProviderConfig>>
  readonly providerApiKeyStoreUnavailable?: true
}

function isSettingsRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

// Keep unrecognized fields and non-string values intact for later versions.
function trimStoredFields(raw: Record<string, unknown>, fields: readonly string[]) {
  const result = { ...raw }
  for (const field of fields) {
    const value = raw[field]
    if (typeof value === 'string' && value.trim()) result[field] = value.trim()
  }
  return result
}

export function normalizePersistedImageGenerationSettings(raw: unknown): PersistedImageGenerationSettings | undefined {
  return isSettingsRecord(raw) ? trimStoredFields(raw, ['openaiModel', 'googleModel', 'metaModel', 'qwenModel']) : undefined
}

export function normalizePersistedVoiceSettings(raw: unknown): PersistedVoiceSettings | undefined {
  if (!isSettingsRecord(raw)) return undefined
  const result: PersistedVoiceSettings = { ...raw }
  if (typeof raw.microphoneDeviceId === 'string' && raw.microphoneDeviceId.trim()) {
    result.microphoneDeviceId = normalizeVoiceMicrophoneDeviceId(raw.microphoneDeviceId)
  }
  if (isSettingsRecord(raw.speechToText)) {
    result.speechToText = trimStoredFields(raw.speechToText, ['googleModel', 'openaiModel'])
    if (Array.isArray(raw.speechToText.vocabulary)) {
      result.speechToText.vocabulary = normalizeVoiceVocabularyList(raw.speechToText.vocabulary)
    }
  }
  const voiceFields = ['googleModel', 'openaiModel', 'googleVoice', 'openaiVoice']
  if (isSettingsRecord(raw.textToSpeech)) {
    result.textToSpeech = trimStoredFields(raw.textToSpeech, [...voiceFields, 'deepseekVoice', 'minimaxModel', 'minimaxVoice', 'mimoVoice'])
  }
  if (isSettingsRecord(raw.live)) result.live = trimStoredFields(raw.live, [...voiceFields, 'metaResponsesModel', 'qwenModel', 'doubaoVoiceModel'])
  return result
}

// A relay on another key cannot establish (or hide) native Muse capabilities.
function metaStatusEndpoint(provider: ApiProviderConfig, entries: ReturnType<typeof getProviderApiKeyEntries>) {
  const pool = provider.keyRotationMode === 'round_robin' || provider.keyRotationMode === 'failover'
  const active = pool ? undefined : provider.activeApiKeyId
  const keys = entries.filter(key => key.enabled !== false && key.apiKey.trim() && (!active || key.id === active))
  if (!keys.length && !active) return provider.baseUrl
  let relay: string | undefined
  for (const credential of keys) {
    try {
      const baseUrl = resolveProviderCredentialRouteBaseUrl({
        provider: 'meta_muse', channelBaseUrl: provider.baseUrl, credential, credentialCount: keys.length,
      })
      if (isOfficialMetaEndpoint(baseUrl)) return baseUrl
      relay ??= baseUrl
    } catch { /* Ignore only the unreadable key. */ }
  }
  return relay ?? UNREADABLE_PROVIDER_ROUTE_ENDPOINT
}

function toModalityChannelStatusDto(
  providerId: ModalityProviderId,
  config: ChannelConfig,
): ModalityChannelStatusDto {
  const provider = Object.hasOwn(config.providers, providerId) ? config.providers[providerId] : undefined
  const entries = getProviderApiKeyEntries(provider)
  const hasEnabledApiKey = !config.providerApiKeyStoreUnavailable
    && entries.some((entry) => entry.enabled !== false && Boolean(entry.apiKey.trim()))
  const configured = Boolean(provider) && (hasEnabledApiKey || typeof provider?.baseUrl === 'string' || entries.length > 0)
  const endpoint = providerId === 'meta_muse' && provider ? metaStatusEndpoint(provider, entries) : provider?.baseUrl
  const baseUrlUnavailable = isUnreadableProviderRouteEndpoint(endpoint)
  const baseUrl = typeof endpoint === 'string' ? endpoint.trim() || undefined : undefined
  if (!configured) {
    return {
      providerId,
      configured: false,
      hasEnabledApiKey: false,
      protocol: 'unconfigured',
      supportsImageGeneration: false,
      supportsImageEdit: false,
    }
  }
  const classified = classifyModalityEndpoint(providerId, endpoint)
  return {
    providerId,
    configured: true,
    hasEnabledApiKey,
    ...(baseUrl ? { baseUrl } : {}),
    ...(baseUrlUnavailable ? { baseUrlUnavailable: true } : {}),
    protocol: classified.protocol,
    supportsImageGeneration: (hasEnabledApiKey || isLoopbackProviderEndpoint(baseUrl)) && classified.supportsImageGeneration,
    supportsImageEdit: (hasEnabledApiKey || isLoopbackProviderEndpoint(baseUrl)) && classified.supportsImageEdit,
  }
}

function toVoiceChannelStatusDto(
  channelId: VoiceChannelId | LocalLiveChannelId,
  config: ChannelConfig,
): VoiceChannelStatusDto {
  const provider = Object.hasOwn(config.providers, channelId) ? config.providers[channelId] : undefined
  const entries = getProviderApiKeyEntries(provider)
  const enabledEntries = config.providerApiKeyStoreUnavailable
    ? []
    : entries.filter((entry) => entry.enabled !== false && Boolean(entry.apiKey.trim()))
  const hasEnabledApiKey = enabledEntries.length > 0
  const configured = Boolean(provider) && (hasEnabledApiKey || typeof provider?.baseUrl === 'string' || entries.length > 0)
  if (!configured) {
    return {
      channelId,
      configured: false,
      hasEnabledApiKey: false,
      protocol: 'unconfigured',
      supportsSpeechToText: false,
      supportsStreamingStt: false,
      supportsTextToSpeech: false,
      supportsLiveVoice: false,
    }
  }
  const meta = channelId === 'meta_muse' && provider
  const endpoint = meta ? metaStatusEndpoint(meta, enabledEntries) : provider?.baseUrl
  let baseUrlUnavailable = isUnreadableProviderRouteEndpoint(endpoint)
  let resolvedBaseUrl: string | undefined
  if (!baseUrlUnavailable && !meta) {
    try {
      resolvedBaseUrl = resolveProviderCredentialRouteBaseUrl({
        provider: channelId,
        channelBaseUrl: provider?.baseUrl,
        credential: enabledEntries[0],
        credentialCount: enabledEntries.length || 1,
      })
    } catch {
      baseUrlUnavailable = true
    }
  }
  const classified = provider ? voiceEndpoint(channelId, provider, resolvedBaseUrl ?? endpoint)
    : classifyVoiceChannelEndpoint(channelId, resolvedBaseUrl ?? endpoint)
  const keyless = isLocalLiveChannelId(channelId) && !provider?.activeApiKeyId && !enabledEntries.length
    && typeof provider?.baseUrl === 'string' && isLoopbackProviderEndpoint(provider.baseUrl)
  const displayBaseUrl = !baseUrlUnavailable
    ? (resolvedBaseUrl ?? (typeof endpoint === 'string' ? endpoint.trim() || undefined : undefined))
    : undefined
  return {
    channelId,
    configured: true,
    hasEnabledApiKey,
    ...(displayBaseUrl ? { baseUrl: displayBaseUrl } : {}),
    ...(baseUrlUnavailable ? { baseUrlUnavailable: true } : {}),
    protocol: classified.protocol,
    supportsSpeechToText: (hasEnabledApiKey || isLoopbackProviderEndpoint(displayBaseUrl)) && classified.supportsSpeechToText,
    supportsStreamingStt: hasEnabledApiKey && classified.supportsStreamingStt,
    supportsTextToSpeech: (hasEnabledApiKey || isLoopbackProviderEndpoint(displayBaseUrl)) && classified.supportsTextToSpeech
      && (!isSpeechChannel(channelId) || !provider?.protocolAdapterId && provider?.authType !== 'oauth'),
    supportsLiveVoice: !baseUrlUnavailable && (hasEnabledApiKey || keyless) && classified.supportsLiveVoice
      && (!isRealtimeChannel(channelId) || !provider?.protocolAdapterId && provider?.authType !== 'oauth')
      && (!meta || classified.protocol === 'meta_official' && !meta.protocolAdapterId && meta.authType !== 'oauth'),
  }
}

function normalizeOptionalModalityChannelId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed && trimmed.length <= 128 && !/[\0\r\n]/u.test(trimmed) ? trimmed : undefined
}

function canCustomChannelStreamStt(
  channelId: string,
  config: ChannelConfig,
): boolean {
  if (config.providerApiKeyStoreUnavailable) return false
  const provider = Object.hasOwn(config.providers, channelId) ? config.providers[channelId] : undefined
  if (!provider) return false
  const entries = getProviderApiKeyEntries(provider).filter((entry) => entry.enabled !== false && Boolean(entry.apiKey.trim()))
  if (entries.length === 0) return false
  let resolvedBaseUrl: string | undefined
  try {
    resolvedBaseUrl = resolveProviderCredentialRouteBaseUrl({
      provider: channelId,
      channelBaseUrl: provider.baseUrl,
      credential: entries[0],
      credentialCount: entries.length,
    })
  } catch {
    return false
  }
  return classifyVoiceChannelEndpoint(channelId, resolvedBaseUrl ?? provider.baseUrl).supportsStreamingStt
}

export function toVoiceSettingsSnapshotDto(
  config: ChannelConfig & Readonly<PersistedModalitySettings>,
): VoiceSettingsSnapshotDto {
  config = withLiveModelProviders(config)
  const live = config.voiceSettings?.live
  const modelProfiles = readLiveProfiles(live)
  const storedSttExec = config.voiceSettings?.speechToText?.execution
  const storedTtsExec = config.voiceSettings?.textToSpeech?.execution
  const storedLiveExec = config.voiceSettings?.live?.execution
  const channels = Object.fromEntries(
    VOICE_CHANNEL_IDS.map((channelId) => [channelId, toVoiceChannelStatusDto(channelId, config)]),
  ) as Record<VoiceChannelId, VoiceChannelStatusDto> & Partial<Record<LocalLiveChannelId, VoiceChannelStatusDto>>
  const localRoutes: Record<string, LocalLiveRoute> = {}
  const localCalls: NonNullable<VoiceSettingsSnapshotDto['liveCallModels']>[number][] = []
  for (const [id, provider] of Object.entries(config.providers)) {
    if (!isLocalLiveChannelId(id) || typeof provider.baseUrl !== 'string') continue
    const profiles = modelProfiles.filter(p => p.channelId === id)
    if (!isLoopbackProviderEndpoint(provider.baseUrl) && !profiles.length) continue
    const raw = liveRouteForModel(live, id)
    const route = readLocalLiveRoute(raw)
    if (route) localRoutes[id] = route
    const status = toVoiceChannelStatusDto(id, config)
    if (!status.supportsLiveVoice) continue
    const initial = localLiveTarget(id, provider, raw)
    const target = initial && !route && profiles.length
      ? localLiveTarget(id, provider, liveRouteForModel(live, id, initial.model), initial.model) : initial
    const capabilities = target && knownLiveCapabilities(target, provider)
    channels[id] = { ...status, ...(target && { localLiveModel: target.model }), ...(capabilities && { localLiveCapabilities: capabilities }) }
    // Local runtimes are opt-in, including per-session pins to other registered models.
    const registered = provider.localRuntime?.engine === 'generation' ? provider.localRuntime.generationModels : undefined
    const names = Object.entries(registered ?? {}).filter(([, item]) => item.enabled && item.kind === 'live').map(([name]) => name)
    for (const model of new Set([target?.model, ...names, ...profiles.map(p => p.model)])) {
      if (!model) continue
      const selected = model === target?.model ? target : localLiveTarget(id, provider, liveRouteForModel(live, id, model), model)
      if (!selected?.decision.visible) continue
      const evidence = selected === target ? capabilities : knownLiveCapabilities(selected, provider)
      localCalls.push({
        channelId: id, model, fixedVoice: selected === target, automaticVoice: false,
        video: supportsLocalLiveVideo(selected, evidence),
        ...(evidence && { capabilities: evidence }),
      })
    }
  }

  const sttExecution = resolveSpeechToTextExecutionPreference(storedSttExec, 'auto')
  const sttChannelId = normalizeOptionalModalityChannelId(config.voiceSettings?.speechToText?.channelId)
  const sttStreaming = config.voiceSettings?.speechToText?.streaming === true
  const sttRouteSupportsStreaming = (() => {
    if (sttExecution === 'off' || sttExecution === 'deepseek' || sttExecution === 'xiaomi_mimo') return false
    if (sttChannelId) {
      if ((VOICE_CHANNEL_IDS as readonly string[]).includes(sttChannelId)) {
        return Boolean(channels[sttChannelId as VoiceChannelId]?.supportsStreamingStt)
      }
      return canCustomChannelStreamStt(sttChannelId, config)
    }
    if (sttExecution === 'google') {
      return Boolean(channels['google-vertex']?.supportsStreamingStt || channels.google?.supportsStreamingStt)
    }
    if (sttExecution === 'openai') {
      return Boolean(channels.openai?.supportsStreamingStt)
    }
    return Boolean(
      channels['google-vertex']?.supportsStreamingStt
      || channels.google?.supportsStreamingStt
      || channels.openai?.supportsStreamingStt,
    )
  })()

  const ttsChannelId = normalizeOptionalModalityChannelId(config.voiceSettings?.textToSpeech?.channelId)
  const openaiTtsModel = normalizeModalityModelId(config.voiceSettings?.textToSpeech?.openaiModel, DEFAULT_OPENAI_TTS_MODEL)
  const legacyOpenAiSpeech = (!ttsChannelId || ttsChannelId === 'openai') && channels.openai.protocol === 'openai_official'
    && openAiSpeechProfile(openaiTtsModel)?.legacy
  const liveChannelId = normalizeOptionalModalityChannelId(config.voiceSettings?.live?.channelId)
  const admissions = new Map<string, ReturnType<typeof providerAdmission>>()
  const admissionFor = (id: VoiceChannelId) => {
    const provider = config.providers[id]
    if (!provider || provider.protocolAdapterId || provider.authType === 'oauth') return
    const admission = admissions.get(id) ?? providerAdmission(id, provider)
    admissions.set(id, admission)
    return admission
  }
  const automatic = (id: VoiceChannelId, kind: 'stt' | 'stt-stream' | 'tts' | 'live') => {
    const channel = channels[id]
    const supported = kind === 'live' ? channel.supportsLiveVoice
      : kind === 'tts' ? channel.supportsTextToSpeech : channel.supportsSpeechToText
    if (!supported || (kind === 'stt-stream' && !channel.supportsStreamingStt)) return false
    if (id === 'google-vertex' && (kind === 'stt' || kind === 'stt-stream') && !supportsVertexTranscribe1(channel.baseUrl)) return false
    const modelKind = kind === 'stt-stream' && id === 'openai' ? 'stt' : kind
    const admission = admissionFor(id)
    if (!admission) return false
    const preset = automaticModalityModels.get(id)?.find(([purpose]) => purpose === modelKind)?.[1]
    if (!preset) return false
    const model = admission.resolve(modelKind, preset)
    if (isRealtimeChannel(id) && !supportsRealtimeEndpoint(id, model, channel.baseUrl)) return false
    return admission.decide(model, modelKind).automatic
      && (kind !== 'live' || id !== 'openai' || admission.openAiCall(model).ready)
  }
  const automaticByChannel = Object.fromEntries(VOICE_CHANNEL_IDS.map(id => [id, {
    stt: automatic(id, 'stt') || sttStreaming && automatic(id, 'stt-stream'), live: automatic(id, 'live'),
  }]))
  automaticByChannel.volcengine = { stt: false, live: automaticByChannel.doubao_voice?.live === true }
  const liveCallModels: NonNullable<VoiceSettingsSnapshotDto['liveCallModels']>[number][] = []
  for (const channelId of VOICE_CHANNEL_IDS) {
    if (channelId !== 'google-vertex' && !isLiveVoiceProviderId(channelId)) continue
    const channel = channels[channelId]
    if (!channel?.supportsLiveVoice || channel.baseUrlUnavailable) continue
    const preset = automaticModalityModels.get(channelId)?.find(([purpose]) => purpose === 'live')?.[1]
    if (!preset) continue
    const admission = admissionFor(channelId)
    if (!admission) continue
    const openai = channelId === 'openai'
    const google = channelId === 'google' || channelId === 'google-vertex'
    const automaticVoice = admission.resolve('live', preset)
    const fixedVoice = isRealtimeChannel(channelId) ? realtimePreset(channelId, live)
      : openai ? admission.fixedOpenAiCall(live?.openaiModel, live?.videoModel)
      : google ? live?.googleModel?.trim() || DEFAULT_GOOGLE_LIVE_MODEL : preset
    const defaultVideo = openai && !live?.videoModel ? admission.resolve('live', DEFAULT_OPENAI_VIDEO_LIVE_MODEL) : undefined
    const video = live?.videoModel?.trim() || defaultVideo
    // Extra enabled IDs are only used to validate an explicit session override.
    const provider = config.providers[channelId]
    const candidates = new Set([fixedVoice, video, automaticVoice,
      ...(isRealtimeChannel(channelId) ? realtimeModels[channelId].map(profile => profile.id) : []),
      ...(provider?.modelAllowlist ?? []), ...(provider?.modelPolicy?.selection?.pinned ?? [])])
    for (const model of candidates) {
      if (typeof model !== 'string' || !model) continue
      if (!supportsLiveModelForChannel(channelId, model)) continue
      if (isRealtimeChannel(channelId) && !supportsRealtimeEndpoint(channelId, model, channel.baseUrl)) continue
      if ((openai || google) && (inferModalityModelFamily(model) !== (openai ? 'openai' : 'google')
        || !classifyModalityModelCapabilities({ id: model, providerHint: channelId }).includes('live'))) continue
      const policy = admission.decide(model, 'live')
      if (!policy.visible || (openai && !admission.openAiCall(model, config.voiceSettings?.speechToText?.openaiModel).ready)) continue
      const videoInput = supportsLiveVideoInput(channelId, model)
      const limits = liveVideoProfile(channelId, model)
      const settings = modelProfiles.find(p => p.channelId === channelId && p.model === model)
      liveCallModels.push({
        channelId, model, fixedVoice: model === fixedVoice, automaticVoice: model === automaticVoice && policy.automatic,
        video: videoInput && settings?.video !== false,
        capabilities: { source: 'protocol', video: videoInput, audio: true,
          ...(videoInput && { maxVideoFps: limits.maxFps, maxVideoLongEdge: limits.longEdge }) },
        ...(model === defaultVideo && policy.automatic && { defaultVideo: true }),
      })
    }
  }
  liveCallModels.push(...localCalls)
  const automaticStreaming = sttStreaming && VOICE_CHANNEL_IDS.some(id => automatic(id, 'stt-stream'))

  return {
    automaticByChannel,
    liveCallModels,
    automaticAvailability: { stt: Object.values(automaticByChannel).some(row => row.stt),
      tts: VOICE_CHANNEL_IDS.some(id => automatic(id, 'tts')), live: Object.values(automaticByChannel).some(row => row.live) },
    microphoneDeviceId: normalizeVoiceMicrophoneDeviceId(
      config.voiceSettings?.microphoneDeviceId,
      DEFAULT_VOICE_MICROPHONE_DEVICE_ID,
    ),
    cameraDeviceId: normalizeVoiceMicrophoneDeviceId(
      config.voiceSettings?.cameraDeviceId,
      DEFAULT_VOICE_CAMERA_DEVICE_ID,
    ),
    speechToText: {
      execution: sttExecution,
      ...(storedSttExec !== undefined ? { storedExecution: storedSttExec } : {}),
      preferenceRecognized: storedSttExec === undefined || normalizeSpeechToTextExecutionPreference(storedSttExec) !== undefined,
      ...(sttChannelId ? { channelId: sttChannelId } : {}),
      streaming: sttStreaming,
      effectiveStreaming: sttExecution === 'auto' && !sttChannelId ? automaticStreaming : sttStreaming && sttRouteSupportsStreaming,
      recognitionLanguage: resolveVoiceRecognitionLanguage(
        config.voiceSettings?.speechToText?.recognitionLanguage,
        DEFAULT_VOICE_RECOGNITION_LANGUAGE,
      ),
      dictationBufferEnabled: config.voiceSettings?.speechToText?.dictationBufferEnabled !== false,
      dictationPolicy: resolveDictationPolicy(config.voiceSettings?.speechToText?.dictationPolicy),
      vocabulary: normalizeVoiceVocabularyList(config.voiceSettings?.speechToText?.vocabulary),
      googleModel: normalizeModalityModelId(config.voiceSettings?.speechToText?.googleModel, DEFAULT_GOOGLE_STT_MODEL),
      openaiModel: normalizeModalityModelId(config.voiceSettings?.speechToText?.openaiModel, DEFAULT_OPENAI_STT_MODEL),
    },
    textToSpeech: {
      execution: resolveTextToSpeechExecutionPreference(storedTtsExec, 'auto'),
      ...(storedTtsExec !== undefined ? { storedExecution: storedTtsExec } : {}),
      preferenceRecognized: storedTtsExec === undefined || normalizeTextToSpeechExecutionPreference(storedTtsExec) !== undefined,
      ...(ttsChannelId ? { channelId: ttsChannelId } : {}),
      cacheMode: resolveTextToSpeechCacheMode(config.voiceSettings?.textToSpeech?.cacheMode, DEFAULT_TEXT_TO_SPEECH_CACHE_MODE),
      googleModel: normalizeModalityModelId(config.voiceSettings?.textToSpeech?.googleModel, DEFAULT_GOOGLE_TTS_MODEL),
      openaiModel: openaiTtsModel,
      ...(config.voiceSettings?.textToSpeech?.minimaxModel && { minimaxModel: config.voiceSettings.textToSpeech.minimaxModel }),
      ...(config.voiceSettings?.textToSpeech?.minimaxVoice && { minimaxVoice: config.voiceSettings.textToSpeech.minimaxVoice }),
      ...(config.voiceSettings?.textToSpeech?.mimoVoice && { mimoVoice: config.voiceSettings.textToSpeech.mimoVoice }),
      deepseekVoice: normalizeVoiceOptionId(config.voiceSettings?.textToSpeech?.deepseekVoice, DEFAULT_DEEPSEEK_TTS_VOICE),
      googleVoice: normalizeVoiceOptionId(config.voiceSettings?.textToSpeech?.googleVoice, DEFAULT_GOOGLE_TTS_VOICE),
      openaiVoice: normalizeVoiceOptionId(config.voiceSettings?.textToSpeech?.openaiVoice, legacyOpenAiSpeech ? 'alloy' : DEFAULT_OPENAI_TTS_VOICE),
    },
    live: {
      execution: resolveLiveVoiceExecutionPreference(storedLiveExec, 'auto'),
      ...(Object.keys(localRoutes).length && { localRoutes }),
      ...(modelProfiles.length && { modelProfiles }),
      ...(isMetaResponsesModel(config.voiceSettings?.live?.metaResponsesModel) && {
        metaResponsesModel: config.voiceSettings.live.metaResponsesModel,
        metaResponsesWebSearch: config.voiceSettings.live.metaResponsesWebSearch === true,
      }),
      ...(storedLiveExec !== undefined ? { storedExecution: storedLiveExec } : {}),
      preferenceRecognized: storedLiveExec === undefined || normalizeLiveVoiceExecutionPreference(storedLiveExec) !== undefined,
      ...(liveChannelId ? { channelId: liveChannelId } : {}),
      transcriptMode: resolveLiveVoiceTranscriptMode(
        config.voiceSettings?.live?.transcriptMode,
        DEFAULT_LIVE_VOICE_TRANSCRIPT_MODE,
      ),
      recordingScope: resolveLiveVoiceRecordingScope(
        config.voiceSettings?.live?.recordingScope,
        DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
      ),
      voiceAutoStartVideo: config.voiceSettings?.live?.voiceAutoStartVideo === true,
      recordVideo: config.voiceSettings?.live?.recordVideo === true,
      recordingMode: resolveLiveVoiceRecordingMode(
        config.voiceSettings?.live?.recordingMode,
        DEFAULT_LIVE_VOICE_RECORDING_MODE,
      ),
      ...(config.voiceSettings?.live?.videoModel ? { videoModel: config.voiceSettings.live.videoModel } : {}),
      videoSharePolicy: resolveLiveVideoSharePolicy(
        config.voiceSettings?.live?.videoSharePolicy,
        DEFAULT_LIVE_VIDEO_SHARE_POLICY,
      ),
      interactionReasoningMode: resolveLiveInteractionReasoningMode(
        config.voiceSettings?.live?.interactionReasoningMode,
        DEFAULT_LIVE_INTERACTION_REASONING_MODE,
      ),
      ...(config.voiceSettings?.live?.speechEagerness ? { speechEagerness: config.voiceSettings.live.speechEagerness } : {}),
      ...(config.voiceSettings?.live?.doubaoVoiceModel && { doubaoVoiceModel: config.voiceSettings.live.doubaoVoiceModel }),
      ...(config.voiceSettings?.live?.qwenModel && { qwenModel: config.voiceSettings.live.qwenModel }),
      googleModel: normalizeModalityModelId(config.voiceSettings?.live?.googleModel, DEFAULT_GOOGLE_LIVE_MODEL),
      openaiModel: normalizeModalityModelId(config.voiceSettings?.live?.openaiModel, DEFAULT_OPENAI_LIVE_MODEL),
      googleVoice: normalizeVoiceOptionId(
        config.voiceSettings?.live?.googleVoice ?? config.voiceSettings?.textToSpeech?.googleVoice,
        DEFAULT_GOOGLE_TTS_VOICE,
      ),
      openaiVoice: normalizeVoiceOptionId(
        config.voiceSettings?.live?.openaiVoice ?? config.voiceSettings?.textToSpeech?.openaiVoice,
        DEFAULT_OPENAI_TTS_VOICE,
      ),
    },
    channels,
  }
}

/** Generation-only read used while assembling a turn. Never inspect credentials or voice settings. */
export function generationSettingsSnapshot(config: Readonly<PersistedModalitySettings>):
Pick<ModalitySettingsSnapshotDto, 'imageGeneration' | 'videoGeneration' | 'model3dGeneration' | 'audioGeneration'> {
  const video = config.videoGenerationSettings
  const audio = config.audioGenerationSettings
  const scene = config.model3dGenerationSettings
  const storedImageExec = config.imageGenerationSettings?.execution
  const imageChannelId = normalizeOptionalModalityChannelId(config.imageGenerationSettings?.channelId)
  return {
    audioGeneration: {
      execution: normalizeAudioExecution(audio?.execution ?? audio?.channelId ?? 'auto') ?? 'off',
      ...(typeof audio?.channelId === 'string' && { channelId: audio.channelId }),
      ...(typeof audio?.model === 'string' && { model: audio.model }),
    },
    model3dGeneration: {
      execution: normalizeModel3dExecution(scene?.execution ?? scene?.channelId ?? 'auto') ?? 'off',
      ...(typeof scene?.channelId === 'string' && { channelId: scene.channelId }),
      ...(typeof scene?.model === 'string' && { model: scene.model }),
    },
    videoGeneration: { ...(video?.parameters !== undefined && { parameters: readGenerationParameters('video', video.parameters) }),
      execution: normalizeVideoGenerationExecutionPreference(video?.execution) ?? 'auto', ...(typeof video?.channelId === 'string' && { channelId: video.channelId }), ...(typeof video?.model === 'string' && { model: video.model }) },
    imageGeneration: {
      ...(config.imageGenerationSettings?.parameters !== undefined && { parameters: readGenerationParameters('image', config.imageGenerationSettings.parameters) }),
      execution: resolveImageGenerationExecutionPreference(storedImageExec, 'auto'),
      ...(storedImageExec !== undefined ? { storedExecution: storedImageExec } : {}),
      preferenceRecognized: storedImageExec === undefined || normalizeImageGenerationExecutionPreference(storedImageExec) !== undefined,
      ...(imageChannelId ? { channelId: imageChannelId } : {}),
      metaModel: normalizeModalityModelId(config.imageGenerationSettings?.metaModel, META_IMAGE),
      qwenModel: normalizeModalityModelId(config.imageGenerationSettings?.qwenModel, QWEN_IMAGE),
      openaiModel: normalizeModalityModelId(config.imageGenerationSettings?.openaiModel, DEFAULT_OPENAI_IMAGE_MODEL),
      googleModel: normalizeModalityModelId(config.imageGenerationSettings?.googleModel, DEFAULT_GOOGLE_IMAGE_MODEL),
    },
  }
}

export function toModalitySettingsSnapshotDto(
  config: ChannelConfig & Readonly<PersistedModalitySettings>,
): ModalitySettingsSnapshotDto {
  return {
    ...generationSettingsSnapshot(config),
    channels: Object.fromEntries(
      MODALITY_PROVIDER_IDS.map((providerId) => [providerId, toModalityChannelStatusDto(providerId, config)]),
    ) as Record<ModalityProviderId, ModalityChannelStatusDto>,
    voice: toVoiceSettingsSnapshotDto(config),
  }
}

function validateModalityModelUpdate(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') throw new TypeError(`${fieldName}_invalid`)
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 256 || /[\0\r\n]/u.test(trimmed)) {
    throw new TypeError(`${fieldName}_invalid`)
  }
  return trimmed
}

function validateModalityOptionUpdate(value: unknown, fieldName: string): string {
  if (typeof value !== 'string') throw new TypeError(`${fieldName}_invalid`)
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 128 || /[\0\r\n]/u.test(trimmed)) {
    throw new TypeError(`${fieldName}_invalid`)
  }
  return trimmed
}

function validateOptionalModalityChannelUpdate(value: unknown, fieldName: string): string | null {
  if (value === null || value === '') return null
  if (typeof value !== 'string') throw new TypeError(`${fieldName}_invalid`)
  const trimmed = value.trim()
  if (!trimmed) return null
  if (trimmed.length > 128 || /[\0\r\n]/u.test(trimmed)) {
    throw new TypeError(`${fieldName}_invalid`)
  }
  return trimmed
}

function settingsInput(raw: unknown, domain: string, keys?: readonly string[]): Record<string, unknown> {
  if (!isSettingsRecord(raw) || (keys && Object.keys(raw).some(key => !keys.includes(key)))) {
    throw new TypeError(domain + '_settings_invalid')
  }
  return raw
}

function applyRoute(
  target: { execution?: unknown; channelId?: string },
  input: Record<string, unknown>,
  normalizeExecution: (value: unknown) => string | undefined,
  domain: string,
  channel: string,
) {
  if (input.execution !== undefined) {
    const execution = normalizeExecution(input.execution)
    if (!execution) throw new TypeError(domain + '_execution_invalid')
    target.execution = execution
    if ((execution === 'auto' || execution === 'off') && input.channelId === undefined) delete target.channelId
  }
  if (input.channelId !== undefined) {
    const id = validateOptionalModalityChannelUpdate(input.channelId, channel + '_channel_id')
    if (id === null) delete target.channelId
    else target.channelId = id
  }
}

function applyVoiceModels(
  target: PersistedSpeechToTextSettings | PersistedTextToSpeechSettings | PersistedLiveVoiceSettings,
  input: Record<string, unknown>,
  channel: 'stt' | 'tts' | 'live',
) {
  if (input.googleModel !== undefined) target.googleModel = validateModalityModelUpdate(input.googleModel, 'google_' + channel + '_model')
  if (input.openaiModel !== undefined) target.openaiModel = validateModalityModelUpdate(input.openaiModel, 'openai_' + channel + '_model')
}

function applyVoices(
  target: PersistedTextToSpeechSettings | PersistedLiveVoiceSettings,
  input: Record<string, unknown>,
  channel: 'tts' | 'live',
) {
  if (input.googleVoice !== undefined) target.googleVoice = validateModalityOptionUpdate(input.googleVoice, 'google_' + channel + '_voice')
  if (input.openaiVoice !== undefined) target.openaiVoice = validateModalityOptionUpdate(input.openaiVoice, 'openai_' + channel + '_voice')
}

const dictationFields = ['recognitionLanguage', 'dictationBufferEnabled', 'vocabulary'] as const

// Both the general settings editor and the modality editor use the same validation.
export function applyVoicePreference(voice: PersistedVoiceSettings, field: string, value: unknown): void {
  if (field === 'microphoneDeviceId' || field === 'cameraDeviceId') {
    if (typeof value !== 'string' || /[\0\r\n]/u.test(value) || value.trim().length > 256) {
      throw new TypeError(field === 'cameraDeviceId' ? 'voice_camera_device_invalid' : 'voice_microphone_device_invalid')
    }
    const defaultId = field === 'cameraDeviceId' ? DEFAULT_VOICE_CAMERA_DEVICE_ID : DEFAULT_VOICE_MICROPHONE_DEVICE_ID
    const device = normalizeVoiceMicrophoneDeviceId(value, defaultId)
    if (device === defaultId) delete voice[field]
    else voice[field] = device
    return
  }
  const stt = { ...voice.speechToText }
  if (field === 'recognitionLanguage') {
    const lang = normalizeVoiceRecognitionLanguage(value)
    if (!lang) throw new TypeError('stt_recognition_language_invalid')
    stt.recognitionLanguage = lang
  } else if (field === 'dictationBufferEnabled') {
    if (typeof value !== 'boolean') throw new TypeError('stt_dictation_buffer_invalid')
    stt.dictationBufferEnabled = value
  } else if (field === 'vocabulary') {
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) throw new TypeError('stt_vocabulary_invalid')
    stt.vocabulary = normalizeVoiceVocabularyList(value)
  } else return
  voice.speechToText = stt
}

function updateVoiceSettings(
  raw: unknown, current: PersistedVoiceSettings | undefined, stored: unknown,
): PersistedVoiceSettings {
  const input = settingsInput(raw, 'voice', ['microphoneDeviceId', 'cameraDeviceId', 'speechToText', 'textToSpeech', 'live'])
  const voice: PersistedVoiceSettings = { ...(isSettingsRecord(stored) ? stored : current) }
  if (input.microphoneDeviceId === null || input.microphoneDeviceId === '') delete voice.microphoneDeviceId
  else if (input.microphoneDeviceId !== undefined) applyVoicePreference(voice, 'microphoneDeviceId', input.microphoneDeviceId)
  if (input.cameraDeviceId === null || input.cameraDeviceId === '') delete voice.cameraDeviceId
  else if (input.cameraDeviceId !== undefined) applyVoicePreference(voice, 'cameraDeviceId', input.cameraDeviceId)

  if (input.speechToText !== undefined) {
    const stt = settingsInput(input.speechToText, 'speech_to_text', [
      'execution', 'channelId', 'streaming', ...dictationFields, 'dictationPolicy', 'previousDictationPolicy', 'googleModel', 'openaiModel',
    ])
    const next: PersistedSpeechToTextSettings = { ...(isSettingsRecord(voice.speechToText) ? voice.speechToText : current?.speechToText) }
    applyRoute(next, stt, normalizeSpeechToTextExecutionPreference, 'speech_to_text', 'stt')
    if (stt.dictationPolicy !== undefined) {
      const previous = parseDictationPolicy(next.dictationPolicy ?? {})
      if (JSON.stringify(previous) !== JSON.stringify(parseDictationPolicy(stt.previousDictationPolicy ?? {}))) {
        throw new Error('听写设置已在别处更改，请重新打开语音设置。')
      }
      const policy = parseDictationPolicy(stt.dictationPolicy)
      if (!policy.collectCorrections && policy.terms.some(term => term.source === 'correction'
        && !previous.terms.some(old => old.source === 'correction' && old.from === term.from && old.to === term.to
          && old.workspaceId === term.workspaceId && old.workspacePath === term.workspacePath))) {
        throw new Error('请先允许记录明确纠正。')
      }
      const merged = { ...next.dictationPolicy, ...policy }
      if (policy.inputBudget === undefined) delete merged.inputBudget
      if (policy.outputBudget === undefined) delete merged.outputBudget
      next.dictationPolicy = merged
    }
    if (stt.streaming !== undefined) {
      if (typeof stt.streaming !== 'boolean') throw new TypeError('stt_streaming_invalid')
      next.streaming = stt.streaming
    }
    voice.speechToText = next
    for (const key of dictationFields) {
      if (stt[key] !== undefined) applyVoicePreference(voice, key, stt[key])
    }
    applyVoiceModels(voice.speechToText, stt, 'stt')
  }
  if (input.textToSpeech !== undefined) {
    const tts = settingsInput(input.textToSpeech, 'text_to_speech', [
      'execution', 'channelId', 'cacheMode', 'googleModel', 'openaiModel', 'minimaxModel', 'minimaxVoice', 'mimoVoice', 'deepseekVoice', 'googleVoice', 'openaiVoice',
    ])
    const next: PersistedTextToSpeechSettings = { ...(isSettingsRecord(voice.textToSpeech) ? voice.textToSpeech : current?.textToSpeech) }
    applyRoute(next, tts, normalizeTextToSpeechExecutionPreference, 'text_to_speech', 'tts')
    if (tts.cacheMode !== undefined) {
      const cacheMode = normalizeTextToSpeechCacheMode(tts.cacheMode)
      if (!cacheMode) throw new TypeError('tts_cache_mode_invalid')
      next.cacheMode = cacheMode
    }
    applyVoiceModels(next, tts, 'tts')
    if (tts.minimaxModel !== undefined) {
      if (typeof tts.minimaxModel !== 'string' || !speechServices.minimax.some(row => row.id === tts.minimaxModel)) throw new TypeError('invalid_minimax_tts_model')
      next.minimaxModel = tts.minimaxModel
    }
    if (tts.minimaxVoice !== undefined) next.minimaxVoice = validateModalityOptionUpdate(tts.minimaxVoice, 'minimax_tts_voice')
    if (tts.mimoVoice !== undefined) next.mimoVoice = validateModalityOptionUpdate(tts.mimoVoice, 'mimo_tts_voice')
    if (tts.deepseekVoice !== undefined) next.deepseekVoice = validateModalityOptionUpdate(tts.deepseekVoice, 'deepseek_tts_voice')
    applyVoices(next, tts, 'tts')
    voice.textToSpeech = next
  }
  if (input.live !== undefined) {
    const live = settingsInput(input.live, 'live_voice', [
      'execution', 'channelId', 'transcriptMode', 'recordingScope', 'recordingMode', 'recordVideo', 'voiceAutoStartVideo', 'videoModel', 'videoSharePolicy', 'interactionReasoningMode', 'speechEagerness',
      'metaResponsesModel', 'metaResponsesWebSearch', 'qwenModel', 'doubaoVoiceModel', 'localRoutes', 'modelProfile',
      'googleModel', 'openaiModel', 'googleVoice', 'openaiVoice',
    ])
    const next: PersistedLiveVoiceSettings = { ...(isSettingsRecord(voice.live) ? voice.live : current?.live) }
    applyRoute(next, live, normalizeLiveVoiceExecutionPreference, 'live_voice', 'live')
    if (live.modelProfile !== undefined) updateLiveProfile(next, live.modelProfile)
    if (live.localRoutes !== undefined) {
      const routes = settingsInput(live.localRoutes, 'local_live')
      const stored = isSettingsRecord(next.localRoutes) ? next.localRoutes : {}
      const merged = { ...stored }
      for (const [id, raw] of Object.entries(routes)) {
        const autoVideo = isSettingsRecord(raw) && raw.video === 'auto'
        const route = readLocalLiveRoute(autoVideo ? { ...raw, video: undefined } : raw)
        if (!isLocalLiveChannelId(id) || !route) throw new TypeError('local_live_route_invalid')
        syncLiveRoute(next, id, route, autoVideo)
        const previous = isSettingsRecord(stored[id]) ? { ...stored[id] } : undefined
        if (previous && previous.model !== route.model) {
          delete previous.protocol
          delete previous.video
          delete previous.toolMode
          delete previous.mapReferenceWav
          delete previous.personaVoice
          delete previous.personaPrompt
        }
        if (autoVideo && previous) delete previous.video
        merged[id] = { ...previous, ...route }
      }
      next.localRoutes = merged
    }
    if (live.doubaoVoiceModel !== undefined) {
      if (typeof live.doubaoVoiceModel !== 'string' || !realtimeModel('doubao_voice', live.doubaoVoiceModel)) throw new TypeError('invalid_doubao_live_model')
      next.doubaoVoiceModel = live.doubaoVoiceModel
    }
    if (live.qwenModel !== undefined) {
      if (typeof live.qwenModel !== 'string' || !realtimeModel('qwen', live.qwenModel)) throw new TypeError('invalid_qwen_live_model')
      next.qwenModel = live.qwenModel
    }
    if (live.transcriptMode !== undefined) {
      next.transcriptMode = normalizeLiveVoiceTranscriptMode(live.transcriptMode)
      if (!next.transcriptMode) throw new TypeError('live_voice_transcript_mode_invalid')
    }
    if (live.recordingScope !== undefined) {
      next.recordingScope = normalizeLiveVoiceRecordingScope(live.recordingScope)
      if (!next.recordingScope) throw new TypeError('live_voice_recording_scope_invalid')
    }
    if (live.voiceAutoStartVideo !== undefined) {
      if (typeof live.voiceAutoStartVideo !== 'boolean') throw new TypeError('voice_auto_start_video_invalid')
      next.voiceAutoStartVideo = live.voiceAutoStartVideo
    }
    if (live.recordVideo !== undefined) {
      if (typeof live.recordVideo !== 'boolean') throw new TypeError('live_video_recording_invalid')
      next.recordVideo = live.recordVideo
    }
    if (live.recordingMode !== undefined) {
      next.recordingMode = normalizeLiveVoiceRecordingMode(live.recordingMode)
      if (!next.recordingMode) throw new TypeError('live_voice_recording_mode_invalid')
    }
    if (live.metaResponsesModel === null) {
      delete next.metaResponsesModel
      delete next.metaResponsesWebSearch
    } else if (live.metaResponsesModel !== undefined) {
      if (!isMetaResponsesModel(live.metaResponsesModel)) throw new TypeError('invalid_meta_responses_model')
      next.metaResponsesModel = live.metaResponsesModel
    }
    if (live.metaResponsesWebSearch !== undefined) {
      if (typeof live.metaResponsesWebSearch !== 'boolean' || !isMetaResponsesModel(next.metaResponsesModel)) {
        throw new TypeError('invalid_meta_responses_web_search')
      }
      next.metaResponsesWebSearch = live.metaResponsesWebSearch
    }
    if (live.videoModel === null) delete next.videoModel
    else if (live.videoModel !== undefined) {
      const id = live.videoModel
      if (typeof id !== 'string' || !(supportsLiveVideoInput('openai', id) || supportsLiveVideoInput('google', id))) throw new TypeError('invalid_live_video_model')
      next.videoModel = id.trim()
    }
    if (live.videoSharePolicy !== undefined) {
      const policy = normalizeLiveVideoSharePolicy(live.videoSharePolicy)
      if (!policy) throw new TypeError('live_video_share_policy_invalid')
      next.videoSharePolicy = policy
    }
    if (live.interactionReasoningMode !== undefined) {
      const mode = normalizeLiveInteractionReasoningMode(live.interactionReasoningMode)
      if (!mode) throw new TypeError('live_interaction_reasoning_mode_invalid')
      next.interactionReasoningMode = mode
    }
    if (live.speechEagerness === null) {
      delete next.speechEagerness
    } else if (live.speechEagerness !== undefined) {
      const value = live.speechEagerness
      if (value !== 'low' && value !== 'medium' && value !== 'high') throw new TypeError('invalid_speech_eagerness')
      next.speechEagerness = value
    }
    applyVoiceModels(next, live, 'live')
    applyVoices(next, live, 'live')
    voice.live = next
  }
  return voice
}

export function prepareModalitySettingsUpdate(
  updates: Readonly<Record<string, unknown>>,
  current: Readonly<PersistedModalitySettings>,
  stored: Readonly<Record<string, unknown>>,
): PersistedModalitySettings {
  const patch: PersistedModalitySettings = {}
  if (updates.audioGeneration !== undefined) {
    const input = settingsInput(updates.audioGeneration, 'audio_generation', ['execution', 'channelId', 'model'])
    const execution = normalizeAudioExecution(input.execution ?? input.channelId)
    if (!execution) throw new TypeError('audio_generation_execution_invalid')
    if (execution === 'auto' || execution === 'off') {
      if (input.channelId != null || input.model !== undefined) throw new TypeError('audio_generation_conflict')
      patch.audioGenerationSettings = { execution }
    } else {
      if (input.channelId !== undefined && input.channelId !== execution) throw new TypeError('audio_generation_conflict')
      const choice = parseGenerationChoice('audio', { channelId: execution, model: input.model })
      if (typeof choice !== 'string') patch.audioGenerationSettings = { execution, ...choice }
    }
  }
  if (updates.model3dGeneration !== undefined) {
    const input = settingsInput(updates.model3dGeneration, 'model3d_generation', ['execution', 'channelId', 'model'])
    const prior = current.model3dGenerationSettings
    const next = { ...prior }
    const execution = normalizeModel3dExecution(input.execution !== undefined ? input.execution
      : input.channelId === null ? 'auto' : input.channelId ?? prior?.execution ?? prior?.channelId ?? 'auto')
    if (!execution) throw new TypeError('model3d_generation_execution_invalid')
    next.execution = execution
    if (execution === 'off' || execution === 'auto') {
      if (input.channelId != null || input.model !== undefined) throw new TypeError('model3d_generation_conflict')
      delete next.channelId
      delete next.model
    } else {
      if (input.channelId !== undefined && input.channelId !== execution) throw new TypeError('model3d_generation_conflict')
      next.channelId = execution
      const model = input.model !== undefined ? input.model : prior?.channelId === execution ? prior.model : undefined
      if (model === undefined) delete next.model
      else next.model = validateModalityModelUpdate(model, 'model3d_model')
      if (execution === 'tencent_hunyuan' && !HUNYUAN_3D_MODELS.some(item => item.id === next.model)) {
        throw new TypeError('model3d_model_invalid')
      }
    }
    patch.model3dGenerationSettings = next
  }
  if (updates.videoGeneration !== undefined) {
    const input = settingsInput(updates.videoGeneration, 'video_generation')
    const next = { ...current.videoGenerationSettings }
    if (input.parameters !== undefined) next.parameters = readGenerationParameters('video', input.parameters, true)
    applyRoute(next, input, normalizeVideoGenerationExecutionPreference, 'video_generation', 'video')
    if ((next.execution === 'auto' && !next.channelId) || next.execution === 'off'
      || (input.channelId !== undefined && next.channelId !== current.videoGenerationSettings?.channelId)) delete next.model
    if (input.model !== undefined) next.model = validateModalityModelUpdate(input.model, 'video_model')
    patch.videoGenerationSettings = next
  }
  if (updates.imageGeneration !== undefined) {
    const input = settingsInput(updates.imageGeneration, 'image_generation', ['execution', 'channelId', 'openaiModel', 'googleModel', 'metaModel', 'qwenModel', 'parameters'])
    const existing = stored.imageGenerationSettings
    const next: PersistedImageGenerationSettings = { ...(isSettingsRecord(existing) ? existing : current.imageGenerationSettings) }
    if (input.parameters !== undefined) next.parameters = readGenerationParameters('image', input.parameters, true)
    applyRoute(next, input, normalizeImageGenerationExecutionPreference, 'image_generation', 'image')
    if (input.openaiModel !== undefined) {
      const model = validateModalityModelUpdate(input.openaiModel, 'openai_image_model')
      if (isRetiredOpenAIImageModel(model)) throw new TypeError('openai_image_model_retired')
      next.openaiModel = model
    }
    if (input.metaModel !== undefined) next.metaModel = validateModalityModelUpdate(input.metaModel, 'meta_image_model')
    if (input.qwenModel !== undefined) next.qwenModel = validateModalityModelUpdate(input.qwenModel, 'qwen_image_model')
    if (input.googleModel !== undefined) next.googleModel = validateModalityModelUpdate(input.googleModel, 'google_image_model')
    patch.imageGenerationSettings = next
  }
  if (updates.voice !== undefined) {
    patch.voiceSettings = updateVoiceSettings(updates.voice, current.voiceSettings, stored.voiceSettings)
  }
  return patch
}
