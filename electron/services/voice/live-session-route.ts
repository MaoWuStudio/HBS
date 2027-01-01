// SPDX-License-Identifier: MPL-2.0
import { isSpeechChannel } from '@shared/providers/capabilities/speech'
import { isRealtimeChannel, realtimeChannelForModel, realtimeModel, realtimePreset } from '@shared/providers/capabilities/realtimeVoice'
import { providerAdmission } from '../providers/catalog/model-admission'
import { toVoiceSettingsSnapshotDto } from '../config/modality-settings'
import { resolveLiveCallModes } from '@shared/contracts/sessionVoiceRoutes'
import {
  supportsLiveVideoInput,
  isGeminiTranscribe1Model,
  normalizeModalityModelId,
  supportsLiveModelForChannel,
} from '@shared/contracts/modalityRouting'
import { localLiveTarget } from '../config/local-live-channel'
import { liveProfile, liveRouteForModel, withLiveModelProviders } from '../config/live-model-profiles'
import { isMetaResponsesModel, META_LIVE } from '@shared/providers/capabilities/meta'
import {
  DEFAULT_GEMINI_API_LIVE_MODEL,
  DEFAULT_GOOGLE_LIVE_MODEL,
  DEFAULT_GOOGLE_STT_MODEL,
  DEFAULT_OPENAI_VIDEO_LIVE_MODEL,
  DEFAULT_OPENAI_STT_MODEL,
  isLiveVoiceProviderId,
  isLocalLiveChannelId,
  sessionVoiceChannel,
  normalizeLiveVoiceExecutionPreference,
  normalizeSpeechToTextExecutionPreference,
  resolveLiveVoiceExecutionPreference,
  resolveSpeechToTextExecutionPreference,
  toGoogleLiveTranscribeModel,
  type LiveVoiceExecutionPreference,
  type LiveVoiceProviderId,
  type LiveVoiceStartRequestDto,
  type SpeechToTextExecutionPreference,
} from '@shared/contracts/voiceRouting'
import { loadConfig, type AppConfig } from '../config/config-store'
import { getSessionMetadata } from '../persistence/database/app-database'
import {
  inheritSessionLiveVoiceExecution,
  scopedVoiceConfig,
  sessionVoiceProvider,
  inheritSessionSpeechToTextExecution,
} from '../persistence/session-modality-preferences'
import { configuredCallChannels, resolveCallVoice } from './runtime-voice-service'
import { isLocalModalityEndpoint } from '../tools/modality-provider-credentials'
import { isLiveRecord } from './live-wire-utils'
import type { LiveVoiceSessionDependencies } from './live-session-contracts'

function inferLiveProviderFromModel(model: string | undefined): LiveVoiceProviderId | undefined {
  const normalized = model?.trim().toLowerCase()
  if (!normalized) return undefined
  const channel = realtimeChannelForModel(normalized)
  if (channel) return channel
  if (normalized === META_LIVE) return 'meta_muse'
  if (normalized.includes('gemini-')) return 'google'
  if (normalized.includes('gpt-realtime') || normalized.includes('gpt-live-')) return 'openai'
  return undefined
}

export function buildOrderedLiveChannels(input: {
  explicitProvider?: LiveVoiceProviderId | undefined
  execution: LiveVoiceExecutionPreference | SpeechToTextExecutionPreference
  preferredChannelId?: string | undefined
  activeApiProvider?: string | undefined
}): string[] {
  const target = input.explicitProvider ?? (input.execution === 'auto' || input.execution === 'off' ? undefined : input.execution)
  const preferred = typeof input.preferredChannelId === 'string' ? input.preferredChannelId.trim() : undefined
  if (target === 'meta_muse' || isRealtimeChannel(target) || isLocalLiveChannelId(target)) return [target]
  if (target === 'google') return preferred === 'google' || preferred === 'google-vertex' ? [preferred] : ['google-vertex', 'google']
  if (target === 'openai') return ['openai']
  if (target === 'deepseek' || isSpeechChannel(target)) return []

  if (input.execution === 'auto' && input.activeApiProvider) {
    const channel = sessionVoiceChannel(input.activeApiProvider)
    return channel && channel !== 'deepseek' && !isSpeechChannel(channel) ? [channel] : []
  }
  return ['google-vertex', 'google', 'openai', 'meta_muse', 'qwen', 'xai', 'doubao_voice']
}

function isDedicatedOpenAiRealtimeTranscribeModel(modelId: string): boolean {
  return /^gpt-(?:live-transcribe|realtime-whisper)$/iu.test(modelId.trim())
}

const legacyOpenAiTranscription = ['gpt-4o-transcribe', 'gpt-4o-mini-transcribe', 'gpt-realtime-whisper', 'whisper-1']

function pickAllowlistedDictationModel(
  channelId: string,
  providerConfig: AppConfig['providers'][string],
  admission: ReturnType<typeof providerAdmission>,
) {
  if (providerConfig.modelAllowlistMode !== 'explicit' || !providerConfig.modelAllowlist?.length) return
  const allowed = new Set(providerConfig.modelAllowlist)
  const openai = channelId === 'openai'
  const ordered = openai
    ? new Set(['gpt-live-transcribe', DEFAULT_OPENAI_STT_MODEL, ...legacyOpenAiTranscription, ...allowed])
    : allowed
  for (const model of ordered) {
    if (!allowed.has(model)) continue
    if (openai ? !/transcribe|whisper/iu.test(model)
      : !/gemini-.*transcribe-live/iu.test(model) || !supportsLiveModelForChannel(channelId, model)) continue
    const policy = openai && isDedicatedOpenAiRealtimeTranscribeModel(model)
      ? admission.decide(model)
      : admission.decide(model, openai ? 'stt' : 'stt-stream')
    if (policy.automatic) return { model, policy }
  }
}

/** Prepare one dial. Keep each candidate’s credential, readiness and local endpoint checks at connection time. */
export async function prepareLiveSessionRoute(rawRequest: unknown, deps: LiveVoiceSessionDependencies, signal: AbortSignal) {
  const request: Partial<LiveVoiceStartRequestDto> = isLiveRecord(rawRequest) ? rawRequest : {}
  const isDictation = request.mode === 'dictation'
  let explicitProvider: LiveVoiceProviderId | undefined
  if (request.provider !== undefined) {
    if (!isLiveVoiceProviderId(request.provider)) {
      return {
        ok: false as const,
        reasonCode: 'live_voice_provider_invalid',
        error: 'Live 实时语音渠道参数无效。',
      }
    }
    explicitProvider = request.provider
  }
  let explicitModel = typeof request.model === 'string' && request.model.trim()
    ? request.model.trim()
    : undefined

  const sessionId = typeof request.sessionId === 'string' && request.sessionId.trim()
    ? request.sessionId.trim()
    : undefined
  let sessionMeta: Record<string, unknown> | null = null
  if (sessionId) {
    try {
      sessionMeta = (deps.readSessionMetadata ?? getSessionMetadata)(sessionId)
    } catch {
      sessionMeta = null
    }
  }

  const scoped = scopedVoiceConfig(deps.configSnapshot ?? loadConfig(), sessionMeta)
  const config = withLiveModelProviders(scoped)
  const effectiveExecution: LiveVoiceExecutionPreference | SpeechToTextExecutionPreference = isDictation
    ? resolveSpeechToTextExecutionPreference(
        normalizeSpeechToTextExecutionPreference(
          inheritSessionSpeechToTextExecution(
            sessionMeta,
            config.agentProfiles ?? [],
            config.voiceSettings?.speechToText?.execution,
          ),
        ) ?? config.voiceSettings?.speechToText?.execution,
        'auto',
      )
    : resolveLiveVoiceExecutionPreference(
        normalizeLiveVoiceExecutionPreference(
          inheritSessionLiveVoiceExecution(
            sessionMeta,
            config.agentProfiles ?? [],
            config.voiceSettings?.live?.execution,
          ),
        ) ?? config.voiceSettings?.live?.execution,
        'auto',
      )
  if (!explicitProvider && explicitModel && !isLocalLiveChannelId(effectiveExecution)) {
    explicitProvider = inferLiveProviderFromModel(explicitModel)
  }
  if ((isDictation || (!explicitProvider && !explicitModel)) && effectiveExecution === 'off') {
    return {
      ok: false as const,
      reasonCode: isDictation ? 'speech_to_text_disabled' : 'live_voice_disabled',
      error: isDictation
        ? '语音转文字（STT）已在「能力路由 › 语音」中关闭。'
        : '实时语音通话（Live）已在「能力路由 › 语音」中关闭。',
    }
  }

  const activeRoute = sessionVoiceProvider(sessionMeta, config, request.sessionAgentRoute?.apiProvider)
  const choice: unknown = request.callChoice
  const directReplies: unknown = request.screenReplies
  if (directReplies !== undefined && (typeof directReplies !== 'boolean' || choice !== undefined || isDictation || deps.watch)) {
    return { ok: false as const, reasonCode: 'live_voice_choice_invalid', error: '通话方式无效。' }
  }
  let selectedChannel: string | undefined
  let screenReplies = directReplies === true
  if (choice !== undefined) {
    if (isDictation || deps.watch || explicitProvider || explicitModel || !isLiveRecord(choice)
      || (choice.mode !== 'audio' && choice.mode !== 'video')
      || (choice.screenReplies !== undefined && typeof choice.screenReplies !== 'boolean')) {
      return { ok: false as const, reasonCode: 'live_voice_choice_invalid', error: '通话方式无效。' }
    }
    // Configuration can change while the picker, elevation or call conflict prompt is open.
    const settings = toVoiceSettingsSnapshotDto(scoped)
    const target = resolveLiveCallModes(settings.liveCallModels, effectiveExecution, activeRoute, settings.live, sessionMeta)?.[choice.mode]
    if (!target || choice.channelId !== target.channelId || choice.model !== target.model) {
      return { ok: false as const, reasonCode: 'live_voice_route_changed', error: '通话模型已变更或不可用，请重新选择通话方式。' }
    }
    selectedChannel = target.channelId
    screenReplies = choice.screenReplies === true
    explicitProvider = target.channelId === 'google-vertex' ? 'google' : target.channelId
    explicitModel = target.model
  }
  const useAutoModelDefaults = effectiveExecution === 'auto'
  const configuredGoogleSttModel = useAutoModelDefaults
    ? DEFAULT_GOOGLE_STT_MODEL
    : normalizeModalityModelId(
        config.voiceSettings?.speechToText?.googleModel,
        DEFAULT_GOOGLE_STT_MODEL,
      )
  const configuredGoogleLiveModel = useAutoModelDefaults
    ? DEFAULT_GOOGLE_LIVE_MODEL
    : normalizeModalityModelId(
        config.voiceSettings?.live?.googleModel,
        DEFAULT_GOOGLE_LIVE_MODEL,
      )
  const liveDictationGoogleModel = /live/iu.test(configuredGoogleSttModel)
    ? configuredGoogleSttModel
    : toGoogleLiveTranscribeModel(configuredGoogleSttModel) ?? configuredGoogleLiveModel
  const resolvedExplicitGoogleModel = explicitModel && isDictation
    ? toGoogleLiveTranscribeModel(explicitModel) ?? explicitModel
    : explicitModel
  const googleModel = resolvedExplicitGoogleModel && (explicitProvider === 'google' || explicitProvider === undefined)
    ? resolvedExplicitGoogleModel
    : isDictation
      ? liveDictationGoogleModel
      : configuredGoogleLiveModel

  const chooseByVoice = !deps.watch && !isDictation && useAutoModelDefaults && !activeRoute && !explicitProvider && !explicitModel

  const preferredChannelId = effectiveExecution === 'auto'
    ? undefined
    : isDictation
      ? config.voiceSettings?.speechToText?.channelId
      : config.voiceSettings?.live?.channelId
  const voiceChoice = await resolveCallVoice(request.voice, config, isDictation ? null : sessionMeta, 'live', request.sessionId)
  if (signal.aborted) return { ok: false as const, reasonCode: 'call_cancelled' }
  const candidateIds = buildOrderedLiveChannels({
    explicitProvider,
    execution: effectiveExecution,
    preferredChannelId: selectedChannel ?? preferredChannelId,
    activeApiProvider: deps.watch ? undefined : activeRoute,
  })
  const metaRequested = explicitProvider === 'meta_muse' || !explicitProvider && effectiveExecution === 'meta_muse'
  const candidates = configuredCallChannels(config, candidateIds,
    chooseByVoice ? voiceChoice.family : undefined,
    deps.watch ? preferredChannelId : voiceChoice.commonChannel ?? preferredChannelId, ch => isDictation
      ? ch.endpoint.supportsStreamingStt && Boolean(ch.endpoint.realtimeWsUrl)
      : ch.endpoint.supportsLiveVoice)

  // Reject incompatible saved or explicit models before superseding the active call.
  if (!isDictation && isGeminiTranscribe1Model(googleModel) && candidates.some(ch => ch.providerId === 'google')) {
    return { ok: false as const, reasonCode: 'live_voice_unsupported_model', error: 'Gemini Transcribe 1 仅用于语音转写。语音通话请使用对话模型。' }
  }
  if (metaRequested && (isDictation || explicitModel && explicitModel !== META_LIVE)) {
    return { ok: false as const, reasonCode: 'live_voice_unsupported_model', error: 'Meta Muse 通话需要 Muse Realtime Voice 模型。' }
  }
  const localTarget = (ch: typeof candidates[number]) => {
    if (!isLocalLiveChannelId(ch.channelId)) return
    const live = config.voiceSettings?.live
    const saved = liveRouteForModel(live, ch.channelId, explicitModel)
    const target = localLiveTarget(ch.channelId, ch.providerConfig, saved, explicitModel)
    if (!target || saved || !live?.modelProfiles) return target
    return localLiveTarget(ch.channelId, ch.providerConfig, liveRouteForModel(live, ch.channelId, target.model), target.model)
  }
  const configuredChannels = candidates.filter(ch => isLocalLiveChannelId(ch.channelId)
    ? !isDictation && !deps.watch && !!localTarget(ch)
    : isRealtimeChannel(ch.channelId)
    ? !isDictation && !deps.watch && (!explicitModel || supportsLiveModelForChannel(ch.channelId, explicitModel))
    : ch.channelId === 'meta_muse'
    ? !isDictation && !ch.providerConfig.protocolAdapterId && ch.providerConfig.authType !== 'oauth' && (!explicitModel || explicitModel === META_LIVE)
    : ch.channelId === 'openai' || supportsLiveModelForChannel(ch.channelId, googleModel))
  if (!configuredChannels.length && !isDictation && candidateIds.length === 1 && candidateIds[0] === 'doubao_voice') {
    return { ok: false as const, reasonCode: 'live_voice_no_channel_configured', error: '请在「模型与渠道」中添加豆包语音，并配置已开通对应模型的项目密钥。' }
  }
  if (!configuredChannels.length && metaRequested) {
    return { ok: false as const, reasonCode: 'live_voice_no_channel_configured', error: '请为 Meta Muse 配置官方 API 密钥和服务地址。' }
  }
  if (!configuredChannels.length && candidates.length) {
    return {
      ok: false as const,
      reasonCode: 'live_voice_unsupported_model',
      error: candidates.some(ch => isRealtimeChannel(ch.channelId) || isLocalLiveChannelId(ch.channelId)) ? '当前通话模型与所选渠道不匹配。'
        : supportsLiveModelForChannel('google', googleModel)
        ? '请为 Gemini Live 1 配置 Gemini API 渠道。'
        : '当前模型不支持所选实时通话渠道。',
    }
  }

  if (configuredChannels.length === 0) {
    return {
      ok: false as const,
      reasonCode: isDictation ? 'streaming_stt_no_channel_configured' : 'live_voice_no_channel_configured',
      error: isDictation
        ? '当前所选语音识别渠道不支持实时流式传输，已回退非流式识别。'
        : '未找到支持 Live 实时语音的渠道，请在「模型与渠道」中检查当前渠道的实时语音模型、官方服务地址和密钥。',
    }
  }
  return {
    ok: true as const, request, isDictation, explicitProvider, explicitModel, sessionId, sessionMeta, config,
    effectiveExecution, initialScreenReplies: screenReplies, useAutoModelDefaults, googleModel, preferredChannelId,
    voiceChoice, candidateIds, localTarget, configuredChannels,
  }
}

export type LiveSessionRoute = Extract<Awaited<ReturnType<typeof prepareLiveSessionRoute>>, { ok: true }>

/** Resolve one model under the live catalog before selecting a credential. */
export function resolveLiveCandidate(route: LiveSessionRoute, channel: LiveSessionRoute['configuredChannels'][number],
  deps: LiveVoiceSessionDependencies, openaiModel: string, lastReasonCode: string) {
  const { localTarget, explicitModel, config, useAutoModelDefaults, isDictation, googleModel, effectiveExecution } = route
  const meta = channel.channelId === 'meta_muse'
  if (deps.watch?.localOnly && (channel.channelId === 'openai' || meta
    || !isLocalModalityEndpoint(channel.endpoint.realtimeWsUrl?.replace(/^ws/u, 'http')))) {
    return { kind: 'unavailable' as const, reason: 'local_only', error: '当前仅允许本机实时感知。' }
  }
  if (deps.watch && meta) return { kind: 'skip' as const }
  const realtime = isRealtimeChannel(channel.channelId) ? channel.channelId : undefined
  const local = localTarget(channel)
  if (isLocalLiveChannelId(channel.channelId) && !local) return { kind: 'skip' as const }
  const preset = local ? local.model : realtime ? explicitModel ?? realtimePreset(realtime, useAutoModelDefaults ? undefined : config.voiceSettings?.live)
    : meta ? META_LIVE : channel.channelId === 'openai' ? openaiModel
    : channel.channelId === 'google' && !isDictation && !deps.watch && useAutoModelDefaults && !explicitModel
      ? DEFAULT_GEMINI_API_LIVE_MODEL : googleModel
  const admission = providerAdmission(channel.channelId, channel.providerConfig)
  const responsesModel = meta ? config.voiceSettings?.live?.metaResponsesModel : undefined
  if (responsesModel !== undefined && (!isMetaResponsesModel(responsesModel)
    || !admission.decide(responsesModel, 'chat').available)) {
    return { kind: 'unavailable' as const, reason: 'meta_delegation_model_unavailable', error: 'Meta 语音委派模型不可用，请在能力路由中重新选择。' }
  }
  const operation = isDictation ? channel.channelId === 'openai' ? 'stt' : 'stt-stream' : 'live'
  let model = !local && !explicitModel && useAutoModelDefaults ? admission.resolve(operation, preset) : preset
  if (channel.channelId === 'openai' && !isDictation && !explicitModel && !useAutoModelDefaults && !deps.watch) {
    model = admission.fixedOpenAiCall(config.voiceSettings?.live?.openaiModel, config.voiceSettings?.live?.videoModel)
  }
  if (deps.watch) {
    const preferred = config.voiceSettings?.live?.videoModel
    const defaults = admission.resolve('live', channel.channelId === 'openai' ? DEFAULT_OPENAI_VIDEO_LIVE_MODEL : DEFAULT_GOOGLE_LIVE_MODEL)
    const videos = [preferred, model, defaults].filter((value): value is string => !!value && supportsLiveVideoInput(channel.channelId, value))
    if (useAutoModelDefaults && channel.channelId !== 'openai' && !preferred) videos.unshift(defaults)
    const selected = videos.find(value => {
      const decision = admission.decide(value, 'live')
      return decision.available && (!useAutoModelDefaults || decision.automatic)
    })
    if (!selected) return { kind: 'skip' as const }
    model = selected
  }
  const manual = liveProfile(config.voiceSettings?.live, channel.channelId, model)
  const profile = realtime && realtimeModel(realtime, model)
  if (realtime && !profile) {
    return { kind: 'unavailable' as const, reason: 'live_voice_unsupported_model', error: '当前通话模型与所选渠道不匹配。' }
  }
  let policy = local?.decision ?? admission.decide(model, operation)
  if (isDictation && !explicitModel && useAutoModelDefaults && !policy.automatic) {
    const allowlisted = pickAllowlistedDictationModel(channel.channelId, channel.providerConfig, admission)
    if (allowlisted) {
      model = allowlisted.model
      policy = allowlisted.policy
    }
  }
  let transcriptionModel = isDictation ? model : undefined
  if (!policy.available || (!local && !explicitModel && effectiveExecution === 'auto' && !policy.automatic)) {
    if (!isDictation && lastReasonCode === 'live_voice_connect_failed') {
      return { kind: 'unavailable' as const, reason: 'live_voice_unsupported_model', error: '当前通话模型不可用，请在「模型与渠道」检查启用范围或重新选择通话模型。' }
    }
    return { kind: 'skip' as const }
  }
  if (channel.channelId === 'openai' && !isDictation) {
    if (!supportsLiveModelForChannel(channel.channelId, model)) {
      return { kind: 'unavailable' as const, reason: 'live_voice_unsupported_model', error: '请选择可用于双向通话的模型。' }
    }
    const readiness = admission.openAiCall(model, config.voiceSettings?.speechToText?.openaiModel)
    transcriptionModel = readiness.transcriptionModel
    if (!readiness.ready) {
      return { kind: 'unavailable' as const, reason: 'live_transcription_unavailable', error: `OpenAI 通话需要自动使用 ${transcriptionModel}（或 gpt-live-transcribe）转写，请在「智能体 › 模型与渠道 › OpenAI」中检查该模型的启用范围和自动匹配设置。` }
    }
  }
  return { kind: 'ready' as const, meta, realtime, local, model, manual, profile, responsesModel, transcriptionModel }
}
