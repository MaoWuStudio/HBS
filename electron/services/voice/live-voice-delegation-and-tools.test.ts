// SPDX-License-Identifier: MPL-2.0
import {
  ARTIFACT_ROOT,
  createAutoHandshakeWebSocketHarness,
  createGoogleLiveConfig,
  createOpenAiLiveConfig,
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
          thinkingTier: 'medium',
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
          thinkingTier: 'medium',
        },
      })
      expect(
        sock.sent.some(
          (m) => m.type === 'conversation.item.create' && (m.item as { type?: string })?.type === 'function_call_output',
        ),
      ).toBe(true)
    })
    // While resp_del_1 is still active, response.create is queued rather than colliding!
    expect(sock.sent.filter((m) => m.type === 'response.create')).toHaveLength(0)

    sock.serverSendJson({ type: 'response.done', response: { id: 'resp_del_1' } })
    expect(sock.sent.filter((m) => m.type === 'response.create')).toHaveLength(1)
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
      expect(system).not.toContain('You are HongBaoShu')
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
    expect(sock.sent[1]).toEqual({
      clientContent: {
        turns: [{ role: 'user', parts: [{ text: '[SESSION_CONTEXT]\nUser: 正在设计数据库迁移脚本' }] }],
        turnComplete: false,
      },
    })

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

    // Once activeModelTurn finishes, pending update flushes as clientContent with turnComplete: true!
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
    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession(
      { sessionId: 'sess-gemini-tool-cancel' },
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
})
