// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel, speechEndpoint, type SpeechChannel } from '../providers/capabilities/speech'
import { isRealtimeChannel, realtimeEndpoint, type RealtimeChannel } from '../providers/capabilities/realtimeVoice'
import { isOfficialMetaEndpoint } from '../providers/capabilities/meta'
import { tryReadGoogleVertexEndpoint } from '../providers/capabilities/google-vertex'
import { customRealtimeUrl, localRealtimeUrl, type LocalLiveCapabilities, type LocalLiveRoute, type LocalLiveRouteUpdate } from './localLiveVoice'
import { isLoopbackProviderEndpoint } from '../providers/providerSourceKind'
import {
  DEEPSEEK_DEFAULT_BASE_URL,
  GOOGLE_GENERATE_CONTENT_DEFAULT_BASE_URL,
  isOfficialGoogleGenerateContentBaseUrl,
  isUnreadableProviderRouteEndpoint,
  OPENAI_COMPATIBLE_DEFAULT_BASE_URL,
  resolveOfficialOpenAIEndpoint,
} from '../providers/providerDefaults'
import { parseRuntimeUrl } from '../runtime/runtimeUrl'

const VERTEX_CHANNEL_ID = 'google-vertex' as const

export const TRANSCRIBE_MEDIA_TOOL_NAME = 'transcribe_media' as const

export const TRANSCRIBE_MEDIA_MODEL_DESCRIPTION = [
  'Transcribe speech from a local workspace audio or video file into text via the configured Gemini / Google Vertex AI (gemini-transcribe-1 / gemini-3.5-transcribe / gemini-4-carbon / gemini-4-hydrogen), DeepSeek ASR (/v1/tools/asr), or OpenAI (gpt-transcribe) channel.',
  'Pass a workspace-relative media file path in path, optional provider ("deepseek", "google", or "openai") or model to override session routing, optional language/prompt hints, and optional saveToPath to write the transcript into the workspace.',
].join(' ')

export const VOICE_IPC_CHANNELS = Object.freeze({
  transcribe: 'voice:transcribe',
  cancelTranscription: 'voice:transcribe:cancel',
  synthesize: 'voice:synthesize',
  liveMedia: 'voice:live:media',
  liveSources: 'voice:live:sources',
  mediaPermissions: 'voice:media:permissions',
  liveStart: 'voice:live:start',
  liveAudioIn: 'voice:live:audio-in',
  livePlayback: 'voice:live:playback',
  liveAudioEnd: 'voice:live:audio-end',
  finishDictation: 'voice:dictation:finish',
  reviewDictation: 'voice:dictation:review',
  cancelDictationReview: 'voice:dictation:review-cancel',
  liveInterrupt: 'voice:live:interrupt',
  liveStop: 'voice:live:stop',
  liveEvent: 'voice:live:event',
  liveRecordingVideo: 'voice:live:recording-video',
  liveRecordingSave: 'voice:live:recording-save',
  liveRecordingLoad: 'voice:live:recording-load',
  liveRecordingDelete: 'voice:live:recording-delete',
  dictationRecordingSave: 'voice:dictation:recording-save',
  dictationRecordingList: 'voice:dictation:recording-list',
  dictationRecordingLoad: 'voice:dictation:recording-load',
  dictationRecordingRetranscribe: 'voice:dictation:recording-retranscribe',
  dictationRecordingDelete: 'voice:dictation:recording-delete',
} as const)

export const VOICE_PROVIDER_IDS = ['deepseek', 'google', 'openai', 'xiaomi_mimo', 'minimax'] as const
export type VoiceProviderId = (typeof VOICE_PROVIDER_IDS)[number]

export const LIVE_VOICE_PROVIDER_IDS = ['google', 'openai', 'meta_muse', 'qwen', 'xai', 'doubao_voice'] as const
export type LiveVoiceProviderId = (typeof LIVE_VOICE_PROVIDER_IDS)[number] | LocalLiveChannelId

export const VOICE_CHANNEL_IDS = ['google-vertex', 'google', 'deepseek', 'xiaomi_mimo', 'minimax', 'openai', 'meta_muse', 'qwen', 'xai', 'doubao_voice'] as const
export type CustomModalityChannelId = `api_${string}` | `plugin:${string}:${string}`
export function isCustomModalityChannelId(value: unknown): value is CustomModalityChannelId {
  return typeof value === 'string' && /^(?:api_[^\s:]+|plugin:[^\s:]+:[^\s:]+)$/u.test(value)
}
export type LocalLiveChannelId = CustomModalityChannelId | `local-${string}`
export function isLocalLiveChannelId(value: unknown): value is LocalLiveChannelId {
  return isCustomModalityChannelId(value) || typeof value === 'string' && /^local-[a-z0-9][a-z0-9._-]*$/iu.test(value)
}
export type VoiceChannelId = (typeof VOICE_CHANNEL_IDS)[number]

/** Auto follows the chat provider. Ark's voice service has its own credentials. */
export function sessionVoiceChannel(provider: string): VoiceChannelId | undefined {
  const id = provider.trim().toLowerCase()
  if (id === 'volcengine') return 'doubao_voice'
  return id === 'openai-responses' ? 'openai' : VOICE_CHANNEL_IDS.find(channel => channel === id)
}

export const SPEECH_TO_TEXT_EXECUTION_PREFERENCES = ['auto', 'deepseek', 'xiaomi_mimo', 'google', 'openai', 'off'] as const
export type SpeechToTextExecutionPreference = (typeof SPEECH_TO_TEXT_EXECUTION_PREFERENCES)[number] | CustomModalityChannelId

export const VOICE_RECOGNITION_LANGUAGES = [
  'auto',
  'zh-CN',
  'zh-TW',
  'en-US',
  'ja-JP',
  'ko-KR',
  'fr-FR',
  'de-DE',
  'es-ES',
  'ru-RU',
  'pt-BR',
  'it-IT',
] as const
export type VoiceRecognitionLanguage = (typeof VOICE_RECOGNITION_LANGUAGES)[number]
export const DEFAULT_VOICE_RECOGNITION_LANGUAGE: VoiceRecognitionLanguage = 'auto'
export const DEFAULT_VOICE_MICROPHONE_DEVICE_ID = 'default' as const
export const DEFAULT_VOICE_CAMERA_DEVICE_ID = 'default' as const
export const MAX_RECENT_DICTATION_RECORDINGS = 20 as const

export const TEXT_TO_SPEECH_EXECUTION_PREFERENCES = ['auto', 'deepseek', 'minimax', 'xiaomi_mimo', 'google', 'openai', 'off'] as const
export type TextToSpeechExecutionPreference = (typeof TEXT_TO_SPEECH_EXECUTION_PREFERENCES)[number] | CustomModalityChannelId

export const TEXT_TO_SPEECH_CACHE_MODES = ['persistent', 'memory'] as const
export type TextToSpeechCacheMode = (typeof TEXT_TO_SPEECH_CACHE_MODES)[number]
export const DEFAULT_TEXT_TO_SPEECH_CACHE_MODE: TextToSpeechCacheMode = 'persistent'

export const LIVE_VOICE_EXECUTION_PREFERENCES = ['auto', ...LIVE_VOICE_PROVIDER_IDS, 'off'] as const
export type LiveVoiceExecutionPreference = (typeof LIVE_VOICE_EXECUTION_PREFERENCES)[number] | LocalLiveChannelId

export const LIVE_VOICE_TRANSCRIPT_MODES = ['card', 'bubbles'] as const
export type LiveVoiceTranscriptMode = (typeof LIVE_VOICE_TRANSCRIPT_MODES)[number]
export const DEFAULT_LIVE_VOICE_TRANSCRIPT_MODE: LiveVoiceTranscriptMode = 'card'

export const LIVE_VOICE_RECORDING_SCOPES = ['both', 'assistant_only'] as const
export type LiveVoiceRecordingScope = (typeof LIVE_VOICE_RECORDING_SCOPES)[number]
export const DEFAULT_LIVE_VOICE_RECORDING_SCOPE: LiveVoiceRecordingScope = 'both'

export const LIVE_VOICE_RECORDING_MODES = ['persistent', 'memory', 'transcript_only'] as const
export type LiveVoiceRecordingMode = (typeof LIVE_VOICE_RECORDING_MODES)[number]
export const DEFAULT_LIVE_VOICE_RECORDING_MODE: LiveVoiceRecordingMode = 'persistent'

export const LIVE_VIDEO_SHARE_POLICIES = ['ask_per_call', 'always_ask', 'always_allow'] as const
export type LiveVideoSharePolicy = (typeof LIVE_VIDEO_SHARE_POLICIES)[number]
export const DEFAULT_VOICE_AUTO_START_VIDEO = false
export const DEFAULT_LIVE_VIDEO_RECORDING_ENABLED = false
export const DEFAULT_LIVE_VIDEO_SHARE_POLICY: LiveVideoSharePolicy = 'ask_per_call'

export const LIVE_INTERACTION_REASONING_MODES = ['inherit', 'strict', 'adaptive_high', 'low'] as const
export type LiveInteractionReasoningMode = (typeof LIVE_INTERACTION_REASONING_MODES)[number]
export const DEFAULT_LIVE_INTERACTION_REASONING_MODE: LiveInteractionReasoningMode = 'inherit'

export type LiveDelegationEffortHint = 'low' | 'default'

export const VOICE_DELEGATED_TURN_METADATA_KEY = 'hbsVoiceDelegatedTurnV1' as const
export const VOICE_HISTORY_RESULT_CHARS = 4096

function metadataRecord(raw: unknown): Record<string, unknown> | undefined {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined
}

function storedField(raw: unknown, key: string) {
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) as unknown } catch { return undefined }
  }
  const top = metadataRecord(raw)
  const core = metadataRecord(metadataRecord(top?.harnessCoreMessageV1)?.metadata)
  const prior = metadataRecord(metadataRecord(top?.hbsHarnessCoreMessageV1)?.metadata)
  return top?.[key] ?? core?.[key] ?? prior?.[key]
}

export function readStoredLiveVoiceTurnMetadata(raw: unknown) {
  return readLiveVoiceCallTurnMetadata(storedField(raw, LIVE_VOICE_CALL_TURN_METADATA_KEY))
}

export type VoiceDelegatedTurnMetadata = {
  readonly schemaVersion: 1
  readonly internal: true
  readonly requestId?: string
  readonly callId?: string | undefined
  readonly spokenRequest?: string | undefined
  readonly deliverToChat?: boolean | undefined
  readonly continuous?: boolean | undefined
}

export function readVoiceDelegatedTurnMetadata(raw: unknown): VoiceDelegatedTurnMetadata | undefined {
  const value = metadataRecord(storedField(raw, VOICE_DELEGATED_TURN_METADATA_KEY))
  if (value?.schemaVersion !== 1 || value.internal !== true) return undefined
  return { schemaVersion: 1 as const, internal: true as const,
    ...(typeof value.requestId === 'string' && value.requestId.trim() ? { requestId: value.requestId } : {}),
    ...(typeof value.callId === 'string' ? {callId:value.callId} : {}),
    ...(typeof value.spokenRequest === 'string' ? {spokenRequest:value.spokenRequest} : {}),
    ...(typeof value.continuous === 'boolean' ? { continuous: value.continuous } : {}),
    ...(value.deliverToChat === true ? {deliverToChat:true} : {}) }
}

export const LIVE_VOICE_CALL_TURN_METADATA_KEY = 'hbsLiveVoiceCallTurnV1' as const

export const DEFAULT_DEEPSEEK_STT_MODEL = 'deepseek-asr' as const
export const DEFAULT_GOOGLE_STT_MODEL = 'gemini-transcribe-1' as const
export const DEFAULT_OPENAI_STT_MODEL = 'gpt-transcribe' as const

export const DEFAULT_DEEPSEEK_TTS_MODEL = 'deepseek-tts' as const
export const DEFAULT_GOOGLE_TTS_MODEL = 'gemini-3.8-flash-tts' as const
export const DEFAULT_OPENAI_TTS_MODEL = 'gpt-realtime-2.1-mini' as const

export const DEFAULT_GOOGLE_LIVE_MODEL = 'gemini-4-live' as const
export const DEFAULT_GEMINI_API_LIVE_MODEL = 'gemini-live-1' as const
export const DEFAULT_OPENAI_LIVE_MODEL = 'gpt-realtime-2.1' as const
export const DEFAULT_OPENAI_VIDEO_LIVE_MODEL = 'gpt-live-1.2' as const

export const DEFAULT_DEEPSEEK_TTS_VOICE = 'stella' as const
export const DEFAULT_GOOGLE_TTS_VOICE = 'Kore' as const
export const DEFAULT_OPENAI_TTS_VOICE = 'marin' as const

export interface CuratedVoiceModelOption {
  readonly id: string
  readonly provider: VoiceProviderId
  readonly label: string
  readonly note: string
}

export interface CuratedVoicePersonaOption {
  readonly id: string
  readonly provider: VoiceProviderId
  readonly label: string
  readonly note: string
}

export const CURATED_DEEPSEEK_STT_MODELS: readonly CuratedVoiceModelOption[] = Object.freeze([
  {
    id: DEFAULT_DEEPSEEK_STT_MODEL,
    provider: 'deepseek',
    label: 'DeepSeek ASR',
    note: '官方 /v1/tools/asr 多语种高精语音识别',
  },
])

export const CURATED_GOOGLE_STT_MODELS: readonly CuratedVoiceModelOption[] = Object.freeze([
  {
    id: DEFAULT_GOOGLE_STT_MODEL,
    provider: 'google',
    label: 'Gemini Transcribe 1',
    note: '新一代长音频高精转写主力（单段最长 8 小时，支持词级时间戳与说话人分离）',
  },
  {
    id: 'gemini-transcribe-live-1',
    provider: 'google',
    label: 'Gemini Transcribe Live 1',
    note: '新一代低延迟双向实时流式语音识别专用模型',
  },
  {
    id: 'gemini-3.5-transcribe',
    provider: 'google',
    label: 'Gemini 3.5 Transcribe',
    note: '上一代专用多语种高精语音识别（85+ 语言自动识别）',
  },
  {
    id: 'gemini-3.5-transcribe-live',
    provider: 'google',
    label: 'Gemini 3.5 Transcribe Live',
    note: '上一代双向实时流式语音识别专用模型',
  },
  {
    id: 'gemini-4-carbon',
    provider: 'google',
    label: 'Gemini 4 Carbon',
    note: 'Vertex AI / Gemini 原生多模态音视频转写主力',
  },
  {
    id: 'gemini-4-hydrogen',
    provider: 'google',
    label: 'Gemini 4 Hydrogen',
    note: '高速通用多模态音频理解与转写',
  },
])

export const CURATED_OPENAI_STT_MODELS: readonly CuratedVoiceModelOption[] = Object.freeze([
  {
    id: DEFAULT_OPENAI_STT_MODEL,
    provider: 'openai',
    label: 'GPT Transcribe',
    note: 'OpenAI 新一代高精音频转写模型（替代已弃用 whisper-1）',
  },
])

export const CURATED_DEEPSEEK_TTS_MODELS: readonly CuratedVoiceModelOption[] = Object.freeze([
  {
    id: DEFAULT_DEEPSEEK_TTS_MODEL,
    provider: 'deepseek',
    label: 'DeepSeek TTS',
    note: '官方 /v1/tools/tts 自然语音合成',
  },
])

export const CURATED_GOOGLE_TTS_MODELS: readonly CuratedVoiceModelOption[] = Object.freeze([
  {
    id: DEFAULT_GOOGLE_TTS_MODEL,
    provider: 'google',
    label: 'Gemini 3.8 Flash TTS',
    note: '高表现力自然语音合成主力',
  },
  {
    id: 'gemini-3.8-flash-lite-tts',
    provider: 'google',
    label: 'Gemini 3.8 Flash-Lite TTS',
    note: '低延迟轻量语音合成',
  },
])

export const CURATED_OPENAI_TTS_MODELS: readonly CuratedVoiceModelOption[] = Object.freeze([
  {
    id: DEFAULT_OPENAI_TTS_MODEL,
    provider: 'openai',
    label: 'GPT Realtime 2.1 Mini',
    note: 'Realtime GA 低延迟流式语音合成（替代即将停服的 /v1/audio/speech）',
  },
  {
    id: DEFAULT_OPENAI_LIVE_MODEL,
    provider: 'openai',
    label: 'GPT Realtime 2.1',
    note: 'Realtime GA 旗舰高自然度语音合成',
  },
])

export const CURATED_GOOGLE_LIVE_MODELS: readonly CuratedVoiceModelOption[] = Object.freeze([
  {
    id: DEFAULT_GEMINI_API_LIVE_MODEL,
    provider: 'google',
    label: 'Gemini Live 1',
    note: 'Gemini API 实时语音对话，支持打断和工具调用',
  },
  {
    id: DEFAULT_GOOGLE_LIVE_MODEL,
    provider: 'google',
    label: 'Gemini 4 Live',
    note: '新一代旗舰全双工实时语音对话、低延迟打断与异步工具调用主力',
  },
  {
    id: 'gemini-3.8-live',
    provider: 'google',
    label: 'Gemini 3.8 Live',
    note: '上一代超低延迟全双工语音对话、随时打断与异步工具调用',
  },
  {
    id: 'gemini-3.8-live-extended-thinking',
    provider: 'google',
    label: 'Gemini 3.8 Live Extended Thinking',
    note: '支持后台深度推理与口语过渡词的全双工实时语音模型',
  },
])

export const CURATED_OPENAI_LIVE_MODELS: readonly CuratedVoiceModelOption[] = Object.freeze([
  { id: DEFAULT_OPENAI_VIDEO_LIVE_MODEL, provider: 'openai', label: 'GPT Live 1.2', note: 'OpenAI Live WebRTC' },
  {
    id: DEFAULT_OPENAI_LIVE_MODEL,
    provider: 'openai',
    label: 'GPT Realtime 2.1',
    note: 'OpenAI Realtime GA 旗舰全双工语音对话、打断与工具调用主力',
  },
  {
    id: DEFAULT_OPENAI_TTS_MODEL,
    provider: 'openai',
    label: 'GPT Realtime 2.1 Mini',
    note: 'OpenAI Realtime GA 轻量高速全双工实时通话模型',
  },
])

export const DEEPSEEK_TTS_VOICES: readonly CuratedVoicePersonaOption[] = Object.freeze([
  { id: 'stella', provider: 'deepseek', label: 'Stella', note: '自然清晰女声（默认）' },
  { id: 'tide', provider: 'deepseek', label: 'Tide', note: '沉稳温和男声' },
])

export const GOOGLE_TTS_VOICES: readonly CuratedVoicePersonaOption[] = Object.freeze([
  { id: 'Kore', provider: 'google', label: 'Kore', note: '清澈明亮女声（默认）' },
  { id: 'Puck', provider: 'google', label: 'Puck', note: '明快自然男声' },
  { id: 'Aoede', provider: 'google', label: 'Aoede', note: '温润柔和女声' },
  { id: 'Charon', provider: 'google', label: 'Charon', note: '沉稳知性男声' },
  { id: 'Fenrir', provider: 'google', label: 'Fenrir', note: '浑厚有力男声' },
])

export const OPENAI_TTS_VOICES: readonly CuratedVoicePersonaOption[] = Object.freeze([
  { id: 'marin', provider: 'openai', label: 'Marin', note: '自然流畅主推音色（默认）' },
  { id: 'coral', provider: 'openai', label: 'Coral', note: '温暖亲和音色' },
  { id: 'alloy', provider: 'openai', label: 'Alloy', note: '均衡中性音色' },
  { id: 'sage', provider: 'openai', label: 'Sage', note: '沉静清晰音色' },
  { id: 'verse', provider: 'openai', label: 'Verse', note: '富有表现力音色' },
  { id: 'ash', provider: 'openai', label: 'Ash', note: '干练低沉男声' },
  { id: 'shimmer', provider: 'openai', label: 'Shimmer', note: '轻柔清亮女声' },
])

export type VoiceEndpointProtocol =
  | 'google_vertex_native'
  | 'google_native'
  | 'meta_official'
  | 'qwen_official'
  | 'xai_official'
  | 'doubao_voice_official'
  | 'deepseek_official'
  | 'minimax_official'
  | 'xiaomi_mimo_official'
  | 'openai_official'
  | 'openai_compatible_relay'
  | 'invalid'
  | 'unconfigured'

export interface ClassifiedVoiceEndpoint {
  readonly protocol: VoiceEndpointProtocol
  readonly origin?: string | undefined
  readonly baseUrl?: string | undefined
  readonly realtimeWsUrl?: string | undefined
  readonly asrUrl?: string | undefined
  readonly ttsUrl?: string | undefined
  readonly transcriptionsUrl?: string | undefined
  readonly supportsSpeechToText: boolean
  readonly supportsStreamingStt: boolean
  readonly supportsTextToSpeech: boolean
  readonly supportsLiveVoice: boolean
}

export interface VoiceChannelStatusDto {
  readonly channelId: VoiceChannelId | LocalLiveChannelId
  readonly localLiveModel?: string
  readonly localLiveCapabilities?: import('./localLiveVoice').LocalLiveCapabilities
  readonly configured: boolean
  readonly hasEnabledApiKey: boolean
  readonly baseUrl?: string | undefined
  readonly baseUrlUnavailable?: boolean | undefined
  readonly protocol: VoiceEndpointProtocol
  readonly supportsSpeechToText: boolean
  readonly supportsStreamingStt?: boolean | undefined
  readonly supportsTextToSpeech: boolean
  readonly supportsLiveVoice: boolean
}

export interface SpeechToTextSettingsDto {
  readonly dictationPolicy?: import('./dictationPolicy').DictationPolicy
  readonly execution: SpeechToTextExecutionPreference
  readonly storedExecution?: unknown
  readonly preferenceRecognized: boolean
  readonly channelId?: string | undefined
  readonly streaming?: boolean | undefined
  readonly effectiveStreaming?: boolean | undefined
  readonly recognitionLanguage?: VoiceRecognitionLanguage | undefined
  readonly dictationBufferEnabled?: boolean | undefined
  readonly vocabulary?: readonly string[] | undefined
  readonly googleModel: string
  readonly openaiModel: string
}

export interface TextToSpeechSettingsDto {
  readonly execution: TextToSpeechExecutionPreference
  readonly storedExecution?: unknown
  readonly preferenceRecognized: boolean
  readonly channelId?: string | undefined
  readonly cacheMode?: TextToSpeechCacheMode | undefined
  readonly googleModel: string
  readonly openaiModel: string
  readonly deepseekVoice: string
  readonly minimaxModel?: string
  readonly minimaxVoice?: string
  readonly mimoVoice?: string
  readonly googleVoice: string
  readonly openaiVoice: string
}

export type LiveSpeechEagerness = 'low' | 'medium' | 'high'

export function resolveLiveSpeechEagerness(
  configured: LiveSpeechEagerness | undefined,
  screenReplies: boolean,
): LiveSpeechEagerness {
  if (configured === 'low' || configured === 'medium' || configured === 'high') return configured
  return screenReplies ? 'high' : 'medium'
}
export type LiveMicrophoneNoiseReduction = 'near_field' | 'far_field' | null
// Fixed event names only. Device labels, IDs and media never cross the diagnostic boundary.
export const LIVE_AUDIO_DEVICE_EVENTS = [
  'input_lost', 'input_changed', 'input_reopened', 'input_failed', 'input_signal',
  'input_interrupted', 'input_resumed', 'input_weak', 'input_stalled',
  'output_lost', 'output_changed', 'output_rebound', 'output_failed',
  'mic_muted', 'mic_unmuted',
] as const
// Never send free-form codec strings, names, device IDs or SDP as diagnostics.
export const LIVE_AUDIO_CODECS = ['opus', 'multiopus', 'pcmu', 'pcma', 'g722', 'isac', 'ilbc', 'l16', 'red', 'other'] as const
export interface LiveAudioCaptureStats {
  micSampleRate?: number
  micChannels?: number
  micSampleSize?: number
  contextSampleRate?: number
  echoCancellation?: boolean
  noiseSuppression?: boolean
  autoGainControl?: boolean
}

export interface LiveAudioEncodingStats {
  codec?: typeof LIVE_AUDIO_CODECS[number]
  rtpClockHz?: number
  codecChannels?: number
  opusStereo?: boolean
  trackSampleRate?: number
  trackChannels?: number
  payloadKbps?: number
}

/** Shared cadence for audio health samples. */
export const LIVE_RTC_SAMPLE_MS = 5_000
/** Existing grace period for a Live hangup, independent of microphone release. */
export const LIVE_HANGUP_SETTLE_MS = 2_500

export type LiveMediaRequest = { callId: string } & (
  | { type: 'reply-mode'; screenReplies: boolean }
  | { type: 'audio-device'; event: typeof LIVE_AUDIO_DEVICE_EVENTS[number] }
  | { type: 'audio-capture'; capture: LiveAudioCaptureStats }
  | { type: 'truncate'; playbackId: number; playedMs: number }
  | { type: 'rtc-open' | 'rtc-video' }
  | { type: 'offer'; sdp: string; drainOnHangup?: boolean }
  | { type: 'microphone'; noiseReduction: LiveMicrophoneNoiseReduction }
  | { type: 'rtc'; event: unknown; elapsedMs?: number; micIdleMs?: number; micSilent?: boolean; receivedAt?: number }
  | {
    type: 'rtc-audio-stats'
    source: 'mic' | 'mix' | 'none'
    micEnabled: boolean
    micPeak: number
    mixRunning: boolean | null
    packetsSent: number | null
    totalAudioEnergy: number | null
    packetsLost: number | null
    roundTripMs?: number
    sendQueueMs?: number
    micWithoutTranscriptMs?: number
    /** Local meter sample freshness and observed quiet interval, independent of provider captions. */
    micSampleAgeMs?: number
    micIdleMs?: number
    encoding?: LiveAudioEncodingStats
    recoveredReason?: 'clock_frozen' | 'zero_uplink_energy'
  }
  | { type: 'rtc-video-stats'; stats: Record<string, number> }
  /** While replacing a source, discard pending pictures but keep the current model connected. */
  | { type: 'audio-only'; switchingSource?: true }
  | { type: 'frame'; data: string; changes?: string }
)
export interface LiveMediaResponse {
  model?: string
  sdp?: string
  command?: Record<string, unknown>
  /** A successful task receipt may yield the floor if speech resumes during IPC. Never sent to the provider. */
  optionalAcknowledgement?: true
  /** Frame was early. Sample the current source again when the transport is ready. */
  frameRetryMs?: number
}
export interface LiveVoiceSnapshot {
  readonly shareAudioEnabled: boolean
  readonly shareAudioWindowId?: string | undefined
}
export type LiveVideoSource = {
  kind: 'screen' | 'browser' | 'window' | 'camera'
  id: string
  name: string
  primary?: boolean
  thumbnailDataUrl?: string
}

export type VoiceMediaPermissionKind = 'microphone' | 'camera' | 'screen'
export type VoiceMediaAccessState = 'not-determined' | 'granted' | 'denied' | 'restricted' | 'unknown'
export type VoiceMediaPermissionsRequestDto =
  | { readonly action: 'status' }
  | { readonly action: 'request'; readonly media: 'microphone' | 'camera' }
  | { readonly action: 'arm-camera-preview' }
  | { readonly action: 'open-system-settings'; readonly media: VoiceMediaPermissionKind }

export interface VoiceMediaPermissionsStatusDto {
  readonly platform: string
  readonly microphone: VoiceMediaAccessState
  readonly camera: VoiceMediaAccessState
  readonly screen: VoiceMediaAccessState
  readonly granted?: boolean | undefined
}

/** One deployment, not a global override for every provider serving this ID. */
export interface LiveModelProfile extends Pick<LocalLiveRoute, 'model' | 'protocol' | 'video' | 'toolMode'> {
  channelId: string
  providerId?: string
  maxVideoFps?: number
  maxVideoLongEdge?: number
}

export interface LiveVoiceSettingsDto {
  readonly modelProfiles?: readonly LiveModelProfile[]
  readonly localRoutes?: Readonly<Record<string, LocalLiveRoute>>
  readonly qwenModel?: string
  readonly doubaoVoiceModel?: string
  /** Omission keeps the session agent as the delegation target. */
  readonly metaResponsesModel?: string
  readonly metaResponsesWebSearch?: boolean
  readonly videoModel?: string
  readonly voiceAutoStartVideo?: boolean | undefined
  readonly videoSharePolicy?: LiveVideoSharePolicy | undefined
  readonly interactionReasoningMode?: LiveInteractionReasoningMode | undefined
  readonly speechEagerness?: LiveSpeechEagerness
  readonly execution: LiveVoiceExecutionPreference
  readonly storedExecution?: unknown
  readonly preferenceRecognized: boolean
  readonly channelId?: string | undefined
  readonly transcriptMode?: LiveVoiceTranscriptMode | undefined
  readonly recordingScope?: LiveVoiceRecordingScope | undefined
  readonly recordVideo?: boolean | undefined
  readonly recordingMode?: LiveVoiceRecordingMode | undefined
  readonly googleModel: string
  readonly openaiModel: string
  readonly googleVoice: string
  readonly openaiVoice: string
}

export interface LiveCallRoute {
  readonly channelId: LiveVoiceProviderId | 'google-vertex'
  readonly model: string
}

export interface VoiceSettingsSnapshotDto {
  /** A missing slot has no eligible target. Never substitute another enabled model. */
  readonly liveCallModels?: readonly (LiveCallRoute & {
    readonly fixedVoice: boolean
    readonly automaticVoice: boolean
    /** Can receive live frames on this connection, including when used for audio. */
    readonly video: boolean
    /** A dedicated, automatically eligible video target when no video model is configured. */
    readonly defaultVideo?: boolean
    readonly capabilities?: LocalLiveCapabilities
  })[]
  /** Eligibility of built-in automatic routes, independent of fixed session or plugin choices. */
  readonly automaticAvailability?: Readonly<{ stt: boolean; tts: boolean; live: boolean }>
  readonly automaticByChannel?: Readonly<Record<string, { stt: boolean; live: boolean }>>
  readonly microphoneDeviceId?: string | undefined
  readonly cameraDeviceId?: string | undefined
  readonly speechToText: SpeechToTextSettingsDto
  readonly textToSpeech: TextToSpeechSettingsDto
  readonly live?: LiveVoiceSettingsDto | undefined
  readonly channels: Readonly<Record<Exclude<VoiceChannelId, 'meta_muse' | RealtimeChannel | SpeechChannel>, VoiceChannelStatusDto> & Partial<Record<'meta_muse' | RealtimeChannel | SpeechChannel | LocalLiveChannelId, VoiceChannelStatusDto>>>
}

export interface VoiceSettingsUpdatePayload {
  readonly microphoneDeviceId?: string | null | undefined
  readonly cameraDeviceId?: string | null | undefined
  readonly speechToText?: {
    readonly dictationPolicy?: import('./dictationPolicy').DictationPolicy
    readonly previousDictationPolicy?: import('./dictationPolicy').DictationPolicy
    readonly execution?: SpeechToTextExecutionPreference | undefined
    readonly channelId?: string | null | undefined
    readonly streaming?: boolean | undefined
    readonly recognitionLanguage?: VoiceRecognitionLanguage | undefined
    readonly dictationBufferEnabled?: boolean | undefined
    readonly vocabulary?: readonly string[] | undefined
    readonly googleModel?: string | undefined
    readonly openaiModel?: string | undefined
  } | undefined
  readonly textToSpeech?: {
    readonly execution?: TextToSpeechExecutionPreference | undefined
    readonly channelId?: string | null | undefined
    readonly cacheMode?: TextToSpeechCacheMode | undefined
    readonly googleModel?: string | undefined
    readonly openaiModel?: string | undefined
    readonly deepseekVoice?: string | undefined
    readonly minimaxModel?: string
    readonly minimaxVoice?: string
    readonly mimoVoice?: string
    readonly googleVoice?: string | undefined
    readonly openaiVoice?: string | undefined
  } | undefined
  readonly live?: {
    readonly modelProfile?: LiveModelProfile & { remove?: boolean }
    readonly localRoutes?: Readonly<Record<string, LocalLiveRouteUpdate>>
    readonly metaResponsesModel?: string | null
    readonly metaResponsesWebSearch?: boolean
    readonly videoModel?: string | null
    readonly voiceAutoStartVideo?: boolean | undefined
    readonly videoSharePolicy?: LiveVideoSharePolicy | undefined
    readonly interactionReasoningMode?: LiveInteractionReasoningMode | undefined
    readonly speechEagerness?: LiveSpeechEagerness | null
    readonly execution?: LiveVoiceExecutionPreference | undefined
    readonly qwenModel?: string
    readonly doubaoVoiceModel?: string
    readonly channelId?: string | null | undefined
    readonly transcriptMode?: LiveVoiceTranscriptMode | undefined
    readonly recordingScope?: LiveVoiceRecordingScope | undefined
    readonly recordVideo?: boolean | undefined
    readonly recordingMode?: LiveVoiceRecordingMode | undefined
    readonly googleModel?: string | undefined
    readonly openaiModel?: string | undefined
    readonly googleVoice?: string | undefined
    readonly openaiVoice?: string | undefined
  } | undefined
}

export type LiveVoiceStatus =
  | 'connecting'
  | 'ready'
  | 'standby'
  | 'listening'
  | 'speaking'
  | 'thinking'
  | 'ended'
  | 'error'

export type LiveVoiceDelegatedTaskStatus =
  | 'idle'
  | 'working'
  | 'waiting_approval'
  | 'waiting_question'
  | 'completed'
  | 'failed'
  | 'cancelled'

export interface LiveVoiceSessionAgentRouteHint {
  readonly speedTier?: import('../providers/modelSpeedTier').ModelSpeedTier | undefined
  readonly apiProvider?: string | undefined
  readonly model?: string | undefined
  readonly modelLabel?: string | undefined
  readonly providerLabel?: string | undefined
  readonly thinkingTier?: string | undefined
}

export interface LiveVoiceStartRequestDto {
  /** Direct calls keep the configured route. The two-mode picker carries this preference in callChoice. */
  readonly screenReplies?: boolean
  /** The composer shows a resolved target. Check it again against the session at dial time. */
  readonly callChoice?: LiveCallRoute & { readonly mode: 'audio' | 'video'; readonly screenReplies?: boolean }
  /** Optional screen or window explicitly chosen in LiveCallPicker for direct one-click start. */
  readonly initialVideoSource?: LiveVideoSource | undefined
  readonly privateInput?: boolean
  /** Cancellation handle for an outbound call until the Host returns its callId. */
  readonly callAttemptId?: string
  readonly secretaryAttemptId?: string
  readonly openingMessage?: string | undefined
  readonly forceReplace?: boolean
  readonly mode?: 'call' | 'conversation' | 'dictation' | undefined
  readonly sessionId?: string | null | undefined
  readonly workspacePath?: string | null | undefined
  readonly provider?: LiveVoiceProviderId | undefined
  readonly model?: string | undefined
  readonly voice?: string | undefined
  readonly systemPrompt?: string | undefined
  readonly sessionAgentRoute?: LiveVoiceSessionAgentRouteHint | undefined
}

export interface LiveVoiceStartResultDto {
  readonly videoLimits?: Pick<LiveModelProfile, 'maxVideoFps' | 'maxVideoLongEdge'>
  readonly textOnly?: boolean
  readonly videoAvailable?: boolean
  readonly initialVideoToken?: string
  /** Capture candidates for an audio-paced local adapter. Does not grant video access. */
  readonly localVideoCandidateFps?: number
  /** This local duplex connection accepts a current image plus a historical change sheet. */
  readonly localVideoChanges?: boolean
  readonly duplexRtc?: boolean
  readonly activeOwner?: import('../live/identity').LivePerceptionOwnerIdentity
  readonly retryAt?: number
  readonly ok: boolean
  readonly callId?: string | undefined
  readonly provider?: LiveVoiceProviderId | undefined
  readonly channelId?: string | undefined
  readonly model?: string | undefined
  readonly voice?: string | undefined
  readonly inputSampleRate?: number | undefined
  readonly outputSampleRate?: number | undefined
  readonly recordingScope?: LiveVoiceRecordingScope | undefined
  readonly recordVideo?: boolean | undefined
  readonly recordingMode?: LiveVoiceRecordingMode | undefined
  readonly reasonCode?: string | undefined
  readonly error?: string | undefined
}

export interface LiveVoiceModalityTokens {
  readonly text?: number | undefined
  readonly audio?: number | undefined
  readonly image?: number | undefined
  readonly video?: number | undefined
}

export interface LiveVoiceResponseUsageMetadata {
  readonly responseSequence: number
  readonly connectionSequence?: number | undefined
  readonly responseId?: string | undefined
  readonly status?: string | undefined
  readonly inputTokens?: number | undefined
  readonly outputTokens?: number | undefined
  readonly totalTokens?: number | undefined
  readonly cachedInputTokens?: number | undefined
  readonly reasoningTokens?: number | undefined
  readonly toolUseInputTokens?: number | undefined
  readonly inputModalities?: LiveVoiceModalityTokens | undefined
  readonly cachedInputModalities?: LiveVoiceModalityTokens | undefined
  readonly outputModalities?: LiveVoiceModalityTokens | undefined
}

export interface LiveVoiceCallTurnUsageMetadata {
  readonly inputTokens?: number | undefined
  readonly outputTokens?: number | undefined
  readonly totalTokens?: number | undefined
  readonly cachedInputTokens?: number | undefined
  readonly cacheMeasuredInputTokens?: number | undefined
  readonly reasoningTokens?: number | undefined
  readonly toolUseInputTokens?: number | undefined
  readonly inputModalities?: LiveVoiceModalityTokens | undefined
  readonly cachedInputModalities?: LiveVoiceModalityTokens | undefined
  readonly outputModalities?: LiveVoiceModalityTokens | undefined
  readonly responses?: readonly LiveVoiceResponseUsageMetadata[] | undefined
}

/** Host completion summaries, not utterances. They have no recording/audio span. */
export interface LiveVoiceTaskResult {
  readonly requestId: string
  readonly status: 'completed' | 'failed' | 'cancelled'
  readonly summary: string
}

export interface LiveVoiceCallTurnMetadata {
  readonly schemaVersion: 1
  readonly callId: string
  readonly turnIndex: number
  readonly callStartedAt?: number | undefined
  readonly channelBadge?: string | undefined
  readonly delegated?: boolean | undefined
  readonly unverifiedInput?: boolean
  readonly syntheticUserPlaceholder?: boolean | undefined
  readonly syntheticAssistantPlaceholder?: boolean | undefined
  readonly taskResults?: readonly LiveVoiceTaskResult[]
  readonly usage?: LiveVoiceCallTurnUsageMetadata | undefined
}

export interface LiveVoiceRecordingSpanDto {
  readonly role: 'user' | 'assistant'
  readonly turnIndex: number
  readonly startMs: number
  readonly endMs: number
  readonly text?: string | undefined
  readonly peaks?: readonly number[] | undefined
}

export interface LiveVideoSegment {
  readonly index: number
  readonly sourceKind: 'camera' | 'window' | 'screen' | 'tab'
  readonly title: string
  readonly startOffsetMs: number
  readonly durationMs: number
  readonly mimeType: string
  readonly byteLength: number
}

export interface LiveVideoSegmentSaveRequest extends Omit<LiveVideoSegment, 'byteLength'> {
  readonly sessionId: string
  readonly callId: string
  readonly mode: LiveVoiceRecordingMode
  readonly bytes: Uint8Array
}

export interface LiveVideoSegmentPreview extends LiveVideoSegment {
  readonly url: string
}

export interface LiveVoiceRecordingSaveRequestDto {
  readonly sessionId: string
  readonly callId: string
  readonly mimeType: string
  readonly audioBase64: string
  readonly durationMs: number
  readonly recordingScope: LiveVoiceRecordingScope
  readonly mode?: LiveVoiceRecordingMode | undefined
  readonly spans: readonly LiveVoiceRecordingSpanDto[]
}

export interface LiveVoiceRecordingSaveResultDto {
  readonly ok: boolean
  readonly byteLength?: number | undefined
  readonly error?: string | undefined
}

export interface LiveVoiceRecordingLoadRequestDto {
  readonly sessionId: string
  readonly callId: string
  readonly includeAudio?: boolean | undefined
}

export interface LiveVoiceRecordingLoadResultDto {
  readonly videoSegments?: readonly LiveVideoSegmentPreview[] | undefined
  readonly ok: boolean
  readonly found: boolean
  readonly hasAudio?: boolean | undefined
  readonly mimeType?: string | undefined
  readonly audioBase64?: string | undefined
  readonly durationMs?: number | undefined
  readonly recordingScope?: LiveVoiceRecordingScope | undefined
  readonly spans?: readonly LiveVoiceRecordingSpanDto[] | undefined
  readonly error?: string | undefined
}

export interface LiveVoiceRecordingDeleteRequestDto {
  readonly sessionId: string
  readonly callId?: string | undefined
}

export interface LiveVoiceAudioChunkDto {
  readonly callId: string
  readonly pcmBase64: string
  readonly sampleRate: number
  /** End of this microphone packet on the local recording clock. */
  readonly recordingEndMs?: number
}

export interface LiveVoiceControlDto {
  readonly secretaryError?: string
  readonly callId: string
}

export interface DictationFinishResult {
  readonly status: 'complete' | 'unknown' | 'cancelled'
  readonly text: string
  readonly revisions?: readonly string[]
  readonly reason?: string
}

interface DictationSegment {
  readonly text: string
  readonly itemId?: string | undefined
  readonly previousItemId?: string | null | undefined
  readonly order?: number | undefined
}

/** Reorder snapshots by server predecessor, then join word boundaries without splitting Chinese phrases. */
export function joinDictationSegments(items: readonly DictationSegment[]): string {
  const byId = new Map(items.map(item => [item.itemId, item]))
  const seen = new Set<DictationSegment>()
  let text = ''
  for (const item of [...items].sort((a, b) => (a.order ?? 0) - (b.order ?? 0))) {
    let next: DictationSegment | undefined = item
    const ancestors: DictationSegment[] = []
    while (next && !seen.has(next)) {
      seen.add(next)
      ancestors.push(next)
      next = next.previousItemId ? byId.get(next.previousItemId) : undefined
    }
    for (const segment of ancestors.reverse()) {
      const part = segment.text.trim()
      if (!part) continue
      if (/[\p{Script=Latin}\d,;:!?)]$/u.test(text) && /^[\p{Script=Latin}\d(]/u.test(part)) text += ' '
      text += part
    }
  }
  return text
}

export interface LiveGuidePatch {
  readonly key: string
  readonly png?: string
  readonly box?: readonly [number, number, number, number]
}

export type LiveVoiceEventDto = { readonly afterAudio?: number } & (
  | { readonly type: 'reply_mode'; readonly callId: string; readonly screenReplies: boolean }
  | { readonly type: 'local_tools_unavailable'; readonly callId: string; readonly conversationOnly?: boolean }
  | { readonly type: 'video_available'; readonly callId: string; readonly available: boolean }
  | { readonly type: 'guide_patch'; readonly callId: string; readonly patch: LiveGuidePatch }
  | { readonly type: 'refresh_frame'; readonly callId: string; readonly requestId: string }
  | { readonly type: 'share_audio'; readonly callId: string; readonly enabled: boolean; readonly windowId?: string | undefined }
  | { readonly type: 'watch_audio'; readonly callId: string; readonly pcmBase64: string | null; readonly sampleRate?: number }
  | { readonly type: 'rtc_command'; readonly callId: string; readonly command: Record<string, unknown> }
  | {
      readonly type: 'status'
      readonly callId: string
      readonly status: LiveVoiceStatus
      readonly endedAt?: number
      readonly detail?: string | undefined
      readonly reasonCode?: string | undefined
    }
  | {
      readonly type: 'audio_out'
      readonly callId: string
      readonly playbackId?: number
      readonly pcmBase64: string
      readonly sampleRate: number
    }
  | {
      readonly type: 'interrupted'
      readonly callId: string
    }
  | {
      readonly type: 'transcript'
      readonly callId: string
      readonly role: 'user' | 'assistant'
      readonly unverified?: boolean
      readonly text: string
      readonly final: boolean
      readonly itemId?: string | undefined
      /** Dictation text is always the full current item, even on append-only transports. */
      readonly previousItemId?: string | null | undefined
      readonly order?: number | undefined
      readonly revision?: number | undefined
      readonly startMs?: number | undefined
      readonly endMs?: number | undefined
      readonly itemSource?: 'provider' | 'local'
    }
  | {
      readonly type: 'tool_call'
      readonly callId: string
      readonly callKey: string
      readonly toolName: string
      readonly status: 'running' | 'completed' | 'failed'
      readonly summary?: string | undefined
    }
  | {
      readonly type: 'turn_sealed'
      readonly callId: string
      readonly turnIndex: number
      readonly unverifiedInput?: boolean
      /** Presence opts into exact pairing. Missing sides must not consume another turn's audio. */
      readonly recording?: {
        readonly user?: { readonly startMs: number; readonly endMs: number }
        readonly playbackId?: number
      }
      readonly userText: string
      readonly assistantText: string
      readonly delegated?: boolean | undefined
      readonly autonomous?: boolean | undefined
    }
  | {
      readonly type: 'turn_persisted'
      readonly callId: string
      readonly sessionId: string
      readonly turnIndex?: number | undefined
      readonly userText: string
      readonly assistantText: string
    }
  | {
      readonly type: 'remote_hangup_requested'
      readonly callId: string
      readonly reason?: string | undefined
    }
  | {
      readonly type: 'delegation_status'
      readonly callId: string
      readonly sessionId: string
      readonly status: LiveVoiceDelegatedTaskStatus
      readonly detail?: string | undefined
    }
)

/** Both the draft owner and recording cleanup must agree on what makes a call nonempty. */
export function hasLiveCallActivity(event: LiveVoiceEventDto): boolean {
  switch (event.type) {
    case 'turn_sealed':
    case 'turn_persisted':
      return Boolean(event.userText.trim() || event.assistantText.trim())
    case 'tool_call':
      return event.toolName !== 'remain_silent' && event.toolName !== 'end_voice_call'
    case 'delegation_status':
      return event.status !== 'idle'
    default:
      return false
  }
}

export interface VoiceTranscribeRequestDto {
  readonly sessionAgentRoute?: Pick<LiveVoiceSessionAgentRouteHint, 'apiProvider'>
  readonly transcriptionId?: string
  readonly secretaryDictation?: boolean
  readonly workspacePath?: string | null | undefined
  readonly privateInput?: boolean
  readonly timestamps?: 'none' | 'segment' | 'word'
  readonly channelId?: string
  readonly audioBase64: string
  readonly mimeType: string
  readonly fileName?: string | undefined
  readonly sessionId?: string | null | undefined
  readonly language?: string | undefined
  readonly prompt?: string | undefined
  readonly provider?: VoiceProviderId | undefined
  readonly model?: string | undefined
}

export interface VoiceTranscribeResultDto {
  readonly retryAt?: number
  readonly words?: readonly { readonly word: string; readonly startMs: number; readonly endMs: number; readonly speaker?: string }[]
  readonly segments?: readonly { readonly text: string; readonly startMs: number; readonly endMs: number; readonly speaker?: string }[]
  readonly acousticEvents?: readonly { readonly kind: string; readonly startMs?: number; readonly endMs?: number }[]
  readonly ok: boolean
  readonly text: string
  readonly provider?: VoiceProviderId | undefined
  readonly channelId?: string | undefined
  readonly model?: string | undefined
  readonly durationMs?: number | undefined
  readonly reasonCode?: string | undefined
  readonly error?: string | undefined
}

export interface VoiceSynthesizeRequestDto {
  readonly sessionAgentRoute?: Pick<LiveVoiceSessionAgentRouteHint, 'apiProvider'>
  readonly channelId?: string
  readonly speed?: number
  readonly voiceProfileId?: string
  readonly referenceAudioPath?: string
  readonly referenceText?: string
  readonly text: string
  readonly sessionId?: string | null | undefined
  readonly provider?: VoiceProviderId | undefined
  readonly model?: string | undefined
  readonly voice?: string | undefined
}

export interface VoiceSynthesizeResultDto {
  readonly retryAt?: number
  readonly wordTimings?: readonly { readonly word: string; readonly startMs: number; readonly endMs: number }[]
  readonly ok: boolean
  readonly audioBase64?: string | undefined
  readonly mimeType?: string | undefined
  readonly provider?: VoiceProviderId | undefined
  readonly channelId?: string | undefined
  readonly model?: string | undefined
  readonly voice?: string | undefined
  readonly cached?: boolean | undefined
  readonly reasonCode?: string | undefined
  readonly error?: string | undefined
}

export type DictationRecordingStatus = 'transcribed' | 'failed' | 'saved'

export interface DictationRecordingItemDto {
  readonly revision?: string
  readonly scopeDigest?: string
  readonly workspacePath?: string
  readonly id: string
  readonly createdAt: number
  readonly durationMs: number
  readonly byteLength: number
  readonly mimeType: string
  readonly sessionId?: string | undefined
  readonly status: DictationRecordingStatus
  readonly transcript?: string | undefined
  readonly error?: string | undefined
  readonly provider?: VoiceProviderId | undefined
  readonly model?: string | undefined
}

export interface DictationRecordingSaveRequestDto {
  readonly workspacePath?: string | null | undefined
  readonly privateInput?: boolean
  readonly id?: string | undefined
  readonly audioBase64?: string | undefined
  readonly mimeType?: string | undefined
  readonly durationMs?: number | undefined
  readonly sessionId?: string | null | undefined
  readonly status?: DictationRecordingStatus | undefined
  readonly transcript?: string | undefined
  readonly error?: string | undefined
  readonly provider?: VoiceProviderId | undefined
  readonly model?: string | undefined
}

export interface DictationRecordingSaveResultDto {
  readonly ok: boolean
  readonly item?: DictationRecordingItemDto | undefined
  readonly error?: string | undefined
}

export interface DictationRecordingListResultDto {
  readonly unavailableCount?: number
  readonly ok: boolean
  readonly items: readonly DictationRecordingItemDto[]
  readonly totalBytes: number
  readonly error?: string | undefined
}

export interface DictationRecordingLoadRequestDto {
  readonly id: string
}

export interface DictationRecordingLoadResultDto {
  readonly ok: boolean
  readonly found: boolean
  readonly item?: DictationRecordingItemDto | undefined
  readonly audioBase64?: string | undefined
  readonly mimeType?: string | undefined
  readonly error?: string | undefined
}

export interface DictationRecordingRetranscribeRequestDto {
  readonly id: string
  readonly sessionId?: string | null | undefined
}

export interface DictationRecordingRetranscribeResultDto {
  readonly temporary?: boolean
  readonly ok: boolean
  readonly item?: DictationRecordingItemDto | undefined
  readonly text: string
  readonly provider?: VoiceProviderId | undefined
  readonly channelId?: string | undefined
  readonly model?: string | undefined
  readonly error?: string | undefined
}

export interface DictationRecordingDeleteRequestDto {
  readonly id?: string | undefined
  readonly all?: boolean | undefined
}

export interface DictationRecordingDeleteResultDto {
  readonly ok: boolean
  readonly deletedCount: number
  readonly error?: string | undefined
}

export function isVoiceProviderId(value: unknown): value is VoiceProviderId {
  return typeof value === 'string' && (VOICE_PROVIDER_IDS as readonly string[]).includes(value)
}

export function isLiveVoiceProviderId(value: unknown): value is LiveVoiceProviderId {
  return isLocalLiveChannelId(value) || typeof value === 'string' && (LIVE_VOICE_PROVIDER_IDS as readonly string[]).includes(value)
}

export function normalizeSpeechToTextExecutionPreference(
  value: unknown,
): SpeechToTextExecutionPreference | undefined {
  return typeof value === 'string'
    && ((SPEECH_TO_TEXT_EXECUTION_PREFERENCES as readonly string[]).includes(value) || isCustomModalityChannelId(value))
    ? (value as SpeechToTextExecutionPreference)
    : undefined
}

export function resolveSpeechToTextExecutionPreference(
  value: unknown,
  fallback: SpeechToTextExecutionPreference = 'auto',
): SpeechToTextExecutionPreference {
  return normalizeSpeechToTextExecutionPreference(value) ?? fallback
}

export function normalizeTextToSpeechExecutionPreference(
  value: unknown,
): TextToSpeechExecutionPreference | undefined {
  return typeof value === 'string'
    && ((TEXT_TO_SPEECH_EXECUTION_PREFERENCES as readonly string[]).includes(value) || isCustomModalityChannelId(value))
    ? (value as TextToSpeechExecutionPreference)
    : undefined
}

export function resolveTextToSpeechExecutionPreference(
  value: unknown,
  fallback: TextToSpeechExecutionPreference = 'auto',
): TextToSpeechExecutionPreference {
  return normalizeTextToSpeechExecutionPreference(value) ?? fallback
}

export function normalizeTextToSpeechCacheMode(
  value: unknown,
): TextToSpeechCacheMode | undefined {
  return typeof value === 'string'
    && (TEXT_TO_SPEECH_CACHE_MODES as readonly string[]).includes(value)
    ? (value as TextToSpeechCacheMode)
    : undefined
}

export function resolveTextToSpeechCacheMode(
  value: unknown,
  fallback: TextToSpeechCacheMode = DEFAULT_TEXT_TO_SPEECH_CACHE_MODE,
): TextToSpeechCacheMode {
  return normalizeTextToSpeechCacheMode(value) ?? fallback
}

export function normalizeLiveVoiceExecutionPreference(
  value: unknown,
): LiveVoiceExecutionPreference | undefined {
  return typeof value === 'string'
    && ((LIVE_VOICE_EXECUTION_PREFERENCES as readonly string[]).includes(value) || isLocalLiveChannelId(value))
    ? (value as LiveVoiceExecutionPreference)
    : undefined
}

export function resolveLiveVoiceExecutionPreference(
  value: unknown,
  fallback: LiveVoiceExecutionPreference = 'auto',
): LiveVoiceExecutionPreference {
  return normalizeLiveVoiceExecutionPreference(value) ?? fallback
}

export function normalizeLiveVoiceTranscriptMode(
  value: unknown,
): LiveVoiceTranscriptMode | undefined {
  return typeof value === 'string'
    && (LIVE_VOICE_TRANSCRIPT_MODES as readonly string[]).includes(value)
    ? (value as LiveVoiceTranscriptMode)
    : undefined
}

export function resolveLiveVoiceTranscriptMode(
  value: unknown,
  fallback: LiveVoiceTranscriptMode = DEFAULT_LIVE_VOICE_TRANSCRIPT_MODE,
): LiveVoiceTranscriptMode {
  return normalizeLiveVoiceTranscriptMode(value) ?? fallback
}

export function normalizeLiveVoiceRecordingScope(
  value: unknown,
): LiveVoiceRecordingScope | undefined {
  return typeof value === 'string'
    && (LIVE_VOICE_RECORDING_SCOPES as readonly string[]).includes(value)
    ? (value as LiveVoiceRecordingScope)
    : undefined
}

export function resolveLiveVoiceRecordingScope(
  value: unknown,
  fallback: LiveVoiceRecordingScope = DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
): LiveVoiceRecordingScope {
  return normalizeLiveVoiceRecordingScope(value) ?? fallback
}

export function normalizeLiveVoiceRecordingMode(
  value: unknown,
): LiveVoiceRecordingMode | undefined {
  return typeof value === 'string'
    && (LIVE_VOICE_RECORDING_MODES as readonly string[]).includes(value)
    ? (value as LiveVoiceRecordingMode)
    : undefined
}

export function resolveLiveVoiceRecordingMode(
  value: unknown,
  fallback: LiveVoiceRecordingMode = DEFAULT_LIVE_VOICE_RECORDING_MODE,
): LiveVoiceRecordingMode {
  return normalizeLiveVoiceRecordingMode(value) ?? fallback
}

export function normalizeLiveVideoSharePolicy(
  value: unknown,
): LiveVideoSharePolicy | undefined {
  return typeof value === 'string'
    && (LIVE_VIDEO_SHARE_POLICIES as readonly string[]).includes(value)
    ? (value as LiveVideoSharePolicy)
    : undefined
}

export function resolveLiveVideoSharePolicy(
  value: unknown,
  fallback: LiveVideoSharePolicy = DEFAULT_LIVE_VIDEO_SHARE_POLICY,
): LiveVideoSharePolicy {
  return normalizeLiveVideoSharePolicy(value) ?? fallback
}

export function normalizeLiveInteractionReasoningMode(
  value: unknown,
): LiveInteractionReasoningMode | undefined {
  if (value === 'preserve') return 'inherit'
  return typeof value === 'string'
    && (LIVE_INTERACTION_REASONING_MODES as readonly string[]).includes(value)
    ? (value as LiveInteractionReasoningMode)
    : undefined
}

export function resolveLiveInteractionReasoningMode(
  value: unknown,
  fallback: LiveInteractionReasoningMode = DEFAULT_LIVE_INTERACTION_REASONING_MODE,
): LiveInteractionReasoningMode {
  return normalizeLiveInteractionReasoningMode(value) ?? fallback
}

function readNonNegativeSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined
}

function readPositiveSafeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1
    ? value
    : undefined
}

function readBoundedCleanString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength || trimmed.includes('\0')) return undefined
  return trimmed
}

function readLiveVoiceModalityTokens(value: unknown): LiveVoiceModalityTokens | undefined {
  const record = metadataRecord(value)
  if (!record) return undefined
  const text = readNonNegativeSafeInt(record.text)
  const audio = readNonNegativeSafeInt(record.audio)
  const image = readNonNegativeSafeInt(record.image)
  const video = readNonNegativeSafeInt(record.video)
  if (text === undefined && audio === undefined && image === undefined && video === undefined) {
    return undefined
  }
  return {
    ...(text !== undefined ? { text } : {}),
    ...(audio !== undefined ? { audio } : {}),
    ...(image !== undefined ? { image } : {}),
    ...(video !== undefined ? { video } : {}),
  }
}

function readLiveVoiceResponseUsageMetadata(
  value: unknown,
): LiveVoiceResponseUsageMetadata | undefined {
  const record = metadataRecord(value)
  if (!record) return undefined
  const responseSequence = readPositiveSafeInt(record.responseSequence)
  if (responseSequence === undefined) return undefined
  const connectionSequence = readPositiveSafeInt(record.connectionSequence)
  const responseId = readBoundedCleanString(record.responseId, 256)
  const status = readBoundedCleanString(record.status, 64)
  const inputTokens = readNonNegativeSafeInt(record.inputTokens)
  const outputTokens = readNonNegativeSafeInt(record.outputTokens)
  const totalTokens = readNonNegativeSafeInt(record.totalTokens)
  const cachedInputTokens = readNonNegativeSafeInt(record.cachedInputTokens)
  const reasoningTokens = readNonNegativeSafeInt(record.reasoningTokens)
  const toolUseInputTokens = readNonNegativeSafeInt(record.toolUseInputTokens)
  const inputModalities = readLiveVoiceModalityTokens(record.inputModalities)
  const cachedInputModalities = readLiveVoiceModalityTokens(record.cachedInputModalities)
  const outputModalities = readLiveVoiceModalityTokens(record.outputModalities)
  if (
    inputTokens === undefined
    && outputTokens === undefined
    && totalTokens === undefined
    && cachedInputTokens === undefined
    && reasoningTokens === undefined
    && toolUseInputTokens === undefined
    && !inputModalities
    && !cachedInputModalities
    && !outputModalities
  ) {
    return undefined
  }
  return {
    responseSequence,
    ...(connectionSequence !== undefined ? { connectionSequence } : {}),
    ...(responseId !== undefined ? { responseId } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(toolUseInputTokens !== undefined ? { toolUseInputTokens } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(cachedInputModalities ? { cachedInputModalities } : {}),
    ...(outputModalities ? { outputModalities } : {}),
  }
}

function mergeModalityBuckets(
  items: readonly (LiveVoiceModalityTokens | undefined)[],
): LiveVoiceModalityTokens | undefined {
  let text: number | undefined
  let audio: number | undefined
  let image: number | undefined
  let video: number | undefined
  for (const item of items) {
    if (!item) continue
    if (item.text !== undefined) text = (text ?? 0) + item.text
    if (item.audio !== undefined) audio = (audio ?? 0) + item.audio
    if (item.image !== undefined) image = (image ?? 0) + item.image
    if (item.video !== undefined) video = (video ?? 0) + item.video
  }
  if (text === undefined && audio === undefined && image === undefined && video === undefined) {
    return undefined
  }
  return {
    ...(text !== undefined ? { text } : {}),
    ...(audio !== undefined ? { audio } : {}),
    ...(image !== undefined ? { image } : {}),
    ...(video !== undefined ? { video } : {}),
  }
}

export function summarizeLiveVoiceTurnResponsesUsage(
  rawResponses: readonly LiveVoiceResponseUsageMetadata[],
): LiveVoiceCallTurnUsageMetadata | undefined {
  const responses = rawResponses
    .map((entry) => readLiveVoiceResponseUsageMetadata(entry))
    .filter((entry): entry is LiveVoiceResponseUsageMetadata => entry !== undefined)
  if (responses.length === 0) return undefined

  let inputTokens: number | undefined
  let outputTokens: number | undefined
  let totalTokens: number | undefined
  let reasoningTokens: number | undefined
  let toolUseInputTokens: number | undefined
  let pairedCachedSum = 0
  let pairedInputSum = 0
  let pairedCount = 0

  for (const resp of responses) {
    if (resp.inputTokens !== undefined) inputTokens = (inputTokens ?? 0) + resp.inputTokens
    if (resp.outputTokens !== undefined) outputTokens = (outputTokens ?? 0) + resp.outputTokens
    if (resp.totalTokens !== undefined) totalTokens = (totalTokens ?? 0) + resp.totalTokens
    if (resp.reasoningTokens !== undefined) reasoningTokens = (reasoningTokens ?? 0) + resp.reasoningTokens
    if (resp.toolUseInputTokens !== undefined) {
      toolUseInputTokens = (toolUseInputTokens ?? 0) + resp.toolUseInputTokens
    }
    if (
      resp.inputTokens !== undefined
      && resp.cachedInputTokens !== undefined
      && resp.cachedInputTokens <= resp.inputTokens
    ) {
      pairedCachedSum += resp.cachedInputTokens
      pairedInputSum += resp.inputTokens
      pairedCount += 1
    }
  }

  const inputModalities = mergeModalityBuckets(responses.map((r) => r.inputModalities))
  const cachedInputModalities = mergeModalityBuckets(responses.map((r) => r.cachedInputModalities))
  const outputModalities = mergeModalityBuckets(responses.map((r) => r.outputModalities))

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(pairedCount > 0
      ? {
          cachedInputTokens: pairedCachedSum,
          cacheMeasuredInputTokens: pairedInputSum,
        }
      : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(toolUseInputTokens !== undefined ? { toolUseInputTokens } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(cachedInputModalities ? { cachedInputModalities } : {}),
    ...(outputModalities ? { outputModalities } : {}),
    responses,
  }
}

function readLiveVoiceCallTurnUsageMetadata(
  value: unknown,
): LiveVoiceCallTurnUsageMetadata | undefined {
  const record = metadataRecord(value)
  if (!record) return undefined
  const inputTokens = readNonNegativeSafeInt(record.inputTokens)
  const outputTokens = readNonNegativeSafeInt(record.outputTokens)
  const totalTokens = readNonNegativeSafeInt(record.totalTokens)
  const rawCachedInputTokens = readNonNegativeSafeInt(record.cachedInputTokens)
  const rawCacheMeasuredInputTokens = readNonNegativeSafeInt(record.cacheMeasuredInputTokens)
  const reasoningTokens = readNonNegativeSafeInt(record.reasoningTokens)
  const toolUseInputTokens = readNonNegativeSafeInt(record.toolUseInputTokens)
  const inputModalities = readLiveVoiceModalityTokens(record.inputModalities)
  const cachedInputModalities = readLiveVoiceModalityTokens(record.cachedInputModalities)
  const outputModalities = readLiveVoiceModalityTokens(record.outputModalities)
  const responses = Array.isArray(record.responses)
    ? record.responses
        .map((entry) => readLiveVoiceResponseUsageMetadata(entry))
        .filter((entry): entry is LiveVoiceResponseUsageMetadata => entry !== undefined)
    : undefined

  const denominator = rawCacheMeasuredInputTokens ?? inputTokens
  const hasValidPairedCache = rawCachedInputTokens !== undefined
    && denominator !== undefined
    && rawCachedInputTokens <= denominator
    && (inputTokens === undefined || denominator <= inputTokens)
  const cachedInputTokens = hasValidPairedCache ? rawCachedInputTokens : undefined
  const cacheMeasuredInputTokens = hasValidPairedCache ? denominator : undefined

  if (
    inputTokens === undefined
    && outputTokens === undefined
    && totalTokens === undefined
    && cachedInputTokens === undefined
    && reasoningTokens === undefined
    && toolUseInputTokens === undefined
    && !inputModalities
    && !cachedInputModalities
    && !outputModalities
    && (!responses || responses.length === 0)
  ) {
    return undefined
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheMeasuredInputTokens !== undefined ? { cacheMeasuredInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(toolUseInputTokens !== undefined ? { toolUseInputTokens } : {}),
    ...(inputModalities ? { inputModalities } : {}),
    ...(cachedInputModalities ? { cachedInputModalities } : {}),
    ...(outputModalities ? { outputModalities } : {}),
    ...(responses && responses.length > 0 ? { responses } : {}),
  }
}

export function readLiveVoiceCallTurnMetadata(
  value: unknown,
): LiveVoiceCallTurnMetadata | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (
    record.schemaVersion !== 1
    || typeof record.callId !== 'string'
    || !record.callId.trim()
    || record.callId.length > 256
    || record.callId.includes('\0')
    || typeof record.turnIndex !== 'number'
    || !Number.isSafeInteger(record.turnIndex)
    || record.turnIndex < 0
  ) {
    return null
  }
  const callStartedAt = typeof record.callStartedAt === 'number'
    && Number.isFinite(record.callStartedAt)
    && record.callStartedAt >= 0
    ? Math.floor(record.callStartedAt)
    : undefined
  const channelBadge = typeof record.channelBadge === 'string'
    && record.channelBadge.trim()
    && record.channelBadge.length <= 256
    && !record.channelBadge.includes('\0')
    ? record.channelBadge.trim()
    : undefined
  const usage = readLiveVoiceCallTurnUsageMetadata(record.usage)
  const taskResults: LiveVoiceTaskResult[] = []
  if (Array.isArray(record.taskResults)) {
    for (const raw of record.taskResults) {
      const item = metadataRecord(raw)
      if (item && typeof item.requestId === 'string' && item.requestId.trim() && typeof item.summary === 'string'
        && item.summary.trim() && (item.status === 'completed' || item.status === 'failed' || item.status === 'cancelled')) {
        taskResults.push({ requestId: item.requestId.trim(), status: item.status, summary: item.summary.trim() })
      }
    }
  }
  return {
    schemaVersion: 1,
    callId: record.callId.trim(),
    turnIndex: record.turnIndex,
    ...(callStartedAt !== undefined ? { callStartedAt } : {}),
    ...(channelBadge ? { channelBadge } : {}),
    ...(record.delegated === true ? { delegated: true } : {}),
    ...(record.unverifiedInput === true ? { unverifiedInput: true } : {}),
    ...(record.syntheticUserPlaceholder === true ? { syntheticUserPlaceholder: true } : {}),
    ...(record.syntheticAssistantPlaceholder === true ? { syntheticAssistantPlaceholder: true } : {}),
    ...(taskResults.length && { taskResults }),
    ...(usage ? { usage } : {}),
  }
}

export function normalizeVoiceOptionId(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  return trimmed && !/[\0\r\n]/u.test(trimmed) && trimmed.length <= 128 ? trimmed : fallback
}

export function normalizeVoiceRecognitionLanguage(
  value: unknown,
): VoiceRecognitionLanguage | undefined {
  return typeof value === 'string'
    && (VOICE_RECOGNITION_LANGUAGES as readonly string[]).includes(value)
    ? (value as VoiceRecognitionLanguage)
    : undefined
}

export function resolveVoiceRecognitionLanguage(
  value: unknown,
  fallback: VoiceRecognitionLanguage = DEFAULT_VOICE_RECOGNITION_LANGUAGE,
): VoiceRecognitionLanguage {
  return normalizeVoiceRecognitionLanguage(value) ?? fallback
}

export function toIso6391VoiceLanguageCode(
  language: string | undefined,
): string | undefined {
  if (!language) return undefined
  const trimmed = language.trim()
  if (!trimmed || trimmed.toLowerCase() === 'auto') return undefined
  const primary = trimmed.split(/[-_]/u)[0]?.toLowerCase() ?? ''
  return /^[a-z]{2,3}$/u.test(primary) ? primary : undefined
}

const GEMINI_TRANSCRIBE_LANGUAGE_MAP: Readonly<Record<string, readonly string[]>> = Object.freeze({
  'zh': ['cmn-Hans-CN'],
  'zh-cn': ['cmn-Hans-CN'],
  'zh-hans': ['cmn-Hans-CN'],
  'zh-hans-cn': ['cmn-Hans-CN'],
  'zh-sg': ['cmn-Hans-CN'],
  'zh-hk': ['yue-Hant-HK'],
  'yue': ['yue-Hant-HK'],
  'yue-hk': ['yue-Hant-HK'],
  // Traditional Mandarin (zh-TW) is not in Gemini 3.5 Transcribe's supported
  // BCP-47 table (yue-Hant-HK is Cantonese); return [] for automatic detection.
  'zh-tw': [],
  'zh-hant': [],
  'zh-hant-tw': [],
  // Gemini 3.5 Transcribe lists es-419 and es-US (not es-ES).
  'es': ['es-419'],
  'es-es': ['es-419'],
})

const GOOGLE_TRANSCRIBE_LIVE_TO_UNARY: Readonly<Record<string, string>> = Object.freeze({
  'gemini-3.5-transcribe-live': 'gemini-3.5-transcribe',
  'gemini-transcribe-live-1': 'gemini-transcribe-1',
})

const GOOGLE_TRANSCRIBE_UNARY_TO_LIVE: Readonly<Record<string, string>> = Object.freeze({
  'gemini-3.5-transcribe': 'gemini-3.5-transcribe-live',
  'gemini-transcribe-1': 'gemini-transcribe-live-1',
})

/** Maps dedicated Google live-transcribe IDs to their unary batch siblings, preserving any google/ or models/ prefix. */
export function toGoogleUnaryTranscribeModel(model: string): string {
  const match = /^((?:google|models)\/)?(.+)$/iu.exec(model.trim())
  if (!match) return model
  const mapped = GOOGLE_TRANSCRIBE_LIVE_TO_UNARY[match[2]!.toLowerCase()]
  return mapped ? `${match[1] ?? ''}${mapped}` : model
}

/** Maps dedicated Google batch-transcribe IDs to their Live API dictation siblings. */
export function toGoogleLiveTranscribeModel(model: string): string | undefined {
  const bare = model.trim().replace(/^(?:google|models)\//iu, '').toLowerCase()
  return GOOGLE_TRANSCRIBE_UNARY_TO_LIVE[bare]
}

/**
 * Maps HBS UI/caller language tags to BCP-47 language codes accepted by
 * dedicated Gemini Transcribe models (`gemini-3.5-transcribe`,
 * `gemini-3.5-transcribe-live`, `gemini-transcribe-1`,
 * `gemini-transcribe-live-1`). Returns an empty array when automatic language
 * detection should be used.
 */
export function toGeminiTranscribeLanguageCodes(
  language: string | undefined,
): string[] {
  if (!language) return []
  const trimmed = language.trim().replace(/_/gu, '-')
  if (!trimmed) return []
  const normalized = trimmed.toLowerCase()
  if (normalized === 'auto') return []
  if (Object.hasOwn(GEMINI_TRANSCRIBE_LANGUAGE_MAP, normalized)) {
    return [...GEMINI_TRANSCRIBE_LANGUAGE_MAP[normalized]!]
  }
  return [trimmed]
}

export function normalizeVoiceMicrophoneDeviceId(
  value: unknown,
  fallback = DEFAULT_VOICE_MICROPHONE_DEVICE_ID,
): string {
  if (typeof value !== 'string') return fallback
  const trimmed = value.trim()
  if (!trimmed || /[\0\r\n]/u.test(trimmed) || trimmed.length > 256) {
    return fallback
  }
  return trimmed
}

export function normalizeVoiceVocabularyList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const normalized: string[] = []
  for (const raw of value) {
    if (typeof raw !== 'string') continue
    const term = raw.replace(/[\0\r\n]+/gu, ' ').trim()
    if (!term || seen.has(term)) continue
    seen.add(term)
    normalized.push(term)
  }
  return normalized
}

export function formatVoiceVocabularyHint(
  vocabulary: readonly string[] | undefined,
): string | undefined {
  if (!vocabulary || vocabulary.length === 0) return undefined
  const cleaned = normalizeVoiceVocabularyList(vocabulary)
  return cleaned.length > 0 ? cleaned.join(', ') : undefined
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

export function doesVoiceChannelSupportStreamingStt(
  channel: Pick<VoiceChannelStatusDto, 'protocol' | 'supportsStreamingStt'> | undefined,
): boolean {
  if (!channel) return false
  if (typeof channel.supportsStreamingStt === 'boolean') return channel.supportsStreamingStt
  return (
    channel.protocol === 'google_vertex_native'
    || channel.protocol === 'google_native'
    || channel.protocol === 'openai_official'
  )
}

export function classifyVoiceChannelEndpoint(
  channelId: string,
  rawBaseUrl: unknown,
): ClassifiedVoiceEndpoint {
  if (isUnreadableProviderRouteEndpoint(rawBaseUrl)) {
    return {
      protocol: 'invalid',
      supportsSpeechToText: false,
      supportsStreamingStt: false,
      supportsTextToSpeech: false,
      supportsLiveVoice: false,
    }
  }
  if (rawBaseUrl !== undefined && rawBaseUrl !== null && typeof rawBaseUrl !== 'string') {
    return {
      protocol: 'invalid',
      supportsSpeechToText: false,
      supportsStreamingStt: false,
      supportsTextToSpeech: false,
      supportsLiveVoice: false,
    }
  }

  const configured = typeof rawBaseUrl === 'string' ? rawBaseUrl.trim() : ''

  if (isSpeechChannel(channelId)) {
    const baseUrl = speechEndpoint(channelId, configured)
    const mimo = channelId === 'xiaomi_mimo'
    const completions = baseUrl && baseUrl + '/chat/completions'
    return {
      protocol: baseUrl ? `${channelId}_official` : 'invalid', baseUrl,
      asrUrl: mimo ? completions : undefined,
      ttsUrl: mimo ? completions : baseUrl && baseUrl + '/t2a_v2',
      supportsSpeechToText: !!baseUrl && mimo, supportsTextToSpeech: !!baseUrl,
      supportsStreamingStt: false, supportsLiveVoice: false,
    }
  }
  if (isRealtimeChannel(channelId)) {
    const realtimeWsUrl = realtimeEndpoint(channelId, configured)
    return {
      protocol: realtimeWsUrl ? `${channelId}_official` : 'invalid',
      realtimeWsUrl, baseUrl: configured || undefined,
      supportsSpeechToText: false, supportsStreamingStt: false, supportsTextToSpeech: false, supportsLiveVoice: !!realtimeWsUrl,
    }
  }
  if (channelId === 'meta_muse' && isOfficialMetaEndpoint(configured)) {
    return {
      protocol: 'meta_official', origin: 'https://api.meta.ai', baseUrl: 'https://api.meta.ai/v1',
      realtimeWsUrl: 'wss://api.meta.ai/v1/voice/realtime',
      supportsSpeechToText: false, supportsStreamingStt: false, supportsTextToSpeech: false, supportsLiveVoice: true,
    }
  }
  if (channelId === VERTEX_CHANNEL_ID) {
    if (!configured) {
      return {
        protocol: 'unconfigured',
        supportsSpeechToText: false,
        supportsStreamingStt: false,
        supportsTextToSpeech: false,
        supportsLiveVoice: false,
      }
    }
    const vertex = tryReadGoogleVertexEndpoint(configured)
    if (!vertex) {
      return {
        protocol: 'invalid',
        supportsSpeechToText: false,
        supportsStreamingStt: false,
        supportsTextToSpeech: false,
        supportsLiveVoice: false,
      }
    }
    return {
      protocol: 'google_vertex_native',
      origin: vertex.origin,
      baseUrl: vertex.baseUrl,
      realtimeWsUrl: `${vertex.origin.replace(/^https:/u, 'wss:')}/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent`,
      supportsSpeechToText: true,
      supportsStreamingStt: true,
      supportsTextToSpeech: true,
      supportsLiveVoice: true,
    }
  }

  if (channelId === 'google') {
    const effective = configured || GOOGLE_GENERATE_CONTENT_DEFAULT_BASE_URL
    if (isOfficialGoogleGenerateContentBaseUrl(effective)) {
      const origin = 'https://generativelanguage.googleapis.com'
      return {
        protocol: 'google_native',
        origin,
        baseUrl: `${origin}/v1beta`,
        realtimeWsUrl: 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent',
        supportsSpeechToText: true,
        supportsStreamingStt: true,
        supportsTextToSpeech: true,
        supportsLiveVoice: true,
      }
    }
    return {
      protocol: 'invalid',
      supportsSpeechToText: false,
      supportsStreamingStt: false,
      supportsTextToSpeech: false,
      supportsLiveVoice: false,
    }
  }

  if (channelId === 'deepseek') {
    const effective = configured || DEEPSEEK_DEFAULT_BASE_URL
    const parsed = parseRuntimeUrl(effective)
    const pathname = parsed?.pathname.replace(/\/+$/u, '') ?? ''
    if (
      parsed
      && parsed.protocol === 'https:'
      && !parsed.username
      && !parsed.password
      && !parsed.port
      && !parsed.search
      && !parsed.hash
      && parsed.hostname.toLowerCase() === 'api.deepseek.com'
      && (pathname === '' || pathname === '/v1')
    ) {
      return {
        protocol: 'deepseek_official',
        origin: 'https://api.deepseek.com',
        baseUrl: 'https://api.deepseek.com',
        asrUrl: 'https://api.deepseek.com/v1/tools/asr',
        ttsUrl: 'https://api.deepseek.com/v1/tools/tts',
        supportsSpeechToText: true,
        supportsStreamingStt: false,
        supportsTextToSpeech: true,
        supportsLiveVoice: false,
      }
    }
    return {
      protocol: 'openai_compatible_relay',
      supportsSpeechToText: false,
      supportsStreamingStt: false,
      supportsTextToSpeech: false,
      supportsLiveVoice: false,
    }
  }

  const effective = channelId === 'openai'
    ? (configured || OPENAI_COMPATIBLE_DEFAULT_BASE_URL)
    : configured
  if (!effective) {
    return {
      protocol: 'unconfigured',
      supportsSpeechToText: false,
      supportsStreamingStt: false,
      supportsTextToSpeech: false,
      supportsLiveVoice: false,
    }
  }
  const officialOpenAI = resolveOfficialOpenAIEndpoint(effective)
  if (officialOpenAI) {
    const parsed = parseRuntimeUrl(officialOpenAI)
    const host = parsed?.host ?? 'api.openai.com'
    const origin = parsed ? `${parsed.protocol}//${parsed.host}` : 'https://api.openai.com'
    return {
      protocol: 'openai_official',
      origin,
      baseUrl: officialOpenAI,
      transcriptionsUrl: `${officialOpenAI}/audio/transcriptions`,
      ...(!isLocalLiveChannelId(channelId) && { realtimeWsUrl: `wss://${host}/v1/realtime` }),
      supportsSpeechToText: true,
      supportsStreamingStt: true,
      supportsTextToSpeech: true,
      supportsLiveVoice: !isLocalLiveChannelId(channelId),
    }
  }

  const relayBaseUrl = normalizeOpenAICompatibleRelayBaseUrl(configured)
  if (!relayBaseUrl) {
    return {
      protocol: 'invalid',
      supportsSpeechToText: false,
      supportsStreamingStt: false,
      supportsTextToSpeech: false,
      supportsLiveVoice: false,
    }
  }
  const realtimeWsUrl = isLocalLiveChannelId(channelId)
    ? localRealtimeUrl(rawBaseUrl) ?? customRealtimeUrl(channelId, rawBaseUrl) : undefined
  return {
    protocol: 'openai_compatible_relay',
    ...(realtimeWsUrl && { realtimeWsUrl }),
    baseUrl: relayBaseUrl,
    transcriptionsUrl: `${relayBaseUrl}/audio/transcriptions`,
    supportsSpeechToText: true,
    supportsStreamingStt: false,
    supportsTextToSpeech: channelId.startsWith('api_') || isLoopbackProviderEndpoint(relayBaseUrl),
    supportsLiveVoice: !!realtimeWsUrl,
  }
}
