// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../testing/fetch-loopback-server'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import {
  createHarnessCore,
  createInMemoryHarnessStorage,
  HarnessAbortError,
  type HarnessEvent,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessTool,
} from '@hongbaoshu/harness-core'
import OpenAI from 'openai'
import { collectModelEvents } from '../test-support'
import { CONFIG, chunk, collectCoreEvents, modelRequest, nonStreamCompletion, text, urlImage, usage } from './test-support/harness-model-fixture'
import { describe, expect, it, vi } from 'vitest'

const storagePath = vi.hoisted(() => ({ root: '' }))
const providerVcrHarness = vi.hoisted(() => ({
  runProviderVcr: vi.fn(async (options: { create: () => Promise<unknown> }) => (
    await options.create()
  )),
}))

vi.mock('electron', async () => {
  const { createElectronMock } = await import('../../../test-support/electron-mock')
  return createElectronMock().electronMock
})
// Keep the real transport and fingerprinting without booting the extension manager for a fake registry.
vi.mock('../adapters/provider-adapter-registry', () => ({ resolveProviderAdapter: vi.fn() }))
vi.mock('../../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => storagePath.root }))
vi.mock('../testing/provider-vcr-harness', async (importOriginal) => ({
  ...await importOriginal<typeof import('../testing/provider-vcr-harness')>(),
  runProviderVcr: providerVcrHarness.runProviderVcr,
}))

import type { ProviderConfig } from '../../ai/types'
import { closeDatabase, createSession, getDb } from '../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { HbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { resolveProviderAdapter } from '../adapters/provider-adapter-registry'
import { createTestHarnessModelRequest, createTestProviderConfig, textPart } from '../test-support'
import {
  createOpenAICompatibleHarnessModel,
  createOpenAICompatibleHarnessModelRequest,
  type OpenAICompatibleHarnessModelClient,
} from './openai-compatible-harness-model'
import {
  createOpenAICompatibleHarnessCompletion,
  hunyuanSessionFetch,
  normalizeOpenAICompatibleHarnessCompletionRequest,
  providerRequestContainsImage,
} from './openai-compatible-request-transport'

describe('createOpenAICompatibleHarnessCompletion admission', () => {
  function clientWithCreate(create: ReturnType<typeof vi.fn>): OpenAI {
    return { chat: { completions: { create } } } as unknown as OpenAI
  }

  const VCR = Object.freeze({
    providerConfig: createTestProviderConfig({ provider: 'google', apiKey: 'test-key', model: 'gemini-test', maxTokens: undefined }),
    operation: 'test',
  })
  const oauthCredentials = { provider: 'xai' as const, access: 'test', refresh: 'test', expires: 1, credentialId: 'test' }

  it('keeps explicit TokenHub headers and never adds session IDs to other routes', async () => {
    const config = createTestProviderConfig({ provider: 'tencent_hunyuan', apiKey: 'private', maxTokens: undefined })
    for (const change of [{ provider: 'custom' }, { protocolAdapterId: 'adapter' }, { oauthCredentials }]) {
      expect(hunyuanSessionFetch({ ...config, ...change }, 'session')).toBeUndefined()
    }
    const send = vi.fn<typeof fetch>(async () => new Response())
    const fetchSession = hunyuanSessionFetch(config, 'session')!(send)
    const url = 'https://tokenhub-intl.tencentmaas.com/v1/chat/completions'
    const init = { headers: { 'x-session-id': 'explicit' } }
    await fetchSession(url, init)
    expect(send).toHaveBeenLastCalledWith(url, init)
    for (const target of ['https://relay.example/v1/chat/completions', 'https://tokenhub.tencentmaas.com/v1/responses']) {
      await fetchSession(target)
      expect(send).toHaveBeenLastCalledWith(target, undefined)
    }
  })

  it('only applies the independent Chat TTL to exact official Kimi K3 models and keeps explicit fields', () => {
    const config = createTestProviderConfig({ provider: 'moonshotai', kimiChatPromptCacheTtl: '1h', maxTokens: undefined })
    const model = 'kimi-k3.1-pro'
    for (const id of ['kimi-k3', model, 'kimi-k3.1-pro-highspeed']) {
      const body = normalizeOpenAICompatibleHarnessCompletionRequest({ model: id, prompt_cache_key: 'custom' }, { providerConfig: config })
      expect(body).toMatchObject({ prompt_cache_key: 'custom', prompt_cache_options: { mode: 'implicit', ttl: '1h' } })
    }
    expect(normalizeOpenAICompatibleHarnessCompletionRequest({ model }, {
      providerConfig: { ...config, baseUrl: 'https://api.moonshot.ai/v1', kimiChatPromptCacheTtl: '5m' },
    })).toHaveProperty('prompt_cache_options.ttl', '5m')
    const explicit = { model, prompt_cache_options: { mode: 'implicit', ttl: '5m' } }
    expect(normalizeOpenAICompatibleHarnessCompletionRequest(explicit, { providerConfig: config })).toMatchObject(explicit)
    for (const providerConfig of [
      createTestProviderConfig({ provider: 'moonshotai', kimiPromptCacheTtl: '1h', maxTokens: undefined }),
      { ...config, oauthCredentials }, { ...config, protocolAdapterId: 'plugin' },
      { ...config, baseUrl: 'https://relay.example/v1' }, { ...config, provider: 'custom' },
    ]) {
      expect(normalizeOpenAICompatibleHarnessCompletionRequest({ model }, { providerConfig })).not.toHaveProperty('prompt_cache_options')
    }
    for (const id of ['kimi-k2.6', 'kimi-k3-preview', 'relay/kimi-k3']) {
      expect(normalizeOpenAICompatibleHarnessCompletionRequest({ model: id }, { providerConfig: config })).not.toHaveProperty('prompt_cache_options')
    }
  })

  it('clears old Chat content markers on replay without changing the source or user data', () => {
    const providerConfig = { provider: 'openai', model: 'gpt-4.1', openaiChatPromptCacheTtl: 'off' } as const
    const blocks = [
      { type: 'text', text: 'prompt_cache_breakpoint' },
      { type: 'image_url', image_url: { url: 'https://example.test/photo.png' } },
      { type: 'input_audio', input_audio: { data: 'AA==', format: 'wav' } },
      { type: 'file', file: { file_id: 'file' } },
    ]
    const marked = blocks.map(part => ({ ...part, prompt_cache_breakpoint: { mode: 'explicit', ttl: '12h' } }))
    const wire = {
      model: 'gpt-5.6', prompt_cache_options: { mode: 'implicit', ttl: '30m' }, prompt_cache_retention: '24h',
      messages: [{ role: 'user', content: marked }, { role: 'tool', tool_call_id: 'id', content: [marked[0]] }],
      prediction: { type: 'content', content: [marked[0]] },
      tools: [{ type: 'function', function: { parameters: { properties: { prompt_cache_breakpoint: { type: 'string' } } } } }],
    }
    const before = structuredClone(wire)
    const disabled = normalizeOpenAICompatibleHarnessCompletionRequest(wire, { providerConfig })
    expect(disabled).toEqual({
      model: wire.model, prompt_cache_options: { mode: 'explicit' }, tools: wire.tools,
      messages: [{ role: 'user', content: blocks }, { role: 'tool', tool_call_id: 'id', content: [blocks[0]] }],
      prediction: { type: 'content', content: [blocks[0]] },
    })
    expect(wire).toEqual(before)
    for (const change of [{ baseUrl: 'https://relay.example/v1' }, { protocolAdapterId: 'adapter' }, { oauthCredentials }]) {
      expect(normalizeOpenAICompatibleHarnessCompletionRequest(wire, { providerConfig: { ...providerConfig, ...change } })).toEqual(before)
    }
  })

  it('scopes stable Chat cache keys to direct official routes and preserves explicit keys', () => {
    const key = (provider: string, sessionId = 'session', baseUrl?: string, protocolAdapterId?: string) =>
      normalizeOpenAICompatibleHarnessCompletionRequest({}, {
        providerConfig: createTestProviderConfig({ provider, baseUrl, protocolAdapterId, maxTokens: undefined }), sessionId,
      }).prompt_cache_key
    const keys = ['moonshotai', 'volcengine', 'openai', 'tencent_hunyuan'].map(provider => key(provider))
    expect(new Set(keys).size).toBe(4)
    for (const provider of ['moonshotai', 'volcengine', 'openai', 'tencent_hunyuan']) {
      expect(key(provider)).toMatch(/^[0-9a-f]{64}$/u)
      expect(key(provider)).not.toBe(key(provider, 'next'))
      expect(key(provider, 'session', 'https://relay.example/v1')).toBeUndefined()
      expect(key(provider, 'session', undefined, 'adapter')).toBeUndefined()
      expect(normalizeOpenAICompatibleHarnessCompletionRequest({ prompt_cache_key: 'explicit' }, {
        providerConfig: createTestProviderConfig({ provider, maxTokens: undefined }), sessionId: 'session',
      }).prompt_cache_key).toBe('explicit')
    }
    expect(key('moonshotai', 'session', 'https://api.moonshot.ai/v1')).toBe(keys[0])
    expect(key('volcengine', 'session', 'https://ark.cn-beijing.volces.com/api/v3/')).toBe(keys[1])
  })

  it('recognizes a structured remote image_url without treating ordinary URL text as media', () => {
    expect(providerRequestContainsImage([{
      role: 'user',
      content: [{
        type: 'image_url',
        image_url: { url: 'https://images.example.test/photo.png' },
      }],
    }])).toBe(true)
    expect(providerRequestContainsImage([{
      role: 'user',
      content: 'See https://images.example.test/photo.png',
    }])).toBe(false)
  })

  it.each(['stream_options', 'reasoning_effort'] as const)('remembers a rejected %s only for the selected model and endpoint', async field => {
    const seen: Array<Record<string, unknown>> = []
    const create = vi.fn(async (body: Record<string, unknown>) => {
      seen.push({ ...body })
      if (field in body) throw Object.assign(new Error('Unknown parameter: ' + field), { status: 400 })
      return {}
    })
    const send = (model: string, baseUrl: string) => createOpenAICompatibleHarnessCompletion(clientWithCreate(create),
      { model, messages: [], [field]: field === 'stream_options' ? { include_usage: true } : 'high' },
      { signal: new AbortController().signal, adaptUnsupportedFields: true },
      { ...VCR, providerConfig: createTestProviderConfig({ provider: 'local', baseUrl, maxTokens: undefined }) })
    await send('a', 'http://localhost:1234/v1')
    await send('a', 'http://localhost:1234/v1')
    await send('b', 'http://localhost:1234/v1')
    await send('a', 'http://localhost:2345/v1')
    expect(seen.map(body => field in body)).toEqual([true, false, false, true, false, true, false])
  })

  it.each(['temperature', 'top_p', 'reasoning_effort'])('does not drop an explicit %s even after learning a default correction', async field => {
    const error = Object.assign(new Error('Unknown parameter: ' + field), { status: 400 })
    const create = vi.fn(async (body: Record<string, unknown>) => {
      if (field in body) throw error
      return {}
    })
    const send = (explicit: boolean) => createOpenAICompatibleHarnessCompletion(clientWithCreate(create),
      { model: 'explicit-' + field, messages: [], [field]: field === 'reasoning_effort' ? 'high' : 0.4 },
      { signal: new AbortController().signal, adaptUnsupportedFields: true, explicitReasoning: explicit },
      { ...VCR, providerConfig: { ...VCR.providerConfig, ...(explicit && { temperature: 0.4, topP: 0.4 }) } })
    await expect(send(true)).rejects.toBe(error)
    await send(false)
    await expect(send(true)).rejects.toBe(error)
    expect(create.mock.calls.map(([body]) => field in body)).toEqual([true, true, false, true])
  })

  it.each(["'max_tokens'", 'max_tokens'])('adopts an explicitly requested token field after rejection of %s and keeps the exact limit scoped to the key', async original => {
    const seen: Record<string, unknown>[] = []
    const rejection = Object.assign(new Error("Unsupported parameter: " + original + ". Use 'max_completion_tokens' instead."), { status: 400 })
    const create = vi.fn(async (body: Record<string, unknown>) => {
      seen.push(body)
      if ('max_tokens' in body) throw rejection
      return {}
    })
    const send = (apiKey: string, adapter = false) => createOpenAICompatibleHarnessCompletion(clientWithCreate(create),
      { model: 'strict-limit-' + original, messages: [], max_tokens: 821 },
      { signal: new AbortController().signal, adaptUnsupportedFields: true },
      { ...VCR, providerConfig: createTestProviderConfig({
        provider: 'relay',
        apiKey,
        maxTokens: undefined,
        ...(adapter && { protocolAdapterId: 'kit:gateway' }),
      }) })
    await send('key-a')
    await send('key-a')
    await send('key-b')
    await expect(send('key-a', true)).rejects.toBe(rejection)
    expect(seen.map(request => [request.max_tokens, request.max_completion_tokens])).toEqual([
      [821, undefined], [undefined, 821], [undefined, 821], [821, undefined], [undefined, 821], [821, undefined],
    ])
  })

  it('does not remember rejected repairs and never repeats an attempt with remote activity', async () => {
    const seen: boolean[] = []
    const create = vi.fn(async (body: Record<string, unknown>) => {
      seen.push('temperature' in body)
      throw Object.assign(new Error('Unknown parameter: temperature'), { status: 400, activityObserved: seen.length === 3 })
    })
    for (let i = 0; i < 2; i++) await expect(createOpenAICompatibleHarnessCompletion(clientWithCreate(create),
      { model: 'reject', messages: [], temperature: 0.3 },
      { signal: new AbortController().signal, adaptUnsupportedFields: true }, VCR)).rejects.toThrow('Unknown parameter')
    expect(seen).toEqual([true, false, true])
  })

  it('handles a structured 422 rejection without guessing from values or nested tool schemas', async () => {
    const create = vi.fn().mockRejectedValueOnce(Object.assign(new Error('validation'), {
      status: 422, error: { detail: [{ type: 'extra_forbidden', loc: ['body', 'top_p'] }] },
    })).mockResolvedValue({})
    await createOpenAICompatibleHarnessCompletion(clientWithCreate(create), { model: 'extra', top_p: 0.75, messages: [] },
      { signal: new AbortController().signal, adaptUnsupportedFields: true }, VCR)
    expect(create).toHaveBeenCalledTimes(2)
    expect(create.mock.calls[1]?.[0]).not.toHaveProperty('top_p')
  })

  it.each([
    ['nested name', { message: "'tools[0].function.parameters.properties.temperature' is not supported" }],
    ['conditional conflict', { message: 'temperature is not supported with this reasoning effort' }],
    ['conditional combination', { message: 'temperature is not supported in combination with top_p' }],
    ['conditional field', { message: 'Unsupported parameter: temperature in combination with top_p' }],
    ['negative suggestion', { message: 'Unsupported parameter: max_tokens. Do not use max_completion_tokens either.' }],
    ['nested property', { message: 'Unknown parameter: temperature.scale.' }],
    ['conflicting paths', { param: 'tools.0.temperature', message: 'Unknown parameter: temperature' }],
    ['ambiguous limit', { message: 'Unknown parameter: max_tokens. Neither max_tokens nor max_completion_tokens are permitted.' }],
    ['non-field cause', { code: 'invalid_type', param: 'temperature', message: 'temperature is not supported as a string' }],
  ])('does not change or retry top-level settings for %s', async (model, detail) => {
    const error = Object.assign(new Error('Invalid request'), { status: 400, error: detail })
    const create = vi.fn().mockRejectedValue(error)
    await expect(createOpenAICompatibleHarnessCompletion(clientWithCreate(create),
      { model, messages: [], max_tokens: 321, temperature: 0.6 },
      { signal: new AbortController().signal, adaptUnsupportedFields: true }, VCR)).rejects.toBe(error)
    expect(create).toHaveBeenCalledOnce()
  })

  it('preserves an invalid field value error and sends only once', async () => {
    const error = Object.assign(new Error('Unsupported value for reasoning_effort'), { status: 400 })
    const create = vi.fn().mockRejectedValue(error)
    await expect(createOpenAICompatibleHarnessCompletion(clientWithCreate(create),
      { model: 'strict', messages: [], reasoning_effort: 'high' },
      { signal: new AbortController().signal, adaptUnsupportedFields: true }, VCR)).rejects.toBe(error)
    expect(create).toHaveBeenCalledOnce()
  })
})

describe('Chat Completions reasoning and native continuation lifecycle', () => {
  const tool: HarnessTool = {
    name: 'lookup',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
      additionalProperties: false,
    },
    execute: () => ({ status: 'completed', content: [textPart('Found.')] }),
  }

  function config(provider: string): ProviderConfig {
    return createTestProviderConfig({
      provider,
      model: `${provider}-test-model`,
      apiKey: 'test-key',
      baseUrl: 'https://provider.example/v1',
      maxTokens: undefined,
    })
  }

  function request(overrides: Partial<HarnessModelRequest> = {}): HarnessModelRequest {
    return createTestHarnessModelRequest({
      sessionId: 'continuation',
      turnId: 'turn',
      modelId: undefined,
      messages: [{ role: 'user', content: [textPart('Look up A and B.')] }],
      tools: [tool],
      cacheHint: { key: 'continuation', stablePrefixMessageCount: 0 },
      ...overrides,
    })
  }

  async function collect<T extends HarnessModelEvent | HarnessEvent>(events: AsyncIterable<T>): Promise<T[]> {
    const result: T[] = []
    for await (const event of events) result.push(event)
    return result
  }

  function fixture(providerConfig: ProviderConfig, create: (wire: Record<string, unknown>) => unknown) {
    return createOpenAICompatibleHarnessModel({
      getConfig: () => providerConfig,
      getClient: () => ({ chat: { completions: { create } } }) as unknown as OpenAICompatibleHarnessModelClient,
      registerAbortController: () => () => undefined,
    })
  }

  function response(delta: Record<string, unknown>, finishReason: string | null = null, includeChoiceIndex = true) {
    return { id: 'response', choices: [{ ...(includeChoiceIndex ? { index: 0 } : {}), delta, finish_reason: finishReason }] }
  }

  it('captures the resolved adapter fingerprint and omits stale dialect fields after an in-place adapter update', async () => {
    let revision = 1
    const lookup = vi.mocked(resolveProviderAdapter).mockImplementation(async id => ({
      id, contribution: { id: 'relay', label: 'Relay', baseProtocol: 'openai-compatible', declarative: { extraBody: { revision } } },
      assertCurrent() {},
    }))
    const wires: Record<string, unknown>[] = []
    try {
      const model = fixture({ ...config('custom'), protocolAdapterId: 'kit:relay' }, wire => {
        wires.push(wire)
        return Promise.resolve({ async *[Symbol.asyncIterator]() {
          yield response({ content: 'Visible reply.', extra_content: { gateway: { signature: 'v1-only' } } }, 'stop')
        } })
      })
      const initial = await collect(model.stream(request()))
      const saved = initial.find(event => event.type === 'provider_continuation')?.continuation
      expect(saved?.data.protocolAdapterFingerprint).toMatch(/^[a-f0-9]{64}$/u)
      const replay = request({ messages: [
        { role: 'assistant', content: [textPart('Visible reply.')], providerContinuation: JSON.parse(JSON.stringify(saved)) },
        { role: 'user', content: [textPart('Continue.')] },
      ] })
      await collect(model.stream(replay))
      revision = 2
      await collect(model.stream(replay))
      const historical = wires.slice(1).map(wire => (wire.messages as Record<string, unknown>[]).find(message => message.role === 'assistant'))
      expect(historical).toEqual([
        { role: 'assistant', content: 'Visible reply.', extra_content: { gateway: { signature: 'v1-only' } } },
        { role: 'assistant', content: 'Visible reply.' },
      ])
    } finally { lookup.mockReset() }
  })

  it.each(['gpt-4', 'gpt-3.5-turbo', 'o1-mini', 'gpt-4o'])('preserves %s ordinary requests and explicit reasoning attempts', (model) => {
    for (const reasoning of [{ enabled: false, effort: 'none' as const }, { enabled: true, effort: 'high' as const }]) {
      const official = { ...config('openai'), model, baseUrl: 'https://api.openai.com/v1' }
      const wire = createOpenAICompatibleHarnessModelRequest(official, request({ reasoning }))
      if (reasoning.enabled && model !== 'gpt-4o') expect(wire).toHaveProperty('reasoning_effort', reasoning.effort)
      else expect(wire).not.toHaveProperty('reasoning_effort')
      expect(createOpenAICompatibleHarnessModelRequest({ ...official, baseUrl: 'https://compatible.example/v1' }, request({ reasoning })))
        .toHaveProperty('reasoning_effort', reasoning.effort)
    }
  })

  it.each(['google', 'google-vertex'])('sends %s exactly one thinking control and keeps public thoughts inside thinking_config', provider => {
    // Google rejects `reasoning_effort` next to a custom `thinking_config` with HTTP 400 "found both".
    const gemini = { ...config(provider), model: 'gemini-4-argon', temperature: 0.2 }
    const withThoughts = createOpenAICompatibleHarnessModelRequest(gemini, request({
      reasoning: { enabled: true, effort: 'max', summary: 'auto' },
    }))
    expect(withThoughts).not.toHaveProperty('reasoning_effort')
    expect(withThoughts).not.toHaveProperty('temperature')
    expect(withThoughts.extra_body).toEqual({ google: { thinking_config: { include_thoughts: true, thinking_level: 'high' } } })
    const neonXHigh = createOpenAICompatibleHarnessModelRequest({ ...gemini, model: 'gemini-4-neon' }, request({
      reasoning: { enabled: true, effort: 'xhigh', summary: 'auto' },
    }))
    expect(neonXHigh.extra_body).toEqual({ google: { thinking_config: { include_thoughts: true, thinking_level: 'xhigh' } } })
    const silent = createOpenAICompatibleHarnessModelRequest(gemini, request({
      reasoning: { enabled: true, effort: 'minimal', summary: 'none' },
    }))
    expect(silent).toMatchObject({ reasoning_effort: 'low' })
    expect(silent).not.toHaveProperty('extra_body')
    const minimalImage = createOpenAICompatibleHarnessModelRequest({ ...gemini, model: 'gemini-3.1-flash-lite-image' }, request({
      reasoning: { enabled: true, effort: 'minimal', summary: 'auto' },
    }))
    expect(minimalImage.extra_body).toEqual({ google: { thinking_config: { include_thoughts: true, thinking_level: 'minimal' } } })
    const imageMediumClamped = createOpenAICompatibleHarnessModelRequest({ ...gemini, model: 'gemini-3.1-flash-lite-image' }, request({
      reasoning: { enabled: true, effort: 'medium', summary: 'none' },
    }))
    expect(imageMediumClamped).toMatchObject({ reasoning_effort: 'high' })
    for (const [alwaysOnModel, expectedEffort] of [
      ['gemini-4-hydrogen', 'low'],
      ['gemini-4-neon', 'low'],
      ['gemini-4-argon', 'low'],
      ['gemini-4-carbon', 'low'],
      ['gemini-nano-banana-2.1', 'minimal'],
      ['gemini-3.1-flash-lite-image', 'minimal'],
    ] as const) {
      const alwaysOnOff = createOpenAICompatibleHarnessModelRequest({ ...gemini, model: alwaysOnModel }, request({
        reasoning: { enabled: false, effort: 'none', summary: 'none' },
      }))
      expect(alwaysOnOff).toHaveProperty('reasoning_effort', expectedEffort)
      expect(alwaysOnOff).not.toHaveProperty('extra_body')
    }
    const nanoBanana = createOpenAICompatibleHarnessModelRequest({ ...gemini, model: 'gemini-nano-banana-2.1', temperature: 0.3 }, request({
      reasoning: { enabled: true, effort: 'minimal', summary: 'auto' },
    }))
    expect(nanoBanana).not.toHaveProperty('temperature')
    expect(nanoBanana.extra_body).toEqual({ google: { thinking_config: { include_thoughts: true, thinking_level: 'minimal' } } })
    const gemmaOff = createOpenAICompatibleHarnessModelRequest({ ...gemini, model: 'gemma-4-31b-it' }, request({
      reasoning: { enabled: false, effort: 'none', summary: 'none' },
    }))
    expect(gemmaOff).toMatchObject({ temperature: 0.2 })
    expect(gemmaOff).not.toHaveProperty('reasoning_effort')
    expect(gemmaOff).not.toHaveProperty('extra_body')
    const gemini4Budget = createOpenAICompatibleHarnessModelRequest(gemini, request({
      reasoning: { enabled: true, effort: 'high', budgetTokens: 2048, summary: 'none' },
    }))
    expect(gemini4Budget).toHaveProperty('reasoning_effort', 'medium')
    expect(gemini4Budget).not.toHaveProperty('extra_body')
    const gemini4BudgetWithThoughts = createOpenAICompatibleHarnessModelRequest(gemini, request({
      reasoning: { enabled: true, effort: 'high', budgetTokens: 2048, summary: 'auto' },
    }))
    expect(gemini4BudgetWithThoughts).not.toHaveProperty('reasoning_effort')
    expect(gemini4BudgetWithThoughts.extra_body).toEqual({ google: { thinking_config: { include_thoughts: true, thinking_level: 'medium' } } })
    const unresolved = createOpenAICompatibleHarnessModelRequest(gemini, request())
    expect(unresolved).not.toHaveProperty('reasoning_effort')
    expect(unresolved.extra_body).toEqual({ google: { thinking_config: { include_thoughts: true } } })
    expect(createOpenAICompatibleHarnessModelRequest(config('unknown-compatible'), request({
      reasoning: { enabled: true, effort: 'high' },
    }))).toHaveProperty('reasoning_effort', 'high')
  })

  it.each(['auto', 'none', 'required', { type: 'function', function: { name: 'lookup' } }])(
    'passes through DeepSeek tool choice %j and native history without repairing missing reasoning',
    tool_choice => {
      const providerConfig = config('deepseek')
      const call = { id: 'call-a', type: 'function', function: { name: 'lookup', arguments: '{}' } }
      const messages = [
        { role: 'assistant', content: 'Before.', reasoning_content: '  Earlier.  ' },
        { role: 'assistant', content: null, tool_calls: [call] },
        { role: 'tool', tool_call_id: call.id, content: 'Found.' },
      ]
      const original = { messages, tool_choice, thinking: { type: 'disabled' }, top_p: 0.97 }
      const wire = normalizeOpenAICompatibleHarnessCompletionRequest(original, { providerConfig })
      expect(wire).toEqual(original)
      expect(wire.messages).toBe(messages)
      expect(normalizeOpenAICompatibleHarnessCompletionRequest(wire, { providerConfig })).toEqual(original)
    },
  )

  it.each([
    ['google', 'explicit'], ['google', 'omitted'], ['deepseek', 'explicit'], ['deepseek', 'omitted'], ['local-11434', 'explicit'],
  ] as const)('replays %s native state through parallel tools and a fresh runtime with %s choice indexes', async (provider, indexMode) => {
    const providerConfig = config(provider)
    const reasoningKey = provider === 'local-11434' ? 'reasoning' : 'reasoning_content'
    const wires: Record<string, unknown>[] = []
    const signature = { google: { thought_signature: 'opaque-signature', future_field: { preserved: true } } }
    const streamResponse = (delta: Record<string, unknown>, finishReason: string | null = null) => response(delta, finishReason, indexMode === 'explicit')
    const create = vi.fn((wire: Record<string, unknown>) => {
      const turn = wires.length
      wires.push(wire)
      return Promise.resolve({
        async *[Symbol.asyncIterator]() {
          if (turn === 0) {
            yield streamResponse({ [reasoningKey]: 'First thought. ' })
            yield streamResponse({ tool_calls: [{ index: 0, id: 'call-a', type: 'function', function: { name: 'lookup', arguments: '{"query":' } }] })
            yield streamResponse({ tool_calls: [{ index: 1, id: 'call-b', type: 'function', function: { name: 'lookup', arguments: '{"query":"B"}' } }] })
            yield streamResponse({ tool_calls: [{ index: 0, function: { arguments: '"A"}' }, ...(provider === 'google' ? { extra_content: signature } : {}) }] }, provider === 'google' ? 'stop' : 'tool_calls')
          } else {
            yield streamResponse({ [reasoningKey]: 'Next thought.', content: 'Found A and B.' }, 'stop')
          }
        },
      })
    })
    const storage = createInMemoryHarnessStorage()
    const execute = vi.fn(tool.execute)
    const buildCore = () => createHarnessCore({ storage, model: fixture(providerConfig, create), tools: [{ ...tool, execute }] })
    const first = await collect(buildCore().runTurn({
      sessionId: `persisted-${provider}`, message: [textPart('Look up A and B.')],
      reasoning: { enabled: true, effort: 'high', summary: 'none' },
    }))
    expect(first.at(-1)?.type).toBe('turn_completed')
    expect(first).toContainEqual(expect.objectContaining({ type: 'reasoning_delta', delta: 'First thought. ' }))
    expect(execute).toHaveBeenCalledTimes(2)
    const saved = await storage.load(`persisted-${provider}`)
    const assistant = saved?.messages.find((message) => message.role === 'assistant')
    expect(assistant?.providerContinuation?.data[reasoningKey]).toBe('First thought. ')
    expect(JSON.stringify(first.filter((event) => !('session' in event)))).not.toContain('opaque-signature')
    const second = await collect(buildCore().runTurn({
      sessionId: `persisted-${provider}`, message: [textPart('Recall the result.')],
      reasoning: { enabled: true, effort: 'high', summary: 'none' },
    }))
    expect(second.at(-1)?.type).toBe('turn_completed')
    expect(execute).toHaveBeenCalledTimes(2)
    if (provider === 'deepseek') {
      // With tools declared, even the preceding answer without tool calls must retain its reasoning.
      const history = (wires.at(-1)!.messages as Record<string, unknown>[]).filter(message => message.role === 'assistant')
      expect(history).toMatchObject([
        { content: null, reasoning_content: 'First thought. ', tool_calls: [{ id: 'call-a' }, { id: 'call-b' }] },
        { content: 'Found A and B.', reasoning_content: 'Next thought.' },
      ])
    }
    for (const wire of wires.slice(1)) {
      const historical = (wire.messages as Record<string, unknown>[]).find((message) => message.role === 'assistant')!
      expect(historical[reasoningKey]).toBe('First thought. ')
      if (provider === 'google') {
        expect(historical.tool_calls).toMatchObject([
          { id: 'call-a', extra_content: signature }, { id: 'call-b' },
        ])
        expect((historical.tool_calls as Record<string, unknown>[])[1]).not.toHaveProperty('extra_content')
      } else if (provider === 'deepseek') expect(wire.thinking).toEqual({ type: 'enabled' })
      else expect(historical).not.toHaveProperty('reasoning_content')
    }
    const replay = request({ messages: JSON.parse(JSON.stringify(saved!.messages)) })
    for (const differentRoute of [
      { ...providerConfig, provider: 'different' },
      { ...providerConfig, model: 'different' },
      { ...providerConfig, baseUrl: 'https://other.example/v1' },
    ]) {
      const wire = createOpenAICompatibleHarnessModelRequest(differentRoute, replay)
      expect(JSON.stringify(wire.messages)).not.toContain(`"${reasoningKey}"`)
      expect(JSON.stringify(wire.messages)).not.toContain('opaque-signature')
    }
  })

  it('normalizes a complete non-streaming response with native state and tools through the same events', async () => {
    const model = fixture(config('google'), () => Promise.resolve({
      id: 'whole-response', choices: [{ index: 0, finish_reason: 'stop', message: {
        role: 'assistant', content: null, reasoning_content: 'Public summary.',
        tool_calls: [{ id: 'call-whole', type: 'function', function: { name: 'lookup', arguments: '{"query":"A"}' }, extra_content: { google: { thought_signature: 'whole-signature' } } }],
      } }],
    }))
    const events = await collect(model.stream(request({ reasoning: { enabled: false, effort: 'none', summary: 'none' } })))
    expect(events.some((event) => event.type === 'reasoning_delta')).toBe(true)
    expect(events.filter((event) => event.type === 'tool_call')).toHaveLength(1)
    expect(events.find((event) => event.type === 'provider_continuation')).toMatchObject({ continuation: { data: {
      reasoning_content: 'Public summary.', toolCalls: [{ id: 'call-whole', extra_content: { google: { thought_signature: 'whole-signature' } } }],
    } } })
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' })
  })

  it.each(['disconnect', 'early EOF', 'failure after finish'])('publishes progress but never an executable call after %s', async (ending) => {
    const model = fixture(config('google'), () => Promise.resolve({
      async *[Symbol.asyncIterator]() {
        yield response({ tool_calls: [{ index: 0, id: 'call-broken', type: 'function', function: { name: 'lookup', arguments: '{"query":"A"}' } }] })
        if (ending === 'early EOF') return
        if (ending === 'failure after finish') yield response({}, 'tool_calls')
        throw new Error('connection lost')
      },
    }))
    const events = await collect(model.stream(request()))
    expect(events).toContainEqual({ type: 'tool_call_delta', callId: 'call-broken', name: 'lookup', argumentsDelta: '{"query":"A"}' })
    expect(events.some((event) => event.type === 'tool_call' || event.type === 'done' || event.type === 'provider_continuation')).toBe(false)
    expect(events.at(-1)?.type).toBe('error')
  })

  it('buffers arguments until their stable call identity arrives and publishes each fragment once', async () => {
    const model = fixture(config('compatible'), () => Promise.resolve({
      async *[Symbol.asyncIterator]() {
        yield response({ tool_calls: [{ index: 0, function: { arguments: '{"query":' } }] })
        yield response({ tool_calls: [{ index: 0, id: 'late-id', type: 'function', function: { name: 'lookup', arguments: '"A"}' } }] }, 'tool_calls')
      },
    }))
    const events = await collect(model.stream(request()))
    expect(events.filter((event) => event.type === 'tool_call_delta')).toEqual([
      { type: 'tool_call_delta', callId: 'late-id', name: 'lookup', argumentsDelta: '{"query":"A"}' },
    ])
    expect(events.filter((event) => event.type === 'tool_call')).toHaveLength(1)
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' })
  })

  it.each([
    ['stream', 'length'], ['stream', 'content_filter'], ['whole', 'length'], ['whole', 'content_filter'],
  ])('does not release tools from a %s response terminated with %s', async (transport, finishReason) => {
    const message = { role: 'assistant', content: 'Visible prefix.', reasoning_content: 'Reasoning from an incomplete response.',
      tool_calls: [{ index: 0, id: 'incomplete', type: 'function', function: { name: 'lookup', arguments: '{"query":"A"}' },
        extra_content: { google: { thought_signature: 'incomplete-signature' } } }] }
    const model = fixture(config('google'), () => Promise.resolve(transport === 'whole' ? {
      id: 'incomplete', choices: [{ index: 0, message, finish_reason: finishReason }],
    } : {
      async *[Symbol.asyncIterator]() { yield response(message, finishReason) },
    }))
    const events = await collect(model.stream(request()))
    expect(events).toContainEqual({ type: 'text_delta', delta: 'Visible prefix.' })
    expect(events.some((event) => event.type === 'tool_call' || event.type === 'provider_continuation')).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason, nextAction: 'incomplete',
      outcome: { status: 'incomplete', reason: finishReason === 'length' ? 'max_tokens' : 'content_filter', retryable: true } })
  })

  it('cancels after tool progress without releasing a call or continuation state', async () => {
    const controller = new AbortController()
    const model = fixture(config('google'), () => Promise.resolve({
      async *[Symbol.asyncIterator]() {
        yield response({ tool_calls: [{ index: 0, id: 'cancelled', type: 'function', function: { name: 'lookup', arguments: '{"query":"A"}' }, extra_content: { google: { thought_signature: 'cancelled-signature' } } }] })
        controller.abort()
        yield response({}, 'tool_calls')
      },
    }))
    const events: HarnessModelEvent[] = []
    await expect((async () => {
      for await (const event of model.stream(request({ signal: controller.signal }))) events.push(event)
    })()).rejects.toBeInstanceOf(HarnessAbortError)
    expect(events.some((event) => event.type === 'tool_call' || event.type === 'done' || event.type === 'provider_continuation')).toBe(false)
  })
})

describe('compatible completion identity through HTTP, SDK, Core and durable history', () => {
  it.each([{ id: 'x'.repeat(512), label: '512 ASCII units' }, { id: 'x'.repeat(513), label: '513 ASCII units' },
    { id: '🧭'.repeat(600), label: '600 supplementary code points' },
    { id: 'x'.repeat(513), label: '513 ASCII units through a tool transaction', tool: true },
    { id: 'gateway', label: 'varying diagnostic IDs and malformed usage', tool: true, varyingMetadata: true },
  ])('preserves an opaque ID of $label', async ({ id, tool, varyingMetadata }) => {
    const root = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(root, { recursive: true })
    storagePath.root = fs.mkdtempSync(path.join(root, 'compatible-id-'))
    let requests = 0
    const server = http.createServer((_request, response) => {
      requests++
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      let chunkIndex = 0
      const chunk = (delta: Record<string, unknown>, finish: string | null) => ({ id: varyingMetadata && chunkIndex++ > 0 ? 'another-id' : id, object: 'chat.completion.chunk', created: 1,
        model: 'local-compatible', choices: [{ index: 0, delta, finish_reason: finish }],
        ...(varyingMetadata ? { usage: { prompt_tokens: -1, completion_tokens: 'unknown' } } : {}) })
      const chunks = tool && requests === 1
        ? [chunk({}, null), chunk({ tool_calls: [{ index: 50_000, id: 'observe-once-'.repeat(100), type: 'function', function: { name: 'observe', arguments: '{}' } }] }, 'tool_calls')]
        : [chunk({ content: 'O' }, null), chunk({ content: 'K' }, 'stop')]
      response.end(chunks.map(value => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n')
    })
    const { port } = await listenOnFetchLoopback(server)
    const baseUrl = `http://127.0.0.1:${port}/v1`
    const config = createTestProviderConfig({
      provider: 'local-compatible',
      model: 'local-compatible',
      apiKey: 'synthetic',
      baseUrl,
      maxTokens: undefined,
    })
    const client = new OpenAI({ apiKey: config.apiKey, baseURL: baseUrl, maxRetries: 0 })
    const model = createOpenAICompatibleHarnessModel({ getClient: () => client, getConfig: () => config, registerAbortController: () => () => {} })
    const sessionId = 'completion-id'
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [textPart('Observed once.')] }))
    try {
      createSession({ id: sessionId, title: 'Synthetic ID', createdAt: 1, updatedAt: 1,
        hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
      for (let turn = 0; turn < 2; turn++) {
        const core = createHarnessCore({ model, compactor: null, storage: new HbsHarnessStorage({ resolveDatabase: getDb }),
          tools: [{ name: 'observe', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute }] })
        const events = []
        for await (const event of core.runTurn({ sessionId, message: [textPart('Continue.')] })) events.push(event)
        expect(events.at(-1)?.type, JSON.stringify(events.at(-1))).toBe('turn_completed')
        expect(events.filter(event => event.type === 'text_delta').map(event => event.delta).join('')).toBe('OK')
        const session = (await core.getSession(sessionId))!
        expect(session.turns.at(-1)?.status).toBe('completed')
        expect(session.messages.filter(message => message.role === 'assistant').at(-1)?.modelMetadata)
          .toContainEqual(expect.objectContaining({ providerRequestId: id }))
        expect(session.messages.filter(message => message.role === 'assistant').every(message => message.metadata?.incomplete !== true)).toBe(true)
        await closeDatabase()
      }
      expect(requests).toBe(tool ? 3 : 2)
      expect(execute).toHaveBeenCalledTimes(tool ? 1 : 0)
    } finally {
      await closeDatabase()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
      fs.rmSync(storagePath.root, { recursive: true, force: true })
    }
  })
})

describe('Chat cache preferences across retries and tool continuation', () => {
  it.each(['streaming', 'non_streaming'] as const)('preserves disabled Chat caching through a retry, image and tool round trip over SDK HTTP %s', async requestMode => {
    const bodies: Record<string, unknown>[] = []
    const args = JSON.stringify({ prompt_cache_breakpoint: 'user value' })
    const retention = requestMode === 'streaming' ? 'in_memory' : '24h'
    const client = new OpenAI({ apiKey: 'fixture', fetch: async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      bodies.push(body)
      if (bodies.length === 1) return Response.json({ error: { message: 'Rate limited' } }, { status: 429 })
      const call = bodies.length === 2
      const message = call ? { tool_calls: [{
        index: 0, id: 'call', type: 'function', function: { name: 'lookup', arguments: args },
      }] } : { content: 'Done.' }
      const finish = call ? 'tool_calls' : 'stop'
      const counters = { ...usage(), prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } }
      if (!body.stream) return Response.json(await nonStreamCompletion(message, finish, { usage: counters }))
      return new Response('data: ' + JSON.stringify(chunk(message, finish, { usage: counters })) + '\n\ndata: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } })
    } })
    const model = createOpenAICompatibleHarnessModel({
      getClient: () => client, registerAbortController: () => () => {},
      getConfig: () => ({ ...CONFIG, model: 'gpt-5.6', requestMode, openaiPromptCacheTtl: '12h',
        openaiChatPromptCacheTtl: 'off', openaiPromptCacheRetention: retention }),
    })
    const tools: HarnessTool[] = [{
      name: 'lookup', inputSchema: { type: 'object', properties: { prompt_cache_breakpoint: { type: 'string' } } },
      execute: () => ({ status: 'completed', content: [text('Found.')] }),
    }]
    const core = createHarnessCore({ model, tools, compactor: null, config: { retry: { maxAttempts: 2 } },
      runtimeServices: { sleep: async () => {} } })
    const image = 'https://example.test/photo.png'
    const events = await collectCoreEvents(core.runTurn({
      sessionId: 'cache-off', systemPrompt: 'Rules. Current state.', systemPromptCachePrefixLength: 6,
      reasoning: { enabled: false, effort: 'none', summary: 'none' },
      context: [{ content: [text('Shared rules.')], metadata: { placement: 'session_prefix' } }],
      message: [text('Read.'), urlImage(image)],
    }))
    expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'turn_completed' })
    expect(events.some(event => event.type === 'retry_scheduled')).toBe(true)
    expect(events).toContainEqual(expect.objectContaining({ type: 'usage',
      usage: expect.objectContaining({ cachedInputTokens: 0, cacheWriteInputTokens: 0 }) }))
    expect(bodies).toHaveLength(3)
    expect(bodies[0]).toEqual(bodies[1])
    for (const body of bodies) {
      expect(body.stream).toBe(requestMode === 'streaming')
      expect(body.prompt_cache_options).toEqual({ mode: 'explicit' })
      expect(body).not.toHaveProperty('prompt_cache_retention')
      expect(body.tools).toMatchObject([{ function: { parameters: { properties: { prompt_cache_breakpoint: { type: 'string' } } } } }])
      const messages = body.messages as Record<string, unknown>[]
      expect(messages[0]).toEqual({ role: 'developer', content: [{ type: 'text', text: 'Rules. Current state.' }] })
      expect(messages[1]?.content).toContain('Shared rules.')
      expect(messages).toContainEqual({ role: 'user', content: [
        { type: 'text', text: 'Read.' }, { type: 'image_url', image_url: { url: image, detail: 'original' } },
      ] })
      expect(JSON.stringify(messages.map(message => message.content))).not.toContain('prompt_cache_breakpoint')
    }
    expect(bodies[2]?.messages).toContainEqual(expect.objectContaining({
      role: 'assistant', tool_calls: [expect.objectContaining({ function: { name: 'lookup', arguments: args } })],
    }))
    expect(bodies[2]?.messages).toContainEqual(expect.objectContaining({ role: 'tool', content: 'Found.' }))

    const older = await collectModelEvents(model.stream(modelRequest({ modelId: 'gpt-4.1' })))
    expect(older.at(-1)).toMatchObject({ type: 'done' })
    expect(bodies[3]?.prompt_cache_retention).toBe(retention)
    expect(bodies[3]).not.toHaveProperty('prompt_cache_options')
  })
})
