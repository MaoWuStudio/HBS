// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import { classifyModalityModelCapabilities } from '@shared/contracts/modalityRouting'
import { sessionVoiceChannel, VOICE_CHANNEL_IDS } from '@shared/contracts/voiceRouting'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import { OFFICIAL_API_PROVIDER_PRESETS } from '@shared/providers/providerDefaults'
import { createMockWebSocketHarness, installLiveVoiceCleanup } from './test-support/live-voice-harness'
import type { AppConfig } from '../config/config-store'
import { toVoiceSettingsSnapshotDto } from '../config/modality-settings'
import { synthesizeSpeech, transcribeSpeech, wrapPcm16AsWav } from './runtime-voice-service'
import { createTtsAudioCache } from './tts-audio-cache'

vi.mock('../config/regex-rules-settings', () => ({ resolveHostEffectiveRegexPacks: () => [] }))

// Expectations are deliberately independent of endpoint inference and model presets.
type Provider = (typeof OFFICIAL_API_PROVIDER_PRESETS)[number]['id']
type Capability = 'stt' | 'stream' | 'tts' | 'live'
const capabilities: Record<Provider, readonly Capability[]> = {
  deepseek: ['stt', 'tts'],
  openai: ['stt', 'stream', 'tts', 'live'],
  anthropic: [],
  google: ['stt', 'stream', 'tts', 'live'],
  xai: ['live'],
  qwen: ['live'],
  moonshotai: [],
  zhipuai: [],
  minimax: ['tts'],
  volcengine: ['live'],
  tencent_hunyuan: [],
  xiaomi_mimo: ['stt', 'tts'],
  meta_muse: ['live'],
  'google-vertex': ['stt', 'stream', 'tts', 'live'],
}

const audio = wrapPcm16AsWav(Buffer.alloc(320), 16000).toString('base64')
const clip = { audioBase64: audio, mimeType: 'audio/wav' }

describe('Speech over compatible HTTP endpoints', () => {
  const channelId = 'api_speech'
  const baseUrl = 'http://127.0.0.1:9901/v1'
  const endpoint = fingerprintProviderEndpoint(baseUrl)
  const local = (model: string, speechProtocol = 'audio.cpp'): AppConfig => ({
    activeMode: 'api', providers: {
      [channelId]: {
        baseUrl, modelAllowlistMode: 'explicit', modelAllowlist: [model],
        capabilityOverridesByEndpoint: { [endpoint]: { [model]: { speechProtocol, futureField: true } } },
      },
    },
  })

  it.each(['qwen3-asr', 'second-asr'])('uses the same multipart contract for local %s without probing the server', async model => {
    const configSnapshot = local(model)
    const original = structuredClone(configSnapshot)
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ text: '  测试  ', timing: { audio_duration_ms: 125.5 } }))
    const result = await transcribeSpeech({ ...clip, channelId, model, language: 'zh-CN', prompt: ' HBS ' }, { configSnapshot, fetchImpl })
    expect(result).toMatchObject({ ok: true, model, channelId, text: '测试', durationMs: 126 })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(url).toBe(baseUrl + '/audio/transcriptions')
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    const form = init?.body as FormData
    expect(Object.fromEntries(form)).toEqual({ model, file: expect.any(Blob), language: 'zh', prompt: 'HBS' })
    expect(Buffer.from(await (form.get('file') as Blob).arrayBuffer()).toString('base64')).toBe(audio)
    expect(configSnapshot).toEqual(original)
  })

  it.each(['word', 'segment'])('uses /details for %s timing and resolves sample offsets at the reported rate', async timestamps => {
    const model = 'parakeet-asr'
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      text: 'Hi', sample_rate: 24000, words: [{ word: 'Hi', start_sample: 2400, end_sample: 3600 }],
      segments: [{ text: 'Hi', start_sample: 0, end_sample: 4800 }],
    }))
    expect(await transcribeSpeech({ ...clip, channelId, model, timestamps }, { configSnapshot: local(model), fetchImpl }))
      .toMatchObject({ ok: true, text: 'Hi', words: [{ word: 'Hi', startMs: 100, endMs: 150 }],
        segments: [{ text: 'Hi', startMs: 0, endMs: 200 }] })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]![0]).toBe(baseUrl + '/audio/transcriptions/details')
  })

  it.each([
    { sample_rate: 0, words: [{ word: 'Hi', start_sample: 0, end_sample: 24 }] },
    { sample_rate: 24000, words: [{ word: 'Hi', start_sample: 15, end_sample: 14 }] },
    { sample_rate: 24000, words: [{ word: 'Hi', start_sample: 0, end_sample: 24 }, { word: 'Hi' }] },
  ])('rejects a missing timebase or invalid timeline without resubmitting (%#)', async details => {
    const model = 'parakeet-asr'
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ text: 'Hi', ...details }))
    expect(await transcribeSpeech({ ...clip, channelId, model, timestamps: 'word' }, { configSnapshot: local(model), fetchImpl }))
      .toMatchObject({ ok: false, reasonCode: 'invalid_transcription_time' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('does not turn audio.cpp duration into a word timeline when the local ASR has no aligner', async () => {
    const model = 'qwen3-asr'
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ text: '测试', timing: { audio_duration_ms: 6650 } }))
    const result = await transcribeSpeech({ ...clip, channelId, model, timestamps: 'word' }, { configSnapshot: local(model), fetchImpl })
    expect(result).toMatchObject({ ok: false, reasonCode: 'missing_transcription_timeline' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]![0]).toBe(baseUrl + '/audio/transcriptions/details')
  })

  it('keeps local WAV references separate from a named voice and from unsupported speech extensions', async () => {
    const model = 'qwen3-tts'
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response(Buffer.from(audio, 'base64')))
    const deps = { configSnapshot: local(model), fetchImpl }
    const request = { channelId, model, text: '你好', voice: 'ryan', speed: 1.2 }
    expect(await synthesizeSpeech(request, deps)).toMatchObject({ ok: true, model, voice: 'ryan', mimeType: 'audio/wav', audioBase64: audio })
    expect(await synthesizeSpeech({ ...request, referenceAudioPath: 'untrusted.wav', referenceText: '示例' }, {
      ...deps, referenceAudioFile: 'host-snapshot.wav',
    })).toMatchObject({ ok: true, model })
    expect(await synthesizeSpeech({ ...request, voice: undefined }, {
      ...deps, speechHints: { language: 'zh', styleHint: '自然' },
    })).toMatchObject({ ok: true })
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, JSON.parse(String(init?.body))])).toEqual([
      [baseUrl + '/audio/speech', { input: '你好', model, voice: 'ryan', speed: 1.2 }],
      [baseUrl + '/audio/speech', { input: '你好', model, voice_ref: 'host-snapshot.wav', reference_text: '示例', speed: 1.2 }],
      [baseUrl + '/audio/speech', { input: '你好', model, language: 'zh', instructions: '自然', speed: 1.2 }],
    ])
  })

  it('selects extensions per actual endpoint and keeps the original JSON response contract on another endpoint', async () => {
    const model = 'qwen3-tts'
    const configSnapshot = local(model)
    const channel = configSnapshot.providers[channelId]!
    channel.apiKeys = [{ id: 'other', name: 'Other', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:9902/v1' }]
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ audioBase64: audio, mimeType: 'audio/wav',
      wordTimings: [{ word: 'Hi', startMs: 0, endMs: 55 }] }))
    const result = await synthesizeSpeech({ channelId, model, text: 'Hi', voice: 'default' }, {
      configSnapshot, fetchImpl, referenceAudioFile: 'snapshot.wav',
    })
    expect(result).toMatchObject({ ok: true, audioBase64: audio, wordTimings: [{ word: 'Hi', startMs: 0, endMs: 55 }] })
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toEqual({
      model, input: 'Hi', voice: 'default', referenceAudioPath: 'snapshot.wav',
    })
  })

  it('does not accept a JSON error as WAV or guess an unknown protocol', async () => {
    const model = 'qwen3-tts'
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ error: 'bad profile' }))
    const request = { channelId, model, text: 'Hi' }
    expect(await synthesizeSpeech(request, { configSnapshot: local(model), fetchImpl })).toMatchObject({ ok: false })
    expect(await synthesizeSpeech(request, { configSnapshot: local(model, 'unreadable'), fetchImpl }))
      .toMatchObject({ ok: false, reasonCode: 'voice_speech_protocol_invalid' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })
})

describe('Voice routes for built-in API providers', () => {
  installLiveVoiceCleanup()

  it('keeps the built-in voice channel list in sync with the provider matrix', () => {
    const ids = OFFICIAL_API_PROVIDER_PRESETS.map(({ id }) => id)
    expect(Object.keys(capabilities).sort()).toEqual(ids.sort())
    expect(ids.filter(id => capabilities[id].length).map(id => id === 'volcengine' ? 'doubao_voice' : id).sort())
      .toEqual([...VOICE_CHANNEL_IDS].sort())
  })

  it.each(OFFICIAL_API_PROVIDER_PRESETS)('reports the configured voice capabilities of $id', ({ id, defaultEndpoint }) => {
    const baseUrl = id === 'google-vertex' ? googleVertexBaseUrl('voice-test', 'eu') : defaultEndpoint
    const providers: AppConfig['providers'] = { [id]: { apiKey: 'fixture', baseUrl } }
    if (id === 'volcengine') {
      expect(toVoiceSettingsSnapshotDto({ providers }).automaticByChannel?.volcengine?.live).toBe(false)
      providers.doubao_voice = { apiKey: 'separate-speech-key' }
    }
    const status = toVoiceSettingsSnapshotDto({ providers, voiceSettings: { speechToText: { streaming: true } } })
    const expected = capabilities[id]
    const stt = expected.includes('stt')
    const tts = expected.includes('tts')
    const live = expected.includes('live')
    const streaming = expected.includes('stream')
    expect(status.automaticAvailability).toEqual({ stt, tts, live })
    expect(status.speechToText.effectiveStreaming).toBe(streaming)
    const channel = sessionVoiceChannel(id)
    if (!expected.length) {
      expect(channel).toBeUndefined()
      return
    }
    expect(channel).toBe(id === 'volcengine' ? 'doubao_voice' : id)
    expect(status.automaticByChannel?.[id]).toEqual({ stt, live })
    expect(status.channels[channel!]).toMatchObject({
      supportsSpeechToText: stt, supportsStreamingStt: streaming, supportsTextToSpeech: tts, supportsLiveVoice: live,
    })
  })

  it.each(OFFICIAL_API_PROVIDER_PRESETS.filter(({ id }) => !capabilities[id].includes('stt')))(
    'never sends unsupported speech to another provider when $id owns the chat', async ({ id }) => {
      const configSnapshot: AppConfig = { activeMode: 'api', providers: {
        [id]: { apiKey: 'fixture' }, openai: { apiKey: 'other-account' },
      } }
      const fetchImpl = vi.fn<typeof fetch>()
      const connectWebSocket = vi.fn(() => { throw new Error('unexpected connection') })
      const deps = { configSnapshot, fetchImpl, connectWebSocket, readSessionMetadata: () => ({ preferredApiProvider: id }) }
      expect(await transcribeSpeech({ sessionId: 'chat', ...clip }, deps)).toMatchObject({ ok: false })
      if (!capabilities[id].includes('tts')) {
        expect(await synthesizeSpeech({ sessionId: 'chat', text: '测试' }, deps)).toMatchObject({ ok: false })
      }
      expect(fetchImpl).not.toHaveBeenCalled()
      expect(connectWebSocket).not.toHaveBeenCalled()
    },
  )
})

describe('Explicit speech model protocol selection', () => {
  installLiveVoiceCleanup()

  it.each([
    ['openai', 'gpt-9-transcribe', '/v1/audio/transcriptions'],
    ['google', 'gemini-9-transcribe', '/v1beta/interactions'],
  ] as const)('preserves a new %s transcription model through discovery and submission', async (provider, model, path) => {
    const configSnapshot: AppConfig = { activeMode: 'api', providers: { [provider]: { apiKey: 'fixture' } } }
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({ text: '收到', output_text: '收到' }))
    expect(classifyModalityModelCapabilities({ providerHint: provider, id: model })).toContain('stt')
    const result = await transcribeSpeech({ provider, model, ...clip }, { configSnapshot, fetchImpl })
    expect(result).toMatchObject({ ok: true, model, provider, text: '收到' })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(new URL(String(url)).pathname).toBe(path)
    const body = init?.body
    if (provider === 'openai') expect(body instanceof FormData && body.get('model')).toBe(model)
    else expect(JSON.parse(String(body))).toMatchObject({ model })
  })

  it('preserves an explicitly enabled Gemini speech model on Interactions', async () => {
    const model = 'gemini-9-flash-tts'
    const configSnapshot: AppConfig = { activeMode: 'api', providers: {
      google: { apiKey: 'fixture', modelAllowlistMode: 'explicit', modelAllowlist: [model] },
    } }
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      steps: [{ type: 'model_output', content: [{ type: 'audio', mime_type: 'audio/wav', data: audio }] }],
    }))
    expect(classifyModalityModelCapabilities({ providerHint: 'google', id: model })).toContain('tts')
    const result = await synthesizeSpeech({ provider: 'google', model, text: '测试' }, { configSnapshot, fetchImpl })
    expect(result).toMatchObject({ ok: true, model, audioBase64: audio })
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/interactions')
    expect(JSON.parse(String(init?.body))).toMatchObject({ model, response_format: { type: 'audio' } })
  })

  it.each([
    ['minimax', 'speech-9.0-hd', 'tts'],
    ['xiaomi_mimo', 'mimo-v9-tts', 'tts'],
    ['xiaomi_mimo', 'mimo-v9-asr', 'stt'],
  ] as const)('does not infer a %s protocol solely from an enabled model ID %s', async (provider, model, purpose) => {
    const configSnapshot: AppConfig = { activeMode: 'api', providers: {
      [provider]: { apiKey: 'fixture', modelAllowlistMode: 'explicit', modelAllowlist: [model] },
      openai: { apiKey: 'other-account' },
    } }
    const fetchImpl = vi.fn<typeof fetch>()
    const connectWebSocket = vi.fn(() => { throw new Error('unexpected connection') })
    const deps = { configSnapshot, fetchImpl, connectWebSocket }
    expect(classifyModalityModelCapabilities({ providerHint: provider, id: model })).not.toContain(purpose)
    const result = purpose === 'stt'
      ? await transcribeSpeech({ provider, model, ...clip }, deps)
      : await synthesizeSpeech({ provider, model, text: '测试' }, deps)
    expect(result.ok).toBe(false)
    expect(fetchImpl).not.toHaveBeenCalled()
    expect(connectWebSocket).not.toHaveBeenCalled()
  })

  it.each(['tts-1', 'tts-1-hd', 'gpt-4o-mini-tts', 'gpt-4o-mini-tts-2025-03-20', 'gpt-4o-mini-tts-2025-12-15', 'gpt-99-mini-tts'])(
    'routes explicit OpenAI %s to speech HTTP without leaking local reference data', async model => {
      const configSnapshot: AppConfig = { activeMode: 'api', providers: { openai: { apiKey: 'fixture' } } }
      const fetchImpl = vi.fn<typeof fetch>(async () => new Response('ID3sample', { headers: { 'Content-Type': 'audio/mpeg' } }))
      const connectWebSocket = vi.fn(() => { throw new Error('unexpected websocket') })
      const ttsCache = createTtsAudioCache({ resolveCacheDir: () => null })
      const deps = { configSnapshot, fetchImpl, connectWebSocket, ttsCache, speechHints: { styleHint: '平静' } }
      const request = { provider: 'openai', model, text: '测试', voice: 'hbs-voice/openai/alloy', speed: 1.25,
        referenceAudioPath: 'private.wav', voiceProfileId: 'private', referenceText: 'private' }
      expect(classifyModalityModelCapabilities({ providerHint: 'openai', id: model })).toContain('tts')
      const result = await synthesizeSpeech(request, deps)
      expect(connectWebSocket).not.toHaveBeenCalled()
      expect(result).toMatchObject({ ok: true, model, voice: 'alloy', mimeType: 'audio/mpeg' })
      const [url, init] = fetchImpl.mock.calls[0]!
      expect(url).toBe('https://api.openai.com/v1/audio/speech')
      expect(init?.method).toBe('POST')
      expect(init?.redirect).toBe('error')
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture')
      expect(JSON.parse(String(init?.body))).toEqual({
        model, input: '测试', voice: 'alloy', speed: 1.25, ...(model.startsWith('gpt-') && { instructions: '平静' }),
      })
      expect(await synthesizeSpeech(request, deps)).toMatchObject({ ok: true, cached: true })
      expect(await synthesizeSpeech({ ...request, speed: 1.5 }, deps)).toMatchObject({ ok: true })
      expect(fetchImpl).toHaveBeenCalledTimes(2)
    },
  )

  it.each(['tts-1', 'gpt-4o-mini-tts'])('keeps an OpenAI catalog prefix for policy and cache but submits %s', async id => {
    const model = 'openai/' + id
    const configSnapshot: AppConfig = { activeMode: 'api', providers: {
      openai: { apiKey: 'fixture', modelAllowlistMode: 'explicit', modelAllowlist: [model] },
      google: { apiKey: 'other-account' },
    } }
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('ID3sample'))
    const connectWebSocket = vi.fn(() => { throw new Error('unexpected websocket') })
    const deps = { configSnapshot, fetchImpl, connectWebSocket, ttsCache: createTtsAudioCache({ resolveCacheDir: () => null }) }
    const speak = () => synthesizeSpeech({ model, text: '测试' }, deps)
    expect(await speak()).toMatchObject({ ok: true, model, provider: 'openai' })
    expect(await speak()).toMatchObject({ ok: true, model, cached: true })
    expect(connectWebSocket).not.toHaveBeenCalled()
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(url).toBe('https://api.openai.com/v1/audio/speech')
    expect(JSON.parse(String(init?.body))).toMatchObject({ model: id, ...(id === 'tts-1' && { voice: 'alloy' }) })
    expect((await synthesizeSpeech({ model: id, text: '测试' }, deps)).ok).toBe(false)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
  })

  it('preserves a local speech model ID verbatim even if it looks like an OpenAI catalog ID', async () => {
    const model = 'openai/tts-1'
    const channelId = 'api_speech'
    const configSnapshot: AppConfig = { activeMode: 'api', providers: {
      [channelId]: { baseUrl: 'http://127.0.0.1:9901/v1', modelAllowlistMode: 'explicit', modelAllowlist: [model] },
      openai: { apiKey: 'other-account' },
    } }
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('ID3sample'))
    const result = await synthesizeSpeech({ channelId, model, text: '测试' }, { configSnapshot, fetchImpl })
    expect(result).toMatchObject({ ok: true, channelId, model })
    const [url, init] = fetchImpl.mock.calls[0]!
    expect(url).toBe('http://127.0.0.1:9901/v1/audio/speech')
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    expect(JSON.parse(String(init?.body))).toMatchObject({ model })
  })

  it('uses the pinned OpenAI endpoint for speech protocol selection and cache isolation', async () => {
    const apiKeys = [
      { id: 'local', name: 'Local', apiKey: 'local-key', baseUrl: 'http://127.0.0.1:9901/v1' },
      { id: 'official', name: 'Official', apiKey: 'official-key', baseUrl: 'https://eu.api.openai.com/v1' },
    ]
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('ID3sample'))
    const connectWebSocket = vi.fn(() => { throw new Error('unexpected websocket') })
    const ttsCache = createTtsAudioCache({ resolveCacheDir: () => null })
    const speak = (activeApiKeyId: string) => synthesizeSpeech({ provider: 'openai', model: 'openai/tts-1', text: '测试' }, {
      configSnapshot: { activeMode: 'api', providers: { openai: { activeApiKeyId, apiKeys } } },
      fetchImpl, connectWebSocket, ttsCache,
    })
    expect(await speak('official')).toMatchObject({ ok: true, model: 'openai/tts-1' })
    expect(await speak('official')).toMatchObject({ ok: true, cached: true })
    apiKeys.reverse()
    expect(await speak('local')).toMatchObject({ ok: true, model: 'openai/tts-1' })
    expect(fetchImpl.mock.calls.map(([url, init]) => [url, new Headers(init?.headers).get('authorization'),
      JSON.parse(String(init?.body)).model])).toEqual([
      ['https://eu.api.openai.com/v1/audio/speech', 'Bearer official-key', 'tts-1'],
      ['http://127.0.0.1:9901/v1/audio/speech', 'Bearer local-key', 'openai/tts-1'],
    ])
  })

  it('uses the actual speech protocol after a configured failover between local and official keys', async () => {
    const apiKeys = [
      { id: 'local', name: 'Local', apiKey: 'local-key', baseUrl: 'http://127.0.0.1:9901/v1' },
      { id: 'official', name: 'Official', apiKey: 'official-key', baseUrl: 'https://eu.api.openai.com/v1' },
    ]
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('', { status: 429 }))
      .mockResolvedValueOnce(new Response('ID3sample'))
    const connectWebSocket = vi.fn(() => { throw new Error('unexpected websocket') })
    const result = await synthesizeSpeech({ provider: 'openai', model: 'openai/tts-1', text: '测试', referenceText: 'private' }, {
      configSnapshot: { activeMode: 'api', providers: { openai: { keyRotationMode: 'failover', apiKeys } } },
      fetchImpl, connectWebSocket,
    })
    expect(result).toMatchObject({ ok: true, model: 'openai/tts-1' })
    expect(connectWebSocket).not.toHaveBeenCalled()
    expect(fetchImpl.mock.calls).toHaveLength(2)
    const official = fetchImpl.mock.calls.find(([url]) => String(url).startsWith('https://eu.api.openai.com/'))!
    expect(new Headers(official[1]?.headers).get('authorization')).toBe('Bearer official-key')
    expect(JSON.parse(String(official[1]?.body))).toEqual({ model: 'tts-1', input: '测试', voice: 'alloy' })
  })

  it('normalizes untrusted speeds before HTTP submission and cache lookup', async () => {
    const configSnapshot: AppConfig = { activeMode: 'api', providers: { openai: { apiKey: 'fixture' } } }
    const fetchImpl = vi.fn<typeof fetch>(async () => new Response('ID3sample'))
    const ttsCache = createTtsAudioCache({ resolveCacheDir: () => null })
    const request = { provider: 'openai', model: 'gpt-4o-mini-tts', text: '测试' }
    const speak = (speed: unknown, hint: number) => synthesizeSpeech({ ...request, speed },
      { configSnapshot, fetchImpl, ttsCache, speechHints: { speed: hint } })
    expect(await speak({ referenceText: 'private' }, 1.2)).toMatchObject({ ok: true })
    expect(JSON.parse(String(fetchImpl.mock.calls[0]![1]?.body))).toMatchObject({ speed: 1.2 })
    expect(await speak(1.2, 1.4)).toMatchObject({ ok: true, cached: true })
    expect(await speak(Infinity, NaN)).toMatchObject({ ok: true })
    expect(JSON.parse(String(fetchImpl.mock.calls[1]![1]?.body))).not.toHaveProperty('speed')
    expect(await speak(undefined, Infinity)).toMatchObject({ ok: true, cached: true })
    expect(fetchImpl).toHaveBeenCalledTimes(2)
  })

  it('never caches rejected or invalid audio and keeps a fixed HTTP route on its original endpoint', async () => {
    const configSnapshot: AppConfig = { activeMode: 'api', providers: {
      openai: { apiKey: 'fixture', baseUrl: 'https://eu.api.openai.com/v1' },
    }, voiceSettings: { textToSpeech: { execution: 'openai', openaiModel: 'tts-1', cacheMode: 'memory' } } }
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ error: { message: 'unavailable' } }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ error: { message: 'invalid' } }))
      .mockResolvedValueOnce(new Response('ID3sample'))
    const connectWebSocket = vi.fn(() => { throw new Error('unexpected connection') })
    const deps = { configSnapshot, fetchImpl, connectWebSocket, ttsCache: createTtsAudioCache() }
    expect(toVoiceSettingsSnapshotDto(configSnapshot).textToSpeech.openaiVoice).toBe('alloy')
    const speak = () => synthesizeSpeech({ text: '测试' }, deps)
    expect(await speak()).toMatchObject({ ok: false, reasonCode: 'voice_tts_upstream_http_error' })
    expect(await speak()).toMatchObject({ ok: false })
    expect(await speak()).toMatchObject({ ok: true, model: 'tts-1', voice: 'alloy' })
    expect(fetchImpl).toHaveBeenCalledTimes(3)
    expect(fetchImpl.mock.calls.every(([url]) => url === 'https://eu.api.openai.com/v1/audio/speech')).toBe(true)
    expect(connectWebSocket).not.toHaveBeenCalled()
  })

  it.each(['gpt-realtime-9.0', 'openai/gpt-realtime-9.0'])('keeps Realtime speech model %s on the official WebSocket', async model => {
    const configSnapshot: AppConfig = { activeMode: 'api', providers: { openai: { apiKey: 'fixture' } } }
    const fetchImpl = vi.fn<typeof fetch>()
    const ws = createMockWebSocketHarness((socket, message) => {
      if (message.type !== 'response.create') return
      socket.serverSendJson({ type: 'response.output_audio.delta', delta: 'AQADAA==' })
      socket.serverSendJson({ type: 'response.done', response: { status: 'completed' } })
    })
    const result = await synthesizeSpeech({ provider: 'openai', model, text: '测试' },
      { configSnapshot, fetchImpl, connectWebSocket: ws.connectWebSocket })
    expect(result).toMatchObject({ ok: true, model, mimeType: 'audio/wav' })
    expect(ws.sockets[0]).toMatchObject({ url: 'wss://api.openai.com/v1/realtime?model=gpt-realtime-9.0', closed: true })
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
