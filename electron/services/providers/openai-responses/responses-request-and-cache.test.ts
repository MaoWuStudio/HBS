// SPDX-License-Identifier: MPL-2.0
import {
  type HarnessModelRequest,
} from '@hongbaoshu/harness-core'
import { supportsQwenPromptCache } from '@shared/providers/capabilities/qwen'
import {
  configuredOpenAIServiceTierRoute,
  openAIModelSpeedTiers,
  resolveOpenAIServiceTierRoute,
  type ModelSpeedTier,
} from '@shared/providers/openaiServiceTier'
import { defineProviderTool } from '@shared/providers/providerToolProtocol'
import { describe, expect, it, vi } from 'vitest'

const host = vi.hoisted(() => vi.fn<typeof fetch>())
vi.mock('electron', async () => {
  const { createElectronMock } = await import('../../../test-support/electron-mock')
  return createElectronMock({ net: { fetch: host } }).electronMock
})

import type { ProviderConfig } from '../../ai/types'
import { OpenAICompatibleProvider } from '../openai-compatible/openai-compatible-core'
import { createOpenAICompatibleHarnessModelRequest } from '../openai-compatible/harness-request'
import { createProviderContinuation } from '../protocol/provider-continuation'
import { buildProviderRequestManifest, type ProviderRequestImageTokenEstimateInput } from '../protocol/provider-request-manifest'
import { estimateProviderImageTokens } from '@shared/runtime/context/providerImageTokenEstimate'
import {
  createTestHarnessModelRequest, createTestProviderConfig, createTestToolCall, createTestToolResultMessage,
  textPart, userTextMessage, ONE_PIXEL_PNG_BASE64,
} from '../test-support'
import { APPLY_PATCH_TOOL_NAME, buildOpenAIFreeformApplyPatchTool } from './apply-patch-tool'
import { createResponsesHarnessModelRequest } from './harness-model'
import { applyOpenAIResponsesPromptCachePolicy } from './prompt-cache-policy'
import { OpenAIResponsesProvider } from './provider'
import {
  buildOpenAIResponsesRequest,
  resolveOpenAIResponsesEndpoint,
} from './request'
import type {
  OpenAIResponsesInputItem,
} from './types'

describe('buildOpenAIResponsesRequest', () => {
  it('keeps DeepSeek search with ordinary functions except when forcing a named function', () => {
    const options = {
      model: 'deepseek-flash', promptCacheKey: 'key', history: [],
      tools: [{ name: 'access_tool_catalog', inputSchema: { type: 'object' } }],
      hostedTools: [{ type: 'deepseek_web_search' as const }],
    }
    expect(buildOpenAIResponsesRequest({ ...options, toolChoice: 'auto' }).tools).toMatchObject([
      { type: 'function', name: 'access_tool_catalog' }, { type: 'deepseek_web_search' },
    ])
    const toolChoice = { type: 'function' as const, name: 'access_tool_catalog' }
    const forced = buildOpenAIResponsesRequest({ ...options, toolChoice })
    expect(forced.tool_choice).toEqual(toolChoice)
    expect(forced.tools).toMatchObject([toolChoice])
  })

  it.each([
    ['openai', 2048, 1152, 2765],
    ['openai', 1600, 896, 1680],
    ['openai-codex', 1600, 896, 1680],
  ] as const)('uses %s original tool image dimensions (%i × %i) in the manifest without adding wire fields', (provider, width, height, tokens) => {
    const bytes = Buffer.from(ONE_PIXEL_PNG_BASE64, 'base64')
    bytes.writeUInt32BE(width, 16)
    bytes.writeUInt32BE(height, 20)
    const request = createTestHarnessModelRequest({
      modelId: 'gpt-6.1-terra',
      messages: [userTextMessage('Screen'), {
        role: 'assistant', content: [], toolCalls: [{ id: 'c', name: 'observe', arguments: {}, argumentsJson: '{}' }],
      }, {
        role: 'tool', toolResult: { callId: 'c', toolName: 'observe', status: 'completed', isError: false },
        content: [{ type: 'image', detail: 'original', width, height,
          source: { type: 'base64', mediaType: 'image/png', data: bytes.toString('base64') } }],
      }],
    })
    const wire = createResponsesHarnessModelRequest(createTestProviderConfig({ provider, model: 'gpt-6.1-terra' }), request)
    const imageTokenEstimator = vi.fn((image: ProviderRequestImageTokenEstimateInput) =>
      estimateProviderImageTokens({ provider, model: 'gpt-6.1-terra', image }))
    const manifest = buildProviderRequestManifest({ protocol: provider === 'openai' ? 'openai-responses' : 'openai-codex-responses', operation: 'responses.create',
      messages: Array.isArray(wire.input) ? wire.input : [], wireRequest: wire, imageTokenEstimator })
    expect(imageTokenEstimator).toHaveBeenCalledWith({ width, height, detail: 'original' })
    expect(imageTokenEstimator.mock.results[0]?.value.tokens).toBe(tokens)
    expect(manifest.promptTokenEstimate.messageTokens).toBeGreaterThanOrEqual(tokens)
    expect(JSON.stringify(wire.input)).not.toMatch(/"width"|"height"/)
  })

  it('keeps a function named like an inherited object property when custom overrides are present', () => {
    const request = buildOpenAIResponsesRequest({
      model: 'fixture', promptCacheKey: 'key', history: [], customTools: {},
      tools: [{ name: 'toString', inputSchema: { type: 'object' } }],
    })
    expect(request.tools).toMatchObject([{ type: 'function', name: 'toString' }])
  })

  it('rejects compaction items on the ordinary Responses replay path', () => {
    const compactionItem = {
      type: 'compaction',
      id: 'compaction-1',
      encrypted_content: 'opaque-compaction-state',
    } as unknown as OpenAIResponsesInputItem

    expect(() => buildOpenAIResponsesRequest({
      model: 'grok-4.5',
      promptCacheKey: 'session-123',
      history: [{ kind: 'responses_input', item: compactionItem }],
    })).toThrow('dedicated native compaction adapter')
  })

  it('lowers custom tool overrides in place without changing tool ordering and validates custom tool choice', () => {
    const customPatch = buildOpenAIFreeformApplyPatchTool()
    const request = buildOpenAIResponsesRequest({
      model: 'gpt-6.2-sol',
      promptCacheKey: 'session-custom-patch',
      history: [{ kind: 'message', role: 'user', content: 'Patch the file.' }],
      tools: [
        defineProviderTool({ name: 'read', inputSchema: { type: 'object', properties: {} } }),
        defineProviderTool({
          name: APPLY_PATCH_TOOL_NAME,
          async: true,
          inputSchema: { type: 'object', properties: { patch: { type: 'string' } }, required: ['patch'] },
        }),
        defineProviderTool({ name: 'edit', inputSchema: { type: 'object', properties: {} } }),
      ],
      customTools: { [APPLY_PATCH_TOOL_NAME]: customPatch },
      toolChoice: { type: 'custom', name: APPLY_PATCH_TOOL_NAME },
    })

    expect(request.tools).toEqual([
      { type: 'function', name: 'read', parameters: { type: 'object', properties: {} }, strict: false },
      { ...customPatch, async: true },
      { type: 'function', name: 'edit', parameters: { type: 'object', properties: {} }, strict: false },
    ])
    expect(request.tool_choice).toEqual({ type: 'custom', name: APPLY_PATCH_TOOL_NAME })
    expect(() => buildOpenAIResponsesRequest({
      model: 'gpt-6.2-sol',
      promptCacheKey: 'session-custom-patch-missing',
      history: [],
      toolChoice: { type: 'custom', name: APPLY_PATCH_TOOL_NAME },
    })).toThrow('Forced custom tool "apply_patch" is not declared')
  })

  it('requires the caller to supply a stable prompt cache key', () => {
    expect(() => buildOpenAIResponsesRequest({
      model: 'grok-4.5',
      promptCacheKey: '   ',
      history: [],
    })).toThrow('prompt cache key')
  })
})

describe('resolveOpenAIResponsesEndpoint', () => {
  it('rejects a forced function removed by hosted selection on the final wire', () => {
    expect(() => buildOpenAIResponsesRequest({
      model: 'grok-4.5', promptCacheKey: 'forced-search', history: [],
      hostedTools: [{ type: 'web_search' }], toolChoice: { type: 'function', name: 'web_search' },
    })).toThrow('not declared in the final request')
  })

  it('resolves /responses beneath the versioned xAI base URL', () => {
    expect(resolveOpenAIResponsesEndpoint('https://api.x.ai/v1'))
      .toBe('https://api.x.ai/v1/responses')
  })
})

describe('Meta Muse Responses tool history', () => {
  const provider = 'meta_muse'
  const modelId = 'muse-spark-1.3'
  const config = createTestProviderConfig({ provider, model: modelId })
  const call = createTestToolCall('lookup-1', 'lookup', {})
  const reasoning = { type: 'reasoning', id: 'r', summary: [], encrypted_content: 'opaque' }
  const message = { type: 'message', role: 'assistant', phase: 'commentary', content: [{ type: 'output_text', text: 'Checking' }] }
  const tool = { type: 'function_call', call_id: call.id, name: call.name, arguments: call.argumentsJson }
  const continuation = createProviderContinuation({
    provider, modelId, protocol: 'openai-responses', endpoint: 'https://api.meta.ai/v1',
  }, { outputItems: [reasoning, message, tool] })

  it.each(['native', 'switched', 'portable'])('preserves the tool preamble and final answer for %s history', mode => {
    const request = createTestHarnessModelRequest({
      modelId: mode === 'switched' ? 'muse-ember-1.1' : modelId,
      messages: [
        userTextMessage('Question'),
        { role: 'assistant', content: [textPart('Checking')], toolCalls: [call], providerContinuation: mode === 'portable' ? undefined : continuation },
        createTestToolResultMessage(call, 'found'),
        { role: 'assistant', content: [textPart('Answer')] },
        userTextMessage('Next'),
      ],
    })
    const { input } = createResponsesHarnessModelRequest(config, request)
    expect(input.slice(1, -1)).toEqual([
      ...(mode === 'native' ? [reasoning, message] : [{ type: 'message', role: 'assistant', phase: 'commentary', content: 'Checking' }]),
      tool,
      { type: 'function_call_output', call_id: call.id, output: [{ type: 'input_text', text: 'found' }] },
      { role: 'assistant', content: 'Answer' },
    ])
  })

  it('restores missing commentary exactly once when native replay only retained part of the transaction', () => {
    for (const outputItems of [[reasoning], [reasoning, tool]]) {
      const providerContinuation = createProviderContinuation({
        provider, modelId, protocol: 'openai-responses', endpoint: 'https://api.meta.ai/v1',
      }, { outputItems })
      const request = createTestHarnessModelRequest({ modelId, messages: [
        userTextMessage('Check'),
        { role: 'assistant', content: [textPart('Checking')], toolCalls: [call], providerContinuation },
        createTestToolResultMessage(call, 'found'),
      ] })
      expect(createResponsesHarnessModelRequest(config, request).input.slice(1, -1)).toEqual([
        reasoning, { type: 'message', role: 'assistant', phase: 'commentary', content: 'Checking' }, tool,
      ])
    }
  })

  it('maps long parallel IDs on both sides without collisions or edits to the source history', () => {
    const prefix = 'a'.repeat(64)
    const ids = [prefix, prefix + 'b', prefix + 'c'.repeat(1236), 'call_hbs_1']
    const calls = ids.map((id, index) => createTestToolCall(id, 'lookup', { index }))
    const request = createTestHarnessModelRequest({
      modelId,
      messages: [
        userTextMessage('Check'),
        { role: 'assistant', content: [textPart('Checking')], toolCalls: calls },
        ...calls.map((item, index) => createTestToolResultMessage(item, String(index))).reverse(),
      ],
    })
    const { input } = createResponsesHarnessModelRequest(config, request)
    const wireIds = input.flatMap(item => item.type === 'function_call' ? [item.call_id] : [])
    expect(wireIds).toHaveLength(ids.length)
    expect(new Set(wireIds).size).toBe(ids.length)
    expect(wireIds[0]).toBe(prefix)
    expect(wireIds[3]).toBe(ids[3])
    for (const [index, id] of wireIds.entries()) {
      expect(id.length).toBeGreaterThan(0)
      expect(id.length).toBeLessThanOrEqual(64)
      expect(input).toContainEqual({ ...tool, call_id: id, arguments: calls[index]!.argumentsJson })
      expect(input).toContainEqual({ type: 'function_call_output', call_id: id, output: [{ type: 'input_text', text: String(index) }] })
    }
    expect(createResponsesHarnessModelRequest(config, request).input).toEqual(input)
    for (const override of [{ baseUrl: 'https://relay.example/v1' }, { protocolAdapterId: 'local:adapter' }, { provider: 'openai' }]) {
      const other = createResponsesHarnessModelRequest({ ...config, ...override }, request).input
      expect(other[1]).toEqual({ role: 'assistant', content: 'Checking' })
      expect(other.flatMap(item => item.type === 'function_call' ? [item.call_id] : [])).toEqual(ids)
      expect(other.flatMap(item => item.type === 'function_call_output' ? [item.call_id] : [])).toEqual(ids)
    }
  })
})

describe('GPT-6 service tiers at the model request boundary', () => {
  function request(modelId: string, speedTier?: ModelSpeedTier): HarnessModelRequest {
    return createTestHarnessModelRequest({
      sessionId: 'speed',
      turnId: 'turn',
      modelId,
      speedTier,
      cacheHint: { key: 'speed', stablePrefixMessageCount: 0 },
    })
  }

  it.each([
    ['gpt-6-sol', false, true], ['gpt-6-luna', false, true], ['gpt-6-astra', true, true],
    ['gpt-6.1-sol', true, true], ['gpt-6.1-terra', false, true],
    ['gpt-6.2-sol', true, false], ['gpt-6.2-astra', true, false], ['gpt-6.3-astra', false, false],
  ] as const)('matches catalog choices and wire values for %s', (model, ultrafast, flex) => {
    for (const route of ['responses', 'chat_completions', 'subscription'] as const) {
      const config = createTestProviderConfig({
        provider: route === 'subscription' ? 'openai-codex' : 'openai',
        model,
        ...(route === 'chat_completions' ? { openaiProtocol: route } : {}),
      })
      const tiers = openAIModelSpeedTiers(model, resolveOpenAIServiceTierRoute(config))
      const body = (tier?: ModelSpeedTier) => route === 'chat_completions'
        ? createOpenAICompatibleHarnessModelRequest(config, request(model, tier))
        : createResponsesHarnessModelRequest(config, request(model, tier))
      expect(body()).not.toHaveProperty('service_tier')
      for (const tier of ['standard', 'fast', 'flex', 'ultrafast'] as const) {
        const supported = tier === 'standard' || tier === 'fast'
          || (tier === 'flex' && flex && route !== 'subscription')
          || (tier === 'ultrafast' && ultrafast && route !== 'chat_completions')
        expect(tiers.includes(tier)).toBe(supported)
        if (!supported) {
          expect(() => body(tier)).toThrow('Service tier')
        } else if (tier === 'standard' && route === 'subscription') {
          expect(body(tier)).not.toHaveProperty('service_tier')
        } else {
          const expected = tier === 'standard' ? 'default' : tier === 'fast' && route === 'subscription' ? 'priority' : tier
          expect(body(tier).service_tier).toBe(expected)
        }
      }
    }
  })

  it('keeps OpenAI processing tier fields off custom endpoints and wire adapters', () => {
    const input = request('gpt-6.2-sol', 'fast')
    for (const config of [
      createTestProviderConfig({ provider: 'openai', baseUrl: 'https://example.test/v1' }),
      createTestProviderConfig({ provider: 'openai', protocolAdapterId: 'custom' }),
    ]) {
      expect(resolveOpenAIServiceTierRoute(config)).toBeUndefined()
      expect(createOpenAICompatibleHarnessModelRequest(config, input)).not.toHaveProperty('service_tier')
    }
  })

  it('uses the selected credential endpoint and honors mixed routing pools in the catalog', () => {
    const key = { name: 'Configured', configured: true as const, enabled: true }
    const config = { legacyContextWindowOverridesPresent: false, openaiProtocol: 'chat_completions' as const,
      apiKeys: [{ ...key, id: 'official' }, { ...key, id: 'gateway', baseUrl: 'https://example.test/v1' }] }
    expect(configuredOpenAIServiceTierRoute('openai', { ...config, activeApiKeyId: 'official' })).toBe('chat_completions')
    expect(configuredOpenAIServiceTierRoute('openai', { ...config, activeApiKeyId: 'gateway' })).toBeUndefined()
    expect(configuredOpenAIServiceTierRoute('openai', { ...config, keyRotationMode: 'round_robin' })).toBeUndefined()
    expect(configuredOpenAIServiceTierRoute('openai', { ...config, baseUrlUnavailable: true })).toBeUndefined()
    expect(configuredOpenAIServiceTierRoute('openai', { ...config, protocolAdapterIdUnavailable: true })).toBeUndefined()
  })
})

describe('Ark implicit cache routing', () => {
  const route = createTestProviderConfig({ provider: 'volcengine', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3/' })
  const request = createTestHarnessModelRequest({
    sessionId: 'private-session', modelId: 'ep-deployment-a', messages: [userTextMessage('Hello')],
    cacheHint: { key: 'shared-prefix', stablePrefixMessageCount: 0 },
  })

  it('shares an opaque key between Chat and Responses without linking parallel forks or endpoints', () => {
    const chat = createOpenAICompatibleHarnessModelRequest(route, request)
    const key = chat.prompt_cache_key
    expect(key).toMatch(/^[a-f0-9]{64}$/u)
    for (const project of [createOpenAICompatibleHarnessModelRequest, createResponsesHarnessModelRequest]) {
      const wire = project({ ...route, baseUrl: undefined }, { ...request, turnId: 'next', messages: [userTextMessage('Next')] })
      expect(wire.prompt_cache_key).toBe(key)
      expect(wire).not.toHaveProperty('prompt_cache_options')
      expect(wire).not.toHaveProperty('prompt_cache_retention')
      expect(project(route, { ...request, sessionId: 'fork' }).prompt_cache_key).not.toBe(key)
      expect(project(route, { ...request, modelId: 'ep-deployment-b' }).prompt_cache_key).not.toBe(key)
      for (const override of [{ baseUrl: 'https://relay.example/v1' }, { protocolAdapterId: 'custom' }]) {
        expect(project({ ...route, ...override }, request).prompt_cache_key).not.toBe(key)
      }
    }
  })
})

describe('Bailian Qwen4 and hosted Kimi explicit prefix caching', () => {
  const config: ProviderConfig = createTestProviderConfig({
    provider: 'qwen', model: 'qwen4-max', qwenPromptCacheTtl: '5m',
    baseUrl: 'https://workspace-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
  })
  const question = { role: 'user' as const, content: [textPart('Question')] }
  const request: HarnessModelRequest = createTestHarnessModelRequest({
    sessionId: 'session',
    turnId: 'turn',
    modelId: undefined,
    systemPrompt: 'Stable instructions',
    messages: [question],
    cacheHint: { key: 'session-cache', stablePrefixMessageCount: 0 },
    context: [{ content: [textPart('Shared context')], metadata: { placement: 'session_prefix' } }],
  })
  const marker = { mode: 'explicit' }
  const shared = expect.objectContaining({ prompt_cache_breakpoint: marker, text: expect.stringContaining('Shared context') })

  it.each(['5m', '1h'] as const)('marks stable prefixes and preserves the user question for %s', ttl => {
    const route = { ...config, qwenPromptCacheTtl: ttl }
    const options = { mode: 'explicit', ttl }
    const completion = createOpenAICompatibleHarnessModelRequest(route, request)
    expect(completion.prompt_cache_options).toEqual(options)
    expect(completion.messages).toEqual([
      { role: 'system', content: request.systemPrompt },
      { role: 'user', content: [shared] },
      { role: 'user', content: 'Question' },
    ])
    const response = createResponsesHarnessModelRequest(route, { ...request, modelId: 'qwen4-35b-a3b' })
    expect(response.prompt_cache_options).toEqual(options)
    expect(response.instructions).toBeUndefined()
    expect(response.prompt_cache_key).toBe(request.cacheHint.key)
    expect(response.input).toMatchObject([
      { role: 'system', content: [{ type: 'input_text', text: request.systemPrompt, prompt_cache_breakpoint: marker }] },
      { role: 'user', content: [shared] },
      { role: 'user' },
    ])
    expect(JSON.stringify(response.input.at(-1))).not.toContain('prompt_cache_breakpoint')
  })

  it('never pays for a dynamic system suffix or a breakpoint after it', () => {
    const prefix = '  Shared 😀'
    const dynamic = { ...request, systemPrompt: prefix + ' current turn', systemPromptCachePrefixLength: prefix.length }
    const wire = createResponsesHarnessModelRequest(config, dynamic)
    expect(wire.input[0]).toEqual({ role: 'system', content: [
      { type: 'input_text', text: prefix.trimStart(), prompt_cache_breakpoint: marker },
      { type: 'input_text', text: ' current turn' },
    ] })
    expect(JSON.stringify(wire.input.slice(1))).not.toContain('prompt_cache_breakpoint')
    expect(createOpenAICompatibleHarnessModelRequest(config, dynamic)).not.toHaveProperty('prompt_cache_options')
  })

  it('omits options entirely when Responses has no marked prefix', () => {
    const single = createResponsesHarnessModelRequest(config, { ...request, context: [], systemPrompt: undefined })
    const dynamic = createResponsesHarnessModelRequest(config, { ...request, systemPromptCachePrefixLength: 0 })
    expect(dynamic.instructions).toBe(request.systemPrompt)
    for (const wire of [single, dynamic]) {
      expect(wire).not.toHaveProperty('prompt_cache_options')
      expect(JSON.stringify(wire.input)).not.toContain('prompt_cache_breakpoint')
    }
    const contextOnly = createResponsesHarnessModelRequest(config, { ...request, systemPrompt: undefined })
    expect(contextOnly.prompt_cache_options).toEqual({ mode: 'explicit', ttl: '5m' })
    expect(contextOnly.input[0]).toMatchObject({ role: 'user', content: [shared] })
  })

  it('only uses an earlier user message when Chat has no shared session context', () => {
    const single = { ...request, context: [] }
    expect(createOpenAICompatibleHarnessModelRequest(config, single)).not.toHaveProperty('prompt_cache_options')
    expect(createOpenAICompatibleHarnessModelRequest(config, {
      ...single, messages: [question, question], turnStartMessageIndex: 0,
      cacheHint: { ...request.cacheHint, stablePrefixMessageCount: 1 },
    })).not.toHaveProperty('prompt_cache_options')
    const history = createOpenAICompatibleHarnessModelRequest(config, {
      ...single, messages: [question, { role: 'assistant', content: [textPart('Reply')] }, question],
      cacheHint: { ...request.cacheHint, stablePrefixMessageCount: 2 },
    })
    expect(history.messages).toMatchObject([
      { role: 'system' },
      { role: 'user', content: [{ type: 'text', text: 'Question', prompt_cache_breakpoint: marker }] },
      { role: 'assistant' },
      { role: 'user', content: 'Question' },
    ])
  })

  it('respects an explicit caller override and gates the setting on the official route', () => {
    expect(supportsQwenPromptCache(createTestProviderConfig({ provider: 'qwen', model: undefined }))).toBe(true)
    expect(supportsQwenPromptCache(createTestProviderConfig({ provider: 'qwen', model: undefined, baseUrl: 'https://example.com/v1' }))).toBe(false)
    const wire = { model: config.model, stream: true, input: [], instructions: 'Keep', prompt_cache_options: { mode: 'implicit' } } as const
    expect(applyOpenAIResponsesPromptCachePolicy(config, { ...wire, input: [] })).toEqual(wire)
  })

  it.each<Partial<ProviderConfig>>([
    { qwenPromptCacheTtl: 'default' }, { qwenPromptCacheTtl: undefined },
    { provider: 'custom' }, { baseUrl: 'https://dashscope.aliyuncs.com.evil.test/compatible-mode/v1' },
    { baseUrl: 'https://dashscope.aliyuncs.com/v1' }, { protocolAdapterId: 'third-party' },
    { oauthCredentials: { provider: 'xai', access: 'a', refresh: 'r', expires: 1, credentialId: 'id' } },
    { model: 'qwen4-max-preview' }, { model: 'qwen4-max-alias' }, { model: 'qwen3.8-max' }, { model: 'kimi-k3' },
  ])('omits paid options and markers outside exact opt-in %#', override => {
    const route = { ...config, ...override }
    for (const wire of [createOpenAICompatibleHarnessModelRequest(route, request), createResponsesHarnessModelRequest(route, request)]) {
      expect(wire).not.toHaveProperty('prompt_cache_options')
      expect(JSON.stringify(wire)).not.toContain('prompt_cache_breakpoint')
    }
  })

  it.each(['kimi-k3', 'kimi-k3.1-pro'])('keeps %s separate from Qwen4 and direct Kimi settings', modelId => {
    const route = { ...config, kimiChatPromptCacheTtl: '1h', kimiPromptCacheTtl: '1h' } as const
    for (const project of [createOpenAICompatibleHarnessModelRequest, createResponsesHarnessModelRequest]) {
      for (const qwenKimiPromptCacheTtl of [undefined, 'default'] as const) {
        const wire = project({ ...route, qwenKimiPromptCacheTtl }, { ...request, modelId })
        expect(wire).not.toHaveProperty('prompt_cache_options')
        expect(JSON.stringify(wire)).not.toContain('prompt_cache_breakpoint')
      }
      const both = { ...route, qwenKimiPromptCacheTtl: '1h' } as const
      expect(project(both, { ...request, modelId }).prompt_cache_options).toEqual({ ...marker, ttl: '1h' })
      expect(project(both, request)).toStrictEqual(project(config, request))
      expect(project({ ...both, qwenPromptCacheTtl: 'default' }, request)).not.toHaveProperty('prompt_cache_options')
      expect(project(both, { ...request, modelId, context: [], systemPrompt: undefined })).not.toHaveProperty('prompt_cache_options')
    }
  })

  it.each<Partial<ProviderConfig>>([
    { provider: 'custom' }, { provider: 'moonshotai', baseUrl: 'https://api.moonshot.ai/v1' },
    { baseUrl: 'https://dashscope.aliyuncs.com.evil.test/compatible-mode/v1' },
    { baseUrl: 'https://dashscope.aliyuncs.com/v1' }, { protocolAdapterId: 'third-party' },
    { oauthCredentials: { provider: 'xai', access: 'a', refresh: 'r', expires: 1, credentialId: 'id' } },
    { model: 'kimi-k3.1-pro-highspeed' }, { model: 'kimi-k3-preview' }, { model: 'relay/kimi-k3' },
  ])('omits hosted Kimi paid writes outside the official route and exact model %#', override => {
    const route: ProviderConfig = { ...config, model: 'kimi-k3', qwenKimiPromptCacheTtl: '1h', ...override }
    for (const wire of [createOpenAICompatibleHarnessModelRequest(route, request), createResponsesHarnessModelRequest(route, request)]) {
      expect(wire).not.toHaveProperty('prompt_cache_options')
      expect(JSON.stringify(wire)).not.toContain('prompt_cache_breakpoint')
    }
  })

  it.each(['kimi-k3', 'kimi-k3.1-pro'])('serializes %s breakpoints on both SDK transports and preserves missing or zero usage', async modelId => {
    const send = host
    for (const ttl of ['5m', '1h'] as const) for (const isChat of [true, false]) {
      const route: ProviderConfig = { ...config, apiKey: 'fixture', qwenKimiPromptCacheTtl: ttl }
      const provider = isChat ? new OpenAICompatibleProvider(route) : new OpenAIResponsesProvider(route)
      const total = ttl === '5m' ? 1024 : 0
      const details = modelId === 'kimi-k3' ? { cached_tokens: 128 } : {
        cached_tokens: 128, cache_write_tokens: total,
        ...(isChat ? { cache_creation_input_tokens: total, cache_creation: {
          ephemeral_5m_input_tokens: total, ephemeral_1h_input_tokens: 0,
        } } : { cache_write_tokens_details: { ttl_5m_tokens: total, ttl_1h_tokens: 0 } }),
      }
      const frames = isChat ? [{
        id: 'chat', object: 'chat.completion.chunk', model: modelId, created: 1,
        choices: [{ index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }],
      }, {
        choices: [], usage: { prompt_tokens: 1500, completion_tokens: 1, total_tokens: 1501, prompt_tokens_details: details },
      }] : [{
        type: 'response.completed', sequence_number: 1, response: {
          id: 'response', object: 'response', model: modelId, status: 'completed', created_at: 1,
          output: [{ type: 'message', id: 'msg', role: 'assistant', status: 'completed',
            content: [{ type: 'output_text', text: 'OK', annotations: [] }] }],
          usage: { input_tokens: 1500, output_tokens: 1, total_tokens: 1501, input_tokens_details: details },
        },
      }]
      send.mockResolvedValueOnce(new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('')
        + (isChat ? 'data: [DONE]\n\n' : ''), { headers: { 'content-type': 'text/event-stream' } }))
      try {
        const events = []
        for await (const event of provider.harnessModel.stream({ ...request, modelId })) events.push(event)
        expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
        expect(send).toHaveBeenCalledOnce()
        const [url, init] = send.mock.calls[0]!
        expect(String(url)).toBe(config.baseUrl + (isChat ? '/chat/completions' : '/responses'))
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        expect(body).toMatchObject({ model: modelId, stream: true, prompt_cache_options: { ...marker, ttl } })
        if (isChat) expect(body.stream_options).toEqual({ include_usage: true })
        else expect(body).not.toHaveProperty('stream_options')
        const items = (isChat ? body.messages : body.input) as unknown[]
        expect(items[0]).toEqual({ role: 'system', content: isChat ? request.systemPrompt
          : [{ type: 'input_text', text: request.systemPrompt, prompt_cache_breakpoint: marker }] })
        expect(items[1]).toEqual({ role: 'user', content: [shared] })
        expect(JSON.stringify(items.at(-1))).not.toContain('prompt_cache_breakpoint')
        const usage = events.find(event => event.type === 'usage')?.usage
        expect(usage).toMatchObject({ inputTokens: 1500, cachedInputTokens: 128 })
        if (modelId === 'kimi-k3') {
          expect(usage).not.toHaveProperty('cacheWriteInputTokens')
          expect(usage).not.toHaveProperty('cacheWriteTokensByTtl')
        } else {
          expect(usage).toMatchObject({ cacheWriteInputTokens: total, cacheWriteTokensByTtl: { '5m': total, '1h': 0 } })
        }
      } finally {
        provider.destroy()
        send.mockReset()
      }
    }
  })
})
