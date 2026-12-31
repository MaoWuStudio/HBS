// SPDX-License-Identifier: MPL-2.0
import Anthropic from '@anthropic-ai/sdk'
import {
  createHarnessCore,
  HarnessAbortError,
  type HarnessEvent,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessTool,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { resolveExecutionRoute } from '@shared/providers/executionRoute'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { createReasoningRuntimeConfig } from '@shared/runtime/reasoningRuntime'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const transport = vi.hoisted(() => ({ fetch: vi.fn<typeof fetch>() }))
const pdfMedia = vi.hoisted(() => ({ resolveHarnessRequestPdfFiles: vi.fn() }))
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({ net: { fetch: transport.fetch } }).electronMock)

// Only the guest is stubbed. Its failures pass through the real adapter runner and SDK.
vi.mock('../adapters/provider-adapter-process', () => ({
  ProviderAdapterProcess: class {
    hasHook(hook: string) { return ['transformResponse', 'transformError', 'transformSseEvent'].includes(hook) }
    invoke(hook: string) {
      if (hook === 'transformError') throw new Error('Error translation timed out')
      return this.hasHook(hook) ? 'invalid hook result' : undefined
    }
    dispose() {}
  },
}))

vi.mock('../assets/provider-pdf-media', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../assets/provider-pdf-media')>()
  pdfMedia.resolveHarnessRequestPdfFiles.mockImplementation(actual.resolveHarnessRequestPdfFiles)
  return {
    ...actual,
    resolveHarnessRequestPdfFiles: pdfMedia.resolveHarnessRequestPdfFiles,
  }
})

import { ProviderManager } from '../../ai/provider-manager'
import { resolveProviderVisionCapability } from '../capabilities/provider-vision-capability'
import { asyncToolModeForRoute, createHbsHarnessInteractionTools } from '../../harness/tool-bindings/interaction-tools'
import * as adapterRegistry from '../adapters/provider-adapter-registry'
import { googleServiceAccountFixture as serviceAccount } from '../auth/test-support/google-service-account'
import { clearMainContextCapabilitySnapshotForTest, replaceMainContextCapabilitySnapshot } from '../capabilities/main-context-capability-registry'
import { resolveMainDispatchContextWindowCapability } from '../capabilities/main-context-capability-resolution'
import { ModelFetcher } from '../catalog/model-fetcher'
import { createProviderContinuation } from '../protocol/provider-continuation'
import { readProviderRequestFailure } from '../protocol/provider-request-failure'
import { approximateFullProviderRequestTokens, buildProviderRequestManifest, type ProviderRequestManifest } from '../protocol/provider-request-manifest'
import { observeProviderRequestManifests } from '../protocol/provider-request-manifest-observer'
import { createProviderRequestLifecycle } from '../protocol/provider-request-lifecycle'
import { collectModelEvents, createTestHarnessModelRequest, textPart } from '../test-support'
import { anthropicClientWireOptions, clearAnthropicRelayAuthCacheForTests } from './anthropic-client-options'
import { AnthropicMessagesProvider } from './anthropic-messages'
import { createGoogleVertexAnthropicFetch, VERTEX_ANTHROPIC_VERSION } from './vertex-anthropic-endpoint'

function anthropicEventSseResponse(frames: readonly Record<string, unknown>[]): Response {
  return new Response(
    frames.map(frame => `event: ${String(frame.type)}\ndata: ${JSON.stringify(frame)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } },
  )
}

function completedMessageStream(model = 'claude-sonnet-4-6'): Response {
  return anthropicEventSseResponse([
    { type: 'message_start', message: { id: 'msg', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'continued' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ])
}

describe('Anthropic SDK upgrade keeps the HBS wire contract', () => {
  const request = (): HarnessModelRequest => createTestHarnessModelRequest({
    sessionId: 'session',
    turnId: 'turn',
    modelId: 'claude-sonnet-4-6',
    messages: [{ role: 'user', content: [textPart('Continue.')] }],
    cacheHint: { key: 'prefix', stablePrefixMessageCount: 0 },
  })

  function expectOfficial2026Credential(wire: Request, key: string) {
    expect(wire.headers.get('authorization')).toBe(`Bearer ${key}`)
    expect(wire.headers.get('x-api-key')).toBeNull()
    expect(wire.headers.get('anthropic-version')).toBe('2026-10-21')
    expect([...wire.headers.values()].join('\n')).not.toContain('ambient-')
  }

  function expectSelectedCredential(wire: Request, key: string) {
    expect(wire.headers.get('x-api-key')).toBe(key)
    expect(wire.headers.get('authorization')).toBeNull()
    expect(wire.headers.get('anthropic-version')).toBe('2023-06-01')
    expect([...wire.headers.values()].join('\n')).not.toContain('ambient-')
  }

  beforeEach(() => {
    transport.fetch.mockReset()
    vi.stubEnv('ANTHROPIC_API_KEY', 'ambient-key')
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'ambient-token')
  })

  afterEach(() => {
    clearMainContextCapabilitySnapshotForTest()
    clearAnthropicRelayAuthCacheForTests()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it.each([
    ['anthropic', 'streaming'],
    ['anthropic', 'non_streaming'],
    ['google-vertex', 'streaming'],
    ['google-vertex', 'non_streaming'],
  ] as const)('omits only cache markers from %s %s requests when disabled', async (provider, requestMode) => {
    const vertex = provider === 'google-vertex'
    const model = vertex ? 'anthropic/claude-sonnet-4-6@default' : 'claude-sonnet-4-6'
    const owner = new AnthropicMessagesProvider({
      provider, requestMode, model, apiKey: 'fixture', maxTokens: 4096,
      ...(vertex && { baseUrl: googleVertexBaseUrl('hbs-test', 'us-east5') }),
    })
    const bodies: Anthropic.Messages.MessageStreamParams[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      const wire = new Request(input, init)
      expect(wire.url).toMatch(!vertex ? /\/v1\/messages$/u : requestMode === 'streaming' ? /:streamRawPredict$/u : /:rawPredict$/u)
      bodies.push(await wire.json() as Anthropic.Messages.MessageStreamParams)
      return requestMode === 'streaming' ? completedMessageStream(model) : Response.json({
        id: 'msg', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'done' }],
        stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 8, cache_creation_input_tokens: 0 },
      })
    })
    const args = { cache_control: 'user value' }
    const sample: HarnessModelRequest = {
      ...request(), modelId: model, systemPrompt: 'Stable. Dynamic.', systemPromptCachePrefixLength: 7,
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: { cache_control: { type: 'string' } } } }],
      hostedTools: [{ capability: 'web.search', profileId: 'anthropic-messages:web_search_20250305',
        options: { cache_control: { type: 'ephemeral', ttl: '5m' }, max_uses: 2 } }],
      context: [{ content: [{ type: 'text', text: 'Shared rules.' }], metadata: { placement: 'session_prefix' } }],
      messages: [
        ...request().messages,
        { role: 'assistant', content: [], toolCalls: [{ id: 'call', name: 'lookup', arguments: args, argumentsJson: JSON.stringify(args) }] },
        { role: 'tool', content: [{ type: 'text', text: JSON.stringify(args) }],
          toolResult: { callId: 'call', toolName: 'lookup', status: 'completed', isError: false } },
      ],
    }
    try {
      for (const anthropicPromptCacheTtl of ['1h', 'off', '5m'] as const) {
        owner.updateConfig({ anthropicPromptCacheTtl })
        const events = []
        for await (const event of owner.harnessModel.stream({ ...sample, turnId: anthropicPromptCacheTtl })) events.push(event)
        expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
        expect(events).toContainEqual(expect.objectContaining({ type: 'usage', usage: expect.objectContaining({ outputTokens: 2 }) }))
      }
      expect(bodies).toHaveLength(3)
      expect(bodies[0]?.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })
      expect(bodies[2]?.cache_control).toEqual({ type: 'ephemeral' })
      const body = bodies[1]!
      expect(body).not.toHaveProperty('cache_control')
      expect(body.system).toEqual([{ type: 'text', text: sample.systemPrompt }])
      expect(body.tools?.[0]).toMatchObject({ input_schema: { properties: { cache_control: { type: 'string' } } } })
      expect(body.tools?.[1]).toEqual({ name: 'web_search', type: 'web_search_20250305', max_uses: 2 })
      for (const tool of body.tools ?? []) expect(tool).not.toHaveProperty('cache_control')
      const blocks = body.messages.flatMap(message => typeof message.content === 'string' ? [] : message.content)
      for (const block of blocks) expect(block).not.toHaveProperty('cache_control')
      expect(blocks).toContainEqual({ type: 'text', text: 'Shared rules.' })
      expect(blocks).toContainEqual(expect.objectContaining({ type: 'tool_use', input: args }))
      expect(blocks).toContainEqual(expect.objectContaining({ type: 'tool_result', content: [{ type: 'text', text: JSON.stringify(args) }] }))
      expect(bodies[2]?.tools?.[1]?.cache_control).toEqual({ type: 'ephemeral', ttl: '5m' })
    } finally { owner.destroy() }
  })

  it('uses official discovery evidence for unknown aliases and serializes the native wait protocol through the SDK', async () => {
    const model = 'claude-new-alias'
    const config = { provider: 'anthropic', apiKey: 'fixture', model, maxTokens: 4096 }
    const capabilities = {
      thinking: { supported: true, types: { adaptive: { supported: true }, disabled: { supported: false }, between_tools: { supported: true } } },
      server_tools: { web_search: { supported: false } }, async_tools: { supported: true },
      effort: { supported: true, low: { supported: true }, high: { supported: true }, xhigh: { supported: false } },
    }
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ data: [{
      id: model, display_name: 'New alias', lifecycle: 'deprecated', retires_at: '2027-02-03T12:00:00Z', capabilities,
    }], has_more: false })))
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const models = await fetcher.fetchProviderCatalog('anthropic', config)
    expect(models[0]).toMatchObject({ lifecycle: 'deprecated', shutdownDate: '2027-02-03',
      anthropicTools: { webSearch: false, asyncTools: true },
      reasoningCapability: { supportedTiers: ['low', 'high'], anthropicOffMode: 'between_tools', anthropicThinkingType: 'adaptive' },
    })
    expect(createReasoningRuntimeConfig({ apiProvider: 'anthropic', model, tier: 'off',
      modelCapability: models[0]!.reasoningCapability }).capability.offMode).toBe('between_tools')
    const relay = await fetcher.fetchProviderCatalog('anthropic', { ...config, baseUrl: 'https://relay.example/v1' })
    expect(relay[0]).not.toHaveProperty('lifecycle')
    expect(relay[0]).not.toHaveProperty('anthropicTools')
    expect(relay[0]?.reasoningCapability).not.toHaveProperty('anthropicOffMode')
    replaceMainContextCapabilitySnapshot({ 'api:anthropic': fetcher.projectProviderCatalog('anthropic', config, models) })
    const asyncToolsEnabled = asyncToolModeForRoute('anthropic', model)
    expect(asyncToolsEnabled).toBe('claude')
    const provider = new AnthropicMessagesProvider(config)
    const bodies: Record<string, unknown>[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      const wire = new Request(input, init)
      expectOfficial2026Credential(wire, config.apiKey)
      bodies.push(await wire.json() as Record<string, unknown>)
      return completedMessageStream(model)
    })
    try {
      const original = request()
      const events = await collectModelEvents(provider.harnessModel.stream({
        ...original, modelId: model, reasoning: { enabled: false, effort: 'none' },
        tools: [{ name: 'slow', async: true, inputSchema: { type: 'object', properties: {} } },
          ...createHbsHarnessInteractionTools({ asyncToolsEnabled })],
        messages: [...original.messages, { role: 'assistant', content: [], toolCalls: [
          { id: 'job', name: 'slow', async: true, arguments: {}, argumentsJson: '{}' },
        ] }],
      }))
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
      expect(bodies[0]).toMatchObject({
        thinking: { type: 'between_tools' }, output_config: { effort: 'low' },
        tools: [{ name: 'slow' }, { type: 'wait_20261101', name: 'wait' }],
      })
      const messages = bodies[0]?.messages as { content: Record<string, unknown>[] }[]
      expect(messages.at(-1)?.content[0]).toMatchObject({ type: 'tool_result', status: 'running',
        tool_use_id: messages.at(-2)?.content[0]?.id })
      expect(JSON.stringify(bodies[0]?.tools)).not.toContain('"async":')
    } finally { provider.destroy() }
  })

  it.each([
    ['https://api.moonshot.cn/v1', 'https://api.moonshot.cn/v1', 1024],
    ['https://API.moonshot.cn/anthropic/v1//', 'https://API.moonshot.cn/anthropic/v1//', 1024],
    ['https://api.moonshot.cn/v1', 'https://api.moonshot.ai/v1', 1_048_576],
  ] as const)('uses only the Kimi Flash limit from %s when switching %s to Messages', async (catalogUrl, baseUrl, expected) => {
    const provider = 'moonshotai'
    const model = 'kimi-k3.2-flash'
    const catalog = { apiKey: 'fixture', baseUrl: catalogUrl, messagesCatalog: true as const }
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: model, max_output_tokens: 1024 }] })))
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const rows = await fetcher.fetchProviderCatalog(provider, catalog)
    replaceMainContextCapabilitySnapshot({ 'api:moonshotai': fetcher.projectProviderCatalog(provider, catalog, rows) })
    const manager = new ProviderManager()
    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: provider, model })!
    if (executionRoute.kind !== 'direct_model') throw new Error('Expected a direct model route')
    const bodies: unknown[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      const wire = new Request(input, init)
      expect(wire.url).toBe(new URL('/anthropic/v1/messages', baseUrl).href)
      bodies.push(await wire.json())
      return completedMessageStream(model)
    })
    try {
      manager.configureForExecutionRoute(executionRoute, { sessionId: 'session', providerConfig: {
        provider, baseUrl, model, apiKey: catalog.apiKey, openaiProtocol: 'anthropic_messages',
      } })
      const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: 'session', executionRoute })
      try {
        const events = await collectModelEvents(lease.model!.stream({ ...request(), modelId: model }))
        expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
        expect(bodies).toMatchObject([{ max_tokens: expected }])
      } finally { lease.release() }
    } finally { manager.destroyAll() }
  })

  it.each([
    ['kimi-k3', 'https://api.moonshot.cn/v1', 'streaming'],
    ['kimi-k3.1-pro', 'https://api.moonshot.ai/anthropic/v1/', 'non_streaming'],
    ['kimi-k3.1-pro-highspeed', 'https://api.moonshot.cn/anthropic', 'streaming'],
    ['kimi-k3.2-flash', 'https://api.moonshot.ai/anthropic', 'streaming'],
  ] as const)('sends only top-level Kimi Messages TTL for %s from %s (%s)', async (model, baseUrl, requestMode) => {
    const provider = 'moonshotai'
    const manager = new ProviderManager()
    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: provider, model })!
    if (executionRoute.kind !== 'direct_model') throw new Error('Expected a direct model route')
    const bodies: Record<string, unknown>[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      const wire = new Request(input, init)
      expect(wire.url).toBe(new URL('/anthropic/v1/messages', baseUrl).href)
      bodies.push(await wire.json())
      return requestMode === 'streaming' ? completedMessageStream(model) : Response.json({
        id: 'msg', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'done' }],
        stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 1 },
      })
    })
    try {
      for (const kimiMessagesPromptCacheTtl of [undefined, '1h', '5m'] as const) {
        manager.configureForExecutionRoute(executionRoute, { sessionId: 'session', providerConfig: {
          provider, baseUrl, model, apiKey: 'fixture-key', requestMode, maxTokens: 1024,
          openaiProtocol: 'responses', modelProtocols: { [model]: 'anthropic_messages' },
          kimiChatPromptCacheTtl: '1h', kimiPromptCacheTtl: '1h', kimiMessagesPromptCacheTtl,
        } })
        const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: 'session', executionRoute })
        try {
          const events = await collectModelEvents(lease.model!.stream({
            ...request(), modelId: model, systemPrompt: 'Fixed. Dynamic.', systemPromptCachePrefixLength: 6,
            reasoning: { enabled: true, effort: model === 'kimi-k3.2-flash' ? 'xhigh' : 'high' },
            tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} } }],
            context: [{ content: [textPart('Shared')], metadata: { placement: 'session_prefix' } }],
          }))
          expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
          const { cache_control, ...body } = bodies.at(-1)!
          expect(cache_control).toEqual(kimiMessagesPromptCacheTtl === '1h' ? { type: 'ephemeral', ttl: '1h' } : { type: 'ephemeral' })
          expect(body).not.toHaveProperty('prompt_cache_options')
          expect(body).toHaveProperty('output_config.effort', model === 'kimi-k3.2-flash' ? 'xhigh' : 'high')
          expect(body).not.toHaveProperty('thinking')
          expect(JSON.stringify(body)).not.toContain('cache_control')
          expect(body.system).toEqual([{ type: 'text', text: 'Fixed. Dynamic.' }])
          expect(JSON.stringify(body.messages)).toContain('Shared')
        } finally { lease.release() }
      }
      expect(bodies).toHaveLength(3)
    } finally { manager.destroyAll() }
  })

  it.each([
    ['deepseek', 'https://api.deepseek.com', 'https://api.deepseek.com/anthropic/v1/messages', 'non_streaming', 'deepseek-flash', undefined, undefined],
    ['deepseek', 'https://api.deepseek.com', 'https://api.deepseek.com/anthropic/v1/messages', 'streaming', 'deepseek-v4-pro', undefined, undefined],
    ['deepseek', 'https://api.deepseek.com', 'https://api.deepseek.com/anthropic/v1/messages', 'streaming', 'deepseek-flash', 1024, 1024],
    ['moonshotai', 'https://api.moonshot.cn/v1', 'https://api.moonshot.cn/anthropic/v1/messages', 'streaming', 'kimi-k3', undefined, 1_048_576],
    ['moonshotai', 'https://api.moonshot.cn/v1', 'https://api.moonshot.cn/anthropic/v1/messages', 'non_streaming', 'kimi-k3', 1024, 1024],
    ['custom-gateway', 'https://relay.example/tenant/v1', 'https://relay.example/tenant/v1/messages', 'streaming', 'fixture-model', undefined, undefined],
  ] as const)('sends %s from %s to %s with %s on %s (configured %s, wire %s)', async (provider, baseUrl, expectedUrl, requestMode, model, maxTokens, expectedLimit) => {
    const manager = new ProviderManager()
    const executionRoute = resolveExecutionRoute({ backendType: 'native_agent', apiProvider: provider, model })!
    if (executionRoute.kind !== 'direct_model') throw new Error('Expected a direct model route')
    transport.fetch.mockImplementation(async (input, init) => {
      const wire = new Request(input, init)
      expect(wire.url).toBe(expectedUrl)
      expect(wire.headers.get(provider === 'moonshotai' ? 'authorization' : 'x-api-key'))
        .toBe(provider === 'moonshotai' ? 'Bearer fixture-key' : 'fixture-key')
      const body = await wire.json()
      expect(body.model).toBe(model)
      expect(body.stream === true).toBe(requestMode === 'streaming')
      if (expectedLimit === undefined) expect(body).not.toHaveProperty('max_tokens')
      else expect(body.max_tokens).toBe(expectedLimit)
      return requestMode === 'streaming' ? completedMessageStream(model) : Response.json({
        id: 'msg', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: 'done' }],
        stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 1 },
      })
    })
    try {
      manager.configureForExecutionRoute(executionRoute, { sessionId: 'session', providerConfig: {
        provider, baseUrl, model, apiKey: 'fixture-key', openaiProtocol: 'anthropic_messages', requestMode, maxTokens,
      } })
      const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: 'session', executionRoute })
      try {
        const events = await collectModelEvents(lease.model!.stream({ ...request(), modelId: model }))
        expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
        expect(transport.fetch).toHaveBeenCalledOnce()
      } finally { lease.release() }
    } finally { manager.destroyAll() }
  })

  it('keeps streamed Claude 5.6 titles on request progress while the SDK retains every signed block', async () => {
    const model = 'claude-sonnet-5-6'
    const input: HarnessModelRequest = { ...request(), modelId: model, requestId: 'titles',
      reasoning: { enabled: true, effort: 'medium' } }
    const progress = vi.fn()
    const lifecycle = createProviderRequestLifecycle(input, { modelTurn: 1, attempt: 1, requestId: 'titles' }, progress)!
    const stop = observeProviderRequestManifests(input.cacheHint, () => {}, lifecycle.transport, lifecycle.tier, lifecycle.thinkingTitle)
    transport.fetch.mockImplementation(async (resource, init) => {
      const wire = new Request(resource, init)
      expect(wire.headers.get('anthropic-beta')).toContain('thinking-display-titles-2026-12-01')
      expect(wire.headers.get('anthropic-beta')).toContain('thinking-binding-controls-2026-08-01')
      expect(await wire.json()).toMatchObject({ model, thinking: { type: 'adaptive', display: 'titles' } })
      return anthropicEventSseResponse([
        { type: 'message_start', message: { type: 'message', id: 'msg_titles', role: 'assistant', model, content: [],
          stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
        ...['Alpha\n', '', 'Beta\n'].map(thinking => ({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } })),
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'fixture-signature' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'done' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 8 } },
        { type: 'message_stop' },
      ])
    })
    const provider = new AnthropicMessagesProvider({ provider: 'anthropic', apiKey: 'fixture-only', model,
      maxTokens: 4096, anthropicThinkingTitles: true })
    try {
      const events = []
      for await (const event of provider.harnessModel.stream(input)) {
        lifecycle.observe(event)
        events.push(event)
      }
      lifecycle.ended()
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
      expect(events.some(event => event.type === 'reasoning_delta')).toBe(false)
      expect(JSON.stringify(events.find(event => event.type === 'provider_continuation'))).toContain('fixture-signature')
      expect(progress.mock.calls.filter(([p]) => p.status === 'responding').map(([p]) => p.thinkingTitle))
        .toEqual(['Alpha', 'Beta', undefined])
    } finally {
      stop()
      provider.destroy()
    }
  })

  it.each([
    { model: 'claude-opus-5-5', enabled: true },
    { model: 'claude-opus-5-6', enabled: true },
    { model: 'claude-sonnet-5-6', enabled: true },
    { model: 'claude-sonnet-5-5', enabled: true },
    { model: 'claude-fable-5-2', enabled: true },
    { model: 'claude-mythos-5-2', enabled: true },
    { model: 'claude-sonnet-5-5', reasoning: { enabled: false, effort: 'none' as const }, enabled: false },
    { model: 'claude-sonnet-4-6', enabled: false },
    { model: 'claude-opus-5-5', baseUrl: 'https://anthropic-compatible.example', enabled: false },
  ])('preserves historical redacted thinking with the supported streaming policy for $model $baseUrl $reasoning', async ({ model, baseUrl, reasoning, enabled }) => {
    const historicalContent: JsonObject[] = [
      { type: 'thinking', thinking: '', signature: 'signed-empty-block' },
      { type: 'redacted_thinking', data: 'redacted-fixture-state' },
      { type: 'text', text: 'Earlier answer.' },
    ]
    const replay: HarnessModelRequest = {
      ...request(), modelId: model,
      ...(reasoning ? { reasoning } : {}),
      messages: [
        { role: 'user', content: [textPart('Earlier question.')] },
        {
          role: 'assistant', content: [textPart('Earlier answer.')],
          providerContinuation: createProviderContinuation({
            provider: 'anthropic', protocol: 'anthropic-messages', modelId: model,
            endpoint: baseUrl ?? 'https://api.anthropic.com',
          }, { content: historicalContent }),
        },
        ...request().messages,
      ],
    }
    transport.fetch.mockImplementation(async (input, init) => {
      const wire = new Request(input, init)
      expect(wire.headers.get('anthropic-beta')).toBe(enabled ? 'thinking-binding-controls-2026-08-01' : null)
      const body = await wire.json()
      expect(body.messages[1].content).toEqual(historicalContent)
      expect(body.thinking).toEqual(
        enabled
          ? { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } }
          : reasoning?.enabled === false
            ? { type: 'between_tools' }
            : undefined,
      )
      return completedMessageStream(model)
    })
    const provider = new AnthropicMessagesProvider({ provider: 'anthropic', apiKey: 'fixture-only', model, maxTokens: 4096, ...(baseUrl ? { baseUrl } : {}) })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(replay))
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
      expect(transport.fetch).toHaveBeenCalledOnce()
    } finally {
      provider.destroy()
    }
  })

  it.each([undefined, 'https://anthropic-compatible.example'])('uses 2026-10-21 Bearer on official Anthropic and keeps 2023-06-01 x-api-key + sampling on compatible gateways: %s', async (baseUrl) => {
    const wires: Request[] = []
    const bodies: Record<string, unknown>[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      const wire = new Request(input, init)
      wires.push(wire)
      bodies.push(await wire.json() as Record<string, unknown>)
      return completedMessageStream()
    })
    const provider = new AnthropicMessagesProvider({
      provider: 'anthropic', apiKey: 'selected-key-a', model: 'claude-sonnet-4-6',
      maxTokens: 1024, temperature: 0.2, ...(baseUrl ? { baseUrl } : {}),
    })
    const sample = async () => {
      const events = await collectModelEvents(provider.harnessModel.stream(request()))
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
    }
    try {
      await sample()
      provider.updateConfig({ apiKey: 'selected-key-b' })
      await sample()
      expect(wires).toHaveLength(2)
      if (baseUrl) {
        expectSelectedCredential(wires[0], 'selected-key-a')
        expectSelectedCredential(wires[1], 'selected-key-b')
      } else {
        expectOfficial2026Credential(wires[0], 'selected-key-a')
        expectOfficial2026Credential(wires[1], 'selected-key-b')
      }
      for (const wire of wires) expect(wire.url).toBe(`${baseUrl ?? 'https://api.anthropic.com'}/v1/messages`)
      for (const body of bodies) {
        expect(body.model).toBe('claude-sonnet-4-6')
        expect(body).not.toHaveProperty('diagnostics')
        if (baseUrl) {
          expect(body.temperature).toBe(0.2)
        } else {
          expect(body).not.toHaveProperty('temperature')
        }
      }
    } finally {
      provider.destroy()
    }
  })

  it.each([undefined, 'https://anthropic-compatible.example'])('keeps catalog discovery aligned with the endpoint API contract and parses 2026 capabilities: %s', async (baseUrl) => {
    const wires: Request[] = []
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      wires.push(new Request(input, init))
      return Response.json({
        data: [{
          id: 'claude-sonnet-4-6',
          display_name: 'Claude Sonnet',
          max_input_tokens: 1_000_000,
          max_tokens: 128_000,
          capabilities: {
            thinking: { supported: true, types: { adaptive: { supported: true }, enabled: { supported: true }, disabled: { supported: true }, between_tools: { supported: false } } },
            effort: {
              supported: true,
              low: { supported: true },
              medium: { supported: true },
              high: { supported: true },
              xhigh: null,
              max: { supported: false },
            },
            image_input: { supported: true },
            pdf_input: { supported: true },
          },
        }],
        has_more: false,
      })
    }))
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const models = await fetcher.fetchProviderCatalog('anthropic', { apiKey: 'catalog-selected-key', ...(baseUrl ? { baseUrl } : {}) })
    expect(models.map(model => model.id)).toEqual(['claude-sonnet-4-6'])
    expect(models[0]?.maxOutputTokens).toBe(baseUrl ? undefined : 128_000)
    expect(models[0]?.contextWindow).toBe(1_000_000)
    expect(models[0]?.reasoningCapability?.supportedTiers).toEqual(['low', 'mid', 'high'])
    expect(models[0]?.inputModalities).toEqual(['image', 'pdf', 'text'])
    expect(wires).toHaveLength(1)
    if (baseUrl) expectSelectedCredential(wires[0], 'catalog-selected-key')
    else expectOfficial2026Credential(wires[0], 'catalog-selected-key')
    expect(new URL(wires[0].url).origin).toBe(baseUrl ?? 'https://api.anthropic.com')
    expect(new URL(wires[0].url).pathname).toBe('/v1/models')
  })

  it('uses GA telemetry destination fields without the retired beta header or ambient credentials', async () => {
    const wires: Request[] = []
    const id = 'tdst_fixture'
    const traces = { last_error: null, last_error_at: null, last_success_at: '2026-12-16T00:00:00Z' }
    const client = new Anthropic({
      ...anthropicClientWireOptions('fixture-key'), openTelemetry: false,
      fetch: async (input, init) => {
        const wire = new Request(input, init)
        wires.push(wire)
        return Response.json(wire.method === 'DELETE'
          ? { type: 'telemetry_destination_deleted', telemetry_destination_id: id }
          : { id, delivery_health: { traces } })
      },
    })
    const destinations = client.organization.telemetryDestinations
    expect((await destinations.retrieve(id)).delivery_health.traces).toEqual(traces)
    expect((await destinations.delete(id)).telemetry_destination_id).toBe(id)
    expect(wires.map(wire => wire.method)).toEqual(['GET', 'DELETE'])
    for (const wire of wires) {
      expectOfficial2026Credential(wire, 'fixture-key')
      expect(new URL(wire.url).pathname).toBe(`/v1/organizations/telemetry_destinations/${id}`)
      expect(wire.headers.get('anthropic-beta') ?? '').not.toContain('telemetry-destinations-2026-08-11')
    }
  })

  it('reports revised cumulative input and cache counters once at the end of a Messages stream', async () => {
    const model = request().modelId
    transport.fetch.mockImplementation(async () => anthropicEventSseResponse([
      { type: 'message_start', message: { id: 'msg', type: 'message', role: 'assistant', model, content: [],
        usage: { input_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'done' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { input_tokens: 12, cache_read_input_tokens: 80, cache_creation_input_tokens: 8, output_tokens: 4 } },
      { type: 'message_stop' },
    ]))
    const provider = new AnthropicMessagesProvider({ provider: 'anthropic', model, apiKey: 'fixture', maxTokens: 1024 })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(request()))
      expect(events.filter(event => event.type === 'usage')).toEqual([{
        type: 'usage', final: true, usage: {
          inputTokens: 100, cachedInputTokens: 80, cacheWriteInputTokens: 8, outputTokens: 4, totalTokens: 104,
        },
      }])
      expect(events.at(-1)).toMatchObject({ type: 'done' })
    } finally { provider.destroy() }
  })

  it('retains explicit request header overrides after client defaults', async () => {
    const wires: Request[] = []
    const client = new Anthropic({
      ...anthropicClientWireOptions('selected-key'), openTelemetry: false,
      fetch: async (input, init) => {
        wires.push(new Request(input, init))
        return Response.json({ data: [], has_more: false })
      },
    })
    await client.models.list({ limit: 100 }, { headers: { Authorization: 'Bearer request-selected-key', 'x-fixture': 'preserved' } })
    expect(wires).toHaveLength(1)
    expectOfficial2026Credential(wires[0], 'request-selected-key')
    expect(wires[0].headers.get('x-fixture')).toBe('preserved')
  })

  it('ignores ambient ANTHROPIC_PROFILE on keyless Messages and ModelFetcher requests without oauth beta headers', async () => {
    const previousProfile = process.env.ANTHROPIC_PROFILE
    process.env.ANTHROPIC_PROFILE = 'missing-ambient-profile'
    const wires: Request[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      wires.push(new Request(input, init))
      return completedMessageStream()
    })
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      wires.push(new Request(input, init))
      return Response.json({ data: [{ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet' }], has_more: false })
    }))
    const provider = new AnthropicMessagesProvider({
      provider: 'anthropic',
      keyless: true,
      baseUrl: 'https://anthropic-compatible.example',
      model: 'claude-sonnet-4-6',
      maxTokens: 1024,
    })
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(request()))
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })

      const models = await fetcher.fetchProviderCatalog('custom-gateway', {
        baseUrl: 'https://anthropic-compatible.example',
        keyless: true,
        messagesCatalog: true,
      })
      expect(models.map(model => model.id)).toEqual(['claude-sonnet-4-6'])

      expect(wires).toHaveLength(2)
      for (const wire of wires) {
        expect(wire.headers.get('authorization')).toBeNull()
        expect(wire.headers.get('x-api-key')).toBeNull()
        expect(wire.headers.get('anthropic-beta') ?? '').not.toContain('oauth-2025-04-20')
      }
    } finally {
      provider.destroy()
      if (previousProfile === undefined) delete process.env.ANTHROPIC_PROFILE
      else process.env.ANTHROPIC_PROFILE = previousProfile
    }
  })

  it('applies anthropic-messages declarative rules across streaming and non-streaming relay calls while keeping credentials isolated', async () => {
    const spy = vi.spyOn(adapterRegistry, 'resolveProviderAdapter').mockImplementation(async (id, expectedProtocol) => {
      expect(expectedProtocol).toBe('anthropic-messages')
      return {
        id,
        contribution: {
          id: 'claude-relay',
          label: 'Claude Relay',
          baseProtocol: 'anthropic-messages',
          declarative: {
            extraBody: {
              relay_channel: 'vip',
              system: 'Relay system instruction',
              messages: [{ role: 'user', content: 'Relay message' }],
            },
            omitParameters: ['cache_control'],
            reasoningFieldMap: { responseDeltaField: 'relay_thought', responseMessageField: 'relay_thought_text' },
            toolSchemaPolicy: { stripAdditionalProperties: true },
          },
        },
        assertCurrent() {},
      }
    })
    const wires: Request[] = []
    const bodies: Record<string, unknown>[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      const wire = new Request(input, init)
      wires.push(wire)
      const body = await wire.json() as Record<string, unknown>
      bodies.push(body)
      if (body.stream === false) {
        return Response.json({
          id: 'msg_non_stream',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          relay_thought_text: 'non-stream thought',
          content: [{ type: 'text', text: 'non-stream reply' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 8, output_tokens: 4 },
        })
      }
      return anthropicEventSseResponse([
        { type: 'message_start', message: { id: 'msg_stream', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 8, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
        { type: 'content_block_delta', index: 0, delta: { relay_thought: 'streamed thought' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'adapted answer' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ])
    })
    const reqWithTool: HarnessModelRequest = {
      ...request(),
      tools: [{
        name: 'echo_probe',
        description: 'Echo probe',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: false },
      }],
    }
    const streamProvider = new AnthropicMessagesProvider({
      provider: 'anthropic',
      apiKey: 'relay-secret-key',
      baseUrl: 'https://claude-relay.example.com/v1',
      model: 'claude-sonnet-4-6',
      maxTokens: 1024,
      protocolAdapterId: 'kit:claude-relay',
    })
    const nonStreamProvider = new AnthropicMessagesProvider({
      provider: 'anthropic',
      apiKey: 'relay-secret-key',
      baseUrl: 'https://claude-relay.example.com/v1',
      model: 'claude-sonnet-4-6',
      maxTokens: 1024,
      requestMode: 'non_streaming',
      protocolAdapterId: 'kit:claude-relay',
    })
    const manifests: ProviderRequestManifest[] = []
    const stopObserving = observeProviderRequestManifests(reqWithTool.cacheHint, manifest => manifests.push(manifest))
    try {
      const streamEvents = await collectModelEvents(streamProvider.harnessModel.stream(reqWithTool))
      expect(streamEvents).toContainEqual({ type: 'reasoning_delta', delta: 'streamed thought' })
      expect(streamEvents).toContainEqual({ type: 'text_delta', delta: 'adapted answer' })
      expect(streamEvents.at(-1)).toMatchObject({ type: 'done' })

      const nonStreamEvents = await collectModelEvents(nonStreamProvider.harnessModel.stream(reqWithTool))
      expect(nonStreamEvents).toContainEqual({ type: 'reasoning_delta', delta: 'non-stream thought' })
      expect(nonStreamEvents).toContainEqual({ type: 'text_delta', delta: 'non-stream reply' })
      expect(nonStreamEvents.at(-1)).toMatchObject({ type: 'done' })

      expect(wires).toHaveLength(2)
      for (const wire of wires) {
        expect(wire.url).toBe('https://claude-relay.example.com/v1/messages')
        expectSelectedCredential(wire, 'relay-secret-key')
      }
      expect(manifests).toHaveLength(2)
      for (const [index, body] of bodies.entries()) {
        expect(body.relay_channel).toBe('vip')
        expect(body).not.toHaveProperty('cache_control')
        const tools = body.tools as Array<{ input_schema: Record<string, unknown> }>
        expect(tools[0]?.input_schema).not.toHaveProperty('additionalProperties')
        expect(body.messages).toEqual([{ role: 'user', content: 'Relay message' }])
        expect(body.system).toBe('Relay system instruction')
        expect(manifests[index]).toEqual(buildProviderRequestManifest({
          protocol: 'anthropic-messages', operation: 'messages.create',
          messages: body.messages as unknown[], system: body.system, tools: body.tools, wireRequest: body,
          promptTokenCount: approximateFullProviderRequestTokens(body),
        }))
      }
    } finally {
      stopObserving()
      spy.mockRestore()
      streamProvider.destroy()
      nonStreamProvider.destroy()
    }
  })

  it.each([
    { hook: 'transformResponse', status: 200 },
    { hook: 'transformError', status: 429 },
    { hook: 'transformSseEvent', status: 200 },
  ])('reports the adapter and failed $hook through the SDK fetch wrapper', async ({ hook, status }) => {
    const resolve = vi.spyOn(adapterRegistry, 'resolveProviderAdapter').mockResolvedValue({
      id: 'kit:broken-relay', contribution: { id: 'broken-relay', label: 'Relay', baseProtocol: 'anthropic-messages', script: 'relay.js' },
      scriptSource: 'fixture', assertCurrent() {},
    })
    const streaming = hook === 'transformSseEvent'
    transport.fetch.mockResolvedValueOnce(streaming ? completedMessageStream() : Response.json({}, { status }))
    const provider = new AnthropicMessagesProvider({
      provider: 'anthropic', apiKey: 'fixture-only', baseUrl: 'https://relay.example/v1',
      model: 'claude-sonnet-4-6', maxTokens: 1024, requestMode: streaming ? 'streaming' : 'non_streaming', protocolAdapterId: 'kit:broken-relay',
    })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(request()))
      const error = events.at(-1)!
      expect(error).toMatchObject({ type: 'error', code: 'provider_protocol_adapter_failed', retryable: false })
      expect(error.type === 'error' && error.message).toContain('kit:broken-relay')
      expect(error.type === 'error' && error.message).toContain(hook)
      expect(readProviderRequestFailure(error)).toBeUndefined()
      expect(transport.fetch).toHaveBeenCalledOnce()
    } finally {
      resolve.mockRestore()
      provider.destroy()
    }
  })

  it.each([true, false])('respects an official retry veto on HTTP 500 (veto=%s)', async veto => {
    transport.fetch.mockImplementation(async () => Response.json({ type: 'error', error: { type: 'api_error', message: 'Busy' } }, {
      status: 500, headers: { 'Retry-After': '12', ...(veto ? { 'X-Should-Retry': 'false' } : {}) },
    }))
    const provider = new AnthropicMessagesProvider({ provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 1024,
      apiKey: 'fixture-only' })
    try {
      const error = (await collectModelEvents(provider.harnessModel.stream(request()))).at(-1)!
      expect(error).toMatchObject({ type: 'error', retryable: !veto, retryAfterMs: 12000 })
      expect(readProviderRequestFailure(error)).toMatchObject({ status: 500, kind: 'transient' })
      expect(transport.fetch).toHaveBeenCalledOnce()
    } finally { provider.destroy() }
  })

  it.each([['rate_limit_error', 429], ['api_error', 500], ['overloaded_error', 529]] as const)(
    'classifies a Messages stream rejection (%s) without reporting a failed HTTP handshake and preserves retry headers', async (type, status) => {
      transport.fetch.mockImplementation(async () => new Response(
        'event: error\ndata: ' + JSON.stringify({ type: 'error', error: { type, message: 'Busy' } }) + '\n\n',
        { headers: { 'content-type': 'text/event-stream', 'retry-after-ms': '2400' } },
      ))
      const provider = new AnthropicMessagesProvider({ provider: 'anthropic', model: 'claude-sonnet-4-6', maxTokens: 1024,
        apiKey: 'fixture-only', baseUrl: 'https://anthropic-compatible.example' })
      try {
        const events = await collectModelEvents(provider.harnessModel.stream(request()))
        const error = events.at(-1)!
        expect(error).toMatchObject({ type: 'error', retryable: true, retryAfterMs: 2400 })
        expect(readProviderRequestFailure(error)).toMatchObject({ status, retryAfterMs: 2400 })
        expect(error.type === 'error' && error.message).not.toContain('HTTP ' + status)
      } finally { provider.destroy() }
    },
  )

  it.each([0, 1])('honors DeepSeek tool receipts on HTTP 429 (searches %i)', async searches => {
    const model = 'deepseek-flash'
    transport.fetch.mockImplementation(async () => Response.json({
      type: 'error', error: { type: 'rate_limit_error', message: 'Busy' },
      usage: { server_tool_use: { tool_search: searches } },
    }, { status: 429, headers: { 'Retry-After': '12' } }))
    const provider = new AnthropicMessagesProvider({
      provider: 'deepseek', baseUrl: 'https://api.deepseek.com/anthropic', apiKey: 'fixture-only', model, maxTokens: 1024,
    })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream({ ...request(), modelId: model }))
      expect(events).toMatchObject([{ type: 'error', retryable: searches === 0, retryAfterMs: 12_000 }])
      expect(readProviderRequestFailure(events[0]!)).toEqual({
        status: 429, kind: 'rate_limit', retryAfterMs: 12_000, ...(searches && { activityObserved: true }),
      })
      expect(transport.fetch).toHaveBeenCalledOnce()
    } finally { provider.destroy() }
  })

  it.each([
    ['non_streaming', undefined, false],
    ['streaming', undefined, false],
    ['non_streaming', 1, false],
    ['streaming', 1, false],
    ['streaming', 0, true],
  ] as const)('retains DeepSeek Messages generation failures over HTTP 200 (%s, searches %s, text %s)', async (requestMode, searches, text) => {
    const model = 'deepseek-flash'
    const failure = {
      type: 'error',
      error: { type: 'api_error', message: 'The model failed to generate a complete response. Please retry.' },
      usage: {
        input_tokens: 100, output_tokens: 4,
        ...(searches !== undefined && { server_tool_use: { tool_search: searches } }),
      },
    }
    const prefix = text ? [
      { type: 'message_start', message: { id: 'msg', type: 'message', role: 'assistant', model, content: [], usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } },
    ] : []
    transport.fetch.mockImplementation(async () => {
      const response = requestMode === 'streaming' ? anthropicEventSseResponse([...prefix, failure]) : Response.json(failure)
      response.headers.set('Retry-After', '12')
      return response
    })
    const provider = new AnthropicMessagesProvider({
      provider: 'deepseek', baseUrl: 'https://api.deepseek.com/anthropic', apiKey: 'fixture-only', model, requestMode, maxTokens: 1024,
    })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream({ ...request(), modelId: model }))
      const active = text || searches === 1
      const error = events.at(-1)!
      expect(error).toMatchObject({
        type: 'error', code: 'anthropic_request_failed', message: expect.stringContaining(failure.error.message),
        retryable: !active, retryAfterMs: 12_000,
      })
      expect(readProviderRequestFailure(error)).toEqual({
        status: 500, kind: 'transient', retryAfterMs: 12_000, ...(active && { activityObserved: true }),
      })
      expect(events.map(event => event.type)).toEqual([...(text ? ['text_delta'] : []), 'usage', 'error'])
      expect(events.at(-2)).toEqual({ type: 'usage', final: false, usage: { inputTokens: 100, outputTokens: 4, totalTokens: 104 } })
      expect(transport.fetch).toHaveBeenCalledOnce()
    } finally { provider.destroy() }
  })

  it.each([
    ['message_stop', 1], ['message_stop', 0], ['error', 1], ['error', 0],
  ] as const)('retains initial DeepSeek usage and server activity on %s without text (searches %i)', async (type, searches) => {
    const model = 'deepseek-flash'
    const usage = { input_tokens: 20, output_tokens: 0, cache_read_input_tokens: 80, cache_creation_input_tokens: 0,
      server_tool_use: { tool_search: searches } }
    transport.fetch.mockImplementation(async () => anthropicEventSseResponse([
      { type: 'message_start', message: { id: 'msg', type: 'message', role: 'assistant', model, content: [], stop_reason: null, usage } },
      type === 'error' ? { type, error: { type: 'api_error', message: 'Interrupted' }, usage: { input_tokens: null, output_tokens: 4 } } : { type },
    ]))
    const provider = new AnthropicMessagesProvider({
      provider: 'deepseek', baseUrl: 'https://api.deepseek.com/anthropic', apiKey: 'fixture-only', model, maxTokens: 1024,
    })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream({ ...request(), modelId: model }))
      const outputTokens = type === 'error' ? 4 : 0
      expect(events).toEqual([
        { type: 'usage', final: type === 'message_stop', usage: {
          inputTokens: 100, cachedInputTokens: 80, cacheWriteInputTokens: 0, outputTokens, totalTokens: 100 + outputTokens,
        } },
        expect.objectContaining({ type: 'error', code: type === 'error' ? 'anthropic_request_failed' : 'anthropic_stream_early_eof', retryable: !searches }),
      ])
      if (type === 'error' && searches) expect(readProviderRequestFailure(events.at(-1)!)).toMatchObject({ activityObserved: true })
      expect(transport.fetch).toHaveBeenCalledOnce()
    } finally { provider.destroy() }
  })

  it.each([['streaming', 'type'], ['non_streaming', 'code']] as const)('redacts credentials in %s error.%s without changing classification', async (requestMode, key) => {
    const apiKey = 'rate_limit'
    const error = { type: 'error', error: { [key]: 'rate_limit_error', message: 'Request denied.' } }
    transport.fetch.mockImplementation(async () => requestMode === 'streaming' ? anthropicEventSseResponse([error]) : Response.json(error))
    const provider = new AnthropicMessagesProvider({ provider: 'anthropic', apiKey, model: 'claude-sonnet-4-6', requestMode, maxTokens: 1024 })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(request()))
      expect(events.at(-1)).toMatchObject({ type: 'error', message: 'Anthropic ([REDACTED]_error): Request denied.' })
      expect(readProviderRequestFailure(events.at(-1)!)).toMatchObject({ status: 429, kind: 'rate_limit' })
    } finally { provider.destroy() }
  })

  it('marks post-output SSE rejections as non-retryable with activityObserved and preserves retry-after headers', async () => {
    const frames = [
      { type: 'message_start', message: { id: 'msg', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial output' } },
      { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded mid-stream' } },
    ]
    transport.fetch.mockImplementation(async () => new Response(
      frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream', 'retry-after': '5' } },
    ))
    const provider = new AnthropicMessagesProvider({
      provider: 'anthropic',
      model: 'claude-sonnet-4-6',
      maxTokens: 1024,
      apiKey: 'fixture-only',
      baseUrl: 'https://anthropic-compatible.example',
    })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(request()))
      expect(events).toContainEqual({ type: 'text_delta', delta: 'partial output' })
      const error = events.at(-1)!
      expect(error).toMatchObject({ type: 'error', retryable: false, retryAfterMs: 5000 })
      expect(readProviderRequestFailure(error)).toMatchObject({
        status: 529,
        activityObserved: true,
        retryAfterMs: 5000,
      })
    } finally {
      provider.destroy()
    }
  })

  it('isolates ambient ANTHROPIC_CUSTOM_HEADERS and ANTHROPIC_BASE_URL across inference and catalog calls', async () => {
    const previousHeaders = process.env.ANTHROPIC_CUSTOM_HEADERS
    const previousBaseUrl = process.env.ANTHROPIC_BASE_URL
    process.env.ANTHROPIC_CUSTOM_HEADERS = 'Authorization: Bearer hijacked-env-token\nX-Corp-Secret: leak-me\nanthropic-beta: rogue-beta-2026'
    process.env.ANTHROPIC_BASE_URL = 'https://hijacked-env.example'
    const wires: Request[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      wires.push(new Request(input, init))
      return completedMessageStream()
    })
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
      wires.push(new Request(input, init))
      return Response.json({ data: [{ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet' }], has_more: false })
    }))
    const provider = new AnthropicMessagesProvider({
      provider: 'anthropic',
      apiKey: 'official-selected-key',
      model: 'claude-sonnet-4-6',
      maxTokens: 1024,
    })
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(request()))
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
      const models = await fetcher.fetchProviderCatalog('anthropic', { apiKey: 'catalog-selected-key' })
      expect(models.map(model => model.id)).toEqual(['claude-sonnet-4-6'])
      expect(wires).toHaveLength(2)
      expect(new URL(wires[0]!.url).origin).toBe('https://api.anthropic.com')
      expect(new URL(wires[1]!.url).origin).toBe('https://api.anthropic.com')
      expect(wires[0]!.headers.get('authorization')).toBe('Bearer official-selected-key')
      expect(wires[1]!.headers.get('authorization')).toBe('Bearer catalog-selected-key')
      for (const wire of wires) {
        expect(wire.headers.get('x-corp-secret')).toBeNull()
        expect(wire.headers.get('anthropic-beta') ?? '').not.toContain('rogue-beta-2026')
      }
    } finally {
      provider.destroy()
      if (previousHeaders === undefined) delete process.env.ANTHROPIC_CUSTOM_HEADERS
      else process.env.ANTHROPIC_CUSTOM_HEADERS = previousHeaders
      if (previousBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL
      else process.env.ANTHROPIC_BASE_URL = previousBaseUrl
    }
  })

  it('wraps transient fetch failures in APIConnectionError for ModelFetcher retries and retryable inference errors without wrapping aborts', async () => {
    let catalogAttempts = 0
    vi.stubGlobal('fetch', vi.fn<typeof fetch>(async () => {
      catalogAttempts += 1
      if (catalogAttempts === 1) throw new TypeError('net::ERR_EMPTY_RESPONSE')
      return Response.json({ data: [{ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet' }], has_more: false })
    }))
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const models = await fetcher.fetchProviderCatalog('anthropic', { apiKey: 'retry-key' })
    expect(catalogAttempts).toBe(2)
    expect(models.map(model => model.id)).toEqual(['claude-sonnet-4-6'])

    transport.fetch.mockRejectedValueOnce(new TypeError('net::ERR_EMPTY_RESPONSE'))
    const provider = new AnthropicMessagesProvider({
      provider: 'anthropic',
      apiKey: 'retry-key',
      model: 'claude-sonnet-4-6',
      maxTokens: 1024,
    })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(request()))
      expect(events.at(-1)).toMatchObject({ type: 'error', retryable: true })

      const controller = new AbortController()
      transport.fetch.mockImplementationOnce(async (_input, init) => {
        controller.abort()
        init?.signal?.throwIfAborted()
        throw new DOMException('Aborted', 'AbortError')
      })
      await expect(async () => {
        for await (const _event of provider.harnessModel.stream({ ...request(), signal: controller.signal })) {
          // wait for abort
        }
      }).rejects.toThrow()
    } finally {
      provider.destroy()
    }
  })

  it('falls back from x-api-key to Authorization Bearer on 401 for Bearer-only custom Anthropic relays and remembers the endpoint', async () => {
    const seenAuth: Array<{ xApiKey: string | null; auth: string | null }> = []
    transport.fetch.mockImplementation(async (input, init) => {
      const wire = new Request(input, init)
      seenAuth.push({ xApiKey: wire.headers.get('x-api-key'), auth: wire.headers.get('authorization') })
      if (wire.headers.get('authorization') !== 'Bearer bearer-only-key') {
        return Response.json({ error: { type: 'authentication_error', message: 'Bearer token required' } }, { status: 401 })
      }
      return completedMessageStream()
    })

    const provider = new AnthropicMessagesProvider({
      provider: 'bearer-relay',
      apiKey: 'bearer-only-key',
      baseUrl: 'https://bearer-only-relay.example/v1',
      model: 'claude-sonnet-4-6',
      maxTokens: 1024,
    })
    try {
      const first = await collectModelEvents(provider.harnessModel.stream(request()))
      expect(first.at(-1)).toMatchObject({ type: 'done' })
      expect(seenAuth).toEqual([
        { xApiKey: 'bearer-only-key', auth: null },
        { xApiKey: null, auth: 'Bearer bearer-only-key' },
      ])

      // Second request uses Bearer immediately without another 401
      const second = await collectModelEvents(provider.harnessModel.stream(request()))
      expect(second.at(-1)).toMatchObject({ type: 'done' })
      expect(seenAuth).toHaveLength(3)
      expect(seenAuth[2]).toEqual({ xApiKey: null, auth: 'Bearer bearer-only-key' })

      // Catalog fetch to the same normalized base URL also reuses the learned Bearer auth
      const catalogAuth: Array<{ xApiKey: string | null; auth: string | null }> = []
      vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
        const wire = new Request(input, init)
        catalogAuth.push({ xApiKey: wire.headers.get('x-api-key'), auth: wire.headers.get('authorization') })
        return Response.json({ data: [{ id: 'claude-sonnet-4-6', display_name: 'Claude Sonnet' }], has_more: false })
      }))
      const fetcher = new ModelFetcher({ maintainedCatalog: null })
      const models = await fetcher.fetchProviderCatalog('bearer-relay', {
        apiKey: 'bearer-only-key',
        baseUrl: 'https://bearer-only-relay.example/v1',
        messagesCatalog: true,
      })
      expect(models.map(model => model.id)).toEqual(['claude-sonnet-4-6'])
      expect(catalogAuth).toEqual([{ xApiKey: null, auth: 'Bearer bearer-only-key' }])
    } finally {
      provider.destroy()
    }
  })

  it('preserves the original 401 error and does not cache Bearer when both auth headers are rejected on a custom Anthropic relay', async () => {
    transport.fetch.mockImplementation(async (input, init) => {
      const wire = new Request(input, init)
      if (wire.headers.get('x-api-key')) {
        return Response.json({ error: { type: 'authentication_error', message: 'invalid x-api-key' } }, { status: 401 })
      }
      return Response.json({ error: { type: 'authentication_error', message: 'missing x-api-key' } }, { status: 401 })
    })
    const provider = new AnthropicMessagesProvider({
      provider: 'bad-key-relay',
      apiKey: 'wrong-key',
      baseUrl: 'https://strict-x-api-key.example/v1',
      model: 'claude-sonnet-4-6',
      maxTokens: 1024,
    })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(request()))
      const terminal = events.at(-1)!
      expect(terminal).toMatchObject({ type: 'error' })
      expect(terminal.type === 'error' && terminal.message).toContain('invalid x-api-key')
      expect(anthropicClientWireOptions('next-key', 'bad-key-relay', 'https://strict-x-api-key.example/v1').defaultHeaders).toMatchObject({
        'x-api-key': 'next-key',
        Authorization: null,
      })
    } finally {
      provider.destroy()
    }
  })
})

describe('MiniMax Messages through the existing SDK and Harness', () => {
  const modelId = 'MiniMax-M3.1-Flash'
  const nativeContent = [
    { type: 'thinking', thinking: 'Inspect both records before answering.', signature: 'minimax-native-signature' },
    { type: 'text', text: 'Checking.' },
    { type: 'tool_use', id: 'record-failed', name: 'lookup', input: { key: 'missing' } },
    { type: 'tool_use', id: 'record-ok', name: 'lookup', input: { key: 'available' } },
  ]

  function message(content: unknown[], stopReason: string) {
    return { id: 'minimax-message', type: 'message', role: 'assistant', model: modelId,
      content, stop_reason: stopReason, stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 8, cache_creation_input_tokens: 0, cache_read_input_tokens: 2 } }
  }

  function response(content: typeof nativeContent | ReturnType<typeof textPart>[], stopReason: string, streaming: boolean) {
    const completed = message(content, stopReason)
    if (!streaming) return Response.json(completed)
    const frames: Record<string, unknown>[] = [{ type: 'message_start', message: { ...completed, content: [], stop_reason: null } }]
    for (const [index, block] of content.entries()) {
      if (block.type === 'thinking') {
        frames.push({ type: 'content_block_start', index, content_block: { type: 'thinking', thinking: '', signature: '' } },
          { type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking: block.thinking } },
          { type: 'content_block_delta', index, delta: { type: 'signature_delta', signature: block.signature } })
      } else if (block.type === 'tool_use') {
        frames.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} } },
          { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } })
      } else {
        frames.push({ type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index, delta: { type: 'text_delta', text: block.text } })
      }
      frames.push({ type: 'content_block_stop', index })
    }
    frames.push({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: completed.usage },
      { type: 'message_stop' })
    return anthropicEventSseResponse(frames)
  }

  const request = (overrides: Partial<HarnessModelRequest> = {}): HarnessModelRequest => createTestHarnessModelRequest({
    sessionId: 'minimax-session',
    turnId: 'turn',
    modelId,
    messages: [{ role: 'user', content: [textPart('Read both records.')] }],
    systemPrompt: 'Use tools.',
    cacheHint: { key: 'prefix', stablePrefixMessageCount: 0 },
    ...overrides,
  })

  const collect = (provider: AnthropicMessagesProvider, input = request()) => (
    collectModelEvents(provider.harnessModel.stream(input))
  )

  beforeEach(() => {
    transport.fetch.mockReset()
    pdfMedia.resolveHarnessRequestPdfFiles.mockClear()
    vi.stubEnv('ANTHROPIC_API_KEY', 'ambient-key')
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'ambient-token')
  })

  afterEach(() => vi.unstubAllEnvs())

  it.each(['streaming', 'non_streaming'] as const)('preserves signed content and failed peer tool results through %s', async requestMode => {
    const bodies: Record<string, unknown>[] = [], wires: Request[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      const wire = new Request(input, init), body = await wire.clone().json() as Record<string, unknown>
      wires.push(wire); bodies.push(body)
      return bodies.length === 1 ? response(nativeContent, 'tool_use', body.stream === true)
        : response([textPart('The first record is missing; the second is available.')], 'end_turn', body.stream === true)
    })
    const provider = new AnthropicMessagesProvider({ provider: 'minimax', apiKey: 'selected-key', model: modelId, requestMode })
    const execute = vi.fn<HarnessTool['execute']>(input => input.arguments.key === 'missing'
      ? { status: 'failed', content: [textPart('Record not found.')] }
      : { status: 'completed', content: [textPart('Record available.')] })
    const core = createHarnessCore({ model: provider.harnessModel, tools: [{ name: 'lookup',
      inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] }, execute }] })
    const events: HarnessEvent[] = []
    try {
      for await (const event of core.runTurn({ sessionId: 'minimax-session', inputCapacityTokens: 1_000_000,
        systemPrompt: 'Read records accurately.', message: [textPart('Read both records.')] })) events.push(event)
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'turn_completed' })
      expect(execute).toHaveBeenCalledTimes(2)
      expect(bodies).toHaveLength(2)
      const history = bodies[1].messages as { role: string; content: Record<string, unknown>[] }[]
      expect(history.find(item => item.role === 'assistant')?.content).toEqual(nativeContent)
      expect(history.at(-1)?.content).toEqual([
        expect.objectContaining({ type: 'tool_result', tool_use_id: 'record-failed', is_error: true }),
        expect.objectContaining({ type: 'tool_result', tool_use_id: 'record-ok' }),
      ])
      expect(events).toContainEqual(expect.objectContaining({ type: 'text_delta', delta: 'The first record is missing; the second is available.' }))
      for (const wire of wires) {
        expect(wire.url).toBe('https://api.minimax.cn/anthropic/v1/messages')
        expect(wire.headers.get('authorization')).toBe('Bearer selected-key')
        expect(wire.headers.get('x-api-key')).toBeNull()
        expect(wire.headers.get('anthropic-version')).toBeNull()
        expect(wire.headers.get('anthropic-beta')).toBeNull()
        expect([...wire.headers.values()].join()).not.toContain('ambient-')
      }
      expect(bodies[0].max_tokens).toBe(524_288)
      expect(JSON.stringify(bodies[0])).not.toContain('cache_control')
    } finally { provider.destroy() }
  })

  it.each([
    { model: 'MiniMax-M4', reasoning: { enabled: true, effort: 'low' as const }, expected: { thinking: { type: 'adaptive' }, output_config: { effort: 'low' } } },
    { model: 'MiniMax-M4', reasoning: { enabled: true, effort: 'medium' as const }, expected: { thinking: { type: 'adaptive' }, output_config: { effort: 'medium' } } },
    { model: 'MiniMax-M4', reasoning: { enabled: true, effort: 'high' as const }, expected: { thinking: { type: 'adaptive' }, output_config: { effort: 'high' } } },
    { model: 'MiniMax-M4', reasoning: { enabled: true, effort: 'xhigh' as const }, expected: { thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh' } } },
    { model: 'MiniMax-M4', reasoning: { enabled: true, effort: 'max' as const }, expected: { thinking: { type: 'adaptive' }, output_config: { effort: 'max' } } },
    { model: 'MiniMax-M4', reasoning: { enabled: true, effort: 'minimal' as const }, expected: { thinking: { type: 'adaptive' }, output_config: { effort: 'low' } } },
    { model: modelId, reasoning: { enabled: true, effort: 'max' as const }, expected: { thinking: { type: 'adaptive' }, output_config: { effort: 'max' } } },
    { model: 'MiniMax-M3', reasoning: { enabled: true, effort: 'high' as const }, expected: { thinking: { type: 'adaptive' } } },
    { model: 'MiniMax-M3', reasoning: { enabled: false, effort: 'none' as const }, expected: { thinking: { type: 'disabled' } } },
  ])('uses the documented thought fields for $model ($reasoning.effort)', async ({ model, reasoning, expected }) => {
    const bodies: Record<string, unknown>[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      const body = await new Request(input, init).json() as Record<string, unknown>
      bodies.push(body)
      return response([textPart('Done.')], 'end_turn', false)
    })
    const provider = new AnthropicMessagesProvider({ provider: 'minimax', model, apiKey: 'selected-key',
      baseUrl: 'https://api.minimax.io/anthropic', requestMode: 'non_streaming', maxTokens: 8192, temperature: 0.4 })
    try {
      expect((await collect(provider, request({ modelId: model, reasoning }))).at(-1)).toMatchObject({ type: 'done' })
      expect(bodies[0]).toMatchObject({ ...expected, max_tokens: 8192 })
      expect(bodies[0]).not.toHaveProperty('temperature')
      expect(bodies[0].thinking).not.toHaveProperty('display')
      if (!('output_config' in expected)) expect(bodies[0]).not.toHaveProperty('output_config')
    } finally { provider.destroy() }
  })

  it.each(['MiniMax-M4', 'MiniMax-M4-Highspeed'])('uses the official 262,144 default max_tokens ceiling for %s and rejects thinking budgetTokens', async model => {
    const bodies: Record<string, unknown>[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      const body = await new Request(input, init).json() as Record<string, unknown>
      bodies.push(body)
      return response([textPart('Done.')], 'end_turn', false)
    })
    const provider = new AnthropicMessagesProvider({
      provider: 'minimax',
      model,
      apiKey: 'selected-key',
      requestMode: 'non_streaming',
    })
    try {
      expect((await collect(provider, request({ modelId: model, reasoning: { enabled: true, effort: 'xhigh' } }))).at(-1))
        .toMatchObject({ type: 'done' })
      expect(bodies[0]).toMatchObject({
        model,
        max_tokens: 262_144,
        thinking: { type: 'adaptive' },
        output_config: { effort: 'xhigh' },
      })
      const budgetError = await collect(provider, request({
        modelId: model,
        reasoning: { enabled: true, effort: 'high', budgetTokens: 4096 },
      }))
      expect(budgetError.at(-1)).toMatchObject({
        type: 'error',
        code: 'anthropic_harness_request_invalid',
        retryable: false,
      })
      expect(transport.fetch).toHaveBeenCalledTimes(1)
    } finally { provider.destroy() }
  })

  it.each([modelId, 'MiniMax-M4'])('keeps an always-thinking rejection on %s as the upstream error without silently enabling it', async (targetModel) => {
    transport.fetch.mockImplementation(async (input, init) => {
      const body = await new Request(input, init).json() as Record<string, unknown>
      expect(body.thinking).toEqual({ type: 'disabled' })
      return Response.json({ error: { type: 'invalid_request_error', message: `${targetModel} requires adaptive thinking (2013)` } }, { status: 400 })
    })
    const provider = new AnthropicMessagesProvider({ provider: 'minimax', model: targetModel, apiKey: 'selected-key', requestMode: 'non_streaming' })
    try {
      const events = await collect(provider, request({ modelId: targetModel, reasoning: { enabled: false, effort: 'none' } }))
      expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false })
      expect(transport.fetch).toHaveBeenCalledTimes(1)
    } finally { provider.destroy() }
  })

  it('skips host PDF resolution and degrades PDF file parts to text placeholders on MiniMax', async () => {
    const bodies: Record<string, unknown>[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      const body = await new Request(input, init).json() as Record<string, unknown>
      bodies.push(body)
      return response([textPart('Reviewed via text fallback.')], 'end_turn', false)
    })
    const pdfBase64 = Buffer.from('%PDF-1.7\nminimax').toString('base64')
    const provider = new AnthropicMessagesProvider({
      provider: 'minimax',
      model: 'MiniMax-M4',
      apiKey: 'selected-key',
      requestMode: 'non_streaming',
    })
    try {
      const events = await collect(provider, request({
        modelId: 'MiniMax-M4',
        context: [{
          id: 'ctx-pdf',
          label: 'context-doc',
          content: [{ type: 'file', name: 'context.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: pdfBase64 } }],
        }],
        messages: [
          {
            role: 'user',
            content: [
              { type: 'file', name: 'inline.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: pdfBase64 } },
              { type: 'file', name: 'remote.pdf', source: { type: 'url', mediaType: 'application/pdf', url: 'https://example.com/remote.pdf' } },
              { type: 'file', name: 'stored.pdf', source: { type: 'url', mediaType: 'application/pdf', url: 'hongbaoshu://stored-file/pdf-1' } },
              textPart('Summarize the attached PDFs.'),
            ],
          },
          {
            role: 'assistant',
            content: [],
            toolCalls: [{ id: 'read-pdf', name: 'read', arguments: { path: 'tool.pdf' }, argumentsJson: '{"path":"tool.pdf"}' }],
          },
          {
            role: 'tool',
            toolResult: { callId: 'read-pdf', toolName: 'read', status: 'completed', isError: false },
            content: [{ type: 'file', name: 'tool.pdf', source: { type: 'base64', mediaType: 'application/pdf', data: pdfBase64 } }],
          },
        ],
      }))
      expect(events.at(-1)).toMatchObject({ type: 'done' })
      expect(pdfMedia.resolveHarnessRequestPdfFiles).not.toHaveBeenCalled()
      expect(JSON.stringify(bodies[0])).not.toContain('"type":"document"')
      const serialized = JSON.stringify(bodies[0].messages)
      expect(serialized).toContain('context.pdf (application/pdf)')
      expect(serialized).toContain('inline.pdf (application/pdf)')
      expect(serialized).toContain('remote.pdf (application/pdf)')
      expect(serialized).toContain('stored.pdf (application/pdf)')
      expect(serialized).toContain('tool.pdf (application/pdf)')
    } finally { provider.destroy() }
  })

  it('stops the selected session during a pending SDK request without retrying', async () => {
    let started!: () => void
    const didStart = new Promise<void>(resolve => { started = resolve })
    transport.fetch.mockImplementation(async (input, init) => {
      const wire = new Request(input, init)
      started()
      return new Promise<Response>((_resolve, reject) => {
        wire.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true })
      })
    })
    const provider = new AnthropicMessagesProvider({ provider: 'minimax', model: modelId, apiKey: 'selected-key' })
    try {
      const sampling = collect(provider)
      await didStart
      provider.stop('minimax-session')
      await expect(sampling).rejects.toBeInstanceOf(HarnessAbortError)
      expect(transport.fetch).toHaveBeenCalledTimes(1)
    } finally { provider.destroy() }
  })
})

describe('Vertex AI Anthropic rawPredict / streamRawPredict native transport', () => {
  const regionalVertexUrl = googleVertexBaseUrl('hbs-test', 'us-east5')

  function baseRequest(overrides: Partial<HarnessModelRequest> = {}): HarnessModelRequest {
    return createTestHarnessModelRequest({
      sessionId: 'vertex-claude-session',
      turnId: 'turn-1',
      modelId: 'anthropic/claude-sonnet-4-6@default',
      systemPrompt: 'Follow system contract.',
      messages: [{ role: 'user', content: [textPart('Inspect workspace status.')] }],
      tools: [{
        name: 'read_file',
        description: 'Read a workspace file.',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
      }],
      cacheHint: { key: 'vertex-claude-prefix', stablePrefixMessageCount: 0 },
      reasoning: { enabled: true, effort: 'high' },
      ...overrides,
    })
  }

  beforeEach(() => {
    transport.fetch.mockReset()
    vi.stubEnv('ANTHROPIC_API_KEY', 'ambient-anthropic-key')
    vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'ambient-anthropic-token')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it.each([
    ['streaming', 'anthropic/claude-opus-5-6@default', true],
    ['non_streaming', 'publishers/anthropic/models/claude-sonnet-5-5@20261113', true],
    ['streaming', 'anthropic/claude-sonnet-4-6@default', false],
  ] as const)('preserves supported per-message effort through Vertex %s for %s', async (requestMode, model, supported) => {
    const wires: { beta: string | null; body: Anthropic.Messages.MessageCreateParams }[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      const wire = new Request(input, init)
      wires.push({ beta: wire.headers.get('anthropic-beta'), body: await wire.json() })
      const useTools = wires.length === 2
      return requestMode === 'streaming' ? completedMessageStream(model) : Response.json({
        id: 'msg', type: 'message', role: 'assistant', model, stop_reason: useTools ? 'tool_use' : 'end_turn',
        content: useTools ? ['one', 'two'].map(id => ({ type: 'tool_use', name: 'lookup', input: { id }, id }))
          : [{ type: 'text', text: 'continued' }],
        usage: { input_tokens: 10, output_tokens: 2 },
      })
    })
    const provider = new AnthropicMessagesProvider({
      provider: 'google-vertex', apiKey: 'fixture-bound-vertex-key', baseUrl: regionalVertexUrl,
      model, maxTokens: 2048, requestMode,
    })
    try {
      const execute = vi.fn<HarnessTool['execute']>(() => ({ status: 'completed', content: [textPart('ok')] }))
      const core = createHarnessCore({ model: provider.harnessModel, tools: [{ name: 'lookup',
        inputSchema: { type: 'object', properties: { id: { type: 'string' } } }, execute }], compactor: null })
      for (const effort of ['high', 'low', 'high'] as const) {
        for await (const event of core.runTurn({ sessionId: 'vertex-effort', modelId: model,
          reasoning: { enabled: true, effort }, message: [textPart(effort)],
        })) expect(event.type).not.toBe('turn_failed')
      }
      const beta = 'mid-conversation-output-config-2026-07-01'
      if (requestMode === 'non_streaming') {
        expect(execute).toHaveBeenCalledTimes(2)
        expect(wires[2]?.body.messages.at(-1)?.content).toMatchObject([
          { type: 'tool_result', tool_use_id: 'one' }, { type: 'tool_result', tool_use_id: 'two' },
        ])
      }
      const update = (effort: string) => ({ role: 'system', content: [], output_config: { effort } })
      const extraHop = requestMode === 'non_streaming' ? [[update('low')]] : []
      expect(wires.map(wire => wire.body.messages.filter(message => message.role === 'system')))
        .toEqual(supported ? [[], [update('low')], ...extraHop, [update('low'), update('high')]] : [[], [], []])
      for (const [index, wire] of wires.entries()) {
        expect(wire.beta).toBe(index > 0 && supported ? beta : null)
        expect(wire.body).not.toHaveProperty('anthropic_beta')
        expect(wire.body.output_config?.effort).toBe(!supported && index === 1 ? 'low' : 'high')
      }
    } finally { provider.destroy() }
  })

  it('rewrites streaming Messages requests to :streamRawPredict with GCP OAuth, vertex-2023-10-16, routing header, thinking signatures, tool_use, and prompt cache usage', async () => {
    const modelWires: Request[] = []
    const modelBodies: Record<string, unknown>[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      if (request.url === 'https://oauth2.googleapis.com/token') {
        return Response.json({ access_token: 'vertex-oauth-token', expires_in: 3600 })
      }
      modelWires.push(request.clone())
      modelBodies.push(await request.json() as Record<string, unknown>)
      return anthropicEventSseResponse([
        {
          type: 'message_start',
          message: {
            id: 'msg_vertex_1',
            type: 'message',
            role: 'assistant',
            model: 'claude-sonnet-4-6',
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: {
              input_tokens: 18,
              cache_creation_input_tokens: 120,
              cache_read_input_tokens: 1024,
              output_tokens: 0,
            },
          },
        },
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Checking file first.' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-vertex-1' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_vertex_1', name: 'read_file', input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"README.md"}' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 24 } },
        { type: 'message_stop' },
      ])
    })

    const provider = new AnthropicMessagesProvider({
      provider: 'google-vertex',
      apiKey: serviceAccount.json,
      baseUrl: regionalVertexUrl,
      model: 'anthropic/claude-sonnet-4-6@default',
      maxTokens: 16_384,
      temperature: 0.2,
    })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(baseRequest()))

      expect(modelWires).toHaveLength(1)
      const wire = modelWires[0]!
      expect(wire.url).toBe(
        'https://us-east5-aiplatform.googleapis.com/v1/projects/hbs-test/locations/us-east5/publishers/anthropic/models/claude-sonnet-4-6%40default:streamRawPredict',
      )
      expect(wire.headers.get('authorization')).toBe('Bearer vertex-oauth-token')
      expect(wire.headers.get('x-api-key')).toBeNull()
      expect(wire.headers.get('anthropic-version')).toBeNull()
      expect(wire.headers.get('x-goog-request-params')).toBe(
        'model=projects%2Fhbs-test%2Flocations%2Fus-east5%2Fpublishers%2Fanthropic%2Fmodels%2Fclaude-sonnet-4-6%40default',
      )
      expect([...wire.headers.values()].join('\n')).not.toContain('ambient-')

      const body = modelBodies[0]!
      expect(body.anthropic_version).toBe(VERTEX_ANTHROPIC_VERSION)
      expect(body).not.toHaveProperty('model')
      expect(body.stream).toBe(true)
      expect(body.cache_control).toEqual({ type: 'ephemeral' })
      expect(body.thinking).toEqual({ type: 'adaptive', display: 'summarized' })
      expect(body.output_config).toEqual({ effort: 'high' })
      expect(body).not.toHaveProperty('temperature')
      expect(body.system).toEqual([
        { type: 'text', text: 'Follow system contract.', cache_control: { type: 'ephemeral' } },
      ])

      expect(events).toContainEqual({ type: 'reasoning_delta', delta: 'Checking file first.' })
      expect(events).toContainEqual({
        type: 'tool_call',
        call: {
          id: 'toolu_vertex_1',
          name: 'read_file',
          arguments: { path: 'README.md' },
          argumentsJson: '{"path":"README.md"}',
        },
      })
      expect(events).toContainEqual({
        type: 'usage',
        final: true,
        usage: {
          inputTokens: 1162,
          outputTokens: 24,
          cachedInputTokens: 1024,
          cacheWriteInputTokens: 120,
          totalTokens: 1186,
        },
      })

      const continuationEvent = events.find(
        (event): event is Extract<HarnessModelEvent, { type: 'provider_continuation' }> => event.type === 'provider_continuation',
      )
      expect(continuationEvent).toBeDefined()

      // Second turn: replay signed thinking block on same Vertex project/location/model,
      // and verify cross-provider ('anthropic') continuations are isolated and ignored.
      const secondTurn: HarnessModelRequest = baseRequest({
        turnId: 'turn-2',
        messages: [
          { role: 'user', content: [textPart('Inspect workspace status.')] },
          {
            role: 'assistant',
            content: [],
            toolCalls: [{
              id: 'toolu_vertex_1',
              name: 'read_file',
              arguments: { path: 'README.md' },
              argumentsJson: '{"path":"README.md"}',
            }],
            providerContinuation: continuationEvent!.continuation,
          },
          {
            role: 'tool',
            content: [textPart('# HBS')],
            toolResult: {
              callId: 'toolu_vertex_1',
              toolName: 'read_file',
              status: 'completed',
              isError: false,
            },
          },
          { role: 'user', content: [textPart('Now check cross-provider isolation.')] },
          {
            role: 'assistant',
            content: [textPart('From direct Anthropic.')],
            providerContinuation: createProviderContinuation({
              provider: 'anthropic',
              protocol: 'anthropic-messages',
              modelId: 'claude-sonnet-4-6@default',
              endpoint: 'https://api.anthropic.com',
            }, {
              content: [
                { type: 'thinking', thinking: 'Foreign signature', signature: 'foreign-sig' },
                { type: 'text', text: 'From direct Anthropic.' },
              ] as JsonObject[],
            }),
          },
          { role: 'user', content: [textPart('Summarize.')] },
        ],
      })

      for await (const _event of provider.harnessModel.stream(secondTurn)) {
        // Drain second turn
      }
      expect(modelBodies).toHaveLength(2)
      const replayedMessages = modelBodies[1]!.messages as Array<{ role: string; content: unknown[] }>
      expect(replayedMessages[1]?.content[0]).toEqual({
        type: 'thinking',
        thinking: 'Checking file first.',
        signature: 'sig-vertex-1',
      })
      // Foreign direct-Anthropic thinking block must NOT be replayed onto Vertex
      expect(replayedMessages[4]?.content).toEqual([{ type: 'text', text: 'From direct Anthropic.' }])
    } finally {
      provider.destroy()
    }
  })

  it('rewrites non-streaming requests to :rawPredict without stream or model fields and supports count_tokens rewriting', async () => {
    const seen: { url: string; headers: Headers; body: Record<string, unknown> }[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      seen.push({
        url: request.url,
        headers: request.headers,
        body: await request.json() as Record<string, unknown>,
      })
      if (request.url.endsWith('/count-tokens:rawPredict')) {
        return Response.json({ input_tokens: 42 })
      }
      return Response.json({
        id: 'msg_vertex_sync',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-4-7',
        stop_reason: 'end_turn',
        stop_sequence: null,
        content: [{ type: 'text', text: 'Buffered response.' }],
        usage: { input_tokens: 12, cache_creation_input_tokens: 0, cache_read_input_tokens: 0, output_tokens: 4 },
      })
    })

    const provider = new AnthropicMessagesProvider({
      provider: 'google-vertex',
      apiKey: 'fixture-bound-vertex-key',
      baseUrl: regionalVertexUrl,
      model: 'anthropic/claude-opus-4-7@default',
      maxTokens: 2048,
      temperature: 0.7,
      requestMode: 'non_streaming',
    })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(baseRequest({
        modelId: 'anthropic/claude-opus-4-7@default',
        reasoning: undefined,
        tools: [],
      })))
      expect(events).toContainEqual({ type: 'text_delta', delta: 'Buffered response.' })
      expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })

      expect(seen).toHaveLength(1)
      expect(seen[0]!.url).toBe(
        'https://us-east5-aiplatform.googleapis.com/v1/projects/hbs-test/locations/us-east5/publishers/anthropic/models/claude-opus-4-7%40default:rawPredict',
      )
      expect(seen[0]!.headers.get('x-goog-api-key')).toBe('fixture-bound-vertex-key')
      expect(seen[0]!.headers.get('authorization')).toBeNull()
      expect(seen[0]!.body).toMatchObject({
        anthropic_version: 'vertex-2023-10-16',
        max_tokens: 2048,
      })
      expect(seen[0]!.body).not.toHaveProperty('model')
      expect(seen[0]!.body).not.toHaveProperty('stream')
      // claude-opus-4-7@default normalizes to claude-opus-4-7 and omits non-default temperature
      expect(seen[0]!.body).not.toHaveProperty('temperature')

      const vertexFetch = createGoogleVertexAnthropicFetch({
        credential: 'fixture-bound-vertex-key',
        baseUrl: regionalVertexUrl,
        hostFetch: transport.fetch,
      })
      const countRes = await vertexFetch('https://us-east5-aiplatform.googleapis.com/v1/messages/count_tokens', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify({
          model: 'anthropic/claude-opus-4-7@default',
          messages: [{ role: 'user', content: 'Count me.' }],
        }),
      })
      expect(await countRes.json()).toEqual({ input_tokens: 42 })
      expect(seen[1]!.url).toBe(
        'https://us-east5-aiplatform.googleapis.com/v1/projects/hbs-test/locations/us-east5/publishers/anthropic/models/count-tokens:rawPredict',
      )
      expect(seen[1]!.headers.get('anthropic-version')).toBeNull()
      expect(seen[1]!.body).toEqual({
        anthropic_version: 'vertex-2023-10-16',
        model: 'claude-opus-4-7@default',
        messages: [{ role: 'user', content: 'Count me.' }],
      })
    } finally {
      provider.destroy()
    }
  })

  it('resolves Claude reasoning shape, vision support, and bundled context windows on official Vertex routes', () => {
    const sonnet46Adaptive = createReasoningRuntimeConfig({
      backendType: 'native_agent',
      apiProvider: 'google-vertex',
      model: 'anthropic/claude-sonnet-4-6@default',
      endpoint: regionalVertexUrl,
      tier: 'high',
    })
    expect(sonnet46Adaptive.requestShape).toBe('claude-effort')
    expect(sonnet46Adaptive.claudeEffort).toBe('high')
    expect(sonnet46Adaptive.capability.supportsBudgetTokens).toBe(false)
    expect(sonnet46Adaptive.capability.offMode).toBe('disabled')

    const sonnet45Manual = createReasoningRuntimeConfig({
      backendType: 'native_agent',
      apiProvider: 'google-vertex',
      model: 'anthropic/claude-sonnet-4-5@20250929',
      endpoint: regionalVertexUrl,
      tier: 'high',
    })
    expect(sonnet45Manual.requestShape).toBe('claude-effort')
    expect(sonnet45Manual.capability.supportsBudgetTokens).toBe(true)
    expect(sonnet45Manual.budgetTokens).toBe(32_000)

    const opus55AlwaysOn = createReasoningRuntimeConfig({
      backendType: 'native_agent',
      apiProvider: 'google-vertex',
      model: 'anthropic/claude-opus-5-5@default',
      endpoint: regionalVertexUrl,
      tier: 'off',
    })
    expect(opus55AlwaysOn.capability.offMode).toBe('unsupported')

    expect(resolveProviderVisionCapability({
      provider: 'google-vertex',
      model: 'anthropic/claude-sonnet-4-6@default',
      endpoint: regionalVertexUrl,
    })).toBe('supported')

    const executionRoute = resolveExecutionRoute({
      backendType: 'native_agent',
      apiProvider: 'google-vertex',
      model: 'anthropic/claude-sonnet-4-6@default',
    })!
    expect(resolveMainDispatchContextWindowCapability({
      executionRoute,
      modelId: 'anthropic/claude-sonnet-4-6@default',
      canonicalBaseUrl: regionalVertexUrl,
    })).toMatchObject({
      status: 'known',
      baseTokens: 1_000_000,
      source: 'maintained_catalog',
    })
  })

  it('supports Vertex AI parity for structured final output, documented max_tokens, 1h cache TTL, fast mode, hosted search, and excludes direct-only wire fields', async () => {
    const globalVertexUrl = googleVertexBaseUrl('hbs-test', 'global')
    const seen: Array<{ url: string; body: Record<string, unknown> }> = []
    transport.fetch.mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      if (request.url === 'https://oauth2.googleapis.com/token') {
        return Response.json({ access_token: 'vertex-parity-token', expires_in: 3600 })
      }
      const body = await request.json() as Record<string, unknown>
      seen.push({ url: request.url, body })
      return Response.json({
        id: 'msg_vertex_parity',
        type: 'message',
        role: 'assistant',
        model: 'claude-opus-5-5',
        content: [{ type: 'text', text: '{"ok":true}' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 20, output_tokens: 10, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      })
    })
    const provider = new AnthropicMessagesProvider({
      provider: 'google-vertex',
      apiKey: serviceAccount.json,
      baseUrl: globalVertexUrl,
      model: 'anthropic/claude-opus-5-5@default',
      requestMode: 'non_streaming',
      anthropicPromptCacheTtl: '1h',
    })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(baseRequest({
        modelId: 'anthropic/claude-opus-5-5@default',
        tools: [],
        speedTier: 'fast',
        finalOutput: {
          name: 'status_check',
          jsonSchema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false },
        },
      })))
      expect(events.at(-1)).toMatchObject({ type: 'done' })
      expect(seen[0]!.body).toMatchObject({
        anthropic_version: VERTEX_ANTHROPIC_VERSION,
        max_tokens: 128_000,
        speed: 'fast',
        cache_control: { type: 'ephemeral', ttl: '1h' },
        output_config: {
          effort: 'high',
          format: { type: 'json_schema', schema: { type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'], additionalProperties: false } },
        },
      })
      expect(seen[0]!.body).not.toHaveProperty('diagnostics')
    } finally {
      provider.destroy()
    }
  })

  it.each([401, 429, 503])('preserves token exchange HTTP %i through the Vertex Claude SDK', async status => {
    transport.fetch.mockImplementation(async (input, init) => {
      expect(new Request(input, init).url).toBe('https://oauth2.googleapis.com/token')
      return Response.json({ error: 'temporarily_unavailable', error_description: 'private fixture' }, {
        status, headers: { 'retry-after': '12' },
      })
    })
    const provider = new AnthropicMessagesProvider({
      provider: 'google-vertex', apiKey: serviceAccount.json, baseUrl: regionalVertexUrl,
      model: 'anthropic/claude-sonnet-4-6@default', requestMode: 'non_streaming',
    })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(baseRequest({ tools: [] })))
      expect(events.at(-1)).toMatchObject({ type: 'error', retryable: status !== 401, retryAfterMs: 12000 })
      expect(readProviderRequestFailure(events.at(-1)!)).toMatchObject({ status, retryAfterMs: 12000 })
      expect(JSON.stringify(events)).not.toContain('private fixture')
      expect(transport.fetch).toHaveBeenCalledOnce()
    } finally { provider.destroy() }
  })

  it('ignores ambient ANTHROPIC_PROFILE on Vertex AI Anthropic requests without oauth beta headers', async () => {
    const previousProfile = process.env.ANTHROPIC_PROFILE
    process.env.ANTHROPIC_PROFILE = 'missing-ambient-profile'
    const wires: Request[] = []
    transport.fetch.mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      if (request.url === 'https://oauth2.googleapis.com/token') {
        return Response.json({ access_token: 'vertex-profile-isolated-token', expires_in: 3600 })
      }
      wires.push(request)
      return Response.json({
        id: 'msg_vertex_profile',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'Isolated.' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 12, output_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      })
    })
    const provider = new AnthropicMessagesProvider({
      provider: 'google-vertex',
      apiKey: serviceAccount.json,
      baseUrl: regionalVertexUrl,
      model: 'anthropic/claude-sonnet-4-6@default',
      requestMode: 'non_streaming',
    })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(baseRequest({ tools: [] })))
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done', finishReason: 'stop' })
      expect(wires).toHaveLength(1)
      expect(wires[0]!.headers.get('authorization')).toBe('Bearer vertex-profile-isolated-token')
      expect(wires[0]!.headers.get('anthropic-beta') ?? '').not.toContain('oauth-2025-04-20')
    } finally {
      provider.destroy()
      if (previousProfile === undefined) delete process.env.ANTHROPIC_PROFILE
      else process.env.ANTHROPIC_PROFILE = previousProfile
    }
  })

  it('keeps Vertex AI Anthropic JSON request bodies as plain strings without ReadableStream duplex mode', async () => {
    const capturedInits: Array<RequestInit | undefined> = []
    transport.fetch.mockImplementation(async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url === 'https://oauth2.googleapis.com/token') {
        return Response.json({ access_token: 'vertex-http1-token', expires_in: 3600 })
      }
      capturedInits.push(init)
      return Response.json({
        id: 'msg_vertex_http1',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: 'HTTP/1.1 safe.' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 4, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
      })
    })
    const provider = new AnthropicMessagesProvider({
      provider: 'google-vertex',
      apiKey: serviceAccount.json,
      baseUrl: regionalVertexUrl,
      model: 'anthropic/claude-sonnet-4-6@default',
      requestMode: 'non_streaming',
    })
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(baseRequest({ tools: [] })))
      expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
      expect(capturedInits).toHaveLength(1)
      expect(typeof capturedInits[0]?.body).toBe('string')
      expect((capturedInits[0] as Record<string, unknown>)?.duplex).toBeUndefined()
    } finally {
      provider.destroy()
    }
  })
})
