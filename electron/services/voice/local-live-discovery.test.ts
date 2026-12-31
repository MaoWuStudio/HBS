// SPDX-License-Identifier: MPL-2.0
import { expect, it, vi } from 'vitest'
import { createMockWebSocketHarness, installLiveVoiceCleanup } from './test-support/live-voice-harness'
import { net } from 'electron'
import { connectElectronVoiceWebSocket } from './runtime-voice-service'
import { LiveVoiceSessionManager } from './live-voice-session-service'
import { LivePerceptionCoordinator } from './live-perception-coordinator'
import { probeLocalLive } from './local-live-probe'
import { readLiveEvidence } from './local-live-discovery'
import type { AppConfig } from '../config/config-store'
import { customRealtimeUrl, localRealtimeUrl, type LocalLiveRoute } from '@shared/contracts/localLiveVoice'
import { toVoiceSettingsSnapshotDto } from '../config/modality-settings'
import type { LiveVoiceEventDto } from '@shared/contracts/voiceRouting'

installLiveVoiceCleanup()
const model = 'unfamiliar-deployment'
const address = 'http://127.0.0.1:8099/v1'

it('normalizes declared visual limits and never treats rates alone as video support', () => {
  expect(readLiveEvidence({ max_video_fps: 9, capabilities: {
    max_video_fps: 2.5, max_video_long_edge: 1280, chunk_period_ms: 400, video_frame_layout: 'single',
  } }, 'handshake')).toEqual({ source: 'handshake', maxVideoFps: 2.5, maxVideoLongEdge: 1280, chunkPeriodMs: 400, videoFrameLayout: 'single' })
  expect(readLiveEvidence({ input_modalities: ['audio', 'video'], max_video_fps: '5', max_video_long_edge: 1.5,
    chunk_period_ms: -10, video_frame_layout: 'not-a-supported-layout', supports_video_frames: false }, 'catalog'))
    .toEqual({ source: 'catalog', video: false })
  expect(readLiveEvidence({ capabilities: { input_modalities: ['video'], max_video_fps: Infinity } }, 'handshake'))
    .toEqual({ source: 'handshake', video: true })
})

it('keeps the custom cloud path separate from local services and blocks private, ambiguous or credential-bearing addresses', () => {
  const url = 'https://voice.example.com/gateway/v1'
  expect(localRealtimeUrl(url)).toBeUndefined()
  expect(customRealtimeUrl('local-8099', url)).toBeUndefined()
  expect(customRealtimeUrl('plugin:test:live', url)).toBeUndefined()
  expect(customRealtimeUrl('api_cloud', url)).toBe('wss://voice.example.com/gateway/v1/realtime')
  for (const bad of ['http://voice.example.com/v1', 'wss://voice.example.com/v1', 'https://localhost', 'https://127.1',
    'https://127.0.0.1', 'https://[::1]', 'https://[::ffff:127.0.0.1]', 'https://10.1.2.3', 'https://192.168.4.3',
    'https://metadata.google.internal', 'https://169.254.169.254', 'https://private.local', 'https://host',
    'https://x:y@voice.example.com', url + '?token=x', url + '#', url + '/..', url + '/%2e%2e', url + '\\other']) {
    expect(customRealtimeUrl('api_cloud', bad), bad).toBeUndefined()
  }
})

it('rejects private DNS answers even with a public answer present and does not connect after cancellation', async () => {
  const url = 'wss://voice.example.com/v1/realtime?duplex=1'
  const observer = { opened: vi.fn(), message: vi.fn(), closed: vi.fn(), error: vi.fn() }
  const socket = vi.fn()
  const resolveHost = vi.fn().mockResolvedValueOnce({ endpoints: [{ address: '8.8.8.8' }, { address: 'fd00::1' }] })
    .mockResolvedValueOnce({ endpoints: [{ address: '8.8.8.8' }] })
  const old = { WebSocket: net.WebSocket, resolveHost: net.resolveHost }
  Object.assign(net, { resolveHost, WebSocket: socket })
  try {
    expect(() => connectElectronVoiceWebSocket('ws://localhost/v1/realtime', {}, observer, 'custom.realtime')).toThrow('live_voice_endpoint_invalid')
    connectElectronVoiceWebSocket(url, {}, observer, 'custom.realtime')
    await vi.waitFor(() => expect(observer.error).toHaveBeenCalledOnce())
    connectElectronVoiceWebSocket(url, {}, observer, 'custom.realtime').close()
    await Promise.resolve()
    expect(resolveHost).toHaveBeenCalledTimes(2)
    expect(socket).not.toHaveBeenCalled()
  } finally {
    Object.assign(net, old)
  }
})

it('only sends a configured custom model to the selected HTTPS endpoint without implicit catalog or probe requests', async () => {
  const id = 'api_cloud', baseUrl = 'https://voice.example.com/team/v1'
  const profile = { channelId: id, model, protocol: 'duplex' as const, video: true }
  const config: AppConfig = { activeMode: 'api', providers: { [id]: { apiKey: 'fixture', baseUrl } },
    voiceSettings: { live: { execution: id, channelId: id, localRoutes: { [id]: { model, video: true } } } } }
  const ws = createMockWebSocketHarness((socket, item) => {
    if (item.type === 'session.update') socket.serverSendJson({ type: 'session.updated', session: {
      model, capabilities: { supports_video_frames: true, max_video_fps: 4, max_video_long_edge: 1280, chunk_period_ms: 250 },
    } })
  })
  const manager = new LiveVoiceSessionManager()
  const fetchImpl = vi.fn<typeof fetch>()
  const start = (name = model) => manager.startSession({ provider: id, model: name },
    { configSnapshot: config, connectWebSocket: ws.connectWebSocket, fetchImpl })
  try {
    expect((await start()).ok).toBe(false)
    Object.assign(config.voiceSettings!.live!.localRoutes![id], { remoteEnabled: true })
    expect((await start()).ok).toBe(false)
    config.voiceSettings!.live!.modelProfiles = [profile]
    await expect(probeLocalLive(id, model, () => config, fetchImpl, ws.connectWebSocket)).rejects.toThrow('local_live_unavailable')
    expect((await start('unregistered')).ok).toBe(false)
    expect(ws.sockets).toHaveLength(0)
    const result = await start()
    expect(result).toMatchObject({ ok: true, channelId: id, model, videoAvailable: true })
    expect(ws.sockets[0]).toMatchObject({ url: 'wss://voice.example.com/team/v1/realtime?duplex=1', headers: { Authorization: 'Bearer fixture' } })
    expect(toVoiceSettingsSnapshotDto(config).channels[id]?.localLiveCapabilities)
      .toMatchObject({ source: 'handshake', video: true, maxVideoFps: 4, maxVideoLongEdge: 1280, chunkPeriodMs: 250 })
    await manager.stopSession(result.callId!)
    config.providers[id] = { baseUrl, apiKeys: [{ id: 'one', name: 'one', apiKey: 'fixture', enabled: true, baseUrl: 'https://other.example.com/v1' }] }
    expect((await start()).ok).toBe(false)
    config.providers[id] = { baseUrl }
    expect((await start()).ok).toBe(false)
    expect(ws.sockets).toHaveLength(1)
    expect(fetchImpl).not.toHaveBeenCalled()
  } finally { await manager.shutdownAll() }
})

function fixture(name: string, options: Partial<LocalLiveRoute> = {}) {
  const id = `local-${name}` as const
  const route: LocalLiveRoute = { model, toolMode: 'auto', ...options }
  const config: AppConfig = {
    activeMode: 'api', providers: { [id]: { baseUrl: address, localRuntime: {
      engine: 'generation', startup: 'connect', generationProtocol: 'live',
      generationModels: { [model]: { enabled: true, kind: 'live' } },
    } } },
    voiceSettings: { live: { execution: id, channelId: id, localRoutes: { [id]: route } } },
  }
  const manager = new LiveVoiceSessionManager(new LivePerceptionCoordinator())
  const read = () => toVoiceSettingsSnapshotDto(config).channels[id]?.localLiveCapabilities
  const events: LiveVoiceEventDto[] = []
  const delegateTask = vi.fn(async () => ({ ok: true, delivery: 'started' as const, requestId: 'one' }))
  const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ data: [
    { id: 'another', supports_tools: false }, { id: model, capabilities: {
      realtime_protocol: 'duplex', supports_tools: true, supports_video_input: true, supports_input_audio_transcription: true,
    } },
  ] }))
  const open = async (flags: Record<string, unknown>, override = model, mode?: 'audio' | 'video') => {
    const ws = createMockWebSocketHarness((socket, item) => {
      if (item.type === 'session.update') socket.serverSendJson({ type: 'session.updated', session: { model: override, capabilities: flags } })
    })
    const result = await manager.startSession({ sessionId: 'discovery',
      ...(mode && { callChoice: { mode, channelId: id, model, screenReplies: true } }),
    }, {
      configSnapshot: config, fetchImpl, connectWebSocket: ws.connectWebSocket,
      readSessionMetadata: () => ({}), persistTurn: async () => true,
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn() }, onEvent: e => events.push(e),
    })
    return { result, socket: ws.sockets[0]! }
  }
  return { id, route, config, read, manager, events, delegateTask, fetchImpl, open }
}

it('uses the matching live declaration before sending tools, binds cached evidence, and honors handshake revocation', async () => {
  const f = fixture('catalog')
  const provider = f.config.providers[f.id]!
  provider.apiKey = 'local-fixture'
  try {
    const first = await f.open({ supports_function_calling: true })
    expect(first.result).toMatchObject({ ok: true, videoAvailable: true, inputSampleRate: 16000 })
    expect(f.fetchImpl).toHaveBeenCalledWith(address + '/models', expect.objectContaining({
      redirect: 'error', credentials: 'omit', headers: { Authorization: 'Bearer local-fixture' },
    }))
    expect(first.socket.url).toBe('ws://127.0.0.1:8099/v1/realtime?duplex=1')
    expect(first.socket.sent[0]).toMatchObject({ session: { tools: expect.arrayContaining([expect.objectContaining({ name: 'delegate_to_session_agent' })]) } })
    expect(f.read()).toMatchObject({ tools: true, source: 'handshake', protocol: 'duplex' })
    expect(JSON.stringify(f.read())).not.toContain('local-fixture')
    await f.manager.stopSession(first.result.callId!)
    const second = await f.open({ supports_tools: false, supports_video_frames: false, supports_input_audio_transcription: false })
    expect(f.fetchImpl).toHaveBeenCalledOnce()
    expect(second.result).toMatchObject({ ok: true, videoAvailable: false })
    expect(f.events).toContainEqual({ type: 'local_tools_unavailable', callId: second.result.callId, conversationOnly: true })
    expect(f.read()).toMatchObject({ tools: false, video: false, transcription: false })
    const send = second.socket.serverSendJson
    f.manager.sendAudioChunk({ callId: second.result.callId!, pcmBase64: 'AQADAA==', sampleRate: 16000 })
    send({ type: 'input_audio_buffer.speech_started', item_id: 'u' })
    send({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u', transcript: '请按顺序点击数字' })
    send({ type: 'response.function_call_arguments.done', call_id: 'forged', name: 'delegate_to_session_agent', arguments: '{"request":"点击数字"}' })
    expect(f.delegateTask).not.toHaveBeenCalled()
    await f.manager.stopSession(second.result.callId!)
    provider.apiKey = 'replacement'
    expect(f.read()).toBeUndefined()
    await f.open({ supports_tools: true })
    expect(f.fetchImpl).toHaveBeenCalledTimes(2)
    provider.baseUrl = 'http://localhost:7777/v1'
    expect(f.read()).toBeUndefined()
  } finally { await f.manager.shutdownAll() }
})

it('dials a discovered local video route and refuses a silent audio fallback on handshake revocation', async () => {
  const f = fixture('video-call')
  try {
    const probe = await f.open({})
    expect(probe.result).toMatchObject({ ok: true, videoAvailable: true })
    await f.manager.stopSession(probe.result.callId!)
    const video = await f.open({ supports_video_frames: true }, model, 'video')
    expect(video.result).toMatchObject({ ok: true, videoAvailable: true, channelId: f.id, model })
    const callId = video.result.callId!
    await f.manager.handleMedia({ callId, type: 'frame', data: '/9j/AQ==' })
    f.manager.sendAudioChunk({ callId, pcmBase64: Buffer.alloc(32000).toString('base64'), sampleRate: 16000 })
    expect(video.socket.sent.at(-1)?.video_frames).toEqual(['/9j/AQ=='])
    await f.manager.stopSession(callId)
    const revoked = await f.open({ supports_video_input: false }, model, 'video')
    expect(revoked.result).toMatchObject({ ok: false, channelId: f.id, error: expect.stringContaining('实时画面') })
    expect(revoked.socket.closed).toBe(true)
    expect(f.read()?.video).toBe(false)
    const stale = await f.open({}, model, 'video')
    expect(stale.result).toMatchObject({ ok: false, reasonCode: 'live_voice_route_changed' })
    expect(stale.socket).toBeUndefined()
  } finally { await f.manager.shutdownAll() }
})

it('discovers video independently of a fixed protocol and transcript preference', async () => {
  const f = fixture('auto-video', { protocol: 'duplex', toolMode: 'transcript' })
  try {
    const { result } = await f.open({})
    expect(result).toMatchObject({ ok: true, videoAvailable: true })
    expect(f.fetchImpl).toHaveBeenCalledOnce()
    expect(toVoiceSettingsSnapshotDto(f.config).liveCallModels).toContainEqual(expect.objectContaining({ channelId: f.id, model, video: true }))
  } finally { await f.manager.shutdownAll() }
})

it('prefers connection timing over catalog limits while preserving unmodified fields and not opting into a layout', async () => {
  const f = fixture('paced', { protocol: 'duplex' })
  f.fetchImpl.mockResolvedValueOnce(Response.json({ data: [{ id: model, supports_video_input: true,
    max_video_fps: 4, max_video_long_edge: 960, chunk_period_ms: 1000, video_frame_layout: 'latest_with_changes' }] }))
  try {
    const { result } = await f.open({ supports_video_frames: true, max_video_fps: 0.5, chunk_period_ms: 2000, video_frame_layout: 'single' })
    expect(result).toMatchObject({ ok: true, videoAvailable: true, localVideoCandidateFps: 0.5, videoLimits: { maxVideoFps: 0.5, maxVideoLongEdge: 960 } })
    expect(result.localVideoChanges).toBeUndefined()
    expect(f.read()).toMatchObject({ source: 'handshake', video: true, chunkPeriodMs: 2000, videoFrameLayout: 'single', maxVideoLongEdge: 960 })
  } finally { await f.manager.shutdownAll() }
})

it('keeps manual transcript and audio-only choices even if a channel advertises more', async () => {
  const f = fixture('pinned', { protocol: 'duplex', video: false, toolMode: 'transcript' })
  try {
    const first = await f.open({ supports_tools: true, supports_video_input: true })
    expect(first.result.videoAvailable).toBe(false)
    expect(first.socket.sent[0]!.session).not.toHaveProperty('tools')
    expect(f.fetchImpl).not.toHaveBeenCalled()
    expect(f.route.toolMode).toBe('transcript')
  } finally { await f.manager.shutdownAll() }
})

it('isolates explicit discovery from device access, tool execution, credentials and session prompts', async () => {
  const f = fixture('probe', { protocol: 'duplex' })
  const ws = createMockWebSocketHarness((socket, msg) => {
    if (msg.type === 'session.update') socket.serverSendJson({ type: 'session.updated', session: {
      capabilities: { supports_tools: true, supports_video_input: false },
    } })
  })
  const result = await probeLocalLive(f.id, model, () => f.config, f.fetchImpl, ws.connectWebSocket)
  expect(result).toMatchObject({ tools: true, video: false, source: 'handshake' })
  expect(ws.sockets[0]!.closed).toBe(true)
  expect(ws.sockets[0]!.sent).toMatchObject([{ type: 'session.update', session: {
    instructions: '', tools: [{ name: 'capability_probe' }],
  } }])
  expect(f.read()).toEqual(result)
  f.config.providers[f.id]!.baseUrl = 'https://example.org/v1'
  await expect(probeLocalLive(f.id, model, () => f.config, f.fetchImpl, ws.connectWebSocket)).rejects.toThrow()
  expect(f.fetchImpl).toHaveBeenCalledOnce()
  expect(ws.sockets).toHaveLength(1)
})

it('ignores wrong types, conflicting positives, unknown models and stale targets', async () => {
  expect(readLiveEvidence({ capabilities: { supports_tools: true, supports_function_calling: false,
    supports_video_input: 'true', supports_audio_output: 1 } }, 'catalog')).toEqual({ source: 'catalog', tools: false })
  const f = fixture('wrong', { protocol: 'duplex' })
  try {
    f.fetchImpl.mockResolvedValueOnce(Response.json({ data: [{ id: 'other', supports_tools: true }] }))
    const { result, socket } = await f.open({ supports_tools: true }, 'other')
    expect(result.ok).toBe(false)
    expect(socket.closed).toBe(true)
    expect(f.read()?.tools).toBeUndefined()
  } finally { await f.manager.shutdownAll() }
})

it('negotiates a WebSocket-only duplex service on its first call without a second session', async () => {
  const f = fixture('websocket-only', { protocol: 'duplex' })
  f.fetchImpl.mockResolvedValueOnce(new Response(null, { status: 404 }))
  try {
    const { result, socket } = await f.open({ supports_function_calling: true })
    expect(result.ok).toBe(true)
    expect(socket.sent[0]!.session).toHaveProperty('tools')
    f.manager.sendAudioChunk({ callId: result.callId!, sampleRate: 16000, pcmBase64: 'AQADAA==' })
    socket.serverSendJson({ type: 'input_audio_buffer.speech_started', item_id: 'question' })
    socket.serverSendJson({ type: 'response.function_call_arguments.done', call_id: 'one', name: 'delegate_to_session_agent',
      arguments: '{"request":"点击数字"}' })
    await vi.waitFor(() => expect(f.delegateTask).toHaveBeenCalledOnce())
    expect(f.read()).toMatchObject({ tools: true, source: 'tool' })
    expect(f.fetchImpl).toHaveBeenCalledOnce()
  } finally { await f.manager.shutdownAll() }
})

it('never sends setup to a channel that changed while reading its catalog', async () => {
  const f = fixture('stale')
  f.fetchImpl.mockImplementationOnce(async () => {
    f.config.providers[f.id]!.baseUrl = 'http://127.0.0.1:8199'
    return Response.json({ data: [{ id: model, supports_tools: true }] })
  })
  try {
    const { result, socket } = await f.open({})
    expect(result.ok).toBe(false)
    expect(socket).toBeUndefined()
    expect(f.read()).toBeUndefined()
  } finally { await f.manager.shutdownAll() }
})
