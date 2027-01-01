// SPDX-License-Identifier: MPL-2.0
import {
  ARTIFACT_ROOT,
  createAutoHandshakeWebSocketHarness,
  createGoogleLiveConfig,
  createMockWebSocketHarness,
  createOpenAiLiveConfig,
  installLiveVoiceCleanup,
} from './test-support/live-voice-harness'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { LivePerceptionCoordinator } from './live-perception-coordinator'
import type { AppConfig } from '../config/config-store'
import { LiveVoiceSessionManager } from './live-voice-session-service'
import { LiveDelayMonitor } from './live-delay-monitor'

describe('Live voice connection, admission and cancellation', () => {
  installLiveVoiceCleanup()

  it('routes output to the active call across managers and ignores callbacks of the previous owner', async () => {
    const live = new LivePerceptionCoordinator()
    const chat = new LiveVoiceSessionManager(live)
    const plugin = new LiveVoiceSessionManager(live)
    const deps = { configSnapshot: createGoogleLiveConfig(), readSessionMetadata: () => ({}),
      connectWebSocket: createAutoHandshakeWebSocketHarness().connectWebSocket }
    const chatEvent = vi.fn(), pluginEvent = vi.fn()
    try {
      const first = await plugin.startSession({ sessionId: 'plugin' }, {
        ...deps, owner: { sessionId: 'plugin', rootSessionId: 'plugin', actorKind: 'plugin', actorLabel: 'Plugin' },
        disableTools: true, onEvent: pluginEvent,
      })
      expect(first.ok).toBe(true)
      const old = live.audioChanged
      old?.(first.callId!, true)
      expect(pluginEvent).toHaveBeenCalledWith(expect.objectContaining({ type: 'share_audio', enabled: true }))
      await plugin.stopSession(first.callId!)
      const second = await chat.startSession({ sessionId: 'chat' }, { ...deps, onEvent: chatEvent })
      expect(second.ok).toBe(true)
      chatEvent.mockClear()
      old?.(second.callId!, false)
      expect(chatEvent).not.toHaveBeenCalled()
      live.audioChanged?.(second.callId!, true)
      expect(chatEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ type: 'share_audio', enabled: true }))
    } finally {
      await Promise.all([chat.shutdownAll(), plugin.shutdownAll()])
    }
    expect(live.audioChanged).toBeUndefined()
  })

  it('keeps normal calls quiet, prioritizes measured network delay and drops stale call samples', async () => {
    vi.useFakeTimers()
    const live = new LivePerceptionCoordinator()
    const sessionId = 'test'
    const start = async () => {
      const result = await live.start({ sessionId, rootSessionId: sessionId, actorLabel: sessionId, actorKind: 'chat' },
        false, async callId => ({ ok: true, callId }), async () => true)
      const id = result.callId!
      live.event({ type: 'status', callId: id, status: 'listening' })
      return id
    }
    const id = await start()
    const sample = (packetsSent: number, roundTripMs: number) =>
      live.sampleCallNetwork(id, { packetsSent, packetsLost: 0, roundTripMs })
    const hint = () => live.snapshot().delayHint
    const request = { requestId: 'req', wire: 1, attempt: 1, turnSequence: 1 }
    try {
      vi.advanceTimersByTime(60_000)
      expect(hint()).toBeUndefined()
      live.voiceResponse(id, true)
      vi.advanceTimersByTime(6_000)
      expect(hint()).toBe('model')
      live.event({ type: 'transcript', callId: id, role: 'assistant', final: false, text: '收到' })
      expect(hint()).toBeUndefined()
      expect(live.bindModelProgress('different')).toBeUndefined()
      live.event({ type: 'delegation_status', callId: id, sessionId, status: 'working' })
      const push = live.bindModelProgress(sessionId)!
      push({ ...request, status: 'sent' })
      vi.advanceTimersByTime(6_000)
      expect(hint()).toBe('waiting')
      push({ ...request, status: 'connected' })
      expect(hint()).toBeUndefined()
      vi.advanceTimersByTime(6_000)
      expect(hint()).toBe('model')
      sample(50, 600)
      expect(hint()).toBe('model')
      vi.advanceTimersByTime(5_000)
      sample(100, 500)
      expect(hint()).toBe('network')
      push({ ...request, status: 'responding' })
      expect(hint()).toBe('network')
      vi.advanceTimersByTime(5_000)
      sample(150, 80)
      expect(hint()).toBeUndefined()
      for (const status of ['failed', 'completed', 'cancelled', 'responding'] as const) {
        push({ ...request, status: 'sent' })
        vi.advanceTimersByTime(5_999)
        push({ ...request, status })
        vi.advanceTimersByTime(10_000)
        expect(hint()).toBeUndefined()
      }
      push({ ...request, status: 'sent' })
      live.event({ type: 'delegation_status', callId: id, sessionId, status: 'waiting_approval' })
      vi.advanceTimersByTime(10_000)
      expect(hint()).toBeUndefined()
      const oldSocket = live.bindCallSocket(id)!
      live.end(id)
      const next = await start()
      live.event({ type: 'delegation_status', callId: next, sessionId, status: 'working' })
      push({ ...request, status: 'sent' })
      for (let i = 0; i < 4; i++) {
        oldSocket(100000)
        sample(500 + i, 500)
        vi.advanceTimersByTime(2_000)
      }
      expect(hint()).toBeUndefined()
      live.end(next)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it('measures interval loss and sustained socket backlog, not cumulative loss or one large send', () => {
    vi.useFakeTimers()
    const delays = new LiveDelayMonitor(vi.fn())
    try {
      const sample = (packetsSent: number, packetsLost: number) => {
        vi.advanceTimersByTime(5_000)
        delays.sampleRtc({ packetsLost, packetsSent })
      }
      sample(1000, 400)
      sample(1200, 400)
      sample(1400, 412)
      expect(delays.hint).toBeUndefined()
      sample(1600, 427)
      expect(delays.hint).toBe('network')
      vi.advanceTimersByTime(15_000)
      expect(delays.hint).toBeUndefined()
      const buffer = delays.bindSocket()
      buffer(200000)
      vi.advanceTimersByTime(1500)
      buffer(0)
      expect(delays.hint).toBeUndefined()
      for (let i = 0; i < 3; i++) {
        buffer(100000)
        vi.advanceTimersByTime(1000)
      }
      expect(delays.hint).toBe('network')
      buffer(0)
      expect(delays.hint).toBeUndefined()
    } finally { delays.reset(); vi.useRealTimers() }
  })

  it('serializes concurrent call admission, refuses cross-session replacement until explicitly forced', async () => {
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    const deps = { configSnapshot: createOpenAiLiveConfig({}), connectWebSocket: ws.connectWebSocket,
      readSessionMetadata: () => ({}), persistTurn: async () => true }
    const [first, second] = await Promise.all([manager.startSession({ sessionId: 'one' }, deps),
      manager.startSession({ sessionId: 'two' }, deps)])
    expect(first.ok).toBe(true)
    expect(second).toMatchObject({ ok: false, reasonCode: 'call_lease_conflict', activeOwner: { sessionId: 'one' }, callId: first.callId })
    expect(ws.sockets).toHaveLength(1)
    expect(ws.sockets[0]?.closed).toBe(false)
    const forced = await manager.startSession({ sessionId: 'two', forceReplace: true }, deps)
    expect(forced.ok).toBe(true)
    expect(ws.sockets[0]?.closed).toBe(true)
    expect(manager.conversationSessions()).toEqual(['two'])
    await manager.shutdownAll()
  })

  it('refreshes persona, history and model on back-to-back calls without replaying an old greeting', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    let revision = 1
    const deps = {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-realtime-2.1' }),
      connectWebSocket: ws.connectWebSocket,
      readSessionMetadata: () => revision === 1 ? {} : {
        liveVoiceRoute: { channelId: 'openai', model: 'gpt-realtime-2.1-mini' },
      },
      sessionAgentBridge: {
        readStartupContext: () => 'history-' + revision,
        readVoicePersona: () => 'persona-' + revision,
        cancelTask: vi.fn(), delegateTask: vi.fn(),
      },
      persistTurn: async () => true,
    }
    try {
      const first = await manager.startSession({ sessionId: 'same', openingMessage: 'first-greeting' }, deps)
      expect(first).toMatchObject({ ok: true, model: 'gpt-realtime-2.1' })
      const initial = JSON.stringify(ws.sockets[0]!.sent)
      for (const value of ['persona-1', 'history-1', 'first-greeting']) expect(initial).toContain(value)
      await manager.stopSession(first.callId!)
      revision++
      const second = await manager.startSession({ sessionId: 'same' }, deps)
      expect(second).toMatchObject({ ok: true, model: 'gpt-realtime-2.1-mini' })
      expect(second.callId).not.toBe(first.callId)
      const refreshed = JSON.stringify(ws.sockets[1]!.sent)
      expect(refreshed).toContain('persona-2')
      expect(refreshed).toContain('history-2')
      expect(refreshed).not.toMatch(/persona-1|history-1|first-greeting|response\.create/u)
    } finally { await manager.shutdownAll() }
  })

  it('picks the session live model without modifying the saved channel or another session', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const configSnapshot = createOpenAiLiveConfig({ openaiModel: 'gpt-realtime-2.1' })
    const deps = { configSnapshot, connectWebSocket: ws.connectWebSocket,
      readSessionMetadata: (id: string) => id === 'custom' ? {
        liveVoiceExecution: 'off', liveVoiceRoute: { channelId: 'openai', model: 'gpt-realtime-2.1-mini' },
      } : { liveVoiceExecution: 'off' } }
    try {
      expect(await manager.startSession({ sessionId: 'other' }, deps)).toMatchObject({ ok: false, reasonCode: 'live_voice_disabled' })
      expect(await manager.startSession({ sessionId: 'custom' }, deps)).toMatchObject({ ok: true, model: 'gpt-realtime-2.1-mini' })
      expect(configSnapshot.voiceSettings?.live?.openaiModel).toBe('gpt-realtime-2.1')
    } finally {
      await manager.shutdownAll()
    }
  })

  it.each(['ECONNRESET', '401 Unauthorized', '403 Forbidden', 'quota exceeded', 'model unavailable'])('retries only cold socket failures (%s)', async message => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    let attempts = 0
    const started = await manager.startSession({ sessionId: 'cold' }, {
      configSnapshot: createOpenAiLiveConfig(), readSessionMetadata: () => ({}),
      connectWebSocket: (url, headers, observer) => {
        if (++attempts > 1) return ws.connectWebSocket(url, headers, observer)
        queueMicrotask(() => observer.error(new Error(message)))
        return { close: vi.fn(), send: vi.fn() }
      },
    })
    expect(attempts).toBe(message === 'ECONNRESET' ? 2 : 1)
    expect(started.ok).toBe(message === 'ECONNRESET')
    await manager.shutdownAll()
  })

  it.each(['cold', 'opened', 'aborted'] as const)('separates the connection and setup deadlines (%s)', async stage => {
    vi.useFakeTimers()
    const manager = new LiveVoiceSessionManager()
    const cancel = new AbortController()
    const ws = createAutoHandshakeWebSocketHarness()
    let attempts = 0
    const close = vi.fn()
    try {
      const result = manager.startSession({ sessionId: 'cold' }, {
        configSnapshot: createOpenAiLiveConfig(), readSessionMetadata: () => ({}),
        admitCall: start => start(vi.fn(), cancel.signal),
        connectWebSocket: (url, headers, callbacks) => {
          if (++attempts === 2) return ws.connectWebSocket(url, headers, callbacks)
          if (stage === 'opened') queueMicrotask(() => callbacks.opened())
          return { close, send: vi.fn() }
        },
      })
      await vi.advanceTimersByTimeAsync(1)
      expect(attempts).toBe(1)
      if (stage === 'aborted') cancel.abort()
      await vi.advanceTimersByTimeAsync(15_001)
      expect(await result).toMatchObject({ ok: stage === 'cold' })
      expect(attempts).toBe(stage === 'cold' ? 2 : 1)
      expect(close).toHaveBeenCalledOnce()
    } finally {
      await manager.shutdownAll()
      vi.useRealTimers()
    }
  })

  it('uses native GPT-Live directly without a Realtime socket and sends Gemini frames outside audio VAD', async () => {
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    const recallHistory = vi.fn(() => [{ at: 1, role: 'user', text: 'board A' }])
    const openai = await manager.startSession({ sessionId: 'rtc' }, {
      sessionAgentBridge: { recallHistory, delegateTask: vi.fn(), cancelTask: vi.fn() },
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), connectWebSocket: ws.connectWebSocket,
      readSessionMetadata: () => ({}), fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
    })
    expect(openai).toMatchObject({ ok: true, model: 'gpt-live-1.2' })
    expect(ws.sockets).toHaveLength(0)
    await expect(manager.handleMedia({ callId: openai.callId, type: 'offer', sdp: 'bad' })).rejects.toThrow('live_offer_invalid')
    const callId = openai.callId!
    await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
    const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event })
    await send({ type: 'session.started' })
    const recalled = await send({ type: 'response.function_call_arguments.done', call_id: 'r', name: 'recall_session_history', arguments: '{"query":"board"}' })
    expect(recallHistory).toHaveBeenCalledWith('rtc', { query: 'board' })
    expect(recalled.command?.content).toContain('board A')
    await send({ type: 'response.function_call_arguments.done', call_id: 'e', name: 'end_voice_call', arguments: '{}' })
    expect(manager.hasActiveCall()).toBe(false)
    const gemini = await manager.startSession({ sessionId: 'gemini' }, {
      configSnapshot: createGoogleLiveConfig({ googleModel: 'gemini-4-live' }), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
    })
    await manager.handleMedia({ callId: gemini.callId, type: 'frame', data: '/9j/AA==' })
    expect(ws.sockets[0]!.sent.at(-1)).toEqual({ realtimeInput: { video: { mimeType: 'image/jpeg', data: '/9j/AA==' } } })
    await manager.stopSession(gemini.callId!)
  })

  it('preserves voice on failed video handshakes and never returns secret-bearing failures to the renderer', async () => {
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession({ sessionId: 'voice-fallback' }, {
      configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      fetchImpl: async () => { throw new Error('sk-openai-live') },
    })
    const callId = started.callId!
    await expect(manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })).rejects.toThrow('live_offer_transport_failed')
    expect(ws.sockets[0]?.closed).toBe(false)
    expect(manager.hasActiveCall()).toBe(true)
    await manager.stopSession(callId)
  })

  it('keeps the same audio socket and partial transcript across an abandoned offer, then commits only on retry', async () => {
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    const events: LiveVoiceEventDto[] = []
    try {
      const { callId } = await manager.startSession({ sessionId: 'retry-video' }, {
        configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-realtime-2.1-mini' }),
        connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
        onEvent: event => events.push(event),
        fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\nanswer' } }),
      })
      const audio = ws.sockets[0]!
      const offer = { callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' }
      const started = { callId, type: 'rtc', event: { type: 'session.started' } }
      audio.serverSendJson({ type: 'conversation.item.input_audio_transcription.delta', delta: 'look' })
      await manager.handleMedia(offer)
      await manager.handleMedia({ callId, type: 'audio-only' })
      await expect(manager.handleMedia(started)).rejects.toThrow('live_session_not_started')
      expect(ws.sockets).toHaveLength(1)
      expect(audio.closed).toBe(false)
      manager.sendAudioChunk({ callId, pcmBase64: 'AAE=', sampleRate: 24000 })
      expect(audio.sent.at(-1)).toMatchObject({ type: 'input_audio_buffer.append', audio: 'AAE=' })
      audio.serverSendJson({ type: 'conversation.item.input_audio_transcription.delta', delta: ' here' })
      expect(events.at(-1)).toMatchObject({ type: 'transcript', text: 'look here', final: false })
      await manager.handleMedia(offer)
      audio.serverSendJson({ type: 'conversation.item.input_audio_transcription.delta', delta: ' please' })
      expect(events.some(e => e.type === 'turn_sealed')).toBe(false)
      expect(audio.closed).toBe(false)
      const reply = await manager.handleMedia(started)
      expect(reply.command?.content).toContain('look here please')
      expect(audio.closed).toBe(true)
      expect(events.filter(e => e.type === 'turn_sealed')).toEqual([
        expect.objectContaining({ userText: 'look here please' }),
      ])
    } finally { await manager.shutdownAll() }
  })

  it('flushes only the latest Gemini picture on model handoff and paces subsequent frames from the actual write', async () => {
    const manager = new LiveVoiceSessionManager()
    const configSnapshot = createGoogleLiveConfig({ googleModel: 'gemini-3.8-live' })
    configSnapshot.voiceSettings!.live!.videoModel = 'gemini-4-live'
    const ws = createMockWebSocketHarness((socket, payload) => {
      if (payload.setup && ws.sockets.length === 1) queueMicrotask(() => socket.serverSendJson({ setupComplete: {} }))
    })
    const { callId } = await manager.startSession({ sessionId: 'paced-gemini' }, {
      configSnapshot, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
    })
    const frame = (data: string) => manager.handleMedia({ callId, type: 'frame', data })
    vi.useFakeTimers()
    try {
      await frame('/9j/AA==')
      await vi.advanceTimersByTimeAsync(1100)
      await frame('/9j/AQ==')
      await vi.advanceTimersByTimeAsync(1200)
      const peer = ws.sockets[1]!
      peer.serverSendJson({ setupComplete: {} })
      const images = () => peer.sent.filter(m => m.realtimeInput)
      expect(images()).toEqual([{ realtimeInput: { video: { data: '/9j/AQ==', mimeType: 'image/jpeg' } } }])
      expect(await frame('/9j/Ag==')).toMatchObject({ frameRetryMs: 1000 })
      await vi.advanceTimersByTimeAsync(1000)
      await frame('/9j/Aw==')
      expect(images()).toHaveLength(2)
      expect(images().at(-1)).toMatchObject({ realtimeInput: { video: { data: '/9j/Aw==' } } })
    } finally {
      vi.useRealTimers()
      await manager.shutdownAll()
    }
  })

  it('revokes a queued Gemini frame before a replacement source opens, keeping the handshake and audio intact', async () => {
    const manager = new LiveVoiceSessionManager()
    const configSnapshot = createGoogleLiveConfig({ googleModel: 'gemini-3.8-live' })
    configSnapshot.voiceSettings!.live!.videoModel = 'gemini-4-live'
    const ws = createMockWebSocketHarness((socket, payload) => {
      if (payload.setup && ws.sockets.length === 1) queueMicrotask(() => socket.serverSendJson({ setupComplete: {} }))
    })
    try {
      const { callId } = await manager.startSession({ sessionId: 'replace-gemini' }, {
        configSnapshot, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      })
      await manager.handleMedia({ callId, type: 'frame', data: '/9j/AA==' })
      const peer = ws.sockets[1]!
      manager.sendAudioChunk({ callId, pcmBase64: 'AAAA', sampleRate: 16000 })
      await manager.handleMedia({ callId, type: 'audio-only', switchingSource: true })
      peer.serverSendJson({ setupComplete: {} })
      expect(ws.sockets).toHaveLength(2)
      expect(peer.sent.filter(m => m.realtimeInput)).toEqual([
        { realtimeInput: { audio: { data: 'AAAA', mimeType: 'audio/pcm;rate=16000' } } },
      ])
      await manager.handleMedia({ callId, type: 'frame', data: '/9j/AQ==' })
      expect(peer.sent.at(-1)).toMatchObject({ realtimeInput: { video: { data: '/9j/AQ==' } } })
    } finally { await manager.shutdownAll() }
  })

  it('re-seeds the explicitly selected Gemini video slot without replaying frames into the voice slot', async () => {
    const manager = new LiveVoiceSessionManager()
    const configSnapshot = createGoogleLiveConfig({ googleModel: 'gemini-3.8-live' })
    configSnapshot.voiceSettings!.live!.videoModel = 'gemini-4-live'
    const ws = createAutoHandshakeWebSocketHarness()
    const { callId } = await manager.startSession({ sessionId: 'switch-gemini' }, {
      configSnapshot, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}), persistTurn: async () => true,
    })
    ws.sockets[0]!.serverSendJson({ serverContent: { inputTranscription: { text: 'remember red' } } })
    await manager.handleMedia({ callId, type: 'frame', data: '/9j/AA==' })
    await vi.waitFor(() => expect(ws.sockets[1]?.sent).toHaveLength(3))
    expect(ws.sockets[1]!.sent[0]).toMatchObject({ setup: { model: 'models/gemini-4-live' } })
    expect(JSON.stringify(ws.sockets[1]!.sent[1])).toContain('remember red')
    await manager.handleMedia({ callId, type: 'audio-only' })
    await vi.waitFor(() => expect(ws.sockets[2]?.sent[0]).toMatchObject({ setup: { model: 'models/gemini-3.8-live' } }))
    expect(JSON.stringify(ws.sockets[2]?.sent)).not.toContain('image/jpeg')
    await manager.stopSession(callId!)
  })

  it.each(['google', 'meta_muse'] as const)('cancels a connecting %s call before a late handshake can start it', async provider => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createMockWebSocketHarness()
    const events: LiveVoiceEventDto[] = []
    const released = live.onRelease = vi.fn()
    const configSnapshot: AppConfig = provider === 'google'
      ? createGoogleLiveConfig({ googleModel: 'gemini-live-1' })
      : { activeMode: 'api', providers: { meta_muse: { apiKey: 'meta-test-key' } }, voiceSettings: { live: { execution: 'meta_muse' } } }
    try {
      const opening = manager.startSession({ sessionId: 'hangup', provider }, {
        configSnapshot, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
        onEvent: event => events.push(event), persistTurn: async () => true,
      })
      await vi.waitFor(() => expect(ws.sockets[0]?.sent.length).toBeGreaterThan(0))
      const call = live.snapshot().call!
      expect(call.status).toBe('connecting')
      expect(await manager.stopSession('unrelated')).toBe(false)
      const stopped = await manager.stopSession(call.callId)
      const closedBeforeReply = ws.sockets[0]!.closed
      ws.sockets[0]!.serverSendJson(provider === 'google' ? { setupComplete: {} } : { type: 'session.created', message: {} })
      const result = await opening
      expect(stopped).toBe(true)
      expect(closedBeforeReply).toBe(true)
      expect(result).toMatchObject({ ok: false, reasonCode: 'call_cancelled' })
      expect(live.snapshot().call).toBeNull()
      expect(manager.hasActiveCall()).toBe(false)
      expect(ws.sockets).toHaveLength(1)
      expect(events).not.toContainEqual(expect.objectContaining({ status: 'listening' }))
      expect(released).not.toHaveBeenCalled()
      expect(await manager.stopSession(call.callId)).toBe(false)
    } finally { await manager.shutdownAll() }
  })

  it('remembers a hangup during call admission without ever opening a socket', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createAutoHandshakeWebSocketHarness()
    let allow!: () => void
    const admission = new Promise<void>(resolve => { allow = resolve })
    const opening = manager.startSession({ sessionId: 'admission' }, {
      configSnapshot: createGoogleLiveConfig(), readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket,
      admitCall: async start => { await admission; return start(vi.fn()) },
    })
    try {
      await vi.waitFor(() => expect(live.snapshot().call?.status).toBe('connecting'))
      expect(await manager.stopSession(live.snapshot().call!.callId)).toBe(true)
      expect(live.snapshot().call).toBeNull()
      allow()
      expect(await opening).toMatchObject({ ok: false, reasonCode: 'call_cancelled' })
      expect(ws.sockets).toHaveLength(0)
    } finally { allow(); await manager.shutdownAll() }
  })

  it.each(['user', 'remote', 'disconnect'])('waits for all buffered writes after a %s close, even after the UI releases the call', async origin => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    let release!: () => void
    const writing = new Promise<void>(resolve => { release = resolve })
    const persisted: string[] = []
    const events: LiveVoiceEventDto[] = []
    const { callId } = await manager.startSession({ sessionId: 'durable-close' }, {
      configSnapshot: createGoogleLiveConfig(), readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket,
      onEvent: event => events.push(event),
      persistTurn: async turn => { persisted.push(turn.userText); await writing; return true },
    })
    vi.useFakeTimers()
    try {
      const socket = ws.sockets[0]!
      const speak = (text: string) => socket.serverSendJson({ serverContent: {
        inputTranscription: { text }, outputTranscription: { text: 'reply' }, turnComplete: true,
      } })
      speak('first')
      speak('second')
      if (origin === 'user') {
        const stopped = manager.stopSession(callId!)
        await vi.advanceTimersByTimeAsync(300)
        expect(await stopped).toBe(true)
      } else socket.callbacks.closed(origin === 'remote' ? 1000 : 1006, '')
      expect(manager.hasActiveCall()).toBe(false)
      expect(await manager.stopSession(callId!)).toBe(false)
      const drained = vi.fn()
      const exit = manager.shutdownAll().then(drained)
      const repeated = manager.shutdownAll().then(drained)
      speak('retired')
      await vi.advanceTimersByTimeAsync(0)
      expect(persisted).toEqual(['first'])
      expect(drained).not.toHaveBeenCalled()
      release()
      await Promise.all([exit, repeated])
      expect(persisted).toEqual(['first', 'second'])
      expect(events.filter(event => event.type === 'status' && event.endedAt !== undefined)).toHaveLength(1)
      expect(events.some(event => event.type === 'transcript' && event.text === 'retired')).toBe(false)
    } finally { release(); vi.useRealTimers(); await manager.shutdownAll() }
  })

  it('joins a blocked admission and cancels a queued replacement before it can dial during shutdown', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    let allow!: () => void
    const gate = new Promise<void>(resolve => { allow = resolve })
    const entered = vi.fn()
    const deps = { configSnapshot: createGoogleLiveConfig(), readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket }
    const original = manager.startSession({ sessionId: 'admission' }, {
      ...deps, admitCall: async start => { entered(); await gate; return start(vi.fn()) },
    })
    try {
      await vi.waitFor(() => expect(entered).toHaveBeenCalledOnce())
      const replacement = manager.startSession({ sessionId: 'next', forceReplace: true }, deps)
      const drained = vi.fn()
      const exit = manager.shutdownAll().then(drained)
      await new Promise(resolve => setImmediate(resolve))
      expect(drained).not.toHaveBeenCalled()
      allow()
      await exit
      expect(await original).toMatchObject({ ok: false, reasonCode: 'call_cancelled' })
      expect(await replacement).toMatchObject({ ok: false, reasonCode: 'call_cancelled' })
      expect(ws.sockets).toHaveLength(0)
      expect(manager.hasActiveCall()).toBe(false)
      expect((await manager.startSession({ sessionId: 'after' }, deps)).ok).toBe(true)
    } finally { allow(); await manager.shutdownAll() }
  })

  it('drains another live instance once when a transport fails to close', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const firstClose = vi.fn(() => { throw new Error('close failed') })
    const deps = { configSnapshot: createGoogleLiveConfig(), readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket }
    try {
      const first = await manager.startSession({ sessionId: 'one' }, {
        ...deps, connectWebSocket: (...args) => ({ ...ws.connectWebSocket(...args), close: firstClose }),
      })
      const other = await manager.startSession({ sessionId: 'two' }, {
        ...deps, watch: { instruction: 'observe', hit: () => false },
      })
      expect(first.ok && other.ok).toBe(true)
      await Promise.all([manager.shutdownAll(), manager.shutdownAll()])
      expect(firstClose).toHaveBeenCalledOnce()
      expect(ws.sockets[1]!.closed).toBe(true)
      expect(manager.hasActiveCall()).toBe(false)
    } finally { await manager.shutdownAll() }
  })

  it('waits for a remote Duplex transcript without requesting a second close', async () => {
    const ws = createMockWebSocketHarness((socket, packet) => {
      if (packet.event_type === 'interaction.create') socket.serverSendJson({ event_type: 'interaction.created' })
    })
    const manager = new LiveVoiceSessionManager()
    const model = 'gemini-live-duplex-1'
    const configSnapshot = createGoogleLiveConfig({ googleModel: model })
    configSnapshot.providers.google!.modelAllowlist = [model]
    let release!: () => void
    const writing = new Promise<void>(resolve => { release = resolve })
    const events: LiveVoiceEventDto[] = []
    try {
      const { callId } = await manager.startSession({ sessionId: 'duplex', provider: 'google', model, voice: 'Fola' }, {
        configSnapshot, readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket,
        persistTurn: async () => { await writing; return true },
        onEvent: event => events.push(event),
      })
      const socket = ws.sockets[0]!
      socket.serverSendJson({ event_type: 'output.transcript.start', transcript_id: 'a', source: 'model' })
      socket.serverSendJson({ event_type: 'output.transcript.delta', transcript_id: 'a', text: 'reply' })
      socket.serverSendJson({ event_type: 'interaction.completed' })
      const drained = vi.fn()
      const exit = manager.shutdownAll().then(drained)
      await new Promise(resolve => setImmediate(resolve))
      expect(drained).not.toHaveBeenCalled()
      expect(await manager.stopSession(callId!)).toBe(false)
      release()
      await exit
      expect(events.slice(-2)).toMatchObject([{ type: 'turn_persisted' }, { type: 'status', status: 'ended' }])
      expect(socket.sent.some(packet => packet.event_type === 'interaction.complete')).toBe(false)
    } finally { release(); await manager.shutdownAll() }
  })

  it('does not register a transport that ended immediately after the setup acknowledgment', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createMockWebSocketHarness((socket, packet) => {
      if (!packet.setup) return
      queueMicrotask(() => {
        socket.serverSendJson({ setupComplete: {} })
        socket.callbacks.closed(1000, 'done')
      })
    })
    try {
      const result = await manager.startSession({ sessionId: 'early-close' }, {
        configSnapshot: createGoogleLiveConfig(), readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket,
      })
      expect(result).toMatchObject({ ok: false, reasonCode: 'call_cancelled' })
      expect(manager.hasActiveCall()).toBe(false)
      expect(ws.sockets[0]!.closed).toBe(true)
    } finally { await manager.shutdownAll() }
  })

  it('cancels a queued replacement without interrupting the original call and scopes the window signal to dialing', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createMockWebSocketHarness()
    const original = new AbortController(), queued = new AbortController()
    const deps = { configSnapshot: createGoogleLiveConfig({ googleModel: 'gemini-live-1' }),
      readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket }
    try {
      const first = manager.startSession({ sessionId: 'original' }, { ...deps, signal: original.signal })
      await vi.waitFor(() => expect(ws.sockets[0]?.sent[0]).toHaveProperty('setup'))
      const pending = manager.startSession({ sessionId: 'other', forceReplace: true }, { ...deps, signal: queued.signal })
      queued.abort()
      ws.sockets[0]!.serverSendJson({ setupComplete: {} })
      expect((await first).ok).toBe(true)
      expect(await pending).toMatchObject({ ok: false, reasonCode: 'call_cancelled' })
      original.abort()
      expect(manager.hasSessionCall('original')).toBe(true)
      expect(ws.sockets).toHaveLength(1)
      expect(ws.sockets[0]!.closed).toBe(false)
    } finally { await manager.shutdownAll() }
  })

  it('cancels the pending voice attempt by window signal without a Host call ID', async () => {
    const manager = new LiveVoiceSessionManager()
    const cancel = new AbortController()
    const ws = createMockWebSocketHarness()
    try {
      const opening = manager.startSession({ sessionId: 'window' }, {
        configSnapshot: createGoogleLiveConfig(), readSessionMetadata: () => ({}),
        signal: cancel.signal, connectWebSocket: ws.connectWebSocket,
      })
      await vi.waitFor(() => expect(ws.sockets[0]?.sent[0]).toHaveProperty('setup'))
      cancel.abort()
      expect(ws.sockets[0]!.closed).toBe(true)
      expect(await opening).toMatchObject({ ok: false, reasonCode: 'call_cancelled' })
      expect(manager.hasActiveCall()).toBe(false)
    } finally { await manager.shutdownAll() }
  })

  it('closes a just-acknowledged Gemini connection if hangup wins the session registration race', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createMockWebSocketHarness()
    const events: LiveVoiceEventDto[] = []
    const deps = { configSnapshot: createGoogleLiveConfig({ googleModel: 'gemini-live-1' }),
      readSessionMetadata: () => ({}), onEvent: (event: LiveVoiceEventDto) => events.push(event) }
    try {
      const opening = manager.startSession({ sessionId: 'race' }, { ...deps, connectWebSocket: ws.connectWebSocket })
      await vi.waitFor(() => expect(ws.sockets[0]?.sent[0]).toHaveProperty('setup'))
      const id = live.snapshot().call!.callId
      ws.sockets[0]!.serverSendJson({ setupComplete: {} })
      expect(await manager.stopSession(id)).toBe(true)
      expect(await opening).toMatchObject({ ok: false, reasonCode: 'call_cancelled' })
      expect(ws.sockets[0]!.closed).toBe(true)
      expect(events).not.toContainEqual(expect.objectContaining({ status: 'listening' }))
      expect(manager.hasActiveCall()).toBe(false)
      const next = await manager.startSession({ sessionId: 'race' }, { ...deps, connectWebSocket: createAutoHandshakeWebSocketHarness().connectWebSocket })
      expect(next.ok).toBe(true)
      expect(await manager.stopSession(id)).toBe(false)
      expect(live.snapshot().call?.callId).toBe(next.callId)
    } finally { await manager.shutdownAll() }
  })

  it('keeps Gemini Live 1 on Developer Bidi and protects the existing call from replacement', async () => {
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    const configSnapshot = createGoogleLiveConfig({ googleModel: 'gemini-live-1' })
    configSnapshot.providers['google-vertex'] = {
      apiKey: 'AQ.vertex-bound-key', baseUrl: 'https://aiplatform.googleapis.com/v1/projects/hbs-voice/locations/global/endpoints/openapi',
    }
    const deps = {
      configSnapshot,
      connectWebSocket: ws.connectWebSocket,
      readSessionMetadata: () => ({}),
      persistTurn: async () => true,
    }
    const started = await manager.startSession({ sessionId: 'live-one' }, deps)
    expect(started).toMatchObject({ ok: true, channelId: 'google', model: 'gemini-live-1' })
    expect(ws.sockets[0]?.url).toContain('generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent')
    expect(ws.sockets[0]?.sent[0]).toMatchObject({ setup: { model: 'models/gemini-live-1' } })
    const refused = await manager.startSession({ sessionId: 'duplex', model: 'models/gemini-live-duplex-1' }, deps)
    expect(refused).toMatchObject({ ok: false, reasonCode: 'call_lease_conflict' })
    expect(ws.sockets).toHaveLength(1)
    expect(ws.sockets[0]?.closed).toBe(false)
    await manager.stopSession(started.callId!)
  })

  it('prioritizes google-vertex over google, mints Vertex OAuth2 Bearer headers, streams audio/barge-in/tools, and persists turns', async () => {
    mkdirSync(ARTIFACT_ROOT, { recursive: true })
    const workspaceDir = mkdtempSync(path.join(ARTIFACT_ROOT, 'live-voice-ws-'))
    writeFileSync(path.join(workspaceDir, 'notes.md'), '# Vertex Live Notes\nHello from workspace!', 'utf8')

    try {
      const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
      const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString()
      const serviceAccountJson = JSON.stringify({
        type: 'service_account',
        project_id: 'hbs-vertex-prod',
        client_email: 'live-bot@hbs-vertex-prod.iam.gserviceaccount.com',
        private_key: pem,
        token_uri: 'https://oauth2.googleapis.com/token',
      })

      const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
        const url = String(input)
        expect(url).toBe('https://oauth2.googleapis.com/token')
        return new Response(
          JSON.stringify({
            access_token: 'ya29.vertex-live-token',
            expires_in: 3600,
            token_type: 'Bearer',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      })

      const events: LiveVoiceEventDto[] = []
      const persistedTurns: Array<{
        sessionId: string
        userText: string
        assistantText: string
        modelId: string
        providerLabel: string
      }> = []

      const wsHarness = createAutoHandshakeWebSocketHarness()

      const config: AppConfig = {
        activeMode: 'api',
        providers: {
          'google-vertex': {
            apiKey: serviceAccountJson,
            baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1/projects/hbs-vertex-prod/locations/us-central1/endpoints/openapi',
          },
          google: {
            apiKey: 'AIza-fallback-ai-studio-key',
            baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          },
        },
        voiceSettings: {
          live: {
            execution: 'auto',
            googleModel: 'gemini-3.8-live',
          },
          textToSpeech: {
            googleVoice: 'Kore',
          },
        },
      }

      const manager = new LiveVoiceSessionManager()
      const started = await manager.startSession(
        {
          sessionId: 'sess-vertex-1',
          workspacePath: workspaceDir,
        },
        {
          configSnapshot: config,
          fetchImpl: fetchMock,
          connectWebSocket: wsHarness.connectWebSocket,
          readSessionMetadata: () => ({}),
          persistTurn: async (turn) => {
            persistedTurns.push(turn)
            return true
          },
          onEvent: (event) => events.push(event),
        },
      )

      expect(started.ok).toBe(true)
      expect(started.channelId).toBe('google-vertex')
      expect(started.provider).toBe('google')
      expect(started.model).toBe('gemini-4-live')
      expect(started.inputSampleRate).toBe(16_000)
      expect(started.outputSampleRate).toBe(24_000)

      expect(wsHarness.sockets).toHaveLength(1)
      const vertexSock = wsHarness.sockets[0]!
      expect(vertexSock.url).toBe(
        'wss://us-central1-aiplatform.googleapis.com/ws/google.cloud.aiplatform.v1beta1.LlmBidiService/BidiGenerateContent',
      )
      expect(vertexSock.headers.Authorization).toBe('Bearer ya29.vertex-live-token')

      const setupPayload = vertexSock.sent[0]?.setup as Record<string, unknown>
      expect(setupPayload.model).toBe(
        'projects/hbs-vertex-prod/locations/us-central1/publishers/google/models/gemini-4-live',
      )
      const genCfg = setupPayload.generationConfig as Record<string, unknown>
      expect(genCfg.thinkingConfig).toBeUndefined()
      const toolsArr = setupPayload.tools as Array<{ functionDeclarations: Array<Record<string, unknown>> }>
      expect(toolsArr[0]!.functionDeclarations.every((fn) => fn.behavior === 'NON_BLOCKING')).toBe(true)

      const callId = started.callId!
      expect(
        manager.sendAudioChunk({
          callId,
          pcmBase64: 'AAAA',
          sampleRate: 16_000,
        }),
      ).toBe(true)
      expect(vertexSock.sent[1]).toEqual({
        realtimeInput: {
          audio: {
            data: 'AAAA',
            mimeType: 'audio/pcm;rate=16000',
          },
        },
      })

      // Server streams audio + transcripts + tool call
      vertexSock.serverSendJson({
        toolCall: {
          functionCalls: [
            {
              id: 'fc-1',
              name: 'read_workspace_file',
              args: { path: 'notes.md' },
            },
          ],
        },
      })

      await vi.waitFor(() => {
        const toolResp = vertexSock.sent.find((msg) => 'toolResponse' in msg)
        expect(toolResp).toBeDefined()
      })
      const toolResponseMsg = vertexSock.sent.find((msg) => 'toolResponse' in msg) as {
        toolResponse: { functionResponses: Array<{ id: string; name: string; response: { result: Record<string, unknown> } }> }
      }
      expect(toolResponseMsg.toolResponse.functionResponses[0]?.response.result.content).toContain(
        'Hello from workspace!',
      )

      // Server barge-in signal
      vertexSock.serverSendJson({
        serverContent: {
          interrupted: true,
        },
      })
      expect(events.some((e) => e.type === 'interrupted')).toBe(true)

      // Spoken exchange completes and persists
      vertexSock.serverSendJson({
        serverContent: {
          inputTranscription: { text: '帮我看一下笔记写了什么' },
          outputTranscription: { text: '笔记里写着 Hello from workspace。' },
          modelTurn: {
            parts: [
              {
                inlineData: {
                  mimeType: 'audio/pcm;rate=24000',
                  data: 'BBBB',
                },
              },
            ],
          },
          turnComplete: true,
        },
      })

      await vi.waitFor(() => {
        expect(events.some((e) => e.type === 'turn_sealed' && e.turnIndex === 0)).toBe(true)
      })
      // Active call buffers spoken turns until the call ends so cards only appear after hangup
      expect(persistedTurns).toHaveLength(0)
      expect(events.some((e) => e.type === 'audio_out' && e.pcmBase64 === 'BBBB')).toBe(true)

      await manager.stopSession(callId)
      expect(vertexSock.closed).toBe(true)
      expect(persistedTurns).toHaveLength(1)
      expect(events.some((e) => e.type === 'turn_persisted')).toBe(true)
      expect(persistedTurns[0]).toEqual({
        sessionId: 'sess-vertex-1',
        userText: '帮我看一下笔记写了什么',
        assistantText: '笔记里写着 Hello from workspace。',
        modelId: 'gemini-4-live',
        providerLabel: 'Google Vertex AI Live',
        liveVoiceCallTurn: {
          schemaVersion: 1,
          callId,
          turnIndex: 0,
          callStartedAt: expect.any(Number),
          channelBadge: 'Google Vertex AI Live · gemini-4-live · Kore',
        },
      })
    } finally {
      await rm(workspaceDir, { recursive: true, force: true })
    }
  })

  it('resolves a renamed automatic voice at connection time while keeping a fixed call on its original ID', async () => {
    const { ProviderModelCatalogService, installProviderModelCatalogService } = await import('../providers/catalog/provider-model-catalog')
    const { buildProviderModelSources } = await import('../providers/catalog/provider-model-catalog-sources')
    const config = createOpenAiLiveConfig()
    const settings = config.providers.openai!
    settings.modelPolicy = { selection: { preset: 'current', pinned: ['gpt-realtime-2.1'] } }
    const catalog = new ProviderModelCatalogService({
      fetchModels: async () => ['gpt-realtime-2.1', 'gpt-transcribe', 'sonata', 'gpt-live-1.3'].map(id => ({
        provider: 'openai', id, displayName: id, supportsThinking: false,
        ...(id === 'sonata' && { productLine: 'gpt-realtime', modelVersion: '3', declaredOperations: { live: true } }),
      })),
    })
    const release = installProviderModelCatalogService(catalog)
    const manager = new LiveVoiceSessionManager()
    try {
      await catalog.read('openai', buildProviderModelSources('openai', settings), { force: true })
      for (const execution of ['openai', 'auto'] as const) {
        config.voiceSettings!.live!.execution = execution
        const ws = createAutoHandshakeWebSocketHarness()
        const started = await manager.startSession({ sessionId: 'new-release' }, {
          configSnapshot: config, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}), onEvent: () => {},
        })
        expect(started).toMatchObject({ ok: true, model: execution === 'auto' ? 'sonata' : 'gpt-realtime-2.1' })
        await manager.shutdownAll('test_cleanup')
      }
    } finally {
      await manager.shutdownAll('test_cleanup')
      release()
    }
  })

  it('checks the accompanying transcription before opening a realtime call and falls back to enabled OpenAI transcribe models', async () => {
    for (const policy of [
      { modelAllowlist: ['gpt-realtime-2.1'], modelAllowlistMode: 'explicit' as const },
      { modelPolicy: { manualOnly: ['gpt-transcribe'] } },
    ]) {
      const config = createOpenAiLiveConfig({ apiKey: 'fixture', openaiVoice: 'marin' })
      Object.assign(config.providers.openai!, policy)
      const ws = createAutoHandshakeWebSocketHarness()
      const result = await new LiveVoiceSessionManager().startSession({ sessionId: 'not-authorized' }, {
        configSnapshot: config, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}), onEvent: () => {},
      })
      expect(result).toMatchObject({ ok: false, reasonCode: 'live_transcription_unavailable' })
      expect(result.error).toContain('模型与渠道')
      expect(ws.sockets).toHaveLength(0)
    }

    const { ProviderModelCatalogService, installProviderModelCatalogService } = await import('../providers/catalog/provider-model-catalog')
    const { buildProviderModelSources } = await import('../providers/catalog/provider-model-catalog-sources')
    const dynamicConfig = createOpenAiLiveConfig({ apiKey: 'fixture', openaiVoice: 'marin' })
    dynamicConfig.providers.openai!.modelPolicy = { selection: { preset: 'current' } }
    const catalog = new ProviderModelCatalogService({
      fetchModels: async () => ['gpt-realtime-2.1', 'gpt-4o-transcribe'].map(id => ({
        provider: 'openai', id, displayName: id, supportsThinking: false,
      })),
    })
    const release = installProviderModelCatalogService(catalog)
    try {
      await catalog.read('openai', buildProviderModelSources('openai', dynamicConfig.providers.openai!), { force: true })
      const ws = createAutoHandshakeWebSocketHarness()
      const manager = new LiveVoiceSessionManager()
      const started = await manager.startSession({ sessionId: 'dynamic-fallback' }, {
        configSnapshot: dynamicConfig, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}), onEvent: () => {},
      })
      expect(started).toMatchObject({ ok: true, provider: 'openai', model: 'gpt-realtime-2.1' })
      const sessionUpdate = ws.sockets[0]?.sent.find(msg => msg.type === 'session.update') as {
        session?: { audio?: { input?: { transcription?: { model?: string } } } }
      } | undefined
      expect(sessionUpdate?.session?.audio?.input?.transcription?.model).toBe('gpt-4o-transcribe')
      await manager.shutdownAll('test_cleanup')

      // Explicit allowlist with gpt-realtime-2.1 + gpt-live-transcribe (whose catalog capabilities array is [])
      const explicitAllowlistConfig = createOpenAiLiveConfig({ apiKey: 'fixture', openaiVoice: 'marin' })
      explicitAllowlistConfig.voiceSettings = {
        ...explicitAllowlistConfig.voiceSettings,
        speechToText: { execution: 'deepseek', recognitionLanguage: 'zh-CN' },
      }
      Object.assign(explicitAllowlistConfig.providers.openai!, {
        modelAllowlistMode: 'explicit' as const,
        modelAllowlist: ['gpt-realtime-2.1', 'gpt-live-1.2', 'gpt-live-transcribe'],
      })
      const explicitCatalog = new ProviderModelCatalogService({
        fetchModels: async () => ['gpt-realtime-2.1', 'gpt-live-1.2', 'gpt-live-transcribe'].map(id => ({
          provider: 'openai', id, displayName: id, supportsThinking: false, capabilities: id === 'gpt-live-transcribe' ? [] : ['live' as const],
        })),
      })
      const releaseExplicit = installProviderModelCatalogService(explicitCatalog)
      try {
        await explicitCatalog.read('openai', buildProviderModelSources('openai', explicitAllowlistConfig.providers.openai!), { force: true })
        const wsExplicit = createAutoHandshakeWebSocketHarness()
        const startedExplicit = await manager.startSession({ sessionId: 'explicit-live-transcribe' }, {
          configSnapshot: explicitAllowlistConfig, connectWebSocket: wsExplicit.connectWebSocket, readSessionMetadata: () => ({}), onEvent: () => {},
        })
        expect(startedExplicit).toMatchObject({ ok: true, provider: 'openai', model: 'gpt-realtime-2.1' })
        const explicitUpdate = wsExplicit.sockets[0]?.sent.find(msg => msg.type === 'session.update') as {
          session?: { audio?: { input?: { transcription?: { model?: string; language?: string; languages?: string[] } } } }
        } | undefined
        expect(explicitUpdate?.session?.audio?.input?.transcription).toMatchObject({
          model: 'gpt-live-transcribe',
          languages: ['zh'],
        })
        expect(explicitUpdate?.session?.audio?.input?.transcription?.language).toBeUndefined()
        await manager.shutdownAll('test_cleanup')
      } finally {
        releaseExplicit()
      }

      // Dynamic selection where OpenAI /v1/models only supplies gpt-realtime-2.1 + gpt-live-transcribe
      const dynamicLiveTranscribeConfig = createOpenAiLiveConfig({ apiKey: 'fixture', openaiVoice: 'marin' })
      dynamicLiveTranscribeConfig.providers.openai!.modelPolicy = { selection: { preset: 'current' } }
      const dynamicLiveCatalog = new ProviderModelCatalogService({
        fetchModels: async () => ['gpt-realtime-2.1', 'gpt-live-transcribe'].map(id => ({
          provider: 'openai', id, displayName: id, supportsThinking: false, capabilities: id === 'gpt-live-transcribe' ? [] : ['live' as const],
        })),
      })
      const releaseDynamicLive = installProviderModelCatalogService(dynamicLiveCatalog)
      try {
        await dynamicLiveCatalog.read('openai', buildProviderModelSources('openai', dynamicLiveTranscribeConfig.providers.openai!), { force: true })
        const wsDynLive = createAutoHandshakeWebSocketHarness()
        const startedDynLive = await manager.startSession({ sessionId: 'dynamic-live-transcribe' }, {
          configSnapshot: dynamicLiveTranscribeConfig, connectWebSocket: wsDynLive.connectWebSocket, readSessionMetadata: () => ({}), onEvent: () => {},
        })
        expect(startedDynLive).toMatchObject({ ok: true, provider: 'openai', model: 'gpt-realtime-2.1' })
        const dynUpdate = wsDynLive.sockets[0]?.sent.find(msg => msg.type === 'session.update') as {
          session?: { audio?: { input?: { transcription?: { model?: string } } } }
        } | undefined
        expect(dynUpdate?.session?.audio?.input?.transcription?.model).toBe('gpt-live-transcribe')
        await manager.shutdownAll('test_cleanup')
      } finally {
        releaseDynamicLive()
      }
    } finally {
      release()
    }
  })
})
