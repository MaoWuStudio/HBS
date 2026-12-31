// SPDX-License-Identifier: MPL-2.0
import {
  createHarnessCore,
  createInMemoryHarnessStorage,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessReasoningOptions,
} from '@hongbaoshu/harness-core'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { MIMO_DEFAULT_BASE_URL } from '@shared/providers/providerDefaults'
import { DEEPSEEK_HOSTED_WEB_SEARCH_PROFILE_ID } from '@shared/providers/providerHostedTools'
import { createReasoningRuntimeConfig } from '@shared/runtime/reasoningRuntime'
import { net } from 'electron'
import OpenAI from 'openai'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', async () => {
  const { createElectronMock } = await import('../../../test-support/electron-mock')
  return createElectronMock().electronMock
})

import { OpenAICompatibleProvider } from './openai-compatible-core'
import type { ProviderConfig } from '../../ai/types'
import { projectHbsHarnessReasoningOptions } from '../../harness/model-adapters/harness-reasoning'
import { googleServiceAccountFixture } from '../auth/test-support/google-service-account'
import { readProviderRequestFailure } from '../protocol/provider-request-failure'
import { observeProjectedProviderRequestManifests, observeProviderRequestManifests } from '../protocol/provider-request-manifest-observer'
import { collectModelEvents, createTestHarnessModelRequest, createTestProviderConfig, textPart } from '../test-support'
import {
  createOpenAICompatibleHarnessModel,
  createOpenAICompatibleHarnessModelRequest,
  type OpenAICompatibleHarnessModelClient,
} from './openai-compatible-harness-model'

describe('official compatible reasoning through the public sampling boundary', () => {
  function request(reasoning?: HarnessReasoningOptions): HarnessModelRequest {
    return createTestHarnessModelRequest({
      sessionId: 'official-wire',
      turnId: 'turn',
      modelId: undefined,
      cacheHint: { key: 'official-wire', stablePrefixMessageCount: 0 },
      reasoning,
    })
  }

  it('leaves the Chat effort default to OpenAI and keeps an explicit selection', () => {
    const config = createTestProviderConfig({ provider: 'openai', model: 'gpt-6.1-terra', openaiProtocol: 'chat_completions' })
    expect(createOpenAICompatibleHarnessModelRequest(config, request())).not.toHaveProperty('reasoning_effort')
    expect(createOpenAICompatibleHarnessModelRequest(config, request({ enabled: true, effort: 'medium' })))
      .toHaveProperty('reasoning_effort', 'medium')
  })

  it.each([
    ['meta_muse', 'muse-wonder-1.0', 'off', { reasoning_effort: 'minimal' }],
    ['meta_muse', 'muse-spark-1.2', 'max', { reasoning_effort: 'xhigh' }],
    ['meta_muse', 'muse-spark-1.3', 'max', { reasoning_effort: 'max' }],
    ['meta_muse', 'muse-ember-1.1', 'mid', { reasoning_effort: 'medium' }],
    ['xiaomi_mimo', 'mimo-v2.6-pro', 'high', { thinking: { type: 'enabled' } }],
    ['xiaomi_mimo', 'mimo-v2.6-flash', 'off', { thinking: { type: 'disabled' } }],
    ['tencent_hunyuan', 'hy4', 'off', { reasoning_effort: 'no_think' }],
    ['tencent_hunyuan', 'hy4-flash', 'low', { reasoning_effort: 'high' }],
    ['tencent_hunyuan', 'hy3', 'low', { reasoning_effort: 'low' }],
    ['tencent_hunyuan', 'hy3', 'max', { reasoning_effort: 'high' }],
    ['qwen', 'qwen4-max', 'max', { enable_thinking: true, reasoning_effort: 'xhigh', thinking_display: 'summarized' }],
    ['qwen', 'qwen4-max', 'off', { enable_thinking: false }],
    ['qwen', 'qwen4-35b-a3b', 'high', { enable_thinking: true, reasoning_effort: 'high' }],
    ['zhipuai', 'glm-5.4', 'max', { thinking: { type: 'enabled' }, reasoning_effort: 'max' }],
    ['minimax', 'MiniMax-M4-Highspeed', 'max', { reasoning_effort: 'max' }],
    ['volcengine', 'doubao-seed-evolving', 'max', { thinking: { type: 'enabled' }, reasoning_effort: 'high' }],
    ['qwen', 'qwen3.8-max', 'xhigh', { enable_thinking: true, reasoning_effort: 'xhigh' }],
    ['qwen', 'qwen3.8-max', 'max', { enable_thinking: true, reasoning_effort: 'xhigh' }],
    ['qwen', 'qwen3.8-flash', 'off', { enable_thinking: false }],
    ['qwen', 'qwen3.5-397b-a17b', 'off', { enable_thinking: false }],
    ['moonshotai', 'kimi-k3.1-pro', 'xhigh', { reasoning_effort: 'high' }],
    ['moonshotai', 'kimi-k3.1-pro', 'max', { reasoning_effort: 'max' }],
    ['moonshotai', 'kimi-k3.2-flash', 'mid', { reasoning_effort: 'medium' }],
    ['moonshotai', 'kimi-k3.2-flash', 'xhigh', { reasoning_effort: 'xhigh' }],
    ['moonshotai', 'kimi-k2.6', 'off', { thinking: { type: 'disabled' } }],
    ['moonshotai', 'kimi-k2.7-code', 'low', {}],
    ['zhipuai', 'glm-5.3', 'xhigh', { thinking: { type: 'enabled' }, reasoning_effort: 'high' }],
    ['zhipuai', 'glm-5.3', 'max', { thinking: { type: 'enabled' }, reasoning_effort: 'max' }],
    ['zhipuai', 'glm-5.2', 'low', { thinking: { type: 'enabled' }, reasoning_effort: 'high' }],
    ['zhipuai', 'glm-5.2', 'high', { thinking: { type: 'enabled' }, reasoning_effort: 'high' }],
    ['zhipuai', 'glm-5.2', 'max', { thinking: { type: 'enabled' }, reasoning_effort: 'max' }],
    ['zhipuai', 'glm-5.2', 'off', { thinking: { type: 'disabled' } }],
    ['minimax', 'MiniMax-M4', 'low', { reasoning_effort: 'low' }],
    ['minimax', 'MiniMax-M4', 'mid', { reasoning_effort: 'medium' }],
    ['minimax', 'MiniMax-M4', 'high', { reasoning_effort: 'high' }],
    ['minimax', 'MiniMax-M4', 'xhigh', { reasoning_effort: 'xhigh' }],
    ['minimax', 'MiniMax-M4', 'max', { reasoning_effort: 'max' }],
    ['minimax', 'MiniMax-M3.1-Flash', 'xhigh', { reasoning_effort: 'xhigh' }],
    ['minimax', 'MiniMax-M3.1-Flash', 'max', { reasoning_effort: 'max' }],
    ['volcengine', 'doubao-seed-2-1-pro-260915', 'low', { thinking: { type: 'enabled' }, reasoning_effort: 'low' }],
    ['volcengine', 'doubao-seed-2-1-pro-260915', 'mid', { thinking: { type: 'enabled' }, reasoning_effort: 'medium' }],
    ['volcengine', 'doubao-seed-2-1-pro-260915', 'high', { thinking: { type: 'enabled' }, reasoning_effort: 'high' }],
    ['volcengine', 'doubao-seed-2-1-pro-260915', 'max', { thinking: { type: 'enabled' }, reasoning_effort: 'max' }],
    ['volcengine', 'doubao-seed-2-1-pro-260915', 'off', { thinking: { type: 'disabled' } }],
    ['volcengine', 'doubao-seed-1-6-250615', 'high', { thinking: { type: 'enabled' }, reasoning_effort: 'high' }],
    ['volcengine', 'doubao-seed-1-6-250615', 'off', { thinking: { type: 'disabled' } }],
    ['volcengine', 'doubao-1-5-thinking-pro-250415', 'high', { thinking: { type: 'enabled' } }],
    ['volcengine', 'doubao-1-5-thinking-pro-250415', 'off', { thinking: { type: 'disabled' } }],
  ] as const)('projects %s %s %s to its native request fields', (provider, model, tier, expected) => {
    const reasoning = projectHbsHarnessReasoningOptions(createReasoningRuntimeConfig({ provider, model, tier }))
    const wire = createOpenAICompatibleHarnessModelRequest(createTestProviderConfig({ provider, model, temperature: 0.3, maxTokens: undefined }), request(reasoning))
    expect(wire).toMatchObject(expected)
    expect(wire).not.toHaveProperty('thinking_budget')
    if (!('reasoning_effort' in expected)) expect(wire).not.toHaveProperty('reasoning_effort')
    if (model === 'kimi-k2.7-code') expect(wire).not.toHaveProperty('thinking')
    if (provider === 'moonshotai') expect(wire).not.toHaveProperty('temperature')
  })

  it.each(['MiniMax-M4', 'MiniMax-M4-Highspeed', 'MiniMax-M3.1-Flash', 'MiniMax-M3'])('respects fixed sampling on official MiniMax Chat %s', model => {
    const config = createTestProviderConfig({ provider: 'minimax', baseUrl: 'https://api.minimax.cn/v1', model, temperature: 0.3, topP: 0.4, maxTokens: 500 })
    const wire = createOpenAICompatibleHarnessModelRequest(config, request())
    expect(wire).not.toHaveProperty('temperature')
    expect(wire).not.toHaveProperty('top_p')
    expect(wire).toHaveProperty('max_completion_tokens', 500)
    expect(createOpenAICompatibleHarnessModelRequest({ ...config, baseUrl: 'https://example.org/v1' }, request()))
      .toMatchObject({ temperature: 0.3, top_p: 0.4, max_tokens: 500 })
  })

  it('uses MiMo fixed sampling by default and restores configured sampling when thinking is off', () => {
    const config = createTestProviderConfig({ provider: 'xiaomi_mimo', model: 'mimo-v2.6-pro-ultraspeed', baseUrl: MIMO_DEFAULT_BASE_URL + '/', temperature: 0.3, topP: 0.4, maxTokens: 500 })
    const wire = createOpenAICompatibleHarnessModelRequest(config, request())
    expect(wire).toHaveProperty('max_completion_tokens', 500)
    expect(wire).not.toHaveProperty('max_tokens')
    expect(wire).not.toHaveProperty('temperature')
    expect(wire).not.toHaveProperty('top_p')
    expect(wire).not.toHaveProperty('reasoning_effort')
    expect(createOpenAICompatibleHarnessModelRequest(config, request({ enabled: false, effort: 'none' })))
      .toMatchObject({ temperature: 0.3, top_p: 0.4, thinking: { type: 'disabled' } })
    for (const extra of [{ baseUrl: 'https://proxy.example/v1' }, { model: 'vendor/mimo-v2.6-pro' }, { model: 'mimo-next' }]) {
      const custom = createOpenAICompatibleHarnessModelRequest({ ...config, ...extra }, request({ enabled: true, effort: 'high' }))
      expect(custom).not.toHaveProperty('thinking')
      expect(custom).toHaveProperty('temperature', 0.3)
    }
  })

  it('uses the Meta Chat output limit with no Responses-only reasoning fields', () => {
    const config = createTestProviderConfig({ provider: 'meta_muse', model: 'muse-wonder-1.0', maxTokens: 750, temperature: 0.6 })
    const wire = createOpenAICompatibleHarnessModelRequest(config, request({ enabled: true, effort: 'max', summary: 'auto' }))
    expect(wire).toMatchObject({ max_completion_tokens: 750, temperature: 0.6, reasoning_effort: 'max' })
    expect(wire).not.toHaveProperty('max_tokens')
    expect(wire).not.toHaveProperty('reasoning')
    expect(wire).not.toHaveProperty('include')
  })

  it('only enables GLM tool streaming on official streaming requests with functions', () => {
    const config = createTestProviderConfig({ provider: 'zhipuai', model: 'glm-5.4', maxTokens: undefined })
    const withTools = { ...request(), tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} } }] }
    expect(createOpenAICompatibleHarnessModelRequest(config, withTools)).toHaveProperty('tool_stream', true)
    expect(createOpenAICompatibleHarnessModelRequest(config, request())).not.toHaveProperty('tool_stream')
    for (const change of [{ requestMode: 'non_streaming' as const }, { baseUrl: 'https://relay.example/v1' }, { model: 'glm-5.2' }]) {
      expect(createOpenAICompatibleHarnessModelRequest({ ...config, ...change }, withTools)).not.toHaveProperty('tool_stream')
    }
  })

  it('keeps explicit Qwen thinking budgets exclusive with effort and does not invent preservation preferences', () => {
    const wire = createOpenAICompatibleHarnessModelRequest(createTestProviderConfig({ provider: 'qwen', model: 'qwen3.8-max', maxTokens: undefined }), request({ enabled: true, effort: 'max', budgetTokens: 16384 }))
    expect(wire).toMatchObject({ enable_thinking: true, thinking_budget: 16384 })
    expect(wire).not.toHaveProperty('reasoning_effort')
    expect(wire).not.toHaveProperty('preserve_thinking')
  })

  it.each(['qwen', 'moonshotai', 'zhipuai', 'volcengine'])('keeps unknown %s parameters available for a real provider attempt', provider => {
    const wire = createOpenAICompatibleHarnessModelRequest(createTestProviderConfig({ provider, model: 'future-model', temperature: 0.3, maxTokens: undefined }), request({ enabled: true, effort: 'xhigh' }))
    expect(wire).toMatchObject({ reasoning_effort: 'xhigh', temperature: 0.3 })
  })

  it.each(['openai', 'custom', 'ollama'])('preserves the selected effort on compatible %s Chat routes', provider => {
    const model = 'gpt-5.5'
    const baseUrl = 'https://relay.example/v1'
    const config = createTestProviderConfig({ provider, model, baseUrl })
    for (const tier of ['xhigh', 'max'] as const) {
      const reasoning = projectHbsHarnessReasoningOptions(createReasoningRuntimeConfig({ provider, model, tier, endpoint: baseUrl }))
      expect(createOpenAICompatibleHarnessModelRequest(config, request(reasoning))).toHaveProperty('reasoning_effort', tier)
    }
    expect(createOpenAICompatibleHarnessModelRequest(config, request())).not.toHaveProperty('reasoning_effort')
  })

  it('uses OpenRouter Chat reasoning controls only on its direct endpoint', () => {
    const config = createTestProviderConfig({
      provider: 'openai', model: 'openai/gpt-5.5', baseUrl: 'https://openrouter.ai/api/v1/', openaiProtocol: 'chat_completions',
    })
    for (const effort of ['xhigh', 'max', 'none'] as const) {
      const wire = createOpenAICompatibleHarnessModelRequest(config, request({ enabled: effort !== 'none', effort }))
      expect(wire.reasoning).toEqual({ effort })
      expect(wire).not.toHaveProperty('reasoning_effort')
    }
    expect(createOpenAICompatibleHarnessModelRequest(config, request())).not.toHaveProperty('reasoning')
    for (const overrides of [{ baseUrl: 'https://openrouter.ai.example/api/v1' }, { protocolAdapterId: 'test:adapter' }]) {
      const wire = createOpenAICompatibleHarnessModelRequest({ ...config, ...overrides }, request({ enabled: true, effort: 'max' }))
      expect(wire.reasoning_effort).toBe('max')
      expect(wire).not.toHaveProperty('reasoning')
    }
  })

  it('honors MiniMax hosted Flash effort and sampling controls on Chat', () => {
    const config = createTestProviderConfig({
      provider: 'minimax', model: 'DeepSeek-Flash', baseUrl: 'https://api.minimaxi.com/v1', temperature: 0, topP: 0.95,
    })
    const defaults = createOpenAICompatibleHarnessModelRequest(config, request())
    expect(defaults.top_p).toBe(0.95)
    expect(defaults).not.toHaveProperty('temperature')
    expect(defaults).not.toHaveProperty('reasoning_effort')
    for (const [tier, effort] of [['mid', 'medium'], ['xhigh', 'xhigh'], ['max', 'max'], ['off', 'none']] as const) {
      const reasoning = projectHbsHarnessReasoningOptions(createReasoningRuntimeConfig({
        provider: config.provider, model: config.model, endpoint: config.baseUrl, tier,
      }))
      const wire = createOpenAICompatibleHarnessModelRequest(config, request(reasoning))
      expect(wire.reasoning_effort).toBe(effort)
      expect(wire).toHaveProperty(tier === 'off' ? 'temperature' : 'top_p', tier === 'off' ? 0 : 0.95)
      expect(wire).not.toHaveProperty(tier === 'off' ? 'top_p' : 'temperature')
    }
    expect(createOpenAICompatibleHarnessModelRequest({ ...config, topP: 0.9 }, request())).not.toHaveProperty('top_p')
  })

  it.each([
    ['moonshotai', 'kimi-k2-thinking'],
    ['minimax', 'MiniMax-M2.7'],
  ] as const)('omits disabled reasoning wire fields on effort-less always-thinking %s %s', (provider, model) => {
    const wire = createOpenAICompatibleHarnessModelRequest(createTestProviderConfig({ provider, model, maxTokens: undefined }), request({ enabled: false, effort: 'none', summary: 'none' }))
    expect(wire).not.toHaveProperty('thinking')
    expect(wire).not.toHaveProperty('enable_thinking')
    expect(wire).not.toHaveProperty('reasoning_effort')
    expect(wire).not.toHaveProperty('reasoning_split')
  })

  it.each([
    ['qwen', 'qwen3.8-2.4t-a95b', { enable_thinking: true, reasoning_effort: 'low' }],
    ['moonshotai', 'kimi-k3.1-pro', { reasoning_effort: 'low' }],
    ['zhipuai', 'glm-5.3', { thinking: { type: 'enabled' }, reasoning_effort: 'low' }],
    ['minimax', 'MiniMax-M4', { reasoning_effort: 'low' }],
    ['minimax', 'MiniMax-M3.1-Flash', { reasoning_effort: 'low' }],
  ] as const)('sends minimal effort when reasoning is disabled on effort-capable always-thinking %s %s', (provider, model, expected) => {
    const wire = createOpenAICompatibleHarnessModelRequest(createTestProviderConfig({ provider, model, maxTokens: undefined }), request({ enabled: false, effort: 'none', summary: 'none' }))
    expect(wire).toMatchObject(expected)
  })

  it.each([
    ['xiaomi_mimo', 'mimo-v2.6-pro', 'streaming'], ['xiaomi_mimo', 'mimo-v2.6-pro', 'non_streaming'],
    ['xiaomi_mimo', 'mimo-v2.6-flash', 'streaming'], ['xiaomi_mimo', 'mimo-v2.6-flash', 'non_streaming'],
    ['qwen', 'qwen3.8-max', 'streaming'], ['qwen', 'qwen3.8-max', 'non_streaming'],
    ['relay-auto', 'opaque', 'streaming'], ['relay-auto', 'opaque', 'non_streaming'],
    ['moonshotai', 'kimi-k3.1-pro', 'streaming'], ['moonshotai', 'kimi-k3.1-pro', 'non_streaming'],
    ['zhipuai', 'glm-5.3', 'streaming'], ['zhipuai', 'glm-5.3', 'non_streaming'],
    ['volcengine', 'doubao-seed-2-1-pro-260915', 'streaming'], ['volcengine', 'doubao-seed-2-1-pro-260915', 'non_streaming'],
    ['qwen', 'qwen4-max', 'streaming'], ['qwen', 'qwen4-max', 'non_streaming'],
  ] as const)('continues %s %s after a failed tool with original reasoning using SDK %s transport', async (provider, model, requestMode) => {
    const wires: Record<string, unknown>[] = []
    const encrypted = provider === 'volcengine' || model === 'qwen4-max'
    const thought = model === 'mimo-v2.6-flash' ? '' : 'Native thought before tool.'
    const baseUrl = provider === 'xiaomi_mimo' ? MIMO_DEFAULT_BASE_URL
      : model === 'qwen4-max' ? 'https://dashscope.aliyuncs.com/compatible-mode/v1'
      : provider === 'volcengine' ? 'https://ark.cn-beijing.volces.com/api/v3' : 'https://official.example/v1'
    const config: ProviderConfig = createTestProviderConfig({ provider, model, apiKey: 'fixture-key', baseUrl, requestMode, temperature: 0.2, maxTokens: undefined })
    const field = provider === 'relay-auto'
      ? requestMode === 'streaming' ? 'reasoning_text' : 'thinking'
      : 'reasoning_content'
    const client = new OpenAI({ apiKey: 'fixture-key', baseURL: config.baseUrl, maxRetries: 0, fetch: async (_url, init) => {
      const wire = JSON.parse(String(init?.body)) as Record<string, unknown>
      wires.push(wire)
      if (provider === 'relay-auto') {
        expect(wire.model).toBe('opaque')
        expect(wire).not.toHaveProperty('enable_thinking')
        expect(wire).not.toHaveProperty('thinking_display')
      }
      const first = wires.length === 1
      const message = first
        ? { role: 'assistant', content: null, [field]: thought, tool_calls: [{ id: 'lookup-1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] }
        : { role: 'assistant', content: 'The lookup failed; here is the observed result.', [field]: 'Native thought after result.' }
      const finish = first ? 'tool_calls' : 'stop'
      const usage = { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 }
      const base = { id: `completion-${wires.length}`, model, object: 'chat.completion', created: 0 }
      const opaque = first && encrypted ? { encrypted_content: 'opaque-first' } : undefined
      if (requestMode === 'non_streaming') return Response.json({ ...base, choices: [{ index: 0, message: { ...message, ...opaque }, finish_reason: finish }], usage })
      const split = first && provider === 'xiaomi_mimo' && thought.length > 0
      const delta = { ...message, ...(split ? { reasoning_content: thought.slice(7) } : {}),
        ...(message.tool_calls ? { tool_calls: message.tool_calls.map((call, index) => ({ ...call, index })) } : {}) }
      const frame = (choice: unknown) => `data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices: [choice], usage })}\n\n`
      const prefix = split ? frame({ index: 0, delta: { reasoning_content: thought.slice(0, 7) }, finish_reason: null })
        : opaque ? frame({ index: 0, delta: { ...opaque, content: '', reasoning_content: '' }, finish_reason: null }) : ''
      return new Response(prefix + frame({ index: 0, delta, finish_reason: finish }) + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    } })
    const storage = createInMemoryHarnessStorage()
    const modelAdapter = () => createOpenAICompatibleHarnessModel({ getConfig: () => config,
      getClient: () => client as unknown as OpenAICompatibleHarnessModelClient, registerAbortController: () => () => undefined })
    const execute = vi.fn(() => { throw new Error('Lookup fixture failure') })
    const core = () => createHarnessCore({ storage, model: modelAdapter(), tools: [{ name: 'lookup',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute }] })
    const events = []
    for await (const event of core().runTurn({ sessionId: 'official-continuation', message: [textPart('Look up the record.')], reasoning: { enabled: true, effort: 'high', summary: 'auto' } })) events.push(event)
    expect(events.at(-1)?.type, JSON.stringify(events.filter(event => event.type === 'turn_failed'))).toBe('turn_completed')
    expect(execute).toHaveBeenCalledTimes(1)
    expect(wires).toHaveLength(2)
    const history = wires[1].messages as Record<string, unknown>[]
    expect(history).toContainEqual(expect.objectContaining({ role: 'assistant', [field]: thought }))
    if (encrypted) expect(history.find(item => item.role === 'assistant')).toHaveProperty('encrypted_content', 'opaque-first')
    expect(history.find(message => message.role === 'tool')?.content).toContain('Lookup fixture failure')
    if (model === 'qwen3.8-max') expect(wires[1]).toMatchObject({ enable_thinking: true, reasoning_effort: 'xhigh' })
    if (model === 'qwen4-max') expect(wires[1]).toMatchObject({ enable_thinking: true, reasoning_effort: 'high', thinking_display: 'summarized' })
    if (provider === 'moonshotai') expect(wires[1]).not.toHaveProperty('temperature')
    for await (const _ of core().runTurn({ sessionId: 'official-continuation', message: [textPart('Recall the result.')], reasoning: { enabled: true, effort: 'high' } })) { /* drain fresh runtime */ }
    expect((wires[2].messages as Record<string, unknown>[])).toContainEqual(expect.objectContaining({ role: 'assistant', [field]: thought }))
    if (encrypted) expect(wires[2].messages).toContainEqual(expect.objectContaining({ role: 'assistant', encrypted_content: 'opaque-first' }))
    expect(execute).toHaveBeenCalledTimes(1)
  })
})

describe('OpenAICompatibleProvider raw HarnessModel integration', () => {
  type CompletionCreate = (
    request: Readonly<Record<string, unknown>>,
    options?: Readonly<{ signal?: AbortSignal; maxRetries?: number }>,
  ) => Promise<AsyncIterable<Readonly<Record<string, unknown>>>>

  interface MutableProviderInternals {
    client: unknown
    createClient: () => unknown
  }

  function modelRequest(
    overrides: Partial<HarnessModelRequest> = {},
  ): HarnessModelRequest {
    return createTestHarnessModelRequest({
      sessionId: 'raw-openai-session',
      turnId: 'raw-openai-turn',
      modelId: undefined,
      cacheHint: { key: 'raw-openai-session', stablePrefixMessageCount: 0 },
      ...overrides,
    })
  }

  function completionChunk(
    model: string,
    content: string | null,
    finishReason: string | null,
  ): Readonly<Record<string, unknown>> {
    return Object.freeze({
      id: `chatcmpl-${model}`,
      object: 'chat.completion.chunk',
      created: 0,
      model,
      choices: [{
        index: 0,
        delta: content === null ? {} : { role: 'assistant', content },
        finish_reason: finishReason,
        logprobs: null,
      }],
    })
  }

  function completedStream(model: string, answer: string) {
    return {
      async *[Symbol.asyncIterator]() {
        yield completionChunk(model, answer, null)
        yield completionChunk(model, null, 'stop')
      },
    }
  }

  function client(create: CompletionCreate): unknown {
    return { chat: { completions: { create } } }
  }

  function installClient(provider: OpenAICompatibleProvider, create: CompletionCreate): void {
    ;(provider as unknown as MutableProviderInternals).client = client(create)
  }

  afterEach(() => {
    vi.mocked(net.fetch).mockReset()
    vi.unstubAllEnvs()
  })

  it('accepts Kimi TTL response headers only on the official route with a matching body total', async () => {
    const provider = new OpenAICompatibleProvider(createTestProviderConfig({ provider: 'moonshotai', apiKey: 'key', model: 'kimi-k3', kimiChatPromptCacheTtl: '5m', maxTokens: undefined }))
    const fetch = vi.mocked(net.fetch)
    const send = async (long: string) => {
      const frames = [completionChunk('kimi-k3', 'ok', 'stop'), { choices: [], usage: {
        prompt_tokens: 100, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 10, cache_write_tokens: 80 },
      } }]
      fetch.mockResolvedValueOnce(new Response(frames.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream', 'Msh-Usage-Cache-Write-Tokens-5m': '0', 'Msh-Usage-Cache-Write-Tokens-1h': long } }))
      const events = await collectModelEvents(provider.harnessModel.stream(modelRequest()))
      const counters = events.find(event => event.type === 'usage')?.usage
      expect(counters?.cacheWriteInputTokens).toBe(80)
      return counters?.cacheWriteTokensByTtl
    }
    expect(await send('80')).toEqual({ '5m': 0, '1h': 80 })
    expect(await send('81')).toBeUndefined()
    expect(await send('8e1')).toBeUndefined()
    provider.updateConfig({ baseUrl: 'https://relay.example/v1' })
    expect(await send('80')).toBeUndefined()
  })

  it('shares TokenHub context keys across forks but isolates session routing by session and credential', async () => {
    const provider = new OpenAICompatibleProvider(createTestProviderConfig({ provider: 'tencent_hunyuan', apiKey: 'key-a', apiKeyEntryId: 'primary', model: 'hy4', maxTokens: undefined }))
    const fetch = vi.mocked(net.fetch)
    const send = async (sessionId: string) => {
      const frames = [completionChunk('hy4', 'ok', null), completionChunk('hy4', null, 'stop')]
      fetch.mockResolvedValueOnce(new Response(frames.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } }))
      expect(await collectModelEvents(provider.harnessModel.stream(modelRequest({ sessionId })))).toContainEqual({ type: 'done', finishReason: 'stop' })
      const init = fetch.mock.calls.at(-1)?.[1]
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      return { key: body.prompt_cache_key, id: new Headers(init?.headers).get('X-Session-ID') }
    }
    const first = await send('parent-session')
    expect(first.key).toMatch(/^[0-9a-f]{64}$/u)
    expect(first.id).toMatch(/^[0-9a-f]{64}$/u)
    expect(first.id).not.toBe(first.key)
    expect(await send('parent-session')).toEqual(first)
    const fork = await send('child-session')
    expect(fork.key).toBe(first.key)
    expect(fork.id).not.toBe(first.id)
    provider.updateConfig({ apiKeyEntryId: 'other' })
    expect((await send('parent-session')).id).not.toBe(first.id)
    provider.updateConfig({ apiKeyEntryId: 'primary' })
    provider.updateConfig({ apiKey: 'key-b' })
    expect((await send('parent-session')).id).not.toBe(first.id)
    provider.updateConfig({ baseUrl: 'https://relay.example/v1' })
    expect(await send('parent-session')).toEqual({ key: undefined, id: null })
  })

  it('reports only the authorized Vertex Chat send, excluding failed or successful token exchanges', async () => {
    const request = modelRequest()
    const progress = vi.fn()
    const detach = observeProviderRequestManifests(request.cacheHint, vi.fn(), progress)
    const provider = new OpenAICompatibleProvider(createTestProviderConfig({ provider: 'google-vertex', apiKey: googleServiceAccountFixture.json, baseUrl: googleVertexBaseUrl('hbs-test'), model: 'google/gemini-3.8-flash', maxTokens: undefined }))
    vi.mocked(net.fetch).mockResolvedValueOnce(Response.json({ error: 'invalid_grant' }, { status: 400 }))
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(request))
      expect(events.at(-1)?.type).toBe('error')
      expect(net.fetch).toHaveBeenCalledOnce()
      expect(String(vi.mocked(net.fetch).mock.calls[0][0])).toBe('https://oauth2.googleapis.com/token')
      expect(progress).not.toHaveBeenCalled()

      const frames = [completionChunk('google/gemini-3.8-flash', 'ok', null), completionChunk('google/gemini-3.8-flash', null, 'stop')]
      vi.mocked(net.fetch)
        .mockResolvedValueOnce(Response.json({ access_token: 'test-token', expires_in: 3600 }))
        .mockImplementationOnce(async () => {
          expect(progress).not.toHaveBeenCalled()
          return new Response(frames.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
            { headers: { 'content-type': 'text/event-stream' } })
        })
      expect(await collectModelEvents(provider.harnessModel.stream(request))).toContainEqual({ type: 'done', finishReason: 'stop' })
      expect(net.fetch).toHaveBeenCalledTimes(3)
      expect(progress.mock.calls).toEqual([['sent'], ['connected', expect.objectContaining({
        transport: 'http', first: expect.any(Number), last: expect.any(Number),
      })]])
    } finally {
      detach()
    }
  })

  it('observes Chat HTTP dispatch per credential and ignores late headers after detachment', async () => {
    const request = modelRequest()
    const progress = vi.fn()
    const original = {}
    const detach = observeProviderRequestManifests(original, vi.fn(), progress)
    const project = observeProjectedProviderRequestManifests(original, request.cacheHint)
    const provider = new OpenAICompatibleProvider(createTestProviderConfig({ provider: 'openai', apiKey: 'fixture', model: 'gpt-5', maxTokens: undefined }))
    let respond!: (response: Response) => void
    vi.mocked(net.fetch).mockReturnValueOnce(new Promise<Response>(resolve => { respond = resolve }))
    try {
      const result = collectModelEvents(provider.harnessModel.stream(request))
      await vi.waitFor(() => expect(progress.mock.calls).toEqual([['sent']]))
      project?.()
      const frames = [completionChunk('gpt-5', 'ok', null), completionChunk('gpt-5', null, 'stop')]
      respond(new Response(frames.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } }))
      expect(await result).toContainEqual({ type: 'done', finishReason: 'stop' })
      expect(progress.mock.calls).toEqual([['sent']])
    } finally {
      project?.()
      detach()
    }
  })

  it('keeps one raw model while updateConfig supplies the latest client and config', async () => {
    const provider = new OpenAICompatibleProvider(createTestProviderConfig({
      provider: 'openai',
      apiKey: 'old-key',
      model: 'gpt-5',
      temperature: 0.1,
      maxTokens: undefined,
    }))
    const oldRequests: Readonly<Record<string, unknown>>[] = []
    const oldOptions: Array<Readonly<{ signal?: AbortSignal; maxRetries?: number }> | undefined> = []
    const oldCreate = vi.fn<CompletionCreate>(async (request, options) => {
      oldRequests.push(request)
      oldOptions.push(options)
      return completedStream('gpt-5', 'old answer')
    })
    installClient(provider, oldCreate)
    const rawModel = provider.harnessModel
    const capabilities = rawModel.capabilities

    await expect(collectModelEvents(rawModel.stream(modelRequest({ turnId: 'old-turn' }))))
      .resolves.toContainEqual({ type: 'done', finishReason: 'stop' })

    const newRequests: Readonly<Record<string, unknown>>[] = []
    const newOptions: Array<Readonly<{ signal?: AbortSignal; maxRetries?: number }> | undefined> = []
    const newCreate = vi.fn<CompletionCreate>(async (request, options) => {
      newRequests.push(request)
      newOptions.push(options)
      return completedStream('gpt-5-mini', 'new answer')
    })
    ;(provider as unknown as MutableProviderInternals).createClient = () => client(newCreate)
    provider.updateConfig({ apiKey: 'new-key', model: 'gpt-5-mini', temperature: 0.7 })

    await expect(collectModelEvents(rawModel.stream(modelRequest({ turnId: 'new-turn' }))))
      .resolves.toContainEqual({ type: 'done', finishReason: 'stop' })

    expect(provider.harnessModel).toBe(rawModel)
    expect(capabilities).toEqual({
      toolCalls: true,
      reasoning: true,
      finalOutputJsonSchema: true,
    })
    expect(provider.harnessModel.capabilities).toEqual(capabilities)
    expect(oldRequests).toEqual([expect.objectContaining({ model: 'gpt-5' })])
    expect(newRequests).toEqual([expect.objectContaining({ model: 'gpt-5-mini' })])
    expect(oldRequests[0]).not.toHaveProperty('temperature')
    expect(newRequests[0]).not.toHaveProperty('temperature')
    expect(oldOptions).toEqual([expect.objectContaining({ maxRetries: 0 })])
    expect(newOptions).toEqual([expect.objectContaining({ maxRetries: 0 })])
    expect('sendMessage' in provider).toBe(false)
  })

  it('shares stop(sessionId) with the raw model abort registry', async () => {
    const provider = new OpenAICompatibleProvider(createTestProviderConfig({
      provider: 'openai',
      apiKey: 'test-key',
      model: 'abort-model',
      maxTokens: undefined,
    }))
    let activeSignal: AbortSignal | undefined
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    installClient(provider, vi.fn<CompletionCreate>(async (_request, options) => {
      activeSignal = options?.signal
      return {
        async *[Symbol.asyncIterator]() {
          markStarted?.()
          await new Promise<never>((_resolve, reject) => {
            const rejectAbort = () => {
              const error = new Error('aborted')
              error.name = 'AbortError'
              reject(error)
            }
            if (activeSignal?.aborted) rejectAbort()
            else activeSignal?.addEventListener('abort', rejectAbort, { once: true })
          })
        },
      }
    }))
    const sampling = collectModelEvents(provider.harnessModel.stream(modelRequest()))
    await started

    provider.stop('another-session')
    expect(activeSignal?.aborted).toBe(false)
    provider.stop('raw-openai-session')
    expect(activeSignal?.aborted).toBe(true)
    await expect(sampling).rejects.toMatchObject({ name: 'HarnessAbortError' })
  })

  it('clears the old client when updateConfig removes the credential', async () => {
    const provider = new OpenAICompatibleProvider(createTestProviderConfig({
      provider: 'openai',
      apiKey: 'old-key',
      model: 'credential-model',
      maxTokens: undefined,
    }))
    const oldCreate = vi.fn<CompletionCreate>(async () => (
      completedStream('credential-model', 'old secret client')
    ))
    installClient(provider, oldCreate)
    await expect(collectModelEvents(provider.harnessModel.stream(modelRequest())))
      .resolves.toContainEqual({ type: 'done', finishReason: 'stop' })
    expect(oldCreate).toHaveBeenCalledOnce()

    provider.updateConfig({ apiKey: '' })

    await expect(collectModelEvents(provider.harnessModel.stream(modelRequest({ turnId: 'cleared-turn' }))))
      .resolves.toEqual([{
        type: 'error',
        code: 'openai_compatible_credentials_missing',
        message: 'OpenAI-compatible API credentials are not configured.',
        retryable: false,
      }])
    expect('sendMessage' in provider).toBe(false)
    expect(oldCreate).toHaveBeenCalledOnce()
  })

  it('reaches a Host-approved keyless local endpoint with no Authorization header', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-environment-must-not-leak')
    const requests: Array<{ url: string; headers: Headers }> = []
    vi.mocked(net.fetch).mockImplementation(async (input, init) => {
      requests.push({ url: String(input), headers: new Headers(init?.headers) })
      const events = [
        completionChunk('llama3.2', 'local answer', null),
        completionChunk('llama3.2', null, 'stop'),
      ].map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
      return new Response(`${events.join('')}data: [DONE]\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    const provider = new OpenAICompatibleProvider(createTestProviderConfig({
      provider: 'local-11434',
      apiKey: undefined,
      keyless: true,
      baseUrl: 'http://localhost:11434/v1',
      model: 'llama3.2',
      maxTokens: undefined,
    }))

    await expect(collectModelEvents(provider.harnessModel.stream(modelRequest())))
      .resolves.toContainEqual({ type: 'done', finishReason: 'stop' })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.url).toBe('http://localhost:11434/v1/chat/completions')
    expect(requests[0]?.headers.has('authorization')).toBe(false)
  })
})

describe('DeepSeek raw HarnessModel reasoning tool boundary', () => {
  const DEEPSEEK_CONFIG: ProviderConfig = createTestProviderConfig({
    provider: 'deepseek',
    apiKey: 'test-key',
    model: 'deepseek-chat',
    maxTokens: 2_048,
  })

  function modelRequest(): HarnessModelRequest {
    return createTestHarnessModelRequest({
      sessionId: 'deepseek-reasoning-session',
      turnId: 'deepseek-reasoning-turn',
      modelId: 'deepseek-chat',
      messages: [{ role: 'user', content: [textPart('Look it up.')] }],
      tools: [{
        name: 'lookup',
        inputSchema: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
          additionalProperties: false,
        },
      }],
      reasoning: { enabled: true, effort: 'high' },
      cacheHint: { key: 'deepseek-reasoning-prefix', stablePrefixMessageCount: 0 },
    })
  }

  function createFixture(reasoningContent: string | undefined) {
    const create = vi.fn((_request: Record<string, unknown>) => Promise.resolve({
      async *[Symbol.asyncIterator]() {
        yield {
          id: 'deepseek-tool-turn',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'deepseek-chat',
          choices: [{
            index: 0,
            delta: reasoningContent === undefined
              ? {}
              : { reasoning_content: reasoningContent },
            finish_reason: null,
          }],
        }
        yield {
          id: 'deepseek-tool-turn',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'deepseek-chat',
          choices: [{
            index: 0,
            delta: {
              tool_calls: [{
                index: 0,
                id: 'call-lookup',
                type: 'function',
                function: { name: 'lookup', arguments: '{"query":"room 101"}' },
              }],
            },
            finish_reason: 'tool_calls',
          }],
        }
      },
    }))
    const client = {
      chat: { completions: { create } },
    } as unknown as OpenAICompatibleHarnessModelClient
    const model = createOpenAICompatibleHarnessModel({
      getClient: () => client,
      getConfig: () => DEEPSEEK_CONFIG,
      registerAbortController: () => vi.fn(),
    })
    return { create, model }
  }

  // The thinking-mode rule is a passback obligation — replay the reasoning a turn
  // produced — not a precondition on the turn. A thinking-mode model may spend a
  // tool-call turn entirely outside the reasoning channel, so withholding the call
  // would discard work the Provider completed.
  it.each([
    ['missing', undefined],
    ['empty', ''],
    ['whitespace-only', '   '],
  ] as const)(
    'publishes the tool call for %s reasoning_content and replays that turn byte-exact',
    async (_caseName, reasoningContent) => {
      const fixture = createFixture(reasoningContent)

      const events = await collectModelEvents(fixture.model.stream(modelRequest()))

      expect(fixture.create).toHaveBeenCalledOnce()
      expect(events).toContainEqual({
        type: 'tool_call',
        call: {
          id: 'call-lookup',
          name: 'lookup',
          arguments: { query: 'room 101' },
          argumentsJson: '{"query":"room 101"}',
        },
      })
      expect(events.some((event) => event.type === 'error')).toBe(false)
      // Passback replays what arrived and nothing else: no fabricated reasoning
      // stands in for a channel the Provider left empty.
      const continuation = events.find((event) => event.type === 'provider_continuation')
      expect(continuation?.type === 'provider_continuation'
        ? continuation.continuation.data.reasoning_content
        : undefined).toBe(reasoningContent)
    },
  )
})

describe('DeepSeek hosted web search in OpenAI-compatible harness model', () => {
  const CONFIG = createTestProviderConfig({
    provider: 'deepseek',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    maxTokens: undefined,
  })

  function baseRequest(overrides: Partial<HarnessModelRequest> = {}): HarnessModelRequest {
    return createTestHarnessModelRequest({
      sessionId: 'sess-ds-search',
      turnId: 'turn-1',
      requestId: 'req-1',
      modelId: 'deepseek-flash',
      messages: [{ role: 'user', content: [textPart('DeepSeek 最新更新是什么？')] }],
      hostedTools: [{ capability: 'web.search', profileId: DEEPSEEK_HOSTED_WEB_SEARCH_PROFILE_ID }],
      cacheHint: { key: 'sess-ds-search', stablePrefixMessageCount: 0 },
      ...overrides,
    })
  }

  it('projects deepseek_web_search without forcing tool_choice when no client tools are declared, and preserves client tools alongside it', () => {
    const hostedOnly = createOpenAICompatibleHarnessModelRequest(CONFIG, baseRequest())
    expect(hostedOnly.tools).toEqual([{ type: 'deepseek_web_search' }])
    expect(hostedOnly).not.toHaveProperty('tool_choice')

    const combined = createOpenAICompatibleHarnessModelRequest(
      CONFIG,
      baseRequest({
        tools: [{
          name: 'read_file',
          description: 'Read file',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
        }],
      }),
    )
    expect(combined.tool_choice).toBe('auto')
    expect(combined.tools).toEqual([
      expect.objectContaining({ type: 'function', function: expect.objectContaining({ name: 'read_file' }) }),
      { type: 'deepseek_web_search' },
    ])
  })

  it('streams server_tool_event progress, Unicode code-point citations, and replays server_tool_calls on continuation', async () => {
    const chunks = [
      {
        id: 'chatcmpl-ds-1',
        choices: [{
          index: 0,
          delta: { reasoning_content: '先搜索最新公告。' },
        }],
      },
      {
        id: 'chatcmpl-ds-1',
        choices: [{ index: 0, delta: {}, server_tool_event: { type: 'step_reasoning_done', step: 0 } }],
      },
      {
        id: 'chatcmpl-ds-1',
        choices: [{
          index: 0,
          delta: {},
          server_tool_event: {
            type: 'call_started', step: 0,
            call: { id: 'call_ds_1', action: { type: 'search', queries: ['DeepSeek API 更新'] } },
          },
        }],
      },
      {
        id: 'chatcmpl-ds-1',
        choices: [{ index: 0, delta: { reasoning_content: '已找到公告。' } }],
      },
      {
        id: 'chatcmpl-ds-1',
        choices: [{
          index: 0,
          delta: { content: '🚀发布全家桶 [1]。' },
        }],
      },
      {
        id: 'chatcmpl-ds-1',
        choices: [{
          index: 0,
          finish_reason: 'stop',
          delta: {
            annotations: [{
              type: 'url_citation',
              url_citation: {
                url: 'https://api-docs.deepseek.com/news',
                title: 'DeepSeek News',
                // Unicode code points: '🚀'(0), '发'(1), '布'(2), '全'(3), '家'(4), '桶'(5), ' '(6), '['(7), '1'(8), ']'(9) -> end_index 10
                start_index: 7,
                end_index: 10,
              },
            }],
            server_tool_calls: [{
              index: 0,
              reasoning_content: '先搜索最新公告。',
              calls: [{
                index: 0,
                id: 'call_ds_1',
                type: 'deepseek_web_search',
                kind: 'search',
                action: { type: 'search', queries: ['DeepSeek API 更新'] },
                status: 'completed',
                sources: [{
                  title: 'DeepSeek News',
                  url: 'https://api-docs.deepseek.com/news',
                  snippet: '官方开放全家桶 API',
                }],
              }],
            }],
          },
        }],
        usage: { prompt_tokens: 20, completion_tokens: 15, total_tokens: 35 },
      },
    ]

    const fakeClient = {
      chat: {
        completions: {
          create: async () => (async function* () {
            for (const chunk of chunks) yield chunk
          })(),
        },
      },
    } as unknown as OpenAI

    const model = createOpenAICompatibleHarnessModel({
      getClient: () => fakeClient,
      getConfig: () => CONFIG,
      registerAbortController: () => () => {},
    })

    const events = await collectModelEvents(model.stream(baseRequest({
      reasoning: { enabled: true, effort: 'high', summary: 'auto' },
    })))

    const activities = events.filter((event): event is Extract<HarnessModelEvent, { type: 'provider_activity' }> => event.type === 'provider_activity')
    expect(activities.length).toBeGreaterThanOrEqual(2)
    expect(activities.at(-1)?.activity).toMatchObject({
      id: 'deepseek_web_search',
      tool: 'web_search',
      status: 'completed',
      query: 'DeepSeek API 更新',
      sources: [expect.objectContaining({ url: 'https://api-docs.deepseek.com/news', title: 'DeepSeek News' })],
    })

    const metadataEvent = events.find((event): event is Extract<HarnessModelEvent, { type: 'metadata' }> => event.type === 'metadata' && !event.replaySafe)
    // '🚀' is 2 UTF-16 code units + '发布全家桶 [1]' is 9 UTF-16 code units => offset 11
    expect(metadataEvent?.metadata.providerWebCitations).toMatchObject({
      citations: [{
        offset: '🚀发布全家桶 [1]'.length,
        source: expect.objectContaining({ url: 'https://api-docs.deepseek.com/news' }),
      }],
    })

    const continuationEvent = events.find((event): event is Extract<HarnessModelEvent, { type: 'provider_continuation' }> => event.type === 'provider_continuation')
    expect(continuationEvent).toBeDefined()

    const followupWire = createOpenAICompatibleHarnessModelRequest(
      CONFIG,
      baseRequest({
        turnId: 'turn-2',
        messages: [
          { role: 'user', content: [textPart('DeepSeek 最新更新是什么？')] },
          {
            role: 'assistant',
            content: [textPart('🚀发布全家桶 [1]。')],
            providerContinuation: continuationEvent!.continuation,
          },
          { role: 'user', content: [textPart('展开说说语音接口')] },
        ],
      }),
    )
    const messages = followupWire.messages as readonly Record<string, unknown>[]
    expect(messages[1]).toMatchObject({
      role: 'assistant',
      content: '🚀发布全家桶 [1]。',
      reasoning_content: '已找到公告。',
      server_tool_calls: [{
        reasoning_content: '先搜索最新公告。',
        calls: [{ id: 'call_ds_1' }],
      }],
    })
  })

  it.each([1, 0, -1, '1'])('protects only positive integer search receipts before a 429 (%j)', async count => {
    const client = { chat: { completions: { async *create() {
      yield { choices: [], usage: { server_tool_use: { tool_search: count } } }
      yield { error: { status: 429, message: 'slow down', retry_after_ms: 12_000 } }
    } } } } as unknown as OpenAI
    const model = createOpenAICompatibleHarnessModel({
      getClient: () => client, getConfig: () => CONFIG, registerAbortController: () => () => {},
    })
    const events = await collectModelEvents(model.stream(baseRequest()))
    expect(events.at(-1)).toMatchObject({ type: 'error', retryable: count !== 1, retryAfterMs: 12_000 })
    expect(readProviderRequestFailure(events.at(-1)!)?.activityObserved).toBe(count === 1 ? true : undefined)
    expect(events.flatMap(e => e.type === 'provider_activity' ? [e.activity.status] : [])).toEqual(count === 1 ? ['running', 'failed'] : [])
  })

  it('preserves a 429 after a hosted search started without any assistant text', async () => {
    let sends = 0
    const client = { chat: { completions: { async *create() {
      sends++
      yield { id: 'ds', choices: [{ index: 0, delta: {},
        server_tool_event: { type: 'call_started', action: { type: 'search', queries: ['HBS'] } },
      }] }
      throw Object.assign(new Error('Too many requests'), { status: 429, headers: { 'Retry-After': '12' } })
    } } } } as unknown as OpenAI
    const model = createOpenAICompatibleHarnessModel({
      getClient: () => client, getConfig: () => CONFIG, registerAbortController: () => () => {},
    })
    const events = await collectModelEvents(model.stream(baseRequest()))
    expect(sends).toBe(1)
    expect(events.some(event => event.type === 'provider_activity')).toBe(true)
    const failure = events.at(-1)!
    expect(failure).toMatchObject({ type: 'error', message: 'Too many requests', retryable: false, retryAfterMs: 12_000 })
    expect(readProviderRequestFailure(failure)).toEqual({ status: 429, kind: 'rate_limit', activityObserved: true, retryAfterMs: 12_000 })
  })

  it('classifies HTTP 400 deepseek_web_search rejection as provider_hosted_search_unsupported', async () => {
    const fakeClient = {
      chat: {
        completions: {
          create: async () => {
            throw Object.assign(new Error('400 This model does not support deepseek_web_search'), {
              status: 400,
              error: { message: 'This model does not support deepseek_web_search', param: 'tools' },
            })
          },
        },
      },
    } as unknown as OpenAI

    const model = createOpenAICompatibleHarnessModel({
      getClient: () => fakeClient,
      getConfig: () => CONFIG,
      registerAbortController: () => () => {},
    })

    const events = await collectModelEvents(model.stream(baseRequest()))
    expect(events).toContainEqual(expect.objectContaining({
      type: 'error',
      code: 'provider_hosted_search_unsupported',
      retryable: false,
    }))
  })
})
