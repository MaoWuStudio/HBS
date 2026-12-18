// SPDX-License-Identifier: MPL-2.0
import {
  bothProviders,
  createAutoHandshakeWebSocketHarness,
  createGoogleLiveConfig,
  createMockWebSocketHarness,
  installLiveVoiceCleanup,
  startDictation,
  withIsolatedVoiceDatabase,
} from './test-support/live-voice-harness'
import { describe, expect, it, vi } from 'vitest'
import { PROVISIONAL_SESSION_METADATA_KEY } from '@shared/chat/provisionalSessionLifecycle'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import {
  LIVE_VOICE_CALL_TURN_METADATA_KEY,
  type LiveVoiceEventDto,
} from '@shared/contracts/voiceRouting'
import type { AppConfig } from '../config/config-store'
import {
  getDb,
  getMessagePage,
  getSessionMetadata,
} from '../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY } from '../persistence/database/hbs-harness-core-session-profile'
import { createMainOwnedSession } from '../persistence/main-owned-session-service'
import { projectRendererMessagePage } from '../persistence/renderer-message-page-read-model'
import { tryAcquireMainSessionOperation } from '../session-operations/main-session-operation-admission'
import {
  defaultPersistLiveVoiceTurn,
  LiveVoiceSessionManager,
} from './live-voice-session-service'

describe('LiveVoiceSessionManager dictation streaming and canonical SQLite turn persistence', () => {
  installLiveVoiceCleanup()

  it('separates interleaved deltas, waits for every committed item past 160ms and commits only once', async () => {
    const { manager, events, sock, callId, send, receive } = await startDictation('openai')
    expect(send()).toBe(true)
    const delta = (item_id: string, text: string, event_id: string) =>
      receive({ type: 'conversation.item.input_audio_transcription.delta', item_id, delta: text, event_id })
    const done = (item_id: string, transcript: string) =>
      receive({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript })
    const commit = (item_id: string, previous_item_id: string | null) =>
      receive({ type: 'input_audio_buffer.committed', item_id, previous_item_id })
    delta('second', '测试', '1')
    delta('first', '请', '2')
    delta('second', '测试', '1')
    delta('first', '先', '3')
    expect(events.filter(e => e.type === 'transcript').map(e => e.text)).toEqual(['测试', '请', '请先'])
    commit('first', null)
    send()
    const onFinish = vi.fn()
    const result = manager.finishDictation(callId).then(onFinish)
    const repeat = manager.finishDictation(callId)
    expect(send()).toBe(false)
    expect(sock.sent.filter(p => p.type === 'input_audio_buffer.commit')).toHaveLength(1)
    expect(sock.sent.filter(p => p.type === 'input_audio_buffer.append')).toHaveLength(2)
    done('second', '测试。')
    commit('second', 'first')
    done('second', '测试。')
    await new Promise(resolve => setTimeout(resolve, 185))
    expect(onFinish).not.toHaveBeenCalled()
    done('first', '请先')
    await result
    expect(onFinish).toHaveBeenCalledWith(expect.objectContaining({ status: 'complete', text: '请先测试。' }))
    expect(await repeat).toMatchObject({ status: 'complete', text: '请先测试。' })
    expect(events.filter(e => e.type === 'transcript' && e.itemId === 'second' && e.final)
      .every(e => e.type === 'transcript' && e.text === '测试。')).toBe(true)
    await manager.stopSession(callId)
  })

  it('orders late English item receipts, honors corrected text and suppresses duplicate completions', async () => {
    const { manager, callId, send, receive, events } = await startDictation('openai')
    send()
    const result = manager.finishDictation(callId)
    receive({ type: 'input_audio_buffer.committed', item_id: 'b', previous_item_id: 'a' })
    receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'b', transcript: 'town' })
    receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'b', transcript: 'world' })
    receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'b', transcript: 'world' })
    receive({ type: 'input_audio_buffer.committed', item_id: 'a', previous_item_id: null })
    receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'a', transcript: 'Hello,' })
    expect(await result).toMatchObject({ status: 'complete', text: 'Hello, world', revisions: ['town'] })
    expect(events.filter(e => e.type === 'transcript' && e.itemId === 'b')).toHaveLength(2)
    await manager.stopSession(callId)
  })

  it('keeps Google snapshots, recovers a superseded spelling and waits for transcription after manual activity end', async () => {
    const { manager, events, sock, executeTool, callId, send, receive } = await startDictation('google')
    send()
    send()
    receive({ toolCall: { functionCalls: [{ id: 'call', name: 'read_workspace_file', args: {} }] } })
    for (const text of ['鸿文智读', '弘文智读', '宏文智读']) {
      receive({ serverContent: { interimInputTranscription: { text } } })
    }
    const result = manager.finishDictation(callId)
    expect(sock.sent.filter(p => p.realtimeInput).map(p => Object.keys(p.realtimeInput as object)[0]))
      .toEqual(['activityStart', 'audio', 'audio', 'activityEnd'])
    receive({ serverContent: { turnComplete: true, interactionStatus: 'IDLE' } })
    receive({
      server_content: {
        input_transcription: {
          text: '宏文制读',
          start_offset: '0.025s',
          end_offset: '1.200s',
          finished: true,
        },
      },
    })
    expect(await result).toMatchObject({
      status: 'complete',
      text: '宏文制读',
      revisions: ['鸿文智读', '弘文智读', '宏文智读'],
    })
    expect(events.filter(e => e.type === 'transcript').at(-1)).toMatchObject({
      final: true,
      revision: 4,
      startMs: 25,
      endMs: 1200,
      text: '宏文制读',
    })
    expect(executeTool).not.toHaveBeenCalled()
    expect(events.some(e => e.type === 'turn_sealed' || e.type === 'tool_call')).toBe(false)
    await manager.stopSession(callId)
  })

  it.each(['cancel', 'disconnect', 'empty', 'missing-id', 'failed'] as const)('never promotes incomplete audio on %s', async failure => {
    const { manager, sock, callId, send, receive, events } = await startDictation('openai')
    send()
    receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'a', delta: '暂时' })
    const result = manager.finishDictation(callId)
    receive({ type: 'input_audio_buffer.committed', item_id: 'a', previous_item_id: null })
    if (failure === 'cancel') await manager.stopSession(callId)
    if (failure === 'disconnect') sock.callbacks.closed(1000, '')
    if (failure === 'empty') receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'a', transcript: '' })
    if (failure === 'missing-id') receive({ type: 'conversation.item.input_audio_transcription.completed', transcript: '新的文字' })
    if (failure === 'failed') receive({ type: 'conversation.item.input_audio_transcription.failed', item_id: 'a' })
    expect(await result).toMatchObject({ status: failure === 'cancel' ? 'cancelled' : 'unknown', text: '暂时' })
    const count = events.length
    receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'a', transcript: '新的文字' })
    expect(events).toHaveLength(count)
    await manager.stopSession(callId)
  })

  it('binds each composer to its own stream, withholding terms from private and stale targets', async () => {
    const { manager, callId, send, receive } = await startDictation('openai')
    send()
    const result = manager.finishDictation(callId)
    const harness = createMockWebSocketHarness((sock, payload) => {
      if (payload.setup) sock.serverSendJson({ setupComplete: {} })
    })
    const configSnapshot: AppConfig = {
      ...bothProviders,
      voiceSettings: { speechToText: { execution: 'google', vocabulary: ['保密词'] } },
    }
    for (const target of [{ privateInput: true }, { sessionId: 'expired', workspacePath: 'not-registered' }]) {
      const started = await manager.startSession({ mode: 'dictation', ...target }, {
        configSnapshot,
        connectWebSocket: harness.connectWebSocket,
        readSessionMetadata: () => null,
      })
      expect(started.ok).toBe(true)
      expect(JSON.stringify(harness.sockets.at(-1)?.sent)).not.toContain('保密词')
      await manager.stopSession(started.callId!)
    }
    receive({ type: 'input_audio_buffer.committed', item_id: 'a' })
    receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'a', transcript: '独立' })
    expect(await result).toMatchObject({ status: 'complete', text: '独立' })
    await manager.stopSession(callId)
  })

  it('distinguishes absence of input from an unconfirmed transport result', async () => {
    const { manager, sock, callId } = await startDictation('openai')
    expect(await manager.finishDictation(callId)).toMatchObject({ status: 'unknown', reason: 'no_audio', text: '' })
    expect(sock.sent.some(p => p.type === 'input_audio_buffer.commit')).toBe(false)
    await manager.stopSession(callId)
    expect(await manager.finishDictation(callId)).toMatchObject({ status: 'unknown', reason: 'not_active' })
  })

  it('runs transcription-only dictation sessions with manual commit, 16k->24k resampling, and zero SQLite turn persistence', async () => {
    const events: LiveVoiceEventDto[] = []
    const persistedTurns: unknown[] = []
    const wsHarness = createAutoHandshakeWebSocketHarness()

    const config: AppConfig = {
      activeMode: 'api',
      providers: {
        openai: {
          apiKey: 'sk-openai-dictation',
          baseUrl: 'https://api.openai.com/v1',
        },
      },
      voiceSettings: {
        speechToText: {
          execution: 'openai',
          streaming: true,
          openaiModel: 'gpt-transcribe',
        },
      },
    }

    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession(
      { mode: 'dictation', sessionId: 'sess-dictation-1' },
      {
        configSnapshot: config,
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
    expect(started.channelId).toBe('openai')
    expect(started.model).toBe('gpt-transcribe')

    const sock = wsHarness.sockets[0]!
    const sessionUpdate = sock.sent[0] as { type: string; session: Record<string, unknown> }
    expect(sessionUpdate.type).toBe('session.update')
    expect(sessionUpdate.session.tools).toBeUndefined()
    expect(sessionUpdate.session.truncation).toBeUndefined()
    const audioInput = (sessionUpdate.session.audio as { input: Record<string, unknown> }).input
    expect(audioInput.transcription).toEqual({ model: 'gpt-transcribe' })
    expect(sock.url).toContain('?intent=transcription')
    expect(sessionUpdate.session.type).toBe('transcription')
    expect(audioInput.turn_detection).toBeNull()

    // 16kHz PCM chunk from mic is resampled to 24kHz for OpenAI Realtime input_audio_buffer.append
    const rawPcm16k = Buffer.alloc(160 * 2, 0).toString('base64')
    expect(
      manager.sendAudioChunk({
        callId: started.callId!,
        pcmBase64: rawPcm16k,
        sampleRate: 16_000,
      }),
    ).toBe(true)
    const appendMsg = sock.sent.find((m) => m.type === 'input_audio_buffer.append') as { audio: string } | undefined
    expect(appendMsg).toBeDefined()
    expect(Buffer.from(appendMsg!.audio, 'base64').byteLength).toBe(240 * 2)

    // Streaming user transcript events flow through, while accidental output audio/transcripts are suppressed and nothing persists to SQLite
    sock.serverSendJson({
      type: 'conversation.item.input_audio_transcription.delta',
      item_id: 'dict_item_1',
      delta: '正在流式',
    })
    sock.serverSendJson({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'dict_item_1',
      transcript: '正在流式输入语音文字。',
    })
    sock.serverSendJson({
      type: 'response.output_audio.delta',
      delta: 'AAAA',
    })

    expect(events.some((e) => e.type === 'transcript' && e.role === 'user' && e.text === '正在流式' && !e.final)).toBe(true)
    expect(
      events.some((e) => e.type === 'transcript' && e.role === 'user' && e.text === '正在流式输入语音文字。' && e.final),
    ).toBe(true)
    expect(events.some((e) => e.type === 'audio_out')).toBe(false)
    expect(persistedTurns).toHaveLength(0)

    await manager.stopSession(started.callId!)
    expect(sock.closed).toBe(true)
  })

  it('records one content-free ASR usage fact per submitted capture, never per chunk or repeated finish', async () => {
    await withIsolatedVoiceDatabase('live-dictation-ledger-', async () => {
      const facts = () => getDb().prepare("SELECT * FROM agent_usage_facts WHERE operation = 'dictation_stream'").all()
      const { manager, callId, send, receive } = await startDictation('openai')
      expect(facts()).toEqual([])
      send()
      send()
      expect(facts()).toMatchObject([{ status: 'running', requests: 1, provider: 'openai' }])
      const finished = manager.finishDictation(callId)
      receive({ type: 'input_audio_buffer.committed', item_id: 'a' })
      receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'a', transcript: '仅供听写' })
      expect(await finished).toEqual(await manager.finishDictation(callId))
      await manager.stopSession(callId)
      expect(facts()).toMatchObject([{ status: 'complete', requests: 1, inputTokens: null }])
      expect(JSON.stringify(facts())).not.toMatch(/仅供听写|AQADAA==/u)
    })
  })

  it('persists spoken user and assistant turns into canonical core_v1 SQLite storage and clears provisional draft state', async () => {
    await withIsolatedVoiceDatabase('live-voice-sqlite-', async () => {
      const created = createMainOwnedSession({
        title: '实时语音通话',
        provisional: true,
      })
      const sessionId = created.id
      expect(getSessionMetadata(sessionId)?.[PROVISIONAL_SESSION_METADATA_KEY]).toBeDefined()

      const committed = await defaultPersistLiveVoiceTurn({
        sessionId,
        userText: '你好，现在走的是 Vertex Live 吗？',
        assistantText: '是的，当前正在通过 Google Vertex AI Live 全双工通道与你通话。',
        modelId: 'gemini-3.8-live',
        providerLabel: 'Google Vertex AI Live',
      })
      expect(committed).toBe(true)

      const updatedMeta = getSessionMetadata(sessionId)
      expect(updatedMeta?.[PROVISIONAL_SESSION_METADATA_KEY]).toBeUndefined()
      expect(updatedMeta?.[HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY]).toBe('core_v1')

      const page = getMessagePage({ sessionId, limit: 20 })
      expect(page.messages).toHaveLength(2)
      expect(page.messages[0]?.role).toBe('user')
      expect(page.messages[0]?.content).toBe('你好，现在走的是 Vertex Live 吗？')
      expect(page.messages[1]?.role).toBe('assistant')
      expect(page.messages[1]?.content).toBe('是的，当前正在通过 Google Vertex AI Live 全双工通道与你通话。')

      // Empty or noise-only half-turns must never fabricate placeholder ghost messages.
      expect(
        await defaultPersistLiveVoiceTurn({
          sessionId,
          userText: '',
          assistantText: '嗯，我还在这儿呢。',
          modelId: 'gemini-3.8-live',
          providerLabel: 'Google Vertex AI Live',
        }),
      ).toBe(false)
      expect(getMessagePage({ sessionId, limit: 20 }).messages).toHaveLength(2)
    })
  })

  it('waits for an active chat_dispatch session operation lease before committing casual spoken turns to SQLite', async () => {
    await withIsolatedVoiceDatabase('live-voice-sqlite-lease-', async () => {
      const created = createMainOwnedSession({ title: '并发租约测试', provisional: false })
      const sessionId = created.id

      const held = tryAcquireMainSessionOperation({
        sessionId,
        owner: 'chat_dispatch',
      })
      expect(held.ok).toBe(true)
      if (!held.ok) throw new Error('Expected lease acquisition')

      let settled = false
      const persistPromise = defaultPersistLiveVoiceTurn({
        sessionId,
        userText: '还在跑吗？',
        assistantText: '后台还在执行重构，请稍等。',
        modelId: 'gpt-realtime-2.1',
        providerLabel: 'OpenAI Realtime',
        liveVoiceCallTurn: {
          schemaVersion: 1,
          callId: 'live-call-meta-1',
          turnIndex: 2,
          callStartedAt: 1_700_000_123_000,
          channelBadge: 'OpenAI Realtime · gpt-realtime-2.1 · marin',
        },
      }).then((res) => {
        settled = true
        return res
      })

      await new Promise((r) => setTimeout(r, 30))
      expect(settled).toBe(false)

      held.lease.release()
      const committed = await persistPromise
      expect(committed).toBe(true)
      const dbPage = getMessagePage({ sessionId, limit: 10 })
      expect(dbPage.messages).toHaveLength(2)
      const projected = projectRendererMessagePage(sessionId, dbPage)
      expect(projected.messages[0]?.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY]).toEqual({
        schemaVersion: 1,
        callId: 'live-call-meta-1',
        turnIndex: 2,
        callStartedAt: 1_700_000_123_000,
        channelBadge: 'OpenAI Realtime · gpt-realtime-2.1 · marin',
      })
      expect(projected.messages[1]?.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY]).toEqual({
        schemaVersion: 1,
        callId: 'live-call-meta-1',
        turnIndex: 2,
        callStartedAt: 1_700_000_123_000,
        channelBadge: 'OpenAI Realtime · gpt-realtime-2.1 · marin',
      })
    })
  })

  it('configures gemini-3.5-transcribe-live with TEXT modality + languageCodes/customVocabulary and omits FunctionResponse.scheduling on gemini-3.8-live-extended-thinking', async () => {
    const events: LiveVoiceEventDto[] = []
    const wsHarness = createAutoHandshakeWebSocketHarness()
    const config = createGoogleLiveConfig({
      apiKey: 'AIza-gemini-live-asr',
      googleModel: 'gemini-3.8-live-extended-thinking',
      speechToText: {
        execution: 'google',
        streaming: true,
        googleModel: 'gemini-3.5-transcribe-live',
        recognitionLanguage: 'zh-CN',
        vocabulary: ['鸿宝书', 'PromptEnvelope'],
      },
    })

    const manager = new LiveVoiceSessionManager()
    const dictationStarted = await manager.startSession(
      { mode: 'dictation', sessionId: 'sess-gemini-transcribe-live' },
      {
        configSnapshot: config,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        persistTurn: async () => true,
        onEvent: (event) => events.push(event),
      },
    )
    expect(dictationStarted.ok).toBe(true)
    expect(dictationStarted.model).toBe('gemini-3.5-transcribe-live')

    const dictationSock = wsHarness.sockets[0]!
    expect(dictationSock.sent[0]).toEqual({
      setup: {
        model: 'models/gemini-3.5-transcribe-live',
        realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
        generationConfig: {
          responseModalities: ['TEXT'],
        },
        inputAudioTranscription: {
          languageCodes: ['cmn-Hans-CN'],
          customVocabulary: ['鸿宝书', 'PromptEnvelope'],
        },
      },
    })

    dictationSock.serverSendJson({
      serverContent: {
        interimInputTranscription: { text: '正在测试鸿宝' },
      },
    })
    dictationSock.serverSendJson({
      serverContent: {
        inputTranscription: { text: '正在测试鸿宝书 PromptEnvelope 听写。' },
      },
    })
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'transcript',
        role: 'user',
        text: '正在测试鸿宝',
        final: false,
      }),
    )
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'transcript',
        role: 'user',
        text: '正在测试鸿宝书 PromptEnvelope 听写。',
        final: true,
      }),
    )
    await manager.stopSession(dictationStarted.callId!)

    const thinkingStarted = await manager.startSession(
      { sessionId: 'sess-gemini-ext-thinking' },
      {
        configSnapshot: config,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        persistTurn: async () => true,
      },
    )
    expect(thinkingStarted.ok).toBe(true)
    const thinkingSock = wsHarness.sockets[1]!
    const thinkingSetup = thinkingSock.sent[0]?.setup as Record<string, unknown>
    expect((thinkingSetup.generationConfig as Record<string, unknown>).thinkingConfig).toEqual({
      thinkingLevel: 'LOW',
    })
    expect(thinkingSetup.inputAudioTranscription).toEqual({
      customVocabulary: ['鸿宝书', 'PromptEnvelope'],
    })

    thinkingSock.serverSendJson({
      toolCall: {
        functionCalls: [{ id: 'fc-ext-1', name: 'remain_silent', args: {} }],
      },
    })
    await vi.waitFor(() => {
      expect(thinkingSock.sent.some((m) => 'toolResponse' in m)).toBe(true)
    })
    const extToolResp = thinkingSock.sent.find((m) => 'toolResponse' in m) as {
      toolResponse: { functionResponses: Array<Record<string, unknown>> }
    }
    expect(extToolResp.toolResponse.functionResponses[0]).toEqual({
      id: 'fc-ext-1',
      name: 'remain_silent',
      response: { result: { ok: true, silent: true } },
    })
    expect(extToolResp.toolResponse.functionResponses[0]).not.toHaveProperty('scheduling')
    await manager.stopSession(thinkingStarted.callId!)
  })

  it('checks Vertex regions before opening a socket and limits Transcribe Live 1 to dictation', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const configSnapshot = createGoogleLiveConfig({
      speechToText: { execution: 'google', channelId: 'google-vertex', streaming: true },
    })
    configSnapshot.providers['google-vertex'] = { apiKey: 'AQ.cloud', baseUrl: googleVertexBaseUrl('hbs-test') }
    const deps = { configSnapshot, connectWebSocket: ws.connectWebSocket, fetchImpl: vi.fn() }
    expect(await manager.startSession({ mode: 'dictation' }, deps))
      .toMatchObject({ ok: false, reasonCode: 'voice_stt_vertex_location_unsupported' })
    expect(await manager.startSession({ model: 'gemini-transcribe-live-1' }, deps))
      .toMatchObject({ ok: false, reasonCode: 'live_voice_unsupported_model' })
    expect(ws.sockets).toHaveLength(0)
    expect(deps.fetchImpl).not.toHaveBeenCalled()
    configSnapshot.providers['google-vertex'] = { keyRotationMode: 'round_robin', apiKeys: ['global', 'eu'].map(id => ({
      id, name: id, apiKey: `AQ.${id}`, enabled: true, baseUrl: googleVertexBaseUrl('hbs-test', id),
    })) }
    const started = await manager.startSession({ mode: 'dictation' }, deps)
    expect(started).toMatchObject({ ok: true, channelId: 'google-vertex', model: 'gemini-transcribe-live-1' })
    expect(ws.sockets).toHaveLength(1)
    expect(ws.sockets[0]?.url).toContain('wss://aiplatform.eu.rep.googleapis.com/')
    expect(ws.sockets[0]?.sent[0]).toMatchObject({ setup: {
      model: 'projects/hbs-test/locations/eu/publishers/google/models/gemini-transcribe-live-1',
      generationConfig: { responseModalities: ['TEXT'] },
    } })
    await manager.stopSession(started.callId!)
  })

  it('maps gemini-transcribe-1 to gemini-transcribe-live-1 in dictation mode with TEXT modality and audio transcription config', async () => {
    const events: LiveVoiceEventDto[] = []
    const wsHarness = createAutoHandshakeWebSocketHarness()
    const config = createGoogleLiveConfig({
      apiKey: 'AIza-gemini-transcribe-1',
      speechToText: {
        execution: 'google',
        streaming: true,
        googleModel: 'gemini-transcribe-1',
        recognitionLanguage: 'zh-CN',
        vocabulary: ['鸿宝书'],
      },
    })
    const manager = new LiveVoiceSessionManager()

    const dictation = await manager.startSession(
      { mode: 'dictation', sessionId: 'sess-transcribe-1-map' },
      {
        configSnapshot: config,
        connectWebSocket: wsHarness.connectWebSocket,
        readSessionMetadata: () => ({}),
        persistTurn: async () => true,
        onEvent: (event) => events.push(event),
      },
    )
    expect(dictation.ok).toBe(true)
    expect(dictation.model).toBe('gemini-transcribe-live-1')
    expect(wsHarness.sockets[0]?.sent[0]).toEqual({
      setup: {
        model: 'models/gemini-transcribe-live-1',
        realtimeInputConfig: { automaticActivityDetection: { disabled: true } },
        generationConfig: {
          responseModalities: ['TEXT'],
        },
        inputAudioTranscription: {
          languageCodes: ['cmn-Hans-CN'],
          customVocabulary: ['鸿宝书'],
        },
      },
    })
    await manager.stopSession(dictation.callId!)
  })
})
