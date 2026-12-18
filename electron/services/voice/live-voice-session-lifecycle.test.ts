// SPDX-License-Identifier: MPL-2.0
import {
  ARTIFACT_ROOT,
  bothProviders,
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
import type { AppConfig } from '../config/config-store'
import { LiveVoiceSessionManager } from './live-voice-session-service'
import { readAppShutdownActivity } from '../config/app-shutdown-activity'

describe('LiveVoiceSessionManager connection, resumption, routing, and hangup lifecycle', () => {
  installLiveVoiceCleanup()

  it('runs Gemini Live 1 over Developer Bidi and refuses Duplex before opening or replacing a socket', async () => {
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
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining('Live Interactions') })
    const pinned = await manager.startSession({ sessionId: 'saved' }, {
      ...deps, configSnapshot: createGoogleLiveConfig({ googleModel: 'gemini-live-duplex-1' }),
    })
    expect(pinned).toMatchObject({ ok: false, reasonCode: 'live_voice_unsupported_model' })
    expect(ws.sockets).toHaveLength(1)
    expect(ws.sockets[0]?.closed).toBe(false)
    await manager.stopSession(started.callId!)
  })

  it('resumes Gemini on the latest handle, keeps audio and turns in order, and ignores retired socket callbacks', async () => {
    const events: LiveVoiceEventDto[] = []
    const persist = vi.fn().mockResolvedValue(true)
    const recallHistory = vi.fn().mockReturnValue([{ role: 'user', at: 15, text: '青色' }])
    const subscribe = vi.fn(() => vi.fn())
    const ws = createMockWebSocketHarness((sock, payload) => {
      if (payload.setup && sock === ws.sockets[0]) sock.serverSendJson({ setupComplete: {} })
    })
    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession({ sessionId: 'chat', voice: 'hbs-voice/google/Leda' }, {
      configSnapshot: bothProviders,
      connectWebSocket: ws.connectWebSocket,
      readSessionMetadata: () => ({}),
      persistTurn: persist,
      onEvent: e => events.push(e),
      sessionAgentBridge: {
        subscribeSessionUpdates: subscribe,
        readStartupContext: () => '原始上下文',
        delegateTask: vi.fn(),
        cancelTask: vi.fn(),
        recallHistory,
      },
    })
    expect(started).toMatchObject({ ok: true, provider: 'google', voice: 'Leda' })
    const activity = readAppShutdownActivity()
    expect(activity.ids).toHaveLength(1)
    const id = started.callId!
    const first = ws.sockets[0]!
    expect(first.sent[0]).toMatchObject({ setup: { contextWindowCompression: { slidingWindow: {} }, sessionResumption: {} } })
    const turn = (text: string) => ({ serverContent: { inputTranscription: { text }, outputTranscription: { text: '好' }, turnComplete: true } })
    first.serverSendJson(turn('第一轮'))
    first.serverSendJson({ sessionResumptionUpdate: { resumable: true, newHandle: 'old' } })
    first.serverSendJson({ session_resumption_update: { resumable: true, new_handle: 'latest' } })
    first.serverSendJson({ goAway: { timeLeft: '5s' } })
    first.serverSendJson({ go_away: {} })
    first.callbacks.closed(1000, 'retired')
    first.serverSendJson(turn('过期重复帧'))
    manager.sendAudioChunk({ callId: id, pcmBase64: 'AAAA', sampleRate: 16000 })
    await vi.waitFor(() => expect(ws.sockets[1]?.sent).toHaveLength(1))
    const second = ws.sockets[1]!
    expect(second.sent[0]).toMatchObject({ setup: { sessionResumption: { handle: 'latest' } } })
    second.serverSendJson({ setup_complete: {} })
    expect(second.sent[1]).toMatchObject({ realtimeInput: { audio: { data: 'AAAA' } } })
    expect(JSON.stringify(second.sent)).not.toContain('原始上下文')
    second.serverSendJson(turn('第二轮'))
    second.serverSendJson({ toolCall: { functionCalls: [{ id: 'r1', name: 'recall_session_history', args: { query: '青色', sessionId: 'another' } }] } })
    await vi.waitFor(() => expect(JSON.stringify(second.sent)).toContain('excerpts'))
    expect(recallHistory).toHaveBeenCalledWith('chat', expect.objectContaining({ query: '青色' }))
    second.serverSendJson({ sessionResumptionUpdate: { resumable: true, newHandle: 'third' } })
    second.callbacks.closed(1001, 'Server restart')
    await vi.waitFor(() => expect(ws.sockets[2]?.sent[0]).toMatchObject({ setup: { sessionResumption: { handle: 'third' } } }))
    expect(subscribe).toHaveBeenCalledTimes(1)
    expect(events.some(e => e.type === 'status' && ['error', 'ended'].includes(e.status))).toBe(false)
    expect(readAppShutdownActivity()).toEqual(activity)
    // Hang up mid-handshake: a late setup acknowledgement cannot resurrect the call.
    await manager.stopSession(id)
    ws.sockets[2]!.serverSendJson({ setupComplete: {} })
    expect(manager.hasActiveCall()).toBe(false)
    expect(readAppShutdownActivity().ids).toHaveLength(0)
    expect(persist.mock.calls.map(([t]) => [t.liveVoiceCallTurn.callId, t.liveVoiceCallTurn.turnIndex, t.userText]))
      .toEqual([[id, 0, '第一轮'], [id, 1, '第二轮']])
  })

  it('uses retention-ratio on OpenAI and continues a duration expiry only once with a silent call-scoped transcript seed', async () => {
    const events: LiveVoiceEventDto[] = []
    const recallHistory = vi.fn(() => [{ role: 'user', at: 1, text: '较早讨论的行程' }])
    const ws = createMockWebSocketHarness((sock, payload) => {
      if (payload.type === 'session.update') sock.serverSendJson({ type: 'session.updated' })
    })
    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession({ sessionId: 'chat', openingMessage: '早上好' }, {
      configSnapshot: bothProviders,
      readSessionMetadata: () => ({}),
      connectWebSocket: ws.connectWebSocket,
      sessionAgentBridge: { recallHistory, cancelTask: vi.fn(), delegateTask: vi.fn() },
      onEvent: e => events.push(e),
    })
    expect(started.ok).toBe(true)
    const first = ws.sockets[0]!
    expect(first.sent[0]).toMatchObject({ session: { truncation: { type: 'retention_ratio', retention_ratio: 0.8 } } })
    first.serverSendJson({ type: 'error', error: { code: 'session_expired', message: 'Maximum session duration reached' } })
    first.callbacks.closed(1001, 'session expired')
    await vi.waitFor(() => expect(ws.sockets[1]?.sent[1]).toMatchObject({ type: 'conversation.item.create' }))
    const second = ws.sockets[1]!
    expect(recallHistory).toHaveBeenCalledWith('chat', {}, started.callId)
    expect(JSON.stringify(second.sent[1])).toContain('较早讨论的行程')
    expect(JSON.stringify(second.sent[1])).not.toContain('早上好')
    expect(second.sent.some(m => m.type === 'response.create')).toBe(false)
    expect(events.some(e => e.type === 'status' && ['ended', 'error'].includes(e.status))).toBe(false)
    second.callbacks.closed(1000, 'Maximum session duration reached')
    expect(manager.hasActiveCall()).toBe(false)
    expect(ws.sockets).toHaveLength(2)
  })

  it('finishes a failed Gemini continuation once and preserves the sealed exchange', async () => {
    const events: LiveVoiceEventDto[] = []
    const persist = vi.fn().mockResolvedValue(true)
    const ws = createMockWebSocketHarness((socket, payload) => {
      if (payload.setup) {
        socket.serverSendJson(socket === ws.sockets[0]
          ? { setupComplete: {} }
          : { error: { message: 'resumption handle rejected' } })
      }
    })
    const manager = new LiveVoiceSessionManager()
    const call = await manager.startSession({ sessionId: 'chat', provider: 'google' }, {
      configSnapshot: bothProviders,
      readSessionMetadata: () => ({}),
      connectWebSocket: ws.connectWebSocket,
      persistTurn: persist,
      onEvent: e => events.push(e),
    })
    const first = ws.sockets[0]!
    first.serverSendJson({ serverContent: { inputTranscription: { text: '早先的请求' }, turnComplete: true } })
    first.serverSendJson({ sessionResumptionUpdate: { resumable: true, newHandle: 'handle' } })
    first.serverSendJson({ goAway: {} })
    await vi.waitFor(() => expect(manager.hasActiveCall()).toBe(false))
    expect(persist).toHaveBeenCalledTimes(1)
    expect(persist).toHaveBeenCalledWith(expect.objectContaining({
      userText: '早先的请求',
      liveVoiceCallTurn: expect.objectContaining({ callId: call.callId }),
    }))
    expect(events.filter(e => e.type === 'status' && e.status === 'error')).toEqual([
      expect.objectContaining({ callId: call.callId, endedAt: expect.any(Number), detail: expect.stringContaining('handle rejected') }),
    ])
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
        project_id: 'example-voice-project',
        client_email: 'test-client@example-voice-project.iam.gserviceaccount.com',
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
            baseUrl: 'https://us-central1-aiplatform.googleapis.com/v1/projects/example-voice-project/locations/us-central1/endpoints/openapi',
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
        'projects/example-voice-project/locations/us-central1/publishers/google/models/gemini-4-live',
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

  it('checks the accompanying transcription before opening a realtime call', async () => {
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
      expect(ws.sockets).toHaveLength(0)
    }
  })

  it('connects OpenAI Realtime GA without OpenAI-Beta header, pairs out-of-order transcripts, executes tools, and handles barge-in', async () => {
    const events: LiveVoiceEventDto[] = []
    const persistedTurns: Array<{ userText: string; assistantText: string; modelId: string }> = []
    const wsHarness = createAutoHandshakeWebSocketHarness()
    const config = createOpenAiLiveConfig({ apiKey: 'sk-openai-live-ga', openaiVoice: 'marin' })

    const executeTool = vi.fn().mockResolvedValue({
      ok: true,
      results: [{ title: 'OpenAI Realtime GA Docs', url: 'https://platform.openai.com/docs' }],
    })

    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession(
      { sessionId: 'sess-openai-1' },
      {
        configSnapshot: config,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        executeTool,
        persistTurn: async (turn) => {
          persistedTurns.push({
            userText: turn.userText,
            assistantText: turn.assistantText,
            modelId: turn.modelId,
          })
          return true
        },
        onEvent: (event) => events.push(event),
      },
    )

    expect(started.ok).toBe(true)
    expect(started.channelId).toBe('openai')
    expect(started.model).toBe('gpt-realtime-2.1')
    expect(started.inputSampleRate).toBe(24_000)

    const openaiSock = wsHarness.sockets[0]!
    expect(openaiSock.url).toBe('wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1')
    expect(openaiSock.headers.Authorization).toBe('Bearer sk-openai-live-ga')
    expect(openaiSock.headers['OpenAI-Beta']).toBeUndefined()

    const sessionUpdate = openaiSock.sent[0] as { type: string; session: Record<string, unknown> }
    expect(sessionUpdate.type).toBe('session.update')
    expect(sessionUpdate.session.type).toBe('realtime')
    expect(sessionUpdate.session.output_modalities).toEqual(['audio'])

    // Server VAD speech_started triggers immediate barge-in flush
    openaiSock.serverSendJson({ type: 'input_audio_buffer.speech_started' })
    expect(events.some((e) => e.type === 'interrupted')).toBe(true)

    // Function call round-trip
    openaiSock.serverSendJson({
      type: 'response.function_call_arguments.done',
      call_id: 'call_ws_1',
      name: 'web_search',
      arguments: JSON.stringify({ query: 'OpenAI Realtime GA' }),
    })
    await vi.waitFor(() => {
      expect(executeTool).toHaveBeenCalledWith(
        'web_search',
        { query: 'OpenAI Realtime GA' },
        expect.objectContaining({ sessionId: 'sess-openai-1' }),
      )
      expect(openaiSock.sent.some((m) => m.type === 'conversation.item.create')).toBe(true)
      expect(openaiSock.sent.some((m) => m.type === 'response.create')).toBe(true)
    })

    // Assistant transcript finishes BEFORE async user gpt-transcribe completes (out-of-order!)
    openaiSock.serverSendJson({
      type: 'response.output_audio_transcript.done',
      item_id: 'item_asst_1',
      transcript: '我已经查到了最新 Realtime GA 文档。',
    })
    openaiSock.serverSendJson({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_user_1',
      transcript: '帮我查一下 OpenAI Realtime 文档',
    })

    await vi.waitFor(() => {
      expect(
        events.some(
          (e) =>
            e.type === 'turn_sealed'
            && e.userText === '帮我查一下 OpenAI Realtime 文档'
            && e.assistantText === '我已经查到了最新 Realtime GA 文档。',
        ),
      ).toBe(true)
    })
    expect(persistedTurns).toHaveLength(0)

    // Manual interrupt sends response.cancel
    expect(manager.interruptSession(started.callId!)).toBe(true)
    expect(openaiSock.sent.some((m) => m.type === 'response.cancel')).toBe(true)

    await manager.shutdownAll()
    expect(openaiSock.closed).toBe(true)
    expect(persistedTurns).toEqual([
      {
        userText: '帮我查一下 OpenAI Realtime 文档',
        assistantText: '我已经查到了最新 Realtime GA 文档。',
        modelId: 'gpt-realtime-2.1',
      },
    ])
  })

  it('enables near_field noise reduction, gates trailing mic noise on end_voice_call, pairs late user transcripts, and closes cleanly', async () => {
    const events: LiveVoiceEventDto[] = []
    const persistedTurns: Array<{ userText: string; assistantText: string }> = []
    const wsHarness = createAutoHandshakeWebSocketHarness()
    const config = createOpenAiLiveConfig({ apiKey: 'sk-openai-live-hangup' })

    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession(
      { sessionId: 'sess-hangup-openai' },
      {
        configSnapshot: config,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        persistTurn: async (turn) => {
          persistedTurns.push({ userText: turn.userText, assistantText: turn.assistantText })
          return true
        },
        onEvent: (event) => events.push(event),
      },
    )

    expect(started.ok).toBe(true)
    const sock = wsHarness.sockets[0]!
    const sessionUpdate = sock.sent[0] as { session: { audio: { input: Record<string, unknown> }; tools: Array<{ name: string }> } }
    expect(sessionUpdate.session.audio.input.noise_reduction).toEqual({ type: 'near_field' })
    expect(sessionUpdate.session.tools.some((t) => t.name === 'end_voice_call')).toBe(true)

    // Unpaired ambient noise response with empty user transcript is dropped on close rather than writing "（语音输入）"
    sock.serverSendJson({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'noise_item',
      transcript: '   ',
    })

    // User says goodbye; assistant speaks farewell + invokes end_voice_call in the same response
    sock.serverSendJson({ type: 'response.created', response: { id: 'resp_bye' } })
    sock.serverSendJson({
      type: 'response.output_audio.delta',
      delta: 'BBBB',
    })
    sock.serverSendJson({
      type: 'response.output_audio_transcript.done',
      item_id: 'asst_bye',
      transcript: '好的，测试顺利就太棒了，再见啦！',
    })
    sock.serverSendJson({
      type: 'response.function_call_arguments.done',
      call_id: 'call_end_1',
      name: 'end_voice_call',
      arguments: JSON.stringify({ reason: 'user_said_goodbye' }),
    })

    // Trailing mic chunks after end_voice_call are immediately ignored so VAD cannot re-trigger
    const sentCountAfterTool = sock.sent.length
    manager.sendAudioChunk({
      callId: started.callId!,
      pcmBase64: 'CCCC',
      sampleRate: 24_000,
    })
    expect(sock.sent.slice(sentCountAfterTool).some((m) => m.type === 'input_audio_buffer.append')).toBe(false)

    // response.done arrives slightly BEFORE async user gpt-transcribe completes
    sock.serverSendJson({ type: 'response.done', response: { id: 'resp_bye' } })
    expect(sock.closed).toBe(false)

    sock.serverSendJson({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'user_bye',
      transcript: '好，那就先这样子，我挂掉了。',
    })

    await vi.waitFor(() => {
      expect(sock.closed).toBe(true)
      expect(persistedTurns).toHaveLength(1)
    })

    expect(persistedTurns[0]).toEqual({
      userText: '好，那就先这样子，我挂掉了。',
      assistantText: '好的，测试顺利就太棒了，再见啦！',
    })
    expect(events.some((e) => e.type === 'remote_hangup_requested' && e.reason === 'user_said_goodbye')).toBe(true)
    expect(sock.sent.some((m) => m.type === 'session.close')).toBe(true)
  })

  it('maps default gemini-3.5-transcribe to gemini-3.5-transcribe-live in dictation mode, uppercases proto tool schema types, resets state on goAway resume, and guards interrupt()', async () => {
    const events: LiveVoiceEventDto[] = []
    const wsHarness = createAutoHandshakeWebSocketHarness()
    const config = createGoogleLiveConfig({
      apiKey: 'AIza-gemini-live-p1',
      speechToText: {
        execution: 'google',
        streaming: true,
        googleModel: 'gemini-3.5-transcribe',
        recognitionLanguage: 'zh-TW',
      },
    })
    const manager = new LiveVoiceSessionManager()

    // P1-12 + P0-4 + P1-14: dictation maps gemini-3.5-transcribe -> gemini-3.5-transcribe-live, zh-TW -> [], interrupt() is a no-op
    const dictation = await manager.startSession(
      { mode: 'dictation', sessionId: 'sess-dictation-map' },
      {
        configSnapshot: config,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        persistTurn: async () => true,
        onEvent: (event) => events.push(event),
      },
    )
    expect(dictation.ok).toBe(true)
    expect(dictation.model).toBe('gemini-3.5-transcribe-live')
    const dictationSock = wsHarness.sockets[0]!
    expect((dictationSock.sent[0]?.setup as Record<string, unknown>).inputAudioTranscription).toEqual({
      languageCodes: [],
    })
    const sentBeforeInterrupt = dictationSock.sent.length
    manager.interruptSession(dictation.callId!)
    expect(dictationSock.sent.length).toBe(sentBeforeInterrupt)
    await manager.stopSession(dictation.callId!)

    // P1-11 + P1-13 + P1-14: conversation setup uppercases Schema.Type, idle interrupt skips wire clientContent, goAway resume resets mid-turn state
    const conv = await manager.startSession(
      { sessionId: 'sess-live-p1' },
      {
        configSnapshot: config,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        persistTurn: async () => true,
        onEvent: (event) => events.push(event),
      },
    )
    expect(conv.ok).toBe(true)
    const convSock1 = wsHarness.sockets[1]!
    const setupTools = ((convSock1.sent[0]?.setup as Record<string, unknown>).tools as Array<{ functionDeclarations: Array<{ parameters: { type: string; properties?: Record<string, { type: string }> } }> }>)[0]!.functionDeclarations
    expect(setupTools[0]!.parameters.type).toBe('OBJECT')
    for (const prop of Object.values(setupTools[0]!.parameters.properties ?? {})) {
      expect(prop.type).toBe(prop.type.toUpperCase())
    }

    // Idle interrupt must NOT send clientContent: { turns: [], turnComplete: true }
    const sentWhenIdle = convSock1.sent.length
    manager.interruptSession(conv.callId!)
    expect(convSock1.sent.length).toBe(sentWhenIdle)

    // Mid-turn goAway resumption must reset activeModelTurn, emit interrupted + listening, and flush queued updates
    convSock1.serverSendJson({ sessionResumptionUpdate: { resumable: true, newHandle: 'resume-handle-1' } })
    convSock1.serverSendJson({
      serverContent: {
        modelTurn: { parts: [{ inlineData: { mimeType: 'audio/pcm;rate=24000', data: Buffer.alloc(64).toString('base64') } }] },
      },
    })
    manager.pushSessionUpdate('sess-live-p1', {
      kind: 'completed',
      status: 'completed',
      summary: '后台任务已完成',
      triggerVoiceResponse: true,
    })
    // Queued while activeModelTurn is true
    expect(convSock1.sent.some(msg => 'clientContent' in msg)).toBe(false)
    convSock1.serverSendJson({ goAway: { timeLeft: '5s' } })
    await new Promise(resolve => setTimeout(resolve, 20))
    const convSock2 = wsHarness.sockets[2]!
    expect(convSock2).toBeDefined()
    expect(events).toContainEqual({ type: 'interrupted', callId: conv.callId })
    expect(convSock2.sent.some(msg => 'clientContent' in msg)).toBe(true)
    await manager.stopSession(conv.callId!)
  })

  it('ignores stale persisted live/stt models in auto mode (uses gemini-4-live and gemini-transcribe-live-1) while respecting explicit google pinning', async () => {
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
    expect(autoLive.model).toBe('gemini-4-live')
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
})
