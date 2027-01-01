// SPDX-License-Identifier: MPL-2.0
import type {
  LiveDelegationEffortHint,
  LiveMediaResponse,
  LiveVoiceCallTurnMetadata,
  LiveVoiceDelegatedTaskStatus,
  LiveVoiceEventDto,
  LiveVoiceProviderId,
  LiveVoiceSessionAgentRouteHint,
  LiveVoiceStartResultDto,
  LocalLiveChannelId,
  VoiceChannelId,
} from '@shared/contracts/voiceRouting'
import type { LivePerceptionOwnerIdentity } from '@shared/live/identity'
import type { AppConfig } from '../config/config-store'
import type { VoiceDelegationTimingDiagnostics } from '../harness/runtime-events/diagnostic-events'
import type { LiveDictationStream } from './live-dictation-stream'
import type { LivePerceptionCoordinator } from './live-perception-coordinator'
import type { LiveVideoDiagnostics } from './live-video-diagnostics'
import type { ConnectVoiceWebSocket, VoiceWebSocketHandle } from './runtime-voice-service'

export interface LiveToolDeclaration {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, unknown>
}

export type MicrophoneSource = ReturnType<LivePerceptionCoordinator['microphoneSource']>

export type LiveVoiceToolExecutor = (
  toolName: string,
  args: Record<string, unknown>,
  context: {
    callId?: string
    sessionId?: string | undefined
    workspacePath?: string | undefined
    signal?: AbortSignal | undefined
    /** Bound microphone transcript, never the model's tool arguments. */
    readonly spokenRequest?: string | undefined
    readonly pendingSpeech?: boolean
    readonly settledSpeech?: boolean
    readonly replyModeVerified?: boolean
    readonly microphoneSource?: MicrophoneSource | undefined
    readonly modelTurn?: number | undefined
    readonly inputItemId?: string | undefined
    /** Local receipt selected by the call transport, never read from model arguments. */
    readonly followupRequestId?: string | undefined
    readonly delegationTiming?: VoiceDelegationTimingDiagnostics | undefined
  },
) => Promise<Record<string, unknown>>

export type PersistLiveVoiceTurnFn = (input: {
  sessionId: string
  userText: string
  assistantText: string
  modelId: string
  providerLabel: string
  liveVoiceCallTurn?: LiveVoiceCallTurnMetadata | undefined
}) => Promise<boolean>

export interface LiveVoiceSessionUpdate {
  /** Host report time and the last observation receipt in its source turn. Neither denotes playback. */
  readonly reportedAt?: number
  readonly lastObservationAt?: number
  readonly background?: import('./live-task-updates').LiveBackgroundUpdate | null
  readonly answeredRequestId?: string
  readonly priority?: 'finding' | 'alert'
  /** Local only. Revalidate the original call and Goal before deferred delivery. */
  readonly canReadFinding?: (closing?: boolean) => boolean
  readonly continuing?: boolean
  readonly observation?: boolean
  readonly callId?: string | undefined
  readonly reference?: { readonly callId: string; readonly text: string }
  readonly kind: 'chat' | 'progress' | 'completed' | 'failed' | 'incomplete' | 'approval' | 'question' | 'cancelled' | 'waiting'
  readonly status: LiveVoiceDelegatedTaskStatus
  readonly requestId?: string
  readonly summary: string
  readonly images?: readonly { mimeType: 'image/jpeg' | 'image/png' | 'image/webp'; data: string }[]
  readonly triggerVoiceResponse: boolean
}

export interface LiveVoiceDelegateResult {
  readonly ok: boolean
  readonly delivery?: 'started' | 'steered' | 'queued' | 'already_in_progress' | 'hangup_requested' | undefined
  readonly requestId?: string | undefined
  readonly summary?: string | undefined
  readonly error?: string | undefined
}

export interface LiveVoiceCancelTaskResult {
  readonly ok: boolean
  readonly stopped: boolean
  readonly taskStatus?: 'withdrawn' | 'already_settled' | 'merged' | 'cancelled'
  readonly requestId?: string
  readonly summary?: string
  readonly error?: string | undefined
}

export interface LiveVoiceSessionAgentBridge {
  readonly canAnnotateScreen?: () => boolean | Promise<boolean>
  readonly prepareTransport?: (sessionId: string, hint: LiveVoiceSessionAgentRouteHint | undefined, signal: AbortSignal) => Promise<void>
  readonly prewarmSession?: (sessionId: string, hint: LiveVoiceSessionAgentRouteHint | undefined, options: Readonly<{ screenReplies: boolean }>, signal: AbortSignal) => Promise<void>
  readonly desktopAction?: typeof import('./live-desktop-actions').runVoiceDesktopAction
  readonly recallHistory?: (sessionId: string, args: Record<string, unknown>, onlyCallId?: string) => { at: number; role: string; text: string }[]
  readonly observeTranscript?: (sessionId: string, event: Extract<LiveVoiceEventDto, { type: 'turn_sealed' | 'turn_persisted' }>) => void
  readonly readVoicePersona?: (sessionId: string) => string | undefined
  readonly allowPhaseNarration?: (sessionId: string) => boolean
  readonly captureFinding?: typeof import('./live-background-work').captureLiveFinding
  readonly receiveAttention?: (sessionId: string, deliver: (summary: string, images: readonly string[]) => void) => void
  readonly readStartupContext?: ((sessionId: string) => string | undefined) | undefined
  readonly getInitialTaskStatus?: ((sessionId: string, callId?: string) => LiveVoiceDelegatedTaskStatus) | undefined
  readonly delegateTask: (input: {
    sessionId: string
    request: string
    callId?: string | undefined
    readonly goalFromSpeech?: string
    includeFrame?: boolean
    /** Call-local source turn, assigned by the transport, never by tool arguments. */
    modelTurn?: number | undefined
    deliverToChat?: boolean
    delivery?: 'steer' | 'queue' | undefined
    effortHint?: LiveDelegationEffortHint | undefined
    framelessDelegation?: boolean | undefined
    routeHint?: LiveVoiceSessionAgentRouteHint | undefined
  }) => Promise<LiveVoiceDelegateResult>
  readonly cancelTask: (input: {
    sessionId: string
    callId?: string | undefined
    reason?: string | undefined
    scope?: 'followup' | 'session' | undefined
    /** Host admission receipt only. Never selected from tool arguments. */
    followupRequestId?: string | undefined
  }) => Promise<LiveVoiceCancelTaskResult>
  readonly subscribeSessionUpdates?: ((
    sessionId: string,
    listener: (update: LiveVoiceSessionUpdate) => void,
    callId?: string,
  ) => () => void) | undefined
}

export interface LiveVoiceSessionDependencies {
  readonly owner?: LivePerceptionOwnerIdentity
  readonly signal?: AbortSignal | undefined
  readonly watch?: { id?: string; localOnly?: boolean; instruction: string; hit: (id: string, summary: string) => boolean }
  readonly admitCall?: (start: (observe: (event: LiveVoiceEventDto) => void, signal?: AbortSignal) => Promise<LiveVoiceStartResultDto>) => Promise<LiveVoiceStartResultDto>
  readonly configSnapshot?: AppConfig | undefined
  readonly fetchImpl?: typeof fetch | undefined
  readonly connectWebSocket?: ConnectVoiceWebSocket | undefined
  readonly readSessionMetadata?: ((sessionId: string) => Record<string, unknown> | null) | undefined
  readonly disableTools?: boolean
  readonly executeTool?: LiveVoiceToolExecutor | undefined
  readonly persistTurn?: PersistLiveVoiceTurnFn | undefined
  readonly sessionAgentBridge?: LiveVoiceSessionAgentBridge | undefined
  readonly onEvent?: ((event: LiveVoiceEventDto) => void) | undefined
}

export interface ActiveLiveSession {
  readonly duplexRtc?: boolean
  readonly localVideoChanges?: boolean
  readonly candidateFps?: number | undefined
  readonly requestRtcHangup?: () => boolean
  readonly usingRtc?: () => boolean
  readonly videoDiagnostics?: LiveVideoDiagnostics
  readonly media?: (payload: Record<string, unknown>) => Promise<LiveMediaResponse>
  readonly videoAvailable?: () => boolean
  readonly playbackCut?: (payload: Record<string, unknown>) => LiveMediaResponse
  readonly dictation: LiveDictationStream | undefined
  readonly conversational: boolean
  readonly setScreenReplies?: (enabled: boolean) => void
  readonly applyReplyMode?: (screenReplies: boolean) => void
  readonly callId: string
  readonly provider: LiveVoiceProviderId
  readonly channelId: VoiceChannelId | LocalLiveChannelId
  readonly model: string
  readonly voice: string
  readonly sessionId?: string | undefined
  readonly workspacePath?: string | undefined
  readonly inputSampleRate: number
  readonly outputSampleRate: number
  readonly socket: VoiceWebSocketHandle
  readonly emit: (event: LiveVoiceEventDto) => void
  readonly pushSessionUpdate: (update: LiveVoiceSessionUpdate) => void
  readonly flushAndClose: (reason?: string) => Promise<void>
  readonly sendAudioChunk: (pcmBase64: string, sampleRate: number, first?: boolean, recordingEndMs?: number) => void
  readonly sendAudioStreamEnd: () => void
  readonly interrupt: () => void
}
