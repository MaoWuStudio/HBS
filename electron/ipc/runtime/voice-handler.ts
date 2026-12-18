// SPDX-License-Identifier: MPL-2.0
import { cancelSecretaryAttempt, failSecretaryCall, withSecretaryCall } from '../../services/secretary/secretary-calls'
import { ipcMain, type BrowserWindow, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron'
import { VOICE_IPC_CHANNELS, type LiveVoiceControlDto, type LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { getDefaultDictationRecordingStore } from '../../services/voice/dictation-recording-store'
import { getDefaultLiveVoiceRecordingStore } from '../../services/voice/live-voice-recording-store'
import { liveVoiceSessionManager } from '../../services/voice/live-voice-session-service'
import { synthesizeSpeech, transcribeSpeech } from '../../services/voice/runtime-voice-service'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from './host-pinned-app-trust'
import { hostLiveVoiceSessionAgentBridge } from './voice-session-agent-bridge'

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

  const forwardLiveEvent = (payload: LiveVoiceEventDto) => {
    const win = windowGetter()
    if (!win || win.isDestroyed() || win.webContents.isDestroyed()) return
    win.webContents.send(VOICE_IPC_CHANNELS.liveEvent, payload)
  }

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

  handle(VOICE_IPC_CHANNELS.liveStart, (_event, payload: unknown) =>
    withSecretaryCall(payload,()=>liveVoiceSessionManager.hasActiveCall(),observe=>liveVoiceSessionManager.startSession(payload, {
      onEvent: event=>{observe(event);forwardLiveEvent(event)},
      sessionAgentBridge: hostLiveVoiceSessionAgentBridge,
    }),id=>liveVoiceSessionManager.stopSession(id)),
  )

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
    if (payload && typeof payload==='object' && 'secretaryError' in payload && typeof payload.secretaryError==='string') failSecretaryCall(callId,payload.secretaryError)
    return cancelSecretaryAttempt(callId) || liveVoiceSessionManager.stopSession(callId)
  })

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

async function runCancellable<T>(event: IpcMainInvokeEvent, active: Map<string, AbortController>, id: unknown,
  execute: (signal: AbortSignal) => Promise<T>) {
  if (typeof id !== 'string' || !id.trim() || active.has(id)) throw new TypeError('无效的听写请求标识。')
  const controller = new AbortController()
  const cancel = () => controller.abort()
  active.set(id, controller)
  event.sender.once('destroyed', cancel)
  event.sender.once('did-start-loading', cancel)
  try {
    return await execute(controller.signal)
  } finally {
    active.delete(id)
    event.sender.off('destroyed', cancel)
    event.sender.off('did-start-loading', cancel)
  }
}

export async function shutdownVoiceHandlers(): Promise<void> {
  for (const controller of pendingReviews.values()) controller.abort()
  for (const controller of transcriptions.values()) controller.abort()
  await liveVoiceSessionManager.shutdownAll('application_shutdown')
}
