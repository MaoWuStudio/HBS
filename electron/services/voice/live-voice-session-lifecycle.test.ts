// SPDX-License-Identifier: MPL-2.0
import {
  ARTIFACT_ROOT,
  bothProviders,
  createAutoHandshakeWebSocketHarness,
  createGoogleLiveConfig,
  createMockWebSocketHarness,
  createOpenAiLiveConfig,
  installLiveVoiceCleanup,
  withIsolatedVoiceDatabase,
} from './test-support/live-voice-harness'
import { generateKeyPairSync } from 'node:crypto'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { readVoiceDelegatedTurnMetadata, VOICE_DELEGATED_TURN_METADATA_KEY, type LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { LivePerceptionCoordinator } from './live-perception-coordinator'
import type { AppConfig } from '../config/config-store'
import { buildOrderedLiveChannels, LiveVoiceSessionManager } from './live-voice-session-service'
import { readAgentUsageInDatabase } from '../persistence/agent-usage-read-model'
import { getDb, updateSessionMeta } from '../persistence/database/app-database'
import { createMainOwnedSession } from '../persistence/main-owned-session-service'
import { readAppShutdownActivity } from '../config/app-shutdown-activity'

describe('LiveVoiceSessionManager connection, resumption, routing, and hangup lifecycle', () => {
  installLiveVoiceCleanup()

  it('reads historical boolean continuity metadata without classifying speech', () => {
    for (const continuous of [false, true, 1, 'true', null]) {
      const meta = readVoiceDelegatedTurnMetadata({ [VOICE_DELEGATED_TURN_METADATA_KEY]: { schemaVersion: 1, internal: true, continuous } })
      expect(meta?.continuous).toBe(typeof continuous === 'boolean' ? continuous : undefined)
    }
  })

  it('routes automatic silent watches to video-capable Gemini before the active chat provider without persisting speech', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const config = createGoogleLiveConfig({ liveExecution: 'auto' })
    config.providers.openai = createOpenAiLiveConfig().providers.openai!
    const hit = vi.fn(() => true)
    const localOnly = await manager.startSession({ sessionId: 'watcher' }, {
      configSnapshot: config, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      watch: { instruction: '等待完成', hit, localOnly: true },
    })
    expect(localOnly).toMatchObject({ ok: false, reasonCode: 'local_only' })
    expect(ws.sockets).toHaveLength(0)
    const started = await manager.startSession({ sessionId: 'watcher' }, {
      configSnapshot: config, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({ apiProvider: 'openai' }),
      watch: { instruction: '等待完成', hit },
    })
    expect(started).toMatchObject({ ok: true, model: 'gemini-4-live', provider: 'google' })
    expect(ws.sockets[0]?.sent[0]).toMatchObject({ setup: { proactiveVideo: true } })
    ws.sockets[0]!.serverSendJson({ toolCall: { functionCalls: [{ id: 'call', name: 'report_watch_event', args: { watch_id: 'w', summary: '已完成' } }] } })
    await vi.waitFor(() => expect(hit).toHaveBeenCalledWith('w', '已完成'))
    await manager.shutdownAll()
  })

  it('times an observation from the first frame, retains reports, and releases the clock on cancellation', async () => {
    const perception = new LivePerceptionCoordinator()
    const owner = { sessionId: 's', rootSessionId: 's', actorKind: 'chat' as const, actorLabel: 'chat' }
    const target = { sourceKind: 'tab' as const, tabId: 'tab' }
    const start = () => perception.beginWatch(owner, target, '观察片段', null, true, 2000)
    vi.useFakeTimers()
    try {
      const lease = start()
      if (!lease.ok) throw new Error('watch not acquired')
      const id = lease.projection.watchId
      vi.advanceTimersByTime(3000)
      expect(perception.hit(id, '过早')).toBe(false)
      const frame = { ...target, width: 1, height: 1, data: 'frame', mimeType: 'image/jpeg' as const, capturedAt: 1 }
      perception.watchFrame(id, frame)
      expect(perception.hit(id, '首帧')).toBe(true)
      vi.advanceTimersByTime(1500)
      perception.watchFrame(id, { ...frame, capturedAt: 2 })
      expect(perception.hit(id, '第二帧')).toBe(true)
      vi.advanceTimersByTime(500)
      expect(await lease.result).toMatchObject({ status: 'observed', reports: ['首帧', '第二帧'], frame: { capturedAt: 2 } })
      const next = start()
      if (!next.ok) throw new Error('second watch not acquired')
      perception.watchFrame(next.projection.watchId, frame)
      perception.stopWatch()
      expect(vi.getTimerCount()).toBe(0)
      expect(await next.result).toMatchObject({ status: 'stopped' })
    } finally { perception.stopWatch(); vi.useRealTimers() }
  })

  it('reports a silent independent watch against its own id over the client delegation channel', async () => {
    const manager = new LiveVoiceSessionManager()
    const hit = vi.fn(() => true)
    const { watchInstruction } = await import('./live-perception-coordinator')
    const { resamplePcm16MonoBase64 } = await import('./live-voice-session-service')
    const id = 'watch-only'
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({ transport: { sdp: 'v=0\r\nm=audio 9' } }))
    const session = await manager.startSession({ sessionId: 'silent' }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
      watch: { id, instruction: watchInstruction(id, '开始按钮出现', '测试窗口'), hit }, fetchImpl,
    })
    try {
      expect(session).toMatchObject({ ok: true, callId: id, provider: 'openai' })
      await manager.handleMedia({ callId: id, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      const body = String(fetchImpl.mock.calls[0]?.[1]?.body)
      expect(body).toContain('report_watch_event')
      expect(body).toContain('测试窗口')
      const send = (event: unknown) => manager.handleMedia({ callId: id, type: 'rtc', event })
      await send({ type: 'session.started' })
      expect(await send({ type: 'session.delegation.created', delegation: { id: 'empty', target: 'client' } }))
        .toMatchObject({ command: { type: 'session.thinking.append', delegation_id: 'empty' } })
      expect(hit).not.toHaveBeenCalled()
      await send({ type: 'session.delegation.created', delegation: { id: 'd', target: 'client', request: '开始按钮已出现' } })
      expect(hit).toHaveBeenCalledWith(id, '开始按钮已出现')
      const pcm = Buffer.alloc(480).toString('base64')
      expect(Buffer.from(resamplePcm16MonoBase64(pcm, 24000, 16000), 'base64')).toHaveLength(320)
    } finally { await manager.shutdownAll() }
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

  it('hands off audio to GPT-Live with an unsealed turn and returns to a seeded voice socket without a UI hangup', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const configSnapshot = createOpenAiLiveConfig({ openaiModel: 'gpt-realtime-2.1-mini' })
    const events: LiveVoiceEventDto[] = []
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, summary: 'started' })
    const persistTurn = vi.fn().mockResolvedValue(true)
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({
      session: { id: 'private-session' }, transport: { type: 'webrtc', sdp: 'v=0\r\nanswer' },
    }, { status: 201 }))
    const started = await manager.startSession({ sessionId: 'call' }, {
      configSnapshot, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      sessionAgentBridge: { readStartupContext: () => 'project alpha', delegateTask, cancelTask: vi.fn(), recallHistory: () => [] },
      fetchImpl, persistTurn, onEvent: event => events.push(event),
    })
    expect(started.ok).toBe(true)
    const callId = started.callId!
    const send = (event: unknown) => manager.handleMedia({ type: 'rtc', event, callId })
    ws.sockets[0]!.serverSendJson({ type: 'conversation.item.input_audio_transcription.delta', delta: 'look at the board' })
    const result = await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111' })
    expect(result).toEqual({ model: 'gpt-live-1.2', sdp: 'v=0\r\nanswer' })
    expect(fetchImpl.mock.calls[0]?.[0]).toBe('https://api.openai.com/v1/live/sessions')
    const init = fetchImpl.mock.calls[0]![1]!
    expect(init.headers).toMatchObject({ Authorization: 'Bearer sk-openai-live' })
    expect(JSON.parse(String(init.body))).toMatchObject({
      session: { model: 'gpt-live-1.2', speech_eagerness: 'medium' }, transport: { type: 'webrtc' },
    })
    expect(String(init.body)).toContain('project alpha')
    expect(String(init.body)).toContain('look at the board')
    expect(String(init.body)).toContain('report_watch_event')
    expect(String(init.body)).not.toContain('continuous')
    expect(String(init.body)).toContain('Answer by voice')
    expect(String(init.body)).toContain('shared audio')
    expect(String(init.body)).not.toContain('noise_reduction')
    manager.sendWatchAudio(callId, 'AAE=', 24000)
    expect(events.at(-1)).toMatchObject({ type: 'watch_audio', callId, sampleRate: 24000, pcmBase64: 'AAE=' })
    expect(ws.sockets[0]!.closed).toBe(false)
    await send({ type: 'session.started' })
    expect(ws.sockets[0]!.closed).toBe(true)
    await send({ type: 'session.input_transcript.delta', delta: 'start a test' })
    const delegation = { type: 'session.delegation.created', delegation: { id: 'agent', target: 'client' } }
    expect(await send(delegation)).toMatchObject({ command: { type: 'session.commentary.append', delegation_id: 'agent' } })
    await send(delegation)
    expect(delegateTask).toHaveBeenCalledTimes(1)
    for (const [kind, status, expected] of [
      ['chat', 'working', 'session.thinking.append'],
      ['incomplete', 'working', 'session.thinking.append'],
      ['question', 'waiting_question', 'session.commentary.append'],
      ['approval', 'waiting_approval', 'session.commentary.append'],
      ['completed', 'completed', 'session.commentary.append'],
      ['failed', 'failed', 'session.commentary.append'],
    ] as const) {
      manager.pushSessionUpdate('call', { kind, status, triggerVoiceResponse: true, summary: '当前画面。🌎'.repeat(600) })
      const event = events.at(-1)
      if (event?.type !== 'rtc_command') throw new Error('missing Live command')
      expect(event.command.type).toBe(expected)
      expect(typeof event.command.content).toBe('string')
      expect(Buffer.byteLength(String(event.command.content))).toBeLessThanOrEqual(500)
    }
    const beforeReference = events.length
    const text = 'Alpha 系列。🌎"原文"\n'.repeat(90)
    manager.pushSessionUpdate('call', { kind: 'completed', status: 'completed', triggerVoiceResponse: true,
      summary: '已读取页面。', reference: { callId, text } })
    const parts = events.slice(beforeReference).flatMap(event => event.type === 'rtc_command' ? [event.command] : [])
    expect(parts.at(-1)?.type).toBe('session.commentary.append')
    const restored = parts.slice(0, -1).map(command => {
      expect(command.type).toBe('session.thinking.append')
      expect(Buffer.byteLength(String(command.content))).toBeLessThanOrEqual(500)
      return JSON.parse(String(command.content).split('\n')[1]!) as string
    }).join('')
    expect(restored).toBe(text)
    await send({ type: 'session.output_transcript.delta', delta: 'checking the light' })
    const stats = { type: 'rtc-audio-stats', callId, source: 'mic', micEnabled: true, micPeak: 42,
      mixRunning: false, packetsSent: 350, packetsLost: null, totalAudioEnergy: 1.234 }
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      await manager.handleMedia({ ...stats, deviceLabel: 'private-device' })
      expect(info).toHaveBeenCalledWith('[LiveVoice] RTC audio', expect.objectContaining({
        inputDeltas: 1, outputDeltas: 1, source: 'mic', packetsSent: 350, micPeak: 42,
      }))
      await expect(manager.handleMedia({ ...stats, source: 'private-device' })).rejects.toThrow('live_media_invalid')
      await expect(manager.handleMedia({ ...stats, packetsSent: 'private-device' })).rejects.toThrow('live_media_invalid')
      for (const recoveredReason of ['clock_frozen', 'zero_uplink_energy']) {
        await manager.handleMedia({ ...stats, source: 'mix', recoveredReason })
        expect(info).toHaveBeenLastCalledWith('[LiveVoice] RTC audio', expect.objectContaining({ recoveredReason }))
      }
      for (const recoveredReason of ['private-device', null, {}, 1]) {
        await expect(manager.handleMedia({ ...stats, recoveredReason })).rejects.toThrow('live_media_invalid')
      }
      expect(JSON.stringify(info.mock.calls)).not.toMatch(/private-device|start a test|checking the light/u)
    } finally { info.mockRestore() }
    await manager.handleMedia({ type: 'audio-only', callId })
    await vi.waitFor(() => expect(JSON.stringify(ws.sockets[1]?.sent)).toContain('checking the light'))
    expect(manager.hasSessionCall('call')).toBe(true)
    expect(events.some(event => event.type === 'status' && event.status === 'ended')).toBe(false)
    expect(JSON.stringify([events, result])).not.toContain('sk-openai-live')
    await manager.stopSession(callId)
    expect(persistTurn).toHaveBeenCalledWith(expect.objectContaining({
      userText: 'start a test', modelId: 'gpt-live-1.2', liveVoiceCallTurn: expect.objectContaining({ delegated: true }),
    }))
    expect(persistTurn).toHaveBeenCalledWith(expect.objectContaining({
      assistantText: 'checking the light', modelId: 'gpt-live-1.2',
    }))
    await expect(send(delegation)).rejects.toThrow()
  })

  it('owns exactly one audio-only capture and retires late samples on source change, mute, camera and hangup', async () => {
    const { bindLiveShareAudio } = await import('./live-share-audio')
    const live = new LivePerceptionCoordinator()
    const { callId } = await live.start({ actorKind: 'chat', actorLabel: 'A', sessionId: 'A', rootSessionId: 'A' },
      false, async id => ({ ok: true, callId: id }), async () => true)
    const send = vi.fn()
    const capture = vi.fn(async (_target: unknown, _signal: AbortSignal, _send: (pcm: string) => void) => {})
    const sync = live.sync = vi.fn()
    const detach = bindLiveShareAudio(live, send, capture)
    function tap(sourceKind: 'window' | 'screen' | 'tab' | 'camera') {
      live.authorizeSource(callId!, { sourceKind, ...sourceKind === 'screen' ? { monitorId: 'monitor:primary' }
        : sourceKind === 'window' ? { windowId: 'hwnd:0x1' } : {} })
      live.tap({ callId, tabAudioAvailable: true, frame: { sourceKind, width: 1, height: 1, capturedAt: 1, data: '/9j/', mimeType: 'image/jpeg' } })
    }
    try {
      tap('screen')
      live.setExpanded(true)
      expect(capture).toHaveBeenCalledOnce()
      expect(capture.mock.calls[0]![0]).toEqual({ audio: 'system_exclude_hbs' })
      expect(sync).toHaveBeenCalledWith(callId, expect.stringContaining('系统声音，已排除鸿宝书'), undefined)
      live.setShareAudio(callId!, true, 'hwnd:0x2')
      expect(sync).toHaveBeenCalledWith(callId, expect.stringContaining('[画面伴音] 已开启（仅指定窗口进程声音'), undefined)
      expect(capture.mock.calls[0]![1].aborted).toBe(true)
      expect(capture.mock.calls[1]![0]).toEqual({ audio: 'process', window_id: 'hwnd:0x2' })
      live.setShareAudio(callId!, false)
      expect(sync).toHaveBeenCalledWith(callId, '[画面伴音] 已关闭', undefined)
      capture.mock.calls[1]![2]('stale')
      expect(send).not.toHaveBeenCalledWith(callId, 'stale')
      tap('window')
      expect(capture.mock.calls[2]![0]).toEqual({ audio: 'process', window_id: 'hwnd:0x1' })
      expect(sync).toHaveBeenCalledWith(callId, expect.stringContaining('窗口进程声音'), undefined)
      tap('tab')
      expect(sync).toHaveBeenCalledWith(callId, expect.stringContaining('标签页声音'), undefined)
      expect(live.snapshot().call?.shareAudioEnabled).toBe(true)
      tap('camera')
      expect(live.snapshot().call?.shareAudioEnabled).toBe(false)
      expect(capture).toHaveBeenCalledTimes(3)
      tap('screen')
      live.end(callId!)
      expect(capture.mock.calls[3]![1].aborted).toBe(true)
    } finally { detach() }
  })

  it('separates full duplex turns, consumes requests once, and voices only task and control acknowledgements', async () => {
    const manager = new LiveVoiceSessionManager()
    const events: LiveVoiceEventDto[] = []
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
    const cancelTask = vi.fn().mockResolvedValue({ ok: true, stopped: true })
    const persistTurn = vi.fn().mockResolvedValue(true)
    const started = await manager.startSession({ sessionId: 'events' }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask, cancelTask, readStartupContext: () => '', recallHistory: () => [] },
      onEvent: e => events.push(e), persistTurn, fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
    })
    const callId = started.callId!
    const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event })
    const delegate = (id: string, args: unknown, request?: string) => send({ type: 'session.delegation.created',
      delegation: { id, target: 'client', arguments: JSON.stringify(args), request } })
    await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9', drainOnHangup: true })
    await send({ type: 'session.started' })
    for (const delta of ['一', '二', '三']) {
      await send({ type: 'session.input_transcript.delta', delta })
      await send({ type: 'session.output_transcript.delta', delta })
    }
    expect(events.some(e => e.type === 'turn_sealed')).toBe(false)
    await send({ type: 'response.done' })
    await send({ type: 'session.input_transcript.delta', delta: '旧语音' })
    expect(await delegate('job', { request: '运行测试' }, '次选')).toMatchObject({ command: { type: 'session.commentary.append', delegation_id: 'job' } })
    await delegate('duplicate', {})
    expect(delegateTask).toHaveBeenCalledTimes(1)
    expect(delegateTask).toHaveBeenCalledWith(expect.objectContaining({ request: '运行测试' }))
    await delegate('job2', { request: '  ' }, '回读文件')
    expect(delegateTask).toHaveBeenLastCalledWith(expect.objectContaining({ request: '回读文件' }))
    expect(await delegate('lookup', { target: 'recall_session_history' })).toMatchObject({ command: { type: 'session.thinking.append' } })
    expect(await delegate('stop', { action: 'cancel_session_task' })).toMatchObject({ command: { type: 'session.commentary.append' } })
    expect(cancelTask).toHaveBeenCalledOnce()
    await delegate('bye', { target: 'end_voice_call' })
    expect(events.at(-1)?.type).toBe('remote_hangup_requested')
    await manager.stopSession(callId)
    expect(persistTurn).toHaveBeenCalledTimes(2)
    expect(persistTurn).toHaveBeenCalledWith(expect.objectContaining({ userText: '一二三', assistantText: '一二三' }))
    expect(events.filter(e => e.type === 'turn_persisted')).toHaveLength(1)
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

  it('keeps a renderer-owned Live farewell open to late audio captions and steers a manual interruption without cancelling tools', async () => {
    const manager = new LiveVoiceSessionManager()
    const events: LiveVoiceEventDto[] = []
    const persistTurn = vi.fn(async () => true)
    const started = await manager.startSession({ sessionId: 'rtc-drain' }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }),
      readSessionMetadata: () => ({}), onEvent: e => events.push(e), persistTurn,
      fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
    })
    const callId = started.callId!
    const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event })
    try {
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9', drainOnHangup: true })
      await send({ type: 'session.started' })
      manager.interruptSession(callId)
      expect(events.filter(e => e.type === 'rtc_command')).toEqual([expect.objectContaining({
        command: expect.objectContaining({ type: 'session.instructions.append', event_id: expect.any(String), delegation_id: null }),
      })])
      await send({ type: 'session.input_transcript.delta', delta: '挂了吧' })
      await send({ type: 'session.output_transcript.delta', delta: '下次' })
      await send({ type: 'session.delegation.created', delegation: { id: 'bye', target: 'end_voice_call' } })
      expect(events.filter(e => e.type === 'remote_hangup_requested')).toHaveLength(1)
      expect(manager.hasSessionCall('rtc-drain')).toBe(true)
      await send({ type: 'session.output_transcript.delta', delta: '聊。' })
      await manager.stopSession(callId)
      expect(persistTurn).toHaveBeenCalledWith(expect.objectContaining({ userText: '挂了吧', assistantText: '下次聊。' }))
      expect(manager.hasActiveCall()).toBe(false)
    } finally { await manager.shutdownAll() }
  })

  it('updates only Realtime input processing on microphone changes and preserves it on audio resumption', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const started = await manager.startSession({ sessionId: 'rtc-microphone' }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-realtime-2.1' }),
      connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
    })
    const callId = started.callId!
    const profile = (noiseReduction: string | null) => manager.handleMedia({ callId, type: 'microphone', noiseReduction })
    try {
      const socket = ws.sockets[0]!
      const updates = () => socket.sent.filter(e => e.type === 'session.update')
      expect(updates()[0]).toMatchObject({
        session: {
          audio: {
            input: {
              noise_reduction: null,
              turn_detection: {
                type: 'server_vad',
                threshold: 0.5,
                silence_duration_ms: 800,
              },
            },
          },
        },
      })
      await expect(profile('invalid')).rejects.toThrow('live_media_invalid')
      await profile(null)
      expect(updates()).toHaveLength(1)
      await profile('far_field')
      await profile('far_field')
      expect(updates()).toHaveLength(2)
      expect(updates()[1]).toEqual({ type: 'session.update', event_id: expect.any(String),
        session: { type: 'realtime', audio: { input: { noise_reduction: { type: 'far_field' } } } } })
      await profile(null)
      expect(updates()).toHaveLength(3)
      expect(updates()[2]).toEqual({ type: 'session.update', event_id: expect.any(String),
        session: { type: 'realtime', audio: { input: { noise_reduction: null } } } })
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      await manager.handleMedia({ callId, type: 'rtc', event: { type: 'session.started' } })
      await profile('near_field')
      expect(updates()).toHaveLength(3)
      await manager.handleMedia({ callId, type: 'audio-only' })
      await vi.waitFor(() => expect(ws.sockets[1]?.sent[0]).toMatchObject({
        session: { audio: { input: { noise_reduction: { type: 'near_field' } } } },
      }))
    } finally { await manager.shutdownAll() }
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

  it('replaces cumulative Live duration and confirms only the final receipt without counting startup twice', async () => {
    await withIsolatedVoiceDatabase('live-duration-', async () => {
      const sessionId = createMainOwnedSession({ title: '时长', provisional: false }).id
      const manager = new LiveVoiceSessionManager()
      const { callId } = await manager.startSession({ sessionId }, {
        configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
        fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
      })
      try {
        const send = (type: string, seconds: number) => manager.handleMedia({ callId, type: 'rtc', event: { type, usage: { seconds } } })
        const rows = () => getDb().prepare("SELECT status,durationMs,inputTokens FROM agent_usage_facts WHERE capability='voice.live'").all()
        await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
        await send('session.started', 15)
        await send('session.usage.updated', 18)
        await send('session.usage.updated', 18)
        expect(rows()).toEqual([{ status: 'incomplete', durationMs: 18000, inputTokens: null }])
        await send('session.closed', 20)
        await send('session.usage.updated', 22)
        expect(rows()).toEqual([{ status: 'completed', durationMs: 20000, inputTokens: null }])
      } finally { await manager.shutdownAll() }
    })
  })

  it('accounts once per response across live channels and isolates private or unavailable storage', async () => {
    await withIsolatedVoiceDatabase('live-usage-', async () => {
      const sessionId = createMainOwnedSession({ title: '实时语音', provisional: false }).id
      const manager = new LiveVoiceSessionManager()
      const persistTurn = vi.fn().mockResolvedValue(true)
      const ws = createAutoHandshakeWebSocketHarness()
      const start = async (configSnapshot: AppConfig) => {
        const started = await manager.startSession({ sessionId }, {
          configSnapshot, connectWebSocket: ws.connectWebSocket, persistTurn, readSessionMetadata: () => ({}),
          fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
        })
        expect(started.ok).toBe(true)
        return started.callId!
      }
      const facts = () => getDb().prepare("SELECT * FROM agent_usage_facts WHERE capability='voice.live' ORDER BY rowid").all()
      try {
        const callId = await start(createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }))
        const rtc = (event: unknown) => manager.handleMedia({ type: 'rtc', callId, event })
        await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
        await rtc({ type: 'session.started' })
        await rtc({ type: 'session.input_transcript.delta', delta: '你好' })
        await rtc({ type: 'session.output_transcript.delta', delta: '你好呀' })
        const usage = { input_tokens: 100, output_tokens: 23, input_token_details: { cached_tokens: 70, audio_tokens: 60 },
          output_token_details: { reasoning_tokens: 5 } }
        await rtc({ type: 'session.usage', response: { usage: {} }, session: { usage: { input_tokens: 100 } }, item_id: 'item-a' })
        await rtc({ type: 'session.usage', session: { usage }, response_id: 'a', item_id: 'item-a', event_id: 'first' })
        await rtc({ type: 'response.completed', response: { id: 'a', usage }, event_id: 'second' })
        await rtc({ type: 'session.output_audio.done', response_id: 'a', usage })
        await rtc({ type: 'session.output_transcript.done', item_id: 'b', usage: { output_tokens: 0 } })
        await rtc({ type: 'session.response.done', item_id: 'b', usage: { output_tokens: 0 } })
        await rtc({ type: 'session.usage', event_id: 'bad', usage: { input_tokens: '0', output_tokens: -1 } })
        await manager.stopSession(callId)
        expect(persistTurn.mock.calls[0]?.[0].liveVoiceCallTurn.usage).toMatchObject({
          inputTokens: 100, cachedInputTokens: 70, outputTokens: 23, inputModalities: { audio: 60 },
          responses: [{ responseId: 'a' }, { responseId: 'b' }],
        })
        expect(facts()).toMatchObject([{
          sessionId, kind: 'modality', executor: 'chat', origin: 'chat', mode: 'unknown', trigger: 'unknown',
          status: 'completed', evidence: 'observed', provider: 'openai', model: 'gpt-live-1.2',
          inputTokens: 100, outputTokens: 23, cacheReadInputTokens: 70, cacheMeasuredInputTokens: 100, reasoningTokens: 5,
        }, { inputTokens: null, outputTokens: 0, cacheReadInputTokens: null, cacheMeasuredInputTokens: null, reasoningTokens: null }])

        const realtime = await start(createOpenAiLiveConfig())
        const done = (id: string) => ws.sockets.at(-1)!.serverSendJson({ type: 'response.done', response: { id, usage } })
        done('a')
        done('a')
        await manager.stopSession(realtime)
        expect(facts().at(-1)).toMatchObject({ provider: 'openai', model: 'gpt-realtime-2.1', cacheReadInputTokens: 70 })
        const google = await start(createGoogleLiveConfig({ googleModel: 'gemini-4-live' }))
        const receive = ws.sockets.at(-1)!.serverSendJson
        receive({ serverContent: { inputTranscription: { text: '在吗' } }, usageMetadata: { promptTokenCount: 22, cachedContentTokenCount: 20 } })
        receive({ serverContent: { outputTranscription: { text: '在' }, turnComplete: true },
          usageMetadata: { promptTokenCount: 40, responseTokenCount: 8, thoughtsTokenCount: 3 } })
        receive({ serverContent: { inputTranscription: { text: '谢谢' }, turnComplete: true } })
        receive({ usage_metadata: { prompt_token_count: 41, cached_content_token_count: 0 } })
        manager.sendAudioChunk({ callId: google, pcmBase64: 'AAAAAA==', sampleRate: 16000 })
        receive({ usage_metadata: { prompt_token_count: 41, cached_content_token_count: 0 } })
        await manager.stopSession(google)
        expect(facts()).toHaveLength(5)
        expect(readAgentUsageInDatabase(getDb(), { kind: 'modality', evidence: 'observed' })).toMatchObject({
          measuredRequests: 3, unmeasuredRequests: 2, totalTokens: 134, cachedInputTokens: 160, cacheMeasuredInputTokens: 281,
        })
        expect(facts().slice(-2)).toMatchObject([
          { provider: 'google', model: 'gemini-4-live', inputTokens: 40, outputTokens: 8, cacheReadInputTokens: 20, reasoningTokens: 3 },
          { inputTokens: 41, cacheReadInputTokens: 0, outputTokens: null },
        ])

        const privateCall = await start(createOpenAiLiveConfig())
        for (const conversationContext of [{ lifecycle: { kind: 'ephemeral' } }, { interactionKind: 'local-temporary' }]) {
          updateSessionMeta(sessionId, { metadata: { conversationContext } })
          done(JSON.stringify(conversationContext))
          await Promise.resolve()
        }
        expect(facts()).toHaveLength(5)
        updateSessionMeta(sessionId, { metadata: {} })
        getDb().exec("CREATE TRIGGER reject_live BEFORE INSERT ON agent_usage_facts BEGIN SELECT RAISE(ABORT, 'unavailable'); END")
        done('unavailable')
        await Promise.resolve()
        expect(manager.hasActiveCall()).toBe(true)
        await manager.stopSession(privateCall)
        expect(facts()).toHaveLength(5)
      } finally { await manager.shutdownAll() }
    })
  })

  it.each(['rapid', 'limit'])('rolls over Realtime with bounded silent history and stops on %s expiry', async policy => {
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
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 31_000)
    try {
      first.serverSendJson({ type: 'error', error: { code: 'session_expired', message: 'Maximum session duration reached' } })
      first.callbacks.closed(1001, 'session expired')
      await vi.waitFor(() => expect(ws.sockets[1]?.sent[1]).toMatchObject({ type: 'conversation.item.create' }))
      const second = ws.sockets[1]!
      expect(recallHistory).toHaveBeenCalledWith('chat', {}, started.callId)
      expect(JSON.stringify(second.sent[1])).toContain('较早讨论的行程')
      expect(JSON.stringify(second.sent[1])).not.toContain('早上好')
      expect(second.sent.some(m => m.type === 'response.create')).toBe(false)
      expect(events.some(e => e.type === 'status' && ['ended', 'error'].includes(e.status))).toBe(false)
      second.serverSendJson({ type: 'conversation.item.input_audio_transcription.completed', transcript: '最近的行程' })
      second.serverSendJson({ type: 'response.output_audio_transcript.done', transcript: '刚刚提到' + '长'.repeat(5000) + '最后的更正' })
      second.serverSendJson({ type: 'response.done' })
      if (policy === 'limit') {
        manager.pushSessionUpdate('chat', { kind: 'question', status: 'waiting_question', summary: '待确认的选项', triggerVoiceResponse: true })
      }
      clock.mockReturnValue(Date.now() + 30_000)
      second.callbacks.closed(1000, 'Maximum session duration reached')
      await vi.waitFor(() => expect(ws.sockets[2]?.sent[1]).toMatchObject({ type: 'conversation.item.create' }))
      const third = ws.sockets[2]!
      const seed = JSON.stringify(third.sent[1])
      expect(seed).toContain('较早讨论的行程')
      expect(seed).toContain('最后的更正')
      expect(seed).toContain('最近的行程')
      expect(seed).toContain('刚刚提到')
      expect(seed.length).toBeLessThan(1000)
      expect(seed).not.toContain('早上好')
      expect(third.sent.some(m => m.type === 'response.create')).toBe(policy === 'limit')
      if (policy === 'limit') {
        expect(seed).toContain('待确认的选项')
        third.serverSendJson({ type: 'response.created' })
        third.serverSendJson({ type: 'response.done' })
        for (let i = 2; i < 8; i++) {
          clock.mockReturnValue(Date.now() + 30_000)
          ws.sockets[i]!.callbacks.closed(1000, 'Maximum session duration reached')
          await vi.waitFor(() => expect(ws.sockets[i + 1]?.sent[1]).toMatchObject({ type: 'conversation.item.create' }))
          expect(JSON.stringify(ws.sockets[i + 1]?.sent)).not.toContain('待确认的选项')
        }
        clock.mockReturnValue(Date.now() + 30_000)
      }
      ws.sockets.at(-1)!.callbacks.closed(1000, 'Maximum session duration reached')
      expect(events.filter(event => event.type === 'turn_sealed')).toHaveLength(1)
      expect(manager.hasActiveCall()).toBe(false)
      expect(ws.sockets).toHaveLength(policy === 'limit' ? 9 : 3)
    } finally { clock.mockRestore(); await manager.shutdownAll() }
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

  it('truncates only the interrupted Realtime audio item once and discards cancelled deltas', async () => {
    const events: LiveVoiceEventDto[] = []
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const started = await manager.startSession({ sessionId: 'audio-cut' }, {
      configSnapshot: createOpenAiLiveConfig({ apiKey: 'fixture', openaiVoice: 'marin' }),
      connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}), onEvent: event => events.push(event),
    })
    try {
      const socket = ws.sockets[0]!
      const callId = started.callId!
      const delta = { type: 'response.output_audio.delta', response_id: 'r1', item_id: 'a1', content_index: 2,
        delta: Buffer.alloc(24_000).toString('base64') }
      socket.serverSendJson({ type: 'response.created', response: { id: 'r1' } })
      socket.serverSendJson(delta)
      socket.serverSendJson(delta)
      expect(events.filter(e => e.type === 'status' && e.status === 'speaking')).toHaveLength(1)
      const audio = events.filter(e => e.type === 'audio_out')
      expect(audio.map(e => e.playbackId)).toEqual([1, 1])
      const receipt = { callId, type: 'truncate', playbackId: 1, playedMs: 614 }
      await manager.handleMedia(receipt)
      expect(socket.sent.some(e => e.type === 'conversation.item.truncate')).toBe(false)
      socket.serverSendJson({ type: 'input_audio_buffer.speech_started' })
      socket.serverSendJson(delta)
      socket.serverSendJson({ type: 'response.done', response: { id: 'r1', status: 'cancelled' } })
      await expect(manager.handleMedia({ ...receipt, playedMs: -1 })).rejects.toThrow('live_media_invalid')
      await manager.handleMedia(receipt)
      await manager.handleMedia(receipt)
      expect(socket.sent.filter(e => e.type === 'conversation.item.truncate')).toEqual([
        { type: 'conversation.item.truncate', item_id: 'a1', content_index: 2, audio_end_ms: 614 },
      ])
      socket.serverSendJson({ type: 'response.created', response: { id: 'r2' } })
      socket.serverSendJson(delta)
      socket.serverSendJson({ ...delta, response_id: 'r2', item_id: 'a2' })
      expect(events.filter(e => e.type === 'audio_out').map(e => e.playbackId)).toEqual([1, 1, 2])
      manager.interruptSession(callId)
      await manager.handleMedia({ ...receipt, playbackId: 2, playedMs: 0 })
      expect(socket.sent.at(-1)).toMatchObject({ type: 'conversation.item.truncate', item_id: 'a2', audio_end_ms: 0 })
    } finally { await manager.shutdownAll() }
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
    expect(sessionUpdate.session.audio.input.noise_reduction).toBeNull()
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

  it('prioritizes openai for openai-codex active sessions and falls back to explicitly allowlisted gpt-live-1.2 in auto mode', async () => {
    expect(buildOrderedLiveChannels({ execution: 'google', preferredChannelId: 'meta_muse' })).toEqual(['google-vertex', 'google'])
    expect(buildOrderedLiveChannels({ execution: 'openai', preferredChannelId: 'meta_muse' })).toEqual(['openai'])
    expect(buildOrderedLiveChannels({ execution: 'auto', activeApiProvider: 'openai-codex' })[0]).toBe('openai')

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
        readSessionMetadata: () => ({ apiProvider: 'openai-codex' }),
        persistTurn: async () => true,
      },
    )
    expect(started.ok).toBe(true)
    expect(started.channelId).toBe('openai')
    expect(started.model).toBe('gpt-live-1.2')
    await manager.stopSession(started.callId!)
  })
})
