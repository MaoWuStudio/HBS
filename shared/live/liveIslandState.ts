// SPDX-License-Identifier: MPL-2.0
import type { LiveVideoSource, LiveVoiceDelegatedTaskStatus, LiveVoiceSnapshot, LiveVoiceStatus } from '../contracts/voiceRouting'
import type { ComputerUseStatusSnapshot } from '../computer-use/computerUseState'

import type { LivePerceptionOwnerIdentity } from './identity'
export type { LivePerceptionActorKind, LivePerceptionOwnerIdentity } from './identity'

export interface LiveVideoTarget {
  readonly sourceKind: 'screen' | 'window' | 'camera' | 'tab'
  readonly windowId?: string
  readonly monitorId?: string
  readonly tabId?: string
  readonly title?: string
}

export interface LiveVideoFrame extends LiveVideoTarget {
  readonly width: number
  readonly height: number
  readonly capturedAt: number
  readonly mimeType: 'image/jpeg' | 'image/png'
  readonly data: string
}
export interface LiveIslandPreviewFrame {
  readonly sourceKind: LiveVideoTarget['sourceKind']
  readonly title?: string
  readonly width: number
  readonly height: number
  readonly capturedAt: number
  readonly mimeType: 'image/jpeg' | 'image/png'
  readonly data: string
}
export type LiveWatchPacket =
  | { readonly type: 'open' | 'close'; readonly id: string }
  | { readonly type: 'frame'; readonly id: string; readonly data: string; readonly pcm?: string; readonly sampleRate?: number }

export type LiveWatchMedia =
  | { readonly type: 'offer'; readonly callId: string; readonly sdp: string }
  | { readonly type: 'rtc'; readonly callId: string; readonly event: Record<string, unknown> }
  | { readonly type: 'failed'; readonly callId: string }

export type LiveVideoFrameTap =
  | {
      readonly guideKey?: string
      readonly refreshId?: string
      readonly callId: string
      readonly frame: LiveVideoFrame | null
      readonly tabAudioAvailable?: boolean
    }
  | {
      readonly callId: string
      readonly refreshId: string
      readonly unchanged: true
    }
export interface LiveCallLevels {
  readonly muted: boolean
  readonly speakerMuted: boolean
  readonly micLevel: number
  readonly outputLevel: number
  readonly elapsedSeconds: number
  readonly secretaryName?: string
  readonly secretaryAvatar?: string
}
export interface LiveIslandCall extends LiveCallLevels, LiveVoiceSnapshot {
  readonly callId: string
  /** Undefined for spoken calls. An empty string keeps the screen reply mode between answers. */
  readonly screenReply?: string
  readonly textOnly?: boolean
  readonly owner: LivePerceptionOwnerIdentity
  readonly status: LiveVoiceStatus
  /** False when the call cannot accept a new screen share. Omitted until known. */
  readonly videoAvailable?: boolean
  readonly videoActive: boolean
  readonly videoSourceKind: LiveVideoTarget['sourceKind'] | null
  readonly videoTitle?: string
  readonly delegatedTaskStatus: LiveVoiceDelegatedTaskStatus
  readonly errorReasonCode?: string
  readonly errorMessage?: string
  readonly settingsRoute?: string
  readonly settingsLabel?: string
}
export interface LiveIslandWatch {
  readonly watchId: string
  readonly owner: LivePerceptionOwnerIdentity
  readonly targetTitle: string
  readonly targetScope: 'window' | 'desktop' | 'tab'
  readonly conditionSummary: string
  readonly startedAt: number
  readonly reusedCallId?: string
}
export interface LiveIslandSnapshot {
  readonly hostVisible: boolean
  /** Transient hint below the pill. No extra row while the call is healthy. */
  readonly delayHint?: 'network' | 'model' | 'waiting' | 'local-starting'
  /** Available space on the host display in device-independent pixels. */
  readonly islandArea?: { readonly width: number; readonly height: number }
  readonly phase: 'idle' | 'connecting' | 'listening' | 'standby' | 'thinking' | 'speaking' | 'watching' | 'working'
    | 'paused' | 'compacting' | 'waiting_approval' | 'waiting_question' | 'error'
  readonly call: LiveIslandCall | null
  readonly watch: LiveIslandWatch | null
  readonly desktopControl: Pick<ComputerUseStatusSnapshot, 'sessionId' | 'rootSessionId' | 'status' | 'targetScope'
    | 'controllerLabel' | 'targetWindowTitle' | 'activeStepTitle' | 'waitingForInput' | 'queuedControllers' | 'scrolling' | 'waitingForScene'>
    & { readonly observing?: boolean; readonly betweenSteps?: boolean; readonly failed?: boolean } | null
  readonly expanded: boolean
}
export type LiveVideoRequest = {
  readonly action: 'share_camera' | 'share_screen' | 'share_window'
  readonly query?: string
}
export type LiveVideoCommand = LiveVideoRequest | { readonly action: 'stop' } | { readonly action: 'open_picker' }

export function matchLiveVideoSource(request: LiveVideoRequest, sources: readonly LiveVideoSource[]) {
  if (request.action === 'share_camera') return sources.find(source => source.kind === 'camera')
  if (request.action === 'share_screen') return sources.find(source => source.kind === 'screen' && source.primary)
  const normalize = (s: string) => s.normalize('NFKC').replace(/\s+/gu, '').toLowerCase()
  const query = request.query && normalize(request.query)
  if (!query) return
  const candidates = sources.filter(s => (s.kind === 'window' || s.kind === 'browser') && normalize(s.name).includes(query))
  return candidates.length === 1 ? candidates[0] : undefined
}

export type LiveIslandControlAction =
  | { readonly type: 'invite-call'; readonly sessionId: string; readonly request?: LiveVideoRequest }
  | { readonly type: 'request-video'; readonly callId: string; readonly request: LiveVideoRequest; readonly voiceToken?: string }
  | { readonly type: 'set-share-audio'; readonly callId: string; readonly enabled: boolean; readonly windowId?: string | null }
  | { readonly type: 'toggle-share-audio' | 'toggle-mic' | 'toggle-speaker' | 'toggle-screen-replies' | 'hangup' | 'stop-video' | 'open-video-picker'; readonly callId: string }
  | { readonly type: 'stop-watch'; readonly watchId: string }
  | { readonly type: 'pause-desktop' | 'resume-desktop' | 'stop-desktop' | 'focus-owner-session' | 'continue-desktop-session'; readonly sessionId: string }
  | { readonly type: 'open-route'; readonly route: string; readonly hangupCallId?: string }
  | { readonly type: 'set-expanded'; readonly expanded: boolean }

export interface LiveIslandBounds {
  readonly width: number
  readonly height: number
  readonly ignoreMouseEvents?: boolean
}

/** Scale gently around a 1080p workspace. The OS already accounts for display DPI. */
export function liveIslandScale(width: number, height: number) {
  const ratio = Math.min(width / 1920, height / 1040)
  const scale = Math.round(10 * Math.sqrt(ratio)) / 8
  // The expanded panel is 364px plus a 10px transparent inset on each side.
  return Math.min(width / 384, 1.5, Math.max(1, scale))
}

export const LIVE_ISLAND_IPC = {
  get: 'live-island:get', changed: 'live-island:changed', control: 'live-island:control',
  bounds: 'live-island:bounds', preview: 'live-island:preview', levels: 'live-island:levels', command: 'live-island:command',
  watchMedia: 'live-watch:media', watchPacket: 'live-watch:packet',
  frame: 'live-voice:frame-tap',
} as const
