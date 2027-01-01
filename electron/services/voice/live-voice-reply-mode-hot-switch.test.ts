// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import type { LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { localLiveProfile } from '@shared/contracts/localLiveVoice'
import type { AppConfig } from '../config/config-store'
import { LivePerceptionCoordinator } from './live-perception-coordinator'
import { LiveVoiceSessionManager, type LiveVoiceSessionUpdate } from './live-voice-session-service'
import * as diagnosticJournal from '../harness/runtime-events/diagnostic-journal'
import { spokenReplyMode } from './live-reply-mode'
import { DUPLEX_BACKCHANNEL_LOW_BLOCK, DUPLEX_MODEL } from './gemini-live-duplex'
import { realtimeWire } from './realtime-wire'
import { localRealtimeWire } from './local-realtime-wire'
import {
  createAutoHandshakeWebSocketHarness,
  createGoogleLiveConfig,
  createMockWebSocketHarness,
  createOpenAiLiveConfig,
  installLiveVoiceCleanup,
} from './test-support/live-voice-harness'

describe('Live voice screen-reply speedups and two-tier hot-switching', () => {
  installLiveVoiceCleanup()

  it('matches natural spoken hot-switch commands while rejecting questions and unrelated phrasing', () => {
    expect(spokenReplyMode('改成标注回复')).toBe(true)
    expect(spokenReplyMode('改成標註回覆')).toBe(true)
    expect(spokenReplyMode('改成語音回覆。')).toBe(false)
    expect(spokenReplyMode('请改成标注回复。')).toBe(true)
    expect(spokenReplyMode('帮我用标注回复！')).toBe(true)
    expect(spokenReplyMode('Switch to annotation replies.')).toBe(true)
    expect(spokenReplyMode('改成语音回复')).toBe(false)
    expect(spokenReplyMode('麻烦换回语音回复。')).toBe(false)
    expect(spokenReplyMode('please use voice replies!')).toBe(false)

    expect(spokenReplyMode('标注回复是什么？')).toBeUndefined()
    expect(spokenReplyMode('请帮我标注一下这个按钮')).toBeUndefined()
    expect(spokenReplyMode('你现在是不是语音回复')).toBeUndefined()
  })

  it('keeps Realtime desktop delegation and both reply modes when video input is disabled', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const configSnapshot = createOpenAiLiveConfig()
    const model = 'gpt-realtime-2.1'
    configSnapshot.voiceSettings!.live!.modelProfiles = [{ channelId: 'openai', model, video: false }]
    const ws = createAutoHandshakeWebSocketHarness()
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started', requestId: 'preview' })
    const sessionId = 'voice-without-video'
    try {
      const started = await manager.startSession({ sessionId }, {
        configSnapshot, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
        persistTurn: async () => true, sessionAgentBridge: { delegateTask, cancelTask: vi.fn() },
      })
      expect(started).toMatchObject({ ok: true, model, videoAvailable: false })
      const callId = started.callId!
      const socket = ws.sockets[0]!
      const setup = JSON.stringify(socket.sent[0])
      expect(setup).not.toContain('control_live_video')
      expect(setup).not.toContain('you can see the live video yourself')
      expect(setup).toContain('delegate a one-time desktop observation')
      expect(socket.sent[0]).toMatchObject({ session: { output_modalities: ['audio'] } })
      const request = '点击预览按钮'
      socket.serverSendJson({ type: 'response.created', response: { id: 'action' } })
      socket.serverSendJson({ type: 'response.function_call_arguments.done', call_id: 'click',
        name: 'delegate_to_session_agent', arguments: JSON.stringify({ request }) })
      await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledWith(expect.objectContaining({ callId, sessionId, request })))
      socket.serverSendJson({ type: 'response.done', response: { id: 'action' } })
      await manager.handleMedia({ callId, type: 'reply-mode', screenReplies: true })
      expect(socket.sent.at(-1)).toMatchObject({ session: { output_modalities: ['text'] } })
      expect(JSON.stringify(socket.sent.at(-1))).not.toContain('control_live_video')
      manager.sendAudioChunk({ callId, pcmBase64: 'AQADAA==', sampleRate: 24000 })
      expect(socket.sent.at(-1)).toMatchObject({ type: 'input_audio_buffer.append' })
      manager.pushSessionUpdate(sessionId, { callId, requestId: 'preview', kind: 'completed', status: 'completed',
        summary: '已打开预览窗口。', triggerVoiceResponse: true })
      expect(live.snapshot().call?.screenReply).toBe('已打开预览窗口。')
      expect(delegateTask).toHaveBeenCalledOnce()
      expect(socket.sent.some(item => item.type === 'response.create')).toBe(false)
    } finally { await manager.shutdownAll() }
  })

  it('starts OpenAI Realtime in text modality with tighter VAD, parses output_text, hot-switches via session.update, and avoids autonomous speech on task updates', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createAutoHandshakeWebSocketHarness()
    const events: LiveVoiceEventDto[] = []
    let pushUpdate: ((update: LiveVoiceSessionUpdate) => void) | undefined
    const configSnapshot = createOpenAiLiveConfig()
    try {
      const started = await manager.startSession(
        { sessionId: 'oa-rt', screenReplies: true },
        {
          configSnapshot,
          connectWebSocket: ws.connectWebSocket,
          readSessionMetadata: () => ({}),
          onEvent: event => events.push(event),
          persistTurn: async () => true,
          sessionAgentBridge: {
            delegateTask: vi.fn(),
            cancelTask: vi.fn(),
            subscribeSessionUpdates: (_sid, listener) => {
              pushUpdate = listener
              return () => { pushUpdate = undefined }
            },
          },
        },
      )
      expect(started).toMatchObject({ ok: true, model: 'gpt-realtime-2.1' })
      const socket = ws.sockets[0]!
      expect(socket.sent[0]).toMatchObject({
        type: 'session.update',
        session: {
          type: 'realtime',
          output_modalities: ['text'],
          audio: { input: { turn_detection: { silence_duration_ms: 420 } } },
        },
      })

      socket.serverSendJson({ type: 'response.created', response: { id: 'resp-text' } })
      socket.serverSendJson({ type: 'response.output_text.delta', response_id: 'resp-text', item_id: 'item-1', delta: '点击' })
      socket.serverSendJson({ type: 'response.output_text.delta', response_id: 'resp-text', item_id: 'item-1', delta: '确认按钮' })
      expect(live.snapshot().call?.screenReply).toBe('点击确认按钮')
      socket.serverSendJson({ type: 'response.output_text.done', response_id: 'resp-text', item_id: 'item-1', text: '点击确认按钮' })
      socket.serverSendJson({ type: 'response.done', response: { id: 'resp-text', status: 'completed' } })
      expect(events.some(e => e.type === 'audio_out')).toBe(false)

      const sentBeforeUpdate = socket.sent.length
      pushUpdate?.({
        callId: started.callId,
        kind: 'completed',
        status: 'completed',
        summary: '表单已提交完成。\n\n```json\n{"status":"ok"}\n```',
        triggerVoiceResponse: true,
      })
      expect(live.snapshot().call?.screenReply).toBe('表单已提交完成。')
      const afterTaskFrames = socket.sent.slice(sentBeforeUpdate)
      expect(afterTaskFrames.some(f => f.type === 'conversation.item.create')).toBe(true)
      expect(afterTaskFrames.some(f => f.type === 'response.create')).toBe(false)

      await manager.handleMedia({ callId: started.callId, type: 'reply-mode', screenReplies: false })
      expect(socket.sent.at(-1)).toMatchObject({
        type: 'session.update',
        session: {
          type: 'realtime',
          output_modalities: ['audio'],
          audio: { input: { turn_detection: { silence_duration_ms: 800 } } },
        },
      })

      await manager.handleMedia({ callId: started.callId, type: 'reply-mode', screenReplies: true })
      expect(socket.sent.at(-1)).toMatchObject({
        type: 'session.update',
        session: {
          type: 'realtime',
          output_modalities: ['text'],
          audio: { input: { turn_detection: { silence_duration_ms: 420 } } },
        },
      })
      expect(socket.sent.some(f => f.type === 'response.create')).toBe(false)
    } finally {
      await manager.shutdownAll()
    }
  })

  it('hot-switches OpenAI Live 1.2 RTC via session.instructions.append and uses thinking.append instead of commentary.append under screenReplies', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const events: LiveVoiceEventDto[] = []
    let pushUpdate: ((update: LiveVoiceSessionUpdate) => void) | undefined
    const configSnapshot = createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' })
    try {
      const started = await manager.startSession(
        { sessionId: 'oa-rtc', screenReplies: true },
        {
          configSnapshot,
          readSessionMetadata: () => ({}),
          onEvent: event => events.push(event),
          persistTurn: async () => true,
          fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\nm=audio 9' } }),
          sessionAgentBridge: {
            delegateTask: vi.fn(),
            cancelTask: vi.fn(),
            subscribeSessionUpdates: (_sid, listener) => {
              pushUpdate = listener
              return () => { pushUpdate = undefined }
            },
          },
        },
      )
      expect(started.ok).toBe(true)
      const callId = started.callId!
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      await manager.handleMedia({ callId, type: 'rtc', event: { type: 'session.started' } })

      pushUpdate?.({
        callId,
        kind: 'completed',
        status: 'completed',
        summary: '已完成网页搜索。',
        triggerVoiceResponse: true,
      })
      expect(live.snapshot().call?.screenReply).toBe('已完成网页搜索。')
      const rtcCommands = events.filter((e): e is Extract<LiveVoiceEventDto, { type: 'rtc_command' }> => e.type === 'rtc_command')
      expect(rtcCommands.some(e => e.command.type === 'session.commentary.append')).toBe(false)
      expect(rtcCommands.some(e => e.command.type === 'session.thinking.append')).toBe(true)

      await manager.handleMedia({ callId, type: 'reply-mode', screenReplies: false })
      const switchedToVoice = events.filter((e): e is Extract<LiveVoiceEventDto, { type: 'rtc_command' }> => e.type === 'rtc_command').at(-1)
      expect(switchedToVoice?.command).toMatchObject({
        type: 'session.instructions.append',
        delegation_id: null,
        content: expect.stringContaining('spoken voice replies'),
      })

      // Hot-switching reply mode must keep the actual WebRTC handshake eagerness in diagnostics.
      const diagSpy = vi.spyOn(diagnosticJournal, 'recordDiagnostic').mockImplementation(() => {})
      try {
        await manager.handleMedia({
          callId,
          type: 'rtc',
          elapsedMs: 2200,
          event: { type: 'session.input_transcript.delta', event_id: 'e-after-switch', start_ms: 1000, end_ms: 2100, delta: '帮我打开设置' },
        })
        await manager.handleMedia({
          callId,
          type: 'rtc',
          elapsedMs: 2500,
          event: { type: 'session.delegation.created', offset_ms: 2300, delegation: { id: 'del-after-switch', target: 'client' } },
        })
        expect(diagSpy.mock.calls.map(([entry]) => entry)).toContainEqual(expect.objectContaining({
          kind: 'voice_delegation',
          voiceStage: 'requested',
          speechEagerness: 'high',
          screenReplies: false,
        }))
      } finally {
        diagSpy.mockRestore()
      }

      await manager.handleMedia({ callId, type: 'reply-mode', screenReplies: true })
      const switchedToScreen = events.filter((e): e is Extract<LiveVoiceEventDto, { type: 'rtc_command' }> => e.type === 'rtc_command').at(-1)
      expect(switchedToScreen?.command).toMatchObject({
        type: 'session.instructions.append',
        delegation_id: null,
        content: expect.stringContaining('silent on-screen replies'),
      })
    } finally {
      await manager.shutdownAll()
    }
  })

  it('configures Qwen Omni for text-only + tighter VAD and keeps xAI hot-switch free of unsupported modalities', () => {
    const qwen = realtimeWire('qwen', {
      model: 'qwen3.8-omni-flash-realtime',
      instructions: 'screen prompt',
      voice: 'Cherry',
      screenReplies: true,
      tools: [],
    })
    expect(JSON.parse(qwen.setup)).toMatchObject({
      type: 'session.update',
      session: {
        modalities: ['text'],
        turn_detection: { type: 'server_vad', silence_duration_ms: 420 },
      },
    })
    qwen.context('后台已打开设置页')
    const qwenVoiceUpdate = JSON.parse(qwen.updateReplyMode(false, 'voice prompt'))
    expect(qwenVoiceUpdate).toMatchObject({
      type: 'session.update',
      session: {
        modalities: ['text', 'audio'],
        audio: { output: { voice: 'Cherry', format: { type: 'pcm', sample_rate: 24000 } } },
        turn_detection: { type: 'server_vad', silence_duration_ms: 800 },
        instructions: expect.stringContaining('voice prompt'),
      },
    })
    expect(qwenVoiceUpdate.session.instructions).toContain('后台已打开设置页')

    const xai = realtimeWire('xai', {
      model: 'grok-voice-agent',
      instructions: 'screen prompt',
      voice: 'Ara',
      screenReplies: true,
      tools: [],
    })
    const xaiUpdate = JSON.parse(xai.updateReplyMode(false, 'voice prompt'))
    expect(xaiUpdate).toEqual({
      type: 'session.update',
      session: { instructions: 'voice prompt' },
    })
    expect(xaiUpdate.session).not.toHaveProperty('modalities')
  })

  it('starts Gemini BidiGenerateContent in TEXT mode with fast VAD, ignores thought parts, and seamlessly swaps wire on hot-switch to voice', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createAutoHandshakeWebSocketHarness()
    const events: LiveVoiceEventDto[] = []
    const configSnapshot = createGoogleLiveConfig({ googleModel: 'gemini-4-live' })
    try {
      const started = await manager.startSession(
        { sessionId: 'gem-bidi', screenReplies: true },
        {
          configSnapshot,
          connectWebSocket: ws.connectWebSocket,
          readSessionMetadata: () => ({}),
          onEvent: event => events.push(event),
          persistTurn: async () => true,
        },
      )
      expect(started.ok).toBe(true)
      const firstSocket = ws.sockets[0]!
      const firstSetup = firstSocket.sent[0]?.setup as Record<string, unknown>
      expect(firstSetup).toMatchObject({
        generationConfig: { responseModalities: ['TEXT'] },
        realtimeInputConfig: {
          automaticActivityDetection: { endOfSpeechSensitivity: 'END_SENSITIVITY_HIGH', silenceDurationMs: 400 },
        },
      })
      expect(firstSetup).not.toHaveProperty('outputAudioTranscription')
      expect(firstSetup.generationConfig).not.toHaveProperty('speechConfig')

      firstSocket.serverSendJson({
        serverContent: {
          inputTranscription: { text: '打开设置', finished: true },
          modelTurn: {
            parts: [
              { text: 'internal reasoning', thought: true },
              { text: '好的，看右上角齿轮图标。' },
            ],
          },
          turnComplete: true,
        },
      })
      expect(live.snapshot().call?.screenReply).toBe('好的，看右上角齿轮图标。')

      await manager.handleMedia({ callId: started.callId, type: 'reply-mode', screenReplies: false })
      await vi.waitFor(() => expect(ws.sockets).toHaveLength(2))
      const secondSocket = ws.sockets[1]!
      await vi.waitFor(() => expect(secondSocket.sent.some(frame =>
        'clientContent' in frame
        && JSON.stringify(frame.clientContent).includes('好的，看右上角齿轮图标。'),
      )).toBe(true))
      const secondSetup = secondSocket.sent[0]?.setup as Record<string, unknown>
      expect(secondSetup).toMatchObject({
        generationConfig: { responseModalities: ['AUDIO'] },
        outputAudioTranscription: {},
      })
      expect(events.some(e => e.type === 'status' && e.endedAt !== undefined)).toBe(false)
    } finally {
      await manager.shutdownAll()
    }
  })

  it('seeds gemini-live-1 hot-switch wire swaps with a single role:"user" summary instead of unsupported role:"model" turns', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const configSnapshot = createGoogleLiveConfig({ googleModel: 'gemini-live-1' })
    configSnapshot.providers.google!.modelAllowlist = ['gemini-live-1']
    try {
      const started = await manager.startSession(
        { sessionId: 'gem-live-1', screenReplies: true },
        {
          configSnapshot,
          connectWebSocket: ws.connectWebSocket,
          readSessionMetadata: () => ({}),
          persistTurn: async () => true,
        },
      )
      expect(started.ok).toBe(true)
      const firstSocket = ws.sockets[0]!
      firstSocket.serverSendJson({
        serverContent: {
          inputTranscription: { text: '打开设置', finished: true },
          modelTurn: { parts: [{ text: '已打开设置页。' }] },
          turnComplete: true,
        },
      })

      await manager.handleMedia({ callId: started.callId, type: 'reply-mode', screenReplies: false })
      await vi.waitFor(() => expect(ws.sockets).toHaveLength(2))
      const secondSocket = ws.sockets[1]!
      let seedTurns: Array<{ role: string; parts: Array<{ text: string }> }> | undefined
      await vi.waitFor(() => {
        const seedFrame = secondSocket.sent.find(frame => 'clientContent' in frame) as
          | { clientContent?: { turns?: Array<{ role: string; parts: Array<{ text: string }> }>; turnComplete?: boolean } }
          | undefined
        expect(seedFrame?.clientContent?.turns?.length).toBe(1)
        expect(seedFrame?.clientContent?.turnComplete).toBe(false)
        seedTurns = seedFrame?.clientContent?.turns
      })
      expect(seedTurns?.[0]?.role).toBe('user')
      expect(seedTurns?.[0]?.parts?.[0]?.text).toContain('打开设置')
      expect(seedTurns?.[0]?.parts?.[0]?.text).toContain('已打开设置页。')
    } finally {
      await manager.shutdownAll()
    }
  })

  it('appends the verbatim Backchannel: LOW block to Gemini Live Duplex 1 only when starting in screenReplies mode', async () => {
    for (const screenReplies of [true, false]) {
      const manager = new LiveVoiceSessionManager()
      const ws = createMockWebSocketHarness((socket, event) => {
        if (event.event_type === 'interaction.create') {
          queueMicrotask(() => socket.serverSendJson({ event_type: 'interaction.created' }))
        }
        if (event.event_type === 'interaction.complete') {
          queueMicrotask(() => socket.serverSendJson({ event_type: 'interaction.completed' }))
        }
      })
      const configSnapshot = createGoogleLiveConfig({ googleModel: DUPLEX_MODEL })
      configSnapshot.providers.google!.modelAllowlist = [DUPLEX_MODEL]
      try {
        const started = await manager.startSession(
          { sessionId: 'duplex-' + String(screenReplies), ...(screenReplies ? { screenReplies: true } : {}) },
          {
            configSnapshot,
            connectWebSocket: ws.connectWebSocket,
            readSessionMetadata: () => ({}),
            persistTurn: async () => true,
          },
        )
        expect(started.ok).toBe(true)
        const createFrame = ws.sockets[0]!.sent[0]
        const instruction = String(createFrame?.system_instruction ?? '')
        if (screenReplies) {
          expect(instruction.endsWith('\n\n' + DUPLEX_BACKCHANNEL_LOW_BLOCK)).toBe(true)
        } else {
          expect(instruction).not.toContain('Model backchannel frequency: LOW.')
        }
      } finally {
        await manager.shutdownAll()
      }
    }
  })

  it('applies screenReplies speedups and hot-switching for Doubao, Meta Muse, and local JSON Realtime bridges', async () => {
    // 1. Doubao
    {
      const live = new LivePerceptionCoordinator()
      const manager = new LiveVoiceSessionManager(live)
      const ws = createMockWebSocketHarness((socket, event) => {
        if (event.type === 'session.create') queueMicrotask(() => socket.serverSendJson({ type: 'session.created', session: { id: 'dlg-1' } }))
        if (event.type === 'session.close') queueMicrotask(() => socket.serverSendJson({ type: 'session.closed' }))
      })
      let pushUpdate: ((update: LiveVoiceSessionUpdate) => void) | undefined
      try {
        const started = await manager.startSession(
          { sessionId: 'db', screenReplies: true },
          {
            configSnapshot: {
              activeMode: 'api',
              providers: { doubao_voice: { apiKey: 'db-key' } },
              voiceSettings: { live: { execution: 'doubao_voice' } },
            } as AppConfig,
            connectWebSocket: ws.connectWebSocket,
            readSessionMetadata: () => ({}),
            persistTurn: async () => true,
            sessionAgentBridge: {
              delegateTask: vi.fn(),
              cancelTask: vi.fn(),
              subscribeSessionUpdates: (_sid, listener) => {
                pushUpdate = listener
                return () => { pushUpdate = undefined }
              },
            },
          },
        )
        expect(started.ok).toBe(true)
        const socket = ws.sockets[0]!
        pushUpdate?.({
          callId: started.callId,
          kind: 'completed',
          status: 'completed',
          summary: '豆包后台完成。',
          triggerVoiceResponse: true,
        })
        expect(live.snapshot().call?.screenReply).toBe('豆包后台完成。')
        expect(socket.sent.some(f => f.type === 'speech_text_buffer.replacement.commit')).toBe(false)

        await manager.handleMedia({ callId: started.callId, type: 'reply-mode', screenReplies: false })
        expect(socket.sent.at(-1)?.type).toBe('session.update')
      } finally {
        await manager.shutdownAll()
      }
    }

    // 2. Meta Muse
    {
      const live = new LivePerceptionCoordinator()
      const manager = new LiveVoiceSessionManager(live)
      const ws = createMockWebSocketHarness((socket, event) => {
        if ('model' in event) queueMicrotask(() => socket.serverSendJson({ type: 'session.created', message: { type: 'session.created' } }))
      })
      let pushUpdate: ((update: LiveVoiceSessionUpdate) => void) | undefined
      try {
        const started = await manager.startSession(
          { sessionId: 'meta', screenReplies: true },
          {
            configSnapshot: {
              activeMode: 'api',
              providers: { meta_muse: { apiKey: 'meta-key' } },
              voiceSettings: { live: { execution: 'meta_muse' } },
            } as AppConfig,
            connectWebSocket: ws.connectWebSocket,
            readSessionMetadata: () => ({}),
            persistTurn: async () => true,
            sessionAgentBridge: {
              delegateTask: vi.fn(),
              cancelTask: vi.fn(),
              subscribeSessionUpdates: (_sid, listener) => {
                pushUpdate = listener
                return () => { pushUpdate = undefined }
              },
            },
          },
        )
        expect(started.ok).toBe(true)
        const socket = ws.sockets[0]!
        expect(socket.sent[0]).toMatchObject({
          session: {
            audio: { input: { turn_detection: { vad_settings: { endpointing_delay_ms: 400 } } } },
          },
        })
        pushUpdate?.({
          callId: started.callId,
          kind: 'completed',
          status: 'completed',
          summary: 'Meta 后台完成。',
          triggerVoiceResponse: true,
        })
        expect(live.snapshot().call?.screenReply).toBe('Meta 后台完成。')
        expect(socket.sent.some(f => f.type === 'response.create')).toBe(false)

        await manager.handleMedia({ callId: started.callId, type: 'reply-mode', screenReplies: false })
        expect(socket.sent.at(-1)).toMatchObject({
          type: 'conversation.item.create',
          message: { item: { type: 'instruction', role: 'developer' } },
        })
      } finally {
        await manager.shutdownAll()
      }
    }

    // 3. Local JSON Realtime bridges (nested & flat server_vad)
    for (const protocol of ['realtime', 'server_vad'] as const) {
      const target = { ...localLiveProfile('local-model', { model: 'local-model', protocol }), model: 'local-model' }
      const wire = localRealtimeWire(target, 'screen prompt', [], undefined, data => String(data), undefined, true)
      const setup = JSON.parse(wire.setup)
      const switched = JSON.parse(wire.updateReplyMode(false, 'voice prompt')!)
      if (protocol === 'realtime') {
        expect(setup.session).toMatchObject({
          output_modalities: ['text'],
          audio: { input: { turn_detection: { silence_duration_ms: 420 } } },
        })
        expect(switched.session).toMatchObject({
          output_modalities: ['audio'],
          instructions: 'voice prompt',
          audio: { input: { turn_detection: { silence_duration_ms: 800 } } },
        })
      } else {
        expect(setup.session).toMatchObject({
          modalities: ['text'],
          turn_detection: { type: 'server_vad', silence_duration_ms: 420 },
        })
        expect(switched.session).toMatchObject({
          modalities: ['audio', 'text'],
          instructions: 'voice prompt',
          turn_detection: { type: 'server_vad', silence_duration_ms: 800 },
        })
      }
    }
  })
})
