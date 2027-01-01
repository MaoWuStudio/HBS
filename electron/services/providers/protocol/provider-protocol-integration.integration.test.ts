// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import path from 'node:path'
import OpenAI from 'openai'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  createHarnessSessionBranchSnapshot,
  createModelHarnessCompactor,
  HarnessAbortError,
  type HarnessEvent,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessReasoningEffort,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { modelOutputLimit } from '@shared/providers/modelDirectory'
import { createReasoningRuntimeConfig } from '@shared/runtime/reasoningRuntime'

const fixture = vi.hoisted(() => ({ root: '', fetch: vi.fn<typeof fetch>() }))
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  net: { fetch: (...args: Parameters<typeof fetch>) => fixture.fetch(...args) },
}).electronMock)
vi.mock('../../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => fixture.root }))

import { createTestHarnessModelRequest, createTestProviderConfig, textPart } from '../test-support'
import { listenOnFetchLoopback } from '../testing/fetch-loopback-server'
import { OpenAICompatibleProvider } from '../openai-compatible/openai-compatible-core'
import { createCredentialRoutedHarnessLease } from '../../ai/provider-manager-credential-routing'
import type { ProviderConfig } from '../../ai/types'
import { withHbsCompactionReasoning } from '../../harness/compaction/compaction-model'
import { projectHbsHarnessReasoningOptions } from '../../harness/model-adapters/harness-reasoning'
import { closeDatabase, createSession, getDb } from '../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { HbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { AnthropicMessagesProvider } from '../anthropic/anthropic-messages'
import { googleServiceAccountFixture } from '../auth/test-support/google-service-account'
import { GoogleGenerateContentProvider } from '../google-generate-content/provider'
import { createOpenAICompatibleHarnessModel } from '../openai-compatible/openai-compatible-harness-model'
import { OpenAIResponsesProvider } from '../openai-responses/provider'
import { readSessionRateLimits } from '../usage/provider-rate-observations'
import { readProviderRequestFailure } from './provider-request-failure'
import { observeProviderRequestManifests, type ProviderReceiveTiming } from './provider-request-manifest-observer'

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const events: T[] = []
  for await (const event of source) events.push(event)
  return events
}

describe('protocol maintenance through actual SDK request and stream decoding', () => {
  const makeRequest = (modelId = 'test-model', signal = new AbortController().signal) => createTestHarnessModelRequest({
    sessionId: 'protocol', turnId: 'turn', modelId,
    messages: [{ role: 'user', content: [textPart('test')] }],
    cacheHint: { key: 'test', stablePrefixMessageCount: 0 }, signal,
  })
  const sse = (frames: readonly Record<string, unknown>[]) =>
    new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  const responsesFrames = (status = 'completed', error?: { code: string; message: string }, output = 'ok') => [{
    type: `response.${status}`,
    response: {
      id: 'resp', status, error: error ?? null,
      output: output ? [{ id: 'msg', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: output, annotations: [] }] }] : [],
      usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 },
    },
  }]
  const anthropicFrames = (stopReason: string, fragments: string[], tool = false) => [
    { type: 'message_start', message: { id: 'msg', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    ...fragments.map(text => ({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } })),
    { type: 'content_block_stop', index: 0 },
    ...(tool ? [
      { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call', name: 'read', input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"unfinished' } },
      { type: 'content_block_stop', index: 1 },
    ] : []),
    { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ]
  function responsesLease(config: ProviderConfig) {
    const acquire = (selected: ProviderConfig) => { const owner = new OpenAIResponsesProvider(selected); return { model: owner.harnessModel, release: () => owner.destroy() } }
    return createCredentialRoutedHarnessLease({
      provider: config.provider, initialLease: acquire(config), acceptsRequest: () => true, acquire,
      routing: { select: excluded => { const id = ['a', 'b'].find(id => !excluded.includes(id)); return id ? { credentialId: id, reason: 'sticky', config: { ...config, apiKey: id } } : null } },
    })
  }

  beforeEach(() => { fixture.fetch.mockReset() })

  it.each([
    ['openai', 'gpt-5.4', 'responses', 'max_output_tokens'],
    ['openai', 'gpt-5.4', 'chat', 'max_completion_tokens'],
    ['custom', 'custom-model', 'chat', 'max_tokens'],
    ['tencent_hunyuan', 'hy4', 'chat', 'max_completion_tokens'],
    ['xiaomi_mimo', 'mimo-v2.6-pro', 'chat', 'max_completion_tokens'],
    ['xai', 'grok-4.7', 'responses', 'max_output_tokens'],
    ['meta_muse', 'muse-wonder-1.0', 'responses', 'max_output_tokens'],
    ['anthropic', 'claude-sonnet-4-6', 'messages', 'max_tokens'],
    ['google', 'gemini-4-carbon', 'generate', 'generationConfig.maxOutputTokens'],
    ['google-vertex', 'gemini-4-hydrogen', 'generate', 'generationConfig.maxOutputTokens'],
    ['google', 'gemini-4-carbon', 'interactions', 'generation_config.max_output_tokens'],
  ])('transmits a scoped output limit and respects a turn override on %s %s %s', async (provider, model, protocol, field) => {
    const bodies: unknown[] = []
    fixture.fetch.mockImplementation(async (url, init) => {
      bodies.push(await new Request(url, init).json())
      if (protocol === 'responses') return sse(responsesFrames())
      if (protocol === 'messages') return sse(anthropicFrames('end_turn', ['ok']))
      const frames = protocol === 'generate'
        ? [{ candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }]
        : protocol === 'interactions' ? [
          { event_type: 'interaction.created', interaction: { id: 'i' } },
          { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
          { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'ok' } },
          { event_type: 'step.stop', index: 0 },
          { event_type: 'interaction.completed', interaction: { id: 'i', status: 'completed' } },
        ] : [{ id: 'chat', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] }]
      return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + (protocol === 'generate' ? '' : 'data: [DONE]\n\n'), { headers: { 'content-type': 'text/event-stream' } })
    })
    const policy = { maxTokens: 4100, modelPolicy: { maxTokensByModel: { [model]: 3187 } } }
    expect(modelOutputLimit(policy, 'other')).toBe(4100)
    const config = createTestProviderConfig({
      provider, model, apiKey: 'fixture', maxTokens: modelOutputLimit(policy, model),
      ...(provider === 'google-vertex' ? { baseUrl: googleVertexBaseUrl('fixture') } : {}),
      ...(provider === 'custom' ? { baseUrl: 'https://example.invalid/v1' } : {}),
    })
    const owner = protocol === 'messages' ? new AnthropicMessagesProvider(config)
      : protocol === 'responses' ? new OpenAIResponsesProvider(config)
      : protocol === 'chat' ? new OpenAICompatibleProvider(config)
      : new GoogleGenerateContentProvider({ ...config, store: protocol === 'interactions' }, fixture.fetch)
    try {
      for (const maxOutputTokens of [undefined, 811]) {
        const events = await collect(owner.harnessModel.stream({ ...makeRequest(model), maxOutputTokens }))
        expect(bodies.at(-1), JSON.stringify(events.at(-1))).toHaveProperty(field, maxOutputTokens ?? 3187)
        if (provider === 'openai') expect(bodies.at(-1)).toHaveProperty('store', false)
        else if (protocol === 'chat') expect(bodies.at(-1)).not.toHaveProperty('store')
        expect(events.at(-1)).toMatchObject({ type: 'done' })
      }
      expect(bodies).toHaveLength(2)
    } finally { owner.destroy() }
  })

  it.each(['anthropic', 'xai', 'google', 'google-vertex'])('retains %s native reasoning state and pairs a failed tool result through SDK decoding', async provider => {
    const bodies: Record<string, unknown>[] = []
    fixture.fetch.mockImplementation(async (url, init) => {
      const request = new Request(url, init)
      if (request.url === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'fixture-cloud-access', expires_in: 3600 })
      if (provider === 'google-vertex') {
        expect(request.url).toBe(`${googleVertexBaseUrl('hbs-test')}/chat/completions`)
        expect(request.headers.get('Authorization')).toBe('Bearer fixture-cloud-access')
      }
      bodies.push(await request.json())
      const first = bodies.length === 1
      if (provider === 'anthropic') return sse(first ? [
        anthropicFrames('tool_use', [], false)[0]!,
        { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'native thought' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'fixture-native-signature' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call', name: 'read', input: {} } },
        { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } },
        { type: 'content_block_stop', index: 1 },
        { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ] : anthropicFrames('end_turn', ['finished'], false))
      if (provider === 'xai') return sse(first ? [{ type: 'response.completed', response: { id: 'native', status: 'completed', error: null, output: [{ type: 'reasoning', id: 'rs', summary: [], encrypted_content: 'fixture-native-signature' }, { type: 'function_call', id: 'fc', call_id: 'call', name: 'read', arguments: '{}', status: 'completed' }], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } } }] : responsesFrames())
      const delta = first ? { role: 'assistant', tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: 'read', arguments: '{}' }, extra_content: { google: { thought_signature: 'fixture-native-signature' } } }] } : { content: 'finished' }
      return new Response(`data: ${JSON.stringify({ id: 'chat', choices: [{ index: 0, delta, finish_reason: first ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
    let model: HarnessModel, cleanup = () => {}
    const modelId = provider === 'anthropic' ? 'claude-sonnet-4-6' : provider === 'xai' ? 'grok-4.7' : provider === 'google-vertex' ? 'google/gemini-2.5-flash' : 'gemini-2.5-flash'
    if (provider === 'google-vertex') {
      const owner = new OpenAICompatibleProvider(createTestProviderConfig({ provider, model: modelId, apiKey: googleServiceAccountFixture.json, baseUrl: googleVertexBaseUrl('hbs-test') }))
      model = owner.harnessModel; cleanup = () => owner.destroy()
    } else if (provider === 'google') {
      const client = new OpenAI({ apiKey: 'fixture', baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai', fetch: fixture.fetch })
      model = createOpenAICompatibleHarnessModel({ getClient: () => client, getConfig: () => createTestProviderConfig({ provider, model: modelId }), registerAbortController: () => () => {} })
    } else {
      const config = createTestProviderConfig({ provider, model: modelId, apiKey: 'fixture', maxTokens: 1024 })
      const owner = provider === 'anthropic' ? new AnthropicMessagesProvider(config) : new OpenAIResponsesProvider(config)
      model = owner.harnessModel; cleanup = () => owner.destroy()
    }
    const execute = vi.fn(async () => ({ status: 'failed' as const, isError: true, content: [textPart('fixture-tool-failed')] }))
    const core = createHarnessCore({ model, tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }] })
    try {
      const events = await collect(core.runTurn({ sessionId: 'native-replay', modelId, message: [textPart('test')] }))
      expect(events.at(-1), JSON.stringify(events.at(-1))).toMatchObject({ type: 'turn_completed' })
      expect(execute).toHaveBeenCalledTimes(1)
      expect(bodies).toHaveLength(2)
      expect(JSON.stringify(bodies[1])).toContain('fixture-native-signature')
      expect(JSON.stringify(bodies[1])).toContain('fixture-tool-failed')
      expect(JSON.stringify(bodies[1])).toContain('call')
    } finally { cleanup() }
  })

  it.each(['message', 'empty', 'null', 'null-draft', 'partial', 'interrupted', 'steered', 'omitted', 'matching'])('reconciles Grok tool batches before execution (%s terminal output)', async variant => {
    const calls = [1, 2].map(n => ({ type: 'function_call', id: 'fc' + n, call_id: 'call' + n, name: 'read', arguments: '{}', status: 'completed' }))
    const incomplete = variant === 'interrupted' || variant === 'steered'
    const output = variant === 'message' ? responsesFrames()[0]!.response.output
      : variant.startsWith('null') ? null : variant === 'empty' ? [] : variant === 'omitted' ? undefined
      : incomplete || variant === 'partial' ? calls.slice(0, 1) : calls
    fixture.fetch.mockResolvedValueOnce(sse([
      ...calls.map((item, index) => ({ type: variant === 'null-draft' && index === 1 ? 'response.output_item.added' : 'response.output_item.done', output_index: index * 3, item })),
      incomplete ? { type: 'response.incomplete', response: { id: 'resp', status: 'incomplete', output, incomplete_details: { reason: variant } } }
        : { type: 'response.completed', response: { id: 'resp', status: 'completed', output } },
    ])).mockImplementation(async () => sse(responsesFrames()))
    const modelId = 'grok-4.7'
    const owner = new OpenAIResponsesProvider(createTestProviderConfig({ provider: 'xai', model: modelId, apiKey: 'fixture' }))
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [textPart('ok')] }))
    const core = createHarnessCore({ model: owner.harnessModel, tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }] })
    try {
      await collect(core.runTurn({ sessionId: 'grok-tools', modelId, message: [textPart('test')] }))
      const valid = variant === 'matching' || variant === 'omitted' || variant === 'null'
      expect(execute).toHaveBeenCalledTimes(valid ? 2 : 0)
      expect(fixture.fetch).toHaveBeenCalledTimes(valid ? 2 : 1)
    } finally { owner.destroy() }
  })

  it.each([
    ['grok-4.5', 'high'], ['grok-4.6', 'xhigh'], ['grok-4.7', 'xhigh'], ['grok-5-beta', 'max'],
  ])('serializes the selected maximum reasoning for %s', async (model, expected) => {
    const bodies: Record<string, unknown>[] = []
    fixture.fetch.mockImplementation(async (url, init) => { bodies.push(await new Request(url, init).json()); return sse(responsesFrames()) })
    const owner = new OpenAIResponsesProvider(createTestProviderConfig({ provider: 'xai', model, apiKey: 'fixture' }))
    try {
      const reasoning = projectHbsHarnessReasoningOptions(createReasoningRuntimeConfig({ provider: 'xai', model, tier: 'max' }))
      await collect(owner.harnessModel.stream({ ...makeRequest(model), reasoning }))
      expect(bodies).toHaveLength(1)
      expect(bodies[0]).toHaveProperty('reasoning.effort', expected)
    } finally { owner.destroy() }
  })

  it.each(['gpt-5.1', 'gpt-5.2', 'gpt-5.4', 'gpt-5.4-2026-03-05', 'unlisted-model'])('serializes temperature with reasoning none for %s', async model => {
    const bodies: Record<string, unknown>[] = []
    fixture.fetch.mockImplementation(async (url, init) => { bodies.push(await new Request(url, init).json()); return sse(responsesFrames()) })
    const owner = new OpenAIResponsesProvider(createTestProviderConfig({ provider: 'openai', model, apiKey: 'fixture', temperature: 0.35 }))
    try {
      await collect(owner.harnessModel.stream({ ...makeRequest(model), reasoning: { enabled: false, effort: 'none' } }))
      expect(bodies[0]).toMatchObject({ temperature: 0.35, reasoning: { effort: 'none' } })
      expect(bodies).toHaveLength(1)
    } finally { owner.destroy() }
  })

  it('serializes DeepSeek low through HBS settings, Core options and the actual SDK', async () => {
    const bodies: Record<string, unknown>[] = []
    fixture.fetch.mockImplementation(async (url, init) => {
      bodies.push(await new Request(url, init).json())
      return new Response(`data: ${JSON.stringify({ id: 'chat', choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
    })
    const modelId = 'deepseek-v4-pro'
    const client = new OpenAI({ apiKey: 'fixture', baseURL: 'https://api.deepseek.com', fetch: fixture.fetch })
    const model = createOpenAICompatibleHarnessModel({ getClient: () => client, getConfig: () => createTestProviderConfig({ provider: 'deepseek', model: modelId }), registerAbortController: () => () => {} })
    const reasoning = projectHbsHarnessReasoningOptions(createReasoningRuntimeConfig({ provider: 'deepseek', model: modelId, tier: 'low' }))
    const events = await collect(model.stream({ ...makeRequest(modelId), reasoning }))
    expect(bodies).toHaveLength(1)
    expect(bodies[0]).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'low' })
    expect(events.at(-1)).toMatchObject({ type: 'done' })
  })

  it.each(['usage', 'search', 'unrelated', 'zero'])('isolates Grok progress evidence before a 429 (%s)', async variant => {
    const progress = {
      id: variant === 'unrelated' ? 'other' : 'active', status: 'in_progress',
      output: variant === 'search' ? [{ type: 'web_search_call', id: 'ws', status: 'completed' }] : [],
      usage: { server_side_tool_usage_details: { web_search_calls: variant === 'usage' || variant === 'unrelated' ? 1 : 0 } },
    }
    fixture.fetch.mockResolvedValueOnce(sse([
      { type: 'response.created', response: { id: 'active', status: 'in_progress' } },
      { type: 'response.in_progress', response: progress },
      { type: 'response.failed', response: { id: 'active', status: 'failed', output: [], error: { code: 'rate_limit_exceeded', message: 'throttled', retry_after_ms: 12000 } } },
    ])).mockImplementation(async () => sse(responsesFrames()))
    const config = createTestProviderConfig({ provider: 'xai', model: 'grok-4.7', apiKey: 'a' })
    const lease = responsesLease(config)
    try {
      const events = await collect(lease.model!.stream(makeRequest(config.model)))
      const executed = variant === 'usage' || variant === 'search'
      expect(fixture.fetch).toHaveBeenCalledTimes(executed ? 1 : 2)
      if (executed) expect(readProviderRequestFailure(events.at(-1)!)).toMatchObject({ status: 429, retryAfterMs: 12000, activityObserved: true })
      else expect(events.at(-1)).toMatchObject({ type: 'done' })
    } finally { lease.release() }
  })

  it.each([[0, 100], [1, 100], [1, undefined]] as const)('respects Grok usage without item events on 429 (%i searches, %s ticks)', async (searches, cost) => {
    fixture.fetch.mockResolvedValueOnce(sse([{ type: 'response.failed', response: {
      id: 'failed', status: 'failed', output: [],
      error: { code: 'rate_limit_exceeded', message: 'model throttled', retry_after_ms: 12000 },
      usage: { input_tokens: 10, cost_in_usd_ticks: cost, server_side_tool_usage_details: { web_search_calls: searches } },
    } }])).mockImplementation(async () => sse(responsesFrames()))
    const config = createTestProviderConfig({ provider: 'xai', model: 'grok-4.7', apiKey: 'a' })
    const lease = responsesLease(config)
    try {
      const events = await collect(lease.model!.stream({ ...makeRequest(config.model), hostedTools: [{ capability: 'web.search', profileId: 'xai-responses:web_search' }] }))
      expect(fixture.fetch).toHaveBeenCalledTimes(searches ? 1 : 2)
      if (!searches) { expect(events.at(-1)).toMatchObject({ type: 'done' }); return }
      const failure = events.at(-1)!
      expect(failure).toMatchObject({ type: 'error', code: 'rate_limit_exceeded', message: 'model throttled', retryable: false })
      expect(readProviderRequestFailure(failure)).toMatchObject({ status: 429, kind: 'rate_limit', retryAfterMs: 12000, activityObserved: true })
      expect(events.find(e => e.type === 'metadata' && e.metadata.providerReportedUsage)).toMatchObject({ metadata: { providerReportedUsage: { toolUnits: { web_search_calls: 1 } } } })
    } finally { lease.release() }
  })

  it.each(['openai', 'xai'])('rotates %s credentials using preserved HTTP status and Retry-After', async provider => {
    for (const status of [401, 402, 429]) {
      const sent: string[] = []
      fixture.fetch.mockImplementation(async (url, init) => {
        const wire = new Request(url, init)
        sent.push(wire.headers.get('authorization')!)
        expect((await wire.json()).stream).toBe(true)
        return sent.length === 1
          ? new Response(JSON.stringify({ error: { message: 'quota', type: 'rate_limit_error' } }), { status, headers: { 'content-type': 'application/json', 'retry-after': '12' } })
          : sse(responsesFrames())
      })
      const lease = responsesLease(createTestProviderConfig({ provider, model: 'test-model', apiKey: 'a' }))
      try {
        const events = await collect(lease.model!.stream(makeRequest()))
        expect(events.at(-1)).toMatchObject({ type: 'done' })
        expect(sent).toEqual(['Bearer a', 'Bearer b'])
      } finally { lease.release() }
    }
  })

  it.each([
    ['chat', 'SetLimitExceeded', 'usage_paused', false], ['responses', 'SetLimitExceeded', 'usage_paused', false],
    ['chat', 'ModelAccountTpmRateLimitExceeded', 'tpm', true], ['responses', 'ModelAccountTpmRateLimitExceeded', 'tpm', true],
  ] as const)('retains Ark %s HTTP 429 evidence for %s without an adapter retry', async (protocol, code, reason, retryable) => {
    fixture.fetch.mockImplementation(async () => Response.json({ error: { code, type: 'TooManyRequests', message: 'Upstream detail' } },
      { status: 429, headers: { 'retry-after': '12' } }))
    const config = createTestProviderConfig({ provider: 'volcengine', model: 'doubao-seed-2-1-pro-260915', apiKey: 'fixture' })
    const owner = protocol === 'chat' ? new OpenAICompatibleProvider(config) : new OpenAIResponsesProvider(config)
    try {
      const failure = (await collect(owner.harnessModel.stream(makeRequest(config.model)))).at(-1)!
      expect(failure).toMatchObject({ type: 'error', code: `provider_${reason}_http_429`, retryable, retryAfterMs: 12000,
        message: expect.stringContaining('Upstream detail') })
      expect(readProviderRequestFailure(failure)).toMatchObject({ status: 429, kind: retryable ? 'rate_limit' : 'request' })
      expect(fixture.fetch).toHaveBeenCalledOnce()
    } finally { owner.destroy() }
  })

  it('retains an HTTP-date cooldown on the final OpenAI error event', async () => {
    const date = new Date(Date.now() + 60_000).toUTCString()
    fixture.fetch.mockResolvedValue(new Response('{"error":{"message":"throttled"}}', { status: 429, headers: { 'retry-after': date } }))
    const owner = new OpenAIResponsesProvider(createTestProviderConfig({ provider: 'openai', apiKey: 'fixture' }))
    try {
      const events = await collect(owner.harnessModel.stream(makeRequest()))
      const event = events.at(-1)!
      expect(event).toMatchObject({ type: 'error', code: 'openai_http_429' })
      expect(readProviderRequestFailure(event)).toMatchObject({ status: 429, retryAfterMs: expect.any(Number) })
      expect(readProviderRequestFailure(event)!.retryAfterMs).toBeGreaterThan(55_000)
      expect(fixture.fetch).toHaveBeenCalledTimes(1)
    } finally { owner.destroy() }
  })

  it.each(['server_error', 'rate_limit_exceeded', 'invalid_prompt'])('preserves Responses failure %s without adding adapter retries', async code => {
    fixture.fetch.mockImplementation(async () => sse(responsesFrames('failed', { code, message: 'specific upstream reason' }, '')))
    const owner = new OpenAIResponsesProvider(createTestProviderConfig({ provider: 'openai', apiKey: 'fixture' }))
    try {
      const events = await collect(owner.harnessModel.stream(makeRequest()))
      expect(events.at(-1)).toMatchObject({ type: 'error', code, message: 'specific upstream reason', retryable: code !== 'invalid_prompt' })
      expect(events.some(event => event.type === 'usage')).toBe(true)
      expect(fixture.fetch).toHaveBeenCalledTimes(1)
    } finally { owner.destroy() }
  })

  it.each(['openai', 'xai'])('preserves %s top-level SSE errors decoded as SDK exceptions', async provider => {
    fixture.fetch.mockImplementation(async () => sse([{ type: 'error', code: 'server_error', message: 'native SSE failure', param: null }]))
    const owner = new OpenAIResponsesProvider(createTestProviderConfig({ provider, apiKey: 'fixture' }))
    try {
      const events = await collect(owner.harnessModel.stream(makeRequest()))
      expect(events.at(-1)).toMatchObject({ type: 'error', code: 'server_error', message: expect.stringContaining('native SSE failure'), retryable: true })
      expect(fixture.fetch).toHaveBeenCalledTimes(1)
    } finally { owner.destroy() }
  })

  it('does not resample a failed Responses turn after a hosted remote execution boundary', async () => {
    fixture.fetch.mockImplementation(async () => sse([
      { type: 'response.web_search_call.in_progress', item_id: 'ws', output_index: 0 },
      { type: 'response.output_text.delta', delta: 'partial answer', item_id: 'msg', output_index: 1, content_index: 0 },
      ...responsesFrames('failed', { code: 'server_error', message: 'upstream interrupted' }, 'partial answer'),
    ]))
    const owner = new OpenAIResponsesProvider(createTestProviderConfig({ provider: 'openai', apiKey: 'fixture' }))
    const core = createHarnessCore({ model: owner.harnessModel })
    try {
      const events = await collect(core.runTurn({ sessionId: 'test', message: [textPart('test')], modelId: 'test-model' }))
      expect(events.some(event => event.type === 'text_delta' && event.delta === 'partial answer')).toBe(true)
      expect(fixture.fetch).toHaveBeenCalledTimes(1)
      expect(events.at(-1)).toMatchObject({ type: 'turn_completed', outcome: { status: 'incomplete', reason: 'provider_activity_interrupted' } })
    } finally { owner.destroy() }
  })

  it.each(['model_context_window_exceeded', 'max_tokens'])('retains %s partial output without executing partial tool arguments', async stopReason => {
    fixture.fetch.mockImplementation(async () => sse(anthropicFrames(stopReason, ['retained'], true)))
    const owner = new AnthropicMessagesProvider(createTestProviderConfig({ provider: 'anthropic', apiKey: 'fixture', maxTokens: 1024 }))
    try {
      const events = await collect(owner.harnessModel.stream(makeRequest('claude-sonnet-4-6')))
      expect(events).toContainEqual({ type: 'text_delta', delta: 'retained' })
      expect(events.some(event => event.type === 'tool_call')).toBe(false)
      expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'length', outcome: { status: 'incomplete', reason: stopReason } })
      expect(events.filter(event => event.type === 'provider_continuation').some(event => JSON.stringify(event).includes('unfinished'))).toBe(false)
      expect(fixture.fetch).toHaveBeenCalledTimes(1)
    } finally { owner.destroy() }
  })

  it('settles a context-truncated sample through Core without executing the unfinished tool', async () => {
    fixture.fetch.mockImplementation(async () => sse(anthropicFrames('model_context_window_exceeded', ['partial answer'], true)))
    const owner = new AnthropicMessagesProvider(createTestProviderConfig({ provider: 'anthropic', apiKey: 'fixture', maxTokens: 1024 }))
    const execute = vi.fn()
    const core = createHarnessCore({ model: owner.harnessModel, tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }] })
    try {
      const events = await collect(core.runTurn({ sessionId: 'truncated', message: [textPart('test')], modelId: 'claude-sonnet-4-6' }))
      expect(events.at(-1), JSON.stringify(events.at(-1))).toMatchObject({ type: 'turn_completed', outcome: { status: 'incomplete', reason: 'model_context_window_exceeded' } })
      expect(events.some(event => event.type === 'text_delta' && event.delta === 'partial answer')).toBe(true)
      expect(execute).not.toHaveBeenCalled()
      expect(fixture.fetch).toHaveBeenCalledTimes(1)
    } finally { owner.destroy() }
  })

  it('decodes the same text split into one or more than 32768 deltas', async () => {
    const output = 'a'.repeat(32_770)
    for (const fragments of [[output], [...output]]) {
      fixture.fetch.mockImplementation(async () => sse(anthropicFrames('end_turn', fragments)))
      const owner = new AnthropicMessagesProvider(createTestProviderConfig({ provider: 'anthropic', apiKey: 'fixture', maxTokens: 32768 }))
      try {
        const events = await collect(owner.harnessModel.stream(makeRequest('claude-sonnet-4-6')))
        expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
        expect(events.flatMap(event => event.type === 'text_delta' ? [event.delta] : []).join('')).toBe(output)
      } finally { owner.destroy() }
    }
    expect(fixture.fetch).toHaveBeenCalledTimes(2)
  }, 30_000)

  it('preserves user cancellation as cancellation before making an SDK request', async () => {
    const controller = new AbortController()
    controller.abort()
    const owner = new AnthropicMessagesProvider(createTestProviderConfig({ provider: 'anthropic', apiKey: 'fixture', maxTokens: 1024 }))
    try {
      await expect(collect<HarnessModelEvent>(owner.harnessModel.stream(makeRequest('claude-sonnet-4-6', controller.signal)))).rejects.toBeInstanceOf(HarnessAbortError)
      expect(fixture.fetch).not.toHaveBeenCalled()
    } finally { owner.destroy() }
  })
})

describe('durable cache-preserving reasoning switches through real SDK requests', () => {
  const artifactRoot = path.resolve('.tmp/test-artifacts/provider-reasoning-replay')
  const THINKING_BINDING_BETA = 'thinking-binding-controls-2026-08-01'
  const owners: (OpenAIResponsesProvider | AnthropicMessagesProvider)[] = []

  beforeEach(() => {
    fs.mkdirSync(artifactRoot, { recursive: true })
    fixture.root = fs.mkdtempSync(path.join(artifactRoot, 'sqlite-'))
    fixture.fetch.mockReset()
  })
  afterEach(async () => {
    owners.splice(0).forEach(owner => owner.destroy())
    await closeDatabase()
    const target = path.resolve(fixture.root)
    if (!target.startsWith(`${artifactRoot}${path.sep}`)) throw new Error('Invalid test cleanup target.')
    fs.rmSync(target, { recursive: true, force: true })
    vi.restoreAllMocks()
  })

  function setup(provider: 'openai' | 'anthropic', streaming = false, overrides: Partial<ProviderConfig> = {}) {
    const model = overrides.model ?? (provider === 'openai' ? 'gpt-6-sol' : 'claude-opus-5-5')
    const requests: JsonObject[] = [], headers: Headers[] = [], replies: ('answer' | 'tool' | 'error')[] = []
    let signedTools: string | undefined
    fixture.fetch.mockImplementation(async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as JsonObject
      requests.push(body); headers.push(new Headers(init?.headers))
      const toolContract = JSON.stringify(body.tools)
      if (signedTools !== undefined && toolContract !== signedTools && JSON.stringify(body.messages).includes('signed-thinking')) {
        const binding = (body.thinking as JsonObject | undefined)?.block_binding as JsonObject | undefined
        if (binding?.prefix_mismatch_behavior !== 'drop_block' || !headers.at(-1)?.get('anthropic-beta')?.split(',').includes(THINKING_BINDING_BETA)) {
          return Response.json({ error: { message: 'The block is bound to a different conversation.', type: 'invalid_request_error' } }, { status: 400 })
        }
      }
      const reply = replies.shift() ?? 'answer', id = `response-${requests.length}`
      if (reply === 'error') return Response.json({ error: { message: 'fixture rejected', type: 'api_error' } }, { status: 503 })
      if (provider === 'anthropic' && reply === 'tool') signedTools = toolContract
      const content = reply === 'tool' ? [{ type: 'thinking', thinking: 'Inspect.', signature: 'signed-thinking' }, { type: 'tool_use', id, name: 'read', input: {} }] : [{ type: 'text', text: 'Complete.' }]
      const result = provider === 'anthropic'
        ? { id, type: 'message', role: 'assistant', model, content, stop_reason: reply === 'tool' ? 'tool_use' : 'end_turn', stop_sequence: null, usage: { input_tokens: 25, output_tokens: 5, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 } }
        : {
          id, object: 'response', model, status: 'completed', error: null, incomplete_details: null,
          output: reply === 'tool'
            ? [{ type: 'reasoning', id: `rs-${id}`, summary: [], encrypted_content: 'encrypted-thinking' }, { type: 'function_call', id: `fc-${id}`, call_id: id, name: 'read', arguments: '{}', status: 'completed' }]
            : [{ type: 'message', id: `msg-${id}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Complete.', annotations: [] }] }],
          usage: { input_tokens: 25, output_tokens: 5, total_tokens: 30, input_tokens_details: { cached_tokens: 10 } },
        }
      if (!body.stream) return Response.json(result)
      const events = provider === 'openai' ? [{ type: 'response.completed', response: result, sequence_number: 0 }] : [
        { type: 'message_start', message: { ...result, content: [], stop_reason: null } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Complete.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } },
        { type: 'message_stop' },
      ]
      return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
    })
    function owner() {
      const config = createTestProviderConfig({ provider, model, apiKey: 'fixture-no-network', maxTokens: 4096, requestMode: streaming ? 'streaming' as const : 'non_streaming' as const, ...overrides })
      const sdk = new OpenAI({ apiKey: 'fixture-no-network', fetch: fixture.fetch, maxRetries: 0 })
      const result = provider === 'anthropic'
        ? new AnthropicMessagesProvider(config)
        : new OpenAIResponsesProvider(config, streaming ? { createStream: (body, signal) => sdk.responses.create({ ...body, stream: true }, { signal, maxRetries: 0 }) } : {})
      owners.push(result)
      return result
    }
    const input = (body: JsonObject) => (body.input ?? body.messages) as JsonObject[]
    const effort = (body: JsonObject) => ((body.reasoning ?? body.output_config) as JsonObject | undefined)?.effort
    const changes = (body: JsonObject) => input(body).filter(item => item.type === 'configuration_update' || item.role === 'system' && item.output_config !== undefined)
    return { provider, model, requests, headers, replies, owner, input, effort, changes }
  }

  const seed = (id: string) => createSession({ id, title: id, createdAt: 1, updatedAt: 1, hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
  const reasoning = (effort: HarnessReasoningEffort) => ({ enabled: true, effort })

  it('replays multiple inherited fork effort changes after reopening the first native sample', async () => {
    const f = setup('openai'), sessionId = 'nested-fork-efforts'
    seed(sessionId)
    const storage = () => new HbsHarnessStorage({ resolveDatabase: getDb })
    const imported = createHarnessCore({ storage: storage(), model: { async *stream() { yield { type: 'text_delta', delta: 'Inherited answer' }; yield { type: 'done' } } } })
    for (const prompt of ['Root question', 'Parent assignment']) {
      for await (const e of imported.runTurn({ sessionId, message: [textPart(prompt)] })) if (e.type === 'turn_failed') throw new Error(e.message)
    }
    const fork = (forkMessageIndex: number, effort: HarnessReasoningEffort) => ({
      metadata: { placement: 'fork_prefix', forkMessageIndex, parentReasoningBaseline: { ...reasoning(effort), summary: 'auto' } },
      content: [textPart(`Delegation at ${forkMessageIndex}`)],
    })
    const context = [fork(2, 'low'), fork(4, 'high')]
    for (const prompt of ['Child assignment', 'Child follow-up']) {
      const core = createHarnessCore({ model: f.owner().harnessModel, storage: storage() })
      await core.recoverSession(sessionId)
      for await (const e of core.runTurn({ sessionId, context, reasoning: reasoning('medium'), message: [textPart(prompt)] })) if (e.type === 'turn_failed') throw new Error(e.message)
      await closeDatabase()
    }
    for (const wire of f.requests) {
      expect(f.effort(wire)).toBe('low')
      expect(f.changes(wire).map(f.effort)).toEqual(['high', 'medium'])
    }
    const first = f.input(f.requests[0]!)
    expect(f.input(f.requests[1]!).slice(0, first.length)).toEqual(first)
  })

  it.each(['openai', 'anthropic'] as const)('%s retains the prefix across tool results, SQLite reopen and temporary summary reasoning', async provider => {
    const f = setup(provider), sessionId = `reasoning-${provider}`
    seed(sessionId)
    const read = vi.fn(async () => ({ status: 'failed' as const, content: [textPart('Read failed; continue independently.')] }))
    const runtime = (description = 'Read the current file.') => {
      const model = f.owner().harnessModel
      return createHarnessCore({
        model, storage: new HbsHarnessStorage({ resolveDatabase: getDb }),
        tools: [{ name: 'read', description, inputSchema: { type: 'object', properties: {} }, execute: read }],
        compactor: createModelHarnessCompactor(withHbsCompactionReasoning(model, { enabled: true, summaryReasoning: 'low' }, { backendType: 'native_agent', apiProvider: provider, model: f.model, thinkingTier: 'high' })),
      })
    }
    let core = runtime()
    const run = async (effort: HarnessReasoningEffort, label: string) => {
      const events = []
      for await (const event of core.runTurn({ sessionId, modelId: f.model, reasoning: reasoning(effort), systemPrompt: 'Stable instructions.', automaticTokenCompaction: false, message: [textPart(label)] })) events.push(event)
      expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    }
    await run('high', 'First input')
    f.replies.push('tool', 'answer')
    await run('low', 'Second input')
    expect(read).toHaveBeenCalledOnce()
    expect(f.requests.map(f.effort)).toEqual(['high', 'high', 'high'])
    expect(f.input(f.requests[1]).slice(0, f.input(f.requests[0]).length)).toEqual(f.input(f.requests[0]))
    expect(f.changes(f.requests[1]).map(f.effort)).toEqual(['low'])
    expect(f.changes(f.requests[2])).toEqual(f.changes(f.requests[1]))
    expect(JSON.stringify(f.requests[2])).toContain('Read failed; continue independently.')
    expect(JSON.stringify(f.requests[2])).toContain(provider === 'openai' ? 'encrypted-thinking' : 'signed-thinking')
    const snapshot = await core.getSession(sessionId)
    expect(snapshot!.messages.filter(message => message.providerContinuation).every(message => message.providerContinuation!.data.reasoningReplay)).toBe(true)
    await closeDatabase()
    core = runtime(provider === 'anthropic' ? 'Read the current file with the upgraded tool.' : undefined)
    await core.recoverSession(sessionId)
    await run('max', 'After reopening')
    expect(f.effort(f.requests[3])).toBe('high')
    expect(f.changes(f.requests[3]).map(f.effort)).toEqual(['low', 'max'])
    expect(f.input(f.requests[3]).slice(0, f.input(f.requests[2]).length)).toEqual(f.input(f.requests[2]))
    const compacted = await core.compactSession({ sessionId })
    expect(compacted.status).toBe('compacted')
    expect(f.effort(f.requests[4])).toBe('high')
    expect(f.changes(f.requests[4]).map(f.effort)).toEqual(['low', 'max', 'low'])
    expect(JSON.stringify(f.input(f.requests[4]).at(-1))).toContain('摘要长度建议：')
    await run('max', 'Continue after summary')
    expect(f.effort(f.requests[5])).toBe('max')
    expect(f.changes(f.requests[5])).toEqual([])
    expect(JSON.stringify(f.requests)).not.toContain('reasoningReplay')
    expect((await core.getSession(sessionId))!.messages.slice(0, snapshot!.messages.length)).toEqual(snapshot!.messages)
    if (provider === 'anthropic') {
      expect(f.headers[0].get('anthropic-beta')).toBe(THINKING_BINDING_BETA)
      expect(f.requests[0].thinking).toMatchObject({ type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } })
      expect(f.requests[2].tools).toEqual(f.requests[1].tools)
      expect(f.requests[3].tools).not.toEqual(f.requests[2].tools)
      for (const index of [1, 2, 3, 4]) {
        expect(f.headers[index].get('anthropic-beta')?.split(',')).toEqual(expect.arrayContaining(['mid-conversation-output-config-2026-07-01', THINKING_BINDING_BETA]))
        expect(f.requests[index].thinking).toMatchObject({ type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } })
      }
      expect(read).toHaveBeenCalledOnce()
    }
  })

  it.each(['openai', 'anthropic'] as const)('%s sends effort updates in streaming SDK requests too', async provider => {
    const f = setup(provider, true), core = createHarnessCore({ model: f.owner().harnessModel, compactor: null, tools: [] })
    for (const effort of ['high', 'low'] as const) {
      for await (const event of core.runTurn({ sessionId: 'stream', reasoning: reasoning(effort), message: [textPart(effort)] })) expect(event.type).not.toBe('turn_failed')
    }
    expect(f.requests).toHaveLength(2)
    expect(f.requests.every(body => body.stream === true)).toBe(true)
    expect(f.effort(f.requests[1])).toBe('high')
    expect(f.changes(f.requests[1]).map(f.effort)).toEqual(['low'])
    if (provider === 'anthropic') expect(f.headers[1].get('anthropic-beta')?.split(',')).toEqual(expect.arrayContaining(['mid-conversation-output-config-2026-07-01', THINKING_BINDING_BETA]))
  })

  it.each(['openai', 'anthropic'] as const)('%s replays a branch independently and discards updates beyond its boundary', async provider => {
    const f = setup(provider), core = createHarnessCore({ model: f.owner().harnessModel, compactor: null, tools: [] })
    for (const effort of ['high', 'low', 'max'] as const) {
      for await (const event of core.runTurn({ sessionId: 'source', reasoning: reasoning(effort), message: [textPart(effort)] })) expect(event.type).not.toBe('turn_failed')
    }
    const source = (await core.getSession('source'))!
    const branch = createHarnessSessionBranchSnapshot({ snapshot: source, boundaryMessageId: source.turns[1].outputMessageIds.at(-1)!, targetSessionId: 'branch', createdAt: Date.now() })
    const branched = createHarnessCore({ model: f.owner().harnessModel, compactor: null, tools: [] })
    await branched.importSession({ snapshot: branch, expectedSource: { kind: 'absent' } })
    for await (const event of branched.runTurn({ sessionId: 'branch', reasoning: reasoning('high'), message: [textPart('Branch input')] })) expect(event.type).not.toBe('turn_failed')
    expect(f.effort(f.requests[3])).toBe('high')
    expect(f.changes(f.requests[3]).map(f.effort)).toEqual(['low', 'high'])
    expect(f.input(f.requests[3]).slice(0, f.input(f.requests[1]).length)).toEqual(f.input(f.requests[1]))
    expect(await core.getSession('source')).toEqual(source)
  })

  it.each([
    { provider: 'openai' as const, model: 'gpt-5.6' },
    { provider: 'openai' as const, model: 'gpt-6-pro' },
    { provider: 'openai' as const, model: 'gpt-6-sol', baseUrl: 'https://custom.invalid/v1' },
    { provider: 'anthropic' as const, model: 'claude-sonnet-4-6' },
    { provider: 'anthropic' as const, model: 'claude-fable-5' },
    { provider: 'anthropic' as const, model: 'claude-opus-5-5', baseUrl: 'https://custom.invalid' },
  ])('keeps ordinary parameters on $provider $model $baseUrl', async config => {
    const f = setup(config.provider, false, config), core = createHarnessCore({ model: f.owner().harnessModel, compactor: null, tools: [] })
    for (const effort of ['high', 'low'] as const) {
      for await (const event of core.runTurn({ sessionId: 'ordinary', reasoning: reasoning(effort), message: [textPart(effort)] })) expect(event.type).not.toBe('turn_failed')
    }
    expect(f.requests.map(f.effort)).toEqual(['high', 'low'])
    expect(f.requests.map(f.changes)).toEqual([[], []])
    expect(f.headers.every(header => !header.has('anthropic-beta'))).toBe(true)
  })

  it('does not send OpenAI configuration updates to xAI', async () => {
    const f = setup('openai', false, { provider: 'xai', model: 'grok-4.7' }), core = createHarnessCore({ model: f.owner().harnessModel, compactor: null, tools: [] })
    for (const effort of ['high', 'low'] as const) {
      for await (const event of core.runTurn({ sessionId: 'xai', reasoning: reasoning(effort), message: [textPart(effort)] })) expect(event.type).not.toBe('turn_failed')
    }
    expect(f.requests.map(f.effort)).toEqual(['high', 'low'])
    expect(f.requests.map(f.changes)).toEqual([[], []])
  })

  it('keeps Anthropic off/between-tools requests separate from adaptive effort epochs', async () => {
    const f = setup('anthropic', false, { model: 'claude-sonnet-5-5' }), core = createHarnessCore({ model: f.owner().harnessModel, compactor: null, tools: [] })
    for (const value of [reasoning('high'), reasoning('low'), { enabled: false, effort: 'none' as const }, reasoning('high'), reasoning('low')]) {
      for await (const event of core.runTurn({ sessionId: 'thinking', reasoning: value, message: [textPart(value.effort)] })) expect(event.type).not.toBe('turn_failed')
    }
    expect(f.requests[2]).toMatchObject({ thinking: { type: 'between_tools' }, output_config: { effort: 'low' } })
    expect(f.changes(f.requests[2])).toEqual([])
    expect(f.headers[2].has('anthropic-beta')).toBe(false)
    expect(f.requests[3]).toMatchObject({ thinking: { type: 'adaptive' }, output_config: { effort: 'high' } })
    expect(f.changes(f.requests[3])).toEqual([])
    expect(f.changes(f.requests[4]).map(f.effort)).toEqual(['low'])
  })

  it.each(['openai', 'anthropic'] as const)('%s does not retain failed/cancelled settings or retry with different parameters', async provider => {
    const f = setup(provider), model = f.owner().harnessModel
    const initial = createTestHarnessModelRequest({
      sessionId: 'failed', turnId: 'first', modelId: f.model, messages: [{ role: 'user', content: [textPart('First')] }],
      reasoning: reasoning('high'), cacheHint: { key: 'cache', stablePrefixMessageCount: 0 },
    })
    const first = await collect(model.stream(initial))
    const continuation = first.find(event => event.type === 'provider_continuation')!
    const messages: HarnessModelRequest['messages'] = [...initial.messages, { role: 'assistant', content: [textPart('Complete.')], providerContinuation: continuation.continuation }, { role: 'user', content: [textPart('Second')] }]
    f.replies.push('error')
    const failed = await collect(model.stream({ ...initial, turnId: 'second', messages, reasoning: reasoning('low') }))
    expect(failed.some(event => event.type === 'error')).toBe(true)
    expect(failed.some(event => event.type === 'provider_continuation')).toBe(false)
    expect(f.requests).toHaveLength(2)
    await collect(model.stream({ ...initial, turnId: 'third', messages }))
    expect(f.requests).toHaveLength(3)
    expect(f.changes(f.requests[2])).toEqual([])
    expect(f.effort(f.requests[2])).toBe('high')
    const before = JSON.stringify(messages)
    const controller = new AbortController()
    fixture.fetch.mockImplementationOnce(async (_url, init) => {
      f.requests.push(JSON.parse(String(init?.body)) as JsonObject)
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('Stopped', 'AbortError')), { once: true }))
    })
    const stopped = expect(collect(model.stream({ ...initial, turnId: 'cancelled', messages, reasoning: reasoning('low'), signal: controller.signal }))).rejects.toThrow()
    await vi.waitFor(() => expect(f.requests).toHaveLength(4))
    controller.abort(); await stopped
    await collect(model.stream({ ...initial, turnId: 'after-cancel', messages }))
    expect(f.requests).toHaveLength(5)
    expect(f.changes(f.requests[4])).toEqual([])
    expect(JSON.stringify(messages)).toBe(before)
    const malformed = messages.map((message, index) => index === 1 ? { ...message, providerContinuation: { ...message.providerContinuation!, data: { ...message.providerContinuation!.data, reasoningReplay: { schemaVersion: 99 } } } } : message)
    const retained = JSON.stringify(malformed)
    const degraded = await collect(model.stream({ ...initial, messages: malformed }))
    expect(degraded.some(event => event.type === 'error')).toBe(false)
    expect(f.requests).toHaveLength(6)
    expect(f.changes(f.requests[5])).toEqual([])
    expect(f.effort(f.requests[5])).toBe('high')
    expect(JSON.stringify(malformed)).toBe(retained)
  })
})

describe('non-streaming requests through real SDK HTTP transports', () => {
  const servers: Server[] = []

  beforeEach(() => {
    fixture.fetch.mockImplementation((...args) => fetch(...args))
  })
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()) })))
    fixture.fetch.mockReset()
  })

  async function endpoint(reply: (body: Record<string, unknown>, headers: IncomingHttpHeaders) => unknown, status = 200) {
    const bodies: Record<string, unknown>[] = []
    const server = createServer(async (request, response) => {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk as Buffer)
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>
      bodies.push(body)
      const value = reply(body, request.headers)
      if (value === undefined) return
      response.writeHead(status, { 'content-type': 'application/json', 'x-ratelimit-remaining-tokens-per-minute': String(100 - bodies.length), 'x-ratelimit-limit-tokens-per-minute': '200', 'retry-after': '2' })
      response.end(JSON.stringify(value))
    })
    servers.push(server)
    const { port } = await listenOnFetchLoopback(server)
    return { baseUrl: `http://127.0.0.1:${port}/v1`, bodies }
  }

  function result(provider: string, model: string, first: boolean) {
    const reasoning = first ? 'Inspect it.' : 'Checked result.'
    const text = first ? 'Reading now.' : 'finished'
    if (provider === 'anthropic') return {
      id: first ? 'msg-tool' : 'msg-answer', type: 'message', role: 'assistant', model,
      content: [{ type: 'thinking', thinking: reasoning, signature: 'native-signature' }, { type: 'text', text }, ...(first ? [{ type: 'tool_use', id: 'call', name: 'read', input: {} }] : [])],
      stop_reason: first ? 'tool_use' : 'end_turn', stop_sequence: null,
      usage: { input_tokens: 20, output_tokens: 5, cache_read_input_tokens: 10, cache_creation_input_tokens: 0 },
    }
    if (provider === 'openai' || provider === 'xai') return {
      id: first ? 'resp-tool' : 'resp-answer', object: 'response', model, status: 'completed', error: null, incomplete_details: null,
      output: [{ type: 'reasoning', id: 'rs', summary: [{ type: 'summary_text', text: reasoning }], encrypted_content: 'native-signature' }, { type: 'message', id: first ? 'narration' : 'answer', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }, ...(first ? [{ type: 'function_call', id: 'fc', call_id: 'call', name: 'read', arguments: '{}', status: 'completed' }] : [])],
      usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25, input_tokens_details: { cached_tokens: 10 }, output_tokens_details: { reasoning_tokens: 2 } },
    }
    return {
      id: first ? 'chat-tool' : 'chat-answer', object: 'chat.completion', model, created: 1,
      choices: [{
        index: 0, finish_reason: first ? 'tool_calls' : 'stop',
        message: {
          role: 'assistant',
          ...(provider === 'google' ? { content: `<thought>${reasoning}</thought>${text}`, extra_content: { google: { thought_signature: 'native-signature' } } } : { content: text, [provider === 'ollama' ? 'reasoning' : 'reasoning_content']: reasoning }),
          ...(first ? { tool_calls: [{ id: 'call', type: 'function', function: { name: 'read', arguments: '{}' }, ...(provider === 'google' ? { extra_content: { google: { thought_signature: 'native-signature' } } } : {}) }] } : {}),
        },
      }],
      usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25, prompt_tokens_details: { cached_tokens: 10 } },
    }
  }

  function owner(provider: string, baseUrl: string, model: string) {
    const config = createTestProviderConfig({ provider, baseUrl, model, apiKey: 'local-fixture', requestMode: 'non_streaming' as const, maxTokens: 32_000 })
    return provider === 'anthropic' ? new AnthropicMessagesProvider(config)
      : provider === 'openai' || provider === 'xai' ? new OpenAIResponsesProvider(config) : new OpenAICompatibleProvider(config)
  }

  it.each([
    ['anthropic', AnthropicMessagesProvider],
    ['custom', OpenAICompatibleProvider],
    ['openai', OpenAIResponsesProvider],
  ] as const)('%s requires a destination for a named channel and keeps the last valid config after a rejected update', async (protocol, Provider) => {
    expect(() => new Provider(createTestProviderConfig({ provider: 'named-relay', apiKey: 'fixture-key' }))).toThrow('provider_endpoint_invalid')
    const headers: IncomingHttpHeaders[] = []
    const http = await endpoint((_, received) => { headers.push(received); return result(protocol, 'saved-model', false) })
    const config = createTestProviderConfig({ provider: 'named-relay', baseUrl: http.baseUrl, apiKey: 'saved-key', model: 'saved-model', requestMode: 'non_streaming' as const, maxTokens: 1024 })
    const providerOwner = new Provider(config)
    try {
      expect(() => providerOwner.updateConfig({ ...config, baseUrl: ' ', apiKey: 'other-key', model: 'other-model' })).toThrow('provider_endpoint_invalid')
      const core = createHarnessCore({ model: providerOwner.harnessModel, compactor: null })
      const events: HarnessEvent[] = []
      for await (const event of core.runTurn({ sessionId: 'saved-route', message: [textPart('Hello')] })) events.push(event)
      expect(events.at(-1)?.type).toBe('turn_completed')
      expect(http.bodies.map(body => body.model)).toEqual(['saved-model'])
      expect(headers[0]?.['x-api-key'] ?? headers[0]?.authorization).toBe(protocol === 'anthropic' ? 'saved-key' : 'Bearer saved-key')
    } finally { providerOwner.destroy() }
  })

  it.each(['openai', 'xai', 'anthropic', 'deepseek', 'google', 'custom', 'ollama'])('%s preserves reasoning order, failed tool continuation and native state', async provider => {
    const modelId = provider === 'anthropic' ? 'claude-sonnet-4-6' : provider === 'openai' ? 'gpt-6-sol' : provider === 'xai' ? 'grok-4.7' : provider === 'deepseek' ? 'deepseek-v4-flash' : 'gemini-2.5-flash'
    let calls = 0
    const http = await endpoint(() => result(provider, modelId, ++calls === 1))
    const providerOwner = owner(provider, http.baseUrl, modelId)
    const requests: Parameters<HarnessModel['stream']>[0][] = [], outputs: HarnessModelEvent[] = [], progress: string[] = []
    const timings: ProviderReceiveTiming[] = []
    const model: HarnessModel = {
      async *stream(request) {
        requests.push(request)
        const stop = observeProviderRequestManifests(request.cacheHint, () => {}, (phase, timing) => {
          progress.push(phase)
          if (timing) timings.push(timing)
        })
        try { for await (const event of providerOwner.harnessModel.stream(request)) { outputs.push(event); yield event } }
        finally { stop() }
      },
    }
    const execute = vi.fn(async () => ({ status: 'failed' as const, isError: true, content: [textPart('read-failed-evidence')] }))
    const core = createHarnessCore({ model, compactor: null, tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }] })
    try {
      const events: HarnessEvent[] = []
      for await (const event of core.runTurn({ sessionId: 'non-stream', modelId, message: [textPart('Read and report.')] })) events.push(event)
      expect(events.at(-1), JSON.stringify(events.at(-1))).toMatchObject({ type: 'turn_completed' })
      expect(readSessionRateLimits('non-stream').chat).toMatchObject({ provider, model: modelId, buckets: [{ metric: 'TPM', remaining: 98, limit: 200 }] })
      expect(execute).toHaveBeenCalledOnce()
      expect(http.bodies).toHaveLength(2)
      expect(progress).toEqual(['sent', 'connected', 'sent', 'connected'])
      expect(timings).toHaveLength(2)
      for (const timing of timings) expect(timing).toMatchObject({ transport: 'http', first: expect.any(Number), last: expect.any(Number) })
      for (const body of http.bodies) { expect(body.stream).toBe(false); expect(body).not.toHaveProperty('stream_options') }
      expect(JSON.stringify(http.bodies[1])).toContain('read-failed-evidence')
      expect(requests[1].messages.some(message => message.providerContinuation)).toBe(true)
      if (['openai', 'xai', 'anthropic', 'google'].includes(provider)) expect(JSON.stringify(http.bodies[1])).toContain('native-signature')
      if (provider === 'ollama') {
        expect(http.bodies[1].messages).toEqual(expect.arrayContaining([expect.objectContaining({ role: 'assistant', reasoning: 'Inspect it.' })]))
        expect(JSON.stringify(http.bodies[1].messages)).not.toContain('"reasoning_content"')
      }
      expect(outputs).toContainEqual(expect.objectContaining({ type: 'usage', usage: expect.objectContaining({ inputTokens: expect.any(Number), outputTokens: 5 }) }))
      expect(outputs.filter(event => event.type === 'reasoning_delta' || event.type === 'text_delta')).toEqual([
        { type: 'reasoning_delta', delta: 'Inspect it.' }, { type: 'text_delta', delta: 'Reading now.' },
        { type: 'reasoning_delta', delta: 'Checked result.' }, { type: 'text_delta', delta: 'finished' },
      ])
      const completed = events.at(-1)
      if (completed?.type !== 'turn_completed') throw new Error('Expected a completed turn')
      expect(completed.session.messages.filter(message => message.role === 'assistant').map(message => message.assistantParts)).toEqual([
        [{ type: 'reasoning', text: 'Inspect it.' }, { type: 'text', text: 'Reading now.' }, { type: 'tool_call', callId: 'call' }],
        [{ type: 'reasoning', text: 'Checked result.' }, { type: 'text', text: 'finished' }],
      ])
    } finally { providerOwner.destroy() }
  })

  it.each(['openai', 'anthropic', 'custom'])('cancels %s while waiting for the complete response without replaying', async provider => {
    const http = await endpoint(() => undefined)
    const modelId = provider === 'anthropic' ? 'claude-sonnet-4-6' : 'gpt-6-sol'
    const providerOwner = owner(provider, http.baseUrl, modelId)
    const controller = new AbortController()
    const pending = (async () => {
      for await (const _event of providerOwner.harnessModel.stream(createTestHarnessModelRequest({
        sessionId: 'cancel', turnId: 'cancel', modelId, messages: [{ role: 'user', content: [textPart('Wait.')] }],
        cacheHint: { key: 'cancel', stablePrefixMessageCount: 0 }, signal: controller.signal,
      }))) { /* drain */ }
    })()
    const rejected = expect(pending).rejects.toThrow()
    try { await vi.waitFor(() => expect(http.bodies).toHaveLength(1)); controller.abort(); await rejected; expect(http.bodies).toHaveLength(1) }
    finally { providerOwner.destroy() }
  })

  it.each(['openai', 'anthropic', 'custom'])('returns %s transport failure without retrying as a stream', async provider => {
    const http = await endpoint(() => ({ error: { type: 'api_error', message: 'fixture unavailable' } }), 503)
    const modelId = provider === 'anthropic' ? 'claude-sonnet-4-6' : 'gpt-6-sol'
    const providerOwner = owner(provider, http.baseUrl, modelId)
    try {
      const events = await collect(providerOwner.harnessModel.stream(createTestHarnessModelRequest({
        sessionId: 'failed', turnId: 'failed', modelId, messages: [{ role: 'user', content: [textPart('Read.')] }],
        cacheHint: { key: 'failed', stablePrefixMessageCount: 0 },
      })))
      expect(events).toContainEqual(expect.objectContaining({ type: 'error' }))
      expect(http.bodies).toHaveLength(1)
      expect(http.bodies[0].stream).toBe(false)
      expect(readSessionRateLimits('failed').chat).toMatchObject({ provider, model: modelId, retryAt: expect.any(Number) })
    } finally { providerOwner.destroy() }
  })
})
