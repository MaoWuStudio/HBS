// SPDX-License-Identifier: MPL-2.0
import OpenAI from 'openai'
import {
  HarnessAbortError,
  createHarnessCore,
  type HarnessModelEvent,
} from '@hongbaoshu/harness-core'
import { FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE } from '@shared/providers/provider-context-window-error'
import { DEEPSEEK_HOSTED_WEB_SEARCH_PROFILE_ID } from '@shared/providers/providerHostedTools'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ProviderConfig } from '../../ai/types'
import { OpenAIInferenceClient } from '../protocol/openai-inference-client'
import { buildProviderRequestManifest, type ProviderRequestManifest } from '../protocol/provider-request-manifest'
import { observeProviderRequestManifests } from '../protocol/provider-request-manifest-observer'
import { readProviderRequestFailure } from '../protocol/provider-request-failure'
import {
  ROUTE_GUIDANCE_FINAL_OUTPUT_CONTRACT,
  collectModelEvents,
  createTestProviderConfig,
  defineHarnessModelContractTests,
} from '../test-support'
import { createOpenAICompatibleHarnessModel } from './openai-compatible-harness-model'
import { transportError } from './harness-response'
import {
  CONFIG,
  FINAL_OUTPUT_CONTRACT,
  OPTIONAL_FINAL_OUTPUT_CONTRACT,
  chunk,
  collectCoreEvents,
  completionCreateMock,
  completionStream,
  createModelWithClient,
  modelRequest,
  nonStreamCompletion,
  text,
  usage,
} from './test-support/harness-model-fixture'

function createModelWithFetch(fetch: typeof globalThis.fetch, config: Readonly<ProviderConfig> = CONFIG) {
  const client = new OpenAI({ apiKey: 'test-key', fetch })
  return createOpenAICompatibleHarnessModel({
    getClient: () => client,
    getConfig: () => config,
    registerAbortController: () => () => {},
  })
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

defineHarnessModelContractTests({
  name: 'OpenAI-compatible',
  createRequest: (overrides) => modelRequest(overrides),
  createTextModel(content) {
    const splitAt = Math.ceil(content.length / 2)
    const create = completionCreateMock(() => completionStream(
      chunk({ content: content.slice(0, splitAt) }),
      chunk({ content: content.slice(splitAt) }, 'stop', { usage: usage() }),
    ))
    return createModelWithClient(create).model
  },
  createAbortedModel() {
    const create = completionCreateMock(() => completionStream(chunk({}, 'stop')))
    const fixture = createModelWithClient(create)
    return {
      model: fixture.model,
      assertNotDispatched: () => expect(create).not.toHaveBeenCalled(),
      assertCleanedUp: () => expect(fixture.unregister).toHaveBeenCalledOnce(),
    }
  },
  createStructuredOutputModel(jsonText) {
    const splitAt = Math.max(1, Math.floor(jsonText.length / 2))
    const chunks = jsonText.length > 1
      ? [chunk({ content: jsonText.slice(0, splitAt) }), chunk({ content: jsonText.slice(splitAt) }, 'stop', { usage: usage() })]
      : [chunk({ content: jsonText }, 'stop', { usage: usage() })]
    const create = completionCreateMock(() => completionStream(...chunks))
    return {
      model: createModelWithClient(create).model,
      assertSuccessEvents(events) {
        expect(events.map((event) => event.type)).toEqual([
          'text_delta',
          'text_delta',
          'usage',
          'final_output',
          'metadata',
          'done',
        ])
        expect(create.mock.calls[0]?.[0]).toMatchObject({
          model: CONFIG.model,
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: ROUTE_GUIDANCE_FINAL_OUTPUT_CONTRACT.name,
              strict: true,
              schema: ROUTE_GUIDANCE_FINAL_OUTPUT_CONTRACT.jsonSchema,
            },
          },
        })
      },
    }
  },
  createContextOverflowModel() {
    const providerError = Object.assign(new Error('maximum context length exceeded'), {
      status: 400,
      code: 'context_length_exceeded',
    })
    return {
      model: createModelWithClient(completionCreateMock(() => Promise.reject(providerError))).model,
      assertError(_errorEvent, events) {
        expect(events).toEqual([{
          type: 'error',
          code: 'openai_compatible_context_window_exceeded',
          message: FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE,
          retryable: false,
          failure: { kind: 'context_window_exceeded' },
        }])
      },
    }
  },
  createRateLimitModel(secret) {
    const providerError = Object.assign(
      new Error('Request rate limit exceeded; retry after 10 seconds.'),
      { status: 429, request: { apiKey: secret } },
    )
    const create = completionCreateMock(() => Promise.reject(providerError))
    return {
      model: createModelWithClient(create).model,
      assertError(_errorEvent, events) {
        expect(create).toHaveBeenCalledOnce()
        expect(create.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ maxRetries: 0 }))
        expect(events).toEqual([{
          type: 'error',
          code: 'openai_compatible_http_429',
          message: 'Request rate limit exceeded; retry after 10 seconds.',
          retryable: true,
        }])
      },
    }
  },
  createIdleStreamModel() {
    let providerSignal: AbortSignal | undefined
    const create = completionCreateMock((_request, options) => {
      providerSignal = options?.signal as AbortSignal | undefined
      return new Promise<never>(() => undefined)
    })
    const fixture = createModelWithClient(
      create,
      createTestProviderConfig({ ...CONFIG, streamIdleTimeoutMs: 10 }),
    )
    return {
      model: fixture.model,
      timeoutMs: 10,
      assertError(_errorEvent, events) {
        expect(create).toHaveBeenCalledOnce()
        expect(events).toEqual([{
          type: 'error',
          code: 'openai_compatible_stream_idle_timeout',
          message: 'OpenAI-compatible provider stream exceeded its idle timeout.',
          retryable: true,
        }])
      },
      assertAborted: () => expect(providerSignal?.aborted).toBe(true),
      assertCleanedUp: () => expect(fixture.unregister).toHaveBeenCalledOnce(),
    }
  },
  createToolLoopModel() {
    const wireRequests: Record<string, unknown>[] = []
    const create = completionCreateMock((request) => {
      wireRequests.push(request)
      if (wireRequests.length === 1) {
        return completionStream(chunk({
          tool_calls: [{
            index: 0,
            id: 'call-contract-read',
            type: 'function',
            function: { name: 'read', arguments: '{ "path": "notes.txt" }' },
          }],
        }, 'tool_calls', { usage: usage() }))
      }
      if (wireRequests.length === 2) {
        return completionStream(chunk({ content: 'Done after reading file' }, 'stop', { usage: usage() }))
      }
      throw new Error('Unexpected hidden Provider continuation.')
    })
    return {
      model: createModelWithClient(create).model,
      expectedToolCallIds: ['call-contract-read'],
      assertRequests() {
        expect(wireRequests).toHaveLength(2)
        const secondMessages = wireRequests[1]!.messages as readonly Record<string, unknown>[]
        const assistantIndex = secondMessages.findIndex((message) => (
          message.role === 'assistant' && Array.isArray(message.tool_calls)
        ))
        expect(assistantIndex).toBeGreaterThanOrEqual(0)
        expect(secondMessages[assistantIndex]).toMatchObject({
          role: 'assistant',
          tool_calls: [{ id: 'call-contract-read', function: { name: 'read', arguments: '{"path":"notes.txt"}' } }],
        })
        expect(secondMessages[assistantIndex + 1]).toEqual({
          role: 'tool',
          tool_call_id: 'call-contract-read',
          content: 'contract-file-contents',
        })
        expect(create.mock.calls.every((call) => (
          (call[1] as Record<string, unknown> | undefined)?.maxRetries === 0
        ))).toBe(true)
      },
    }
  },
})

describe('OpenAI-compatible raw HarnessModel sampling and structured output', () => {
  it('streams strict deltas and emits complete tools, usage, metadata, and done once', async () => {
    const create = completionCreateMock(() => completionStream(
      chunk({ reasoning_content: 'Checked ' }),
      chunk({ content: 'Working. ' }),
      chunk({
        tool_calls: [{
          index: 0,
          id: 'call-read',
          type: 'function',
          function: { name: 'read', arguments: '{"path":"README.md"}' },
        }],
      }, 'tool_calls', { usage: usage() }),
    ))
    const fixture = createModelWithClient(create)
    const events = await collectModelEvents(fixture.model.stream(modelRequest({
      reasoning: { enabled: true, effort: 'high', summary: 'auto' },
      tools: [{
        name: 'read',
        inputSchema: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
          additionalProperties: false,
        },
      }],
    })))

    expect(fixture.model.capabilities).toEqual({
      toolCalls: true,
      reasoning: true,
      finalOutputJsonSchema: true,
    })
    expect(events).toEqual([
      { type: 'reasoning_delta', delta: 'Checked ' },
      { type: 'text_delta', delta: 'Working. ' },
      { type: 'tool_call_delta', callId: 'call-read', name: 'read', argumentsDelta: '{"path":"README.md"}' },
      { type: 'usage', final: true, usage: { inputTokens: 20, outputTokens: 7, cachedInputTokens: 8, reasoningOutputTokens: 3, totalTokens: 27 } },
      {
        type: 'tool_call',
        call: {
          id: 'call-read',
          name: 'read',
          arguments: { path: 'README.md' },
          argumentsJson: '{"path":"README.md"}',
        },
      },
      expect.objectContaining({
        type: 'provider_continuation',
        continuation: expect.objectContaining({ data: expect.objectContaining({ reasoning_content: 'Checked ' }) }),
      }),
      {
        type: 'metadata',
        metadata: {
          provider: 'openai',
          protocol: 'openai-compatible-chat-completions',
          model: 'gpt-5',
          providerRequestId: 'chatcmpl-1',
          finishReason: 'tool_calls',
          rawFinishReason: 'tool_calls',
          reasoningTokens: 3,
        },
      },
      { type: 'done', finishReason: 'tool_calls' },
    ])
    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      model: 'gpt-5',
      stream: true,
      stream_options: { include_usage: true },
      tool_choice: 'auto',
    })
    expect(create.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ maxRetries: 0 }))
    expect(fixture.unregister).toHaveBeenCalledOnce()
  })

  it.each(['streaming', 'non_streaming'] as const)('preserves literal leading <think> text in GPT-6 Chat history in %s mode', async (requestMode) => {
    const literal = '<think>literal</think>verbatim'
    const create = completionCreateMock(() => requestMode === 'streaming'
      ? completionStream(chunk({ role: 'assistant', content: '<thi' }), chunk({ content: 'nk>literal</think>verbatim' }, 'stop'))
      : nonStreamCompletion({ content: literal }, 'stop'))
    const modelId = 'gpt-6.2-sol'
    const { model } = createModelWithClient(create, createTestProviderConfig({ ...CONFIG, model: modelId, requestMode }))
    const core = createHarnessCore({ model })
    for (const prompt of ['Repeat the sample.', 'Continue.']) {
      const events = await collectCoreEvents(core.runTurn({ sessionId: 'literal-markup', modelId, message: [text(prompt)] }))
      expect(events.at(-1)?.type).toBe('turn_completed')
    }
    expect(create.mock.calls[1]![0].messages).toContainEqual({ role: 'assistant', content: literal })
  })

  it.each(['streaming', 'non_streaming'] as const)('records DeepSeek native counters and actual SDK options per request (%s)', async (requestMode) => {
    const bodies: Record<string, unknown>[] = []
    const manifests: ProviderRequestManifest[] = []
    const hostIds: Array<string | undefined> = []
    const counters = [
      { prompt_tokens: 100, completion_tokens: 4, total_tokens: 104, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20, prompt_tokens_details: { cached_tokens: 80 } },
      { prompt_tokens: 200, completion_tokens: 5, total_tokens: 205, prompt_cache_hit_tokens: 20, prompt_cache_miss_tokens: 180, prompt_tokens_details: { cached_tokens: 20 } },
    ]
    const client = new OpenAI({
      apiKey: 'synthetic',
      baseURL: 'https://deepseek.invalid/v1',
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as Record<string, unknown>
        bodies.push(body)
        const step = bodies.length
        const message = {
          role: 'assistant',
          content: step === 1 ? 'Inspecting.' : 'Done.',
          reasoning_content: `Reasoning ${step}.`,
          ...(step === 1 ? { tool_calls: [{ index: 0, id: 'ds-read', type: 'function', function: { name: 'read', arguments: '{}' } }] } : {}),
        }
        const result = {
          id: `ds-completion-${step}`,
          object: body.stream ? 'chat.completion.chunk' : 'chat.completion',
          created: 1,
          model: 'deepseek-flash',
          choices: [{ index: 0, ...(body.stream ? { delta: message } : { message }), finish_reason: step === 1 ? 'tool_calls' : 'stop' }],
          usage: counters[step - 1],
        }
        return body.stream
          ? new Response(`data: ${JSON.stringify(result)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
          : new Response(JSON.stringify(result), { headers: { 'content-type': 'application/json' } })
      },
    })
    const provider = createOpenAICompatibleHarnessModel({
      getClient: () => client,
      getConfig: () => createTestProviderConfig({ ...CONFIG, provider: 'deepseek', model: 'deepseek-flash', requestMode }),
      registerAbortController: () => () => {},
    })
    const normalized: Array<HarnessModelEvent[]> = []
    const core = createHarnessCore({
      model: {
        async *stream(request) {
          hostIds.push(request.requestId)
          const events: HarnessModelEvent[] = []
          normalized.push(events)
          const release = observeProviderRequestManifests(request.cacheHint, (manifest) => manifests.push(manifest))
          try {
            for await (const event of provider.stream(request)) {
              events.push(event)
              yield event
            }
          } finally {
            release()
          }
        },
      },
      compactor: null,
      tools: [{
        name: 'read',
        inputSchema: { type: 'object', properties: {} },
        execute: async () => ({ status: 'completed', content: [text('Observed.')] }),
      }],
    })
    const events = await collectCoreEvents(core.runTurn({
      sessionId: `native-ds-${requestMode}`,
      message: [text('Inspect.')],
      context: [{ id: 'workspace', content: [text('Workspace.')] }],
      reasoning: { enabled: true, effort: 'high' },
    }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(bodies).toHaveLength(2)
    const assistants = (await core.getSession(`native-ds-${requestMode}`))!.messages.filter((message) => message.role === 'assistant')
    expect(assistants).toHaveLength(2)
    for (const [index, body] of bodies.entries()) {
      expect(body.stream).toBe(requestMode === 'streaming')
      expect(body).not.toHaveProperty('prompt_cache_key')
      expect(JSON.stringify(body)).not.toContain('providerNativeUsage')
      const observed = assistants[index]!.modelMetadata?.find((metadata) => metadata.providerNativeUsage)?.providerNativeUsage
      const { total_tokens: _total, ...native } = counters[index]!
      expect(observed).toEqual({
        source: 'chat.completion.usage',
        responseId: `ds-completion-${index + 1}`,
        hostRequestId: hostIds[index],
        ...native,
      })
      expect(normalized[index]!.filter(event => event.type === 'usage')).toEqual([expect.objectContaining({
        type: 'usage',
        usage: expect.objectContaining({
          inputTokens: native.prompt_tokens,
          cachedInputTokens: native.prompt_cache_hit_tokens,
          outputTokens: native.completion_tokens,
        }),
      })])
      const actual = buildProviderRequestManifest({
        protocol: 'openai-compatible',
        operation: 'chat.completions.create',
        messages: body.messages as unknown[],
        tools: body.tools,
        wireRequest: body,
      })
      expect(manifests[index]!.wireOptionsHash).toBe(actual.wireOptionsHash)
      expect(manifests[index]!.promptCacheKeyHash).toBe(actual.promptCacheKeyHash)
    }
    expect(manifests[0]!.wireOptionsHash).toBe(manifests[1]!.wireOptionsHash)
  })

  it.each([
    ['streaming', 1, false],
    ['streaming', 0, true],
    ['streaming', 0, false],
    ['non_streaming', 1, false],
    ['non_streaming', 0, false],
  ] as const)('keeps DeepSeek generation failure usage and retry safety (%s, searches %i, progress %s)', async (requestMode, searches, progress) => {
    const streaming = requestMode === 'streaming'
    const active = progress || searches > 0
    const failure = {
      ...(streaming && { choices: [] }),
      error: { code: 'server_error', message: 'Generation interrupted.' },
      usage: {
        prompt_tokens: 100, completion_tokens: 4, total_tokens: 104, prompt_cache_hit_tokens: 80, prompt_cache_miss_tokens: 20,
        server_tool_use: { tool_search: searches },
      },
    }
    const started = { choices: [{ index: 0, delta: {}, server_tool_event: { type: 'call_started' } }] }
    const fetch = vi.fn(async () => new Response(streaming
      ? (progress ? [started, failure] : [failure]).map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')
      : JSON.stringify(failure), {
      headers: { 'content-type': streaming ? 'text/event-stream' : 'application/json', 'Retry-After': '12' },
    }))
    const client = new OpenAIInferenceClient({ apiKey: 'synthetic', baseURL: 'https://api.deepseek.com', fetch })
    const config = createTestProviderConfig({ provider: 'deepseek', baseUrl: client.baseURL, model: 'deepseek-flash', requestMode })
    const provider = createOpenAICompatibleHarnessModel({
      getClient: () => client, getConfig: () => config, registerAbortController: () => () => {},
    })
    const observed: HarnessModelEvent[] = []
    const core = createHarnessCore({
      model: {
        async *stream(request) {
          for await (const event of provider.stream(request)) {
            observed.push(event)
            yield event
          }
        },
      },
      config: { retry: { maxAttempts: 2 } },
      runtimeServices: { sleep: async () => {} },
    })
    const events = await collectCoreEvents(core.runTurn({
      sessionId: 'ds-generation-error', modelId: config.model, message: [text('Search.')],
      hostedTools: [{ capability: 'web.search', profileId: DEEPSEEK_HOSTED_WEB_SEARCH_PROFILE_ID }],
    }))
    const attempts = active ? 1 : 2
    expect(fetch).toHaveBeenCalledTimes(attempts)
    const usages = events.filter(event => event.type === 'usage')
    expect(usages).toHaveLength(attempts)
    expect(new Set(usages.map(event => event.requestId)).size).toBe(attempts)
    for (const event of usages) {
      expect(event).toMatchObject({ final: false, usage: { inputTokens: 100, outputTokens: 4, totalTokens: 104, cachedInputTokens: 80 } })
    }
    expect(observed.flatMap(event => event.type === 'provider_activity' ? [event.activity.status] : [])).toEqual(active ? ['running', 'failed'] : [])
    expect(observed.some(event => event.type === 'done' || event.type === 'tool_call')).toBe(false)
    const error = observed.at(-1)!
    expect(error).toMatchObject({ type: 'error', message: failure.error.message, retryable: !active, retryAfterMs: 12_000 })
    expect(readProviderRequestFailure(error)).toEqual({
      status: 500, kind: 'transient', retryAfterMs: 12_000, ...(active && { activityObserved: true }),
    })
  })

  it.each(['https://api.deepseek.com', 'https://relay.example/v1'])('does not unwrap raw Chat chunks from compatible clients at %s', async baseUrl => {
    const create = completionCreateMock(() => Object.assign(completionStream(chunk({ content: 'answer' }, 'stop')), {
      asResponse: async () => new Response(),
    }))
    const config = createTestProviderConfig({ provider: 'deepseek', baseUrl, model: 'deepseek-flash' })
    const events = await collectModelEvents(createModelWithClient(create, config).model.stream(modelRequest({ modelId: config.model })))
    expect(create.mock.calls[0]?.[1]).not.toHaveProperty('__streamMode')
    expect(events).toContainEqual(expect.objectContaining({ type: 'text_delta', delta: 'answer' }))
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
  })

  it.each([true, false])('keeps prior DeepSeek counters and activity in a named SSE error (partial=%s)', async partial => {
    const initial = { choices: [], usage: { prompt_tokens: 100, prompt_cache_hit_tokens: 80 } }
    const error = { status: 429, message: 'Busy', ...(partial ? { usage: { completion_tokens: 4 } } : {}),
      choices: [{ index: 0, server_tool_event: { type: 'call_started' } }] }
    const fetch = vi.fn(async () => new Response(
      `data: ${JSON.stringify(initial)}\n\nevent: error\ndata: ${JSON.stringify(error)}\n\n`,
      { headers: { 'content-type': 'text/event-stream', 'Retry-After': '12' } }))
    const config = createTestProviderConfig({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash' })
    const events = await collectModelEvents(createModelWithFetch(fetch, config).stream(modelRequest({ modelId: config.model })))
    expect(events.filter(e => e.type === 'usage')).toMatchObject([{ usage: {
      inputTokens: 100, cachedInputTokens: 80, ...(partial ? { outputTokens: 4 } : {}),
    } }])
    expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false, retryAfterMs: 12000 })
    expect(readProviderRequestFailure(events.at(-1)!)).toMatchObject({ activityObserved: true, status: 429 })
  })

  it.each(['streaming', 'non_streaming'] as const)('retains DeepSeek errors without inventing missing usage (%s)', async requestMode => {
    const error = { status: 429, message: 'Slow down.' }
    const fetch = vi.fn(async () => requestMode === 'streaming'
      ? new Response(`event: error\ndata: ${JSON.stringify(error)}\n\n`, { headers: { 'content-type': 'text/event-stream', 'Retry-After': '12' } })
      : Response.json({ error }, { headers: { 'Retry-After': '12' } }))
    const config = createTestProviderConfig({ provider: 'deepseek', baseUrl: 'https://api.deepseek.com', model: 'deepseek-flash', requestMode })
    const events = await collectModelEvents(createModelWithFetch(fetch, config).stream(modelRequest({ modelId: config.model })))
    expect(fetch).toHaveBeenCalledOnce()
    expect(events).toEqual([expect.objectContaining({ type: 'error', message: error.message, retryable: true, retryAfterMs: 12_000 })])
    expect(readProviderRequestFailure(events[0]!)).toEqual({ status: 429, kind: 'rate_limit', retryAfterMs: 12_000 })
  })

  it.each([undefined, null, 0])('keeps missing/null native DeepSeek cached tokens distinct from zero (%s)', async (cached) => {
    const create = completionCreateMock(() => completionStream(chunk({ content: 'Done.' }, 'stop', {
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11, prompt_cache_hit_tokens: cached, prompt_tokens_details: { cached_tokens: cached } },
    })))
    const events = await collectModelEvents(
      createModelWithClient(create, createTestProviderConfig({ ...CONFIG, provider: 'deepseek' })).model.stream(modelRequest()),
    )
    const metadata = events.find((event) => event.type === 'metadata')
    expect(metadata?.type).toBe('metadata')
    if (metadata?.type !== 'metadata') throw new Error('Missing metadata.')
    expect(metadata.metadata.providerNativeUsage).toEqual({
      source: 'chat.completion.usage',
      responseId: 'chatcmpl-1',
      prompt_tokens: 10,
      completion_tokens: 1,
      ...(cached === 0 ? { prompt_cache_hit_tokens: 0, prompt_tokens_details: { cached_tokens: 0 } } : {}),
    })
  })

  it('routes a leading split think block out of structured JSON and emits terminal usage once', async () => {
    const create = completionCreateMock(() => completionStream(
      chunk({ role: 'assistant', content: '' }, null, { usage: usage() }),
      chunk({ content: ' <thi' }),
      chunk({ content: 'nk>plan</th' }),
      chunk({ content: 'ink>{"direction":"left"}' }, 'stop'),
    ))
    const events = await collectModelEvents(createModelWithClient(create).model.stream(modelRequest({
      finalOutput: FINAL_OUTPUT_CONTRACT,
    })))
    expect(events).toContainEqual({ type: 'reasoning_delta', delta: 'plan' })
    expect(events).toContainEqual({ type: 'final_output', value: { direction: 'left' } })
    expect(events.filter((event) => event.type === 'usage')).toEqual([expect.objectContaining({ final: true })])
  })

  it('returns a real Provider rejection of structured output without weakening the contract or replaying', async () => {
    const create = completionCreateMock(() => {
      throw Object.assign(new Error('response_format is not supported'), { status: 400 })
    })
    const fixture = createModelWithClient(create, createTestProviderConfig({ ...CONFIG, finalOutputJsonSchemaCapabilityOverride: true }))
    const events = await collectModelEvents(fixture.model.stream(modelRequest({ finalOutput: FINAL_OUTPUT_CONTRACT })))
    expect(create).toHaveBeenCalledOnce()
    expect(events.some((event) => event.type === 'error')).toBe(true)
    expect(events.some((event) => event.type === 'final_output' || event.type === 'done')).toBe(false)
    expect(fixture.unregister).toHaveBeenCalledOnce()
  })

  it('restores nullable wire placeholders to Core optionals and keeps original validation', async () => {
    let samplingAttempt = 0
    const create = completionCreateMock(() => {
      samplingAttempt += 1
      const floor = samplingAttempt === 1 ? 0 : 2
      return completionStream(chunk({
        content: JSON.stringify({
          direction: 'left',
          note: null,
          details: { floor, wing: null },
          tags: null,
          nullableMarker: null,
        }),
      }, 'stop'))
    })
    const core = createHarnessCore({
      model: createModelWithClient(create).model,
      config: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } },
      runtimeServices: { sleep: async () => undefined },
    })

    const events = await collectCoreEvents(core.runTurn({
      sessionId: 'openai-optional-structured-output',
      message: [text('Route me')],
      finalOutput: OPTIONAL_FINAL_OUTPUT_CONTRACT,
    }))

    expect(create).toHaveBeenCalledTimes(2)
    expect(events.find((event) => event.type === 'retry_scheduled')).toMatchObject({ code: 'invalid_final_output' })
    expect(events.find((event) => event.type === 'final_output')).toMatchObject({
      output: { value: { direction: 'left', details: { floor: 2 }, nullableMarker: null } },
    })
    expect(events.at(-1)?.type).toBe('turn_completed')
  })

  it.each([
    ['refusal only', undefined],
    ['refusal plus valid JSON', '{"direction":"left"}'],
  ])('rejects %s as a non-retryable structured-output refusal', async (_name, content) => {
    const create = completionCreateMock(() => completionStream(chunk({
      ...(content === undefined ? {} : { content }),
      refusal: 'I cannot provide that structured result.',
    }, 'stop')))
    const events = await collectModelEvents(createModelWithClient(create).model.stream(
      modelRequest({ finalOutput: FINAL_OUTPUT_CONTRACT }),
    ))

    expect(events.at(-1)).toEqual({
      type: 'error',
      code: 'openai_compatible_harness_final_output_refused',
      message: 'OpenAI-compatible provider refused the structured final-output request.',
      retryable: false,
    })
    expect(events.some((event) => event.type === 'final_output' || event.type === 'done')).toBe(false)
  })

  it('rejects structured-output tool calls and length termination without publishing a result', async () => {
    const toolCreate = completionCreateMock(() => completionStream(chunk({
      tool_calls: [{ index: 0, id: 'call-forbidden', type: 'function', function: { name: 'read', arguments: '{}' } }],
    }, 'tool_calls')))
    const toolEvents = await collectModelEvents(createModelWithClient(toolCreate).model.stream(
      modelRequest({ finalOutput: FINAL_OUTPUT_CONTRACT }),
    ))
    expect(toolEvents.filter((event) => event.type !== 'tool_call_delta')).toEqual([{
      type: 'error',
      code: 'openai_compatible_harness_final_output_tool_conflict',
      message: 'OpenAI-compatible provider combined a structured final output with tool calls.',
      retryable: true,
    }])

    const lengthCreate = completionCreateMock(() => completionStream(
      chunk({ content: '{"direction":"left"}' }, 'length'),
    ))
    const lengthEvents = await collectModelEvents(createModelWithClient(lengthCreate).model.stream(
      modelRequest({ finalOutput: FINAL_OUTPUT_CONTRACT }),
    ))
    expect(lengthEvents.at(-1)).toEqual({
      type: 'error',
      code: 'openai_compatible_harness_final_output_incomplete',
      message: 'OpenAI-compatible provider did not complete the structured final output.',
      retryable: true,
    })
    expect(lengthEvents.some((event) => event.type === 'final_output' || event.type === 'done')).toBe(false)
  })

  it('preserves server-returned reasoning deltas honestly even when the Core contract disables reasoning', async () => {
    const create = completionCreateMock(() => completionStream(
      chunk({ reasoning_content: 'forced thought' }),
      chunk({ content: 'visible' }, 'stop'),
    ))
    for (const reasoning of [
      { enabled: false, effort: 'none' as const, summary: 'none' as const },
      { enabled: true, effort: 'none' as const, summary: 'auto' as const },
    ]) {
      const events = await collectModelEvents(createModelWithClient(create).model.stream(modelRequest({ reasoning })))
      expect(events.map((event) => event.type)).toEqual([
        'reasoning_delta',
        'text_delta',
        'provider_continuation',
        'metadata',
        'done',
      ])
      expect(events[0]).toEqual({ type: 'reasoning_delta', delta: 'forced thought' })
      expect(events.find((event) => event.type === 'provider_continuation')).toMatchObject({
        continuation: { data: { reasoning_content: 'forced thought' } },
      })
    }
  })

  it.each(['streaming', 'non_streaming'] as const)('retains the SDK HTTP request ID in %s mode', async (requestMode) => {
    const streaming = requestMode === 'streaming'
    const responseBody = streaming
      ? `data: ${JSON.stringify(chunk({ content: 'Done.' }, 'stop'))}\n\ndata: [DONE]\n\n`
      : JSON.stringify(await nonStreamCompletion({ content: 'Done.' }, 'stop'))
    const fetch = vi.fn(async () => new Response(responseBody, {
      headers: { 'content-type': streaming ? 'text/event-stream' : 'application/json', 'x-request-id': 'req-http' },
    }))
    const model = createModelWithFetch(fetch, createTestProviderConfig({ ...CONFIG, requestMode }))
    const events = await collectModelEvents(model.stream(modelRequest()))

    expect(fetch).toHaveBeenCalledOnce()
    expect(events).toContainEqual(expect.objectContaining({
      type: 'metadata',
      metadata: expect.objectContaining({
        providerHttpRequestId: 'req-http',
        providerRequestId: streaming ? 'chatcmpl-1' : 'chatcmpl-non-stream',
      }),
    }))
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })
})

describe('OpenAI-compatible vendor errors, finish reasons, and stream lifecycle', () => {
  it.each(['top', 'delta', 'message', 'buffered'] as const)('rejects a %s error even alongside actionable tool calls', async (location) => {
    const streaming = location === 'delta' || location === 'top'
    const error = { status: 429, message: 'slow down' }
    const payload = {
      ...(location === 'top' || location === 'buffered' ? { error } : {}),
      choices: [{
        index: 0,
        finish_reason: 'tool_calls',
        [streaming ? 'delta' : 'message']: {
          role: 'assistant',
          ...(location === 'delta' || location === 'message' ? { error } : {}),
          tool_calls: [{ index: 0, id: 'id', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
        },
      }],
    }
    const create = completionCreateMock(() => streaming ? completionStream(payload) : Promise.resolve(payload))
    const { model } = createModelWithClient(create, createTestProviderConfig({ ...CONFIG, requestMode: streaming ? 'streaming' : 'non_streaming' }))
    const events = await collectModelEvents(model.stream(modelRequest()))
    expect(events.some((event) => event.type === 'tool_call' || event.type === 'done')).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'error', message: 'slow down' })
    expect(readProviderRequestFailure(events.at(-1)!)).toMatchObject({ status: 429, kind: 'rate_limit' })
    expect(create).toHaveBeenCalledOnce()
  })

  it.each([
    ['deepseek', 'insufficient_system_resource'], ['deepseek', 'aborted'],
    ['zhipuai', 'network_error'], ['zhipuai', 'model_context_window_exceeded'],
    ['xiaomi_mimo', 'repetition_truncation'],
  ])('preserves %s interrupted finish %s without dispatch or automatic replay', async (provider, reason) => {
    const create = completionCreateMock(() => completionStream(chunk({
      tool_calls: [{ index: 0, id: 'lookup', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
    }, reason, { usage: { prompt_tokens: 20, completion_tokens: 3 } })))
    const events = await collectModelEvents(
      createModelWithClient(create, createTestProviderConfig({ ...CONFIG, provider })).model.stream(modelRequest()),
    )
    expect(events.some((event) => event.type === 'usage')).toBe(true)
    expect(events.some((event) => event.type === 'done' || event.type === 'tool_call')).toBe(false)
    expect(events.at(-1)).toMatchObject({
      type: 'error',
      retryable: false,
      ...(reason === 'model_context_window_exceeded'
        ? { code: 'openai_compatible_context_window_exceeded', failure: { kind: 'context_window_exceeded' } }
        : { message: expect.stringContaining(reason) }),
    })
  })

  it('recognizes Token Plan credit exhaustion separately from the workspace throughput error', () => {
    const baseUrl = 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1'
    const error = OpenAI.APIError.generate(429, { error: { code: 'insufficient_quota',
      message: 'You exceeded your current quota, please check your plan and billing details.' } }, undefined, new Headers())
    const event = transportError(error, createTestProviderConfig({ provider: 'qwen', baseUrl }))
    expect(event).toMatchObject({ type: 'error', retryable: false })
    expect(readProviderRequestFailure(event)).toMatchObject({ kind: 'billing', sharedQuotaExhausted: true })
  })

  it.each([
    ['qwen', 'insufficient_quota', 'rate_limit'],
    ['openai', 'insufficient_quota', 'billing'],
    ['moonshotai', 'exceeded_current_quota_error', 'billing'],
    ['moonshotai', 'rate_limit_reached_error', 'rate_limit'],
    ['zhipuai', '1113', 'billing'],
    ['zhipuai', 1311, 'request'],
    ['zhipuai', 1302, 'rate_limit'],
    ['volcengine', 'SetLimitExceeded', 'request'],
    ['volcengine', 'AccountRateLimitExceeded', 'rate_limit'],
  ] as const)('distinguishes official %s HTTP 429 signal %s from relay errors', (provider, code, kind) => {
    const message = 'You exceeded your current quota, please check your plan and billing details.'
    const error = OpenAI.APIError.generate(429, { error: { [provider === 'moonshotai' ? 'type' : 'code']: code, message } },
      undefined, new Headers({ 'retry-after': '12' }))
    for (const baseUrl of [undefined, 'https://relay.example/v1']) {
      const expected = baseUrl ? (code === 'insufficient_quota' ? 'billing' : 'rate_limit') : kind
      const event = transportError(error, createTestProviderConfig({ provider, baseUrl }))
      expect(event).toMatchObject({ retryable: expected === 'rate_limit', retryAfterMs: 12_000 })
      expect(readProviderRequestFailure(event)).toMatchObject({ status: 429, kind: expected })
    }
  })

  it.each([
    ['RateLimitExceeded.EndpointRPMExceeded', 'rpm'], ['APIAccountRpmRateLimitExceeded', 'rpm'],
    ['ModelAccountRpmRateLimitExceeded', 'rpm'], ['ModelAccountTpmRateLimitExceeded', 'tpm'],
    ['RateLimitExceeded.EndpointTPMExceeded', 'tpm'], ['RateLimitExceeded.EndpointFlexTPMExceeded', 'tpm'],
    ['ModelAccountFlexTpmRateLimitExceeded', 'tpm'], ['ModelAccountConcurrentRequestsLimitExceeded', 'concurrency'],
    ['AccountRateLimitExceeded', 'throughput'], ['ModelAccountTpdRateLimitExceeded', 'tpd'],
    ['SetLimitExceeded', 'usage_paused'], ['RequestBurstTooFast', 'burst'], ['AccountQuotaExceeded', 'account_limit'],
    ['QuotaExceeded', undefined], ['UnknownLimit', undefined],
  ])('keeps retry evidence and only gives specific advice for unambiguous Ark 429 codes (%s)', (code, limit) => {
    const config = createTestProviderConfig({ provider: 'volcengine' })
    const error = OpenAI.APIError.generate(429, { error: { code, message: 'Upstream detail' } },
      undefined, new Headers({ 'retry-after': '12' }))
    const event = transportError(error, config)
    expect(event).toMatchObject({
      code: limit ? `provider_${limit}_http_429` : 'openai_compatible_http_429',
      message: error.message, retryable: code !== 'SetLimitExceeded', retryAfterMs: 12000,
    })
    expect(readProviderRequestFailure(event)).toMatchObject({
      status: 429, kind: code === 'SetLimitExceeded' ? 'request' : 'rate_limit', retryAfterMs: 12000,
    })
  })

  it('keeps Ark advice off relays, adapters, unrelated statuses and message text', () => {
    const config = createTestProviderConfig({ provider: 'volcengine' })
    const error = { status: 429, error: { code: 'ModelAccountTpmRateLimitExceeded' } }
    for (const change of [{ provider: 'custom' }, { baseUrl: 'https://relay.example/v1' }, { protocolAdapterId: 'plugin' },
      { oauthCredentials: { provider: 'xai' as const, access: 'test', refresh: 'test', expires: 1, credentialId: 'test' } }]) {
      expect(transportError(error, { ...config, ...change })).toMatchObject({ code: 'openai_compatible_http_429' })
    }
    expect(transportError({ ...error, status: 403 }, config)).toMatchObject({ code: 'openai_compatible_http_403' })
    expect(transportError({ status: 429, message: error.error.code }, config)).toMatchObject({ code: 'openai_compatible_http_429' })
  })

  it.each([
    [429001, 'https://tokenhub.tencentmaas.com/v1', 429],
    ['429006', 'https://tokenhub-intl.tencentmaas.cn/v1/', 429],
    ['401006', 'https://tokenhub.tencentmaas.cn/v1', 400],
    [403004, 'https://tokenhub-intl.tencentmaas.com/v1', 402],
    ['429999', 'https://tokenhub.tencentmaas.com/v1', undefined],
    [429001, 'https://relay.example/v1', undefined],
    [429001, 'https://tokenhub.tencentmaas.com/v1/proxy', undefined],
  ] as const)('maps TokenHub Chat error %s only at %s', async (code, baseUrl, status) => {
    const create = completionCreateMock(() => completionStream(chunk({ error: { code, message: 'provider error', retry_after_ms: 12_000 } })))
    const config = createTestProviderConfig({ provider: 'tencent_hunyuan', model: 'hy4', baseUrl, maxTokens: undefined })
    const events = await collectModelEvents(createModelWithClient(create, config).model.stream(modelRequest({ modelId: 'hy4' })))
    const failure = events.at(-1)!
    expect(failure).toMatchObject({ type: 'error', message: 'provider error', retryable: status === 429 })
    expect(readProviderRequestFailure(failure)?.status).toBe(status)
    if (status === 429) expect(readProviderRequestFailure(failure)).toMatchObject({ kind: 'rate_limit', retryAfterMs: 12_000 })
    expect(create).toHaveBeenCalledOnce()
  })

  it('does not infer an expired TokenHub session from HTTP 410, message text, or other routes', () => {
    const config = createTestProviderConfig({ provider: 'tencent_hunyuan', baseUrl: 'https://tokenhub.tencentmaas.com/v1' })
    const rejected = { status: 410, message: '410001', error: { code: '410001' } }
    const oauthCredentials = { provider: 'xai' as const, access: 'test', refresh: 'test', expires: 1, credentialId: 'test' }
    for (const change of [{ provider: 'custom' }, { baseUrl: 'https://relay.example/v1' }, { protocolAdapterId: 'plugin' }, { oauthCredentials }]) {
      expect(transportError(rejected, { ...config, ...change })).toMatchObject({ code: 'openai_compatible_http_410' })
    }
    expect(transportError({ status: 410, message: '410001' }, config)).toMatchObject({ code: 'openai_compatible_http_410' })
    expect(transportError({ ...rejected, error: { code: '410002' } }, config)).toMatchObject({ code: 'openai_compatible_http_410' })
    expect(transportError({ ...rejected, status: 403 }, config)).toMatchObject({ code: 'openai_compatible_http_403' })
    expect(readProviderRequestFailure(transportError(rejected, config))).toEqual({ status: 410, kind: 'request' })
  })

  it('keeps the actual HTTP status ahead of the TokenHub business code', async () => {
    const create = completionCreateMock(() => Promise.reject(Object.assign(new Error('rejected'), {
      status: 403,
      error: { code: 429001 },
    })))
    const config = createTestProviderConfig({ provider: 'tencent_hunyuan', model: 'hy4', maxTokens: undefined })
    const events = await collectModelEvents(createModelWithClient(create, config).model.stream(modelRequest({ modelId: 'hy4' })))
    expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false })
    expect(readProviderRequestFailure(events.at(-1)!)?.status).toBe(403)
  })

  it.each([
    ['service_overloaded', 'https://api.meta.ai/v1', 503],
    ['server_shutting_down', 'https://relay.example/v1', undefined],
    ['backend_unavailable', 'https://api.meta.ai/v1/proxy', undefined],
  ] as const)('scopes Meta Chat overload %s to its public API (%s)', async (code, baseUrl, status) => {
    const create = completionCreateMock(() => completionStream({ error: { code, message: 'Try again', retry_after_ms: 12_000 } }))
    const config = createTestProviderConfig({ provider: 'meta_muse', model: 'muse-spark-1.3', baseUrl, maxTokens: undefined })
    const events = await collectModelEvents(createModelWithClient(create, config).model.stream(modelRequest({ modelId: config.model })))
    const failure = events.at(-1)!
    expect(failure).toMatchObject({ type: 'error', message: 'Try again', retryable: status === 503 })
    expect(readProviderRequestFailure(failure)?.status).toBe(status)
    if (status) expect(readProviderRequestFailure(failure)?.retryAfterMs).toBe(12_000)
  })

  it('maps GLM sensitive to a filtered turn and keeps the native finish reason', async () => {
    const create = completionCreateMock(() => completionStream(chunk({
      content: 'partial',
      tool_calls: [{ index: 0, id: 't', type: 'function', function: { name: 'lookup', arguments: '{' } }],
    }, 'sensitive')))
    const events = await collectModelEvents(
      createModelWithClient(create, createTestProviderConfig({ ...CONFIG, provider: 'zhipuai' })).model.stream(modelRequest()),
    )
    expect(events.some((event) => event.type === 'tool_call')).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'content_filter', nextAction: 'incomplete' })
    expect(events).toContainEqual(expect.objectContaining({
      type: 'metadata',
      metadata: expect.objectContaining({ rawFinishReason: 'sensitive' }),
    }))
  })

  it('classifies Google AI Studio and Vertex HTTP 400 token-count rejections as context window overflow without guessing on custom endpoints', async () => {
    const googleOverflowError = () => Object.assign(
      new Error('400 The input token count (1196265) exceeds the maximum number of tokens allowed (1048575).'),
      {
        status: 400,
        error: {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message: 'The input token count (1196265) exceeds the maximum number of tokens allowed (1048575).',
        },
      },
    )
    const create = completionCreateMock(async () => {
      throw googleOverflowError()
    })

    for (const providerConfig of [
      createTestProviderConfig({ ...CONFIG, provider: 'google', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash' }),
      createTestProviderConfig({ ...CONFIG, provider: 'google-vertex', baseUrl: 'https://aiplatform.googleapis.com/v1/projects/hbs-test/locations/global/endpoints/openapi', model: 'google/gemini-4-argon' }),
    ] satisfies ProviderConfig[]) {
      const events = await collectModelEvents(
        createModelWithClient(create, providerConfig).model.stream(modelRequest({ modelId: providerConfig.model })),
      )
      expect(events).toEqual([{
        type: 'error',
        code: 'openai_compatible_context_window_exceeded',
        message: expect.stringContaining('input exceeds the model context window'),
        retryable: false,
        failure: { kind: 'context_window_exceeded' },
      }])
    }

    const relayEvents = await collectModelEvents(createModelWithClient(create, createTestProviderConfig({
      ...CONFIG,
      provider: 'google',
      baseUrl: 'https://relay.example/v1',
      model: 'gemini-3.8-flash',
    })).model.stream(modelRequest({ modelId: 'gemini-3.8-flash' })))
    expect(relayEvents[0]).toMatchObject({ type: 'error', code: 'openai_compatible_http_400', retryable: false })
  })

  it.each([['invalid_api_key', 'authentication'], ['insufficient_quota', 'billing']] as const)(
    'preserves Chat Completions stream rejection evidence (%s)',
    async (code, kind) => {
      const error = Object.assign(new Error('Rejected'), { error: { code } })
      const create = completionCreateMock(() => Promise.reject(error))
      const events = await collectModelEvents(createModelWithClient(create).model.stream(modelRequest()))
      expect(readProviderRequestFailure(events.at(-1)!)?.kind).toBe(kind)
    },
  )

  it('never hides a continuation or retries a length/unsupported terminal state', async () => {
    const lengthCreate = completionCreateMock(() => completionStream(chunk({ content: 'bounded' }, 'length')))
    const lengthEvents = await collectModelEvents(createModelWithClient(lengthCreate).model.stream(modelRequest()))
    expect(lengthCreate).toHaveBeenCalledOnce()
    expect(lengthEvents.at(-1)).toMatchObject({
      type: 'done',
      finishReason: 'length',
      nextAction: 'incomplete',
      outcome: { reason: 'max_tokens', retryable: true },
    })

    const continuationCreate = completionCreateMock(() => completionStream(chunk({ content: 'not terminal' }, 'end_turn_false')))
    const continuationEvents = await collectModelEvents(createModelWithClient(continuationCreate).model.stream(modelRequest()))
    expect(continuationCreate).toHaveBeenCalledOnce()
    expect(continuationEvents.at(-1)).toEqual({
      type: 'error',
      code: 'openai_compatible_harness_finish_reason_invalid',
      message: 'OpenAI-compatible provider returned an unsupported terminal state.',
      retryable: false,
    })
    expect(continuationEvents.some((event) => event.type === 'done')).toBe(false)
  })

  it.each([
    { finishReason: 'length', reason: 'max_tokens' },
    { finishReason: 'content_filter', reason: 'content_filter' },
  ])('retains output and usage after $finishReason without settling the tool batch', async ({ finishReason, reason }) => {
    const create = completionCreateMock(() => completionStream(
      chunk({ content: 'Visible prefix.' }),
      chunk({
        tool_calls: [
          { index: 0, id: 'complete-arguments', type: 'function', function: { name: 'read', arguments: '{}' } },
          { index: 1, id: 'partial-arguments', type: 'function', function: { name: 'read', arguments: '{' } },
          { index: 2, function: { arguments: '{' } },
        ],
      }),
      chunk({}, finishReason),
      chunk({}, null, {
        choices: [],
        usage: { ...usage(), prompt_tokens_details: { cached_tokens: 8, cache_write_tokens: 6 } },
      }),
    ))
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [text('must not run')] }))
    const core = createHarnessCore({
      model: createModelWithClient(create).model,
      compactor: null,
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }],
    })
    const events = await collectCoreEvents(core.runTurn({
      sessionId: 'chat-truncated-tool-batch',
      message: [text('Read the record.')],
    }))

    expect(create).toHaveBeenCalledOnce()
    expect(execute).not.toHaveBeenCalled()
    expect(events.some((event) => event.type === 'tool_call')).toBe(false)
    expect(events).toContainEqual(expect.objectContaining({
      type: 'usage',
      final: true,
      usage: expect.objectContaining({ cachedInputTokens: 8, cacheWriteInputTokens: 6 }),
    }))
    expect(events.at(-1)).toMatchObject({
      type: 'turn_completed',
      finishReason,
      outcome: { status: 'incomplete', reason, retryable: true },
    })
    const assistant = (await core.getSession('chat-truncated-tool-batch'))?.messages.at(-1)
    expect(assistant).toMatchObject({
      role: 'assistant',
      content: [text('Visible prefix.')],
      finishReason,
      assistantParts: [{ type: 'text', text: 'Visible prefix.' }],
    })
    expect(assistant).not.toHaveProperty('toolCalls')
  })

  it('keeps completed content when usage or optional response identity metadata is malformed', async () => {
    const malformedUsage = completionCreateMock(() => completionStream(chunk(
      { content: 'visible before invalid usage' },
      'stop',
      { usage: { prompt_tokens: -1, completion_tokens: 1, total_tokens: 0 } },
    )))
    const malformedEvents = await collectModelEvents(createModelWithClient(malformedUsage).model.stream(modelRequest()))
    expect(malformedEvents.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
    expect(malformedEvents.filter((event) => event.type === 'usage').every((event) => event.usage.inputTokens === undefined)).toBe(true)
    expect(malformedEvents.find((event) => event.type === 'usage')).toMatchObject({ usage: { outputTokens: 1, totalTokens: 0 } })
    expect(malformedEvents.some((event) => event.type === 'error')).toBe(false)

    const conflictingMetadata = completionCreateMock(() => completionStream(
      chunk({ content: 'first' }),
      chunk({ content: 'second' }, 'stop', { id: 'chatcmpl-conflict' }),
    ))
    const metadataEvents = await collectModelEvents(createModelWithClient(conflictingMetadata).model.stream(modelRequest()))
    expect(metadataEvents.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
    expect(metadataEvents.some((event) => event.type === 'metadata')).toBe(true)
    expect(metadataEvents.some((event) => event.type === 'error')).toBe(false)
  })

  it('preserves the request ID from a failed HTTP response without disabling retry', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { message: 'Rate limited' } }), {
      status: 429,
      headers: { 'content-type': 'application/json', 'x-request-id': 'req-rate-limit' },
    }))
    const events = await collectModelEvents(createModelWithFetch(fetch).stream(modelRequest()))

    expect(fetch).toHaveBeenCalledOnce()
    expect(events).toEqual([
      { type: 'metadata', replaySafe: true, metadata: { providerHttpRequestId: 'req-rate-limit' } },
      expect.objectContaining({ type: 'error', code: 'openai_compatible_http_429', retryable: true }),
    ])
  })

  it('classifies SDK connection failures and Chromium SSE stream drops as retryable before output', async () => {
    const connectFetch = vi.fn(async () => { throw new TypeError('connection failed') })
    expect(await collectModelEvents(createModelWithFetch(connectFetch).stream(modelRequest()))).toEqual([
      expect.objectContaining({ type: 'error', code: 'openai_compatible_request_failed', retryable: true }),
    ])
    expect(connectFetch).toHaveBeenCalledOnce()

    const dropFetch = vi.fn(async () => new Response(new ReadableStream({
      pull() { throw new Error('net::ERR_CONNECTION_CLOSED') },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } }))
    expect(await collectModelEvents(createModelWithFetch(dropFetch).stream(modelRequest()))).toEqual([expect.objectContaining({
      type: 'error',
      code: 'openai_compatible_request_failed',
      message: 'net::ERR_CONNECTION_CLOSED',
      retryable: true,
    })])
    expect(dropFetch).toHaveBeenCalledOnce()
  })

  it.each(['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN'])('preserves nested local connectivity failure %s', async (code) => {
    const failure = new Error('failed', { cause: new Error('transport', { cause: { code } }) })
    const create = completionCreateMock(() => Promise.reject(failure))
    const events = await collectModelEvents(createModelWithClient(create).model.stream(modelRequest()))
    expect(events.at(-1)).toMatchObject({ type: 'error', retryable: true, failure: { kind: 'network_unreachable' } })
  })

  it('retries early EOF on partial content or unfinished tool arguments while rejecting malformed frames', async () => {
    const partialText = createModelWithClient(completionCreateMock(() => completionStream(chunk({ content: 'Interrupted.' })))).model
    const partialTextEvents = await collectModelEvents(partialText.stream(modelRequest()))
    expect(partialTextEvents.at(-1)).toMatchObject({ type: 'error', code: 'openai_compatible_stream_early_eof', retryable: true })
    expect(partialTextEvents.some((event) => event.type === 'tool_call' || event.type === 'done')).toBe(false)

    const draft = { tool_calls: [{ index: 0, id: 'draft', type: 'function', function: { name: 'read', arguments: '{"path":' } }] }
    const partialArgs = createModelWithClient(completionCreateMock(() => completionStream(chunk(draft)))).model
    expect((await collectModelEvents(partialArgs.stream(modelRequest()))).at(-1))
      .toMatchObject({ type: 'error', code: 'openai_compatible_stream_early_eof', retryable: true })

    const invalid = createModelWithClient(completionCreateMock(() => completionStream(chunk({ content: 123 })))).model
    expect((await collectModelEvents(invalid.stream(modelRequest()))).at(-1)).toMatchObject({ type: 'error', retryable: false })
  })

  it('recovers through Core when a stream ends after an empty role and usage', async () => {
    let calls = 0
    const create = completionCreateMock(() => ++calls === 1
      ? completionStream(chunk({ role: 'assistant', content: '' }, null, { usage: { prompt_tokens: 3 } }))
      : completionStream(chunk({ content: 'Recovered' }, 'stop')))
    const core = createHarnessCore({
      model: createModelWithClient(create).model,
      config: { retry: { maxAttempts: 2 } },
      runtimeServices: { sleep: async () => {} },
    })
    const events = await collectCoreEvents(core.runTurn({ sessionId: 'usage-eof', message: [text('Go')] }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(calls).toBe(2)
    expect(events.filter((event) => event.type === 'usage')).toHaveLength(0)
  })

  it('allows a slow event consumer to persist a chunk without aborting the provider', async () => {
    vi.useFakeTimers()
    let providerSignal: AbortSignal | undefined
    const create = completionCreateMock((_request, options) => {
      providerSignal = options?.signal as AbortSignal | undefined
      return completionStream(chunk({ content: 'first chunk' }), chunk({ content: 'last chunk' }, 'stop'))
    })
    const fixture = createModelWithClient(create, createTestProviderConfig({ ...CONFIG, streamIdleTimeoutMs: 10 }))
    const events = fixture.model.stream(modelRequest())[Symbol.asyncIterator]()
    expect((await events.next()).value).toEqual({ type: 'text_delta', delta: 'first chunk' })
    await vi.advanceTimersByTimeAsync(100)
    expect(providerSignal?.aborted).toBe(false)
    const remaining: HarnessModelEvent[] = []
    while (true) {
      const next = await events.next()
      if (next.done) break
      remaining.push(next.value)
    }
    expect(remaining).toContainEqual({ type: 'text_delta', delta: 'last chunk' })
    expect(remaining.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
    expect(remaining.some((event) => event.type === 'error')).toBe(false)
    expect(fixture.unregister).toHaveBeenCalledOnce()
  })

  it('aborts the provider and returns the stable idle error after the first stream chunk', async () => {
    vi.useFakeTimers()
    let providerSignal: AbortSignal | undefined
    let markWaitingForNextChunk!: () => void
    const waitingForNextChunk = new Promise<void>((resolve) => {
      markWaitingForNextChunk = resolve
    })
    const create = completionCreateMock((_request, options) => {
      providerSignal = options?.signal as AbortSignal | undefined
      return Promise.resolve({
        async *[Symbol.asyncIterator]() {
          yield chunk({ content: 'first chunk' })
          markWaitingForNextChunk()
          await new Promise<never>(() => undefined)
        },
      })
    })
    const fixture = createModelWithClient(create, createTestProviderConfig({ ...CONFIG, streamIdleTimeoutMs: 10 }))
    const eventsPromise = collectModelEvents(fixture.model.stream(modelRequest()))

    await waitingForNextChunk
    expect(providerSignal?.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(11)

    await expect(eventsPromise).resolves.toEqual([
      { type: 'text_delta', delta: 'first chunk' },
      {
        type: 'error',
        code: 'openai_compatible_stream_idle_timeout',
        message: 'OpenAI-compatible provider stream exceeded its idle timeout.',
        retryable: true,
      },
    ])
    expect(providerSignal?.aborted).toBe(true)
    expect(fixture.unregister).toHaveBeenCalledOnce()
  })

  it('throws HarnessAbortError and unregisters when the caller aborts during streaming', async () => {
    const caller = new AbortController()
    let providerSignal: AbortSignal | undefined
    let markWaitingForNextChunk!: () => void
    const waitingForNextChunk = new Promise<void>((resolve) => {
      markWaitingForNextChunk = resolve
    })
    const create = completionCreateMock((_request, options) => {
      providerSignal = options?.signal as AbortSignal | undefined
      return Promise.resolve({
        async *[Symbol.asyncIterator]() {
          yield chunk({ content: 'first chunk' })
          markWaitingForNextChunk()
          await new Promise<void>((_resolve, reject) => {
            const rejectAbort = () => {
              const error = new Error('provider request aborted')
              error.name = 'AbortError'
              reject(error)
            }
            if (providerSignal?.aborted) rejectAbort()
            else providerSignal?.addEventListener('abort', rejectAbort, { once: true })
          })
        },
      })
    })
    const fixture = createModelWithClient(create)
    const eventsPromise = collectModelEvents(fixture.model.stream(modelRequest({ signal: caller.signal })))

    await waitingForNextChunk
    expect(providerSignal?.aborted).toBe(false)
    caller.abort('caller cancelled')

    await expect(eventsPromise).rejects.toBeInstanceOf(HarnessAbortError)
    expect(providerSignal?.aborted).toBe(true)
    expect(fixture.unregister).toHaveBeenCalledOnce()
  })
})
