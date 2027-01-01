// SPDX-License-Identifier: MPL-2.0
import { syncAuthoritativeSessionHistory } from '@/features/chat/history/syncAuthoritativeSessionHistory'
import { useWorkbenchStore } from '@/store'
import { selectSessionDraft } from '@/store/sessionIndexSelectors'
import {
  DEFAULT_LIVE_VOICE_RECORDING_MODE,
  DEFAULT_LIVE_VOICE_RECORDING_SCOPE,
  hasLiveCallActivity,
  resolveLiveVoiceRecordingMode,
  resolveLiveVoiceRecordingScope,
  type LiveVoiceEventDto,
  type LiveVoiceRecordingMode,
  type LiveVoiceRecordingScope,
  type LiveVoiceStartResultDto,
} from '@shared/contracts/voiceRouting'
import type { GaplessPcmPlayer } from './liveAudioBridge'
import { LiveCallRecordingTracker } from './liveCallRecordingTracker'
import { acknowledgeSavedCallRecording, registerFreshCallRecording } from './liveVoiceRecordingPlayback'

const BACKGROUND_PERSIST_IDLE_FALLBACK_MS = 30_000

export async function syncPersistedTurnToStore(sessionId: string): Promise<void> {
  return syncAuthoritativeSessionHistory(sessionId)
}

type ProvisionalCall = Readonly<{ sessionId: string; ownerToken: string }>

async function syncAdoptedCallDraft(sessionId: string | null, original?: ProvisionalCall) {
  if (!sessionId || typeof window.workbench?.listSessions !== 'function') return
  const owner = selectSessionDraft(useWorkbenchStore.getState(), sessionId)
  if (!owner || original && (original.sessionId !== sessionId || original.ownerToken !== owner.ownerToken)) return
  const sessions = await window.workbench.listSessions()
  const session = sessions.find(row => row.id === sessionId)
  const state = useWorkbenchStore.getState()
  if (session && selectSessionDraft(state, sessionId)?.ownerToken === owner.ownerToken) {
    state.mergeSessionIndex([session])
  }
}

export async function abortEmptyProvisionalCallSession({ sessionId, ownerToken }: ProvisionalCall): Promise<boolean> {
  const state = useWorkbenchStore.getState()
  const owner = selectSessionDraft(state, sessionId)
  if (owner?.ownerToken !== ownerToken) return false
  const messages = state.currentSessionId === sessionId
    ? state.messages
    : state.messagesBySession[sessionId] ?? []
  if (messages.length > 0) return false
  await state.abortProvisionalSession(sessionId, ownerToken).catch(() => {})
  return true
}

/** Audio spans, draft activity and recording preferences belong to one dial attempt. */
export class LiveCallRecording {
  readonly tracker = new LiveCallRecordingTracker()
  callId: string | null = null
  sessionId: string | null = null
  provisional?: ProvisionalCall
  scope: LiveVoiceRecordingScope = DEFAULT_LIVE_VOICE_RECORDING_SCOPE
  mode: LiveVoiceRecordingMode = DEFAULT_LIVE_VOICE_RECORDING_MODE
  private hadActivity = false

  bind(callId: string, sessionId: string | null, started: LiveVoiceStartResultDto) {
    this.callId = callId
    this.sessionId = sessionId
    this.scope = resolveLiveVoiceRecordingScope(started.recordingScope, DEFAULT_LIVE_VOICE_RECORDING_SCOPE)
    this.mode = resolveLiveVoiceRecordingMode(started.recordingMode, DEFAULT_LIVE_VOICE_RECORDING_MODE)
  }

  async abortProvisional() {
    if (this.hadActivity || !this.provisional) return
    const original = this.provisional
    this.provisional = undefined
    await abortEmptyProvisionalCallSession(original)
  }

  observe(event: LiveVoiceEventDto, player: GaplessPcmPlayer | null, usesRtc: boolean | undefined) {
    if (!this.hadActivity && hasLiveCallActivity(event)) {
      this.hadActivity = true
      // Main adopts the draft. Only refresh the renderer's copy of that same draft.
      if (event.type !== 'turn_persisted') {
        void syncAdoptedCallDraft(this.sessionId ?? this.provisional?.sessionId ?? null, this.provisional)
          .catch(error => console.warn('[LiveVoice] Failed to refresh the session index:', error))
      }
    }
    if (event.type === 'turn_sealed' || event.type === 'turn_persisted') {
      this.tracker.captureTurnAudioSpans(event.turnIndex, event.userText, event.assistantText, {
        recording: event.type === 'turn_sealed' ? event.recording : undefined,
        recordingScope: this.scope, player, usesRtc,
      })
    }
  }

  async finalize(player: GaplessPcmPlayer | null) {
    const finalizedRecording = player ? await player.stopCallRecording().catch(() => null) : null
    const spansSnapshot = this.tracker.finalizeSpans(player, finalizedRecording)
    this.tracker.reset()
    return {
      callId: this.callId, sessionId: this.sessionId, provisional: this.provisional,
      mode: this.mode, hadActivity: this.hadActivity, finalizedRecording, spansSnapshot,
    }
  }
}

type FinalizedCall = Awaited<ReturnType<LiveCallRecording['finalize']>>

async function saveRecording(call: FinalizedCall) {
  const { callId, sessionId, mode, hadActivity, spansSnapshot: spans, finalizedRecording: audio } = call
  if (!audio || !callId || !sessionId || mode === 'transcript_only' || (!hadActivity && !spans.length)) return

  const { blob, mimeType, durationMs, recordingScope } = audio
  const metadata = { sessionId, callId, mimeType, durationMs, recordingScope, spans }
  registerFreshCallRecording({ ...metadata, blob })
  if (typeof window === 'undefined' || typeof window.workbench?.saveLiveVoiceRecording !== 'function') return
  try {
    const audioBase64 = new Uint8Array(await blob.arrayBuffer()).toBase64()
    if (!audioBase64) return
    const saved = await window.workbench.saveLiveVoiceRecording({ ...metadata, audioBase64, mode })
    if (saved.ok) acknowledgeSavedCallRecording(sessionId, callId, blob)
  } catch {
    // A failed save leaves the in-memory copy available for playback.
  }
}

interface PendingCall {
  sessionId: string
  visible: boolean
  sawEnded: boolean
  teardownDone: boolean
  flushing: boolean
  timer?: ReturnType<typeof setTimeout>
}

/** A late Host receipt can arrive after a new call has taken over the renderer. */
export class LiveCallPersistence {
  private readonly pending = new Map<string, PendingCall>()
  private subscribed?: typeof window.workbench.onLiveVoiceEvent
  private unsubscribe?: () => void

  constructor(private readonly notify: () => void) {}

  subscribe() {
    if (typeof window === 'undefined' || typeof window.workbench?.onLiveVoiceEvent !== 'function') return
    if (this.subscribed === window.workbench.onLiveVoiceEvent) return
    this.unsubscribe?.()
    this.subscribed = window.workbench.onLiveVoiceEvent
    this.unsubscribe = window.workbench.onLiveVoiceEvent(event => {
      if (event.type === 'status' && event.endedAt !== undefined) this.ended(event.callId)
    })
  }

  receive(recording: LiveCallRecording, event: LiveVoiceEventDto, player: GaplessPcmPlayer | null,
    usesRtc: boolean | undefined, activeOrClosing: boolean) {
    if (event.callId !== recording.callId) return false
    recording.observe(event, player, usesRtc)
    if (event.type === 'turn_persisted' && !activeOrClosing && !this.pending.has(event.callId)) {
      void syncPersistedTurnToStore(event.sessionId).catch(() => {})
    }
    return event.type === 'turn_sealed' || event.type === 'turn_persisted'
  }

  private track(callId: string, sessionId: string) {
    const previous = this.pending.get(callId)
    if (previous) return previous
    const state: PendingCall = { sessionId, visible: false, sawEnded: false, teardownDone: false, flushing: false }
    this.pending.set(callId, state)
    return state
  }

  settling(callId: string, sessionId: string) {
    this.track(callId, sessionId).visible = true
  }

  settlingCallId(sessionId: string) {
    for (const [id, state] of this.pending) if (state.visible && state.sessionId === sessionId) return id
    return null
  }

  beginTeardown(recording: LiveCallRecording, waitForEnd: boolean) {
    this.subscribe()
    if (!recording.callId || !recording.sessionId) return
    const state = this.track(recording.callId, recording.sessionId)
    if (!waitForEnd) state.sawEnded = true
  }

  ended(callId: string) {
    const state = this.pending.get(callId)
    if (!state) return
    state.sawEnded = true
    if (state.teardownDone) void this.flush(callId, state)
  }

  async finishTeardown(call: FinalizedCall) {
    const { callId, sessionId, provisional } = call
    if (!call.hadActivity && !call.spansSnapshot.length && provisional) {
      if (callId) this.release(callId)
      if (await abortEmptyProvisionalCallSession(provisional)) return
    }
    await saveRecording(call)
    if (!sessionId) return
    if (!callId) return syncPersistedTurnToStore(sessionId).catch(() => {})
    const state = this.pending.get(callId)
    if (!state) return
    state.teardownDone = true
    if (state.sawEnded || !this.subscribed) return this.flush(callId, state)
    state.timer = setTimeout(() => { void this.flush(callId, state) }, BACKGROUND_PERSIST_IDLE_FALLBACK_MS)
  }

  private async flush(callId: string, state: PendingCall) {
    if (this.pending.get(callId) !== state || state.flushing) return
    state.flushing = true
    clearTimeout(state.timer)
    await syncPersistedTurnToStore(state.sessionId).catch(() => {})
    if (this.pending.get(callId) === state) this.release(callId)
  }

  private release(callId: string) {
    const state = this.pending.get(callId)
    if (!state) return
    clearTimeout(state.timer)
    this.pending.delete(callId)
    if (state.visible) this.notify()
  }

  reset() {
    for (const state of this.pending.values()) clearTimeout(state.timer)
    const visible = [...this.pending.values()].some(state => state.visible)
    this.pending.clear()
    this.unsubscribe?.()
    this.unsubscribe = undefined
    this.subscribed = undefined
    if (visible) this.notify()
  }
}
