// SPDX-License-Identifier: MPL-2.0
import { act, createElement, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import { MemoryRouter, useLocation } from 'react-router-dom'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PROVISIONAL_SESSION_METADATA_KEY } from '@shared/chat/provisionalSessionLifecycle'
import type { LiveVoiceEventDto } from '@shared/contracts/modalityRouting'
import type { LiveIslandControlAction, LiveIslandSnapshot, LiveWatchPacket, LiveWatchMedia } from '@shared/live/liveIslandState'
import { I18nProvider } from '@/i18n/I18nProvider'
import { resetComputerUseStateForTesting } from '@/features/computer-use/computerUseState'
import { PrototypeUiProvider } from '@/frontends/default/shell/PrototypeUi'
import { ComputerUseStatusCapsule } from '@/frontends/default/shell/ComputerUseStatusCapsule'
import { initialState, useWorkbenchStore } from '@/store'
import { encodeFloat32ToBase64Pcm16, GaplessPcmPlayer } from './liveAudioBridge'
import { LiveVideoSession } from './liveVideoSession'
import { LiveCallPersistence, LiveCallRecording } from './liveCallPersistence'
import { LiveDynamicIslandView } from './liveIslandHost'
import { LiveScreenReply } from './LiveScreenReply'
import {
  getLiveVoiceRuntimeSnapshot,
  hangupGlobalLiveVoiceCall,
  resetGlobalLiveVoiceForTesting,
  selectLiveVideoSource,
  syncPersistedTurnToStore,
  setLiveVoiceCollapsed,
  startGlobalLiveVoiceCall,
  useActiveLiveVoiceCallIdForSession,
  type LiveVoiceRuntimeSnapshot,
} from './liveVoiceController'
import {
  LiveVoiceComposerAttachment,
  LiveVoiceFloatingIsland,
} from './LiveVoiceCallSurface'
import { SecretaryCallWindow } from './SecretaryCallWindow'

const frontendApiMocks = vi.hoisted(() => ({
  activate: vi.fn(async () => ({ ok: true as const })),
  beginDraft: vi.fn(),
  send: vi.fn(async () => ({ ok: true as const })),
}))

vi.mock('@hongbaoshu/frontend-api/experimental', () => ({
  useHbsAppWindowActions: () => ({}),
  useHbsSessionActions: () => ({ activate: frontendApiMocks.activate, beginDraft: frontendApiMocks.beginDraft }),
  useHbsConversationActions: () => ({ send: frontendApiMocks.send }),
}))

describe('Live Voice lifecycle, Dynamic Island & cross-surface conflict guardrails', () => {
  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    frontendApiMocks.activate.mockClear()
    frontendApiMocks.send.mockClear()
  })

  afterEach(async () => {
    await act(async () => {
      await resetGlobalLiveVoiceForTesting()
    })
    resetComputerUseStateForTesting()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('opens a silent send-only watch, forwards frames, PCM and events and releases all tracks on close', async () => {
    const { installLiveWatchRtcBridge } = await import('./liveWatchRtcBridge')
    let emit!: (packet: LiveWatchPacket) => void
    const detach = vi.fn(), stopVideo = vi.fn(), stopAudio = vi.fn(), close = vi.fn()
    const command = { type: 'session.thinking.append', event_id: 'event', delegation_id: 'delegate', content: '已处理' }
    const send = vi.fn(async (packet: LiveWatchMedia) => packet.type === 'offer' ? { sdp: 'answer' } : { command })
    const add = vi.fn(), answer = vi.fn(), draw = vi.fn(), requestFrame = vi.fn(), connect = vi.fn()
    const events = { readyState: 'open', send: vi.fn(), onmessage: undefined as ((event: { data: string }) => void) | undefined }
    const video = { stop: stopVideo, requestFrame }, audio = { stop: stopAudio }
    const createBuffer = vi.fn(() => ({ duration: 0.02, getChannelData: () => new Float32Array(1) }))
    const output = { stream: { getTracks: () => [audio], getAudioTracks: () => [audio] } }
    const closeAudio = vi.fn(async () => {})
    vi.stubGlobal('AudioContext', class {
      currentTime = 0
      createMediaStreamDestination = () => output
      createBuffer = createBuffer
      createBufferSource = () => ({ connect, start: vi.fn() })
      close = closeAudio
    })
    vi.stubGlobal('RTCPeerConnection', class {
      createDataChannel = () => events
      createOffer = async () => ({ sdp: 'offer' })
      setLocalDescription = async () => {}
      setRemoteDescription = answer
      addTransceiver = add
      close = close
    })
    vi.stubGlobal('Image', class { width = 3840; height = 2160; decode = async () => {} })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: draw } as unknown as CanvasRenderingContext2D)
    const original = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'captureStream')
    Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', { configurable: true,
      value: () => ({ getTracks: () => [video], getVideoTracks: () => [video] }) })
    const dispose = installLiveWatchRtcBridge({
      onLiveWatchPacket: cb => { emit = cb; return detach },
      sendLiveWatchMedia: send,
    })
    try {
      emit({ type: 'open', id: 'one' })
      await vi.waitFor(() => expect(answer).toHaveBeenCalledWith({ type: 'answer', sdp: 'answer' }))
      expect(send).toHaveBeenCalledWith({ type: 'offer', callId: 'one', sdp: 'offer' })
      expect(add.mock.calls.map(([, options]) => options.direction)).toEqual(['sendonly', 'sendonly'])
      events.onmessage?.({ data: '{"type":"session.started"}' })
      expect(send).toHaveBeenLastCalledWith({ type: 'rtc', callId: 'one', event: { type: 'session.started' } })
      await vi.waitFor(() => expect(events.send).toHaveBeenCalledWith(JSON.stringify(command)))
      emit({ type: 'frame', id: 'old', data: 'stale' })
      emit({ type: 'frame', id: 'one', data: '/9j/', pcm: 'AAA=', sampleRate: 24000 })
      await vi.waitFor(() => expect(draw).toHaveBeenCalledOnce())
      expect(draw).toHaveBeenCalledWith(expect.anything(), 0, 0, 1056, 594)
      expect(requestFrame).toHaveBeenCalledOnce()
      expect(createBuffer).toHaveBeenCalledWith(1, 1, 24000)
      expect(connect.mock.calls).toEqual([[output]])
      emit({ type: 'close', id: 'one' })
      for (const fn of [close, closeAudio, stopVideo, stopAudio]) expect(fn).toHaveBeenCalledOnce()
      expect(send).toHaveBeenCalledTimes(2)
      emit({ type: 'open', id: 'two' })
      dispose()
      emit({ type: 'open', id: 'late' })
      await Promise.resolve()
      expect(send).toHaveBeenCalledTimes(3)
      expect(send).toHaveBeenLastCalledWith({ type: 'failed', callId: 'two' })
      for (const fn of [close, closeAudio, stopVideo, stopAudio]) expect(fn).toHaveBeenCalledTimes(2)
    } finally {
      dispose()
      if (original) Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', original)
      else Reflect.deleteProperty(HTMLCanvasElement.prototype, 'captureStream')
    }
    expect(detach).toHaveBeenCalledOnce()
  })

  it('draws live-watch video frames without hanging when AudioContext stays suspended, then schedules audio once running', async () => {
    const { installLiveWatchRtcBridge } = await import('./liveWatchRtcBridge')
    let emit!: (packet: LiveWatchPacket) => void
    const send = vi.fn(async (packet: LiveWatchMedia) => packet.type === 'offer' ? { sdp: 'answer' } : {})
    const draw = vi.fn(), requestFrame = vi.fn(), createBuffer = vi.fn(() => ({ duration: 0.02, getChannelData: () => new Float32Array(1) }))
    const startAudio = vi.fn(), resume = vi.fn(() => new Promise<void>(() => {}))
    let audioState: AudioContextState = 'suspended'
    const audioTrack = { stop: vi.fn() }, videoTrack = { stop: vi.fn(), requestFrame }
    const output = { stream: { getTracks: () => [audioTrack], getAudioTracks: () => [audioTrack] } }
    vi.stubGlobal('AudioContext', class {
      get state() { return audioState }
      currentTime = 0
      resume = resume
      createMediaStreamDestination = () => output
      createBuffer = createBuffer
      createBufferSource = () => ({ connect: vi.fn(), start: startAudio })
      close = vi.fn(async () => {})
    })
    vi.stubGlobal('RTCPeerConnection', class {
      createDataChannel = () => ({})
      createOffer = async () => ({ sdp: 'offer' })
      setLocalDescription = async () => {}
      setRemoteDescription = async () => {}
      addTransceiver = vi.fn()
      close = vi.fn()
    })
    vi.stubGlobal('Image', class { width = 320; height = 180; decode = async () => {} })
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({ drawImage: draw } as unknown as CanvasRenderingContext2D)
    const original = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, 'captureStream')
    Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', { configurable: true,
      value: () => ({ getTracks: () => [videoTrack], getVideoTracks: () => [videoTrack] }) })
    const dispose = installLiveWatchRtcBridge({
      onLiveWatchPacket: cb => { emit = cb; return vi.fn() },
      sendLiveWatchMedia: send,
    })
    try {
      emit({ type: 'open', id: 'sus-1' })
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'offer', callId: 'sus-1', sdp: 'offer' }))
      emit({ type: 'frame', id: 'sus-1', data: '/9j/', pcm: 'AAA=', sampleRate: 24000 })
      await vi.waitFor(() => expect(draw).toHaveBeenCalledTimes(1))
      expect(requestFrame).toHaveBeenCalledTimes(1)
      expect(resume).toHaveBeenCalledTimes(1)
      expect(createBuffer).not.toHaveBeenCalled()
      expect(startAudio).not.toHaveBeenCalled()

      audioState = 'running'
      emit({ type: 'frame', id: 'sus-1', data: '/9j/', pcm: 'AAA=', sampleRate: 24000 })
      await vi.waitFor(() => expect(draw).toHaveBeenCalledTimes(2))
      expect(createBuffer).toHaveBeenCalledWith(1, 1, 24000)
      expect(startAudio).toHaveBeenCalledTimes(1)
    } finally {
      dispose()
      if (original) Object.defineProperty(HTMLCanvasElement.prototype, 'captureStream', original)
      else Reflect.deleteProperty(HTMLCanvasElement.prototype, 'captureStream')
    }
  })

  it.each(['bridge', 'broken', 'large'])('keeps history contiguous after a call adds more than 64 messages (%s)', async scenario => {
    const sessionId = 'pages'
    const rows = (first: number, last: number) => Array.from({ length: last - first + 1 }, (_, i) => ({
      role: 'user' as const, id: 'm' + (first + i), timestamp: first + i, isComplete: true, content: 'voice', historySequence: first + i,
    }))
    const page = (first: number, last: number) => ({ messages: rows(first, last), historyRevision: 5,
      firstHistorySequence: first, lastHistorySequence: last, hasMore: true })
    const start = scenario === 'large' ? 600 : 165
    const loadMessagePage = vi.fn(async ({ beforeMessageId }: { beforeMessageId?: string }) => {
      if (!beforeMessageId) return page(start, start + 63)
      if (scenario === 'broken') return page(110, 160)
      return beforeMessageId === 'm165' ? page(101, 164) : page(37, 100)
    })
    vi.stubGlobal('workbench', { loadMessagePage })
    useWorkbenchStore.setState({ ...initialState, currentSessionId: sessionId, messages: rows(1, 96),
      messageHistoryBySession: { [sessionId]: { historyRevision: 4, firstHistorySequence: 1, hasMore: false, loading: false } } })
    await syncPersistedTurnToStore(sessionId)
    const state = useWorkbenchStore.getState()
    const first = scenario === 'bridge' ? 1 : start
    expect(state.messages.map(item => item.historySequence)).toEqual(rows(first, start + 63).map(item => item.historySequence))
    expect(state.messageHistoryBySession[sessionId]).toMatchObject({ firstHistorySequence: first, hasMore: first !== 1, historyRevision: 5 })
    expect(loadMessagePage).toHaveBeenCalledTimes(scenario === 'bridge' ? 3 : scenario === 'broken' ? 2 : 1)
    useWorkbenchStore.setState(initialState)
  })

  it('never withdraws or adopts a replacement draft with the same session ID', async () => {
    const original = { sessionId: 'draft-redial', ownerToken: 'original' }
    const abortProvisionalSession = vi.fn()
    const listSessions = vi.fn().mockResolvedValue([])
    const previous = useWorkbenchStore.getState()
    vi.stubGlobal('workbench', { listSessions })
    useWorkbenchStore.setState({
      ...initialState,
      currentSessionId: original.sessionId,
      sessions: [{
        id: original.sessionId, title: '新通话', createdAt: 1, updatedAt: 1, messageCount: 0,
        metadata: { [PROVISIONAL_SESSION_METADATA_KEY]: {
          schemaVersion: 1, kind: 'empty_chat_draft', ownerToken: 'replacement', createdAt: 1,
        } },
      }],
      abortProvisionalSession,
    })
    try {
      const cancelled = new LiveCallRecording()
      cancelled.provisional = original
      await cancelled.abortProvisional()
      expect(abortProvisionalSession).not.toHaveBeenCalled()
      const spoken = new LiveCallRecording()
      spoken.provisional = original
      spoken.bind('old-call', original.sessionId, { ok: true })
      spoken.observe({ type: 'turn_sealed', callId: 'old-call', turnIndex: 0, userText: '旧通话', assistantText: '好的' }, null, false)
      expect(listSessions).not.toHaveBeenCalled()
    } finally { useWorkbenchStore.setState(previous) }
  })

  it.each(['receipt', 'fallback'])('settles a previous recording through its own %s while the same session redials', async path => {
    vi.useFakeTimers()
    let emit!: (event: LiveVoiceEventDto) => void
    const unsubscribe = vi.fn()
    const onLiveVoiceEvent = vi.fn((cb: typeof emit) => { emit = cb; return unsubscribe })
    const page = { messages: [], historyRevision: 1, hasMore: false }
    let release!: () => void
    const firstLoad = new Promise(resolve => { release = () => resolve(page) })
    const loadMessagePage = vi.fn().mockReturnValueOnce(firstLoad).mockResolvedValue(page)
    vi.stubGlobal('workbench', { onLiveVoiceEvent, loadMessagePage })
    const notify = vi.fn()
    const persistence = new LiveCallPersistence(notify)
    const session = 'redial'
    const prepare = (callId: string) => {
      const recording = new LiveCallRecording()
      recording.bind(callId, session, { ok: true, recordingMode: 'transcript_only' })
      persistence.settling(callId, session)
      persistence.beginTeardown(recording, true)
      return recording
    }
    const ended = (callId: string) => emit({ type: 'status', callId, status: 'ended', endedAt: Date.now() })
    try {
      const first = prepare('first')
      await persistence.finishTeardown(await first.finalize(null))
      const second = prepare('second')
      expect(onLiveVoiceEvent).toHaveBeenCalledOnce()
      const stale = { type: 'turn_persisted', callId: 'first', turnIndex: 0, sessionId: session,
        userText: '上一通', assistantText: '好的' } as const
      expect(persistence.receive(second, stale, null, false, true)).toBe(false)
      if (path === 'receipt') ended('first')
      else await vi.advanceTimersByTimeAsync(30_000)
      ended('first')
      expect(persistence.settlingCallId(session)).toBe('first')
      expect(loadMessagePage).toHaveBeenCalledExactlyOnceWith({ sessionId: session })
      release()
      await vi.advanceTimersByTimeAsync(0)
      expect(persistence.settlingCallId(session)).toBe('second')
      expect(notify).toHaveBeenCalledOnce()
      ended('second')
      expect(loadMessagePage).toHaveBeenCalledOnce()
      const final = await second.finalize(null)
      expect(final.hadActivity).toBe(false)
      await persistence.finishTeardown(final)
      ended('first')
      await vi.advanceTimersByTimeAsync(30_000)
      expect(loadMessagePage).toHaveBeenCalledTimes(2)
      expect(persistence.settlingCallId(session)).toBeNull()
      expect(notify).toHaveBeenCalledTimes(2)
    } finally {
      release()
      persistence.reset()
      vi.useRealTimers()
    }
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it.each(['hangup', 'failed continuation', 'late transcript', 'timed packets', 'RTC tail'])('records Web Audio output + mic mix, truncates barge-in spans, and saves recording on %s', async (termination) => {
    let eventListener: ((event: LiveVoiceEventDto) => void) | null = null
    const saveLiveVoiceRecording = vi.fn().mockResolvedValue({ ok: true, byteLength: 16 })
    const startLiveVoiceCall = vi.fn().mockResolvedValue({
      ok: true,
      callId: 'live-rec-call-1',
      provider: 'openai',
      channelId: 'openai',
      model: 'gpt-realtime-2.1',
      voice: 'marin',
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      recordingScope: 'both',
      recordingMode: 'persistent',
    })
    const stopLiveVoiceCall = vi.fn().mockResolvedValue(true)

    let mockCtxNow = 0
    const connectedMicToDest = vi.fn()
    const connectedSourceToDest = vi.fn()
    const fakeDestNode = { stream: { id: 'mixed-stream' }, disconnect: vi.fn() }

    vi.stubGlobal(
      'MediaRecorder',
      class MockMediaRecorder {
        static isTypeSupported = () => true
        mimeType = 'audio/webm;codecs=opus'
        state: 'inactive' | 'recording' = 'inactive'
        ondataavailable: ((ev: { data: Blob }) => void) | null = null
        onstop: (() => void) | null = null
        onerror: (() => void) | null = null
        start = vi.fn(() => {
          this.state = 'recording'
        })
        stop = vi.fn(() => {
          this.state = 'inactive'
          this.ondataavailable?.({ data: new Blob(['recorded-opus-bytes'], { type: this.mimeType }) })
          this.onstop?.()
        })
      },
    )

    vi.stubGlobal(
      'AudioContext',
      class MockRecAudioContext {
        state = 'running'
        sampleRate = 48_000
        get currentTime() {
          return mockCtxNow
        }
        destination = {}
        resume = vi.fn().mockResolvedValue(undefined)
        close = vi.fn().mockResolvedValue(undefined)
        createGain = vi.fn(() => ({
          gain: { value: 1 },
          connect: vi.fn(),
          disconnect: vi.fn(),
        }))
        createMediaStreamDestination = vi.fn(() => fakeDestNode)
        createMediaStreamSource = vi.fn(() => ({
          connect: (target: unknown) => {
            if (target === fakeDestNode) connectedMicToDest()
          },
          disconnect: vi.fn(),
        }))
        createScriptProcessor = vi.fn(() => ({
          onaudioprocess: null as unknown,
          connect: vi.fn(),
          disconnect: vi.fn(),
        }))
        createBuffer(_ch: number, length: number, rate: number) {
          return {
            duration: length / rate,
            getChannelData: () => new Float32Array(length),
          }
        }
        createBufferSource() {
          return {
            buffer: null as unknown,
            onended: null as (() => void) | null,
            connect: (target: unknown) => {
              if (target === fakeDestNode) connectedSourceToDest()
            },
            disconnect: vi.fn(),
            start: vi.fn(),
            stop: vi.fn(),
          }
        }
      },
    )

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ enabled: true, stop: vi.fn() }],
          getAudioTracks: () => [{ enabled: true, stop: vi.fn() }],
        }),
        enumerateDevices: vi.fn().mockResolvedValue([]),
      },
    })

    const liveVoiceMedia = vi.fn(async () => ({}))
    ;(window as unknown as { workbench: Record<string, unknown> }).workbench = {
      startLiveVoiceCall,
      stopLiveVoiceCall,
      saveLiveVoiceRecording,
      liveVoiceMedia,
      onLiveVoiceEvent: (cb: (ev: LiveVoiceEventDto) => void) => {
        eventListener = cb
        return () => {
          eventListener = null
        }
      },
    }

    await act(async () => {
      await startGlobalLiveVoiceCall({ sessionId: 'sess-rec-1' })
    })
    expect(connectedMicToDest).toHaveBeenCalledTimes(1)

    const oneSecSamples = new Float32Array(24_000).fill(0.25)
    const pcm1s = encodeFloat32ToBase64Pcm16(oneSecSamples)

    mockCtxNow = 0.5
    await act(async () => {
      eventListener?.({ type: 'audio_out', callId: 'live-rec-call-1', pcmBase64: pcm1s, sampleRate: 24_000, playbackId: 7 })
      eventListener?.({ type: 'audio_out', callId: 'live-rec-call-1', pcmBase64: pcm1s, sampleRate: 24_000, playbackId: 7 })
    })
    expect(connectedSourceToDest).toHaveBeenCalledTimes(2)

    mockCtxNow = 1.2
    await act(async () => {
      eventListener?.({ type: 'interrupted', callId: 'live-rec-call-1' })
      if (termination === 'timed packets') {
        mockCtxNow = 2
        eventListener?.({ type: 'audio_out', callId: 'live-rec-call-1', pcmBase64: pcm1s, sampleRate: 24_000, playbackId: 8 })
        mockCtxNow = 4
        eventListener?.({ type: 'audio_out', callId: 'live-rec-call-1', pcmBase64: pcm1s, sampleRate: 24_000, playbackId: 9 })
        eventListener?.({ type: 'turn_sealed', callId: 'live-rec-call-1', turnIndex: 2,
          userText: '无可靠时间', assistantText: '第三段', recording: { playbackId: 9 } })
        eventListener?.({ type: 'turn_sealed', callId: 'live-rec-call-1', turnIndex: 1,
          userText: '第二句', assistantText: '第二段', recording: { user: { startMs: 1250, endMs: 1800 }, playbackId: 8 } })
        mockCtxNow = 6
      }
      if (termination === 'late transcript') {
        for (const [itemId, text] of [['a', '原转写'], ['b', '第二句'], ['a', '已更正'], ['a', '已更正']] as const) {
          eventListener?.({ type: 'transcript', callId: 'live-rec-call-1', role: 'user', itemId, text, final: true })
        }
        expect(getLiveVoiceRuntimeSnapshot().entries.map(entry => entry.text)).toEqual(['已更正', '第二句'])
        eventListener?.({ type: 'turn_sealed', callId: 'live-rec-call-1', turnIndex: 1,
          userText: '接着说', assistantText: '第二段回答' })
        mockCtxNow = 1.3
        eventListener?.({ type: 'audio_out', callId: 'live-rec-call-1', pcmBase64: pcm1s, sampleRate: 24_000, playbackId: 8 })
      }
      eventListener?.({ type: 'turn_sealed', callId: 'live-rec-call-1', turnIndex: 0,
        ...(termination === 'timed packets' && { recording: { playbackId: 7 } }),
        userText: '先停一下', assistantText: '最初的转写' })
      eventListener?.({
        type: 'turn_persisted',
        callId: 'live-rec-call-1',
        sessionId: 'sess-rec-1',
        turnIndex: 0,
        userText: '先停一下',
        assistantText: '好的，我先说到这——',
      })
    })

    expect(liveVoiceMedia).toHaveBeenCalledWith({ type: 'truncate', callId: 'live-rec-call-1', playbackId: 7, playedMs: 605 })
    const consume = vi.spyOn(GaplessPcmPlayer.prototype, 'consumeAssistantSpan')
    mockCtxNow = 1.8
    await act(async () => {
      if (termination === 'RTC tail') {
        const listener = eventListener
        for (const playbackId of [8, 9]) {
          listener?.({ type: 'audio_out', callId: 'live-rec-call-1', pcmBase64: pcm1s, sampleRate: 24_000, playbackId })
        }
        mockCtxNow = 4
        const rtc = vi.spyOn(LiveVideoSession.prototype, 'usesRtc', 'get').mockReturnValue(true)
        stopLiveVoiceCall.mockImplementationOnce(async () => {
          await Promise.resolve()
          rtc.mockReturnValue(false)
          listener?.({ type: 'turn_sealed', callId: 'live-rec-call-1', turnIndex: 1, userText: '', assistantText: '末轮远端回答' })
          return true
        })
      }
      if (termination !== 'failed continuation') await resetGlobalLiveVoiceForTesting()
      else {
        eventListener?.({ type: 'status', status: 'error', callId: 'live-rec-call-1', endedAt: Date.now(), detail: '续接失败' })
        await vi.waitFor(() => expect(saveLiveVoiceRecording).toHaveBeenCalled())
        expect(stopLiveVoiceCall).not.toHaveBeenCalled()
      }
    })

    expect(saveLiveVoiceRecording).toHaveBeenCalledTimes(1)
    if (termination === 'RTC tail') expect(consume).toHaveBeenCalledExactlyOnceWith(true)
    const savedPayload = saveLiveVoiceRecording.mock.calls[0]?.[0] as {
      sessionId: string
      callId: string
      recordingScope: string
      mode: string
      spans: Array<{ role: string; turnIndex: number; startMs: number; endMs: number; peaks?: number[] }>
    }
    expect(savedPayload.sessionId).toBe('sess-rec-1')
    expect(savedPayload.callId).toBe('live-rec-call-1')
    expect(savedPayload.recordingScope).toBe('both')
    expect(savedPayload.mode).toBe('persistent')
    expect(savedPayload.spans).toEqual([
      expect.objectContaining({
        role: 'assistant',
        turnIndex: 0,
        text: '好的，我先说到这——',
        startMs: 595,
        endMs: 1200,
      }),
      ...(termination === 'late transcript' ? [
        expect.objectContaining({ role: 'assistant', turnIndex: 1, text: '第二段回答' }),
      ] : []),
      ...(termination === 'timed packets' ? [
        expect.objectContaining({ role: 'user', turnIndex: 1, text: '第二句', startMs: 1250, endMs: 1800 }),
        expect.objectContaining({ role: 'assistant', turnIndex: 1, text: '第二段', startMs: 2095, endMs: 3095 }),
        expect.objectContaining({ role: 'assistant', turnIndex: 2, text: '第三段', startMs: 4095, endMs: 5095 }),
      ] : []),
    ])
    expect(savedPayload.spans[0]?.peaks?.length).toBeGreaterThan(0)
  })

  it('aborts an empty call, then refreshes a spoken draft without replaying the stale owner token on sealed and persisted events', async () => {
    let eventListener: ((event: LiveVoiceEventDto) => void) | null = null
    const saveLiveVoiceRecording = vi.fn().mockResolvedValue({ ok: true, byteLength: 8 })
    const startLiveVoiceCall = vi.fn().mockResolvedValue({
      ok: true,
      callId: 'live-prov-1',
      provider: 'openai',
      channelId: 'openai',
      model: 'gpt-live-1.2',
      voice: 'marin',
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      recordingScope: 'both',
      recordingMode: 'persistent',
    })
    const stopLiveVoiceCall = vi.fn().mockResolvedValue(true)
    const abortProvisionalSession = vi.fn().mockResolvedValue(undefined)
    const finalizeDraftSession = vi.fn().mockResolvedValue(undefined)
    const listSessions = vi.fn(async () => [{ id: 'prov-spoken-2', title: '帮我检查一下登录流程',
      createdAt: 1, updatedAt: 2, messageCount: 0, metadata: {} }])

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ enabled: true, stop: vi.fn() }],
          getAudioTracks: () => [{ enabled: true, stop: vi.fn() }],
        }),
        enumerateDevices: vi.fn().mockResolvedValue([]),
      },
    })
    vi.stubGlobal('AudioContext', class {
      state = 'running'
      currentTime = 0
      sampleRate = 24_000
      destination = {}
      resume = vi.fn().mockResolvedValue(undefined)
      close = vi.fn().mockResolvedValue(undefined)
      createGain = vi.fn(() => {
        const g = {
          gain: { value: 1, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
          connect: vi.fn(() => g),
          disconnect: vi.fn(),
        }
        return g
      })
      createOscillator = vi.fn(() => ({
        frequency: { value: 440 },
        connect: vi.fn((target: unknown) => target),
        start: vi.fn(),
        stop: vi.fn(),
      }))
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createScriptProcessor = vi.fn(() => ({ onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() }))
    })
    ;(window as unknown as { workbench: Record<string, unknown> }).workbench = {
      startLiveVoiceCall,
      stopLiveVoiceCall,
      saveLiveVoiceRecording,
      onLiveVoiceEvent: (cb: (ev: LiveVoiceEventDto) => void) => {
        eventListener = cb
        return () => { eventListener = null }
      },
    }

    const setupProvisionalStore = (sessionId: string) => {
      useWorkbenchStore.setState({
        ...initialState,
        currentSessionId: sessionId,
        sessions: [{
          id: sessionId,
          title: '新对话',
          createdAt: 1,
          updatedAt: 1,
          messageCount: 0,
          metadata: {
            [PROVISIONAL_SESSION_METADATA_KEY]: {
              schemaVersion: 1,
              kind: 'empty_chat_draft',
              ownerToken: 'tok-' + sessionId,
              createdAt: 1,
            },
          },
        }],
        abortProvisionalSession,
        finalizeDraftSession,
      } as Partial<ReturnType<typeof useWorkbenchStore.getState>>)
    }

    await act(async () => {
      await startGlobalLiveVoiceCall({
        sessionId: null,
        ensureSession: async () => {
          setupProvisionalStore('prov-empty-1')
          return 'prov-empty-1'
        },
      })
    })
    await act(async () => {
      await resetGlobalLiveVoiceForTesting()
    })
    expect(abortProvisionalSession).toHaveBeenCalledWith('prov-empty-1', 'tok-prov-empty-1')
    expect(finalizeDraftSession).not.toHaveBeenCalled()
    expect(saveLiveVoiceRecording).not.toHaveBeenCalled()

    abortProvisionalSession.mockClear()
    Object.assign(window.workbench!, { listSessions })
    await act(async () => {
      await startGlobalLiveVoiceCall({
        sessionId: null,
        ensureSession: async () => {
          setupProvisionalStore('prov-spoken-2')
          return 'prov-spoken-2'
        },
      })
      eventListener?.({
        type: 'turn_sealed',
        callId: 'live-prov-1',
        turnIndex: 0,
        userText: '帮我检查一下登录流程',
        assistantText: '好的，我来看看。',
      })
    })
    expect(useWorkbenchStore.getState().sessions.find(row => row.id === 'prov-spoken-2')?.title).toBe('帮我检查一下登录流程')
    expect(listSessions).toHaveBeenCalledTimes(1)
    await act(async () => {
      eventListener?.({ type: 'turn_persisted', sessionId: 'prov-spoken-2', callId: 'live-prov-1', turnIndex: 0,
        userText: '帮我检查一下登录流程', assistantText: '好的，我来看看。' })
    })
    expect(finalizeDraftSession).not.toHaveBeenCalled()
    await act(async () => {
      await resetGlobalLiveVoiceForTesting()
    })
    expect(abortProvisionalSession).not.toHaveBeenCalled()
  })

  it('returns to idle when the island cancels the call before a call ID is returned', async () => {
    const unsubscribe = vi.fn()
    const stop = vi.fn()
    vi.stubGlobal('workbench', {
      startLiveVoiceCall: vi.fn().mockResolvedValue({ ok: false, reasonCode: 'call_cancelled' }),
      stopLiveVoiceCall: stop,
      onLiveVoiceEvent: () => unsubscribe,
    })
    await startGlobalLiveVoiceCall({ sessionId: 'cancelled-in-island' })
    expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({ active: false, callId: null })
    expect(getLiveVoiceRuntimeSnapshot().status).not.toBe('error')
    expect(unsubscribe).toHaveBeenCalledOnce()
    expect(stop).not.toHaveBeenCalled()
  })

  it('stops a pending voice attempt from the call window without waiting for the handshake', async () => {
    let cancel!: () => void
    const opening = new Promise<void>(resolve => { cancel = resolve })
    const start = vi.fn(async (_request: { callAttemptId: string }) => {
      await opening
      return { ok: false, reasonCode: 'call_cancelled' }
    })
    const stop = vi.fn().mockResolvedValue(true)
    vi.stubGlobal('workbench', {
      startLiveVoiceCall: start, stopLiveVoiceCall: stop, onLiveVoiceEvent: () => () => {},
    })
    const attempt = startGlobalLiveVoiceCall({ sessionId: 'local-cancel' })
    try {
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce())
      const { callAttemptId } = start.mock.calls[0]![0]
      await hangupGlobalLiveVoiceCall()
      expect(callAttemptId).toEqual(expect.any(String))
      expect(stop).toHaveBeenCalledExactlyOnceWith({ callId: callAttemptId })
    } finally {
      cancel()
      await attempt
    }
    expect(getLiveVoiceRuntimeSnapshot().active).toBe(false)
  })

  it.each([false, true])('starts Live Voice without checking or requesting Windows elevation (helper installed: %s)', async (elevationInstalled) => {
    const computerUseGetState = vi.fn().mockResolvedValue({
      supported: true,
      pluginReady: true,
      elevationSupported: true,
      elevationInstalled,
      elevationPersistent: false,
      elevated: false,
      status: 'idle',
    })
    const computerUseControl = vi.fn()
    const startLiveVoiceCall = vi.fn().mockResolvedValue({
      ok: true,
      callId: 'live-admin-1',
      provider: 'openai',
      channelId: 'openai',
      model: 'gpt-realtime-2.1',
      voice: 'marin',
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      recordingMode: 'transcript_only',
    })
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      computerUseGetState,
      computerUseControl,
      startLiveVoiceCall,
      stopLiveVoiceCall: vi.fn().mockResolvedValue(true),
      onLiveVoiceEvent: () => () => {},
    })

    await startGlobalLiveVoiceCall({ sessionId: 'sess-admin-1' })
    expect(startLiveVoiceCall).toHaveBeenCalledOnce()
    expect(computerUseGetState).not.toHaveBeenCalled()
    expect(computerUseControl).not.toHaveBeenCalled()
  })

  it('keeps composer children mounted across voice hangup without DOM remounts and coalesces multi-turn hangup persistence into one store refresh', async () => {
    const subscribers = new Set<(event: LiveVoiceEventDto) => void>()
    const emit = (event: LiveVoiceEventDto) => {
      for (const listener of [...subscribers]) listener(event)
    }

    const startLiveVoiceCall = vi.fn().mockResolvedValue({
      ok: true,
      callId: 'live-flicker-1',
      provider: 'openai',
      channelId: 'openai',
      model: 'gpt-realtime-2.1',
      voice: 'marin',
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      recordingMode: 'transcript_only',
    })
    // The stop IPC can finish before the first durable receipt.
    const stopLiveVoiceCall = vi.fn(async () => true)
    const loadMessagePage = vi.fn().mockResolvedValue({
      messages: [],
      hasMore: false,
      historyRevision: 1,
      firstHistorySequence: null,
    })
    const listSessions = vi.fn().mockResolvedValue([])

    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ enabled: true, stop: vi.fn() }],
          getAudioTracks: () => [{ enabled: true, stop: vi.fn() }],
        }),
        enumerateDevices: vi.fn().mockResolvedValue([]),
      },
    })
    vi.stubGlobal('AudioContext', class {
      state = 'running'
      currentTime = 0
      sampleRate = 24_000
      destination = {}
      resume = vi.fn().mockResolvedValue(undefined)
      close = vi.fn().mockResolvedValue(undefined)
      createGain = vi.fn(() => {
        const g = {
          gain: { value: 1, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
          connect: vi.fn(() => g),
          disconnect: vi.fn(),
        }
        return g
      })
      createOscillator = vi.fn(() => ({
        frequency: { value: 440 },
        connect: vi.fn((target: unknown) => target),
        start: vi.fn(),
        stop: vi.fn(),
      }))
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createScriptProcessor = vi.fn(() => ({ onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() }))
    })
    vi.stubGlobal('workbench', {
      startLiveVoiceCall,
      stopLiveVoiceCall,
      loadMessagePage,
      listSessions,
      onLiveVoiceEvent: (cb: (ev: LiveVoiceEventDto) => void) => {
        subscribers.add(cb)
        return () => {
          subscribers.delete(cb)
        }
      },
    })

    let mountCount = 0
    let unmountCount = 0
    function ComposerProbe() {
      const activeCallId = useActiveLiveVoiceCallIdForSession('sess-flicker-1')
      useEffect(() => {
        mountCount += 1
        return () => {
          unmountCount += 1
        }
      }, [])
      return createElement('input', {
        'data-composer-probe': 'true',
        'data-suppressed-call': activeCallId ?? '',
      })
    }

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          createElement(
            LiveVoiceComposerAttachment,
            { sessionId: 'sess-flicker-1', visible: true },
            createElement(ComposerProbe),
          ),
        )
      })
      const initialInput = host.querySelector<HTMLInputElement>('input[data-composer-probe="true"]')!
      expect(initialInput).not.toBeNull()
      expect(mountCount).toBe(1)

      await act(async () => {
        await startGlobalLiveVoiceCall({ sessionId: 'sess-flicker-1' })
      })
      expect(host.querySelector('.hbs-live-dock-card')).not.toBeNull()
      expect(host.querySelector('input[data-composer-probe="true"]')).toBe(initialInput)

      vi.useFakeTimers()
      try {
        await act(async () => { emit({ type: 'share_audio', callId: 'live-flicker-1', enabled: true, windowId: 'hwnd:0x2' }) })
        expect(getLiveVoiceRuntimeSnapshot()).toMatchObject({ shareAudioEnabled: true, shareAudioWindowId: 'hwnd:0x2' })
        await act(async () => { emit({ type: 'share_audio', callId: 'live-flicker-1', enabled: false }) })
        expect(getLiveVoiceRuntimeSnapshot().shareAudioEnabled).toBe(false)
        await act(async () => {
          const line = { type: 'transcript', callId: 'live-flicker-1', final: false } as const
          emit({ ...line, role: 'assistant', itemId: 'rtc-out', text: '已关闭。' })
          emit({ ...line, role: 'user', itemId: 'rtc-in', text: '拜拜', unverified: true })
          emit({ ...line, role: 'assistant', itemId: 'rtc-out', text: '已关闭。拜拜。', final: true })
        })
        expect(host.querySelectorAll('[data-role="assistant"]')).toHaveLength(1)
        expect(host.querySelector('[data-role="user"] .hbs-live-dock-role')?.textContent).toBe('待确认')
        expect(host.querySelector('[data-role="user"]')?.textContent).toContain('转写延迟')
        const task = (status: 'working' | 'completed') => emit({
          type: 'delegation_status', callId: 'live-flicker-1', sessionId: 'sess-flicker-1', status,
        })
        await act(async () => { task('completed'); await vi.advanceTimersByTimeAsync(3499) })
        expect(getLiveVoiceRuntimeSnapshot().delegatedTaskStatus).toBe('completed')
        await act(async () => { await vi.advanceTimersByTimeAsync(1) })
        expect(getLiveVoiceRuntimeSnapshot().delegatedTaskStatus).toBe('idle')
        await act(async () => { task('completed'); task('working'); await vi.advanceTimersByTimeAsync(3500) })
        expect(getLiveVoiceRuntimeSnapshot().delegatedTaskStatus).toBe('working')
        loadMessagePage.mockClear()
        listSessions.mockClear()
      } finally { vi.useRealTimers() }

      await act(async () => {
        setLiveVoiceCollapsed(true)
        setLiveVoiceCollapsed(false)
      })
      expect(host.querySelector('input[data-composer-probe="true"]')).toBe(initialInput)

      await act(async () => {
        await hangupGlobalLiveVoiceCall()
      })
      expect(host.querySelector('.hbs-live-dock-card')).toBeNull()
      expect(host.querySelector('input[data-composer-probe="true"]')).toBe(initialInput)
      expect(mountCount).toBe(1)
      expect(unmountCount).toBe(0)
      expect(loadMessagePage).not.toHaveBeenCalled()
      expect(initialInput.getAttribute('data-suppressed-call')).toBe('live-flicker-1')

      await act(async () => {
        for (let idx = 3; idx < 13; idx += 1) {
          emit({
            type: 'turn_persisted',
            callId: 'live-flicker-1',
            sessionId: 'sess-flicker-1',
            turnIndex: idx,
            userText: `第 ${idx + 1} 轮提问`,
            assistantText: `第 ${idx + 1} 轮回答`,
          })
        }
      })
      expect(loadMessagePage).not.toHaveBeenCalled()

      await act(async () => {
        emit({
          type: 'status',
          callId: 'live-flicker-1',
          status: 'ended',
          endedAt: Date.now(),
        })
      })
      await vi.waitFor(() => {
        expect(loadMessagePage).toHaveBeenCalledTimes(1)
        expect(listSessions).toHaveBeenCalledTimes(1)
        expect(initialInput.getAttribute('data-suppressed-call')).toBe('')
      })
    } finally {
      await act(async () => {
        await resetGlobalLiveVoiceForTesting()
        root.unmount()
      })
      host.remove()
    }
  })

  it('disables redundant AEC and noise suppression on headsets and virtual devices while keeping browser defaults on standard mics', async () => {
    const { classifyLiveAudioCaptureProfile } = await import('./audioDeviceProfile')
    const { startLivePcmMicStream } = await import('./liveAudioBridge')

    expect(classifyLiveAudioCaptureProfile({
      inputLabel: '耳机式麦克风 (Xbox Controller)',
      outputLabel: '耳机 (Xbox Controller)',
    })).toMatchObject({
      micKind: 'headset',
      personalOutput: true,
      echoCancellation: false,
      systemEchoCancellation: false,
      noiseSuppression: false,
      autoGainControl: true,
      serverNoiseReduction: null,
    })

    expect(classifyLiveAudioCaptureProfile({
      inputLabel: '麦克风 (HECATE G35 GAMING HEADSET)',
      outputLabel: '扬声器 (HECATE G35 GAMING HEADSET)',
    })).toMatchObject({
      micKind: 'headset',
      personalOutput: true,
      echoCancellation: false,
      noiseSuppression: false,
      serverNoiseReduction: null,
    })

    expect(classifyLiveAudioCaptureProfile({
      inputLabel: '麦克风 (Blue Yeti)',
      outputLabel: '耳机 (Xbox Controller)',
    })).toMatchObject({
      micKind: 'standard',
      personalOutput: true,
      echoCancellation: false,
      noiseSuppression: true,
      serverNoiseReduction: null,
    })
    expect(classifyLiveAudioCaptureProfile({
      inputLabel: 'Microphone (Focusrite Scarlett 2i2 USB)',
      outputLabel: '扬声器 (花再 Halo 2.0 SE)',
    })).toMatchObject({
      micKind: 'standard',
      personalOutput: false,
      echoCancellation: true,
      systemEchoCancellation: true,
      noiseSuppression: true,
      serverNoiseReduction: null,
    })

    expect(classifyLiveAudioCaptureProfile({
      inputLabel: '麦克风阵列 (UU远程虚拟音频设备)',
      outputLabel: '扬声器 (UU远程虚拟音频设备)',
    })).toMatchObject({
      micKind: 'virtual',
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
      serverNoiseReduction: null,
    })

    const track = {
      enabled: true,
      stop: vi.fn(),
      label: '耳机式麦克风 (Xbox Controller)',
      getSettings: () => ({ echoCancellation: false, noiseSuppression: false, autoGainControl: true }),
    }
    const getUserMedia = vi.fn(async () => ({ getAudioTracks: () => [track], getTracks: () => [track] }))
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia,
        enumerateDevices: vi.fn(async () => [
          { kind: 'audioinput', deviceId: 'default', label: '默认 - 耳机式麦克风 (Xbox Controller)' },
          { kind: 'audiooutput', deviceId: 'default', label: '默认 - 耳机 (Xbox Controller)' },
        ]),
      },
    })
    const node = () => ({ connect: vi.fn(), disconnect: vi.fn(), gain: { value: 1 }, onaudioprocess: null })
    vi.stubGlobal('AudioContext', class {
      state = 'running'
      sampleRate = 24_000
      destination = {}
      createGain = node
      createScriptProcessor = node
      createMediaStreamSource = node
      close = async () => {}
    })
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const controller = await startLivePcmMicStream({
      targetSampleRate: 24_000,
      onChunk: () => {},
    })
    try {
      expect(getUserMedia).toHaveBeenCalledTimes(1)
      expect(getUserMedia).toHaveBeenCalledWith({
        audio: {
          channelCount: 1,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: true,
        },
      })
      expect(warnSpy).not.toHaveBeenCalled()
    } finally {
      await controller.stop()
      warnSpy.mockRestore()
    }
  })

  it('shows each silent answer on only the visible surface, clearing it between turns', async () => {
    const listeners = new Set<(state: LiveIslandSnapshot) => void>()
    vi.stubGlobal('workbench', {
      onLiveIslandStateChanged: (cb: (state: LiveIslandSnapshot) => void) => {
        listeners.add(cb)
        return () => listeners.delete(cb)
      },
    })
    const host = document.createElement('div')
    const root = createRoot(host)
    const owner = { sessionId: 'chief', rootSessionId: 'chief', actorKind: 'chat' as const, actorLabel: 'test' }
    const emit = (hostVisible: boolean, screenReply: string) => act(async () => {
      for (const fn of listeners) fn({ hostVisible, phase: 'speaking', watch: null, desktopControl: null, expanded: false,
        call: { callId: 'screen', owner, status: 'speaking', muted: false, speakerMuted: true, micLevel: 0,
          outputLevel: 0, elapsedSeconds: 2, shareAudioEnabled: false, videoActive: false, videoSourceKind: null,
          delegatedTaskStatus: 'idle', screenReply } })
    })
    try {
      await act(async () => root.render(<><LiveScreenReply /><LiveScreenReply callId="screen" /></>))
      for (const visible of [true, false]) {
        await emit(visible, '在工具栏右侧')
        expect(host.querySelectorAll('[role="status"]')).toHaveLength(1)
        expect(host.querySelector('[role="status"]')?.getAttribute('data-in-app')).toBe(String(!visible))
        expect(host.textContent).toBe('在工具栏右侧')
        await emit(visible, '')
        expect(host.textContent).toBe('')
      }
    } finally { await act(async () => root.unmount()) }
    expect(listeners.size).toBe(0)
  })

  it('switches the island preview between a watch and shared windows without overlapping reads or reviving old frames', async () => {
    vi.useFakeTimers()
    const owner = { sessionId: 'chat', rootSessionId: 'chat', actorKind: 'chat' as const, actorLabel: '聊天' }
    const watching: LiveIslandSnapshot = {
      hostVisible: true, expanded: true, phase: 'watching', call: null, desktopControl: null,
      watch: { owner, watchId: 'watch', targetTitle: '终端', targetScope: 'window', conditionSummary: '等待完成', startedAt: 1 },
    }
    const sharing = (videoTitle: string): LiveIslandSnapshot => ({
      ...watching, phase: 'listening',
      call: { owner, callId: 'call', status: 'listening', videoActive: true, videoSourceKind: 'window', videoTitle,
        shareAudioEnabled: false, muted: false, speakerMuted: false, micLevel: 0, outputLevel: 0, elapsedSeconds: 2,
        delegatedTaskStatus: 'idle' },
    })
    let push!: (state: LiveIslandSnapshot) => void
    const reads: ((data: string) => void)[] = []
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      onLiveIslandStateChanged: (cb: typeof push) => { push = cb },
      getLiveIslandPreview: () => new Promise(resolve => {
        reads.push(data => resolve({ sourceKind: 'window', width: 320, height: 180, mimeType: 'image/jpeg', capturedAt: 1, data }))
      }),
    })
    const host = document.createElement('div')
    const root = createRoot(host)
    const image = () => host.querySelector<HTMLImageElement>('.hbs-top-island-preview img')?.src
    try {
      await act(async () => root.render(<I18nProvider><LiveDynamicIslandView initialSnapshot={watching} /></I18nProvider>))
      await act(async () => { vi.advanceTimersByTime(1800) })
      expect(reads).toHaveLength(1)
      await act(async () => reads[0]('AAAA'))
      expect(image()).toContain('AAAA')
      await act(async () => { vi.advanceTimersByTime(900) })
      await act(async () => push(sharing('窗口 A')))
      expect(image()).toBeUndefined()
      await act(async () => reads[2]('BBBB'))
      await act(async () => reads[1]('AAAA'))
      expect(image()).toContain('BBBB')
      await act(async () => push(sharing('窗口 B')))
      expect(image()).toBeUndefined()
      await act(async () => reads[3]('CCCC'))
      expect(image()).toContain('CCCC')
      await act(async () => { push(watching); push(sharing('窗口 B')) })
      expect(image()).toBeUndefined()
      await act(async () => reads.at(-1)!('DDDD'))
      expect(image()).toContain('DDDD')
      await act(async () => push(watching))
      expect(image()).toBeUndefined()
      await act(async () => reads.at(-1)!('AAAA'))
      expect(image()).toContain('AAAA')
    } finally {
      await act(async () => root.unmount())
      const count = reads.length
      vi.advanceTimersByTime(900)
      vi.useRealTimers()
      expect(reads).toHaveLength(count)
    }
  })

  it('renders LiveDynamicIslandView across listening/working/watching/error phases, polls video preview when expanded, and dispatches controls', async () => {
    const controlLiveIsland = vi.fn().mockResolvedValue(true)
    const reportLiveIslandBounds = vi.fn().mockResolvedValue(undefined)
    const getLiveIslandPreview = vi.fn().mockResolvedValue({
      sourceKind: 'screen',
      title: '显示器 1',
      width: 1280,
      height: 720,
      capturedAt: 1000,
      mimeType: 'image/jpeg',
      data: '/9j/4AAQ',
    })
    let pushState: ((next: LiveIslandSnapshot) => void) | null = null
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      getLiveIslandState: async () => ({ hostVisible: true, phase: 'idle', call: null, watch: null, desktopControl: null, expanded: false }),
      onLiveIslandStateChanged: (cb: (s: LiveIslandSnapshot) => void) => {
        pushState = cb
        return () => { pushState = null }
      },
      controlLiveIsland,
      reportLiveIslandBounds,
      getLiveIslandPreview,
    })

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          createElement(I18nProvider, null, createElement(LiveDynamicIslandView)),
        )
      })
      expect(host.querySelector('.hbs-top-island-pill')).toBeNull()

      const owner = { sessionId: 'chief', rootSessionId: 'chief', actorKind: 'secretary' as const, actorLabel: '秘书' }
      await act(async () => {
        pushState?.({
          hostVisible: true,
          phase: 'listening',
          call: {
            callId: 'call-1',
            owner,
            status: 'listening',
            muted: false,
            speakerMuted: false,
            micLevel: 0.4,
            outputLevel: 0,
            elapsedSeconds: 124,
            shareAudioEnabled: true,
            videoActive: true,
            videoSourceKind: 'screen',
            videoTitle: '显示器 1',
            delegatedTaskStatus: 'idle',
            secretaryName: '秘书',
          },
          watch: null,
          desktopControl: null,
          expanded: false,
        })
      })

      expect(host.textContent).toContain('倾听中')
      expect(host.textContent).toContain('秘书 · 02:04')
      expect(host.querySelector('.hbs-live-delay')).toBeNull()
      await act(async () => pushState?.({ hostVisible: true, phase: 'connecting', watch: null, desktopControl: null,
        expanded: false, delayHint: 'local-starting', call: { callId: 'cold', owner: { ...owner, actorKind: 'chat' },
          status: 'connecting', muted: false, speakerMuted: false, micLevel: 0, outputLevel: 0, elapsedSeconds: 0,
          shareAudioEnabled: false, videoActive: false, videoSourceKind: null, delegatedTaskStatus: 'idle' } }))
      expect(host.querySelector('.hbs-top-island-pill + .hbs-live-delay[role="status"]')?.textContent).toBe('本地模型正在启动')
      for (const [delayHint, label] of [['network', '网络延迟较高'], ['model', '模型响应较慢'], ['waiting', '仍在等待响应']] as const) {
        await act(async () => pushState?.({ hostVisible: true, phase: 'working', call: null, watch: null, expanded: false,
          delayHint, desktopControl: { status: 'running', sessionId: 'chief', rootSessionId: 'chief', controllerLabel: '工作区',
            targetWindowTitle: null, activeStepTitle: null, betweenSteps: true } }))
        expect(host.querySelector('.hbs-top-island-pill + .hbs-live-delay[role="status"]')?.textContent).toBe(label)
      }
      await act(async () => pushState?.({ hostVisible: true, phase: 'working', call: null, watch: null, expanded: false,
        desktopControl: { status: 'running', sessionId: 'chief', rootSessionId: 'chief', controllerLabel: '工作区',
          targetWindowTitle: null, activeStepTitle: null, betweenSteps: true } }))
      expect(host.querySelector('.hbs-live-delay')).toBeNull()
      await act(async () => pushState?.({ hostVisible: true, phase: 'listening', watch: null, desktopControl: null, expanded: false,
        call: { callId: 'call-1', owner, status: 'listening', muted: false, speakerMuted: false, micLevel: 0, outputLevel: 0,
          elapsedSeconds: 124, shareAudioEnabled: true, videoActive: true, videoSourceKind: 'screen', delegatedTaskStatus: 'idle' } }))
      expect(host.querySelector('.hbs-island-groundcrawl[data-phase="listening"] .groundcrawl-feelers')).not.toBeNull()
      const screenCall = { callId: 'screen', owner, status: 'speaking' as const, muted: false, speakerMuted: true, micLevel: 0,
        outputLevel: 0, elapsedSeconds: 2, shareAudioEnabled: false, videoActive: false, videoSourceKind: null,
        delegatedTaskStatus: 'idle' as const, screenReply: '在工具栏右侧' }
      for (const expanded of [false, true]) {
        await act(async () => pushState?.({ hostVisible: true, phase: 'speaking', call: screenCall, watch: null,
          desktopControl: null, expanded }))
        expect(host.textContent).not.toContain('在工具栏右侧')
        if (expanded) expect(host.querySelector('[aria-label="扬声器静音"]')?.hasAttribute('disabled')).toBe(true)
      }
      expect(host.textContent).toContain('共享画面')
      for (const videoAvailable of [false, true]) {
        await act(async () => pushState?.({ hostVisible: true, phase: 'speaking',
          call: { ...screenCall, videoAvailable }, watch: null, desktopControl: null, expanded: true }))
        expect(host.textContent?.includes('共享画面')).toBe(videoAvailable)
        expect(host.querySelector('[aria-label="标注回复"]')).not.toBeNull()
      }
      await act(async () => {
        pushState?.({ hostVisible: true, phase: 'compacting', call: null, watch: null, desktopControl: null, expanded: false })
      })
      expect(host.textContent).toContain('正在压缩上下文')
      expect(host.querySelector('.groundcrawl-mark')).toBeNull()
      const css = (await import('./LiveDynamicIsland.css?raw')).default
      const stage = host.querySelector<HTMLElement>('.hbs-top-island-stage')!
      expect(stage.style.zoom).toBe('1.25')
      for (const [width, height, zoom] of [[320, 225, 320 / 384], [1366, 720, 1], [1920, 1034, 1.25], [2560, 1392, 1.5], [3840, 2112, 1.5]]) {
        await act(async () => {
          pushState?.({ hostVisible: true, phase: 'compacting', call: null, watch: null,
            desktopControl: null, expanded: true, islandArea: { width, height } })
        })
        expect(Number(stage.style.zoom)).toBeCloseTo(zoom)
        const drawerLimit = parseFloat(stage.style.getPropertyValue('--island-drawer-limit'))
        expect((drawerLimit + 64) * zoom).toBeLessThan(height)
        expect((drawerLimit + 64) * zoom).toBeGreaterThan(height - 3)
        expect(stage.querySelectorAll('.hbs-island-glass')).toHaveLength(2)
      }
      expect(css).toMatch(/\.hbs-top-island-pill\s*\{[^}]*width: 316px/u)
      expect(css).toMatch(/\.hbs-top-island-meta\s*\{[^}]*tabular-nums/u)
      await act(async () => {
        pushState?.({ hostVisible: true, phase: 'working', call: null, watch: null, expanded: false,
          desktopControl: { status: 'running', sessionId: 'chief', rootSessionId: 'chief', controllerLabel: '工作区',
            targetWindowTitle: null, activeStepTitle: '步骤'.repeat(100) } })
      })
      expect(host.querySelector('button[aria-label="暂停桌面操控"]')?.textContent).toBe('')
      const desktop = { status: 'running' as const, sessionId: 'chief', rootSessionId: 'chief',
        controllerLabel: '工作区', targetWindowTitle: null, activeStepTitle: null }
      expect(host.querySelector('.hbs-island-groundcrawl[data-phase="working"] .groundcrawl-pointer')).not.toBeNull()
      const mark = host.querySelector('.groundcrawl-mark')
      expect(mark?.querySelectorAll('.groundcrawl-feelers > g')).toHaveLength(2)
      for (const [state, phase, expected, label] of [
        [{ observing: true }, 'working', 'observing', '观察中'],
        [{ scrolling: true, activeStepTitle: '缓慢滚动' }, 'working', 'working', '缓慢滚动'],
        [{ scrolling: true, activeStepTitle: '快速滚动' }, 'working', 'working', '快速滚动'],
        [{ waitingForScene: true }, 'working', 'observing', '等待画面'],
        [{ betweenSteps: true }, 'working', 'thinking', '思考中'],
        [{ observing: true, waitingForInput: true }, 'working', 'waiting', '等待你用完键鼠'],
        [{ status: 'paused' }, 'paused', 'paused', '已暂停'],
        [{ failed: true }, 'working', 'failed', '操作未完成'],
        [{ observing: true }, 'compacting', 'compacting', '正在压缩上下文'],
        [{ failed: true }, 'waiting_approval', 'waiting_approval', '待批准'],
        [{}, 'waiting_question', 'waiting_question', '待确认'],
      ] as const) {
        await act(async () => {
          pushState?.({ hostVisible: true, phase,
            call: null, watch: null, expanded: expected === 'thinking', desktopControl: { ...desktop, ...state } })
        })
        expect(host.querySelector('.hbs-island-groundcrawl')?.getAttribute('data-phase')).toBe(expected)
        expect(host.querySelector('.hbs-top-island-phase')?.textContent).toBe(label)
        if (expected === 'thinking') expect(host.querySelector('.hbs-top-island-row__sub')?.textContent).toBe(label)
        expect(host.querySelector('.groundcrawl-mark')).toBe(mark)
        expect(host.querySelector('.hbs-island-groundcrawl[data-voice="true"]')).toBeNull()
      }
      const beforeVoice = reportLiveIslandBounds.mock.calls.length
      for (const [phase, muted, speakerMuted, energy] of [
        ['connecting', false, false, '0.000'], ['listening', true, false, '0.000'], ['thinking', false, false, '0.000'],
        ['speaking', false, false, '0.750'], ['speaking', false, true, '0.000'], ['listening', false, false, '0.400'],
      ] as const) {
        await act(async () => {
          pushState?.({ hostVisible: true, phase,
            call: { callId: 'call-1', owner, status: phase, muted, speakerMuted, micLevel: phase === 'listening' ? 0.4 : 0,
              outputLevel: phase === 'speaking' ? 0.75 : 0, elapsedSeconds: 125, shareAudioEnabled: true,
              videoActive: phase === 'listening', videoSourceKind: phase === 'listening' ? 'screen' : null,
              delegatedTaskStatus: 'idle', secretaryName: '秘书' }, watch: null, desktopControl: null, expanded: false })
        })
        const icon = host.querySelector<HTMLElement>('.hbs-island-groundcrawl')!
        expect(icon.dataset.phase).toBe(phase)
        expect(icon.hasAttribute('data-muted')).toBe(muted || speakerMuted)
        expect(icon.style.getPropertyValue('--energy')).toBe(energy)
        expect(icon.querySelector('.groundcrawl-mark')).toBe(mark)
        expect(host.querySelector('.hbs-top-island-orb')).toBeNull()
      }
      expect(mark?.querySelector('.groundcrawl-orbit')).not.toBeNull()
      expect(mark?.querySelectorAll('.groundcrawl-wave')).toHaveLength(2)
      expect(reportLiveIslandBounds).toHaveBeenCalled()
      expect(reportLiveIslandBounds).toHaveBeenCalledTimes(beforeVoice)

      await act(async () => {
        host.querySelector<HTMLButtonElement>('.hbs-top-island-focus')!.click()
        host.querySelector<HTMLButtonElement>('button[aria-label="麦克风静音"]')!.click()
        host.querySelector<HTMLButtonElement>('button[aria-label="展开实时面板"]')!.click()
      })
      expect(controlLiveIsland).toHaveBeenCalledWith({ type: 'focus-owner-session', sessionId: 'chief' })
      expect(controlLiveIsland).toHaveBeenCalledWith({ type: 'toggle-mic', callId: 'call-1' })
      expect(controlLiveIsland).toHaveBeenCalledWith({ type: 'set-expanded', expanded: true })

      await act(async () => {
        pushState?.({
          hostVisible: true,
          phase: 'working',
          call: {
            callId: 'call-1',
            owner,
            status: 'listening',
            muted: false,
            speakerMuted: false,
            micLevel: 0.1,
            outputLevel: 0,
            elapsedSeconds: 130,
            shareAudioEnabled: true,
            videoActive: true,
            videoSourceKind: 'screen',
            videoTitle: '显示器 1',
            delegatedTaskStatus: 'working',
            secretaryName: '秘书',
          },
          watch: {
            watchId: 'watch-1',
            owner: { sessionId: 'chat-2', rootSessionId: 'chat-2', actorKind: 'chat', actorLabel: '工作区A' },
            targetTitle: '构建终端',
            targetScope: 'window',
            conditionSummary: '等待编译完成',
            startedAt: 100,
          },
          desktopControl: {
            sessionId: 'chief',
            rootSessionId: 'chief',
            status: 'running',
            targetScope: 'desktop',
            controllerLabel: '秘书',
            targetWindowTitle: null,
            activeStepTitle: '点击导出',
            queuedControllers: [{ rootSessionId: 'chat-2', label: '工作区A' }],
          },
          expanded: true,
        })
      })

      await vi.waitFor(() => {
        expect(getLiveIslandPreview).toHaveBeenCalled()
        expect(host.querySelector<HTMLImageElement>('.hbs-top-island-preview img')?.src).toContain('data:image/jpeg;base64,/9j/4AAQ')
      })
      expect(host.textContent).toContain('+1 等待')
      expect(host.textContent).toContain('点击导出')
      expect(host.textContent).toContain('等待编译完成')
      expect(host.querySelector('.hbs-island-groundcrawl[data-phase="working"]')).not.toBeNull()
      expect(host.querySelector('.hbs-island-groundcrawl[data-voice="true"] .groundcrawl-voice')).not.toBeNull()

      await act(async () => {
        const buttons = [...host.querySelectorAll<HTMLButtonElement>('.hbs-top-island-drawer button')]
        buttons.find(btn => btn.textContent === '伴音开')!.click()
        buttons.find(btn => btn.textContent === '关闭画面')!.click()
        buttons.find(btn => btn.textContent === '停止盯屏')!.click()
        buttons.find(btn => btn.textContent === '暂停')!.click()
      })
      expect(controlLiveIsland).toHaveBeenCalledWith({ type: 'toggle-share-audio', callId: 'call-1' })
      expect(controlLiveIsland).toHaveBeenCalledWith({ type: 'stop-video', callId: 'call-1' })
      expect(controlLiveIsland).toHaveBeenCalledWith({ type: 'stop-watch', watchId: 'watch-1' })
      expect(controlLiveIsland).toHaveBeenCalledWith({ type: 'pause-desktop', sessionId: 'chief' })

      const finished = { callId: 'call-1', owner, status: 'listening' as const, muted: false, speakerMuted: false,
        micLevel: 0, outputLevel: 0, elapsedSeconds: 138, shareAudioEnabled: false, videoActive: false,
        videoSourceKind: null, delegatedTaskStatus: 'completed' as const }
      await act(async () => {
        pushState?.({ hostVisible: true, phase: 'listening', call: finished, watch: null, desktopControl: null, expanded: false })
      })
      expect(host.querySelector('.hbs-island-groundcrawl[data-phase="completed"]')).not.toBeNull()
      expect(host.querySelector('.hbs-top-island-phase')?.textContent).toBe('已完成')
      // The island may open while the caller is already answering a question.
      for (const phase of ['waiting_approval', 'waiting_question'] as const) {
        const nextCall = { ...finished, callId: phase }
        await act(async () => {
          pushState?.({ hostVisible: true, phase, call: { ...nextCall, delegatedTaskStatus: phase },
            watch: null, desktopControl: desktop, expanded: false })
        })
        expect(host.querySelector('.hbs-island-groundcrawl')?.getAttribute('data-phase')).toBe(phase)
        await act(async () => {
          pushState?.({ hostVisible: true, phase: 'listening', call: nextCall, watch: null,
            desktopControl: null, expanded: false })
        })
        expect(host.querySelector('.hbs-island-groundcrawl[data-phase="completed"] .groundcrawl-done')).not.toBeNull()
      }
      for (const [group, muted, energy, linked] of [
        ['elsewhere', false, '0.000', 'false'], ['chief', true, '0.000', 'true'], ['chief', false, '0.600', 'true'],
      ] as const) {
        await act(async () => {
          pushState?.({ hostVisible: true, phase: 'working', watch: null, expanded: false,
            desktopControl: { ...desktop, sessionId: group, rootSessionId: group },
            call: { ...finished, status: 'speaking', speakerMuted: muted, outputLevel: 0.6, delegatedTaskStatus: 'working' } })
        })
        const icon = host.querySelector<HTMLElement>('.hbs-island-groundcrawl')
        expect(icon?.dataset.voice).toBe(linked)
        expect(icon?.style.getPropertyValue('--energy')).toBe(energy)
        host.querySelector<HTMLButtonElement>('.hbs-top-island-focus')!.click()
        expect(controlLiveIsland).toHaveBeenLastCalledWith({ type: 'focus-owner-session', sessionId: group })
      }
      await act(async () => {
        pushState?.({ hostVisible: true, phase: 'listening', call: { ...finished, delegatedTaskStatus: 'failed' },
          watch: null, desktopControl: null, expanded: false })
      })
      expect(host.querySelector('.hbs-island-groundcrawl[data-phase="failed"] .groundcrawl-alert')).not.toBeNull()
      expect(host.querySelector('.hbs-top-island-phase')?.textContent).toBe('操作未完成')
      await act(async () => {
        pushState?.({ hostVisible: true, phase: 'working', call: { ...finished, callId: 'other', delegatedTaskStatus: 'working',
          secretaryAvatar: 'data:image/png;base64,AA==' }, watch: null, desktopControl: desktop, expanded: false })
      })
      expect(host.querySelector('.hbs-top-island-orb__avatar')).not.toBeNull()
      expect(host.querySelector('.groundcrawl-mark')).toBeNull()
      for (const group of ['elsewhere', 'chief']) {
        await act(async () => {
          pushState?.({ hostVisible: true, phase: 'paused', watch: null, expanded: false,
            desktopControl: { ...desktop, sessionId: 'child', rootSessionId: group, status: 'paused', targetWindowTitle: '游戏窗口' },
            call: { ...finished, secretaryAvatar: 'data:image/png;base64,AA==' } })
        })
        expect(host.querySelector('.hbs-top-island-meta')?.textContent).toContain('游戏窗口')
        expect(Boolean(host.querySelector('.hbs-top-island-orb__avatar'))).toBe(group === 'chief')
        host.querySelector<HTMLButtonElement>('.hbs-top-island-focus')!.click()
        expect(controlLiveIsland).toHaveBeenLastCalledWith({ type: 'focus-owner-session', sessionId: group === 'chief' ? 'chief' : 'child' })
        host.querySelector<HTMLButtonElement>('button[aria-label="麦克风静音"]')!.click()
        expect(controlLiveIsland).toHaveBeenLastCalledWith({ type: 'toggle-mic', callId: 'call-1' })
      }

      await act(async () => {
        pushState?.({
          hostVisible: true,
          phase: 'error',
          call: {
            callId: 'call-1',
            owner,
            status: 'error',
            muted: false,
            speakerMuted: false,
            micLevel: 0,
            outputLevel: 0,
            elapsedSeconds: 0,
            shareAudioEnabled: false,
            videoActive: false,
            videoSourceKind: null,
            delegatedTaskStatus: 'idle',
            errorMessage: 'OpenAI 通话需要转写模型',
            settingsRoute: '/agent?section=models',
            settingsLabel: '管理模型与渠道',
          },
          watch: null,
          desktopControl: null,
          expanded: true,
        })
      })
      await act(async () => {
        expect(host.querySelector('.groundcrawl-mark')).toBeNull()
        const btn = host.querySelector<HTMLButtonElement>('.hbs-top-island-alert button')!
        btn.click()
      })
      expect(controlLiveIsland).toHaveBeenCalledWith({
        type: 'open-route',
        route: '/agent?section=models',
        hangupCallId: 'call-1',
      })
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })

  it('guards cross-session calls with LiveVoiceCallConflictDialog supporting switch, cancel/Escape, and forceReplace', async () => {
    const startLiveVoiceCall = vi.fn(async (req: { sessionId?: string }) => ({
      ok: true,
      callId: `call-${req.sessionId ?? 'x'}`,
      provider: 'openai',
      channelId: 'openai',
      model: 'gpt-realtime-2.1',
      voice: 'marin',
      inputSampleRate: 24_000,
      outputSampleRate: 24_000,
      recordingMode: 'transcript_only',
    }))
    const stopLiveVoiceCall = vi.fn().mockResolvedValue(true)
    const onJumpToSession = vi.fn()
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ enabled: true, stop: vi.fn() }],
          getAudioTracks: () => [{ enabled: true, stop: vi.fn() }],
        }),
        enumerateDevices: vi.fn().mockResolvedValue([]),
      },
    })
    vi.stubGlobal('AudioContext', class {
      state = 'running'
      currentTime = 0
      sampleRate = 24_000
      destination = {}
      resume = vi.fn().mockResolvedValue(undefined)
      close = vi.fn().mockResolvedValue(undefined)
      createGain = vi.fn(() => {
        const g = {
          gain: { value: 1, setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
          connect: vi.fn(() => g),
          disconnect: vi.fn(),
        }
        return g
      })
      createOscillator = vi.fn(() => ({
        frequency: { value: 440 },
        connect: vi.fn((target: unknown) => target),
        start: vi.fn(),
        stop: vi.fn(),
      }))
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createScriptProcessor = vi.fn(() => ({ onaudioprocess: null, connect: vi.fn(), disconnect: vi.fn() }))
    })
    let updateVisibility: ((state: LiveIslandSnapshot) => void) | undefined
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      getLiveIslandState: async () => ({ hostVisible: true, phase: 'idle', call: null, watch: null, desktopControl: null, expanded: false }),
      onLiveIslandStateChanged: (cb: (state: LiveIslandSnapshot) => void) => { updateVisibility = cb; return () => {} },
      startLiveVoiceCall,
      stopLiveVoiceCall,
      onLiveVoiceEvent: () => () => {},
    })

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          createElement(
            MemoryRouter,
            {},
            createElement(
              PrototypeUiProvider,
              null,
              createElement(LiveVoiceFloatingIsland, {
                visibleSessionIds: ['chat-2'],
                secretaryPage: false,
                aboveComposer: true,
                onJumpToSession,
              }),
            ),
          ),
        )
      })

      await act(async () => {
        await startGlobalLiveVoiceCall({
          sessionId: 'chief',
          secretary: { name: '秘书', avatar: '' },
        })
      })
      expect(getLiveVoiceRuntimeSnapshot().sessionId).toBe('chief')
      // When host Dynamic Island is active and user is away from secretary page, neither 52x52 orb nor legacy in-window island renders.
      expect(host.querySelector('.secretary-call-orb')).toBeNull()
      expect(host.querySelector('.hbs-live-island')).toBeNull()

      await act(async () => { updateVisibility?.({ hostVisible: false, phase: 'listening', call: null, desktopControl: null, watch: null, expanded: false }) })
      expect(host.querySelector('.hbs-live-island')).not.toBeNull()
      expect(host.querySelector('.secretary-call-orb')).toBeNull()

      // Starting call from chat-2 opens conflict modal instead of killing Secretary.
      await act(async () => {
        await startGlobalLiveVoiceCall({ sessionId: 'chat-2' })
      })
      expect(getLiveVoiceRuntimeSnapshot().sessionId).toBe('chief')
      expect(stopLiveVoiceCall).not.toHaveBeenCalled()
      expect(document.querySelector('.hbs-live-conflict-modal')).not.toBeNull()

      // 1. Switch back to active Secretary call
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-conflict-action="switch"]')!.click()
      })
      expect(onJumpToSession).toHaveBeenCalledWith('chief')
      expect(getLiveVoiceRuntimeSnapshot().sessionId).toBe('chief')
      expect(document.querySelector('.hbs-live-conflict-modal')).toBeNull()

      // 2. Escape cancels conflict without dropping Secretary
      await act(async () => {
        await startGlobalLiveVoiceCall({ sessionId: 'chat-2' })
      })
      expect(document.querySelector('.hbs-live-conflict-modal')).not.toBeNull()
      await act(async () => {
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      })
      expect(document.querySelector('.hbs-live-conflict-modal')).toBeNull()
      expect(getLiveVoiceRuntimeSnapshot().sessionId).toBe('chief')

      // 3. Replace hangs up Secretary and starts chat-2 with forceReplace: true
      await act(async () => {
        await startGlobalLiveVoiceCall({ sessionId: 'chat-2' })
      })
      await act(async () => {
        document.querySelector<HTMLButtonElement>('[data-conflict-action="replace"]')!.click()
      })
      await vi.waitFor(() => {
        expect(getLiveVoiceRuntimeSnapshot().sessionId).toBe('chat-2')
      })
      expect(startLiveVoiceCall).toHaveBeenLastCalledWith(expect.objectContaining({
        sessionId: 'chat-2',
        forceReplace: true,
      }))
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })

  it('suppresses legacy SecretaryDesktopCallWindow and 52x52 orb when Host Dynamic Island is active and handles island open-route in ComputerUseStatusCapsule', async () => {
    const secretaryDesktopCall = vi.fn().mockResolvedValue(undefined)
    const stopWatch = vi.fn(async () => true)
    let change: ((state: LiveIslandSnapshot) => void) | undefined
    let onCommand: ((action: LiveIslandControlAction) => void) | null = null
    vi.stubGlobal('workbench', {
      getLocalePreference: async () => 'zh-CN',
      controlLiveIsland: stopWatch,
      getLiveIslandState: async () => ({ hostVisible: true, phase: 'idle', call: null, watch: null, desktopControl: null, expanded: false }),
      onLiveIslandStateChanged: (cb: (state: LiveIslandSnapshot) => void) => {
        change = cb
        return () => { change = undefined }
      },
      onLiveIslandCommand: (cb: (action: LiveIslandControlAction) => void) => {
        onCommand = cb
        return () => { onCommand = null }
      },
      secretaryDesktopCall,
      computerUseGetState: async () => ({
        revision: 1,
        supported: true,
        pluginReady: true,
        status: 'running',
        targetScope: 'desktop',
        sessionId: 'chief',
        rootSessionId: 'chief',
        turnId: 't1',
        controllerLabel: '秘书',
        targetWindowId: 'monitor:primary',
        targetWindowTitle: '主显示器',
        activeToolName: 'act',
        activeStepTitle: '点击按钮',
        stepCount: 1,
        updatedAt: Date.now(),
        lastError: null,
      }),
      onComputerUseStateChanged: () => () => {},
    })

    function LocationProbe() {
      const loc = useLocation()
      return createElement('span', { 'data-loc': `${loc.pathname}${loc.search}` })
    }

    const snapshot = {
      active: true,
      shareAudioEnabled: false,
      callId: 'call-sec-bg',
      sessionId: 'chief',
      workspacePath: null,
      status: 'listening',
      closingByAssistant: false,
      channelBadge: '',
      errorMessage: null,
      collapsed: false,
      muted: false,
      speakerMuted: false,
      micLevel: 0,
      outputLevel: 0,
      startedAt: 1,
      elapsedSeconds: 30,
      entries: [],
      activeTool: null,
      delegatedTaskStatus: 'idle',
      inputDevices: [],
      outputDevices: [],
      selectedInputDeviceId: 'default',
      selectedOutputDeviceId: 'default',
      videoSource: { kind: 'screen', id: 'screen:0:0', name: '主屏幕', primary: true },
      videoStream: {} as MediaStream,
      secretary: { name: '秘书', avatar: '' },
    } as LiveVoiceRuntimeSnapshot

    const host = document.createElement('div')
    document.body.appendChild(host)
    const root = createRoot(host)
    try {
      await act(async () => {
        root.render(
          createElement(
            MemoryRouter,
            { initialEntries: ['/'] },
            createElement(
              I18nProvider,
              null,
              createElement(
                PrototypeUiProvider,
                null,
                createElement(SecretaryCallWindow, { snapshot, background: true }),
                createElement(ComputerUseStatusCapsule),
                createElement(LocationProbe),
              ),
            ),
          ),
        )
      })

      expect(host.querySelector('.secretary-call-window')).toBeNull()
      expect(secretaryDesktopCall).not.toHaveBeenCalled()
      // Global desktop scope is rendered by the Host Dynamic Island rather than duplicated in the titlebar capsule.
      expect(host.querySelector('.hbs-cu-capsule')).toBeNull()
      await act(async () => { change?.({ hostVisible: false, phase: 'working', call: null, desktopControl: null, expanded: false,
        watch: { watchId: 'w', targetTitle: 'Board', targetScope: 'tab', startedAt: 2, conditionSummary: '完成',
          owner: { sessionId: 'chief', rootSessionId: 'chief', actorKind: 'secretary', actorLabel: '秘书' } } }) })
      await act(async () => host.querySelector<HTMLButtonElement>('[aria-label="实时盯屏"] button')!.click())
      expect(stopWatch).toHaveBeenCalledWith({ type: 'stop-watch', watchId: 'w' })
      expect(host.querySelector('.secretary-call-orb')).not.toBeNull()
      expect(host.querySelector('.hbs-cu-capsule')).not.toBeNull()
      await act(async () => { change?.({ hostVisible: true, phase: 'working', call: null, watch: null, desktopControl: null, expanded: false }) })
      expect(host.querySelector('.secretary-call-orb')).toBeNull()
      expect(host.querySelector('.hbs-cu-capsule')).toBeNull()

      await act(async () => {
        onCommand?.({ type: 'open-route', route: '/agent?section=models' })
      })
      expect(host.querySelector('[data-loc]')?.getAttribute('data-loc')).toBe('/agent?section=models')

      await act(async () => {
        onCommand?.({ type: 'continue-desktop-session', sessionId: 'chief' })
      })
      await vi.waitFor(() => {
        expect(frontendApiMocks.send).toHaveBeenCalledWith({
          target: { kind: 'session', sessionId: 'chief' },
          text: '请先观察当前窗口状态并继续刚才未完成的操作。',
        })
      })
    } finally {
      await act(async () => root.unmount())
      host.remove()
    }
  })

  it('auto-starts a voiceToken screen share in the background without stealing focus, and focuses on ambiguity or capture denial', async () => {
    let onCommand: ((action: LiveIslandControlAction) => void) | null = null
    const primaryScreen = { kind: 'screen' as const, id: 'screen:1:0', name: '主显示器', primary: true }
    const controlLiveIsland = vi.fn(async () => true)
    const stopLiveVoiceCall = vi.fn().mockResolvedValue(true)
    const liveVideoSources = vi.fn(async (input: { callId: string; source?: unknown; voiceToken?: string }) => {
      if (input.source !== undefined) return []
      return [
        primaryScreen,
        { kind: 'window' as const, id: 'window:1', name: '编辑器 A' },
        { kind: 'window' as const, id: 'window:2', name: '编辑器 B' },
      ]
    })
    const liveVoiceMedia = vi.fn(async ({ type }: { type: string }) =>
      type === 'frame' ? { model: 'gemini-video-live' } : {})
    let transcript: ((ev: LiveVoiceEventDto) => void) | undefined
    vi.spyOn(HTMLVideoElement.prototype, 'videoWidth', 'get').mockReturnValue(1056)
    vi.spyOn(HTMLVideoElement.prototype, 'videoHeight', 'get').mockReturnValue(594)
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,/9j/AA==')
    const stopTrack = vi.fn()
    const fakeScreenStream = {
      getTracks: () => [{ enabled: true, stop: stopTrack }],
      getVideoTracks: () => [{ enabled: true, stop: stopTrack, onended: null }],
      getAudioTracks: () => [],
    }
    const getDisplayMedia = vi.fn().mockResolvedValueOnce(fakeScreenStream)

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
      getImageData: () => ({ data: new Uint8ClampedArray(4) }),
    } as unknown as CanvasRenderingContext2D)
    vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined)
    vi.stubGlobal('AudioContext', class MockBgAudioContext {
      state = 'running'
      sampleRate = 48_000
      currentTime = 0
      destination = {}
      resume = vi.fn().mockResolvedValue(undefined)
      close = vi.fn().mockResolvedValue(undefined)
      createGain = vi.fn(() => ({ gain: { value: 1 }, connect: vi.fn(), disconnect: vi.fn() }))
      createMediaStreamDestination = vi.fn(() => ({ stream: { id: 'mix' }, disconnect: vi.fn() }))
      createMediaStreamSource = vi.fn(() => ({ connect: vi.fn(), disconnect: vi.fn() }))
      createScriptProcessor = vi.fn(() => ({ onaudioprocess: null as unknown, connect: vi.fn(), disconnect: vi.fn() }))
    })
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: {
        getUserMedia: vi.fn().mockResolvedValue({
          getTracks: () => [{ enabled: true, stop: vi.fn() }],
          getAudioTracks: () => [{ enabled: true, stop: vi.fn() }],
        }),
        getDisplayMedia,
        enumerateDevices: vi.fn().mockResolvedValue([]),
      },
    })
    vi.stubGlobal('workbench', {
      startLiveVoiceCall: vi.fn().mockResolvedValue({
        ok: true,
        callId: 'call-bg-video',
        provider: 'google',
        channelId: 'google',
        model: 'gemini-4-live',
        voice: 'Puck',
        inputSampleRate: 16_000,
        outputSampleRate: 24_000,
        recordingScope: 'both',
        recordingMode: 'transcript_only',
      }),
      stopLiveVoiceCall,
      liveVoiceMedia,
      liveVideoSources,
      controlLiveIsland,
      onLiveVoiceEvent: (cb: (ev: LiveVoiceEventDto) => void) => {
        transcript = cb
        return () => {}
      },
      onLiveIslandCommand: (cb: (action: LiveIslandControlAction) => void) => {
        onCommand = cb
        return () => { onCommand = null }
      },
    })

    try {
      await act(async () => {
        await startGlobalLiveVoiceCall({ sessionId: 'sess-bg-video' })
      })

      // Unambiguous screen share with voiceToken succeeds in background with no focus theft.
      await act(async () => {
        onCommand?.({
          type: 'request-video',
          callId: 'call-bg-video',
          request: { action: 'share_screen' },
          voiceToken: 'tok-bg',
        })
      })
      await vi.waitFor(() => {
        expect(getLiveVoiceRuntimeSnapshot().videoSource).toEqual(primaryScreen)
      })
      expect(liveVideoSources).toHaveBeenCalledWith({
        callId: 'call-bg-video',
        source: primaryScreen,
        voiceToken: 'tok-bg',
      })
      expect(controlLiveIsland).not.toHaveBeenCalled()
      expect(getLiveVoiceRuntimeSnapshot().voiceVideoRequest).toBeNull()
      await vi.waitFor(() => expect(getLiveVoiceRuntimeSnapshot().pendingModelSwitch).toBe('gemini-video-live'))
      expect(getLiveVoiceRuntimeSnapshot().entries).toHaveLength(0)
      await act(async () => {
        transcript?.({ type: 'transcript', callId: 'call-bg-video', role: 'user', itemId: 'first', text: '看这里', final: true })
      })
      expect(getLiveVoiceRuntimeSnapshot().pendingModelSwitch).toBeUndefined()
      expect(getLiveVoiceRuntimeSnapshot().entries).toMatchObject([{ text: '看这里', switchedToModel: 'gemini-video-live' }])
      await act(async () => selectLiveVideoSource(null))
      expect(getLiveVoiceRuntimeSnapshot().pendingModelSwitch).toBe('gemini-4-live')

      // Ambiguous window match focuses owner session and strips spent voiceToken for picker fallback.
      await act(async () => {
        onCommand?.({
          type: 'request-video',
          callId: 'call-bg-video',
          request: { action: 'share_window', query: '编辑器' },
          voiceToken: 'tok-ambig',
        })
      })
      await vi.waitFor(() => {
        expect(controlLiveIsland).toHaveBeenCalledWith({
          type: 'focus-owner-session',
          sessionId: 'sess-bg-video',
        })
      })
      expect(getLiveVoiceRuntimeSnapshot().voiceVideoRequest).toEqual({
        type: 'request-video',
        callId: 'call-bg-video',
        request: { action: 'share_window', query: '编辑器' },
      })

      // Capture rejection focuses owner session and falls back to 1-click consent without voiceToken.
      controlLiveIsland.mockClear()
      const denied = new Error('Permission denied')
      denied.name = 'NotAllowedError'
      getDisplayMedia.mockRejectedValueOnce(denied)
      liveVideoSources.mockImplementationOnce(async () => [primaryScreen]).mockRejectedValueOnce(denied)
      await act(async () => {
        onCommand?.({
          type: 'request-video',
          callId: 'call-bg-video',
          request: { action: 'share_screen' },
          voiceToken: 'tok-denied',
        })
      })
      await vi.waitFor(() => {
        expect(controlLiveIsland).toHaveBeenCalledWith({
          type: 'focus-owner-session',
          sessionId: 'sess-bg-video',
        })
      })
      expect(getLiveVoiceRuntimeSnapshot().voiceVideoRequest).toEqual({
        type: 'request-video',
        callId: 'call-bg-video',
        request: { action: 'share_screen' },
      })
      liveVideoSources.mockClear()
      await act(async () => { await hangupGlobalLiveVoiceCall() })
      expect(stopLiveVoiceCall).toHaveBeenCalledExactlyOnceWith({ callId: 'call-bg-video' })
      expect(liveVideoSources).toHaveBeenCalledWith({ callId: 'call-bg-video', source: null })
      expect(stopLiveVoiceCall).toHaveBeenCalledBefore(liveVideoSources)
    } finally {
      await act(async () => {
        await resetGlobalLiveVoiceForTesting()
      })
    }
  })
})
