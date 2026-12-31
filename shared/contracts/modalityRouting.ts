// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel, speechServices, type SpeechChannel } from '../providers/capabilities/speech'
import { isRealtimeChannel, realtimeChannelForModel, realtimeModel, type RealtimeChannel } from '../providers/capabilities/realtimeVoice'
import { isOfficialMetaEndpoint, META_LIVE, META_MEDIA, META_VIDEO } from '../providers/capabilities/meta'
import { META_DEFAULT_BASE_URL } from '../providers/providerDefaults'
import { resolveOfficialQwenHostname } from '../providers/openaiProtocol'
import { isLoopbackProviderEndpoint } from '../providers/providerSourceKind'
import { tryReadGoogleVertexEndpoint } from '../providers/capabilities/google-vertex'
import {
  GOOGLE_GENERATE_CONTENT_DEFAULT_BASE_URL,
  isOfficialGoogleGenerateContentBaseUrl,
  isUnreadableProviderRouteEndpoint,
  OPENAI_COMPATIBLE_DEFAULT_BASE_URL,
  resolveOfficialOpenAIEndpoint,
} from '../providers/providerDefaults'
import { localLiveProfile, type LocalLiveRoute } from './localLiveVoice'
import { isLocalLiveChannelId, isCustomModalityChannelId, type CustomModalityChannelId } from './voiceRouting'
import { parseRuntimeUrl } from '../runtime/runtimeUrl'
import type {
  VoiceSettingsSnapshotDto,
  VoiceSettingsUpdatePayload,
} from './voiceRouting'

export {
  CURATED_DEEPSEEK_STT_MODELS,
  CURATED_DEEPSEEK_TTS_MODELS,
  CURATED_GOOGLE_LIVE_MODELS,
  CURATED_GOOGLE_STT_MODELS,
  CURATED_GOOGLE_TTS_MODELS,
  CURATED_OPENAI_LIVE_MODELS,
  CURATED_OPENAI_STT_MODELS,
  CURATED_OPENAI_TTS_MODELS,
  DEEPSEEK_TTS_VOICES,
  DEFAULT_DEEPSEEK_STT_MODEL,
  DEFAULT_DEEPSEEK_TTS_MODEL,
  DEFAULT_DEEPSEEK_TTS_VOICE,
  DEFAULT_GOOGLE_LIVE_MODEL,
  DEFAULT_GOOGLE_STT_MODEL,
  DEFAULT_GOOGLE_TTS_MODEL,
  DEFAULT_GOOGLE_TTS_VOICE,
  DEFAULT_LIVE_INTERACTION_REASONING_MODE,
  DEFAULT_VOICE_AUTO_START_VIDEO,
  DEFAULT_LIVE_VIDEO_RECORDING_ENABLED,
  DEFAULT_LIVE_VIDEO_SHARE_POLICY,
  DEFAULT_LIVE_VOICE_RECORDING_MODE,
  DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
  DEFAULT_LIVE_VOICE_TRANSCRIPT_MODE,
  DEFAULT_OPENAI_LIVE_MODEL,
  DEFAULT_OPENAI_VIDEO_LIVE_MODEL,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  DEFAULT_TEXT_TO_SPEECH_CACHE_MODE,
  DEFAULT_VOICE_CAMERA_DEVICE_ID,
  DEFAULT_VOICE_MICROPHONE_DEVICE_ID,
  DEFAULT_VOICE_RECOGNITION_LANGUAGE,
  GOOGLE_TTS_VOICES,
  LIVE_INTERACTION_REASONING_MODES,
  LIVE_VIDEO_SHARE_POLICIES,
  LIVE_VOICE_CALL_TURN_METADATA_KEY,
  LIVE_VOICE_EXECUTION_PREFERENCES,
  LIVE_VOICE_PROVIDER_IDS,
  LIVE_VOICE_RECORDING_MODES,
  LIVE_VOICE_RECORDING_SCOPES,
  LIVE_VOICE_TRANSCRIPT_MODES,
  MAX_RECENT_DICTATION_RECORDINGS,
  OPENAI_TTS_VOICES,
  SPEECH_TO_TEXT_EXECUTION_PREFERENCES,
  TEXT_TO_SPEECH_CACHE_MODES,
  TEXT_TO_SPEECH_EXECUTION_PREFERENCES,
  TRANSCRIBE_MEDIA_MODEL_DESCRIPTION,
  TRANSCRIBE_MEDIA_TOOL_NAME,
  VOICE_CHANNEL_IDS,
  VOICE_IPC_CHANNELS,
  VOICE_PROVIDER_IDS,
  VOICE_RECOGNITION_LANGUAGES,
  classifyVoiceChannelEndpoint,
  doesVoiceChannelSupportStreamingStt,
  formatVoiceVocabularyHint,
  isLiveVoiceProviderId,
  isVoiceProviderId,
  normalizeLiveInteractionReasoningMode,
  normalizeLiveVideoSharePolicy,
  normalizeLiveVoiceExecutionPreference,
  normalizeLiveVoiceRecordingMode,
  normalizeLiveVoiceRecordingScope,
  normalizeLiveVoiceTranscriptMode,
  normalizeSpeechToTextExecutionPreference,
  normalizeTextToSpeechCacheMode,
  normalizeTextToSpeechExecutionPreference,
  normalizeVoiceMicrophoneDeviceId,
  normalizeVoiceOptionId,
  normalizeVoiceRecognitionLanguage,
  normalizeVoiceVocabularyList,
  readLiveVoiceCallTurnMetadata,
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
  toIso6391VoiceLanguageCode,
  type ClassifiedVoiceEndpoint,
  type CuratedVoiceModelOption,
  type CuratedVoicePersonaOption,
  type DictationRecordingDeleteRequestDto,
  type DictationRecordingDeleteResultDto,
  type DictationRecordingItemDto,
  type DictationRecordingListResultDto,
  type DictationRecordingLoadRequestDto,
  type DictationRecordingLoadResultDto,
  type DictationRecordingRetranscribeRequestDto,
  type DictationRecordingRetranscribeResultDto,
  type DictationRecordingSaveRequestDto,
  type DictationRecordingSaveResultDto,
  type DictationRecordingStatus,
  type LiveDelegationEffortHint,
  type LiveInteractionReasoningMode,
  type LiveVideoSharePolicy,
  type LiveVoiceAudioChunkDto,
  type LiveVoiceCallTurnMetadata,
  type LiveVoiceControlDto,
  type LiveVoiceDelegatedTaskStatus,
  type LiveVoiceEventDto,
  type LiveVoiceExecutionPreference,
  type LiveVoiceProviderId,
  type LiveVideoSegmentSaveRequest,
  type LiveVideoSegmentPreview,
  type LiveVoiceRecordingDeleteRequestDto,
  type LiveVoiceRecordingLoadRequestDto,
  type LiveVoiceRecordingLoadResultDto,
  type LiveVoiceRecordingMode,
  type LiveVoiceRecordingSaveRequestDto,
  type LiveVoiceRecordingSaveResultDto,
  type LiveVoiceRecordingScope,
  type LiveVoiceRecordingSpanDto,
  type LiveVoiceSessionAgentRouteHint,
  type LiveVoiceSettingsDto,
  type LiveVoiceStartRequestDto,
  type LiveVoiceStartResultDto,
  type LiveVoiceStatus,
  type LiveVoiceTranscriptMode,
  type SpeechToTextExecutionPreference,
  type SpeechToTextSettingsDto,
  type TextToSpeechCacheMode,
  type TextToSpeechExecutionPreference,
  type TextToSpeechSettingsDto,
  type VoiceChannelId,
  type VoiceChannelStatusDto,
  type VoiceEndpointProtocol,
  type VoiceMediaAccessState,
  type VoiceMediaPermissionKind,
  type VoiceMediaPermissionsRequestDto,
  type VoiceMediaPermissionsStatusDto,
  type VoiceProviderId,
  type VoiceRecognitionLanguage,
  type VoiceSettingsSnapshotDto,
  type VoiceSettingsUpdatePayload,
  type VoiceSynthesizeRequestDto,
  type VoiceSynthesizeResultDto,
  type VoiceTranscribeRequestDto,
  type VoiceTranscribeResultDto,
} from './voiceRouting'

export const GENERATE_IMAGE_TOOL_NAME = 'generate_image' as const

export const GENERATE_IMAGE_MODEL_DESCRIPTION = 'Generate or edit images with the configured model. Omit outputPath for conversational images. Use skills_read for hbs-image-generation when planning complex, multi-image or iterative edits, transparent assets, animated GIF or vector SVG. Pass chat uploads via hongbaoshu://attachment/<id> in sourceImages. Inspect unseen workspace references with view_image first.'

export const MODALITY_SETTINGS_CHANNELS = Object.freeze({
  preview: 'config:modality-settings:preview-automatic',
  get: 'config:modality-settings:get',
  set: 'config:modality-settings:set',
  discover: 'config:modality-settings:discover',
} as const)

export const QWEN_IMAGE = 'qwen-image-3.5'
export const MODALITY_PROVIDER_IDS = ['openai', 'google', 'meta_muse', 'qwen'] as const
export type ModalityProviderId = (typeof MODALITY_PROVIDER_IDS)[number]

export const IMAGE_GENERATION_EXECUTION_PREFERENCES = ['auto', 'openai', 'google', 'meta_muse', 'qwen', 'off'] as const
export type ImageGenerationExecutionPreference = (typeof IMAGE_GENERATION_EXECUTION_PREFERENCES)[number] | CustomModalityChannelId | `local-${string}`

function isGenerationChannelId(value: unknown): value is CustomModalityChannelId | `local-${string}` {
  return isCustomModalityChannelId(value) || typeof value === 'string' && /^local-[^\s:]+$/u.test(value)
}

export const GENERATIVE_UI_POLICIES = ['auto', 'on_demand', 'off'] as const
export type GenerativeUiPolicy = (typeof GENERATIVE_UI_POLICIES)[number]

export function normalizeGenerativeUiPolicy(value: unknown): GenerativeUiPolicy | undefined {
  return typeof value === 'string' && (GENERATIVE_UI_POLICIES as readonly string[]).includes(value)
    ? (value as GenerativeUiPolicy)
    : undefined
}

export const DEFAULT_OPENAI_IMAGE_MODEL = 'gpt-image-2.6-flare' as const
export const OPENAI_HIGH_FIDELITY_IMAGE_MODEL = 'gpt-image-2.6-sunburst' as const
export const DEFAULT_GOOGLE_IMAGE_MODEL = 'gemini-nano-banana-3' as const

export const RETIRED_OPENAI_IMAGE_MODELS = ['gpt-image-1'] as const
const RETIRED_GOOGLE_IMAGE_MODELS = [
  'gemini-3.1-flash-image-preview',
  'gemini-3-pro-image-preview',
  'gemini-2.5-flash-image-preview',
  'gemini-2.0-flash-preview-image-generation',
] as const
const RETIRED_GOOGLE_LIVE_MODELS = [
  'gemini-live-2.5-flash-preview',
  'gemini-2.0-flash-live-001',
] as const

export interface CuratedOpenAIImageModel {
  readonly id: string
  readonly label: string
  readonly note: string
  readonly omitsInputFidelity: boolean
  readonly supportsMarkup: boolean
  readonly supportsExtendedOutputFormats: boolean
}

export interface CuratedGoogleImageModel {
  readonly id: string
  readonly label: string
  readonly note: string
  readonly supportsHalfK: boolean
  readonly supportsThinkingLevel: boolean
}

export const OPENAI_IMAGE_MODELS: readonly CuratedOpenAIImageModel[] = Object.freeze([
  {
    id: DEFAULT_OPENAI_IMAGE_MODEL,
    label: 'GPT Image 2.6 Flare',
    note: '提速约 50% 的日常快速生图与编辑（自动默认）',
    omitsInputFidelity: true,
    supportsMarkup: true,
    supportsExtendedOutputFormats: true,
  },
  {
    id: OPENAI_HIGH_FIDELITY_IMAGE_MODEL,
    label: 'GPT Image 2.6 Sunburst',
    note: '高细节生成、复杂画内排版与精准多轮编辑旗舰',
    omitsInputFidelity: true,
    supportsMarkup: true,
    supportsExtendedOutputFormats: true,
  },
  {
    id: 'gpt-image-2.5-sunburst',
    label: 'GPT Image 2.5 Sunburst',
    note: '高保真生成与参考图编辑',
    omitsInputFidelity: false,
    supportsMarkup: false,
    supportsExtendedOutputFormats: false,
  },
  {
    id: 'gpt-image-2.5-flare',
    label: 'GPT Image 2.5 Flare',
    note: '高速生成与参考图编辑',
    omitsInputFidelity: false,
    supportsMarkup: false,
    supportsExtendedOutputFormats: false,
  },
  {
    id: 'gpt-image-2',
    label: 'GPT Image 2',
    note: '通用图像生成与编辑',
    omitsInputFidelity: false,
    supportsMarkup: false,
    supportsExtendedOutputFormats: false,
  },
  {
    id: 'gpt-image-1.5',
    label: 'GPT Image 1.5',
    note: '经典高质量图像生成',
    omitsInputFidelity: false,
    supportsMarkup: false,
    supportsExtendedOutputFormats: false,
  },
  {
    id: 'gpt-image-1-mini',
    label: 'GPT Image 1 Mini',
    note: '轻量低成本生图',
    omitsInputFidelity: false,
    supportsMarkup: false,
    supportsExtendedOutputFormats: false,
  },
  {
    id: 'chatgpt-image-latest',
    label: 'ChatGPT Image Latest',
    note: '滚动更新图像别名',
    omitsInputFidelity: false,
    supportsMarkup: false,
    supportsExtendedOutputFormats: false,
  },
])

export const GOOGLE_IMAGE_MODELS: readonly CuratedGoogleImageModel[] = Object.freeze([
  {
    id: DEFAULT_GOOGLE_IMAGE_MODEL,
    label: 'Gemini Nano Banana 3',
    note: '新一代旗舰原生生图与多图编辑（最高 8K、透明底、思考深度）',
    supportsHalfK: false,
    supportsThinkingLevel: true,
  },
  {
    id: 'gemini-nano-banana-2.1',
    label: 'Gemini Nano Banana 2.1',
    note: '上一代高性价比原生生图与多图编辑（1K / 2K / 4K）',
    supportsHalfK: false,
    supportsThinkingLevel: true,
  },
  {
    id: 'gemini-3-pro-image',
    label: 'Nano Banana Pro (Gemini 3 Pro Image)',
    note: '专业排版与高精细度渲染（1K / 2K / 4K）',
    supportsHalfK: false,
    supportsThinkingLevel: false,
  },
  {
    id: 'gemini-3.1-flash-lite-image',
    label: 'Nano Banana 2 Lite',
    note: '轻量高速批量生图',
    supportsHalfK: false,
    supportsThinkingLevel: true,
  },
])

export interface CuratedVideoModelOption {
  readonly id: string
  readonly label: string
  readonly note: string
}

const GOOGLE_OMNI_MODELS: readonly CuratedVideoModelOption[] = Object.freeze([
  {
    id: 'gemini-omni-1.2-flash',
    label: 'Gemini Omni 1.2 Flash',
    note: '原生多模态视频生成与交互式视频编辑',
  },
])

const VERTEX_VIDEO_MODELS: readonly CuratedVideoModelOption[] = Object.freeze([
  ...GOOGLE_OMNI_MODELS,
  {
    id: 'veo-3.1-generate-001',
    label: 'Veo 3.1',
    note: '原生高画质音视频生成',
  },
  {
    id: 'veo-3.1-fast-generate-001',
    label: 'Veo 3.1 Fast',
    note: '高速视频生成与首尾帧过渡',
  },
  {
    id: 'veo-3.1-lite-generate-001',
    label: 'Veo 3.1 Lite',
    note: '轻量视频生成',
  },
])

export function curatedGoogleVideoModels(channelId: string): readonly CuratedVideoModelOption[] {
  return channelId === 'google-vertex' ? VERTEX_VIDEO_MODELS : channelId === 'google' ? GOOGLE_OMNI_MODELS : []
}

/** A catalog hint is not a wire protocol. Gemini Developer and Vertex share Omni, not Veo. */
export function googleVideoProtocol(channelId: string, model: string): 'omni' | 'veo' | undefined {
  if (channelId !== 'google' && channelId !== 'google-vertex') return
  const id = model.trim().replace(/^(?:google|models)\//u, '')
  if (/^gemini-omni-[\w.-]+$/u.test(id)) return 'omni'
  if (channelId === 'google-vertex' && /^veo-[\w.-]+$/u.test(id)) return 'veo'
}

export function supportsVideoModelForChannel(channelId: string, model: string) {
  if (channelId === 'meta_muse') return model === META_VIDEO
  return (channelId !== 'google' && channelId !== 'google-vertex') || !!googleVideoProtocol(channelId, model)
}

export const CURATED_OPENAI_VIDEO_MODELS: readonly CuratedVideoModelOption[] = Object.freeze([
  {
    id: 'sora-2',
    label: 'Sora 2',
    note: '日常快速视频生成（/v1/videos）',
  },
  {
    id: 'sora-2-pro',
    label: 'Sora 2 Pro',
    note: '高精细度长镜头视频生成',
  },
])

export const OPENAI_IMAGE_QUALITY_VALUES = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type OpenAIImageQuality = (typeof OPENAI_IMAGE_QUALITY_VALUES)[number]

export const IMAGE_OUTPUT_FORMAT_VALUES = ['png', 'jpeg', 'webp', 'svg', 'gif'] as const
export type ImageOutputFormat = (typeof IMAGE_OUTPUT_FORMAT_VALUES)[number]

// Images generations and edits use the same optional GIF controls.
export const GIF_FRAME_COUNT = { minimum: 2, maximum: 16 } as const
export const GIF_FRAME_DURATION_MS = { minimum: 20, maximum: 2000 } as const

export const nativeImageOperations = ['upscale', 'svg_layering', 'layer_decomposition'] as const
export type NativeImageOperation = typeof nativeImageOperations[number]

export const MAX_SOURCE_IMAGE_COUNT = 14
export const UPSCALE_IMAGE_SIZES = ['2K', '4K', '8K'] as const

/** One artifact per operation, even when the archive contains several individually usable images. */
export function nativeImageOutput(operation: NativeImageOperation, sourceCount: number) {
  return operation === 'upscale' && sourceCount === 1 ? 'png' : 'zip'
}

export function supportsNativeImageOperations(protocol: string, model: string) {
  return protocol === 'google_native' && stripModalityCatalogVendorPrefix(model) === 'gemini-nano-banana-3'
}

export const GEMINI_IMAGE_SIZE_VALUES = ['0.5K', '1K', '2K', '4K', '8K'] as const
export type GeminiImageSize = (typeof GEMINI_IMAGE_SIZE_VALUES)[number]

export const GEMINI_IMAGE_ASPECT_RATIO_VALUES = [
  '1:1', '2:3', '3:2', '3:4', '4:3', '4:5', '5:4', '9:16', '16:9', '21:9', '1:4', '4:1', '1:8', '8:1',
] as const
export type GeminiImageAspectRatio = (typeof GEMINI_IMAGE_ASPECT_RATIO_VALUES)[number]

export const GEMINI_IMAGE_THINKING_LEVEL_VALUES = ['minimal', 'low', 'medium', 'high'] as const
export type GeminiImageThinkingLevel = (typeof GEMINI_IMAGE_THINKING_LEVEL_VALUES)[number]

export type ModalityEndpointProtocol =
  | 'qwen_official'
  | 'meta_official'
  | 'google_native'
  | 'openai_official'
  | 'openai_compatible_relay'
  | 'invalid'
  | 'unconfigured'

export interface ClassifiedModalityEndpoint {
  readonly protocol: ModalityEndpointProtocol
  readonly origin?: string | undefined
  readonly openAiBaseUrl?: string | undefined
  readonly interactionsUrl?: string | undefined
  readonly imagesGenerationsUrl?: string | undefined
  readonly imagesEditsUrl?: string | undefined
  readonly supportsImageGeneration: boolean
  readonly supportsImageEdit: boolean
}

export interface ModalityChannelStatusDto {
  readonly providerId: ModalityProviderId
  readonly configured: boolean
  readonly hasEnabledApiKey: boolean
  readonly baseUrl?: string | undefined
  readonly baseUrlUnavailable?: boolean | undefined
  readonly protocol: ModalityEndpointProtocol
  readonly supportsImageGeneration: boolean
  readonly supportsImageEdit: boolean
}

export interface ImageGenerationSettingsDto {
  readonly qwenModel?: string
  readonly metaModel?: string
  readonly parameters?: import('./generationParameters').GenerationParameters
  readonly execution: ImageGenerationExecutionPreference
  readonly storedExecution?: unknown
  readonly preferenceRecognized: boolean
  readonly channelId?: string | undefined
  readonly openaiModel: string
  readonly googleModel: string
}

export type ModalityCapabilityKind = 'image' | 'stt' | 'tts' | 'live' | 'video' | 'model3d' | 'audio'

export interface DiscoveredModalityModelDto {
  readonly inputModalities?: readonly string[]
  readonly localGeneration?: import('./localRuntime').LocalGenerationModel
  readonly managedPackage?: string
  readonly id: string
  readonly label: string
  readonly note?: string | undefined
  readonly capabilities: readonly ModalityCapabilityKind[]
  readonly curated?: boolean | undefined
}

export interface DiscoveredModalityChannelCatalogDto {
  readonly metaResponsesModels?: readonly { id: string; label: string }[]
  readonly local?: boolean
  readonly governed?: boolean
  /** Built-in defaults eligible for automatic routing, independent of menu visibility. */
  readonly automaticDefaults?: readonly string[]
  readonly automaticTargets?: Readonly<Record<string, string>>
  readonly disabled?: boolean
  readonly channelId: string
  readonly displayName: string
  readonly providerFamily: SpeechChannel | RealtimeChannel | 'meta_muse' | 'google' | 'openai' | 'deepseek' | 'volcengine' | 'tencent_hunyuan'
  readonly isRelay: boolean
  readonly configured: boolean
  readonly hasEnabledApiKey: boolean
  readonly supportsImageGeneration: boolean
  readonly supportsSpeechToText: boolean
  readonly supportsStreamingStt: boolean
  readonly supportsTextToSpeech: boolean
  readonly supportsLiveVoice: boolean
  readonly supportsVideoGeneration?: boolean | undefined
  readonly supportsModel3dGeneration?: boolean
  /** This service exposes only the registered generation models. */
  readonly generationOnly?: boolean
  /** The channel can accept a manually supplied ID even when it advertises no video models. */
  readonly acceptsVideoModelId?: boolean
  readonly models: readonly DiscoveredModalityModelDto[]
}

type PluginCatalogModality = Exclude<ModalityCapabilityKind, 'live'>

/** Portable catalog data returned by the Host after validating a provider contribution. */
interface DiscoveredModalityProviderDto {
  readonly id: string
  readonly label: string
  readonly description?: string
  readonly modalities: readonly PluginCatalogModality[]
  readonly mcpServer: string
  readonly local?: boolean
  readonly models?: readonly { readonly id: string; readonly label: string; readonly modalities?: readonly PluginCatalogModality[] }[]
  readonly voices?: readonly { readonly id: string; readonly label: string }[]
  readonly capabilities?: {
    readonly voiceCloning?: boolean
    readonly wordTimings?: boolean
    readonly acousticEvents?: boolean
    readonly imageReferences?: boolean
    readonly firstLastFrameVideo?: boolean
  }
}

export interface DiscoveredModalityCatalogDto {
  readonly videoChannels?: readonly string[]
  readonly modalityProviders?: readonly {
    readonly channelId: string
    readonly provider: DiscoveredModalityProviderDto
  }[]
  readonly updatedAt: number
  readonly channels: readonly DiscoveredModalityChannelCatalogDto[]
}

export type VideoGenerationExecutionPreference = Exclude<ImageGenerationExecutionPreference, 'qwen'> | 'volcengine'

export function normalizeVideoGenerationExecutionPreference(value: unknown): VideoGenerationExecutionPreference | undefined {
  if (value === 'volcengine') return value
  const mode = normalizeImageGenerationExecutionPreference(value)
  return mode === 'qwen' ? undefined : mode
}

/** Keep the persisted channel ID even for custom loopback deployments with a nonstandard ID. */
export function videoExecutionForChannel(channelId: string): VideoGenerationExecutionPreference {
  if (channelId === 'google-vertex') return 'google'
  return normalizeVideoGenerationExecutionPreference(channelId) ?? 'openai'
}

export interface VideoGenerationSettingsDto {
  readonly parameters?: import('./generationParameters').GenerationParameters
  readonly execution: VideoGenerationExecutionPreference
  readonly channelId?: string
  readonly model?: string
}

// Tencent TokenHub Hy3D jobs share the channel identity, not its chat protocol.
export const HUNYUAN_3D_MODELS = [
  { id: 'hy-3d-3.6', label: 'Hy3D 3.6' },
  { id: 'hy-3d-3.6-flash', label: 'Hy3D 3.6 Flash' },
] as const
/** An allowlist can outlive the directory entry that first declared its modality. */
export function isHunyuan3dModel(provider: string, id: string) {
  return provider === 'tencent_hunyuan' && HUNYUAN_3D_MODELS.some(row => row.id === id)
}
export const SEED_AUDIO_MODEL = 'doubao-seed-audio-1-5-261128'

export type AudioExecutionPreference = 'auto' | 'off' | 'volcengine' | CustomModalityChannelId | `local-${string}`
export function normalizeAudioExecution(value: unknown): AudioExecutionPreference | undefined {
  if (value === 'auto' || value === 'off' || value === 'volcengine' || isGenerationChannelId(value)) return value
}

export type Model3dExecutionPreference = 'auto' | 'off' | 'tencent_hunyuan' | CustomModalityChannelId | `local-${string}`
export function normalizeModel3dExecution(value: unknown): Model3dExecutionPreference | undefined {
  if (value === 'auto' || value === 'off' || value === 'tencent_hunyuan') return value
  if (isGenerationChannelId(value)) return value
}
export interface Model3dGenerationSettingsDto {
  readonly execution: Model3dExecutionPreference
  readonly channelId?: string
  readonly model?: string
}

/** Candidates for ordinary requests, before a tool supplies input-specific constraints. */
type PreviewSlot = 'stt' | 'live' | 'tts' | 'image' | 'video'
export type AutomaticModalityModels = Partial<Record<PreviewSlot, { channelId: string; model: string } | null>> & {
  /** These hints are never executable targets. */
  unavailable?: Partial<Record<PreviewSlot, { reason: 'unsupported' } | { reason: 'doubao_voice_key' } | { reason: 'not_enabled'; preset: string }>>
}

export interface ModalitySettingsSnapshotDto {
  readonly audioGeneration?: { readonly execution: AudioExecutionPreference; readonly channelId?: string; readonly model?: string }
  readonly model3dRoute?: { readonly channelId?: string; readonly model?: string; readonly reason?: string }
  readonly model3dGeneration?: Model3dGenerationSettingsDto
  readonly videoRoute?: { readonly channelId?: string; readonly model?: string; readonly reason?: string }
  readonly videoGeneration?: VideoGenerationSettingsDto
  readonly imageGeneration: ImageGenerationSettingsDto
  readonly voice?: VoiceSettingsSnapshotDto | undefined
  readonly channels: Readonly<Record<'openai' | 'google', ModalityChannelStatusDto> & Partial<Record<ModalityProviderId, ModalityChannelStatusDto>>>
}

export interface ModalitySettingsUpdatePayload {
  readonly audioGeneration?: { readonly execution?: AudioExecutionPreference; readonly channelId?: string | null; readonly model?: string }
  readonly model3dGeneration?: { readonly execution?: Model3dExecutionPreference; readonly channelId?: string | null; readonly model?: string }
  readonly videoGeneration?: { readonly parameters?: import('./generationParameters').GenerationParameters; readonly execution?: VideoGenerationExecutionPreference; readonly channelId?: string | null; readonly model?: string }
  readonly imageGeneration?: {
    readonly qwenModel?: string
    readonly metaModel?: string
    readonly parameters?: import('./generationParameters').GenerationParameters
    readonly execution?: ImageGenerationExecutionPreference | undefined
    readonly channelId?: string | null | undefined
    readonly openaiModel?: string | undefined
    readonly googleModel?: string | undefined
  } | undefined
  readonly voice?: VoiceSettingsUpdatePayload | undefined
}

export function isModalityProviderId(value: unknown): value is ModalityProviderId {
  return typeof value === 'string' && (MODALITY_PROVIDER_IDS as readonly string[]).includes(value)
}

export function normalizeImageGenerationExecutionPreference(
  value: unknown,
): ImageGenerationExecutionPreference | undefined {
  return typeof value === 'string'
    && ((IMAGE_GENERATION_EXECUTION_PREFERENCES as readonly string[]).includes(value) || isGenerationChannelId(value))
    ? (value as ImageGenerationExecutionPreference)
    : undefined
}

export function resolveImageGenerationExecutionPreference(
  value: unknown,
  fallback: ImageGenerationExecutionPreference = 'auto',
): ImageGenerationExecutionPreference {
  return normalizeImageGenerationExecutionPreference(value) ?? fallback
}

export function normalizeModalityModelId(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed && !trimmed.includes('\0') && trimmed.length <= 256 ? trimmed : fallback
}

export function omitsOpenAIImageInputFidelity(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase()
  return normalized.startsWith('gpt-image-2.6')
}

export function isRetiredOpenAIImageModel(modelId: string): boolean {
  const normalized = stripModalityCatalogVendorPrefix(modelId).toLowerCase()
  return (RETIRED_OPENAI_IMAGE_MODELS as readonly string[]).includes(normalized)
}

function isRetiredGoogleImageModel(modelId: string): boolean {
  const normalized = stripModalityCatalogVendorPrefix(modelId).toLowerCase()
  return normalized.startsWith('imagen-')
    || (RETIRED_GOOGLE_IMAGE_MODELS as readonly string[]).includes(normalized)
}

export function isGeminiTranscribe1Model(modelId: string): boolean {
  return /^gemini-transcribe-(?:live-)?1$/iu.test(stripModalityCatalogVendorPrefix(modelId))
}

// Both Transcribe 1 endpoints require a multi-region. Never infer it from a single region.
export function supportsVertexTranscribe1(baseUrl: string | undefined): boolean {
  const location = tryReadGoogleVertexEndpoint(baseUrl)?.location
  return location === 'us' || location === 'eu'
}

export function supportsLiveVideoInput(provider: string, modelId: string, route?: LocalLiveRoute, inputModalities?: readonly string[]): boolean {
  if (isLocalLiveChannelId(provider)) return localLiveProfile(modelId, route, inputModalities).video
  const id = stripModalityCatalogVendorPrefix(modelId).toLowerCase()
  if (isRealtimeChannel(provider)) return realtimeModel(provider, modelId)?.video === true
  if (isDedicatedRealtimeModel(id) || /transcribe-live|live-translate/u.test(id)) return false
  if (provider === 'openai') return /^gpt-live-[a-z0-9][a-z0-9._-]*$/u.test(id)
  return (provider === 'google' || provider === 'google-vertex') && /^gemini-(?:live-[a-z0-9.-]+|[a-z0-9.-]+-live(?:-[a-z0-9.-]+)?)$/u.test(id)
}

export interface LiveTransportCapabilities {
  /** Direct WebRTC session from dial time (e.g. OpenAI GPT-Live or Gemini Duplex RTC). */
  readonly directRtc: boolean
  /** Video sharing runs over WebRTC rather than JPEG frames over WebSocket. */
  readonly usesRtcVideo: boolean
  /** Stopping screen share notifies the host to downgrade back to audio-only. */
  readonly notifiesAudioOnlyOnVideoStop: boolean
  /** Supports server-side Realtime input audio noise reduction updates over WS. */
  readonly supportsServerNoiseReduction: boolean
  /** Requires continuous silent PCM frames while muted to preserve the server audio clock. */
  readonly continuousPcmWhileMuted: boolean
  /** Estimates local user speech recording spans when provider does not supply turn audio timings. */
  readonly usesLocalRecordingSpans: boolean
  /** Clears transient status banner errors when returning to listening state. */
  readonly clearsErrorOnListening: boolean
  /** Supports mid-call dynamic `video_available` capability announcements. */
  readonly supportsDynamicVideoAvailability: boolean
  /** Whether screen/camera sharing is available for this provider/model by default. */
  readonly defaultVideoAvailable: boolean
}

export function resolveLiveTransportCapabilities(input: {
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly duplexRtc?: boolean | undefined
  readonly usesRtc?: boolean | undefined
}): LiveTransportCapabilities {
  const provider = input.provider ?? ''
  const model = input.model ?? ''
  const isLocal = isLocalLiveChannelId(provider)
  const isOpenAi = provider === 'openai'
  const directRtc = Boolean(input.duplexRtc || (isOpenAi && supportsLiveVideoInput('openai', model)))
  const usesRtc = Boolean(input.usesRtc || directRtc)
  return {
    directRtc,
    usesRtcVideo: Boolean(input.duplexRtc || isOpenAi),
    notifiesAudioOnlyOnVideoStop: !isOpenAi,
    supportsServerNoiseReduction: isOpenAi && !directRtc,
    continuousPcmWhileMuted: provider === 'meta_muse' || isLocal,
    usesLocalRecordingSpans: provider === 'doubao_voice' || (!isOpenAi && !isRealtimeChannel(provider)) || usesRtc,
    clearsErrorOnListening: provider === 'meta_muse',
    supportsDynamicVideoAvailability: isLocal,
    defaultVideoAvailable: !isLocal && provider !== 'meta_muse'
      && (!isRealtimeChannel(provider) || realtimeModel(provider, model)?.video === true),
  }
}

// Duplex uses the Developer API Live Interactions transport, not Vertex Bidi.
export function supportsLiveModelForChannel(channelId: string, modelId: string): boolean {
  if (isLocalLiveChannelId(channelId)) return !!modelId.trim()
  const id = stripModalityCatalogVendorPrefix(modelId).toLowerCase()
  if (isRealtimeChannel(channelId)) return !!realtimeModel(channelId, modelId)
  if (realtimeChannelForModel(id)) return false
  if (channelId === 'meta_muse' || id === META_LIVE) return channelId === 'meta_muse' && modelId === META_LIVE
  if (id.startsWith('gpt-live-')) return supportsLiveVideoInput(channelId, id)
  if (isDedicatedRealtimeModel(id)) return false
  return !['gemini-live-1', 'gemini-live-duplex-1'].includes(id) || channelId === 'google'
}

function isRetiredGoogleLiveModel(modelId: string): boolean {
  const normalized = stripModalityCatalogVendorPrefix(modelId).toLowerCase()
  return (RETIRED_GOOGLE_LIVE_MODELS as readonly string[]).includes(normalized)
}

const GEMINI_IMAGE_SIZES_1K_ONLY: readonly GeminiImageSize[] = Object.freeze(['1K'])
const GEMINI_IMAGE_SIZES_STANDARD: readonly GeminiImageSize[] = Object.freeze(['1K', '2K', '4K'])
const GEMINI_IMAGE_SIZES_WITH_HALF_K: readonly GeminiImageSize[] = Object.freeze(['0.5K', '1K', '2K', '4K'])
const GEMINI_IMAGE_SIZES_WITH_8K: readonly GeminiImageSize[] = Object.freeze(['1K', '2K', '4K', '8K'])

export function supportedGeminiImageSizes(modelId: string): readonly GeminiImageSize[] {
  const normalized = stripModalityCatalogVendorPrefix(modelId).toLowerCase()
  if (normalized === 'gemini-nano-banana-3') {
    return GEMINI_IMAGE_SIZES_WITH_8K
  }
  if (
    normalized === 'gemini-3.1-flash-lite-image'
    || normalized === 'gemini-2.5-flash-image'
    || normalized === 'gemini-2.5-flash-image-preview'
  ) {
    return GEMINI_IMAGE_SIZES_1K_ONLY
  }
  if (normalized === 'gemini-3.1-flash-image' || normalized === 'gemini-3.1-flash-image-preview') {
    return GEMINI_IMAGE_SIZES_WITH_HALF_K
  }
  return GEMINI_IMAGE_SIZES_STANDARD
}

export function supportsGeminiHalfKImageSize(modelId: string): boolean {
  return supportedGeminiImageSizes(modelId).includes('0.5K')
}

export function supportsGeminiImageBackground(modelId: string): boolean {
  const normalized = stripModalityCatalogVendorPrefix(modelId).toLowerCase()
  return normalized === 'gemini-nano-banana-3'
}

export function supportsGeminiImageThinkingLevel(modelId: string): boolean {
  const normalized = stripModalityCatalogVendorPrefix(modelId).toLowerCase()
  return normalized === 'gemini-nano-banana-3'
    || normalized === 'gemini-nano-banana-2.1'
    || normalized === 'gemini-3.1-flash-image'
    || normalized === 'gemini-3.1-flash-image-preview'
    || normalized === 'gemini-3.1-flash-lite-image'
}

export function resolveGeminiImageThinkingLevel(
  modelId: string,
  requested: GeminiImageThinkingLevel | undefined,
): GeminiImageThinkingLevel | undefined {
  if (!supportsGeminiImageThinkingLevel(modelId) || requested === undefined) {
    return undefined
  }
  const normalized = stripModalityCatalogVendorPrefix(modelId).toLowerCase()
  if (normalized === 'gemini-nano-banana-3' || normalized === 'gemini-nano-banana-2.1') {
    return requested === 'low' ? 'minimal' : requested
  }
  if (
    normalized === 'gemini-3.1-flash-lite-image'
    || normalized === 'gemini-3.1-flash-image'
    || normalized === 'gemini-3.1-flash-image-preview'
  ) {
    return requested === 'minimal' || requested === 'low' ? 'minimal' : 'high'
  }
  return requested
}

export function supportsGeminiExtremeAspectRatios(modelId: string): boolean {
  const normalized = stripModalityCatalogVendorPrefix(modelId).toLowerCase()
  return normalized !== 'gemini-3-pro-image'
    && normalized !== 'gemini-3-pro-image-preview'
    && normalized !== 'gemini-2.5-flash-image'
    && normalized !== 'gemini-2.5-flash-image-preview'
}

/**
 * Exclude dedicated image-generation, decision, audio/TTS/Live/STT, video,
 * robotics, domain/utility, embedding, and retired non-thinking legacy models
 * (`gemini-1.*` / `gemini-2.0*`) from the main chat model picker on Google
 * channels. Active Gemini 4+, Gemini 3, Gemini 2.5, and rolling `-latest`
 * chat aliases remain admitted.
 */
export function isNonChatGeminiCatalogModelId(modelId: string): boolean {
  const normalized = stripModalityCatalogVendorPrefix(modelId).toLowerCase()
  if (!normalized) return true
  return normalized.startsWith('gemini-nano-banana')
    || normalized.startsWith('nano-banana')
    || normalized.startsWith('gemini-decision-')
    || normalized.startsWith('gemini-omni-')
    || normalized.startsWith('gemini-robotics-')
    || normalized.startsWith('genie-')
    || normalized.startsWith('imagen-')
    || normalized.startsWith('veo-')
    || normalized.startsWith('lyria-')
    || normalized === 'aqa'
    || /^(?:medlm|learnlm|sec-lm)(?:$|-)/u.test(normalized)
    || normalized.includes('embedding')
    || normalized.includes('-tts')
    || /-(?:live|transcribe)(?:$|-)/u.test(normalized)
    || /^gemini-(?:1|2\.0)(?:$|[.-])/u.test(normalized)
    || /-image(?:$|-)/u.test(normalized)
}

function normalizeOpenAICompatibleRelayBaseUrl(rawUrl: string): string | undefined {
  const parsed = parseRuntimeUrl(rawUrl)
  if (!parsed || (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    || parsed.username || parsed.password || parsed.search || parsed.hash) {
    return undefined
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/u, '')
  const basePath = !trimmedPath ? '/v1' : trimmedPath
  return `${parsed.protocol}//${parsed.host}${basePath}`
}

export interface ModalityModelClassificationInput {
  readonly id: string
  readonly providerHint?: string | undefined
  readonly isRelay?: boolean | undefined
  readonly supportedGenerationMethods?: readonly string[] | undefined
  readonly inputModalities?: readonly string[] | undefined
  readonly outputModalities?: readonly string[] | undefined
  readonly declared?: Partial<Record<ModalityCapabilityKind, boolean>>
}

export function stripModalityCatalogVendorPrefix(rawId: string): string {
  return rawId
    .trim()
    .replace(/^models\//iu, '')
    .replace(/^publishers\/google\/models\//iu, '')
    .replace(/^(?:google|gemini|openai|deepseek|deepseek-ai)\//iu, '')
    .trim()
}

export function inferModalityModelFamily(modelId: string): 'google' | 'openai' | 'deepseek' | undefined {
  const bare = stripModalityCatalogVendorPrefix(modelId).toLowerCase()
  if (!bare) return undefined
  if (bare.startsWith('gemini-') || bare.startsWith('imagen-') || bare.startsWith('veo-') || bare.startsWith('lyria-')) return 'google'
  if (bare.startsWith('deepseek-')) return 'deepseek'
  if (
    bare.startsWith('gpt-')
    || bare.startsWith('chatgpt-')
    || bare.startsWith('dall-e-')
    || bare.startsWith('whisper-')
    || bare.startsWith('tts-')
    || /^sora(?:$|[-_.])/u.test(bare)
  ) {
    return 'openai'
  }
  return undefined
}

/** These use dedicated protocols. Do not offer them to ordinary calls, TTS or file transcription. */
function isDedicatedRealtimeModel(id: string) {
  return /(?:^|[-_.])(?:realtime|live)-(?:translate|translation|whisper|transcribe)(?:$|[-_.])/iu.test(id)
}

// Keep discovery and the actual OpenAI speech transport on the same model families.
export function openAiSpeechProfile(id: string) {
  const model = id.replace(/^openai\//iu, '')
  if (/^gpt-realtime-[a-z0-9.-]+$/iu.test(model)) return { model, protocol: 'realtime', legacy: false } as const
  if (/^(?:gpt-[a-z0-9.-]*-tts(?:-[a-z0-9.-]+)?|tts-\d+[a-z0-9.-]*)$/iu.test(model)) {
    return { model, protocol: 'speech', legacy: /^tts-1(?:-hd)?$/iu.test(model) } as const
  }
}

export function classifyModalityModelCapabilities(
  input: ModalityModelClassificationInput,
): readonly ModalityCapabilityKind[] {
  const bare = stripModalityCatalogVendorPrefix(input.id).toLowerCase()
  if (input.providerHint === 'qwen' && input.id === QWEN_IMAGE && input.declared?.image !== false) return ['image']
  if (isSpeechChannel(input.providerHint)) {
    const row = speechServices[input.providerHint].find(item => item.id === input.id)
    if (row) return !input.isRelay && input.declared?.[row.kind] !== false ? [row.kind] : []
  }
  if (isRealtimeChannel(input.providerHint) && realtimeModel(input.providerHint, input.id)) {
    return !input.isRelay && input.declared?.live !== false ? ['live'] : []
  }
  if (input.providerHint === 'meta_muse' && !input.isRelay) {
    const media = META_MEDIA.find(item => item.id === input.id)
    return media ? [media.kind] : []
  }
  if (!bare || isDedicatedRealtimeModel(bare)) return []
  if (
    /\b(?:embed|embedding|moderation|rerank)\b/iu.test(bare)
    || /^(?:lyria|aqa)(?:$|[-_.])/iu.test(bare)
  ) {
    return []
  }

  const capabilities = new Set<ModalityCapabilityKind>()
  const blockOfficialRetired = input.isRelay !== true

  // Image Generation
  if (!blockOfficialRetired || (!isRetiredOpenAIImageModel(bare) && !isRetiredGoogleImageModel(bare))) {
    const hasImageOutput = input.outputModalities?.some((item) => item.toLowerCase() === 'image') === true
    if (
      input.declared?.image || hasImageOutput
      || /^(?:gpt-image-[a-z0-9.-]+|chatgpt-image-[a-z0-9.-]+|dall-e-\d+|gemini-nano-banana[a-z0-9.-]*|gemini-[a-z0-9.-]*-image(?:-preview|-generation)?|imagen-[a-z0-9.-]+)$/iu.test(bare)
    ) {
      capabilities.add('image')
    }
  }

  // Video Generation
  const hasVideoOutput = input.outputModalities?.some((item) => item.toLowerCase() === 'video') === true
  const leaf = bare.includes('/') ? bare.slice(bare.lastIndexOf('/') + 1) : bare
  if (
    input.declared?.video || hasVideoOutput
    || /^(?:gemini-omni(?:$|[-_.])|veo(?:$|[-_.])|sora(?:$|[-_.\d])|wanx?(?:$|[-_.\d])|kling(?:$|[-_.\d]|v\d)|(?:doubao-)?seedance(?:$|[-_.\d])|(?:minimax-)?hailuo(?:$|[-_.\d])|cogvideo[a-z0-9._-]*|hunyuan[-_]?video(?:$|[-_.\d])|ltx[-_]?video(?:$|[-_.\d]))/iu.test(leaf)
  ) {
    capabilities.add('video')
  }

  // Live Full-Duplex Voice (exclude dedicated streaming STT and live translation models)
  const isNonConversationalLive = /(?:transcribe-live|live-translate)/iu.test(bare)
  const hasBidiMethod = input.supportedGenerationMethods?.includes('bidiGenerateContent') === true
  if (
    !isNonConversationalLive
    && supportsLiveModelForChannel(input.providerHint ?? (bare.startsWith('gpt-live-') ? 'openai' : 'google'), bare)
    && (!blockOfficialRetired || !isRetiredGoogleLiveModel(bare))
    && (
      input.declared?.live || hasBidiMethod
      || /^(?:gemini-(?:live-[a-z0-9.-]+|[a-z0-9.-]*-live(?:-[a-z0-9.-]+)?)|gpt-(?:live|(?:4o-)?realtime)-[a-z0-9.-]+)$/iu.test(bare)
    )
  ) {
    capabilities.add('live')
  }

  // Text-to-Speech (TTS)
  if (input.declared?.tts || openAiSpeechProfile(bare)
    || /^(?:gemini-[a-z0-9.-]*-tts(?:-[a-z0-9.-]+)?|deepseek-[a-z0-9.-]*tts[a-z0-9.-]*)$/iu.test(bare)) {
    capabilities.add('tts')
  }

  // Speech-to-Text (STT)
  const isDedicatedStt = /^(?:gpt-(?:[a-z0-9.-]+-)?transcribe[a-z0-9.-]*|gemini-[a-z0-9.-]*transcribe[a-z0-9.-]*|deepseek-[a-z0-9.-]*asr[a-z0-9.-]*|whisper-[a-z0-9.-]+)$/iu.test(bare)
  if (input.declared?.stt || isDedicatedStt) {
    capabilities.add('stt')
  } else if (
    !capabilities.has('image')
    && !capabilities.has('video')
    && !capabilities.has('tts')
    && !capabilities.has('live')
    && /^gemini-(?:helium(?:-[a-z0-9.-]+)?|(?:[4-9]|\d{2,})(?:\.\d+)?-[a-z0-9.-]+)$/iu.test(bare)
    && (input.inputModalities === undefined || input.inputModalities.some((item) => item.toLowerCase() === 'audio'))
  ) {
    capabilities.add('stt')
  }

  return [...capabilities].filter(kind => input.declared?.[kind] !== false)
}

export function classifyModalityEndpoint(
  providerId: string,
  rawBaseUrl: unknown,
): ClassifiedModalityEndpoint {
  if (isUnreadableProviderRouteEndpoint(rawBaseUrl)) {
    return {
      protocol: 'invalid',
      supportsImageGeneration: false,
      supportsImageEdit: false,
    }
  }
  if (rawBaseUrl !== undefined && rawBaseUrl !== null && typeof rawBaseUrl !== 'string') {
    return {
      protocol: 'invalid',
      supportsImageGeneration: false,
      supportsImageEdit: false,
    }
  }

  const configured = typeof rawBaseUrl === 'string' ? rawBaseUrl.trim() : ''

  if (providerId === 'doubao_voice') return { protocol: 'invalid', supportsImageGeneration: false, supportsImageEdit: false }
  if (providerId === 'qwen') {
    const host = resolveOfficialQwenHostname(configured || undefined)
    if (!host) return { protocol: 'invalid', supportsImageGeneration: false, supportsImageEdit: false }
    const origin = 'https://' + host
    const openAiBaseUrl = origin + '/compatible-mode/v1'
    const imagesGenerationsUrl = openAiBaseUrl + '/images/generations'
    return { protocol: 'qwen_official', origin, openAiBaseUrl, imagesGenerationsUrl, imagesEditsUrl: imagesGenerationsUrl,
      supportsImageGeneration: true, supportsImageEdit: true }
  }

  // Vertex AI uses GCP OAuth / service-account credentials and Vertex model
  // routes rather than OpenAI-compatible Bearer relays; native Vertex image
  // generation is not wired on this modality surface yet.
  if (providerId === 'google-vertex') {
    return {
      protocol: 'unconfigured',
      supportsImageGeneration: false,
      supportsImageEdit: false,
    }
  }

  if (providerId === 'google') {
    const effective = configured || GOOGLE_GENERATE_CONTENT_DEFAULT_BASE_URL
    if (isOfficialGoogleGenerateContentBaseUrl(effective)) {
      const origin = 'https://generativelanguage.googleapis.com'
      return {
        protocol: 'google_native',
        origin,
        interactionsUrl: `${origin}/v1beta/interactions`,
        supportsImageGeneration: true,
        supportsImageEdit: true,
      }
    }
    const relayBaseUrl = normalizeOpenAICompatibleRelayBaseUrl(configured)
    if (!relayBaseUrl) {
      return {
        protocol: 'invalid',
        supportsImageGeneration: false,
        supportsImageEdit: false,
      }
    }
    return {
      protocol: 'openai_compatible_relay',
      openAiBaseUrl: relayBaseUrl,
      imagesGenerationsUrl: `${relayBaseUrl}/images/generations`,
      supportsImageGeneration: true,
      supportsImageEdit: false,
    }
  }

  if (providerId === 'meta_muse' && isOfficialMetaEndpoint(configured)) {
    return {
      protocol: 'meta_official', openAiBaseUrl: META_DEFAULT_BASE_URL,
      imagesGenerationsUrl: META_DEFAULT_BASE_URL + '/images/generations',
      imagesEditsUrl: META_DEFAULT_BASE_URL + '/images/edits',
      supportsImageGeneration: true, supportsImageEdit: true,
    }
  }
  const effective = providerId === 'openai'
    ? (configured || OPENAI_COMPATIBLE_DEFAULT_BASE_URL)
    : configured
  if (!effective) {
    return {
      protocol: 'unconfigured',
      supportsImageGeneration: false,
      supportsImageEdit: false,
    }
  }
  const officialOpenAI = resolveOfficialOpenAIEndpoint(effective)
  if (officialOpenAI) {
    return {
      protocol: 'openai_official',
      openAiBaseUrl: officialOpenAI,
      imagesGenerationsUrl: `${officialOpenAI}/images/generations`,
      imagesEditsUrl: `${officialOpenAI}/images/edits`,
      supportsImageGeneration: true,
      supportsImageEdit: true,
    }
  }

  const relayBaseUrl = normalizeOpenAICompatibleRelayBaseUrl(configured)
  if (!relayBaseUrl) {
    return {
      protocol: 'invalid',
      supportsImageGeneration: false,
      supportsImageEdit: false,
    }
  }
  return {
    protocol: 'openai_compatible_relay',
    openAiBaseUrl: relayBaseUrl,
    imagesEditsUrl: `${relayBaseUrl}/images/edits`,
    imagesGenerationsUrl: `${relayBaseUrl}/images/generations`,
    supportsImageGeneration: true,
    supportsImageEdit: providerId.startsWith('api_') || isLoopbackProviderEndpoint(relayBaseUrl),
  }
}
