// SPDX-License-Identifier: MPL-2.0
import { isRealtimeChannel, realtimeModel } from '@shared/providers/capabilities/realtimeVoice'
import { sessionSpeedHint } from '@/features/chat/models/sessionSpeedHint'
import { hasLiveCallActivity, type LIVE_AUDIO_DEVICE_EVENTS, type LiveVoiceSnapshot } from '@shared/contracts/voiceRouting'
import { captureStats } from './liveAudioUplink'
import { LiveVideoSession } from './liveVideoSession'
import { classifyMicrophoneDeviceKind, isPersonalAudioEndpointLabel } from './audioDeviceProfile'
import { matchLiveVideoSource, type LiveIslandSnapshot, type LiveIslandWatch } from '@shared/live/liveIslandState'
import type { LiveVideoSource, LiveVoiceProviderId } from '@shared/contracts/voiceRouting'
import { useSyncExternalStore } from 'react'
import {
  DEFAULT_LIVE_VOICE_RECORDING_MODE,
  DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
  resolveLiveVoiceRecordingMode,
  resolveLiveVoiceRecordingScope,
  type LiveVoiceDelegatedTaskStatus,
  type LiveVoiceEventDto,
  type LiveVoiceRecordingMode,
  type LiveVoiceRecordingScope,
  type LiveVoiceRecordingSpanDto,
  type LiveVoiceSessionAgentRouteHint,
  type LiveVoiceStartRequestDto,
  type LiveVoiceStatus,
} from '@shared/contracts/modalityRouting'
import { useWorkbenchStore } from '@/store'
import { selectSessionDraft } from '@/store/sessionIndexSelectors'
import { mergeAuthoritativeSessionHistoryPageMessages } from '@/hooks/workbenchBridgeSupport'
import { workbenchStorePersistence } from '@/store/workbenchStorePersistence'
import {
  GaplessPcmPlayer,
  REMOTE_SPEECH_HOLD_MS,
  listAudioMediaDevices,
  startLivePcmMicStream,
  type AudioDeviceOption,
  type LivePcmMicController,
  type RecordedAudioSpan,
} from './liveAudioBridge'
import {
  claimExclusiveVoicePlayback,
  acknowledgeSavedCallRecording,
  registerFreshCallRecording,
} from './liveVoiceRecordingPlayback'
import {
  getVoicePersonalPreferences,
  hydrateVoicePersonalPreferencesFromHost,
  publishVoicePersonalPreferences,
} from './voicePersonalPreferences'

export interface LiveVoiceTranscriptEntry {
  readonly id: string
  /** Presentation only. Keep model changes out of speech, captions and recordings. */
  readonly switchedToModel?: string
  readonly role: 'user' | 'assistant'
  readonly unverified?: boolean
  readonly text: string
  readonly final: boolean
}

export interface LiveVoiceActiveTool {
  readonly callKey: string
  readonly toolName: string
  readonly status: 'running' | 'completed' | 'failed'
}

export interface LiveVoiceAdminPromptState {
  readonly needsUpdate: boolean
  readonly busy: boolean
  readonly errorMessage: string | null
}

export interface LiveVoiceConflictPromptState {
  readonly activeCallId: string | null
  readonly activeSessionId: string | null
  readonly activeOwnerLabel: string
  readonly activeIsSecretary: boolean
}

export interface LiveVoiceRuntimeSnapshot extends LiveVoiceSnapshot {
  readonly pendingAdminPrompt?: LiveVoiceAdminPromptState | null
  readonly pendingConflictPrompt?: LiveVoiceConflictPromptState | null
  readonly videoPickerRequestNonce?: number
  readonly voiceVideoRequest?: Extract<import('@shared/live/liveIslandState').LiveIslandControlAction, { type: 'request-video' }> | null
  readonly videoSource?: LiveVideoSource | null
  readonly videoStream?: MediaStream | null
  readonly secretaryAttemptId?: string
  readonly secretary?: StartGlobalLiveVoiceInput['secretary']
  readonly active: boolean
  readonly callId: string | null
  readonly sessionId: string | null
  readonly workspacePath: string | null
  readonly status: LiveVoiceStatus
  readonly closingByAssistant: boolean
  readonly channelBadge: string
  readonly pendingModelSwitch?: string | undefined
  readonly provider?: LiveVoiceProviderId | undefined
  readonly videoAvailable?: boolean | undefined
  readonly errorReasonCode?: string
  readonly errorMessage: string | null
  readonly collapsed: boolean
  readonly muted: boolean
  readonly speakerMuted: boolean
  readonly micLevel: number
  readonly micIssue?: 'weak' | 'stalled' | 'interrupted' | 'missing' | 'failed' | null
  readonly outputLevel: number
  readonly startedAt: number | null
  readonly elapsedSeconds: number
  readonly entries: readonly LiveVoiceTranscriptEntry[]
  readonly activeTool: LiveVoiceActiveTool | null
  readonly delegatedTaskStatus: LiveVoiceDelegatedTaskStatus
  readonly inputDevices: readonly AudioDeviceOption[]
  readonly outputDevices: readonly AudioDeviceOption[]
  readonly selectedInputDeviceId: string
  readonly selectedOutputDeviceId: string
}

export interface StartGlobalLiveVoiceInput {
  readonly callChoice?: LiveVoiceStartRequestDto['callChoice']
  readonly requestedVideo?: import('@shared/live/liveIslandState').LiveVideoRequest
  readonly forceReplace?: boolean
  readonly onConflict?: (callId: string | null, currentSessionId: string | null) => void
  readonly secretary?: {name:string;avatar:string;ringback?:import('@shared/secretary/secretaryCall').SecretaryTone;invitationId?:string;voicemail?:{reason:string;text:string}}
  readonly openingMessage?: string
  readonly voice?: string
  readonly sessionId: string | null
  readonly workspacePath?: string | null | undefined
  readonly sessionAgentRoute?: LiveVoiceSessionAgentRouteHint | undefined
  readonly ensureSession?: (() => Promise<string | null>) | undefined
  readonly uiText?: ((key: string) => string) | undefined
}

const DEFAULT_INPUT_DEVICES: readonly AudioDeviceOption[] = [{ deviceId: 'default', label: '默认麦克风' }]
const DEFAULT_OUTPUT_DEVICES: readonly AudioDeviceOption[] = [{ deviceId: 'default', label: '默认扬声器' }]

const INITIAL_SNAPSHOT: LiveVoiceRuntimeSnapshot = Object.freeze({
  pendingAdminPrompt: null,
  pendingConflictPrompt: null,
  videoPickerRequestNonce: 0,
  voiceVideoRequest: null,
  shareAudioEnabled: false,
  active: false,
  callId: null,
  sessionId: null,
  workspacePath: null,
  status: 'ended',
  closingByAssistant: false,
  channelBadge: '',
  pendingModelSwitch: undefined,
  provider: undefined,
  videoAvailable: undefined,
  errorMessage: null,
  collapsed: false,
  muted: false,
  speakerMuted: false,
  micLevel: 0,
  micIssue: null,
  outputLevel: 0,
  startedAt: null,
  elapsedSeconds: 0,
  entries: [],
  activeTool: null,
  delegatedTaskStatus: 'idle',
  inputDevices: DEFAULT_INPUT_DEVICES,
  outputDevices: DEFAULT_OUTPUT_DEVICES,
  selectedInputDeviceId: 'default',
  selectedOutputDeviceId: 'default',
})

let currentSnapshot: LiveVoiceRuntimeSnapshot = INITIAL_SNAPSHOT
const listeners = new Set<() => void>()

let activeGeneration = 0
let activeCallId: string | null = null
let activeRecordingCallId: string | null = null
let activeRecordingSessionId: string | null = null
let activeRecordingScope: LiveVoiceRecordingScope = DEFAULT_LIVE_VOICE_RECORDING_SCOPE
let activeRecordingMode: LiveVoiceRecordingMode = DEFAULT_LIVE_VOICE_RECORDING_MODE
let activeCallCreatedProvisional = false
let activeCallProvisionalSessionId: string | null = null
let activeCallHadMeaningfulActivity = false
let openUserSpeechSpan: RecordedAudioSpan | null = null
let lastUserPeakSampleMs = -1_000
const sealedUserSpeechSpans: RecordedAudioSpan[] = []
const recordedTurnSpans: LiveVoiceRecordingSpanDto[] = []
const sealedTurnSpanIndices = new Set<number>()
type TurnRecording = NonNullable<Extract<LiveVoiceEventDto, { type: 'turn_sealed' }>['recording']>
const timedTurns = new Map<number, { recording: TurnRecording; userText: string; assistantText: string }>()
// RMS samples are presentation data only. They never select a transcript's position.
const timedMicPeaks: number[] = []
let nextFallbackTurnIndex = 0
let activeInputSampleRate = 16_000
let activeMic: LivePcmMicController | null = null
let bindingMic: LivePcmMicController | undefined
let activePlayer: GaplessPcmPlayer | null = null
let activeVideo: LiveVideoSession | undefined
export function dismissLiveVideoRequest(callId: string, nonce: number | undefined) {
  if (currentSnapshot.callId === callId && nonce && currentSnapshot.videoPickerRequestNonce === nonce) {
    updateSnapshot({ voiceVideoRequest: null, videoPickerRequestNonce: 0 })
  }
}

export async function listLiveVideoSourceChoices(
  callId: string,
  translate: (key: string) => string = (key) => key,
): Promise<LiveVideoSource[]> {
  if (typeof window === 'undefined' || !window.workbench?.liveVideoSources) return []
  const list = await window.workbench.liveVideoSources({ callId })
  const rawCameras = (await navigator.mediaDevices?.enumerateDevices?.().catch(() => []) ?? [])
    .filter(d => d.kind === 'videoinput')
  const identifiedCameras = rawCameras.filter(d => Boolean(d.deviceId))
  const preferredCameraId = getVoicePersonalPreferences().cameraDeviceId
  const cameras: LiveVideoSource[] = identifiedCameras.length > 0
    ? identifiedCameras.map((d, i) => ({ kind: 'camera', id: d.deviceId, name: d.label || translate('摄像头') + ' ' + (i + 1) }))
    : rawCameras.length > 0
      ? [{ kind: 'camera', id: 'default', name: translate('默认摄像头') }]
      : []
  if (preferredCameraId && preferredCameraId !== 'default') {
    cameras.sort((a, b) => Number(b.id === preferredCameraId) - Number(a.id === preferredCameraId))
  }
  const screens = list.filter(item => item.kind === 'screen')
  const others = list.filter(item => item.kind !== 'screen')
  return [...screens, ...cameras, ...others]
}

export async function selectLiveVideoSource(source: LiveVideoSource | null, voiceToken?: string) {
  if (!activeVideo || currentSnapshot.closingByAssistant) return
  await activeVideo.select(source, voiceToken)
}
let activeEventUnsubscribe: (() => void) | null = null
let pendingConflictNextInput: StartGlobalLiveVoiceInput | null = null
let latePersistHookedSubscribeFn: unknown = null
let latePersistUnsubscribe: (() => void) | null = null
interface BackgroundCallPersistFlushState {
  sessionId: string
  sawEnded: boolean
  teardownDone: boolean
  timer: ReturnType<typeof setTimeout> | null
}
const backgroundFlushByCallId = new Map<string, BackgroundCallPersistFlushState>()
const settlingSessionByCallId = new Map<string, string>()
const inFlightSessionSyncs = new Map<string, Promise<void>>()
const queuedSessionSyncs = new Set<string>()
let completionReset: ReturnType<typeof setTimeout> | undefined
let activeMeterTimer: ReturnType<typeof setInterval> | null = null
let activeHangupDrainTimer: ReturnType<typeof setTimeout> | null = null
type TranscriptUpdate = Extract<LiveVoiceEventDto, { type: 'transcript' }>
let pendingTranscript: TranscriptUpdate | null = null
let deviceChangeCleanup: (() => void) | null = null
let removeMicListeners: (() => void) | undefined
let checkMicState: (() => void) | undefined
let micRevision = 0
let sinkRevision = 0
let deviceScan = 0
let inputMissing = false
let outputMissing = false
let pendingRecovery: Promise<void> | undefined
let retryRecovery = false
let outputBinding: Promise<void> | undefined
let activeUiText: (key: string) => string = (s) => s

function resetCallRecordingTrackers(): void {
  activeRecordingCallId = null
  activeRecordingSessionId = null
  activeRecordingScope = DEFAULT_LIVE_VOICE_RECORDING_SCOPE
  activeRecordingMode = DEFAULT_LIVE_VOICE_RECORDING_MODE
  activeCallCreatedProvisional = false
  activeCallProvisionalSessionId = null
  activeCallHadMeaningfulActivity = false
  openUserSpeechSpan = null
  lastUserPeakSampleMs = -1_000
  sealedUserSpeechSpans.length = 0
  recordedTurnSpans.length = 0
  sealedTurnSpanIndices.clear()
  timedTurns.clear()
  timedMicPeaks.length = 0
  nextFallbackTurnIndex = 0
}

async function syncAdoptedCallDraft(sessionId: string | null) {
  if (!sessionId || typeof window.workbench?.listSessions !== 'function') return
  const owner = selectSessionDraft(useWorkbenchStore.getState(), sessionId)
  if (!owner) return
  const sessions = await window.workbench.listSessions()
  const session = sessions.find(row => row.id === sessionId)
  const state = useWorkbenchStore.getState()
  if (session && selectSessionDraft(state, sessionId)?.ownerToken === owner.ownerToken) {
    state.mergeSessionIndex([session])
  }
}

async function abortEmptyProvisionalCallSession(sessionId: string | null): Promise<boolean> {
  if (!sessionId) return false
  const state = useWorkbenchStore.getState()
  const owner = selectSessionDraft(state, sessionId)
  if (!owner) return false
  const messages = state.currentSessionId === sessionId
    ? state.messages
    : state.messagesBySession[sessionId] ?? []
  if (messages.length > 0) return false
  await state.abortProvisionalSession(sessionId, owner.ownerToken).catch(() => {})
  return true
}

function compactSpanPeaks(rawPeaks: readonly number[] | undefined, durationMs: number): readonly number[] | undefined {
  if (!rawPeaks || rawPeaks.length === 0) return undefined
  const targetMax = Math.min(240, Math.max(8, Math.round(Math.max(500, durationMs) / 280)))
  if (rawPeaks.length <= targetMax) {
    return rawPeaks.map((v) => Math.min(100, Math.max(0, Math.round(v))))
  }
  const resampled: number[] = []
  for (let i = 0; i < targetMax; i += 1) {
    const startIdx = Math.floor((i * rawPeaks.length) / targetMax)
    const endIdx = Math.max(startIdx + 1, Math.floor(((i + 1) * rawPeaks.length) / targetMax))
    let maxVal = 0
    for (let j = startIdx; j < endIdx && j < rawPeaks.length; j += 1) {
      if (rawPeaks[j]! > maxVal) maxVal = rawPeaks[j]!
    }
    resampled.push(Math.min(100, Math.max(0, Math.round(maxVal))))
  }
  return resampled
}

function captureTurnAudioSpans(
  rawTurnIndex: number | undefined,
  userText: string,
  assistantText: string,
  recording?: TurnRecording,
): void {
  const turnIndex = typeof rawTurnIndex === 'number' && Number.isSafeInteger(rawTurnIndex) && rawTurnIndex >= 0
    ? rawTurnIndex
    : nextFallbackTurnIndex++
  if (turnIndex >= nextFallbackTurnIndex) {
    nextFallbackTurnIndex = turnIndex + 1
  }
  const timed = timedTurns.get(turnIndex)
  if (recording || timed) {
    // Wait until playback stops to resolve the actual (possibly cut) audio.
    // An unmatched item keeps its transcript without consuming the next item.
    timedTurns.set(turnIndex, {
      recording: recording ?? timed!.recording,
      userText: userText || timed?.userText || '',
      assistantText: assistantText || timed?.assistantText || '',
    })
    return
  }
  if (sealedTurnSpanIndices.has(turnIndex)) {
    // A revised transcript belongs to the already captured audio. Never
    // consume a second span for a correction or for the persistence receipt.
    for (const [index, span] of recordedTurnSpans.entries()) {
      if (span.turnIndex !== turnIndex) continue
      const text = span.role === 'user' ? userText : assistantText
      if (text.trim() && text !== span.text) recordedTurnSpans[index] = { ...span, text }
    }
    return
  }
  sealedTurnSpanIndices.add(turnIndex)

  if (userText.trim()) {
    const userSpan = consumeUserSpeechSpan()
    if (userSpan && activeRecordingScope === 'both') {
      const peaks = compactSpanPeaks(userSpan.peaks, userSpan.endMs - userSpan.startMs)
      recordedTurnSpans.push({
        role: 'user',
        turnIndex,
        startMs: userSpan.startMs,
        endMs: userSpan.endMs,
        text: userText,
        ...(peaks ? { peaks } : {}),
      })
    }
  }

  if (assistantText.trim()) {
    const assistantSpan = activePlayer?.consumeAssistantSpan(activeVideo?.usesRtc) ?? null
    if (assistantSpan) {
      const peaks = compactSpanPeaks(assistantSpan.peaks, assistantSpan.endMs - assistantSpan.startMs)
      recordedTurnSpans.push({
        role: 'assistant',
        turnIndex,
        startMs: assistantSpan.startMs,
        endMs: assistantSpan.endMs,
        text: assistantText,
        ...(peaks ? { peaks } : {}),
      })
    }
  }
}

const BACKGROUND_PERSIST_IDLE_FALLBACK_MS = 30_000

function notifySubscribers(): void {
  for (const listener of [...listeners]) {
    listener()
  }
}

function clearSettlingVoiceCall(callId: string | null | undefined): void {
  if (!callId || !settlingSessionByCallId.has(callId)) return
  settlingSessionByCallId.delete(callId)
  notifySubscribers()
}

function armBackgroundFlushFallbackTimer(callId: string, state: BackgroundCallPersistFlushState): void {
  if (state.timer !== null) {
    clearTimeout(state.timer)
  }
  state.timer = setTimeout(() => {
    state.timer = null
    void finalizeCallPersistFlush(callId)
  }, BACKGROUND_PERSIST_IDLE_FALLBACK_MS)
}

async function finalizeCallPersistFlush(callId: string): Promise<void> {
  const state = backgroundFlushByCallId.get(callId)
  if (!state) {
    clearSettlingVoiceCall(callId)
    return
  }
  if (state.timer !== null) {
    clearTimeout(state.timer)
    state.timer = null
  }
  backgroundFlushByCallId.delete(callId)
  await syncPersistedTurnToStore(state.sessionId).catch(() => {})
  clearSettlingVoiceCall(callId)
}

function ensureBackgroundTurnPersistSync(): void {
  if (typeof window === 'undefined' || typeof window.workbench?.onLiveVoiceEvent !== 'function') {
    return
  }
  if (latePersistHookedSubscribeFn === window.workbench.onLiveVoiceEvent) {
    return
  }
  latePersistUnsubscribe?.()
  latePersistHookedSubscribeFn = window.workbench.onLiveVoiceEvent
  latePersistUnsubscribe = window.workbench.onLiveVoiceEvent((event: LiveVoiceEventDto) => {
    if (event.type === 'status' && event.endedAt !== undefined) {
      const tracked = backgroundFlushByCallId.get(event.callId)
      if (!tracked) return
      tracked.sawEnded = true
      if (tracked.timer !== null) {
        clearTimeout(tracked.timer)
        tracked.timer = null
      }
      if (tracked.teardownDone) {
        void finalizeCallPersistFlush(event.callId)
      }
    }
  })
}

function sealOpenUserSpeechSpan(): void {
  if (!openUserSpeechSpan) return
  if (openUserSpeechSpan.endMs > openUserSpeechSpan.startMs) {
    sealedUserSpeechSpans.push(openUserSpeechSpan)
  }
  openUserSpeechSpan = null
}

function consumeUserSpeechSpan(): RecordedAudioSpan | null {
  sealOpenUserSpeechSpan()
  while (sealedUserSpeechSpans.length > 0) {
    const span = sealedUserSpeechSpans.shift()!
    if (span.endMs > span.startMs) return span
  }
  return null
}

function formatChannelBadge(channelId?: string, model?: string, voice?: string): string {
  const label = channelId === 'doubao_voice' ? '豆包语音' : channelId === 'qwen' ? 'Qwen' : channelId === 'xai' ? 'xAI' : channelId === 'meta_muse' ? 'Meta Muse' : channelId === 'google-vertex'
    ? 'Google Vertex AI Live'
    : channelId === 'google'
      ? 'Google Gemini Live'
      : channelId === 'openai'
        ? (model?.startsWith('gpt-live-') ? 'OpenAI Live' : 'OpenAI Realtime')
        : channelId ?? ''
  return [label, model, voice].filter(Boolean).join(' · ')
}

function updateSnapshot(patch: Partial<LiveVoiceRuntimeSnapshot>): void {
  if ((Object.keys(patch) as (keyof LiveVoiceRuntimeSnapshot)[]).every(key => currentSnapshot[key] === patch[key])) return
  const next: LiveVoiceRuntimeSnapshot = Object.freeze({
    ...currentSnapshot,
    ...patch,
  })
  if (next.callId && typeof window !== 'undefined') {
    const { muted, speakerMuted, micLevel, outputLevel, elapsedSeconds, secretary } = next
    window.workbench?.reportLiveCallLevels?.({ callId: next.callId, muted, speakerMuted, micLevel, outputLevel, elapsedSeconds,
      ...(secretary ? { secretaryName: secretary.name, secretaryAvatar: secretary.avatar } : {}) })
  }
  currentSnapshot = next
  for (const listener of [...listeners]) {
    listener()
  }
}

function clearTimers(): void {
  clearTimeout(completionReset)
  pendingTranscript = null
  if (activeMeterTimer !== null) {
    clearInterval(activeMeterTimer)
    activeMeterTimer = null
  }
  if (activeHangupDrainTimer !== null) {
    clearTimeout(activeHangupDrainTimer)
    activeHangupDrainTimer = null
  }
}

async function stopActiveMicOnly(): Promise<void> {
  micRevision++
  const binding = bindingMic
  bindingMic = undefined
  void binding?.stop().catch(() => {})
  removeMicListeners?.()
  removeMicListeners = undefined
  sealOpenUserSpeechSpan()
  activePlayer?.attachRecordingMicStream(null)
  const mic = activeMic
  activeMic = null
  if (mic) {
    await mic.stop().catch(() => {})
  }
}

let pendingCallAttempt: string | undefined
let pendingTeardown: Promise<void> | undefined
let pendingAdminDecisionResolver: ((proceed: boolean) => void) | null = null

function cancelPendingAdminPrompt(): void {
  const resolver = pendingAdminDecisionResolver
  pendingAdminDecisionResolver = null
  if (currentSnapshot.pendingAdminPrompt) {
    updateSnapshot({ pendingAdminPrompt: null })
  }
  resolver?.(false)
}

export async function resolveLiveVoiceAdminPrompt(
  decision: 'elevate' | 'standard' | 'cancel',
): Promise<void> {
  const prompt = currentSnapshot.pendingAdminPrompt
  const resolver = pendingAdminDecisionResolver
  if (!prompt || !resolver) return
  if (decision === 'cancel') {
    pendingAdminDecisionResolver = null
    updateSnapshot({ pendingAdminPrompt: null })
    resolver(false)
    return
  }
  if (decision === 'standard') {
    pendingAdminDecisionResolver = null
    updateSnapshot({ pendingAdminPrompt: null })
    resolver(true)
    return
  }
  if (prompt.busy) return
  updateSnapshot({
    pendingAdminPrompt: { ...prompt, busy: true, errorMessage: null },
  })
  try {
    await window.workbench?.computerUseControl?.({ action: 'request-elevation' })
    if (pendingAdminDecisionResolver !== resolver) return
    pendingAdminDecisionResolver = null
    updateSnapshot({ pendingAdminPrompt: null })
    resolver(true)
  } catch (err) {
    if (pendingAdminDecisionResolver !== resolver) return
    const rawMsg = err instanceof Error ? err.message : String(err)
    updateSnapshot({
      pendingAdminPrompt: {
        ...prompt,
        busy: false,
        errorMessage: rawMsg || activeUiText('已取消 Windows UAC 管理员权限授权。'),
      },
    })
  }
}

function teardownActiveSessionResources(stopBackend: boolean): Promise<void> {
  pendingTeardown ??= releaseActiveSessionResources(stopBackend).finally(() => { pendingTeardown = undefined })
  return pendingTeardown
}

async function releaseActiveSessionResources(stopBackend: boolean): Promise<void> {
  clearTimers()
  deviceChangeCleanup?.()
  deviceChangeCleanup = null
  deviceScan++
  sinkRevision++
  inputMissing = outputMissing = retryRecovery = false
  pendingRecovery = outputBinding = undefined

  const callIdToStop = activeCallId ?? pendingCallAttempt
  pendingCallAttempt = undefined
  const recordingCallId = activeRecordingCallId
  const recordingSessionId = activeRecordingSessionId
  const recordingMode = activeRecordingMode
  const player = activePlayer

  ensureBackgroundTurnPersistSync()
  if (recordingCallId && recordingSessionId && !backgroundFlushByCallId.has(recordingCallId)) {
    backgroundFlushByCallId.set(recordingCallId, {
      sessionId: recordingSessionId,
      sawEnded: !stopBackend || !callIdToStop,
      teardownDone: false,
      timer: null,
    })
  }

  // Queue hangup before the empty frame from close(). Otherwise the host
  // sees an in-call source switch and interrupts unrelated in-flight input.
  const stopCall = async () => {
    if (stopBackend && callIdToStop && typeof window !== 'undefined') {
      await window.workbench?.stopLiveVoiceCall?.({ callId: callIdToStop })
    }
  }
  const stopping = stopCall().catch(() => {})
  activeVideo?.close({ settleUsage: stopBackend })
  activeVideo = undefined
  await stopActiveMicOnly()
  await stopping

  activeCallId = null
  activeEventUnsubscribe?.()
  activeEventUnsubscribe = null

  const finalizedRecording = player ? await player.stopCallRecording().catch(() => null) : null
  // Legacy voice providers have no item timings. Only reorder their labels.
  const spansSnapshot = [...recordedTurnSpans]
  for (const role of ['user', 'assistant'] as const) {
    const labels = recordedTurnSpans.filter(span => span.role === role).sort((a, b) => a.turnIndex - b.turnIndex)
    let next = 0
    for (const [index, span] of spansSnapshot.entries()) {
      if (span.role !== role) continue
      const label = labels[next++]!
      if (label !== span) spansSnapshot[index] = { ...span, turnIndex: label.turnIndex, text: label.text }
    }
  }
  if (finalizedRecording) {
    for (const [turnIndex, { recording, userText, assistantText }] of timedTurns) {
      const { user, playbackId } = recording
      if (user && finalizedRecording.recordingScope === 'both' && userText.trim()) {
        const endMs = Math.min(user.endMs, finalizedRecording.durationMs)
        if (endMs > user.startMs) {
          const bins = timedMicPeaks.slice(Math.floor(user.startMs / 240), Math.ceil(endMs / 240))
          const peaks = compactSpanPeaks(Array.from(bins, value => value ?? 0), endMs - user.startMs)
          spansSnapshot.push({ role: 'user', turnIndex, text: userText, startMs: user.startMs, endMs, ...(peaks && { peaks }) })
        }
      }
      const audio = playbackId !== undefined ? player?.recordedAssistantSpan(playbackId) : undefined
      if (audio && assistantText.trim()) {
        const endMs = Math.min(audio.endMs, finalizedRecording.durationMs)
        if (endMs <= audio.startMs) continue
        const peaks = compactSpanPeaks(audio.peaks, endMs - audio.startMs)
        spansSnapshot.push({ role: 'assistant', turnIndex, text: assistantText, startMs: audio.startMs, endMs,
          ...(peaks && { peaks }) })
      }
    }
    spansSnapshot.sort((a, b) => a.startMs - b.startMs)
  }
  const hadActivity = activeCallHadMeaningfulActivity
  const createdProvisional = activeCallCreatedProvisional
  const provisionalSessionId = activeCallProvisionalSessionId
  resetCallRecordingTrackers()

  player?.dispose()
  activePlayer = null

  const isEmptyProvisionalCall = !hadActivity && spansSnapshot.length === 0 && createdProvisional
  if (isEmptyProvisionalCall) {
    if (recordingCallId) {
      const tracked = backgroundFlushByCallId.get(recordingCallId)
      if (tracked?.timer !== null && tracked?.timer !== undefined) clearTimeout(tracked.timer)
      backgroundFlushByCallId.delete(recordingCallId)
      clearSettlingVoiceCall(recordingCallId)
    }
    const aborted = await abortEmptyProvisionalCallSession(provisionalSessionId ?? recordingSessionId)
    if (aborted) return
  }

  if (
    finalizedRecording
    && recordingCallId
    && recordingSessionId
    && recordingMode !== 'transcript_only'
    && (hadActivity || spansSnapshot.length > 0)
  ) {
    registerFreshCallRecording({
      sessionId: recordingSessionId,
      callId: recordingCallId,
      blob: finalizedRecording.blob,
      mimeType: finalizedRecording.mimeType,
      durationMs: finalizedRecording.durationMs,
      recordingScope: finalizedRecording.recordingScope,
      spans: spansSnapshot,
    })
    if (typeof window !== 'undefined' && typeof window.workbench?.saveLiveVoiceRecording === 'function') {
      try {
        const buffer = await finalizedRecording.blob.arrayBuffer()
        const audioBase64 = new Uint8Array(buffer).toBase64()
        if (audioBase64) {
          const saved = await window.workbench.saveLiveVoiceRecording({
            sessionId: recordingSessionId,
            callId: recordingCallId,
            mimeType: finalizedRecording.mimeType,
            audioBase64,
            durationMs: finalizedRecording.durationMs,
            recordingScope: finalizedRecording.recordingScope,
            mode: recordingMode,
            spans: spansSnapshot,
          })
          if (saved.ok) acknowledgeSavedCallRecording(recordingSessionId, recordingCallId, finalizedRecording.blob)
        }
      } catch {
        // Fault-isolated: never block hangup if blob serialization fails.
      }
    }
  }

  if (recordingCallId && recordingSessionId) {
    const tracked = backgroundFlushByCallId.get(recordingCallId)
    if (tracked) {
      tracked.teardownDone = true
      if (!tracked.sawEnded && latePersistHookedSubscribeFn) {
        armBackgroundFlushFallbackTimer(recordingCallId, tracked)
        return
      }
      await finalizeCallPersistFlush(recordingCallId)
    }
    return
  }

  if (recordingSessionId) {
    await syncPersistedTurnToStore(recordingSessionId).catch(() => {})
  }
}

function startOutputLevelAndClockTicker(gen: number): void {
  if (activeMeterTimer !== null) {
    clearInterval(activeMeterTimer)
  }
  activeMeterTimer = setInterval(() => {
    if (gen !== activeGeneration || !currentSnapshot.active) return
    flushTranscript()
    const nextOut = activePlayer ? Number(activePlayer.getOutputLevel().toFixed(3)) : 0
    const nextElapsed = currentSnapshot.startedAt
      ? Math.max(0, Math.floor((Date.now() - currentSnapshot.startedAt) / 1000))
      : 0
    // Track.enabled changes and a locally stopped track need not fire events.
    if (nextElapsed !== currentSnapshot.elapsedSeconds) checkMicState?.()
    const isActuallyPlaying = activePlayer?.isPlaying() ?? false
    const nextStatus = currentSnapshot.closingByAssistant
      ? currentSnapshot.status
      : isActuallyPlaying && currentSnapshot.status === 'listening'
        ? 'speaking'
        : currentSnapshot.status === 'speaking' && !isActuallyPlaying && nextOut === 0
          ? 'listening'
          : currentSnapshot.status

    if (
      Math.abs(nextOut - currentSnapshot.outputLevel) >= 0.015
      || nextElapsed !== currentSnapshot.elapsedSeconds
      || nextStatus !== currentSnapshot.status
    ) {
      updateSnapshot({
        outputLevel: nextOut,
        elapsedSeconds: nextElapsed,
        status: nextStatus,
      })
    }
  }, 80)
}

async function performSyncPersistedTurnToStore(sessionId: string): Promise<void> {
  if (!sessionId || typeof window === 'undefined') return
  if (typeof window.workbench?.loadMessagePage === 'function') {
    const page = await window.workbench.loadMessagePage({ sessionId })
    const initial = useWorkbenchStore.getState()
    const existing = initial.currentSessionId === sessionId ? initial.messages : initial.messagesBySession[sessionId] ?? []
    const last = existing.reduce((seq, row) => row.isComplete ? Math.max(seq, row.historySequence ?? 0) : seq, 0)
    let range = page
    let gap = (page.firstHistorySequence ?? 0) - last - 1
    // Use the Host's stable message cursor, and validate sequence continuity on every hop.
    while (last && gap > 0 && gap <= 256 && range.hasMore && range.messages[0]) {
      const older = await window.workbench.loadMessagePage({ sessionId, beforeMessageId: range.messages[0].id })
        .catch(() => undefined)
      if (!older?.firstHistorySequence || !older.messages.length || older.historyRevision !== page.historyRevision
        || older.lastHistorySequence !== (range.firstHistorySequence ?? 0) - 1
        || older.firstHistorySequence + older.messages.length - 1 !== older.lastHistorySequence
        || older.messages.some((row, i) => row.historySequence !== older.firstHistorySequence! + i)) break
      range = { ...page, messages: [...older.messages, ...range.messages], firstHistorySequence: older.firstHistorySequence, hasMore: older.hasMore }
      gap = older.firstHistorySequence - last - 1
    }
    const latest = useWorkbenchStore.getState()
    const history = latest.messageHistoryBySession[sessionId]
    if ((history?.historyRevision ?? -1) <= page.historyRevision) {
      const current = latest.currentSessionId === sessionId
        ? latest.messages
        : latest.messagesBySession[sessionId] ?? []
      const combined = mergeAuthoritativeSessionHistoryPageMessages(current, range.messages, range)
      const contiguous = combined.every((row, index) => index === 0 ||
        row.historySequence === (combined[index - 1]?.historySequence ?? 0) + 1)
      const authoritative = contiguous && gap <= 0 ? range : page
      const merged = contiguous && gap <= 0 ? combined : [...page.messages]
      const retainedPrefix = history && merged.length > authoritative.messages.length && current[0]?.id === merged[0]?.id
      latest.setMessagesForSession(sessionId, merged, {
        ...workbenchStorePersistence.createMessageHistoryPageState(
          merged,
          retainedPrefix ? history.hasMore : authoritative.hasMore,
          authoritative,
        ),
        firstHistorySequence: merged[0]?.historySequence ?? page.firstHistorySequence,
      })
    }
  }
  if (typeof window.workbench?.listSessions === 'function') {
    const sessions = await window.workbench.listSessions()
    useWorkbenchStore.getState().mergeSessionIndex(sessions)
  }
}

export async function syncPersistedTurnToStore(sessionId: string): Promise<void> {
  if (!sessionId || typeof window === 'undefined') return
  const existing = inFlightSessionSyncs.get(sessionId)
  if (existing) {
    queuedSessionSyncs.add(sessionId)
    return existing
  }
  let run: Promise<void> | undefined
  run = (async () => {
    try {
      do {
        queuedSessionSyncs.delete(sessionId)
        await performSyncPersistedTurnToStore(sessionId)
      } while (queuedSessionSyncs.has(sessionId))
    } finally {
      if (inFlightSessionSyncs.get(sessionId) === run) {
        inFlightSessionSyncs.delete(sessionId)
      }
    }
  })()
  inFlightSessionSyncs.set(sessionId, run)
  return run
}

function scheduleAssistantHangupDrain(gen: number): void {
  if (gen !== activeGeneration || currentSnapshot.closingByAssistant) return
  const video = activeVideo
  if (video?.usesRtc) {
    // Keep sending silence so Live can finish the farewell. The media and data
    // channels are independent, so check for late audio again after session.closed.
    activeMic?.setMuted(true)
    video.stopSharingForHangup()
    sealOpenUserSpeechSpan()
    updateSnapshot({ closingByAssistant: true, micLevel: 0 })
    const waitForQuiet = (closeFinished: boolean) => {
      if (gen !== activeGeneration || activeVideo !== video) return
      activePlayer?.getOutputLevel()
      const remaining = activePlayer?.getRemainingPlaybackMs() ?? 0
      if (remaining > 0) {
        activeHangupDrainTimer = setTimeout(() => waitForQuiet(closeFinished), Math.max(80, Math.ceil(remaining)))
      } else if (!closeFinished) {
        void video.finishPlayback().then(() => {
          if (gen === activeGeneration && activeVideo === video) {
            activeHangupDrainTimer = setTimeout(() => waitForQuiet(true), REMOTE_SPEECH_HOLD_MS)
          }
        })
      } else void hangupGlobalLiveVoiceCall()
    }
    activeHangupDrainTimer = setTimeout(() => waitForQuiet(false), REMOTE_SPEECH_HOLD_MS)
    return
  }
  void stopActiveMicOnly()
  const remainingMs = activePlayer ? activePlayer.getRemainingPlaybackMs() : 0
  if (remainingMs <= 25) {
    void hangupGlobalLiveVoiceCall()
    return
  }
  updateSnapshot({
    closingByAssistant: true,
    micLevel: 0,
  })
  const waitMs = Math.ceil(remainingMs) + 120
  activeHangupDrainTimer = setTimeout(() => {
    activeHangupDrainTimer = null
    if (gen !== activeGeneration) return
    void hangupGlobalLiveVoiceCall()
  }, waitMs)
}

function handleIncomingLiveEvent(gen: number, event: LiveVoiceEventDto): void {
  if (event.afterAudio && activePlayer && event.callId === (activeCallId ?? activeRecordingCallId)) {
    activePlayer.afterAudio(event.afterAudio, () => applyLiveEvent(gen, event))
  } else applyLiveEvent(gen, event)
}

function applyLiveEvent(gen: number, event: LiveVoiceEventDto): void {
  if (gen !== activeGeneration) return
  const expectedCallId = activeCallId ?? activeRecordingCallId
  if (!expectedCallId || event.callId !== expectedCallId) return
  if (pendingTranscript && event.type !== 'audio_out' && (event.type !== 'transcript'
    || event.role !== pendingTranscript.role || event.itemId !== pendingTranscript.itemId)) flushTranscript()

  if (!activeCallHadMeaningfulActivity && hasLiveCallActivity(event)) {
    activeCallHadMeaningfulActivity = true
    // Main owns draft adoption. A late receipt must never submit the renderer's
    // stale owner token. The normal history flush also refreshes the session index.
    if (event.type !== 'turn_persisted') {
      void syncAdoptedCallDraft(activeRecordingSessionId ?? activeCallProvisionalSessionId ?? currentSnapshot.sessionId)
        .catch(error => console.warn('[LiveVoice] Failed to refresh the session index:', error))
    }
  }
  if (event.type === 'turn_sealed') {
    captureTurnAudioSpans(event.turnIndex, event.userText, event.assistantText, event.recording)
    return
  }

  if (event.type === 'turn_persisted') {
    captureTurnAudioSpans(event.turnIndex, event.userText, event.assistantText)
    if (
      !currentSnapshot.active
      && !pendingTeardown
      && !backgroundFlushByCallId.has(event.callId)
      && !settlingSessionByCallId.has(event.callId)
    ) {
      void syncPersistedTurnToStore(event.sessionId).catch(() => {})
    }
    return
  }

  if (!activeCallId || event.callId !== activeCallId) return

  if (event.type === 'share_audio') {
    updateSnapshot({ shareAudioEnabled: event.enabled, shareAudioWindowId: event.windowId })
    void activeVideo?.setShareAudio(event.enabled).catch(() => {
      if (event.enabled && event.callId === activeCallId) {
        void window.workbench.controlLiveIsland?.({ type: 'set-share-audio', callId: event.callId, enabled: false })
      }
    })
    return
  }
  if (event.type === 'watch_audio') {
    void activeVideo?.watchAudio(event.pcmBase64, event.sampleRate).catch(() => console.warn('[LiveVoice] 无法接入观察音频'))
    return
  }
  if (event.type === 'guide_patch') { activeVideo?.applyGuides(event.patch); return }
  if (event.type === 'rtc_command') { activeVideo?.command(event.command); return }
  if (event.type === 'remote_hangup_requested') {
    scheduleAssistantHangupDrain(gen)
    return
  }

  if (event.type === 'status') {
    if (event.status === 'ended' && (event.detail === 'assistant_hangup' || currentSnapshot.closingByAssistant)) {
      activeCallId = null
      scheduleAssistantHangupDrain(gen)
      return
    }
    if (event.status === 'ended' && currentSnapshot.secretary) {
      activeCallId = null
      void hangupGlobalLiveVoiceCall()
      return
    }
    if (event.endedAt !== undefined && (event.status === 'error' || event.status === 'ended')) {
      activeGeneration++
      void teardownActiveSessionResources(false)
      updateSnapshot({ status: event.status, micLevel: 0, outputLevel: 0, ...(event.detail && event.status === 'error' ? { errorMessage: event.detail } : {}) })
      return
    }
    updateSnapshot({
      status: event.status,
      ...(event.status === 'error' && event.detail ? { errorMessage: event.detail } : {}),
      ...(currentSnapshot.provider === 'meta_muse' && event.status === 'listening' && { errorMessage: event.detail ?? null }),
    })
    return
  }

  if (event.type === 'interrupted') {
    // An ordered cut from the worklet already stopped playback on the audio clock.
    if (!event.afterAudio) activePlayer?.flushPcm()
    if (activePlayer?.isRecording()) {
      const cutMs = activePlayer.getLastCutMs()
      for (let i = recordedTurnSpans.length - 1; i >= 0; i -= 1) {
        const span = recordedTurnSpans[i]!
        if (span.role === 'assistant') {
          if (cutMs <= span.startMs) {
            recordedTurnSpans.splice(i, 1)
            continue
          }
          if (span.endMs > cutMs) {
            const prevDuration = Math.max(1, span.endMs - span.startMs)
            const nextDuration = cutMs - span.startMs
            const nextPeaks = span.peaks && span.peaks.length > 0
              ? span.peaks.slice(0, Math.max(1, Math.round((nextDuration / prevDuration) * span.peaks.length)))
              : undefined
            recordedTurnSpans[i] = {
              ...span,
              endMs: cutMs,
              ...(nextPeaks ? { peaks: nextPeaks } : {}),
            }
          }
          break
        }
      }
    }
    updateSnapshot({ outputLevel: 0 })
    return
  }

  if (event.type === 'audio_out') {
    activePlayer?.enqueuePcm16Base64(event.pcmBase64, event.sampleRate, event.playbackId)
    if (currentSnapshot.status !== 'speaking') updateSnapshot({ status: 'speaking' })
    return
  }

  if (event.type === 'tool_call') {
    if (event.toolName === 'remain_silent') {
      return
    }
    updateSnapshot({
      activeTool: {
        callKey: event.callKey,
        toolName: event.toolName,
        status: event.status,
      },
    })
    return
  }

  if (event.type === 'delegation_status') {
    clearTimeout(completionReset)
    if (event.status === 'completed') {
      completionReset = setTimeout(() => {
        if (event.callId === activeCallId && currentSnapshot.delegatedTaskStatus === 'completed') {
          updateSnapshot({ delegatedTaskStatus: 'idle' })
        }
      }, 3500)
    }
    updateSnapshot({
      delegatedTaskStatus: event.status,
    })
    if (
      event.sessionId
      && (event.status === 'completed' || event.status === 'failed' || event.status === 'cancelled')
    ) {
      void syncPersistedTurnToStore(event.sessionId).catch(() => {})
    }
    return
  }

  if (event.type === 'transcript') {
    if (event.role === 'user' && event.final
      && !(event.itemId && currentSnapshot.entries.some(item => item.role === 'user' && item.id === event.itemId && item.final))) {
      sealOpenUserSpeechSpan()
    }
    // The host sends cumulative snapshots. Coalesce only partials of the same item.
    pendingTranscript = event
    if (event.final) flushTranscript()
  }
}

function flushTranscript(): void {
  const event = pendingTranscript
  if (!event) return
  pendingTranscript = null
  const prev = currentSnapshot.entries
  const next = [...prev]
  const lastIdx = next.length - 1
  const index = event.itemId ? next.findIndex(item => item.role === event.role && item.id === event.itemId)
    : lastIdx >= 0 && next[lastIdx]!.role === event.role && !next[lastIdx]!.final ? lastIdx : -1
  if (index >= 0) {
    const prior = next[index]!
    if (prior.final && (!event.final || prior.text === event.text)) return
    next[index] = {
      ...prior,
      text: event.text,
      final: event.final,
      ...(event.unverified && { unverified: true }),
    }
  } else {
    next.push({
      id: event.itemId ?? `${event.role}-${Date.now()}-${next.length}`,
      ...(currentSnapshot.pendingModelSwitch && { switchedToModel: currentSnapshot.pendingModelSwitch }),
      role: event.role,
      text: event.text,
      final: event.final,
      ...(event.unverified && { unverified: true }),
    })
  }
  // Retain up to 40 recent entries in active memory so long calls remain lightweight.
  const bounded = next.length > 40 ? next.slice(next.length - 40) : next
  updateSnapshot({ entries: bounded, ...(index < 0 && { pendingModelSwitch: undefined }) })
}

function reportAudioDevice(event: typeof LIVE_AUDIO_DEVICE_EVENTS[number]) {
  if (!activeCallId) return
  void window.workbench?.liveVoiceMedia?.({ type: 'audio-device', callId: activeCallId, event })
    ?.catch(() => { /* A diagnostic cannot interrupt capture or playback. */ })
}

function reportCaptureSettings() {
  const track = activeMic?.getStream?.()?.getAudioTracks?.()[0]
  if (!activeCallId || !activeMic || !track) return
  const capture = captureStats(track, activeMic.contextSampleRate)
  if (Object.keys(capture).length) {
    void window.workbench?.liveVoiceMedia?.({ type: 'audio-capture', callId: activeCallId, capture })
      ?.catch(() => { /* Diagnostics must never interrupt device changes. */ })
  }
}

function bindOutputDevice(id: string) {
  const player = activePlayer
  if (!player) return
  const revision = ++sinkRevision
  // Serialize sink changes. A slow reconnect must never override a newer selection.
  const previous = outputBinding
  const next = outputBinding = (async () => {
    await previous
    if (player !== activePlayer || revision !== sinkRevision) return
    const applied = await player.setSinkId(id).catch(() => false)
    if (player !== activePlayer || revision !== sinkRevision) return
    if (applied) {
      outputMissing = false
      player.setMuted(currentSnapshot.speakerMuted)
    }
    reportAudioDevice(applied ? 'output_rebound' : 'output_failed')
  })()
  return next
}

function recoverMicrophone(gen: number) {
  if (pendingRecovery) {
    retryRecovery = true
    return pendingRecovery
  }
  const opening = openMicForActiveCall(gen, currentSnapshot.selectedInputDeviceId, currentSnapshot.muted, true)
  const revision = micRevision
  const recovery = opening
    .catch(() => {
      if (gen !== activeGeneration || revision !== micRevision || currentSnapshot.closingByAssistant) return
      reportAudioDevice('input_failed')
      updateSnapshot({ micIssue: 'failed' })
    }).finally(() => {
      if (pendingRecovery !== recovery) return
      pendingRecovery = undefined
      // An arrival can race a failed open from the preceding removal event.
      if (retryRecovery) {
        retryRecovery = false
        void refreshLiveVoiceAudioDevices()
      }
    })
  pendingRecovery = recovery
  return recovery
}

export async function retryLiveVoiceMicrophone(): Promise<void> {
  if (!activeCallId || !activeMic || !currentSnapshot.active || currentSnapshot.closingByAssistant) return
  await (pendingRecovery ?? recoverMicrophone(activeGeneration))
}

function retainDisconnectedHeadset(selected: string, previous: readonly AudioDeviceOption[], available: readonly AudioDeviceOption[]) {
  if (selected !== 'default') return selected
  const endpoint = previous.find(device => device.deviceId === 'default')?.endpointId
  if (!endpoint || available.some(device => device.deviceId === endpoint)) return selected
  // Only pin a known, removed headset for this call. A deliberate OS default
  // change while the headset is present continues to follow the system.
  const removed = previous.find(device => device.deviceId === endpoint)
  return isPersonalAudioEndpointLabel(removed?.label) ? endpoint : selected
}

export async function refreshLiveVoiceAudioDevices(): Promise<void> {
  if (!currentSnapshot.active || currentSnapshot.closingByAssistant) return
  const gen = activeGeneration
  const scan = ++deviceScan
  const { inputs, outputs, unavailable } = await listAudioMediaDevices(activeUiText)
  if (scan !== deviceScan || gen !== activeGeneration || !currentSnapshot.active || currentSnapshot.closingByAssistant) return
  if (unavailable) return
  const { inputDevices, outputDevices } = currentSnapshot
  const input = retainDisconnectedHeadset(currentSnapshot.selectedInputDeviceId, inputDevices, inputs)
  const output = retainDisconnectedHeadset(currentSnapshot.selectedOutputDeviceId, outputDevices, outputs)
  const before = inputDevices.find(d => d.deviceId === 'default')?.endpointId
  const after = inputs.find(d => d.deviceId === 'default')?.endpointId
  const inputChanged = inputDevices !== DEFAULT_INPUT_DEVICES && input === 'default'
    && ((before && after && before !== after) || resolveKnownDeviceLabel(inputDevices, input) !== resolveKnownDeviceLabel(inputs, input))
  const outputChanged = outputDevices !== DEFAULT_OUTPUT_DEVICES && output === 'default'
    && resolveKnownDeviceLabel(outputDevices, output) !== resolveKnownDeviceLabel(outputs, output)
  // Keep explicit selections while they are absent. Do not capture from a
  // different microphone or play a private conversation through a fallback sink.
  updateSnapshot({ inputDevices: inputs, outputDevices: outputs, selectedInputDeviceId: input, selectedOutputDeviceId: output })
  if (!activeCallId || !activeMic) return
  if (output !== 'default' && !outputs.some(d => d.deviceId === output)) {
    sinkRevision++
    if (!outputMissing) reportAudioDevice('output_lost')
    outputMissing = true
    activePlayer?.setMuted(true)
  } else if (outputChanged || outputMissing) {
    if (outputChanged) reportAudioDevice('output_changed')
    void bindOutputDevice(output)
  }
  const track = activeMic.getStream?.()?.getAudioTracks?.()[0]
  if (input !== 'default' && !inputs.some(d => d.deviceId === input)) {
    if (!inputMissing) reportAudioDevice('input_lost')
    inputMissing = true
    activeMic.setMuted(true)
    micRevision++
    updateSnapshot({ micLevel: 0, micIssue: 'missing' })
  } else if (inputChanged || inputMissing || track?.readyState === 'ended') {
    if (inputChanged) {
      const revision = ++micRevision
      reportAudioDevice('input_changed')
      // The new default is already in the snapshot. Another scan after an
      // obsolete open settles would see no change and miss this switch.
      if (pendingRecovery) {
        await pendingRecovery
        if (gen !== activeGeneration || revision !== micRevision || currentSnapshot.closingByAssistant) return
      }
    }
    if (track?.readyState === 'ended') inputMissing = true
    await recoverMicrophone(gen)
  }
}

function resolveKnownDeviceLabel(
  devices: readonly AudioDeviceOption[],
  selectedId: string,
  placeholderPrefix?: string,
): string | undefined {
  const match = (selectedId && selectedId !== 'default'
    ? devices.find((d) => d.deviceId === selectedId)
    : (devices.find((d) => d.deviceId === 'default') ?? devices[0]))
  const label = match?.label?.trim() ?? ''
  if (!label || label === placeholderPrefix) return undefined
  return label
}

async function openMicForActiveCall(gen: number, deviceId: string, muted: boolean, recovery = false): Promise<void> {
  if (gen !== activeGeneration || !currentSnapshot.active) return
  const revision = ++micRevision
  let verifySignal = recovery
  const inputDeviceLabel = resolveKnownDeviceLabel(currentSnapshot.inputDevices, deviceId, activeUiText('默认麦克风'))
  const outputDeviceLabel = resolveKnownDeviceLabel(
    currentSnapshot.outputDevices,
    currentSnapshot.selectedOutputDeviceId,
    activeUiText('默认扬声器'),
  )
  let installed: LivePcmMicController | undefined
  const mic = await startLivePcmMicStream({
    targetSampleRate: activeInputSampleRate,
    requireSelectedDevice: true,
    needsPcm: () => !activeVideo?.sendsAudioViaRtc && !currentSnapshot.closingByAssistant,
    silenceWhileMuted: currentSnapshot.provider === 'meta_muse',
    deviceId,
    inputDeviceLabel,
    outputDeviceLabel,
    initialMuted: muted,
    onChunk: (pcmBase64, rate) => {
      if (gen !== activeGeneration || activeMic !== installed || !activeCallId || currentSnapshot.closingByAssistant) return
      if (activeVideo?.sendsAudioViaRtc) return
      window.workbench?.sendLiveVoiceAudio?.({
        callId: activeCallId,
        pcmBase64,
        sampleRate: rate,
        ...(activePlayer?.isRecording() && activeRecordingScope === 'both'
          ? { recordingEndMs: activePlayer.getRecordingElapsedMs() } : {}),
      })
    },
    onLevel: (rms) => {
      if (gen !== activeGeneration || activeMic !== installed || !currentSnapshot.active) return
      if (verifySignal && !currentSnapshot.muted && rms > 0) {
        verifySignal = false
        reportAudioDevice('input_signal')
      }
      if (currentSnapshot.micIssue === 'weak' && rms >= 0.035) updateSnapshot({ micIssue: null })
      activeVideo?.noteMicLevel(rms)
      const useLocalSpans = currentSnapshot.provider === 'doubao_voice' || currentSnapshot.provider !== 'openai' && !isRealtimeChannel(currentSnapshot.provider) || activeVideo?.usesRtc
      if (!useLocalSpans && activePlayer?.isRecording() && activeRecordingScope === 'both') {
        const bin = Math.floor(activePlayer.getRecordingElapsedMs() / 240)
        timedMicPeaks[bin] = Math.max(timedMicPeaks[bin] ?? 0, Math.min(100, Math.round(rms * 100)))
      } else if (useLocalSpans && rms >= 0.035 && activePlayer?.isRecording()) {
        const elapsedMs = activePlayer.getRecordingElapsedMs()
        const peakVal = Math.min(100, Math.max(0, Math.round(rms * 100)))
        if (openUserSpeechSpan) {
          openUserSpeechSpan.endMs = Math.max(openUserSpeechSpan.endMs, elapsedMs + 160)
          if (!openUserSpeechSpan.peaks) {
            openUserSpeechSpan.peaks = []
          }
          if (elapsedMs - lastUserPeakSampleMs >= 240 && openUserSpeechSpan.peaks.length < 1_200) {
            openUserSpeechSpan.peaks.push(peakVal)
            lastUserPeakSampleMs = elapsedMs
          } else if (openUserSpeechSpan.peaks.length > 0) {
            const tail = openUserSpeechSpan.peaks.length - 1
            if (peakVal > openUserSpeechSpan.peaks[tail]!) {
              openUserSpeechSpan.peaks[tail] = peakVal
            }
          }
        } else {
          openUserSpeechSpan = {
            startMs: Math.max(0, elapsedMs - 220),
            endMs: elapsedMs + 160,
            peaks: [peakVal],
          }
          lastUserPeakSampleMs = elapsedMs
        }
      } else if (openUserSpeechSpan && activePlayer?.isRecording()) {
        const elapsedMs = activePlayer.getRecordingElapsedMs()
        if (
          elapsedMs <= openUserSpeechSpan.endMs + 420
          && elapsedMs - lastUserPeakSampleMs >= 240
          && (openUserSpeechSpan.peaks?.length ?? 0) < 1_200
        ) {
          openUserSpeechSpan.peaks?.push(Math.min(100, Math.max(4, Math.round(rms * 100))))
          lastUserPeakSampleMs = elapsedMs
        }
      }
      const rounded = Number(rms.toFixed(3))
      if (Math.abs(rounded - currentSnapshot.micLevel) >= 0.015 || (rounded === 0 && currentSnapshot.micLevel !== 0)) {
        updateSnapshot({ micLevel: rounded })
      }
    },
  })
  const stale = () => gen !== activeGeneration || revision !== micRevision || !currentSnapshot.active || currentSnapshot.closingByAssistant
  if (stale()) {
    await mic.stop().catch(() => {})
    return
  }
  const track = mic.getStream?.()?.getAudioTracks?.()[0]
  const ended = () => track?.readyState === 'ended'
  if (ended()) {
    await mic.stop().catch(() => {})
    throw new Error('live_microphone_ended')
  }
  const previousMic = activeMic
  const video = activeVideo
  const replacingRtc = previousMic && video?.sendsAudioViaRtc
  if (replacingRtc) {
    // Until replaceTrack succeeds, mute controls, recording and listeners still
    // belong to the old mic. The candidate must never transmit before commit.
    mic.setMuted(true)
    void bindingMic?.stop().catch(() => {})
    bindingMic = mic
    let bound = false
    try {
      await video.microphone(mic.getStream?.(), outputDeviceLabel)
      if (stale()) return
      if (ended()) throw new Error('live_microphone_ended')
      bound = true
    } finally {
      if (bindingMic === mic) {
        bindingMic = undefined
        if (!bound) {
          void mic.stop().catch(() => {})
          // The sender may have rejected the track while the local RTC mixer
          // already points at it. Restore both without opening another device.
          if (gen === activeGeneration && activeVideo === video && activeMic === previousMic && !currentSnapshot.closingByAssistant) {
            await video.microphone(previousMic.getStream?.(), outputDeviceLabel)
          }
        }
      }
    }
  }
  if (replacingRtc || muted !== currentSnapshot.muted) mic.setMuted(currentSnapshot.muted)
  removeMicListeners?.()
  sealOpenUserSpeechSpan()
  installed = activeMic = mic
  inputMissing = false
  updateSnapshot({ micIssue: null, micLevel: 0 })
  const onEnded = () => {
    if (gen !== activeGeneration || mic !== activeMic || currentSnapshot.closingByAssistant) return
    if (!inputMissing) reportAudioDevice('input_lost')
    inputMissing = true
    updateSnapshot({ micLevel: 0, micIssue: 'missing' })
    void refreshLiveVoiceAudioDevices()
  }
  const checkTrack = () => {
    if (!track || gen !== activeGeneration || mic !== activeMic || currentSnapshot.closingByAssistant || inputMissing) return
    if (track.readyState === 'ended') return onEnded()
    if (currentSnapshot.muted) return
    const interrupted = track.muted || track.enabled === false
    if (interrupted && currentSnapshot.micIssue !== 'interrupted') {
      reportAudioDevice('input_interrupted')
      updateSnapshot({ micLevel: 0, micIssue: 'interrupted' })
    } else if (!interrupted && currentSnapshot.micIssue === 'interrupted') {
      reportAudioDevice('input_resumed')
      updateSnapshot({ micIssue: null })
    }
  }
  checkMicState = checkTrack
  track?.addEventListener?.('ended', onEnded)
  track?.addEventListener?.('mute', checkTrack)
  track?.addEventListener?.('unmute', checkTrack)
  removeMicListeners = () => {
    checkMicState = undefined
    track?.removeEventListener?.('ended', onEnded)
    track?.removeEventListener?.('mute', checkTrack)
    track?.removeEventListener?.('unmute', checkTrack)
  }
  checkTrack()
  try {
    activePlayer?.attachRecordingMicStream(mic.getStream?.() ?? null)
    if (!replacingRtc) await activeVideo?.microphone(mic.getStream?.(), outputDeviceLabel)
    if (gen === activeGeneration && activeMic === mic) reportCaptureSettings()
    if (recovery && activeMic === mic) reportAudioDevice('input_reopened')
  } catch (error) {
    if (activeMic === mic) inputMissing = true
    throw error
  } finally {
    await previousMic?.stop().catch(() => {})
  }
}

export async function startGlobalLiveVoiceCall(input: StartGlobalLiveVoiceInput): Promise<void> {
  const uiText = input.uiText ?? ((s: string) => s)
  if (currentSnapshot.active && currentSnapshot.status !== 'ended' && currentSnapshot.status !== 'error'
    && currentSnapshot.sessionId !== input.sessionId && !input.forceReplace) {
    const activeSessionId = currentSnapshot.sessionId
    const activeOwnerLabel = currentSnapshot.secretary?.name
      || (activeSessionId ? useWorkbenchStore.getState().sessions.find(s => s.id === activeSessionId)?.title : null)
      || uiText('当前通话会话')
    pendingConflictNextInput = input
    input.onConflict?.(currentSnapshot.callId, activeSessionId)
    updateSnapshot({
      pendingConflictPrompt: {
        activeCallId: currentSnapshot.callId,
        activeSessionId,
        activeOwnerLabel,
        activeIsSecretary: Boolean(currentSnapshot.secretary),
      },
    })
    return
  }
  activeUiText = uiText
  pendingConflictNextInput = null
  if (currentSnapshot.pendingConflictPrompt) {
    updateSnapshot({ pendingConflictPrompt: null })
  }

  if (
    currentSnapshot.active
    && currentSnapshot.sessionId !== null
    && currentSnapshot.sessionId === input.sessionId
    && currentSnapshot.status !== 'error'
    && currentSnapshot.status !== 'ended'
  ) {
    updateSnapshot({ collapsed: !currentSnapshot.collapsed })
    return
  }

  const gen = ++activeGeneration
  cancelPendingAdminPrompt()

  if (
    !input.secretary?.invitationId
    && typeof window !== 'undefined'
    && typeof window.workbench?.computerUseGetState === 'function'
    && typeof window.workbench?.computerUseControl === 'function'
  ) {
    const cuState = await window.workbench.computerUseGetState().catch(() => null)
    if (gen !== activeGeneration) return
    if (
      cuState
      && cuState.supported
      && cuState.pluginReady
      && cuState.elevationSupported
      && !cuState.elevated
    ) {
      const shouldProceed = await new Promise<boolean>((resolve) => {
        pendingAdminDecisionResolver = resolve
        updateSnapshot({
          pendingAdminPrompt: {
            needsUpdate: Boolean(cuState.elevationInstalled),
            busy: false,
            errorMessage: null,
          },
        })
      })
      if (!shouldProceed || gen !== activeGeneration) return
    }
  }

  claimExclusiveVoicePlayback()
  await teardownActiveSessionResources(true)
  await hydrateVoicePersonalPreferencesFromHost()
  if (gen !== activeGeneration) return

  const configuredMicDevice = getVoicePersonalPreferences().microphoneDeviceId || 'default'
  const preservedInputDevice = currentSnapshot.selectedInputDeviceId && currentSnapshot.selectedInputDeviceId !== 'default'
    ? currentSnapshot.selectedInputDeviceId
    : configuredMicDevice
  const preservedOutputDevice = currentSnapshot.selectedOutputDeviceId || 'default'

  const attempt = input.secretary ? input.secretary.invitationId ?? crypto.randomUUID() : undefined
  updateSnapshot({
    ...INITIAL_SNAPSHOT,
    secretaryAttemptId:attempt,
    active: true,
    sessionId: input.sessionId,
    workspacePath: input.workspacePath ?? null,
    status: 'connecting',
    secretary: input.secretary,
    selectedInputDeviceId: preservedInputDevice,
    selectedOutputDeviceId: preservedOutputDevice,
  })

  const player = new GaplessPcmPlayer()
  if (preservedOutputDevice !== 'default') {
    void player.setSinkId(preservedOutputDevice)
  }
  activePlayer = player
  ensureBackgroundTurnPersistSync()

  const bufferedEarlyEvents: LiveVoiceEventDto[] = []
  const offCommand = typeof window !== 'undefined' && window.workbench?.onLiveIslandCommand?.(action => {
    if (!('callId' in action) || action.callId !== activeCallId) return
    if (action.type === 'toggle-mic') toggleLiveVoiceMicMute()
    if (action.type === 'toggle-speaker') toggleLiveVoiceSpeakerMute()
    if (action.type === 'hangup') void hangupGlobalLiveVoiceCall()
    if (action.type === 'stop-video') {
      updateSnapshot({ voiceVideoRequest: null, videoPickerRequestNonce: 0 })
      void selectLiveVideoSource(null)
    }
    if (action.type === 'request-video' && action.voiceToken) {
      if (currentSnapshot.videoAvailable === false) return
      const requestCallId = action.callId
      const requestPayload = action.request
      const token = action.voiceToken
      void (async () => {
        try {
          const list = await listLiveVideoSourceChoices(requestCallId, activeUiText)
          if (gen !== activeGeneration || activeCallId !== requestCallId || currentSnapshot.closingByAssistant) return
          const source = matchLiveVideoSource(requestPayload, list)
          if (source) {
            await selectLiveVideoSource(source, token)
            if (gen === activeGeneration && activeCallId === requestCallId) {
              updateSnapshot({ voiceVideoRequest: null })
            }
            return
          }
        } catch {
          // Ambiguous target, OS permission, or transient activation required.
        }
        if (gen !== activeGeneration || activeCallId !== requestCallId || currentSnapshot.closingByAssistant) return
        void window.workbench?.controlLiveIsland?.({
          type: 'focus-owner-session',
          sessionId: currentSnapshot.sessionId ?? '',
        })
        updateSnapshot({
          collapsed: false,
          voiceVideoRequest: { type: 'request-video', callId: requestCallId, request: requestPayload },
          videoPickerRequestNonce: (currentSnapshot.videoPickerRequestNonce ?? 0) + 1,
        })
      })()
      return
    }
    if (action.type === 'open-video-picker' || action.type === 'request-video') {
      if (currentSnapshot.videoAvailable === false) return
      updateSnapshot({
        collapsed: false,
        voiceVideoRequest: action.type === 'request-video' ? action : null,
        videoPickerRequestNonce: (currentSnapshot.videoPickerRequestNonce ?? 0) + 1,
      })
    }
  })
  activeEventUnsubscribe = typeof window !== 'undefined' && typeof window.workbench?.onLiveVoiceEvent === 'function'
    ? window.workbench.onLiveVoiceEvent((event: LiveVoiceEventDto) => {
        if (event.type === 'status' && event.endedAt !== undefined) {
          const tracked = backgroundFlushByCallId.get(event.callId)
          if (tracked) tracked.sawEnded = true
        }
        if (gen !== activeGeneration) {
          // stopLiveVoiceCall may seal the last WebRTC turn during teardown.
          if (event.callId === activeRecordingCallId && (event.type === 'turn_sealed' || event.type === 'turn_persisted')) {
            applyLiveEvent(activeGeneration, event)
          }
          return
        }
        if (!activeCallId) {
          bufferedEarlyEvents.push(event)
          return
        }
        handleIncomingLiveEvent(gen, event)
      })
    : null

  if (offCommand) {
    const off = activeEventUnsubscribe
    activeEventUnsubscribe = () => { offCommand(); off?.() }
  }
  try {
    if (typeof window === 'undefined' || typeof window.workbench?.startLiveVoiceCall !== 'function') {
      throw new Error(uiText('当前环境未挂载 Live 实时语音服务。'))
    }

    const hadSessionBeforeEnsure = Boolean(input.sessionId)
    let boundSessionId = input.sessionId
    if (input.ensureSession) {
      boundSessionId = (await input.ensureSession()) ?? boundSessionId
    }
    const createdProvisional = Boolean(
      !hadSessionBeforeEnsure
      && boundSessionId
      && selectSessionDraft(useWorkbenchStore.getState(), boundSessionId),
    )
    if (gen !== activeGeneration) {
      if (createdProvisional) await abortEmptyProvisionalCallSession(boundSessionId)
      return
    }
    activeCallCreatedProvisional = createdProvisional
    activeCallProvisionalSessionId = createdProvisional ? boundSessionId : null
    activeCallHadMeaningfulActivity = false
    if (boundSessionId !== currentSnapshot.sessionId) {
      updateSnapshot({ sessionId: boundSessionId })
    }

    const sessionAgentRoute = input.sessionAgentRoute
      ?? (input.secretary && boundSessionId ? sessionSpeedHint(boundSessionId) : undefined)
    const dialing = attempt ?? crypto.randomUUID()
    pendingCallAttempt = dialing
    const started = await window.workbench.startLiveVoiceCall({
      ...(input.callChoice ? { callChoice: input.callChoice } : {}),
      ...(input.forceReplace ? { forceReplace: true } : {}),
      ...(attempt ? { secretaryAttemptId: attempt } : { callAttemptId: dialing }),
      sessionId: boundSessionId,
      ...(input.openingMessage ? { openingMessage: input.openingMessage } : {}),
      ...(input.voice ? { voice: input.voice } : {}),
      workspacePath: input.workspacePath ?? undefined,
      ...(sessionAgentRoute ? { sessionAgentRoute } : {}),
    })
    if (gen !== activeGeneration) {
      if (started.ok && started.callId) {
        await window.workbench.stopLiveVoiceCall?.({ callId: started.callId }).catch(() => {})
      }
      if (createdProvisional) await abortEmptyProvisionalCallSession(boundSessionId)
      return
    }

    if (pendingCallAttempt === dialing) pendingCallAttempt = undefined
    if (started.reasonCode === 'call_cancelled') {
      await hangupGlobalLiveVoiceCall()
      return
    }
    if (started.reasonCode === 'call_lease_conflict') {
      if (createdProvisional && !activeCallHadMeaningfulActivity) {
        activeCallCreatedProvisional = false
        activeCallProvisionalSessionId = null
        await abortEmptyProvisionalCallSession(boundSessionId)
      }
      await teardownActiveSessionResources(false)
      const activeSessionId = started.activeOwner?.sessionId ?? null
      const activeOwnerLabel = started.activeOwner?.actorLabel
        || (activeSessionId ? useWorkbenchStore.getState().sessions.find(s => s.id === activeSessionId)?.title : null)
        || uiText('当前通话会话')
      pendingConflictNextInput = input
      input.onConflict?.(started.callId ?? null, activeSessionId)
      updateSnapshot({
        ...INITIAL_SNAPSHOT,
        pendingConflictPrompt: {
          activeCallId: started.callId ?? null,
          activeSessionId,
          activeOwnerLabel,
          activeIsSecretary: started.activeOwner?.actorKind === 'secretary',
        },
      })
      return
    }
    if (!started.ok || !started.callId) {
      if (started.reasonCode === 'live_voice_route_changed') void hydrateVoicePersonalPreferencesFromHost(true)
      if (createdProvisional && !activeCallHadMeaningfulActivity) {
        activeCallCreatedProvisional = false
        activeCallProvisionalSessionId = null
        await abortEmptyProvisionalCallSession(boundSessionId)
      }
      updateSnapshot({
        status: 'error',
        errorReasonCode: started.reasonCode,
        errorMessage: started.error ?? uiText('无法启动实时语音通话。'),
      })
      return
    }

    activeCallId = started.callId
    activeRecordingCallId = started.callId
    activeRecordingSessionId = boundSessionId
    activeRecordingScope = resolveLiveVoiceRecordingScope(
      started.recordingScope,
      DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
    )
    activeRecordingMode = resolveLiveVoiceRecordingMode(
      started.recordingMode,
      DEFAULT_LIVE_VOICE_RECORDING_MODE,
    )
    activeInputSampleRate = started.inputSampleRate ?? 16_000

    if (activeRecordingMode !== 'transcript_only') {
      player.startCallRecording(activeRecordingScope)
    }
    if (!started.model?.startsWith('gpt-live-')) {
      player.preparePlayback(started.callId, () => {
        if (gen !== activeGeneration || !activeCallId || activeVideo?.usesRtc) return
        if (currentSnapshot.status !== 'speaking') updateSnapshot({ status: 'speaking' })
      })
    }

    const videoAvailable = started.provider !== 'meta_muse'
      && (!isRealtimeChannel(started.provider) || !!realtimeModel(started.provider, started.model ?? '')?.video)
    updateSnapshot({
      videoAvailable,
      callId: started.callId,
      channelBadge: formatChannelBadge(started.channelId, started.model, started.voice),
      provider: started.provider,
      status: 'listening',
      startedAt: Date.now(),
      elapsedSeconds: 0,
    })

    for (const early of bufferedEarlyEvents.splice(0)) {
      handleIncomingLiveEvent(gen, early)
    }

    if (gen !== activeGeneration) return
    startOutputLevelAndClockTicker(gen)
    if (started.provider && videoAvailable && started.model && typeof window.workbench.liveVoiceMedia === 'function') {
      activeVideo = new LiveVideoSession({
        recording: started.recordVideo && boundSessionId && activeRecordingMode !== 'transcript_only'
          ? { sessionId: boundSessionId, callId: started.callId, startedAt: currentSnapshot.startedAt ?? Date.now(), mode: activeRecordingMode }
          : undefined,
        callId: started.callId, provider: started.provider, model: started.model, duplexRtc: started.duplexRtc,
        mixShare: stream => { if (gen === activeGeneration) activeMic?.mixShare?.(stream) },
        changed: change => { if (gen === activeGeneration) updateSnapshot({ ...change, shareAudioWindowId: undefined }) },
        badge: model => {
          if (gen !== activeGeneration || !model.trim()) return
          const channelBadge = formatChannelBadge(started.channelId, model, started.voice)
          if (channelBadge === currentSnapshot.channelBadge) return
          // Finish pending speech on the old route before showing the confirmed switch.
          flushTranscript()
          updateSnapshot({ channelBadge, pendingModelSwitch: model })
        },
        playback: stream => player.attachRemoteStream(stream),
        inputIssue: issue => {
          if (gen !== activeGeneration || currentSnapshot.closingByAssistant || currentSnapshot.muted || inputMissing) return
          const previous = currentSnapshot.micIssue
          if (previous === issue || (previous && previous !== 'weak' && previous !== 'stalled')) return
          if (issue) {
            reportAudioDevice(issue === 'weak' ? 'input_weak' : 'input_stalled')
            reportCaptureSettings()
          }
          updateSnapshot({ micIssue: issue })
        },
        finished: () => scheduleAssistantHangupDrain(gen),
        failed: () => { if (gen === activeGeneration) void hangupGlobalLiveVoiceCall() },
      })
    }
    await openMicForActiveCall(gen, preservedInputDevice, false)
    if (gen !== activeGeneration) return
    if (input.requestedVideo && activeVideo && activeCallId === started.callId && !currentSnapshot.closingByAssistant) {
      updateSnapshot({ collapsed: false, videoPickerRequestNonce: (currentSnapshot.videoPickerRequestNonce ?? 0) + 1,
        voiceVideoRequest: { type: 'request-video', callId: started.callId, request: input.requestedVideo } })
    }

    await refreshLiveVoiceAudioDevices()
    if (gen === activeGeneration && typeof navigator !== 'undefined' && typeof navigator.mediaDevices?.addEventListener === 'function') {
      const onDeviceChange = () => {
        void refreshLiveVoiceAudioDevices()
      }
      navigator.mediaDevices.addEventListener('devicechange', onDeviceChange)
      deviceChangeCleanup = () => {
        navigator.mediaDevices?.removeEventListener?.('devicechange', onDeviceChange)
      }
    }
  } catch (err) {
    if (gen !== activeGeneration) return
    if (input.secretary && activeCallId) {
      const failed=activeCallId
      activeCallId=null
      await window.workbench.stopLiveVoiceCall({callId:failed,secretaryError:err instanceof Error ? err.message : String(err)}).catch(()=>{})
    }
    if (gen !== activeGeneration) return
    await teardownActiveSessionResources(true)
    if (gen !== activeGeneration) return
    updateSnapshot({
      status: 'error',
      errorMessage: err instanceof Error ? err.message : String(err),
    })
  }
}

export async function resolveLiveVoiceConflictPrompt(
  decision: 'switch' | 'replace' | 'cancel',
  onJumpToSession?: (sessionId: string | null) => void,
): Promise<void> {
  const prompt = currentSnapshot.pendingConflictPrompt
  const nextInput = pendingConflictNextInput
  pendingConflictNextInput = null
  if (!prompt) return
  updateSnapshot({ pendingConflictPrompt: null })
  if (decision === 'switch') {
    updateSnapshot({ collapsed: false })
    onJumpToSession?.(prompt.activeSessionId)
    return
  }
  if (decision === 'replace' && nextInput) {
    await startGlobalLiveVoiceCall({ ...nextInput, forceReplace: true })
  }
}

export async function hangupGlobalLiveVoiceCall(): Promise<void> {
  activeGeneration += 1
  cancelPendingAdminPrompt()
  pendingConflictNextInput = null
  const closingCallId = activeRecordingCallId ?? activeCallId ?? currentSnapshot.callId
  const closingSessionId = activeRecordingSessionId ?? currentSnapshot.sessionId
  if (closingCallId && closingSessionId && currentSnapshot.active) {
    settlingSessionByCallId.set(closingCallId, closingSessionId)
  }
  activePlayer?.setMuted(true)
  if (currentSnapshot !== INITIAL_SNAPSHOT) {
    updateSnapshot(INITIAL_SNAPSHOT)
  } else if (closingCallId && closingSessionId) {
    notifySubscribers()
  }
  await teardownActiveSessionResources(true)
}

export function interruptGlobalLiveVoiceCall(): void {
  if (!currentSnapshot.active) return
  if (activeCallId && typeof window !== 'undefined' && typeof window.workbench?.interruptLiveVoiceCall === 'function') {
    void window.workbench.interruptLiveVoiceCall({ callId: activeCallId })
  }
  activePlayer?.flush()
  updateSnapshot({
    status: 'listening',
    outputLevel: 0,
  })
}

export function toggleLiveVoiceMicMute(): void {
  if (!currentSnapshot.active) return
  const next = !currentSnapshot.muted
  activeMic?.setMuted(next || inputMissing)
  reportAudioDevice(next ? 'mic_muted' : 'mic_unmuted')
  if (next && activeCallId && typeof window !== 'undefined' && typeof window.workbench?.endLiveVoiceAudioTurn === 'function') {
    window.workbench.endLiveVoiceAudioTurn({ callId: activeCallId })
  }
  updateSnapshot({
    muted: next,
    ...(next && (currentSnapshot.micIssue === 'weak' || currentSnapshot.micIssue === 'stalled') && { micIssue: null }),
    ...(next ? { micLevel: 0 } : {}),
  })
}

export function toggleLiveVoiceSpeakerMute(): void {
  if (!currentSnapshot.active) return
  const next = !currentSnapshot.speakerMuted
  activePlayer?.setMuted(next || outputMissing)
  updateSnapshot({
    speakerMuted: next,
    ...(next ? { outputLevel: 0 } : {}),
  })
}

export function setLiveVoiceCollapsed(collapsed: boolean): void {
  if (!currentSnapshot.active || currentSnapshot.collapsed === collapsed) return
  updateSnapshot({ collapsed })
}

export async function selectLiveVoiceInputDevice(deviceId: string): Promise<void> {
  const normalized = deviceId || 'default'
  const previousDeviceId = currentSnapshot.selectedInputDeviceId
  if (!currentSnapshot.active || !activeCallId || currentSnapshot.closingByAssistant) {
    updateSnapshot({ selectedInputDeviceId: normalized, errorMessage: null })
    publishVoicePersonalPreferences({ microphoneDeviceId: normalized })
    if (typeof window !== 'undefined' && typeof window.workbench?.setModalitySettings === 'function') {
      void window.workbench.setModalitySettings({
        voice: { microphoneDeviceId: normalized === 'default' ? null : normalized },
      }).catch(() => {})
    }
    return
  }
  const gen = activeGeneration
  deviceScan++
  updateSnapshot({ selectedInputDeviceId: normalized, errorMessage: null })
  try {
    await openMicForActiveCall(gen, normalized, currentSnapshot.muted)
    if (gen === activeGeneration && currentSnapshot.selectedInputDeviceId === normalized) {
      if (previousDeviceId !== normalized) reportAudioDevice('input_changed')
      publishVoicePersonalPreferences({ microphoneDeviceId: normalized })
      if (typeof window !== 'undefined' && typeof window.workbench?.setModalitySettings === 'function') {
        void window.workbench.setModalitySettings({
          voice: { microphoneDeviceId: normalized === 'default' ? null : normalized },
        }).catch(() => {})
      }
    }
  } catch (err) {
    if (gen === activeGeneration && currentSnapshot.selectedInputDeviceId === normalized) {
      reportAudioDevice('input_failed')
      updateSnapshot({
        selectedInputDeviceId: previousDeviceId,
        errorMessage: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

export async function selectLiveVoiceOutputDevice(deviceId: string): Promise<void> {
  const normalized = deviceId || 'default'
  const prevOutputLabel = resolveKnownDeviceLabel(
    currentSnapshot.outputDevices,
    currentSnapshot.selectedOutputDeviceId,
    activeUiText('默认扬声器'),
  )
  const nextOutputLabel = resolveKnownDeviceLabel(
    currentSnapshot.outputDevices,
    normalized,
    activeUiText('默认扬声器'),
  )
  const gen = activeGeneration
  updateSnapshot({ selectedOutputDeviceId: normalized })
  await bindOutputDevice(normalized)
  if (gen !== activeGeneration || currentSnapshot.selectedOutputDeviceId !== normalized) return
  if (
    currentSnapshot.active
    && activeCallId
    && !currentSnapshot.closingByAssistant
    && !inputMissing
    && isPersonalAudioEndpointLabel(prevOutputLabel) !== isPersonalAudioEndpointLabel(nextOutputLabel)
  ) {
    const activeTrackLabel = activeMic?.getStream?.()?.getAudioTracks?.()[0]?.label
    const micKind = classifyMicrophoneDeviceKind(activeTrackLabel)
    if (micKind !== 'headset' && micKind !== 'virtual') {
      await openMicForActiveCall(
        activeGeneration,
        currentSnapshot.selectedInputDeviceId,
        currentSnapshot.muted,
      ).catch(() => {})
    }
  }
}

export async function resetGlobalLiveVoiceForTesting(): Promise<void> {
  await hangupGlobalLiveVoiceCall()
  for (const state of backgroundFlushByCallId.values()) {
    if (state.timer !== null) clearTimeout(state.timer)
  }
  backgroundFlushByCallId.clear()
  if (settlingSessionByCallId.size > 0) {
    settlingSessionByCallId.clear()
    notifySubscribers()
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

let hostVisible = false
let inPageWatch: LiveIslandWatch | null = null
let desktopLabel = ''
let desktopSession: string | null = null
let unsubscribeIsland: (() => void) | undefined
const hostListeners = new Set<() => void>()
function subscribeHost(listener: () => void) {
  hostListeners.add(listener)
  if (hostListeners.size === 1 && typeof window !== 'undefined') {
    let disposed = false
    let received = false
    const update = (state: LiveIslandSnapshot) => {
      if (disposed) return
      received = true
      const watch = state.hostVisible ? null : state.watch
      const desktop = state.desktopControl
      const label = state.phase === 'paused' ? '已暂停'
        : state.phase === 'compacting' ? '正在压缩上下文'
        : state.phase !== 'working' || desktop?.waitingForInput ? ''
        : desktop?.scrolling ? desktop.activeStepTitle || '正在滚动' : desktop?.waitingForScene ? '等待画面' : ''
      const session = state.phase === 'compacting' ? state.call?.owner.sessionId ?? null : desktop?.rootSessionId ?? null
      if (hostVisible === state.hostVisible && inPageWatch?.watchId === watch?.watchId
        && desktopLabel === label && desktopSession === session) return
      desktopLabel = label
      desktopSession = session
      hostVisible = state.hostVisible === true
      inPageWatch = watch
      for (const notify of hostListeners) notify()
    }
    const off = window.workbench?.onLiveIslandStateChanged?.(update)
    void window.workbench?.getLiveIslandState?.().then(state => { if (!received) update(state) }).catch(() => {})
    unsubscribeIsland = () => { disposed = true; off?.(); hostVisible = false; inPageWatch = null; desktopLabel = ''; desktopSession = null }
  }
  return () => {
    hostListeners.delete(listener)
    if (!hostListeners.size) unsubscribeIsland?.()
  }
}

export function hasHostLiveDynamicIsland() { return hostVisible }

export function useHostLiveDynamicIsland() {
  return useSyncExternalStore(subscribeHost, hasHostLiveDynamicIsland, () => false)
}

export function useInPageLiveWatch() {
  return useSyncExternalStore(subscribeHost, () => inPageWatch, () => null)
}

export function useLiveDesktopLabel(sessionId: string | null) {
  return useSyncExternalStore(subscribeHost, () => sessionId && sessionId === desktopSession ? desktopLabel : '', () => '')
}

export function getLiveVoiceRuntimeSnapshot(): LiveVoiceRuntimeSnapshot {
  return currentSnapshot
}

function getSnapshot(): LiveVoiceRuntimeSnapshot {
  return currentSnapshot
}

export function useLiveVoiceSnapshot(): LiveVoiceRuntimeSnapshot {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

export function useIsSessionInLiveVoice(sessionId: string | null | undefined): boolean {
  const snapshot = useLiveVoiceSnapshot()
  return Boolean(
    snapshot.active
    && sessionId
    && snapshot.sessionId === sessionId
    && snapshot.status !== 'ended'
    && snapshot.status !== 'error',
  )
}

export function useActiveLiveVoiceCallIdForSession(sessionId: string | null | undefined): string | null {
  return useSyncExternalStore(
    subscribe,
    () => {
      if (
        currentSnapshot.active
        && sessionId
        && currentSnapshot.sessionId === sessionId
        && currentSnapshot.status !== 'ended'
      ) {
        return currentSnapshot.callId
      }
      if (sessionId) {
        for (const [settlingCallId, settlingSessionId] of settlingSessionByCallId) {
          if (settlingSessionId === sessionId) return settlingCallId
        }
      }
      return null
    },
    () => null,
  )
}
