// SPDX-License-Identifier: MPL-2.0
import { liveSources } from './live-video-sources'
import { armTrustedInitialVideo, liveDocumentSignal } from './live-video-grant'
import { watchMedia } from '../../services/voice/live-watch'
import { handleVoiceMediaPermissions } from './live-media-permissions'
import { cancelSecretaryAttempt, failSecretaryCall, withSecretaryCall } from '../../services/secretary/secretary-calls'
import { ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent, type MessagePortMain } from 'electron'
import { VOICE_IPC_CHANNELS, type LiveVoiceControlDto, type LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { getDefaultDictationRecordingStore } from '../../services/voice/dictation-recording-store'
import { getDefaultLiveVoiceRecordingStore } from '../../services/voice/live-voice-recording-store'
import { liveVoiceSessionManager } from '../../services/voice/live-voice-session-service'
import { synthesizeSpeech, transcribeSpeech } from '../../services/voice/runtime-voice-service'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from './host-pinned-app-trust'
import { hostLiveVoiceSessionAgentBridge, liveOwner } from '../../services/voice/live-session-context-bridge'
import { livePerception, liveRecord } from '../../services/voice/live-perception-coordinator'
import { LIVE_ISLAND_IPC } from '@shared/live/liveIslandState'
import { acquireBackgroundThrottlingBypass } from './window-background-throttling'

export function registerVoiceHandlers(
  windowGetter: () => BrowserWindow | null,
  hostPinnedAppLocation: HostPinnedAppLocation,
): void {
  const handle = <Args extends unknown[], Result>(
    channel: string,
    listener: (event: IpcMainInvokeEvent, ...args: Args) => Result,
  ) => {
    ipcMain.handle(channel, (event, ...args: Args) => {
      assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      return listener(event, ...args)
    })
  }

  const on = <Args extends unknown[]>(
    channel: string,
    listener: (event: IpcMainEvent, ...args: Args) => void,
  ) => {
    ipcMain.on(channel, (event, ...args: Args) => {
      try {
        assertHostPinnedMainFrame(event, windowGetter, hostPinnedAppLocation)
      } catch {
        return
      }
      listener(event, ...args)
    })
  }

  // Keep the control plane on trusted IPC. Only PCM and ordered cuts go directly to
  // the audio thread, so a renderer long task cannot starve an established stream.
  const playback = new Map<string, { port: MessagePortMain; sequence: number; ready: boolean }>()
  const legacyReply = new Set<string>()
  on(VOICE_IPC_CHANNELS.livePlayback, (event, callId: unknown) => {
    // Electron omits ports entirely on the send() used for explicit detach.
    const port = event.ports?.[0]
    if (!port) {
      if (typeof callId === 'string') {
        playback.get(callId)?.port.close()
        playback.delete(callId)
      }
      return
    }
    if (typeof callId !== 'string' || playback.has(callId) || !liveVoiceSessionManager.canStreamPlayback(callId)) {
      port.close()
      return
    }
    const pipe = { port, sequence: 0, ready: false }
    playback.set(callId, pipe)
    port.once('message', ({ data }: { data: unknown }) => {
      if (data === 'ready') pipe.ready = true
      else port.close()
    })
    port.once('close', () => { if (playback.get(callId) === pipe) playback.delete(callId) })
    port.start()
  })

  const forwardLiveEvent = (payload: LiveVoiceEventDto) => {
    const pipe = playback.get(payload.callId)
    const terminal = payload.type === 'status' && payload.endedAt !== undefined
    // An early greeting may already have sources scheduled on the old clock.
    // Never split a single reply across the two players during the handshake.
    if (pipe?.ready && !legacyReply.has(payload.callId)) {
      try {
        if (payload.type === 'audio_out') {
          const bytes = Buffer.from(payload.pcmBase64, 'base64')
          if (bytes.length < 2) return
          // Copy only this slice, never transfer a pooled Node buffer to the renderer.
          const pcm = new Int16Array(bytes.length >>> 1)
          new Uint8Array(pcm.buffer).set(bytes.subarray(0, pcm.byteLength))
          pipe.port.postMessage({ type: 'pcm', pcm, rate: payload.sampleRate, playbackId: payload.playbackId, sequence: ++pipe.sequence })
          return
        }
        if (payload.type === 'interrupted') pipe.port.postMessage({ type: 'cut', sequence: ++pipe.sequence })
        if (payload.type === 'interrupted' || payload.type === 'turn_sealed' || payload.type === 'turn_persisted'
          || payload.type === 'remote_hangup_requested' || terminal) {
          payload = { ...payload, afterAudio: pipe.sequence }
        }
      } catch {
        pipe.ready = false
        pipe.port.close()
      }
    }
    if (payload.type === 'audio_out') legacyReply.add(payload.callId)
    if (
      payload.type === 'interrupted'
      || payload.type === 'turn_sealed'
      || (payload.type === 'status' && payload.status === 'listening')
      || terminal
    ) legacyReply.delete(payload.callId)
    if (terminal) {
      pipe?.port.close()
      playback.delete(payload.callId)
    }
    const win = windowGetter()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    win.webContents.send(VOICE_IPC_CHANNELS.liveEvent, payload)
  }

  livePerception.guideDelivery = forwardLiveEvent
  livePerception.frameRefreshDelivery = forwardLiveEvent

  // Keep the renderer's live video capture and timers unthrottled while a call is
  // active behind fullscreen or maximized desktop apps.
  let throttledContents: Electron.WebContents | undefined
  let releaseBackgroundThrottling: (() => void) | undefined
  const syncCallBackgroundThrottling = () => {
    const call = livePerception.activeCall
    const active = !!call && call.status !== 'error'
    const contents = active ? windowGetter()?.webContents : undefined
    const target = contents && !contents.isDestroyed() ? contents : undefined
    if (target === throttledContents) return
    releaseBackgroundThrottling?.()
    releaseBackgroundThrottling = undefined
    throttledContents = undefined
    if (!target) return
    throttledContents = target
    releaseBackgroundThrottling = acquireBackgroundThrottlingBypass(target)
  }
  livePerception.subscribe(syncCallBackgroundThrottling)
  syncCallBackgroundThrottling()

  handle(VOICE_IPC_CHANNELS.transcribe, (event, payload: unknown) => {
    const secretary = !!payload && typeof payload === 'object' && 'secretaryDictation' in payload && payload.secretaryDictation === true
    const id = payload && typeof payload === 'object' && 'transcriptionId' in payload ? payload.transcriptionId : undefined
    const recognize = (signal?: AbortSignal) => transcribeSpeech(secretary ? { ...payload, privateInput: true } : payload, {
      dictationPurpose: 'batch', secretaryDictation: secretary, signal,
    })
    return id === undefined ? recognize() : runCancellable(event, transcriptions, id, recognize)
  })
  on(VOICE_IPC_CHANNELS.cancelTranscription, (_event, id: unknown) => {
    if (typeof id === 'string') transcriptions.get(id)?.abort()
  })
  handle(VOICE_IPC_CHANNELS.finishDictation, (_event, payload: unknown) => {
    if (!payload || typeof payload !== 'object' || !('callId' in payload) || typeof payload.callId !== 'string' || !payload.callId) {
      throw new TypeError('无效的听写标识。')
    }
    return liveVoiceSessionManager.finishDictation(payload.callId)
  })
  handle(VOICE_IPC_CHANNELS.reviewDictation, async (event, payload: unknown) => {
    if (!payload || typeof payload !== 'object' || !('requestId' in payload)) {
      throw new TypeError('无效的听写整理请求。')
    }
    return runCancellable(event, pendingReviews, payload.requestId, async signal => {
      const { reviewSpeech } = await import('../../services/voice/dictation-review')
      return reviewSpeech(payload, signal)
    })
  })
  on(VOICE_IPC_CHANNELS.cancelDictationReview, (_event, id: unknown) => {
    if (typeof id === 'string') pendingReviews.get(id)?.abort()
  })
  handle(VOICE_IPC_CHANNELS.synthesize, (_event, payload: unknown) => synthesizeSpeech(payload))

  handle(VOICE_IPC_CHANNELS.liveMedia, (_event, payload: unknown) => liveVoiceSessionManager.handleMedia(payload))
  handle(VOICE_IPC_CHANNELS.liveSources, (event, payload: unknown) => liveSources(event.sender, payload))
  handle(VOICE_IPC_CHANNELS.mediaPermissions, (event, payload: unknown) => handleVoiceMediaPermissions(event.sender, payload))
  handle(LIVE_ISLAND_IPC.watchMedia, async (_event, raw: unknown) => {
    return watchMedia(raw)
  })
  on(LIVE_ISLAND_IPC.frame, (_event, raw: unknown) => { livePerception.tap(raw) })
  on(LIVE_ISLAND_IPC.levels, (_event, raw: unknown) => { livePerception.levels(raw) })
  handle(VOICE_IPC_CHANNELS.liveStart, async (event, payload: unknown) => {
    const page = liveDocumentSignal(event.sender)
    const session = liveRecord(payload) && typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
    const attempt = liveRecord(payload) ? payload.callAttemptId : undefined
    const rawInitialVideo = liveRecord(payload) && liveRecord(payload.initialVideoSource) ? payload.initialVideoSource : undefined
    const initialVideoSource: { kind: 'screen' | 'window'; id: string } | undefined = rawInitialVideo
      && (rawInitialVideo.kind === 'screen' || rawInitialVideo.kind === 'window')
      && typeof rawInitialVideo.id === 'string' && rawInitialVideo.id.trim()
      ? { kind: rawInitialVideo.kind, id: rawInitialVideo.id }
      : undefined
    const trustedClickPromise = initialVideoSource
      ? event.sender.executeJavaScript('navigator.userActivation.isActive').then(value => value === true, () => false)
      : Promise.resolve(false)
    let ended = false
    let connectedId: string | undefined
    const release = () => {
      if (!connectedId || ended) return
      const id = connectedId
      connectedId = undefined
      playback.get(id)?.port.close()
      playback.delete(id)
      legacyReply.delete(id)
      void liveVoiceSessionManager.stopSession(id, 'renderer_lost').catch(error => console.warn('[Live] Renderer cleanup failed', error))
    }
    const dial = (signal: AbortSignal) => liveVoiceSessionManager.startSession(payload, {
      owner: liveOwner(session),
      signal,
      admitCall: start => withSecretaryCall(payload, () => liveVoiceSessionManager.hasActiveCall(), start,
        id => liveVoiceSessionManager.stopSession(id)),
      onEvent: event => {
        if (event.type === 'status' && event.endedAt !== undefined) {
          ended = true
          page.removeEventListener('abort', release)
        }
        if (!page.aborted) forwardLiveEvent(event)
      },
      sessionAgentBridge: hostLiveVoiceSessionAgentBridge,
    })
    const result = await (attempt === undefined ? dial(page) : runCancellable(event, pendingCalls, attempt, dial))
    if (result.ok && result.callId && !ended) {
      connectedId = result.callId
      if (page.aborted) release()
      else page.addEventListener('abort', release, { once: true })
    }
    const trustedClick = await trustedClickPromise
    if (page.aborted) return { ok: false, reasonCode: 'call_cancelled' }
    if (!ended && trustedClick && initialVideoSource && result.ok && result.callId && !event.sender.isDestroyed()) {
      const initialVideoToken = armTrustedInitialVideo(event.sender, result.callId, initialVideoSource)
      return { ...result, initialVideoToken }
    }
    return result
  })

  handle(VOICE_IPC_CHANNELS.liveInterrupt, (_event, payload: unknown) => {
    const callId = payload && typeof payload === 'object' && typeof (payload as Partial<LiveVoiceControlDto>).callId === 'string'
      ? (payload as Partial<LiveVoiceControlDto>).callId!
      : ''
    return liveVoiceSessionManager.interruptSession(callId)
  })

  handle(VOICE_IPC_CHANNELS.liveStop, (_event, payload: unknown) => {
    const callId = payload && typeof payload === 'object' && typeof (payload as Partial<LiveVoiceControlDto>).callId === 'string'
      ? (payload as Partial<LiveVoiceControlDto>).callId!
      : ''
    const pending = pendingCalls.get(callId)
    if (pending) {
      pending.abort()
      return true
    }
    if (payload && typeof payload==='object' && 'secretaryError' in payload && typeof payload.secretaryError==='string') failSecretaryCall(callId,payload.secretaryError)
    return cancelSecretaryAttempt(callId) || liveVoiceSessionManager.stopSession(callId)
  })

  handle(VOICE_IPC_CHANNELS.liveRecordingVideo, (_event, payload: unknown) =>
    getDefaultLiveVoiceRecordingStore().saveConfiguredVideo(payload),
  )

  handle(VOICE_IPC_CHANNELS.liveRecordingSave, (_event, payload: unknown) =>
    getDefaultLiveVoiceRecordingStore().save(payload),
  )

  handle(VOICE_IPC_CHANNELS.liveRecordingLoad, (_event, payload: unknown) =>
    getDefaultLiveVoiceRecordingStore().load(payload),
  )

  handle(VOICE_IPC_CHANNELS.liveRecordingDelete, (_event, payload: unknown) =>
    getDefaultLiveVoiceRecordingStore().delete(payload),
  )

  handle(VOICE_IPC_CHANNELS.dictationRecordingSave, (_event, payload: unknown) =>
    getDefaultDictationRecordingStore().save(payload),
  )

  handle(VOICE_IPC_CHANNELS.dictationRecordingList, () =>
    getDefaultDictationRecordingStore().list(),
  )

  handle(VOICE_IPC_CHANNELS.dictationRecordingLoad, (_event, payload: unknown) =>
    getDefaultDictationRecordingStore().load(payload),
  )

  handle(VOICE_IPC_CHANNELS.dictationRecordingRetranscribe, (_event, payload: unknown) =>
    getDefaultDictationRecordingStore().retranscribe(payload),
  )

  handle(VOICE_IPC_CHANNELS.dictationRecordingDelete, (_event, payload: unknown) =>
    getDefaultDictationRecordingStore().delete(payload),
  )

  on(VOICE_IPC_CHANNELS.liveAudioIn, (_event, payload: unknown) => {
    liveVoiceSessionManager.sendAudioChunk(payload)
  })

  on(VOICE_IPC_CHANNELS.liveAudioEnd, (_event, payload: unknown) => {
    const callId = payload && typeof payload === 'object' && typeof (payload as Partial<LiveVoiceControlDto>).callId === 'string'
      ? (payload as Partial<LiveVoiceControlDto>).callId!
      : ''
    if (callId) liveVoiceSessionManager.sendAudioStreamEnd(callId)
  })
}

const pendingReviews = new Map<string, AbortController>()
const transcriptions = new Map<string, AbortController>()
const pendingCalls = new Map<string, AbortController>()

async function runCancellable<T>(event: IpcMainInvokeEvent, active: Map<string, AbortController>, id: unknown,
  execute: (signal: AbortSignal) => Promise<T>) {
  if (typeof id !== 'string' || !id.trim() || active.has(id)) throw new TypeError('无效的语音请求标识。')
  const controller = new AbortController()
  const page = liveDocumentSignal(event.sender)
  const cancel = () => controller.abort()
  active.set(id, controller)
  event.sender.once('destroyed', cancel)
  page.addEventListener('abort', cancel, { once: true })
  try {
    return await execute(controller.signal)
  } finally {
    active.delete(id)
    event.sender.off('destroyed', cancel)
    page.removeEventListener('abort', cancel)
  }
}

export async function shutdownVoiceHandlers(): Promise<void> {
  for (const controller of pendingCalls.values()) controller.abort()
  for (const controller of pendingReviews.values()) controller.abort()
  for (const controller of transcriptions.values()) controller.abort()
  await liveVoiceSessionManager.shutdownAll('application_shutdown')
}
