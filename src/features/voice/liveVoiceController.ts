// SPDX-License-Identifier: MPL-2.0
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
  type LiveVoiceStatus,
} from '@shared/contracts/modalityRouting'
import { useWorkbenchStore } from '@/store'
import { mergeAuthoritativeSessionHistoryPageMessages } from '@/hooks/workbenchBridgeSupport'
import { workbenchStorePersistence } from '@/store/workbenchStorePersistence'
import {
  GaplessPcmPlayer,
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
  readonly role: 'user' | 'assistant'
  readonly text: string
  readonly final: boolean
}

export interface LiveVoiceActiveTool {
  readonly callKey: string
  readonly toolName: string
  readonly status: 'running' | 'completed' | 'failed'
}

export interface LiveVoiceRuntimeSnapshot {
  readonly secretaryAttemptId?: string
  readonly secretary?: StartGlobalLiveVoiceInput['secretary']
  readonly active: boolean
  readonly callId: string | null
  readonly sessionId: string | null
  readonly workspacePath: string | null
  readonly status: LiveVoiceStatus
  readonly closingByAssistant: boolean
  readonly channelBadge: string
  readonly errorReasonCode?: string
  readonly errorMessage: string | null
  readonly collapsed: boolean
  readonly muted: boolean
  readonly speakerMuted: boolean
  readonly micLevel: number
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
  active: false,
  callId: null,
  sessionId: null,
  workspacePath: null,
  status: 'ended',
  closingByAssistant: false,
  channelBadge: '',
  errorMessage: null,
  collapsed: false,
  muted: false,
  speakerMuted: false,
  micLevel: 0,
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
let openUserSpeechSpan: RecordedAudioSpan | null = null
let lastUserPeakSampleMs = -1_000
const sealedUserSpeechSpans: RecordedAudioSpan[] = []
const recordedTurnSpans: LiveVoiceRecordingSpanDto[] = []
const sealedTurnSpanIndices = new Set<number>()
let nextFallbackTurnIndex = 0
let activeInputSampleRate = 16_000
let activeMic: LivePcmMicController | null = null
let activePlayer: GaplessPcmPlayer | null = null
let activeEventUnsubscribe: (() => void) | null = null
let latePersistHookedSubscribeFn: unknown = null
let latePersistUnsubscribe: (() => void) | null = null
let activeMeterTimer: ReturnType<typeof setInterval> | null = null
let activeHangupDrainTimer: ReturnType<typeof setTimeout> | null = null
let deviceChangeCleanup: (() => void) | null = null
let activeUiText: (key: string) => string = (s) => s

function resetCallRecordingTrackers(): void {
  activeRecordingCallId = null
  activeRecordingSessionId = null
  activeRecordingScope = DEFAULT_LIVE_VOICE_RECORDING_SCOPE
  activeRecordingMode = DEFAULT_LIVE_VOICE_RECORDING_MODE
  openUserSpeechSpan = null
  lastUserPeakSampleMs = -1_000
  sealedUserSpeechSpans.length = 0
  recordedTurnSpans.length = 0
  sealedTurnSpanIndices.clear()
  nextFallbackTurnIndex = 0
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
): void {
  const turnIndex = typeof rawTurnIndex === 'number' && Number.isSafeInteger(rawTurnIndex) && rawTurnIndex >= 0
    ? rawTurnIndex
    : nextFallbackTurnIndex++
  if (turnIndex >= nextFallbackTurnIndex) {
    nextFallbackTurnIndex = turnIndex + 1
  }
  if (sealedTurnSpanIndices.has(turnIndex)) return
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
    const assistantSpan = activePlayer?.consumeAssistantSpan() ?? null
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
    if (event.type === 'turn_persisted' && event.callId !== activeCallId && event.callId !== activeRecordingCallId) {
      void syncPersistedTurnToStore(event.sessionId).catch(() => {})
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
  const label = channelId === 'google-vertex'
    ? 'Google Vertex AI Live'
    : channelId === 'google'
      ? 'Google Gemini Live'
      : channelId === 'openai'
        ? 'OpenAI Realtime'
        : channelId ?? ''
  return [label, model, voice].filter(Boolean).join(' · ')
}

function updateSnapshot(patch: Partial<LiveVoiceRuntimeSnapshot>): void {
  const next: LiveVoiceRuntimeSnapshot = Object.freeze({
    ...currentSnapshot,
    ...patch,
  })
  currentSnapshot = next
  for (const listener of [...listeners]) {
    listener()
  }
}

function clearTimers(): void {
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
  sealOpenUserSpeechSpan()
  activePlayer?.attachRecordingMicStream(null)
  const mic = activeMic
  activeMic = null
  if (mic) {
    await mic.stop().catch(() => {})
  }
}

let pendingSecretaryAttempt: string | undefined
let pendingTeardown: Promise<void> | undefined

function teardownActiveSessionResources(stopBackend: boolean): Promise<void> {
  pendingTeardown ??= releaseActiveSessionResources(stopBackend).finally(() => { pendingTeardown = undefined })
  return pendingTeardown
}

async function releaseActiveSessionResources(stopBackend: boolean): Promise<void> {
  clearTimers()
  deviceChangeCleanup?.()
  deviceChangeCleanup = null

  const callIdToStop = activeCallId ?? pendingSecretaryAttempt
  pendingSecretaryAttempt = undefined
  const recordingCallId = activeRecordingCallId
  const recordingSessionId = activeRecordingSessionId
  const recordingMode = activeRecordingMode
  const player = activePlayer

  await stopActiveMicOnly()

  if (stopBackend && callIdToStop && typeof window !== 'undefined' && typeof window.workbench?.stopLiveVoiceCall === 'function') {
    await window.workbench.stopLiveVoiceCall({ callId: callIdToStop }).catch(() => {})
  }

  activeCallId = null
  activeEventUnsubscribe?.()
  activeEventUnsubscribe = null

  const finalizedRecording = player ? await player.stopCallRecording().catch(() => null) : null
  const spansSnapshot = [...recordedTurnSpans]
  resetCallRecordingTrackers()

  player?.dispose()
  activePlayer = null

  if (
    finalizedRecording
    && recordingCallId
    && recordingSessionId
    && recordingMode !== 'transcript_only'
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
    const nextOut = activePlayer ? Number(activePlayer.getOutputLevel().toFixed(3)) : 0
    const nextElapsed = currentSnapshot.startedAt
      ? Math.max(0, Math.floor((Date.now() - currentSnapshot.startedAt) / 1000))
      : 0
    const isActuallyPlaying = activePlayer?.isPlaying() ?? false
    const nextStatus = currentSnapshot.closingByAssistant
      ? currentSnapshot.status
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

export async function syncPersistedTurnToStore(sessionId: string): Promise<void> {
  if (!sessionId || typeof window === 'undefined') return
  if (typeof window.workbench?.loadMessagePage === 'function') {
    const page = await window.workbench.loadMessagePage({ sessionId })
    const latest = useWorkbenchStore.getState()
    const history = latest.messageHistoryBySession[sessionId]
    if ((history?.historyRevision ?? -1) <= page.historyRevision) {
      const current = latest.currentSessionId === sessionId
        ? latest.messages
        : latest.messagesBySession[sessionId] ?? []
      const merged = mergeAuthoritativeSessionHistoryPageMessages(current, page.messages, page)
      const retainedPrefix = history && current[0]?.id === merged[0]?.id
      latest.setMessagesForSession(sessionId, merged, {
        ...workbenchStorePersistence.createMessageHistoryPageState(
          merged,
          retainedPrefix ? history.hasMore : page.hasMore,
          page,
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

function scheduleAssistantHangupDrain(gen: number): void {
  if (gen !== activeGeneration || activeHangupDrainTimer !== null) return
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
  const waitMs = Math.min(12_000, Math.ceil(remainingMs) + 120)
  activeHangupDrainTimer = setTimeout(() => {
    activeHangupDrainTimer = null
    if (gen !== activeGeneration) return
    void hangupGlobalLiveVoiceCall()
  }, waitMs)
}

function handleIncomingLiveEvent(gen: number, event: LiveVoiceEventDto): void {
  if (gen !== activeGeneration) return
  const expectedCallId = activeCallId ?? activeRecordingCallId
  if (!expectedCallId || event.callId !== expectedCallId) return

  if (event.type === 'turn_sealed') {
    captureTurnAudioSpans(event.turnIndex, event.userText, event.assistantText)
    return
  }

  if (event.type === 'turn_persisted') {
    captureTurnAudioSpans(event.turnIndex, event.userText, event.assistantText)
    if (!currentSnapshot.active) {
      void syncPersistedTurnToStore(event.sessionId).catch(() => {})
    }
    return
  }

  if (!activeCallId || event.callId !== activeCallId) return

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
    })
    return
  }

  if (event.type === 'interrupted') {
    if (activePlayer?.isRecording()) {
      const cutMs = activePlayer.getRecordingElapsedMs()
      for (let i = recordedTurnSpans.length - 1; i >= 0; i -= 1) {
        const span = recordedTurnSpans[i]!
        if (span.role === 'assistant') {
          if (span.endMs > cutMs && cutMs > span.startMs) {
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
    activePlayer?.flush()
    updateSnapshot({ outputLevel: 0 })
    return
  }

  if (event.type === 'audio_out') {
    sealOpenUserSpeechSpan()
    activePlayer?.enqueuePcm16Base64(event.pcmBase64, event.sampleRate)
    const immediateOut = activePlayer ? Number(activePlayer.getOutputLevel().toFixed(3)) : 0
    updateSnapshot({
      status: 'speaking',
      outputLevel: immediateOut,
    })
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
    if (event.role === 'user' && event.final) {
      sealOpenUserSpeechSpan()
    }
    const prev = currentSnapshot.entries
    const next = [...prev]
    const lastIdx = next.length - 1
    if (lastIdx >= 0 && next[lastIdx]!.role === event.role && !next[lastIdx]!.final) {
      next[lastIdx] = {
        ...next[lastIdx]!,
        text: event.text,
        final: event.final,
      }
    } else {
      next.push({
        id: event.itemId ?? `${event.role}-${Date.now()}-${next.length}`,
        role: event.role,
        text: event.text,
        final: event.final,
      })
    }
    // Retain up to 40 recent entries in active memory so long calls remain lightweight.
    const bounded = next.length > 40 ? next.slice(next.length - 40) : next
    updateSnapshot({ entries: bounded })
  }
}

export async function refreshLiveVoiceAudioDevices(): Promise<void> {
  if (!currentSnapshot.active) return
  const { inputs, outputs } = await listAudioMediaDevices(activeUiText)
  if (!currentSnapshot.active) return
  const validInput = inputs.some((d) => d.deviceId === currentSnapshot.selectedInputDeviceId)
    ? currentSnapshot.selectedInputDeviceId
    : inputs[0]?.deviceId ?? 'default'
  const validOutput = outputs.some((d) => d.deviceId === currentSnapshot.selectedOutputDeviceId)
    ? currentSnapshot.selectedOutputDeviceId
    : outputs[0]?.deviceId ?? 'default'
  updateSnapshot({
    inputDevices: inputs,
    outputDevices: outputs,
    selectedInputDeviceId: validInput,
    selectedOutputDeviceId: validOutput,
  })
}

async function openMicForActiveCall(gen: number, deviceId: string, muted: boolean): Promise<void> {
  if (gen !== activeGeneration || !currentSnapshot.active) return
  const mic = await startLivePcmMicStream({
    targetSampleRate: activeInputSampleRate,
    deviceId,
    initialMuted: muted,
    onChunk: (pcmBase64, rate) => {
      if (gen !== activeGeneration || !activeCallId || currentSnapshot.closingByAssistant) return
      window.workbench?.sendLiveVoiceAudio?.({
        callId: activeCallId,
        pcmBase64,
        sampleRate: rate,
      })
    },
    onLevel: (rms) => {
      if (gen !== activeGeneration || !currentSnapshot.active) return
      if (rms >= 0.035 && activePlayer?.isRecording()) {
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
  if (gen !== activeGeneration || !currentSnapshot.active) {
    await mic.stop().catch(() => {})
    return
  }
  const previousMic = activeMic
  sealOpenUserSpeechSpan()
  activeMic = mic
  activePlayer?.attachRecordingMicStream(mic.getStream?.() ?? null)
  if (previousMic) {
    await previousMic.stop().catch(() => {})
  }
}

export async function startGlobalLiveVoiceCall(input: StartGlobalLiveVoiceInput): Promise<void> {
  const uiText = input.uiText ?? ((s: string) => s)
  activeUiText = uiText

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
  activeEventUnsubscribe = typeof window !== 'undefined' && typeof window.workbench?.onLiveVoiceEvent === 'function'
    ? window.workbench.onLiveVoiceEvent((event: LiveVoiceEventDto) => {
        if (gen !== activeGeneration) return
        if (!activeCallId) {
          bufferedEarlyEvents.push(event)
          return
        }
        handleIncomingLiveEvent(gen, event)
      })
    : null

  try {
    if (typeof window === 'undefined' || typeof window.workbench?.startLiveVoiceCall !== 'function') {
      throw new Error(uiText('当前环境未挂载 Live 实时语音服务。'))
    }

    let boundSessionId = input.sessionId
    if (input.ensureSession) {
      boundSessionId = (await input.ensureSession()) ?? boundSessionId
    }
    if (gen !== activeGeneration) return
    if (boundSessionId !== currentSnapshot.sessionId) {
      updateSnapshot({ sessionId: boundSessionId })
    }

    pendingSecretaryAttempt = attempt
    const started = await window.workbench.startLiveVoiceCall({
      ...(attempt ? { secretaryAttemptId:attempt } : {}),
      sessionId: boundSessionId,
      ...(input.openingMessage ? { openingMessage: input.openingMessage } : {}),
      ...(input.voice ? { voice: input.voice } : {}),
      workspacePath: input.workspacePath ?? undefined,
      ...(input.sessionAgentRoute ? { sessionAgentRoute: input.sessionAgentRoute } : {}),
    })
    if (gen !== activeGeneration) {
      if (started.ok && started.callId) {
        await window.workbench.stopLiveVoiceCall?.({ callId: started.callId }).catch(() => {})
      }
      return
    }

    if (pendingSecretaryAttempt === attempt) pendingSecretaryAttempt = undefined
    if (!started.ok || !started.callId) {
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

    updateSnapshot({
      callId: started.callId,
      channelBadge: formatChannelBadge(started.channelId, started.model, started.voice),
      status: 'listening',
      startedAt: Date.now(),
      elapsedSeconds: 0,
    })

    for (const early of bufferedEarlyEvents.splice(0)) {
      handleIncomingLiveEvent(gen, early)
    }

    if (gen !== activeGeneration) return
    startOutputLevelAndClockTicker(gen)
    await openMicForActiveCall(gen, preservedInputDevice, false)
    if (gen !== activeGeneration) return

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
    updateSnapshot({
      status: 'error',
      errorMessage: err instanceof Error ? err.message : String(err),
    })
  }
}

export async function hangupGlobalLiveVoiceCall(): Promise<void> {
  activeGeneration += 1
  await teardownActiveSessionResources(true)
  updateSnapshot(INITIAL_SNAPSHOT)
}

export function interruptGlobalLiveVoiceCall(): void {
  if (!currentSnapshot.active) return
  activePlayer?.flush()
  if (activeCallId && typeof window !== 'undefined' && typeof window.workbench?.interruptLiveVoiceCall === 'function') {
    void window.workbench.interruptLiveVoiceCall({ callId: activeCallId })
  }
  updateSnapshot({
    status: 'listening',
    outputLevel: 0,
  })
}

export function toggleLiveVoiceMicMute(): void {
  if (!currentSnapshot.active) return
  const next = !currentSnapshot.muted
  activeMic?.setMuted(next)
  if (next && activeCallId && typeof window !== 'undefined' && typeof window.workbench?.endLiveVoiceAudioTurn === 'function') {
    window.workbench.endLiveVoiceAudioTurn({ callId: activeCallId })
  }
  updateSnapshot({
    muted: next,
    ...(next ? { micLevel: 0 } : {}),
  })
}

export function toggleLiveVoiceSpeakerMute(): void {
  if (!currentSnapshot.active) return
  const next = !currentSnapshot.speakerMuted
  activePlayer?.setMuted(next)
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
  updateSnapshot({ selectedInputDeviceId: normalized, errorMessage: null })
  try {
    await openMicForActiveCall(gen, normalized, currentSnapshot.muted)
    if (gen === activeGeneration) {
      publishVoicePersonalPreferences({ microphoneDeviceId: normalized })
      if (typeof window !== 'undefined' && typeof window.workbench?.setModalitySettings === 'function') {
        void window.workbench.setModalitySettings({
          voice: { microphoneDeviceId: normalized === 'default' ? null : normalized },
        }).catch(() => {})
      }
    }
  } catch (err) {
    if (gen === activeGeneration) {
      updateSnapshot({
        selectedInputDeviceId: previousDeviceId,
        errorMessage: err instanceof Error ? err.message : String(err),
      })
    }
  }
}

export async function selectLiveVoiceOutputDevice(deviceId: string): Promise<void> {
  const normalized = deviceId || 'default'
  updateSnapshot({ selectedOutputDeviceId: normalized })
  if (activePlayer) {
    await activePlayer.setSinkId(normalized)
  }
}

export async function resetGlobalLiveVoiceForTesting(): Promise<void> {
  await hangupGlobalLiveVoiceCall()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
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
    () =>
      currentSnapshot.active
      && sessionId
      && currentSnapshot.sessionId === sessionId
      && currentSnapshot.status !== 'ended'
        ? currentSnapshot.callId
        : null,
    () => null,
  )
}
