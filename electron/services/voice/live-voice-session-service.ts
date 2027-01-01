// SPDX-License-Identifier: MPL-2.0
import type { ActiveLiveSession, LiveVoiceSessionDependencies, LiveVoiceSessionUpdate } from './live-session-contracts'
import { liveDurationReceipt, resamplePcm16MonoBase64 } from './live-session-utils'
import { defaultPersistLiveVoiceTurn } from './live-turn-persistence'
import { prepareLiveSessionRoute, buildOrderedLiveChannels, resolveLiveCandidate } from './live-session-route'
import { createLiveSessionUpdates } from './live-session-updates'
import { bindLiveSession } from './live-session-bindings'
import { openAiUsageCounts } from './realtime-voice-usage'
import { connectRealtimeVoice } from './realtime-voice-session'
import { META_DEFAULT_LIVE_VOICE, supportsRealtimeEndpoint, usesBridgeScreenReplyCheckpoint } from '@shared/providers/capabilities/realtimeVoice'
import { isAppShutdownCommitted, registerAppShutdownActivity } from '../config/app-shutdown-activity'
import { providerAdmission } from '../providers/catalog/model-admission'
import { randomUUID } from 'node:crypto'
import {
  LIVE_HANGUP_SETTLE_MS,
  resolveLiveSpeechEagerness,
  type LiveMediaResponse,
  DEFAULT_GOOGLE_LIVE_MODEL,
  DEFAULT_LIVE_VOICE_RECORDING_MODE,
  DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
  DEFAULT_OPENAI_VIDEO_LIVE_MODEL,
  isLocalLiveChannelId,
  LIVE_AUDIO_DEVICE_EVENTS,
  resolveLiveVoiceRecordingMode,
  resolveLiveVoiceRecordingScope,
  type DictationFinishResult,
  type LiveVoiceAudioChunkDto,
  type LiveVoiceEventDto,
  type LiveVoiceStartResultDto,
} from '@shared/contracts/voiceRouting'
import { supportsLiveVideoInput, supportsLiveModelForChannel } from '@shared/contracts/modalityRouting'
import { localLiveTarget } from '../config/local-live-channel'
import { liveProfile, liveRouteForModel, videoLimits, withLiveModelProviders } from '../config/live-model-profiles'
import { customRealtimeUrl } from '@shared/contracts/localLiveVoice'
import { knownLiveCapabilities, discoverLocalLive } from './local-live-discovery'
import { prepareLocalLiveProtocol } from './local-realtime-wire'
import { connectDoubaoVoice } from './doubao-live-voice'
import { connectQwenLive } from './qwen-audio-live'
import { connectMetaVoice } from './meta-live-voice'
import { META_LIVE } from '@shared/providers/capabilities/meta'
import { liveCallLogRef, LIVE_SETUP_TIMEOUT_MS } from './live-voice-transport'
import { GOOGLE_VERTEX_PROVIDER_ID } from '@shared/providers/googleVertex'
import { loadConfig } from '../config/config-store'
import { scopedVoiceConfig } from '../persistence/session-modality-preferences'
import { stripGoogleModelPrefix } from '../providers/google-generate-content/endpoint'
import { redactModalitySecret, type ModalityCredentialRecovery, isLocalModalityEndpoint } from '../tools/modality-provider-credentials'
import {
  canResumeVoiceCredential,
  collectVoiceChannelSecrets,
  decodeWebSocketMessageText as decodeWsText,
  selectNextVoiceCredential,
  selectTranscriptionCredential,
} from './runtime-voice-service'
import { connectGoogleLive } from './google-live-session'
import { SCREEN_GUIDE } from './live-screen-guide'
import { LiveTaskSpeech } from './live-task-updates'
import { LiveVideoDiagnostics } from './live-video-diagnostics'
import { createLiveUsageRecorder } from './live-usage'
import { LivePerceptionCoordinator, livePerception } from './live-perception-coordinator'
import { isLiveRecord } from './live-wire-utils'
import {
  CANCEL_SESSION_TASK_TOOL_NAME,
  CONTROL_VIDEO,
  DELEGATE_TO_SESSION_AGENT_TOOL_NAME,
  END_VOICE_CALL_TOOL_NAME,
  LIVE_DELEGATION_PROMPT,
  type LiveVideoAccess,
  REMAIN_SILENT_TOOL_NAME,
} from './live-prompts'

export { defaultPersistLiveVoiceTurn, resamplePcm16MonoBase64, buildOrderedLiveChannels }
export {
  CANCEL_SESSION_TASK_TOOL_NAME,
  DELEGATE_TO_SESSION_AGENT_TOOL_NAME,
  END_VOICE_CALL_TOOL_NAME,
  REMAIN_SILENT_TOOL_NAME,
}

const STOP_SESSION_RACE_TIMEOUT_MS = 300

export type {
  ActiveLiveSession,
  LiveToolDeclaration,
  LiveVoiceCancelTaskResult,
  LiveVoiceDelegateResult,
  LiveVoiceSessionAgentBridge,
  LiveVoiceSessionDependencies,
  LiveVoiceSessionUpdate,
  LiveVoiceToolExecutor,
  PersistLiveVoiceTurnFn,
} from './live-session-contracts'

export class LiveVoiceSessionManager {
  constructor(private readonly perception = new LivePerceptionCoordinator()) {}

  // A plugin and a chat manager can share the foreground coordinator. Route
  // updates to the owner of this call, regardless of manager construction order.
  private bindCallOutput(session: ActiveLiveSession) {
    const live = this.perception
    const owns = (id: string) => session.callId === id && this.sessions.get(id) === session
    const audioChanged: LivePerceptionCoordinator['audioChanged'] = (callId, enabled, windowId) => {
      if (owns(callId)) session.emit({ type: 'share_audio', callId, enabled, windowId })
    }
    const sync: LivePerceptionCoordinator['sync'] = (id, summary, images, observation) => {
      if (observation) {
        const watch = live.activeWatch
        if (!owns(id) || watch?.reusedCallId !== id) throw new Error('live_watch_source_changed')
        live.watchChannel(watch.watchId, !session.duplexRtc && !!session.usingRtc?.())
      }
      if (owns(id)) session.pushSessionUpdate({
        ...(observation !== undefined && { observation }),
        kind: 'chat', status: 'idle', triggerVoiceResponse: false, summary, ...(images ? { images } : {}),
      })
    }
    const progress: LivePerceptionCoordinator['progress'] = (id, update) => {
      if (owns(id)) session.pushSessionUpdate(update)
    }
    return live.bindCallOutput(session.callId, { audioChanged, sync, progress })
  }
  private readonly sessions = new Map<string, ActiveLiveSession>()
  // Only the existing ledger slot survives a user hangup, never the session or its tools.
  private readonly pendingDurations = new Map<string, {
    record: NonNullable<ReturnType<typeof createLiveUsageRecorder>>
    model: string
    connectionSequence: number
    timer: ReturnType<typeof setTimeout>
  }>()

  private readonly dialing = new Map<string, AbortController>()
  private admission = new AbortController()
  private readonly pending = new Set<Promise<unknown>>()
  private draining?: Promise<void>
  private starting = 0

  // Closing calls disappear from the control surface immediately. Their work
  // still belongs to this manager, including writes started by a remote close.
  private track<T>(task: Promise<T>): Promise<T> {
    this.pending.add(task)
    const release = () => { this.pending.delete(task) }
    void task.then(release, release)
    return task
  }

  pushSessionUpdate(sessionId:string,update:LiveVoiceSessionUpdate) {
    for (const session of this.sessions.values()) {
      if (session.sessionId === sessionId && session.conversational) session.pushSessionUpdate(update)
    }
  }

  conversationSessions() {
    return [...this.sessions.values()].flatMap(call => call.sessionId && call.conversational ? [call.sessionId] : [])
  }

  async requestCallHangup(sessionId: string, callId: string) {
    const active = this.perception.activeCall
    const session = this.sessions.get(callId)
    if (!session?.conversational || active?.owner.sessionId !== sessionId || active.callId !== callId) return false
    return session.requestRtcHangup?.() || this.stopSession(callId, 'assistant_hangup')
  }

  hasSessionCall(sessionId: string) {
    const active = this.perception.activeCall
    return active?.owner.sessionId === sessionId && this.sessions.has(active.callId)
  }

  hasActiveCall() { return this.starting > 0 || this.sessions.size > 0 }

  async startSession(
    rawRequest: unknown,
    deps: LiveVoiceSessionDependencies = {},
  ): Promise<LiveVoiceStartResultDto> {
    if (this.draining) return { ok: false, reasonCode: 'call_cancelled' }
    const raw = isLiveRecord(rawRequest) ? rawRequest : {}
    const background = raw.mode === 'dictation' || !!deps.watch
    const connect = async (id: string) => {
      // The island already has this call ID. Keep one cancellation signal
      // across admission, voice selection, provider attempts and registration.
      const dial = new AbortController()
      this.dialing.set(id, dial)
      const hangup = () => { void this.stopSession(id) }
      deps.signal?.addEventListener('abort', hangup, { once: true })
      const start = async (observe?: (event: LiveVoiceEventDto) => void, signal?: AbortSignal) => {
        if (signal?.aborted || dial.signal.aborted) return { ok: false, reasonCode: 'call_cancelled' }
        const cancel = () => { void this.stopSession(id, 'call_cancelled') }
        signal?.addEventListener('abort', cancel, { once: true })
        try {
          return await this.open(rawRequest, {
            ...deps, onEvent: event => {
              this.perception.event(event)
              observe?.(event)
              deps.onEvent?.(event)
            },
          }, id, dial.signal)
        } finally { signal?.removeEventListener('abort', cancel) }
      }
      try {
        if (deps.signal?.aborted) return { ok: false, reasonCode: 'call_cancelled' }
        if (background) return await this.open(rawRequest, deps, id, dial.signal)
        return await (deps.admitCall ? deps.admitCall(start) : start())
      } finally {
        deps.signal?.removeEventListener('abort', hangup)
        if (this.dialing.get(id) === dial) this.dialing.delete(id)
      }
    }
    if (background) return this.track(connect(deps.watch?.id ?? 'live-' + randomUUID()))
    const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId.trim() : ''
    const owner = deps.owner ?? { sessionId, rootSessionId: sessionId, actorKind: 'chat', actorLabel: sessionId }
    const admission = deps.signal ? AbortSignal.any([deps.signal, this.admission.signal]) : this.admission.signal
    return this.track(this.perception.start(owner, raw.forceReplace === true, connect, (id, reason) => this.stopSession(id, reason), admission))
  }

  private async open(rawRequest: unknown, deps: LiveVoiceSessionDependencies, id: string, signal: AbortSignal): Promise<LiveVoiceStartResultDto> {
    if (isAppShutdownCommitted()) return { ok: false, reasonCode: 'host_shutting_down', error: '应用正在退出。' }
    this.starting++
    const attempt = {}
    const releaseActivity = registerAppShutdownActivity(sink => sink.operation(attempt))
    try {
      const result = await this.connectSession(rawRequest, deps, releaseActivity, id, signal)
      if (!result.ok) releaseActivity()
      return result
    } catch (error) {
      releaseActivity()
      throw error
    } finally { this.starting-- }
  }

  private async connectSession(rawRequest: unknown, deps: LiveVoiceSessionDependencies, releaseActivity: () => void,
    id: string, signal: AbortSignal): Promise<LiveVoiceStartResultDto> {
    const route = await prepareLiveSessionRoute(rawRequest, deps, signal)
    if (!route.ok) return route
    if (signal.aborted) return { ok: false, reasonCode: 'call_cancelled' }
    const bindings = await bindLiveSession(route, deps, id, signal, {
      perception: this.perception, sessions: this.sessions, stopSession: (key, reason) => this.stopSession(key, reason),
    })
    if (!bindings.ok) return bindings
    if (signal.aborted) return { ok: false, reasonCode: 'call_cancelled' }
    const { request, isDictation, explicitModel, sessionId, sessionMeta, config, useAutoModelDefaults,
      googleModel, preferredChannelId, candidateIds, configuredChannels } = route
    const { workspacePath, hasSessionAgent, startupContext, continuationContext, openingMessage, toolDeclarations, guides,
      dictationLanguageHint, transcriptionLanguage, stt, normalizedVocabulary, conversationalTranscriptionPrompt,
      conversationInstructions, systemPrompt, openaiModel, googleVoice, openaiVoice, readCallHistory, rawFetch, connectWebSocket,
      delegations, setScreenReplies, confirmReplyMode, commands, executeTool, persistTurn, userSpeechBoundary, emitEvent } = bindings
    const secrets = configuredChannels.flatMap(collectVoiceChannelSecrets)

    let lastError = '无法建立 Live 实时语音连接。'
    let lastReasonCode = 'live_voice_connect_failed'
    const recovery: ModalityCredentialRecovery = {}
    for (const channel of configuredChannels) {
      const candidate = resolveLiveCandidate(route, channel, deps, openaiModel, lastReasonCode)
      if (candidate.kind === 'skip') continue
      if (candidate.kind === 'unavailable') {
        lastReasonCode = candidate.reason
        lastError = candidate.error
        continue
      }
      const { meta, realtime, local, model, manual, profile, responsesModel, transcriptionModel } = candidate
      const excluded: string[] = []
      while (true) {
        const credential = local
          ? selectNextVoiceCredential(channel, sessionId, excluded, recovery, endpoint => endpoint.supportsLiveVoice
            && !!endpoint.realtimeWsUrl && endpoint.protocol === 'openai_compatible_relay'
            && (isLocalModalityEndpoint(endpoint.realtimeWsUrl.replace(/^ws/u, 'http'))
              || endpoint.realtimeWsUrl === customRealtimeUrl(channel.channelId, channel.providerConfig.baseUrl)))
          : realtime
          ? selectNextVoiceCredential(channel, sessionId, excluded, recovery, endpoint =>
              endpoint.supportsLiveVoice && supportsRealtimeEndpoint(realtime, model, endpoint.baseUrl))
          : meta
          ? selectNextVoiceCredential(channel, sessionId, excluded, recovery, endpoint => endpoint.protocol === 'meta_official')
          : selectTranscriptionCredential(channel, model, sessionId, excluded, recovery)
        if (!credential && realtime && !excluded.length) {
          lastReasonCode = 'live_voice_unsupported_model'
          lastError = realtime === 'doubao_voice' ? '请检查豆包语音密钥和所选模型的开通状态。'
            : realtime === 'qwen' ? '当前地址不支持这个千问通话模型。Audio 4 Live 和 Omni 3.8 需要百炼业务空间专属域名。' : '请检查 xAI 官方地址和密钥。'
        }
        if (!credential) break
        if ('reasonCode' in credential) {
          if (preferredChannelId === GOOGLE_VERTEX_PROVIDER_ID) return { ok: false, ...credential }
          lastReasonCode = credential.reasonCode
          lastError = credential.error
          break
        }
        excluded.push(credential.credentialId)
        const videoDiagnostics = new LiveVideoDiagnostics(id, sessionId)
        let detachSessionUpdates: (() => void) | undefined
        let registered: ActiveLiveSession | undefined
        let detachCallOutput: (() => void) | undefined
        let retired = false
        const cleanupSessionObserver = (settled?: Promise<void>) => {
          if (retired) return
          retired = true
          if (settled) this.track(settled)
          if (registered) {
            detachCallOutput?.()
            if (this.sessions.get(id) === registered) this.sessions.delete(id)
            releaseActivity()
          }
          videoDiagnostics.finish()
          commands?.clearGestures()
          guides?.interrupt()
          const fn = detachSessionUpdates
          detachSessionUpdates = undefined
          try { fn?.() } catch { console.warn('[LiveVoice] Failed to detach call updates') }
        }
        try {
          const runtime = channel.providerConfig.localRuntime
          const prepared = local && await prepareLocalLiveProtocol(local, { config, sessionId, metadata: sessionMeta, signal, screenReplies: bindings.screenReplies })
          const textOnly = !!prepared && !prepared.reference
          bindings.setTextOnly(textOnly)
          if (local && runtime?.engine === 'generation' && runtime.startup !== 'connect') {
            const { ensureGenerationService } = await import('../providers/local/generation-service')
            await ensureGenerationService(local.id, signal, channel.providerConfig.baseUrl,
              () => this.perception.localModelStarting(id, true))
          }
          // Revalidate across cold starts, reference reads and catalog requests, before sending credentials.
          const checkLocal = () => {
            if (!local) return
            signal.throwIfAborted()
            const latest = withLiveModelProviders(scopedVoiceConfig(deps.configSnapshot ?? loadConfig(), sessionMeta))
            const provider = latest.providers[local.id]
            const target = provider && localLiveTarget(local.id, provider, liveRouteForModel(latest.voiceSettings?.live, local.id, model), model)
            if (!provider || !canResumeVoiceCredential(local.id, provider, credential) || target?.model !== model
              || target.mode !== local.mode || target.video !== local.video || target.videoDisabled !== local.videoDisabled
              || target.automaticTools !== local.automaticTools || target.automaticProtocol !== local.automaticProtocol
              || target.personaVoice !== local.personaVoice || target.personaPrompt !== local.personaPrompt
              || target.tools !== local.tools || target.mapReferenceWav !== local.mapReferenceWav) throw new Error('local_endpoint_changed')
          }
          if (prepared || runtime?.engine === 'generation' && runtime.startup !== 'connect') checkLocal()
          // An injected socket transport should only use its own optional HTTP transport.
          const discovery = local && await discoverLocalLive(local, channel.providerConfig, credential,
            deps.connectWebSocket ? deps.fetchImpl : rawFetch, signal)
          checkLocal()
          // MAP omni blocks audio until a shared frame exists. Select audio for this call only.
          const negotiated = discovery?.target.format === 'map' && request.callChoice?.mode === 'audio'
            ? { ...discovery.target, video: false, videoDisabled: true }
            : discovery?.target
          // Realtime can request an explicit handoff to GPT-Live. Until the
          // handoff it can use snapshots, without claiming a live view.
          const streamsVideo = negotiated?.video ?? supportsLiveVideoInput(channel.channelId, model)
          const video: LiveVideoAccess = manual?.video === false ? 'none'
            : streamsVideo ? 'stream' : channel.channelId === 'openai' ? 'handoff' : 'none'
          const callTools = toolDeclarations.filter(tool =>
            (video !== 'none' || tool.name !== CONTROL_VIDEO) && (!negotiated || tool.name !== SCREEN_GUIDE))
          const readInstructions = () => conversationInstructions({ video })
          const webSearch = !deps.disableTools && config.voiceSettings?.live?.metaResponsesWebSearch === true
          const speech = new LiveTaskSpeech(() => !sessionId || deps.sessionAgentBridge?.allowPhaseNarration?.(sessionId) !== false)
          const readMetaInstructions = () => [
            conversationInstructions({ tools: false }),
            !responsesModel && hasSessionAgent && !deps.disableTools && LIVE_DELEGATION_PROMPT,
            !responsesModel && JSON.stringify(toolDeclarations.find(tool => tool.name === DELEGATE_TO_SESSION_AGENT_TOOL_NAME)),
          ].filter(Boolean).join('\n')
          const transport: ActiveLiveSession = realtime === 'doubao_voice'
            ? await connectDoubaoVoice({
                videoDiagnostics, maxVideoFps: manual?.maxVideoFps,
                id, model, credential, speech, delegations, confirmReplyMode, sessionId, workspacePath,
                connect: connectWebSocket, signal, setupTimeout: LIVE_SETUP_TIMEOUT_MS,
                instructions: readInstructions(), readInstructions,
                screenReplies: () => bindings.screenReplies,
                context: continuationContext,
                greeting: openingMessage, tools: callTools, execute: executeTool,
                source: () => this.perception.microphoneSource(id), boundary: userSpeechBoundary,
                decode: decodeWsText, resample: resamplePcm16MonoBase64, counts: openAiUsageCounts,
                emit: emitEvent, persist: persistTurn,
                cleanup: cleanupSessionObserver,
              })
            : profile?.protocol === 'qwen-live' ? await connectQwenLive({
                id, model, voice: profile.voice, credential, signal, sessionId, workspacePath,
                connect: connectWebSocket, setupTimeout: LIVE_SETUP_TIMEOUT_MS,
                readInstructions: () => conversationInstructions({ tools: false }), screenReplies: () => bindings.screenReplies,
                context: continuationContext, greeting: openingMessage, tools: callTools,
                delegate: hasSessionAgent, execute: executeTool, delegations, confirmReplyMode,
                source: () => this.perception.microphoneSource(id), boundary: userSpeechBoundary,
                decode: decodeWsText, resample: resamplePcm16MonoBase64, emit: emitEvent, persist: persistTurn,
                cleanup: cleanupSessionObserver,
              })
            : meta ? await connectMetaVoice({
                id, signal, speech, delegations,
                credential, connect: connectWebSocket, setupTimeout: LIVE_SETUP_TIMEOUT_MS, sessionId, workspacePath,
                voice: typeof request.voice === 'string' && request.voice.trim() || META_DEFAULT_LIVE_VOICE,
                // CLIENT uses instructions for the declaration and may return only the transcript.
                instructions: readMetaInstructions(),
                readInstructions: readMetaInstructions,
                screenReplies: () => bindings.screenReplies,
                confirmReplyMode,
                source: () => this.perception.microphoneSource(id),
                startupContext, speakFirst: Boolean(openingMessage),
                emit: emitEvent, persist: persistTurn, boundary: userSpeechBoundary,
                decode: decodeWsText, resample: resamplePcm16MonoBase64,
                cleanup: cleanupSessionObserver,
                readCallHistory,
                canResume: () => {
                  const current = deps.configSnapshot ?? loadConfig()
                  const provider = current.providers.meta_muse
                  if (!provider || current.providerApiKeyStoreUnavailable
                    || !canResumeVoiceCredential('meta_muse', provider, credential)) return false
                  const view = providerAdmission('meta_muse', provider)
                  const live = view.decide(META_LIVE, 'live')
                  if (!live.available || (!explicitModel && useAutoModelDefaults && !live.automatic)) return false
                  if (!responsesModel) return true
                  const settings = current.voiceSettings?.live
                  return settings?.metaResponsesModel === responsesModel && view.decide(responsesModel, 'chat').available
                    && (!webSearch || settings.metaResponsesWebSearch === true)
                },
                responses: responsesModel ? { model: responsesModel, webSearch } : undefined,
                delegate: !responsesModel && hasSessionAgent && !deps.disableTools
                  ? (callId, args) => executeTool(DELEGATE_TO_SESSION_AGENT_TOOL_NAME, args, { callId, sessionId, workspacePath })
                  : undefined,
              })
            : channel.channelId === 'openai' || realtime || local
            ? await connectRealtimeVoice({
                videoDiagnostics,
                provider: local?.id ?? realtime ?? 'openai', local: negotiated, prepared, discovery,
                frameLimits: () => videoLimits(manual, local ? knownLiveCapabilities(local, channel.providerConfig) : undefined),
                requireLocalVideo: !!local && request.callChoice?.mode === 'video',
                id, signal, speech, delegations, confirmReplyMode, watch: !!deps.watch,
                rawFetch,
                videoModel: () => {
                  const latestConfig = deps.configSnapshot ?? loadConfig()
                  const latestProviderConfig = Object.hasOwn(latestConfig.providers, channel.channelId)
                    ? latestConfig.providers[channel.channelId]!
                    : undefined
                  if (!latestProviderConfig) throw new Error('live_video_credentials_unavailable')
                  const latestAdmission = providerAdmission(channel.channelId, latestProviderConfig)
                  const preferred = latestConfig.voiceSettings?.live?.videoModel
                  const target = supportsLiveVideoInput('openai', model) ? model
                    : preferred && supportsLiveVideoInput('openai', preferred) ? preferred
                      : latestAdmission.resolve('live', DEFAULT_OPENAI_VIDEO_LIVE_MODEL)
                  const decision = latestAdmission.decide(target, 'live')
                  if (!decision.available || liveProfile(latestConfig.voiceSettings?.live, channel.channelId, target)?.video === false
                    || (target !== model && preferred !== target && !decision.automatic)) {
                    throw new Error('live_video_model_unavailable')
                  }
                  const latestChannel = latestProviderConfig === channel.providerConfig
                    ? channel
                    : { ...channel, providerConfig: latestProviderConfig }
                  const selected = target === model ? credential : selectTranscriptionCredential(latestChannel, target, sessionId, [], recovery)
                  if (!selected || 'reasonCode' in selected || !selected.endpoint.realtimeWsUrl) throw new Error('live_video_credentials_unavailable')
                  return { model: target, apiKey: selected.apiKey }
                },
                get eagerness() { return resolveLiveSpeechEagerness(config.voiceSettings?.live?.speechEagerness, bindings.screenReplies) },
                get screenReplies() { return bindings.screenReplies },
                continuationContext,
                readCallHistory,
                credential,
                model,
                transcriptionModel,
                transcriptionLanguage,
                transcriptionPrompt: conversationalTranscriptionPrompt,
                dictationOnly: isDictation,
                speakFirst: Boolean(openingMessage),
                voice: local ? '' : profile ? profile.voice : openaiVoice,
                ...(!profile && !isDictation && !deps.watch && { clientSystemPrompt: () => conversationInstructions({
                  video: video === 'handoff' ? 'stream' : video, direct: false, client: true,
                }) }),
                get systemPrompt() {
                  return negotiated ? conversationInstructions({ tools: negotiated.tools, video, direct: false }) : systemPrompt(video)
                },
                startupContext,
                sessionId,
                workspacePath,
                toolDeclarations: callTools,
                connectWebSocket,
                executeTool,
                persistTurn,
                emitEvent,
                userSpeechBoundary,
                onCleanup: cleanupSessionObserver,
              }, {
                perception: this.perception,
                track: task => this.track(task),
                stopSession: (callId, reason) => this.stopSession(callId, reason),
                retainDuration: (callId, record, model, connectionSequence) => {
                  const timer = setTimeout(() => this.pendingDurations.delete(callId), LIVE_HANGUP_SETTLE_MS)
                  this.pendingDurations.set(callId, { record, model, connectionSequence, timer })
                },
              })
            : await connectGoogleLive({
                videoDiagnostics, maxVideoFps: manual?.maxVideoFps,
                id, signal, speech, delegations, confirmReplyMode, watch: !!deps.watch,
                videoModel: () => {
                  const latestConfig = deps.configSnapshot ?? loadConfig()
                  const latestProviderConfig = Object.hasOwn(latestConfig.providers, channel.channelId)
                    ? latestConfig.providers[channel.channelId]!
                    : undefined
                  if (!latestProviderConfig) throw new Error('live_video_credentials_unavailable')
                  const latestAdmission = providerAdmission(channel.channelId, latestProviderConfig)
                  if (deps.watch && latestAdmission.decide(model, 'live').available) return stripGoogleModelPrefix(model)
                  const explicit = latestConfig.voiceSettings?.live?.videoModel
                  const target = explicit && supportsLiveVideoInput(channel.channelId, explicit) ? explicit
                    : supportsLiveVideoInput(channel.channelId, model) ? model : latestAdmission.resolve('live', DEFAULT_GOOGLE_LIVE_MODEL)
                  const decision = latestAdmission.decide(target, 'live')
                  if (liveProfile(latestConfig.voiceSettings?.live, channel.channelId, target)?.video === false
                    || !supportsLiveModelForChannel(channel.channelId, target) || !decision.available
                    || (target !== model && explicit !== target && !decision.automatic)) {
                    throw new Error('live_video_model_unavailable')
                  }
                  return stripGoogleModelPrefix(target)
                },
                channelId: channel.channelId === GOOGLE_VERTEX_PROVIDER_ID ? 'google-vertex' : 'google',
                credential,
                model,
                dictationOnly: isDictation,
                dictationLanguageCode: isDictation || /transcribe-live/iu.test(googleModel)
                  ? dictationLanguageHint
                  : undefined,
                customVocabulary: normalizedVocabulary.length > 0 ? normalizedVocabulary : undefined,
                speakFirst: Boolean(openingMessage),
                voice: googleVoice,
                get screenReplies() { return bindings.screenReplies },
                get systemPrompt() { return systemPrompt(video) },
                startupContext,
                sessionId,
                workspacePath,
                toolDeclarations: callTools,
                rawFetch,
                connectWebSocket,
                executeTool,
                persistTurn,
                emitEvent,
                userSpeechBoundary,
                onCleanup: cleanupSessionObserver,
              }, { perception: this.perception, track: task => this.track(task) })
          // The handshake may have resolved in the same tick as a hangup.
          if (retired) return { ok: false, reasonCode: 'call_cancelled' }
          if (signal.aborted) {
            await transport.flushAndClose('call_cancelled')
            return { ok: false, reasonCode: 'call_cancelled' }
          }
          const updates = createLiveSessionUpdates({
            sessionId, transport, bridge: deps.sessionAgentBridge, delegations,
            canRecall: toolDeclarations.some(tool => tool.name === 'recall_session_history'),
            current: () => !!registered && this.sessions.get(id) === registered,
            screenCheckpoint: () => bindings.screenReplies && !deps.watch && usesBridgeScreenReplyCheckpoint({
              provider: realtime ?? (meta ? 'meta_muse' : undefined), protocol: profile?.protocol, model: transport.model,
            }),
            showReply: summary => this.perception.showScreenReply(id, summary),
          })
          const active: ActiveLiveSession = {
            ...transport,
            ...(manual?.video === false && { videoAvailable: () => false }),
            videoDiagnostics,
            ...(!isDictation && !deps.watch && !textOnly && { setScreenReplies }),
            pushSessionUpdate: updates.push,
          }
          registered = active
          this.sessions.set(active.callId, active)
          if (!isDictation && !deps.watch) detachCallOutput = this.bindCallOutput(active)
          if (textOnly) this.perception.requireTextReplies(id)
          const videoAvailable = active.media ? active.videoAvailable?.() : false
          const evidence = local ? knownLiveCapabilities(local, channel.providerConfig) : undefined
          const paced = negotiated?.mode === 'duplex' || negotiated?.mode === 'map.realtime'
          const limits = videoLimits(manual, evidence)
          // A faster sampling clock keeps the pending JPEG fresh. Audio-paced
          // protocols still deliver only at the negotiated PCM boundaries.
          const wireFps = paced ? active.candidateFps ?? 1 : undefined
          videoDiagnostics.configure(videoLimits(manual, evidence, wireFps).maxVideoFps)
          if (!isDictation && !deps.watch && videoAvailable !== undefined) {
            this.perception.event({ type: 'video_available', callId: active.callId, available: videoAvailable })
          }
          active.emit({ type: 'status', callId: active.callId, status: 'listening' })
          if (!responsesModel && hasSessionAgent) detachSessionUpdates = updates.subscribe()
          return {
            ok: true,
            callId: active.callId,
            provider: active.provider,
            ...(active.duplexRtc && { duplexRtc: true }),
            channelId: active.channelId,
            ...((local || manual?.video === false) && { videoAvailable: active.videoAvailable?.() === true }),
            ...(Object.keys(limits).length && { videoLimits: limits }),
            ...(paced && videoAvailable && { localVideoCandidateFps: active.candidateFps ?? 5 }),
            ...(active.localVideoChanges && { localVideoChanges: true }),
            ...(textOnly && { textOnly: true }),
            model: active.model,
            voice: active.voice,
            inputSampleRate: active.inputSampleRate,
            outputSampleRate: active.outputSampleRate,
            recordingScope: resolveLiveVoiceRecordingScope(
              config.voiceSettings?.live?.recordingScope,
              DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
            ),
            recordVideo: !isDictation && !deps.watch && config.voiceSettings?.live?.recordVideo === true,
            recordingMode: resolveLiveVoiceRecordingMode(
              config.voiceSettings?.live?.recordingMode,
              DEFAULT_LIVE_VOICE_RECORDING_MODE,
            ),
          }
        } catch (err) {
          cleanupSessionObserver()
          const rawMsg = err instanceof Error ? err.message : String(err)
          if (signal.aborted || rawMsg === 'call_cancelled') return { ok: false, reasonCode: 'call_cancelled' }
          lastReasonCode = 'live_voice_connect_failed'
          lastError = redactModalitySecret(rawMsg, secrets)
        } finally {
          if (local) this.perception.localModelStarting(id, false)
        }
      }
    }

    return {
      ok: false,
      reasonCode: lastReasonCode,
      ...(candidateIds.length === 1 && isLocalLiveChannelId(candidateIds[0]) && { channelId: candidateIds[0] }),
      ...recovery,
      error: lastError,
    }
  }

  canStreamPlayback(callId: string) {
    const session = this.sessions.get(callId)
    return !!session?.conversational && !!(session.media || session.playbackCut)
  }

  videoOwner(callId: string) {
    const session = this.sessions.get(callId)
    if (!session?.conversational || !session.media || session.videoAvailable?.() === false) throw new Error('live_video_session_unavailable')
    return session.sessionId
  }

  async handleMedia(payload: unknown): Promise<LiveMediaResponse> {
    if (!isLiveRecord(payload) || typeof payload.callId !== 'string') throw new Error('live_media_invalid')
    const session = this.sessions.get(payload.callId)
    if (!session && payload.type === 'rtc' && isLiveRecord(payload.event) && payload.event.type === 'session.closed') {
      const pending = this.pendingDurations.get(payload.callId)
      if (!pending) throw new Error('live_video_session_unavailable')
      clearTimeout(pending.timer)
      this.pendingDurations.delete(payload.callId)
      const durationMs = liveDurationReceipt(payload.event)
      if (durationMs !== undefined) pending.record(pending.model, {
        connectionSequence: pending.connectionSequence, responseSequence: 0, durationMs, finalDuration: true,
      })
      return {}
    }
    if (payload.type === 'reply-mode') {
      if (!session?.setScreenReplies || typeof payload.screenReplies !== 'boolean') throw new Error('live_media_invalid')
      session.setScreenReplies(payload.screenReplies)
      return {}
    }
    if (payload.type === 'audio-capture') {
      if (!isLiveRecord(payload.capture)) throw new Error('live_media_invalid')
      const capture: Record<string, number | boolean> = {}
      for (const key of ['micSampleRate', 'micChannels', 'micSampleSize', 'contextSampleRate']) {
        const n = payload.capture[key]
        if (n === undefined) continue
        if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) throw new Error('live_media_invalid')
        capture[key] = n
      }
      for (const key of ['echoCancellation', 'noiseSuppression', 'autoGainControl']) {
        const flag = payload.capture[key]
        if (flag === undefined) continue
        if (typeof flag !== 'boolean') throw new Error('live_media_invalid')
        capture[key] = flag
      }
      if (session?.conversational) console.info('[LiveVoice] Audio capture', { call: liveCallLogRef(session.callId), ...capture })
      return {}
    }
    if (payload.type === 'audio-device') {
      const event = LIVE_AUDIO_DEVICE_EVENTS.find(value => value === payload.event)
      if (!event) throw new Error('live_media_invalid')
      if (session?.conversational) {
        console.info('[LiveVoice] Audio device', { call: liveCallLogRef(payload.callId), event })
      }
      return {}
    }
    if (session?.conversational && session.playbackCut && payload.type === 'truncate') return session.playbackCut(payload)
    if (!session?.conversational || !session.media || (session.videoAvailable?.() === false
      && !(session.usingRtc && ['rtc', 'rtc-open', 'offer', 'rtc-audio-stats', 'microphone'].includes(String(payload.type))))) {
      throw new Error('live_video_session_unavailable')
    }
    if (payload.type === 'frame') session.videoDiagnostics?.offer()
    if (payload.type === 'rtc-video-stats') {
      const result = await session.media(payload)
      if (session.usingRtc?.()) session.videoDiagnostics?.rtc(payload.stats)
      return result
    }
    if (payload.type === 'rtc-audio-stats') {
      const result = await session.media(payload)
      this.perception.sampleCallNetwork(payload.callId, payload)
      return result
    }
    return session.media(payload)
  }

  sendWatchAudio(callId: string, pcmBase64: string | null, sampleRate = 16000) {
    const session = this.sessions.get(callId)
    if (!session?.conversational) return
    session.emit({ type: 'watch_audio', callId, pcmBase64, sampleRate })
  }

  sendAudioChunk(rawPayload: unknown): boolean {
    if (!isLiveRecord(rawPayload)) return false
    const payload = rawPayload as Partial<LiveVoiceAudioChunkDto>
    const callId = typeof payload.callId === 'string' ? payload.callId : ''
    const pcmBase64 = typeof payload.pcmBase64 === 'string' ? payload.pcmBase64 : ''
    if (!callId || !pcmBase64) return false
    const active = this.sessions.get(callId)
    if (!active) return false
    const rate = typeof payload.sampleRate === 'number' && Number.isFinite(payload.sampleRate)
      ? payload.sampleRate : active.inputSampleRate
    if (active.dictation) {
      active.dictation.send(first => active.sendAudioChunk(pcmBase64, rate, first))
      return active.dictation.accepting
    }
    const end = payload.recordingEndMs
    active.sendAudioChunk(pcmBase64, rate, undefined,
      typeof end === 'number' && Number.isSafeInteger(end) && end >= 0 ? end : undefined)
    return true
  }

  finishDictation(callId: string): Promise<DictationFinishResult> {
    const active = this.sessions.get(callId)
    if (!active?.dictation) return Promise.resolve({ status: 'unknown', reason: 'not_active', text: '' })
    return active.dictation.finish(active.sendAudioStreamEnd)
  }

  sendAudioStreamEnd(callId: string): boolean {
    const active = this.sessions.get(callId)
    if (!active) return false
    if (active.dictation) void this.finishDictation(callId)
    else active.sendAudioStreamEnd()
    return true
  }

  interruptSession(callId: string): boolean {
    const active = this.sessions.get(callId)
    if (!active) return false
    active.interrupt()
    return true
  }

  private async closeSession(active: ActiveLiveSession, reason: string, normalHangup = false) {
    const { callId } = active
    this.sessions.delete(callId)
    this.dialing.delete(callId)
    try {
      this.perception.end(callId, true, normalHangup)
    } finally {
      await active.flushAndClose(reason)
    }
  }

  async stopSession(callId: string,reason='user_hangup'): Promise<boolean> {
    const active = this.sessions.get(callId)
    const normalHangup = reason === 'user_hangup' || reason === 'assistant_hangup'
    if (!active) {
      const pending = this.dialing.get(callId)
      if (!pending || pending.signal.aborted) return false
      pending.abort()
      this.perception.end(callId, true, normalHangup)
      return true
    }
    // A delegated chat task can hold the SQLite session lease while waiting for approval.
    // Let the renderer release its microphone on the existing 300 ms UI deadline. The
    // durable close continues and emits 'ended' only after every buffered turn settles.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.track(this.closeSession(active, reason, normalHangup)),
        new Promise<void>(resolve => { timer = setTimeout(resolve, STOP_SESSION_RACE_TIMEOUT_MS) }),
      ])
    } finally { clearTimeout(timer) }
    return true
  }

  shutdownAll(reason = 'shutdown'): Promise<void> {
    if (this.draining) return this.draining
    // Install the barrier before cancellation callbacks can re-enter. A dial
    // that loses registration can also start a final write while draining.
    this.draining = Promise.resolve().then(async () => {
      while (this.pending.size) await Promise.allSettled(this.pending)
    }).finally(() => {
      this.admission = new AbortController()
      this.draining = undefined
    })
    this.admission.abort()
    for (const pending of this.pendingDurations.values()) clearTimeout(pending.timer)
    this.pendingDurations.clear()
    for (const [id, pending] of this.dialing) if (!this.sessions.has(id)) pending.abort()
    for (const item of [...this.sessions.values()]) {
      if (this.sessions.get(item.callId) === item) this.track(this.closeSession(item, reason))
    }
    return this.draining
  }

}

export const liveVoiceSessionManager = new LiveVoiceSessionManager(livePerception)
