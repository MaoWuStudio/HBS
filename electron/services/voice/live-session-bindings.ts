// SPDX-License-Identifier: MPL-2.0
import { isModelSpeedTier } from '@shared/providers/modelSpeedTier'
import {
  hasLiveCallActivity,
  DEFAULT_GOOGLE_TTS_VOICE,
  DEFAULT_OPENAI_LIVE_MODEL,
  DEFAULT_OPENAI_STT_MODEL,
  DEFAULT_OPENAI_TTS_VOICE,
  DEFAULT_VOICE_RECOGNITION_LANGUAGE,
  formatVoiceVocabularyHint,
  normalizeVoiceOptionId,
  normalizeVoiceVocabularyList,
  resolveVoiceRecognitionLanguage,
  toIso6391VoiceLanguageCode,
  type LiveVoiceEventDto,
  type LiveVoiceSessionAgentRouteHint,
} from '@shared/contracts/voiceRouting'
import { normalizeLocale, translate } from '@shared/i18n/core'
import { dictationLocation, dictationVocabulary } from './dictation-terms'
import fs from 'node:fs'
import { normalizeModalityModelId } from '@shared/contracts/modalityRouting'
import {
  deriveChatSessionTaskDescription,
  deriveChatSessionTitle,
  isDraftSessionTitle,
  readProvisionalSessionMetadata,
  readSessionProvisionalMetadata,
} from '@shared/chat/provisionalSessionLifecycle'
import { finalizeMainOwnedSessionDraft } from '../persistence/main-owned-session-state-service'
import { loadRuntimeWebSearchProviderSettingsFromConfig } from '../config/config-store'
import { getSessionById } from '../persistence/database/app-database'
import { resolveProviderHostFetch } from '../providers/protocol/host-fetch'
import { isRuntimeWebSearchProviderEnabled } from '../tools/web-search/runtime-web-search-provider-settings'
import { connectElectronVoiceWebSocket, type ConnectVoiceWebSocket } from './runtime-voice-service'
import { SCREEN_GUIDE, screenGuideInstructions, screenGuideTool, VoiceScreenGuides } from './live-screen-guide'
import { LiveDelegationReceipts } from './live-delegation-receipts'
import { createLiveCommandRouter } from './live-command-router'
import { spokenReplyMode, type ConfirmReplyMode } from './live-reply-mode'
import { confirmsVideoRequest, videoCommand } from './live-call-intent'
import { traceVoiceTool } from './live-task-updates'
import { diagnosticKey } from '../harness/runtime-events/diagnostic-events'
import { recordDiagnostic } from '../harness/runtime-events/diagnostic-journal'
import type { LivePerceptionCoordinator } from './live-perception-coordinator'
import { isLiveRecord } from './live-wire-utils'
import {
  buildLiveLanguageGuidance,
  buildLiveToolDeclarations,
  CANCEL_SESSION_TASK_TOOL_NAME,
  collectLiveVoiceModelGlossary,
  CONTROL_VIDEO,
  DELEGATE_TO_SESSION_AGENT_TOOL_NAME,
  type LiveVideoAccess,
  liveSystemPrompt,
  REMAIN_SILENT_TOOL_NAME,
} from './live-prompts'
import { defaultExecuteLiveTool } from './live-workspace-tools'
import type { LiveVoiceSessionDependencies, ActiveLiveSession, PersistLiveVoiceTurnFn } from './live-session-contracts'
import { defaultPersistLiveVoiceTurn } from './live-turn-persistence'
import type { LiveSessionRoute } from './live-session-route'

interface CallHost {
  readonly perception: LivePerceptionCoordinator
  readonly sessions: Pick<ReadonlyMap<string, ActiveLiveSession>, 'has' | 'get'>
  stopSession(callId: string, reason: string): Promise<boolean>
}

/** One set of commands, progress and reply-mode closures per dial, shared by candidate transports. */
export async function bindLiveSession(
  route: LiveSessionRoute, deps: LiveVoiceSessionDependencies, id: string, signal: AbortSignal, host: CallHost,
) {
  const { perception, sessions } = host
  const { request, isDictation, explicitProvider, explicitModel, sessionId, sessionMeta, config, useAutoModelDefaults, voiceChoice } = route
  let screenReplies = route.initialScreenReplies
  const workspacePath = !isDictation && typeof request.workspacePath === 'string' && request.workspacePath.trim()
    && fs.existsSync(request.workspacePath.trim())
    ? request.workspacePath.trim()
    : undefined
  let hasWebSearch = false
  if (!isDictation) {
    try {
      hasWebSearch = isRuntimeWebSearchProviderEnabled(loadRuntimeWebSearchProviderSettingsFromConfig())
    } catch {
      hasWebSearch = false
    }
  }
  const routeHint: LiveVoiceSessionAgentRouteHint | undefined = isLiveRecord(request.sessionAgentRoute)
    ? {
        ...(isModelSpeedTier(request.sessionAgentRoute.speedTier) ? { speedTier: request.sessionAgentRoute.speedTier } : {}),
        ...(typeof request.sessionAgentRoute.apiProvider === 'string' && request.sessionAgentRoute.apiProvider.trim()
          ? { apiProvider: request.sessionAgentRoute.apiProvider.trim() }
          : {}),
        ...(typeof request.sessionAgentRoute.model === 'string' && request.sessionAgentRoute.model.trim()
          ? { model: request.sessionAgentRoute.model.trim() }
          : {}),
        ...(typeof request.sessionAgentRoute.modelLabel === 'string' && request.sessionAgentRoute.modelLabel.trim()
          ? { modelLabel: request.sessionAgentRoute.modelLabel.trim() }
          : {}),
        ...(typeof request.sessionAgentRoute.providerLabel === 'string' && request.sessionAgentRoute.providerLabel.trim()
          ? { providerLabel: request.sessionAgentRoute.providerLabel.trim() }
          : {}),
        ...(typeof request.sessionAgentRoute.thinkingTier === 'string' && request.sessionAgentRoute.thinkingTier.trim()
          ? { thinkingTier: request.sessionAgentRoute.thinkingTier.trim() }
          : {}),
      }
    : undefined

  const hasSessionAgent = !isDictation && !deps.disableTools && !deps.watch && Boolean(sessionId && deps.sessionAgentBridge)
  const prepareWindow = process.platform === 'win32' && hasSessionAgent && !!deps.sessionAgentBridge?.desktopAction
  let startupContext: string | undefined
  if (hasSessionAgent && sessionId && deps.sessionAgentBridge?.readStartupContext) {
    try {
      const rawStartupContext = deps.sessionAgentBridge.readStartupContext(sessionId)?.trim()
      if (rawStartupContext) {
        startupContext = rawStartupContext
      }
    } catch {
      startupContext = undefined
    }
  }

  const continuationContext = startupContext
  const openingMessage = hasSessionAgent && typeof request.openingMessage === 'string' ? request.openingMessage.trim() : ''
  if (openingMessage) startupContext = [startupContext, 'You initiated this call. Greet the user now with these opening words:', openingMessage].filter(Boolean).join('\n')
  const toolDeclarations = isDictation || deps.disableTools
    ? []
    : buildLiveToolDeclarations({
        hasWorkspace: Boolean(workspacePath),
        hasWebSearch,
        hasSessionAgent,
      })

  const owner = deps.owner
  const guides = process.platform === 'win32' && sessionId && hasSessionAgent && deps.sessionAgentBridge?.desktopAction
    && (!owner || owner.actorKind === 'chat' && owner.sessionId === sessionId && owner.rootSessionId === sessionId)
    && sessionMeta?.preferredExecEnvironment !== 'remote'
    && (!deps.sessionAgentBridge.canAnnotateScreen || await deps.sessionAgentBridge.canAnnotateScreen())
    ? new VoiceScreenGuides(perception, sessionId, deps.sessionAgentBridge.desktopAction) : undefined
  if (signal.aborted) return { ok: false as const, reasonCode: 'call_cancelled' }
  if (guides) toolDeclarations.push(screenGuideTool)
  if (deps.watch) toolDeclarations.length = 0
  if (!deps.disableTools && (deps.watch || hasSessionAgent)) toolDeclarations.push({
    name: 'report_watch_event', description: 'Report a matching active observation condition silently.',
    parameters: { type: 'object', properties: { watch_id: { type: 'string' }, summary: { type: 'string' } }, required: ['watch_id', 'summary'] },
  })

  const configuredLanguage = resolveVoiceRecognitionLanguage(
    config.voiceSettings?.speechToText?.recognitionLanguage,
    DEFAULT_VOICE_RECOGNITION_LANGUAGE,
  )
  const dictationLanguageHint = configuredLanguage !== 'auto' ? configuredLanguage : undefined
  const transcriptionLanguage = toIso6391VoiceLanguageCode(dictationLanguageHint)
  const stt = config.voiceSettings?.speechToText
  const location = isDictation && !request.privateInput && request.workspacePath !== undefined
    ? dictationLocation(sessionId, request.workspacePath) : undefined
  const normalizedVocabulary = (location?.allowed
    ? dictationVocabulary(stt, location.workspacePath, sessionId)
    : request.privateInput || location ? [] : normalizeVoiceVocabularyList(stt?.vocabulary)).slice(0, 1_000)
  const vocabularyHint = formatVoiceVocabularyHint(normalizedVocabulary)
  const liveModelGlossary = !isDictation && !request.privateInput
    ? collectLiveVoiceModelGlossary(config, routeHint)
    : []
  const conversationalTranscriptionPrompt = isDictation
    ? vocabularyHint
    : formatVoiceVocabularyHint([...normalizedVocabulary, ...liveModelGlossary])
  const liveModelGlossaryGuidance = liveModelGlossary.length > 0
    ? `Known model names in this workbench include: ${liveModelGlossary.join(', ')}. Match spoken references to these exact names and versions instead of substituting older model names.`
    : undefined

  const liveLanguageGuidance = !isDictation
    ? buildLiveLanguageGuidance(configuredLanguage, config.localePreference)
    : undefined

  const livePersona = !isDictation && hasSessionAgent && sessionId && deps.sessionAgentBridge?.readVoicePersona?.(sessionId)
    || 'You are a voice assistant. HongBaoShu (鸿宝书) is the host application. Never use its name for yourself, the model, or the user. Reply naturally to greetings without introducing yourself. If asked which model is speaking, give only a confirmed name for the active voice model.'
  const toolNames = new Set(toolDeclarations.map(tool => tool.name))
  const conversationInstructions = ({ tools = true, video = 'none', direct = true, client = false }: {
    tools?: boolean
    video?: LiveVideoAccess
    direct?: boolean
    client?: boolean
  } = {}) => [
    livePersona, tools && toolNames.size > 0 && liveSystemPrompt(video, screenReplies, toolNames, client),
    tools && toolNames.has(SCREEN_GUIDE) && direct && (video === 'stream' ? screenGuideInstructions(screenReplies)
      : 'Use annotate_screen only for explicitly requested on-screen text without a position. Delegate tasks that need a desktop view.'),
    liveLanguageGuidance, liveModelGlossaryGuidance,
    typeof request.systemPrompt === 'string' && request.systemPrompt.trim(),
  ].filter(Boolean).join('\n\n')
  const systemPrompt = (video: LiveVideoAccess) => deps.watch?.instruction ?? (isDictation
    ? [
        'Transcribe the user audio accurately. Keep assistant audio and text responses completely silent.',
        ...(dictationLanguageHint ? [`Primary spoken language hint: ${dictationLanguageHint}.`] : []),
        ...(vocabularyHint ? [`Preferred domain vocabulary / spelling hint: ${vocabularyHint}.`] : []),
      ].join(' ')
    : conversationInstructions({ video }))

  const configuredOpenaiSttModel = useAutoModelDefaults
    ? DEFAULT_OPENAI_STT_MODEL
    : normalizeModalityModelId(
        config.voiceSettings?.speechToText?.openaiModel,
        DEFAULT_OPENAI_STT_MODEL,
      )
  const openaiModel = explicitModel && (explicitProvider === 'openai' || explicitProvider === undefined)
    ? explicitModel
    : isDictation ? configuredOpenaiSttModel
      : useAutoModelDefaults ? DEFAULT_OPENAI_LIVE_MODEL
        : normalizeModalityModelId(config.voiceSettings?.live?.openaiModel, DEFAULT_OPENAI_LIVE_MODEL)

  const googleVoice = normalizeVoiceOptionId(
    voiceChoice.forProvider('google') ?? config.voiceSettings?.live?.googleVoice ?? config.voiceSettings?.textToSpeech?.googleVoice,
    DEFAULT_GOOGLE_TTS_VOICE,
  )
  const openaiVoice = normalizeVoiceOptionId(
    voiceChoice.forProvider('openai') ?? config.voiceSettings?.live?.openaiVoice ?? config.voiceSettings?.textToSpeech?.openaiVoice,
    DEFAULT_OPENAI_TTS_VOICE,
  )

  const readCallHistory = hasSessionAgent && sessionId && deps.sessionAgentBridge?.recallHistory
    ? (callId: string) => deps.sessionAgentBridge!.recallHistory!(sessionId, {}, callId)
    : undefined
  const rawFetch = deps.fetchImpl ?? resolveProviderHostFetch()
  const connect = deps.connectWebSocket ?? connectElectronVoiceWebSocket
  const connectWebSocket: ConnectVoiceWebSocket = (url, headers, observer, protocol) => {
    const buffered = !isDictation && !deps.watch && url.startsWith('wss://') && perception.bindCallSocket(id)
    return connect(url, headers, buffered ? { ...observer, buffered } : observer, protocol)
  }
  const baseExecuteTool = deps.executeTool ?? defaultExecuteLiveTool
  // Bound to this call, shared across transports. A later voice correction
  // must not inherit the authority to stop the original session.
  const delegations = new LiveDelegationReceipts()
  let textOnly = false
  let modeDecided = false
  const setScreenReplies = (enabled: boolean) => {
    if (signal.aborted || isDictation || deps.watch || !sessions.has(id) || textOnly && !enabled) return
    modeDecided = true
    if (screenReplies === enabled) return
    screenReplies = enabled
    perception.showScreenReply(id, enabled ? '' : undefined)
    emitEvent({ type: 'reply_mode', callId: id, screenReplies: enabled })
    try {
      sessions.get(id)?.applyReplyMode?.(enabled)
    } catch (err) {
      console.warn('[LiveVoice] Reply mode transport sync failed:', err)
    }
  }
  const confirmReplyMode: ConfirmReplyMode = (text, source) => {
    if (!source || source.epoch !== perception.microphoneSource(id)?.epoch) return false
    const enabled = spokenReplyMode(text)
    if (enabled === undefined) return false
    if (!modeDecided) setScreenReplies(enabled)
    return true
  }
  const commands = hasSessionAgent && sessionId && deps.sessionAgentBridge
    ? createLiveCommandRouter({
        sessionId, bridge: deps.sessionAgentBridge, perception: perception, signal, delegations, guides, routeHint,
        requestHangup: async callId => {
          if (!sessions.get(callId)?.usingRtc?.()) await host.stopSession(callId, 'assistant_hangup')
        },
      }) : undefined
  const executeTool = traceVoiceTool(async (toolName, args, context) => {
    if (toolName === 'report_watch_event' && typeof args.watch_id === 'string' && typeof args.summary === 'string') {
      return { ok: deps.watch ? deps.watch.hit(args.watch_id, args.summary)
        : perception.hit(args.watch_id, args.summary, context.callId) }
    }
    if (deps.watch) return { ok: false }
    if (toolName === SCREEN_GUIDE) {
      if (!guides) return { ok: false, error: 'screen_guide_unavailable' }
      return guides.draw(args, context)
    }
    const video = toolName === CONTROL_VIDEO ? videoCommand(args.action, args.query) : undefined
    if (video && context.callId && !isDictation && !context.signal?.aborted) {
      const source = perception.microphoneSource(context.callId)
      const confirmedSpeech = source && context.microphoneSource?.epoch === source.epoch ? context.spokenRequest : undefined
      const summary = perception.controlVideo?.(context.callId, video,
        confirmsVideoRequest(confirmedSpeech ?? '', video))
      return summary ? { ok: true, summary } : { ok: false, error: '当前通话无法控制画面。' }
    }
    if (toolName === CONTROL_VIDEO) return { ok: false, error: '请说明要共享的画面。' }
    if (toolName === 'recall_session_history') {
      if (args.taskId !== undefined) return { ok: false, error: 'voice_task_result_unavailable' }
      if (!hasSessionAgent || !sessionId || !deps.sessionAgentBridge?.recallHistory) {
        return { ok: false, error: '当前通话未关联可读取的会话历史。' }
      }
      return { ok: true, excerpts: deps.sessionAgentBridge.recallHistory(sessionId, args) }
    }
    if (toolName === REMAIN_SILENT_TOOL_NAME) {
      return { ok: true, silent: true }
    }
    if (deps.sessionAgentBridge && (toolName === DELEGATE_TO_SESSION_AGENT_TOOL_NAME || toolName === CANCEL_SESSION_TASK_TOOL_NAME)) {
      if (!commands) return { ok: false, error: 'No active chat session is bound to this voice call.' }
      return commands.route(toolName, args, context)
    }
    return await baseExecuteTool(toolName, args, context)
  })
  const persistTurn: PersistLiveVoiceTurnFn = isDictation || deps.watch
    ? async () => false
    : delegations.withResults(id, deps.persistTurn ?? defaultPersistLiveVoiceTurn)
  // A local mic signal can arrive well before the first caption. Only
  // preconnect an already configured transport. Never initiate a turn here.
  const createWarmupLatch = (run: (sid: string) => Promise<void> | undefined) => {
    let latched = false
    return () => {
      if (latched || !hasSessionAgent || !sessionId || signal.aborted
        || !sessions.has(id) || !perception.microphoneSource(id)) return
      const task = run(sessionId)
      if (!task) return
      latched = true
      void task.catch(() => { latched = false })
    }
  }
  const prepareTransport = createWarmupLatch(sid => deps.sessionAgentBridge?.prepareTransport?.(sid, routeHint, signal))
  if (hasSessionAgent && deps.sessionAgentBridge?.prepareTransport) perception.warmOnMicrophone(id, prepareTransport)
  const prewarmSession = createWarmupLatch(sid => deps.sessionAgentBridge?.prewarmSession?.(sid, routeHint, { screenReplies }, signal))
  if (hasSessionAgent && deps.sessionAgentBridge?.prewarmSession) perception.warmOnSustainedSpeech(id, prewarmSession)
  const userSpeechBoundary = (callId: string) => {
    perception.speechBoundary(callId)
    modeDecided = false
    if (screenReplies) perception.showScreenReply(callId, '')
    delegations.speechBoundary()
    commands?.speechBoundary()
    guides?.interrupt()
    const active = sessions.get(callId)
    if (!active || !sessionId || !hasSessionAgent) return
    prepareTransport()
    try {
      deps.sessionAgentBridge?.receiveAttention?.(sessionId, (summary, images) => {
        active.pushSessionUpdate({ kind:'chat', status:'idle', summary, triggerVoiceResponse:false,
          images: images.map(data => ({mimeType:'image/jpeg',data})) })
      })
    } catch(error) { console.warn('[LiveVoice] Pending attention:',error) }
  }
  let lastStatus: string | undefined
  let callDraft = !isDictation && !deps.watch && sessionId ? readProvisionalSessionMetadata(sessionMeta) : null
  let lastPersisted: Extract<LiveVoiceEventDto, { type: 'turn_persisted' }> | undefined
  if (screenReplies) perception.showScreenReply(id, '')
  const emitEvent = (event: LiveVoiceEventDto) => {
    if (signal.aborted) return
    // A shared-window tap belongs to the host. Native and local voice
    // transports can prepare it even when they send different video formats.
    if (prepareWindow && event.type === 'transcript' && event.role === 'user'
      && event.callId === id && !sessions.get(id)?.usingRtc?.()) {
      void perception.windowPreparation.prepare(event.text)
    }
    if (event.type === 'audio_out') perception.voiceResponse(event.callId, false)
    if (screenReplies) {
      // Providers with audio-only output still send cumulative assistant transcripts.
      if (event.type === 'audio_out') return
      if (event.type === 'interrupted') perception.showScreenReply(event.callId, '')
      if (event.type === 'transcript' && event.role === 'assistant') perception.showScreenReply(event.callId, event.text)
    }
    if (event.type === 'interrupted') guides?.interrupt()
    // Main seals and persists turns in the same event loop. Adopt the original
    // empty draft here, before persistence can retire its token at hangup.
    if (callDraft && sessionId && hasLiveCallActivity(event)) {
      const token = callDraft.ownerToken
      callDraft = null
      if (event.type !== 'turn_persisted') {
        try {
          const session = getSessionById(sessionId)
          if (session && readSessionProvisionalMetadata(session)?.ownerToken === token) {
            const spoken = event.type === 'turn_sealed' && !event.unverifiedInput ? event.userText.trim() : ''
            const title = isDraftSessionTitle(session.title)
              ? deriveChatSessionTitle(spoken) ?? translate(normalizeLocale(config.localePreference) ?? 'zh-CN', 'prototype.voice.liveCallTitle')
              : session.title
            finalizeMainOwnedSessionDraft({ sessionId, provisionalOwnerToken: token, title,
              taskDescription: deriveChatSessionTaskDescription(spoken || title) })
          }
        } catch (error) {
          // The canonical voice write can still adopt the session. Never lose the turn or audio.
          console.warn('[LiveVoice] Unable to adopt the call draft:', error)
        }
      }
    }
    if (event.type === 'status') {
      if (event.status === lastStatus && !event.detail && event.endedAt === undefined
        && (event.status === 'listening' || event.status === 'speaking')) return
      lastStatus = event.status
    }
    if (sessionId && (event.type === 'turn_sealed' || event.type === 'turn_persisted')) {
      if (event.type === 'turn_sealed' && !event.delegated && event.userText.trim()) perception.finishCorrectionSpeech(event.callId)
      if (event.type === 'turn_sealed' && event.userText.trim()) {
        recordDiagnostic({ kind: 'voice_delegation', session: diagnosticKey(sessionId), call: diagnosticKey(event.callId),
          // The tool can still be pending or arrive after an acknowledgement.
          voiceStage: 'utterance', modelTurn: event.turnIndex, voiceDelegated: event.delegated })
      }
      // Neither a request to speak nor a finalized caption proves local audio playback.
      if (event.type === 'turn_sealed' && event.assistantText.trim()) {
        recordDiagnostic({ kind: 'voice_delegation', session: diagnosticKey(sessionId), call: diagnosticKey(event.callId),
          voiceStage: 'assistant_caption', modelTurn: event.turnIndex })
      }
      try { deps.sessionAgentBridge?.observeTranscript?.(sessionId, event) }
      catch (error) { console.warn('[LiveVoice] Transcript checkpoint:', error) }
    }
    // Retire every successful checkpoint locally. Only the last receipt crosses IPC.
    if (event.type === 'turn_persisted') {
      lastPersisted = event
      return
    }
    if (event.type === 'status' && event.endedAt !== undefined && lastPersisted) {
      deps.onEvent?.(lastPersisted)
      lastPersisted = undefined
    }
    deps.onEvent?.(event)
  }

  return {
    ok: true as const, workspacePath, hasSessionAgent, startupContext, continuationContext, openingMessage, toolDeclarations, guides,
    dictationLanguageHint, transcriptionLanguage, stt, normalizedVocabulary, conversationalTranscriptionPrompt,
    conversationInstructions, systemPrompt, openaiModel, googleVoice, openaiVoice, readCallHistory, rawFetch, connectWebSocket,
    delegations, setScreenReplies, confirmReplyMode, commands, executeTool, persistTurn, userSpeechBoundary, emitEvent,
    get screenReplies() { return screenReplies },
    setTextOnly(value: boolean) { textOnly = value },
  }
}
