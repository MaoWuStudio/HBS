// SPDX-License-Identifier: MPL-2.0
import {
  bothProviders, createAutoHandshakeWebSocketHarness, createGoogleLiveConfig,
  createMockWebSocketHarness, createOpenAiLiveConfig, installLiveVoiceCleanup,
} from './test-support/live-voice-harness'
import { describe, expect, it, vi } from 'vitest'
import type { LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import type { AppConfig } from '../config/config-store'
import { buildOrderedLiveChannels, LiveVoiceSessionManager } from './live-voice-session-service'
import { toModalitySettingsSnapshotDto } from '../config/modality-settings'
import { resolveLiveCallModes, resolveSingleLiveCallRoute } from '@shared/contracts/sessionVoiceRoutes'
import { resolveLiveTransportCapabilities } from '@shared/contracts/modalityRouting'
import { LivePerceptionCoordinator } from './live-perception-coordinator'
import * as journal from '../harness/runtime-events/diagnostic-journal'
import { diagnosticKey } from '../harness/runtime-events/diagnostic-events'

describe('Live voice provider routing, wire formats and credential isolation', () => {
  installLiveVoiceCleanup()

  it.runIf(process.platform === 'win32')('waits for speech before preparing a Seed window and binds its confirmed request exactly once', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createMockWebSocketHarness((socket, event) => {
      if (event.type === 'session.create') queueMicrotask(() => socket.serverSendJson({ type: 'session.created' }))
      if (event.type === 'session.close') queueMicrotask(() => socket.serverSendJson({ type: 'session.closed' }))
    })
    const prepare = vi.spyOn(live.windowPreparation, 'prepare')
    const desktopAction = vi.fn().mockResolvedValue({ ok: true, desktopHandoff: 'gesture' })
    const prepareTransport = vi.fn().mockResolvedValue(undefined)
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
    try {
      const { callId } = await manager.startSession({ sessionId: 'video', provider: 'doubao_voice', model: 'doubao-seed-realtime-1.0' }, {
        configSnapshot: { activeMode: 'api', providers: { doubao_voice: { apiKey: 'speech-key' } } },
        readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket, persistTurn: async () => true,
        sessionAgentBridge: { desktopAction, delegateTask, prepareTransport, cancelTask: vi.fn() },
      })
      expect(callId).toBeTruthy()
      const { encodeFixture } = await import('../providers/assets/test-support/image-fixtures.mts')
      const bytes = await encodeFixture({ pixels: Buffer.alloc(100 * 50 * 3), raw: { width: 100, height: 50, channels: 3 } })
      live.authorizeSource(callId!, { sourceKind: 'window', windowId: 'hwnd:0x32' })
      live.tap({ callId, frame: { sourceKind: 'window', width: 100, height: 50, capturedAt: 1,
        mimeType: 'image/png', data: bytes.toString('base64') } })
      expect(prepare).not.toHaveBeenCalled()
      expect(prepareTransport).not.toHaveBeenCalled()
      for (const micLevel of [0.12, 0.15]) live.levels({ callId, muted: false, speakerMuted: true, micLevel, outputLevel: 0, elapsedSeconds: 1 })
      expect(prepareTransport).toHaveBeenCalledOnce()
      const send = ws.sockets[0]!.serverSendJson
      const request = '点击预览按钮'
      send({ type: 'conversation.item.input_audio_transcription.started', item_id: 'u' })
      send({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'u', delta: request })
      expect(desktopAction).not.toHaveBeenCalled()
      send({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u', text: request })
      send({ type: 'response.created', response_id: 'a' })
      const tool = { type: 'response.function_call_arguments.done', response_id: 'a',
        items: [{ call_id: 'click', name: 'delegate_to_session_agent', arguments: JSON.stringify({ request }) }] }
      send(tool)
      send(tool)
      await vi.waitFor(() => expect(desktopAction).toHaveBeenCalledOnce())
      expect(desktopAction.mock.calls[0]![0].intent).toMatchObject({ kind: 'buttons', buttons: { names: ['预览'] } })
      expect(delegateTask).not.toHaveBeenCalled()
      expect(prepareTransport).toHaveBeenCalledOnce()
    } finally { await manager.shutdownAll() }
  })

  it('projects silent Live replies onto the island only when enabled', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const configSnapshot = createOpenAiLiveConfig()
    configSnapshot.voiceSettings!.live!.videoModel = 'gpt-live-1.2'
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ transport: { sdp: 'v=0\r\na' } }))
    const deps = { configSnapshot, fetchImpl, readSessionMetadata: () => ({}), persistTurn: async () => true,
      sessionAgentBridge: { delegateTask: vi.fn(), cancelTask: vi.fn(), desktopAction: vi.fn() } }
    const choice = { mode: 'video', model: 'gpt-live-1.2', channelId: 'openai' }
    const start = (callChoice: unknown) => manager.startSession({ sessionId: 'screen-reply', callChoice }, deps)
    try {
      for (const invalid of [{ ...choice, mode: 'other', screenReplies: true }, { ...choice, screenReplies: 'true' }]) {
        expect(await start(invalid)).toMatchObject({ ok: false, reasonCode: 'live_voice_choice_invalid' })
      }
      for (const invalid of [{ screenReplies: 'true' }, { screenReplies: true, mode: 'dictation' },
        { screenReplies: true, callChoice: choice }]) {
        expect(await manager.startSession({ sessionId: 'screen-reply', ...invalid }, deps))
          .toMatchObject({ ok: false, reasonCode: 'live_voice_choice_invalid' })
      }
      for (const screenReplies of [true, false]) {
        const result = await start(screenReplies ? { ...choice, screenReplies } : choice)
        expect(result.ok).toBe(true)
        const callId = result.callId!
        await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
        const instructions = String(fetchImpl.mock.calls.at(-1)?.[1]?.body)
        expect(instructions.includes('silent on-screen text')).toBe(screenReplies)
        expect(instructions.includes('Answer by voice')).toBe(!screenReplies)
        const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event })
        await send({ type: 'session.started' })
        await send({ type: 'session.output_transcript.delta', delta: '工具' })
        await send({ type: 'session.output_transcript.delta', delta: '栏上方' })
        expect(live.snapshot().call?.screenReply).toBe(screenReplies ? '工具栏上方' : undefined)
        expect(live.snapshot().call?.speakerMuted).toBe(screenReplies)
        await send({ type: 'session.output_transcript.done' })
        await send({ type: 'session.input_transcript.delta', delta: '下一步' })
        expect(live.snapshot().call?.screenReply).toBe(screenReplies ? '' : undefined)
        await manager.stopSession(callId)
        expect(live.snapshot().call).toBeNull()
      }
    } finally { await manager.shutdownAll() }
  })

  it.each([
    ['qwen', 'qwen3.8-omni-flash-realtime'],
    ['doubao_voice', 'doubao-seed-realtime-1.0'],
    ['doubao_voice', 'doubao-seeduplex-3.0'],
  ])('keeps the session route and renders silent direct replies for %s / %s', async (channelId, model) => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const events: LiveVoiceEventDto[] = []
    const ws = createMockWebSocketHarness((socket, payload) => {
      if (payload.type === 'session.create') queueMicrotask(() => socket.serverSendJson({ type: 'session.created' }))
      if (payload.type === 'session.update') queueMicrotask(() => socket.serverSendJson({ type: 'session.updated' }))
    })
    const configSnapshot = createOpenAiLiveConfig()
    configSnapshot.providers[channelId] = {
      apiKey: 'fixture', modelAllowlist: [model], modelAllowlistMode: 'explicit',
      ...(channelId === 'qwen' && { baseUrl: 'https://ws-123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1' }),
    }
    try {
      const open = manager.startSession({ sessionId: 'direct', screenReplies: true }, {
        configSnapshot, connectWebSocket: ws.connectWebSocket, onEvent: event => events.push(event),
        readSessionMetadata: () => ({ preferredApiProvider: 'openai', liveVoiceRoute: { channelId, model } }),
        persistTurn: async () => true,
      })
      await vi.waitFor(() => expect(ws.sockets).toHaveLength(1))
      const send = ws.sockets[0]!.serverSendJson
      const qwen = channelId === 'qwen'
      if (qwen) send({ type: 'session.created' })
      expect(await open).toMatchObject({ ok: true, channelId, model })
      send({ type: 'response.created', response_id: 'r', response: { id: 'r' } })
      send({ type: qwen ? 'response.audio.delta' : 'response.output_audio.delta', response_id: 'r', delta: 'AQADAA==' })
      send(qwen ? { type: 'response.audio_transcript.done', transcript: '完成了' }
        : { type: 'response.output_text.done', response_id: 'r', text: '完成了' })
      expect(events.some(e => e.type === 'audio_out')).toBe(false)
      expect(live.snapshot().call).toMatchObject({ screenReply: '完成了', speakerMuted: true, muted: false })
    } finally { await manager.shutdownAll() }
  })

  function pickerConfig(channelId: 'qwen' | 'doubao_voice', model?: string, host = 'dashscope.aliyuncs.com') {
    const config = createOpenAiLiveConfig()
    config.providers[channelId] = {
      apiKey: 'fixture',
      ...(channelId === 'qwen' && { baseUrl: 'https://' + host + '/compatible-mode/v1' }),
    }
    const live = config.voiceSettings!.live!
    live.videoModel = 'gpt-live-1.2'
    if (model) {
      live.execution = channelId
      if (channelId === 'qwen') live.qwenModel = model
      else live.doubaoVoiceModel = model
    }
    return config
  }

  it.each([
    ['qwen', 'qwen3.8-omni-flash-realtime', 'fixed'],
    ['qwen', 'qwen3.5-omni-flash-realtime', 'auto'],
    ['doubao_voice', 'doubao-seed-realtime-1.0', 'session'],
  ] as const)('dials both modes on %s / %s via %s despite an unrelated video preference', async (channelId, model, route) => {
    const target = { channelId, model }
    const configSnapshot = pickerConfig(channelId, route === 'session' ? undefined : model,
      route === 'fixed' ? 'ws-123.cn-beijing.maas.aliyuncs.com' : undefined)
    const live = configSnapshot.voiceSettings!.live!
    if (route === 'auto') live.execution = 'auto'
    const metadata = route === 'session' ? { liveVoiceRoute: target, preferredApiProvider: 'openai' }
      : { preferredApiProvider: route === 'auto' ? channelId : 'openai' }
    const voice = toModalitySettingsSnapshotDto(configSnapshot).voice!
    expect(resolveLiveCallModes(voice.liveCallModels, live.execution, metadata.preferredApiProvider, voice.live, metadata))
      .toMatchObject({ audio: target, video: target })

    const ws = createMockWebSocketHarness((socket, event) => {
      if (event.type === 'session.create') queueMicrotask(() => socket.serverSendJson({ type: 'session.created' }))
      if (event.type === 'session.update') queueMicrotask(() => socket.serverSendJson({ type: 'session.updated' }))
      if (event.type === 'session.close') queueMicrotask(() => socket.serverSendJson({ type: 'session.closed' }))
    }, socket => {
      if (channelId === 'qwen') socket.serverSendJson({ type: 'session.created' })
    })
    const manager = new LiveVoiceSessionManager()
    const diagnostics = vi.spyOn(journal, 'recordDiagnostic')
    try {
      for (const mode of ['audio', 'video'] as const) {
        const started = await manager.startSession({ sessionId: 'picker', callChoice: { ...target, mode, screenReplies: true } }, {
          configSnapshot, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => metadata,
        })
        expect(started).toMatchObject({ ok: true, ...target })
        const callId = started.callId!
        const socket = ws.sockets.at(-1)!
        manager.sendAudioChunk({ callId, pcmBase64: 'AQADAA==', sampleRate: 16000 })
        expect(socket.sent.some(event => event.type === 'input_image_buffer.append')).toBe(false)
        if (mode === 'video') {
          await manager.handleMedia({ callId, type: 'frame', data: '/9j/AAAA' })
          expect(socket.sent).toContainEqual(expect.objectContaining({ type: 'input_image_buffer.append', image: '/9j/AAAA' }))
        }
        await manager.stopSession(callId)
        const totals = diagnostics.mock.calls.map(([event]) => event).filter(event =>
          event.call === diagnosticKey(callId) && event.kind === 'voice_video' && event.videoStage === 'final')
        if (mode === 'audio') expect(totals).toHaveLength(0)
        else expect(totals).toMatchObject([{
          session: diagnosticKey('picker'), videoWire: 'jpeg', framesSent: 1, videoLimitFps: channelId === 'qwen' ? 1 : 2,
        }])
      }
      configSnapshot.providers[channelId]!.modelPolicy = { selection: { preset: 'current', excluded: [model] } }
      const stale = await manager.startSession({ sessionId: 'picker', callChoice: { ...target, mode: 'video' } }, {
        configSnapshot, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => metadata,
      })
      expect(stale).toMatchObject({ ok: false, reasonCode: 'live_voice_route_changed' })
      expect(ws.sockets).toHaveLength(2)
    } finally { diagnostics.mockRestore(); await manager.shutdownAll() }
  })

  it.each([
    ['qwen', 'qwen-audio-3.1-realtime-flash'],
    ['doubao_voice', 'doubao-seeduplex-3.0'],
    ['qwen', 'qwen3.8-omni-flash-realtime'],
  ] as const)('rejects video choices for an audio-only model or incompatible endpoint on %s / %s', async (channelId, model) => {
    const configSnapshot = pickerConfig(channelId, model)
    const voice = toModalitySettingsSnapshotDto(configSnapshot).voice!
    expect(resolveLiveCallModes(voice.liveCallModels, channelId, 'openai', voice.live, {})).toBeUndefined()
    const ws = createAutoHandshakeWebSocketHarness()
    const start = await new LiveVoiceSessionManager().startSession({
      sessionId: 'picker', callChoice: { mode: 'video', channelId, model },
    }, { configSnapshot, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({ preferredApiProvider: 'openai' }) })
    expect(start).toMatchObject({ ok: false, reasonCode: 'live_voice_route_changed' })
    expect(ws.sockets).toHaveLength(0)
  })

  it('never borrows a remembered cloud model for automatic audio-only calls or matching names on loopback', () => {
    const voice = toModalitySettingsSnapshotDto(pickerConfig('doubao_voice')).voice!
    expect(resolveLiveCallModes(voice.liveCallModels, 'auto', 'volcengine', voice.live, {})).toBeUndefined()
    const local = 'local-test'
    const models = [
      { channelId: 'openai', model: 'gpt-realtime-2.1', fixedVoice: true, automaticVoice: true, video: false },
      { channelId: local, model: 'audio', fixedVoice: true, automaticVoice: false, video: false },
      { channelId: local, model: 'gpt-live-1.2', fixedVoice: false, automaticVoice: false, video: true },
    ] as const
    expect(resolveLiveCallModes(models, 'auto', 'openai', voice.live, {})).toBeUndefined()
    expect(resolveLiveCallModes(models, local, 'openai', voice.live, {})).toBeUndefined()
  })

  it('shows Realtime voice-control transcripts without playing audio or requiring a shared screen', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const configSnapshot = createOpenAiLiveConfig()
    configSnapshot.voiceSettings!.live!.videoModel = 'gpt-live-1.2'
    const ws = createAutoHandshakeWebSocketHarness()
    const events: LiveVoiceEventDto[] = []
    try {
      const start = await manager.startSession({ sessionId: 'screen-audio',
        callChoice: { mode: 'audio', model: 'gpt-realtime-2.1', channelId: 'openai', screenReplies: true } }, {
        configSnapshot, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
        onEvent: event => events.push(event), persistTurn: async () => true,
      })
      expect(start).toMatchObject({ ok: true, model: 'gpt-realtime-2.1' })
      ws.sockets[0]!.serverSendJson({ type: 'response.output_audio.delta', delta: 'AAAA' })
      ws.sockets[0]!.serverSendJson({ type: 'response.output_audio_transcript.delta', delta: '完成了' })
      expect(live.snapshot().call).toMatchObject({ screenReply: '完成了', muted: false, speakerMuted: true })
      expect(events.some(event => event.type === 'audio_out')).toBe(false)
      const socket = ws.sockets[0]!
      await manager.handleMedia({ callId: start.callId, type: 'reply-mode', screenReplies: false })
      expect(live.snapshot().call?.screenReply).toBeUndefined()
      await manager.handleMedia({ callId: start.callId, type: 'reply-mode', screenReplies: true })
      expect(live.snapshot().call?.screenReply).toBe('')
      expect(socket.sent.some(item => item.type === 'response.create')).toBe(false)
    } finally { await manager.shutdownAll() }
  })

  it('acknowledges a silent hangup and closes without requesting another farewell', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    try {
      const started = await manager.startSession({ sessionId: 'silent', screenReplies: true }, {
        configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
        persistTurn: async () => true,
      })
      expect(started.ok).toBe(true)
      const socket = ws.sockets[0]!
      const before = socket.sent.length
      socket.serverSendJson({ type: 'response.function_call_arguments.done', name: 'end_voice_call', call_id: 'end', arguments: '{}' })
      expect(socket.sent.slice(before).map(item => item.type)).toEqual(['conversation.item.create', 'session.close'])
    } finally { await manager.shutdownAll() }
  })

  it('keeps Gemini assistant text and suppresses PCM without muting input', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const configSnapshot = createGoogleLiveConfig()
    configSnapshot.voiceSettings!.live!.channelId = 'google'
    configSnapshot.voiceSettings!.live!.videoModel = 'gemini-4-live'
    const ws = createAutoHandshakeWebSocketHarness()
    const seen: LiveVoiceEventDto[] = []
    try {
      const start = await manager.startSession({ sessionId: 'screen-gemini',
        callChoice: { mode: 'video', model: 'gemini-4-live', channelId: 'google', screenReplies: true } }, {
        configSnapshot, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
        onEvent: event => seen.push(event), persistTurn: async () => true,
      })
      expect(start.ok).toBe(true)
      ws.sockets[0]!.serverSendJson({ serverContent: { outputTranscription: { text: '左上角' },
        modelTurn: { parts: [{ inlineData: { data: 'AAAA', mimeType: 'audio/pcm' } }] } } })
      expect(seen.some(event => event.type === 'audio_out')).toBe(false)
      expect(live.snapshot().call).toMatchObject({ screenReply: '左上角', muted: false, speakerMuted: true })
    } finally { await manager.shutdownAll() }
  })

  it('binds each composer button to its routing slot and rejects a stale choice before connecting', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const configSnapshot = createOpenAiLiveConfig({ openaiModel: 'gpt-realtime-2.1-mini' })
    const live = configSnapshot.voiceSettings!.live!
    live.videoModel = 'gpt-live-1.2'
    const channel = configSnapshot.providers.openai!
    channel.modelAllowlistMode = 'explicit'
    channel.modelAllowlist = ['gpt-realtime-2.1', 'gpt-live-other', 'gpt-live-1.2', 'gpt-realtime-2.1-mini', 'gpt-transcribe']
    const preview = () => {
      const voice = toModalitySettingsSnapshotDto(configSnapshot).voice!
      return resolveLiveCallModes(voice.liveCallModels, voice.live!.execution, 'openai', voice.live, {})
    }
    const modes = preview()!
    expect(modes.audio.model).toBe('gpt-realtime-2.1-mini')
    expect(modes.video.model).toBe('gpt-live-1.2')
    const deps = { configSnapshot, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({ apiProvider: 'openai' }) }
    for (const mode of ['audio', 'video'] as const) {
      const { model, channelId } = modes[mode]
      const started = await manager.startSession({ sessionId: 'picker', callChoice: { mode, model, channelId } }, deps)
      expect(started).toMatchObject({ ok: true, channelId, model })
      await manager.stopSession(started.callId!)
    }
    expect(live).toMatchObject({ execution: 'openai', openaiModel: 'gpt-realtime-2.1-mini', videoModel: 'gpt-live-1.2' })
    const socketCount = ws.sockets.length
    live.videoModel = 'gpt-live-other'
    const stale = await manager.startSession({ sessionId: 'picker',
      callChoice: { mode: 'video', channelId: 'openai', model: modes.video.model } }, deps)
    expect(stale).toMatchObject({ ok: false, reasonCode: 'live_voice_route_changed' })
    expect(ws.sockets).toHaveLength(socketCount)
    expect(preview()?.video.model).toBe('gpt-live-other')
    live.videoModel = 'gpt-live-missing'
    expect(preview()).toBeUndefined()
    live.videoModel = 'gpt-live-1.2'
    live.openaiModel = 'gpt-realtime-missing'
    expect(preview()).toBeUndefined()
    live.execution = 'auto'
    expect(preview()?.audio.model).toBe('gpt-realtime-2.1')
    const pinned = await manager.startSession({ sessionId: 'picker',
      callChoice: { mode: 'audio', channelId: 'openai', model: modes.audio.model } }, {
      ...deps, readSessionMetadata: () => ({ liveVoiceRoute: { channelId: 'openai', model: modes.audio.model } }),
    })
    expect(pinned).toMatchObject({ ok: true, channelId: 'openai', model: modes.audio.model })
    await manager.stopSession(pinned.callId!)
  })

  it('resolves single-option live call routes and shared transport capabilities without provider drift', () => {
    const configSnapshot = createOpenAiLiveConfig({ openaiModel: 'gpt-realtime-2.1-mini' })
    configSnapshot.voiceSettings!.live!.videoModel = 'gpt-live-1.2'
    const voice = toModalitySettingsSnapshotDto(configSnapshot).voice!
    expect(resolveSingleLiveCallRoute(voice.liveCallModels, voice.live!.execution, 'openai', voice.live, {}))
      .toMatchObject({ channelId: 'openai', model: 'gpt-realtime-2.1-mini' })
    expect(resolveSingleLiveCallRoute(voice.liveCallModels, 'off', 'openai', voice.live, {
      liveVoiceRoute: { channelId: 'openai', model: 'gpt-live-1.2' },
    })).toEqual({ channelId: 'openai', model: 'gpt-live-1.2' })
    expect(resolveSingleLiveCallRoute(voice.liveCallModels, 'off', 'openai', voice.live, {})).toBeUndefined()

    expect(resolveLiveTransportCapabilities({ provider: 'google', model: 'gemini-live-duplex-1', duplexRtc: true })).toMatchObject({
      directRtc: true,
      usesRtcVideo: true,
      notifiesAudioOnlyOnVideoStop: true,
      supportsServerNoiseReduction: false,
      usesLocalRecordingSpans: true,
    })
    expect(resolveLiveTransportCapabilities({ provider: 'openai', model: 'gpt-live-1.2' })).toMatchObject({
      directRtc: true,
      usesRtcVideo: true,
      notifiesAudioOnlyOnVideoStop: false,
      supportsServerNoiseReduction: false,
    })
    expect(resolveLiveTransportCapabilities({ provider: 'openai', model: 'gpt-realtime-2.1' })).toMatchObject({
      directRtc: false,
      usesRtcVideo: true,
      supportsServerNoiseReduction: true,
    })
    expect(resolveLiveTransportCapabilities({ provider: 'meta_muse', model: 'meta-live-voice' })).toMatchObject({
      continuousPcmWhileMuted: true,
      clearsErrorOnListening: true,
      defaultVideoAvailable: false,
    })
  })

  it('keeps the two selected Gemini slots distinct and never borrows an unselected channel', async () => {
    const configSnapshot = createGoogleLiveConfig({ googleModel: 'gemini-3.8-live' })
    configSnapshot.providers.openai = createOpenAiLiveConfig().providers.openai!
    const live = configSnapshot.voiceSettings!.live!
    live.channelId = 'google'
    live.videoModel = 'gemini-4-live'
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const start = (mode: 'audio' | 'video', channelId: string, model: string) => manager.startSession({
      sessionId: 'gemini-picker', callChoice: { mode, channelId, model },
    }, {
      configSnapshot, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({ apiProvider: 'openai' }),
    })
    const voice = await start('audio', 'google', 'gemini-3.8-live')
    expect(voice).toMatchObject({ ok: true, channelId: 'google', model: 'gemini-3.8-live' })
    await manager.stopSession(voice.callId!)
    const video = await start('video', 'google', 'gemini-4-live')
    expect(video).toMatchObject({ ok: true, channelId: 'google', model: 'gemini-4-live' })
    await manager.stopSession(video.callId!)
    expect(await start('audio', 'openai', 'gpt-realtime-2.1')).toMatchObject({ ok: false, reasonCode: 'live_voice_route_changed' })
    expect(await start('video', 'google-vertex', 'gemini-4-live')).toMatchObject({ ok: false, reasonCode: 'live_voice_route_changed' })
    expect(ws.sockets).toHaveLength(2)
    live.execution = 'auto'
    delete live.channelId
    const selected = await start('video', 'google', 'gemini-4-live')
    expect(selected).toMatchObject({ ok: true, channelId: 'google', model: 'gemini-4-live' })
    await manager.stopSession(selected.callId!)
  })

  it('uses Gemini Live 1 for automatic Google calls and keeps dictation and manual model selection independent', async () => {
    const wsHarness = createAutoHandshakeWebSocketHarness()
    const staleAutoConfig = createGoogleLiveConfig({
      apiKey: 'AIza-auto-live-decouple',
      liveExecution: 'auto',
      googleModel: 'gemini-3.8-live',
      speechToText: {
        execution: 'auto',
        streaming: true,
        googleModel: 'gemini-3.5-transcribe',
      },
    })
    const manager = new LiveVoiceSessionManager()

    const autoLive = await manager.startSession(
      { sessionId: 'sess-auto-live' },
      {
        configSnapshot: staleAutoConfig,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        persistTurn: async () => true,
      },
    )
    expect(autoLive.ok).toBe(true)
    expect(autoLive.model).toBe('gemini-live-1')
    await manager.stopSession(autoLive.callId!)

    const autoDictation = await manager.startSession(
      { mode: 'dictation', sessionId: 'sess-auto-dictation' },
      {
        configSnapshot: staleAutoConfig,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        persistTurn: async () => true,
      },
    )
    expect(autoDictation.ok).toBe(true)
    expect(autoDictation.model).toBe('gemini-transcribe-live-1')
    await manager.stopSession(autoDictation.callId!)

    const pinnedConfig: AppConfig = {
      ...staleAutoConfig,
      voiceSettings: {
        ...staleAutoConfig.voiceSettings,
        live: {
          execution: 'google',
          googleModel: 'gemini-3.8-live',
        },
      },
    }
    const pinnedLive = await manager.startSession(
      { sessionId: 'sess-pinned-live' },
      {
        configSnapshot: pinnedConfig,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        persistTurn: async () => true,
      },
    )
    expect(pinnedLive.ok).toBe(true)
    expect(pinnedLive.model).toBe('gemini-3.8-live')
    await manager.stopSession(pinnedLive.callId!)
  })

  it('does not spend on another channel or a different Google call model when the automatic default is unavailable', async () => {
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    const config = createGoogleLiveConfig()
    config.providers.openai = createOpenAiLiveConfig().providers.openai!
    config.voiceSettings!.live = { execution: 'openai', channelId: 'openai', videoModel: 'gemini-4-live' }
    const google = config.providers.google!
    google.modelAllowlistMode = 'explicit'
    google.modelAllowlist = ['gemini-helium', 'gemini-4-live']
    const start = (liveVoiceRoute: unknown, mode: 'dictation' | 'conversation' = 'conversation') =>
      manager.startSession({ sessionId: 'new-google', mode }, {
        configSnapshot: config, connectWebSocket: ws.connectWebSocket, persistTurn: async () => true,
        readSessionMetadata: () => ({ preferredApiProvider: 'google', preferredModelId: 'api_google::gemini-helium',
          preferredBackendType: 'native_agent', liveVoiceExecution: 'openai', liveVoiceRoute, speechToTextRoute: 'auto' }),
      })
    expect(await start('auto')).toMatchObject({ ok: false })
    expect(await start('auto', 'dictation')).toMatchObject({ ok: false })
    expect(ws.sockets).toHaveLength(0)
    const pinned = await start({ channelId: 'google', model: 'gemini-4-live' })
    expect(pinned).toMatchObject({ ok: true, channelId: 'google', model: 'gemini-4-live' })
    await manager.stopSession(pinned.callId!)
    const other = await start({ channelId: 'openai', model: 'gpt-realtime-2.1' })
    expect(other).toMatchObject({ ok: true, channelId: 'openai', model: 'gpt-realtime-2.1' })
    await manager.stopSession(other.callId!)
    google.modelAllowlist.push('gemini-live-1')
    const automatic = await start('auto')
    expect(automatic).toMatchObject({ ok: true, channelId: 'google', model: 'gemini-live-1' })
    await manager.stopSession(automatic.callId!)
  })

  it.each([
    ['qwen', 'qwen3.8-omni-flash-realtime', 'ws-123.cn-beijing.maas.aliyuncs.com', 16000],
    ['qwen', 'qwen3.5-omni-flash-realtime', 'dashscope-intl.aliyuncs.com', 16000],
    ['qwen', 'qwen-audio-3.1-realtime-flash', 'dashscope.aliyuncs.com', 16000],
    ['qwen', 'qwen-audio-3.1-realtime-plus', 'dashscope.aliyuncs.com', 16000],
    ['xai', 'grok-voice-3.0', 'api.x.ai', 24000],
  ] as const)('binds %s / %s to its own socket, captions, session tools and recording', async (provider, model, host, rate) => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const events: LiveVoiceEventDto[] = []
    const qwen = provider === 'qwen'
    const video = model.includes('omni')
    const config: AppConfig = { activeMode: 'api', providers: { ...bothProviders.providers, [provider]: {
      apiKey: 'fixture', baseUrl: 'https://' + host + (qwen ? '/compatible-mode/v1' : '/v1'),
      modelAllowlistMode: 'explicit', modelAllowlist: [model],
    } } }
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started', requestId: 'q' })
    const persistTurn = vi.fn().mockResolvedValue(true)
    const open = manager.startSession({ sessionId: 'session', mode: 'conversation' }, {
      configSnapshot: config, connectWebSocket: ws.connectWebSocket, persistTurn, onEvent: e => events.push(e),
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn(), readStartupContext: () => 'prior task' },
      readSessionMetadata: () => ({ preferredApiProvider: provider, preferredBackendType: 'native_agent',
        liveVoiceRoute: model.endsWith('plus') ? { channelId: provider, model } : 'auto' }),
    })
    await vi.waitFor(() => expect(ws.sockets).toHaveLength(1))
    const socket = ws.sockets[0]!
    const send = socket.serverSendJson
    if (qwen) {
      expect(socket.sent).toEqual([])
      send({ type: 'session.created' })
    }
    const started = await open
    expect(started).toMatchObject({ ok: true, channelId: provider, provider, model, inputSampleRate: rate, outputSampleRate: 24000 })
    const callId = started.callId!
    try {
      const endpoint = qwen ? 'wss://' + host + '/api-ws/v1/realtime' : 'wss://api.grok.com/v1/realtime'
      expect(socket.url).toBe(endpoint + '?model=' + model)
      expect(socket.headers.Authorization).toBe('Bearer fixture')
      const fn = { name: 'delegate_to_session_agent' }
      expect(socket.sent[0]).toMatchObject({ type: 'session.update', session: {
        turn_detection: { type: 'server_vad' },
        tools: expect.arrayContaining([expect.objectContaining(qwen
          ? { type: 'function', function: expect.objectContaining(fn) } : { ...fn, type: 'function' })]),
      } })
      expect(JSON.stringify(socket.sent)).toContain('prior task')
      if (!qwen) expect(socket.sent[0]).toMatchObject({ session: {
        audio: { input: { transcription: { model: 'grok-transcribe' } } },
      } })
      expect(JSON.stringify(socket.sent[0])).not.toContain('gpt-transcribe')
      const frame = { type: 'frame', callId, data: '/9j/AAAA' }
      if (video) {
        expect(socket.sent[0]).toMatchObject({ session: { input_audio_transcription: { model: 'qwen3-asr-flash-realtime' } } })
        await manager.handleMedia(frame)
        await manager.handleMedia({ type: 'audio-only', callId })
        await manager.handleMedia({ ...frame, data: '/9j/BBBB' })
        expect(socket.sent.some(m => m.type === 'input_image_buffer.append')).toBe(false)
      } else {
        expect(JSON.stringify(socket.sent[0])).not.toContain('control_live_video')
        await expect(manager.handleMedia(frame)).rejects.toThrow('live_video_session_unavailable')
      }
      manager.sendAudioChunk({ callId, pcmBase64: Buffer.alloc(48).toString('base64'), sampleRate: 24000 })
      expect(socket.sent.find(m => m.type === 'input_audio_buffer.append')?.audio).toBe(Buffer.alloc(rate / 500).toString('base64'))
      if (video) {
        expect(socket.sent.filter(m => m.type === 'input_image_buffer.append')).toEqual([{ type: 'input_image_buffer.append', image: '/9j/BBBB' }])
        // The pre-mic image only consumes a slot when the first audio packet releases it.
        expect((await manager.handleMedia(frame)).frameRetryMs).toBeGreaterThan(0)
        expect(socket.sent.filter(m => m.type === 'input_image_buffer.append')).toHaveLength(1)
        await expect(manager.handleMedia({ ...frame, data: '/9j/' + 'A'.repeat(262144) })).rejects.toThrow('live_frame_invalid')
      }
      const item = { item_id: 'u' }
      send({ ...item, type: 'input_audio_buffer.speech_started', audio_start_ms: 0 })
      for (const value of ['条', '图']) {
        send(qwen ? { ...item, type: 'conversation.item.input_audio_transcription.delta', text: '画', stash: value }
          : { ...item, type: 'conversation.item.input_audio_transcription.updated', transcript: '画' + value })
      }
      expect(events.at(-1)).toMatchObject({ type: 'transcript', role: 'user', text: '画图', final: false })
      send({ ...item, type: 'input_audio_buffer.speech_stopped', audio_end_ms: 1 })
      send({ ...item, type: 'conversation.item.input_audio_transcription.completed', transcript: '画图' })
      send({ type: 'response.created', response: { id: 'r' } })
      const tool = { type: 'response.function_call_arguments.done', call_id: 'only-once', name: fn.name,
        response_id: 'r', arguments: '{"request":"画图"}' }
      send(tool)
      send(tool)
      await vi.waitFor(() => expect(socket.sent).toContainEqual(expect.objectContaining({
        type: 'conversation.item.create', item: expect.objectContaining({ type: 'function_call_output', call_id: 'only-once' }),
      })))
      expect(delegateTask).toHaveBeenCalledTimes(1)
      send({ type: qwen ? 'response.audio.delta' : 'response.output_audio.delta', delta: 'AQADAA==' })
      expect(events.at(-1)).toMatchObject({ type: 'audio_out', sampleRate: 24000 })
      send({ type: qwen ? 'response.audio_transcript.done' : 'response.output_audio_transcript.done', transcript: '来了' })
      send({ type: 'response.done', response: { id: 'r', status: 'completed' } })
    } finally { await manager.stopSession(callId) }
    expect(socket.closed).toBe(true)
    expect(persistTurn).toHaveBeenCalledWith(expect.objectContaining({ modelId: model, userText: '画图', assistantText: '来了' }))
  })

  it.each([
    ['doubao-seeduplex-3.0', '1.2.6.1', '/duplex/realtime/dialogue'],
    ['doubao-seed-realtime-1.0', '1.3.0.0', '/realtime'],
  ])('runs %s with an isolated voice key, batched tools, captions, interrupts and acknowledged shutdown', async (model, version, path) => {
    const video = version === '1.3.0.0'
    const ws = createMockWebSocketHarness((sock, payload) => {
      if (payload.type === 'session.create') queueMicrotask(() => sock.serverSendJson({ type: 'session.created' }))
    })
    const manager = new LiveVoiceSessionManager()
    const sessionId = 'doubao-call'
    const events: LiveVoiceEventDto[] = []
    const persistTurn = vi.fn().mockResolvedValue(true)
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started', requestId: 'job' })
    const started = await manager.startSession({ sessionId }, {
      configSnapshot: { activeMode: 'api', providers: { volcengine: { apiKey: 'ark-key' }, doubao_voice: { apiKey: 'speech-key' } } },
      connectWebSocket: ws.connectWebSocket, onEvent: event => events.push(event), persistTurn,
      readSessionMetadata: () => video ? { preferredApiProvider: 'openai', liveVoiceRoute: { channelId: 'doubao_voice', model } }
        : { preferredApiProvider: 'volcengine', liveVoiceRoute: 'auto' },
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn(), readStartupContext: () => 'prior context' },
    })
    expect(started).toMatchObject({ ok: true, provider: 'doubao_voice', model, inputSampleRate: 16000, outputSampleRate: 24000 })
    const callId = started.callId!
    const socket = ws.sockets[0]!
    const { sent, serverSendJson: send } = socket
    expect(socket.url).toBe('wss://openspeech.bytedance.com/api/v3' + path)
    expect(socket.headers).toEqual({ 'X-Api-Key': 'speech-key' })
    expect(sent[0]).toMatchObject({ type: 'session.create', session: {
      model: version, instructions: expect.stringContaining('prior context'),
      audio: { input: { format: { type: 'pcm', rate: 16000 } }, output: { format: { type: 'pcm_s16le', rate: 24000 } } },
    } })
    expect(JSON.stringify(sent[0]).includes('control_live_video')).toBe(video)
    const frame = { callId, type: 'frame', data: '/9j/AA==' }
    if (video) {
      expect(sent[0]).toMatchObject({ extension: { video: { frame_format: 'JPEG', frame_rate: 2 } } })
      expect(sent.some(m => m.type === 'input_image_buffer.append')).toBe(false)
      vi.useFakeTimers()
      try {
        await manager.handleMedia(frame)
        expect(sent.at(-1)).toMatchObject({ type: 'input_image_buffer.append', image: frame.data })
        await manager.handleMedia({ callId, type: 'audio-only' })
        await vi.advanceTimersByTimeAsync(499)
        expect(await manager.handleMedia({ ...frame, data: '/9j/BB==' })).toMatchObject({ model, frameRetryMs: 1 })
        await vi.advanceTimersByTimeAsync(1)
        expect(await manager.handleMedia({ ...frame, data: '/9j/CC==' })).not.toHaveProperty('frameRetryMs')
        expect(await manager.handleMedia(frame)).toMatchObject({ frameRetryMs: 500 })
        expect(sent.filter(m => m.type === 'input_image_buffer.append').map(m => m.image)).toEqual([frame.data, '/9j/CC=='])
      } finally { vi.useRealTimers() }
    } else await expect(manager.handleMedia(frame)).rejects.toThrow('live_video_session_unavailable')
    vi.useFakeTimers()
    try {
      const push = (size: number) => manager.sendAudioChunk({ callId, pcmBase64: Buffer.alloc(size).toString('base64'), sampleRate: 16000 })
      const audio = () => sent.filter(m => m.type === 'input_audio_buffer.append')
      push(300)
      push(1620)
      expect(audio()).toHaveLength(1)
      expect(audio()[0]?.audio).toEqual(Buffer.alloc(640).toString('base64'))
      await vi.advanceTimersByTimeAsync(20)
      expect(audio()).toHaveLength(2)
      manager.sendAudioStreamEnd(callId)
      expect(sent.at(-1)?.type).toBe('input_audio_mute.commit')
      await vi.advanceTimersByTimeAsync(100)
      expect(audio()).toHaveLength(2)
      push(640)
      expect(sent.at(-2)?.type).toBe('input_audio_unmute.commit')
    } finally { vi.useRealTimers() }
    const input = (phase: string, text?: string) => send({ type: 'conversation.item.input_audio_transcription.' + phase, item_id: 'u', text })
    input('started')
    input('completed', '看一下页面')
    if (video) send({ type: 'response.created', response_id: 'r' })
    const fc = { type: 'response.function_call_arguments.done', response_id: 'r', items: [
      { call_id: '1', name: 'delegate_to_session_agent', arguments: '{"request":"看一下页面"}' },
      { call_id: '2', name: 'unknown', arguments: '{}' },
    ] }
    send(fc)
    send(fc)
    await vi.waitFor(() => expect(sent.find(e => e.type === 'conversation.item.create')).toMatchObject({
      items: [{ call_id: '1', role: 'tool' }, { call_id: '2', role: 'tool' }],
    }))
    expect(delegateTask).toHaveBeenCalledTimes(1)
    expect(sent.filter(e => e.type === 'conversation.item.create')).toHaveLength(1)
    expect(sent.some(e => e.type === 'response.create')).toBe(false)
    send({ type: 'response.output_text.done', response_id: 'r', text: '我来看看' })
    send({ type: 'response.output_audio.delta', response_id: 'r', delta: 'AA==' })
    expect(events.at(-1)).toMatchObject({ type: 'audio_out', sampleRate: 24000 })
    if (video) {
      send({ type: 'conversation.item.input_audio_transcription.started', item_id: 'u2' })
      send({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'u2', delta: '未确认的字幕' })
      send({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'u2' })
      expect(events.some(e => e.type === 'interrupted')).toBe(false)
      send({ type: 'response.canceled', response_id: 'r' })
      expect(events.some(e => e.type === 'interrupted')).toBe(true)
      send({ type: 'response.output_audio.delta', response_id: 'r', delta: 'AA==' })
      expect(events.filter(e => e.type === 'audio_out')).toHaveLength(1)
    }
    send({ type: 'response.done', response_id: 'r', usage: { input_tokens: 123, output_tokens: 45 } })
    const stopped = manager.stopSession(callId)
    expect(sent.at(-1)?.type).toBe('session.close')
    expect(socket.closed).toBe(false)
    send({ type: 'session.closed' })
    expect(await stopped).toBe(true)
    expect(socket.closed).toBe(true)
    expect(persistTurn).toHaveBeenCalledTimes(1)
    expect(persistTurn).toHaveBeenCalledWith(expect.objectContaining({
      modelId: model, userText: '看一下页面', assistantText: '我来看看', liveVoiceCallTurn: expect.objectContaining({
        delegated: true, usage: expect.objectContaining({ inputTokens: 123, outputTokens: 45 }),
      }),
    }))
  })

  it.runIf(process.platform === 'win32')('binds early Seed marks to the matching final microphone caption only', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createMockWebSocketHarness((socket, event) => {
      if (event.type === 'session.create') queueMicrotask(() => socket.serverSendJson({ type: 'session.created' }))
      if (event.type === 'session.close') queueMicrotask(() => socket.serverSendJson({ type: 'session.closed' }))
    })
    const desktopAction = vi.fn().mockResolvedValue({ ok: true, silent: true })
    try {
      const result = await manager.startSession({ sessionId: 'guide', provider: 'doubao_voice', model: 'doubao-seed-realtime-1.0' }, {
        configSnapshot: { activeMode: 'api', providers: { doubao_voice: { apiKey: 'speech-key' } } },
        readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket, persistTurn: async () => true,
        sessionAgentBridge: { desktopAction, delegateTask: vi.fn(), cancelTask: vi.fn() },
      })
      expect(result.ok).toBe(true)
      const { sent, serverSendJson: send } = ws.sockets[0]!
      const caption = (item_id: string, phase: string) => send({
        type: 'conversation.item.input_audio_transcription.' + phase, item_id, text: '请在屏幕上写' + item_id,
      })
      const place = (id: string) => {
        caption(id, 'started')
        send({ type: 'response.created', response_id: id })
        const request = { type: 'response.function_call_arguments.done', response_id: id,
          items: [{ call_id: id, name: 'annotate_screen', arguments: JSON.stringify({ text: id }) }] }
        send(request)
        send(request)
      }
      place('cancelled')
      send({ type: 'response.canceled', response_id: 'cancelled' })
      caption('cancelled', 'completed')
      place('failed')
      caption('failed', 'failed')
      place('previous')
      place('current')
      caption('previous', 'completed')
      await vi.waitFor(() => expect(sent.filter(e => e.type === 'conversation.item.create')).toHaveLength(2))
      expect(desktopAction).not.toHaveBeenCalled()
      caption('current', 'completed')
      await vi.waitFor(() => expect(desktopAction).toHaveBeenCalledTimes(1))
      expect(desktopAction).toHaveBeenCalledWith(expect.objectContaining({ intent: expect.objectContaining({
        mark: expect.objectContaining({ label: 'current' }),
      }) }))
      place('closing')
    } finally {
      await manager.shutdownAll()
    }
    expect(desktopAction).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['doubao-seeduplex-3.0', '403 Forbidden: requested resource not granted', 'Seeduplex'],
    ['doubao-seed-realtime-1.0', 'WebSocket transport error', 'Seed Realtime 1.0'],
  ])('names the project service to check for a rejected %s handshake', async (model, message, label) => {
    const manager = new LiveVoiceSessionManager()
    const result = await manager.startSession({ provider: 'doubao_voice', model }, {
      configSnapshot: { activeMode: 'api', providers: { doubao_voice: { apiKey: 'speech-key' } } },
      connectWebSocket: (_url, _headers, observer) => {
        queueMicrotask(() => observer.error(new Error(message + ' private-provider-detail')))
        return { close: vi.fn(), send: vi.fn() }
      },
    })
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(label) })
    expect(result.error).toContain('开通管理')
    expect(result.error).not.toContain('private-provider-detail')
    if (!message.includes('403')) expect(result.error).not.toContain('拒绝访问')
  })

  it('does not use Ark credentials for speech or a Doubao Voice key on custom endpoints', async () => {
    const providers: AppConfig['providers'][] = [{}, { doubao_voice: { baseUrl: 'https://example.org', apiKey: 'speech-key' } }]
    for (const extra of providers) {
      const ws = createMockWebSocketHarness()
      const manager = new LiveVoiceSessionManager()
      const result = await manager.startSession({ sessionId: 'no-voice' }, {
        connectWebSocket: ws.connectWebSocket, configSnapshot: { activeMode: 'api', providers: {
          ...bothProviders.providers, volcengine: { apiKey: 'ark-key' }, ...extra,
        } }, readSessionMetadata: () => ({ preferredApiProvider: 'volcengine' }),
      })
      expect(result).toMatchObject({ ok: false, reasonCode: 'live_voice_no_channel_configured' })
      expect(ws.sockets).toHaveLength(0)
    }
  })

  it('keeps Audio 4 microphone frames flowing in standby and correlates each client operation with its own ID', async () => {
    const manager = new LiveVoiceSessionManager()
    const events: LiveVoiceEventDto[] = []
    const delegateTask = vi.fn().mockResolvedValueOnce({ ok: true, delivery: 'started', requestId: 'host-1' })
      .mockResolvedValueOnce({ ok: true, delivery: 'steered', requestId: 'host-2' })
    const cancelTask = vi.fn().mockResolvedValue({ ok: true, stopped: true })
    const persistTurn = vi.fn().mockResolvedValue(true)
    const ws = createMockWebSocketHarness((socket, event) => {
      if (event.type === 'session.update') socket.serverSendJson({ type: 'session.updated' })
      if (event.type === 'session.close') socket.serverSendJson({ type: 'session.closed', usage: { seconds: 18, paused_seconds: 6, active_seconds: 12 } })
    }, socket => socket.serverSendJson({ type: 'session.created' }))
    try {
      const started = await manager.startSession({ sessionId: 'chat', provider: 'qwen', model: 'qwen-audio-4-live' }, {
        configSnapshot: { activeMode: 'api', providers: { qwen: {
          apiKey: 'workspace-key', baseUrl: 'https://test.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
        } } },
        connectWebSocket: ws.connectWebSocket, persistTurn, onEvent: e => events.push(e),
        sessionAgentBridge: { delegateTask, cancelTask, readStartupContext: () => 'earlier conversation' },
        readSessionMetadata: () => ({}),
      })
      expect(started.ok).toBe(true)
      const callId = started.callId!
      const { serverSendJson: send, sent, url, headers } = ws.sockets[0]!
      expect(url).toBe('wss://test.cn-beijing.maas.aliyuncs.com/api-ws/v1/live?model=qwen-audio-4-live')
      expect(headers.Authorization).toBe('Bearer workspace-key')
      expect(sent).toHaveLength(1)
      expect(sent[0]).toMatchObject({ type: 'session.update', event_id: expect.any(String), session: {
        delegation: { type: 'client' }, idle_timeout_s: 10, wake_policy: { type: 'speech' },
        input: [{ role: 'user', type: 'message', content: [{ type: 'input_text', text: 'earlier conversation' }] }],
      } })
      await manager.handleMedia({ type: 'reply-mode', callId, screenReplies: true })
      expect(sent[1]?.session).toMatchObject({ modalities: ['text'] })
      for (const field of ['input', 'idle_timeout_s', 'wake_policy']) expect(sent[1]?.session).not.toHaveProperty(field)
      await manager.handleMedia({ type: 'reply-mode', callId, screenReplies: false })
      send({ type: 'session.paused' })
      expect(events.at(-1)).toMatchObject({ type: 'status', status: 'standby' })
      manager.sendAudioChunk({ callId, pcmBase64: 'AQADAA==', sampleRate: 16000 })
      expect(sent.at(-1)).toMatchObject({ type: 'session.input_audio.append', audio: 'AQADAA==' })
      send({ type: 'session.resumed' })
      expect(events.at(-1)).toMatchObject({ type: 'status', status: 'listening' })
      send({ type: 'session.output_transcript.delta', delta: '正在查询', start_ms: 300 })
      send({ type: 'session.input_transcript.delta', delta: '查询库存', start_ms: 100 })
      const created = { type: 'session.delegation.created', delegation_id: 'first', offset_ms: 240, summary: '查询库存' }
      send(created)
      send(created)
      send({ type: 'session.delegation.update', delegation_id: 'update', target_delegation_id: 'first', summary: '只查黑色' })
      await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledTimes(2))
      expect(delegateTask.mock.calls[1]![0]).toMatchObject({ delivery: 'steer', request: '只查黑色' })
      manager.pushSessionUpdate('chat', { callId, requestId: 'host-2', kind: 'progress', status: 'working',
        summary: '已查两家', triggerVoiceResponse: false })
      expect(sent.at(-1)).toMatchObject({ type: 'session.thinking.append', delegation_id: 'update', content: '已查两家' })
      send({ type: 'session.delegation.get', delegation_id: 'check', target_delegation_ids: ['update'] })
      await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ type: 'session.commentary.append',
        delegation_id: 'check', content: expect.stringContaining('已查两家') }))
      send({ type: 'session.delegation.cancel', delegation_id: 'bad', target_delegation_id: 'host-1' })
      await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ delegation_id: 'bad', error: { outcome: 'rejected' } }))
      expect(cancelTask).not.toHaveBeenCalled()
      const cancel = { type: 'session.delegation.cancel', delegation_id: 'stop', target_delegation_ids: ['update', 'absent'] }
      send(cancel)
      send(cancel)
      await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ delegation_id: 'stop', error: { outcome: 'rejected' } }))
      expect(cancelTask).toHaveBeenCalledOnce()
      expect(cancelTask).toHaveBeenCalledWith(expect.objectContaining({ scope: 'followup', followupRequestId: 'host-2' }))
      send({ type: 'session.delegation.cancel', delegation_id: 'stop-first', target_delegation_id: 'first' })
      await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ delegation_id: 'stop-first' }))
      expect(sent.at(-1)).not.toHaveProperty('error')
      expect(cancelTask).toHaveBeenLastCalledWith(expect.objectContaining({ followupRequestId: 'host-1' }))
      await manager.stopSession(callId)
      expect(persistTurn).toHaveBeenCalledWith(expect.objectContaining({ userText: '查询库存', assistantText: '正在查询' }))
    } finally { await manager.shutdownAll() }
  })

  it('keeps Audio 4 in conversation-only mode without an agent and ignores unsolicited delegation', async () => {
    const manager = new LiveVoiceSessionManager()
    const executeTool = vi.fn()
    const ws = createMockWebSocketHarness((socket, packet) => {
      if (packet.type === 'session.update') socket.serverSendJson({ type: 'session.updated' })
      if (packet.type === 'session.close') socket.serverSendJson({ type: 'session.closed' })
    }, socket => socket.serverSendJson({ type: 'session.created' }))
    try {
      const started = await manager.startSession({ provider: 'qwen', model: 'qwen-audio-4-live' }, {
        configSnapshot: { activeMode: 'api', providers: { qwen: {
          apiKey: 'fixture', baseUrl: 'https://ws-123.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
        } } }, connectWebSocket: ws.connectWebSocket, executeTool, onEvent: () => {},
      })
      expect(started.ok).toBe(true)
      const peer = ws.sockets[0]!
      expect(peer.sent[0]?.session).toMatchObject({ delegation: { type: 'none' } })
      peer.serverSendJson({ type: 'session.delegation.created', delegation_id: 'remote', summary: 'unbound task' })
      expect(executeTool).not.toHaveBeenCalled()
      expect(peer.sent).toHaveLength(1)
    } finally { await manager.shutdownAll() }
  })

  it('never sends a voice key to a relay or substitutes another model on an incompatible route', async () => {
    for (const [provider, model, baseUrl] of [
      ['xai', 'grok-voice-3.0', 'https://api.x.ai.example/v1'],
      ['qwen', 'qwen3.8-omni-flash-realtime', 'https://dashscope.aliyuncs.com/compatible-mode/v1'],
      ['qwen', 'qwen-audio-4-live', 'https://dashscope.aliyuncs.com/compatible-mode/v1'],
      ['qwen', 'qwen-audio-4-live', 'https://ws.cn-beijing.maas.aliyuncs.com.example/compatible-mode/v1'],
      ['qwen', 'grok-voice-3.0', 'https://dashscope.aliyuncs.com/compatible-mode/v1'],
      ['qwen', 'qwen-audio-3.1-realtime-flash', 'https://example.com/compatible-mode/v1'],
    ] as const) {
      const ws = createAutoHandshakeWebSocketHarness()
      const result = await new LiveVoiceSessionManager().startSession({ provider, model }, {
        connectWebSocket: ws.connectWebSocket, configSnapshot: { activeMode: 'api', providers: {
          ...bothProviders.providers, [provider]: { apiKey: 'fixture', baseUrl },
        } },
      })
      expect(result.ok).toBe(false)
      expect(ws.sockets).toEqual([])
    }
  })

  it('keeps automatic live voice within the active channel and honors manual selection', async () => {
    expect(buildOrderedLiveChannels({ execution: 'google', preferredChannelId: 'google' })).toEqual(['google'])
    expect(buildOrderedLiveChannels({ execution: 'google', preferredChannelId: 'google-vertex' })).toEqual(['google-vertex'])
    expect(buildOrderedLiveChannels({ execution: 'google', preferredChannelId: 'meta_muse' })).toEqual(['google-vertex', 'google'])
    expect(buildOrderedLiveChannels({ execution: 'openai', preferredChannelId: 'meta_muse' })).toEqual(['openai'])
    for (const activeApiProvider of ['deepseek', 'anthropic', 'openai-codex']) {
      expect(buildOrderedLiveChannels({ execution: 'auto', activeApiProvider })).toEqual([])
    }
    for (const activeApiProvider of ['google', 'google-vertex', 'openai']) {
      expect(buildOrderedLiveChannels({ execution: 'auto', activeApiProvider })).toEqual([activeApiProvider])
    }

    const wsHarness = createAutoHandshakeWebSocketHarness()
    const config = createOpenAiLiveConfig({ apiKey: 'sk-openai-allowlist', openaiVoice: 'marin' })
    config.voiceSettings = { ...config.voiceSettings, live: { execution: 'auto' } }
    Object.assign(config.providers.openai!, {
      modelAllowlistMode: 'explicit' as const,
      modelAllowlist: ['gpt-7-astra', 'gpt-live-1.2', 'gpt-live-transcribe'],
    })

    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession(
      { sessionId: 'sess-allowlist-live' },
      {
        configSnapshot: config,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({ apiProvider: 'openai' }),
        persistTurn: async () => true,
      },
    )
    expect(started.ok).toBe(true)
    expect(started.channelId).toBe('openai')
    expect(started.model).toBe('gpt-live-1.2')
    await manager.stopSession(started.callId!)
  })

  it('uses the active selection before saved metadata and keeps manual-only video off automatic screen sharing', async () => {
    const configSnapshot = createOpenAiLiveConfig()
    configSnapshot.voiceSettings!.live = { execution: 'auto' }
    const settings = configSnapshot.providers.openai!
    settings.modelAllowlistMode = 'explicit'
    settings.modelAllowlist = ['gpt-realtime-2.1', 'gpt-live-transcribe', 'gpt-live-1.2']
    settings.modelPolicy = { manualOnly: ['gpt-live-1.2'] }
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    const fetchImpl = vi.fn(async () => Response.json({ transport: { sdp: 'v=0\r\nanswer' } }))
    const deps = { configSnapshot, connectWebSocket: ws.connectWebSocket, fetchImpl,
      readSessionMetadata: () => ({ preferredApiProvider: 'openai' }) }
    try {
      const unavailable = await manager.startSession({ sessionId: 'switch', sessionAgentRoute: { apiProvider: 'deepseek' } }, deps)
      expect(unavailable.ok).toBe(false)
      expect(ws.sockets).toHaveLength(0)
      const { callId } = await manager.startSession({ sessionId: 'switch', voice: 'hbs-voice/google/Leda' }, deps)
      const offer = { callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' }
      await expect(manager.handleMedia(offer)).rejects.toThrow('live_video_model_unavailable')
      expect(fetchImpl).not.toHaveBeenCalled()
      expect(ws.sockets[0]?.closed).toBe(false)
      configSnapshot.voiceSettings!.live!.videoModel = 'gpt-live-1.2'
      expect(await manager.handleMedia(offer)).toMatchObject({ model: 'gpt-live-1.2' })
      await manager.handleMedia({ callId, type: 'audio-only' })
      delete configSnapshot.providers.openai
      await expect(manager.handleMedia(offer)).rejects.toThrow('live_video_credentials_unavailable')
      expect(fetchImpl).toHaveBeenCalledOnce()
    } finally { await manager.shutdownAll() }
  })
})
