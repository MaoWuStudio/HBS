// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import * as journal from '../harness/runtime-events/diagnostic-journal'
import { classifyVoiceChannelEndpoint, normalizeLiveVoiceExecutionPreference, type LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { supportsLiveVideoInput } from '@shared/contracts/modalityRouting'
import { resolveLiveCallModes, validateSessionVoiceRoutes } from '@shared/contracts/sessionVoiceRoutes'
import { readLocalLiveRoute, type LocalLiveProtocol } from '@shared/contracts/localLiveVoice'
import { createAutoHandshakeWebSocketHarness, createMockWebSocketHarness, installLiveVoiceCleanup } from './test-support/live-voice-harness'
import type { AppConfig } from '../config/config-store'
import { prepareModalitySettingsUpdate, toVoiceSettingsSnapshotDto } from '../config/modality-settings'
import { scopedVoiceConfig } from '../persistence/session-modality-preferences'
import { discoverModalityCatalog } from '../providers/catalog/modality-model-discovery'
import { storedLocalRuntime } from '../providers/local/runtime-options'
import * as generation from '../providers/local/generation-service'
import { inspectConfiguredVoiceChannel, selectNextVoiceCredential, canResumeVoiceCredential, connectElectronVoiceWebSocket } from './runtime-voice-service'
import { LiveVoiceSessionManager } from './live-voice-session-service'
import { localTranscriptAction } from './live-call-intent'
import { LivePerceptionCoordinator } from './live-perception-coordinator'

const channelId = 'local-8000'
const model = 'my-custom-voice-v1'
function config(baseUrl = 'http://127.0.0.1:8000/v1', id = model, protocol: LocalLiveProtocol = 'duplex', video?: boolean): AppConfig {
  return {
    activeMode: 'api', providers: {
      openai: { apiKey: 'never-forward' },
      [channelId]: { baseUrl, localRuntime: { engine: 'generation', startup: 'connect', generationProtocol: 'live',
        generationModels: { [id]: { kind: 'live', enabled: true } } } },
    },
    voiceSettings: { live: { execution: channelId, channelId, localRoutes: { [channelId]: { model: id, protocol,
      ...(video !== undefined && { video }) } } } },
  }
}

describe('Local live voice', () => {
  installLiveVoiceCleanup()

  it.each([
    ['http://127.0.0.1:8000', 'ws://127.0.0.1:8000/v1/realtime'],
    ['https://[::1]:8000/v1/realtime', 'wss://[::1]:8000/v1/realtime'],
    ['http://localhost/v1/', 'ws://localhost/v1/realtime'],
  ])('binds keyless selection and renewal to %s', async (url, socket) => {
    const app = config(url)
    const status = toVoiceSettingsSnapshotDto(app).channels[channelId]
    expect(status).toMatchObject({ hasEnabledApiKey: false, supportsLiveVoice: true, localLiveModel: model })
    const channel = inspectConfiguredVoiceChannel(channelId, app)!
    const key = selectNextVoiceCredential(channel, undefined, [])!
    expect(key).toMatchObject({ credentialId: 'loopback', apiKey: '', endpoint: { realtimeWsUrl: socket } })
    expect(canResumeVoiceCredential(channelId, channel.providerConfig, key)).toBe(true)
    for (const change of [{ activeApiKeyId: 'missing' }, { apiKey: 'changed' }, { baseUrl: 'http://localhost:1234' },
      { authType: 'oauth' as const }, { modelPolicy: { disabled: true } }]) {
      expect(canResumeVoiceCredential(channelId, { ...channel.providerConfig, ...change }, key)).toBe(false)
    }
    expect(normalizeLiveVoiceExecutionPreference('api_service')).toBe('api_service')
    expect(classifyVoiceChannelEndpoint('api_service', url).realtimeWsUrl).toBe(socket)
  })

  it.each(['http://127.1', 'http://2130706433/v1', 'http://[::ffff:127.0.0.1]', 'http://localhost.evil.test',
    'http://localhost:8000/v1/realtime?duplex=1', 'https://localhost/v1?', 'http://localhost#', 'http://@localhost',
    'http://x:y@localhost/v1', 'http://localhost:9000/private', 'http://localhost/v2/../v1', 'http://localhost\\v1',
    'ws://localhost', 'ws://example.org/v1/realtime', 'wss://example.org/v1/realtime',
    'https://api.openai.com/v1', 'http://example.org/v1', 'https://example.org/v1',
    'http://127.0.0.1/hbs-managed/package'])('never dials %s or falls through to cloud', async url => {
    const app = config(url)
    app.providers[channelId]!.apiKey = 'local-only'
    expect(classifyVoiceChannelEndpoint(channelId, url).supportsLiveVoice).toBe(false)
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    const result = await manager.startSession({}, { configSnapshot: app, connectWebSocket: ws.connectWebSocket })
    expect(result.ok).toBe(false)
    expect(ws.sockets).toHaveLength(0)
  })

  it.each(['http://example.org/v1', 'https://example.org/v1', 'ws://example.org/v1/realtime',
    'http://127.0.0.1:8000/v1?model=other', 'http://localhost:8000/private/../v1'])(
    'rejects a credential override to %s before starting a local application or a socket', async baseUrl => {
      const ensure = vi.spyOn(generation, 'ensureGenerationService').mockResolvedValue(undefined)
      const manager = new LiveVoiceSessionManager()
      const ws = createAutoHandshakeWebSocketHarness()
      try {
        for (const id of [channelId, 'api_voice', 'plugin:testing:voice'] as const) {
          const app = config()
          const channel = app.providers[channelId]!
          if (id === channelId) Object.assign(channel.localRuntime!, { startup: 'on-demand', executable: process.execPath })
          else delete channel.localRuntime
          channel.apiKeys = [{ id: 'one', name: 'test', enabled: true, apiKey: 'local-only', baseUrl }]
          channel.activeApiKeyId = 'one'
          app.providers = { [id]: channel }
          app.voiceSettings = { live: { execution: id, channelId: id, localRoutes: { [id]: { model, video: true } } } }
          expect(toVoiceSettingsSnapshotDto(app).channels[id]?.supportsLiveVoice).not.toBe(true)
          const result = await manager.startSession({}, { configSnapshot: app, connectWebSocket: ws.connectWebSocket })
          expect(result.ok).toBe(false)
        }
        expect(ensure).not.toHaveBeenCalled()
        expect(ws.sockets).toHaveLength(0)
      } finally { ensure.mockRestore(); await manager.shutdownAll() }
    })

  it('rejects forged cleartext destinations even at the final socket boundary', () => {
    const observer = { opened: vi.fn(), message: vi.fn(), closed: vi.fn(), error: vi.fn() }
    for (const url of ['ws://example.org/v1/realtime', 'ws://user:pass@localhost/v1/realtime',
      'ws://127.0.0.1/v1/realtime?duplex=1&extra=x', 'ws://localhost/v1/realtime?model=a#b',
      'ws://localhost:1234/v1/../v1/realtime', 'ws://[::1]/private', 'ws://localhost/v1/realtime?model=a?b']) {
      expect(() => connectElectronVoiceWebSocket(url, {}, observer)).toThrow('live_voice_endpoint_invalid')
    }
    expect(observer.opened).not.toHaveBeenCalled()
  })

  it('round-trips per-channel profiles, unrelated settings and session pins', async () => {
    const app = config()
    const stored = { voiceSettings: { future: 1, live: { future: true, openaiModel: 'gpt-realtime-2.1',
      localRoutes: { [channelId]: { future: 'keep' } } } } }
    const patch = prepareModalitySettingsUpdate({ voice: { live: app.voiceSettings!.live } }, {}, stored)
    expect(patch).toMatchObject(stored)
    const override = { liveVoiceRoute: { channelId, model: 'other-local-model' } }
    validateSessionVoiceRoutes(override)
    const scoped = scopedVoiceConfig(app, override)
    expect(scoped.voiceSettings!.live!.localRoutes![channelId].model).toBe('other-local-model')
    expect(app.voiceSettings!.live!.localRoutes![channelId].model).toBe(model)
    expect(() => validateSessionVoiceRoutes({ liveVoiceRoute: { ...override.liveVoiceRoute, url: 'ws://x' } })).toThrow()
    expect(() => prepareModalitySettingsUpdate({ voice: { live: { localRoutes: {
      [channelId]: { model, protocol: 'other' },
    } } } }, {}, {})).toThrow()
    expect(() => prepareModalitySettingsUpdate({ voice: { live: { localRoutes: {
      [channelId]: { model, toolMode: true },
    } } } }, {}, {})).toThrow()
    const catalog = await discoverModalityCatalog({ configSnapshot: app })
    expect(catalog.channels.find(c => c.channelId === channelId)).toMatchObject({
      local: true, supportsLiveVoice: true, models: [{ id: model, capabilities: ['live'] }],
    })
  })

  it('never substitutes a different route or protocol when a saved local profile cannot be read', async () => {
    const app = config()
    const future = { model, protocol: 'future-version', future: 42 }
    Object.assign(app.voiceSettings!.live!.localRoutes!, { [channelId]: future })
    expect(toVoiceSettingsSnapshotDto(app).channels[channelId]?.localLiveModel).toBeUndefined()
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    const result = await manager.startSession({}, { configSnapshot: app, connectWebSocket: ws.connectWebSocket })
    expect(result.ok).toBe(false)
    const pinned = await manager.startSession({ sessionId: 'test' }, { configSnapshot: app, connectWebSocket: ws.connectWebSocket,
      readSessionMetadata: () => ({ liveVoiceRoute: { channelId, model } }) })
    expect(pinned.ok).toBe(false)
    expect(ws.sockets).toHaveLength(0)
    expect(app.voiceSettings!.live!.localRoutes![channelId]).toEqual(future)
  })

  it('preserves explicit route fields and unknown stored data without leaking settings to a different model', () => {
    for (const video of ['true', 'false', null, 0, 1, [], {}]) {
      expect(readLocalLiveRoute({ model, video })).toBeUndefined()
      expect(() => prepareModalitySettingsUpdate({ voice: { live: { localRoutes: { [channelId]: { model, video } } } } }, {}, {}))
        .toThrow('local_live_route_invalid')
    }
    const current = config()
    const stored = { voiceSettings: { live: { localRoutes: {
      [channelId]: { model, future: 42 }, other: { untouched: true },
    } } } }
    const patch = (fields: unknown) => ({ voice: { live: { localRoutes: { [channelId]: fields } } } })
    const persona = { personaVoice: 'NATF1.pt', personaPrompt: 'Public description' }
    const merged = [{ protocol: 'personaplex', ...persona }, { protocol: 'server_vad' }, { video: true }, { toolMode: 'native' }].reduce<Record<string, unknown>>(
      (state, change) => ({ ...prepareModalitySettingsUpdate(patch({ model, ...change }), current, state) }), stored)
    const saved = { model, ...persona, protocol: 'server_vad', video: true, toolMode: 'native' }
    expect(merged).toMatchObject({ voiceSettings: { live: { localRoutes: { [channelId]: { ...saved, future: 42 }, other: { untouched: true } } } } })
    const app = { ...current, ...merged }
    expect(toVoiceSettingsSnapshotDto(app).live?.localRoutes?.[channelId]).toEqual(saved)
    expect(scopedVoiceConfig(app, { liveVoiceRoute: { channelId, model } }).voiceSettings?.live?.localRoutes?.[channelId])
      .toEqual({ ...saved, future: 42 })
    const auto = prepareModalitySettingsUpdate(patch({ model, video: 'auto' }), current, merged)
    expect(auto.voiceSettings?.live?.localRoutes?.[channelId]).toEqual({ model, ...persona, protocol: 'server_vad', toolMode: 'native', future: 42 })
    const switched = prepareModalitySettingsUpdate(patch({ model: 'new' }), current, merged)
    expect(switched.voiceSettings?.live?.localRoutes?.[channelId]).toEqual({ model: 'new', future: 42 })
  })

  it('resolves explicit video first, then scoped input declarations, then generic suggestions', async () => {
    for (const id of ['custom-omni-local', 'version3.5-omni', 'step-omni']) {
      expect(supportsLiveVideoInput(channelId, id)).toBe(true)
      expect(supportsLiveVideoInput(channelId, id, undefined, ['audio'])).toBe(false)
      expect(supportsLiveVideoInput(channelId, id, { model: id, video: false }, ['image'])).toBe(false)
    }
    expect(supportsLiveVideoInput(channelId, model, { model: 'other', video: true })).toBe(false)
    expect(supportsLiveVideoInput(channelId, model, { model, video: true }, ['audio'])).toBe(true)
    for (const inputModalities of [['audio', 'image'], ['VIDEO']]) {
      const app = config()
      const provider = app.providers[channelId]!
      provider.localRuntime!.generationModels![model]!.inputModalities = inputModalities
      expect(storedLocalRuntime(provider.localRuntime, provider.baseUrl).localRuntime).toEqual(provider.localRuntime)
      const catalog = await discoverModalityCatalog({ configSnapshot: app })
      expect(catalog.channels.find(c => c.channelId === channelId)?.models[0]?.inputModalities).toEqual(inputModalities)
      const manager = new LiveVoiceSessionManager()
      const ws = createAutoHandshakeWebSocketHarness()
      const result = await manager.startSession({}, { configSnapshot: app, connectWebSocket: ws.connectWebSocket })
      expect(result).toMatchObject({ ok: true, videoAvailable: true })
      await manager.shutdownAll()
    }
  })

  it('keeps the name-based omni hint out of the actual call until the server confirms video', async () => {
    const id = 'custom-omni-local'
    const app = config(undefined, id)
    const video = () => toVoiceSettingsSnapshotDto(app).liveCallModels?.find(item => item.channelId === channelId && item.model === id)?.video
    expect(video()).toBe(false)
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    try {
      const started = await manager.startSession({}, { configSnapshot: app, connectWebSocket: ws.connectWebSocket })
      expect(started).toMatchObject({ ok: true, videoAvailable: false })
      ws.sockets[0]!.serverSendJson({ type: 'session.updated', session: { capabilities: { supports_video_frames: true } } })
      expect(video()).toBe(true)
      ws.sockets[0]!.serverSendJson({ type: 'session.updated', session: { capabilities: { supports_video_frames: false } } })
      expect(video()).toBe(false)
    } finally { await manager.shutdownAll() }
  })

  it('scopes a registered video input to the selected model without overriding the audio-only default', async () => {
    const app = config(undefined, model, 'duplex', false)
    const models = app.providers[channelId]!.localRuntime!.generationModels!
    models[model]!.inputModalities = ['audio', 'video']
    const pin = { channelId, model: 'second-deployment' } as const
    models[pin.model] = { kind: 'live', enabled: true, inputModalities: ['audio', 'image'] }
    const metadata = { liveVoiceRoute: pin }
    const { liveCallModels, live } = toVoiceSettingsSnapshotDto(app)
    expect(resolveLiveCallModes(liveCallModels, channelId, 'openai', live, {})).toBeUndefined()
    expect(resolveLiveCallModes(liveCallModels, channelId, 'openai', live, metadata)).toMatchObject({ audio: pin, video: pin })
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    try {
      const result = await manager.startSession({ sessionId: 'pinned-video', callChoice: { mode: 'video', ...pin } }, {
        configSnapshot: app, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => metadata,
      })
      expect(result).toMatchObject({ ok: true, videoAvailable: true, ...pin })
      expect(app.voiceSettings!.live!.localRoutes![channelId]).toMatchObject({ model, video: false })
    } finally { await manager.shutdownAll() }
  })

  it('aligns single pictures with explicitly negotiated PCM units without carrying a frame across a clock change', async () => {
    const manager = new LiveVoiceSessionManager()
    const session = (ms: number) => ({ capabilities: { supports_video_frames: true, chunk_period_ms: ms } })
    const ws = createMockWebSocketHarness((socket, payload) => {
      if (payload.type === 'session.update') queueMicrotask(() => socket.serverSendJson({ type: 'session.created', session: session(500) }))
    })
    const started = await manager.startSession({}, { configSnapshot: config(undefined, 'custom-live', 'duplex', true), connectWebSocket: ws.connectWebSocket })
    expect(started).toMatchObject({ ok: true, localVideoCandidateFps: 2, videoAvailable: true })
    const callId = started.callId!, socket = ws.sockets[0]!
    const mic = () => {
      manager.sendAudioChunk({ callId, sampleRate: 16000, pcmBase64: Buffer.alloc(8000).toString('base64') })
      return socket.sent.at(-1)?.video_frames
    }
    const frame = () => manager.handleMedia({ callId, type: 'frame', data: '/9j/AQ==', changes: '/9j/Ag==' })
    await frame()
    expect(mic()).toBeUndefined()
    expect(mic()).toEqual(['/9j/AQ=='])
    await frame()
    socket.serverSendJson({ type: 'session.updated', session: session(250) })
    expect(mic()).toBeUndefined()
    await frame()
    expect(mic()).toEqual(['/9j/AQ=='])
    await manager.shutdownAll()
  })

  it('negotiates changes per connection, replaces the whole pair, and drops history on revocation or unshare', async () => {
    const diagnostics = vi.spyOn(journal, 'recordDiagnostic')
    onTestFinished(() => { diagnostics.mockRestore() })
    const manager = new LiveVoiceSessionManager()
    const caps = { supports_video_frames: true, video_frame_layout: 'latest_with_changes', chunk_period_ms: 1000 }
    const ws = createMockWebSocketHarness((socket, payload) => {
      if (payload.type === 'session.update') queueMicrotask(() => socket.serverSendJson({ type: 'session.created', session: { capabilities: caps } }))
    })
    const started = await manager.startSession({}, { configSnapshot: config(undefined, model, 'duplex', true), connectWebSocket: ws.connectWebSocket })
    expect(started).toMatchObject({ ok: true, localVideoChanges: true, videoAvailable: true })
    const callId = started.callId!
    const socket = ws.sockets[0]!
    const frame = (data: string, changes?: string) => manager.handleMedia({ type: 'frame', callId, data, changes })
    const mic = (samples: number) => {
      manager.sendAudioChunk({ callId, sampleRate: 16000, pcmBase64: Buffer.alloc(samples * 2).toString('base64') })
      return socket.sent.at(-1)?.video_frames
    }
    await frame('/9j/AA==', '/9j/AQ==')
    expect(mic(8000)).toBeUndefined()
    await frame('/9j/Ag==', '/9j/Aw==')
    expect(mic(8000)).toEqual(['/9j/Ag==', '/9j/Aw=='])
    expect(mic(16000)).toEqual(['/9j/Ag=='])
    await frame('/9j/AA==', '/9j/AQ==')
    await frame('/9j/BA==')
    expect(mic(16000)).toEqual(['/9j/BA=='])
    await expect(frame('/9j/AA==', 'invalid')).rejects.toThrow('live_frame_invalid')
    await frame('/9j/AA==', '/9j/AQ==')
    await manager.handleMedia({ callId, type: 'audio-only' })
    expect(mic(16000)).toBeUndefined()
    await frame('/9j/Ag==', '/9j/Aw==')
    socket.serverSendJson({ type: 'session.updated', session: { capabilities: { video_frame_layout: 'single' } } })
    expect(mic(16000)).toEqual(['/9j/Ag=='])
    await frame('/9j/AA==', '/9j/AQ==')
    expect(mic(16000)).toEqual(['/9j/AA=='])
    expect(mic(16000)).toBeUndefined()
    socket.serverSendJson({ type: 'session.updated', session: { capabilities: caps } })
    await frame('/9j/Ag==', '/9j/Aw==')
    expect(mic(16000)).toEqual(['/9j/Ag==', '/9j/Aw=='])
    socket.serverSendJson({ type: 'session.updated', session: { capabilities: { supports_video_frames: false } } })
    expect(mic(16000)).toBeUndefined()
    await manager.shutdownAll()
    expect(diagnostics).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'voice_video', videoStage: 'final', videoWire: 'duplex', videoLimitFps: 1,
      framesSent: 6, framesReused: 1, changeSheetsSent: 2,
    }))
  })

  it.each([
    { chunk_period_ms: 500 },
    { chunk_period_ms: '1000' },
    { video_frame_layout: 'stacked' },
    { supports_video_input: false },
  ])('does not infer the change sheet layout from incompatible declarations %o', async overrides => {
    const capabilities = { supports_video_frames: true, video_frame_layout: 'latest_with_changes', chunk_period_ms: 1000, ...overrides }
    const ws = createMockWebSocketHarness((socket, payload) => {
      if (payload.type === 'session.update') queueMicrotask(() => socket.serverSendJson({ type: 'session.created', session: { capabilities } }))
    })
    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession({}, { configSnapshot: config(undefined, model, 'duplex', true), connectWebSocket: ws.connectWebSocket })
    expect(started.ok).toBe(true)
    expect(started.localVideoChanges).toBeUndefined()
    await manager.shutdownAll()
  })

  it.each([
    'openbmb/MiniCPM-o-4_5', 'openbmb/MiniCPM-o-5_5', 'custom/MiniCPM-o-4_5', 'openbmb/MiniCPM-o-6_5', 'any/deployment-17',
  ])('selects only the last changed JPEG per PCM second on %s', async id => {
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession({}, { configSnapshot: config(undefined, id, 'duplex', true),
      connectWebSocket: ws.connectWebSocket })
    expect(started).toMatchObject({ ok: true, videoAvailable: true, localVideoCandidateFps: 5 })
    expect(started.localVideoChanges).toBeUndefined()
    const callId = started.callId!
    const socket = ws.sockets[0]!
    const mic = (samples: number) => manager.sendAudioChunk({ callId, sampleRate: 16000, pcmBase64: Buffer.alloc(samples * 2).toString('base64') })
    const frame = (data: string) => manager.handleMedia({ callId, type: 'frame', data, changes: '/9j/CA==' })
    const sent = () => socket.sent.flatMap(packet => packet.video_frames ?? [])
    for (const image of ['/9j/AA==','/9j/AQ==','/9j/Ag==','/9j/Aw==','/9j/BA==']) {
      await frame(image)
      mic(3199)
    }
    expect(sent()).toEqual([])
    mic(5)
    expect(sent()).toEqual(['/9j/BA=='])
    mic(16000)
    await frame('/9j/BQ==')
    mic(8000)
    await manager.handleMedia({ callId, type: 'audio-only' })
    mic(8000)
    expect(sent()).toEqual(['/9j/BA=='])
    await frame('/9j/Bg==')
    mic(16000)
    expect(sent()).toEqual(['/9j/BA==', '/9j/Bg=='])
    await manager.shutdownAll()
  })

  it.each([
    ['openbmb/MiniCPM-o-4_5', 'realtime', true],
    ['openbmb/MiniCPM-o-5_5', 'server_vad', true],
    ['openbmb/MiniCPM-o-5_5', 'duplex', false],
  ] as const)('keeps other clocks for %s, %s, video=%s', async (id, protocol, video) => {
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession({}, { configSnapshot: config(undefined, id, protocol, video), connectWebSocket: ws.connectWebSocket })
    expect(started.ok).toBe(true)
    expect(started.localVideoCandidateFps).toBeUndefined()
    await manager.shutdownAll()
  })

  it.each(['realtime', 'server_vad'] as const)('sends an input_image without waiting for an audio boundary on %s', async protocol => {
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager()
    const started = await manager.startSession({ sessionId: 'test' }, { configSnapshot: config(undefined, model, protocol, true),
      connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({ liveVoiceRoute: { channelId, model } }) })
    expect(started).toMatchObject({ ok: true, model, videoAvailable: true })
    const socket = ws.sockets[0]!
    const callId = started.callId!
    await manager.handleMedia({ type: 'frame', callId, data: '/9j/AA==' })
    expect(socket.sent.at(-1)).toEqual({ type: 'conversation.item.create', item: { role: 'user', type: 'message',
      content: [{ type: 'input_image', image_url: 'data:image/jpeg;base64,/9j/AA==' }] } })
    await expect(manager.handleMedia({ type: 'frame', callId, data: 'https://untrusted.test/' })).rejects.toThrow('live_frame_invalid')
    await manager.handleMedia({ type: 'audio-only', callId })
    manager.sendAudioChunk({ callId, pcmBase64: 'AQADAA==', sampleRate: started.inputSampleRate! })
    expect(socket.sent.at(-1)).toEqual({ type: 'input_audio_buffer.append', audio: 'AQADAA==' })
    await manager.shutdownAll()
  })

  it.each(['duplex', 'realtime', 'server_vad'] as const)('enforces explicit audio-only and service revocations on %s', async protocol => {
    for (const video of [false, true, undefined]) {
      const events: LiveVoiceEventDto[] = []
      const ws = createMockWebSocketHarness((socket, payload) => {
        if (payload.type === 'session.update') queueMicrotask(() => socket.serverSendJson({
          type: 'session.updated', session: { capabilities: { supports_video_input: video !== true } },
        }))
      })
      const perception = new LivePerceptionCoordinator()
      const manager = new LiveVoiceSessionManager(perception)
      const result = await manager.startSession({}, { configSnapshot: config(undefined, model, protocol, video),
        connectWebSocket: ws.connectWebSocket, onEvent: event => events.push(event) })
      expect(result).toMatchObject({ ok: true, videoAvailable: video === undefined })
      expect(perception.snapshot().call?.videoAvailable).toBe(video === undefined)
      const socket = ws.sockets[0]!
      const callId = result.callId!
      const share = () => manager.handleMedia({ type: 'frame', callId, data: '/9j/AA==' })
      const notify = (available: boolean) => socket.serverSendJson({ type: 'session.updated',
        session: { capabilities: { supports_video_input: available } } })
      if (video !== undefined) await expect(share()).rejects.toThrow('live_video_session_unavailable')
      notify(true)
      expect(perception.snapshot().call?.videoAvailable).toBe(video !== false)
      if (video === false) await expect(share()).rejects.toThrow('live_video_session_unavailable')
      else await share()
      notify(false)
      expect(perception.snapshot().call?.videoAvailable).toBe(false)
      expect(() => manager.videoOwner(callId)).toThrow('live_video_session_unavailable')
      await expect(share()).rejects.toThrow('live_video_session_unavailable')
      notify(true)
      manager.sendAudioChunk({ callId, pcmBase64: Buffer.alloc(48000).toString('base64'), sampleRate: 24000 })
      expect(socket.sent.at(-1)?.video_frames).toBeUndefined()
      expect(events.filter(event => event.type === 'video_available').map(event => event.available))
        .toEqual(video === false ? [] : video === true ? [true, false, true] : [false, true])
      if (video === false) expect(JSON.stringify(socket.sent)).not.toContain('/9j/')
      await manager.shutdownAll()
    }
  })

  it.each(['ready', 'moved', 'failed', 'cancelled'])('waits for an on-demand service before opening a socket (%s)', async outcome => {
    const app = config()
    const channel = app.providers[channelId]!
    const executable = process.execPath
    Object.assign(channel.localRuntime!, { startup: 'on-demand', executable })
    expect(storedLocalRuntime(channel.localRuntime, channel.baseUrl).localRuntime).toEqual(channel.localRuntime)
    const ws = createAutoHandshakeWebSocketHarness()
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const controller = new AbortController()
    const ensure = vi.spyOn(generation, 'ensureGenerationService').mockImplementationOnce(async (_id, signal, _url, onStarting) => {
      expect(ws.sockets).toHaveLength(0)
      expect(live.snapshot().delayHint).toBeUndefined()
      onStarting?.()
      expect(live.snapshot()).toMatchObject({ phase: 'connecting', delayHint: 'local-starting' })
      if (outcome === 'moved') channel.baseUrl = 'http://localhost:9999'
      if (outcome === 'failed') throw new Error('local_generation_start_failed')
      if (outcome === 'cancelled') controller.abort()
      signal.throwIfAborted()
    })
    try {
      const result = await manager.startSession({}, { signal: controller.signal, configSnapshot: app, connectWebSocket: ws.connectWebSocket })
      expect(ensure).toHaveBeenCalledExactlyOnceWith(channelId, expect.any(AbortSignal), 'http://127.0.0.1:8000/v1', expect.any(Function))
      expect(live.snapshot().delayHint).toBeUndefined()
      expect(result.ok).toBe(outcome === 'ready')
      expect(ws.sockets).toHaveLength(outcome === 'ready' ? 1 : 0)
    } finally { ensure.mockRestore(); await manager.shutdownAll() }
  })

  it.each(['connected', 'cancelled', 'failed'])('accepts local model progress only during the handshake (%s)', async outcome => {
    vi.useFakeTimers()
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const controller = new AbortController()
    const ws = createMockWebSocketHarness()
    try {
      const dialing = manager.startSession({ sessionId: 'cold' }, {
        signal: controller.signal, configSnapshot: config(), connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}),
      })
      await vi.waitFor(() => expect(ws.sockets[0]?.sent[0]?.type).toBe('session.update'))
      const receive = ws.sockets[0]!.serverSendJson
      expect(live.snapshot().delayHint).toBeUndefined()
      receive({ type: 'local.model.loading', text: 'untrusted' })
      await vi.advanceTimersByTimeAsync(21_600)
      expect(live.snapshot()).toMatchObject({ phase: 'connecting', delayHint: 'local-starting', call: { elapsedSeconds: 0 } })
      if (outcome === 'cancelled') controller.abort()
      else if (outcome === 'failed') receive({ type: 'error', error: { message: 'startup failed' } })
      else receive({ type: 'session.updated' })
      const result = await dialing
      expect(result.ok).toBe(outcome === 'connected')
      if (result.ok) receive({ type: 'local.model.loading' })
      expect(live.snapshot().delayHint).toBeUndefined()
    } finally { vi.useRealTimers(); await manager.shutdownAll() }
  })

  it('keeps microphone input and on-screen captions while suppressing audio for a direct duplex call', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const events: LiveVoiceEventDto[] = []
    const ws = createAutoHandshakeWebSocketHarness()
    try {
      const result = await manager.startSession({ sessionId: 'local-screen', screenReplies: true }, {
        configSnapshot: config(), readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket,
        onEvent: e => events.push(e), persistTurn: async () => true,
      })
      expect(result).toMatchObject({ ok: true, provider: channelId, model })
      manager.sendAudioChunk({ callId: result.callId!, pcmBase64: Buffer.alloc(16000).toString('base64'), sampleRate: 16000 })
      expect(ws.sockets[0]!.sent.some(event => event.type === 'input_audio_buffer.append')).toBe(true)
      const receive = ws.sockets[0]!.serverSendJson
      receive({ type: 'response.created', response: { id: 'r' } })
      receive({ type: 'response.output_audio.delta', response_id: 'r', delta: 'AAABAA==' })
      receive({ type: 'response.output_audio_transcript.delta', response_id: 'r', delta: '本地回复' })
      expect(events.some(e => e.type === 'audio_out')).toBe(false)
      expect(live.snapshot().call).toMatchObject({ screenReply: '本地回复', speakerMuted: true, muted: false })
    } finally { await manager.shutdownAll() }
  })

  it('shows a desktop result on a continuous duplex call without starting another response', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createAutoHandshakeWebSocketHarness()
    const sessionId = 'duplex-desktop'
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started', requestId: 'desktop' })
    try {
      const started = await manager.startSession({ sessionId, screenReplies: true }, {
        configSnapshot: config(undefined, model, 'duplex', false), readSessionMetadata: () => ({}),
        connectWebSocket: ws.connectWebSocket, persistTurn: async () => true,
        sessionAgentBridge: { delegateTask, cancelTask: vi.fn() },
      })
      expect(started.ok).toBe(true)
      const callId = started.callId!
      const socket = ws.sockets[0]!
      const item_id = 'mic-1'
      manager.sendAudioChunk({ callId, pcmBase64: 'AQADAA==', sampleRate: 16000 })
      socket.serverSendJson({ type: 'input_audio_buffer.speech_started', item_id })
      socket.serverSendJson({ type: 'input_audio_buffer.speech_stopped', item_id })
      socket.serverSendJson({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript: '点击预览按钮' })
      await vi.waitFor(() => expect(delegateTask).toHaveBeenCalledOnce())
      const before = socket.sent.length
      const result = { callId, requestId: 'desktop', status: 'completed', kind: 'completed',
        summary: '已打开预览窗口。', triggerVoiceResponse: true } as const
      manager.pushSessionUpdate(sessionId, { ...result, callId: 'old' })
      manager.pushSessionUpdate(sessionId, { ...result, status: 'working', kind: 'progress' })
      expect(live.snapshot().call?.screenReply).toBe('')
      manager.pushSessionUpdate(sessionId, result)
      expect(live.snapshot().call?.screenReply).toBe(result.summary)
      manager.pushSessionUpdate(sessionId, { ...result, summary: '重复回执' })
      expect(live.snapshot().call?.screenReply).toBe(result.summary)
      expect(socket.sent).toHaveLength(before)
      expect(delegateTask).toHaveBeenCalledOnce()
    } finally { await manager.shutdownAll() }
  })

  it('negotiates PCM clocks, attaches JPEGs, revokes pending frames and rejects late cancelled audio', async () => {
    const manager = new LiveVoiceSessionManager()
    const events: LiveVoiceEventDto[] = []
    const ws = createMockWebSocketHarness((socket, payload) => {
      if (payload.type === 'session.update') queueMicrotask(() => socket.serverSendJson({ type: 'session.created', session: {
        audio: { input: { format: { type: 'audio/pcm', rate: 16000 } }, output: { format: { type: 'audio/pcm', rate: 22050 } } },
      } }))
    })
    const started = await manager.startSession({ sessionId: 'test' }, { configSnapshot: config(undefined, model, 'duplex', true),
      connectWebSocket: ws.connectWebSocket, onEvent: e => events.push(e), readSessionMetadata: () => ({}) })
    expect(started).toMatchObject({ ok: true, provider: channelId, model, inputSampleRate: 16000, outputSampleRate: 22050, videoAvailable: true })
    const callId = started.callId!
    const socket = ws.sockets[0]!
    expect(socket.url).toBe('ws://127.0.0.1:8000/v1/realtime?duplex=1')
    expect(socket.headers).toEqual({})
    expect(socket.sent[0].session).toMatchObject({ turn_detection: null, model })
    const pcmBase64 = Buffer.alloc(48000).toString('base64')
    const send = () => manager.sendAudioChunk({ callId, pcmBase64, sampleRate: 24000 })
    await manager.handleMedia({ type: 'frame', callId, data: '/9j/AA==' })
    send()
    expect(Buffer.from(String(socket.sent.at(-1)?.audio), 'base64')).toHaveLength(32000)
    expect(socket.sent.at(-1)?.video_frames).toEqual(['/9j/AA=='])
    await manager.handleMedia({ type: 'frame', callId, data: '/9j/AA==' })
    await manager.handleMedia({ type: 'audio-only', callId })
    send()
    expect(socket.sent.at(-1)?.video_frames).toBeUndefined()
    const receive = socket.serverSendJson
    receive({ type: 'response.created', response: { id: 'first' } })
    const audio = { type: 'response.output_audio.delta', response_id: 'first', item_id: 'audio', delta: 'AAABAA==' }
    receive(audio)
    receive({ type: 'input_audio_buffer.speech_started', item_id: 'u' })
    expect(events.some(e => e.type === 'interrupted')).toBe(true)
    expect(socket.sent.at(-1)?.type).toBe('response.cancel')
    receive(audio)
    receive({ type: 'error', error: { code: 'response_cancel_not_active' } })
    receive({ type: 'response.created', response: { id: 'second' } })
    receive({ ...audio, response_id: 'second', sample_rate_hz: 24000, format: 'pcm16' })
    expect(events.filter(e => e.type === 'audio_out')).toMatchObject([{ sampleRate: 22050 }, { sampleRate: 24000 }])
    expect(socket.closed).toBe(false)
    await manager.shutdownAll()
  })

  it('cuts audio on a new local onset before a server round trip, then ignores old and anonymous frames', async () => {
    const manager = new LiveVoiceSessionManager(new LivePerceptionCoordinator())
    const events: LiveVoiceEventDto[] = []
    const ws = createAutoHandshakeWebSocketHarness()
    const { callId } = await manager.startSession({ sessionId: 'test' }, { configSnapshot: config(), readSessionMetadata: () => ({}),
      onEvent: event => events.push(event), connectWebSocket: ws.connectWebSocket })
    const socket = ws.sockets[0]!
    const receive = socket.serverSendJson
    const emit = (samples: Buffer) => manager.sendAudioChunk({ callId: callId!, sampleRate: 16000, pcmBase64: samples.toString('base64') })
    const frame = { type: 'response.audio.delta', delta: 'AQADAA==' }
    receive({ type: 'response.created', response_id: 'old' })
    receive({ ...frame, response_id: 'old' })
    emit(Buffer.alloc(16000))
    emit(Buffer.alloc(1280, 9))
    expect(events.filter(e => e.type === 'interrupted')).toHaveLength(1)
    expect(socket.sent.filter(e => e.type === 'response.cancel')).toHaveLength(1)
    receive(frame)
    receive({ type: 'output_audio_buffer.cleared', response_id: 'old' })
    receive({ type: 'response.speak', response_id: 'new' })
    receive({ type: 'response.cancelled', response_id: 'old' })
    receive({ ...frame, response_id: 'old' })
    receive({ ...frame, response_id: 'new' })
    expect(events.filter(e => e.type === 'audio_out')).toHaveLength(2)
    expect(events.filter(e => e.type === 'interrupted')).toHaveLength(1)
    expect(socket.closed).toBe(false)
    await manager.shutdownAll()
  })

  it('respects the negotiated media subset and rejects non-PCM formats', async () => {
    for (const format of ['pcm16', 'g711_ulaw', { type: 'audio/pcm', rate: -1 }]) {
      const manager = new LiveVoiceSessionManager()
      const ws = createMockWebSocketHarness((socket, payload) => {
        if (payload.type === 'session.update') queueMicrotask(() => socket.serverSendJson({ type: 'session.created', session: {
          output_audio_format: format, capabilities: { supports_video_frames: false },
        } }))
      })
      const result = await manager.startSession({}, { configSnapshot: config(undefined, model, 'duplex', true), connectWebSocket: ws.connectWebSocket })
      if (format === 'pcm16') expect(result).toMatchObject({ ok: true, videoAvailable: false })
      else expect(result.ok).toBe(false)
      await manager.shutdownAll()
    }
  })

  it.runIf(process.platform === 'win32')('prepares a local video share and waits for the current final words before acting', async () => {
    const live = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(live)
    const ws = createAutoHandshakeWebSocketHarness()
    const desktopAction = vi.fn().mockResolvedValue({ ok: true, desktopHandoff: 'gesture' })
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started' })
    try {
      const { callId } = await manager.startSession({ sessionId: 'local-video' }, {
        configSnapshot: config(undefined, 'window-video', 'duplex', true), connectWebSocket: ws.connectWebSocket,
        readSessionMetadata: () => ({}), persistTurn: async () => true, sessionAgentBridge: { desktopAction, delegateTask, cancelTask: vi.fn() },
      })
      expect(callId).toBeTruthy()
      const { encodeFixture } = await import('../providers/assets/test-support/image-fixtures.mts')
      const bytes = await encodeFixture({ pixels: Buffer.alloc(100 * 50 * 3), raw: { width: 100, height: 50, channels: 3 } })
      live.authorizeSource(callId!, { sourceKind: 'window', windowId: 'hwnd:0x44' })
      live.tap({ callId, frame: { sourceKind: 'window', width: 100, height: 50, capturedAt: 1,
        mimeType: 'image/png', data: bytes.toString('base64') } })
      const send = ws.sockets[0]!.serverSendJson
      manager.sendAudioChunk({ callId: callId!, pcmBase64: 'AQADAA==', sampleRate: 16000 })
      send({ type: 'input_audio_buffer.speech_started', item_id: 'u' })
      send({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'u', delta: '点击删除按钮' })
      expect(desktopAction).not.toHaveBeenCalled()
      expect(localTranscriptAction('点击预览按钮', true, false)).toMatchObject({ name: 'delegate_to_session_agent' })
      const select = vi.spyOn(live.windowPreparation, 'select')
      send({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'u', transcript: '点击预览按钮' })
      expect(delegateTask).not.toHaveBeenCalled()
      expect(select).toHaveBeenCalledWith('点击预览按钮')
      await vi.waitFor(() => expect(desktopAction).toHaveBeenCalledOnce())
      expect(desktopAction.mock.calls[0]![0].intent).toMatchObject({ kind: 'buttons', buttons: { names: ['预览'] } })
      expect(delegateTask).not.toHaveBeenCalled()
    } finally { await manager.shutdownAll() }
  })

  it('routes only the latest final microphone item through host intent and delegation', async () => {
    const perception = new LivePerceptionCoordinator()
    const manager = new LiveVoiceSessionManager(perception)
    const ws = createAutoHandshakeWebSocketHarness()
    const desktopAction = vi.fn().mockResolvedValue({ ok: true, desktopHandoff: 'gesture' })
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started', requestId: 'work' })
    const cancelTask = vi.fn().mockResolvedValue({ ok: true, stopped: true })
    const app = config(undefined, 'audio-only', 'duplex', false)
    const events: LiveVoiceEventDto[] = []
    const started = await manager.startSession({ sessionId: 'test' }, { configSnapshot: app, onEvent: e => events.push(e),
      connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({}), persistTurn: async () => true,
      sessionAgentBridge: { delegateTask, cancelTask, desktopAction } })
    expect(started).toMatchObject({ ok: true, videoAvailable: false })
    expect(manager.canStreamPlayback(started.callId!)).toBe(true)
    expect(manager.canStreamPlayback('unknown')).toBe(false)
    expect(() => manager.videoOwner(started.callId!)).toThrow()
    await expect(manager.handleMedia({ callId: started.callId, type: 'frame', data: '/9j/AA==' })).rejects.toThrow('live_video_session_unavailable')
    await expect(manager.handleMedia({ callId: started.callId, type: 'truncate', playbackId: 2, playedMs: 20 })).resolves.toEqual({})
    await expect(manager.handleMedia({ callId: started.callId, type: 'truncate', playbackId: 2, playedMs: -1 })).rejects.toThrow('live_media_invalid')
    expect(ws.sockets[0].sent.some(e => e.type === 'conversation.item.truncate')).toBe(false)
    const receive = ws.sockets[0].serverSendJson
    const begin = (item_id: string) => {
      manager.sendAudioChunk({ callId: started.callId!, pcmBase64: 'AQADAA==', sampleRate: 16000 })
      receive({ type: 'input_audio_buffer.speech_started', item_id })
    }
    const final = (item_id: string, transcript: string) =>
      receive({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript })
    receive({ type: 'input_audio_buffer.speech_started', item_id: 'unsolicited' })
    final('unsolicited', '下一页')
    begin('stale')
    for (const muted of [true, false]) perception.levels({ callId: started.callId, muted,
      speakerMuted: false, micLevel: 0, outputLevel: 0, elapsedSeconds: 1 })
    final('stale', '下一页')
    begin('old')
    receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'old', delta: '下一页' })
    begin('current')
    final('old', '下一页')
    receive({ type: 'response.function_call_arguments.done', call_id: 'rogue', name: 'delegate_to_session_agent',
      arguments: '{"request":"下一页","window_id":"bad","keys":["bad"]}' })
    expect(desktopAction).not.toHaveBeenCalled()
    expect(delegateTask).not.toHaveBeenCalled()
    final('current', '下一页')
    final('current', '上一页')
    expect(desktopAction).toHaveBeenCalledTimes(1)
    expect(desktopAction.mock.calls[0][0].intent).toEqual({ kind: 'page', key: 'PageDown' })
    begin('correct')
    final('correct', '改成检查代码')
    begin('next')
    final('next', '排队运行测试')
    expect(delegateTask.mock.calls.map(call => call[0].delivery)).toEqual(['steer', 'queue'])
    manager.interruptSession(started.callId!)
    expect(cancelTask).not.toHaveBeenCalled()
    begin('cancel')
    final('cancel', '取消当前任务')
    expect(cancelTask).toHaveBeenCalledWith(expect.objectContaining({ scope: 'followup' }))
    await vi.waitFor(() => expect(events.filter(e => e.type === 'delegation_status').map(e => e.status)).toEqual(['working', 'working', 'cancelled']))
    manager.sendAudioChunk({ callId: started.callId!, pcmBase64: 'AQADAA==', sampleRate: 16000 })
    receive({ type: 'input_audio_buffer.committed', item_id: 'commit-only' })
    final('commit-only', '上一页')
    expect(desktopAction.mock.calls[1][0].intent).toEqual({ kind: 'page', key: 'PageUp' })
    await manager.shutdownAll()
    expect(manager.canStreamPlayback(started.callId!)).toBe(false)
  })

  it('does not reroute a pending native tool on renegotiation or let stale speech switch playback', async () => {
    const ws = createAutoHandshakeWebSocketHarness()
    const manager = new LiveVoiceSessionManager(new LivePerceptionCoordinator())
    const events: LiveVoiceEventDto[] = []
    let resolve!: () => void
    const delegateTask = vi.fn(() => new Promise<{ ok: true }>(accept => {
      resolve = () => accept({ ok: true })
    }))
    const app = config('http://localhost:8099/v1', model, 'realtime')
    const result = await manager.startSession({ sessionId: 'bound' }, {
      configSnapshot: app, readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket,
      onEvent: event => events.push(event), sessionAgentBridge: { delegateTask, cancelTask: vi.fn() },
      persistTurn: async () => true,
    })
    try {
      const receive = ws.sockets[0]!.serverSendJson
      const begin = (item_id: string) => {
        manager.sendAudioChunk({ callId: result.callId!, pcmBase64: 'AQADAA==', sampleRate: 24000 })
        receive({ type: 'input_audio_buffer.speech_started', item_id })
      }
      const final = (item_id: string, transcript: string) =>
        receive({ type: 'conversation.item.input_audio_transcription.completed', item_id, transcript })
      begin('one')
      const tool = { type: 'response.function_call_arguments.done', call_id: 'x', name: 'delegate_to_session_agent',
        arguments: JSON.stringify({ request: '帮我打开画图' }) }
      receive({ ...tool, type: 'response.function_call_arguments.delta' })
      receive({ ...tool, arguments: '{', call_id: 'partial' })
      receive({ ...tool, name: 'unregistered', call_id: 'undeclared' })
      expect(delegateTask).not.toHaveBeenCalled()
      receive(tool)
      expect(delegateTask).toHaveBeenCalledOnce()
      receive({ type: 'session.updated', session: { capabilities: { supports_tools: false } } })
      final('one', '帮我打开画图')
      resolve()
      expect(events.filter(e => e.type === 'local_tools_unavailable')).toHaveLength(1)
      begin('two')
      receive({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'two', delta: '切换到标注回复' })
      final('one', '切换到标注回复')
      expect(events.some(e => e.type === 'reply_mode')).toBe(false)
      final('two', '切换到标注回复。')
      final('two', '切换回语音回复')
      begin('three')
      final('three', '切换回语音回复')
      expect(events.filter(e => e.type === 'reply_mode')).toMatchObject([{ screenReplies: true }, { screenReplies: false }])
      expect(delegateTask).toHaveBeenCalledOnce()
    } finally { await manager.shutdownAll() }
  })

  it('keeps native Realtime tools and server VAD separate from duplex fallback', async () => {
    for (const protocol of ['server_vad', 'realtime'] as const) {
      const ws = createAutoHandshakeWebSocketHarness()
      const manager = new LiveVoiceSessionManager()
      const app = config('https://localhost:9999/v1', 'custom/voice?x=1', protocol)
      app.providers[channelId]!.apiKey = 'local-key'
      const result = await manager.startSession({ sessionId: 'test' }, { configSnapshot: app,
        readSessionMetadata: () => ({}), connectWebSocket: ws.connectWebSocket })
      expect(result).toMatchObject({ ok: true, inputSampleRate: protocol === 'realtime' ? 24000 : 16000 })
      const socket = ws.sockets[0]
      expect(socket.url).toBe('wss://localhost:9999/v1/realtime?model=custom%2Fvoice%3Fx%3D1')
      expect(socket.headers).toEqual({ Authorization: 'Bearer local-key' })
      expect(JSON.stringify(socket.sent[0])).toContain('server_vad')
      expect(JSON.stringify(socket.sent[0]).includes('"tools"')).toBe(protocol === 'realtime')
      if (protocol === 'realtime') {
        const tool = { type: 'response.function_call_arguments.done', name: 'remain_silent', arguments: '{}', call_id: 'silent' }
        socket.serverSendJson(tool)
        socket.serverSendJson(tool)
        await vi.waitFor(() => expect(socket.sent.filter(packet => packet.type === 'conversation.item.create'
          && JSON.stringify(packet.item).includes('function_call_output'))).toHaveLength(1))
        expect(socket.sent.some(e => e.type === 'response.create')).toBe(false)
        socket.serverSendJson({ type: 'response.created', response: { id: 'a' } })
        socket.serverSendJson({ type: 'response.audio.delta', response_id: 'a', item_id: 'speaker-item',
          delta: Buffer.alloc(3200).toString('base64'), sample_rate_hz: 16000 })
        manager.interruptSession(result.callId!)
        const cut = { callId: result.callId, type: 'truncate', playbackId: 1, playedMs: 80, item_id: 'forged' }
        await manager.handleMedia(cut)
        await manager.handleMedia(cut)
        expect(socket.sent.filter(e => e.type === 'conversation.item.truncate')).toEqual([
          { type: 'conversation.item.truncate', item_id: 'speaker-item', content_index: 0, audio_end_ms: 80 },
        ])
      }
      await manager.shutdownAll()
    }
  })

  it.each([true, false])('routes a keyless custom API with negotiated tool support %s', async supported => {
    const ws = createMockWebSocketHarness((socket, payload) => {
      if (payload.type === 'session.update') queueMicrotask(() => socket.serverSendJson({
        type: 'session.created', session: { capabilities: { supports_function_calling: supported } },
      }))
    })
    const manager = new LiveVoiceSessionManager(new LivePerceptionCoordinator())
    const id = 'api_test'
    const app: AppConfig = {
      activeMode: 'api', providers: { [id]: { baseUrl: 'http://localhost:9088/v1', defaultModel: model } },
      voiceSettings: { live: { execution: id, channelId: id, localRoutes: {
        [id]: { model, protocol: 'duplex', toolMode: 'native' },
      } } },
    }
    const desktopAction = vi.fn().mockResolvedValue({ ok: true, desktopHandoff: 'gesture' })
    const delegateTask = vi.fn()
    const result = await manager.startSession({ sessionId: 'test' }, { configSnapshot: app,
      readSessionMetadata: () => ({}), persistTurn: async () => true, connectWebSocket: ws.connectWebSocket,
      sessionAgentBridge: { desktopAction, delegateTask, cancelTask: vi.fn() } })
    expect(result).toMatchObject({ ok: true, provider: id })
    const socket = ws.sockets[0]!
    expect(socket.headers).toEqual({})
    expect(JSON.stringify(socket.sent[0])).toContain('delegate_to_session_agent')
    const receive = socket.serverSendJson
    manager.sendAudioChunk({ callId: result.callId!, pcmBase64: 'AQADAA==', sampleRate: 16000 })
    receive({ type: 'input_audio_buffer.speech_started', item_id: 'words' })
    receive({ type: 'conversation.item.input_audio_transcription.completed', item_id: 'words', transcript: '下一页' })
    expect(desktopAction).toHaveBeenCalledTimes(supported ? 0 : 1)
    receive({ type: 'response.created', response: { id: 'a' } })
    receive({ type: 'response.function_call_arguments.done', response_id: 'a', call_id: 'call',
      name: 'delegate_to_session_agent', arguments: '{"request":"click","x":3,"y":4,"keys":["bad"],"windowId":"bad"}' })
    await vi.waitFor(() => expect(desktopAction).toHaveBeenCalledTimes(1))
    expect(desktopAction.mock.calls[0][0].intent).toEqual({ kind: 'page', key: 'PageDown' })
    expect(delegateTask).not.toHaveBeenCalled()
    await manager.shutdownAll()
  })

  it('delegates direct desktop instructions and corrections once per final local microphone item', async () => {
    const manager = new LiveVoiceSessionManager()
    const ws = createAutoHandshakeWebSocketHarness()
    const delegateTask = vi.fn().mockResolvedValue({ ok: true, delivery: 'started', requestId: 'work' })
    const accepted = vi.fn()
    const result = await manager.startSession({ sessionId: 'desktop' }, {
      configSnapshot: config(undefined, model, 'duplex', true), connectWebSocket: ws.connectWebSocket,
      readSessionMetadata: () => ({}), persistTurn: async () => true,
      onEvent: event => { if (event.type === 'tool_call' && event.status === 'completed') accepted() },
      sessionAgentBridge: { delegateTask, cancelTask: vi.fn() },
    })
    expect(result.ok).toBe(true)
    const send = ws.sockets[0]!.serverSendJson
    const requests = [
      '帮我点击侧栏里的按钮。',
      '请在画布上画一棵树。',
      '改成夜景。',
      '等等，换成清晨的风景。',
      '别帮我点，请把画图工具栏里的橡皮擦和取色器分别圈出来。',
      '请核对浏览器当前页面的前三件商品，把名称、规格和单价按页面顺序写进指定的本地表格，每件一行。',
      '请按从小到大的顺序把屏幕上从一到二十的数字各点一次',
    ]
    try {
      for (const [index, transcript] of requests.entries()) {
        const item_id = 'mic-' + index
        manager.sendAudioChunk({ callId: result.callId!, pcmBase64: 'AQADAA==', sampleRate: 16000 })
        send({ type: 'input_audio_buffer.speech_started', item_id })
        send({ type: 'conversation.item.input_audio_transcription.delta', item_id, delta: transcript })
        send({ type: 'input_audio_buffer.speech_stopped', item_id })
        expect(delegateTask).toHaveBeenCalledTimes(index)
        const final = { type: 'conversation.item.input_audio_transcription.completed', item_id, transcript }
        send(final)
        send(final)
        await vi.waitFor(() => expect(accepted).toHaveBeenCalledTimes(index + 1))
        expect(delegateTask).toHaveBeenCalledTimes(index + 1)
        expect(delegateTask.mock.calls[index]![0]).toMatchObject({ request: transcript, modelTurn: index })
      }
      expect(delegateTask.mock.calls.map(([call]) => call.delivery)).toEqual(requests.map((_, index) =>
        index === 2 || index === 3 ? 'steer' : undefined))
    } finally {
      await manager.shutdownAll()
    }
  })

  it('forwards direct UI clicks as tasks without treating quoted, conditional or negative speech as commands', () => {
    for (const text of [
      '请按从小到大的顺序，把屏幕上从 1 到 20 的数字各点一次。', '依次点击页面上的选项',
      '帮我点击右边的按钮', '把工具栏里的图标分别点一下', '按顺序点击窗口里的标签页',
    ]) expect(localTranscriptAction(text, false, false), text).toEqual({ name: 'delegate_to_session_agent', args: { request: text } })
    for (const text of [
      '不要点击右边的按钮', '请别帮我点，点击页面上的图标', '把屏幕上的按钮都不要点一下',
      '怎么按顺序点击这些按钮', '把屏幕上的数字各点一次可以吗？', '点击这个按钮会怎样',
      '我已经把图标各点一次', '如果把屏幕上的数字各点一次', '他说要点击按钮', '“点击这个按钮”',
      '请把桌上的餐品各点一次', '点一下外卖', '点击率是页面上的指标', '按顺序把屏幕上的数字读出来',
    ]) expect(localTranscriptAction(text, true, false), text).toBeUndefined()
  })

  it('distinguishes direct editing requests from examples, questions, refusals and observations', () => {
    for (const text of [
      '请在画布上画一个红色的圆', '画 个 蓝 色 的 圆', '帮我把左边的按钮圈出来', '把价格填入表格',
      '请在画图的白色画布上画一个蓝色的圆。', 'Draw a blue circle in Paint.', '在画布上分别画一个圆和一个三角形',
    ]) expect(localTranscriptAction(text, true, false)?.name, text).toBe('delegate_to_session_agent')
    for (const text of [
      '我刚才画了个圆', '怎么在画图里画一个圆', '在画布上画个圆可以吗', '请在画布上别画圆',
      '请把第二个正方形改成蓝色吗？', '把按钮圈出来是什么意思', '别帮我点', '不要圈出按钮',
      '如果在画布上画一个圆', '请把商品价格告诉我', '把价格写进表格是个例子', '画一个圆很难',
      '在画布上画一个圆之前等我一下', '在画图里我刚画了一个圆', '在画图里画圆和画圈有什么区别',
      '“请画个圆”', 'Can you draw a circle?', 'Do not draw a circle.',
    ]) expect(localTranscriptAction(text, true, false), text).toBeUndefined()
  })

  it('avoids implicit commands and honors audio-only mode', () => {
    expect(localTranscriptAction('打开摄像头', true, false)).toEqual({ name: 'control_live_video', args: { action: 'share_camera' } })
    expect(localTranscriptAction('帮我写一个脚本', false, false)?.name).toBe('delegate_to_session_agent')
    for (const text of ['“下一页”', '请不要打开桌面', '打开摄像头', '等我说完', 'stop', '你能听到我吗', '你好']) {
      expect(localTranscriptAction(text, false, false)).toBeUndefined()
    }
  })

  it('does not infer a desktop command from the scene, browser name or an earlier canvas', () => {
    for (const text of [
      '每出现一个靶心，就点一下。一直点到三十个靶全部命中。',
      '每出现一个目标就点击，直到页面显示完成。',
      '在微软 Edge 当前打开的商城里，搜索英文 desk lamp。',
      '请在浏览器里搜索城市地图',
      '在树顶画一颗星。', '再加两个小圆。', '树下左右各画一个方框',
      '在空白处加几片云', '在中文下面加一行英文“Happy New Year!”',
      '出现一个吧，先。就点一下，一直点到三十个吧，全部命中', '每出现一个按钮就点一下',
      '如果每出现一个按钮就点一下，直到结束', '每出现一个靶心都不要点，直到结束', '每出现一个目标就点击，直到页面显示完成吗',
      '不要帮我点，每出现一个目标就点一下，直到提示完成',
      '在浏览器里不要搜索城市地图', '在当前网页里搜索文件之前等我一下', '在浏览器里没有搜索按钮',
    ]) expect(localTranscriptAction(text, true, false), text).toBeUndefined()
  })

  it('forwards explicit corrections verbatim and ignores conversational remarks and examples', () => {
    for (const text of ['改成明天', '等等，改为夜间模式。', '不对，换成另一种方案', 'Please change it to Friday',
      '请把会议时间改成周五', '第二段的标题改为介绍', '右边的导航改成侧栏。',
      '第二个正方形改成蓝色', '等等，右边的正方形也改成蓝色。', '等等，把右边的方框换成太阳']) {
      expect(localTranscriptAction(text, true, false), text).toEqual({
        name: 'delegate_to_session_agent', args: { request: text, delivery: 'steer' },
      })
    }
    for (const text of ['再加一个圆吗？', '“再加两个小圆。”', '“等一下，右边的圆也改成蓝色”', '我刚才在旁边画了一颗星',
      '先别画', '等等，右边的方块不要改成蓝色', '如果再加一朵云会怎样', '在文档里加一行文字', '在空白处不要加文字',
      '改成蓝色可以吗？', '改成英文是什么意思', '等等，换成别的方案很难', '把会议时间改成明天会怎样',
      '第二个选项已经改成默认了', '把标题改为题目之后再告诉我', '右边的导航不要换成侧栏']) {
      expect(localTranscriptAction(text, true, false), text).toBeUndefined()
    }
  })
})
