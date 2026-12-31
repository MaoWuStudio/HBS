// SPDX-License-Identifier: MPL-2.0
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  classifyModalityModelCapabilities,
  supportsLiveVideoInput,
  inferModalityModelFamily,
  isNonChatGeminiCatalogModelId,
  stripModalityCatalogVendorPrefix,
} from '@shared/contracts/modalityRouting'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import type { AppConfig } from '../../config/config-store'
import { discoverModalityCatalog } from './modality-model-discovery'
import { localLiveTarget } from '../../config/local-live-channel'
import { buildProviderModelSources } from './provider-model-catalog-sources'
import { ModelFetcher } from './model-fetcher'
import { describeSource } from './directory-projection'
import { ProviderModelCatalogService, installProviderModelCatalogService } from './provider-model-catalog'

it('discovers current and future GPT Live video models without assigning video to audio-only Realtime', () => {
  for (const id of ['gpt-live-1.2','openai/gpt-live-4.3-mini','gpt-live-next']) {
    expect(classifyModalityModelCapabilities({ id, providerHint: 'openai' })).toEqual(['live'])
    expect(supportsLiveVideoInput('openai', id)).toBe(true)
    expect(supportsLiveVideoInput('google', id)).toBe(false)
  }
  for (const id of ['gpt-realtime-2.1','gpt-realtime-2.1-mini','gpt-live-transcribe']) expect(supportsLiveVideoInput('openai', id)).toBe(false)
  for (const id of ['gemini-4-live','gemini-live-1']) expect(supportsLiveVideoInput('google', id)).toBe(true)
})

function createOfflineModelFetcher() {
  return new ModelFetcher({ maintainedCatalog: null })
}

function catalogResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function catalogRequestUrl(input: Parameters<typeof fetch>[0]) {
  return new URL(input instanceof Request ? input.url : String(input))
}

describe('modality model classification and discovery', () => {
  let uninstall: (() => void) | undefined

  afterEach(() => {
    uninstall?.()
    uninstall = undefined
    vi.unstubAllGlobals()
  })

  it('reads managed engine metadata without probing a synthetic loopback URL', async () => {
    const send = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', send)
    const channel = 'local-studio'
    const [source] = buildProviderModelSources(channel, {
      baseUrl: 'http://127.0.0.1/hbs-managed/test',
      localRuntime: { engine: 'generation', generationProtocol: 'audio', managedPackage: 'audioldm-s-full-v2',
        startup: 'on-demand', generationModels: { 'audioldm-s-full-v2': { kind: 'audio', enabled: true } } },
    })
    const rows = await createOfflineModelFetcher().fetchProviderCatalog(channel, source.config)
    expect(rows).toMatchObject([{ id: 'audioldm-s-full-v2', capabilities: ['audio'] }])
    expect(send).not.toHaveBeenCalled()
  })

  function install(mock: typeof fetch) {
    vi.stubGlobal('fetch', mock)
    const fetcher = new ModelFetcher()
    uninstall = installProviderModelCatalogService(new ProviderModelCatalogService({
      fetchModels: (provider, config) => fetcher.fetchProviderCatalog(provider, config),
    }))
  }

  it('projects live input declarations from /models for arbitrary loopback IDs and honors explicit overrides', async () => {
    const model = 'my-custom-voice-v1'
    const inputs = ['audio', 'image']
    const calls: string[] = []
    install(async request => {
      calls.push(catalogRequestUrl(request).href)
      return catalogResponse({ data: [{ id: model, input_modalities: inputs, output_modalities: ['audio'],
        supported_endpoints: ['/v1/realtime'] }] })
    })
    const live = 'local-voice'
    const config: AppConfig = { activeMode: 'api', providers: {
      [live]: { baseUrl: 'http://localhost:9099/v1/realtime', localRuntime: {
        engine: 'generation', startup: 'connect', generationProtocol: 'live',
        generationModels: { [model]: { kind: 'live', enabled: true, inputModalities: ['audio'] } },
      } },
      api_voice: { baseUrl: 'http://127.0.0.1:9100/v1', defaultModel: model, modelAllowlist: [model] },
    } }
    const catalog = await discoverModalityCatalog({ force: true, configSnapshot: config })
    expect(calls.sort()).toEqual(['http://127.0.0.1:9100/v1/models', 'http://localhost:9099/v1/models'])
    for (const id of [live, 'api_voice']) {
      const row = catalog.channels.find(channel => channel.channelId === id)?.models.find(item => item.id === model)
      expect(row).toMatchObject({ inputModalities: inputs, capabilities: ['live'] })
      const channel = config.providers[id]!
      expect(localLiveTarget(id, channel, { model })?.video).toBe(true)
      expect(localLiveTarget(id, channel, { model, video: false })?.video).toBe(false)
    }
  })

  it('keeps media-only Responses models out of chat while retaining actual mixed text output', async () => {
    const endpoints = ['/v1/responses', '/v1/images/generations']
    const data = [
      { id: 'picture-only', supported_endpoints: endpoints, output_modalities: ['image'] },
      { id: 'picture-claimed-chat', capabilities: { chat: true }, output_modalities: ['image'] },
      { id: 'gpt-image-2.6-flare', supported_endpoints: endpoints },
      { id: 'mixed', supported_endpoints: endpoints, output_modalities: ['image', 'text'] },
      { id: 'text-only', supported_endpoints: ['/v1/responses'], output_modalities: ['text'] },
    ]
    vi.stubGlobal('fetch', async () => catalogResponse({ data }))
    const config = { apiKey: 'fixture', includeModalities: true }
    const saved = await createOfflineModelFetcher().fetchProviderCatalog('openai', config)
    const rows = describeSource('openai', { config }, saved, 1, false)
    const caps = (id: string) => rows.find(row => row.id === id)?.capabilities
    for (const id of ['picture-only', 'picture-claimed-chat', 'gpt-image-2.6-flare']) {
      expect(caps(id)).toContain('image')
      expect(caps(id)).not.toContain('chat')
    }
    expect(caps('mixed')).toEqual(expect.arrayContaining(['chat', 'image']))
    expect(caps('text-only')).toContain('chat')
  })

  it('projects operation evidence for unfamiliar IDs, preserving mixed use and protocol boundaries', async () => {
    const data = [
      { id: 'gpt-sonata', product_line: 'gpt-realtime', model_version: '3.2', capabilities: { live: { supported: true } } },
      { id: 'gpt-mixed', capabilities: ['chat', 'live', 'tts'], output_modalities: ['text', 'audio'] },
      { id: 'sound', input_modalities: ['audio'], output_modalities: ['audio'] },
      { id: 'call', input_modalities: ['audio'], output_modalities: ['audio'], supported_endpoints: ['/v1/realtime'] },
      { id: 'stream', input_modalities: ['audio'], output_modalities: ['text'], supported_endpoints: ['/v1/realtime', '/v1/audio/transcriptions'] },
      { id: 'duplex', supported_generation_methods: ['bidiGenerateContent'] },
      { id: 'reader', supported_endpoints: ['/v1/audio/transcriptions'], output_modalities: ['text'] },
      { id: 'painter', supportedEndpoints: ['/v1/images/generations', '/v1/images/edits'] },
      { id: 'gpt-realtime-2.1', capabilities: { live: false, tts: false } },
      { id: 'gpt-realtime-translate', capabilities: { live: true } },
      { id: 'gpt-ada', capabilities: { live: 'true' } },
    ]
    vi.stubGlobal('fetch', async () => catalogResponse({ data }))
    const config = { apiKey: 'fixture', includeModalities: true }
    const saved = await createOfflineModelFetcher().fetchProviderCatalog('openai', config)
    const rows = describeSource('openai', { config }, saved, 1, false)
    const row = (id: string) => rows.find(model => model.id === id)!
    expect(row('gpt-sonata')).toMatchObject({ productLine: 'gpt-realtime', modelVersion: '3.2', capabilities: ['live'] })
    expect(row('gpt-sonata').origins?.[0]?.evidence).toBe('metadata')
    expect(row('gpt-mixed').capabilities).toEqual(expect.arrayContaining(['chat', 'tts', 'live']))
    expect(row('sound').capabilities).toEqual([])
    expect(row('call').capabilities).toEqual(['live'])
    expect(row('stream').capabilities).toEqual(['stt'])
    expect(row('duplex').capabilities).toEqual(['live'])
    expect(row('reader').capabilities).toEqual(['stt'])
    expect(row('painter').capabilities).toEqual(['image', 'image-edit'])
    expect(row('gpt-realtime-2.1').capabilities).toEqual([])
    expect(row('gpt-realtime-translate').capabilities).toEqual([])
    expect(row('gpt-ada').capabilities).toContain('chat')
    expect(row('gpt-ada').capabilities).not.toContain('live')
    expect(row('gpt-ada').origins?.[0]?.evidence).toBe('inferred')
    const unknown = { id: 'anonymous', displayName: 'anonymous', provider: 'openai', supportsThinking: false }
    expect(describeSource('openai', { config }, [{ ...unknown, catalogHints: { type: 'text_to_speech' } }], 1, false)[0]?.capabilities)
      .toEqual(['tts'])
    expect(describeSource('openai', { config: { ...config, oauthConfigured: true } }, saved, 1, false)
      .find(model => model.id === 'gpt-sonata')?.capabilities).not.toContain('live')
  })

  it('classifies official and vendor-prefixed models across image, stt, tts, live, and video', () => {
    expect(stripModalityCatalogVendorPrefix('models/google/gemini-3.8-flash-tts')).toBe('gemini-3.8-flash-tts')
    expect(inferModalityModelFamily('openai/gpt-image-2.6-sunburst')).toBe('openai')
    expect(inferModalityModelFamily('openai/sora-2')).toBe('openai')
    expect(inferModalityModelFamily('publishers/google/models/gemini-3.8-live')).toBe('google')
    expect(inferModalityModelFamily('veo-3.1-generate-001')).toBe('google')
    expect(inferModalityModelFamily('deepseek/deepseek-asr')).toBe('deepseek')

    expect(classifyModalityModelCapabilities({ id: 'openai/gpt-image-3.0-ultra' })).toEqual(['image'])
    expect(classifyModalityModelCapabilities({ id: 'gemini-nano-banana-3' })).toEqual(['image'])
    expect(classifyModalityModelCapabilities({ id: 'gemini-4.0-flash-image-preview' })).toEqual(['image'])
    expect(classifyModalityModelCapabilities({ id: 'gemini-2.5-flash-image' })).toEqual(['image'])
    expect(classifyModalityModelCapabilities({ id: 'gemini-3.1-flash-image' })).toEqual(['image'])
    expect(classifyModalityModelCapabilities({ id: 'imagen-4.0-generate-001' })).toEqual([])
    expect(classifyModalityModelCapabilities({ id: 'gemini-3.1-flash-image-preview' })).toEqual([])
    expect(classifyModalityModelCapabilities({ id: 'gemini-3-pro-image-preview' })).toEqual([])
    expect(classifyModalityModelCapabilities({ id: 'gemini-2.5-flash-image-preview' })).toEqual([])
    expect(classifyModalityModelCapabilities({ id: 'gemini-2.0-flash-preview-image-generation' })).toEqual([])
    expect(classifyModalityModelCapabilities({ id: 'gpt-image-1' })).toEqual([])
    expect(classifyModalityModelCapabilities({ id: 'imagen-4.0-generate-001', isRelay: true })).toEqual(['image'])
    expect(classifyModalityModelCapabilities({ id: 'gpt-image-1', isRelay: true })).toEqual(['image'])

    expect(classifyModalityModelCapabilities({ id: 'gemini-3.5-transcribe-live' })).toEqual(['stt'])
    expect(classifyModalityModelCapabilities({ id: 'gemini-transcribe-1' })).toEqual(['stt'])
    expect(classifyModalityModelCapabilities({ id: 'gemini-transcribe-live-1' })).toEqual(['stt'])
    expect(classifyModalityModelCapabilities({ id: 'whisper-1' })).toEqual(['stt'])
    expect(isNonChatGeminiCatalogModelId('gemini-transcribe-1')).toBe(true)
    expect(isNonChatGeminiCatalogModelId('gemini-transcribe-live-1')).toBe(true)
    expect(classifyModalityModelCapabilities({ id: 'openai/gpt-4o-transcribe' })).toEqual(['stt'])
    expect(classifyModalityModelCapabilities({ id: 'deepseek-asr-v2' })).toEqual(['stt'])

    expect(classifyModalityModelCapabilities({ id: 'gemini-4.0-flash-tts' })).toEqual(['tts'])
    expect(classifyModalityModelCapabilities({ id: 'gemini-3.1-flash-tts-preview' })).toEqual(['tts'])
    expect(classifyModalityModelCapabilities({ id: 'deepseek-tts' })).toEqual(['tts'])
    expect(classifyModalityModelCapabilities({ id: 'gpt-4o-mini-tts' })).toEqual(['tts'])
    expect(classifyModalityModelCapabilities({ id: 'tts-1' })).toEqual(['tts'])

    expect(classifyModalityModelCapabilities({ id: 'gpt-realtime-2.5' })).toEqual(['live', 'tts'])
    expect(classifyModalityModelCapabilities({ id: 'gemini-4-live' })).toEqual(['live'])
    expect(classifyModalityModelCapabilities({ id: 'gemini-live-1' })).toEqual(['live'])
    expect(classifyModalityModelCapabilities({ id: 'models/gemini-live-duplex-1', supportedGenerationMethods: ['bidiGenerateContent'] })).toEqual(['live'])
    expect(classifyModalityModelCapabilities({ id: 'gemini-live-duplex-1', providerHint: 'google-vertex' })).toEqual([])
    expect(classifyModalityModelCapabilities({ id: 'gemini-4.0-live' })).toEqual(['live'])
    expect(classifyModalityModelCapabilities({ id: 'gemini-3.1-flash-live-preview' })).toEqual(['live'])
    expect(classifyModalityModelCapabilities({ id: 'gemini-live-2.5-flash-preview', supportedGenerationMethods: ['bidiGenerateContent'] })).toEqual([])
    expect(classifyModalityModelCapabilities({ id: 'gemini-2.0-flash-live-001', supportedGenerationMethods: ['bidiGenerateContent'] })).toEqual([])
    expect(classifyModalityModelCapabilities({ id: 'gemini-custom-native-audio', supportedGenerationMethods: ['bidiGenerateContent'] })).toEqual(['live'])

    expect(classifyModalityModelCapabilities({ id: 'custom-painter-v1', outputModalities: ['image'] })).toEqual(['image'])

    expect(classifyModalityModelCapabilities({ id: 'gemini-omni-1.2-flash' })).toEqual(['video'])
    expect(classifyModalityModelCapabilities({ id: 'models/veo-3.1-generate-001' })).toEqual(['video'])
    expect(classifyModalityModelCapabilities({ id: 'openai/sora-2-pro' })).toEqual(['video'])
    expect(classifyModalityModelCapabilities({ id: 'alibaba/wan2.6-t2v' })).toEqual(['video'])
    expect(classifyModalityModelCapabilities({ id: 'wan-2.1-t2v-14b' })).toEqual(['video'])
    expect(classifyModalityModelCapabilities({ id: 'kuaishou/kling-2.0' })).toEqual(['video'])
    expect(classifyModalityModelCapabilities({ id: 'seedance-1-pro' })).toEqual(['video'])
    expect(classifyModalityModelCapabilities({ id: 'hailuo-02' })).toEqual(['video'])
    expect(classifyModalityModelCapabilities({ id: 'cogvideox-5b' })).toEqual(['video'])
    expect(classifyModalityModelCapabilities({ id: 'hunyuan-video-1.5' })).toEqual(['video'])
    expect(classifyModalityModelCapabilities({ id: 'ltx-video-0.9.7' })).toEqual(['video'])
    expect(classifyModalityModelCapabilities({ id: 'custom-director-v1', outputModalities: ['video'] })).toEqual(['video'])
    expect(classifyModalityModelCapabilities({ id: 'lyria-002' })).toEqual([])

    expect(classifyModalityModelCapabilities({ id: 'gemini-3.5-live-translate-preview', supportedGenerationMethods: ['bidiGenerateContent'] })).toEqual([])
    expect(isNonChatGeminiCatalogModelId('gemini-robotics-er-2-preview')).toBe(true)
    expect(isNonChatGeminiCatalogModelId('nano-banana-pro-preview')).toBe(true)
    expect(isNonChatGeminiCatalogModelId('gemini-3.1-flash-image')).toBe(true)
    expect(isNonChatGeminiCatalogModelId('gemini-omni-1.2-flash')).toBe(true)
    expect(isNonChatGeminiCatalogModelId('veo-3.1-generate-001')).toBe(true)
    expect(isNonChatGeminiCatalogModelId('lyria-002')).toBe(true)
    expect(isNonChatGeminiCatalogModelId('medlm-medium')).toBe(true)
    expect(isNonChatGeminiCatalogModelId('learnlm-2.0-flash-experimental')).toBe(true)
    expect(isNonChatGeminiCatalogModelId('sec-lm')).toBe(true)
    expect(isNonChatGeminiCatalogModelId('gemini-1.5-pro')).toBe(true)
    expect(isNonChatGeminiCatalogModelId('gemini-2.0-flash')).toBe(true)
    expect(isNonChatGeminiCatalogModelId('gemini-flash-latest')).toBe(false)
    expect(isNonChatGeminiCatalogModelId('gemini-flash-lite-latest')).toBe(false)
    expect(isNonChatGeminiCatalogModelId('gemini-pro-latest')).toBe(false)
    expect(isNonChatGeminiCatalogModelId('gemini-2.5-pro')).toBe(false)
    expect(isNonChatGeminiCatalogModelId('gemini-2.5-flash-lite')).toBe(false)
    expect(isNonChatGeminiCatalogModelId('gemini-3.8-flash')).toBe(false)
    expect(isNonChatGeminiCatalogModelId('gemini-3.1-pro-preview')).toBe(false)
    expect(isNonChatGeminiCatalogModelId('gemini-4-hydrogen')).toBe(false)
  })

  it('routes only 3D generation models from official TokenHub and never presents them as chat', async () => {
    const { resolveModel3dRoute } = await import('../../tools/model3d-generation/model3d-routing')
    const { readModelDirectory } = await import('./model-directory')
    const channelId = 'tencent_hunyuan', standard = 'hy-3d-3.6', flash = 'hy-3d-3.6-flash'
    const mock = vi.fn<typeof fetch>(async () => catalogResponse({ data: [{ id: 'hy4' }, { id: standard }, { id: 'hy-3d-unknown' }] }))
    install(mock)
    const config: AppConfig = { activeMode: 'api', providers: { [channelId]: { apiKey: 'fixture', defaultModel: 'hy4' } } }
    const catalog = await discoverModalityCatalog({ force: true, configSnapshot: config })
    const channel = catalog.channels.find(row => row.channelId === channelId)
    expect(channel?.supportsModel3dGeneration).toBe(true)
    expect(channel?.models.map(row => row.id)).toEqual([standard, flash])
    const directory = readModelDirectory(config, channelId)
    expect(directory.filter(item => item.capabilities.includes('chat')).map(item => item.model)).toEqual(['hy4'])
    expect(directory.find(item => item.model === standard)?.capabilities).toEqual(['model3d'])
    mock.mockClear()
    expect(resolveModel3dRoute(config)).toEqual({ channelId, model: standard })
    const settings = config.providers[channelId]!
    settings.modelPolicy = { hidden: [standard] }
    expect(resolveModel3dRoute(config).reason).toBe('missing_channel')
    settings.modelAllowlist = [standard, flash]
    expect(resolveModel3dRoute(config)).toEqual({ channelId, model: flash })
    config.model3dGenerationSettings = { channelId, execution: channelId, model: standard }
    expect(resolveModel3dRoute(config)).toEqual({ channelId, model: standard })
    expect(resolveModel3dRoute(config, { model: 'hy4' }).reason).toBe('missing_model')
    expect(resolveModel3dRoute(config, {}, [], true).reason).toBe('missing_model')
    settings.modelAllowlistMode = 'explicit'
    settings.modelAllowlist = [flash]
    expect(resolveModel3dRoute(config).reason).toBe('missing_model')
    config.model3dGenerationSettings = { execution: 'off' }
    expect(resolveModel3dRoute(config, { channelId, model: flash })).toEqual({ reason: 'disabled' })
    settings.baseUrl = 'https://relay.example/v1'
    config.model3dGenerationSettings = { execution: channelId, channelId, model: flash }
    expect(resolveModel3dRoute(config).reason).toBe('missing_channel')
    expect(mock).not.toHaveBeenCalled()
  })

  it('routes the same eligible video IDs exposed by Ark and local services without borrowing chat/image readiness', async () => {
    const { resolveVideoRoute } = await import('../../tools/video-generation/video-routing')
    const mock = vi.fn<typeof fetch>(async input => {
      const url = catalogRequestUrl(input)
      if (url.hostname === 'ark.cn-beijing.volces.com') return catalogResponse({
        data: [{ id: 'doubao-seedance-2-5-260628', domain: 'VideoGeneration' }, { id: 'ep-video', output_modalities: ['video'] }],
      })
      if (url.port === '8189') return catalogResponse({ data: [{ id: 'wan-local' }] })
      return catalogResponse({ data: [{ id: 'chat' }, { id: 'gpt-image-2' }] })
    })
    install(mock)
    const config: AppConfig = {
      activeMode: 'api',
      videoGenerationSettings: { execution: 'auto', model: 'old-fixed-model' },
      providers: {
        api_chat: { baseUrl: 'http://localhost:11434/v1' },
        'local-8189': { baseUrl: 'http://localhost:8189/v1', localRuntime: { engine: 'compatible', startup: 'connect' }, modelPolicy: { autoInclude: { capabilities: ['video'] } } },
        volcengine: { apiKey: 'fixture', modelPolicy: { autoInclude: { capabilities: ['video'] } } },
      },
    }
    const catalog = await discoverModalityCatalog({ force: true, configSnapshot: config })
    const channel = (id: string) => catalog.channels.find(c => c.channelId === id)
    expect(channel('api_chat')?.supportsVideoGeneration).toBe(false)
    expect(channel('local-8189')).toMatchObject({ local: true, supportsVideoGeneration: true })
    expect(channel('volcengine')?.models.map(m => m.id)).toEqual(expect.arrayContaining(['doubao-seedance-2-5-260628', 'ep-video']))
    mock.mockClear()
    expect(resolveVideoRoute(config)).toMatchObject({ channelId: 'local-8189', model: 'wan-local', reason: undefined })
    const { sessionModelScope, previewAutomaticModalityModels } = await import('./agent-model-routes')
    expect(previewAutomaticModalityModels(config, {}, 'api_chat').video).toBeUndefined()
    expect(previewAutomaticModalityModels(config, {}, 'volcengine').video?.channelId).toBe('volcengine')
    expect(previewAutomaticModalityModels(config, { preferredApiProvider: 'local-8189' }).video)
      .toEqual({ channelId: 'local-8189', model: 'wan-local' })
    const mixed = sessionModelScope(config, { videoGenerationRoute: { channelId: 'local-8189', model: 'wan-local' } }, { provider: 'api_chat' })
    expect(mixed.preference('video').target).toMatchObject({ provider: 'local-8189', model: 'wan-local', reason: undefined })
    const local = config.providers['local-8189']!
    local.modelPolicy = { ...local.modelPolicy, manualOnly: ['wan-local'] }
    expect(resolveVideoRoute(config).channelId).toBe('volcengine')
    expect(previewAutomaticModalityModels(config, {}, 'local-8189').video).toBeUndefined()
    config.videoGenerationSettings = { execution: 'volcengine', channelId: 'volcengine', model: 'ep-manual' }
    expect(resolveVideoRoute(config)).toMatchObject({ channelId: 'volcengine', model: 'ep-manual', reason: undefined })
    config.videoGenerationSettings = { execution: 'local-8189', model: 'wan-local' }
    expect(resolveVideoRoute(config).reason).toBeUndefined()
    local.modelPolicy = { disabled: true }
    expect(resolveVideoRoute(config)).toMatchObject({ channelId: 'local-8189', reason: 'missing_channel' })
    expect(mock).not.toHaveBeenCalled()
  })

  it('discovers official + custom relay models, caches per-channel results, refreshes on force, and isolates channel failures', async () => {
    let relayImageModelId = 'openai/gpt-image-3-nebula'
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models')) {
        return catalogResponse({
          models: [
            { name: 'models/gemini-4.1-flash-tts', displayName: 'Gemini 4.1 Flash TTS', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-4.1-live-preview', displayName: 'Gemini 4.1 Live Preview', supportedGenerationMethods: ['bidiGenerateContent'] },
          ],
        })
      }
      if (url === 'https://relay.example.org/v1/models') {
        return catalogResponse({
          data: [
            { id: relayImageModelId },
            { id: 'openai/gpt-transcribe-turbo' },
            { id: 'gpt-realtime-2.1' },
            { id: 'gpt-6-luna' },
          ],
        })
      }
      if (url === 'https://api.deepseek.com/models') return new Response('upstream 502', { status: 502 })
      return catalogResponse({ data: [] })
    })

    const config: AppConfig = {
      activeMode: 'api',
      providers: {
        google: { modelPolicy: { autoInclude: { capabilities: ['tts', 'live'] } }, apiKey: 'AIza-test-gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
        deepseek: { apiKey: 'sk-deepseek-broken-probe', baseUrl: 'https://api.deepseek.com', modelPolicy: { manualOnly: ['deepseek-tts'] } },
        'custom-relay': { displayName: 'My Relay Hub', modelPolicy: { autoInclude: { capabilities: ['image', 'stt'] } }, apiKey: 'sk-relay-key', baseUrl: 'https://relay.example.org/v1' },
      },
    }

    install(fetchMock)
    const first = await discoverModalityCatalog({ force: true, configSnapshot: config })

    const googleChannel = first.channels.find((c) => c.channelId === 'google')
    expect(googleChannel?.supportsVideoGeneration).toBe(true)
    expect(googleChannel?.models.some((m) => m.id === 'gemini-4.1-flash-tts' && m.capabilities.includes('tts'))).toBe(true)
    expect(googleChannel?.models.some((m) => m.id === 'gemini-4.1-live-preview' && m.capabilities.includes('live'))).toBe(true)
    expect(googleChannel?.models.some((m) => m.id === 'gemini-omni-1.2-flash' && m.capabilities.includes('video'))).toBe(true)
    expect(googleChannel?.models.some((m) => m.id.startsWith('veo-'))).toBe(false)

    expect(first.channels.find((c) => c.channelId === 'deepseek')?.models.map((m) => m.id)).toEqual(['deepseek-asr', 'deepseek-tts'])
    expect(first.channels.find((c) => c.channelId === 'deepseek')?.automaticDefaults).toEqual([])

    const relayChannel = first.channels.find((c) => c.channelId === 'custom-relay')
    expect(relayChannel).toMatchObject({ displayName: 'My Relay Hub', isRelay: true, supportsStreamingStt: false })
    expect(relayChannel?.models.map((m) => ({ id: m.id, caps: m.capabilities }))).toEqual([
      { id: 'openai/gpt-image-3-nebula', caps: ['image'] },
      { id: 'openai/gpt-transcribe-turbo', caps: ['stt'] },
    ])

    const callCountAfterFirst = fetchMock.mock.calls.length
    relayImageModelId = 'openai/gpt-image-4-supernova'
    const cachedResult = await discoverModalityCatalog({ configSnapshot: config })
    expect(cachedResult.channels.find((c) => c.channelId === 'custom-relay')?.models.some((m) => m.id === 'openai/gpt-image-3-nebula')).toBe(true)
    expect(fetchMock.mock.calls.length).toBe(callCountAfterFirst)

    const refreshed = await discoverModalityCatalog({ force: true, configSnapshot: config })
    expect(refreshed.channels.find((c) => c.channelId === 'custom-relay')?.models.some((m) => m.id === 'openai/gpt-image-4-supernova')).toBe(true)
  })

  it('projects Transcribe 1 and Live 1 only for usable Vertex multi-region sources, including cached and pinned models', async () => {
    const { readModelDirectory } = await import('./model-directory')
    const ids = ['gemini-transcribe-1', 'gemini-transcribe-live-1']
    const saved = ids.map(id => ({ id, displayName: id, provider: 'google-vertex', supportsThinking: false, outputModalities: ['text'] }))
    const fetcher = createOfflineModelFetcher()
    const { sourceKey } = await import('./directory-projection')
    const obsolete = sourceKey('google-vertex', { config: {
      baseUrl: googleVertexBaseUrl('test'), credentialIdentity: 'global', apiKey: 'AQ.global',
    } })
    uninstall = installProviderModelCatalogService(new ProviderModelCatalogService({
      fetchModels: vi.fn(),
      storage: {
        read: key => key === obsolete
          ? { updatedAt: Date.now(), models: [], removedIds: ids }
          : { updatedAt: Date.now(), models: saved },
        write: vi.fn(),
      },
    }))
    for (const location of ['global', 'us-central1', 'us', 'eu']) {
      const config: AppConfig = { activeMode: 'api', providers: {
        'google-vertex': { apiKey: 'AQ.vertex', baseUrl: googleVertexBaseUrl('test', location), defaultModel: ids[0] },
        google: { apiKey: 'AIza-studio' },
      } }
      const { channels } = await discoverModalityCatalog({ configSnapshot: config })
      const vertex = channels.find(c => c.channelId === 'google-vertex')!
      const supported = location === 'us' || location === 'eu'
      const projected = fetcher.projectProviderCatalog('google-vertex', { baseUrl: googleVertexBaseUrl('test', location) }, saved)
      expect(projected.map(m => m.id)).toEqual(supported ? ids : [])
      for (const id of ids) {
        expect(vertex.models.some(m => m.id === id)).toBe(supported)
        expect(vertex.automaticDefaults?.includes(id)).toBe(supported)
        expect(channels.find(c => c.channelId === 'google')?.automaticDefaults).toContain(id)
      }
      expect(vertex.models.some(m => m.id === 'gemini-3.5-transcribe')).toBe(true)
      const pinned = readModelDirectory(config, 'google-vertex').find(item => item.model === ids[0])
      expect(pinned).toMatchObject({ available: supported, visible: supported })
      expect(pinned?.capabilities).not.toContain('chat')
    }
    const configSnapshot: AppConfig = { activeMode: 'api', providers: {
      'google-vertex': { keyRotationMode: 'failover', apiKeys: ['global', 'us'].map(id => ({
        id, name: id, apiKey: `AQ.${id}`, enabled: true, baseUrl: googleVertexBaseUrl('test', id),
      })) },
    } }
    const mixed = await discoverModalityCatalog({ configSnapshot })
    expect(mixed.channels.find(c => c.channelId === 'google-vertex')?.models.map(m => m.id)).toEqual(expect.arrayContaining(ids))
  })

  it('filters previously advertised Veo on Gemini without replacing a fixed selection or suppressing Vertex and relays', async () => {
    const { resolveVideoRoute } = await import('../../tools/video-generation/video-routing')
    const veo = 'veo-3.1-generate-001'
    const omni = 'gemini-omni-1.2-flash'
    const fetchModels = vi.fn()
    uninstall = installProviderModelCatalogService(new ProviderModelCatalogService({
      fetchModels,
      storage: {
        read: () => ({ updatedAt: Date.now(), models: [
          { id: veo, displayName: 'Veo', provider: 'google', supportsThinking: false, capabilities: ['video'], outputModalities: ['video'] },
        ] }),
        write: vi.fn(),
      },
    }))
    const config: AppConfig = {
      activeMode: 'api',
      videoGenerationSettings: { execution: 'google', channelId: 'google', model: veo },
      providers: {
        google: { apiKey: 'AIza-gemini' },
        'google-vertex': { apiKey: 'AQ.vertex-bound-key', baseUrl: 'https://aiplatform.googleapis.com/v1/projects/hbs-video/locations/global/endpoints/openapi' },
        api_relay: { baseUrl: 'https://relay.example.org/v1', apiKey: 'fixture' },
      },
    }
    const catalog = await discoverModalityCatalog({ configSnapshot: config })
    const models = (channelId: string) => catalog.channels.find(c => c.channelId === channelId)?.models
      .filter(row => row.capabilities.includes('video')).map(row => row.id)
    expect(models('google')).toEqual([omni])
    expect(models('google-vertex')?.sort()).toEqual([omni, veo, 'veo-3.1-fast-generate-001', 'veo-3.1-lite-generate-001'].sort())
    expect(models('api_relay')).toContain(veo)
    expect(resolveVideoRoute(config)).toMatchObject({ channelId: 'google', model: veo, reason: 'missing_model' })
    expect(resolveVideoRoute(config, { channelId: 'google', model: 'models/' + veo }).reason).toBe('missing_model')
    for (const channelId of ['google', 'google-vertex']) {
      expect(resolveVideoRoute(config, { channelId, model: omni }).reason).toBe('manual_only')
      expect(resolveVideoRoute(config, { channelId, model: omni }, [], false, 'binding').reason).toBeUndefined()
    }
    expect(resolveVideoRoute(config, { channelId: 'google-vertex', model: veo }).reason).toBeUndefined()
    expect(resolveVideoRoute(config, { channelId: 'api_relay', model: veo }).reason).toBeUndefined()
    expect(config.videoGenerationSettings?.model).toBe(veo)
    expect(fetchModels).not.toHaveBeenCalled()
  })

  it('includes curated video baselines for google, google-vertex, and openai and discovers relay video models', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input) => {
      const url = input instanceof Request ? input.url : String(input)
      if (url === 'https://video-relay.example.org/v1/models') {
        return catalogResponse({ data: [{ id: 'wan2.6-t2v' }, { id: 'kling-2.0' }, { id: 'sora-2' }, { id: 'gpt-6-sol' }] })
      }
      if (url.startsWith('https://api.openai.com/v1/models')) return catalogResponse({ data: [{ id: 'sora-2' }] })
      return catalogResponse({ data: [], models: [] })
    })

    const config: AppConfig = {
      activeMode: 'api',
      providers: {
        'google-vertex': { apiKey: 'AQ.vertex-bound-key', baseUrl: 'https://aiplatform.googleapis.com/v1/projects/hbs-video/locations/global/endpoints/openapi' },
        openai: { modelPolicy: { autoInclude: { capabilities: ['video'] } }, apiKey: 'sk-openai-test', baseUrl: 'https://api.openai.com/v1' },
        api_video_hub: { displayName: 'Video Hub', modelPolicy: { autoInclude: { capabilities: ['video'] } }, apiKey: 'sk-video-relay', baseUrl: 'https://video-relay.example.org/v1' },
      },
    }

    install(fetchMock)
    const discovered = await discoverModalityCatalog({ force: true, configSnapshot: config })

    const vertexChannel = discovered.channels.find((c) => c.channelId === 'google-vertex')
    expect(vertexChannel?.supportsVideoGeneration).toBe(true)
    expect(vertexChannel?.models.some((m) => m.id === 'gemini-omni-1.2-flash' && m.capabilities.includes('video'))).toBe(true)
    expect(vertexChannel?.models.some((m) => m.id === 'veo-3.1-generate-001' && m.capabilities.includes('video'))).toBe(true)

    const openaiChannel = discovered.channels.find((c) => c.channelId === 'openai')
    expect(openaiChannel?.supportsVideoGeneration).toBe(true)
    expect(openaiChannel?.models.some((m) => m.id === 'sora-2' && m.capabilities.includes('video'))).toBe(true)

    const relayChannel = discovered.channels.find((c) => c.channelId === 'api_video_hub')
    expect(relayChannel?.supportsVideoGeneration).toBe(true)
    expect(relayChannel?.models.map((m) => ({ id: m.id, caps: m.capabilities }))).toEqual([
      { id: 'wan2.6-t2v', caps: ['video'] },
      { id: 'kling-2.0', caps: ['video'] },
      { id: 'sora-2', caps: ['video'] },
    ])
  })

  it('omits duplicate bare official_reference chat/STT rows on google-vertex when google/-prefixed models are present while keeping live, video, and automatic voice presets', () => {
    const baseUrl = googleVertexBaseUrl('hbs-test', 'global')
    const discovered = [
      { id: 'google/gemini-helium', displayName: 'Gemini Helium', provider: 'google', supportsThinking: true },
      { id: 'google/gemini-4-carbon', displayName: 'Gemini 4 Carbon', provider: 'google', supportsThinking: true },
      { id: 'google/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', provider: 'google', supportsThinking: true },
      { id: 'google/gemini-3.5-transcribe', displayName: 'Gemini 3.5 Transcribe', provider: 'google', supportsThinking: false },
    ]
    const rows = describeSource('google-vertex', { config: { apiKey: 'AQ.vertex', baseUrl, includeModalities: true } }, discovered, 1, false)
    const ids = rows.map(row => row.id)
    expect(ids).toEqual(expect.arrayContaining(['google/gemini-helium', 'google/gemini-4-carbon', 'google/gemini-4-hydrogen']))
    expect(ids).not.toContain('gemini-4-carbon')
    expect(ids).not.toContain('gemini-4-hydrogen')
    expect(ids).not.toContain('gemini-3.5-transcribe')
    expect(ids).toEqual(expect.arrayContaining(['gemini-4-live', 'gemini-3.8-flash-tts', 'gemini-omni-1.2-flash', 'veo-3.1-generate-001']))

    // Explicitly retained bare IDs in modelAllowlist remain visible.
    const retained = describeSource('google-vertex', {
      config: { apiKey: 'AQ.vertex', baseUrl, includeModalities: true },
      modelAllowlist: ['gemini-4-carbon'],
    }, discovered, 1, false)
    expect(retained.map(row => row.id)).toContain('gemini-4-carbon')
  })
})
