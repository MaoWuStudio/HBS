// SPDX-License-Identifier: MPL-2.0
import { sessionSpeedHint } from '@/features/chat/models/sessionSpeedHint'
import { isLocalLiveChannelId, type LiveVoiceSnapshot } from '@shared/contracts/voiceRouting'
import { abortEmptyProvisionalCallSession, LiveCallPersistence, LiveCallRecording, syncPersistedTurnToStore } from './liveCallPersistence'
import { createLiveCallDevices, DEFAULT_INPUT_DEVICES, DEFAULT_OUTPUT_DEVICES } from './liveCallDevices'
import { hasLiveVideoTrack, LiveVideoSession } from './liveVideoSession'
import { matchLiveVideoSource } from '@shared/live/liveIslandState'
import type { LiveVideoSource, LiveVoiceProviderId } from '@shared/contracts/voiceRouting'
import { useSyncExternalStore } from 'react'
import {
  resolveLiveTransportCapabilities,
  type LiveVoiceDelegatedTaskStatus,
  type LiveVoiceEventDto,
  type LiveVoiceSessionAgentRouteHint,
  type LiveVoiceStartRequestDto,
  type LiveVoiceStatus,
} from '@shared/contracts/modalityRouting'
import { useWorkbenchStore } from '@/store'
import { selectSessionDraft } from '@/store/sessionIndexSelectors'
import {
  GaplessPcmPlayer,
  REMOTE_SPEECH_HOLD_MS,
  type AudioDeviceOption,
} from './liveAudioBridge'
import {
  LIVE_DELEGATION_COMPLETE_CLEAR_MS,
  LIVE_HANGUP_DRAIN_PAD_MS,
  LIVE_HANGUP_REMAINING_FLOOR_MS,
  LIVE_METER_DEADBAND,
  LIVE_METER_TICK_MS,
  LIVE_TRANSCRIPT_MEMORY_LIMIT,
} from './liveCallRecordingTracker'
import { claimExclusiveVoicePlayback } from './liveVoiceRecordingPlayback'
import {
  getVoicePersonalPreferences,
  hydrateVoicePersonalPreferencesFromHost,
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

export interface LiveVoiceConflictPromptState {
  readonly activeCallId: string | null
  readonly activeSessionId: string | null
  readonly activeOwnerLabel: string
  readonly activeIsSecretary: boolean
}

export interface LiveVoiceRuntimeSnapshot extends LiveVoiceSnapshot {
  readonly pendingConflictPrompt?: LiveVoiceConflictPromptState | null
  readonly videoPickerRequestNonce?: number
  readonly voiceVideoRequest?: Extract<import('@shared/live/liveIslandState').LiveIslandControlAction, { type: 'request-video' }> | null
  readonly videoSource?: LiveVideoSource | null
  readonly videoStream?: MediaStream | null
  readonly videoFrameState?: 'capturing' | 'ready' | 'sending' | 'stopped'
  readonly secretaryAttemptId?: string
  readonly secretary?: StartGlobalLiveVoiceInput['secretary']
  readonly active: boolean
  readonly callId: string | null
  readonly sessionId: string | null
  readonly workspacePath: string | null
  readonly status: LiveVoiceStatus
  readonly closingByAssistant: boolean
  readonly channelBadge: string
  readonly localToolsUnavailable?: boolean
  readonly localConversationOnly?: boolean
  readonly textOnly?: boolean
  readonly pendingModelSwitch?: string | undefined
  readonly provider?: LiveVoiceProviderId | undefined
  readonly videoAvailable?: boolean | undefined
  readonly errorReasonCode?: string
  readonly errorMessage: string | null
  readonly collapsed: boolean
  readonly muted: boolean
  readonly speakerMuted: boolean
  readonly screenReplies?: boolean
  readonly micLevel: number
  readonly micIssue?: 'weak' | 'stalled' | 'interrupted' | 'missing' | 'failed' | null
  readonly outputLevel: number
  readonly startedAt: number | null
  readonly elapsedSeconds: number
  readonly entries: readonly LiveVoiceTranscriptEntry[]
  readonly activeTool: LiveVoiceActiveTool | null
  readonly delegatedTaskStatus: LiveVoiceDelegatedTaskStatus
  readonly lastTaskSummary?: string | null
  readonly inputDevices: readonly AudioDeviceOption[]
  readonly outputDevices: readonly AudioDeviceOption[]
  readonly selectedInputDeviceId: string
  readonly selectedOutputDeviceId: string
}

export interface StartGlobalLiveVoiceInput {
  readonly callChoice?: LiveVoiceStartRequestDto['callChoice']
  readonly screenReplies?: boolean
  readonly requestedVideo?: import('@shared/live/liveIslandState').LiveVideoRequest
  readonly initialVideoSource?: LiveVideoSource | undefined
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


// updateSnapshot merges patches. The old generation can no longer publish
// clearSource when a call is replaced or ended, so explicitly retire its grant.
const EMPTY_SHARE = {
  videoPickerRequestNonce: 0,
  voiceVideoRequest: null,
  shareAudioEnabled: false,
  shareAudioWindowId: undefined,
  videoSource: null,
  videoStream: null,
  videoFrameState: 'stopped',
} as const

const INITIAL_SNAPSHOT: LiveVoiceRuntimeSnapshot = Object.freeze({
  pendingConflictPrompt: null,
  ...EMPTY_SHARE,
  active: false,
  callId: null,
  sessionId: null,
  workspacePath: null,
  status: 'ended',
  closingByAssistant: false,
  channelBadge: '',
  localToolsUnavailable: false,
  localConversationOnly: false,
  textOnly: false,
  pendingModelSwitch: undefined,
  provider: undefined,
  videoAvailable: undefined,
  errorMessage: null,
  collapsed: false,
  muted: false,
  speakerMuted: false,
  screenReplies: false,
  micLevel: 0,
  micIssue: null,
  outputLevel: 0,
  startedAt: null,
  elapsedSeconds: 0,
  entries: [],
  activeTool: null,
  delegatedTaskStatus: 'idle',
  lastTaskSummary: null,
  inputDevices: DEFAULT_INPUT_DEVICES,
  outputDevices: DEFAULT_OUTPUT_DEVICES,
  selectedInputDeviceId: 'default',
  selectedOutputDeviceId: 'default',
})

let currentSnapshot: LiveVoiceRuntimeSnapshot = INITIAL_SNAPSHOT
const listeners = new Set<() => void>()

let activeGeneration = 0
const persistence = new LiveCallPersistence(notifySubscribers)
type TranscriptUpdate = Extract<LiveVoiceEventDto, { type: 'transcript' }>

class LiveRendererCall {
  callId: string | null = null
  attempt?: string
  inputSampleRate = 16_000
  player: GaplessPcmPlayer | null = null
  video: LiveVideoSession | undefined
  private videoRequest?: symbol
  teardown?: { readonly usesRtc: boolean | undefined; readonly done: Promise<void> }
  unsubscribe: (() => void) | null = null
  completionReset?: ReturnType<typeof setTimeout>
  meterTimer: ReturnType<typeof setInterval> | null = null
  hangupDrainTimer: ReturnType<typeof setTimeout> | null = null
  pendingTranscript: TranscriptUpdate | null = null
  recording = new LiveCallRecording()
  readonly devices = createLiveCallDevices(this)

  constructor(readonly generation: number, readonly uiText: (key: string) => string) {}

  isCurrent() { return this === currentCall && this.generation === activeGeneration }
  // A choice can be superseded before LiveVideoSession even sees a source.
  // A picker request must not invalidate an already installed media stream.
  beginVideoRequest() {
    const request = Symbol()
    this.videoRequest = request
    const id = this.callId
    return () => this.isCurrent() && this.videoRequest === request && this.callId === id
      && !currentSnapshot.closingByAssistant && currentSnapshot.videoAvailable !== false
  }
  get snapshot() { return currentSnapshot }
  update(patch: Partial<LiveVoiceRuntimeSnapshot>) {
    if (this === currentCall) updateSnapshot(patch)
  }
}

let currentCall = new LiveRendererCall(activeGeneration, text => text)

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
  const current = currentCall.beginVideoRequest()
  if (!currentCall.video || currentSnapshot.closingByAssistant || currentSnapshot.videoAvailable === false) return
  if (voiceToken) await currentCall.video.select(source, voiceToken, current)
  else await currentCall.video.select(source, voiceToken)
}
let pendingConflictNextInput: StartGlobalLiveVoiceInput | null = null

function notifySubscribers(): void {
  for (const listener of [...listeners]) {
    listener()
  }
}

const CHANNEL_BADGE_LABELS: Readonly<Record<string, string>> = {
  doubao_voice: '豆包语音',
  qwen: 'Qwen',
  xai: 'xAI',
  meta_muse: 'Meta Muse',
  'google-vertex': 'Google Vertex AI Live',
  google: 'Google Gemini Live',
}

function formatChannelBadge(channelId?: string, model?: string, voice?: string): string {
  const label = channelId === 'openai'
    ? (resolveLiveTransportCapabilities({ provider: channelId, model }).directRtc ? 'OpenAI Live' : 'OpenAI Realtime')
    : channelId && Object.hasOwn(CHANNEL_BADGE_LABELS, channelId)
      ? CHANNEL_BADGE_LABELS[channelId]!
      : isLocalLiveChannelId(channelId)
        ? currentCall.uiText('本地实时通话')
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

function teardownActiveSessionResources(stopBackend: boolean): Promise<void> {
  const call = currentCall
  // Closing the peer resets its ready flag before Host can seal the last turn.
  call.teardown ??= {
    usesRtc: call.video?.usesRtc,
    done: releaseActiveSessionResources(call, stopBackend).finally(() => { call.teardown = undefined }),
  }
  return call.teardown.done
}

async function releaseActiveSessionResources(call: LiveRendererCall, stopBackend: boolean): Promise<void> {
  clearTimeout(call.completionReset)
  call.pendingTranscript = null
  if (call.meterTimer !== null) clearInterval(call.meterTimer)
  if (call.hangupDrainTimer !== null) clearTimeout(call.hangupDrainTimer)
  call.meterTimer = call.hangupDrainTimer = null
  call.devices.detach()

  const callIdToStop = call.callId ?? call.attempt
  call.attempt = undefined
  const player = call.player
  persistence.beginTeardown(call.recording, stopBackend && !!callIdToStop)

  // Queue hangup before the empty frame from close(). Otherwise the host
  // sees an in-call source switch and interrupts unrelated in-flight input.
  const stopCall = async () => {
    if (stopBackend && callIdToStop && typeof window !== 'undefined') {
      await window.workbench?.stopLiveVoiceCall?.({ callId: callIdToStop })
    }
  }
  const stopping = stopCall().catch(() => {})
  call.video?.close({ settleUsage: stopBackend })
  call.video = undefined
  await call.devices.stopMic()
  await stopping

  call.callId = null
  call.unsubscribe?.()
  call.unsubscribe = null

  const finalized = await call.recording.finalize(player)
  call.recording = new LiveCallRecording()
  player?.dispose()
  call.player = null
  await persistence.finishTeardown(finalized)
}

function startOutputLevelAndClockTicker(gen: number): void {
  if (currentCall.meterTimer !== null) {
    clearInterval(currentCall.meterTimer)
  }
  currentCall.meterTimer = setInterval(() => {
    if (gen !== activeGeneration || !currentSnapshot.active) return
    flushTranscript()
    const nextOut = currentCall.player ? Number(currentCall.player.getOutputLevel().toFixed(3)) : 0
    const nextElapsed = currentSnapshot.startedAt
      ? Math.max(0, Math.floor((Date.now() - currentSnapshot.startedAt) / 1000))
      : 0
    // Track.enabled changes and a locally stopped track need not fire events.
    if (nextElapsed !== currentSnapshot.elapsedSeconds) currentCall.devices.checkMic()
    const isActuallyPlaying = currentCall.player?.isPlaying() ?? false
    const nextStatus = currentSnapshot.closingByAssistant
      ? currentSnapshot.status
      : isActuallyPlaying && currentSnapshot.status === 'listening'
        ? 'speaking'
        : currentSnapshot.status === 'speaking' && !isActuallyPlaying && nextOut === 0
          ? 'listening'
          : currentSnapshot.status

    if (
      Math.abs(nextOut - currentSnapshot.outputLevel) >= LIVE_METER_DEADBAND
      || nextElapsed !== currentSnapshot.elapsedSeconds
      || nextStatus !== currentSnapshot.status
    ) {
      updateSnapshot({
        outputLevel: nextOut,
        elapsedSeconds: nextElapsed,
        status: nextStatus,
      })
    }
  }, LIVE_METER_TICK_MS)
}

export { syncPersistedTurnToStore }

function scheduleAssistantHangupDrain(gen: number): void {
  if (gen !== activeGeneration || currentSnapshot.closingByAssistant) return
  const video = currentCall.video
  if (video?.usesRtc) {
    // Keep sending silence so Live can finish the farewell. The media and data
    // channels are independent, so check for late audio again after session.closed.
    currentCall.devices.mic?.setMuted(true)
    video.stopSharingForHangup()
    currentCall.recording.tracker.sealOpenUserSpeechSpan()
    updateSnapshot({ closingByAssistant: true, micLevel: 0 })
    const waitForQuiet = (closeFinished: boolean) => {
      if (gen !== activeGeneration || currentCall.video !== video) return
      currentCall.player?.getOutputLevel()
      const remaining = currentCall.player?.getRemainingPlaybackMs() ?? 0
      if (remaining > 0) {
        currentCall.hangupDrainTimer = setTimeout(() => waitForQuiet(closeFinished), Math.max(LIVE_METER_TICK_MS, Math.ceil(remaining)))
      } else if (!closeFinished) {
        void video.finishPlayback().then(() => {
          if (gen === activeGeneration && currentCall.video === video) {
            currentCall.hangupDrainTimer = setTimeout(() => waitForQuiet(true), REMOTE_SPEECH_HOLD_MS)
          }
        })
      } else void hangupGlobalLiveVoiceCall()
    }
    currentCall.hangupDrainTimer = setTimeout(() => waitForQuiet(false), REMOTE_SPEECH_HOLD_MS)
    return
  }
  void currentCall.devices.stopMic()
  const remainingMs = currentCall.player ? currentCall.player.getRemainingPlaybackMs() : 0
  if (remainingMs <= LIVE_HANGUP_REMAINING_FLOOR_MS) {
    void hangupGlobalLiveVoiceCall()
    return
  }
  updateSnapshot({
    closingByAssistant: true,
    micLevel: 0,
  })
  const waitMs = Math.ceil(remainingMs) + LIVE_HANGUP_DRAIN_PAD_MS
  currentCall.hangupDrainTimer = setTimeout(() => {
    currentCall.hangupDrainTimer = null
    if (gen !== activeGeneration) return
    void hangupGlobalLiveVoiceCall()
  }, waitMs)
}

function handleIncomingLiveEvent(gen: number, event: LiveVoiceEventDto): void {
  if (event.afterAudio && currentCall.player && event.callId === (currentCall.callId ?? currentCall.recording.callId)) {
    currentCall.player.afterAudio(event.afterAudio, () => applyLiveEvent(gen, event))
  } else applyLiveEvent(gen, event)
}

function applyLiveEvent(gen: number, event: LiveVoiceEventDto): void {
  if (gen !== activeGeneration) return
  const expectedCallId = currentCall.callId ?? currentCall.recording.callId
  if (!expectedCallId || event.callId !== expectedCallId) return
  if (currentCall.pendingTranscript && event.type !== 'audio_out' && (event.type !== 'transcript'
    || event.role !== currentCall.pendingTranscript.role || event.itemId !== currentCall.pendingTranscript.itemId)) flushTranscript()

  const usesRtc = currentCall.teardown?.usesRtc ?? currentCall.video?.usesRtc
  if (persistence.receive(currentCall.recording, event, currentCall.player, usesRtc, currentSnapshot.active || !!currentCall.teardown)) return

  if (!currentCall.callId || event.callId !== currentCall.callId) return

  if (event.type === 'share_audio') {
    updateSnapshot({ shareAudioEnabled: event.enabled, shareAudioWindowId: event.windowId })
    void currentCall.video?.setShareAudio(event.enabled).catch(() => {
      if (event.enabled && event.callId === currentCall.callId) {
        void window.workbench.controlLiveIsland?.({ type: 'set-share-audio', callId: event.callId, enabled: false })
      }
    })
    return
  }
  if (event.type === 'watch_audio') {
    void currentCall.video?.watchAudio(event.pcmBase64, event.sampleRate).catch(() => console.warn('[LiveVoice] 无法接入观察音频'))
    return
  }
  if (event.type === 'guide_patch') { currentCall.video?.applyGuides(event.patch); return }
  if (event.type === 'refresh_frame') {
    if (currentCall.video) currentCall.video.refreshFrame(event.requestId)
    else window.workbench.pushLiveVideoFrameTap?.({ callId: event.callId, refreshId: event.requestId, unchanged: true })
    return
  }
  if (event.type === 'rtc_command') { currentCall.video?.command(event.command); return }
  if (event.type === 'remote_hangup_requested') {
    scheduleAssistantHangupDrain(gen)
    return
  }

  if (event.type === 'status') {
    if (event.status === 'ended' && (event.detail === 'assistant_hangup' || currentSnapshot.closingByAssistant)) {
      currentCall.callId = null
      scheduleAssistantHangupDrain(gen)
      return
    }
    if (event.status === 'ended' && currentSnapshot.secretary) {
      currentCall.callId = null
      void hangupGlobalLiveVoiceCall()
      return
    }
    if (event.endedAt !== undefined && (event.status === 'error' || event.status === 'ended')) {
      activeGeneration++
      void teardownActiveSessionResources(false)
      updateSnapshot({ ...EMPTY_SHARE, status: event.status, micLevel: 0, outputLevel: 0, ...(event.detail && event.status === 'error' ? { errorMessage: event.detail } : {}) })
      return
    }
    updateSnapshot({
      status: event.status,
      ...(event.status === 'error' && event.detail ? { errorMessage: event.detail } : {}),
      ...(resolveLiveTransportCapabilities({ provider: currentSnapshot.provider }).clearsErrorOnListening
        && event.status === 'listening'
        && { errorMessage: event.detail ?? null }),
    })
    return
  }

  if (event.type === 'interrupted') {
    // An ordered cut from the worklet already stopped playback on the audio clock.
    if (!event.afterAudio) currentCall.player?.flushPcm()
    if (currentCall.player?.isRecording()) {
      currentCall.recording.tracker.truncateAssistantAt(currentCall.player.getLastCutMs())
    }
    updateSnapshot({ outputLevel: 0 })
    return
  }

  if (event.type === 'audio_out') {
    if (currentSnapshot.screenReplies) return
    currentCall.player?.enqueuePcm16Base64(event.pcmBase64, event.sampleRate, event.playbackId)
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
    if (event.sessionId !== currentSnapshot.sessionId) return
    clearTimeout(currentCall.completionReset)
    if (event.status === 'completed') {
      currentCall.completionReset = setTimeout(() => {
        if (event.callId === currentCall.callId && currentSnapshot.delegatedTaskStatus === 'completed') {
          updateSnapshot({ delegatedTaskStatus: 'idle' })
        }
      }, LIVE_DELEGATION_COMPLETE_CLEAR_MS)
    }
    const terminal = event.status === 'completed' || event.status === 'failed' || event.status === 'cancelled'
    updateSnapshot({
      delegatedTaskStatus: event.status,
      ...(terminal && event.detail?.trim() && { lastTaskSummary: event.detail.trim() }),
    })
    if (event.sessionId && terminal) {
      void syncPersistedTurnToStore(event.sessionId).catch(() => {})
    }
    return
  }

  if (event.type === 'transcript') {
    if (event.role === 'user' && event.final
      && !(event.itemId && currentSnapshot.entries.some(item => item.role === 'user' && item.id === event.itemId && item.final))) {
      currentCall.recording.tracker.sealOpenUserSpeechSpan()
    }
    // The host sends cumulative snapshots. Coalesce only partials of the same item.
    currentCall.pendingTranscript = event
    if (event.final) flushTranscript()
  }
}

function flushTranscript(): void {
  const event = currentCall.pendingTranscript
  if (!event) return
  currentCall.pendingTranscript = null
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
  const bounded = next.length > LIVE_TRANSCRIPT_MEMORY_LIMIT ? next.slice(next.length - LIVE_TRANSCRIPT_MEMORY_LIMIT) : next
  updateSnapshot({ entries: bounded, ...(index < 0 && { pendingModelSwitch: undefined }) })
}

export function retryLiveVoiceMicrophone() { return currentCall.devices.retry() }
export function refreshLiveVoiceAudioDevices() { return currentCall.devices.refresh() }
export function selectLiveVoiceInputDevice(deviceId: string) { return currentCall.devices.selectInput(deviceId) }
export function selectLiveVoiceOutputDevice(deviceId: string) { return currentCall.devices.selectOutput(deviceId) }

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
  updateSnapshot(EMPTY_SHARE)
  claimExclusiveVoicePlayback()
  await teardownActiveSessionResources(true)
  await hydrateVoicePersonalPreferencesFromHost()
  if (gen !== activeGeneration) return

  const call = new LiveRendererCall(gen, uiText)
  currentCall = call
  const configuredMicDevice = getVoicePersonalPreferences().microphoneDeviceId || 'default'
  const preservedInputDevice = currentSnapshot.selectedInputDeviceId && currentSnapshot.selectedInputDeviceId !== 'default'
    ? currentSnapshot.selectedInputDeviceId
    : configuredMicDevice
  const preservedOutputDevice = currentSnapshot.selectedOutputDeviceId || 'default'

  const attempt = input.secretary ? input.secretary.invitationId ?? crypto.randomUUID() : undefined
  const screenReplies = (input.callChoice ? input.callChoice.screenReplies : input.screenReplies) === true
  updateSnapshot({
    ...INITIAL_SNAPSHOT,
    screenReplies,
    speakerMuted: screenReplies,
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
  if (screenReplies) player.setMuted(true)
  if (preservedOutputDevice !== 'default') {
    void player.setSinkId(preservedOutputDevice)
  }
  call.player = player
  persistence.subscribe()

  const bufferedEarlyEvents: LiveVoiceEventDto[] = []
  let speakerWasMuted = false
  let remoteStream: MediaStream | null = null
  const preparePlayback = (callId: string) => {
    player.preparePlayback(callId, () => {
      if (gen !== activeGeneration || !call.callId || call.video?.usesRtc || currentSnapshot.screenReplies) return
      if (currentSnapshot.status !== 'speaking') updateSnapshot({ status: 'speaking' })
    })
  }
  let createVideo: (() => LiveVideoSession) | undefined
  const deliver = (event: LiveVoiceEventDto) => {
    if (event.type === 'reply_mode' || event.type === 'local_tools_unavailable') {
      if (gen !== activeGeneration || event.callId !== call.callId || currentSnapshot.closingByAssistant) return
      if (event.type === 'local_tools_unavailable') {
        updateSnapshot({ localToolsUnavailable: true, localConversationOnly: event.conversationOnly === true })
        return
      }
      if (event.screenReplies === currentSnapshot.screenReplies) return
      if (event.screenReplies) {
        speakerWasMuted = currentSnapshot.speakerMuted
        player.setMuted(true)
        player.flushPcm()
        player.attachRemoteStream(null)
      } else {
        if (remoteStream) player.attachRemoteStream(remoteStream)
        else if (!call.video?.usesRtc) preparePlayback(event.callId)
        player.setMuted(speakerWasMuted || call.devices.outputMissing)
      }
      updateSnapshot({ screenReplies: event.screenReplies, speakerMuted: event.screenReplies || speakerWasMuted, outputLevel: 0 })
      return
    }
    if (event.type !== 'video_available') return handleIncomingLiveEvent(gen, event)
    if (
      gen !== activeGeneration
      || event.callId !== call.callId
      || !resolveLiveTransportCapabilities({ provider: currentSnapshot.provider }).supportsDynamicVideoAvailability
      || currentSnapshot.closingByAssistant
      || !createVideo
    ) return
    if (event.available !== currentSnapshot.videoAvailable) void hydrateVoicePersonalPreferencesFromHost(true)
    if (event.available) {
      call.video ??= createVideo()
      updateSnapshot({ videoAvailable: true })
    } else {
      call.beginVideoRequest()
      call.video?.close()
      call.video = undefined
      updateSnapshot({ ...EMPTY_SHARE, videoAvailable: false })
    }
  }
  const offCommand = typeof window !== 'undefined' && window.workbench?.onLiveIslandCommand?.(action => {
    if (!call.isCurrent() || !('callId' in action) || action.callId !== call.callId) return
    if (action.type === 'toggle-mic') toggleLiveVoiceMicMute()
    if (action.type === 'toggle-speaker') toggleLiveVoiceSpeakerMute()
    if (action.type === 'toggle-screen-replies') toggleLiveScreenReplies()
    if (action.type === 'hangup') void hangupGlobalLiveVoiceCall()
    if (action.type === 'stop-video') {
      void selectLiveVideoSource(null)
      updateSnapshot({ voiceVideoRequest: null, videoPickerRequestNonce: 0 })
    }
    if (action.type === 'request-video' && action.voiceToken) {
      if (currentSnapshot.videoAvailable === false) return
      const current = call.beginVideoRequest()
      const requestCallId = action.callId
      const requestPayload = action.request
      const token = action.voiceToken
      void (async () => {
        try {
          const list = await listLiveVideoSourceChoices(requestCallId, call.uiText)
          if (!current()) return
          const source = matchLiveVideoSource(requestPayload, list)
          if (source && call.video) {
            await call.video.select(source, token, current)
            if (current()) updateSnapshot({ voiceVideoRequest: null, videoPickerRequestNonce: 0 })
            return
          }
        } catch {
          // Ambiguous target, OS permission, or transient activation required.
        }
        if (!current()) return
        void window.workbench?.controlLiveIsland?.({
          type: 'focus-owner-session',
          sessionId: currentSnapshot.sessionId ?? '',
        })
        if (!current()) return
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
      call.beginVideoRequest()
      updateSnapshot({
        collapsed: false,
        voiceVideoRequest: action.type === 'request-video' ? action : null,
        videoPickerRequestNonce: (currentSnapshot.videoPickerRequestNonce ?? 0) + 1,
      })
    }
  })
  call.unsubscribe = typeof window !== 'undefined' && typeof window.workbench?.onLiveVoiceEvent === 'function'
    ? window.workbench.onLiveVoiceEvent((event: LiveVoiceEventDto) => {
        if (event.type === 'status' && event.endedAt !== undefined) persistence.ended(event.callId)
        if (gen !== activeGeneration) {
          // stopLiveVoiceCall may seal the last WebRTC turn during teardown.
          if (event.callId === call.recording.callId && (event.type === 'turn_sealed' || event.type === 'turn_persisted')) {
            applyLiveEvent(activeGeneration, event)
          }
          return
        }
        if (!call.callId) {
          bufferedEarlyEvents.push(event)
          return
        }
        deliver(event)
      })
    : null

  if (offCommand) {
    const off = call.unsubscribe
    call.unsubscribe = () => { offCommand(); off?.() }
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
    const draft = !hadSessionBeforeEnsure && boundSessionId && selectSessionDraft(useWorkbenchStore.getState(), boundSessionId)
    const provisional = draft && boundSessionId ? { sessionId: boundSessionId, ownerToken: draft.ownerToken } : undefined
    if (gen !== activeGeneration) {
      if (provisional) await abortEmptyProvisionalCallSession(provisional)
      return
    }
    call.recording.provisional = provisional
    if (boundSessionId !== currentSnapshot.sessionId) {
      updateSnapshot({ sessionId: boundSessionId })
    }

    const sessionAgentRoute = input.sessionAgentRoute
      ?? (input.secretary && boundSessionId ? sessionSpeedHint(boundSessionId) : undefined)
    const dialing = attempt ?? crypto.randomUUID()
    call.attempt = dialing
    const openInitialMic = call.devices.discover()
    const started = await window.workbench.startLiveVoiceCall({
      ...(input.callChoice ? { callChoice: input.callChoice } : screenReplies && { screenReplies }),
      ...(input.initialVideoSource ? { initialVideoSource: input.initialVideoSource } : {}),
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
      if (provisional) await abortEmptyProvisionalCallSession(provisional)
      return
    }

    if (call.attempt === dialing) call.attempt = undefined
    if (started.reasonCode === 'call_cancelled') {
      await hangupGlobalLiveVoiceCall()
      return
    }
    if (started.reasonCode === 'call_lease_conflict') {
      if (provisional) await call.recording.abortProvisional()
      if (!call.isCurrent()) return
      await teardownActiveSessionResources(false)
      if (!call.isCurrent()) return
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
    // Local discovery and the handshake can change the next call's available modes, even on rejection.
    if (started.reasonCode === 'live_voice_route_changed' || isLocalLiveChannelId(started.channelId ?? started.provider)) {
      void hydrateVoicePersonalPreferencesFromHost(true)
    }
    if (!started.ok || !started.callId) {
      call.devices.detach()
      if (provisional) await call.recording.abortProvisional()
      if (!call.isCurrent()) return
      updateSnapshot({
        status: 'error',
        errorReasonCode: started.reasonCode,
        errorMessage: started.error ?? uiText('无法启动实时语音通话。'),
      })
      return
    }

    call.callId = started.callId
    const initialVideoCurrent = call.beginVideoRequest()
    call.recording.bind(started.callId, boundSessionId, started)
    call.inputSampleRate = started.inputSampleRate ?? 16_000

    const transportCaps = resolveLiveTransportCapabilities({
      provider: started.provider,
      model: started.model,
      duplexRtc: started.duplexRtc,
    })
    if (call.recording.mode !== 'transcript_only') player.startCallRecording(call.recording.scope)
    if (!screenReplies && !transportCaps.directRtc) {
      preparePlayback(started.callId)
    }

    const videoAvailable = started.videoAvailable ?? transportCaps.defaultVideoAvailable
    updateSnapshot({
      videoAvailable,
      textOnly: started.textOnly === true,
      callId: started.callId,
      channelBadge: formatChannelBadge(started.channelId, started.model, started.voice),
      provider: started.provider,
      status: 'listening',
      startedAt: Date.now(),
      elapsedSeconds: 0,
    })

    const { callId, provider, model } = started
    if (provider && model && typeof window.workbench.liveVoiceMedia === 'function') {
      createVideo = () => new LiveVideoSession({
        recording: started.recordVideo && boundSessionId && call.recording.mode !== 'transcript_only'
          ? { sessionId: boundSessionId, callId, startedAt: currentSnapshot.startedAt ?? Date.now(), mode: call.recording.mode }
          : undefined,
        callId, provider, model, duplexRtc: started.duplexRtc,
        videoLimits: started.videoLimits,
        localVideoCandidateFps: started.localVideoCandidateFps,
        localVideoChanges: started.localVideoChanges,
        mixShare: stream => { if (gen === activeGeneration) call.devices.mic?.mixShare?.(stream) },
        changed: change => {
          if (gen === activeGeneration) updateSnapshot({
            ...change, shareAudioWindowId: undefined, videoFrameState: change.videoStream ? 'capturing' : 'stopped',
          })
        },
        frameState: (stream, state) => {
          if (gen !== activeGeneration || currentSnapshot.videoStream !== stream || !hasLiveVideoTrack(stream)) return
          if (currentSnapshot.videoFrameState !== 'sending') updateSnapshot({ videoFrameState: state })
        },
        badge: model => {
          if (gen !== activeGeneration || !model.trim()) return
          const channelBadge = formatChannelBadge(started.channelId, model, started.voice)
          if (channelBadge === currentSnapshot.channelBadge) return
          // Finish pending speech on the old route before showing the confirmed switch.
          flushTranscript()
          updateSnapshot({ channelBadge, pendingModelSwitch: model })
        },
        playback: stream => {
          if (gen !== activeGeneration) return
          remoteStream = stream
          if (!currentSnapshot.screenReplies) player.attachRemoteStream(stream)
        },
        inputIssue: issue => {
          if (gen !== activeGeneration || currentSnapshot.closingByAssistant || currentSnapshot.muted || call.devices.inputMissing) return
          const previous = currentSnapshot.micIssue
          if (previous === issue || (previous && previous !== 'weak' && previous !== 'stalled')) return
          if (issue) {
            call.devices.reportAudioDevice(issue === 'weak' ? 'input_weak' : 'input_stalled')
            call.devices.reportCaptureSettings()
          }
          updateSnapshot({ micIssue: issue })
        },
        finished: () => scheduleAssistantHangupDrain(gen),
        failed: () => { if (gen === activeGeneration) void hangupGlobalLiveVoiceCall() },
      })
    }
    for (const early of bufferedEarlyEvents.splice(0)) deliver(early)
    if (gen !== activeGeneration) return
    startOutputLevelAndClockTicker(gen)
    if ((currentSnapshot.videoAvailable || transportCaps.directRtc) && createVideo) call.video ??= createVideo()
    await openInitialMic(preservedInputDevice)
    if (gen !== activeGeneration) return
    if (input.initialVideoSource && call.video && initialVideoCurrent()) {
      try {
        await call.video.select(input.initialVideoSource, started.initialVideoToken, initialVideoCurrent)
      } catch {
        if (initialVideoCurrent()) {
          updateSnapshot({ collapsed: false, videoPickerRequestNonce: (currentSnapshot.videoPickerRequestNonce ?? 0) + 1, voiceVideoRequest: null })
        }
      }
    } else {
      // A video-capable model alone has no image. Offer the source picker before
      // the first screen task, without selecting or granting any source.
      const offerSource = input.callChoice?.mode === 'video'
        && !hasLiveVideoTrack(currentSnapshot.videoStream) && !currentSnapshot.videoPickerRequestNonce
      if ((input.requestedVideo || offerSource) && currentSnapshot.videoAvailable && call.video && initialVideoCurrent()) {
        updateSnapshot({ collapsed: false, videoPickerRequestNonce: (currentSnapshot.videoPickerRequestNonce ?? 0) + 1,
          voiceVideoRequest: input.requestedVideo ? { type: 'request-video', callId: started.callId, request: input.requestedVideo } : null })
      }
    }

    await call.devices.watch()
  } catch (err) {
    if (gen !== activeGeneration) return
    if (input.secretary && call.callId) {
      const failed=call.callId
      call.callId=null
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
  pendingConflictNextInput = null
  const closingCallId = currentCall.recording.callId ?? currentCall.callId ?? currentSnapshot.callId
  const closingSessionId = currentCall.recording.sessionId ?? currentSnapshot.sessionId
  if (closingCallId && closingSessionId && currentSnapshot.active) persistence.settling(closingCallId, closingSessionId)
  currentCall.player?.setMuted(true)
  if (currentSnapshot !== INITIAL_SNAPSHOT) {
    updateSnapshot(INITIAL_SNAPSHOT)
  } else if (closingCallId && closingSessionId) {
    notifySubscribers()
  }
  await teardownActiveSessionResources(true)
}

export function interruptGlobalLiveVoiceCall(): void {
  if (!currentSnapshot.active) return
  if (currentCall.callId && typeof window !== 'undefined' && typeof window.workbench?.interruptLiveVoiceCall === 'function') {
    void window.workbench.interruptLiveVoiceCall({ callId: currentCall.callId })
  }
  currentCall.player?.flush()
  updateSnapshot({
    status: 'listening',
    outputLevel: 0,
  })
}

export function toggleLiveVoiceMicMute(): void {
  if (!currentSnapshot.active) return
  const next = !currentSnapshot.muted
  currentCall.devices.mic?.setMuted(next || currentCall.devices.inputMissing)
  currentCall.devices.reportAudioDevice(next ? 'mic_muted' : 'mic_unmuted')
  if (next && currentCall.callId && typeof window !== 'undefined' && typeof window.workbench?.endLiveVoiceAudioTurn === 'function') {
    window.workbench.endLiveVoiceAudioTurn({ callId: currentCall.callId })
  }
  updateSnapshot({
    muted: next,
    ...(next && (currentSnapshot.micIssue === 'weak' || currentSnapshot.micIssue === 'stalled') && { micIssue: null }),
    ...(next ? { micLevel: 0 } : {}),
  })
}

export function toggleLiveScreenReplies(): void {
  if (!currentCall.callId || !currentSnapshot.active || currentSnapshot.closingByAssistant || currentSnapshot.textOnly) return
  void window.workbench?.liveVoiceMedia?.({
    type: 'reply-mode', callId: currentCall.callId, screenReplies: !currentSnapshot.screenReplies,
  })?.catch(() => console.warn('[LiveVoice] Unable to change reply mode'))
}

export function toggleLiveVoiceSpeakerMute(): void {
  if (!currentSnapshot.active || currentSnapshot.screenReplies) return
  const next = !currentSnapshot.speakerMuted
  currentCall.player?.setMuted(next || currentCall.devices.outputMissing)
  updateSnapshot({
    speakerMuted: next,
    ...(next ? { outputLevel: 0 } : {}),
  })
}

export function setLiveVoiceCollapsed(collapsed: boolean): void {
  if (!currentSnapshot.active || currentSnapshot.collapsed === collapsed) return
  updateSnapshot({ collapsed })
}

export async function resetGlobalLiveVoiceForTesting(): Promise<void> {
  await hangupGlobalLiveVoiceCall()
  persistence.reset()
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

export { hasHostLiveDynamicIsland, useHostLiveDynamicIsland, useLiveCallDelay, useInPageLiveWatch, useLiveDesktopLabel } from './liveIslandProjection'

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
      return sessionId ? persistence.settlingCallId(sessionId) : null
    },
    () => null,
  )
}
