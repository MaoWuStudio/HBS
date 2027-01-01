// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import { XAI_DEFAULT_BASE_URL } from '@shared/providers/providerDefaults'
import {
  clearMainContextCapabilitySnapshotForTest,
  replaceMainContextCapabilitySnapshot,
} from '../capabilities/main-context-capability-registry'
import {
  clearProviderStructuredToolsCapabilitiesForTest,
  configureProviderStructuredToolsCapabilityStore,
} from '../capabilities/provider-structured-tools-capability'
import { GoogleGenerateContentProvider } from '../google-generate-content/provider'
import { createResponsesHarnessModelRequest } from '../openai-responses/harness-model'
import { continuationScope } from '../openai-responses/harness-contract'
import { createProviderContinuation } from '../protocol/provider-continuation'
import { createTestHarnessModelRequest } from '../test-support'
import { createMaintainedModelCatalogSnapshot, parseMaintainedModelCatalog } from './maintained-model-catalog'
import { ModelFetcher, type ModelEntry } from './model-fetcher'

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

describe('ModelFetcher core discovery and projection', () => {
  beforeEach(() => {
    configureProviderStructuredToolsCapabilityStore(null)
  })

  afterEach(() => {
    clearMainContextCapabilitySnapshotForTest()
    clearProviderStructuredToolsCapabilitiesForTest()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it('uses the Kimi subscription endpoint and preserves its wire IDs and live context limits', async () => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(catalogResponse({ data: [
      { id: 'k3.2-flash' }, { id: 'k3.1-pro', context_window: 262144 },
    ] }))
    vi.stubGlobal('fetch', transport)
    const models = await createOfflineModelFetcher().fetchProviderCatalog('kimi_code', { apiKey: 'demo-key' })
    expect(catalogRequestUrl(transport.mock.calls[0][0]).href).toBe('https://api.kimi.com/coding/v1/models')
    expect(new Headers(transport.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer demo-key')
    expect(models).toMatchObject([
      { id: 'k3.2-flash', provider: 'kimi_code', supportsThinking: true, advertisedContextWindow: 1048576,
        contextWindowStatus: 'known', inputModalities: ['text', 'image', 'video'] },
      { id: 'k3.1-pro', advertisedContextWindow: 262144, contextWindow: 249036 },
    ])
    expect(models[0].catalogSource).not.toBe('official_reference')
  })

  it('offers only current subscription IDs when Kimi Code has no model inventory', async () => {
    vi.stubGlobal('fetch', vi.fn<typeof fetch>().mockResolvedValue(catalogResponse({ error: { message: 'Not Found' } }, 404)))
    const rows = await createOfflineModelFetcher().fetchProviderCatalog('kimi_code', { apiKey: 'fixture' })
    expect(rows.map(row => row.id)).toEqual(['k3.2-flash', 'k3.1-pro', 'k3.1-pro-highspeed', 'k3', 'k3-256k'])
    expect(rows.every(row => row.catalogSource === 'official_reference')).toBe(true)
  })

  it('distinguishes a missing plan inventory from a rejected subscription key', async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(catalogResponse({ error: { message: 'Not Found' } }, 404))
      .mockResolvedValueOnce(catalogResponse({ error: { message: 'Invalid Authentication' } }, 401))
    vi.stubGlobal('fetch', transport)
    const fetcher = createOfflineModelFetcher()
    const models = await fetcher.fetchProviderCatalog('qwen_token_plan', { apiKey: 'fixture' })
    expect(models[0]).toMatchObject({ id: 'qwen4-max', catalogSource: 'official_reference' })
    expect(catalogRequestUrl(transport.mock.calls[0][0]).hostname).toBe('token-plan.cn-beijing.maas.aliyuncs.com')
    await expect(fetcher.fetchProviderCatalog('kimi_code', { apiKey: 'fixture' })).rejects.toThrow('401')
    expect(transport).toHaveBeenCalledTimes(2)
  })

  it('uses the M Plan reference without probing the metered API', async () => {
    const transport = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', transport)
    const models = await createOfflineModelFetcher().fetchProviderCatalog('minimax_m_plan', { apiKey: 'fixture', messagesCatalog: true })
    expect(models[0]).toMatchObject({ id: 'MiniMax-M4', provider: 'minimax_m_plan', catalogSource: 'official_reference' })
    expect(transport).not.toHaveBeenCalled()
  })

  it.each([
    ['qwen_token_plan', 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'qwen4-max'],
    ['qwen_coding_plan', 'https://coding.dashscope.aliyuncs.com/v1', 'qwen3.7-plus'],
    ['volcengine_coding_plan', 'https://ark.cn-beijing.volces.com/api/coding/v3', 'doubao-seed-2.2-turbo'],
    ['tencent_token_plan', 'https://tokenhub.tencentmaas.com/plan/v3', 'hy4'],
    ['xiaomi_mimo_token_plan', 'https://token-plan-cn.xiaomimimo.com/v1', 'mimo-v2.6-flash'],
  ])('discovers %s without sending keys to the pay-as-you-go endpoint', async (provider, endpoint, id) => {
    const transport = vi.fn<typeof fetch>().mockResolvedValue(catalogResponse({ data: [{ id }] }))
    vi.stubGlobal('fetch', transport)
    const models = await createOfflineModelFetcher().fetchProviderCatalog(provider, { apiKey: 'subscriber' })
    expect(transport).toHaveBeenCalledOnce()
    expect(catalogRequestUrl(transport.mock.calls[0][0]).href).toBe(endpoint + '/models')
    expect(models).toMatchObject([{ provider, id }])
  })

  it('uses the public catalog only to supplement direct evidence and exact gateway capacity', () => {
    const snapshot = parseMaintainedModelCatalog(JSON.stringify({
      qwen: {
        models: {
          'qwen4-max': {
            limit: { context: 100000, output: 4096 },
            reasoning: true,
            tool_call: true,
            structured_output: true,
            cost: { input: 1.2 },
            modalities: { input: ['text', 'image'], output: ['text'] },
            reasoning_options: [{ type: 'effort', values: ['low', 'high', 'xhigh'] }],
          },
        },
      },
    }), { sourceUrl: 'https://models.dev/api.json', loadedAt: 123 })
    const fetcher = new ModelFetcher({ maintainedCatalog: { peek: () => snapshot, get: async () => snapshot } })
    const entry = { provider: 'qwen', id: 'qwen4-max', displayName: 'Qwen', supportsThinking: false }
    const official = fetcher.projectProviderCatalog('qwen', {}, [entry])[0]
    expect(official).toMatchObject({
      id: 'qwen4-max',
      displayName: 'Qwen',
      maxOutputTokens: 4096,
      advertisedContextWindow: 100000,
      inputModalities: ['image', 'text'],
      outputModalities: ['text'],
      supportsThinking: true,
      catalogHints: { tool_call: true, structured_output: true },
    })
    expect(official.catalogHints).not.toHaveProperty('cost')
    expect(official.catalogHints).not.toHaveProperty('reasoning_options')
    expect(official).not.toHaveProperty('reasoningCapability')
    expect(fetcher.projectProviderCatalog('qwen', {}, [
      { ...entry, declaredThinking: false, inputModalities: ['text'], maxOutputTokens: 12 },
    ])[0]).toMatchObject({ supportsThinking: false, inputModalities: ['text'], maxOutputTokens: 12 })

    const baseUrl = 'https://relay.example/v1'
    const gateway = (id: string, adapterIdentity?: string) => fetcher.projectProviderCatalog('relay', { baseUrl, adapterIdentity },
      [{ ...entry, id, provider: 'relay', displayName: 'Gateway model' }])[0]
    const namespaced = gateway('qwen/qwen4-max')
    expect(namespaced).toMatchObject({
      id: 'qwen/qwen4-max',
      displayName: 'Gateway model',
      maxOutputTokens: 4096,
      advertisedContextWindow: 100000,
      supportsThinking: false,
    })
    for (const field of ['catalogHints', 'reasoningCapability', 'inputModalities', 'modelVersion']) expect(namespaced).not.toHaveProperty(field)
    for (const id of ['vip', 'qwen4-max', 'random/qwen4-max', 'qwen/qwen4-max:free']) {
      expect(gateway(id)).not.toHaveProperty('maxOutputTokens')
    }
    expect(gateway('qwen/qwen4-max', 'plugin')).not.toHaveProperty('maxOutputTokens')
  })

  it('treats Gemini 4 inputTokenLimit as a unified context window with 5% reserve (matching Vertex AI)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      models: [{ name: 'models/gemini-4-hydrogen', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1_048_576 }],
    })))
    const fetcher = createOfflineModelFetcher()
    const models = await fetcher.fetchProviderCatalog('google', { apiKey: 'fixture' })
    expect(models[0]).toMatchObject({
      advertisedContextWindow: 1_048_576,
      contextWindow: 996_147,
      autoCompactTriggerTokens: 943_718,
      contextWindowSource: 'provider_metadata',
      contextWindowOptions: { defaultTokens: 1_048_576, defaultEffectiveTokens: 996_147, maximumTokens: 1_048_576 },
    })
    expect(fetcher.projectProviderCatalog('google', { contextWindowOverrides: { 'gemini-4-hydrogen': { mode: 'maximum' } } }, models)[0]).toMatchObject({
      contextWindow: 996_147, autoCompactTriggerTokens: models[0].autoCompactTriggerTokens,
    })
    expect(fetcher.projectProviderCatalog('google', { contextWindowOverrides: { 'gemini-4-hydrogen': { mode: 'custom', tokens: 500_000 } } }, models)[0].contextWindow).toBe(474_999)
  })

  it('gives explicit Gemini thinking metadata precedence over family and third-party hints', async () => {
    const id = 'gemini-4-hydrogen'
    const snapshot = parseMaintainedModelCatalog(JSON.stringify({
      google: { models: { [id]: { reasoning: true, limit: { context: 100000, output: 4096 } } } },
    }), { sourceUrl: 'https://models.dev/api.json', loadedAt: 123 })
    const fetcher = new ModelFetcher({ maintainedCatalog: { peek: () => snapshot, get: async () => snapshot } })
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      models: [
        { name: 'models/' + id, thinking: false, supportedGenerationMethods: ['generateContent'] },
        { name: 'models/custom', thinking: true, supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-4-neon', supportedGenerationMethods: ['generateContent'] },
      ],
    })))
    const models = await fetcher.fetchProviderCatalog('google', { apiKey: 'fixture' })
    const projected = fetcher.projectProviderCatalog('google', {}, models)
    expect(projected.find(m => m.id === id)).toMatchObject({
      supportsThinking: false,
      declaredThinking: false,
      reasoningCapability: { supportedTiers: [], supportsReasoningSummary: false },
      maxOutputTokens: 4096,
    })
    expect(projected.find(m => m.id === 'custom')).toMatchObject({ supportsThinking: true, declaredThinking: true })
    expect(projected.find(m => m.id === 'gemini-4-neon')).toMatchObject({ supportsThinking: true })
    replaceMainContextCapabilitySnapshot({ 'api:google': projected })
    const bodies: Array<Record<string, unknown>> = []
    const provider = new GoogleGenerateContentProvider({ provider: 'google', model: id, apiKey: 'fixture' }, async (_, init) => {
      bodies.push(await new Response(init?.body).json())
      return new Response('data: {"event_type":"error","error":{"code":403,"message":"stop"}}\n\n', { headers: { 'content-type': 'text/event-stream' } })
    })
    try {
      for (const modelId of [id, 'gemini-4-neon']) {
        const stream = provider.harnessModel.stream(createTestHarnessModelRequest({
          sessionId: 's',
          turnId: 't',
          modelId,
          systemPrompt: '',
          messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
          reasoning: { enabled: true, effort: 'high' },
          cacheHint: { key: 'k', stablePrefixMessageCount: 0 },
        }))
        for await (const event of stream) expect(event.type).toBe('error')
      }
      expect(bodies).toHaveLength(2)
      expect(bodies[0]).not.toHaveProperty('generation_config')
      expect(bodies[1]).toMatchObject({ generation_config: { thinking_level: 'high' } })
    } finally {
      provider.destroy()
    }
  })

  it('rejects an unaddressed custom catalog before invoking its transport', async () => {
    const transport = vi.fn<typeof fetch>(async () => catalogResponse({ data: [] }))
    vi.stubGlobal('fetch', transport)
    await expect(createOfflineModelFetcher().fetchProviderCatalog('named-relay', { apiKey: 'fixture-key' }))
      .rejects.toThrow('provider_endpoint_invalid')
    expect(transport).not.toHaveBeenCalled()
  })

  describe('xAI discovery', () => {
    it.each(['api', 'oauth'] as const)('keeps only upstream models when %s discovery succeeds', async (authType) => {
      const chat = { id: 'grok-4.7', display_name: 'Grok Latest', context_length: 500_000 }
      const transport = vi.fn<typeof fetch>(async () => catalogResponse(authType === 'api'
        ? { models: [chat, { id: 'grok-voice-3.0', output_modalities: ['audio'] }] }
        : { data: [chat, { id: 'grok-imagine-latest' }, { id: 'grok-voice-3.0' }] }))
      const bareFetch = authType === 'api' ? transport : vi.fn<typeof fetch>()
      vi.stubGlobal('fetch', bareFetch)
      const config = authType === 'api'
        ? { apiKey: 'xai-test-key', baseUrl: XAI_DEFAULT_BASE_URL }
        : { oauthConfigured: true, authenticatedFetch: transport, baseUrl: XAI_DEFAULT_BASE_URL }

      const models = await createOfflineModelFetcher().fetchProviderCatalog('xai', config)

      expect(models).toEqual([expect.objectContaining({ id: 'grok-4.7', displayName: 'Grok Latest' })])
      expect(transport).toHaveBeenCalledOnce()
      expect(transport.mock.calls[0][0]).toBe(`${XAI_DEFAULT_BASE_URL}/${authType === 'api' ? 'language-models' : 'models'}`)
      expect(new Headers(transport.mock.calls[0][1]?.headers).get('authorization')).toBe(authType === 'api' ? 'Bearer xai-test-key' : null)
      if (authType === 'oauth') expect(bareFetch).not.toHaveBeenCalled()
    })

    it.each(['api', 'oauth'] as const)('preserves a successful empty %s catalog without injecting fallback models', async (authType) => {
      const transport = vi.fn<typeof fetch>(async () => catalogResponse(authType === 'api' ? { models: [] } : { data: [] }))
      vi.stubGlobal('fetch', transport)
      const config = authType === 'api' ? { apiKey: 'xai-test-key' } : { oauthConfigured: true, authenticatedFetch: transport }
      const fetcher = createOfflineModelFetcher()

      await expect(fetcher.fetchProviderCatalog('xai', config)).resolves.toEqual([])
      expect((await fetcher.fetchAll({ xai: config })).xai).toBeUndefined()
    })

    it('uses Grok 5 Beta capabilities only for discovered enterprise models and respects account limits', async () => {
      const beta = { id: 'grok-5-beta', capabilities: { reasoning_effort: ['max', 'high', 'medium', 'low'], default_reasoning_effort: 'medium' } }
      const transport = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(catalogResponse({ models: [{ id: 'grok-4.7' }] }))
        .mockResolvedValueOnce(catalogResponse({ data: [beta] }))
        .mockResolvedValueOnce(catalogResponse({ models: [beta] }))
        .mockResolvedValueOnce(catalogResponse({ data: [] }))
        .mockResolvedValueOnce(catalogResponse({ models: [{ ...beta, context_length: 128_000 }] }))
      vi.stubGlobal('fetch', transport)
      const fetcher = createOfflineModelFetcher()
      const config = { apiKey: 'enterprise' }
      const basic = await fetcher.fetchProviderCatalog('xai', { apiKey: 'basic' })
      expect(basic.map(row => row.id)).toEqual(['grok-4.7'])
      const models = await fetcher.fetchProviderCatalog('xai', config)
      expect(models).toMatchObject([{
        id: beta.id, displayName: 'Grok 5 Beta', advertisedContextWindow: 576_000, contextWindow: 547_200,
        inputModalities: ['image', 'text'], supportsThinking: true,
        reasoningCapability: { supportedTiers: ['low', 'mid', 'high', 'max'], xaiAllowsOff: false,
          codexReasoningLevelByTier: { max: 'max', mid: 'medium' } },
      }])
      replaceMainContextCapabilitySnapshot({ 'api:xai': fetcher.projectProviderCatalog('xai', config, models) })
      const wire = (effort?: 'none' | 'low' | 'high' | 'max') => createResponsesHarnessModelRequest(
        { provider: 'xai', model: beta.id }, createTestHarnessModelRequest({
          modelId: beta.id,
          ...(effort && { reasoning: { enabled: effort !== 'none', effort } }),
        }))
      expect(wire().reasoning?.effort).toBe('medium')
      expect(wire('none').reasoning?.effort).toBe('low')
      for (const level of ['low', 'high', 'max'] as const) expect(wire(level).reasoning?.effort).toBe(level)
      const restricted = await fetcher.fetchProviderCatalog('xai_api', { apiKey: 'restricted' })
      expect(restricted[0]?.advertisedContextWindow).toBe(128_000)
      const saved = [{ id: beta.id, displayName: 'Beta', provider: 'xai_api', supportsThinking: true }]
      const project = (baseUrl?: string) => fetcher.projectProviderCatalog('xai_api', { ...config, baseUrl }, saved)
      expect(project()[0]).toMatchObject({
        advertisedContextWindow: 576_000, contextWindowIdentity: { endpointFingerprint: fingerprintProviderEndpoint(XAI_DEFAULT_BASE_URL) },
      })
      expect(project('https://relay.example/v1')[0]?.contextWindow).toBeUndefined()
      expect(fetcher.projectProviderCatalog('xai_api', config, [])).toEqual([])
    })

    it('uses Grok language membership and effort metadata, enriching only exact IDs from the general catalog', async () => {
      const transport = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(catalogResponse({
          models: [
            {
              id: 'latest',
              aliases: ['grok-4.3-latest'],
              input_modalities: ['text', 'image'],
              output_modalities: ['text'],
              capabilities: { reasoning_effort: ['medium', 'none', 'low'], default_reasoning_effort: 'low' },
            },
            { id: 'grok-4.3' },
            { id: 'grok-4.7', supports_reasoning: false },
            { id: 'fixed', capabilities: { reasoning_effort: [] } },
            { id: 'optional', capabilities: { reasoning_effort: ['none', 'medium', 'high'] } },
          ],
        }))
        .mockResolvedValueOnce(catalogResponse({
          data: [
            { id: 'latest', context_length: 131072, capabilities: { reasoning_effort: ['high'] } },
            { id: 'grok-4.3', context_length: 1000000, capabilities: { reasoning_effort: ['high', 'medium'] } },
            { id: 'grok-4.3-latest', context_length: 42 },
            { id: 'grok-voice-3.0' },
            { id: 'grok-4.6' },
          ],
        }))
      vi.stubGlobal('fetch', transport)
      const fetcher = createOfflineModelFetcher()
      const models = await fetcher.fetchProviderCatalog('xai', { apiKey: 'fixture' })
      expect(transport.mock.calls.map(([url]) => catalogRequestUrl(url).pathname)).toEqual(['/v1/language-models', '/v1/models'])
      expect(models).toMatchObject([
        { id: 'latest', aliases: ['grok-4.3-latest'], advertisedContextWindow: 131072, inputModalities: ['image', 'text'], reasoningCapability: { supportedTiers: ['low', 'mid'], xaiAllowsOff: true } },
        { id: 'grok-4.3', advertisedContextWindow: 1000000, reasoningCapability: { supportedTiers: ['mid', 'high'], xaiAllowsOff: false } },
        { id: 'grok-4.7', supportsThinking: false, declaredThinking: false, reasoningCapability: { supportedTiers: [] } },
        { id: 'fixed', reasoningCapability: { supportedTiers: [] } },
        { id: 'optional', reasoningCapability: { supportedTiers: ['mid', 'high'], xaiAllowsOff: true } },
      ])
      replaceMainContextCapabilitySnapshot({ 'api:xai': fetcher.projectProviderCatalog('xai', {}, models) })
      const wire = (modelId: string, effort?: 'none' | 'low' | 'xhigh', baseUrl?: string) =>
        createResponsesHarnessModelRequest({ provider: 'xai', model: modelId, baseUrl }, createTestHarnessModelRequest({
          sessionId: 'test',
          turnId: 'test',
          modelId,
          messages: [{ role: 'user', content: [{ type: 'text', text: 'test' }] }],
          cacheHint: { key: 'test', stablePrefixMessageCount: 0 },
          ...(effort && { reasoning: { enabled: effort !== 'none', effort } }),
        }))
      expect(wire('latest').reasoning).toBeUndefined()
      expect(wire('latest', 'none').reasoning?.effort).toBe('none')
      expect(wire('latest', 'xhigh').reasoning?.effort).toBe('medium')
      expect(wire('grok-4.3', 'none').reasoning?.effort).toBe('medium')
      expect(wire('grok-4.7', 'xhigh').reasoning).toBeUndefined()
      expect(wire('fixed', 'xhigh').reasoning).toBeUndefined()
      expect(wire('optional', 'low').reasoning?.effort).toBe('none')
      expect(wire('grok-4.7', 'xhigh', 'https://relay.example/v1').reasoning?.effort).toBe('xhigh')
    })

    it('keeps the language catalog if context enrichment fails and never falls back on a primary rejection', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const transport = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(catalogResponse({ models: [{ id: 'grok-4.7', input_modalities: ['image'] }] }))
        .mockResolvedValueOnce(catalogResponse({}, 503))
        .mockResolvedValueOnce(catalogResponse({}, 429))
      vi.stubGlobal('fetch', transport)
      await expect(createOfflineModelFetcher().fetchProviderCatalog('xai', { apiKey: 'a' })).resolves.toMatchObject([
        { id: 'grok-4.7', inputModalities: ['image'], contextWindowStatus: 'unknown' },
      ])
      await expect(createOfflineModelFetcher().fetchProviderCatalog('xai', { apiKey: 'b' })).rejects.toThrow('429')
      expect(transport).toHaveBeenCalledTimes(3)
    })

    it('uses the compatible models route for custom xAI channels without granting official reasoning metadata', async () => {
      const transport = vi.fn<typeof fetch>(async () => catalogResponse({
        data: [{ id: 'grok-4.7', capabilities: { reasoning_effort: ['none'] } }, { id: 'grok-voice-3.0' }],
      }))
      vi.stubGlobal('fetch', transport)
      const models = await createOfflineModelFetcher().fetchProviderCatalog('xai', { apiKey: 'fixture', baseUrl: 'https://relay.example/v1' })
      expect(transport).toHaveBeenCalledOnce()
      expect(transport.mock.calls[0][0]).toBe('https://relay.example/v1/models')
      expect(models.map(m => m.id)).toEqual(['grok-4.7'])
      expect(models[0]?.reasoningCapability).toBeUndefined()
    })

    it('reports transport failures and malformed catalogs to preview/test callers instead of claiming fallback success', async () => {
      const transport = vi.fn<typeof fetch>(async () => new Response('unauthorized', { status: 401 }))
      const fetcher = createOfflineModelFetcher()
      await expect(fetcher.fetchProviderCatalog('xai', { authenticatedFetch: transport, oauthConfigured: true })).rejects.toThrow('401')
      transport.mockResolvedValueOnce(new Response('{}', { headers: { 'content-type': 'application/json' } }))
      await expect(fetcher.fetchProviderCatalog('openai-codex', { authenticatedFetch: transport, oauthConfigured: true })).rejects.toThrow('Invalid ChatGPT')
      transport.mockResolvedValueOnce(new Response('{}', { headers: { 'content-type': 'application/json' } }))
      await expect(fetcher.fetchProviderCatalog('xai', { authenticatedFetch: transport, oauthConfigured: true })).rejects.toThrow('Invalid xAI')
    })

    it('calls the configured xAI model endpoint through the host-owned OAuth transport', async () => {
      const authenticatedFetch = vi.fn<typeof fetch>(async () => catalogResponse({
        data: [
          { id: 'grok-4.5', display_name: 'Grok Subscription Standard', context_window: 8_192, version: '2026-08-10', comp_hash: 'compaction-v7' },
          { id: 'grok-4-fast', display_name: 'Grok 4 Fast', effective_context_window: 828_000 },
          { id: 'grok-imagine-1' },
          { id: 'embedding-v1' },
        ],
      }))
      const bareFetch = vi.fn<typeof fetch>()
      vi.stubGlobal('fetch', bareFetch)

      const result = await createOfflineModelFetcher().fetchAll({
        xai: { oauthConfigured: true, authenticatedFetch, baseUrl: 'https://untrusted.example/v1' },
      })

      expect(authenticatedFetch).toHaveBeenCalledOnce()
      expect(bareFetch).not.toHaveBeenCalled()
      const [url, init] = authenticatedFetch.mock.calls[0]
      expect(url).toBe('https://untrusted.example/v1/models')
      expect(init?.headers).not.toHaveProperty('Authorization')
      expect(result.xai.map((model) => model.id)).toEqual(['grok-4.5', 'grok-4-fast'])
      expect(result.xai.every((model) => model.provider === 'xai')).toBe(true)
      expect(result.xai[0]).toMatchObject({
        displayName: 'Grok Subscription Standard',
        contextWindow: 7_782,
        advertisedContextWindow: 8_192,
        autoCompactTriggerTokens: 7_372,
        contextWindowSource: 'provider_metadata',
        contextWindowStatus: 'known',
        modelVersion: '2026-08-10',
        compactionCompatibilityId: 'compaction-v7',
      })
      expect(result.xai[1]).toMatchObject({
        contextWindow: 828_000,
        autoCompactTriggerTokens: 784_421,
        contextWindowSource: 'provider_metadata',
        contextWindowStatus: 'known',
      })
    })
  })

  describe('OpenAI-compatible and paginated discovery', () => {
    it('returns only the new DeepSeek models advertised by the channel and adds Flash vision only when undocumented', async () => {
      const fetchMock = vi.fn<typeof fetch>(async () => catalogResponse({
        object: 'list',
        data: [{ id: 'deepseek-v5', display_name: 'DeepSeek Latest' }],
      }))
      vi.stubGlobal('fetch', fetchMock)

      const models = await createOfflineModelFetcher().fetchProviderCatalog('deepseek', {
        apiKey: 'test-key',
        baseUrl: 'https://deepseek.example/v1',
      })
      expect(models).toEqual([expect.objectContaining({ id: 'deepseek-v5', displayName: 'DeepSeek Latest' })])
      expect(catalogRequestUrl(fetchMock.mock.calls[0][0]).href).toBe('https://deepseek.example/v1/models')

      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => catalogResponse({
        object: 'list',
        data: [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-flash', input_modalities: ['text'] }],
      })))
      const flashModels = await createOfflineModelFetcher().fetchProviderCatalog('deepseek', { apiKey: 'test-key' })
      expect(flashModels.find(model => model.id === 'deepseek-flash')?.inputModalities).toContain('image')
      expect(flashModels.find(model => model.id === 'deepseek-v4-flash')?.inputModalities).toEqual(['text'])
    })

    it.each([
      { provider: 'openai', id: 'gpt-5.5', names: { display_name: ' Channel Flagship ' } },
      { provider: 'deepseek', id: 'deepseek-v4-flash', names: { displayName: ' Channel Flagship ' } },
      { provider: 'google', id: 'gemini-custom', names: { display_name: '', displayName: ' Channel Flagship ' } },
      { provider: 'custom', id: 'gpt-5.5', names: { display_name: ' Channel Flagship ' } },
    ])('prefers upstream display names for $provider while retaining chat filtering', async ({ provider, id, names }) => {
      const fetchMock = vi.fn<typeof fetch>(async () => catalogResponse({
        object: 'list',
        data: [{ id, ...names }, { id: 'audio-model' }, { id: 'embedding-model' }],
      }))
      vi.stubGlobal('fetch', fetchMock)

      const models = await createOfflineModelFetcher().fetchProviderCatalog(provider, {
        apiKey: 'test-key',
        baseUrl: 'https://compatible.example/v1',
      })

      expect(models).toEqual([expect.objectContaining({ id, displayName: 'Channel Flagship' })])
      expect(fetchMock).toHaveBeenCalledOnce()
      expect(catalogRequestUrl(fetchMock.mock.calls[0][0]).href).toBe('https://compatible.example/v1/models')
    })

    it('excludes dedicated multimodal, video, and retired legacy models while admitting Gemini 3, Gemini 2.5, and rolling aliases', async () => {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => catalogResponse({
        object: 'list',
        data: [
          { id: 'gpt-6-luna', display_name: 'GPT-6 Luna' },
          { id: 'gpt-image-2.6-sunburst', display_name: 'GPT Image 2.6 Sunburst' },
          { id: 'sora-2', display_name: 'Sora 2' },
          { id: 'gemini-nano-banana-2.1', display_name: 'Nano Banana 2.1' },
          { id: 'gemini-decision-1', display_name: 'Gemini Decision 1' },
        ],
      })))
      expect((await createOfflineModelFetcher().fetchProviderCatalog('openai', { apiKey: 'test-key', baseUrl: 'https://api.openai.com/v1' })).map(m => m.id)).toEqual(['gpt-6-luna'])

      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => catalogResponse({
        models: [
          { name: 'models/gemini-4-carbon', displayName: 'Gemini 4 Carbon', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-3.8-flash', displayName: 'Gemini 3.8 Flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-2.5-pro', displayName: 'Gemini 2.5 Pro', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-flash-latest', displayName: 'Gemini Flash Latest', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-2.0-flash', displayName: 'Gemini 2.0 Flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-1.5-pro', displayName: 'Gemini 1.5 Pro', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-nano-banana-2.1', displayName: 'Gemini Nano Banana 2.1', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-3.1-flash-lite-image', displayName: 'Nano Banana 2 Lite', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-omni-1.2-flash', displayName: 'Gemini Omni 1.2 Flash', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/gemini-decision-1', displayName: 'Gemini Decision 1', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/imagen-3.0-generate-002', displayName: 'Imagen 3', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/veo-3.0-generate-001', displayName: 'Veo 3', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/medlm-medium', displayName: 'MedLM', supportedGenerationMethods: ['generateContent'] },
          { name: 'models/learnlm-2.0-flash-experimental', displayName: 'LearnLM', supportedGenerationMethods: ['generateContent'] },
        ],
      })))
      const googleNativeModels = await createOfflineModelFetcher().fetchProviderCatalog('google', { apiKey: 'test-key', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/' })
      expect(googleNativeModels.map((model) => ({ id: model.id, supportsThinking: model.supportsThinking }))).toEqual([
        { id: 'gemini-4-carbon', supportsThinking: true },
        { id: 'gemini-3.8-flash', supportsThinking: true },
        { id: 'gemini-2.5-pro', supportsThinking: true },
        { id: 'gemini-flash-latest', supportsThinking: true },
      ])

      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => catalogResponse({
        object: 'list',
        data: [
          { id: 'models/gemini-4-hydrogen', display_name: 'Gemini 4 Hydrogen' },
          { id: 'models/gemini-3.8-flash', display_name: 'Gemini 3.8 Flash' },
          { id: 'models/gemini-2.5-flash-lite', display_name: 'Gemini 2.5 Flash-Lite' },
          { id: 'models/gemini-2.0-flash', display_name: 'Gemini 2.0 Flash' },
          { id: 'models/gemini-nano-banana-2.1', display_name: 'Gemini Nano Banana 2.1' },
          { id: 'models/gemini-decision-1', display_name: 'Gemini Decision 1' },
        ],
      })))
      const googleRelayModels = await createOfflineModelFetcher().fetchProviderCatalog('google', { apiKey: 'test-key', baseUrl: 'https://relay.example.com/v1' })
      expect(googleRelayModels.map((model) => ({ id: model.id, supportsThinking: model.supportsThinking }))).toEqual([
        { id: 'models/gemini-4-hydrogen', supportsThinking: true },
        { id: 'models/gemini-3.8-flash', supportsThinking: true },
        { id: 'models/gemini-2.5-flash-lite', supportsThinking: true },
      ])
    })

    it('discovers custom Messages models at the configured gateway and retains its provider identity', async () => {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async input => {
        expect(catalogRequestUrl(input).href).toContain('https://tenant.example/route/v1/models')
        return catalogResponse({ data: [{ id: 'private-model', display_name: 'Model' }], has_more: false })
      }))
      const models = await createOfflineModelFetcher().fetchProviderCatalog('private-gateway', {
        apiKey: 'test-key',
        baseUrl: 'https://tenant.example/route/v1',
        messagesCatalog: true,
      })
      expect(models).toMatchObject([{ provider: 'private-gateway', id: 'private-model' }])
    })

    it('fills missing Claude 5.6 capacities on the official route only and respects smaller account limits', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => catalogResponse({ data: [
        { id: 'claude-sonnet-5-6' }, { id: 'claude-opus-5-6', max_input_tokens: 200_000, max_tokens: 32_000 },
      ], has_more: false })))
      const load = (baseUrl: string) => createOfflineModelFetcher().fetchProviderCatalog('anthropic', { apiKey: 'test-key', baseUrl })
      const official = await load('https://api.anthropic.com')
      expect(official.find(m => m.id === 'claude-sonnet-5-6')).toMatchObject({
        advertisedContextWindow: 1_000_000, supportsThinking: true, maxOutputTokens: 128_000,
      })
      expect(official.find(m => m.id === 'claude-opus-5-6')).toMatchObject({ contextWindow: 200_000, maxOutputTokens: 32_000 })
      const custom = await load('https://gateway.example')
      expect(custom.find(m => m.id === 'claude-sonnet-5-6')?.advertisedContextWindow).toBeUndefined()
    })

    it('uses Anthropic SDK pagination to collect every page and rejects if a later page fails', async () => {
      const requestedCursors: Array<string | null> = []
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
        const url = catalogRequestUrl(input)
        expect(url.origin + url.pathname).toBe('https://anthropic.example/v1/models')
        expect(url.searchParams.get('limit')).toBe('100')
        const cursor = url.searchParams.get('after_id')
        requestedCursors.push(cursor)
        const index = cursor === null ? 1 : cursor === 'cursor-one' ? 2 : 3
        return catalogResponse({
          data: [{ id: `claude-page-${index}`, display_name: `Claude Page ${index}`, capabilities: { thinking: { supported: index > 1 } }, max_input_tokens: index * 100_000 }],
          has_more: index < 3,
          first_id: `claude-page-${index}`,
          last_id: index === 1 ? 'cursor-one' : 'cursor-two',
        })
      }))

      const models = await createOfflineModelFetcher().fetchProviderCatalog('anthropic', { apiKey: 'test-key', baseUrl: 'https://anthropic.example' })
      expect(requestedCursors).toEqual([null, 'cursor-one', 'cursor-two'])
      expect(models.map(({ id, displayName, supportsThinking, contextWindow }) => ({ id, displayName, supportsThinking, contextWindow })))
        .toEqual([1, 2, 3].map(index => ({ id: `claude-page-${index}`, displayName: `Claude Page ${index}`, supportsThinking: index > 1, contextWindow: index * 100_000 })))

      const failLater = vi.fn<typeof fetch>(async (input) => catalogRequestUrl(input).searchParams.has('after_id')
        ? catalogResponse({ error: { type: 'invalid_request_error', message: 'Catalog page failed' } }, 400)
        : catalogResponse({ data: [{ id: 'claude-first' }], has_more: true, last_id: 'claude-first' }))
      vi.stubGlobal('fetch', failLater)
      await expect(createOfflineModelFetcher().fetchProviderCatalog('anthropic', { apiKey: 'test-key' })).rejects.toThrow('Catalog page failed')
      expect(failLater).toHaveBeenCalledTimes(2)
    })

    it('follows Gemini page tokens through empty pages and sends the API key in x-goog-api-key', async () => {
      const requestedTokens: Array<string | null> = []
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
        const request = new Request(input, init)
        const url = catalogRequestUrl(input)
        expect(url.origin + url.pathname).toBe('https://generativelanguage.googleapis.com/v1beta/models')
        expect(url.searchParams.get('key')).toBeNull()
        expect(request.headers.get('x-goog-api-key')).toBe('test&key')
        expect(url.searchParams.get('pageSize')).toBe('100')
        const token = url.searchParams.get('pageToken')
        requestedTokens.push(token)
        if (token === null) return catalogResponse({
          models: [
            { name: 'models/gemini-first', displayName: 'Gemini First', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/embedding-model', supportedGenerationMethods: ['embedContent'] },
          ],
          nextPageToken: 'page+/=&two',
        })
        if (token === 'page+/=&two') return catalogResponse({ models: [], nextPageToken: 'page-three' })
        return catalogResponse({ models: [{ name: 'models/gemini-last', displayName: 'Gemini Last', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 200_000 }] })
      }))

      const models = await createOfflineModelFetcher().fetchProviderCatalog('google', { apiKey: 'test&key' })
      expect(requestedTokens).toEqual([null, 'page+/=&two', 'page-three'])
      expect(models.map(model => model.id)).toEqual(['gemini-first', 'gemini-last'])
      expect(models[1]).toMatchObject({ displayName: 'Gemini Last', contextWindow: 200_000 })
    })

    it.each([
      { name: 'HTTP error', body: { error: 'Catalog page failed' }, status: 503, message: 'Gemini API 503' },
      { name: 'invalid payload', body: { models: {} }, status: 200, message: 'Invalid Gemini models response' },
      { name: 'invalid token', body: { models: [], nextPageToken: 7 }, status: 200, message: 'Invalid Gemini models' },
      { name: 'repeated token', body: { models: [], nextPageToken: 'next-page' }, status: 200, message: 'Gemini models pagination did not advance' },
    ])('rejects Gemini refresh on a later-page $name instead of returning a partial catalog', async ({ body, status, message }) => {
      const fetchMock = vi.fn<typeof fetch>()
        .mockResolvedValueOnce(catalogResponse({ models: [{ name: 'models/gemini-first', supportedGenerationMethods: ['generateContent'] }], nextPageToken: 'next-page' }))
        .mockResolvedValueOnce(catalogResponse(body, status))
      vi.stubGlobal('fetch', fetchMock)

      await expect(createOfflineModelFetcher().fetchProviderCatalog('google', { apiKey: 'test-key' })).rejects.toThrow(message)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it.each(['anthropic', 'google', 'deepseek'] as const)('accepts an empty successful %s catalog', async (provider) => {
      const fetchMock = vi.fn<typeof fetch>(async () => catalogResponse(
        provider === 'google'
          ? { models: [] }
          : provider === 'deepseek'
            ? { object: 'list', data: [] }
            : { data: [], has_more: false, first_id: null, last_id: null },
      ))
      vi.stubGlobal('fetch', fetchMock)

      await expect(createOfflineModelFetcher().fetchProviderCatalog(provider, { apiKey: 'test-key' })).resolves.toEqual([])
      expect(fetchMock).toHaveBeenCalledOnce()
    })

    it('lists a keyless local service without sending any credential, even with OPENAI_API_KEY set', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'sk-environment-must-not-leak')
      vi.stubEnv('OPENAI_ORG_ID', 'fixture-org')
      vi.stubEnv('OPENAI_PROJECT_ID', 'fixture-project')
      const fetchMock = vi.fn<typeof fetch>(async () => catalogResponse({
        object: 'list',
        data: [{ id: 'llama3.2:latest', object: 'model', created: 0, owned_by: 'library' }],
      }))
      vi.stubGlobal('fetch', fetchMock)
      try {
        const result = await createOfflineModelFetcher().fetchAll({
          'local-11434': { keyless: true, baseUrl: 'http://localhost:11434/v1' },
        })

        expect(result['api:local-11434']?.map((model) => model.id)).toEqual(['llama3.2:latest'])
        expect(fetchMock).toHaveBeenCalledOnce()
        const [input, init] = fetchMock.mock.calls[0]!
        expect(String(input)).toBe('http://localhost:11434/v1/models')
        expect(new Headers(init?.headers).has('openai-organization')).toBe(false)
        expect(new Headers(init?.headers).has('openai-project')).toBe(false)
        expect(new Headers(init?.headers).has('authorization')).toBe(false)
      } finally {
        vi.unstubAllEnvs()
      }
    })
  })

  describe('provider context metadata, route identity, maintained catalog, and relays', () => {
    it('distinguishes effective input limits from base windows across provider response shapes', async () => {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        if (url.startsWith('https://openrouter.example/v1/models')) return catalogResponse({ object: 'list', data: [{ id: 'openrouter-model', top_provider: { context_length: 131_072 } }] })
        if (url.startsWith('https://groq.example/openai/v1/models')) return catalogResponse({ object: 'list', data: [{ id: 'groq-model', capabilities: { limits: { context_window: 131_072 } } }] })
        if (url.startsWith('https://vllm.example/v1/models')) return catalogResponse({ object: 'list', data: [{ id: 'vllm-model', model_info: { max_model_len: 262_144 } }, { id: 'vllm-large-model', model_info: { max_context_length: 2_000_000_000 } }] })
        if (url.startsWith('https://anthropic.example/v1/models')) return catalogResponse({ data: [{ id: 'claude-test', display_name: 'Claude Test', type: 'model', created_at: '2026-08-24T00:00:00Z', capabilities: { limits: { max_input_tokens: 200_000 } } }], has_more: false, first_id: 'claude-test', last_id: 'claude-test' })
        if (url.startsWith('https://generativelanguage.googleapis.com/v1beta/models')) return catalogResponse({ models: [{ name: 'models/gemini-test', displayName: 'Gemini Test', supportedGenerationMethods: ['generateContent'], inputTokenLimit: 1_048_576 }] })
        throw new Error(`Unexpected models request: ${url}`)
      }))

      const result = await createOfflineModelFetcher().fetchAll({
        openrouter: { apiKey: 'configured', baseUrl: 'https://openrouter.example/v1' },
        groq: { apiKey: 'configured', baseUrl: 'https://groq.example/openai/v1' },
        vllm: { apiKey: 'configured', baseUrl: 'https://vllm.example/v1' },
        anthropic: { apiKey: 'configured', baseUrl: 'https://anthropic.example' },
        google: { apiKey: 'configured' },
      })

      expect(result['api:openrouter'][0]).toMatchObject({ contextWindow: 124_518, advertisedContextWindow: 131_072, autoCompactTriggerTokens: 117_964, contextWindowSource: 'provider_metadata' })
      expect(result['api:groq'][0]).toMatchObject({ contextWindow: 124_518, advertisedContextWindow: 131_072, autoCompactTriggerTokens: 117_964, contextWindowSource: 'provider_metadata' })
      expect(result['api:vllm'][0]).toMatchObject({ contextWindow: 249_036, advertisedContextWindow: 262_144, autoCompactTriggerTokens: 235_929, contextWindowSource: 'provider_metadata' })
      expect(result['api:vllm'][1]).toMatchObject({ contextWindow: 1_900_000_000, advertisedContextWindow: 2_000_000_000, autoCompactTriggerTokens: 1_800_000_000, contextWindowSource: 'provider_metadata' })
      expect(result['api:anthropic'][0]).toMatchObject({ contextWindow: 200_000, autoCompactTriggerTokens: 189_473, contextWindowSource: 'provider_metadata' })
      expect(result['api:anthropic'][0]).not.toHaveProperty('advertisedContextWindow')
      expect(result['api:google'][0]).toMatchObject({ contextWindow: 1_048_576, autoCompactTriggerTokens: 993_387, contextWindowSource: 'provider_metadata' })
      expect(result['api:google'][0]).not.toHaveProperty('advertisedContextWindow')
    })

    it('keeps a custom Google key on its configured OpenAI-compatible host', async () => {
      const requestedUrls: string[] = []
      const authorizations: Array<string | null> = []
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        requestedUrls.push(url)
        authorizations.push(new Headers(input instanceof Request ? input.headers : init?.headers).get('authorization'))
        return catalogResponse({ object: 'list', data: [{ id: 'gemini-custom', display_name: 'Gemini Custom', context_length: 2_000_000_000 }] })
      }))

      const result = await createOfflineModelFetcher().fetchAll({
        google: { apiKey: 'custom-google-key', baseUrl: 'https://google-gateway.example/v1' },
      })

      expect(requestedUrls).toEqual(['https://google-gateway.example/v1/models'])
      expect(requestedUrls[0]).not.toContain('generativelanguage.googleapis.com')
      expect(requestedUrls[0]).not.toContain('custom-google-key')
      expect(authorizations).toEqual(['Bearer custom-google-key'])
      expect(result['api:google'][0]).toMatchObject({ id: 'gemini-custom', provider: 'google', contextWindow: 1_900_000_000, advertisedContextWindow: 2_000_000_000, contextWindowSource: 'provider_metadata' })
    })

    it('projects long-context pricing on the official API without replacing the real maximum or the saved selection', () => {
      const fetcher = createOfflineModelFetcher()
      const id = 'gpt-6.1-terra'
      const models = [id, 'gpt-5.6-sol-2026-08-01', 'gpt-5.4-mini', 'gpt-6.1-terra-other'].map(model => ({
        id: model, provider: 'openai', displayName: model, supportsThinking: true,
        advertisedContextWindow: 1_050_000, contextWindow: 997_500, contextWindowSource: 'provider_metadata' as const,
        contextWindowOptions: { defaultTokens: 1_050_000, defaultEffectiveTokens: 997_500, maximumTokens: 1_050_000 },
      }))
      const project = (config = {}) => fetcher.projectProviderCatalog('openai', config, models)
      const defaults = project()
      expect(defaults.map(entry => entry.contextWindow)).toEqual([258_400, 258_400, 997_500, 997_500])
      expect(defaults[0]).toMatchObject({
        advertisedContextWindow: 272_000, autoCompactTriggerTokens: 244_800, contextWindowSource: 'provider_metadata',
        contextWindowOptions: { maximumTokens: 1_050_000, longContextThresholdTokens: 272_000 },
      })
      expect(project({ contextWindowOverrides: { [id]: { mode: 'maximum' } } })[0]).toMatchObject({
        contextWindow: 997_500, advertisedContextWindow: 1_050_000, contextWindowSource: 'user_override',
        contextWindowOptions: { selection: { mode: 'maximum' }, longContextThresholdTokens: 272_000 },
      })
      for (const config of [{ baseUrl: 'https://relay.example/v1' }, { productRoute: 'openai-codex' }, { adapterIdentity: 'adapter' }]) {
        expect(project(config)[0].contextWindow).toBe(997_500)
        const refreshed = fetcher.projectProviderCatalog('openai', config, defaults)[0]
        expect(refreshed.contextWindow).toBe(997_500)
        expect(refreshed.contextWindowOptions).not.toHaveProperty('longContextThresholdTokens')
      }
      expect(fetcher.projectProviderCatalog('openai-codex', {}, models)[0].contextWindow).toBe(997_500)
      expect(fetcher.projectProviderCatalog('openai', {}, [{ ...models[0], contextWindow: 121_600,
        contextWindowOptions: { defaultTokens: 128_000, maximumTokens: 1_050_000 } }])[0].contextWindow).toBe(121_600)
    })

    it('keeps Gemini input-only units and leaves flat-rate models alone', async () => {
      vi.stubGlobal('fetch', vi.fn(async () => catalogResponse({
        models: ['gemini-3.1-pro-preview', 'gemini-3.8-flash', 'gemini-4-carbon'].map(id => ({
          name: 'models/' + id, inputTokenLimit: 1_048_576, supportedGenerationMethods: ['generateContent'],
        })),
      })))
      const result = await createOfflineModelFetcher().fetchAll({ google: { apiKey: 'configured' } })
      // Gemini 4 reports a unified window. Its ordinary 5% reserve still applies.
      expect(result['api:google'].map(entry => entry.contextWindow)).toEqual([200_000, 1_048_576, 996_147])
      expect(result['api:google'][0].contextWindowOptions).toMatchObject({ longContextThresholdTokens: 200_000, maximumTokens: 1_048_576 })
    })

    it('keeps API and CLI catalogs separate when they map to the same provider', async () => {
      const fetcher = createOfflineModelFetcher()
      vi.spyOn(fetcher, 'fetchFromCliCache').mockResolvedValue([{ id: 'same-model', displayName: 'CLI model', supportsThinking: false, provider: 'anthropic', contextWindow: 8_000, contextWindowSource: 'provider_metadata' }])
      vi.spyOn(fetcher as unknown as { fetchFromApi: () => Promise<ModelEntry[]> }, 'fetchFromApi').mockResolvedValue([{ id: 'same-model', displayName: 'API model', supportsThinking: false, provider: 'anthropic', contextWindow: 32_000, contextWindowSource: 'provider_metadata' }])

      const result = await fetcher.fetchAll(
        { anthropic: { apiKey: 'configured', baseUrl: 'https://api.example/v1', productRoute: 'messages' } },
        [{ id: 'claude_code', installed: true, available: true, version: '1.2.3' }],
      )

      expect(result['cli:claude_code'][0]).toMatchObject({ displayName: 'CLI model', contextWindow: 8_000 })
      expect(result['api:anthropic'][0]).toMatchObject({ displayName: 'API model', contextWindow: 32_000 })
      expect(result.anthropic).toBe(result['api:anthropic'])
      expect(result['cli:claude_code'][0].contextWindowIdentity).not.toEqual(result['api:anthropic'][0].contextWindowIdentity)
    })

    it('keeps Provider input modalities ahead of exact maintained-catalog metadata', async () => {
      const snapshot = parseMaintainedModelCatalog(JSON.stringify({
        openai: {
          models: {
            'provider-declared': { limit: { context: 64_000 }, modalities: { input: ['text', 'image'] } },
            'maintained-declared': { limit: { context: 64_000 }, modalities: { input: ['text', 'image'] } },
            'modality-only': { modalities: { input: ['text', 'image'] } },
          },
        },
      }), { sourceUrl: 'https://models.dev/api.json', loadedAt: 123 })
      const fetcher = new ModelFetcher({ maintainedCatalog: { peek: vi.fn(() => snapshot), get: vi.fn(async () => snapshot) } })
      vi.spyOn(fetcher as unknown as { fetchFromApi: () => Promise<ModelEntry[]> }, 'fetchFromApi').mockResolvedValue([
        { id: 'provider-declared', displayName: 'Provider declared', supportsThinking: false, provider: 'openai', contextWindow: 32_000, contextWindowSource: 'provider_metadata', inputModalities: ['text'] },
        { id: 'maintained-declared', displayName: 'Maintained declared', supportsThinking: false, provider: 'openai', contextWindow: 32_000, contextWindowSource: 'provider_metadata' },
        { id: 'modality-only', displayName: 'Modality only', supportsThinking: false, provider: 'openai', contextWindowStatus: 'unknown' },
      ])

      const result = await fetcher.fetchAll({ openai: { apiKey: 'configured' } })
      expect(result['api:openai'].map((model) => model.inputModalities)).toEqual([['text'], ['image', 'text'], ['image', 'text']])
      expect(result['api:openai'][2]).toMatchObject({ contextWindowStatus: 'unknown' })
      expect(result['api:openai'][2]).not.toHaveProperty('contextWindow')
    })

    it('applies exact overrides after provider metadata and maintained catalogs', async () => {
      const snapshot = parseMaintainedModelCatalog(JSON.stringify({
        openai: {
          id: 'openai',
          models: {
            'route-window': { id: 'route-window', limit: { context: 1_000_000 } },
            'provider-window': { id: 'provider-window', limit: { context: 1_000_000 } },
            'maintained-window': { id: 'maintained-window', limit: { context: 128_000 } },
          },
        },
      }), { sourceUrl: 'https://models.dev/api.json', loadedAt: 123, etag: '"catalog-v1"' })
      const maintainedCatalog = { peek: vi.fn(() => snapshot), get: vi.fn(async () => snapshot) }
      const fetcher = new ModelFetcher({ maintainedCatalog })
      vi.spyOn(fetcher as unknown as { fetchFromApi: () => Promise<ModelEntry[]> }, 'fetchFromApi').mockResolvedValue([
        { id: 'route-window', displayName: 'Route window', supportsThinking: false, provider: 'openai', contextWindow: 32_000, contextWindowSource: 'provider_metadata' },
        { id: 'provider-window', displayName: 'Provider catalog window', supportsThinking: false, provider: 'openai', contextWindow: 64_000, contextWindowSource: 'provider_catalog' },
        { id: 'maintained-window', displayName: 'Maintained window', supportsThinking: false, provider: 'openai', contextWindowStatus: 'unknown' },
        { id: 'override-only', displayName: 'Override only', supportsThinking: false, provider: 'openai', contextWindowStatus: 'unknown' },
      ])

      const result = await fetcher.fetchAll({
        openai: {
          apiKey: 'configured',
          contextWindowOverrides: { 'provider-window': 828_000, 'maintained-window': 8_000, 'override-only': 8_000 },
        },
      })

      expect(result['api:openai'][0]).toMatchObject({ contextWindow: 32_000, contextWindowSource: 'provider_metadata' })
      expect(result['api:openai'][1]).toMatchObject({ contextWindow: 828_000, autoCompactTriggerTokens: 784_421, contextWindowSource: 'user_override' })
      expect(result['api:openai'][2]).toMatchObject({ contextWindow: 8_000, autoCompactTriggerTokens: 7_578, contextWindowSource: 'user_override' })
      expect(result['api:openai'][3]).toMatchObject({ contextWindow: 8_000, autoCompactTriggerTokens: 7_578, contextWindowSource: 'user_override' })
      expect(result['api:openai'].slice(1).map((model) => model.advertisedContextWindow)).toEqual([undefined, undefined, undefined])
      expect(maintainedCatalog.get).toHaveBeenCalledOnce()
    })

    it('does not project public API limits onto stateful CLI routes or custom compatible endpoints, and retains provider metadata on catalog error', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => {})
      const snapshot = parseMaintainedModelCatalog(JSON.stringify({
        openai: { id: 'openai', models: { 'cli-model': { id: 'cli-model', limit: { context: 32_000 } }, 'same-model': { id: 'same-model', limit: { context: 1_000_000 } } } },
      }), { sourceUrl: 'https://models.dev/api.json', loadedAt: 123 })
      const cliFetcher = new ModelFetcher({ maintainedCatalog: { peek: vi.fn(() => snapshot), get: vi.fn(async () => snapshot) } })
      vi.spyOn(cliFetcher, 'fetchFromCliCache').mockResolvedValue([{ id: 'cli-model', displayName: 'CLI model', supportsThinking: false, provider: 'openai', contextWindowStatus: 'unknown' }])
      const cliResult = await cliFetcher.fetchAll({}, [{ id: 'codex', installed: true, available: true }])
      expect(cliResult['cli:codex'][0]).toMatchObject({ contextWindowStatus: 'unknown' })
      expect(cliResult['cli:codex'][0].contextWindow).toBeUndefined()

      const customCatalog = { peek: vi.fn(() => snapshot), get: vi.fn(async () => snapshot) }
      const customFetcher = new ModelFetcher({ maintainedCatalog: customCatalog })
      vi.spyOn(customFetcher as unknown as { fetchFromApi: () => Promise<ModelEntry[]> }, 'fetchFromApi').mockResolvedValue([{ id: 'same-model', displayName: 'Same model', supportsThinking: false, provider: 'openai', contextWindowStatus: 'unknown' }])
      const customResult = await customFetcher.fetchAll({ openai: { apiKey: 'configured', baseUrl: 'https://small.example/v1', contextWindowOverrides: { 'same-model': 8_000 } } })
      expect(customResult['api:openai'][0]).toMatchObject({ contextWindow: 8_000, autoCompactTriggerTokens: 7_578, contextWindowSource: 'user_override' })
      expect(customResult['api:openai'][0]).not.toHaveProperty('advertisedContextWindow')
      expect(customCatalog.get).not.toHaveBeenCalled()

      const offlineFetcher = new ModelFetcher({ maintainedCatalog: { get: vi.fn(async () => { throw new Error('offline') }) } })
      vi.spyOn(offlineFetcher as unknown as { fetchFromApi: () => Promise<ModelEntry[]> }, 'fetchFromApi').mockResolvedValue([
        { id: 'known-route', displayName: 'Known route', supportsThinking: false, provider: 'openai', contextWindow: 32_000, contextWindowSource: 'provider_metadata' },
        { id: 'unknown-route', displayName: 'Unknown route', supportsThinking: false, provider: 'openai' },
      ])
      const offlineResult = await offlineFetcher.fetchAll({ openai: { apiKey: 'configured' } })
      expect(offlineResult['api:openai'][0]).toMatchObject({ contextWindow: 32_000, contextWindowSource: 'provider_metadata' })
      expect(offlineResult['api:openai'][1].contextWindow).toBeUndefined()
    })

    it('publishes cold maintained catalog enrichment asynchronously and removes stale values when dropped', async () => {
      const snapshot = parseMaintainedModelCatalog(JSON.stringify({
        openai: { id: 'openai', models: { 'provider-model': { id: 'provider-model', limit: { context: 32_000 } } } },
      }), { sourceUrl: 'https://models.dev/api.json', loadedAt: 123 })
      let resolveCold!: (value: typeof snapshot) => void
      const onColdUpdate = vi.fn()
      const coldFetcher = new ModelFetcher({
        maintainedCatalog: { peek: () => null, get: vi.fn(() => new Promise<typeof snapshot>((resolve) => { resolveCold = resolve })) },
        onMaintainedCatalogUpdate: onColdUpdate,
      })
      vi.spyOn(coldFetcher as unknown as { fetchFromApi: () => Promise<ModelEntry[]> }, 'fetchFromApi').mockResolvedValue([
        { id: 'provider-model', displayName: 'Provider model', supportsThinking: false, provider: 'openai', contextWindowStatus: 'unknown' },
      ])
      const initial = await coldFetcher.fetchAll({ openai: { apiKey: 'configured' } })
      expect(initial['api:openai'][0]).toMatchObject({ contextWindowStatus: 'unknown' })
      expect(onColdUpdate).not.toHaveBeenCalled()
      resolveCold(snapshot)
      await vi.waitFor(() => expect(onColdUpdate).toHaveBeenCalledOnce())
      const published = onColdUpdate.mock.calls[0][0] as Record<string, ModelEntry[]>
      expect(published['api:openai'][0]).toMatchObject({
        contextWindow: 30_400,
        advertisedContextWindow: 32_000,
        autoCompactTriggerTokens: 28_800,
        contextWindowSource: 'maintained_catalog',
        contextWindowCatalogIdentity: snapshot.identity,
      })
      expect(published.openai).toBe(published['api:openai'])

      const refreshedSnapshot = parseMaintainedModelCatalog(JSON.stringify({ openai: { id: 'openai', models: {} } }), { sourceUrl: 'https://models.dev/api.json', loadedAt: 456 })
      let resolveRefresh!: (value: typeof refreshedSnapshot) => void
      const onRefreshUpdate = vi.fn()
      const refreshFetcher = new ModelFetcher({
        maintainedCatalog: { peek: () => snapshot, get: vi.fn(() => new Promise<typeof refreshedSnapshot>((resolve) => { resolveRefresh = resolve })) },
        onMaintainedCatalogUpdate: onRefreshUpdate,
      })
      vi.spyOn(refreshFetcher as unknown as { fetchFromApi: () => Promise<ModelEntry[]> }, 'fetchFromApi').mockResolvedValue([
        { id: 'provider-model', displayName: 'Provider model', supportsThinking: false, provider: 'openai', contextWindowStatus: 'unknown' },
      ])
      const warm = await refreshFetcher.fetchAll({ openai: { apiKey: 'configured' } })
      expect(warm['api:openai'][0]).toMatchObject({ contextWindow: 30_400, contextWindowSource: 'maintained_catalog' })
      resolveRefresh(refreshedSnapshot)
      await vi.waitFor(() => expect(onRefreshUpdate).toHaveBeenCalledOnce())
      const cleared = onRefreshUpdate.mock.calls[0][0] as Record<string, ModelEntry[]>
      expect(cleared['api:openai'][0]).toMatchObject({ contextWindowStatus: 'unknown' })
      expect(cleared['api:openai'][0]).not.toHaveProperty('contextWindow')
      expect(cleared['api:openai'][0]).not.toHaveProperty('contextWindowCatalogIdentity')
    })

    it('honors explicit Codex effort-update support for the same endpoint and model, falling back only when missing', async () => {
      const fetcher = createOfflineModelFetcher()
      const provider = 'openai-codex'
      const authenticatedFetch = async () => catalogResponse({ models: [
        { slug: 'gpt-6.1-terra', visibility: 'list', context_window: 272000, supports_reasoning_effort_updates: false },
        { slug: 'future-model', visibility: 'list', supports_reasoning_effort_updates: true },
        { slug: 'gpt-6-sol', visibility: 'list', supports_reasoning_effort_updates: 'false' },
        { slug: 'gpt-6-pro', visibility: 'list', supports_reasoning_effort_updates: true },
        { slug: 'gpt-5.6', visibility: 'list' },
      ] })
      const config = { oauthConfigured: true, authenticatedFetch }
      const rows = await fetcher.fetchProviderCatalog(provider, config)
      expect(rows.map(m => m.codexReasoningEffortUpdates)).toEqual([false, true, undefined, true, undefined])
      replaceMainContextCapabilitySnapshot({ 'api:openai-codex': fetcher.projectProviderCatalog(provider, config, rows) })
      function second(modelId: string, baseUrl?: string) {
        const route = { provider, model: modelId, baseUrl }
        const first = createTestHarnessModelRequest({ modelId, reasoning: { enabled: true, effort: 'low' } })
        const scope = continuationScope(route, modelId)
        let continuation = createProviderContinuation(scope, {})
        createResponsesHarnessModelRequest(route, first, state => {
          if (state) continuation = createProviderContinuation(scope, { reasoningReplay: state })
        })
        return createResponsesHarnessModelRequest(route, createTestHarnessModelRequest({
          modelId, turnId: 'two', reasoning: { enabled: true, effort: 'high' },
          messages: [...first.messages, { role: 'assistant', content: [{ type: 'text', text: 'Answer' }], providerContinuation: continuation },
            { role: 'user', content: [{ type: 'text', text: 'Next' }] }],
        }))
      }
      for (const id of ['gpt-6.1-terra', 'gpt-5.6', 'gpt-6-pro']) {
        expect(second(id).reasoning?.effort).toBe('high')
        expect(second(id).input).not.toContainEqual(expect.objectContaining({ type: 'configuration_update' }))
      }
      for (const wire of [second('future-model'), second('gpt-6-sol'), second('gpt-6.1-terra', 'https://api.openai.com/v1')]) {
        expect(wire.reasoning?.effort).toBe('low')
        expect(wire.input).toContainEqual({ type: 'configuration_update', reasoning: { effort: 'high' } })
      }
      expect(second('future-model', 'https://api.openai.com/v1').reasoning?.effort).toBe('high')
      const relay = await fetcher.fetchProviderCatalog(provider, { ...config, baseUrl: 'https://relay.example/v1' })
      expect(relay.every(m => m.codexReasoningEffortUpdates === undefined)).toBe(true)
    })

    it('loads Codex subscription catalogs dynamically, isolates login identities, and bypasses cache on force', async () => {
      let calls = 0
      const authenticatedFetch = vi.fn<typeof fetch>(async () => catalogResponse({
        models: [
          {
            slug: ++calls === 1 ? 'gpt-6-astra' : 'gpt-5.6-sol',
            display_name: calls === 1 ? 'GPT-6 Astra' : 'GPT-5.6-Sol',
            visibility: 'list',
            context_window: 272_000,
            supports_reasoning_summary_parameter: true,
            supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }, { effort: 'max' }, { effort: 'ultra' }],
          },
          { slug: 'codex-auto-review', display_name: 'Codex Auto Review', visibility: 'hide', context_window: 272_000 },
        ],
      }))
      const bareFetch = vi.fn<typeof fetch>()
      vi.stubGlobal('fetch', bareFetch)

      const fetcher = createOfflineModelFetcher()
      const config = { oauthConfigured: true, authenticatedFetch, credentialIdentity: 'account-a', baseUrl: 'https://chatgpt.com/backend-api' }
      const first = await fetcher.fetchAll({ 'openai-codex': config })
      expect(bareFetch).not.toHaveBeenCalled()
      const [url, init] = authenticatedFetch.mock.calls[0]
      expect(String(url)).toBe('https://chatgpt.com/backend-api/codex/models?client_version=0.177.3')
      expect(init?.headers).toEqual({ Accept: 'application/json' })
      expect(first['openai-codex']).toEqual([expect.objectContaining({
        id: 'gpt-6-astra',
        displayName: 'GPT-6 Astra',
        provider: 'openai-codex',
        contextWindow: 258_400,
        advertisedContextWindow: 272_000,
        autoCompactTriggerTokens: 244_800,
        contextWindowSource: 'provider_metadata',
        supportsThinking: true,
        reasoningCapability: expect.objectContaining({
          source: 'provider_metadata',
          supportedTiers: ['low', 'mid', 'high', 'xhigh', 'max'],
          codexReasoningLevelByTier: { low: 'low', mid: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
          supportsReasoningSummary: true,
        }),
      })])

      // Cache hit within TTL for same identity, isolated for second identity, bypassed on force
      expect((await fetcher.fetchAll({ 'openai-codex': { ...config, authenticatedFetch: vi.fn() } }))['openai-codex']).toEqual(first['openai-codex'])
      const second = await fetcher.fetchAll({ 'openai-codex': { ...config, credentialIdentity: 'account-b' } })
      expect(second['openai-codex'][0].id).toBe('gpt-5.6-sol')
      await fetcher.fetchAll({ 'openai-codex': config }, undefined, { force: true })
      expect(authenticatedFetch).toHaveBeenCalledTimes(3)
    })

    it('captures releaseDate from OpenAI created timestamps and enriches Gemini models from the maintained catalog', async () => {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input) => {
        const url = String(input)
        const host = new URL(url).hostname
        if (host === 'api.openai.com') return catalogResponse({ object: 'list', data: [{ id: 'gpt-6.2-sol', object: 'model', created: 1795478400 }, { id: 'o3', object: 'model', created: 1744761600 }] })
        if (host === 'generativelanguage.googleapis.com') return catalogResponse({ models: [{ name: 'models/gemini-4-argon', displayName: 'Gemini 4 Argon', inputTokenLimit: 1_048_576, supportedGenerationMethods: ['generateContent'] }] })
        throw new Error(`Unexpected url: ${url}`)
      }))
      const maintainedSnapshot = createMaintainedModelCatalogSnapshot([
        { providerId: 'google', modelId: 'gemini-4-argon', contextWindow: 1_048_576, releaseDate: '2026-10-13', modelVersion: '2026-10-15' },
      ], { sourceUrl: 'https://models.dev/api.json', identity: 'models-dev:test', loadedAt: 1_700_000_000_000 })

      const fetcher = new ModelFetcher({ maintainedCatalog: { peek: () => maintainedSnapshot, get: async () => maintainedSnapshot } })
      const result = await fetcher.fetchAll({
        openai: { apiKey: 'sk-test', baseUrl: 'https://api.openai.com/v1' },
        google: { apiKey: 'AIza-test' },
      })

      expect(result['api:openai']).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'gpt-6.2-sol', releaseDate: '2026-11-24T00:00:00.000Z' }),
        expect.objectContaining({ id: 'o3', releaseDate: '2025-04-16T00:00:00.000Z' }),
      ]))
      expect(result['api:google']).toEqual([expect.objectContaining({ id: 'gemini-4-argon', displayName: 'Gemini 4 Argon', releaseDate: '2026-10-13' })])
    })

    it('emits empty supportedTiers when Anthropic /v1/models explicitly reports thinking.supported === false', async () => {
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({
        data: [{ id: 'claude-non-thinking-test', display_name: 'Claude Non-Thinking', max_input_tokens: 200_000, max_tokens: 8_192, capabilities: { thinking: { supported: false }, effort: { supported: false } } }],
        has_more: false,
      })))
      const models = await createOfflineModelFetcher().fetchProviderCatalog('anthropic', { apiKey: 'test-key' })
      expect(models).toEqual([expect.objectContaining({
        id: 'claude-non-thinking-test',
        supportsThinking: false,
        reasoningCapability: { source: 'provider_metadata', supportedTiers: [] },
      })])
    })

    it('discovers models on custom google_generate_content relays and parses relay context/vision fields', async () => {
      const requestedUrls: string[] = []
      const requestedKeys: Array<string | null> = []
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
        requestedUrls.push(url)
        requestedKeys.push(new Headers(init?.headers).get('x-goog-api-key'))
        if (url === 'https://gemini-relay.example.com/v1beta/models') {
          return Response.json({
            models: [
              { name: 'models/gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-4-argon', displayName: 'Gemini 4 Argon' },
              { name: 'models/gemini-embedding-001', supportedGenerationMethods: ['embedContent'] },
            ],
          })
        }
        if (url === 'https://opencode.ai/zen/v1/models') {
          return Response.json({ data: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { id: 'gemini-3.8-flash-tts', name: 'Gemini TTS' }] })
        }
        if (url === 'https://self-hosted.example/v1/models') {
          return Response.json({
            data: [
              { id: 'relay-model-a', limit: { context: 200_000, output: 16_000 }, architecture: { input_modalities: ['text', 'image'] } },
              { id: 'relay-model-b', model_info: { max_input_tokens: 128_000, supports_vision: true } },
            ],
          })
        }
        throw new Error(`Unexpected url: ${url}`)
      }))
      const fetcher = createOfflineModelFetcher()

      expect(await fetcher.fetchProviderCatalog('my-gemini-relay', { apiKey: 'relay-key-1', baseUrl: 'https://gemini-relay.example.com/v1beta/openai/', googleCatalog: true })).toEqual([
        expect.objectContaining({ id: 'gemini-4-hydrogen', provider: 'my-gemini-relay', supportsThinking: true }),
        expect.objectContaining({ id: 'gemini-4-argon', provider: 'my-gemini-relay', supportsThinking: true }),
      ])
      expect(await fetcher.fetchProviderCatalog('opencode', { apiKey: 'relay-key-2', baseUrl: 'https://opencode.ai/zen/v1', googleCatalog: true })).toEqual([
        expect.objectContaining({ id: 'gemini-4-neon', provider: 'opencode', supportsThinking: true }),
      ])
      expect(requestedUrls).toEqual(['https://gemini-relay.example.com/v1beta/models', 'https://opencode.ai/zen/v1/models'])
      expect(requestedKeys).toEqual(['relay-key-1', 'relay-key-2'])

      const relayModels = await fetcher.fetchProviderCatalog('self-hosted-relay', { apiKey: 'relay-key', baseUrl: 'https://self-hosted.example/v1' })
      expect(relayModels).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'relay-model-a', contextWindow: 190_000, advertisedContextWindow: 200_000, contextWindowSource: 'provider_metadata', inputModalities: ['image', 'text'] }),
        expect.objectContaining({ id: 'relay-model-b', contextWindow: 128_000, contextWindowSource: 'provider_metadata', inputModalities: ['image', 'text'] }),
      ]))
    })
  })
})
