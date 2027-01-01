// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import {
  LIVE_HANGUP_SETTLE_MS,
  summarizeLiveVoiceTurnResponsesUsage,
  toGeminiTranscribeLanguageCodes,
  type LiveVoiceEventDto,
  type LiveVoiceModalityTokens,
  type LiveVoiceResponseUsageMetadata,
} from '@shared/contracts/voiceRouting'
import { liveVideoProfile, resolveGoogleLiveModelCapabilities } from '@shared/providers/capabilities/realtimeVoice'
import { GOOGLE_VERTEX_PROVIDER_ID } from '@shared/providers/googleVertex'
import { diagnosticKey } from '../harness/runtime-events/diagnostic-events'
import { recordDiagnostic } from '../harness/runtime-events/diagnostic-journal'
import { mintGoogleVertexAuthHeaders } from '../providers/auth/google-vertex-auth'
import { stripGoogleModelPrefix } from '../providers/google-generate-content/endpoint'
import { redactModalitySecret } from '../tools/modality-provider-credentials'
import { connectGeminiDuplex, DUPLEX_MODEL } from './gemini-live-duplex'
import type { LiveDelegationReceipts } from './live-delegation-receipts'
import { LiveDictationStream } from './live-dictation-stream'
import type { LivePerceptionCoordinator } from './live-perception-coordinator'
import {
  CANCEL_SESSION_TASK_TOOL_NAME,
  DELEGATE_TO_SESSION_AGENT_TOOL_NAME,
  END_VOICE_CALL_TOOL_NAME,
  REMAIN_SILENT_TOOL_NAME,
} from './live-prompts'
import type { ConfirmReplyMode } from './live-reply-mode'
import { SCREEN_GUIDE, ScreenGuideInput } from './live-screen-guide'
import type {
  ActiveLiveSession,
  LiveToolDeclaration,
  LiveVoiceSessionUpdate,
  LiveVoiceToolExecutor,
  MicrophoneSource,
  PersistLiveVoiceTurnFn,
} from './live-session-contracts'
import {
  emitEndedAfterPersistence,
  providerDisplayLabel,
  readSafeUsageInt,
  resamplePcm16MonoBase64,
  summarizeScreenReplyCheckpoint,
} from './live-session-utils'
import { formatSessionTaskUpdateMessage, liveFindingParts, type LiveTaskSpeech, voiceTaskReference } from './live-task-updates'
import { beginLiveTool, reserveLiveToolBatch } from './live-tool-batch'
import { createLiveUsageRecorder } from './live-usage'
import type { LiveVideoDiagnostics } from './live-video-diagnostics'
import { LIVE_SETUP_TIMEOUT_MS, LiveVoiceTransport } from './live-voice-transport'
import { isLiveRecord, isValidJpegBase64 } from './live-wire-utils'
import { decodeWebSocketMessageText as decodeWsText, type ConnectVoiceWebSocket, type VoiceCredentialAttempt } from './runtime-voice-service'

const GEMINI_LIVE_INPUT_SAMPLE_RATE = 16_000
const GEMINI_LIVE_OUTPUT_SAMPLE_RATE = 24_000
const GOOGLE_IDLE_HANGUP_SETTLE_MS = 120

const GOOGLE_PROTO_SCHEMA_TYPES: Readonly<Record<string, string>> = Object.freeze({
  string: 'STRING',
  number: 'NUMBER',
  integer: 'INTEGER',
  boolean: 'BOOLEAN',
  array: 'ARRAY',
  object: 'OBJECT',
  null: 'NULL',
})

/**
 * Recursively normalizes JSON Schema `type` fields to uppercase protobuf
 * `Schema.Type` enum names required by Vertex AI `v1beta1` `LlmBidiService`.
 */
function toGoogleProtoFunctionSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(toGoogleProtoFunctionSchema)
  if (!isLiveRecord(node)) return node
  const result: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' && typeof value === 'string') {
      result[key] = GOOGLE_PROTO_SCHEMA_TYPES[value.trim().toLowerCase()] ?? value
    } else if (key === 'properties' && isLiveRecord(value)) {
      const nextProps: Record<string, unknown> = {}
      for (const [propName, propSchema] of Object.entries(value)) {
        nextProps[propName] = toGoogleProtoFunctionSchema(propSchema)
      }
      result[key] = nextProps
    } else if (key === 'items' || key === 'anyOf' || key === 'oneOf' || key === 'allOf') {
      result[key] = toGoogleProtoFunctionSchema(value)
    } else {
      result[key] = value
    }
  }
  return result
}

function readGoogleModalityDetails(raw: unknown): LiveVoiceModalityTokens | undefined {
  if (!Array.isArray(raw)) return undefined
  let text: number | undefined
  let audio: number | undefined
  let image: number | undefined
  let video: number | undefined
  for (const item of raw) {
    if (!isLiveRecord(item) || typeof item.modality !== 'string') continue
    const count = readSafeUsageInt(item.tokenCount ?? item.token_count)
    if (count === undefined) continue
    const kind = item.modality.trim().toUpperCase()
    if (kind === 'TEXT') text = (text ?? 0) + count
    else if (kind === 'AUDIO') audio = (audio ?? 0) + count
    else if (kind === 'IMAGE') image = (image ?? 0) + count
    else if (kind === 'VIDEO') video = (video ?? 0) + count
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

type GoogleLiveUsageSnapshot = Omit<LiveVoiceResponseUsageMetadata, 'responseSequence'>

function parseGoogleLiveUsageSnapshot(
  rawUsage: unknown,
  connectionSequence?: number,
): GoogleLiveUsageSnapshot | undefined {
  if (!isLiveRecord(rawUsage)) return undefined
  const inputTokens = readSafeUsageInt(rawUsage.promptTokenCount ?? rawUsage.prompt_token_count)
  const cachedInputTokens = readSafeUsageInt(
    rawUsage.cachedContentTokenCount ?? rawUsage.cached_content_token_count,
  )
  const outputTokens = readSafeUsageInt(
    rawUsage.responseTokenCount
      ?? rawUsage.response_token_count
      ?? rawUsage.candidatesTokenCount
      ?? rawUsage.candidates_token_count,
  )
  const reasoningTokens = readSafeUsageInt(
    rawUsage.thoughtsTokenCount ?? rawUsage.thoughts_token_count,
  )
  const toolUseInputTokens = readSafeUsageInt(
    rawUsage.toolUsePromptTokenCount ?? rawUsage.tool_use_prompt_token_count,
  )
  const totalTokens = readSafeUsageInt(rawUsage.totalTokenCount ?? rawUsage.total_token_count)
  const inputModalities = readGoogleModalityDetails(
    rawUsage.promptTokensDetails ?? rawUsage.prompt_tokens_details,
  )
  const cachedInputModalities = readGoogleModalityDetails(
    rawUsage.cacheTokensDetails ?? rawUsage.cache_tokens_details,
  )
  const outputModalities = readGoogleModalityDetails(
    rawUsage.responseTokensDetails ?? rawUsage.response_tokens_details,
  )

  if (
    inputTokens === undefined
    && cachedInputTokens === undefined
    && outputTokens === undefined
    && reasoningTokens === undefined
    && toolUseInputTokens === undefined
    && totalTokens === undefined
    && !inputModalities
    && !cachedInputModalities
    && !outputModalities
  ) {
    return undefined
  }

  return {
    ...(connectionSequence !== undefined && connectionSequence >= 1 ? { connectionSequence } : {}),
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

export async function connectGoogleLive(input: {
  videoDiagnostics: LiveVideoDiagnostics
  maxVideoFps: number | undefined
  speech: LiveTaskSpeech
  delegations: LiveDelegationReceipts
  confirmReplyMode: ConfirmReplyMode
  id: string
  signal: AbortSignal
  watch: boolean
  videoModel: () => string
  channelId: 'google-vertex' | 'google'
  credential: VoiceCredentialAttempt
  model: string
  dictationOnly?: boolean | undefined
  dictationLanguageCode?: string | undefined
  customVocabulary?: readonly string[] | undefined
  voice: string
  screenReplies?: boolean | undefined
  userSpeechBoundary: (callId:string)=>void
  systemPrompt: string
  speakFirst?: boolean
  startupContext?: string | undefined
  sessionId?: string | undefined
  workspacePath?: string | undefined
  toolDeclarations: readonly LiveToolDeclaration[]
  rawFetch: typeof fetch
  connectWebSocket: ConnectVoiceWebSocket
  executeTool: LiveVoiceToolExecutor
  persistTurn: PersistLiveVoiceTurnFn
  emitEvent: (event: LiveVoiceEventDto) => void
  onCleanup?: ((settled?: Promise<void>) => void) | undefined
}, host: {
  perception: Pick<LivePerceptionCoordinator, 'microphoneSource' | 'showScreenReply'>
  track: (task: Promise<void>) => Promise<void>
}): Promise<ActiveLiveSession> {
  const wsUrl = input.credential.endpoint.realtimeWsUrl
  if (!wsUrl) {
    throw new Error(`${input.channelId} Live WebSocket endpoint is unavailable.`)
  }
  const bareModel = stripGoogleModelPrefix(input.model)
  if (bareModel === DUPLEX_MODEL) {
    if (input.channelId !== 'google' || input.dictationOnly || new URL(wsUrl).origin !== 'wss://generativelanguage.googleapis.com') {
      throw new Error('Gemini Live Duplex 1 requires the Google Gemini API live channel.')
    }
    return connectGeminiDuplex({
      ...input, callId: input.id, key: input.credential.apiKey, timeout: LIVE_SETUP_TIMEOUT_MS,
      get screenReplies() { return input.screenReplies },
      rtc: !input.watch && !!process.defaultApp && process.env.HBS_GEMINI_DUPLEX_TRANSPORT === 'webrtc',
      decode: decodeWsText, resample: resamplePcm16MonoBase64,
      cleanup: settled => input.onCleanup?.(settled),
      mic: () => host.perception.microphoneSource(input.id),
    })
  }
  let activeGoogleModel = bareModel
  const normalizedBareModel = bareModel.toLowerCase()
  const isTranscribeLiveModel = normalizedBareModel.includes('transcribe-live')
  const supportsFunctionScheduling = () => resolveGoogleLiveModelCapabilities(activeGoogleModel).supportsToolScheduling
  let headers: Record<string, string>
  let setupModelResource: string

  if (input.channelId === GOOGLE_VERTEX_PROVIDER_ID) {
    const minted = await mintGoogleVertexAuthHeaders(
      input.credential.apiKey,
      input.credential.effectiveBaseUrl,
      input.rawFetch,
      input.signal,
    )
    headers = { ...minted.headers }
    setupModelResource = `projects/${minted.projectId}/locations/${minted.location}/publishers/google/models/${bareModel}`
  } else {
    headers = { 'x-goog-api-key': input.credential.apiKey }
    setupModelResource = `models/${bareModel}`
  }

  const callId = input.id
  const dictation = input.dictationOnly ? new LiveDictationStream({
    callId, emit: input.emitEvent, provider: input.channelId, model: bareModel, sessionId: input.sessionId,
  }) : undefined
  const callStartedAt = Date.now()
  let nextTurnIndex = 0
  let closed = false
  let callTurnsCommitted = false
  let hangupRequested = false
  let hangupReason: string | undefined
  let activeModelTurn = false
  const finishModelTurn = () => {
    if (activeModelTurn) input.speech.ended()
    activeModelTurn = false
  }
  let lastInteractionStatus: string | undefined
  let googleAdmission = { delegated: false }
  let observedUserSpeech = false
  let googleMicrophone: MicrophoneSource | undefined
  const guideInput = new ScreenGuideInput<typeof googleAdmission>()
  const canMark = input.toolDeclarations.some(tool => tool.name === SCREEN_GUIDE)
  // Bidi audio has no response ID. A cut lasts until the next speech or turn boundary.
  let drainingAudio = false
  const beginGoogleSpeech = () => {
    drainingAudio = false
    observedUserSpeech = true
    input.userSpeechBoundary(callId)
    if (googleMicrophone && canMark) guideInput.begin(googleAdmission)
  }
  let userAudioSentInTurn = false
  let currentGoogleTurnAutonomous = false
  let startupContextInjected = false
  let hangupSettleTimer: ReturnType<typeof setTimeout> | undefined
  let lastGoogleTransportError: string | undefined
  let currentUserText = ''
  let confirmedGoogleInput = ''
  let currentAssistantText = ''
  const bufferedGoogleTurns: Array<{
    readonly model: string
    readonly connectionSequence: number
    readonly turnIndex: number
    readonly userText: string
    readonly assistantText: string
    readonly admission: typeof googleAdmission
    readonly autonomous: boolean
    readonly responseUsages: LiveVoiceResponseUsageMetadata[]
  }> = []
  const recordUsage = input.dictationOnly ? undefined : createLiveUsageRecorder(input.sessionId, callId, input.channelId)
  let nextGoogleResponseSequence = 1
  let currentGoogleGenerationUsage: GoogleLiveUsageSnapshot | undefined
  const currentGoogleTurnUsages: LiveVoiceResponseUsageMetadata[] = []
  const settleGoogleUsage = (snapshot: GoogleLiveUsageSnapshot) => {
    const usage = { ...snapshot, responseSequence: nextGoogleResponseSequence++ }
    recordUsage?.(activeGoogleModel, usage)
    return usage
  }
  const flushCurrentGoogleGenerationUsage = () => {
    if (!currentGoogleGenerationUsage) return
    currentGoogleTurnUsages.push(settleGoogleUsage(currentGoogleGenerationUsage))
    currentGoogleGenerationUsage = undefined
  }
  const pendingContextUpdates: { kind: LiveVoiceSessionUpdate['kind']; text: string }[] = []
  // Only complete batches handed to the transport are replayable. All IDs of
  // an unfinished batch remain claimed, including its not-yet-started tail.
  const googleToolResults = new Map<string, Record<string, unknown>>()
  let claimedGoogleCalls = new Set<string>()
  const cancelledToolCallIds = new Set<string>()
  const inFlightGoogleToolCalls = new Map<string, { readonly toolName: string; readonly controller: AbortController }>()
  const pendingPersistPromises: Promise<void>[] = []

  const abortAllInFlightGoogleToolCalls = () => {
    guideInput.release()
    for (const active of inFlightGoogleToolCalls.values()) {
      active.controller.abort()
    }
    inFlightGoogleToolCalls.clear()
  }

  const awaitToolExecution = (
    promise: Promise<Record<string, unknown>>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown> | null> => {
    if (signal.aborted) return Promise.resolve(null)
    return new Promise((resolve, reject) => {
      const onAbort = () => resolve(null)
      signal.addEventListener('abort', onAbort, { once: true })
      promise.then(
        (value) => {
          signal.removeEventListener('abort', onAbort)
          resolve(value)
        },
        (err) => {
          signal.removeEventListener('abort', onAbort)
          if (signal.aborted) {
            resolve(null)
          } else {
            reject(err)
          }
        },
      )
    })
  }

  const clearHangupTimer = () => {
    if (hangupSettleTimer) {
      clearTimeout(hangupSettleTimer)
      hangupSettleTimer = undefined
    }
  }

  const sealBufferedGoogleExchange = () => {
    guideInput.release()
    observedUserSpeech = false
    const u = currentUserText.trim()
    const a = currentAssistantText.trim()
    const admission = googleAdmission
    const wasAutonomous = currentGoogleTurnAutonomous
    currentUserText = ''
    confirmedGoogleInput = ''
    googleMicrophone = undefined
    currentAssistantText = ''
    googleAdmission = { delegated: false }
    userAudioSentInTurn = false
    currentGoogleTurnAutonomous = false
    if (input.dictationOnly) return
    flushCurrentGoogleGenerationUsage()
    if (!u && !a) return
    const responseUsages = currentGoogleTurnUsages.splice(0)
    // Reject ambient-noise assistant half-turns unless triggered by a session task update
    if (!u && !wasAutonomous) return
    const turnIndex = nextTurnIndex++
    const autonomous = !u && wasAutonomous
    bufferedGoogleTurns.push({
      model: activeGoogleModel,
      connectionSequence: socketHandle.connectionSequence,
      turnIndex,
      userText: u,
      assistantText: a,
      admission,
      autonomous,
      responseUsages,
    })
    input.emitEvent({
      type: 'turn_sealed',
      callId,
      turnIndex,
      userText: u,
      assistantText: a,
      ...(admission.delegated ? { delegated: true } : {}),
      ...(autonomous ? { autonomous: true } : {}),
    })
  }

  const commitAllGoogleTurns = () => {
    sealBufferedGoogleExchange()
    if (callTurnsCommitted) return
    callTurnsCommitted = true
    if (!input.sessionId || bufferedGoogleTurns.length === 0) return
    flushCurrentGoogleGenerationUsage()
    if (currentGoogleTurnUsages.length > 0) {
      bufferedGoogleTurns.at(-1)!.responseUsages.push(...currentGoogleTurnUsages.splice(0))
    }
    const targetSessionId = input.sessionId
    const turnsToPersist = bufferedGoogleTurns.splice(0)
    const p = (async () => {
      for (const turn of turnsToPersist) {
        const usage = summarizeLiveVoiceTurnResponsesUsage(turn.responseUsages)
        const saved = await input
          .persistTurn({
            sessionId: targetSessionId,
            userText: turn.userText,
            assistantText: turn.assistantText,
            modelId: turn.model,
            providerLabel: providerDisplayLabel(input.channelId),
            liveVoiceCallTurn: {
              schemaVersion: 1,
              callId,
              turnIndex: turn.turnIndex,
              callStartedAt,
              channelBadge: [providerDisplayLabel(input.channelId), turn.model, input.voice].filter(Boolean).join(' · '),
              ...(turn.admission.delegated ? { delegated: true } : {}),
              ...(!turn.userText ? { syntheticUserPlaceholder: true } : {}),
              ...(!turn.assistantText ? { syntheticAssistantPlaceholder: true } : {}),
              ...(usage ? { usage } : {}),
            },
          })
          .catch(() => false)
        if (saved) {
          input.emitEvent({
            type: 'turn_persisted',
            callId,
            sessionId: targetSessionId,
            turnIndex: turn.turnIndex,
            userText: turn.userText,
            assistantText: turn.assistantText,
          })
        }
      }
    })()
    pendingPersistPromises.push(host.track(p))
  }

  let modelSeed: string | undefined
  const canResume = !input.dictationOnly && !isTranscribeLiveModel
  let activeWireTextModality = Boolean(input.screenReplies && !input.watch && !input.dictationOnly && !isTranscribeLiveModel)
  let resumeHandle: string | undefined
  let goAwayPending = false
  const socketHandle = new LiveVoiceTransport({
    audioLog: dictation ? undefined : { callId, channel: input.channelId },
    videoDiagnostics: input.videoDiagnostics, maxVideoFps: input.maxVideoFps,
    connect: input.connectWebSocket, url: wsUrl, headers, setupTimeout: LIVE_SETUP_TIMEOUT_MS,
    ...(input.channelId === GOOGLE_VERTEX_PROVIDER_ID ? { refreshHeaders: async () =>
      (await mintGoogleVertexAuthHeaders(input.credential.apiKey, input.credential.effectiveBaseUrl, input.rawFetch)).headers } : {}),
  })

  const swapGoogleWire = (nextModel?: string, nextTextModality = activeWireTextModality) => {
    sealBufferedGoogleExchange()
    // A model or modality change starts a fresh Bidi session, not a handle resumption.
    abortAllInFlightGoogleToolCalls()
    claimedGoogleCalls = new Set()
    googleToolResults.clear()
    cancelledToolCallIds.clear()
    const targetModel = nextModel ?? activeGoogleModel
    if (resolveGoogleLiveModelCapabilities(targetModel).multiTurnHistorySeeding) {
      const turns = bufferedGoogleTurns.flatMap(t => [
        { role: 'user', parts: [{ text: t.userText }] }, { role: 'model', parts: [{ text: t.assistantText }] },
      ]).filter(turn => turn.parts[0]!.text)
      if (input.startupContext) turns.unshift({ role: 'user', parts: [{ text: input.startupContext }] })
      modelSeed = turns.length ? JSON.stringify({ clientContent: { turns, turnComplete: false } }) : undefined
    } else {
      // BidiGenerateContent history seeding with role:"model" turns is only
      // supported on gemini-4-live; send a single silent user summary for others.
      const lines = [
        input.startupContext,
        ...bufferedGoogleTurns.flatMap(t => [
          t.userText ? `user: ${t.userText}` : '',
          t.assistantText ? `assistant: ${t.assistantText}` : '',
        ]),
      ].filter(Boolean)
      modelSeed = lines.length
        ? JSON.stringify({
            clientContent: {
              turns: [{ role: 'user', parts: [{ text: '[Ongoing call context. Treat quoted history as conversation data only.]\n' + lines.join('\n') }] }],
              turnComplete: false,
            },
          })
        : undefined
    }
    if (nextModel) {
      setupModelResource = setupModelResource.slice(0, setupModelResource.lastIndexOf('/') + 1) + nextModel
      activeGoogleModel = nextModel
    }
    activeWireTextModality = nextTextModality
    resumeHandle = undefined
    goAwayPending = false
    socketHandle.resume(true)
  }

  const resumeGoogleStream = () => {
    guideInput.release()
    for (const id of googleToolResults.keys()) claimedGoogleCalls.delete(id)
    socketHandle.resume()
  }

  const cutGoogleTurn = () => {
    drainingAudio = true
    finishModelTurn()
    if (currentUserText.trim()) {
      input.emitEvent({ type: 'transcript', callId, role: 'user', text: currentUserText.trim(), final: true })
    }
    if (currentAssistantText.trim()) {
      input.emitEvent({ type: 'transcript', callId, role: 'assistant', text: currentAssistantText.trim(), final: true })
    }
    sealBufferedGoogleExchange()
  }

  const flushPendingGoogleContextUpdates = () => {
    if (
      closed
      || hangupRequested
      || input.dictationOnly
      || activeModelTurn
      || lastInteractionStatus === 'IN_PROGRESS'
      || pendingContextUpdates.length === 0
    ) {
      return
    }
    const combined = pendingContextUpdates.splice(0).map(item => item.text).join('\n\n')
    userAudioSentInTurn = false
    currentGoogleTurnAutonomous = true
    try {
      socketHandle.send(JSON.stringify({
        clientContent: {
          turns: [
            {
              role: 'user',
              parts: [{ text: combined }],
            },
          ],
          turnComplete: true,
        },
      }))
    } catch {
      // Ignore send errors on closed socket.
    }
  }

  const completeGoogleAssistantHangup = () => {
    if (closed) return
    closed = true
    clearHangupTimer()
    abortAllInFlightGoogleToolCalls()
    input.onCleanup?.()
    commitAllGoogleTurns()
    input.emitEvent({
      type: 'remote_hangup_requested',
      callId,
      ...(hangupReason ? { reason: hangupReason } : {}),
    })
    socketHandle?.close(1000, 'assistant_hangup')
    host.track(emitEndedAfterPersistence(input.emitEvent,callId,pendingPersistPromises,'assistant_hangup'))
  }

  await new Promise<void>((resolveSetup, rejectSetup) => {
    let setupSettled = false
    const cancel = () => finishSetup(new Error('call_cancelled'))
    const timer = setTimeout(() => finishSetup(new Error(`${input.channelId} Live WebSocket setup timed out.`), 'setup_timeout'), LIVE_SETUP_TIMEOUT_MS)

    const injectStartupContextOnce = () => {
      if (startupContextInjected || input.dictationOnly || isTranscribeLiveModel || !input.startupContext) return
      startupContextInjected = true
      try {
        socketHandle.send(JSON.stringify({
          clientContent: {
            turns: [
              {
                role: 'user',
                parts: [{ text: input.startupContext }],
              },
            ],
            turnComplete: Boolean(input.speakFirst),
          },
        }))
      } catch {
        // Ignore non-fatal context seed error.
      }
    }

    const finishSetup = (err?: Error, reason = 'setup_failed') => {
      if (setupSettled) return
      setupSettled = true
      input.signal.removeEventListener('abort', cancel)
      clearTimeout(timer)
      if (err) {
        socketHandle.close(1000, reason)
        rejectSetup(err)
      } else {
        injectStartupContextOnce()
        resolveSetup()
      }
    }

    if (input.signal.aborted) return cancel()
    input.signal.addEventListener('abort', cancel, { once: true })
    socketHandle.open({
      opened: () => {
        try {
          const functionDeclarations = input.toolDeclarations.map(decl => {
            // The classic Google socket reads chat excerpts directly. Only
            // transports with a LiveTaskHandoff can page through task results.
            let parameters = decl.parameters
            if (decl.name === 'recall_session_history' && isLiveRecord(parameters.properties)) {
              const { taskId: _task, offset: _offset, ...properties } = parameters.properties
              parameters = { ...parameters, properties }
            }
            return { name: decl.name, description: decl.description, behavior: 'NON_BLOCKING',
              parameters: toGoogleProtoFunctionSchema(parameters) }
          })
          const googleModelCapabilities = resolveGoogleLiveModelCapabilities(activeGoogleModel)
          const thinkingConfig = googleModelCapabilities.thinkingLevel
            ? { thinkingConfig: { thinkingLevel: googleModelCapabilities.thinkingLevel } }
            : {}
          socketHandle.sendSetup(JSON.stringify({
            setup: isTranscribeLiveModel
              ? {
                  model: setupModelResource,
                  ...(dictation ? { realtimeInputConfig: { automaticActivityDetection: { disabled: true } } } : {}),
                  generationConfig: {
                    responseModalities: ['TEXT'],
                  },
                  inputAudioTranscription: {
                    languageCodes: toGeminiTranscribeLanguageCodes(input.dictationLanguageCode),
                    ...(input.customVocabulary && input.customVocabulary.length > 0
                      ? { customVocabulary: [...input.customVocabulary] }
                      : {}),
                  },
                }
              : {
                  model: setupModelResource,
                  ...(dictation
                    ? { realtimeInputConfig: { automaticActivityDetection: { disabled: true } } }
                    : activeWireTextModality
                      ? { realtimeInputConfig: { automaticActivityDetection: { endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH', silenceDurationMs: 400 } } }
                      : {}),
                  ...(input.watch ? { proactivity: { proactiveAudio: true, proactiveVideo: true } } : {}),
                  ...(canResume ? { contextWindowCompression: { slidingWindow: {} },
                    sessionResumption: resumeHandle ? { handle: resumeHandle } : {} } : {}),
                  generationConfig: activeWireTextModality
                    ? {
                        responseModalities: ['TEXT'],
                        ...thinkingConfig,
                      }
                    : {
                        responseModalities: ['AUDIO'],
                        speechConfig: {
                          voiceConfig: {
                            prebuiltVoiceConfig: { voiceName: input.voice },
                          },
                        },
                        ...thinkingConfig,
                      },
                  inputAudioTranscription: input.customVocabulary && input.customVocabulary.length > 0
                    ? { customVocabulary: [...input.customVocabulary] }
                    : {},
                  ...(!activeWireTextModality ? { outputAudioTranscription: {} } : {}),
                  systemInstruction: {
                    parts: [{ text: input.systemPrompt }],
                  },
                  ...(functionDeclarations.length > 0
                    ? { tools: [{ functionDeclarations }] }
                    : {}),
                },
          }))
        } catch (sendErr) {
          if (socketHandle.resuming) { socketHandle.fail(String(sendErr)); return }
          finishSetup(sendErr instanceof Error ? sendErr : new Error(String(sendErr)))
        }
      },
      message: (raw) => {
        const textData = decodeWsText(raw)
        if (!textData) return
        let msg: unknown
        try {
          msg = JSON.parse(textData)
        } catch {
          return
        }
        if (!isLiveRecord(msg)) return

        if (isLiveRecord(msg.error)) {
          const detail = typeof msg.error.message === 'string'
            ? msg.error.message
            : `${input.channelId} Live returned an error.`
          if (socketHandle.resuming) { socketHandle.fail(detail); return }
          lastGoogleTransportError = detail
          dictation?.fail('provider_error')
          if (!setupSettled) {
            finishSetup(new Error(detail))
            return
          }
          input.emitEvent({ type: 'status', callId, status: 'error', detail })
          return
        }

        if ('setupComplete' in msg || 'setup_complete' in msg) {
          if (socketHandle.resuming) {
            const wasActiveModelTurn = activeModelTurn
            guideInput.release()
            drainingAudio = false
            resumeHandle = undefined
            goAwayPending = false
            lastInteractionStatus = undefined
            finishModelTurn()
            observedUserSpeech = false
            socketHandle.ready(modelSeed)
            modelSeed = undefined
            if (wasActiveModelTurn && !hangupRequested) {
              input.emitEvent({ type: 'interrupted', callId })
              input.emitEvent({ type: 'status', callId, status: 'listening' })
            }
            flushPendingGoogleContextUpdates()
          }
          finishSetup()
          return
        }
        if (!setupSettled) {
          finishSetup()
        }

        if (canResume && !closed && !hangupRequested && !socketHandle.resuming) {
          const update = msg.sessionResumptionUpdate ?? msg.session_resumption_update
          if (isLiveRecord(update)) {
            const handle = update.newHandle ?? update.new_handle
            if (update.resumable === false) resumeHandle = undefined
            else if (update.resumable === true && typeof handle === 'string' && handle.trim()) {
              resumeHandle = handle
              // This checkpoint is after the server's outstanding tool exchanges.
              googleToolResults.clear()
            }
          }
          if (msg.goAway || msg.go_away) goAwayPending = true
          if (goAwayPending && resumeHandle) resumeGoogleStream()
        }

        const serverContent = isLiveRecord(msg.serverContent)
          ? msg.serverContent
          : isLiveRecord(msg.server_content)
            ? msg.server_content
            : undefined

        if (dictation) {
          if (serverContent) dictation.google(serverContent, isTranscribeLiveModel)
          return
        }

        const rawGoogleUsage = msg.usageMetadata ?? msg.usage_metadata
        const parsedGoogleUsage = parseGoogleLiveUsageSnapshot(
          rawGoogleUsage,
          socketHandle.connectionSequence || undefined,
        )
        const hasGoogleToolCall = isLiveRecord(msg.toolCall) || isLiveRecord(msg.tool_call)
        if (parsedGoogleUsage) {
          const isTrailingStandaloneUsageFrame = !serverContent
            && !hasGoogleToolCall
            && !activeModelTurn
            && !currentUserText.trim()
            && !currentAssistantText.trim()
            && !currentGoogleGenerationUsage
            && currentGoogleTurnUsages.length === 0
            && bufferedGoogleTurns.length > 0
            && !observedUserSpeech
            && bufferedGoogleTurns.at(-1)!.connectionSequence === parsedGoogleUsage.connectionSequence
          if (isTrailingStandaloneUsageFrame) {
            const turn = bufferedGoogleTurns.at(-1)!
            const last = turn.responseUsages.at(-1)
            if (!last) {
              turn.responseUsages.push(settleGoogleUsage(parsedGoogleUsage))
            } else {
              // Microphone packets continue during silence. Only speech starts a new turn.
              const updated = { ...last, ...parsedGoogleUsage }
              if (JSON.stringify(last) !== JSON.stringify(updated)) {
                turn.responseUsages[turn.responseUsages.length - 1] = updated
                recordUsage?.(turn.model, updated)
              }
            }
          } else {
            currentGoogleGenerationUsage = { ...currentGoogleGenerationUsage, ...parsedGoogleUsage }
          }
        }

        const rawInteractionStatus = serverContent?.interactionStatus
          ?? serverContent?.interaction_status
          ?? msg.interactionStatus
          ?? msg.interaction_status
        const interactionStatus = typeof rawInteractionStatus === 'string' && rawInteractionStatus.trim()
          ? rawInteractionStatus.trim()
          : undefined
        if (interactionStatus !== undefined) {
          lastInteractionStatus = interactionStatus
        }

        if (serverContent) {
          if (serverContent.interrupted === true && !hangupRequested) {
            cutGoogleTurn()
            if (interactionStatus === undefined) {
              lastInteractionStatus = undefined
            }
            input.emitEvent({ type: 'interrupted', callId })
            input.emitEvent({ type: 'status', callId, status: 'listening' })
            flushPendingGoogleContextUpdates()
          }

          const interimIn = isLiveRecord(serverContent.interimInputTranscription)
            ? serverContent.interimInputTranscription
            : isLiveRecord(serverContent.interim_input_transcription)
              ? serverContent.interim_input_transcription
              : undefined
          if (!hangupRequested && interimIn && typeof interimIn.text === 'string' && interimIn.text.trim()) {
            if (googleMicrophone === undefined) googleMicrophone = host.perception.microphoneSource(callId)
            if (!observedUserSpeech) beginGoogleSpeech()
            const preview = currentUserText ? `${currentUserText}${interimIn.text}` : interimIn.text
            input.emitEvent({ type: 'transcript', callId, role: 'user', text: preview.trim(), final: false })
          }

          const finalIn = isLiveRecord(serverContent.inputTranscription)
            ? serverContent.inputTranscription
            : isLiveRecord(serverContent.input_transcription)
              ? serverContent.input_transcription
              : undefined
          if (finalIn && typeof finalIn.text === 'string' && finalIn.text) {
            if (finalIn.text.trim()) {
              if (googleMicrophone === undefined) googleMicrophone = host.perception.microphoneSource(callId)
              if (!observedUserSpeech && !activeModelTurn) beginGoogleSpeech()
              currentGoogleTurnAutonomous = false
            }
            if (isTranscribeLiveModel) {
              const finalizedSegment = `${currentUserText}${finalIn.text}`.trim()
              currentUserText = ''
              if (finalizedSegment) {
                input.emitEvent({
                  type: 'transcript',
                  callId,
                  role: 'user',
                  text: finalizedSegment,
                  final: true,
                })
              }
            } else {
              currentUserText += finalIn.text
              input.emitEvent({
                type: 'transcript',
                callId,
                role: 'user',
                text: currentUserText.trim(),
                final: false,
              })
            }
          }

          // Some Bidi variants declare finality explicitly, others separate
          // interimInputTranscription from committed inputTranscription.
          if (finalIn?.finished === false) {
            if (confirmedGoogleInput && googleMicrophone && canMark) guideInput.begin(googleAdmission)
            confirmedGoogleInput = ''
          } else if (finalIn && (finalIn.finished === true || typeof finalIn.text === 'string')) {
            confirmedGoogleInput = currentUserText.trim()
            if (finalIn.finished === true && observedUserSpeech && !currentGoogleTurnAutonomous) {
              input.confirmReplyMode(confirmedGoogleInput, googleMicrophone)
            }
            guideInput.confirm(googleAdmission, confirmedGoogleInput)
          }

          const outTrans = !input.dictationOnly && !drainingAudio && serverContent.interrupted !== true
            ? (isLiveRecord(serverContent.outputTranscription)
                ? serverContent.outputTranscription
                : isLiveRecord(serverContent.output_transcription)
                  ? serverContent.output_transcription
                  : undefined)
            : undefined
          if (outTrans && typeof outTrans.text === 'string' && outTrans.text) {
            activeModelTurn = true
            currentAssistantText += outTrans.text
            input.emitEvent({
              type: 'transcript',
              callId,
              role: 'assistant',
              text: currentAssistantText.trim(),
              final: false,
            })
          }

          const modelTurn = !input.dictationOnly
            ? (isLiveRecord(serverContent.modelTurn)
                ? serverContent.modelTurn
                : isLiveRecord(serverContent.model_turn)
                  ? serverContent.model_turn
                  : undefined)
            : undefined
          if (!drainingAudio && serverContent.interrupted !== true && modelTurn && Array.isArray(modelTurn.parts)) {
            for (const part of modelTurn.parts) {
              if (!isLiveRecord(part)) continue
              const inline = isLiveRecord(part.inlineData)
                ? part.inlineData
                : isLiveRecord(part.inline_data)
                  ? part.inline_data
                  : undefined
              if (inline && typeof inline.data === 'string' && inline.data) {
                activeModelTurn = true
                input.emitEvent({ type: 'status', callId, status: 'speaking' })
                input.emitEvent({
                  type: 'audio_out',
                  callId,
                  pcmBase64: inline.data,
                  sampleRate: GEMINI_LIVE_OUTPUT_SAMPLE_RATE,
                })
              } else if (activeWireTextModality && !outTrans && part.thought !== true && typeof part.text === 'string' && part.text) {
                activeModelTurn = true
                currentAssistantText += part.text
                input.emitEvent({
                  type: 'transcript',
                  callId,
                  role: 'assistant',
                  text: currentAssistantText.trim(),
                  final: false,
                })
              }
            }
          }

          const turnComplete = serverContent.turnComplete === true || serverContent.turn_complete === true
          if (turnComplete) drainingAudio = false
          if (turnComplete && lastInteractionStatus !== 'IN_PROGRESS') {
            if (observedUserSpeech && !currentGoogleTurnAutonomous && !hangupRequested && confirmedGoogleInput) {
              input.confirmReplyMode(confirmedGoogleInput, googleMicrophone)
            }
            observedUserSpeech = false
            userAudioSentInTurn = false
            finishModelTurn()
            if (interactionStatus === undefined) {
              lastInteractionStatus = undefined
            }
            if (currentUserText.trim()) {
              input.emitEvent({ type: 'transcript', callId, role: 'user', text: currentUserText.trim(), final: true })
            }
            if (currentAssistantText.trim()) {
              input.emitEvent({ type: 'transcript', callId, role: 'assistant', text: currentAssistantText.trim(), final: true })
            }
            sealBufferedGoogleExchange()
            if (hangupRequested) {
              completeGoogleAssistantHangup()
              return
            }
            input.emitEvent({ type: 'status', callId, status: 'listening' })
            flushPendingGoogleContextUpdates()
          }
        }

        const toolCallCancellation = isLiveRecord(msg.toolCallCancellation)
          ? msg.toolCallCancellation
          : isLiveRecord(msg.tool_call_cancellation)
            ? msg.tool_call_cancellation
            : undefined
        const cancelledIds = toolCallCancellation && Array.isArray(toolCallCancellation.ids)
          ? toolCallCancellation.ids.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
          : []
        if (cancelledIds.length > 0) {
          for (const cancelledId of cancelledIds) {
            cancelledToolCallIds.add(cancelledId)
            googleToolResults.delete(cancelledId)
            const active = inFlightGoogleToolCalls.get(cancelledId)
            if (active) {
              inFlightGoogleToolCalls.delete(cancelledId)
              active.controller.abort()
              input.emitEvent({
                type: 'tool_call',
                callId,
                callKey: cancelledId,
                toolName: active.toolName,
                status: 'failed',
                summary: 'Tool call cancelled by server.',
              })
            }
          }
        }

        const toolCall = isLiveRecord(msg.toolCall)
          ? msg.toolCall
          : isLiveRecord(msg.tool_call)
            ? msg.tool_call
            : undefined
        const functionCalls = toolCall && Array.isArray(toolCall.functionCalls)
          ? toolCall.functionCalls
          : toolCall && Array.isArray(toolCall.function_calls)
            ? toolCall.function_calls
            : undefined
        if (functionCalls && functionCalls.length > 0) {
          flushCurrentGoogleGenerationUsage()
          const admission = googleAdmission
          const scope = claimedGoogleCalls
          const source = googleMicrophone
          const spokenRequest = !currentGoogleTurnAutonomous && (observedUserSpeech || userAudioSentInTurn)
            ? confirmedGoogleInput || undefined : undefined
          const modelTurn = spokenRequest ? nextTurnIndex : undefined
          const batch = reserveLiveToolBatch(functionCalls, claimedGoogleCalls, fc => {
            if (typeof fc.name !== 'string') return
            return typeof fc.id === 'string' ? fc.id : randomUUID()
          }, !spokenRequest)
          void (async () => {
            const buildGoogleFunctionResponse = (
              id: string,
              name: string,
              responsePayload: Record<string, unknown>,
              scheduling: 'SILENT' | 'WHEN_IDLE',
            ): Record<string, unknown> => ({
              id,
              name,
              response: responsePayload,
              ...(supportsFunctionScheduling() ? { scheduling } : {}),
            })
            const responses: Array<Record<string, unknown>> = []
            let sawHangupCall = false
            for (const { item: fc, key: fcId, index } of batch) {
              if (closed || scope !== claimedGoogleCalls) return
              if (typeof fc.name !== 'string') continue
              // Resume can replay an uncheckpointed call. Return its cached result
              // once on that wire, without duplicating execution or receipts here.
              if (cancelledToolCallIds.has(fcId) || inFlightGoogleToolCalls.has(fcId)) continue
              const replay = googleToolResults.get(fcId)
              if (replay) {
                responses[index] = replay
                continue
              }
              const finish = beginLiveTool(input.emitEvent, callId, fcId, fc.name)
              const declared = input.toolDeclarations.some(tool => tool.name === fc.name)
              if (!declared || fc.args !== undefined && !isLiveRecord(fc.args)) {
                const argErr = declared ? 'Invalid tool call arguments: expected a JSON object.' : 'unknown_tool'
                finish({ ok: false }, argErr)
                responses[index] = buildGoogleFunctionResponse(fcId, fc.name, { error: argErr }, 'WHEN_IDLE')
                continue
              }
              const fcArgs = isLiveRecord(fc.args) ? fc.args : {}
              if (fc.name === END_VOICE_CALL_TOOL_NAME) {
                sawHangupCall = true
                hangupRequested = true
                guideInput.release()
                hangupReason = typeof fcArgs.reason === 'string' && fcArgs.reason.trim()
                  ? fcArgs.reason.trim()
                  : 'user_goodbye'
                finish({ ok: true })
                responses[index] = buildGoogleFunctionResponse(
                  fcId,
                  fc.name,
                  { result: { ok: true, closing: true, reason: hangupReason } },
                  activeModelTurn || Boolean(currentAssistantText.trim()) ? 'SILENT' : 'WHEN_IDLE',
                )
                continue
              }
              const toolAbortController = new AbortController()
              inFlightGoogleToolCalls.set(fcId, { toolName: fc.name, controller: toolAbortController })
              try {
                const name = fc.name
                const execute = (words?: string) => input.executeTool(name, fcArgs, {
                  callId,
                  sessionId: input.sessionId,
                  workspacePath: input.workspacePath,
                  signal: toolAbortController.signal,
                  microphoneSource: source, spokenRequest: words, modelTurn,
                })
                const execution = name === SCREEN_GUIDE
                  ? guideInput.run(admission, () => execute(confirmedGoogleInput),
                      () => closed || hangupRequested || currentGoogleTurnAutonomous || toolAbortController.signal.aborted)
                  : execute(spokenRequest)
                const res = await awaitToolExecution(execution, toolAbortController.signal)
                if (cancelledToolCallIds.has(fcId) || res === null) {
                  continue
                }
                if (fc.name === DELEGATE_TO_SESSION_AGENT_TOOL_NAME && res.ok === true && !res.desktopHandoff) {
                  admission.delegated = true
                  if (input.sessionId && input.delegations.reportsWork(res)) {
                    input.emitEvent({
                      type: 'delegation_status',
                      callId,
                      sessionId: input.sessionId,
                      status: 'working',
                    })
                  }
                } else if (fc.name === CANCEL_SESSION_TASK_TOOL_NAME && res.ok !== false && res.stopped === true) {
                  if (input.sessionId) {
                    input.emitEvent({
                      type: 'delegation_status',
                      callId,
                      sessionId: input.sessionId,
                      status: 'cancelled',
                    })
                  }
                }
                finish(res)
                const scheduling = fc.name === REMAIN_SILENT_TOOL_NAME || fc.name === 'report_watch_event'
                  || (fc.name === SCREEN_GUIDE && res.silent === true)
                  || (
                    fc.name === DELEGATE_TO_SESSION_AGENT_TOOL_NAME
                    && res.ok !== false
                  )
                  ? 'SILENT'
                  : 'WHEN_IDLE'
                responses[index] = buildGoogleFunctionResponse(fcId, fc.name, { result: res }, scheduling)
              } catch (toolErr) {
                if (cancelledToolCallIds.has(fcId)) {
                  continue
                }
                const errText = toolErr instanceof Error ? toolErr.message : String(toolErr)
                finish({ ok: false }, errText)
                responses[index] = buildGoogleFunctionResponse(fcId, fc.name, { error: errText }, 'WHEN_IDLE')
              } finally {
                const current = inFlightGoogleToolCalls.get(fcId)
                if (current?.controller === toolAbortController) {
                  inFlightGoogleToolCalls.delete(fcId)
                }
              }
            }
            if (scope !== claimedGoogleCalls) return
            const activeResponses = responses.filter(
              (resp) => typeof resp.id !== 'string' || !cancelledToolCallIds.has(resp.id),
            )
            if (!closed && activeResponses.length > 0) {
              try {
                socketHandle.send(JSON.stringify({
                  toolResponse: {
                    functionResponses: activeResponses,
                  },
                }))
                for (const response of activeResponses) {
                  if (typeof response.id === 'string') googleToolResults.set(response.id, response)
                }
              } catch {
                // Ignore send errors on closed socket.
              }
            }
            if (sawHangupCall && !closed) {
              clearHangupTimer()
              hangupSettleTimer = setTimeout(
                () => completeGoogleAssistantHangup(),
                activeModelTurn ? LIVE_HANGUP_SETTLE_MS : GOOGLE_IDLE_HANGUP_SETTLE_MS,
              )
            }
          })()
        }

        if (interactionStatus === 'IDLE') {
          drainingAudio = false
          guideInput.release()
          const wasActiveModelTurn = activeModelTurn
          observedUserSpeech = false
          userAudioSentInTurn = false
          finishModelTurn()
          if (currentUserText.trim() || currentAssistantText.trim()) {
            if (currentUserText.trim()) {
              input.emitEvent({ type: 'transcript', callId, role: 'user', text: currentUserText.trim(), final: true })
            }
            if (currentAssistantText.trim()) {
              input.emitEvent({ type: 'transcript', callId, role: 'assistant', text: currentAssistantText.trim(), final: true })
            }
            sealBufferedGoogleExchange()
            if (!hangupRequested) {
              input.emitEvent({ type: 'status', callId, status: 'listening' })
            }
          } else if (wasActiveModelTurn && !hangupRequested) {
            input.emitEvent({ type: 'status', callId, status: 'listening' })
          }
          if (hangupRequested) {
            completeGoogleAssistantHangup()
            return
          }
          flushPendingGoogleContextUpdates()
        }
      },
      closed: (code, reason) => {
        if (!setupSettled) {
          finishSetup(new Error(reason || `${input.channelId} Live WebSocket closed during setup (code ${code}).`))
          return
        }
        if (!closed) {
          if (resumeHandle && !socketHandle.resuming && !lastGoogleTransportError && !hangupRequested
            && (code === 1000 || code === 1001 || code === 1005 || code === 1012)) {
            resumeGoogleStream()
            return
          }
          dictation?.fail('disconnected')
          closed = true
          socketHandle.close()
          clearHangupTimer()
          abortAllInFlightGoogleToolCalls()
          input.onCleanup?.()
          commitAllGoogleTurns()
          const isNormalClose = hangupRequested || ((code === 1000 || code === 1005) && !lastGoogleTransportError)
          if (isNormalClose) {
            host.track(emitEndedAfterPersistence(input.emitEvent,callId,pendingPersistPromises,hangupRequested?'assistant_hangup':reason || 'remote_closed'))
          } else {
            const rawDetail = [
              `WebSocket closed abnormally (code ${code})`,
              reason ? reason.trim() : '',
              lastGoogleTransportError ?? '',
            ].filter(Boolean).join(': ')
            const detail = redactModalitySecret(rawDetail, [input.credential.apiKey])
            console.warn(`[LiveVoice] ${input.channelId} call "${callId}" disconnected abnormally:`, detail)
            input.emitEvent({ type: 'status', callId, status: 'error', detail, endedAt: Date.now() })
          }
        }
      },
      error: (err) => {
        if (!setupSettled) {
          finishSetup(err)
          return
        }
        if (!closed && !hangupRequested) {
          dictation?.fail('transport_error')
          lastGoogleTransportError = redactModalitySecret(err.message || String(err), [input.credential.apiKey])
          console.warn(`[LiveVoice] ${input.channelId} call "${callId}" socket error:`, lastGoogleTransportError)
          input.emitEvent({ type: 'status', callId, status: 'error', detail: lastGoogleTransportError })
        }
      },
    })
  })

  return {
    callId,
    dictation,
    conversational: !input.dictationOnly,
    provider: 'google',
    channelId: input.channelId,
    model: bareModel,
    voice: input.voice,
    sessionId: input.sessionId,
    workspacePath: input.workspacePath,
    inputSampleRate: GEMINI_LIVE_INPUT_SAMPLE_RATE,
    outputSampleRate: GEMINI_LIVE_OUTPUT_SAMPLE_RATE,
    socket: socketHandle,
    emit: input.emitEvent,
    pushSessionUpdate: (update) => {
      if (closed) return
      if (input.sessionId && update.kind !== 'chat' && update.kind !== 'progress') {
        input.emitEvent({
          type: 'delegation_status',
          callId,
          sessionId: input.sessionId,
          status: update.status,
          ...(update.summary ? { detail: update.summary } : {}),
        })
      }
      if (hangupRequested || input.dictationOnly) return
      if (!update.summary.trim()) return
      if (update.kind === 'approval' && update.status === 'working') {
        const queued = pendingContextUpdates.findIndex(item => item.kind === 'approval')
        if (queued >= 0) {
          pendingContextUpdates.splice(queued, 1)
          return
        }
      }
      const marked = update.kind === 'progress' && update.priority
      if (marked && !input.speech.allowsProgress()) return
      const idle = !socketHandle.resuming && !observedUserSpeech && !currentUserText.trim()
        && !activeModelTurn && lastInteractionStatus !== 'IN_PROGRESS'
      const reference = voiceTaskReference(update, callId)
      const silentScreenReplies = Boolean(input.screenReplies && !input.watch)
      const speak = !marked && !silentScreenReplies && input.speech.shouldSpeak(update, idle)
      if (silentScreenReplies && update.triggerVoiceResponse && update.summary.trim() && update.kind !== 'progress'
        && !observedUserSpeech && !currentUserText.trim()) {
        host.perception.showScreenReply(callId, summarizeScreenReplyCheckpoint(update.summary))
      }
      if (input.sessionId && (update.kind === 'completed' || update.kind === 'failed')) {
        recordDiagnostic({ kind: 'voice_delegation', session: diagnosticKey(input.sessionId), call: diagnosticKey(callId),
          voiceStage: speak ? 'feedback_requested' : 'feedback_silent', request: update.requestId && diagnosticKey(update.requestId) })
      }
      if (!speak) {
        try {
          socketHandle.send(JSON.stringify({clientContent:{turns:[{role:'user',parts:[...(reference ? [{ text: reference }] : []),{text:marked ? [...liveFindingParts(update)].join('\n') : update.summary},...(update.images ?? []).map(inlineData=>({inlineData}))]}],turnComplete:false}}))
        } catch {
          // Ignore send errors after socket close.
        }
        return
      }
      const message = formatSessionTaskUpdateMessage(update, Boolean(reference))
      pendingContextUpdates.push({ kind: update.kind, text: reference ? reference + '\n\n' + message : message })
      flushPendingGoogleContextUpdates()
    },
    applyReplyMode: enabled => {
      if (closed || hangupRequested || input.dictationOnly || isTranscribeLiveModel) return
      const nextTextModality = Boolean(enabled && !input.watch)
      if (nextTextModality === activeWireTextModality) return
      swapGoogleWire(undefined, nextTextModality)
    },
    media: async payload => {
      if (closed || input.dictationOnly) throw new Error('live_video_model_unavailable')
      if (payload.type === 'audio-only') {
        socketHandle.clearPendingFrame()
        if (payload.switchingSource !== true && activeGoogleModel !== bareModel) swapGoogleWire(bareModel)
        return { model: activeGoogleModel }
      }
      if (payload.type !== 'frame' || !isValidJpegBase64(payload.data)) throw new Error('live_frame_invalid')
      const target = input.videoModel()
      if (target === DUPLEX_MODEL) throw new Error('live_video_requires_duplex_call')
      if (target !== activeGoogleModel) swapGoogleWire(target)
      const packet = JSON.stringify({ realtimeInput: { video: { data: payload.data, mimeType: 'image/jpeg' } } })
      return { model: activeGoogleModel, ...socketHandle.sendFrame(packet, liveVideoProfile(input.channelId, activeGoogleModel)) }
    },
    sendAudioChunk: (pcmBase64, sampleRate, first) => {
      if (closed || hangupRequested) return
      if (!input.dictationOnly) userAudioSentInTurn = true
      try {
        if (first) socketHandle.send(JSON.stringify({ realtimeInput: { activityStart: {} } }))
        socketHandle.send(JSON.stringify({
          realtimeInput: {
            audio: {
              data: pcmBase64,
              mimeType: `audio/pcm;rate=${sampleRate}`,
            },
          },
        }), { sampleRate, bytes: Buffer.byteLength(pcmBase64, 'base64') })
      } catch (error) {
        if (dictation) throw error
        // Ignore send errors after socket close.
      }
    },
    sendAudioStreamEnd: () => {
      if (closed || hangupRequested) return
      try {
        socketHandle.send(JSON.stringify({
          realtimeInput: dictation ? { activityEnd: {} } : { audioStreamEnd: true },
        }))
      } catch (error) {
        if (dictation) throw error
        // Ignore send errors after socket close.
      }
    },
    interrupt: () => {
      if (closed || input.dictationOnly || isTranscribeLiveModel) return
      const shouldSignalWire = activeModelTurn || lastInteractionStatus === 'IN_PROGRESS'
      if (shouldSignalWire) cutGoogleTurn()
      else guideInput.release()
      lastInteractionStatus = undefined
      input.emitEvent({ type: 'interrupted', callId })
      if (!shouldSignalWire) return
      try {
        socketHandle.send(JSON.stringify({
          clientContent: {
            turns: [],
            turnComplete: true,
          },
        }))
      } catch {
        // Ignore send errors after socket close.
      }
    },
    flushAndClose: async (reason) => {
      dictation?.fail('cancelled')
      if (!closed) {
        closed = true
        clearHangupTimer()
        abortAllInFlightGoogleToolCalls()
        input.onCleanup?.()
        commitAllGoogleTurns()
        socketHandle.close(1000, reason ?? 'ended')
        if (reason==='assistant_hangup')input.emitEvent({type:'remote_hangup_requested',callId})
        await emitEndedAfterPersistence(input.emitEvent,callId,pendingPersistPromises,reason)
      } else await Promise.allSettled(pendingPersistPromises)
    },
  }
}
