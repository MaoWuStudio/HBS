// SPDX-License-Identifier: MPL-2.0
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveExecutionRoute } from '@shared/providers/executionRoute'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { googleServiceAccountFixture } from '../auth/test-support/google-service-account'
import {
  clearMainContextCapabilitySnapshotForTest,
  replaceMainContextCapabilitySnapshot,
} from '../capabilities/main-context-capability-registry'
import { resolveMainDispatchContextWindowCapability } from '../capabilities/main-context-capability-resolution'
import {
  ModelFetcher,
  type ApiModelConfig,
  type ModelEntry,
} from './model-fetcher'
import { ProviderModelCatalogService } from './provider-model-catalog'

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

describe('official provider model discovery', () => {
  afterEach(() => {
    clearMainContextCapabilitySnapshotForTest()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('trusts valid OpenAI shutdown dates only on official routes and preserves explicit null', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      data: [
        { id: 'gpt-5.5', shutdown_date: '2028-02-29' },
        { id: 'gpt-4o', shutdown_date: null },
        { id: 'gpt-4o-mini-tts', shutdown_date: '2028-06-01' },
        { id: 'future', shutdown_date: '2027-02-29' },
        { id: 'unknown', shutdown_date: 20270101 },
      ],
    })))
    const read = (baseUrl: string) => createOfflineModelFetcher().fetchProviderCatalog('openai', { apiKey: 'fixture', baseUrl, includeModalities: true })
    const official = await read('https://eu.api.openai.com/v1')
    expect(official.find(m => m.id === 'gpt-5.5')).toMatchObject({ shutdownDate: '2028-02-29', supportsThinking: true })
    expect(official.find(m => m.id === 'gpt-4o')?.shutdownDate).toBeNull()
    expect(official.find(m => m.id === 'gpt-4o-mini-tts')).toMatchObject({ shutdownDate: '2028-06-01', capabilities: [] })
    expect(official.filter(m => ['future', 'unknown'].includes(m.id)).map(m => m.shutdownDate)).toEqual([undefined, undefined])
    expect((await read('https://relay.example/v1')).every(m => m.shutdownDate === undefined)).toBe(true)
  })

  it('paginates only official OpenAI lists, using the raw cursor before filtering and sorting', async () => {
    const cursor = 'text-embedding-+/=&'
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const url = catalogRequestUrl(input)
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture')
      expect(url.pathname).toBe('/v1/models')
      if (!url.search) return catalogResponse({ data: [{ id: 'gpt-b' }, { id: cursor }], has_more: true, last_id: cursor })
      expect([...url.searchParams]).toEqual([['after', cursor]])
      return catalogResponse({ data: [{ id: 'gpt-b' }, { id: 'gpt-c', shutdown_date: '2028-12-10' }], has_more: false })
    })
    vi.stubGlobal('fetch', transport)
    const fetcher = createOfflineModelFetcher()
    const read = (provider: string, baseUrl: string) => fetcher.fetchProviderCatalog(provider, { apiKey: 'fixture', baseUrl })
    expect(await read('openai', 'https://eu.api.openai.com/v1')).toMatchObject([
      { id: 'gpt-c', shutdownDate: '2028-12-10' }, { id: 'gpt-b' },
    ])
    expect(await read('openai', 'https://relay.example/v1')).toMatchObject([{ id: 'gpt-b' }])
    expect(await read('custom', 'https://api.openai.com/v1')).toMatchObject([{ id: 'gpt-b' }])
    expect(transport).toHaveBeenCalledTimes(4)
  })

  it('restarts OpenAI discovery without carrying stale models over after a cursor loses visibility', async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(catalogResponse({ data: [{ id: 'old' }], has_more: true, last_id: 'old' }))
      .mockResolvedValueOnce(catalogResponse({ error: { param: 'after', message: 'Not visible' } }, 400))
      .mockResolvedValueOnce(catalogResponse({ data: [{ id: 'new' }], has_more: true, last_id: 'new' }))
      .mockResolvedValueOnce(catalogResponse({ data: [{ id: 'last' }], has_more: false }))
    vi.stubGlobal('fetch', transport)
    expect(await createOfflineModelFetcher().fetchProviderCatalog('openai', { apiKey: 'fixture' }))
      .toMatchObject([{ id: 'new' }, { id: 'last' }])
    expect(transport.mock.calls.map(([url]) => catalogRequestUrl(url).searchParams.get('after'))).toEqual([null, 'old', null, 'new'])
  })

  it.each([
    ['repeated cursor', () => catalogResponse({ data: [{ id: 'first' }], has_more: true, last_id: 'first' }), 2],
    ['missing cursor', () => catalogResponse({ data: [{ id: 'second' }], has_more: true }), 2],
    ['invalid page', () => catalogResponse({ data: null }), 2],
    ['failed restart', () => catalogResponse({ error: { message: 'Not visible' } }, 400), 4],
    ['unrelated error', () => catalogResponse({ error: { param: 'order', message: 'Bad order' } }, 400), 2],
  ] as const)('keeps the last complete OpenAI catalog on %s', async (_name, laterPage, calls) => {
    const transport = vi.fn<typeof fetch>(async input => catalogRequestUrl(input).searchParams.has('after')
      ? laterPage() : catalogResponse({ data: [{ id: 'first' }], has_more: true, last_id: 'first' }))
    vi.stubGlobal('fetch', transport)
    const write = vi.fn()
    const fetcher = createOfflineModelFetcher()
    const service = new ProviderModelCatalogService({
      fetchModels: fetcher.fetchProviderCatalog.bind(fetcher),
      storage: { read: () => ({ models: [{ id: 'saved', displayName: 'saved', provider: 'openai', supportsThinking: true }], updatedAt: 1 }), write },
    })
    const snapshot = await service.read('openai', [{ config: { apiKey: 'fixture' } }], { force: true })
    expect(snapshot).toMatchObject({ status: 'stale', models: [{ id: 'saved' }] })
    expect(write).not.toHaveBeenCalled()
    expect(transport).toHaveBeenCalledTimes(calls)
  })

  it.each([
    ['tencent_hunyuan', 'kimi-k3.2-flash'], ['volcengine', 'kimi-k3-2-flash-261221'],
  ])('recognizes the account-visible Kimi Flash ID on %s', async (provider, id) => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(catalogResponse({ data: [{ id }] })))
    const rows = await createOfflineModelFetcher().fetchProviderCatalog(provider, { apiKey: 'fixture' })
    expect(rows).toMatchObject([{ id, provider, supportsThinking: true, maxOutputTokens: 1_048_576 }])
  })

  it('enriches only account-visible Kimi Flash entries and preserves account limits and input modalities', async () => {
    const id = 'kimi-k3.2-flash'
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(catalogResponse({ data: [{ id: 'kimi-k3' }] }))
      .mockResolvedValueOnce(catalogResponse({ data: [{ id }] }))
      .mockResolvedValueOnce(catalogResponse({ data: [{ id, input_modalities: ['text'], context_window: 8192, max_output_tokens: 1024 }] }))
    vi.stubGlobal('fetch', transport)
    const read = () => createOfflineModelFetcher().fetchProviderCatalog('moonshotai', { apiKey: 'fixture' })
    expect((await read()).map(m => m.id)).toEqual(['kimi-k3'])
    expect(await read()).toMatchObject([{ id, supportsThinking: true, inputModalities: ['text', 'image', 'video'],
      advertisedContextWindow: 1_048_576, maxOutputTokens: 1_048_576 }])
    expect(await read()).toMatchObject([{ id, inputModalities: ['text'], advertisedContextWindow: 8192, maxOutputTokens: 1024 }])
  })

  it('reads the first-party Qwen catalog across pages with native metadata and excludes third-party inference', async () => {
    const transport = vi.fn<typeof fetch>(async (input) => {
      const page = catalogRequestUrl(input).searchParams.get('page_no')
      return Response.json({
        success: true,
        output: {
          total: 4,
          page_no: Number(page),
          models: page === '1' ? [
            {
              model: 'qwen3.8-max',
              name: 'Qwen Max',
              provider: 'qwen',
              inference_provider: 'aliyun-bailian',
              capabilities: ['TG', 'Reasoning'],
              inference_metadata: { request_modality: ['Text', 'Image'], response_modality: ['Text'] },
              model_info: { context_window: 1_000_000, max_input_tokens: 900_000, max_output_tokens: 128_000 },
            },
            { model: 'qwen3.8-other-host', provider: 'qwen', inference_provider: 'siliconflow' },
          ] : [
            { model: 'kimi-k3', provider: 'moonshot-ai', inference_provider: 'aliyun-bailian' },
            { model: 'qwen-coder', provider: 'qwen-domain-model', inference_provider: 'alibaba-cloud-modelstudio', capabilities: ['TG'] },
          ],
        },
      })
    })
    vi.stubGlobal('fetch', transport)
    const models = await createOfflineModelFetcher().fetchProviderCatalog('qwen', { apiKey: 'fixture-key', baseUrl: 'https://my-workspace.cn-beijing.maas.aliyuncs.com/compatible-mode/v1' })
    expect(transport).toHaveBeenCalledTimes(2)
    for (const [input, init] of transport.mock.calls) {
      const url = catalogRequestUrl(input)
      expect(url.pathname).toBe('/api/v1/models')
      expect(url.searchParams.getAll('providers')).toEqual(['qwen', 'qwen-domain-model'])
      expect(url.searchParams.getAll('inference_providers')).toEqual(['aliyun-bailian', 'alibaba-cloud-modelstudio'])
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-key')
    }
    expect(models.map((model) => model.id)).toEqual(['qwen3.8-max', 'qwen-coder'])
    expect(models[0]).toMatchObject({
      provider: 'qwen',
      displayName: 'Qwen Max',
      supportsThinking: true,
      inputModalities: ['image', 'text'],
      maxOutputTokens: 128_000,
      contextWindow: 900_000,
      contextWindowOptions: { maximumTokens: 1_000_000 },
    })
  })

  it.each([
    ['https://space.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1', 'space.ap-southeast-1.maas.aliyuncs.com'],
    ['https://space.cn-hongkong.maas.aliyuncs.com/compatible-mode/v1', 'space.cn-hongkong.maas.aliyuncs.com'],
    ['https://space.ap-northeast-1.maas.aliyuncs.com/compatible-mode/v1', 'space.ap-northeast-1.maas.aliyuncs.com'],
    ['https://space.eu-central-1.maas.aliyuncs.com/compatible-mode/v1', 'space.eu-central-1.maas.aliyuncs.com'],
    ['https://space.us-east-1.maas.aliyuncs.com/compatible-mode/v1', 'dashscope-us.aliyuncs.com'],
    ['https://dashscope-us.aliyuncs.com/compatible-mode/v1/', 'dashscope-us.aliyuncs.com'],
    ['https://space.cn-beijing.maas.aliyuncs.com/api/v1', 'space.cn-beijing.maas.aliyuncs.com'],
  ])('uses the documented Qwen catalog host for %s', async (baseUrl, host) => {
    const transport = vi.fn<typeof fetch>(async () => Response.json({ success: true, output: { total: 0, models: [] } }))
    vi.stubGlobal('fetch', transport)
    expect(await createOfflineModelFetcher().fetchProviderCatalog('qwen', { apiKey: 'fixture', baseUrl })).toEqual([])
    expect(catalogRequestUrl(transport.mock.calls[0][0]).hostname).toBe(host)
    expect(catalogRequestUrl(transport.mock.calls[0][0]).pathname).toBe('/api/v1/models')
    expect(transport).toHaveBeenCalledOnce()
  })

  it.each([
    'https://space.us-east-1.maas.aliyuncs.com/custom/v1',
    'https://nested.space.us-east-1.maas.aliyuncs.com/compatible-mode/v1',
    'https://space.us-east-1.maas.aliyuncs.com:9443/compatible-mode/v1',
  ])('does not send custom Qwen credentials to another catalog host for %s', async baseUrl => {
    const transport = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'relay-model' }] }))
    vi.stubGlobal('fetch', transport)
    await createOfflineModelFetcher().fetchProviderCatalog('qwen', { apiKey: 'fixture', baseUrl })
    expect(catalogRequestUrl(transport.mock.calls[0][0]).href).toBe(baseUrl + '/models')
  })

  it('explains missing workspace for legacy Beijing DashScope and retains upstream Bailian errors', async () => {
    const transport = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', transport)
    await expect(createOfflineModelFetcher().fetchProviderCatalog('qwen', { apiKey: 'fixture', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1' }))
      .rejects.toThrow('Workspace ID')
    expect(transport).not.toHaveBeenCalled()

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ code: 'InvalidApiKey', message: 'API key belongs to another region.' }, { status: 401 })))
    await expect(createOfflineModelFetcher().fetchProviderCatalog('qwen', { apiKey: 'fixture', baseUrl: 'https://space.cn-beijing.maas.aliyuncs.com/compatible-mode/v1' }))
      .rejects.toThrow('InvalidApiKey: API key belongs to another region.')
  })

  it.each(['short', 'repeated', 'failed'])('preserves a %s Bailian directory failure instead of returning a partial catalog', async (kind) => {
    let call = 0
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => {
      call += 1
      if (kind === 'failed') return new Response('', { status: 401 })
      return Response.json({ output: { total: 2, models: call === 1 || kind === 'repeated' ? [{ model: 'qwen-one' }] : [] } })
    }))
    await expect(createOfflineModelFetcher().fetchProviderCatalog('qwen', { apiKey: 'fixture', baseUrl: 'https://space.cn-beijing.maas.aliyuncs.com/compatible-mode/v1' })).rejects.toThrow()
  })

  it('consumes DeepSeek native effort, Kimi capability flags, and Gemini API thinking flags', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      data: [{
        id: 'deepseek-flash',
        name: 'DeepSeek V4.1 Flash',
        context_window: 1_048_576,
        max_output_tokens: 393_216,
        input_modalities: ['text', 'image'],
        effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' },
      }],
    })))
    const [deepseek] = await createOfflineModelFetcher().fetchProviderCatalog('deepseek', { apiKey: 'fixture' })
    expect(deepseek).toMatchObject({
      id: 'deepseek-flash',
      displayName: 'DeepSeek V4.1 Flash',
      supportsThinking: true,
      inputModalities: ['image', 'text'],
      maxOutputTokens: 393_216,
      reasoningCapability: {
        source: 'provider_metadata',
        supportedTiers: ['low', 'high', 'max'],
        codexReasoningLevelByTier: { low: 'low', high: 'high', max: 'max' },
      },
    })

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      data: [
        { id: 'kimi-future', context_length: 1_000_000, supports_reasoning: true, supports_image_in: true, supports_video_in: true },
        { id: 'kimi-plain', supports_reasoning: false, supports_image_in: false, supports_video_in: false },
      ],
    })))
    const kimi = await createOfflineModelFetcher().fetchProviderCatalog('moonshotai', { apiKey: 'fixture', baseUrl: 'https://api.moonshot.cn/v1' })
    expect(kimi[0]).toMatchObject({ provider: 'moonshotai', supportsThinking: true, inputModalities: ['text', 'image', 'video'], contextWindowOptions: { maximumTokens: 1_000_000 } })
    expect(kimi[1]).toMatchObject({ supportsThinking: false, inputModalities: ['text'] })

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      models: [
        { name: 'models/gemini-4-argon', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1_000_000, outputTokenLimit: 1_000_000 },
        { name: 'models/gemini-future-reasoning', supportedGenerationMethods: ['generateContent'], thinking: true },
        { name: 'models/gemini-3.8-flash-tts', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-nano-banana-2.1', supportedGenerationMethods: ['generateContent'] },
      ],
    })))
    expect(await createOfflineModelFetcher().fetchProviderCatalog('google', { apiKey: 'fixture' })).toMatchObject([
      { id: 'gemini-4-argon', supportsThinking: true, maxOutputTokens: 1_000_000 },
      { id: 'gemini-future-reasoning', supportsThinking: true },
    ])
  })

  it.each([
    ['zhipuai', 'https://open.bigmodel.cn/api/paas/v4', 'glm-5.4', '2026-12-14', 131_072],
    ['zhipuai', 'https://open.bigmodel.cn/api/v1', 'glm-5.4', '2026-12-14', 131_072],
    ['minimax', 'https://api.minimax.cn/anthropic/v1/', 'MiniMax-M4', '2026-12-14', 262_144],
    ['minimax', 'https://api.minimax.cn/anthropic', 'MiniMax-M4', '2026-12-14', 262_144],
    ['minimax', 'https://api.minimaxi.com/anthropic', 'MiniMax-M4', '2026-12-14', 262_144],
    ['minimax', 'https://api.minimaxi.com/v1', 'MiniMax-M4', '2026-12-14', 262_144],
    ['minimax', 'https://api.minimax.io/anthropic', 'MiniMax-M4', '2026-12-14', 262_144],
  ])('offers a labelled official reference for %s (%s) without pretending to query account access', async (provider, baseUrl, firstId, reviewedAt, firstMaxOutput) => {
    const transport = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', transport)
    const models = await createOfflineModelFetcher().fetchProviderCatalog(provider, { apiKey: 'fixture', baseUrl })
    expect(transport).not.toHaveBeenCalled()
    expect(models[0]).toMatchObject({
      id: firstId,
      provider,
      maxOutputTokens: firstMaxOutput,
      catalogSource: 'official_reference',
      catalogReviewedAt: reviewedAt,
    })
    expect(models[0].catalogSourceUrl).toMatch(/^https:/)
    expect(models[0].contextWindowOptions).toMatchObject({ defaultTokens: 1_000_000, maximumTokens: 1_000_000 })
    if (provider === 'minimax') {
      expect(models.map((model) => [model.id, model.maxOutputTokens])).toEqual([
        ['MiniMax-M4', 262_144],
        ['MiniMax-M4-Highspeed', 262_144],
        ['MiniMax-M3.1-Flash', 524_288],
        ['MiniMax-M3', 524_288],
      ])
      expect(models[0].inputModalities).toEqual(['text', 'image', 'video'])
    }
  })

  it('uses each built-in route default without borrowing OpenAI credentials or its endpoint', async () => {
    const transport = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'kimi-current', supports_reasoning: true }] }))
    vi.stubGlobal('fetch', transport)
    expect((await createOfflineModelFetcher().fetchProviderCatalog('moonshotai', { apiKey: 'fixture' }))[0].provider).toBe('moonshotai')
    expect(catalogRequestUrl(transport.mock.calls[0][0]).href).toBe('https://api.moonshot.cn/v1/models')
    expect((await createOfflineModelFetcher().fetchProviderCatalog('volcengine', { apiKey: 'fixture' }))[0].provider).toBe('volcengine')
    expect(catalogRequestUrl(transport.mock.calls[1][0]).href).toBe('https://ark.cn-beijing.volces.com/api/v3/models')
    expect((await createOfflineModelFetcher().fetchProviderCatalog('zhipuai', { apiKey: 'fixture' }))[0].catalogSource).toBe('official_reference')
    expect((await createOfflineModelFetcher().fetchProviderCatalog('minimax', { apiKey: 'fixture' }))[0].catalogSource).toBe('official_reference')
    await expect(createOfflineModelFetcher().fetchProviderCatalog('qwen', { apiKey: 'fixture' })).rejects.toThrow('Workspace ID')
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it('consumes Volcengine Ark token_limits, direct feature evidence, and media domain filtering', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      object: 'list',
      data: [
        {
          id: 'doubao-seed-2-1-pro-260915',
          name: 'doubao-seed-2-1-pro',
          domain: 'VLM',
          token_limits: { context_window: 1_048_576, max_input_token_length: 1_048_576, max_output_token_length: 262_144, max_reasoning_token_length: 262_144 },
          modalities: { input_modalities: ['text', 'image', 'video'], output_modalities: ['text'] },
          effort: { supported_levels: ['low', 'medium', 'high', 'max'], default_level: 'high' },
        },
        { id: 'doubao-seedream-3-0-t2i-250415', domain: 'ImageGeneration', modalities: { input_modalities: ['text'], output_modalities: ['image'] } },
        { id: 'doubao-seedance-1-0-pro-250528', domain: 'VideoGeneration', modalities: { input_modalities: ['text', 'image'], output_modalities: ['video'] } },
      ],
    })))
    const models = await createOfflineModelFetcher().fetchProviderCatalog('volcengine', { apiKey: 'fixture' })
    expect(models).toHaveLength(1)
    expect(models[0]).toMatchObject({
      id: 'doubao-seed-2-1-pro-260915',
      displayName: 'doubao-seed-2-1-pro',
      provider: 'volcengine',
      supportsThinking: true,
      contextWindow: 1_048_576,
      maxOutputTokens: 262_144,
      inputModalities: ['image', 'text', 'video'],
      reasoningCapability: { source: 'provider_metadata', supportedTiers: ['low', 'mid', 'high', 'max'], maxBudgetTokens: 262_144 },
    })

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      data: [
        { id: 'doubao-seed-2-1-pro-260915', features: { thinking: { type: 'disabled' }, tools: { function_calling: true, web_search: false }, structured_outputs: { json_schema: true } }, effort: { supported_levels: ['high'] } },
        { id: 'future', features: { thinking: { type: 'enabled' }, tools: { function_calling: false, web_search: true }, structured_outputs: { json_schema: false } }, capabilities: { streaming: true, tools: true, structured_outputs: true } },
        { id: 'ep-opaque', features: { thinking: { type: 'auto' }, tools: { web_search: 'false' }, structured_outputs: null } },
      ],
    })))
    const read = (config = {}) => createOfflineModelFetcher().fetchProviderCatalog('volcengine', { apiKey: 'fixture', ...config })
    const [disabled, enabled, unknown] = await read()
    expect(disabled).toMatchObject({ supportsThinking: false, declaredThinking: false, arkWebSearch: false, reasoningCapability: { supportedTiers: [] }, capabilities: ['chat', 'tools', 'structured'] })
    expect(enabled).toMatchObject({ supportsThinking: true, declaredThinking: true, arkWebSearch: true, capabilities: ['chat', 'stream'] })
    expect(unknown).not.toHaveProperty('arkWebSearch')
    expect(unknown).not.toHaveProperty('declaredThinking')
    for (const config of [{ baseUrl: 'https://proxy.example/api/v3' }, { adapterIdentity: 'adapter' }, { oauthConfigured: true }]) {
      const [relay] = await read(config)
      expect(relay).not.toHaveProperty('arkWebSearch')
      expect(relay).not.toHaveProperty('declaredThinking')
      expect(relay).not.toHaveProperty('capabilities')
    }

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
      data: [
        { id: 'opaque-1', domain: '3DGeneration' },
        { id: 'opaque-2', domain: 'Audio' },
        { id: 'opaque-3', domain: 'Audio', modalities: { output_modalities: ['text'] } },
      ],
    })))
    expect((await createOfflineModelFetcher().fetchProviderCatalog('volcengine', { apiKey: 'fixture' })).map(m => m.id)).toEqual(['opaque-3'])
    const all = await createOfflineModelFetcher().fetchProviderCatalog('volcengine', { apiKey: 'fixture', includeModalities: true })
    expect(all).toHaveLength(3)
    expect(all.slice(0, 2).every(model => model.capabilities?.length === 0)).toBe(true)
  })

  it('filters Meta Muse, Tencent Hunyuan, and Xiaomi MiMo official catalogs cleanly while leaving relays unfiltered', async () => {
    const museTransport = vi.fn<typeof fetch>(async () => Response.json({
      data: [
        { id: 'muse-spark-1.3-contributor' }, { id: 'muse-ember-1.1' },
        { id: 'muse-spark-1.3', context_window: 131072, max_output_tokens: 16384 },
        { id: 'muse-image-2.0' }, { id: 'muse-video-2.0' }, { id: 'muse-realtime-voice-1.0' },
        { id: 'muse-image-1.0' }, { id: 'muse-voice-transcribe-1.0' }, { id: 'sam-3.1' }, { id: 'muse-spark-2.0' },
      ],
    }))
    vi.stubGlobal('fetch', museTransport)
    const muse = await createOfflineModelFetcher().fetchProviderCatalog('meta_muse', { apiKey: 'fixture', includeModalities: true })
    expect(catalogRequestUrl(museTransport.mock.calls[0][0]).href).toBe('https://api.meta.ai/v1/models')
    expect(muse.map(model => model.id)).toEqual(['muse-ember-1.1', 'muse-spark-1.3', 'muse-image-2.0', 'muse-video-2.0', 'muse-realtime-voice-1.0', 'muse-spark-2.0'])
    expect(muse.slice(2, 5).map(row => row.capabilities)).toEqual([['image', 'image-edit'], ['video'], ['live']])
    expect(muse[0]).toMatchObject({ provider: 'meta_muse', supportsThinking: true, inputModalities: ['text', 'image'], contextWindowOptions: { defaultTokens: 1048576 } })
    expect(muse[1]).toMatchObject({ maxOutputTokens: 16384, contextWindowOptions: { defaultTokens: 131072 } })
    expect(muse[2]).not.toHaveProperty('contextWindow')
    for (const baseUrl of ['https://API.Meta.ai/v1', 'https://api.meta.ai:443/v1/']) {
      expect((await createOfflineModelFetcher().fetchProviderCatalog('meta_muse', { apiKey: 'fixture', baseUrl, adapterIdentity: 'adapter' })).some(model => model.id.endsWith('-contributor'))).toBe(false)
    }
    expect((await createOfflineModelFetcher().fetchProviderCatalog('meta_muse', { apiKey: 'fixture', baseUrl: 'https://relay.example/v1' })).some(model => model.id === 'muse-spark-1.3-contributor')).toBe(true)

    const hunyuanTransport = vi.fn<typeof fetch>(async () => Response.json({
      data: [
        { id: 'hy4', status: 'online' }, { id: 'hy4-flash', context_window: 32768, max_output_tokens: 4096, input_modalities: ['text'] },
        { id: 'hy3', status: 'pre-offline' }, { id: 'hy4-preview', status: 'offline' },
        { id: 'hy-mt3-pro' }, { id: 'hy-3d' }, { id: 'deepseek-v4-pro' }, { id: 'hy5' },
      ],
    }))
    vi.stubGlobal('fetch', hunyuanTransport)
    const hunyuan = await createOfflineModelFetcher().fetchProviderCatalog('tencent_hunyuan', { apiKey: 'fixture' })
    expect(catalogRequestUrl(hunyuanTransport.mock.calls[0][0]).href).toBe('https://tokenhub.tencentmaas.com/v1/models')
    expect(hunyuan.map(model => model.id)).toEqual(['hy4', 'hy4-flash', 'hy3', 'hy5'])
    expect(hunyuan[0]).toMatchObject({ provider: 'tencent_hunyuan', inputModalities: ['text', 'image'], maxOutputTokens: 65536 })
    expect(hunyuan[1]).toMatchObject({ inputModalities: ['text'], maxOutputTokens: 4096, contextWindowOptions: { defaultTokens: 32768 } })
    expect(hunyuan[2]).toMatchObject({ lifecycle: 'deprecated', inputModalities: ['text'], maxOutputTokens: 131072 })
    expect(hunyuan[3]).not.toHaveProperty('inputModalities')
    expect((await createOfflineModelFetcher().fetchProviderCatalog('tencent_hunyuan', { apiKey: 'fixture', baseUrl: 'https://example.org/v1' })).some(model => model.id === 'deepseek-v4-pro')).toBe(true)

    const mimoTransport = vi.fn<typeof fetch>(async () => Response.json({
      data: [{ id: 'mimo-v2.6-pro' }, { id: 'mimo-v2.5-asr' }, { id: 'mimo-v2.5-tts' }, { id: 'mimo-future' }],
    }))
    vi.stubGlobal('fetch', mimoTransport)
    const mimo = await createOfflineModelFetcher().fetchProviderCatalog('xiaomi_mimo', { apiKey: 'fixture' })
    expect(catalogRequestUrl(mimoTransport.mock.calls[0][0]).href).toBe('https://api.xiaomimimo.com/v1/models')
    expect(mimo.map(model => model.id)).toEqual(['mimo-v2.6-pro', 'mimo-future'])
    expect(mimo[0]).toMatchObject({ provider: 'xiaomi_mimo', supportsThinking: true, inputModalities: ['text', 'image'], maxOutputTokens: 131072 })
  })

  it('recognizes only the documented TokenHub site and region combinations for direct Hunyuan catalogs', async () => {
    const transport = vi.fn<typeof fetch>(async () => catalogResponse({ data: [{ id: 'hy4' }, { id: 'deepseek-v4-pro' }] }))
    vi.stubGlobal('fetch', transport)
    const fetcher = createOfflineModelFetcher()
    const read = (baseUrl: string, adapterIdentity?: string) =>
      fetcher.fetchProviderCatalog('tencent_hunyuan', { apiKey: 'fixture', baseUrl, adapterIdentity })
    for (const host of [
      'tokenhub.tencentmaas.com', 'tokenhub-intl.tencentmaas.com', 'tokenhub.tencentmaas.cn', 'tokenhub-intl.tencentmaas.cn',
      'tokenhub.tencentcloudmaas.com', 'tokenhub-intl.tencentcloudmaas.com', 'tokenhub-us.tencentcloudmaas.com',
      'tokenhub.tencentcloudmaas.tech', 'tokenhub-intl.tencentcloudmaas.tech', 'tokenhub-us.tencentcloudmaas.tech',
    ]) {
      const baseUrl = `https://${host}/v1`
      expect(await read(baseUrl)).toMatchObject([{ id: 'hy4', supportsThinking: true, inputModalities: ['text', 'image'], contextWindow: 983_040 }])
      expect(catalogRequestUrl(transport.mock.calls.at(-1)![0]).href).toBe(`${baseUrl}/models`)
    }
    for (const [baseUrl, adapter] of [
      ['https://tokenhub-us.tencentmaas.com/v1'], ['https://tokenhub.tencentcloudmaas.cn/v1'],
      ['https://tokenhub-intl.tencentcloudmaas.com.example.org/v1'], ['https://tokenhub.tencentcloudmaas.com/proxy/v1'],
      ['http://tokenhub.tencentcloudmaas.com/v1'], ['https://tokenhub.tencentcloudmaas.com/v1', 'plugin'],
    ]) {
      const models = await read(baseUrl, adapter)
      expect(models).toMatchObject([{ id: 'hy4', supportsThinking: false }, { id: 'deepseek-v4-pro' }])
      expect(models[0]).not.toHaveProperty('inputModalities')
      expect(models[0]).not.toHaveProperty('contextWindow')
    }
  })

  it('keeps Hunyuan total, input and output budgets separate through dispatch and honors account limits and user overrides', async () => {
    const fetcher = createOfflineModelFetcher()
    const provider = 'tencent_hunyuan'
    const config = { apiKey: 'fixture', baseUrl: 'https://tokenhub.tencentmaas.com/v1' }
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => catalogResponse({ data: [{ id: 'hy3' }, { id: 'hy4' }, { id: 'hy4-flash' }] })))
    const rows = await fetcher.fetchProviderCatalog(provider, config)
    expect(rows).toMatchObject([
      { id: 'hy3', advertisedContextWindow: 262_144, contextWindow: 196_608, maxOutputTokens: 131_072, autoCompactTriggerTokens: 186_260 },
      { id: 'hy4', advertisedContextWindow: 1_048_576, contextWindow: 983_040, maxOutputTokens: 65_536, autoCompactTriggerTokens: 931_301 },
      { id: 'hy4-flash', advertisedContextWindow: 1_048_576, contextWindow: 983_040, maxOutputTokens: 65_536, autoCompactTriggerTokens: 931_301 },
    ])
    replaceMainContextCapabilitySnapshot({ 'api:tencent_hunyuan': fetcher.projectProviderCatalog(provider, config, rows) })
    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: provider, model: 'hy3' })!
    const route = { executionRoute, modelId: 'hy3', canonicalBaseUrl: config.baseUrl }
    expect(resolveMainDispatchContextWindowCapability(route)).toMatchObject({
      baseTokens: 262_144, tokens: 196_608, autoCompactTriggerTokens: 186_260, source: 'provider_catalog',
    })
    expect(resolveMainDispatchContextWindowCapability({ ...route, endpointScopedOverrides: { hy3: 128_000 } }))
      .toMatchObject({ tokens: 128_000, source: 'user_override' })

    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => catalogResponse({ data: [
      { id: 'hy3', model_info: { max_input_tokens: 120_000 } },
      { id: 'hy4', context_window: 100_000, max_output_tokens: 8_192 },
      { id: 'hy4-flash', effective_context_window_percent: 75 },
    ] })))
    expect(await fetcher.fetchProviderCatalog(provider, config)).toMatchObject([
      { id: 'hy3', advertisedContextWindow: 262_144, contextWindow: 120_000 },
      { id: 'hy4', advertisedContextWindow: 100_000, contextWindow: 95_000, maxOutputTokens: 8_192 },
      { id: 'hy4-flash', advertisedContextWindow: 1_048_576, contextWindow: 786_432 },
    ])
  })

  it('fills missing windows for exact official TokenHub models before applying saved endpoint selections', () => {
    const fetcher = createOfflineModelFetcher()
    const provider = 'tencent_hunyuan'
    const config = { apiKey: 'fixture', baseUrl: 'https://tokenhub.tencentmaas.com/v1' }
    const row: ModelEntry = { provider, id: 'hy3', displayName: 'hy3', supportsThinking: false, contextWindowStatus: 'unknown' }
    const project = (model: ModelEntry, overrides: ApiModelConfig = {}) =>
      fetcher.projectProviderCatalog(provider, { ...config, ...overrides }, [model])[0]
    const selection = { hy3: { mode: 'custom' as const, tokens: 262_144 } }
    expect(project(row)).toMatchObject({
      contextWindowStatus: 'known', contextWindowSource: 'provider_catalog', advertisedContextWindow: 262_144,
      contextWindow: 196_608, maxOutputTokens: 131_072, autoCompactTriggerTokens: 186_260,
    })
    const selected = project({ ...row, contextWindowSource: 'unknown' }, { contextWindowOverrides: selection })
    expect(selected).toMatchObject({ contextWindowSource: 'user_override', contextWindow: 196_608 })
    replaceMainContextCapabilitySnapshot({ 'api:tencent_hunyuan': [selected] })
    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: provider, model: row.id })!
    const route = { executionRoute, modelId: row.id, canonicalBaseUrl: config.baseUrl }
    expect(resolveMainDispatchContextWindowCapability({ ...route, endpointScopedOverrides: selection }).tokens).toBe(196_608)
    expect(resolveMainDispatchContextWindowCapability({ ...route, endpointScopedOverrides: { hy3: 128_000 } }).tokens).toBe(128_000)
    expect(resolveMainDispatchContextWindowCapability(route)).toMatchObject({ source: 'provider_catalog', tokens: 196_608 })
    expect(project({ ...row, id: 'hy4' }).contextWindow).toBe(983_040)
    expect(project({ ...row, contextWindowOptions: { maximumTokens: 64_000 } })).toMatchObject({
      advertisedContextWindow: 64_000, contextWindow: 60_800, autoCompactTriggerTokens: 57_600,
      contextWindowOptions: { maximumTokens: 64_000 },
    })
    for (const id of ['hy3-latest', 'vendor/hy3', 'hy5']) expect(project({ ...row, id }).contextWindow).toBeUndefined()
    for (const overrides of [{ baseUrl: 'https://relay.example/v1' }, { adapterIdentity: 'plugin' }, { apiKey: '' }, { oauthConfigured: true }]) {
      expect(project(row, overrides).contextWindow).toBeUndefined()
    }
    expect(row.contextWindowStatus).toBe('unknown')
  })

  it('corrects only the previous Hunyuan catalog estimates when refresh fails without rewriting saved rows', async () => {
    const fetcher = createOfflineModelFetcher()
    const provider = 'tencent_hunyuan'
    const config = { apiKey: 'fixture', baseUrl: 'https://tokenhub.tencentmaas.com/v1' }
    const hy3: ModelEntry = {
      provider, id: 'hy3', displayName: 'Hy3', supportsThinking: true, contextWindowSource: 'provider_catalog',
      advertisedContextWindow: 262_144, contextWindow: 249_036, autoCompactTriggerTokens: 235_929,
      contextWindowOptions: { defaultTokens: 262_144, maximumTokens: 262_144, defaultEffectiveTokens: 249_036,
        defaultAutoCompactTriggerTokens: 235_929, defaultSource: 'provider_catalog' },
    }
    const hy4: ModelEntry = {
      provider, id: 'hy4', displayName: 'Hy4', supportsThinking: true, contextWindowSource: 'provider_catalog',
      advertisedContextWindow: 1_048_576, contextWindow: 996_147, autoCompactTriggerTokens: 943_718,
    }
    const saved = [hy3, hy4, { ...hy4, id: 'hy4-flash' }]
    const write = vi.fn()
    const service = new ProviderModelCatalogService({
      fetchModels: async () => { throw new Error('offline') },
      projectModels: fetcher.projectProviderCatalog.bind(fetcher),
      storage: { read: () => ({ models: saved, updatedAt: 1 }), write },
    })
    const snapshot = await service.read(provider, [{ config }], { force: true })
    expect(snapshot.status).toBe('stale')
    expect(snapshot.models).toMatchObject([
      { id: 'hy3', contextWindow: 196_608, autoCompactTriggerTokens: 186_260,
        contextWindowOptions: { defaultEffectiveTokens: 196_608, defaultAutoCompactTriggerTokens: 186_260 } },
      { id: 'hy4', contextWindow: 983_040, autoCompactTriggerTokens: 931_301 },
      { id: 'hy4-flash', contextWindow: 983_040, autoCompactTriggerTokens: 931_301 },
    ])
    expect(write).not.toHaveBeenCalled()
    expect(hy3.contextWindow).toBe(249_036)
    const project = (row: ModelEntry, overrides: ApiModelConfig = {}) =>
      fetcher.projectProviderCatalog(provider, { ...config, ...overrides }, [row])[0]
    expect(project(hy3, { contextWindowOverrides: { hy3: 128_000 } })).toMatchObject({
      contextWindow: 128_000, contextWindowSource: 'user_override', contextWindowOptions: { defaultEffectiveTokens: 196_608 },
    })
    expect(project(hy3, { baseUrl: 'https://relay.example/v1' }).contextWindow).toBe(249_036)
    expect(project(hy3, { adapterIdentity: 'plugin' }).contextWindow).toBe(249_036)
    expect(project({ ...hy3, contextWindowSource: 'provider_metadata' }).contextWindow).toBe(249_036)
    expect(project({ ...hy3, contextWindowOptions: { ...hy3.contextWindowOptions, maximumTokens: 200_000 } }))
      .toMatchObject({ contextWindow: 196_608, contextWindowOptions: { maximumTokens: 200_000 } })
    expect(project({ ...hy3, contextWindow: 120_000 }).contextWindow).toBe(120_000)
    expect(project({ ...hy3, autoCompactTriggerTokens: 140_000 }).autoCompactTriggerTokens).toBe(140_000)
  })

  it.each(['qwen', 'zhipuai', 'minimax', 'volcengine'])('keeps custom %s endpoints on their own remote catalog', async (provider) => {
    const transport = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'custom-model' }] }))
    vi.stubGlobal('fetch', transport)
    const models = await createOfflineModelFetcher().fetchProviderCatalog(provider, { apiKey: 'fixture', baseUrl: 'http://localhost:8123/v1' })
    expect(catalogRequestUrl(transport.mock.calls[0][0]).href).toBe('http://localhost:8123/v1/models')
    expect(models).toEqual([expect.objectContaining({ id: 'custom-model', provider })])
    expect(models[0].catalogSource).toBeUndefined()
  })
})

describe('Google Vertex catalog projection and model catalog request lifetime', () => {
  const vertexBaseUrl = googleVertexBaseUrl('hbs-test')
  const providers = ['openai', 'anthropic', 'google', 'openai-codex', 'xai', 'qwen'] as const
  type Provider = typeof providers[number]

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  function payload(provider: Provider) {
    if (provider === 'anthropic') return { data: [{ id: 'claude-fixture', type: 'model', display_name: 'Fixture', created_at: '2026-11-07T00:00:00Z' }], has_more: false }
    if (provider === 'google') return { models: [{ name: 'models/gemini-fixture', supportedGenerationMethods: ['generateContent'] }] }
    if (provider === 'openai-codex') return { models: [{ id: 'gpt-fixture', visibility: 'list' }] }
    if (provider === 'qwen') return { success: true, output: { total: 1, page_no: 1, models: [{ model: 'qwen-fixture', provider: 'qwen', inference_provider: 'aliyun-bailian' }] } }
    return { object: 'list', data: [{ id: provider === 'xai' ? 'grok-4' : 'gpt-fixture' }] }
  }

  function configFor(provider: Provider, transport: typeof fetch): ApiModelConfig {
    if (provider === 'openai-codex') return { authenticatedFetch: transport, baseUrl: 'https://chatgpt.com/backend-api' }
    if (provider === 'google') return { apiKey: 'fixture-key' }
    return { apiKey: 'fixture-key', baseUrl: provider === 'qwen' ? 'https://space.cn-beijing.maas.aliyuncs.com/compatible-mode/v1' : 'https://catalog.example/v1' }
  }

  function delayedTransportFor(provider: Provider, delay: number) {
    let started!: () => void
    const ready = new Promise<void>(resolve => { started = resolve })
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init)
      started()
      return await new Promise<Response>((resolve, reject) => {
        const finish = setTimeout(() => { request.signal.removeEventListener('abort', abort); resolve(Response.json(payload(provider))) }, delay)
        const abort = () => { clearTimeout(finish); reject(request.signal.reason) }
        request.signal.addEventListener('abort', abort, { once: true })
        if (request.signal.aborted) abort()
      })
    })
    vi.stubGlobal('fetch', transport)
    return { transport, ready }
  }

  function delayedVertexFetch(delay: number) {
    return vi.fn<typeof fetch>(async (input, init) => {
      const request = new Request(input, init)
      return await new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => {
          request.signal.removeEventListener('abort', abort)
          if (request.url === 'https://oauth2.googleapis.com/token') resolve(Response.json({ access_token: 'fixture-token', expires_in: 3600 }))
          else if (request.url.endsWith(':countTokens')) resolve(Response.json({ totalTokens: 1 }))
          else resolve(Response.json({ publisherModels: [{ name: 'publishers/google/models/gemini-fixture' }] }))
        }, delay)
        const abort = () => { clearTimeout(timer); reject(request.signal.reason) }
        request.signal.addEventListener('abort', abort, { once: true })
        if (request.signal.aborted) abort()
      })
    })
  }

  it.each(['helium', 'hydrogen', 'neon', 'carbon', 'argon'])('arms native compaction from trusted Gemini 4 / Helium (%s) metadata before discovery', async name => {
    const id = name === 'helium' ? 'gemini-helium' : `gemini-4-${name}`
    const page = name === 'helium' ? 'helium' : `4-${name}`
    const fetcher = createOfflineModelFetcher()
    const [model] = fetcher.projectProviderCatalog('google-vertex', { baseUrl: vertexBaseUrl }, [{
      id: `google/${id}`, displayName: id, provider: 'google', supportsThinking: true, contextWindowStatus: 'unknown',
    }])
    expect(model).toMatchObject({
      advertisedContextWindow: 1_048_576,
      contextWindow: 996_147,
      autoCompactTriggerTokens: 943_718,
      maxOutputTokens: 65_536,
      contextWindowStatus: 'known',
      contextWindowSource: 'provider_catalog',
      catalogSourceUrl: `https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/${page}`,
    })
    for (const modelId of [id, `google/${id}`]) {
      const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'google-vertex', model: modelId })!
      expect(resolveMainDispatchContextWindowCapability({ executionRoute, modelId, canonicalBaseUrl: vertexBaseUrl })).toMatchObject({
        status: 'known', baseTokens: 1_048_576, tokens: 996_147, autoCompactTriggerTokens: 943_718, source: 'provider_catalog',
      })
      expect(resolveMainDispatchContextWindowCapability({ executionRoute, modelId, canonicalBaseUrl: 'https://relay.example/v1' })).toMatchObject({ status: 'unknown', tokens: 0 })
    }
    const googleRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: 'google', model: id })!
    expect(resolveMainDispatchContextWindowCapability({
      executionRoute: googleRoute,
      modelId: id,
      canonicalBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    })).toMatchObject({ status: 'known', baseTokens: 1_048_576, tokens: 996_147, autoCompactTriggerTokens: 943_718, source: 'provider_catalog' })

    if (name === 'helium') {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
        models: [{ name: 'models/gemini-helium', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1_048_576, outputTokenLimit: 65_536 }],
      })))
      const [studioHelium] = await fetcher.fetchProviderCatalog('google', { apiKey: 'fixture' })
      expect(studioHelium).toMatchObject({
        id: 'gemini-helium',
        supportsThinking: true,
        advertisedContextWindow: 1_048_576,
        contextWindow: 996_147,
        autoCompactTriggerTokens: 943_718,
        maxOutputTokens: 65_536,
      })
    }
  })

  it('projects documented Vertex input/output token limits and display names onto Gemini 4, Gemini 3, and TTS models while excluding relays', () => {
    const fetcher = createOfflineModelFetcher()
    const saved = ['gemini-3.8-flash-tts', 'gemini-4-argon', 'gemini-3.8-flash', 'gemini-3.1-pro-preview', 'gemini-3.5-transcribe'].map(id => ({
      id: `google/${id}`, displayName: id, provider: 'google', supportsThinking: false, contextWindowStatus: 'unknown' as const,
    }))
    const [tts, argon, flash38, pro31, transcribe] = fetcher.projectProviderCatalog('google-vertex', { baseUrl: vertexBaseUrl }, saved)
    expect(tts).toMatchObject({
      contextWindow: 8_192,
      contextWindowStatus: 'known',
      contextWindowSource: 'provider_catalog',
      contextWindowOptions: { defaultTokens: 8_192, defaultEffectiveTokens: 8_192, maximumTokens: 8_192 },
      catalogSourceUrl: 'https://docs.cloud.google.com/gemini-enterprise-agent-platform/models/gemini/3-8-flash-tts',
    })
    expect(argon).toMatchObject({ displayName: 'Gemini 4 Argon', contextWindow: 996_147, advertisedContextWindow: 1_048_576, contextWindowStatus: 'known' })
    expect(flash38).toMatchObject({
      displayName: 'Gemini 3.8 Flash',
      advertisedContextWindow: 1_048_576,
      contextWindow: 996_147,
      autoCompactTriggerTokens: 943_718,
      maxOutputTokens: 65_536,
      inputModalities: ['audio', 'image', 'pdf', 'text', 'video'],
      contextWindowStatus: 'known',
      contextWindowSource: 'provider_catalog',
    })
    expect(pro31).toMatchObject({
      displayName: 'Gemini 3.1 Pro Preview', advertisedContextWindow: 200_000, maxOutputTokens: 65_536, contextWindowStatus: 'known',
      contextWindowOptions: { defaultTokens: 1_048_576, maximumTokens: 1_048_576, longContextThresholdTokens: 200_000 },
    })
    expect(transcribe).toMatchObject({ contextWindowStatus: 'unknown' })
    expect(transcribe).not.toHaveProperty('contextWindow')
    expect(tts).not.toHaveProperty('catalogSource')
    expect(fetcher.projectProviderCatalog('google-vertex', { baseUrl: 'https://relay.example/v1' }, saved)[0]).not.toHaveProperty('contextWindow')
  })

  it.each(providers)('allows %s discovery to finish beyond the former five/ten-second deadlines', async provider => {
    vi.useFakeTimers()
    const { transport } = delayedTransportFor(provider, 10500)
    const pending = createOfflineModelFetcher().fetchProviderCatalog(provider, configFor(provider, transport))
    await vi.advanceTimersByTimeAsync(10501)
    expect(await pending).toHaveLength(1)
    expect(transport).toHaveBeenCalledOnce()
  })

  it.each(providers)('preserves caller cancellation through %s discovery', async provider => {
    const controller = new AbortController()
    const { transport, ready } = delayedTransportFor(provider, 10000)
    const pending = createOfflineModelFetcher().fetchProviderCatalog(provider, { ...configFor(provider, transport), request: { signal: controller.signal } })
    const checked = expect(pending).rejects.toThrow('Stopped')
    await ready
    controller.abort(new Error('Stopped'))
    await checked
    expect(transport).toHaveBeenCalledOnce()
  })

  it.each(['openai', 'anthropic', 'google'] as const)('preserves explicit %s deadlines', async provider => {
    vi.useFakeTimers()
    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('Explicit deadline', 'TimeoutError')), ms)
      return controller.signal
    })
    const { transport } = delayedTransportFor(provider, 100)
    const pending = createOfflineModelFetcher().fetchProviderCatalog(provider, { ...configFor(provider, transport), request: { timeoutMs: 25 } })
    const observed = pending.then(value => ({ value }), error => ({ error }))
    await vi.advanceTimersByTimeAsync(26)
    expect(await observed).toMatchObject({ error: { name: 'TimeoutError' } })
    expect(transport).toHaveBeenCalledOnce()
  })

  it.each(['openai', 'anthropic'] as const)('does not reintroduce the SDK buffered-body deadline through %s pagination', async provider => {
    vi.useFakeTimers()
    const transport = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
      start(controller) {
        setTimeout(() => { controller.enqueue(new TextEncoder().encode(JSON.stringify(payload(provider)))); controller.close() }, 610000)
      },
    }), { headers: { 'Content-Type': 'application/json' } }))
    vi.stubGlobal('fetch', transport)
    const pending = createOfflineModelFetcher().fetchProviderCatalog(provider, configFor(provider, transport))
    await vi.advanceTimersByTimeAsync(610001)
    expect(await pending).toHaveLength(1)
  })

  it('lets Vertex two-stage OAuth + publisher discovery finish without artificial deadlines and honors explicit connection-test deadlines', async () => {
    vi.useFakeTimers()
    const transport = delayedVertexFetch(10500)
    vi.stubGlobal('fetch', transport)
    const pending = createOfflineModelFetcher().fetchProviderCatalog('google-vertex', { apiKey: googleServiceAccountFixture.json, baseUrl: vertexBaseUrl })
    await vi.advanceTimersByTimeAsync(21001)
    expect((await pending).map(model => model.id)).toEqual(['google/gemini-fixture'])
    expect(transport).toHaveBeenCalledTimes(2)

    vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
      const controller = new AbortController()
      setTimeout(() => controller.abort(new DOMException('Explicit deadline', 'TimeoutError')), ms)
      return controller.signal
    })
    vi.stubGlobal('fetch', delayedVertexFetch(100))
    const service = new ProviderModelCatalogService({ fetchModels: async () => [] })
    const tested = service.testConnection('google-vertex', [{ config: { apiKey: 'fixture-key', baseUrl: vertexBaseUrl, request: { timeoutMs: 25 } }, defaultModel: 'google/gemini-fixture' }])
    await vi.advanceTimersByTimeAsync(26)
    expect(await tested).toMatchObject({ success: false, message: 'Explicit deadline' })
  })

  it.each(['authentication', 'model'] as const)('propagates caller cancellation during Vertex %s stage', async stage => {
    vi.useFakeTimers()
    const controller = new AbortController()
    const transport = delayedVertexFetch(100)
    vi.stubGlobal('fetch', transport)
    const pending = createOfflineModelFetcher().fetchProviderCatalog('google-vertex', {
      apiKey: googleServiceAccountFixture.json,
      baseUrl: vertexBaseUrl,
      request: { signal: controller.signal },
    })
    const checked = expect(pending).rejects.toThrow('User stopped')
    if (stage === 'model') await vi.advanceTimersByTimeAsync(101)
    controller.abort(new Error('User stopped'))
    await checked
    expect(transport).toHaveBeenCalledTimes(stage === 'model' ? 2 : 1)
  })
})
