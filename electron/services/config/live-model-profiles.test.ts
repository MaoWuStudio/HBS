// SPDX-License-Identifier: MPL-2.0
import { expect, it } from 'vitest'
import { resolveLiveCallModes } from '@shared/contracts/sessionVoiceRoutes'
import { LiveVoiceSessionManager } from '../voice/live-voice-session-service'
import { createMockWebSocketHarness, installLiveVoiceCleanup } from '../voice/test-support/live-voice-harness'
import { liveRouteForModel, readLiveProfiles, videoLimits } from './live-model-profiles'
import { prepareModalitySettingsUpdate, toVoiceSettingsSnapshotDto, type PersistedModalitySettings } from './modality-settings'
import type { AppConfig } from './config-store'

installLiveVoiceCleanup()
const edit = (modelProfile: unknown, previous: PersistedModalitySettings = {}) =>
  prepareModalitySettingsUpdate({ voice: { live: { modelProfile } } }, previous, { ...previous })
const channelId = 'local-lab'
const model = 'sunset-1'

it('keeps the default deployment stable when editing a multi-model custom channel', () => {
  const first = { channelId: 'api_custom', providerId: 'custom', model, video: true }
  const both = edit({ ...first, model: 'second' }, edit(first))
  const changed = edit({ ...first, maxVideoFps: 2 }, both)
  expect(liveRouteForModel(changed.voiceSettings?.live, first.channelId)).toMatchObject({ model })
  expect(readLiveProfiles(changed.voiceSettings?.live).map(item => item.model)).toEqual([model, 'second'])
})

it('never resolves a deleted custom provider through a real channel sharing its alias', () => {
  const id = 'api_custom'
  const profile = edit({ channelId: id, providerId: 'custom', model, video: true })
  const other = { apiKey: 'other', baseUrl: 'https://other.example.com/v1' }
  const original = { apiKey: 'fixture', baseUrl: 'https://voice.example.com/v1' }
  const scenarios: AppConfig['providers'][] = [{ [id]: other }, { [id]: other, custom: original }]
  for (const providers of scenarios) {
    const snapshot = toVoiceSettingsSnapshotDto({ ...profile, providers })
    expect(snapshot.liveCallModels?.some(item => item.channelId === id)).toBe(false)
    expect(providers[id]).toBe(other)
  }
})

it('saves a profile per deployment, updates only the matching legacy route and restores discovery', () => {
  const original = { voiceSettings: { live: { execution: channelId, localRoutes: {
    [channelId]: { model, video: false, protocol: 'duplex' as const, personaPrompt: 'existing' },
  } } } }
  const managed = edit({ channelId, model, video: true, protocol: 'duplex', toolMode: 'native', maxVideoFps: 1.5 }, original)
  const next = edit({ channelId, model: 'second', protocol: 'server_vad', video: false }, managed)
  expect(next.voiceSettings?.live?.localRoutes?.[channelId]).toEqual({ model, video: true, protocol: 'duplex', toolMode: 'native', personaPrompt: 'existing' })
  expect(liveRouteForModel(next.voiceSettings?.live, channelId, 'second')).toMatchObject({ protocol: 'server_vad', video: false })
  const shortcut = prepareModalitySettingsUpdate({ voice: { live: { localRoutes: { [channelId]: { model, video: 'auto' } } } } }, next, { ...next })
  expect(liveRouteForModel(shortcut.voiceSettings?.live, channelId, model)).not.toHaveProperty('video')
  expect(readLiveProfiles(shortcut.voiceSettings?.live).find(p => p.model === model)?.maxVideoFps).toBe(1.5)
  const reset = edit({ channelId, model, remove: true }, shortcut)
  expect(readLiveProfiles(reset.voiceSettings?.live).map(p => p.model)).toEqual(['second'])
  expect(reset.voiceSettings?.live?.localRoutes?.[channelId]).toEqual({ model, personaPrompt: 'existing' })
})

it('validates manual settings and applies the most restrictive declared rate and geometry', () => {
  const voice = { channelId: 'qwen', model: 'qwen3.5-omni-flash-realtime' }
  for (const patch of [{ maxVideoFps: 2 }, { maxVideoFps: 0 }, { maxVideoLongEdge: NaN },
    { maxVideoLongEdge: 1.5 }, { toolMode: 'native' }, { protocol: 'moshi' }, { apiKey: 'untrusted' }]) {
    expect(() => edit({ ...voice, ...patch })).toThrow('invalid_live_model_profile')
  }
  const saved = edit({ ...voice, video: false, maxVideoLongEdge: 600 })
  const snapshot = toVoiceSettingsSnapshotDto({ ...saved, providers: { qwen: { apiKey: 'fixture' } } })
  expect(snapshot.liveCallModels?.find(x => x.model === voice.model)).toMatchObject({
    video: false, capabilities: { video: true, maxVideoFps: 1, maxVideoLongEdge: 1024 },
  })
  const caps = { maxVideoFps: 6, maxVideoLongEdge: 1080, source: 'handshake' as const }
  expect(videoLimits({ channelId, model, maxVideoFps: 5, maxVideoLongEdge: 1280 }, caps, 2))
    .toEqual({ maxVideoFps: 2, maxVideoLongEdge: 1080 })
})

it('resolves a custom provider slug without duplicating credentials or silently selecting another model', async () => {
  const providerId = 'my-omni'
  const id = 'api_' + providerId
  const setup = edit({ channelId: id, providerId, model, protocol: 'duplex', video: true, maxVideoFps: 3, maxVideoLongEdge: 750 })
  const providers = { [providerId]: { baseUrl: 'https://voice.example.com/v1', apiKey: 'fixture' } }
  const config: AppConfig = { activeMode: 'api', providers, ...setup }
  const voice = toVoiceSettingsSnapshotDto(config)
  const modes = resolveLiveCallModes(voice.liveCallModels, id, 'openai', voice.live, {})
  expect(modes?.video).toMatchObject({ channelId: id, model })
  expect(Object.keys(providers)).toEqual([providerId])
  expect(JSON.stringify(voice)).not.toContain('fixture')
  const manager = new LiveVoiceSessionManager()
  const ws = createMockWebSocketHarness((socket, packet) => {
    if (packet.type === 'session.update') socket.serverSendJson({ type: 'session.updated', session: {
      model, capabilities: { supports_video_frames: true, max_video_fps: 2, max_video_long_edge: 1024, chunk_period_ms: 500 },
    } })
  })
  try {
    const result = await manager.startSession({ sessionId: 'example', callChoice: { channelId: id, model, mode: 'video' } }, {
      configSnapshot: config, connectWebSocket: ws.connectWebSocket, readSessionMetadata: () => ({ liveVoiceRoute: { channelId: id, model } }),
    })
    expect(result).toMatchObject({ ok: true, model, videoLimits: { maxVideoFps: 2, maxVideoLongEdge: 750 } })
    expect(ws.sockets[0]?.url).toBe('wss://voice.example.com/v1/realtime?duplex=1')
  } finally { await manager.shutdownAll() }
  expect(toVoiceSettingsSnapshotDto({ ...edit({ channelId: id, providerId, model, remove: true }, setup), providers })
    .liveCallModels?.some(p => p.channelId === id)).toBe(false)
})
