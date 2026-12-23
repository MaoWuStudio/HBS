// SPDX-License-Identifier: MPL-2.0
import {
  bothProviders,
  createAutoHandshakeWebSocketHarness,
  createGoogleLiveConfig,
  createMockWebSocketHarness,
  createOpenAiLiveConfig,
  installLiveVoiceCleanup,
  startDictation,
  withIsolatedVoiceDatabase,
} from './test-support/live-voice-harness'
import { describe, expect, it, vi } from 'vitest'
import { LiveRecordingClock } from './live-recording-clock'
import { checkpointVoiceTranscript, recallVoiceHistory } from './live-voice-history'
import { LivePerceptionCoordinator } from './live-perception-coordinator'
import { finalizeMainOwnedSessionDraft } from '../persistence/main-owned-session-state-service'
import { PROVISIONAL_SESSION_METADATA_KEY } from '@shared/chat/provisionalSessionLifecycle'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import {
  LIVE_VOICE_CALL_TURN_METADATA_KEY,
  readStoredLiveVoiceTurnMetadata,
  type LiveVoiceEventDto,
} from '@shared/contracts/voiceRouting'
import type { AppConfig } from '../config/config-store'
import {
  getDb,
  getMessagePage,
  getSessionById,
  getSessionMetadata,
} from '../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE_METADATA_KEY } from '../persistence/database/hbs-harness-core-session-profile'
import { createMainOwnedSession } from '../persistence/main-owned-session-service'
import { projectRendererMessagePage } from '../persistence/renderer-message-page-read-model'
import { readSessionCacheUsageInDatabase } from '../persistence/session-cache-usage-read-model'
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
      expect(getSessionById(sessionId)?.title).toBe('实时语音通话')

      // Provisional draft created with default title '新对话' is renamed from the first spoken user turn
      const draft = createMainOwnedSession({
        title: '新对话',
        provisional: true,
      })
      expect(
        await defaultPersistLiveVoiceTurn({
          sessionId: draft.id,
          userText: '帮我梳理一下今天需要处理的邮件',
          assistantText: '好的，我马上帮你整理。',
          modelId: 'gpt-live-1.2',
          providerLabel: 'OpenAI Realtime',
        }),
      ).toBe(true)
      expect(getSessionMetadata(draft.id)?.[PROVISIONAL_SESSION_METADATA_KEY]).toBeUndefined()
      expect(getSessionById(draft.id)?.title).toBe('帮我梳理一下今天需要处理的邮件')
    })
  })

  it.each([false, true])('adopts a screen-share draft once at hangup and respects earlier adoption (%s)', async alreadyAdopted => {
    await withIsolatedVoiceDatabase('live-share-draft-', async () => {
      const created = createMainOwnedSession({ title: '新对话', provisional: true })
      if (!created.provisional) throw new Error('draft unavailable')
      const sessionId = created.id
      const perception = new LivePerceptionCoordinator()
      const manager = new LiveVoiceSessionManager(perception)
      const events: LiveVoiceEventDto[] = []
      const observed: unknown[] = []
      const { callId } = await manager.startSession({ sessionId }, {
        configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }),
        fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
        onEvent(event) {
          events.push(event)
          if (event.type === 'turn_sealed') observed.push(getSessionMetadata(sessionId)?.[PROVISIONAL_SESSION_METADATA_KEY])
        },
      })
      if (!callId) throw new Error('call unavailable')
      const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event })
      try {
        await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
        await send({ type: 'session.started' })
        perception.authorizeSource(callId, { sourceKind: 'screen', monitorId: 'monitor:primary' })
        expect(perception.tap({ callId, frame: { sourceKind: 'screen', width: 5, height: 5, capturedAt: 1,
          mimeType: 'image/jpeg', data: '/9j/' } })).toBe(true)
        expect(getSessionMetadata(sessionId)?.[PROVISIONAL_SESSION_METADATA_KEY]).toBeDefined()
        if (alreadyAdopted) {
          finalizeMainOwnedSessionDraft({ sessionId, provisionalOwnerToken: created.provisionalOwnerToken,
            title: '已有标题', taskDescription: '已有任务' })
        }
        await send({ type: 'session.input_transcript.delta', delta: '帮我看一下画面' })
        await send({ type: 'session.output_transcript.delta', delta: '看到了。' })
        await manager.stopSession(callId)
        await vi.waitFor(() => expect(events.some(event => event.type === 'turn_persisted')).toBe(true))
        expect(observed).toEqual([undefined])
        expect(getSessionById(sessionId)?.title).toBe(alreadyAdopted ? '已有标题' : '帮我看一下画面')
        expect(getSessionMetadata(sessionId)?.taskDescription).toBe(alreadyAdopted ? '已有任务' : '帮我看一下画面')
        expect(getMessagePage({ sessionId, limit: 20 }).messages.map(row => row.content)).toEqual(['帮我看一下画面', '看到了。'])
      } finally { await manager.shutdownAll() }
    })
  })

  it('preserves disputed captions for review without making them voice history or draft titles', async () => {
    await withIsolatedVoiceDatabase('live-late-caption-', async () => {
      const sessionId = createMainOwnedSession({ title: '新对话', provisional: false }).id
      const callId = 'live-late-caption'
      const late = { userText: '迟到的转写', assistantText: '再见。', unverifiedInput: true, callId, turnIndex: 0 }
      checkpointVoiceTranscript(sessionId, { type: 'turn_sealed', ...late })
      expect(recallVoiceHistory(sessionId, {}, callId)).toEqual([])
      expect(await defaultPersistLiveVoiceTurn({
        sessionId, userText: late.userText, assistantText: late.assistantText,
        modelId: 'gpt-live-1.2', providerLabel: 'OpenAI',
        liveVoiceCallTurn: { schemaVersion: 1, callId, turnIndex: 0, unverifiedInput: true },
      })).toBe(true)
      const rows = getMessagePage({ sessionId, limit: 10 }).messages
      expect(rows.map(row => row.content)).toEqual([late.userText, late.assistantText])
      expect(rows.every(row => readStoredLiveVoiceTurnMetadata(row.metadata)?.unverifiedInput)).toBe(true)
      expect(getSessionById(sessionId)?.title).not.toContain(late.userText)
      expect(recallVoiceHistory(sessionId, {})).toEqual([])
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

  it('keeps late WebRTC receipts on a sealed delegation and separates response IDs that share an item', async () => {
    await withIsolatedVoiceDatabase('live-late-usage-', async () => {
      const sessionId = createMainOwnedSession({ title: '用量归属', provisional: false }).id
      const manager = new LiveVoiceSessionManager()
      const persistTurn = vi.fn().mockResolvedValue(true)
      const { callId } = await manager.startSession({ sessionId }, {
        configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), persistTurn,
        sessionAgentBridge: { delegateTask: async () => ({ ok: true, delivery: 'started' }), cancelTask: vi.fn() },
        fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
      })
      const send = (event: unknown) => manager.handleMedia({ type: 'rtc', callId, event })
      try {
        await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
        await send({ type: 'session.started' })
        await send({ type: 'session.input_transcript.delta', delta: '整理文档' })
        await send({ type: 'session.delegation.created', delegation: { id: 'work', request: '整理文档' } })
        await send({ type: 'session.usage', response_id: 'one', item_id: 'same', usage: { input_tokens: 21 } })
        await send({ type: 'session.input_transcript.delta', delta: '进展如何' })
        await send({ type: 'session.output_transcript.delta', delta: '正在整理' })
        await send({ type: 'session.output_audio.done', response_id: 'two', item_id: 'same', usage: { input_tokens: 31 } })
        await send({ type: 'response.completed', response: { id: 'one', usage: { output_tokens: 5 } } })
        await manager.stopSession(callId!)
        expect(persistTurn.mock.calls.map(([turn]) => turn.liveVoiceCallTurn.usage)).toMatchObject([
          { inputTokens: 21, outputTokens: 5, responses: [{ responseId: 'one' }] },
          { inputTokens: 31, responses: [{ responseId: 'two' }] },
        ])
        const facts = getDb().prepare("SELECT inputTokens, outputTokens FROM agent_usage_facts WHERE capability='voice.live' ORDER BY inputTokens").all()
        expect(facts).toEqual([{ inputTokens: 21, outputTokens: 5 }, { inputTokens: 31, outputTokens: null }])
      } finally { await manager.shutdownAll() }
    })
  })

  it('maps a 16-minute recording across mute gaps, late lookups, missing clocks and reconnect', () => {
    const clock = new LiveRecordingClock(24000)
    // 20ms packets. A microphone disconnect inserts 40 seconds of local time at minute five.
    for (let end = 20; end <= 920_000; end += 20) {
      clock.append(480, end <= 300_000 ? end : end + 40_000)
    }
    expect(clock.locate(913_000, 'start')).toBe(953_000)
    expect(clock.locate(920_000, 'end')).toBe(960_000)
    expect(clock.locate(300_000, 'end')).toBe(300_000)
    expect(clock.locate(300_000, 'start')).toBe(340_000)
    expect(clock.locate(58_123, 'start')).toBe(58_123)
    expect(clock.locate(920_001, 'end')).toBeUndefined()
    clock.reset()
    clock.append(480, undefined)
    clock.append(480, 961_040)
    expect(clock.locate(0, 'start')).toBeUndefined()
    expect(clock.locate(20, 'start')).toBe(961_020)
    expect(clock.locate(NaN, 'end')).toBeUndefined()
  })

  it.each(['before', 'after'] as const)('keeps an empty STT final %s the reply off the following recording', async order => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const events: LiveVoiceEventDto[] = []
    const persisted: string[] = []
    const { callId } = await manager.startSession({ sessionId: 'empty-asr' }, {
      configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      onEvent: event => events.push(event),
      persistTurn: async turn => { persisted.push(turn.userText + '/' + turn.assistantText); return true },
    })
    const { serverSendJson: send } = ws.sockets[0]!
    const final = (item_id: string, transcript: string) =>
      send({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript })
    try {
      for (const [i, id] of ['a', 'b', 'c'].entries()) {
        manager.sendAudioChunk({ callId, pcmBase64: Buffer.alloc(4800).toString('base64'), sampleRate: 24000, recordingEndMs: 1100 + 9000 * i })
        send({ type: 'input_audio_buffer.speech_started', item_id: id, audio_start_ms: 100 * i })
        send({ type: 'input_audio_buffer.speech_stopped', item_id: id, audio_end_ms: 100 * i + 100 })
        if (id !== 'a') final(id, 'ask ' + id)
        else if (order === 'before') final(id, '')
        send({ type: 'response.created', response: { id } })
        send({ type: 'response.output_audio_transcript.done', item_id: 'reply-' + id, transcript: 'say ' + id })
        send({ type: 'response.done', response: { id } })
        if (id === 'a' && order === 'after') final(id, '')
      }
      final('a', 'corrected')
      expect(events.filter(e => e.type === 'turn_sealed')).toMatchObject([
        { turnIndex: 1, userText: 'ask b', assistantText: 'say b', recording: { playbackId: 2, user: { startMs: 10000, endMs: 10100 } } },
        { turnIndex: 2, userText: 'ask c', assistantText: 'say c', recording: { playbackId: 3 } },
        { turnIndex: 0, userText: 'corrected', assistantText: 'say a', recording: { playbackId: 1 } },
      ])
    } finally { await manager.shutdownAll() }
    expect(persisted).toEqual(['corrected/say a', 'ask b/say b', 'ask c/say c'])
  })

  it('routes a late output final and a multi-part correction by response and output item', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const events: LiveVoiceEventDto[] = []
    const persisted: string[] = []
    await manager.startSession({ sessionId: 'late-final' }, {
      configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      onEvent: event => events.push(event),
      persistTurn: async turn => { persisted.push(turn.userText + '/' + turn.assistantText); return true },
    })
    const { serverSendJson: send } = ws.sockets[0]!
    const start = (id: string) => {
      send({ type: 'input_audio_buffer.speech_started', item_id: id })
      send({ type: 'conversation.item.input_audio_transcription.completed', item_id: id, transcript: id })
      send({ type: 'response.created', response: { id } })
      send({ type: 'response.output_audio.delta', item_id: 'out-' + id, response_id: id, delta: 'AAAAAA==' })
    }
    const finish = (response_id: string, item_id: string, transcript?: string) =>
      send({ type: 'response.output_audio_transcript.done', response_id, item_id, transcript })
    try {
      start('a')
      send({ type: 'response.done', response: { id: 'a' } })
      start('b')
      send({ type: 'response.output_audio_transcript.delta', item_id: 'out-b', response_id: 'b', delta: 'first' })
      finish('a', 'out-a', 'late')
      finish('b', 'out-b')
      finish('b', 'out-b2', 'draft')
      finish('b', 'out-b2', 'second')
      expect(events.filter(e => e.type === 'turn_sealed')).toContainEqual(expect.objectContaining({
        userText: 'a', assistantText: 'late', recording: { playbackId: 1 },
      }))
    } finally { await manager.shutdownAll() }
    expect(persisted).toEqual(['a/late', 'b/first\n\nsecond'])
  })

  it('pairs late Realtime transcripts by input id and checkpoints corrections on the original turn only', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const sealed: Array<{ turnIndex?: number; userText: string; assistantText: string }> = []
    const persisted: string[] = []
    const { callId } = await manager.startSession({ sessionId: 'ordered-inputs' }, {
      configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket,
      readSessionMetadata: () => ({}),
      sessionAgentBridge: {
        delegateTask: vi.fn(), cancelTask: vi.fn(),
        observeTranscript: (_, event) => { if (event.type === 'turn_sealed') sealed.push(event) },
      },
      persistTurn: async turn => { persisted.push(turn.userText + '/' + turn.assistantText); return true },
    })
    expect(callId).toBeTruthy()
    const { serverSendJson: send } = ws.sockets[0]!
    const speak = (id: string) => {
      const offset = id === 'a' ? 0 : 100
      manager.sendAudioChunk({ callId, pcmBase64: Buffer.alloc(4800).toString('base64'),
        sampleRate: 24000, recordingEndMs: id === 'a' ? 1100 : 10100 })
      send({ type: 'input_audio_buffer.speech_started', item_id: id, audio_start_ms: offset })
      send({ type: 'input_audio_buffer.speech_stopped', item_id: id, audio_end_ms: offset + 100 })
      send({ type: 'input_audio_buffer.committed', item_id: id })
      send({ type: 'response.created', response: { id: 'response-' + id } })
      send({ type: 'response.output_audio.delta', item_id: 'answer-' + id, delta: 'AAAAAA==' })
      send({ type: 'response.output_audio_transcript.done', item_id: 'answer-' + id, transcript: 'answer ' + id })
      send({ type: 'response.done', response: { id: 'response-' + id } })
    }
    const finish = (item_id: string, transcript: string) =>
      send({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript })
    try {
      speak('a')
      speak('b')
      finish('b', 'second')
      finish('a', 'first draft')
      finish('a', 'first')
      finish('a', 'first')
      send({ type: 'input_audio_buffer.speech_started', item_id: 'c' })
      finish('c', 'third')
      send({ type: 'response.created', response: { id: 'response-c' } })
      send({ type: 'response.output_audio_transcript.delta', item_id: 'answer-c', delta: 'ongoing reply' })
      send({ type: 'response.output_audio_transcript.done', item_id: 'answer-b', transcript: 'corrected answer b' })
      send({ type: 'response.output_audio_transcript.done', item_id: 'answer-b', transcript: 'corrected answer b' })
      send({ type: 'response.output_audio_transcript.done', item_id: 'answer-c' })
      send({ type: 'response.done', response: { id: 'response-c' } })
      const first = { user: { startMs: 1000, endMs: 1100 }, playbackId: 1 }
      const second = { user: { startMs: 10000, endMs: 10100 }, playbackId: 2 }
      expect(sealed.slice(0, 4)).toMatchObject([second, first, first, second].map(recording => ({ recording })))
      expect(sealed.map(t => [t.turnIndex, t.userText, t.assistantText])).toEqual([
        [1, 'second', 'answer b'], [0, 'first draft', 'answer a'],
        [0, 'first', 'answer a'], [1, 'second', 'corrected answer b'],
        [2, 'third', 'ongoing reply'],
      ])
    } finally { await manager.shutdownAll() }
    expect(persisted).toEqual(['first/answer a', 'second/corrected answer b', 'third/ongoing reply'])
  })

  it('persists OpenAI Realtime cache hit telemetry across multi-hop tools, interrupts, and connection resume without polluting sessionCacheUsage', async () => {
    await withIsolatedVoiceDatabase('live-voice-openai-cache-usage-', async () => {
      const session = createMainOwnedSession({ title: 'Realtime 缓存遥测测试', provisional: false })
      const wsHarness = createAutoHandshakeWebSocketHarness()
      const config = createOpenAiLiveConfig({ openaiModel: 'gpt-realtime-2.1', openaiVoice: 'marin' })
      const manager = new LiveVoiceSessionManager()

      const started = await manager.startSession(
        { sessionId: session.id },
        {
          configSnapshot: config,
          connectWebSocket: wsHarness.connectWebSocket,
          readSessionMetadata: () => ({}),
          sessionAgentBridge: {
            recallHistory: () => [{ at: 1_700_000_000_000, role: 'user', text: '上次讨论了缓存' }],
            delegateTask: async () => ({ ok: true, delivery: 'started', requestId: 'req-1' }),
            cancelTask: async () => ({ ok: true, stopped: false }),
          },
        },
      )
      expect(started.ok).toBe(true)
      const callId = started.callId!
      const sock1 = wsHarness.sockets[0]!

      // Turn 0, hop 1: tool-only response completes BEFORE user ASR transcript arrives
      sock1.serverSendJson({ type: 'response.created', response: { id: 'resp_tool_1' } })
      sock1.serverSendJson({
        type: 'response.function_call_arguments.done',
        call_id: 'fc_recall_1',
        name: 'recall_session_history',
        arguments: '{}',
      })
      sock1.serverSendJson({
        type: 'response.done',
        response: {
          id: 'resp_tool_1',
          status: 'completed',
          usage: {
            input_tokens: 1800,
            output_tokens: 40,
            total_tokens: 1840,
            input_token_details: {
              cached_tokens: 1200,
              text_tokens: 1300,
              audio_tokens: 500,
              cached_tokens_details: { text_tokens: 1200, audio_tokens: 0 },
            },
            output_token_details: { text_tokens: 40, audio_tokens: 0 },
          },
        },
      })

      // Late user ASR transcript arrives, followed by hop 2 spoken response
      sock1.serverSendJson({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'item_u0',
        transcript: '帮我回忆一下上次说了什么',
      })
      await vi.waitFor(() => {
        expect(sock1.sent.some((m) => m.type === 'response.create')).toBe(true)
      })
      sock1.serverSendJson({ type: 'response.created', response: { id: 'resp_speak_2' } })
      sock1.serverSendJson({
        type: 'response.output_audio_transcript.done',
        item_id: 'item_a0',
        transcript: '你上次讨论了缓存命中率。',
      })
      sock1.serverSendJson({
        type: 'response.done',
        response: {
          id: 'resp_speak_2',
          status: 'completed',
          usage: {
            input_tokens: 2100,
            output_tokens: 95,
            total_tokens: 2195,
            input_token_details: {
              cached_tokens: 1800,
              text_tokens: 1550,
              audio_tokens: 550,
              cached_tokens_details: { text_tokens: 1300, audio_tokens: 500 },
            },
            output_token_details: { text_tokens: 25, audio_tokens: 70 },
          },
        },
      })

      // Turn 1: interrupted mid-speech; cancelled response.done arrives AFTER speech_started
      sock1.serverSendJson({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'item_u1',
        transcript: '再详细讲讲',
      })
      sock1.serverSendJson({ type: 'response.created', response: { id: 'resp_cancel_3' } })
      sock1.serverSendJson({
        type: 'response.output_audio_transcript.delta',
        item_id: 'item_a1',
        delta: '具体来说，文本和音频前缀——',
      })
      sock1.serverSendJson({ type: 'input_audio_buffer.speech_started' })
      sock1.serverSendJson({
        type: 'response.done',
        response: {
          id: 'resp_cancel_3',
          status: 'cancelled',
          usage: {
            input_tokens: 2400,
            output_tokens: 30,
            total_tokens: 2430,
            input_token_details: {
              cached_tokens: 2100,
              text_tokens: 1600,
              audio_tokens: 800,
              cached_tokens_details: { text_tokens: 1550, audio_tokens: 550 },
            },
            output_token_details: { text_tokens: 10, audio_tokens: 20 },
          },
        },
      })

      // Simulate duration-limit rollover onto connectionSequence = 2
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 60 * 60_000)
      try {
        sock1.callbacks.closed(1000, 'Your session hit the maximum duration of 60 minutes.')
      } finally { clock.mockRestore() }
      await vi.waitFor(() => {
        expect(wsHarness.sockets).toHaveLength(2)
      })
      const sock2 = wsHarness.sockets[1]!
      await vi.waitFor(() => {
        expect(sock2.sent.some((m) => m.type === 'conversation.item.create')).toBe(true)
      })

      // Turn 2 on resumed connection (connectionSequence = 2, cold cache miss)
      sock2.serverSendJson({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'item_u2',
        transcript: '换连接后还能听到吗？',
      })
      sock2.serverSendJson({ type: 'response.created', response: { id: 'resp_resumed_4' } })
      sock2.serverSendJson({
        type: 'response.output_audio_transcript.done',
        item_id: 'item_a2',
        transcript: '可以听到，已切到新连接。',
      })
      sock2.serverSendJson({
        type: 'response.done',
        response: {
          id: 'resp_resumed_4',
          status: 'completed',
          usage: {
            input_tokens: 1600,
            output_tokens: 50,
            total_tokens: 1650,
            input_token_details: {
              cached_tokens: 0,
              text_tokens: 1400,
              audio_tokens: 200,
              cached_tokens_details: { text_tokens: 0, audio_tokens: 0 },
            },
            output_token_details: { text_tokens: 15, audio_tokens: 35 },
          },
        },
      })

      await manager.stopSession(callId)

      const dbPage = getMessagePage({ sessionId: session.id, limit: 20 })
      expect(dbPage.messages).toHaveLength(6)

      // User rows never duplicate turn usage
      for (const userRow of dbPage.messages.filter((m) => m.role === 'user')) {
        expect(readStoredLiveVoiceTurnMetadata(userRow.metadata)?.usage).toBeUndefined()
      }

      const projected = projectRendererMessagePage(session.id, dbPage)
      const assistantMetas = projected.messages
        .filter((m) => m.role === 'assistant')
        .map((m) => m.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY] as Record<string, unknown>)

      expect(assistantMetas).toHaveLength(3)
      expect(assistantMetas[0]?.usage).toEqual({
        inputTokens: 3900,
        outputTokens: 135,
        totalTokens: 4035,
        cachedInputTokens: 3000,
        cacheMeasuredInputTokens: 3900,
        inputModalities: { text: 2850, audio: 1050 },
        cachedInputModalities: { text: 2500, audio: 500 },
        outputModalities: { text: 65, audio: 70 },
        responses: [
          expect.objectContaining({
            responseSequence: 1,
            connectionSequence: 1,
            responseId: 'resp_tool_1',
            status: 'completed',
            inputTokens: 1800,
            cachedInputTokens: 1200,
          }),
          expect.objectContaining({
            responseSequence: 2,
            connectionSequence: 1,
            responseId: 'resp_speak_2',
            status: 'completed',
            inputTokens: 2100,
            cachedInputTokens: 1800,
          }),
        ],
      })

      expect(assistantMetas[1]?.usage).toEqual({
        inputTokens: 2400,
        outputTokens: 30,
        totalTokens: 2430,
        cachedInputTokens: 2100,
        cacheMeasuredInputTokens: 2400,
        inputModalities: { text: 1600, audio: 800 },
        cachedInputModalities: { text: 1550, audio: 550 },
        outputModalities: { text: 10, audio: 20 },
        responses: [
          expect.objectContaining({
            responseSequence: 3,
            connectionSequence: 1,
            responseId: 'resp_cancel_3',
            status: 'cancelled',
          }),
        ],
      })

      expect(assistantMetas[2]?.usage).toMatchObject({
        inputTokens: 1600,
        cachedInputTokens: 0,
        cacheMeasuredInputTokens: 1600,
        responses: [
          expect.objectContaining({
            responseSequence: 4,
            connectionSequence: 2,
            responseId: 'resp_resumed_4',
            cachedInputTokens: 0,
          }),
        ],
      })

      // Main text-agent sessionCacheUsage remains untouched
      expect(readSessionCacheUsageInDatabase(getDb(), { sessionId: session.id })).toMatchObject({
        cachedInputTokens: null,
        cacheMeasuredInputTokens: null,
        hasAssistantMessage: true,
      })
    })
  })

  it('persists Google Gemini Live usageMetadata across progressive snapshots and trailing standalone usage frames', async () => {
    await withIsolatedVoiceDatabase('live-voice-google-cache-usage-', async () => {
      const session = createMainOwnedSession({ title: 'Gemini Live 缓存遥测测试', provisional: false })
      const wsHarness = createAutoHandshakeWebSocketHarness()
      const config = createGoogleLiveConfig({ googleModel: 'gemini-3.8-live' })
      const manager = new LiveVoiceSessionManager()

      const started = await manager.startSession(
        { sessionId: session.id },
        {
          configSnapshot: config,
          connectWebSocket: wsHarness.connectWebSocket,
          readSessionMetadata: () => ({}),
        },
      )
      expect(started.ok).toBe(true)
      const callId = started.callId!
      const sock = wsHarness.sockets[0]!

      // Turn 0: progressive usageMetadata in the same generation is replaced by final snapshot
      sock.serverSendJson({
        serverContent: {
          inputTranscription: { text: '第一轮测试' },
          outputTranscription: { text: '收到第一轮' },
        },
        usageMetadata: {
          promptTokenCount: 1000,
          cachedContentTokenCount: 600,
          responseTokenCount: 10,
          totalTokenCount: 1010,
        },
      })
      sock.serverSendJson({
        serverContent: {
          outputTranscription: { text: '，缓存正常。' },
          turnComplete: true,
        },
        usageMetadata: {
          promptTokenCount: 1000,
          cachedContentTokenCount: 600,
          responseTokenCount: 35,
          thoughtsTokenCount: 15,
          totalTokenCount: 1050,
          promptTokensDetails: [
            { modality: 'TEXT', tokenCount: 700 },
            { modality: 'AUDIO', tokenCount: 300 },
          ],
          cacheTokensDetails: [{ modality: 'TEXT', tokenCount: 600 }],
          responseTokensDetails: [{ modality: 'AUDIO', tokenCount: 35 }],
        },
      })

      // Turn 1: turnComplete arrives first, followed by a standalone trailing usage_metadata frame
      sock.serverSendJson({
        serverContent: {
          inputTranscription: { text: '第二轮测试' },
          outputTranscription: { text: '第二轮命中更高了。' },
          turnComplete: true,
        },
      })
      sock.serverSendJson({
        usage_metadata: {
          prompt_token_count: 1400,
          cached_content_token_count: 1000,
          response_token_count: 40,
          total_token_count: 1440,
          prompt_tokens_details: [
            { modality: 'TEXT', token_count: 750 },
            { modality: 'AUDIO', token_count: 650 },
          ],
          cache_tokens_details: [
            { modality: 'TEXT', token_count: 700 },
            { modality: 'AUDIO', token_count: 300 },
          ],
        },
      })

      await manager.stopSession(callId)

      const dbPage = getMessagePage({ sessionId: session.id, limit: 10 })
      const projected = projectRendererMessagePage(session.id, dbPage)
      const assistantMetas = projected.messages
        .filter((m) => m.role === 'assistant')
        .map((m) => m.meta?.[LIVE_VOICE_CALL_TURN_METADATA_KEY] as Record<string, unknown>)

      expect(assistantMetas).toHaveLength(2)
      expect(assistantMetas[0]?.usage).toEqual({
        inputTokens: 1000,
        outputTokens: 35,
        totalTokens: 1050,
        cachedInputTokens: 600,
        cacheMeasuredInputTokens: 1000,
        reasoningTokens: 15,
        inputModalities: { text: 700, audio: 300 },
        cachedInputModalities: { text: 600 },
        outputModalities: { audio: 35 },
        responses: [
          expect.objectContaining({
            responseSequence: 1,
            connectionSequence: 1,
            inputTokens: 1000,
            cachedInputTokens: 600,
            outputTokens: 35,
            reasoningTokens: 15,
          }),
        ],
      })
      expect(assistantMetas[1]?.usage).toEqual({
        inputTokens: 1400,
        outputTokens: 40,
        totalTokens: 1440,
        cachedInputTokens: 1000,
        cacheMeasuredInputTokens: 1400,
        inputModalities: { text: 750, audio: 650 },
        cachedInputModalities: { text: 700, audio: 300 },
        responses: [
          expect.objectContaining({
            responseSequence: 2,
            connectionSequence: 1,
            inputTokens: 1400,
            cachedInputTokens: 1000,
            outputTokens: 40,
          }),
        ],
      })
    })
  })
})
