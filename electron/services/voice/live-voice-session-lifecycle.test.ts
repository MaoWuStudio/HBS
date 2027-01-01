// SPDX-License-Identifier: MPL-2.0
import {
  bothProviders,
  createAutoHandshakeWebSocketHarness,
  createGoogleLiveConfig,
  createMockWebSocketHarness,
  createOpenAiLiveConfig,
  enableMockVoiceSearch,
  installLiveVoiceCleanup,
  withIsolatedVoiceDatabase,
} from './test-support/live-voice-harness'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { readVoiceDelegatedTurnMetadata, VOICE_DELEGATED_TURN_METADATA_KEY, type LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { LivePerceptionCoordinator } from './live-perception-coordinator'
import type { AppConfig } from '../config/config-store'
import { LiveVoiceSessionManager } from './live-voice-session-service'
import { LIVE_SPEECH_PAUSE_MS } from './live-rtc-timeline'
import { readAgentUsageInDatabase } from '../persistence/agent-usage-read-model'
import { getDb, updateSessionMeta } from '../persistence/database/app-database'
import { createMainOwnedSession } from '../persistence/main-owned-session-service'
import { readAppShutdownActivity } from '../config/app-shutdown-activity'
import * as diagnosticJournal from '../harness/runtime-events/diagnostic-journal'

describe('LiveVoiceSessionManager resumption, routing, and hangup lifecycle', () => {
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
    expect(ws.sockets[0]?.sent[0]).toMatchObject({ setup: { proactivity: { proactiveAudio: true, proactiveVideo: true } } })
    ws.sockets[0]!.serverSendJson({ toolCall: { functionCalls: [{ id: 'call', name: 'report_watch_event', args: { watch_id: 'w', summary: '已完成' } }] } })
    await vi.waitFor(() => expect(hit).toHaveBeenCalledWith('w', '已完成'))
    await manager.shutdownAll()
  })

  it('distinguishes a direct spoken Goal command from ordinary conversation', async () => {
    const { spokenGoal, localCallIntent } = await import('./live-call-intent')
    expect(localCallIntent('Okay, stop controlling the window now.')).toBe('cancel')
    expect(localCallIntent('停止控制窗口')).toBe('cancel')
    expect(localCallIntent('别停止控制窗口')).not.toBe('cancel')
    expect(spokenGoal('创建一个持续目标：检查当前页直到我叫停')).toBe('检查当前页直到我叫停')
    expect(spokenGoal('/goal review changes')).toBe('review changes')
    expect(spokenGoal('你觉得创建一个持续目标怎么样？')).toBeUndefined()
    expect(spokenGoal('你喜欢喝茶吗？')).toBeUndefined()
    expect(spokenGoal(undefined)).toBeUndefined()
  })

  it('shares frames without granting an independent observer the call transcript or control channel', async () => {
    const live = new LivePerceptionCoordinator()
    const owner = { actorKind: 'chat' as const, actorLabel: 'A', sessionId: 'A', rootSessionId: 'A' }
    const { callId } = await live.start(owner, false, async id => ({ ok: true, callId: id }), async () => true)
    const target = { sourceKind: 'window' as const, windowId: 'hwnd:0x1' }
    const frame = { ...target, width: 1, height: 1, capturedAt: 1, data: '/9j/', mimeType: 'image/jpeg' as const }
    live.authorizeSource(callId!, target)
    live.tap({ callId, frame })
    const sync = live.sync = vi.fn()
    const lease = live.beginWatch(owner, target, 'watch for changes', null, false, 5000, true, true)
    if (!lease.ok) throw new Error('observation failed')
    const id = lease.projection.watchId
    expect(lease.projection.reusedCallId).toBe(callId)
    expect(sync).not.toHaveBeenCalled()
    expect(live.hit(id, 'no frame yet')).toBe(false)
    live.watchFrame(id, frame, 'observer')
    expect(live.hit(id, 'wrong channel', callId)).toBe(false)
    expect(live.hit(id, 'first')).toBe(true)
    expect(live.hit(id, 'first')).toBe(true)
    expect(live.pendingObservation('A', id)).toMatchObject({ observer: 'routed', observerModel: 'observer', reports: ['first'] })
    expect(live.pendingObservation('B', id)).toBeUndefined()
    live.authorizeSource(callId!, { ...target, windowId: 'hwnd:0x2' })
    expect(lease.signal.aborted).toBe(true)
    expect(live.collection('A', id)).toBeUndefined()
    expect(live.hit(id, 'late')).toBe(false)
    live.end(callId!)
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
      const first = Date.now()
      expect(perception.hit(id, '首帧')).toBe(true)
      vi.advanceTimersByTime(100)
      perception.watchFrame(id, { ...frame, capturedAt: 99 })
      expect(perception.hit(id, '首帧')).toBe(true)
      expect(perception.pendingObservation('s', id)).toMatchObject({
        reportedAt: first, reportTimes: [first], newerCaptureAt: 99, frame: { capturedAt: 1 }, reportEvidence: 'unverified_model_report',
      })
      vi.advanceTimersByTime(1400)
      perception.watchFrame(id, { ...frame, capturedAt: 2 })
      expect(perception.pendingObservation('s', id)).toMatchObject({ capturedFrames: 2, newerCaptureAt: 99 })
      perception.watchFrame(id, { ...frame, capturedAt: 102 })
      expect(perception.hit(id, '第二帧')).toBe(true)
      vi.advanceTimersByTime(500)
      expect(await lease.result).toMatchObject({ status: 'observed', reports: ['首帧', '第二帧'], reportTimes: [first, first + 1500], frame: { capturedAt: 102 } })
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

  it('separates client delegation metadata from a scoped report, without requiring microphone speech', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const owner = { sessionId: 'watcher', rootSessionId: 'watcher', actorKind: 'chat' as const, actorLabel: 'chat' }
    const delegateTask = vi.fn()
    const events: LiveVoiceEventDto[] = []
    const session = await manager.startSession({ sessionId: owner.sessionId, provider: 'openai', model: 'gpt-live-1.2' }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn() },
      onEvent: event => events.push(event), persistTurn: async () => true,
      fetchImpl: async () => Response.json({ transport: { type: 'webrtc', sdp: 'v=0\r\nanswer' } }, { status: 201 }),
    })
    try {
      const callId = session.callId!
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111' })
      const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event })
      await send({ type: 'session.started' })
      const target = { sourceKind: 'window' as const, windowId: 'hwnd:0x123' }
      live.authorizeSource(callId, target)
      live.tap({ callId, frame: { ...target, data: '/9j/dGVzdA==', mimeType: 'image/jpeg', width: 1, height: 1, capturedAt: 1 } })
      const lease = live.beginWatch(owner, target, 'change', null, false, 3000, true)
      if (!lease.ok) throw new Error('watch unavailable')
      const id = lease.projection.watchId
      expect(events.some(e => e.type === 'rtc_command' && JSON.stringify(e.command).includes(id))).toBe(true)
      await send({ type: 'session.delegation.created', delegation: { id: 'metadata', target: 'client' } })
      await send({ type: 'session.delegation.created', delegation: { id: 'request-only', target: 'report_watch_event',
        watch_id: id, request: 'look at this page' } })
      expect(live.pendingObservation(owner.sessionId, id)).toMatchObject({
        reports: [], reportChannel: 'client_delegation', reportEvidence: 'no_report',
      })
      await send({ type: 'response.function_call_arguments.done', call_id: 'typed', name: 'report_watch_event',
        arguments: JSON.stringify({ watch_id: id, summary: 'changed' }) })
      expect(live.pendingObservation(owner.sessionId, id)?.reports).toEqual(['changed'])
      expect(delegateTask).not.toHaveBeenCalled()
    } finally { await manager.shutdownAll() }
  })

  it.each(['gpt-realtime-2.1', 'gpt-realtime-2.1-mini'])('automatically hands off %s to GPT-Live and resumes the original model with call history', async model => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const configSnapshot = createOpenAiLiveConfig()
    configSnapshot.voiceSettings!.live = { execution: 'auto' }
    Object.assign(configSnapshot.providers.openai!, {
      modelAllowlistMode: 'explicit', modelAllowlist: [...new Set(['gpt-live-1.2', 'gpt-transcribe', 'gpt-realtime-2.1-mini', model])],
    })
    const events: LiveVoiceEventDto[] = []
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, summary: 'started' })
    const persistTurn = vi.fn().mockResolvedValue(true)
    const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({
      session: { id: 'private-session' }, transport: { type: 'webrtc', sdp: 'v=0\r\nanswer' },
    }, { status: 201 }))
    const started = await manager.startSession({ sessionId: 'call' }, {
      configSnapshot, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({ preferredApiProvider: 'openai' }),
      sessionAgentBridge: { readStartupContext: () => 'project alpha', delegateTask, cancelTask: vi.fn(), recallHistory: () => [] },
      fetchImpl, persistTurn, onEvent: event => events.push(event),
    })
    expect(started).toMatchObject({ ok: true, model })
    expect(fetchImpl).not.toHaveBeenCalled()
    const checkAudioSession = (index: number) => {
      const setup = ws.sockets[index]!.sent[0]!.session as { instructions: string; tools: unknown[] }
      expect(setup.instructions).toContain('Each attached image shows a single moment.')
      expect(setup.instructions).toContain('delegate a one-time desktop observation')
      expect(setup.instructions).not.toContain('you can see the live video yourself')
      expect(setup.tools).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'control_live_video' }),
        expect.objectContaining({ name: 'delegate_to_session_agent' }),
      ]))
    }
    checkAudioSession(0)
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
    expect(String(init.body)).toContain('HongBaoShu (鸿宝书) is the host application')
    expect(String(init.body)).toContain('shared audio')
    expect(String(init.body)).toContain('you can see the live video yourself')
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
      mixRunning: false, packetsSent: 350, packetsLost: null, totalAudioEnergy: 1.234, micSampleAgeMs: 9, micIdleMs: 1_350 }
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const diagnostics = vi.spyOn(diagnosticJournal, 'recordDiagnostic')
    onTestFinished(() => { diagnostics.mockRestore() })
    try {
      await manager.handleMedia({ type: 'audio-capture', callId, capture: {
        micSampleRate: 16000, micChannels: 1, echoCancellation: false, deviceId: 'private-device',
      } })
      expect(info).toHaveBeenCalledWith('[LiveVoice] Audio capture', {
        call: expect.any(String), micSampleRate: 16000, micChannels: 1, echoCancellation: false,
      })
      await expect(manager.handleMedia({ type: 'audio-capture', callId, capture: { micChannels: 0 } })).rejects.toThrow('live_media_invalid')
      const encoding = { codec: 'opus', rtpClockHz: 48000, codecChannels: 2, opusStereo: false, trackChannels: 1, payloadKbps: 28.4 }
      await manager.handleMedia({ ...stats, deviceLabel: 'private-device', encoding: { ...encoding, sdp: 'private-device' } })
      expect(info).toHaveBeenCalledWith('[LiveVoice] RTC audio', expect.objectContaining(encoding))
      for (const invalid of [{ codec: 'private-device' }, { trackSampleRate: Infinity }, { payloadKbps: -1 }, { opusStereo: 'yes' }]) {
        await expect(manager.handleMedia({ ...stats, encoding: invalid })).rejects.toThrow('live_media_invalid')
      }
      expect(info).toHaveBeenCalledWith('[LiveVoice] RTC audio', expect.objectContaining({
        inputDeltas: 1, outputDeltas: 1, source: 'mic', packetsSent: 350, micPeak: 42,
        micSampleAgeMs: 9, micIdleMs: 1_350,
      }))
      const video = { callId, type: 'rtc-video-stats', stats: { encodedWidth: 1056, targetFps: 8, limitFps: 8, encodedFps: 7, trackId: 'private-device' } }
      await manager.handleMedia(video)
      expect(info).toHaveBeenLastCalledWith('[LiveVoice] RTC video', { call: expect.any(String), encodedWidth: 1056, targetFps: 8, limitFps: 8, encodedFps: 7 })
      await expect(manager.handleMedia({ ...video, stats: { encodedWidth: 'private-device' } })).rejects.toThrow('live_media_invalid')
      for (const [senderSequence, framesSent] of [[1, 18], [1, 20], [1, 20], [2, 25], [1, 21]]) {
        await manager.handleMedia({ ...video, stats: { ...video.stats, senderSequence, framesSent } })
      }
      await expect(manager.handleMedia({ ...stats, source: 'private-device' })).rejects.toThrow('live_media_invalid')
      await expect(manager.handleMedia({ ...stats, packetsSent: 'private-device' })).rejects.toThrow('live_media_invalid')
      await expect(manager.handleMedia({ ...stats, micIdleMs: 'private-device' })).rejects.toThrow('live_media_invalid')
      await expect(manager.handleMedia({ ...stats, micSampleAgeMs: -1 })).rejects.toThrow('live_media_invalid')
      for (const recoveredReason of ['clock_frozen', 'zero_uplink_energy']) {
        await manager.handleMedia({ ...stats, source: 'mix', recoveredReason })
        expect(info).toHaveBeenLastCalledWith('[LiveVoice] RTC audio', expect.objectContaining({ recoveredReason }))
      }
      for (const recoveredReason of ['private-device', null, {}, 1]) {
        await expect(manager.handleMedia({ ...stats, recoveredReason })).rejects.toThrow('live_media_invalid')
      }
      expect(JSON.stringify(info.mock.calls)).not.toMatch(/private-device|start a test|checking the light/u)
    } finally { info.mockRestore() }
    expect(await manager.handleMedia({ type: 'audio-only', callId })).toMatchObject({ model })
    await vi.waitFor(() => expect(JSON.stringify(ws.sockets[1]?.sent)).toContain('checking the light'))
    checkAudioSession(1)
    const restoredContext = ws.sockets[1]!.sent.find(packet => packet.type === 'conversation.item.create') as
      { item: { content: { text: string }[] } }
    const seed = restoredContext.item.content[0]!.text
    expect(seed).toContain('start a test')
    expect(seed).toContain('已读取页面。')
    expect(seed).toContain(JSON.stringify(text.trim()))
    expect(seed).not.toContain('当前画面。')
    expect(ws.sockets[1]!.sent.some(packet => packet.type === 'response.create')).toBe(false)
    expect(manager.hasSessionCall('call')).toBe(true)
    expect(events.some(event => event.type === 'status' && event.status === 'ended')).toBe(false)
    expect(JSON.stringify([events, result])).not.toContain('sk-openai-live')
    await manager.stopSession(callId)
    const records = diagnostics.mock.calls.map(([event]) => event).filter(event => event.kind === 'voice_video')
    expect(records.filter(event => event.videoStage === 'final')).toMatchObject([{
      videoWire: 'rtc', framesSent: 45, videoLimitFps: 8, videoTargetFps: 8,
    }])
    expect(JSON.stringify(records)).not.toContain('private-device')
    expect(persistTurn).toHaveBeenCalledWith(expect.objectContaining({
      userText: 'start a test', modelId: 'gpt-live-1.2', liveVoiceCallTurn: expect.objectContaining({ delegated: true }),
    }))
    expect(persistTurn).toHaveBeenCalledWith(expect.objectContaining({
      assistantText: 'checking the light', modelId: 'gpt-live-1.2',
    }))
    await expect(send(delegation)).rejects.toThrow()
  })

  it('hands off silent task state across both connection races without replaying actions, images or foreign calls', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createMockWebSocketHarness((socket, packet) => {
      if (packet.type === 'session.update' && ws.sockets.length === 1) queueMicrotask(() => socket.serverSendJson({ type: 'session.updated' }))
    })
    const offers: string[] = []
    const events: LiveVoiceEventDto[] = []
    const persistTurn = vi.fn(async () => true)
    const { callId } = await manager.startSession({ sessionId: 'switch' }, {
      configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket,
      readSessionMetadata: () => ({}), persistTurn, onEvent: event => events.push(event),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body))
        offers.push(JSON.stringify(body.session.input))
        return Response.json({ transport: { sdp: 'v=0\r\nanswer' } })
      },
    })
    if (!callId) throw new Error('missing call')
    const share = () => manager.handleMedia({ type: 'offer', callId, sdp: 'v=0\r\nm=audio 9' })
    const started = () => manager.handleMedia({ type: 'rtc', callId, event: { type: 'session.started' } })
    const update = { callId, kind: 'completed', status: 'completed', triggerVoiceResponse: false } as const
    try {
      manager.pushSessionUpdate('switch', { ...update, kind: 'progress', status: 'working', summary: 'OPENING_TAB' })
      manager.pushSessionUpdate('switch', { ...update, kind: 'approval', status: 'waiting_approval', summary: 'WAIT_FOR_PERMISSION' })
      manager.pushSessionUpdate('switch', { ...update, kind: 'chat', status: 'idle', summary: 'PRIVATE_CHAT',
        images: [{ data: 'IMAGE_BYTES', mimeType: 'image/png' }] })
      await share()
      expect(offers[0]).toContain('OPENING_TAB')
      expect(offers[0]).toContain('WAIT_FOR_PERMISSION')
      expect(offers[0]).not.toMatch(/PRIVATE_CHAT|IMAGE_BYTES/)
      const evidence = 'A页 🌏'.repeat(120) + 'END_OF_RESULT'
      manager.pushSessionUpdate('switch', { ...update, summary: 'TAB_OPENED', reference: { callId, text: evidence } })
      await started()
      const commands = events.flatMap(event => event.type === 'rtc_command' ? [event.command] : [])
      expect(commands.length).toBeGreaterThan(1)
      for (const command of commands) {
        expect(command).toMatchObject({ type: 'session.thinking.append', delegation_id: null })
        expect(Buffer.byteLength(String(command.content))).toBeLessThanOrEqual(500)
      }
      const extra = commands.map(command => JSON.parse(String(command.content).split('\n')[1]!)).join('')
      expect(extra).toContain('TAB_OPENED')
      expect(extra).toContain(evidence)
      manager.pushSessionUpdate('switch', { ...update, callId: 'unrelated', summary: 'DIFFERENT_CALL' })
      manager.pushSessionUpdate('switch', { ...update, summary: 'FOREIGN_DATA', reference: { callId: 'unrelated', text: 'OTHER_PAGE' } })
      await manager.handleMedia({ type: 'audio-only', callId })
      manager.pushSessionUpdate('switch', { ...update, kind: 'question', status: 'waiting_question', summary: 'CHOOSE_NEXT_TAB' })
      const resumed = ws.sockets[1]!
      await vi.waitFor(() => expect(resumed.sent[0]?.type).toBe('session.update'))
      resumed.serverSendJson({ type: 'session.updated' })
      const sent = JSON.stringify(resumed.sent)
      expect(sent).toContain('TAB_OPENED')
      expect(sent).toContain(evidence)
      expect(sent).not.toMatch(/WAIT_FOR_PERMISSION|DIFFERENT_CALL|FOREIGN_DATA|OTHER_PAGE|IMAGE_BYTES|PRIVATE_CHAT|response\.create/)
      expect(sent.match(/CHOOSE_NEXT_TAB/g)).toHaveLength(1)
      expect(sent.indexOf('TAB_OPENED')).toBeLessThan(sent.indexOf('CHOOSE_NEXT_TAB'))
      await share()
      expect(offers[1]).toContain('CHOOSE_NEXT_TAB')
      expect(offers[1]).toContain(evidence)
      const before = events.length
      await started()
      expect(events.slice(before).some(event => event.type === 'rtc_command')).toBe(false)
    } finally { await manager.shutdownAll() }
    expect(persistTurn).not.toHaveBeenCalled()
  })

  it('reads long hidden results by task ID on both transports without reopening ordinary chat history', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const recallHistory = vi.fn(() => [])
    const events: LiveVoiceEventDto[] = []
    const { callId } = await manager.startSession({ sessionId: 'task-session' }, {
      configSnapshot: createOpenAiLiveConfig(), connectWebSocket: ws.connectWebSocket,
      readSessionMetadata: () => ({}), onEvent: event => events.push(event),
      sessionAgentBridge: { delegateTask: vi.fn(), cancelTask: vi.fn(), recallHistory },
      fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\nanswer' } }),
    })
    if (!callId) throw new Error('missing call')
    try {
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      await manager.handleMedia({ callId, type: 'rtc', event: { type: 'session.started' } })
      manager.pushSessionUpdate('task-session', { callId, requestId: 'task-one', kind: 'completed', status: 'completed',
        summary: 'done', reference: { callId, text: '文'.repeat(11000) + 'SECRET_TEST_RESULT' }, triggerVoiceResponse: false })
      const lookup = { type: 'response.function_call_arguments.done', name: 'recall_session_history',
        call_id: 'lookup', arguments: JSON.stringify({ taskId: 'task-one', query: 'SECRET_TEST_RESULT' }) }
      const result = await manager.handleMedia({ callId, type: 'rtc', event: lookup })
      expect(result.command?.type).toBe('session.thinking.append')
      expect(result.command?.content).toContain('SECRET_TEST_RESULT')
      await manager.handleMedia({ callId, type: 'audio-only' })
      await vi.waitFor(() => expect(JSON.stringify(ws.sockets[1]?.sent)).toContain('task-one'))
      const socket = ws.sockets[1]!
      expect(JSON.stringify(socket.sent)).not.toContain('SECRET_TEST_RESULT')
      socket.serverSendJson({ ...lookup, call_id: 'denied', arguments: JSON.stringify({ taskId: 'task-one', sessionId: 'elsewhere' }) })
      await vi.waitFor(() => expect(JSON.stringify(socket.sent)).toContain('voice_task_result_unavailable'))
      expect(JSON.stringify(socket.sent)).not.toContain('SECRET_TEST_RESULT')
      socket.serverSendJson(lookup)
      await vi.waitFor(() => expect(JSON.stringify(socket.sent)).toContain('SECRET_TEST_RESULT'))
      expect(recallHistory).not.toHaveBeenCalled()
    } finally { await manager.shutdownAll() }
  })

  it.each(['end', 'error'])('starts every share silently and keeps a manual audio grant only across frames of that same share (%s)', async ending => {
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
      expect(live.snapshot().call).toMatchObject({ videoActive: true, shareAudioEnabled: false })
      expect(live.microphoneSource(callId!)).not.toBeNull()
      expect(sync).toHaveBeenCalledWith(callId, expect.stringContaining('画面伴音已关闭'), undefined)
      expect(capture).not.toHaveBeenCalled()
      expect(live.setShareAudio(callId!, true)).toBe(true)
      expect(live.microphoneSource(callId!)).toBeNull()
      live.tap({ callId, frame: { sourceKind: 'screen', width: 1, height: 1, capturedAt: 2, data: '/9j/', mimeType: 'image/jpeg' } })
      expect(live.snapshot().call?.shareAudioEnabled).toBe(true)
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
      expect(live.snapshot().call?.shareAudioEnabled).toBe(false)
      expect(live.snapshot().call?.shareAudioWindowId).toBeUndefined()
      expect(capture).toHaveBeenCalledTimes(2)
      expect(live.setShareAudio(callId!, true)).toBe(true)
      expect(capture.mock.calls[2]![0]).toEqual({ audio: 'process', window_id: 'hwnd:0x1' })
      expect(sync).toHaveBeenCalledWith(callId, expect.stringContaining('窗口进程声音'), undefined)
      tap('tab')
      expect(capture.mock.calls[2]![1].aborted).toBe(true)
      expect(live.snapshot().call?.shareAudioEnabled).toBe(false)
      expect(live.setShareAudio(callId!, true)).toBe(true)
      expect(sync).toHaveBeenCalledWith(callId, expect.stringContaining('标签页声音'), undefined)
      expect(live.snapshot().call?.shareAudioEnabled).toBe(true)
      tap('camera')
      expect(live.snapshot().call?.shareAudioEnabled).toBe(false)
      expect(capture).toHaveBeenCalledTimes(3)
      tap('screen')
      expect(live.snapshot().call?.shareAudioEnabled).toBe(false)
      expect(live.setShareAudio(callId!, true)).toBe(true)
      live.tap({ callId, frame: null })
      expect(capture.mock.calls[3]![1].aborted).toBe(true)
      tap('screen')
      expect(live.snapshot().call?.shareAudioEnabled).toBe(false)
      expect(capture).toHaveBeenCalledTimes(4)
      expect(live.setShareAudio(callId!, true)).toBe(true)
      if (ending === 'error') {
        live.event({ type: 'status', callId: callId!, status: 'error' })
        expect(capture.mock.calls[4]![1].aborted).toBe(true)
        capture.mock.calls[4]![2]('after-error')
        expect(send).not.toHaveBeenCalledWith(callId, 'after-error')
      }
      live.end(callId!)
      expect(capture.mock.calls[4]![1].aborted).toBe(true)
    } finally { detach() }
  })

  it('isolates delayed duplex captions from commands, preserves fresh requests and coalesces only replaceable step updates', async () => {
    const manager = new LiveVoiceSessionManager()
    const events: LiveVoiceEventDto[] = []
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
    const persistTurn = vi.fn().mockResolvedValue(true)
    const started = await manager.startSession({ sessionId: 'rtc-delay' }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn() }, onEvent: e => events.push(e), persistTurn,
      fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
    })
    const callId = started.callId!
    const send = (event: unknown, elapsedMs: number, micIdleMs: number) =>
      manager.handleMedia({ callId, type: 'rtc', event, elapsedMs, micIdleMs, receivedAt: Date.now() })
    const line = (event_id: string, delta: string, start_ms: number, user = true) => ({
      type: user ? 'session.input_transcript.delta' : 'session.output_transcript.delta',
      start_ms, end_ms: start_ms + 400, event_id, delta,
    })
    const ask = (id: string, offset_ms: number, target = 'client') =>
      ({ type: 'session.delegation.created', offset_ms, delegation: { id, target } })
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    try {
      await manager.handleMedia({ type: 'offer', callId, sdp: 'v=0\r\nm=audio 9', drainOnHangup: true })
      await send({ type: 'session.started' }, 0, 0)
      await send(line('out', '完成。', 2_000, false), 2_700, 200)
      await send(line('suspect', '好，拜拜', 3_000), 43_400, 9_000)
      await send(line('suspect', '好，拜拜', 3_000), 43_500, 9_100)
      await send(line('reply', '再见。', 3_500, false), 44_000, 9_600)
      await send(line('praise', '，这次不错', 4_000), 45_000, 10_600)
      const skipped = await send(ask('late', 4_600), 46_000, 11_600)
      expect(skipped.command).toMatchObject({ type: 'session.thinking.append', delegation_id: 'late' })
      expect(info).toHaveBeenCalledWith('[LiveVoice] RTC delegation', expect.objectContaining({
        inputLagMs: 40_600, delegationLagMs: 41_400, unverified: true,
      }))
      expect(JSON.stringify(info.mock.calls)).not.toContain('拜拜')
      const captions = events.filter(e => e.type === 'transcript')
      expect(captions.filter(e => e.role === 'user' && !e.final)).toHaveLength(2)
      expect(captions.find(e => e.role === 'user' && e.final)).toMatchObject({
        text: '好，拜拜，这次不错', startMs: 3_000, endMs: 4_400, unverified: true,
      })
      expect(new Set(captions.filter(e => e.role === 'assistant').map(e => e.itemId)).size).toBe(1)
      await send(line('quiet', '挂了', 47_000), 47_500, 13_100)
      await send(ask('end', 47_600, 'end_voice_call'), 47_800, 13_400)
      expect(events.some(e => e.type === 'remote_hangup_requested')).toBe(false)
      await send(line('now', '向下滑', 49_000), 49_500, 80)
      await send(ask('out-of-order', 48_500), 49_550, 130)
      expect(delegateTask).not.toHaveBeenCalled()
      await send(line('ack', '好的', 49_600, false), 50_100, 680)
      expect((await send(ask('fresh', 50_000), 50_200, 780)).command?.type).toBe('session.thinking.append')
      expect(delegateTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ request: '向下滑' }))

      const step = (summary: string) => manager.pushSessionUpdate('rtc-delay', {
        kind: 'progress', status: 'working', summary: '[执行进展] ' + summary, triggerVoiceResponse: false,
      })
      step('1')
      const first = events.at(-1)
      if (first?.type !== 'rtc_command') throw new Error('missing progress')
      step('2')
      step('3')
      expect(events.at(-1)).toBe(first)
      await send({ type: 'session.thinking.appended', client_event_id: first.command.event_id }, 51_000, 0)
      const latest = events.at(-1)
      if (latest?.type !== 'rtc_command') throw new Error('missing progress')
      expect(latest.command.content).toBe('[执行进展] 3')
      step('4')
      manager.pushSessionUpdate('rtc-delay', { kind: 'completed', status: 'completed', summary: '完成', triggerVoiceResponse: true })
      const result = events.at(-1)
      expect(result).toMatchObject({ command: { type: 'session.commentary.append', content: expect.stringContaining('完成') } })
      await send({ type: 'session.thinking.appended', client_event_id: latest.command.event_id }, 52_000, 0)
      expect(events.at(-1)).toBe(result)
      await manager.stopSession(callId)
      expect(persistTurn).toHaveBeenCalledWith(expect.objectContaining({
        userText: '好，拜拜，这次不错', liveVoiceCallTurn: expect.objectContaining({ unverifiedInput: true }),
      }))
    } finally { info.mockRestore(); await manager.shutdownAll() }
  })

  it('quarantines silent RTC input across tool retries and splits later speech without requiring response.done', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const events: LiveVoiceEventDto[] = []
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
    const persistTurn = vi.fn().mockResolvedValue(true)
    const started = await manager.startSession({ sessionId: 'rtc-quiet' }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn() }, onEvent: e => events.push(e), persistTurn,
      fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
    })
    const callId = started.callId!
    const send = (event: unknown, timing = {}) => manager.handleMedia({ callId, type: 'rtc', event, ...timing })
    const line = (start_ms: number, delta: string) => ({
      type: 'session.input_transcript.delta', start_ms, end_ms: start_ms + 200, delta,
    })
    const ask = (id: string, request: string) => ({ type: 'session.delegation.created', delegation: { id, target: 'client', request } })
    try {
      await manager.handleMedia({ type: 'offer', callId, sdp: 'v=0\r\nm=audio 9', drainOnHangup: true })
      await send({ type: 'session.started' })
      const mute = (muted: boolean) => live.levels({ callId, muted, speakerMuted: false, micLevel: 0, outputLevel: 0, elapsedSeconds: 1 })
      mute(true)
      const early = await send(ask('early', '检查文件'))
      expect(early.command?.content).toContain('原任务状态不变')
      await send(line(1_000, '挂断'))
      mute(false)
      await send(ask('muted', '检查文件'))
      await send(line(18_600, '你好'), { elapsedMs: 19_000, micIdleMs: 5_100, micSilent: true })
      await send({ type: 'session.output_transcript.delta', delta: '你好', start_ms: 19_000, end_ms: 19_300 })
      await send(line(36_600, '第一句'), { elapsedMs: 37_200, micIdleMs: 120 })
      await send({ type: 'session.output_transcript.delta', delta: '嗯', start_ms: 36_700, end_ms: 37_000 })
      await send(line(37_200, '还没说完'), { elapsedMs: 37_800, micIdleMs: 100 })
      await send(line(48_200, '第二句'))
      await send(line(55_000, '执行'), { micSilent: true })
      await send(ask('phantom', '执行'))
      await send(ask('retry', '重试'))
      await send({ type: 'response.function_call_arguments.done', name: 'end_voice_call', call_id: 'bye', arguments: '{}' })
      expect(delegateTask).not.toHaveBeenCalled()
      expect(events.some(e => e.type === 'remote_hangup_requested')).toBe(false)
      await send(line(57_000, '检查目录'), { elapsedMs: 57_400, micIdleMs: 50 })
      await send(ask('real', '检查目录'))
      expect(delegateTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ request: '检查目录' }))
      const result = { callId, requestId: 'run', answeredRequestId: 'spoken', kind: 'completed' as const, status: 'completed' as const,
        triggerVoiceResponse: true, summary: '检查结束，发现两项。', reference: { callId, text: 'private evidence' } }
      manager.pushSessionUpdate('rtc-quiet', { ...result, callId: 'other', summary: 'wrong owner' })
      manager.pushSessionUpdate('rtc-quiet', result)
      manager.pushSessionUpdate('rtc-quiet', result)
      manager.pushSessionUpdate('rtc-quiet', { ...result, requestId: 'silent', triggerVoiceResponse: false, summary: 'silent' })
      await manager.stopSession(callId)
      expect(persistTurn.mock.calls.flatMap(([input]) => input.liveVoiceCallTurn?.taskResults ?? []))
        .toEqual([{ requestId: 'spoken', status: 'completed', summary: result.summary }])
      expect(JSON.stringify(persistTurn.mock.calls)).not.toContain('private evidence')
      const rows = events.flatMap(e => e.type === 'transcript' && e.role === 'user' && e.final ? [e] : [])
      expect(rows.map(e => [e.text, !!e.unverified])).toEqual([
        ['挂断', true], ['你好', true], ['第一句还没说完', false], ['第二句', false], ['执行', true], ['检查目录', false],
      ])
      expect(new Set(rows.map(e => e.itemId)).size).toBe(rows.length)
      expect(persistTurn).toHaveBeenCalledWith(expect.objectContaining({
        userText: '你好', liveVoiceCallTurn: expect.objectContaining({ unverifiedInput: true }),
      }))
    } finally { await manager.shutdownAll() }
  })

  it('splits successive microphone questions after an intervening answer, without splitting on brief overlap', async () => {
    const manager = new LiveVoiceSessionManager()
    const persistTurn = vi.fn().mockResolvedValue(true)
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
    const { callId } = await manager.startSession({ sessionId: 'rtc-followups' }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn() }, persistTurn,
      fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
    })
    const line = (role: 'input' | 'output', start: number, end: number, delta: string) => manager.handleMedia({
      callId, type: 'rtc', event: { type: `session.${role}_transcript.delta`, start_ms: start, end_ms: end, delta },
      elapsedMs: end + 650, micIdleMs: 80,
    })
    try {
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      await manager.handleMedia({ callId, type: 'rtc', event: { type: 'session.started' } })
      await line('input', 3400, 4600, '请看')
      await line('output', 4200, 5000, '嗯')
      await line('input', 5200, 6200, '第一项')
      await line('output', 6200, 6400, '好')
      await line('output', 7400, 7600, '的')
      await line('input', 8000, 11200, '的状态')
      await line('output', 11000, 12600, '正在处理')
      await line('output', 12600, 14600, '，即将完成')
      await line('input', 14800, 19200, '改看第二项')
      await line('output', 19000, 21400, '第二项已完成')
      await line('input', 22800, 25600, '回到第一项')
      await manager.handleMedia({ callId, type: 'rtc', event: {
        type: 'session.delegation.created', offset_ms: 18000, delegation: { id: 'old', target: 'client' },
      } })
      expect(delegateTask).not.toHaveBeenCalled()
      await manager.stopSession(callId!)
      expect(persistTurn.mock.calls.map(([x]) => x.userText)).toEqual(['请看第一项的状态', '改看第二项', '回到第一项'])
    } finally { await manager.shutdownAll() }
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

  it('keeps conversation repairs with Live and yields optional task acknowledgements to continuing speech', async () => {
    const manager = new LiveVoiceSessionManager()
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
    const persistTurn = vi.fn().mockResolvedValue(true)
    const started = await manager.startSession({ sessionId: 'duplex' }, {
      configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn() }, persistTurn,
      fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
    })
    const callId = started.callId!
    const send = (event: unknown, micIdleMs?: number) => manager.handleMedia({ callId, type: 'rtc', event, micIdleMs })
    const say = (delta: string) => send({ type: 'session.input_transcript.delta', delta })
    const delegate = (id: string, request?: string, micIdleMs?: number) => send({
      type: 'session.delegation.created', delegation: { id, target: 'client', request },
    }, micIdleMs)
    try {
      await manager.handleMedia({ type: 'offer', callId, sdp: 'v=0\r\nm=audio 9' })
      await send({ type: 'session.started' })
      await say('关掉游戏')
      expect(await delegate('start')).toMatchObject({ optionalAcknowledgement: true,
        command: { type: 'session.commentary.append', delegation_id: 'start' } })
      await say('再打开 Edge')
      delegateTask.mockResolvedValueOnce({ ok: true, delivery: 'steered' })
      expect(await delegate('edge')).toMatchObject({ command: { type: 'session.thinking.append', delegation_id: 'edge' } })
      for (const phrase of ['等下等下，你听我说', '就是比如刚刚我其实话我还没说完，你就', '就开始抢话', '你为什么老是打断我？']) {
        await say(phrase)
        expect(await delegate(phrase, '调查语音问题'), phrase).toMatchObject({ command: { type: 'session.thinking.append' } })
      }
      await say('喂，你还在吗？')
      expect(await delegate('check', '联系主任务')).toMatchObject({ command: { type: 'session.commentary.append' } })
      expect(delegateTask).toHaveBeenCalledTimes(2)

      vi.useFakeTimers()
      try {
        await say('你还在吗')
        const replied = vi.fn()
        const checking = delegate('just-finished', undefined, 37).then(replied)
        const duplicate = delegate('same-utterance', undefined, 37)
        await vi.advanceTimersByTimeAsync(LIVE_SPEECH_PAUSE_MS - 37 - 1)
        expect(replied).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        await checking
        expect(replied).toHaveBeenCalledWith(expect.objectContaining({
          optionalAcknowledgement: true, command: expect.objectContaining({ type: 'session.commentary.append' }),
        }))
        expect(await duplicate).toMatchObject({ command: { type: 'session.thinking.append' } })

        await say('你听得到我吗')
        const resumed = delegate('resuming', undefined, 37)
        await say('接着打开 Edge')
        await delegate('work-now', '接着打开 Edge')
        expect(delegateTask).toHaveBeenLastCalledWith(expect.objectContaining({ request: '接着打开 Edge' }))
        await vi.advanceTimersByTimeAsync(LIVE_SPEECH_PAUSE_MS)
        expect(await resumed).toMatchObject({ command: { type: 'session.thinking.append' } })

        await send({ type: 'session.input_transcript.delta', start_ms: 1400, end_ms: 2000, delta: '你在吗' })
        const earlier = send({ type: 'session.delegation.created', offset_ms: 1800, delegation: { id: 'prior', target: 'client' } })
        await send({ type: 'session.output_transcript.delta', delta: '在' })
        await vi.advanceTimersByTimeAsync(LIVE_SPEECH_PAUSE_MS)
        expect(await earlier).toMatchObject({ command: { type: 'session.thinking.append' } })
        await send({ type: 'session.output_transcript.done' })
      } finally { vi.useRealTimers() }

      await say('帮我查日志，看看你为什么抢话')
      expect(await delegate('investigation', undefined, 37)).toMatchObject({ command: { type: 'session.thinking.append' } })
      expect(delegateTask).toHaveBeenLastCalledWith(expect.objectContaining({ request: '帮我查日志，看看你为什么抢话' }))
      let finish!: () => void
      delegateTask.mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ ok: true, delivery: 'started' })
      }))
      await say('打开浏览器')
      const first = delegate('slow')
      await vi.waitFor(() => expect(finish).toBeTypeOf('function'))
      await say('然后打开 Reddit')
      finish()
      expect(await first).toMatchObject({ command: { type: 'session.thinking.append' } })
      delegateTask.mockResolvedValueOnce({ ok: false, error: '浏览器不可用' })
      expect(await delegate('continue', undefined, 10)).toMatchObject({
        command: { type: 'session.commentary.append', content: '浏览器不可用' },
      })
      expect(delegateTask).toHaveBeenLastCalledWith(expect.objectContaining({ request: '然后打开 Reddit' }))
      await manager.stopSession(callId)
      expect(persistTurn).toHaveBeenCalledWith(expect.objectContaining({ userText: '就开始抢话' }))
    } finally { await manager.shutdownAll() }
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

  it.each([['openai', 24000], ['google', 16000]] as const)('measures %s PCM payload after resampling without logging samples', async (provider, rate) => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    const started = await manager.startSession({ sessionId: 'audio-metrics' }, {
      configSnapshot: provider === 'openai' ? createOpenAiLiveConfig() : createGoogleLiveConfig({ googleModel: 'gemini-4-live' }),
      connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
    })
    const clock = vi.spyOn(performance, 'now')
    try {
      const pcmBase64 = Buffer.alloc(rate * 2, 42).toString('base64')
      for (let second = 0; second <= 5; second++) {
        clock.mockReturnValue(second * 1000)
        expect(manager.sendAudioChunk({ callId: started.callId, pcmBase64, sampleRate: rate })).toBe(true)
      }
      const samples = info.mock.calls.filter(([tag]) => tag === '[LiveVoice] PCM audio')
      expect(samples).toHaveLength(2)
      expect(samples[0]?.[1]).toMatchObject({ sampleRate: rate, channels: 1, codec: 'pcm16le', nominalKbps: rate * 16 / 1000 })
      expect(samples[0]?.[1]).not.toHaveProperty('payloadKbps')
      expect(samples[1]?.[1]).toMatchObject({ payloadKbps: rate * 16 / 1000 })
      expect(JSON.stringify(samples)).not.toContain(pcmBase64.slice(0, 12))
    } finally {
      clock.mockRestore()
      info.mockRestore()
      await manager.shutdownAll()
    }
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
      const report = vi.spyOn(console, 'info').mockImplementation(() => {})
      manager.sendAudioChunk({ callId, pcmBase64: 'AAAAAA==', sampleRate: 16000 })
      expect(report).toHaveBeenCalledWith('[LiveVoice] PCM audio', expect.objectContaining({ sampleRate: 24000 }))
      report.mockClear()
      await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9' })
      await manager.handleMedia({ callId, type: 'rtc', event: { type: 'session.started' } })
      await profile('near_field')
      expect(updates()).toHaveLength(3)
      await manager.handleMedia({ callId, type: 'audio-only' })
      await vi.waitFor(() => expect(ws.sockets[1]?.sent[0]).toMatchObject({
        session: { audio: { input: { noise_reduction: { type: 'near_field' } } } },
      }))
      manager.sendAudioChunk({ callId, pcmBase64: 'AAAAAA==', sampleRate: 24000 })
      expect(report).toHaveBeenCalledWith('[LiveVoice] PCM audio', expect.objectContaining({ sampleRate: 24000 }))
      report.mockRestore()
    } finally { await manager.shutdownAll() }
  })

  it('keeps microphone packets contiguous during Duplex output and fills silence only after a missing block', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
    const manager = new LiveVoiceSessionManager(new LivePerceptionCoordinator())
    try {
      const ws = createMockWebSocketHarness((sock, packet) => {
        if (packet.event_type === 'interaction.create') sock.serverSendJson({ event_type: 'interaction.created' })
        if (packet.event_type === 'interaction.complete') sock.serverSendJson({ event_type: 'interaction.completed' })
      })
      const model = 'gemini-live-duplex-1'
      const configSnapshot = createGoogleLiveConfig({ googleModel: model })
      configSnapshot.providers.google!.modelAllowlist = [model]
      const { callId } = await manager.startSession({ sessionId: 'mic', provider: 'google', model, voice: 'Fola' }, {
        configSnapshot, readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket,
        persistTurn: async () => true, onEvent: vi.fn(),
      })
      const socket = ws.sockets[0]!
      socket.serverSendJson({ event_type: 'output.transcript.start', transcript_id: 'speaking', source: 'model' })
      const packets = () => socket.sent.filter(p => p.event_type === 'input.audio.append').map(p => p.data)
      const blocks = Array.from({ length: 50 }, (_, i) => Buffer.alloc(3200, i).toString('base64'))
      for (const pcmBase64 of blocks) {
        manager.sendAudioChunk({ callId, sampleRate: 16000, pcmBase64 })
        vi.advanceTimersByTime(116)
      }
      expect(packets().slice(1)).toEqual(blocks)
      vi.advanceTimersByTime(100)
      expect(packets().at(-1)).toBe(blocks[0])
      expect(packets()).toHaveLength(blocks.length + 2)
    } finally {
      await manager.shutdownAll()
      vi.useRealTimers()
    }
  })

  it('negotiates experimental Duplex RTP in the host and preserves scoped tool updates and overlapping transcripts', async () => {
    const saved = Object.getOwnPropertyDescriptor(process, 'defaultApp')
    Object.defineProperty(process, 'defaultApp', { configurable: true, value: true })
    vi.stubEnv('HBS_GEMINI_DUPLEX_TRANSPORT', 'webrtc')
    const manager = new LiveVoiceSessionManager()
    const model = 'gemini-live-duplex-1'
    const configSnapshot = createGoogleLiveConfig({ googleModel: model })
    configSnapshot.providers.google!.modelAllowlist = [model]
    const events: LiveVoiceEventDto[] = []
    const ws = createAutoHandshakeWebSocketHarness()
    const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      expect(init?.redirect).toBe('error')
      expect(new Headers(init?.headers).get('x-goog-api-key')).toBeTruthy()
      const body: unknown = JSON.parse(String(init?.body))
      if (String(url).endsWith('/interactions')) {
        expect(body).toMatchObject({ model, store: false, tools: expect.any(Array) })
        return Response.json({ id: 'test' })
      }
      expect(String(url)).toBe('https://generativelanguage.googleapis.com/v1beta/interactions/test:webrtc')
      expect(body).toEqual({ offer_sdp: 'v=0\nm=audio 9' })
      return Response.json({ answer_sdp: 'v=0\nm=audio 10' })
    })
    try {
      const { callId, duplexRtc } = await manager.startSession({ sessionId: 'rtc', provider: 'google', model, voice: 'Fola' }, {
        configSnapshot, readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket, fetchImpl, persistTurn: async () => true,
        sessionAgentBridge: { delegateTask: vi.fn(), cancelTask: vi.fn(), recallHistory: () => [] },
        onEvent: event => events.push(event),
      })
      expect(duplexRtc).toBe(true)
      const offer = { callId, type: 'offer', sdp: 'v=0\nm=audio 9' }
      const receive = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event })
      await expect(receive({ event_type: 'function_call' })).rejects.toThrow('live_session_not_started')
      await expect(manager.handleMedia(offer)).resolves.toEqual({ model, sdp: 'v=0\nm=audio 10' })
      await expect(manager.handleMedia(offer)).rejects.toThrow('live_offer_in_progress')
      await manager.handleMedia({ callId, type: 'rtc-open' })
      await manager.handleMedia({ callId, type: 'rtc-video' })
      manager.sendAudioChunk({ callId, pcmBase64: 'AA==' })
      expect(ws.sockets).toHaveLength(0)
      expect(fetchImpl).toHaveBeenCalledTimes(2)
      manager.pushSessionUpdate('rtc', { kind: 'progress', status: 'working', summary: 'test brief', triggerVoiceResponse: true })
      const commands = () => events.flatMap(event => event.type === 'rtc_command' ? [event.command] : [])
      expect(commands().map(command => command.event_type)).toEqual(['interaction.update'])
      expect(JSON.stringify(commands())).not.toContain('test brief')
      const request = { event_type: 'function_call', name: 'recall_session_history', call_id: 'r', arguments: { brief_only: true } }
      await receive(request)
      await receive(request)
      expect(commands().slice(1)).toMatchObject([{ event_type: 'function_result', result: { mainTask: { summary: 'test brief' } } }])
      for (const source of ['model', 'user']) {
        await receive({ event_type: 'output.transcript.start', source, transcript_id: source })
        await receive({ event_type: 'output.transcript.delta', transcript_id: source, text: source })
      }
      await receive({ event_type: 'interaction.completed' })
      expect(events.flatMap(e => e.type === 'transcript' && e.final ? [e.text] : [])).toEqual(['model', 'user'])
    } finally {
      if (saved) Object.defineProperty(process, 'defaultApp', saved)
      else Reflect.deleteProperty(process, 'defaultApp')
      vi.unstubAllEnvs()
      await manager.shutdownAll()
    }
  })

  it('drains committed Duplex captions for open streams only and publishes persistence before ended', async () => {
    const ws = createMockWebSocketHarness((sock, packet) => {
      if (packet.event_type === 'interaction.create') sock.serverSendJson({ event_type: 'interaction.created' })
    })
    const manager = new LiveVoiceSessionManager()
    const events: LiveVoiceEventDto[] = []
    const model = 'gemini-live-duplex-1'
    const configSnapshot = createGoogleLiveConfig({ googleModel: model })
    configSnapshot.providers.google!.modelAllowlist = [model]
    const persistTurn = vi.fn().mockResolvedValue(true)
    const started = await manager.startSession({ sessionId: 'tail', provider: 'google', model, voice: 'Fola' }, {
      configSnapshot, readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket, persistTurn,
      onEvent: event => events.push(event),
    })
    const socket = ws.sockets[0]!
    const send = socket.serverSendJson
    const caption = (type: string, fields = {}) =>
      send({ event_type: 'output.transcript.' + type, transcript_id: 'a', ...fields })
    try {
      caption('start', { source: 'model' })
      caption('delta', { text: '开' })
      const stopping = manager.stopSession(started.callId!)
      expect(socket.sent.at(-1)?.event_type).toBe('interaction.complete')
      send({ event_type: 'function_call', call_id: 'late', name: 'end_voice_call', arguments: {} })
      send({ event_type: 'output.audio.append', data: 'AAE=' })
      caption('start', { source: 'user', transcript_id: 'late' })
      caption('delta', { text: 'late', transcript_id: 'late' })
      caption('delta', { text: 'temp', transcription_type: 'interim' })
      caption('delta', { text: '头', transcription_type: 'final' })
      caption('stop')
      send({ event_type: 'interaction.completed' })
      caption('delta', { text: 'after' })
      await stopping
      expect(events.some(e => e.type === 'audio_out' || e.type === 'tool_call')).toBe(false)
      expect(events.flatMap(e => e.type === 'transcript' && e.final ? [e.text] : [])).toEqual(['开头'])
      expect(persistTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ assistantText: '开头' }))
      expect(events.slice(-2)).toMatchObject([{ type: 'turn_persisted' }, { type: 'status', status: 'ended' }])
    } finally { await manager.shutdownAll() }
  })

  it('runs Duplex on Live Interactions, clocks silence, keeps overlapping captions separate and drains once', async () => {
    const ws = createMockWebSocketHarness((sock, packet) => {
      if (packet.event_type === 'interaction.create') sock.serverSendJson({ event_type: 'interaction.created', interaction_id: 'created' })
      if (packet.event_type === 'interaction.complete') sock.serverSendJson({ event_type: 'interaction.completed',
        usage: { total_audio_seconds: 4, total_audio_video_seconds: 2 } })
    })
    const perception = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(perception)
    const model = 'gemini-live-duplex-1'
    const persistTurn = vi.fn(async () => true)
    const events: LiveVoiceEventDto[] = []
    const configSnapshot = createGoogleLiveConfig({ googleModel: model })
    configSnapshot.providers.google!.modelAllowlist = [model]
    const started = await manager.startSession({ sessionId: 'duplex', provider: 'google', model, voice: 'Fola' }, {
      configSnapshot, readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket, persistTurn,
      sessionAgentBridge: { delegateTask: vi.fn(), cancelTask: vi.fn(), recallHistory: () => [] },
      onEvent: event => events.push(event),
    })
    expect(started).toMatchObject({ ok: true, model })
    const callId = started.callId!
    const socket = ws.sockets[0]!
    expect(socket.url).toBe('wss://generativelanguage.googleapis.com/v1beta/interactions/live')
    expect(socket.sent[0]).toMatchObject({ event_type: 'interaction.create', store: false, model })
    const send = socket.serverSendJson
    try {
      const tools = JSON.stringify(socket.sent[0])
      expect(tools).not.toContain('live_step')
      const priorMessages = socket.sent.length
      manager.pushSessionUpdate('duplex', { kind: 'incomplete', status: 'working', summary: '', triggerVoiceResponse: false })
      manager.pushSessionUpdate('duplex', { kind: 'progress', status: 'working', summary: 'private tool telemetry', triggerVoiceResponse: false })
      expect(socket.sent).toHaveLength(priorMessages)
      expect(events).toContainEqual(expect.objectContaining({ type: 'delegation_status', sessionId: 'duplex', status: 'working' }))
      send({ event_type: 'function_call', call_id: 'activity', name: 'recall_session_history', arguments: { brief_only: true } })
      await vi.waitFor(() => expect(socket.sent.find(e => e.call_id === 'activity')?.result)
        .toEqual({ ok: true, mainTask: { kind: 'working' } }))
      expect(JSON.stringify(socket.sent)).not.toContain('private tool telemetry')
      manager.pushSessionUpdate('duplex', { kind: 'chat', observation: true, status: 'idle', summary: 'check-target', triggerVoiceResponse: false })
      expect(socket.sent.at(-1)?.event_type).toBe('interaction.update')
      expect(JSON.stringify(socket.sent.at(-1))).toContain('check-target')
      const note = { kind: 'progress', status: 'working', summary: 'private-observation-4026', triggerVoiceResponse: true } as const
      manager.pushSessionUpdate('duplex', { ...note, kind: 'approval', status: 'waiting_approval', summary: 'approve', triggerVoiceResponse: false })
      manager.pushSessionUpdate('duplex', note)
      const refresh = JSON.stringify(socket.sent.at(-1))
      expect(refresh).toContain('check-target')
      expect(refresh).toContain('Main task update #1')
      expect(refresh).not.toContain(note.summary)
      manager.pushSessionUpdate('duplex', { ...note, summary: 'tool running', triggerVoiceResponse: false })
      manager.pushSessionUpdate('duplex', { ...note, callId: 'another-call', summary: 'unrelated' })
      expect(JSON.stringify(socket.sent.at(-1))).toBe(refresh)
      send({ event_type: 'function_call', call_id: 'read', name: 'recall_session_history', arguments: {} })
      await vi.waitFor(() => expect(socket.sent.find(v => v.call_id === 'read')).toMatchObject({
        result: { ok: true, mainTask: { kind: 'progress', summary: note.summary } },
      }))
      manager.pushSessionUpdate('duplex', { kind: 'chat', observation: false, status: 'idle', summary: 'done', triggerVoiceResponse: false })
      expect(JSON.stringify(socket.sent.at(-1))).not.toContain('check-target')
      expect(JSON.stringify(socket.sent.at(-1))).toContain('Main task update #1')
      const count = () => socket.sent.filter(e => e.event_type === 'interaction.update').length
      const before = count()
      send({ event_type: 'output.transcript.start', transcript_id: 'busy', source: 'user' })
      for (const summary of ['private-first-observation', 'latest', 'latest']) manager.pushSessionUpdate('duplex', { ...note, summary })
      expect(count()).toBe(before)
      manager.pushSessionUpdate('duplex', { ...note, kind: 'incomplete', continuing: true, summary: '', triggerVoiceResponse: false })
      send({ event_type: 'output.transcript.stop', transcript_id: 'busy' })
      expect(count()).toBe(before + 1)
      expect(JSON.stringify(socket.sent.at(-1))).not.toContain('private-first-observation')
      send({ event_type: 'function_call', call_id: 'compact', name: 'recall_session_history', arguments: { brief_only: true } })
      await vi.waitFor(() => expect(socket.sent.find(e => e.call_id === 'compact')?.result)
        .toEqual({ ok: true, mainTask: { kind: 'progress', summary: 'latest', revision: 3,
          reportedAt: expect.any(Number), ageMs: expect.any(Number), historical: true } }))
      send({ event_type: 'function_call', call_id: 'foreign', name: 'recall_session_history', arguments: { brief_only: true, sessionId: 'other' } })
      await vi.waitFor(() => expect(socket.sent.find(e => e.call_id === 'foreign')?.is_error).toBe(true))
      manager.pushSessionUpdate('duplex', { ...note, summary: 'unread' })
      const unreadCount = count()
      send({ event_type: 'output.transcript.start', transcript_id: 'response', source: 'model' })
      vi.useFakeTimers()
      try {
        manager.pushSessionUpdate('duplex', { ...note, summary: 'superseded' })
        manager.pushSessionUpdate('duplex', { ...note, summary: 'newest finding' })
        expect(count()).toBe(unreadCount)
        vi.advanceTimersByTime(2500)
        expect(count()).toBe(unreadCount + 1)
      } finally { vi.useRealTimers() }
      send({ event_type: 'output.transcript.stop', transcript_id: 'response' })
      expect(count()).toBe(unreadCount + 1)
      expect(JSON.stringify(socket.sent.at(-1))).not.toContain('newest finding')
      send({ event_type: 'function_call', call_id: 'again', name: 'recall_session_history', arguments: { brief_only: true } })
      await vi.waitFor(() => expect(socket.sent.find(e => e.call_id === 'again')?.result)
        .toMatchObject({ mainTask: { summary: 'newest finding' } }))
      manager.pushSessionUpdate('duplex', { ...note, priority: 'finding', summary: 'retained-one' })
      manager.pushSessionUpdate('duplex', { ...note, priority: 'alert', summary: 'retained-two' })
      manager.pushSessionUpdate('duplex', { ...note, kind: 'incomplete', continuing: true, summary: '', triggerVoiceResponse: false })
      manager.pushSessionUpdate('duplex', { ...note, summary: 'current' })
      expect(JSON.stringify(socket.sent)).not.toContain('retained-one')
      send({ event_type: 'function_call', call_id: 'other-read', name: 'recall_session_history', arguments: { brief_only: true, callId: 'other' } })
      await vi.waitFor(() => expect(socket.sent.find(e => e.call_id === 'other-read')?.is_error).toBe(true))
      send({ event_type: 'function_call', call_id: 'retained', name: 'recall_session_history', arguments: { brief_only: true } })
      await vi.waitFor(() => expect(socket.sent.find(e => e.call_id === 'retained')?.result).toMatchObject({
        mainTask: { summary: 'current', highlights: [
          { priority: 'finding', summary: 'retained-one', ageMs: expect.any(Number) },
          { priority: 'alert', summary: 'retained-two', ageMs: expect.any(Number) },
        ] },
      }))
      send({ event_type: 'function_call', call_id: 'once', name: 'recall_session_history', arguments: { brief_only: true } })
      await vi.waitFor(() => expect(socket.sent.find(e => e.call_id === 'once')?.result).toMatchObject({ mainTask: { summary: 'current' } }))
      expect(socket.sent.find(e => e.call_id === 'once')?.result).not.toHaveProperty('mainTask.highlights')
      const owner = { sessionId: 'duplex', rootSessionId: 'duplex', actorKind: 'chat' as const, actorLabel: 'duplex' }
      const target = { sourceKind: 'window' as const, windowId: 'hwnd:0x123' }
      perception.authorizeSource(callId, target)
      perception.tap({ callId, frame: { ...target, data: '/9j/dGVzdA==', mimeType: 'image/jpeg', width: 1, height: 1, capturedAt: 1 } })
      const lease = perception.beginWatch(owner, target, 'changed', null, false, 5000, true)
      if (!lease.ok) throw new Error('watch unavailable')
      const id = lease.projection.watchId
      expect(JSON.stringify(socket.sent.at(-1))).toContain(id)
      manager.pushSessionUpdate('duplex', { ...note, summary: 'updated evidence' })
      const report = { event_type: 'function_call', call_id: 'watch', name: 'report_watch_event', arguments: { watch_id: id, summary: 'changed' } }
      send(report)
      send(report)
      await vi.waitFor(() => expect(socket.sent.filter(packet => packet.call_id === 'watch')).toMatchObject([{ is_error: false }]))
      expect(socket.sent.find(e => e.call_id === 'watch')?.result).toMatchObject({ mainTask: { summary: 'updated evidence' } })
      expect(perception.pendingObservation('duplex', id)).toMatchObject({ reports: ['changed'], reportChannel: 'function_call' })
      perception.stopWatch('observed')
      expect((await lease.result).reports).toEqual(['changed'])
      const scope = new AbortController()
      const next = perception.beginWatch(owner, target, 'next', null, false, 5000, true, false, scope.signal)
      if (!next.ok) throw new Error('next watch unavailable')
      scope.abort()
      expect((await next.result).status).toBe('stopped')
      expect(perception.collection('duplex', next.projection.watchId)).toBeUndefined()
      expect(perception.snapshot().call?.callId).toBe(callId)
      manager.pushSessionUpdate('duplex', { kind: 'waiting', status: 'idle', summary: 'more input needed', triggerVoiceResponse: true })
      send({ event_type: 'function_call', call_id: 'paused', name: 'recall_session_history', arguments: { brief_only: true } })
      await vi.waitFor(() => expect(socket.sent.find(e => e.call_id === 'paused')?.result)
        .toMatchObject({ mainTask: { kind: 'waiting', summary: 'more input needed' } }))
      expect(events).toContainEqual(expect.objectContaining({ type: 'delegation_status', sessionId: 'duplex', status: 'idle' }))
      expect(socket.sent.find(e => e.call_id === 'paused')?.result).not.toHaveProperty('mainTask.highlights')
      // A wait receipt can beat the next available tool response. A selected
      // alert is still relevant, even if the closing sentence did not repeat it.
      manager.pushSessionUpdate('duplex', { ...note, priority: 'alert', summary: 'Evidence with a qualification' })
      manager.pushSessionUpdate('duplex', { ...note, priority: 'finding', summary: 'Additional result' })
      manager.pushSessionUpdate('duplex', { kind: 'waiting', continuing: true, status: 'idle', summary: 'Check pending', triggerVoiceResponse: true })
      send({ event_type: 'function_call', call_id: 'waiting-first', name: 'recall_session_history', arguments: { brief_only: true } })
      await vi.waitFor(() => expect(socket.sent.find(e => e.call_id === 'waiting-first')?.result).toMatchObject({
        mainTask: { kind: 'waiting', summary: 'Check pending', highlights: [
          { priority: 'alert', summary: 'Evidence with a qualification', ageMs: expect.any(Number) },
          { priority: 'finding', summary: 'Additional result', ageMs: expect.any(Number) },
        ] },
      }))
      send({ event_type: 'function_call', call_id: 'waiting-again', name: 'recall_session_history', arguments: { brief_only: true } })
      await vi.waitFor(() => expect(socket.sent.find(e => e.call_id === 'waiting-again')?.result).toMatchObject({ mainTask: { summary: 'Check pending' } }))
      expect(socket.sent.find(e => e.call_id === 'waiting-again')?.result).not.toHaveProperty('mainTask.highlights')
      manager.pushSessionUpdate('duplex', { ...note, priority: 'alert', summary: 'Revoked' })
      manager.pushSessionUpdate('duplex', { kind: 'cancelled', status: 'idle', summary: '', triggerVoiceResponse: false })
      manager.pushSessionUpdate('duplex', { ...note, summary: 'Unrelated' })
      send({ event_type: 'function_call', call_id: 'unrelated', name: 'recall_session_history', arguments: { brief_only: true } })
      await vi.waitFor(() => expect(socket.sent.find(e => e.call_id === 'unrelated')?.result).toMatchObject({ mainTask: { summary: 'Unrelated' } }))
      expect(socket.sent.find(e => e.call_id === 'unrelated')?.result).not.toHaveProperty('mainTask.highlights')
      manager.sendAudioStreamEnd(callId)
      await vi.waitFor(() => expect(socket.sent.filter(v => v.event_type === 'input.audio.append').length).toBeGreaterThan(1))
      const frame = { callId, type: 'frame', data: '/9j/dGVzdA==' }
      expect(await manager.handleMedia(frame)).not.toHaveProperty('frameRetryMs')
      expect((await manager.handleMedia(frame)).frameRetryMs).toBeGreaterThan(0)
      expect(socket.sent.filter(v => v.event_type === 'input.video.append')).toHaveLength(1)
      expect(socket.sent.some(v => v.event_type === 'input.audio.stop')).toBe(false)
      for (const source of ['user','model']) send({ event_type: 'output.transcript.start', transcript_id: source, source })
      send({ event_type: 'output.transcript.delta', transcript_id: 'user', text: 'interim', transcription_type: 'interim' })
      send({ event_type: 'output.transcript.delta', transcript_id: 'model', text: 'mod' })
      send({ event_type: 'output.transcript.delta', transcript_id: 'user', text: 'us' })
      send({ event_type: 'output.transcript.start', transcript_id: 'model', source: 'model' })
      send({ event_type: 'output.transcript.delta', transcript_id: 'user', source: 'model', text: 'not user' })
      for (const id of ['model','user']) {
        send({ event_type: 'output.transcript.delta', transcript_id: id, text: id.slice(-2) })
        send({ event_type: 'output.transcript.stop', transcript_id: id })
      }
      const rows = events.flatMap(e => e.type === 'transcript' ? [e] : [])
      expect(rows.map(e => e.text)).toEqual(['mod', 'us', 'model', 'model', 'user', 'user'])
      expect(rows[0]?.itemId).toBeTruthy()
      expect(rows[1]?.itemId).toBeTruthy()
      expect(rows[0]?.itemId).not.toBe(rows[1]?.itemId)
      expect(new Set(rows.map(e => e.role + e.itemId)).size).toBe(2)
      expect(events.filter(e => e.type === 'transcript' && e.final)).toMatchObject([
        { role: 'assistant', text: 'model' }, { role: 'user', text: 'user' },
      ])
      const duplicate = { event_type: 'function_call', call_id: 'id', name: 'unregistered', arguments: {} }
      send(duplicate); send(duplicate)
      expect(socket.sent.filter(v => v.event_type === 'function_result' && v.call_id === 'id')).toMatchObject([{ call_id: 'id', is_error: true }])
    } finally { await manager.stopSession(callId) }
    expect(persistTurn).toHaveBeenCalledTimes(2)
    expect(socket.closed).toBe(true)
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
    const started = await manager.startSession({ sessionId: 'chat', provider: 'google', voice: 'hbs-voice/google/Leda' }, {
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

  it('accepts only the final duration after manual RTC hangup, without reviving the call or its tools', async () => {
    await withIsolatedVoiceDatabase('live-hangup-', async () => {
      const sessionId = createMainOwnedSession({ title: '时长', provisional: false }).id
      const manager = new LiveVoiceSessionManager()
      const delegateTask = vi.fn()
      try {
        const { callId } = await manager.startSession({ sessionId }, {
          configSnapshot: createOpenAiLiveConfig({ openaiModel: 'gpt-live-1.2' }), readSessionMetadata: () => ({}),
          sessionAgentBridge: { delegateTask, cancelTask: vi.fn() },
          fetchImpl: async () => Response.json({ transport: { sdp: 'v=0\r\na' } }),
        })
        const send = (event: unknown) => manager.handleMedia({ callId, type: 'rtc', event })
        const rows = () => getDb().prepare("SELECT status,durationMs,inputTokens FROM agent_usage_facts WHERE capability='voice.live'").all()
        await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9', drainOnHangup: true })
        await send({ type: 'session.started' })
        await send({ type: 'session.usage.updated', usage: { seconds: 43 } })
        await manager.stopSession(callId!)
        expect(manager.hasActiveCall()).toBe(false)
        expect(rows()).toEqual([{ status: 'incomplete', durationMs: 43000, inputTokens: null }])
        await expect(send({ type: 'session.delegation.created', delegation: { id: 'late', request: '继续' } }))
          .rejects.toThrow('live_video_session_unavailable')
        expect(delegateTask).not.toHaveBeenCalled()
        const last = { type: 'session.closed', session: { usage: { seconds: 51, input_tokens: 123 } } }
        await send(last)
        expect(rows()).toEqual([{ status: 'completed', durationMs: 51000, inputTokens: null }])
        await expect(send(last)).rejects.toThrow('live_video_session_unavailable')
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
    enableMockVoiceSearch()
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

    expect(sessionUpdate.session.tools).toContainEqual(expect.objectContaining({ name: 'web_search' }))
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

  it('defaults Live speech_eagerness by reply mode, preserves explicit overrides, and records delegation timing diagnostics', async () => {
    const offerBody = async (options: {
      screenReplies?: boolean
      configuredEagerness?: 'low' | 'medium' | 'high'
      switchBeforeOffer?: boolean
      delegateWithMetrics?: boolean
    }) => {
      const manager = new LiveVoiceSessionManager()
      const ws = createAutoHandshakeWebSocketHarness()
      const configSnapshot = createOpenAiLiveConfig()
      configSnapshot.voiceSettings!.live = {
        execution: 'auto',
        ...(options.configuredEagerness ? { speechEagerness: options.configuredEagerness } : {}),
      }
      Object.assign(configSnapshot.providers.openai!, {
        modelAllowlistMode: 'explicit',
        modelAllowlist: ['gpt-live-1.2', 'gpt-transcribe', 'gpt-realtime-2.1'],
      })
      const fetchImpl = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({
        session: { id: 'private-session' }, transport: { type: 'webrtc', sdp: 'v=0\r\nanswer' },
      }, { status: 201 }))
      const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started', requestId: 'req-1', summary: 'started' })
      const started = await manager.startSession(
        { sessionId: 'call-eagerness', ...(options.screenReplies ? { screenReplies: true } : {}) },
        {
          configSnapshot, connectWebSocket: ws.connectWebSocket,
          readSessionMetadata: () => ({ preferredApiProvider: 'openai' }),
          sessionAgentBridge: { delegateTask, cancelTask: vi.fn(), recallHistory: () => [] },
          fetchImpl, persistTurn: async () => true,
        },
      )
      expect(started.ok).toBe(true)
      const callId = started.callId!
      try {
        if (options.switchBeforeOffer !== undefined) {
          await manager.handleMedia({ callId, type: 'reply-mode', screenReplies: options.switchBeforeOffer })
        }
        await manager.handleMedia({ callId, type: 'offer', sdp: 'v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111' })
        const body = JSON.parse(String(fetchImpl.mock.calls[0]?.[1]?.body)) as { session: { speech_eagerness: string } }
        let recorded: unknown[] = []
        if (options.delegateWithMetrics) {
          const spy = vi.spyOn(diagnosticJournal, 'recordDiagnostic').mockImplementation(() => {})
          try {
            await manager.handleMedia({ callId, type: 'rtc', event: { type: 'session.started' } })
            await manager.handleMedia({
              callId, type: 'rtc-audio-stats', source: 'mic', micEnabled: true, micPeak: 18,
              mixRunning: false, packetsSent: 100, packetsLost: 0, totalAudioEnergy: 0.4, roundTripMs: 142.4,
            })
            await manager.handleMedia({
              callId, type: 'rtc', elapsedMs: 3600, micIdleMs: 120,
              event: { type: 'session.input_transcript.delta', event_id: 'e1', start_ms: 1000, end_ms: 3400, delta: '点击目标' },
            })
            await manager.handleMedia({
              callId, type: 'rtc', elapsedMs: 4250, micIdleMs: 680,
              event: { type: 'session.delegation.created', offset_ms: 3900, delegation: { id: 'del-1', target: 'client' } },
            })
            recorded = spy.mock.calls.map(([entry]) => entry)
          } finally {
            spy.mockRestore()
          }
        }
        return { eagerness: body.session.speech_eagerness, recorded }
      } finally {
        await manager.stopSession(callId)
      }
    }

    const screenDefault = await offerBody({ screenReplies: true, delegateWithMetrics: true })
    expect(screenDefault.eagerness).toBe('high')
    expect(screenDefault.recorded).toContainEqual(expect.objectContaining({
      kind: 'voice_delegation',
      voiceStage: 'requested',
      speechEagerness: 'high',
      screenReplies: true,
      speechDurationMs: 2400,
      micIdleMs: 680,
      inputLagMs: 200,
      delegationLagMs: 350,
      rtcRttMs: 142,
    }))
    expect((await offerBody({ screenReplies: false })).eagerness).toBe('medium')
    expect((await offerBody({ screenReplies: true, configuredEagerness: 'low' })).eagerness).toBe('low')
    expect((await offerBody({ screenReplies: true, configuredEagerness: 'medium' })).eagerness).toBe('medium')
    expect((await offerBody({ screenReplies: false, configuredEagerness: 'high' })).eagerness).toBe('high')
    expect((await offerBody({ screenReplies: false, switchBeforeOffer: true })).eagerness).toBe('high')
  })
})
