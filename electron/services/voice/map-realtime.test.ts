// SPDX-License-Identifier: MPL-2.0
import { expect, it, onTestFinished, vi } from 'vitest'
import type { AppConfig } from '../config/config-store'
import type { LocalLiveRoute } from '@shared/contracts/localLiveVoice'
import type { LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { LiveVoiceSessionManager } from './live-voice-session-service'
import { LivePerceptionCoordinator } from './live-perception-coordinator'
import { connectElectronVoiceWebSocket } from './runtime-voice-service'
import * as references from './voice-reference-audio'
import * as journal from '../harness/runtime-events/diagnostic-journal'
import { createMockWebSocketHarness, installLiveVoiceCleanup } from './test-support/live-voice-harness'

installLiveVoiceCleanup()
const channelId = 'local-8000'
const model = 'minicpm-o5-5-realtime'
const baseUrl = 'http://127.0.0.1:8000/v1'
const apiKey = 'test-local-credential'
const task = { type: 'response.tool_call.done', tool_call_id: 'tc_000001',
  call: { name: 'delegate_to_session_agent', arguments: { request: '按顺序点击数字' } } }

function dial(change: Partial<LocalLiveRoute> = {}, screenReplies = true, choice?: 'audio' | 'video') {
  const route: LocalLiveRoute = { model, protocol: 'map.realtime', ...change }
  const configSnapshot: AppConfig = {
    activeMode: 'api', providers: { [channelId]: { baseUrl, apiKey, localRuntime: {
      engine: 'generation', generationProtocol: 'live', startup: 'connect',
      generationModels: { [route.model]: { kind: 'live', enabled: true } },
    } } },
    voiceSettings: { live: { execution: channelId, channelId, localRoutes: { [channelId]: route } } },
  }
  const ws = createMockWebSocketHarness()
  const live = new LivePerceptionCoordinator()
  const manager = new LiveVoiceSessionManager(live)
  const events: LiveVoiceEventDto[] = []
  const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started', requestId: 'job' })
  const persistTurn = vi.fn(async () => true)
  const open = manager.startSession({ sessionId: 'map',
    ...(choice ? { callChoice: { channelId, model: route.model, mode: choice, screenReplies } } : { screenReplies }),
  }, {
    configSnapshot, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
    sessionAgentBridge: { delegateTask, cancelTask: vi.fn() }, persistTurn,
    onEvent: e => events.push(e),
  })
  onTestFinished(async () => { await manager.shutdownAll() })
  const ready = async (cfg: Record<string, unknown> = {}) => {
    await vi.waitFor(() => expect(ws.sockets.length).toBe(1))
    const socket = ws.sockets[0]!
    expect(socket.protocol).toBe('map.realtime')
    expect(socket.sent).toHaveLength(0)
    expect(socket.headers).toEqual({ Authorization: 'Bearer ' + apiKey })
    const send = socket.serverSendJson
    const mode = route.video && choice !== 'audio' ? 'omni' : 'audio'
    expect(socket.url).toBe('ws://127.0.0.1:8000/v1/realtime?model=' + encodeURIComponent(route.model) + '&mode=' + mode)
    send({ type: 'session.queue_done' })
    expect(socket.sent).toMatchObject([{ type: 'session.init', payload: {
      fc_duplex: true, generate_audio: !!route.mapReferenceWav, system_prompt: expect.any(String),
      tools: expect.arrayContaining([{ type: 'function', function: expect.objectContaining({ name: task.call.name }) }]),
    } }])
    expect(JSON.stringify(socket.sent)).not.toContain(apiKey)
    send({ type: 'session.created', model: route.model, mode, session_id: 's',
      session_config: { fc_duplex: true, generate_audio: !!route.mapReferenceWav, input_mode: mode, unit_sec: 1, ...cfg } })
    const started = await open
    const callId = started.callId!
    const mic = (samples: number) => manager.sendAudioChunk({ callId, sampleRate: 16000,
      pcmBase64: Buffer.alloc(samples * 2, Buffer.from([0, 64])).toString('base64') })
    return { started, callId, socket, send, mic }
  }
  return { manager, ready, open, events, ws, live, delegateTask, persistTurn }
}

it.each([model, 'local/next-compatible'])('runs %s by configuration with ordered native receipts and no ASR dispatch', async id => {
  const { ready, manager, events, live, delegateTask, persistTurn } = dial({ model: id })
  const { callId, started, socket, send, mic } = await ready()
  expect(started).toMatchObject({ ok: true, textOnly: true, videoAvailable: false, inputSampleRate: 16000 })
  await expect(manager.handleMedia({ callId, type: 'reply-mode', screenReplies: false })).rejects.toThrow('live_media_invalid')
  expect(mic(15000)).toBe(true)
  expect(socket.sent).toHaveLength(1)
  mic(1400)
  expect(socket.sent[1]).toMatchObject({ type: 'input.append', input: { input_id: 'u1' } })
  const input = socket.sent[1]!.input as { audio_base64: string }
  const samples = Buffer.from(input.audio_base64, 'base64')
  expect(samples.length).toBe(64000)
  expect(samples.readFloatLE(0)).toBe(0.5)
  expect(input).not.toHaveProperty('video_frames')
  mic(15600)
  expect(socket.sent[2]).toMatchObject({ type: 'input.append', input: { input_id: 'u2' } })
  send({ type: 'response.unit.started', input_id: 'u1', unit_index: 0 })
  send({ type: 'response.think.delta', text: 'private' })
  send({ type: 'response.spoken.delta', steps: [{ kind: 'text', text: '收到' }] })
  send({ type: 'response.spoken.end', reason: 'slot_end' })
  send({ type: 'response.spoken.delta', steps: [{ kind: 'text', text: '。' }] })
  send({ type: 'response.spoken.end', reason: 'turn_eos', full_text: '收到。' })
  expect(live.snapshot().call?.screenReply).toBe('收到。')
  expect(JSON.stringify(events)).not.toContain('private')
  expect(events.some(e => e.type === 'audio_out')).toBe(false)
  send({ ...task, type: 'response.tool_call.begin' })
  send({ ...task, type: 'response.tool_call.delta' })
  expect(delegateTask).not.toHaveBeenCalled()
  send(task)
  send(task)
  await vi.waitFor(() => expect(socket.sent[3]).toMatchObject({ type: 'input.tool_result',
    tool_call_id: task.tool_call_id, content: expect.stringContaining('job') }))
  expect(delegateTask).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ callId, request: task.call.arguments.request }))
  send({ ...task, tool_call_id: 'bad', call: { name: 'delegate_to_session_agent', arguments: [] } })
  expect(socket.sent[4]).toMatchObject({ type: 'input.tool_result', content: expect.stringContaining('invalid_tool_call') })
  await manager.stopSession(callId)
  expect(persistTurn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    userText: '', assistantText: '收到。',
    liveVoiceCallTurn: expect.objectContaining({ callId, syntheticUserPlaceholder: true }),
  }))
  expect(events.filter(e => e.type === 'turn_sealed')).toMatchObject([{ userText: '', assistantText: '收到。' }])
  expect(socket.sent.map(p => p.type)).toEqual(['session.init', 'input.append', 'input.append', 'input.tool_result', 'input.tool_result', 'session.close'])
  send({ ...task, tool_call_id: 'late' })
  expect(delegateTask).toHaveBeenCalledOnce()
})

it('keeps the reference path private and plays only spoken audio on its own PCM clock', async () => {
  const reference = vi.spyOn(references, 'readLiveVoiceReference').mockResolvedValue('UklGRg==')
  onTestFinished(() => { reference.mockRestore() })
  const { ready, events, manager } = dial({ mapReferenceWav: '/workspace/own.wav' }, false)
  const { callId, started, socket, send, mic } = await ready()
  expect(started.ok).toBe(true)
  expect(socket.sent[0]).toMatchObject({ payload: { tts_prompt_audio: 'UklGRg==' } })
  expect(JSON.stringify(socket.sent)).not.toContain('own.wav')
  mic(16000)
  const audio = Buffer.alloc(8)
  audio.writeFloatLE(-0.5, 0)
  audio.writeFloatLE(1, 4)
  const packet = { type: 'response.spoken.delta', audio: audio.toString('base64'), sample_rate: 24000 }
  send(packet)
  await manager.handleMedia({ callId, type: 'reply-mode', screenReplies: true })
  send(packet)
  const pcm = Buffer.from([0, 192, 255, 127])
  expect(events.filter(e => e.type === 'audio_out')).toMatchObject([{ pcmBase64: pcm.toString('base64'), sampleRate: 24000 }])
  expect(socket.sent).toHaveLength(2)
})

it('fails closed before sending a reference outside the current workspace or prematurely accepting a session', async () => {
  const invalid = dial({ mapReferenceWav: 'unbound.wav' }, false)
  expect(await invalid.open).toMatchObject({ ok: false })
  expect(invalid.ws.sockets).toHaveLength(0)
  const { ws, open } = dial()
  await vi.waitFor(() => expect(ws.sockets).toHaveLength(1))
  ws.sockets[0]!.serverSendJson({ type: 'session.created' })
  expect(await open).toMatchObject({ ok: false })
  expect(ws.sockets[0]!.sent).toHaveLength(0)
})

it('rejects an unfinished tool across interruption without cancelling an admitted task', async () => {
  const { ready, manager, delegateTask } = dial()
  const { callId, send, mic, socket } = await ready()
  mic(16000)
  send({ ...task, type: 'response.tool_call.begin' })
  manager.interruptSession(callId)
  send(task)
  expect(delegateTask).not.toHaveBeenCalled()
  expect(socket.sent.at(-1)).toMatchObject({ type: 'input.tool_result', content: expect.stringContaining('interrupted') })
})

it('dials MAP audio without waiting for a frame or disabling the next omni call on the same model', async () => {
  const registration = { video: true, model: 'local/dual-input' }
  const audio = dial(registration, true, 'audio')
  const { started, callId, mic, socket } = await audio.ready()
  expect(started).toMatchObject({ ok: true, videoAvailable: false })
  mic(16000)
  expect(socket.sent[1]).toMatchObject({ type: 'input.append' })
  expect(socket.sent[1]?.input).not.toHaveProperty('video_frames')
  await expect(audio.manager.handleMedia({ callId, type: 'frame', data: '/9j/AQ==' })).rejects.toThrow('live_video_session_unavailable')
  await audio.manager.stopSession(callId)
  const video = dial(registration, true, 'video')
  expect((await video.ready()).started).toMatchObject({ ok: true, videoAvailable: true })
})

it.each([undefined, 'video'] as const)('requires an authorized frame in omni mode and drops queued audio and images on unshare (%s)', async choice => {
  const diagnostics = vi.spyOn(journal, 'recordDiagnostic')
  onTestFinished(() => { diagnostics.mockRestore() })
  const { ready, manager } = dial({ video: true }, true, choice)
  const { started, callId, mic, socket } = await ready()
  expect(started.localVideoCandidateFps).toBe(5)
  expect(started.localVideoChanges).toBeUndefined()
  mic(16000)
  expect(socket.sent).toHaveLength(1)
  const frame = (data: string) => manager.handleMedia({ callId, type: 'frame', data, changes: '/9j/BA==' })
  await frame('/9j/AA==')
  mic(8000)
  await manager.handleMedia({ callId, type: 'audio-only' })
  mic(16000)
  expect(socket.sent).toHaveLength(1)
  await frame('/9j/AQ==')
  mic(8000)
  expect(socket.sent).toHaveLength(1)
  await frame('/9j/Ag==')
  mic(8000)
  mic(16000)
  expect(socket.sent.slice(1)).toMatchObject([
    { type: 'input.append', input: { video_frames: ['/9j/Ag=='] } },
    { type: 'input.append', input: { video_frames: ['/9j/Ag=='] } },
  ])
  await manager.stopSession(callId)
  expect(diagnostics).toHaveBeenCalledWith(expect.objectContaining({
    kind: 'voice_video', videoStage: 'final', videoWire: 'map', videoFrameAttempts: 3,
    framesSent: 2, framesReused: 1, changeSheetsSent: 0, videoLimitFps: 1,
  }))
})

it('does not silently switch a native conversation to transcription or text output', async () => {
  for (const attempt of [dial({ toolMode: 'transcript' }), dial({}, false)]) {
    expect(await attempt.open).toMatchObject({ ok: false, error: expect.stringContaining('MAP') })
    expect(attempt.ws.sockets).toHaveLength(0)
  }
  const { ready } = dial()
  const { started } = await ready({ fc_duplex: false })
  expect(started.ok).toBe(false)
})

it('keeps the MAP WebSocket limited to canonical loopback endpoints', () => {
  for (const url of ['wss://example.com/v1/realtime?model=a&mode=audio', 'ws://localhost/v1/realtime?model=a&mode=omni&key=secret',
    'ws://localhost/v1/realtime?model=a&mode=video', 'ws://localhost/v1/realtime?duplex=1']) {
    expect(() => connectElectronVoiceWebSocket(url, {}, {
      opened: vi.fn(), message: vi.fn(), error: vi.fn(), closed: vi.fn(),
    }, 'map.realtime')).toThrow('live_voice_endpoint_invalid')
  }
})
