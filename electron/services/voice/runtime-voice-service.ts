// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel, MIMO_ASR, MIMO_TTS, speechServices, speechPreset, speechVoice, type SpeechChannel } from '@shared/providers/capabilities/speech'
import { isRealtimeChannel, type RealtimeChannel } from '@shared/providers/capabilities/realtimeVoice'
import { providerAdmission } from '../providers/catalog/model-admission'
import { beginAsrAttempt } from './dictation-usage'
import { evaluateRegexPipeline } from '@shared/regex'
import { resolveHostEffectiveRegexPacks } from '../config/regex-rules-settings'
import { Readable } from 'node:stream'
import path from 'node:path'
import os from 'node:os'
import { callModalityProvider } from '../extensions/extension-modality-provider'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import {
  decodeSpeechEnvelope, decodeTranscription, speechBody, transcriptionDetails, transcriptionForm, type TranscriptionProtocol,
} from './speech-http-wire'
import { createReadStream, openAsBlob, promises as fs } from 'node:fs'
import { createHash } from 'node:crypto'
import { createGoogleGenerateContentTransport } from '../providers/google-generate-content/wire-client'
import { voiceEndpoint } from '../config/local-live-channel'
import { localRealtimeUrl, publicRealtimeHost } from '@shared/contracts/localLiveVoice'
import { isMoshiEndpoint } from '../providers/local/moshi'
import { isCustomModalityChannelId, sessionVoiceChannel } from '@shared/contracts/voiceRouting'
import { readCallVoice, secretaryVoiceChoice } from '@shared/secretary/secretaryVoice'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { secretaryRoleVoice } from '../secretary/secretary-runtime'
import { net } from 'electron'
import {
  DEFAULT_DEEPSEEK_STT_MODEL,
  DEFAULT_DEEPSEEK_TTS_MODEL,
  DEFAULT_DEEPSEEK_TTS_VOICE,
  DEFAULT_GOOGLE_STT_MODEL,
  DEFAULT_GOOGLE_TTS_MODEL,
  DEFAULT_GOOGLE_TTS_VOICE,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_OPENAI_TTS_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  DEFAULT_VOICE_RECOGNITION_LANGUAGE,
  formatVoiceVocabularyHint,
  isVoiceProviderId,
  normalizeSpeechToTextExecutionPreference,
  normalizeTextToSpeechExecutionPreference,
  normalizeVoiceOptionId,
  normalizeVoiceVocabularyList,
  resolveSpeechToTextExecutionPreference,
  resolveTextToSpeechCacheMode,
  resolveTextToSpeechExecutionPreference,
  resolveVoiceRecognitionLanguage,
  toGeminiTranscribeLanguageCodes,
  toGoogleUnaryTranscribeModel,
  toIso6391VoiceLanguageCode,
  VOICE_CHANNEL_IDS,
  type ClassifiedVoiceEndpoint,
  type SpeechToTextExecutionPreference,
  type TextToSpeechExecutionPreference,
  type VoiceChannelId,
  type VoiceProviderId,
  type VoiceSynthesizeRequestDto,
  type VoiceSynthesizeResultDto,
  type VoiceTranscribeRequestDto,
  type VoiceTranscribeResultDto,
} from '@shared/contracts/voiceRouting'
import { isGeminiTranscribe1Model, normalizeModalityModelId, openAiSpeechProfile, supportsVertexTranscribe1 } from '@shared/contracts/modalityRouting'
import { shouldOmitGoogleTemperature } from '@shared/providers/capabilities/google'
import {
  GOOGLE_VERTEX_PROVIDER_ID,
  resolveProviderCredentialRouteBaseUrl,
} from '@shared/providers/googleVertex'
import {
  getProviderApiKeyEntries,
  loadConfig,
  type ApiProviderConfig,
  type AppConfig,
} from '../config/config-store'
import { getSessionMetadata } from '../persistence/database/app-database'
import { dictationLocation, dictationVocabulary } from './dictation-terms'
import {
  inheritSessionSpeechToTextExecution,
  inheritSessionTextToSpeechExecution,
  scopedVoiceConfig,
  sessionVoiceProvider,
} from '../persistence/session-modality-preferences'
import { createGoogleVertexFetch } from '../providers/auth/google-vertex-auth'
import {
  geminiCacheWriteControl,
  resolveGoogleGenerateContentEndpoint,
  stripGoogleModelPrefix,
} from '../providers/google-generate-content/endpoint'
import { googleProtocolError } from '../providers/google-generate-content/protocol-error'
import { observeVertexGenerateContent } from '../providers/google-generate-content/vertex-support'
import { resolveProviderHostFetch, restrictLoopbackFetch } from '../providers/protocol/host-fetch'
import {
  allowsModalityKeyFailover,
  isLocalModalityEndpoint,
  isRetryableCredentialHttpStatus,
  redactModalitySecret,
  selectModalityCredential,
  type ModalityCredentialRecovery,
} from '../tools/modality-provider-credentials'
import { getDefaultTtsAudioCache, type TtsAudioCache } from './tts-audio-cache'

const DEEPSEEK_ASR_MAX_BYTES = 8 * 1024 * 1024
const DEFAULT_GOOGLE_VIDEO_TRANSCRIBE_MODEL = 'gemini-4-carbon'
const GEMINI_INTERACTIONS_API_REVISION = '2026-05-20'
const OPENAI_REALTIME_SAMPLE_RATE = 24_000
const GOOGLE_DEFAULT_PCM_SAMPLE_RATE = 24_000

export interface VoiceWebSocketObserver {
  readonly buffered?: (bytes: number) => void
  readonly opened: () => void
  readonly message: (data: unknown) => void
  readonly closed: (code: number, reason: string) => void
  readonly error: (error: Error) => void
}

export interface VoiceWebSocketHandle {
  readonly send: (data: string) => void
  readonly sendBinary?: (data: Uint8Array) => void
  readonly close: (code?: number, reason?: string) => void
}

export type ConnectVoiceWebSocket = (
  url: string,
  headers: Readonly<Record<string, string>>,
  observer: VoiceWebSocketObserver,
  protocol?: 'map.realtime' | 'moshi' | 'custom.realtime',
) => VoiceWebSocketHandle

export interface ResolvedVoiceChannel {
  readonly channelId: string
  readonly providerId: VoiceProviderId | 'meta_muse' | RealtimeChannel
  readonly providerConfig: ApiProviderConfig
  readonly endpoint: ClassifiedVoiceEndpoint
}

export interface VoiceCredentialAttempt {
  readonly credentialId: string
  readonly apiKey: string
  readonly effectiveBaseUrl: string | undefined
  readonly endpoint: ClassifiedVoiceEndpoint
}

export interface RuntimeVoiceExecutionDependencies {
  /** Set by the host tool bridge, never inferred from a model in untrusted arguments. */
  readonly agentSelection?: boolean
  readonly dictationPurpose?: 'batch' | 'retranscribe'
  readonly dictationInstallationId?: string
  readonly secretaryDictation?: boolean
  readonly beforePluginSubmit?: () => void
  /** Host-owned immutable snapshot; never read a path supplied by a voice IPC request. */
  readonly consumeAudioFile?: (file: { path: string; mimeType: string; byteLength: number }) => Promise<void>
  readonly referenceAudioFile?: string | undefined
  readonly mediaFile?: { absolutePath: string; byteLength: number; sha256?: string } | undefined
  readonly configSnapshot?: AppConfig | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly connectWebSocket?: ConnectVoiceWebSocket | undefined
  readonly readSessionMetadata?: ((sessionId: string) => Record<string, unknown> | null) | undefined
  readonly speechHints?: Readonly<{ language?: string; speed?: number; styleHint?: string }>
  readonly ttsCache?: TtsAudioCache | null | undefined
  readonly signal?: AbortSignal | undefined
}

class VoiceUpstreamHttpError extends Error {
  readonly status: number
  readonly reasonCode: string

  constructor(status: number, reasonCode: string, message: string) {
    super(message)
    this.name = 'VoiceUpstreamHttpError'
    this.status = status
    this.reasonCode = reasonCode
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export const connectElectronVoiceWebSocket: ConnectVoiceWebSocket = (url, headers, observer, protocol) => {
  // Check every connection (including reconnects) through the same Chromium
  // resolver as the socket. The WebSocket handshake never follows HTTP redirects.
  if (protocol === 'custom.realtime') {
    const target = new URL(url)
    if (target.protocol !== 'wss:' || target.username || target.password || target.hash || !publicRealtimeHost(target.hostname)) {
      throw new Error('live_voice_endpoint_invalid')
    }
    let closed = false
    let socket: VoiceWebSocketHandle | undefined
    void net.resolveHost(target.hostname.replace(/^\[|\]$/gu, '')).then(({ endpoints }) => {
      if (closed) return
      if (!endpoints.length || !endpoints.every(item => publicRealtimeHost(item.address))) throw new Error('live_voice_endpoint_invalid')
      socket = connectElectronVoiceWebSocket(url, headers, observer)
    }).catch(() => {
      if (!closed) observer.error(new Error('live_voice_endpoint_invalid'))
    })
    return {
      send(data) {
        if (!socket || closed) throw new Error('live_voice_not_connected')
        socket.send(data)
      },
      close(code, reason) {
        closed = true
        socket?.close(code, reason)
      },
    }
  }
  // Only the host-built Realtime route can use cleartext. Never accept a renderer's WebSocket URL.
  const binary = protocol === 'moshi'
  if (binary) {
    if (!isMoshiEndpoint(url)) throw new Error('live_voice_endpoint_invalid')
  } else if (protocol === 'map.realtime') {
    const [address, query, extra] = url.split('?')
    if (extra !== undefined || localRealtimeUrl(address.replace(/^ws(s?):/u, 'http$1:')) !== address
      || !/^model=[^&#?]+&mode=(?:audio|omni)$/u.test(query ?? '')) throw new Error('live_voice_endpoint_invalid')
  } else if (!url.startsWith('wss://')) {
    const [address, query, extra] = url.split('?')
    if (!url.startsWith('ws://') || localRealtimeUrl(address.replace(/^ws:/u, 'http:')) !== address
      || extra !== undefined || query !== undefined && query !== 'duplex=1' && !/^model=[^&#]+$/u.test(query)) {
      throw new Error('live_voice_endpoint_invalid')
    }
  }
  const subprotocol = protocol === 'map.realtime' ? protocol : undefined
  const socket = new net.WebSocket(url, { headers: { ...headers }, ...(subprotocol && { protocols: [subprotocol] }) })
  if (binary) socket.binaryType = 'arraybuffer'
  let settledClose = false
  let lastSocketError: Error | undefined
  socket.addEventListener('open', () => {
    if (subprotocol && socket.protocol !== subprotocol) {
      observer.error(new Error('服务未协商所选的 WebSocket 子协议。'))
      socket.close()
      return
    }
    observer.opened()
  }, { once: true })
  socket.addEventListener('message', (event) => {
    observer.message((event as MessageEvent<unknown>).data)
  })
  socket.addEventListener('error', (event) => {
    const rawMsg = binary ? undefined : (event as { message?: unknown }).message
    lastSocketError = new Error(
      typeof rawMsg === 'string' && rawMsg.trim()
        ? rawMsg.trim()
        : 'WebSocket transport error.',
    )
    observer.error(lastSocketError)
  })
  socket.addEventListener('close', (event) => {
    if (settledClose) return
    settledClose = true
    const closeEvent = event as CloseEvent
    const code = closeEvent.code ?? 1006
    const reason = closeEvent.reason || (code !== 1000 && code !== 1005 ? lastSocketError?.message ?? '' : '')
    observer.closed(code, binary ? '' : reason)
  }, { once: true })
  return {
    ...(binary && { sendBinary: (data: Uint8Array) => {
      observer.buffered?.(socket.bufferedAmount)
      socket.send(data)
    } }),
    send: (data: string) => {
      observer.buffered?.(socket.bufferedAmount)
      socket.send(data)
    },
    close: (code?: number, reason?: string) => {
      try {
        socket.close(code, reason)
      } catch {
        // Ignore close errors on already-closed sockets.
      }
    },
  }
}

export function isWavBuffer(bytes: Buffer): boolean {
  return bytes.length >= 12
    && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
    && bytes.subarray(8, 12).toString('ascii') === 'WAVE'
}

function isContainerizedAudioBuffer(bytes: Buffer): boolean {
  if (isWavBuffer(bytes)) return true
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'OggS') return true
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'fLaC') return true
  if (bytes.length >= 3 && bytes.subarray(0, 3).toString('ascii') === 'ID3') return true
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) return true
  return false
}

export function wrapPcm16AsWav(
  pcmBytes: Buffer,
  sampleRate = GOOGLE_DEFAULT_PCM_SAMPLE_RATE,
  channels = 1,
): Buffer {
  const evenLength = pcmBytes.length - (pcmBytes.length % 2)
  const payload = evenLength === pcmBytes.length ? pcmBytes : pcmBytes.subarray(0, evenLength)
  const bitsPerSample = 16
  const blockAlign = channels * (bitsPerSample / 8)
  const byteRate = sampleRate * blockAlign
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + payload.length, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(byteRate, 28)
  header.writeUInt16LE(blockAlign, 32)
  header.writeUInt16LE(bitsPerSample, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(payload.length, 40)
  return Buffer.concat([header, payload])
}

function parsePcmSampleRate(mimeType: string | undefined, fallback: number): number {
  if (!mimeType) return fallback
  const match = /(?:rate|samplerate)\s*=\s*(\d{4,6})/iu.exec(mimeType)
  if (!match) return fallback
  const parsed = Number(match[1])
  return Number.isSafeInteger(parsed) && parsed >= 8_000 && parsed <= 96_000 ? parsed : fallback
}

export function ensurePlayableAudioBytes(
  rawBytes: Buffer,
  upstreamMimeType?: string,
  defaultSampleRate = GOOGLE_DEFAULT_PCM_SAMPLE_RATE,
): { bytes: Buffer; mimeType: string } {
  if (isWavBuffer(rawBytes)) {
    return { bytes: rawBytes, mimeType: 'audio/wav' }
  }
  const normalizedMime = (upstreamMimeType ?? '').trim().toLowerCase()
  if (
    !normalizedMime
    || normalizedMime.startsWith('audio/l16')
    || normalizedMime.startsWith('audio/pcm')
    || normalizedMime === 'application/octet-stream'
  ) {
    if (!isContainerizedAudioBuffer(rawBytes)) {
      const rate = parsePcmSampleRate(upstreamMimeType, defaultSampleRate)
      return {
        bytes: wrapPcm16AsWav(rawBytes, rate, 1),
        mimeType: 'audio/wav',
      }
    }
  }
  if (rawBytes.length >= 4 && rawBytes.subarray(0, 4).toString('ascii') === 'OggS') {
    return { bytes: rawBytes, mimeType: 'audio/ogg' }
  }
  if (
    (rawBytes.length >= 3 && rawBytes.subarray(0, 3).toString('ascii') === 'ID3')
    || (rawBytes.length >= 2 && rawBytes[0] === 0xff && (rawBytes[1]! & 0xe0) === 0xe0)
  ) {
    return { bytes: rawBytes, mimeType: 'audio/mpeg' }
  }
  const baseMime = normalizedMime.split(';')[0]?.trim() || 'audio/wav'
  return { bytes: rawBytes, mimeType: baseMime }
}

export function prepareTextForSpeech(rawText: string): string {
  const withoutCodeFences = rawText
    .replace(/```[a-zA-Z0-9_-]*\r?\n?/gu, '')
    .replace(/```/gu, '')
  const withoutMarkdownLinks = withoutCodeFences
    .replace(/!\[([^\]]*)\]\([^)]+\)/gu, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/gu, '$1')
  const withoutHeadingHashes = withoutMarkdownLinks
    .replace(/^\s{0,3}#{1,6}\s+/gmu, '')
    .replace(/[*_~`]+/gu, '')
  return withoutHeadingHashes.replace(/\n{3,}/gu, '\n\n').trim()
}

export function inferVoiceProviderFromModel(modelId: string | undefined): VoiceProviderId | undefined {
  const normalized = modelId?.trim().toLowerCase()
  if (!normalized) return undefined
  if (
    normalized.startsWith('gemini-')
    || normalized.startsWith('models/gemini-')
    || normalized.startsWith('google/gemini-')
  ) {
    return 'google'
  }
  if (normalized === MIMO_ASR || normalized === MIMO_TTS) return 'xiaomi_mimo'
  if (speechServices.minimax.some(row => row.id === normalized)) return 'minimax'
  if (normalized.startsWith('deepseek-')) {
    return 'deepseek'
  }
  if (
    normalized.startsWith('gpt-')
    || normalized.startsWith('whisper-')
    || normalized.startsWith('tts-')
  ) {
    return 'openai'
  }
  return undefined
}

export function mapChannelToVoiceProvider(channelId: string): ResolvedVoiceChannel['providerId'] {
  if (channelId === 'meta_muse' || isRealtimeChannel(channelId) || isSpeechChannel(channelId)) return channelId
  if (channelId === GOOGLE_VERTEX_PROVIDER_ID || channelId === 'google') return 'google'
  if (channelId === 'deepseek') return 'deepseek'
  return 'openai'
}

export function inspectConfiguredVoiceChannel(
  channelId: string,
  config: Readonly<Pick<AppConfig, 'providers' | 'providerApiKeyStoreUnavailable'>>,
): ResolvedVoiceChannel | null {
  const providerConfig = Object.hasOwn(config.providers, channelId)
    ? config.providers[channelId]
    : undefined
  if (!providerConfig || providerConfig.modelPolicy?.disabled || config.providerApiKeyStoreUnavailable && !isLocalModalityEndpoint(providerConfig.baseUrl)) return null
  if ((isRealtimeChannel(channelId) || isSpeechChannel(channelId)) && (providerConfig.protocolAdapterId || providerConfig.authType === 'oauth')) return null
  const entries = getProviderApiKeyEntries(providerConfig)
    .filter((entry) => entry.enabled !== false && Boolean(entry.apiKey.trim()))
  if (!entries.length && isLocalModalityEndpoint(providerConfig.baseUrl)) {
    if (providerConfig.activeApiKeyId) return null
    const endpoint = voiceEndpoint(channelId, providerConfig, providerConfig.baseUrl)
    if (endpoint.protocol === 'invalid' || endpoint.protocol === 'unconfigured') return null
    return { channelId, providerId: mapChannelToVoiceProvider(channelId), providerConfig, endpoint }
  }
  if (entries.length === 0) return null
  const fixed = !allowsModalityKeyFailover(providerConfig) && providerConfig.activeApiKeyId
  let fallback: ResolvedVoiceChannel | undefined
  for (const entry of entries) {
    if ((channelId === 'openai' || channelId === 'meta_muse' || isRealtimeChannel(channelId) || isSpeechChannel(channelId))
      && fixed && fixed !== entry.id) continue
    let effectiveBaseUrl: string | undefined
    try {
      effectiveBaseUrl = resolveProviderCredentialRouteBaseUrl({
        provider: channelId,
        channelBaseUrl: providerConfig.baseUrl,
        credential: entry,
        credentialCount: entries.length,
      })
    } catch {
      continue
    }
    const endpoint = voiceEndpoint(channelId, providerConfig, effectiveBaseUrl ?? providerConfig.baseUrl)
    if (endpoint.protocol === 'invalid' || endpoint.protocol === 'unconfigured') continue
    const candidate = { channelId, providerId: mapChannelToVoiceProvider(channelId), providerConfig, endpoint }
    if (channelId !== 'meta_muse' || endpoint.protocol === 'meta_official') return candidate
    // Preserve a compatible relay for transcription without hiding another key's native voice endpoint.
    fallback ??= candidate
  }
  return fallback ?? null
}

/** A new paid connection must still belong to the original enabled credential and route. */
export function canResumeVoiceCredential(channelId: string, provider: ApiProviderConfig, previous: VoiceCredentialAttempt) {
  if (provider.protocolAdapterId || provider.authType === 'oauth' || provider.modelPolicy?.disabled) return false
  const entries = getProviderApiKeyEntries(provider).filter(entry => entry.enabled !== false && entry.apiKey.trim())
  if (previous.credentialId === 'loopback' && !previous.apiKey) {
    if (entries.length || provider.activeApiKeyId || !isLocalModalityEndpoint(provider.baseUrl)
      || provider.baseUrl !== previous.effectiveBaseUrl) return false
    const endpoint = voiceEndpoint(channelId, provider, provider.baseUrl)
    return endpoint.supportsLiveVoice && previous.endpoint.supportsLiveVoice && endpoint.protocol === previous.endpoint.protocol
      && endpoint.realtimeWsUrl === previous.endpoint.realtimeWsUrl
  }
  const fixed = !allowsModalityKeyFailover(provider) && provider.activeApiKeyId
  if (fixed && fixed !== previous.credentialId) return false
  const credential = entries.find(entry => entry.id === previous.credentialId && entry.apiKey.trim() === previous.apiKey)
  if (!credential) return false
  const baseUrl = resolveProviderCredentialRouteBaseUrl({
    provider: channelId, channelBaseUrl: provider.baseUrl, credential, credentialCount: entries.length,
  })
  const endpoint = voiceEndpoint(channelId, provider, baseUrl ?? provider.baseUrl)
  return endpoint.supportsLiveVoice && !!endpoint.realtimeWsUrl && endpoint.realtimeWsUrl === previous.endpoint.realtimeWsUrl
}

export function collectVoiceChannelSecrets(channel: ResolvedVoiceChannel): string[] {
  return getProviderApiKeyEntries(channel.providerConfig)
    .map((entry) => entry.apiKey.trim())
    .filter(Boolean)
}

/** Prefer one concrete Live + TTS channel for an unqualified secretary voice. */
export async function resolveCallVoice(
  requested: unknown, config: AppConfig, metadata: Record<string, unknown> | null, mode: 'live' | 'speech', sessionId?: string | null,
) {
  let voice = typeof requested === 'string' ? requested.trim() : ''
  let commonChannel: string | undefined
  if (hasSecretaryProfile(metadata)) {
    if (!voice) voice = secretaryRoleVoice(sessionId, mode === 'speech', metadata).trim()
    const live = config.voiceSettings?.live
    const speech = config.voiceSettings?.textToSpeech
    const family = readCallVoice(voice).family
    const familyChannels = (family: unknown) => VOICE_CHANNEL_IDS.filter(id => mapChannelToVoiceProvider(id) === family)
    const ordered = [live?.channelId, ...familyChannels(live?.execution), speech?.channelId,
      ...familyChannels(speech?.execution), ...VOICE_CHANNEL_IDS]
    for (const id of new Set(ordered)) {
      if (typeof id !== 'string' || !VOICE_CHANNEL_IDS.some(channel => channel === id)) continue
      const channel = inspectConfiguredVoiceChannel(id, config)
      if (!channel?.endpoint.supportsLiveVoice || !isVoiceProviderId(channel.providerId) || !channel.endpoint.supportsTextToSpeech || family && family !== channel.providerId) continue
      commonChannel = id
      if (!family) {
        const fallback = channel.providerId === 'google'
          ? normalizeVoiceOptionId(live?.googleVoice || speech?.googleVoice, DEFAULT_GOOGLE_TTS_VOICE)
          : normalizeVoiceOptionId(live?.openaiVoice || speech?.openaiVoice, DEFAULT_OPENAI_TTS_VOICE)
        voice = secretaryVoiceChoice(channel.providerId, voice || fallback)
      }
      break
    }
  }
  return { ...readCallVoice(voice), commonChannel }
}

/** Once a qualified voice has a capable configured channel, credential/transport
 * failures stay in that family. Only a missing capability falls back. */
export function configuredCallChannels(config: AppConfig, fallbackIds: string[], family: string | undefined,
  preferredId: string | undefined, capable: (channel: ResolvedVoiceChannel) => boolean) {
  const resolve = (ids: readonly string[]) => ids.map(id => inspectConfiguredVoiceChannel(id, config))
    .filter((channel): channel is ResolvedVoiceChannel => channel !== null && capable(channel))
  if (family) {
    const familyIds = VOICE_CHANNEL_IDS.filter(id => mapChannelToVoiceProvider(id) === family)
    const ordered = familyIds.sort((a, b) => Number(b === preferredId) - Number(a === preferredId))
    const matches = resolve(ordered)
    if (matches.length) return matches
    return resolve([...new Set([...fallbackIds, ...VOICE_CHANNEL_IDS])])
  }
  return resolve(fallbackIds)
}

export function selectNextVoiceCredential(
  channel: ResolvedVoiceChannel,
  sessionId: string | undefined,
  excludedCredentialIds: readonly string[],
  recovery?: ModalityCredentialRecovery,
  acceptEndpoint?: (endpoint: ClassifiedVoiceEndpoint) => boolean,
): VoiceCredentialAttempt | null {
  return selectModalityCredential(channel, sessionId, excludedCredentialIds, url => {
    const endpoint = voiceEndpoint(channel.channelId, channel.providerConfig, url ?? channel.providerConfig.baseUrl)
    if (endpoint.protocol === 'invalid' || endpoint.protocol === 'unconfigured') return null
    return !acceptEndpoint || acceptEndpoint(endpoint) ? endpoint : null
  }, recovery)
}

const VERTEX_TRANSCRIBE_REGION_ERROR = {
  reasonCode: 'voice_stt_vertex_location_unsupported',
  error: 'Google Vertex AI 的 Gemini Transcribe 1 和 Gemini Transcribe Live 1 仅支持 us 或 eu 多区域，请检查所选凭据的区域设置。',
} as const

/** Exclude incompatible keys before pool selection, without changing their saved location or health. */
export function selectTranscriptionCredential(
  channel: ResolvedVoiceChannel, model: string, sessionId: string | undefined,
  excluded: readonly string[], recovery: ModalityCredentialRecovery,
) {
  if (channel.channelId !== GOOGLE_VERTEX_PROVIDER_ID || !isGeminiTranscribe1Model(model)) {
    return selectNextVoiceCredential(channel, sessionId, excluded, recovery)
  }
  let rejected = false
  let supported = false
  const credential = selectNextVoiceCredential(channel, sessionId, excluded, recovery, endpoint => {
    const allowed = supportsVertexTranscribe1(endpoint.baseUrl)
    if (allowed) supported = true
    else rejected = true
    return allowed
  })
  if (!credential && !excluded.length && rejected && !supported) {
    return VERTEX_TRANSCRIBE_REGION_ERROR
  }
  return credential
}

function safeReadSessionMetadata(
  sessionId: string | null | undefined,
  reader?: (id: string) => Record<string, unknown> | null,
): Record<string, unknown> | null {
  const trimmed = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (!trimmed) return null
  try {
    return (reader ?? getSessionMetadata)(trimmed)
  } catch {
    return null
  }
}

export function buildOrderedVoiceChannelCandidates(input: {
  explicitProvider?: VoiceProviderId | undefined
  execution: SpeechToTextExecutionPreference | TextToSpeechExecutionPreference
  preferredChannelId?: string | undefined
  activeApiProvider?: string | undefined
}): string[] {
  const target = input.explicitProvider ?? (input.execution === 'auto' || input.execution === 'off' ? undefined : input.execution)
  const preferred = typeof input.preferredChannelId === 'string' ? input.preferredChannelId.trim() : undefined
  if (preferred && !target && input.execution === 'auto' && (sessionVoiceChannel(preferred) || isCustomModalityChannelId(preferred))) return [preferred]
  if (isCustomModalityChannelId(input.execution) && !input.explicitProvider) return [input.execution]
  if (preferred && !input.explicitProvider && isCustomModalityChannelId(preferred)) return [preferred]
  if (target === 'google') return preferred === 'google' || preferred === 'google-vertex' ? [preferred] : ['google-vertex', 'google']
  if (target === 'deepseek' || target === 'openai' || isSpeechChannel(target)) return [target]

  if (input.execution === 'auto' && input.activeApiProvider) {
    const channel = sessionVoiceChannel(input.activeApiProvider)
    return channel && channel !== 'meta_muse' && !isRealtimeChannel(channel) ? [channel] : []
  }
  return VOICE_CHANNEL_IDS.filter(channel => !isRealtimeChannel(channel))
}

function normalizeAudioMimeType(rawMimeType: string, fileName?: string): string {
  const base = rawMimeType.split(';')[0]?.trim().toLowerCase() || ''
  if (base === 'audio/x-wav' || base === 'audio/wave') return 'audio/wav'
  if (base === 'audio/mp3') return 'audio/mpeg'
  if (base === 'audio/x-m4a' || base === 'audio/mp4') return 'audio/m4a'
  if (base && base !== 'application/octet-stream') return base

  const ext = (fileName ?? '').trim().toLowerCase().split('.').pop() ?? ''
  switch (ext) {
    case 'wav':
      return 'audio/wav'
    case 'mp3':
      return 'audio/mpeg'
    case 'ogg':
    case 'opus':
      return 'audio/ogg'
    case 'flac':
      return 'audio/flac'
    case 'm4a':
      return 'audio/m4a'
    case 'aac':
      return 'audio/aac'
    case 'mp4':
      return 'video/mp4'
    case 'webm':
      return 'audio/webm'
    default:
      return 'audio/wav'
  }
}

function defaultExtensionForMimeType(mimeType: string): string {
  switch (mimeType) {
    case 'audio/mpeg':
      return 'mp3'
    case 'audio/ogg':
      return 'ogg'
    case 'audio/flac':
      return 'flac'
    case 'audio/m4a':
    case 'audio/mp4':
      return 'm4a'
    case 'audio/aac':
      return 'aac'
    case 'video/mp4':
      return 'mp4'
    case 'audio/webm':
    case 'video/webm':
      return 'webm'
    default:
      return 'wav'
  }
}

function isDeepSeekSupportedAudioMime(mimeType: string, bytes: Buffer): boolean {
  if (isWavBuffer(bytes)) return true
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'OggS') return true
  return mimeType === 'audio/wav' || mimeType === 'audio/ogg'
}

function extractUpstreamErrorMessage(payload: unknown, fallback: string): string {
  if (typeof payload === 'string' && payload.trim()) {
    return payload.trim().slice(0, 400)
  }
  if (isRecord(payload)) {
    if (typeof payload.message === 'string' && payload.message.trim()) {
      return payload.message.trim().slice(0, 400)
    }
    if (isRecord(payload.error) && typeof payload.error.message === 'string' && payload.error.message.trim()) {
      return payload.error.message.trim().slice(0, 400)
    }
  }
  return fallback
}

async function speechJson(provider: SpeechChannel, credential: VoiceCredentialAttempt, rawFetch: typeof fetch,
  signal: AbortSignal | undefined, payload: Record<string, unknown>) {
  const endpoint = credential.endpoint
  const url = payload.model === MIMO_ASR ? endpoint.asrUrl : endpoint.ttsUrl
  if (!url || endpoint.protocol !== provider + '_official') throw new Error('voice_endpoint_unavailable')
  const response = await rawFetch(url, {
    method: 'POST', signal, redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...(provider === 'minimax'
      ? { Authorization: 'Bearer ' + credential.apiKey } : { 'api-key': credential.apiKey }) },
    body: JSON.stringify(payload),
  })
  if (!response.ok) throw new VoiceUpstreamHttpError(response.status, 'voice_upstream_http_error', provider + ' HTTP ' + response.status)
  const body = await readJsonSafe(response)
  if (!isRecord(body) || body.error) throw new Error('voice_invalid_response')
  return body
}

function mimoMessage(body: Record<string, unknown>) {
  const choice: unknown = Array.isArray(body.choices) ? body.choices[0] : undefined
  if (!isRecord(choice) || !isRecord(choice.message) || choice.finish_reason && choice.finish_reason !== 'stop') throw new Error('voice_invalid_response')
  return choice.message
}

async function synthesizeHttpSpeech(provider: SpeechChannel, credential: VoiceCredentialAttempt, rawFetch: typeof fetch,
  signal: AbortSignal | undefined, model: string, voice: string, text: string, speed: number | undefined, directions: string) {
  // https://platform.minimax.cn/docs/api-reference/speech-t2a-http
  if (provider === 'minimax') {
    const body = await speechJson(provider, credential, rawFetch, signal, {
      model, text, stream: false, language_boost: 'auto', output_format: 'hex',
      voice_setting: { voice_id: voice, ...(speed !== undefined && { speed }) },
      audio_setting: { format: 'mp3', sample_rate: 32000, bitrate: 128000, channel: 1 },
    })
    const code = isRecord(body.base_resp) ? body.base_resp.status_code : undefined
    if (code !== 0) throw new Error('MiniMax 语音合成失败' + (typeof code === 'number' ? ' (' + code + ')' : ''))
    const audio = isRecord(body.data) && body.data.audio
    if (typeof audio !== 'string' || !audio || audio.length % 2 || !/^[0-9a-f]+$/iu.test(audio)) throw new Error('voice_invalid_audio')
    const bytes = Buffer.from(audio, 'hex')
    if (!isContainerizedAudioBuffer(bytes) || isWavBuffer(bytes)) throw new Error('voice_invalid_audio')
    return { bytes, mimeType: 'audio/mpeg' }
  }
  // MiMo synthesizes the assistant message. Only optional style instructions go in the user message.
  const body = await speechJson(provider, credential, rawFetch, signal, {
    model, stream: false, audio: { format: 'wav', voice },
    messages: [...(directions ? [{ role: 'user', content: directions }] : []), { role: 'assistant', content: text }],
  })
  const audio = mimoMessage(body).audio
  if (!isRecord(audio) || typeof audio.data !== 'string') throw new Error('voice_invalid_audio')
  const bytes = Buffer.from(audio.data, 'base64')
  if (!isWavBuffer(bytes)) throw new Error('voice_invalid_audio')
  return { bytes, mimeType: 'audio/wav' }
}

async function readJsonSafe(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => '')
  if (!text.trim()) return undefined
  try {
    return JSON.parse(text) as unknown
  } catch {
    return text
  }
}

function buildGeminiTranscriptionPrompt(language?: string, promptHint?: string): string {
  const clauses = [
    'Transcribe all spoken speech in this audio accurately and verbatim.',
    'Output ONLY the transcribed text itself with proper punctuation, without any preamble, markdown code fences, or commentary.',
    'If the audio contains only silence or no intelligible speech, output an empty string.',
  ]
  if (language?.trim()) {
    clauses.push(`Primary spoken language hint: ${language.trim()}.`)
  }
  if (promptHint?.trim()) {
    clauses.push(`Vocabulary / context hint: ${promptHint.trim()}.`)
  }
  return clauses.join(' ')
}

function extractGenerateContentText(payload: unknown): string {
  if (!isRecord(payload) || !Array.isArray(payload.candidates)) return ''
  const parts: string[] = []
  for (const candidate of payload.candidates) {
    if (!isRecord(candidate) || !isRecord(candidate.content) || !Array.isArray(candidate.content.parts)) {
      continue
    }
    for (const part of candidate.content.parts) {
      if (isRecord(part) && part.thought !== true && typeof part.text === 'string') {
        parts.push(part.text)
      }
    }
    if (parts.length > 0) break
  }
  return parts.join('').trim()
}

function extractInteractionsText(payload: unknown): string {
  if (!isRecord(payload)) return ''
  if (typeof payload.output_text === 'string' && payload.output_text.trim()) {
    return payload.output_text.trim()
  }
  const texts: string[] = []
  if (Array.isArray(payload.steps)) {
    for (const step of payload.steps) {
      if (!isRecord(step) || !Array.isArray(step.content)) continue
      for (const item of step.content) {
        if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') {
          texts.push(item.text)
        }
      }
    }
  }
  if (texts.length === 0 && Array.isArray(payload.outputs)) {
    for (const item of payload.outputs) {
      if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') {
        texts.push(item.text)
      }
    }
  }
  return texts.join('').trim()
}

function extractGenerateContentAudio(payload: unknown): { data: string; mimeType?: string } | null {
  if (!isRecord(payload) || !Array.isArray(payload.candidates)) return null
  for (const candidate of payload.candidates) {
    if (!isRecord(candidate) || !isRecord(candidate.content) || !Array.isArray(candidate.content.parts)) {
      continue
    }
    for (const part of candidate.content.parts) {
      if (!isRecord(part)) continue
      const inlineData = isRecord(part.inlineData)
        ? part.inlineData
        : isRecord(part.inline_data)
          ? part.inline_data
          : undefined
      if (inlineData && typeof inlineData.data === 'string' && inlineData.data.trim()) {
        const mimeType = typeof inlineData.mimeType === 'string'
          ? inlineData.mimeType
          : typeof inlineData.mime_type === 'string'
            ? inlineData.mime_type
            : undefined
        return { data: inlineData.data.trim(), ...(mimeType ? { mimeType } : {}) }
      }
    }
  }
  return null
}

function extractInteractionsAudio(payload: unknown): { data: string; mimeType?: string } | null {
  if (!isRecord(payload)) return null
  if (isRecord(payload.output_audio) && typeof payload.output_audio.data === 'string' && payload.output_audio.data.trim()) {
    const mimeType = typeof payload.output_audio.mime_type === 'string'
      ? payload.output_audio.mime_type
      : typeof payload.output_audio.mimeType === 'string'
        ? payload.output_audio.mimeType
        : undefined
    return { data: payload.output_audio.data.trim(), ...(mimeType ? { mimeType } : {}) }
  }
  if (Array.isArray(payload.steps)) {
    for (let index = payload.steps.length - 1; index >= 0; index -= 1) {
      const step = payload.steps[index]
      if (!isRecord(step) || !Array.isArray(step.content)) continue
      for (let cIdx = step.content.length - 1; cIdx >= 0; cIdx -= 1) {
        const item = step.content[cIdx]
        if (isRecord(item) && item.type === 'audio' && typeof item.data === 'string' && item.data.trim()) {
          const mimeType = typeof item.mime_type === 'string'
            ? item.mime_type
            : typeof item.mimeType === 'string'
              ? item.mimeType
              : undefined
          return { data: item.data.trim(), ...(mimeType ? { mimeType } : {}) }
        }
      }
    }
  }
  if (Array.isArray(payload.outputs)) {
    for (let idx = payload.outputs.length - 1; idx >= 0; idx -= 1) {
      const item = payload.outputs[idx]
      if (isRecord(item) && item.type === 'audio' && typeof item.data === 'string' && item.data.trim()) {
        const mimeType = typeof item.mime_type === 'string'
          ? item.mime_type
          : typeof item.mimeType === 'string'
            ? item.mimeType
            : undefined
        return { data: item.data.trim(), ...(mimeType ? { mimeType } : {}) }
      }
    }
  }
  return null
}

async function uploadTranscriptionFile(file: NonNullable<RuntimeVoiceExecutionDependencies['mediaFile']>, credential: VoiceCredentialAttempt,
  model: string, mimeType: string, displayName: string, fetchImpl: typeof fetch, signal = new AbortController().signal) {
  const transport = createGoogleGenerateContentTransport({ provider: 'google', model, apiKey: credential.apiKey, baseUrl: credential.effectiveBaseUrl }, model, fetchImpl)
  if (!transport) throw new Error('Google 媒体上传不可用。')
  const handle = await fs.open(file.absolutePath, 'r')
  try {
    let sha256 = file.sha256?.replace(/^sha256:/u, '')
    if (!sha256) {
      const hash = createHash('sha256')
      for await (const chunk of handle.createReadStream({ autoClose: false, signal })) hash.update(chunk)
      sha256 = hash.digest('hex')
    }
    return await transport.uploadFile({ handle, sha256, byteLength: file.byteLength, mimeType, displayName }, { signal })
  } finally { await handle.close() }
}

// Vertex inlineData uses Base64 on the wire. Encode at three-byte boundaries while the checked snapshot is open.
function streamAudioJson(body: string, filename: string, signal?: AbortSignal) {
  const marker = '"data":"HBS_AUDIO_STREAM"'
  const offset = body.indexOf(marker)
  if (offset < 0) throw new Error('语音请求格式无效。')
  async function* chunks() {
    yield Buffer.from(body.slice(0, offset) + '"data":"')
    let remainder = Buffer.alloc(0)
    for await (const chunk of createReadStream(filename, { signal })) {
      const bytes = remainder.length ? Buffer.concat([remainder, chunk]) : chunk as Buffer
      const boundary = bytes.length - bytes.length % 3
      yield Buffer.from(bytes.subarray(0,boundary).toString('base64'), 'ascii')
      remainder = Buffer.from(bytes.subarray(boundary))
    }
    yield Buffer.from(remainder.toString('base64') + '"' + body.slice(offset + marker.length))
  }
  return Readable.toWeb(Readable.from(chunks())) as ReadableStream<Uint8Array<ArrayBuffer>>
}

async function transcribeViaGoogleGenerateContent(input: {
  beforeTranscribe: (model: string) => void
  channelId: 'google-vertex' | 'google'
  geminiCacheWritesEnabled?: boolean
  apiKey: string
  effectiveBaseUrl: string | undefined
  model: string
  vertexFile?: string
  fileData?: { fileUri: string; mimeType: string }
  audioBase64: string
  mimeType: string
  language?: string | undefined
  prompt?: string | undefined
  customVocabulary?: readonly string[] | undefined
  rawFetch: typeof fetch
  signal?: AbortSignal | undefined
}): Promise<{ text: string; model: string }> {
  const unaryModel = toGoogleUnaryTranscribeModel(input.model)
  const resolvedEndpoint = resolveGoogleGenerateContentEndpoint(
    {
      provider: input.channelId,
      baseUrl: input.effectiveBaseUrl,
      model: unaryModel,
    },
    unaryModel,
  )
  const requestFetch = input.channelId === GOOGLE_VERTEX_PROVIDER_ID
    ? createGoogleVertexFetch(input.apiKey, resolvedEndpoint.canonicalEndpoint, input.rawFetch)
    : input.rawFetch
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(resolvedEndpoint.vertexModelResource
      ? { 'x-goog-request-params': `model=${encodeURIComponent(resolvedEndpoint.vertexModelResource)}` }
      : {}),
    ...(input.channelId === 'google' ? { 'x-goog-api-key': input.apiKey } : {}),
  }
  const isDedicatedTranscribeModel = resolvedEndpoint.model.toLowerCase().includes('transcribe')
  const omitTemperature = isDedicatedTranscribeModel
    || shouldOmitGoogleTemperature(input.channelId, resolvedEndpoint.model)
  const transcribeLanguageCodes = isDedicatedTranscribeModel
    ? toGeminiTranscribeLanguageCodes(input.language)
    : []
  const audioTranscriptionConfig: Record<string, unknown> = {
    ...(transcribeLanguageCodes.length > 0 ? { languageCodes: transcribeLanguageCodes } : {}),
    ...(input.customVocabulary && input.customVocabulary.length > 0
      ? { customVocabulary: input.customVocabulary.slice(0, 1_000) }
      : {}),
  }
  const audioPart: Record<string, unknown> = input.fileData
    ? { fileData: input.fileData }
    : { inlineData: { mimeType: input.mimeType, data: input.vertexFile ? 'HBS_AUDIO_STREAM' : input.audioBase64 } }
  const parts: Record<string, unknown>[] = isDedicatedTranscribeModel
    ? [audioPart]
    : [
        audioPart,
        { text: buildGeminiTranscriptionPrompt(input.language, input.prompt) },
      ]
  const generationConfig: Record<string, unknown> = isDedicatedTranscribeModel
    ? (Object.keys(audioTranscriptionConfig).length > 0 ? { audioTranscriptionConfig } : {})
    : (omitTemperature ? {} : { temperature: 0 })
  const body = JSON.stringify({
    ...geminiCacheWriteControl({
      provider: input.channelId, baseUrl: input.effectiveBaseUrl, geminiCacheWritesEnabled: input.geminiCacheWritesEnabled,
    }, resolvedEndpoint.model),
    contents: [
      {
        role: 'user',
        parts,
      },
    ],
    ...(Object.keys(generationConfig).length > 0 ? { generationConfig } : {}),
  })
  const streamed = input.vertexFile ? streamAudioJson(body, input.vertexFile, input.signal) : undefined
  input.beforeTranscribe(resolvedEndpoint.model)
  const response = await requestFetch(resolvedEndpoint.generateUrl, {
    method: 'POST',
    headers,
    signal: input.signal,
    body: streamed ?? body,
    ...(streamed ? { duplex: 'half' } : {}),
  })
  const observeId = observeVertexGenerateContent(resolvedEndpoint, response, false)
  const payload = await readJsonSafe(response)
  observeId?.(payload)
  if (!response.ok) {
    throw new VoiceUpstreamHttpError(
      response.status,
      'voice_stt_upstream_http_error',
      extractUpstreamErrorMessage(payload, `${input.channelId} STT request failed with HTTP ${response.status}.`),
    )
  }
  return {
    text: extractGenerateContentText(payload),
    model: resolvedEndpoint.model,
  }
}

async function transcribeViaGoogleChannel(input: {
  beforeTranscribe: (model: string) => void
  channelId: 'google-vertex' | 'google'
  geminiCacheWritesEnabled?: boolean
  credential: VoiceCredentialAttempt
  model: string
  modelExplicitlyPinned: boolean
  vertexFile?: string
  fileData?: { fileUri: string; mimeType: string }
  audioBase64: string
  mimeType: string
  language?: string | undefined
  prompt?: string | undefined
  customVocabulary?: readonly string[] | undefined
  rawFetch: typeof fetch
  signal?: AbortSignal | undefined
}): Promise<{ text: string; model: string }> {
  let bareModel = toGoogleUnaryTranscribeModel(stripGoogleModelPrefix(input.model))
  const isVideoMedia = input.mimeType.trim().toLowerCase().startsWith('video/')
  if (isVideoMedia && bareModel.toLowerCase().includes('transcribe')) {
    if (input.modelExplicitlyPinned) {
      throw new VoiceUpstreamHttpError(
        400,
        'voice_stt_video_model_unsupported',
        `Model '${bareModel}' only accepts audio inputs and cannot transcribe video media (${input.mimeType}). Omit model or choose a Gemini 4 multimodal model (such as ${DEFAULT_GOOGLE_VIDEO_TRANSCRIBE_MODEL}).`,
      )
    }
    bareModel = DEFAULT_GOOGLE_VIDEO_TRANSCRIBE_MODEL
  }
  if (
    input.channelId === 'google'
    && input.credential.endpoint.origin
    && bareModel.toLowerCase().includes('transcribe')
  ) {
    const interactionsUrl = `${input.credential.endpoint.origin}/v1beta/interactions`
    const transcribeLanguageCodes = toGeminiTranscribeLanguageCodes(input.language)
    const transcriptionConfig: Record<string, unknown> = {
      ...(transcribeLanguageCodes.length > 0 ? { language_codes: transcribeLanguageCodes } : {}),
      ...(input.customVocabulary && input.customVocabulary.length > 0
        ? { custom_vocabulary: input.customVocabulary.slice(0, 1_000) }
        : {}),
    }
    input.beforeTranscribe(bareModel)
    const response = await input.rawFetch(interactionsUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': input.credential.apiKey,
        'Api-Revision': GEMINI_INTERACTIONS_API_REVISION,
      },
      signal: input.signal,
      body: JSON.stringify({
        model: bareModel,
        store: false,
        input: [
          {
            type: 'audio',
            ...(input.fileData ? { uri: input.fileData.fileUri } : { data: input.audioBase64 }),
            mime_type: input.mimeType,
          },
        ],
        ...(Object.keys(transcriptionConfig).length > 0
          ? {
              generation_config: {
                transcription_config: transcriptionConfig,
              },
            }
          : {}),
      }),
    })
    if (response.ok) {
      const payload = await readJsonSafe(response)
      if (
        isRecord(payload)
        && (payload.status === 'failed' || Boolean(payload.error) || (Array.isArray(payload.errors) && payload.errors.length > 0))
      ) {
        const failure = googleProtocolError(payload.error ?? payload, 'Gemini Interactions STT failed.')
        throw new VoiceUpstreamHttpError(failure.status ?? 502, 'voice_stt_upstream_http_error', failure.message)
      }
      return {
        text: extractInteractionsText(payload),
        model: bareModel,
      }
    }
    if (response.status !== 404) {
      const payload = await readJsonSafe(response)
      throw new VoiceUpstreamHttpError(
        response.status,
        'voice_stt_upstream_http_error',
        extractUpstreamErrorMessage(payload, `Gemini Interactions STT failed with HTTP ${response.status}.`),
      )
    }
  }

  return transcribeViaGoogleGenerateContent({
    beforeTranscribe: input.beforeTranscribe,
    channelId: input.channelId,
    geminiCacheWritesEnabled: input.geminiCacheWritesEnabled,
    apiKey: input.credential.apiKey,
    effectiveBaseUrl: input.credential.effectiveBaseUrl,
    model: bareModel,
    ...(input.fileData && { fileData: input.fileData }),
    ...(input.vertexFile && { vertexFile: input.vertexFile }),
    audioBase64: input.audioBase64,
    mimeType: input.mimeType,
    language: input.language,
    prompt: input.prompt,
    customVocabulary: input.customVocabulary,
    rawFetch: input.rawFetch,
    signal: input.signal,
  })
}

// A model may run on several engines. Resolve this after credential selection, never from its name.
function compatibleSpeechProtocol(config: ApiProviderConfig, credential: VoiceCredentialAttempt, model: string) {
  const url = credential.effectiveBaseUrl
  if (!isLocalModalityEndpoint(url) || !config.capabilityOverridesByEndpoint) return 'compatible'
  const models = config.capabilityOverridesByEndpoint[fingerprintProviderEndpoint(url)]
  const profile = isRecord(models) && Object.hasOwn(models, model) ? models[model] : undefined
  if (!isRecord(profile) || profile.speechProtocol === undefined) return 'compatible'
  if (profile.speechProtocol === 'audio.cpp') return 'audio.cpp'
  throw new VoiceUpstreamHttpError(400, 'voice_speech_protocol_invalid', '当前本地型号的语音协议配置无法识别。')
}

async function transcribeMultipart(input: {
  protocol: TranscriptionProtocol
  beforeTranscribe: (model: string) => void
  credential: VoiceCredentialAttempt
  model: string
  mediaFile?: RuntimeVoiceExecutionDependencies['mediaFile']
  timestamps?: VoiceTranscribeRequestDto['timestamps']
  audioBytes: Buffer
  mimeType: string
  fileName: string
  language?: string
  prompt?: string
  rawFetch: typeof fetch
  signal?: AbortSignal
}) {
  const { endpoint, apiKey } = input.credential
  const deepseek = input.protocol === 'deepseek'
  const url = deepseek ? endpoint.asrUrl : endpoint.transcriptionsUrl
  if (!url) {
    if (deepseek) throw new VoiceUpstreamHttpError(400, 'deepseek_asr_endpoint_unavailable', 'DeepSeek ASR requires official api.deepseek.com endpoint.')
    throw new VoiceUpstreamHttpError(400, 'openai_stt_endpoint_unavailable', 'OpenAI transcriptions endpoint is unavailable.')
  }
  const file = input.mediaFile
    ? await openAsBlob(input.mediaFile.absolutePath, { type: input.mimeType })
    : new Blob([Uint8Array.from(input.audioBytes)], { type: input.mimeType })
  const { body, suffix } = transcriptionForm(file, input)
  input.beforeTranscribe(input.model)
  const response = await input.rawFetch(url + suffix, {
    method: 'POST', headers: { ...(apiKey && { Authorization: 'Bearer ' + apiKey }) }, body, signal: input.signal,
  })
  const payload = await readJsonSafe(response)
  if (!response.ok) {
    const label = deepseek ? 'DeepSeek ASR' : 'OpenAI STT'
    throw new VoiceUpstreamHttpError(response.status, 'voice_stt_upstream_http_error',
      extractUpstreamErrorMessage(payload, `${label} failed with HTTP ${response.status}.`))
  }
  return decodeTranscription(payload, input.protocol, input.timestamps)
}

async function synthesizeViaGoogleGenerateContent(input: {
  channelId: 'google-vertex' | 'google'
  apiKey: string
  effectiveBaseUrl: string | undefined
  model: string
  voice: string
  text: string
  style?: string | undefined
  rawFetch: typeof fetch
  signal?: AbortSignal | undefined
}): Promise<{ bytes: Buffer; mimeType: string; model: string; voice: string }> {
  const resolvedEndpoint = resolveGoogleGenerateContentEndpoint(
    {
      provider: input.channelId,
      baseUrl: input.effectiveBaseUrl,
      model: input.model,
    },
    input.model,
  )
  const requestFetch = input.channelId === GOOGLE_VERTEX_PROVIDER_ID
    ? createGoogleVertexFetch(input.apiKey, resolvedEndpoint.canonicalEndpoint, input.rawFetch)
    : input.rawFetch
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(resolvedEndpoint.vertexModelResource
      ? { 'x-goog-request-params': `model=${encodeURIComponent(resolvedEndpoint.vertexModelResource)}` }
      : {}),
    ...(input.channelId === 'google' ? { 'x-goog-api-key': input.apiKey } : {}),
  }
  const response = await requestFetch(resolvedEndpoint.generateUrl, {
    method: 'POST',
    headers,
    signal: input.signal,
    body: JSON.stringify({
      contents: [
        {
          role: 'user',
          parts: [
            {
              text: input.text,
              ...(input.style ? { speechMetadata: { style: input.style } } : {}),
            },
          ],
        },
      ],
      generationConfig: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: {
            prebuiltVoiceConfig: {
              voiceName: input.voice,
            },
          },
        },
      },
    }),
  })
  const observeId = observeVertexGenerateContent(resolvedEndpoint, response, false)
  const payload = await readJsonSafe(response)
  observeId?.(payload)
  if (!response.ok) {
    throw new VoiceUpstreamHttpError(
      response.status,
      'voice_tts_upstream_http_error',
      extractUpstreamErrorMessage(payload, `${input.channelId} TTS failed with HTTP ${response.status}.`),
    )
  }
  const extracted = extractGenerateContentAudio(payload)
  if (!extracted) {
    throw new Error(`${input.channelId} TTS response did not include inline audio data.`)
  }
  const decoded = Buffer.from(extracted.data, 'base64')
  const playable = ensurePlayableAudioBytes(decoded, extracted.mimeType, GOOGLE_DEFAULT_PCM_SAMPLE_RATE)
  return {
    bytes: playable.bytes,
    mimeType: playable.mimeType,
    model: resolvedEndpoint.model,
    voice: input.voice,
  }
}

async function synthesizeViaGoogleChannel(input: {
  channelId: 'google-vertex' | 'google'
  credential: VoiceCredentialAttempt
  model: string
  voice: string
  text: string
  style?: string | undefined
  rawFetch: typeof fetch
  signal?: AbortSignal | undefined
}): Promise<{ bytes: Buffer; mimeType: string; model: string; voice: string }> {
  const bareModel = stripGoogleModelPrefix(input.model)
  if (input.channelId === 'google' && input.credential.endpoint.origin) {
    const interactionsUrl = `${input.credential.endpoint.origin}/v1beta/interactions`
    const response = await input.rawFetch(interactionsUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': input.credential.apiKey,
        'Api-Revision': GEMINI_INTERACTIONS_API_REVISION,
      },
      signal: input.signal,
      body: JSON.stringify({
        model: bareModel,
        store: false,
        input: [
          {
            type: 'user_input',
            content: [
              {
                type: 'text',
                text: input.text,
                ...(input.style ? { annotations: [{ type: 'speech_metadata', style: input.style }] } : {}),
              },
            ],
          },
        ],
        response_format: { type: 'audio' },
        generation_config: {
          speech_config: [{ voice: input.voice }],
        },
      }),
    })
    if (response.ok) {
      const payload = await readJsonSafe(response)
      if (
        isRecord(payload)
        && (payload.status === 'failed' || Boolean(payload.error) || (Array.isArray(payload.errors) && payload.errors.length > 0))
      ) {
        const failure = googleProtocolError(payload.error ?? payload, 'Gemini Interactions TTS failed.')
        throw new VoiceUpstreamHttpError(failure.status ?? 502, 'voice_tts_upstream_http_error', failure.message)
      }
      const extracted = extractInteractionsAudio(payload)
      if (!extracted) {
        throw new Error('Gemini Interactions TTS response did not contain audio data.')
      }
      const decoded = Buffer.from(extracted.data, 'base64')
      const playable = ensurePlayableAudioBytes(decoded, extracted.mimeType, GOOGLE_DEFAULT_PCM_SAMPLE_RATE)
      return {
        bytes: playable.bytes,
        mimeType: playable.mimeType,
        model: bareModel,
        voice: input.voice,
      }
    }
    if (response.status !== 404 && response.status !== 400) {
      const payload = await readJsonSafe(response)
      throw new VoiceUpstreamHttpError(
        response.status,
        'voice_tts_upstream_http_error',
        extractUpstreamErrorMessage(payload, `Gemini Interactions TTS failed with HTTP ${response.status}.`),
      )
    }
  }

  return synthesizeViaGoogleGenerateContent({
    channelId: input.channelId,
    apiKey: input.credential.apiKey,
    effectiveBaseUrl: input.credential.effectiveBaseUrl,
    model: bareModel,
    voice: input.voice,
    text: input.text,
    ...(input.style ? { style: input.style } : {}),
    rawFetch: input.rawFetch,
    signal: input.signal,
  })
}

async function synthesizeViaDeepSeekChannel(input: {
  credential: VoiceCredentialAttempt
  voice: string
  text: string
  rawFetch: typeof fetch
  signal?: AbortSignal | undefined
}): Promise<{ bytes: Buffer; mimeType: string; model: string; voice: string }> {
  const ttsUrl = input.credential.endpoint.ttsUrl
  if (!ttsUrl) {
    throw new VoiceUpstreamHttpError(400, 'deepseek_tts_endpoint_unavailable', 'DeepSeek TTS requires official api.deepseek.com endpoint.')
  }
  const response = await input.rawFetch(ttsUrl, {
    method: 'POST',
    headers: {
...(input.credential.apiKey && { Authorization: 'Bearer ' + input.credential.apiKey }),
      'Content-Type': 'application/json',
    },
    signal: input.signal,
    body: JSON.stringify({
      text: input.text,
      voice_id: input.voice,
      format: 'wav',
      filter_markdown: true,
    }),
  })
  if (!response.ok) {
    const payload = await readJsonSafe(response)
    throw new VoiceUpstreamHttpError(
      response.status,
      'voice_tts_upstream_http_error',
      extractUpstreamErrorMessage(payload, `DeepSeek TTS failed with HTTP ${response.status}.`),
    )
  }
  const rawBytes = Buffer.from(await response.arrayBuffer())
  if (rawBytes.length === 0) {
    throw new Error('DeepSeek TTS returned an empty audio stream.')
  }
  const playable = ensurePlayableAudioBytes(
    rawBytes,
    response.headers.get('content-type') ?? 'audio/wav',
    GOOGLE_DEFAULT_PCM_SAMPLE_RATE,
  )
  return {
    bytes: playable.bytes,
    mimeType: playable.mimeType,
    model: DEFAULT_DEEPSEEK_TTS_MODEL,
    voice: input.voice,
  }
}

export function decodeWebSocketMessageText(data: unknown): string {
  if (typeof data === 'string') return data
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8')
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8')
  return ''
}

function parseHandshakeHttpStatus(reason: string): number | undefined {
  const match = /Unexpected response code:\s*([1-5]\d{2})\b/u.exec(reason)
  if (match) return Number(match[1])
  if (reason.startsWith('HTTP Authentication failed;')) return 401
  return undefined
}

async function requestSpeechHttp(input: {
  credential: VoiceCredentialAttempt
  model: string
  text: string
  speed?: number
  rawFetch: typeof fetch
  signal?: AbortSignal
}, options: Parameters<typeof speechBody>[1]) {
  const { endpoint, apiKey } = input.credential
  const official = options.protocol === 'official'
  if (!endpoint.baseUrl || official && endpoint.protocol !== 'openai_official') throw new Error('openai_speech_endpoint_unavailable')
  const response = await input.rawFetch(endpoint.baseUrl + '/audio/speech', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...(apiKey && { Authorization: 'Bearer ' + apiKey }) },
    ...(official && { redirect: 'error' }), signal: input.signal,
    body: JSON.stringify(speechBody(input, options)),
  })
  if (!response.ok) {
    const message = official ? extractUpstreamErrorMessage(await readJsonSafe(response), `OpenAI TTS failed with HTTP ${response.status}.`)
      : 'HTTP ' + response.status
    throw new VoiceUpstreamHttpError(response.status, 'voice_tts_upstream_http_error', message)
  }
  return response
}

async function synthesizeViaOpenAIRealtimeChannel(input: {
  credential: VoiceCredentialAttempt
  model: string
  voice: string
  text: string
  connectWebSocket: ConnectVoiceWebSocket
  directions?: string
  signal?: AbortSignal | undefined
}): Promise<{ bytes: Buffer; mimeType: string; model: string; voice: string }> {
  const baseWsUrl = input.credential.endpoint.realtimeWsUrl
  if (!baseWsUrl) {
    throw new VoiceUpstreamHttpError(
      400,
      'openai_realtime_endpoint_unavailable',
      'OpenAI Realtime TTS requires an official api.openai.com endpoint.',
    )
  }
  const url = `${baseWsUrl}?model=${encodeURIComponent(input.model)}`
  const pcmChunks: Buffer[] = []

  await new Promise<void>((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(new Error('OpenAI Realtime TTS request was aborted.'))
      return
    }
    let settled = false
    let socketHandle: VoiceWebSocketHandle | undefined
    const finish = (err?: Error) => {
      if (settled) return
      settled = true
      if (abortListener && input.signal) {
        input.signal.removeEventListener('abort', abortListener)
      }
      socketHandle?.close(1000, 'tts_complete')
      if (err) reject(err)
      else resolve()
    }
    const abortListener = input.signal
      ? () => finish(new Error('OpenAI Realtime TTS request was aborted.'))
      : undefined
    if (abortListener && input.signal) {
      input.signal.addEventListener('abort', abortListener, { once: true })
    }

    // GA Realtime models (gpt-realtime-2.1 / gpt-realtime-2.1-mini) MUST NOT send OpenAI-Beta: realtime=v1.
    socketHandle = input.connectWebSocket(
      url,
      { Authorization: `Bearer ${input.credential.apiKey}` },
      {
        opened: () => {
          try {
            socketHandle?.send(JSON.stringify({
              type: 'session.update',
              session: {
                type: 'realtime',
                output_modalities: ['audio'],
                instructions:
                  'You are a verbatim text-to-speech reader. Read the user provided text aloud naturally and accurately, word for word, in its original language, without adding introductions, answers, or commentary.' + (input.directions ? '\n' + input.directions : ''),
                audio: {
                  output: {
                    format: { type: 'audio/pcm', rate: OPENAI_REALTIME_SAMPLE_RATE },
                    voice: input.voice,
                  },
                },
              },
            }))
            socketHandle?.send(JSON.stringify({
              type: 'conversation.item.create',
              item: {
                type: 'message',
                role: 'user',
                content: [{ type: 'input_text', text: input.text }],
              },
            }))
            socketHandle?.send(JSON.stringify({
              type: 'response.create',
            }))
          } catch (sendErr) {
            finish(sendErr instanceof Error ? sendErr : new Error(String(sendErr)))
          }
        },
        message: (raw) => {
          const textData = decodeWebSocketMessageText(raw)
          if (!textData) return
          let event: unknown
          try {
            event = JSON.parse(textData)
          } catch {
            return
          }
          if (!isRecord(event) || typeof event.type !== 'string') return
          if (
            (event.type === 'response.output_audio.delta' || event.type === 'response.audio.delta')
            && typeof event.delta === 'string'
            && event.delta
          ) {
            pcmChunks.push(Buffer.from(event.delta, 'base64'))
            return
          }
          if (event.type === 'error') {
            const errObj = isRecord(event.error) ? event.error : event
            const code = typeof errObj.code === 'string' ? errObj.code : 'openai_realtime_error'
            const msg = typeof errObj.message === 'string' ? errObj.message : 'OpenAI Realtime WebSocket returned an error.'
            const status = code === 'invalid_api_key' ? 401 : code === 'insufficient_quota' || code === 'rate_limit_exceeded' ? 429 : 400
            finish(new VoiceUpstreamHttpError(status, code, msg))
            return
          }
          if (event.type === 'response.done') {
            if (isRecord(event.response) && typeof event.response.status === 'string' && event.response.status !== 'completed') {
              const details = isRecord(event.response.status_details) && isRecord(event.response.status_details.error)
                ? event.response.status_details.error
                : undefined
              const msg = details && typeof details.message === 'string'
                ? details.message
                : `OpenAI Realtime response ended with status "${event.response.status}".`
              finish(new VoiceUpstreamHttpError(400, 'openai_realtime_response_failed', msg))
              return
            }
            finish()
          }
        },
        closed: (code, reason) => {
          if (settled) return
          const status = parseHandshakeHttpStatus(reason)
          const msg = reason || `OpenAI Realtime WebSocket closed (code ${code}) before response.done completed.`
          finish(
            status !== undefined
              ? new VoiceUpstreamHttpError(status, 'openai_realtime_handshake_failed', msg)
              : new Error(msg),
          )
        },
        error: (err) => finish(err),
      },
    )
  })

  const pcmBuffer = Buffer.concat(pcmChunks)
  if (pcmBuffer.length === 0) {
    throw new Error('OpenAI Realtime TTS returned no audio chunks.')
  }
  return {
    bytes: wrapPcm16AsWav(pcmBuffer, OPENAI_REALTIME_SAMPLE_RATE, 1),
    mimeType: 'audio/wav',
    model: input.model,
    voice: input.voice,
  }
}

export async function transcribeSpeech(
  rawRequest: unknown,
  deps: RuntimeVoiceExecutionDependencies = {},
): Promise<VoiceTranscribeResultDto> {
  if (!isRecord(rawRequest)) {
    return {
      ok: false,
      text: '',
      reasonCode: 'voice_transcribe_request_invalid',
      error: 'Invalid speech transcription request payload.',
    }
  }
  const request = rawRequest as Partial<VoiceTranscribeRequestDto>
  const rawBase64 = typeof request.audioBase64 === 'string' ? request.audioBase64.trim() : ''
  if (!rawBase64 && !deps.mediaFile) {
    return {
      ok: false,
      text: '',
      reasonCode: 'voice_transcribe_audio_empty',
      error: '录音数据为空，请重试。',
    }
  }
  const cleanedBase64 = rawBase64.replace(/^data:[^;]+;base64,/iu, '')
  let audioBytes: Buffer
  try {
    audioBytes = Buffer.from(cleanedBase64, 'base64')
  } catch {
    return {
      ok: false,
      text: '',
      reasonCode: 'voice_transcribe_audio_invalid',
      error: '音频编码无法解析。',
    }
  }
  if ((deps.mediaFile?.byteLength ?? audioBytes.length) === 0) {
    return {
      ok: false,
      text: '',
      reasonCode: 'voice_transcribe_audio_empty',
      error: '录音内容为空，未检测到有效音频。',
    }
  }

  let explicitProvider: VoiceProviderId | undefined
  if (request.provider !== undefined) {
    if (!isVoiceProviderId(request.provider)) {
      return {
        ok: false,
        text: '',
        reasonCode: 'voice_provider_invalid',
        error: '语音识别渠道参数无效。',
      }
    }
    explicitProvider = request.provider
  }
  const explicitModel = typeof request.model === 'string' && request.model.trim()
    ? request.model.trim()
    : undefined
  if (!explicitProvider && explicitModel && !request.channelId) {
    explicitProvider = inferVoiceProviderFromModel(explicitModel)
  }

  const sessionId = typeof request.sessionId === 'string' && request.sessionId.trim()
    ? request.sessionId.trim()
    : undefined
  const sessionMeta = safeReadSessionMetadata(sessionId, deps.readSessionMetadata)
  const config = scopedVoiceConfig(deps.configSnapshot ?? loadConfig(), sessionMeta)
  const inheritedPref = inheritSessionSpeechToTextExecution(
    sessionMeta,
    config.agentProfiles ?? [],
    config.voiceSettings?.speechToText?.execution,
  )
  const effectiveExecution = resolveSpeechToTextExecutionPreference(
    normalizeSpeechToTextExecutionPreference(inheritedPref) ?? config.voiceSettings?.speechToText?.execution,
    'auto',
  )
  if (!explicitProvider && !explicitModel && effectiveExecution === 'off') {
    return {
      ok: false,
      text: '',
      reasonCode: 'speech_to_text_disabled',
      error: '语音转文字（STT）已在「能力路由 › 语音」中关闭。',
    }
  }

  const mimeType = normalizeAudioMimeType(
    typeof request.mimeType === 'string' ? request.mimeType : 'audio/wav',
    request.fileName,
  )
  const fileName = typeof request.fileName === 'string' && request.fileName.trim()
    ? request.fileName.trim()
    : `speech.${defaultExtensionForMimeType(mimeType)}`

  if (explicitProvider === 'deepseek') {
    if ((deps.mediaFile?.byteLength ?? audioBytes.length) > DEEPSEEK_ASR_MAX_BYTES) {
      return {
        ok: false,
        text: '',
        provider: 'deepseek',
        reasonCode: 'deepseek_asr_file_too_large',
        error: 'DeepSeek ASR 单文件上限为 8 MiB，请缩短音频或切换至 Google Vertex AI / Gemini / OpenAI 渠道。',
      }
    }
    if (!deps.mediaFile && !isDeepSeekSupportedAudioMime(mimeType, audioBytes)) {
      return {
        ok: false,
        text: '',
        provider: 'deepseek',
        reasonCode: 'deepseek_asr_format_unsupported',
        error: 'DeepSeek ASR 仅支持 WAV (PCM) 与 Ogg Opus 音频格式，请切换至 Google Vertex AI / Gemini / OpenAI 渠道。',
      }
    }
  }

  const preferredChannel = request.channelId ?? (
    effectiveExecution === 'auto' ? undefined : config.voiceSettings?.speechToText?.channelId
  )
  const candidateChannelIds = deps.agentSelection && request.channelId && explicitModel
    ? [request.channelId] : buildOrderedVoiceChannelCandidates({
    explicitProvider: !isCustomModalityChannelId(request.channelId) && (request.provider || !isCustomModalityChannelId(preferredChannel) && !isCustomModalityChannelId(effectiveExecution)) ? explicitProvider : undefined,
    execution: effectiveExecution,
    preferredChannelId: preferredChannel,
    activeApiProvider: sessionVoiceProvider(sessionMeta, config, request.sessionAgentRoute?.apiProvider),
  })
  const transport = deps.fetchImpl ?? resolveProviderHostFetch()
  const submit = (provider: string, model: string | undefined) =>
    deps.dictationPurpose && beginAsrAttempt(deps.dictationPurpose, {
      sessionId, provider, model, installationId: deps.dictationInstallationId, secretary: !!deps.secretaryDictation,
    })
  const pluginId = candidateChannelIds.find(id => id.startsWith('plugin:'))
  const stt = config.voiceSettings?.speechToText
  const configuredLanguage = resolveVoiceRecognitionLanguage(stt?.recognitionLanguage, DEFAULT_VOICE_RECOGNITION_LANGUAGE)
  const effectiveLanguage = typeof request.language === 'string' && request.language.trim()
    ? request.language.trim()
    : configuredLanguage !== 'auto' ? configuredLanguage : undefined
  // Only a dictation target can opt in to project terms. Media tools and ordinary
  // voice messages do not inherit this disclosure from the active chat window.
  const location = !deps.mediaFile && !deps.dictationInstallationId && !request.privateInput && request.workspacePath !== undefined
    && (!pluginId || stt?.dictationPolicy?.allowExtensions === true)
    ? dictationLocation(request.sessionId, request.workspacePath) : undefined
  const normalizedVocabulary = location?.allowed
    ? dictationVocabulary(stt, location.workspacePath, sessionId)
    : pluginId || deps.dictationInstallationId || request.privateInput || location ? [] : normalizeVoiceVocabularyList(stt?.vocabulary)
  const assertCurrentVocabulary = () => {
    if (!location?.allowed || !normalizedVocabulary.length) return
    const live = deps.configSnapshot ?? loadConfig(['voiceSettings'])
    const current = dictationLocation(sessionId, request.workspacePath)
    if (!current.allowed || current.binding !== location.binding
      || JSON.stringify(scopedVoiceConfig(live, sessionMeta).voiceSettings?.speechToText) !== JSON.stringify(stt)) {
      throw new Error('听写词汇或所属工作区已更改。')
    }
  }
  const vocabularyHint = formatVoiceVocabularyHint(normalizedVocabulary)
  const callerPrompt = typeof request.prompt === 'string' && request.prompt.trim() ? request.prompt.trim() : undefined
  const effectivePrompt = callerPrompt && vocabularyHint
    ? `${callerPrompt}\n${vocabularyHint}`
    : callerPrompt ?? vocabularyHint
  if (pluginId) {
    const model = explicitModel ?? config.voiceSettings?.speechToText?.openaiModel
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'hbs-stt-'))
    let finish: ReturnType<typeof submit>
    try {
      const media = deps.mediaFile?.absolutePath ?? path.join(directory, 'input' + path.extname(fileName))
      if (!deps.mediaFile) await fs.writeFile(media, audioBytes, { flag: 'wx', mode: 0o600 })
      const transcription = await callModalityProvider({ kind: 'stt', channelId: pluginId, files: { media }, signal: deps.signal ?? new AbortController().signal,
        beforeSubmit() {
          deps.beforePluginSubmit?.()
          assertCurrentVocabulary()
          finish = submit(pluginId, model)
        },
        args: { mimeType, ...(model && { model }), ...(request.timestamps && { timestamps: request.timestamps }), ...(effectiveLanguage && { language: effectiveLanguage }), ...(effectivePrompt && { prompt: effectivePrompt }) } }, async result => {
        if (typeof result.text !== 'string') throw new Error('转写响应无效。')
        return { ok: true, text: result.text, channelId: pluginId, model, ...transcriptionDetails(result, result.text, request.timestamps) }
      })
      finish?.('completed')
      return transcription
    } catch (error) {
      finish?.(deps.signal?.aborted ? 'cancelled' : 'failed')
      return { ok: false, text: '', channelId: pluginId, error: String(error), reasonCode: 'voice_stt_plugin_error' }
    }
    finally { await fs.rm(directory, { recursive: true, force: true }) }
  }
  const configuredChannels: ResolvedVoiceChannel[] = []
  for (const channelId of candidateChannelIds) {
    const inspected = inspectConfiguredVoiceChannel(channelId, config)
    if (!inspected || !inspected.endpoint.supportsSpeechToText) continue
    if (
      channelId === 'deepseek'
      && explicitProvider !== 'deepseek'
      && effectiveExecution === 'auto'
      && ((deps.mediaFile?.byteLength ?? audioBytes.length) > DEEPSEEK_ASR_MAX_BYTES || !deps.mediaFile && !isDeepSeekSupportedAudioMime(mimeType, audioBytes))
    ) {
      continue
    }
    configuredChannels.push(inspected)
  }

  if (configuredChannels.length === 0) {
    return {
      ok: false,
      text: '',
      reasonCode: 'voice_stt_no_channel_configured',
      error: '未找到可用的语音识别渠道，请在「模型与渠道」中配置 Google Vertex AI、Gemini API、DeepSeek 官方或 OpenAI 密钥。',
    }
  }

  const useAutoSttDefaults = effectiveExecution === 'auto' && !isCustomModalityChannelId(request.channelId)
  const googleModel = explicitModel && (explicitProvider === 'google' || explicitProvider === undefined)
    ? explicitModel
    : useAutoSttDefaults
      ? DEFAULT_GOOGLE_STT_MODEL
      : normalizeModalityModelId(config.voiceSettings?.speechToText?.googleModel, DEFAULT_GOOGLE_STT_MODEL)
  const openaiModel = explicitModel && (explicitProvider === 'openai' || explicitProvider === undefined)
    ? explicitModel
    : useAutoSttDefaults
      ? DEFAULT_OPENAI_STT_MODEL
      : normalizeModalityModelId(config.voiceSettings?.speechToText?.openaiModel, DEFAULT_OPENAI_STT_MODEL)

  const openaiLanguage = toIso6391VoiceLanguageCode(effectiveLanguage)
  // `custom_vocabulary` biases ASR toward short terms/proper nouns only; do
  // not split natural-language prompt instructions into vocabulary phrases.
  const googleCustomVocabulary = normalizedVocabulary.slice(0, 1_000)

  const secrets = configuredChannels.flatMap(collectVoiceChannelSecrets)
  let lastErrorMessage = '语音转写请求失败。'
  let lastReasonCode = 'voice_stt_failed'
  const recovery: ModalityCredentialRecovery = {}

  for (const channel of configuredChannels) {
    const preset = channel.channelId === GOOGLE_VERTEX_PROVIDER_ID || channel.channelId === 'google' ? googleModel
      : channel.channelId === 'xiaomi_mimo' ? explicitModel ?? MIMO_ASR
      : channel.channelId === 'deepseek' ? DEFAULT_DEEPSEEK_STT_MODEL : openaiModel
    if (channel.channelId === 'xiaomi_mimo' && preset !== MIMO_ASR) continue
    const admission = providerAdmission(channel.channelId, channel.providerConfig)
    const channelModel = useAutoSttDefaults && !explicitModel ? admission.resolve('stt', preset) : preset
    const decision = admission.decide(channelModel, 'stt')
    if (!decision.available || ((deps.agentSelection && explicitModel || useAutoSttDefaults && !explicitModel) && !decision.automatic)) continue
    const excludedCredentialIds: string[] = []
    while (true) {
      // Video has its own model selection and explicit audio-only model error.
      const credential = mimeType.startsWith('video/')
        ? selectNextVoiceCredential(channel, sessionId, excludedCredentialIds, recovery)
        : selectTranscriptionCredential(channel, channelModel, sessionId, excludedCredentialIds, recovery)
      if (!credential) break
      if ('reasonCode' in credential) {
        if (preferredChannel === GOOGLE_VERTEX_PROVIDER_ID) return { ok: false, text: '', ...credential }
        lastReasonCode = credential.reasonCode
        lastErrorMessage = credential.error
        break
      }
      excludedCredentialIds.push(credential.credentialId)
      const rawFetch = restrictLoopbackFetch(credential.effectiveBaseUrl, transport)
      let finish: ReturnType<typeof submit>
      const beforeTranscribe = (model: string) => {
        deps.signal?.throwIfAborted()
        assertCurrentVocabulary()
        finish?.('failed')
        finish = submit(channel.channelId, model)
      }
      try {
        if (channel.channelId === GOOGLE_VERTEX_PROVIDER_ID || channel.channelId === 'google') {
          const outcome = await transcribeViaGoogleChannel({
            beforeTranscribe,
            channelId: channel.channelId,
            geminiCacheWritesEnabled: channel.providerConfig.protocolAdapterId || channel.providerConfig.authType === 'oauth'
              ? undefined : channel.providerConfig.geminiCacheWritesEnabled,
            credential,
            model: channelModel,
            modelExplicitlyPinned: Boolean(explicitModel),
            audioBase64: cleanedBase64,
            ...(deps.mediaFile && channel.channelId === GOOGLE_VERTEX_PROVIDER_ID && { vertexFile: deps.mediaFile.absolutePath }),
            ...(deps.mediaFile && channel.channelId === 'google' && { fileData: await uploadTranscriptionFile(deps.mediaFile, credential, channelModel, mimeType, fileName, rawFetch, deps.signal) }),
            mimeType,
            language: effectiveLanguage,
            prompt: effectivePrompt,
            customVocabulary: googleCustomVocabulary.length > 0 ? googleCustomVocabulary : undefined,
            rawFetch,
            signal: deps.signal,
          })
          finish?.('completed')
          return {
            ok: true,
            text: outcome.text,
            provider: 'google',
            channelId: channel.channelId,
            model: outcome.model,
          }
        }
        if (channel.channelId === 'xiaomi_mimo') {
          const size = deps.mediaFile?.byteLength ?? audioBytes.length
          if (Math.ceil(size / 3) * 4 > 10 * 1024 * 1024) throw new VoiceUpstreamHttpError(413, 'mimo_asr_size_limit', 'MiMo ASR 的 Base64 音频上限为 10 MB，请分段识别。')
          if (request.timestamps) throw new Error('missing_transcription_timeline')
          if (mimeType !== 'audio/wav' && mimeType !== 'audio/mpeg') throw new VoiceUpstreamHttpError(400, 'mimo_asr_format_unsupported', 'MiMo ASR 支持 WAV 和 MP3 音频。')
          const bytes = deps.mediaFile ? await fs.readFile(deps.mediaFile.absolutePath) : audioBytes
          const language = effectiveLanguage?.toLowerCase().split(/[-_]/u)[0]
          const data = bytes.toString('base64')
          if (data.length > 10 * 1024 * 1024) throw new VoiceUpstreamHttpError(413, 'mimo_asr_size_limit', 'MiMo ASR 的 Base64 音频上限为 10 MB，请分段识别。')
          beforeTranscribe(channelModel)
          const payload = await speechJson('xiaomi_mimo', credential, rawFetch, deps.signal, {
            model: channelModel, stream: false,
            messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'data:' + mimeType + ';base64,' + data } }] }],
            asr_options: { language: language === 'zh' || language === 'en' ? language : 'auto' },
          })
          const message = mimoMessage(payload)
          if (typeof message.content !== 'string') throw new Error('invalid_transcription_output')
          finish?.('completed')
          return { ok: true, text: message.content.trim(), provider: 'xiaomi_mimo', channelId: 'xiaomi_mimo', model: channelModel }
        }
        const deepseek = channel.channelId === 'deepseek'
        if (deepseek && deps.mediaFile && deps.mediaFile.byteLength > DEEPSEEK_ASR_MAX_BYTES) {
          throw new VoiceUpstreamHttpError(413, 'deepseek_asr_size_limit', 'DeepSeek ASR 单文件上限为 8 MiB。')
        }
        const model = deepseek ? DEFAULT_DEEPSEEK_STT_MODEL : channelModel
        const outcome = await transcribeMultipart({
          protocol: deepseek ? 'deepseek' : compatibleSpeechProtocol(channel.providerConfig, credential, model),
          beforeTranscribe, mediaFile: deps.mediaFile, timestamps: request.timestamps,
          credential, model, audioBytes, mimeType, fileName, language: openaiLanguage, prompt: effectivePrompt,
          rawFetch, signal: deps.signal,
        })
        finish?.('completed')
        return { ok: true, ...outcome, provider: deepseek ? 'deepseek' : 'openai', channelId: channel.channelId, model }
      } catch (err) {
        finish?.(deps.signal?.aborted ? 'cancelled' : 'failed')
        if (err instanceof Error && err.message === 'usage_budget') {
          return { ok: false, text: '', reasonCode: 'usage_budget', error: '听写预算不足。' }
        }
        if (deps.signal?.aborted) {
          return {
            ok: false,
            text: '',
            reasonCode: 'voice_stt_aborted',
            error: '语音识别已取消。',
          }
        }
        const rawMsg = err instanceof Error ? err.message : String(err)
        if (/^(?:invalid_transcription_(?:output|segment|word|time|event|speaker)|missing_transcription_timeline)$/u.test(rawMsg))
          return { ok: false, text: '', reasonCode: rawMsg, error: '转写服务未返回有效的时间轴。' }
        lastErrorMessage = redactModalitySecret(rawMsg, secrets)
        lastReasonCode = 'voice_stt_failed'
        if (err instanceof VoiceUpstreamHttpError) {
          lastReasonCode = err.reasonCode
          if (err.reasonCode === 'voice_stt_video_model_unsupported') {
            return {
              ok: false,
              text: '',
              reasonCode: err.reasonCode,
              error: lastErrorMessage,
            }
          }
          if (isRetryableCredentialHttpStatus(err.status)) {
            continue
          }
        }
        break
      }
    }
  }

  return {
    ok: false,
    text: '',
    reasonCode: lastReasonCode,
    ...recovery,
    error: lastErrorMessage,
  }
}

export async function synthesizeSpeech(
  rawRequest: unknown,
  deps: RuntimeVoiceExecutionDependencies = {},
): Promise<VoiceSynthesizeResultDto> {
  if (!isRecord(rawRequest)) {
    return {
      ok: false,
      reasonCode: 'voice_synthesize_request_invalid',
      error: 'Invalid speech synthesis request payload.',
    }
  }
  const request = rawRequest as Partial<VoiceSynthesizeRequestDto>
  const requestedSpeed = Number.isFinite(request.speed) ? request.speed : undefined
  const hints = deps.speechHints
  const hintSpeed = Number.isFinite(hints?.speed) ? hints?.speed : undefined
  const speed = requestedSpeed ?? hintSpeed
  const rawText = typeof request.text === 'string' ? request.text : ''
  if (!rawText.trim()) {
    return {
      ok: false,
      reasonCode: 'voice_synthesize_text_empty',
      error: '当前消息没有可朗读的正文内容。',
    }
  }

  let explicitProvider: VoiceProviderId | undefined
  if (request.provider !== undefined) {
    if (!isVoiceProviderId(request.provider)) {
      return {
        ok: false,
        reasonCode: 'voice_provider_invalid',
        error: '语音朗读渠道参数无效。',
      }
    }
    explicitProvider = request.provider
  }
  const explicitModel = typeof request.model === 'string' && request.model.trim()
    ? request.model.trim()
    : undefined
  if (!explicitProvider && explicitModel && !request.channelId) {
    explicitProvider = inferVoiceProviderFromModel(openAiSpeechProfile(explicitModel)?.model ?? explicitModel)
  }

  const sessionId = typeof request.sessionId === 'string' && request.sessionId.trim()
    ? request.sessionId.trim()
    : undefined
  const sessionMeta = safeReadSessionMetadata(sessionId, deps.readSessionMetadata)
  const config = scopedVoiceConfig(deps.configSnapshot ?? loadConfig(), sessionMeta)
  const inheritedPref = inheritSessionTextToSpeechExecution(
    sessionMeta,
    config.agentProfiles ?? [],
    config.voiceSettings?.textToSpeech?.execution,
  )
  const effectiveExecution = resolveTextToSpeechExecutionPreference(
    normalizeTextToSpeechExecutionPreference(inheritedPref) ?? config.voiceSettings?.textToSpeech?.execution,
    'auto',
  )
  if (!explicitProvider && !explicitModel && effectiveExecution === 'off') {
    return {
      ok: false,
      reasonCode: 'text_to_speech_disabled',
      error: '语音朗读（TTS）已在「能力路由 › 语音」中关闭。',
    }
  }

  const voiceChoice = await resolveCallVoice(request.voice, config, sessionMeta, 'speech', request.sessionId)
  const activeApiProvider = sessionVoiceProvider(sessionMeta, config, request.sessionAgentRoute?.apiProvider)
  const preferredChannel = request.channelId ?? (
    effectiveExecution === 'auto' ? undefined : config.voiceSettings?.textToSpeech?.channelId
  )
  const candidateChannelIds = buildOrderedVoiceChannelCandidates({
    explicitProvider: !isCustomModalityChannelId(request.channelId) && (request.provider || !isCustomModalityChannelId(preferredChannel) && !isCustomModalityChannelId(effectiveExecution)) ? explicitProvider : undefined,
    execution: effectiveExecution,
    preferredChannelId: preferredChannel,
    activeApiProvider,
  })
  const packs = resolveHostEffectiveRegexPacks()
  const projectSpeech = (apiProvider: string, modelId?: string, isRemoteProvider = true) => {
    const result = evaluateRegexPipeline({ text: rawText, stage: 'tts', packs,
      context: { sceneIds: [sessionMeta?.sessionProfile === 'secretary' ? 'secretary' : 'chat'], modelId, apiProvider, isRemoteProvider } })
    if (result.blocked) return { ok: false as const, reasonCode: 'voice_synthesize_blocked', error: result.blockReason ?? '语音合成已被规则阻断。' }
    const text = result.text.trim() ? prepareTextForSpeech(result.text) : prepareTextForSpeech(rawText) || rawText
    return text ? { ok: true as const, text } : { ok: false as const, reasonCode: 'voice_synthesize_text_empty', error: '当前消息没有可朗读的正文内容。' }
  }
  const pluginId = candidateChannelIds.find(id => id.startsWith('plugin:'))
  if (pluginId) {
    const model = explicitModel ?? config.voiceSettings?.textToSpeech?.openaiModel
    const spoken = projectSpeech(pluginId, model)
    if (!spoken.ok) return spoken
    const spokenText = spoken.text
    let reference: { absolutePath: string; dispose(): void | Promise<void> } | undefined
    try {
      if (!deps.referenceAudioFile && typeof request.referenceAudioPath === 'string') {
        const { prepareVoiceReferenceAudio } = await import('./voice-reference-audio')
        reference = await prepareVoiceReferenceAudio(request.referenceAudioPath, sessionId, config, sessionMeta, deps.signal)
      }
      const referenceAudio = deps.referenceAudioFile ?? reference?.absolutePath
      return await callModalityProvider({ kind: 'tts', channelId: pluginId, files: referenceAudio ? { referenceAudio } : {},
        beforeSubmit: deps.beforePluginSubmit,
        signal: deps.signal ?? new AbortController().signal, args: { text: spokenText, ...(model && { model }),
          ...(request.voice && { voice: request.voice }), ...(requestedSpeed && { speed: requestedSpeed }),
          ...(request.referenceText && { referenceText: request.referenceText }), ...(request.voiceProfileId && { voiceProfileId: request.voiceProfileId }) } }, async (metadata, media) => {
        if (!media) throw new Error('缺少语音。')
        const wordTimings = transcriptionDetails({ words: metadata.wordTimings }, '').words
        if (deps.consumeAudioFile) {
          await deps.consumeAudioFile(media)
          return { ok: true, channelId: pluginId, mimeType: media.mimeType, ...(wordTimings && { wordTimings }) }
        }
        return { ok: true, channelId: pluginId, mimeType: media.mimeType, ...(wordTimings && { wordTimings }), audioBase64: (await fs.readFile(media.path)).toString('base64') }
      })
    } catch (error) { return { ok: false, channelId: pluginId, error: String(error), reasonCode: 'voice_tts_plugin_error' } }
    finally { await reference?.dispose() }
  }
  const chooseByVoice = effectiveExecution === 'auto' && !activeApiProvider && !explicitProvider && !preferredChannel && !explicitModel
  const configuredChannels = configuredCallChannels(config, candidateChannelIds, chooseByVoice ? voiceChoice.family : undefined,
    voiceChoice.commonChannel ?? (effectiveExecution === 'auto' ? undefined : config.voiceSettings?.textToSpeech?.channelId), channel => channel.endpoint.supportsTextToSpeech)

  if (configuredChannels.length === 0) {
    return {
      ok: false,
      reasonCode: 'voice_tts_no_channel_configured',
      error: '未找到支持语音朗读的官方渠道，请在「模型与渠道」中配置 Google Vertex AI、Gemini API、DeepSeek 官方或 OpenAI 官方密钥。',
    }
  }

  const transport = deps.fetchImpl ?? resolveProviderHostFetch()
  const connectWebSocket = deps.connectWebSocket ?? connectElectronVoiceWebSocket

  const useAutoTtsDefaults = effectiveExecution === 'auto' && !isCustomModalityChannelId(request.channelId)
  const googleModel = explicitModel && (explicitProvider === 'google' || explicitProvider === undefined)
    ? explicitModel
    : useAutoTtsDefaults
      ? DEFAULT_GOOGLE_TTS_MODEL
      : normalizeModalityModelId(config.voiceSettings?.textToSpeech?.googleModel, DEFAULT_GOOGLE_TTS_MODEL)
  const openaiModel = explicitModel && (explicitProvider === 'openai' || explicitProvider === undefined)
    ? explicitModel
    : useAutoTtsDefaults
      ? DEFAULT_OPENAI_TTS_MODEL
      : normalizeModalityModelId(config.voiceSettings?.textToSpeech?.openaiModel, DEFAULT_OPENAI_TTS_MODEL)

  const deepseekVoice = voiceChoice.forProvider('deepseek') ?? normalizeVoiceOptionId(config.voiceSettings?.textToSpeech?.deepseekVoice, DEFAULT_DEEPSEEK_TTS_VOICE)
  const googleVoice = voiceChoice.forProvider('google') ?? normalizeVoiceOptionId(config.voiceSettings?.textToSpeech?.googleVoice, DEFAULT_GOOGLE_TTS_VOICE)

  const cacheMode = resolveTextToSpeechCacheMode(
    config.voiceSettings?.textToSpeech?.cacheMode,
    'persistent',
  )
  const custom = candidateChannelIds.some(isCustomModalityChannelId) || configuredChannels.some(channel => isLocalModalityEndpoint(channel.endpoint.baseUrl))
  const ttsCache = custom ? null : deps.ttsCache !== undefined
    ? deps.ttsCache
    : (deps.configSnapshot ? null : getDefaultTtsAudioCache())

  const secrets = configuredChannels.flatMap(collectVoiceChannelSecrets)
  let lastErrorMessage = '语音合成请求失败。'
  let lastReasonCode = 'voice_tts_failed'
  const recovery: ModalityCredentialRecovery = {}

  for (const channel of configuredChannels) {
    const preset = channel.channelId === GOOGLE_VERTEX_PROVIDER_ID || channel.channelId === 'google' ? googleModel
      : isSpeechChannel(channel.channelId) ? explicitModel ?? speechPreset(channel.channelId, 'tts', useAutoTtsDefaults ? undefined : config.voiceSettings?.textToSpeech)!
      : channel.channelId === 'deepseek' ? DEFAULT_DEEPSEEK_TTS_MODEL : explicitModel ?? openaiModel
    const admission = providerAdmission(channel.channelId, channel.providerConfig)
    const channelModel = useAutoTtsDefaults && !explicitModel ? admission.resolve('tts', preset) : preset
    const batch = isSpeechChannel(channel.channelId) ? channel.channelId : undefined
    if (batch && !speechServices[batch].some(row => row.kind === 'tts' && row.id === channelModel)) continue
    const decision = admission.decide(channelModel, 'tts')
    if (!decision.available || (useAutoTtsDefaults && !explicitModel && !decision.automatic)) continue
    // A rotating OpenAI pool may mix a local /audio/speech service with
    // official credentials. Apply projection, cache and protocol to the
    // actual destination. Keep cache hits rotation-free for uniform pools.
    const mixedTargets = channel.channelId === 'openai' && allowsModalityKeyFailover(channel.providerConfig)
      && getProviderApiKeyEntries(channel.providerConfig).some(entry => entry.enabled !== false
        && isLocalModalityEndpoint(entry.baseUrl || channel.providerConfig.baseUrl) !== isLocalModalityEndpoint(channel.endpoint.baseUrl))
    const excludedCredentialIds: string[] = []
    const nextCredential = () => selectNextVoiceCredential(channel, sessionId, excludedCredentialIds, recovery)
    while (true) {
      const selected = mixedTargets ? nextCredential() : undefined
      if (selected === null) break
      const endpoint = selected?.endpoint ?? channel.endpoint
      const spoken = projectSpeech(channel.channelId, channelModel, !isLocalModalityEndpoint(endpoint.baseUrl))
      if (!spoken.ok) return spoken
      const spokenText = spoken.text
      // Policy, cache and receipts use the selected catalog ID. Custom services own their IDs verbatim.
      const official = channel.channelId === 'openai' && endpoint.protocol === 'openai_official'
      const profile = official ? openAiSpeechProfile(channelModel) : undefined
      const wireModel = profile?.model ?? channelModel
      const httpSpeech = profile?.protocol === 'speech'
      const legacyTts = profile?.legacy
      const openaiVoice = voiceChoice.forProvider('openai') ?? normalizeVoiceOptionId(
        config.voiceSettings?.textToSpeech?.openaiVoice, legacyTts ? 'alloy' : DEFAULT_OPENAI_TTS_VOICE,
      )
      const directions = legacyTts ? '' : [hints?.language && 'Language: ' + hints.language, hints?.styleHint,
        !httpSpeech && hintSpeed && 'Speaking speed: ' + hintSpeed + 'x'].filter(Boolean).join('\n')
      const voiceKey = batch ? {
        provider: batch, model: channelModel, text: spokenText,
        voice: voiceChoice.forProvider(batch) ?? speechVoice(batch, config.voiceSettings?.textToSpeech),
      } : channel.channelId === GOOGLE_VERTEX_PROVIDER_ID || channel.channelId === 'google'
        ? {
            provider: 'google' as const,
            model: stripGoogleModelPrefix(channelModel),
            voice: googleVoice,
            text: spokenText,
          }
        : channel.channelId === 'deepseek'
          ? {
              provider: 'deepseek' as const,
              model: DEFAULT_DEEPSEEK_TTS_MODEL,
              voice: deepseekVoice,
              text: spokenText,
            }
          : {
              provider: 'openai' as const,
              model: channelModel,
              voice: openaiVoice,
              text: spokenText,
            }

      const cacheKey = (batch || httpSpeech) && speed !== undefined ? { ...voiceKey, directions: JSON.stringify([directions, speed]) } : directions ? { ...voiceKey, directions } : voiceKey
      if (ttsCache && !isLocalModalityEndpoint(endpoint.baseUrl)) {
        const cached = await ttsCache.read(cacheMode, cacheKey)
        if (cached) {
          return {
            ok: true,
            audioBase64: cached.bytes.toString('base64'),
            mimeType: cached.mimeType,
            provider: cached.provider,
            channelId: channel.channelId,
            model: cached.model,
            voice: cached.voice,
            cached: true,
          }
        }
      }

      const credential = selected ?? nextCredential()
      if (!credential) break
      excludedCredentialIds.push(credential.credentialId)
      const rawFetch = restrictLoopbackFetch(credential.effectiveBaseUrl, transport)
      try {
        if (httpSpeech || channel.channelId.startsWith('api_') || credential.endpoint.protocol === 'openai_compatible_relay' && isLocalModalityEndpoint(credential.effectiveBaseUrl)) {
          const protocol = httpSpeech ? 'official' : compatibleSpeechProtocol(channel.providerConfig, credential, channelModel)
          const isLocalTarget = !httpSpeech && isLocalModalityEndpoint(credential.effectiveBaseUrl)
          let localReference: { absolutePath: string; dispose(): void | Promise<void> } | undefined
          try {
            if (isLocalTarget && !deps.referenceAudioFile && typeof request.referenceAudioPath === 'string') {
              const { prepareVoiceReferenceAudio } = await import('./voice-reference-audio')
              localReference = await prepareVoiceReferenceAudio(request.referenceAudioPath, sessionId, config, sessionMeta, deps.signal)
            }
            const localReferenceAudioPath = isLocalTarget
              ? (deps.referenceAudioFile ?? localReference?.absolutePath)
              : undefined
            const options: Parameters<typeof speechBody>[1] = protocol === 'official'
              ? { protocol, voice: openaiVoice, directions }
              : protocol === 'audio.cpp'
                ? { protocol, voice: localReferenceAudioPath ? undefined : request.voice || request.voiceProfileId,
                  referenceAudioPath: localReferenceAudioPath, referenceText: request.referenceText,
                  language: hints?.language, styleHint: hints?.styleHint }
                : { protocol, voice: request.voice || openaiVoice, voiceProfileId: request.voiceProfileId,
                  referenceText: request.referenceText, referenceAudioPath: localReferenceAudioPath }
            const response = await requestSpeechHttp({ credential, model: wireModel, text: spokenText, speed, rawFetch, signal: deps.signal }, options)
            const result = { ok: true, provider: 'openai' as const, channelId: channel.channelId, model: channelModel, voice: options.voice }
            const mimeType = response.headers.get('content-type') ?? 'audio/mpeg'
            if (protocol === 'compatible' && mimeType.includes('application/json')) {
              return { ...result, ...decodeSpeechEnvelope(await response.json()) }
            }
            const bytes = Buffer.from(await response.arrayBuffer())
            if (!bytes.length || protocol === 'audio.cpp' && !isWavBuffer(bytes)
              || protocol === 'official' && !isContainerizedAudioBuffer(bytes)) throw new Error('voice_invalid_audio')
            const audio = protocol === 'compatible' ? { bytes, mimeType } : ensurePlayableAudioBytes(bytes, mimeType)
            if (protocol === 'official') {
              await ttsCache?.write(cacheMode, cacheKey, { ...audio, provider: 'openai', model: channelModel, voice: openaiVoice })
            }
            return { ...result, audioBase64: audio.bytes.toString('base64'), mimeType: audio.mimeType }
          } finally {
            await localReference?.dispose()
          }
        }
        if (channel.channelId === GOOGLE_VERTEX_PROVIDER_ID || channel.channelId === 'google') {
          const outcome = await synthesizeViaGoogleChannel({
            channelId: channel.channelId,
            credential,
            model: channelModel,
            voice: googleVoice,
            text: spokenText,
            ...(directions ? { style: directions } : {}),
            rawFetch,
            signal: deps.signal,
          })
          await ttsCache?.write(cacheMode, cacheKey, {
            bytes: outcome.bytes,
            mimeType: outcome.mimeType,
            provider: 'google',
            model: outcome.model,
            voice: outcome.voice,
          })
          return {
            ok: true,
            audioBase64: outcome.bytes.toString('base64'),
            mimeType: outcome.mimeType,
            provider: 'google',
            channelId: channel.channelId,
            model: outcome.model,
            voice: outcome.voice,
          }
        }
        if (batch) {
          const { voice } = voiceKey
          const outcome = await synthesizeHttpSpeech(batch, credential, rawFetch, deps.signal, channelModel, voice, spokenText, speed, directions)
          await ttsCache?.write(cacheMode, cacheKey, { ...outcome, provider: batch, model: channelModel, voice })
          return { ok: true, provider: batch, channelId: batch, model: channelModel, voice,
            audioBase64: outcome.bytes.toString('base64'), mimeType: outcome.mimeType }
        }
        if (channel.channelId === 'deepseek') {
          const outcome = await synthesizeViaDeepSeekChannel({
            credential,
            voice: deepseekVoice,
            text: spokenText,
            rawFetch,
            signal: deps.signal,
          })
          await ttsCache?.write(cacheMode, cacheKey, {
            bytes: outcome.bytes,
            mimeType: outcome.mimeType,
            provider: 'deepseek',
            model: outcome.model,
            voice: outcome.voice,
          })
          return {
            ok: true,
            audioBase64: outcome.bytes.toString('base64'),
            mimeType: outcome.mimeType,
            provider: 'deepseek',
            channelId: 'deepseek',
            model: outcome.model,
            voice: outcome.voice,
          }
        }
        const speech = { credential, model: wireModel, voice: openaiVoice, text: spokenText, directions, signal: deps.signal }
        const outcome = await synthesizeViaOpenAIRealtimeChannel({ ...speech, connectWebSocket })
        await ttsCache?.write(cacheMode, cacheKey, {
          bytes: outcome.bytes,
          mimeType: outcome.mimeType,
          provider: 'openai',
          model: channelModel,
          voice: outcome.voice,
        })
        return {
          ok: true,
          audioBase64: outcome.bytes.toString('base64'),
          mimeType: outcome.mimeType,
          provider: 'openai',
          channelId: 'openai',
          model: channelModel,
          voice: outcome.voice,
        }
      } catch (err) {
        if (deps.signal?.aborted) {
          return {
            ok: false,
            reasonCode: 'voice_tts_aborted',
            error: '语音朗读已取消。',
          }
        }
        const rawMsg = err instanceof Error ? err.message : String(err)
        lastErrorMessage = redactModalitySecret(rawMsg, secrets)
        if (err instanceof VoiceUpstreamHttpError) {
          lastReasonCode = err.reasonCode
          if (isRetryableCredentialHttpStatus(err.status)) {
            continue
          }
        }
        break
      }
    }
  }

  return {
    ok: false,
    reasonCode: lastReasonCode,
    ...recovery,
    error: lastErrorMessage,
  }
}
