// SPDX-License-Identifier: MPL-2.0
import {
  ARTIFACT_ROOT,
  createAutoHandshakeWebSocketHarness,
  createGoogleLiveConfig,
  createOpenAiLiveConfig,
  enableMockVoiceSearch,
  installLiveVoiceCleanup,
} from './test-support/live-voice-harness'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import {
  LiveVoiceSessionManager,
  type LiveVoiceSessionUpdate,
  type LiveVoiceToolExecutor,
} from './live-voice-session-service'

describe('LiveVoiceSessionManager dual-layer delegation, queueing, and tool lifecycle', () => {
  installLiveVoiceCleanup()

  it.each(['disabled', 'unbound', 'remote', 'secretary', 'child', 'plugin-off', 'ready'] as const)(
    'only offers available live tools when opening a socket and switching to RTC (%s)', async mode => {
      const manager = new LiveVoiceSessionManager()
      const ws = createAutoHandshakeWebSocketHarness()
      const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
      const delegateTask = vi.fn(), desktopAction = vi.fn()
      const canAnnotateScreen = vi.fn(() => mode !== 'plugin-off')
      const sessionId = 'declared-' + mode
      const delegated = mode !== 'disabled' && mode !== 'unbound'
      let offer = ''
      try {
        const { callId } = await manager.startSession({ sessionId, screenReplies: true }, {
          configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-realtime-2.1-mini' }),
          connectWebSocket: ws.connectWebSocket, disableTools: mode === 'disabled',
          readSessionMetadata: () => mode === 'remote' ? { preferredExecEnvironment: 'remote' } : {},
          owner: { sessionId, rootSessionId: mode === 'child' ? 'other' : sessionId,
            actorKind: mode === 'secretary' ? 'secretary' : 'chat', actorLabel: 'test' },
          sessionAgentBridge: mode === 'unbound' ? undefined : {
            delegateTask, cancelTask: vi.fn(), recallHistory: vi.fn(() => []), desktopAction, canAnnotateScreen,
          },
          fetchImpl: async (_url, init) => {
            offer = JSON.parse(String(init?.body)).session.instructions
            return Response.json({ transport: { sdp: 'v=0\r\na' } })
          },
        })
        expect(callId).toBeTruthy()
        const setup = ws.sockets[0]!.sent[0]!.session as { tools?: { name: string }[]; instructions: string }
        const names = new Set(setup.tools?.map(tool => tool.name))
        await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
        expect(offer).toBeTruthy()
        for (const [name, enabled] of [
          ['delegate_to_session_agent', delegated], ['cancel_session_task', delegated], ['recall_session_history', delegated],
          ['annotate_screen', mode === 'ready'], ['end_voice_call', mode !== 'disabled'], ['control_live_video', mode !== 'disabled'],
        ] as const) {
          expect(names.has(name), name).toBe(enabled)
          expect(setup.instructions.includes(name), name).toBe(enabled)
          expect(offer.includes(name), name).toBe(enabled)
        }
        expect(names.has('report_watch_event')).toBe(delegated)
        expect(offer.includes('report_watch_event')).toBe(delegated)
        expect(offer).not.toContain('remain_silent')
        expect(setup.instructions.includes('remain_silent')).toBe(mode !== 'disabled')
        if (mode === 'disabled') expect(names.size).toBe(0)
        if (mode !== 'plugin-off' && mode !== 'ready') expect(canAnnotateScreen).not.toHaveBeenCalled()
        expect(delegateTask).not.toHaveBeenCalled()
        expect(desktopAction).not.toHaveBeenCalled()
      } finally {
        platform.mockRestore()
        await manager.shutdownAll()
      }
    },
  )

  it('lets server VAD commit, survives an empty commit and a rejected video offer, and logs only safe categories', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const events: LiveVoiceEventDto[] = []
    const { callId } = await manager.startSession({ sessionId: 'audio-recovery' }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-realtime-2.1-mini' }),
      connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      fetchImpl: async () => Response.json({ error: {
        code: 'invalid_value', param: 'session.input[0].private-text', message: 'private-message',
      } }, { status: 400 }),
      onEvent: event => events.push(event),
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      const socket = ws.sockets[0]!
      expect(manager.sendAudioStreamEnd(callId!)).toBe(true)
      expect(socket.sent.some(p => p.type === 'input_audio_buffer.commit')).toBe(false)
      socket.serverSendJson({ type: 'error', error: { code: 'input_audio_buffer_commit_empty', message: 'private-message' } })
      socket.serverSendJson({ type: 'error', error: { message: 'Error committing input audio buffer: buffer too small. Expected at least 100ms of audio.' } })
      expect(events.some(e => e.type === 'status' && e.status === 'error')).toBe(false)
      await expect(manager.handleMedia({ type: 'offer', callId, sdp: 'v=0\r\nm=audio private-sdp' }))
        .rejects.toThrow('live_offer_rejected_400')
      expect(warn).toHaveBeenCalledWith('[LiveVoice] Provider error', expect.objectContaining({
        stage: 'offer', status: 400, code: 'invalid_value', field: 'input',
      }))
      await manager.handleMedia({ callId, type: 'audio-device', event: 'input_reopened', label: 'private-label' })
      await expect(manager.handleMedia({ callId, type: 'audio-device', event: 'private-label' })).rejects.toThrow('live_media_invalid')
      expect(info).toHaveBeenCalledWith('[LiveVoice] Audio device', expect.objectContaining({ event: 'input_reopened' }))
      expect(socket.closed).toBe(false)
      manager.sendAudioChunk({ callId, pcmBase64: 'AAE=', sampleRate: 24000 })
      expect(socket.sent.at(-1)).toMatchObject({ type: 'input_audio_buffer.append' })
      socket.serverSendJson({ type: 'error', error: { code: 'private-code', message: 'unrelated provider error' } })
      expect(events.at(-1)).toMatchObject({ type: 'status', status: 'error' })
      expect(JSON.stringify([warn.mock.calls, info.mock.calls])).not.toContain('private-')
    } finally {
      warn.mockRestore()
      info.mockRestore()
      await manager.shutdownAll()
    }
  })

  it.each([false, true])('lets Muse Responses own the spoken result with web search = %s', async webSearch => {
    const manager = new LiveVoiceSessionManager()
    const sent: string[] = []
    const events: LiveVoiceEventDto[] = []
    const delegateTask = vi.fn()
    const model = 'muse-ember-1.1'
    let wire!: import('./runtime-voice-service').VoiceWebSocketObserver
    const receive = (type: string, message: Record<string, unknown>) => wire.message(JSON.stringify({ type, message: { type, ...message } }))
    const started = await manager.startSession({ sessionId: 'server-side' }, {
      configSnapshot: { activeMode: 'api', providers: { meta_muse: { apiKey: 'fixture' } },
        voiceSettings: { live: { execution: 'meta_muse', metaResponsesModel: model, metaResponsesWebSearch: webSearch } } },
      readSessionMetadata: () => ({}), persistTurn: async () => true,
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn(), getInitialTaskStatus: () => 'waiting_approval' },
      onEvent: e => events.push(e),
      connectWebSocket: (_url, _headers, listener) => {
        wire = listener
        queueMicrotask(() => { wire.opened(); receive('session.created', {}) })
        return { send: data => sent.push(data), close: vi.fn() }
      },
    })
    expect(started.ok).toBe(true)
    const handshake = () => JSON.parse(sent.at(-1)!).session.delegation
    const expected = { type: 'RESPONSES', responses: { model, ...(webSearch && { tools: [{ type: 'web_search' }] }) } }
    expect(handshake()).toEqual(expected)
    receive('conversation.item.input_audio_transcription.completed', { transcript: '查资料' })
    receive('conversation.delegation.created', { delegation_id: 'a' })
    receive('conversation.delegation.created', { delegation_id: 'b' })
    receive('delegation.response.done', { delegation_id: 'a', status: 'superseded' })
    receive('delegation.response.done', { delegation_id: 'b', status: 'completed', output_text: '服务端结果' })
    receive('response.created', {})
    receive('response.output_audio_transcript.done', { transcript: '口头回答' })
    receive('response.done', {})
    expect(events.filter(e => e.type === 'delegation_status').map(e => e.status)).toEqual(['working', 'working', 'completed'])
    expect(events.find(e => e.type === 'turn_sealed')).toMatchObject({ delegated: true, assistantText: '口头回答' })
    expect(delegateTask).not.toHaveBeenCalled()
    expect(sent).toHaveLength(1)
    wire.closed(1008, 'session duration limit')
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(handshake()).toEqual(expected)
    await manager.stopSession(started.callId!)
  })

  it('does not open a paid session when its selected Responses model is excluded', async () => {
    const connect = vi.fn()
    const result = await new LiveVoiceSessionManager().startSession({ provider: 'meta_muse' }, {
      configSnapshot: { activeMode: 'api', providers: { meta_muse: { apiKey: 'fixture',
        modelAllowlistMode: 'explicit', modelAllowlist: ['muse-realtime-voice-1.0'] } },
        voiceSettings: { live: { metaResponsesModel: 'muse-spark-1.3' } } },
      connectWebSocket: connect,
    })
    expect(result).toMatchObject({ ok: false, reasonCode: 'meta_delegation_model_unavailable' })
    expect(connect).not.toHaveBeenCalled()
  })

  it('keeps Meta credentials off relays and never starts a task without the agent bridge', async () => {
    const manager = new LiveVoiceSessionManager()
    const config = { ...createOpenAiLiveConfig(), providers: { meta_muse: { apiKey: 'meta-test-key' } } }
    const sent: string[] = []
    const connect = vi.fn<import('./runtime-voice-service').ConnectVoiceWebSocket>((_url, _headers, observer) => {
      queueMicrotask(() => {
        observer.opened()
        observer.message(JSON.stringify({ type: 'session.created', message: {} }))
        observer.message(JSON.stringify({ type: 'conversation.delegation.created', message: { delegation_id: 'id' } }))
      })
      return { send: data => sent.push(data), close: vi.fn() }
    })
    const args = { provider: 'meta_muse', model: 'muse-realtime-voice-1.0' }
    const blocked = await manager.startSession(args, {
      configSnapshot: { ...config, providers: { meta_muse: { apiKey: 'meta-test-key', baseUrl: 'https://relay.example/v1' } } },
      connectWebSocket: connect,
    })
    expect(blocked.ok).toBe(false)
    expect(connect).not.toHaveBeenCalled()
    const started = await manager.startSession(args, { configSnapshot: config, connectWebSocket: connect })
    expect(started.ok).toBe(true)
    expect(JSON.parse(sent[0]!).session).not.toHaveProperty('delegation')
    expect(sent).toHaveLength(1)
    await manager.stopSession(started.callId!)
  })

  it('uses only call checkpoints on Muse continuation and stops before reusing a revoked credential', async () => {
    const manager = new LiveVoiceSessionManager()
    const sent: string[] = []
    const wires: import('./runtime-voice-service').VoiceWebSocketObserver[] = []
    const provider = { apiKey: 'original' }
    const recallHistory = vi.fn(() => [{ at: 1234, role: 'assistant', text: '本次通话摘要' }])
    const events: LiveVoiceEventDto[] = []
    const start = await manager.startSession({ sessionId: 'checkpoint', provider: 'meta_muse' }, {
      configSnapshot: { activeMode: 'api', providers: { meta_muse: provider } },
      sessionAgentBridge: { delegateTask: vi.fn(), cancelTask: vi.fn(), recallHistory },
      readSessionMetadata: () => ({}), onEvent: event => events.push(event),
      connectWebSocket: (_url, _headers, wire) => {
        wires.push(wire)
        queueMicrotask(() => {
          wire.opened()
          wire.message(JSON.stringify({ type: 'session.created', message: {} }))
        })
        return { send: data => sent.push(data), close: vi.fn() }
      },
    })
    expect(start.ok).toBe(true)
    wires[0]!.closed(1008, 'session duration limit')
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(recallHistory).toHaveBeenCalledWith('checkpoint', {}, start.callId)
    expect(JSON.parse(sent[1]!).session.preseeded_history).toEqual([{ role: 'assistant', text: '本次通话摘要' }])
    provider.apiKey = 'revoked'
    wires[1]!.closed(1008, 'session duration limit')
    await vi.waitFor(() => expect(manager.hasActiveCall()).toBe(false))
    expect(sent).toHaveLength(2)
    expect(events.at(-1)).toMatchObject({ status: 'error' })
  })

  it('delegates one Muse transcript, sends the final result by ID and preserves the call across expiry', async () => {
    const manager = new LiveVoiceSessionManager()
    const events: LiveVoiceEventDto[] = []
    const wires: import('./runtime-voice-service').VoiceWebSocketObserver[] = []
    const sent: string[] = []
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started', summary: '已启动' })
    const persistTurn = vi.fn().mockResolvedValue(true)
    const event = (type: string, fields = {}) => wires.at(-1)!.message(JSON.stringify({ type, message: { type, ...fields } }))
    const started = await manager.startSession({ sessionId: 'muse' }, {
      configSnapshot: { ...createOpenAiLiveConfig(), providers: { meta_muse: { apiKey: 'meta-test-key' } },
        voiceSettings: { live: { execution: 'meta_muse' } } },
      connectWebSocket: (url, headers, observer) => {
        expect(url).toBe('wss://api.meta.ai/v1/voice/realtime')
        expect(headers).toEqual({})
        wires.push(observer)
        queueMicrotask(() => { observer.opened(); event('session.created') })
        return { send: data => sent.push(data), close: vi.fn() }
      },
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn() }, readSessionMetadata: () => ({}),
      onEvent: value => events.push(value), persistTurn,
    })
    expect(started).toMatchObject({ ok: true, provider: 'meta_muse', inputSampleRate: 24000, outputSampleRate: 24000 })
    expect(JSON.parse(sent[0]!)).toMatchObject({ authorization: { access_token: 'meta-test-key' },
      model: 'muse-realtime-voice-1.0', session: { delegation: { type: 'CLIENT' } } })
    const callId = started.callId!
    const audioLog = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      manager.sendAudioChunk({ callId, pcmBase64: 'AAAAAA==', sampleRate: 24000 })
      expect(audioLog).toHaveBeenCalledWith('[LiveVoice] PCM audio', expect.objectContaining({
        channel: 'meta_muse', codec: 'pcm16le', sampleRate: 24000, nominalKbps: 384, channels: 1,
      }))
      expect(JSON.stringify(audioLog.mock.calls)).not.toContain('AAAAAA==')
    } finally { audioLog.mockRestore() }
    expect(JSON.parse(sent.at(-1)!)).toMatchObject({ type: 'input_audio_buffer.append', message: { audio: 'AAAAAA==' } })
    event('input_audio_buffer.speech_started')
    for (const delta of ['检查', '测试']) event('conversation.item.input_audio_transcription.delta', { delta })
    event('response.created')
    for (let i = 0; i < 2; i++) event('conversation.delegation.created', { delegation_id: 'opaque/1' })
    await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledTimes(1))
    expect(delegateTask).toHaveBeenCalledWith(expect.objectContaining({ request: '检查测试', callId }))
    event('conversation.item.input_audio_transcription.completed', { transcript: '检查测试。' })
    event('response.output_audio.delta', { delta: 'AQI=' })
    event('response.output_audio_transcript.done', { transcript: '好的。' })
    event('response.done')
    manager.pushSessionUpdate('muse', { kind: 'incomplete', status: 'working', summary: '', triggerVoiceResponse: false })
    manager.pushSessionUpdate('muse', { kind: 'approval', status: 'waiting_approval', summary: '需要审批', triggerVoiceResponse: true })
    expect(sent.join('')).not.toContain('delegation_output')
    manager.pushSessionUpdate('muse', { kind: 'completed', status: 'completed', summary: '通过', triggerVoiceResponse: true })
    expect(JSON.parse(sent.at(-2)!)).toMatchObject({ type: 'conversation.item.create', message: { item: {
      type: 'commentary', role: 'delegation_output', delegation_id: 'opaque/1', content: [{ type: 'input_text', text: '通过' }],
    } } })
    expect(JSON.parse(sent.at(-1)!)).toMatchObject({ type: 'response.create', message: { type: 'response.create' } })
    expect(sent.join('')).not.toContain('"role":"user"')
    event('response.created')
    event('input_audio_buffer.speech_started')
    event('response.output_audio.delta', { delta: 'late' })
    expect(events.filter(e => e.type === 'audio_out')).toHaveLength(1)
    event('error', { error: { message: 'meta-test-key' } })
    expect(events.at(-1)).toMatchObject({ type: 'status', status: 'listening', detail: expect.any(String) })
    expect(manager.hasActiveCall()).toBe(true)
    wires[0]!.closed(1008, 'session duration limit')
    await vi.waitFor(() => expect(wires).toHaveLength(2))
    expect(JSON.parse(sent.at(-1)!)).toMatchObject({ session: { preseeded_history: [
      { role: 'user', text: '检查测试。' }, { role: 'assistant', text: '好的。' },
    ] } })
    await manager.stopSession(callId)
    expect(persistTurn).toHaveBeenCalledWith(expect.objectContaining({ liveVoiceCallTurn: expect.objectContaining({ delegated: true }) }))
    expect(events.at(-1)).toMatchObject({ status: 'ended' })
    expect(JSON.stringify(events)).not.toContain('meta-test-key')
  })

  it('supports OpenAI dual-layer session delegation, startup context seeding, mid-speech response queueing, remain_silent, and task survival on hangup', async () => {
    const events: LiveVoiceEventDto[] = []
    let permitWrite!: () => void
    const writeGate = new Promise<void>(resolve => { permitWrite = resolve })
    const persistedTurns: Array<{ userText: string; assistantText: string }> = []
    let pushUpdateToVoice: ((update: LiveVoiceSessionUpdate) => void) | undefined
    const unsubscribeSpy = vi.fn()
    const delegateTask = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        delivery: 'started' as const,
        requestId: 'voice-delegate-1',
        summary: '已在当前会话启动任务执行。',
      })
      .mockResolvedValueOnce({
        ok: true,
        delivery: 'steered' as const,
        requestId: 'voice-delegate-2',
        summary: '已将补充要求实时引导至当前正在运行的会话任务。',
      })
    const cancelTask = vi.fn().mockResolvedValue({ ok: true, stopped: true })
    const wsHarness = createAutoHandshakeWebSocketHarness()
    const config = createOpenAiLiveConfig({ apiKey: 'sk-openai-dual-agent' })

    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession(
      {
        sessionId: 'sess-dual-openai',
        sessionAgentRoute: {
          apiProvider: 'anthropic',
          model: 'claude-sonnet-4-6',
          modelLabel: 'Claude Sonnet 4.6',
          providerLabel: 'Anthropic API',
          thinkingTier: 'medium', speedTier: 'fast',
        },
      },
      {
        configSnapshot: config,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        persistTurn: async (turn) => {
          await writeGate
          persistedTurns.push({ userText: turn.userText, assistantText: turn.assistantText })
          return true
        },
        sessionAgentBridge: {
          readStartupContext: () => '[SESSION_CONTEXT]\nUser: 请检查登录模块的重试逻辑',
          getInitialTaskStatus: () => 'idle',
          delegateTask,
          cancelTask,
          subscribeSessionUpdates: (_sid, listener) => {
            pushUpdateToVoice = listener
            return unsubscribeSpy
          },
        },
        onEvent: (event) => events.push(event),
      },
    )

    expect(started.ok).toBe(true)
    const sock = wsHarness.sockets[0]!

    // 1. Startup context is seeded via conversation.item.create right after session.updated without premature response.create
    const sessionUpdate = sock.sent[0] as { session: { tools: Array<{ name: string }> } }
    expect(sessionUpdate.session.tools.map((t) => t.name)).toEqual(
      expect.arrayContaining([
        'end_voice_call',
        'remain_silent',
        'delegate_to_session_agent',
        'cancel_session_task',
      ]),
    )
    expect(sock.sent[1]).toMatchObject({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [{ type: 'input_text', text: '[SESSION_CONTEXT]\nUser: 请检查登录模块的重试逻辑' }],
      },
    })
    expect(sock.sent.some((m) => m.type === 'response.create')).toBe(false)

    manager.pushSessionUpdate('sess-dual-openai', { kind: 'chat', summary: '[聊天窗新消息] 好的', status: 'working', triggerVoiceResponse: false })
    expect(sock.sent.at(-1)).toMatchObject({ type: 'conversation.item.create', item: { content: [{ type: 'input_text', text: '[聊天窗新消息] 好的' }] } })
    expect(sock.sent.some(m => m.type === 'response.create')).toBe(false)

    // 2. User asks to edit code; OpenAI response is STILL active when delegate_to_session_agent resolves!
    sock.serverSendJson({ type: 'response.created', response: { id: 'resp_del_1' } })
    sock.serverSendJson({
      type: 'response.function_call_arguments.done',
      call_id: 'call_del_1',
      name: 'delegate_to_session_agent',
      arguments: JSON.stringify({ request: '修复登录接口的指数退避重试并补单测' }),
    })

    await vi.waitFor(() => {
      expect(delegateTask).toHaveBeenCalledWith({
        callId: started.callId,
        deliverToChat: false,
        sessionId: 'sess-dual-openai',
        request: '修复登录接口的指数退避重试并补单测',
        routeHint: {
          apiProvider: 'anthropic',
          model: 'claude-sonnet-4-6',
          modelLabel: 'Claude Sonnet 4.6',
          providerLabel: 'Anthropic API',
          thinkingTier: 'medium', speedTier: 'fast',
        },
      })
      expect(
        sock.sent.some(
          (m) => m.type === 'conversation.item.create' && (m.item as { type?: string })?.type === 'function_call_output',
        ),
      ).toBe(true)
    })
    // Successful handoff updates the conversation without prompting a second spoken response.
    expect(sock.sent.filter((m) => m.type === 'response.create')).toHaveLength(0)

    sock.serverSendJson({ type: 'response.done', response: { id: 'resp_del_1' } })
    expect(sock.sent.filter((m) => m.type === 'response.create')).toHaveLength(0)
    expect(events.some((e) => e.type === 'delegation_status' && e.status === 'working')).toBe(true)

    // Assistant speaks acknowledgement; sealed immediately for audio spans and buffered until hangup
    sock.serverSendJson({ type: 'response.created', response: { id: 'resp_del_ack' } })
    sock.serverSendJson({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u_del_1',
      transcript: '帮我修一下登录接口的重试并补单测',
    })
    sock.serverSendJson({
      type: 'response.output_audio_transcript.done',
      item_id: 'a_del_1',
      transcript: '好的，我现在去修复登录重试并补充单测。',
    })
    sock.serverSendJson({ type: 'response.done', response: { id: 'resp_del_ack' } })
    expect(persistedTurns).toHaveLength(0)

    // 3. Background session finishes WHILE assistant is mid-response to casual chatter -> queued until response.done!
    sock.serverSendJson({ type: 'response.created', response: { id: 'resp_casual' } })
    const sentBeforeUpdate = sock.sent.length
    pushUpdateToVoice?.({
      kind: 'completed',
      status: 'completed',
      summary: '已完成 retry.ts 指数退避修复，3 个单测全部通过。',
      triggerVoiceResponse: true,
    })
    // conversation.item.create is sent, but response.create waits for resp_casual's response.done!
    expect(sock.sent.slice(sentBeforeUpdate).some((m) => m.type === 'conversation.item.create')).toBe(true)
    expect(sock.sent.slice(sentBeforeUpdate).some((m) => m.type === 'response.create')).toBe(false)

    sock.serverSendJson({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'u_casual',
      transcript: '现在进度怎么样？',
    })
    sock.serverSendJson({
      type: 'response.output_audio_transcript.done',
      item_id: 'a_casual',
      transcript: '正在跑测试，马上就好。',
    })
    sock.serverSendJson({ type: 'response.done', response: { id: 'resp_casual' } })
    expect(sock.sent.slice(sentBeforeUpdate).filter((m) => m.type === 'response.create')).toHaveLength(1)

    // Autonomous completion summary speaks and is ALSO preserved as part of the full voice call transcript
    sock.serverSendJson({ type: 'response.created', response: { id: 'resp_summary' } })
    sock.serverSendJson({
      type: 'response.output_audio_transcript.done',
      item_id: 'a_summary',
      transcript: '已经修好啦，三个单元测试全部通过了。',
    })
    sock.serverSendJson({ type: 'response.done', response: { id: 'resp_summary' } })
    expect(persistedTurns).toHaveLength(0)

    // 4. remain_silent sends function_call_output WITHOUT response.create
    const countBeforeSilent = sock.sent.length
    sock.serverSendJson({
      type: 'response.function_call_arguments.done',
      call_id: 'call_silent_1',
      name: 'remain_silent',
      arguments: JSON.stringify({ reason: 'ambient_chatter' }),
    })
    await vi.waitFor(() => {
      expect(sock.sent.slice(countBeforeSilent).some((m) => m.type === 'conversation.item.create')).toBe(true)
    })
    expect(sock.sent.slice(countBeforeSilent).some((m) => m.type === 'response.create')).toBe(false)

    // 5. Hanging up voice call commits ALL spoken turns (delegated ack + casual chatter + autonomous report) in chronological order without cancelling background session work
    await manager.stopSession(started.callId!)
    expect(events.filter(event => event.type === 'status' && event.status === 'ended')).toHaveLength(0)
    permitWrite()
    await vi.waitFor(() => expect(events.at(-1)).toMatchObject({ type: 'status', status: 'ended' }))
    expect(unsubscribeSpy).toHaveBeenCalledTimes(1)
    expect(cancelTask).not.toHaveBeenCalled()
    expect(persistedTurns).toEqual([
      {
        userText: '帮我修一下登录接口的重试并补单测',
        assistantText: '好的，我现在去修复登录重试并补充单测。',
      },
      {
        userText: '现在进度怎么样？',
        assistantText: '正在跑测试，马上就好。',
      },
      {
        userText: '',
        assistantText: '已经修好啦，三个单元测试全部通过了。',
      },
    ])
  })

  it.each(['google', 'openai'] as const)('speaks the inbound secretary greeting immediately on %s without microphone input', async provider => {
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    const openingMessage = '早上好，八点半的行程到了。'
    const started = await manager.startSession({ sessionId: 'chief', openingMessage }, {
      configSnapshot: {
        activeMode: 'api',
        providers: { [provider]: { apiKey: 'test-fixture' } },
        voiceSettings: { live: { execution: provider } },
      },
      connectWebSocket: ws.connectWebSocket,
      readSessionMetadata: () => ({}),
      sessionAgentBridge: {
        readVoicePersona: () => '你是青禾。',
        receiveAttention: (_, deliver) => deliver('<recent_events>新动态</recent_events>', []),
        readStartupContext: () => '秘书 · 记忆索引',
        delegateTask: vi.fn(),
        cancelTask: vi.fn(),
        subscribeSessionUpdates: () => () => {},
      },
    })
    expect(started, JSON.stringify(started)).toMatchObject({ ok: true })
    try {
      const messages = ws.sockets[0].sent
      expect(JSON.stringify(messages)).toContain(openingMessage)
      expect(JSON.stringify(messages)).toContain('秘书 · 记忆索引')
      if (provider === 'google') expect(messages[1]).toMatchObject({ clientContent: { turnComplete: true } })
      else expect(messages[2]).toMatchObject({ type: 'response.create' })
      const system = JSON.stringify(messages[0])
      expect(system).toContain('你是青禾。')
      expect(system).not.toContain('HongBaoShu (鸿宝书)')
      const count = messages.length
      expect(JSON.stringify(messages)).not.toContain('<recent_events>')
      ws.sockets[0].serverSendJson(provider === 'google'
        ? { serverContent: { inputTranscription: { text: '你好' } } }
        : { type: 'input_audio_buffer.speech_started' })
      await vi.waitFor(() => expect(JSON.stringify(messages.slice(count))).toContain('<recent_events>'))
      expect(messages.slice(count).some(frame => frame.type === 'response.create')).toBe(false)
    } finally { await manager.stopSession(started.callId!) }
  })

  it('queues Gemini Live session updates until activeModelTurn completes and uses SILENT scheduling for remain_silent', async () => {
    const events: LiveVoiceEventDto[] = []
    let pushUpdateToVoice: ((update: LiveVoiceSessionUpdate) => void) | undefined
    const wsHarness = createAutoHandshakeWebSocketHarness()
    const config = createGoogleLiveConfig({ apiKey: 'AIza-gemini-dual-agent' })

    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession(
      { sessionId: 'sess-dual-google' },
      {
        configSnapshot: config,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        persistTurn: async () => true,
        sessionAgentBridge: {
          readStartupContext: () => '[SESSION_CONTEXT]\nUser: 正在设计数据库迁移脚本',
          recallHistory: vi.fn(() => []),
          delegateTask: vi.fn().mockResolvedValue({ ok: true, delivery: 'started', requestId: 'req-g1' }),
          cancelTask: vi.fn().mockResolvedValue({ ok: true, stopped: true }),
          subscribeSessionUpdates: (_sid, listener) => {
            pushUpdateToVoice = listener
            return () => {}
          },
        },
        onEvent: (event) => events.push(event),
      },
    )

    expect(started.ok).toBe(true)
    const sock = wsHarness.sockets[0]!

    // Startup context seeded via clientContent with turnComplete: false
    expect(JSON.stringify(sock.sent[0])).toContain('HongBaoShu (鸿宝书) is the host application')
    const setup = sock.sent[0]!.setup as { tools: { functionDeclarations: { name: string; parameters: { properties: object } }[] }[] }
    const recall = setup.tools[0]!.functionDeclarations.find(tool => tool.name === 'recall_session_history')!
    expect(Object.keys(recall.parameters.properties).sort()).toEqual(['beforeTimestamp', 'limit', 'query'])
    expect(sock.sent[1]).toEqual({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text: '[SESSION_CONTEXT]\nUser: 正在设计数据库迁移脚本' }] }],
        turnComplete: false,
      },
    })

    pushUpdateToVoice?.({ kind: 'incomplete', status: 'working', summary: '已打开窗口', triggerVoiceResponse: true })
    expect(sock.sent.at(-1)).toMatchObject({ clientContent: { turnComplete: false } })

    // Model is mid-speech when approval attention arrives -> queued until turnComplete so speech is not cut off!
    sock.serverSendJson({
      serverContent: {
        outputTranscription: { text: '好的，我先帮你执行数据库检查…' },
      },
    })
    const sentBeforeApproval = sock.sent.length
    pushUpdateToVoice?.({
      kind: 'approval',
      status: 'waiting_approval',
      summary: '等待用户批准终端命令执行。',
      triggerVoiceResponse: true,
    })
    expect(events.some((e) => e.type === 'delegation_status' && e.status === 'waiting_approval')).toBe(true)
    expect(sock.sent.slice(sentBeforeApproval)).toHaveLength(0)

    pushUpdateToVoice?.({ kind: 'approval', status: 'working', summary: '已处理', triggerVoiceResponse: false })
    sock.serverSendJson({ serverContent: { turnComplete: true } })
    expect(sock.sent.slice(sentBeforeApproval)).toHaveLength(0)

    // A later outstanding approval still flushes when the assistant finishes speaking.
    sock.serverSendJson({ serverContent: { outputTranscription: { text: '继续检查。' } } })
    pushUpdateToVoice?.({ kind: 'approval', status: 'waiting_approval', summary: '下一项审批', triggerVoiceResponse: true })
    sock.serverSendJson({
      serverContent: {
        turnComplete: true,
      },
    })
    expect(sock.sent.slice(sentBeforeApproval)).toHaveLength(1)
    expect(sock.sent.at(-1)).toMatchObject({
      clientContent: {
        turnComplete: true,
      },
    })

    // remain_silent responds with scheduling: 'SILENT'
    sock.serverSendJson({
      toolCall: {
        functionCalls: [{ id: 'fc_sil', name: 'remain_silent', args: {} }],
      },
    })
    await vi.waitFor(() => {
      expect(sock.sent.some((m) => 'toolResponse' in m)).toBe(true)
    })
    const toolResp = sock.sent.find((m) => 'toolResponse' in m) as {
      toolResponse: {
        functionResponses: Array<{
          scheduling?: string
          response: Record<string, unknown>
        }>
      }
    }
    expect(toolResp.toolResponse.functionResponses[0]?.scheduling).toBe('SILENT')
    expect(toolResp.toolResponse.functionResponses[0]?.response).toEqual({
      result: { ok: true, silent: true },
    })

    await manager.stopSession(started.callId!)
  })

  it('reports parameter parse errors instead of empty args, surfaces abnormal socket closes as error, and provides offset continuation hints on read_workspace_file', async () => {
    mkdirSync(ARTIFACT_ROOT, { recursive: true })
    const workspaceDir = mkdtempSync(path.join(ARTIFACT_ROOT, 'live-voice-diag-'))
    const largeText = 'A'.repeat(16_000) + 'TAIL_CONTENT'
    writeFileSync(path.join(workspaceDir, 'large.txt'), largeText, 'utf8')

    try {
      const events: LiveVoiceEventDto[] = []
      const wsHarness = createAutoHandshakeWebSocketHarness()
      const config = createOpenAiLiveConfig({ apiKey: 'sk-openai-live-diag' })

      const manager = new LiveVoiceSessionManager()
      const started = await manager.startSession(
        {
          sessionId: 'sess-openai-diag',
          workspacePath: workspaceDir,
        },
        {
          configSnapshot: config,
          connectWebSocket: wsHarness.connectWebSocket,
          readSessionMetadata: () => ({}),
          persistTurn: async () => true,
          onEvent: (event) => events.push(event),
        },
      )
      expect(started.ok).toBe(true)
      const sock = wsHarness.sockets[0]!

      // 1. Invalid JSON tool arguments must return a parse error to the model, not execute with {}
      sock.serverSendJson({
        type: 'response.function_call_arguments.done',
        call_id: 'bad-json-call',
        name: 'read_workspace_file',
        arguments: '{broken-json',
      })
      await vi.waitFor(() => {
        expect(sock.sent.some(
          (m) => m.type === 'conversation.item.create'
            && (m.item as Record<string, unknown>)?.call_id === 'bad-json-call',
        )).toBe(true)
      })
      const badJsonOut = sock.sent.find(
        (m) => m.type === 'conversation.item.create'
          && (m.item as Record<string, unknown>)?.call_id === 'bad-json-call',
      )!.item as { output: string }
      expect(JSON.parse(badJsonOut.output)).toMatchObject({
        ok: false,
        error: expect.stringContaining('Invalid JSON tool arguments'),
      })

      // 2. Truncated file read returns truncated: true, nextOffset, and continuationHint
      sock.serverSendJson({
        type: 'response.function_call_arguments.done',
        call_id: 'read-part-1',
        name: 'read_workspace_file',
        arguments: JSON.stringify({ path: 'large.txt' }),
      })
      await vi.waitFor(() => {
        expect(sock.sent.some(
          (m) => m.type === 'conversation.item.create'
            && (m.item as Record<string, unknown>)?.call_id === 'read-part-1',
        )).toBe(true)
      })
      const part1Out = JSON.parse((sock.sent.find(
        (m) => m.type === 'conversation.item.create'
          && (m.item as Record<string, unknown>)?.call_id === 'read-part-1',
      )!.item as { output: string }).output) as Record<string, unknown>
      expect(part1Out).toMatchObject({
        ok: true,
        truncated: true,
        nextOffset: 16_000,
        continuationHint: expect.stringContaining('16000'),
      })

      sock.serverSendJson({
        type: 'response.function_call_arguments.done',
        call_id: 'read-part-2',
        name: 'read_workspace_file',
        arguments: JSON.stringify({ path: 'large.txt', offset: 16_000 }),
      })
      await vi.waitFor(() => {
        expect(sock.sent.some(
          (m) => m.type === 'conversation.item.create'
            && (m.item as Record<string, unknown>)?.call_id === 'read-part-2',
        )).toBe(true)
      })
      const part2Out = JSON.parse((sock.sent.find(
        (m) => m.type === 'conversation.item.create'
          && (m.item as Record<string, unknown>)?.call_id === 'read-part-2',
      )!.item as { output: string }).output) as Record<string, unknown>
      expect(part2Out).toMatchObject({
        ok: true,
        truncated: false,
        content: 'TAIL_CONTENT',
      })

      // 3. Post-connect transport error + abnormal WebSocket close code broadcasts status: 'error'
      sock.callbacks.error(new Error('TLS socket reset'))
      sock.callbacks.closed(1006, 'Abnormal closure')
      const errorEvents = events.filter((e) => e.type === 'status' && e.status === 'error')
      expect(errorEvents.length).toBeGreaterThanOrEqual(1)
      expect(errorEvents.at(-1)).toMatchObject({
        type: 'status',
        status: 'error',
        detail: expect.stringContaining('1006'),
      })
    } finally {
      await rm(workspaceDir, { recursive: true, force: true })
    }
  })

  it('reads serverContent.interactionStatus (IN_PROGRESS -> IDLE) before sealing turns or flushing queued updates', async () => {
    const events: LiveVoiceEventDto[] = []
    let pushUpdateToVoice: ((update: LiveVoiceSessionUpdate) => void) | undefined
    const wsHarness = createAutoHandshakeWebSocketHarness()
    const config = createGoogleLiveConfig({
      apiKey: 'AIza-gemini-live-status',
      googleModel: 'gemini-3.8-live-extended-thinking',
    })

    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession(
      { sessionId: 'sess-gemini-interaction-status' },
      {
        configSnapshot: config,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        persistTurn: async () => true,
        sessionAgentBridge: {
          readStartupContext: () => undefined,
          delegateTask: vi.fn().mockResolvedValue({ ok: true, delivery: 'started', requestId: 'req-status' }),
          cancelTask: vi.fn().mockResolvedValue({ ok: true, stopped: true }),
          subscribeSessionUpdates: (_sid, listener) => {
            pushUpdateToVoice = listener
            return () => {}
          },
        },
        onEvent: (event) => events.push(event),
      },
    )
    expect(started.ok).toBe(true)
    const sock = wsHarness.sockets[0]!

    // User speaks and model sends an initial acknowledgement while background thinking is still IN_PROGRESS.
    sock.serverSendJson({
      serverContent: {
        inputTranscription: { text: '帮我查一下这个报错原因' },
      },
    })
    sock.serverSendJson({
      serverContent: {
        outputTranscription: { text: '我先帮你看下。' },
        turnComplete: true,
        interactionStatus: 'IN_PROGRESS',
      },
    })

    // Queued context update must wait while serverContent.interactionStatus === 'IN_PROGRESS'.
    pushUpdateToVoice?.({
      kind: 'completed',
      status: 'completed',
      summary: '后台分析已完成',
      triggerVoiceResponse: true,
    })

    expect(events.filter((e) => e.type === 'turn_sealed')).toHaveLength(0)
    expect(sock.sent.some((m) => 'clientContent' in m)).toBe(false)

    // Server later transitions to IDLE without repeating turnComplete.
    sock.serverSendJson({
      serverContent: {
        outputTranscription: { text: '已经定位到根因了。' },
        interactionStatus: 'IDLE',
      },
    })

    expect(events.filter((e) => e.type === 'turn_sealed')).toHaveLength(1)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'transcript',
        role: 'assistant',
        text: '我先帮你看下。已经定位到根因了。',
        final: true,
      }),
    )
    expect(sock.sent.some((m) => 'clientContent' in m)).toBe(true)
    await manager.stopSession(started.callId!)
  })

  it('aborts in-flight tools and suppresses stale toolResponse frames on toolCallCancellation', async () => {
    const events: LiveVoiceEventDto[] = []
    const wsHarness = createAutoHandshakeWebSocketHarness()

    let resolveCancelledTool: ((value: Record<string, unknown>) => void) | undefined
    let capturedSignal: AbortSignal | undefined
    const executedTools: string[] = []
    const executeTool: LiveVoiceToolExecutor = (toolName, _args, ctx) => {
      executedTools.push(toolName)
      if (toolName === 'web_search') {
        capturedSignal = ctx.signal
        return new Promise((resolve) => {
          resolveCancelledTool = resolve
        })
      }
      return Promise.resolve({ ok: true, tool: toolName })
    }

    const config = createGoogleLiveConfig({ apiKey: 'AIza-gemini-live-cancel' })
    enableMockVoiceSearch()
    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession(
      { sessionId: 'sess-gemini-tool-cancel', workspacePath: process.cwd() },
      {
        configSnapshot: config,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        executeTool,
        persistTurn: async () => true,
        onEvent: (event) => events.push(event),
      },
    )
    expect(started.ok).toBe(true)
    const sock = wsHarness.sockets[0]!

    // Dispatch a batch where fc-1 (slow) and fc-2 (queued) are cancelled while fc-3 stays active.
    sock.serverSendJson({
      toolCall: {
        functionCalls: [
          { id: 'fc-cancel-1', name: 'web_search', args: { query: 'first' } },
          { id: 'fc-cancel-2', name: 'list_workspace_files', args: {} },
          { id: 'fc-keep-3', name: 'read_workspace_file', args: { path: 'README.md' } },
        ],
      },
    })

    await vi.waitFor(() => {
      expect(capturedSignal).toBeDefined()
    })
    expect(capturedSignal?.aborted).toBe(false)

    // Server cancels fc-cancel-1 (in-flight) and fc-cancel-2 (queued).
    sock.serverSendJson({
      toolCallCancellation: {
        ids: ['fc-cancel-1', 'fc-cancel-2'],
      },
    })

    expect(capturedSignal?.aborted).toBe(true)

    // Even before the slow tool promise settles, fc-keep-3 completes and sends ONLY its response.
    await vi.waitFor(() => {
      expect(sock.sent.some((m) => 'toolResponse' in m)).toBe(true)
    })
    const toolResps = sock.sent.filter((m) => 'toolResponse' in m) as Array<{
      toolResponse: { functionResponses: Array<Record<string, unknown>> }
    }>
    expect(toolResps).toHaveLength(1)
    expect(toolResps[0]!.toolResponse.functionResponses).toEqual([
      {
        id: 'fc-keep-3',
        name: 'read_workspace_file',
        response: { result: { ok: true, tool: 'read_workspace_file' } },
        scheduling: 'WHEN_IDLE',
      },
    ])
    expect(executedTools).toEqual(['web_search', 'read_workspace_file'])

    // Late resolution of the cancelled tool must NOT send another toolResponse or completed event.
    resolveCancelledTool?.({ ok: true, late: true })
    await Promise.resolve()
    await Promise.resolve()
    expect(sock.sent.filter((m) => 'toolResponse' in m)).toHaveLength(1)
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'tool_call',
        callKey: 'fc-cancel-1',
        toolName: 'web_search',
        status: 'failed',
      }),
    )
    expect(events.some((e) => e.type === 'tool_call' && e.callKey === 'fc-cancel-1' && e.status === 'completed')).toBe(false)
    await manager.stopSession(started.callId!)
  })

  it('keeps the turn open when turnComplete arrives after an earlier IN_PROGRESS frame without repeating interactionStatus', async () => {
    const events: LiveVoiceEventDto[] = []
    const wsHarness = createAutoHandshakeWebSocketHarness()
    const config = createGoogleLiveConfig({
      apiKey: 'AIza-gemini-live-race',
      googleModel: 'gemini-3.8-live-extended-thinking',
    })
    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession(
      { sessionId: 'sess-gemini-race' },
      {
        configSnapshot: config,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        persistTurn: async () => true,
        onEvent: (event) => events.push(event),
      },
    )
    expect(started.ok).toBe(true)
    const sock = wsHarness.sockets[0]!

    sock.serverSendJson({ serverContent: { inputTranscription: { text: '查一下状态' }, interactionStatus: 'IN_PROGRESS' } })
    sock.serverSendJson({ serverContent: { outputTranscription: { text: '正在处理中。' }, turnComplete: true } })
    expect(events.filter((e) => e.type === 'turn_sealed')).toHaveLength(0)

    sock.serverSendJson({ serverContent: { outputTranscription: { text: '已经完成。' }, interactionStatus: 'IDLE' } })
    expect(events.filter((e) => e.type === 'turn_sealed')).toHaveLength(1)
    await manager.stopSession(started.callId!)
  })

  it('forwards recognitionLanguage to OpenAI Live, avoids racing server_vad during speech, and recovers gracefully from conversation_already_has_active_response', async () => {
    const events: LiveVoiceEventDto[] = []
    let pushUpdateToVoice: ((update: LiveVoiceSessionUpdate) => void) | undefined
    const wsHarness = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession(
      { sessionId: 'sess-openai-vad-race' },
      {
        configSnapshot: {
          activeMode: 'api',
          localePreference: 'zh-CN',
          providers: { openai: { apiKey: 'sk-openai-vad-race' } },
          voiceSettings: {
            live: { execution: 'openai' },
            speechToText: { recognitionLanguage: 'zh-CN' },
          },
        },
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        sessionAgentBridge: {
          delegateTask: vi.fn(),
          cancelTask: vi.fn(),
          subscribeSessionUpdates: (_sid, listener) => {
            pushUpdateToVoice = listener
            return () => {}
          },
        },
        onEvent: (event) => events.push(event),
      },
    )
    expect(started.ok).toBe(true)
    const sock = wsHarness.sockets[0]!
    const setupFrame = sock.sent[0] as {
      session: { instructions: string; audio: { input: { transcription: { language?: string; prompt?: string } } } }
    }
    expect(setupFrame.session.audio.input.transcription.language).toBe('zh')
    expect(setupFrame.session.audio.input.transcription.prompt).toContain('GPT Realtime 2.1')
    expect(setupFrame.session.instructions).toContain('HongBaoShu (鸿宝书) is the host application')
    expect(setupFrame.session.instructions).toContain('without introducing yourself')
    expect(setupFrame.session.instructions).not.toContain('You are HongBaoShu')
    expect(setupFrame.session.instructions).toContain('默认使用中文')
    expect(setupFrame.session.instructions).toContain('原样保留这些英文专有名词与版本号')
    expect(setupFrame.session.instructions).not.toContain('Gemini Neon')
    expect(setupFrame.session.instructions).not.toContain('GPT-4.1 mini')
    expect(setupFrame.session.instructions).not.toContain('Codex')
    expect(setupFrame.session.instructions).toContain('Never substitute an unfamiliar or partially heard website, app, tab, or model name')
    expect(setupFrame.session.instructions).toContain('GPT Realtime 2.1 Mini')

    // User starts speaking via server_vad; an arriving task completion queues response.create instead of racing server_vad
    sock.serverSendJson({ type: 'input_audio_buffer.speech_started' })
    sock.serverSendJson({ type: 'input_audio_buffer.speech_stopped' })
    const sentBeforeUpdate = sock.sent.length
    pushUpdateToVoice?.({
      kind: 'completed',
      status: 'completed',
      summary: '已切到群聊窗口。',
      triggerVoiceResponse: true,
    })
    expect(sock.sent.slice(sentBeforeUpdate).some((m) => m.type === 'response.create')).toBe(false)

    // Server VAD creates its own response, then finishes -> queued response flushes cleanly
    sock.serverSendJson({ type: 'response.created', response: { id: 'resp_vad_1' } })
    sock.serverSendJson({ type: 'response.done', response: { id: 'resp_vad_1' } })
    expect(sock.sent.slice(sentBeforeUpdate).filter((m) => m.type === 'response.create')).toHaveLength(1)

    // Even if OpenAI emits a race warning error, the call stays healthy without emitting status='error'
    sock.serverSendJson({
      type: 'error',
      error: {
        code: 'conversation_already_has_active_response',
        message: 'Conversation already has an active response in progress: resp_ExCiNYPD. Wait until the response is finished before creating a new one.',
      },
    })
    expect(events.some((e) => e.type === 'status' && e.status === 'error')).toBe(false)
    sock.serverSendJson({ type: 'response.done', response: { id: 'resp_ExCiNYPD' } })
    await manager.stopSession(started.callId!)
  })

  it('suppresses duplicate OpenAI post-delegation response.create when the voice model already acknowledged before delegating', async () => {
    const delegateTask = vi.fn().mockResolvedValue({
      ok: true,
      delivery: 'started' as const,
      requestId: 'voice-delegate-preack',
      summary: '已在当前会话启动任务执行。',
    })
    const wsHarness = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession(
      { sessionId: 'sess-openai-preack' },
      {
        configSnapshot: createOpenAiLiveConfig({ apiKey: 'sk-openai-preack' }),
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        sessionAgentBridge: {
          delegateTask,
          cancelTask: vi.fn(),
          subscribeSessionUpdates: () => () => {},
        },
      },
    )
    expect(started.ok).toBe(true)
    const sock = wsHarness.sockets[0]!
    const sentBefore = sock.sent.length

    // Model speaks a brief ack ("好，马上。") in the same response turn as calling delegate_to_session_agent
    sock.serverSendJson({ type: 'response.created', response: { id: 'resp_preack_1' } })
    sock.serverSendJson({
      type: 'response.output_audio_transcript.delta',
      item_id: 'item_ack_1',
      delta: '好，马上。',
    })
    sock.serverSendJson({
      type: 'response.function_call_arguments.done',
      call_id: 'call_preack_1',
      name: 'delegate_to_session_agent',
      arguments: JSON.stringify({ request: '给神山飞羽真发送10条提醒消息' }),
    })

    await vi.waitFor(() => {
      expect(delegateTask).toHaveBeenCalledTimes(1)
      expect(
        sock.sent.slice(sentBefore).some(
          (m) => m.type === 'conversation.item.create' && (m.item as { type?: string })?.type === 'function_call_output',
        ),
      ).toBe(true)
    })

    sock.serverSendJson({
      type: 'response.output_audio_transcript.done',
      item_id: 'item_ack_1',
      transcript: '好，马上。',
    })
    sock.serverSendJson({ type: 'response.done', response: { id: 'resp_preack_1' } })

    // No redundant second response.create is sent to recite defensive plan details!
    expect(sock.sent.slice(sentBefore).filter((m) => m.type === 'response.create')).toHaveLength(0)
    await manager.stopSession(started.callId!)
  })
})
