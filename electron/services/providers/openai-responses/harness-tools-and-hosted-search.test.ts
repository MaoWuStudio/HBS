// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { createHarnessCore, type HarnessModelRequest } from '@hongbaoshu/harness-core'
import { describe, expect, it, vi } from 'vitest'

import { createCredentialRoutedHarnessLease } from '../../ai/provider-manager-credential-routing'
import type { ProviderConfig } from '../../ai/types'
import { bindProviderImageRequestPreparation } from '../assets/provider-image-request-budget'
import { createProviderContinuation } from '../protocol/provider-continuation'
import { readProviderRequestFailure } from '../protocol/provider-request-failure'
import { observeProviderRequestManifests } from '../protocol/provider-request-manifest-observer'
import {
  createResponsesHarnessModelRequest,
  type ResponsesHarnessModelTransport,
} from './harness-model'
import {
  CONFIG,
  FINAL_OUTPUT,
  PIXEL,
  assistantMessageOutput,
  collectModelEvents,
  completedEvent,
  completedResponse,
  createModelWithTransport,
  createTestProviderConfig,
  createTestToolCall,
  createTestToolResultMessage,
  failedEvent,
  functionCallOutput,
  image,
  immediateStream,
  modelRequest,
  outputTextDoneEvent,
  text,
  userTextMessage,
  wireEvent,
} from './test-support/responses-harness-fixture'

describe('hosted web search', () => {
  const hosted = Object.freeze([Object.freeze({ capability: 'web.search', profileId: 'xai-responses:web_search' })])
  const tools = [{ name: 'read_record', inputSchema: { type: 'object' as const, properties: {} } }]

  it.each(['', '-0309', '-latest', '-beta-latest', '-beta-0309', '-experimental-beta-0304', '-experimental-beta-latest'])(
    'limits official Grok Multi Agent%s to hosted tools and requests encrypted state',
    async (suffix) => {
      const modelId = `grok-4.20-multi-agent${suffix}`
      const config = createTestProviderConfig({ provider: 'xai', model: modelId })
      const transport = { stream: vi.fn(async () => immediateStream([])) }
      const { model } = createModelWithTransport(transport, () => config)
      expect(model.capabilities?.toolCalls).toBe(false)
      const events = await collectModelEvents(model.stream(modelRequest({ modelId, tools })))
      expect(events.at(-1)).toMatchObject({ type: 'error', message: expect.stringContaining('local function tools'), retryable: false })
      expect(transport.stream).not.toHaveBeenCalled()
      const plain = createResponsesHarnessModelRequest(config, modelRequest({ modelId }))
      expect(plain).not.toHaveProperty('tools')
      expect(plain).toMatchObject({ model: modelId, store: false, include: ['reasoning.encrypted_content'] })
      const search = createResponsesHarnessModelRequest(config, modelRequest({ modelId, hostedTools: hosted }))
      expect(search.tools).toEqual([{ type: 'web_search' }])
      expect(search.include).toContain('reasoning.encrypted_content')
    },
  )

  it('scopes the Multi Agent restriction to exact public Grok models and routes', () => {
    const model = 'grok-4.20-multi-agent'
    for (const extra of [
      { model: `${model}-custom` }, { model: 'grok-4.7' }, { model: `gateway/${model}` },
      { baseUrl: 'https://relay.example/v1' }, { protocolAdapterId: 'custom' },
      { oauthCredentials: { provider: 'xai' as const, access: 'test', refresh: 'test', expires: 1, credentialId: 'test' } },
    ]) {
      const config = createTestProviderConfig({ provider: 'xai', model, ...extra })
      expect(createResponsesHarnessModelRequest(config, modelRequest({ modelId: config.model, tools })).tools)
        .toEqual([expect.objectContaining({ type: 'function' })])
    }
  })

  it('replays opaque Grok Multi Agent state without requiring server storage', async () => {
    const modelId = 'grok-4.20-multi-agent'
    const config = createTestProviderConfig({ provider: 'xai', model: modelId })
    const item = { type: 'reasoning', id: 'step-1', summary: [], encrypted_content: 'opaque' }
    const output = [item, assistantMessageOutput('answer')]
    const { model } = createModelWithTransport(
      { stream: async () => immediateStream([completedEvent(output, { model: modelId, output_text: 'answer' })]) },
      () => config,
    )
    const events = await collectModelEvents(model.stream(modelRequest({ modelId })))
    const continuation = events.find((event) => event.type === 'provider_continuation')
    if (!continuation) throw new Error('Expected encrypted model history')
    const wire = createResponsesHarnessModelRequest(config, modelRequest({
      modelId,
      messages: [...modelRequest().messages, { role: 'assistant', content: [text('answer')], providerContinuation: continuation.continuation }, userTextMessage('continue')],
    }))
    expect(wire.input).toContainEqual(item)
    expect(wire.store).toBe(false)
  })

  it('requests search sources alongside encrypted reasoning only on the official xAI API', () => {
    const wire = createResponsesHarnessModelRequest(CONFIG, modelRequest({ tools, hostedTools: hosted }))
    expect(wire.tools).toEqual([expect.objectContaining({ type: 'function', name: 'read_record' }), { type: 'web_search' }])
    expect(wire.tool_choice).toBe('auto')
    expect(wire.include).toEqual(['reasoning.encrypted_content', 'web_search_call.action.sources'])
    const relay = createResponsesHarnessModelRequest(
      createTestProviderConfig({ ...CONFIG, baseUrl: 'https://relay.example/v1' }),
      modelRequest({ hostedTools: hosted }),
    )
    expect(relay.include).not.toContain('web_search_call.action.sources')
    const hostedOnly = createResponsesHarnessModelRequest(CONFIG, modelRequest({ hostedTools: hosted }))
    expect(hostedOnly.tools).toEqual([{ type: 'web_search' }])
    expect(hostedOnly.tool_choice).toBe('auto')
  })

  it('leaves the request byte-identical when no hosted tool was selected', () => {
    const withoutField = createResponsesHarnessModelRequest(CONFIG, modelRequest({ tools }))
    const withEmpty = createResponsesHarnessModelRequest(CONFIG, modelRequest({ tools, hostedTools: [] }))
    expect(JSON.stringify(withEmpty)).toBe(JSON.stringify(withoutField))
    expect(createResponsesHarnessModelRequest(CONFIG, modelRequest({ hostedTools: [] }))).not.toHaveProperty('tools')
  })

  it('emits the DeepSeek Responses search tool on the selected V4 Pro route', () => {
    const wire = createResponsesHarnessModelRequest(
      createTestProviderConfig({ provider: 'deepseek', model: 'deepseek-v4-pro' }),
      modelRequest({ modelId: 'deepseek-v4-pro', hostedTools: [{ capability: 'web.search', profileId: 'deepseek-responses:web_search' }] }),
    )
    expect(wire.tools).toEqual([{ type: 'web_search' }])
    expect(wire.include).toBeUndefined()
  })

  it.each(['gpt-5.5', 'gpt-5.6'])('asks OpenAI %s for search sources only when selected', modelId => {
    const config = createTestProviderConfig({ provider: 'openai', model: modelId })
    expect(createResponsesHarnessModelRequest(config, modelRequest({ modelId }))).not.toHaveProperty('tools')
    const wire = createResponsesHarnessModelRequest(config, modelRequest({
      modelId, hostedTools: [{ capability: 'web.search', profileId: 'openai-responses:web_search' }],
    }))
    expect(wire.model).toBe(modelId)
    expect(wire.tools).toEqual([{ type: 'web_search' }])
    expect(wire.include).toEqual(['reasoning.encrypted_content', 'web_search_call.action.sources'])
  })

  it.each([
    ['a profile from another route', [{ capability: 'web.search', profileId: 'openai-responses:web_search' }], /does not belong to this Provider route/u],
    ['a capability this adapter does not host', [{ capability: 'x.search', profileId: 'xai-responses:web_search' }], /only hosts web search/u],
    ['options before the profile has a schema', [{ capability: 'web.search', profileId: 'xai-responses:web_search', options: { search_context_size: 'low' } }], /accepts no options yet/u],
    ['a duplicate profile', [hosted[0]!, hosted[0]!], /duplicate hosted tool/u],
  ])('rejects %s instead of guessing a wire shape', (_name, hostedTools, message) => {
    expect(() => createResponsesHarnessModelRequest(CONFIG, modelRequest({ hostedTools }))).toThrow(message)
  })

  it('refuses a Host function that still carries the hosted wire name and a final-output pairing', () => {
    expect(() => createResponsesHarnessModelRequest(CONFIG, modelRequest({
      tools: [{ name: 'web_search', inputSchema: { type: 'object' as const, properties: {} } }],
      hostedTools: hosted,
    }))).toThrow(/collides with the hosted tool/u)
    expect(() => createResponsesHarnessModelRequest(CONFIG, modelRequest({ hostedTools: hosted, finalOutput: FINAL_OUTPUT })))
      .toThrow(/cannot be combined with callable tools/u)
  })

  it('fails the sampling closed with the request-invalid code when the plan and route disagree', async () => {
    const transport = { stream: vi.fn<ResponsesHarnessModelTransport['stream']>(async () => immediateStream([completedEvent([])])) }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(modelRequest({
      hostedTools: [{ capability: 'web.search', profileId: 'openai-responses:web_search' }],
    })))
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'xai_harness_request_invalid' })])
    expect(transport.stream).not.toHaveBeenCalled()
  })
})

describe('Responses hosted execution evidence', () => {
  it.each([
    { selected: true, status: 400, message: 'This model does not support web_search', expected: 'provider_hosted_search_unsupported' },
    { selected: false, status: 400, message: 'This model does not support web_search', expected: 'xai_http_400' },
    { selected: true, status: 401, message: 'This model does not support web_search', expected: 'xai_http_401' },
    { selected: true, status: 400, message: 'web_search is supported but temperature is unsupported', expected: 'xai_http_400' },
  ])('classifies an explicit unsupported hosted request only: $selected/$status/$message', async ({ selected, status, message, expected }) => {
    const transport: ResponsesHarnessModelTransport = { stream: vi.fn(async () => { throw Object.assign(new Error(message), { status }) }) }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(modelRequest({
      ...(selected ? { hostedTools: [{ capability: 'web.search', profileId: 'xai-responses:web_search' }] } : {}),
    })))
    expect(events.at(-1)).toMatchObject({ type: 'error', code: expected })
    if (expected === 'provider_hosted_search_unsupported') expect(events.at(-1)).toMatchObject({ message })
    expect(transport.stream).toHaveBeenCalledTimes(1)
  })

  it.each(['xai', 'openai'])('marks completed with unfinished %s searches incomplete and preserves raw replay evidence', async (provider) => {
    const output = [
      ...['web-1', 'web-2', 'web-3'].map((id) => ({ type: 'web_search_call', id, status: 'in_progress', action: { type: 'search', query: 'same query' } })),
      { type: 'message', content: [{ type: 'output_text', text: '我来查一下。', annotations: [] }] },
    ]
    const transport = {
      stream: vi.fn<ResponsesHarnessModelTransport['stream']>(async () => immediateStream([completedEvent(output, {
        usage: {
          input_tokens: 10, output_tokens: 5, total_tokens: 15, cost_in_usd_ticks: 300,
          server_side_tool_usage_details: { web_search_calls: 7, x_search_calls: 0 },
        },
      })])),
    }
    const request = modelRequest({ hostedTools: [{ capability: 'web.search', profileId: `${provider}-responses:web_search` }] })
    const manifestObserver = vi.fn()
    const detach = observeProviderRequestManifests(request.cacheHint, manifestObserver)
    const events = await collectModelEvents(
      createModelWithTransport(transport, () => createTestProviderConfig({ ...CONFIG, provider })).model.stream(request),
    )
    detach()
    expect(transport.stream).toHaveBeenCalledTimes(1)
    expect(transport.stream.mock.calls[0][1]).toMatchObject({ maxRetries: 0 })
    expect(events.at(-1)).toMatchObject({
      type: 'done', nextAction: 'incomplete',
      outcome: { status: 'incomplete', reason: 'provider_hosted_activity_incomplete', retryable: true },
    })
    expect(events.filter((event) => event.type === 'provider_activity' && event.activity.status === 'incomplete')).toHaveLength(3)
    expect(events.some((event) => event.type === 'tool_call')).toBe(false)
    expect(events.find((event) => event.type === 'provider_continuation')).toMatchObject({ continuation: { data: { outputItems: output } } })
    const metadata = events.find((event) => event.type === 'metadata')
    expect(metadata).toMatchObject({
      metadata: { providerTerminalStatus: 'completed', providerHostedActivityCounts: { observed: 3, completed: 0, failed: 0, unfinished: 3 } },
    })
    if (provider === 'xai') {
      expect(metadata).toMatchObject({
        metadata: {
          providerReportedUsage: {
            scope: 'request', snapshot: 'final',
            cost: { value: 300, unit: 'usd_ticks', includes: ['tokens', 'server_tools'] },
            toolUnits: { web_search_calls: 7, x_search_calls: 0 },
          },
        },
      })
    } else {
      expect(metadata?.type === 'metadata' && metadata.metadata.providerReportedUsage).toBeUndefined()
    }
    expect(events.filter((event) => event.type === 'usage')).toEqual([{
      type: 'usage', final: true, usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, inputTokensScope: 'billing' },
    }])
    expect(manifestObserver.mock.calls[0]?.[0]).toMatchObject({
      protocol: 'openai-responses', declaredHostedToolCount: 1, hostedItemCount: 0, toolCallCount: 0,
    })
  })

  it('does not retry structured output reconciliation after Grok reports a server tool charge', async () => {
    const events = await collectModelEvents(createModelWithTransport({
      stream: async () => immediateStream([completedEvent(
        [{ type: 'message', content: [{ type: 'output_text', text: '{"direction":"east"}', annotations: [] }] }],
        { output_text: '{"direction":"west"}', usage: { server_side_tool_usage_details: { web_search_calls: 1 } } },
      )]),
    }).model.stream(modelRequest({ finalOutput: FINAL_OUTPUT })))
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'xai_harness_final_output_reconciliation_failed', retryable: false })
  })

  it('marks undeclared native activity as observation and preserves successful zero-result and tool-error answers', async () => {
    const output = [
      { type: 'web_search_call', id: 'empty', status: 'completed', action: { type: 'search', query: 'rare term', sources: [] } },
      { type: 'web_search_call', id: 'failed', status: 'failed', error: { code: 'unavailable', message: 'Unavailable' } },
      { type: 'message', content: [{ type: 'output_text', text: '没有找到结果，另一次搜索暂不可用。', annotations: [] }] },
    ]
    const events = await collectModelEvents(createModelWithTransport({ stream: async () => immediateStream([completedEvent(output)]) }).model.stream(modelRequest()))
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
    const activities = events.filter((event) => event.type === 'provider_activity')
    expect(activities.every((event) => event.activity.declared === false)).toBe(true)
    expect(activities[0].activity.details).toMatchObject({ evidence: 'observed_without_request_declaration' })
    expect(events.some((event) => event.type === 'tool_call')).toBe(false)
  })

  it('emits only real function calls in a mixed hosted and Host transaction', async () => {
    const events = await collectModelEvents(createModelWithTransport({
      stream: async () => immediateStream([completedEvent([
        { type: 'web_search_call', id: 'web', status: 'completed', action: { type: 'find_in_page', url: 'https://example.com', pattern: 'answer' } },
        functionCallOutput('function-1', 'call-1', 'read', '{"path":"README.md"}'),
      ])]),
    }).model.stream(modelRequest()))
    expect(events.filter((event) => event.type === 'tool_call')).toEqual([
      expect.objectContaining({ call: expect.objectContaining({ id: 'call-1', name: 'read' }) }),
    ])
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' })
    expect(events.find((event) => event.type === 'provider_activity')).toMatchObject({ activity: { action: 'find_in_page' } })
  })

  it.each([
    ['meta_muse', 'muse-spark-1.3'], ['qwen', 'qwen4-max'], ['deepseek', 'deepseek-flash'],
    ['moonshotai', 'kimi-k3'], ['xai', 'grok-4.7'], ['openai', 'gpt-6.2-sol'],
  ])('protects %s searches seen only in a Responses snapshot from replay', async (provider, modelId) => {
    const search = { type: 'web_search_call', id: 's', status: 'completed' }
    for (const [output, id, protectedRequest] of [
      [[search], 'resp-1', true],
      [[search], 'other', false],
      [[functionCallOutput('item', 'call', 'lookup', '{}')], 'resp-1', false],
    ] as const) {
      const frames = [
        wireEvent({ type: 'response.created', response: completedResponse([], { status: 'in_progress' }) }),
        wireEvent({ type: 'response.in_progress', response: completedResponse(output, { id, status: 'in_progress' }) }),
        failedEvent({ code: 'rate_limit_exceeded', message: 'Wait', retry_after_ms: 12_000 }),
      ]
      const { model } = createModelWithTransport(
        { stream: async () => immediateStream(frames) },
        () => createTestProviderConfig({ provider, model: modelId }),
      )
      const failure = (await collectModelEvents(model.stream(modelRequest({ modelId })))).at(-1)!
      expect(failure).toMatchObject({ type: 'error', retryable: !protectedRequest, retryAfterMs: 12_000 })
      expect(readProviderRequestFailure(failure)?.activityObserved).toBe(protectedRequest || undefined)
    }
  })

  it.each([1, 0])('honors Qwen Responses search receipts outside usage (%i)', async (num_requests) => {
    const failed = failedEvent({ code: 'rate_limit_exceeded', message: 'Please wait' }, { tool_usage: { web_search: { num_requests } } })
    const modelId = 'qwen4-max'
    const { model } = createModelWithTransport(
      { stream: async () => immediateStream([failed]) },
      () => createTestProviderConfig({ provider: 'qwen', model: modelId }),
    )
    const failure = (await collectModelEvents(model.stream(modelRequest({ modelId })))).at(-1)!
    expect(failure).toMatchObject({ type: 'error', retryable: num_requests === 0 })
    expect(readProviderRequestFailure(failure)?.activityObserved).toBe(num_requests ? true : undefined)
  })

  it.each([
    ['in_progress', 1, 'resp-1', true],
    ['failed', 2, 'resp-1', true],
    ['early_eof', 1, 'resp-1', true],
    ['in_progress', 1, 'other', false],
    ['failed', 0, 'resp-1', false],
    ['failed', -1, 'resp-1', false],
    ['failed', 1.5, 'resp-1', false],
    ['failed', '1', 'resp-1', false],
  ] as const)('honors Ark search usage before retry or failover (%s, %j, %s)', async (stage, web_search, id, observed) => {
    const modelId = 'doubao-seed-2-1-pro-260915'
    const config = createTestProviderConfig({ provider: 'volcengine', model: modelId })
    const usage = { tool_usage: { web_search } }
    const frames = [wireEvent({ type: 'response.created', response: completedResponse([], { status: 'in_progress' }) })]
    if (stage !== 'failed') frames.push(wireEvent({
      type: 'response.in_progress', response: completedResponse([], { id, status: 'in_progress', usage }),
    }))
    if (stage !== 'early_eof') frames.push(failedEvent(
      { code: 'rate_limit_exceeded', message: 'Please wait', retry_after_ms: 12_000 },
      stage === 'failed' ? { usage } : {},
    ))
    const stream = vi.fn(async () => immediateStream(frames))
    const acquire = (selected: ProviderConfig) => ({
      model: createModelWithTransport({ stream }, () => selected).model, release: vi.fn(),
    })
    const lease = createCredentialRoutedHarnessLease({
      provider: config.provider, initialLease: acquire(config), acquire, acceptsRequest: () => true,
      routing: { select(excluded) {
        const credentialId = ['a', 'b'].find(key => !excluded.includes(key))
        return credentialId ? { credentialId, reason: 'sticky', config: { ...config, apiKey: credentialId } } : null
      } },
    })
    try {
      const request = modelRequest({ modelId, hostedTools: [{ capability: 'web.search', profileId: 'volcengine-responses:web_search' }] })
      const failure = (await collectModelEvents(lease.model!.stream(request))).at(-1)!
      expect(stream).toHaveBeenCalledTimes(observed ? 1 : 2)
      if (stage === 'early_eof') {
        expect(failure).toMatchObject({ type: 'error', code: 'openai_stream_early_eof', retryable: false })
      } else {
        expect(failure).toMatchObject({ type: 'error', message: 'Please wait', retryable: !observed, retryAfterMs: 12_000 })
        const evidence = readProviderRequestFailure(failure)
        expect(evidence).toMatchObject({ status: 429, kind: 'rate_limit', retryAfterMs: 12_000 })
        expect(evidence?.activityObserved).toBe(observed || undefined)
      }
    } finally {
      lease.release()
    }
  })

  it.each(['in_progress', 'failed'])('does not repeat DeepSeek searches evidenced only by response.%s usage', async (stage) => {
    const usage = { server_tool_use: { tool_image_search: 1 } }
    const frames = stage === 'in_progress'
      ? [wireEvent({ type: 'response.in_progress', response: completedResponse([], { status: 'in_progress', usage }) })]
      : []
    frames.push(failedEvent(
      { code: 'rate_limit_exceeded', message: 'Please wait', retry_after_ms: 12_000 },
      stage === 'failed' ? { usage } : {},
    ))
    const modelId = 'deepseek-flash'
    const { model } = createModelWithTransport(
      { stream: async () => immediateStream(frames) },
      () => createTestProviderConfig({ provider: 'deepseek', model: modelId }),
    )
    const failure = (await collectModelEvents(model.stream(modelRequest({ modelId })))).at(-1)!
    expect(failure).toMatchObject({ type: 'error', retryable: false, retryAfterMs: 12_000 })
    expect(readProviderRequestFailure(failure)).toMatchObject({ status: 429, activityObserved: true })
  })
})

describe('Responses tool definitions, WebSocket context, image-budget binding, and tool-call validation', () => {
  it('projects and dispatches provider-neutral tool definitions while keeping final output tool-free', async () => {
    const tools = [{
      name: 'read_record',
      description: 'Read one record.',
      inputSchema: { type: 'object' as const, properties: { id: { type: 'string' as const } }, required: ['id'], additionalProperties: false as const },
    }]
    const wire = createResponsesHarnessModelRequest(CONFIG, modelRequest({ tools }))
    expect(wire.tools).toEqual([{ type: 'function', name: 'read_record', description: 'Read one record.', parameters: tools[0]!.inputSchema, strict: false }])
    expect(wire.tool_choice).toBe('auto')
    expect(wire.parallel_tool_calls).toBe(true)
    expect(() => createResponsesHarnessModelRequest(CONFIG, modelRequest({ tools, finalOutput: FINAL_OUTPUT })))
      .toThrow(/cannot be combined with callable tools/u)

    const transport: ResponsesHarnessModelTransport = {
      stream: vi.fn<ResponsesHarnessModelTransport['stream']>(async () => immediateStream([completedEvent([], { id: 'resp-tools-admitted' })])),
    }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(modelRequest({ tools })))
    expect(events).toEqual([
      expect.objectContaining({ type: 'provider_continuation' }),
      { type: 'metadata', metadata: expect.objectContaining({ providerRequestId: 'resp-tools-admitted' }) },
      { type: 'done', finishReason: 'stop' },
    ])
    expect(transport.stream).toHaveBeenCalledOnce()
    expect(vi.mocked(transport.stream).mock.calls[0]?.[0]).toMatchObject({
      tool_choice: 'auto', parallel_tool_calls: true, tools: [expect.objectContaining({ type: 'function', name: 'read_record' })],
    })
  })

  it('emits normalized tool calls for the generic Core tool loop', async () => {
    const events = await collectModelEvents(createModelWithTransport({
      stream: async () => immediateStream([completedEvent([functionCallOutput('item-1', 'call-1', 'read', '{"path":"README.md"}')])]),
    }).model.stream(modelRequest()))

    expect(events).toEqual([
      { type: 'tool_call_delta', callId: 'call-1', name: 'read', argumentsDelta: '' },
      { type: 'tool_call', call: { id: 'call-1', name: 'read', arguments: { path: 'README.md' }, argumentsJson: '{"path":"README.md"}' } },
      expect.objectContaining({ type: 'provider_continuation' }),
      { type: 'metadata', metadata: expect.objectContaining({ finishReason: 'tool_calls' }) },
      { type: 'done', finishReason: 'tool_calls' },
    ])
  })

  it('keeps turn-scoped context in WebSocket history and supplies session-prefix context separately', async () => {
    const transport = { stream: vi.fn<ResponsesHarnessModelTransport['stream']>(async () => immediateStream([completedEvent([])])) }
    const config: ProviderConfig = createTestProviderConfig({ provider: 'openai', model: 'gpt-6-astra' })
    const turnContext = { id: 'workspace', content: [text('Current workspace.')] }
    const request = modelRequest({
      modelId: 'gpt-6-astra',
      messages: [userTextMessage('Inspect the workspace.'), { role: 'assistant', content: [text('Observed.')] }],
      context: [{ id: 'reference', metadata: { placement: 'session_prefix' }, content: [text('Stable reference.')] }, turnContext],
    })
    const observer = vi.fn()
    const detach = observeProviderRequestManifests(request.cacheHint, observer)
    try {
      await collectModelEvents(createModelWithTransport(transport, () => config).model.stream(request))
    } finally { detach() }

    expect(transport.stream).toHaveBeenCalledOnce()
    const [wire, options] = transport.stream.mock.calls[0]!
    expect(Array.isArray(wire.input)).toBe(true)
    if (!Array.isArray(wire.input)) throw new Error('Expected an input array.')
    expect(options.historyInput).toEqual(createResponsesHarnessModelRequest(config, { ...request, context: [turnContext] }).input)
    expect(wire.input.slice(1)).toEqual(options.historyInput)
    expect(wire.input[0]).toMatchObject({ role: 'user', content: [{ type: 'input_text', text: expect.stringContaining('Stable reference.') }] })
    expect(wire.input[2]).toEqual({
      role: 'user',
      content: [{ type: 'input_text', text: '[Harness external context "workspace"]\nCurrent workspace.\n[End Harness external context]\n' }],
    })
    expect(wire.input.at(-1)).toEqual(options.historyInput.at(-1))
    const finalInput = wire.input
    expect(options.historyInput.every((item, index) => item === finalInput[index + 1])).toBe(true)
    const { input: _input, instructions: _instructions, tools: _tools, prompt_cache_key, ...wireOptions } = wire
    const wireHash = (value: unknown) => `sha256:${createHash('sha256').update(JSON.stringify(value) ?? 'undefined').digest('hex')}`
    expect(observer.mock.calls[0]![0]).toMatchObject({ promptCacheKeyHash: wireHash(prompt_cache_key), wireOptionsHash: wireHash(wireOptions) })
  })

  it('keeps the selected image-budget candidate, its fork reasoning baseline, and its final developer item together', async () => {
    const modelId = 'gpt-6.2-sol'
    const config: ProviderConfig = createTestProviderConfig({ provider: 'openai', model: modelId, openaiPromptCacheTtl: '12h' })
    const transport = { stream: vi.fn<ResponsesHarnessModelTransport['stream']>(async () => immediateStream([completedEvent([])])) }
    const request = modelRequest({
      modelId, systemPrompt: 'Stable policy. Current state.', systemPromptCachePrefixLength: 14,
      reasoning: { enabled: true, effort: 'medium', summary: 'auto' },
    })
    const variant = (label: string, effort: 'low' | 'high', detail: 'low' | 'high'): HarnessModelRequest => ({
      ...request,
      messages: [
        userTextMessage('Inherited question'),
        { role: 'assistant', content: [text('Inherited answer')] },
        { role: 'user', content: [text(label), { ...image, detail }] },
      ],
      context: [
        { id: 'workspace', metadata: { placement: 'session_prefix' }, content: [text(`prefix ${label}`)] },
        {
          id: 'branch',
          metadata: { placement: 'fork_prefix', forkMessageIndex: 2, parentReasoningBaseline: { enabled: true, effort, summary: 'auto' } },
          content: [text(`fork ${label}`)],
        },
        { id: 'live', content: [text(`turn ${label}`)] },
      ],
    })
    const detach = bindProviderImageRequestPreparation(request, async (project) => {
      const accepted = project(variant('selected', 'low', 'high'))
      project(variant('discarded', 'high', 'low'))
      return { ...accepted }
    })
    try {
      const events = await collectModelEvents(createModelWithTransport(transport, () => config).model.stream(request))
      expect(events.find((item) => item.type === 'provider_continuation')).toMatchObject({
        continuation: { data: { reasoningReplay: { baselineEffort: 'low', effort: 'medium' } } },
      })
    } finally { detach() }
    const [[wire, options]] = transport.stream.mock.calls
    const finalInput = wire.input
    if (!Array.isArray(finalInput)) throw new Error('Expected a final wire input.')
    const history = options.historyInput
    expect(wire.prompt_cache_options?.ttl).toBe('12h')
    expect(history[0]).toBe(finalInput[0])
    expect(history[0]).toMatchObject({
      role: 'developer',
      content: [{ prompt_cache_breakpoint: { mode: 'explicit' } }, { text: ' Current state.' }],
    })
    expect(JSON.stringify(wire.input)).toMatch(/prefix selected.*fork selected/u)
    expect(JSON.stringify(history)).not.toMatch(/prefix selected|fork selected|discarded/u)
    expect(history).toContainEqual({ type: 'configuration_update', reasoning: { effort: 'medium' } })
    expect(history).toContainEqual({
      role: 'user',
      content: [{ type: 'input_text', text: 'selected' }, { type: 'input_image', image_url: `data:image/png;base64,${PIXEL}`, detail: 'original' }],
    })
    expect(JSON.stringify(history)).toContain('turn selected')
    expect(history.every((item) => finalInput.some((wireItem) => item === wireItem))).toBe(true)
  })

  it.each([
    createTestProviderConfig({ provider: 'xai', model: 'grok-4.5' }),
    createTestProviderConfig({ provider: 'openai', model: 'gpt-6.2-sol', baseUrl: 'https://proxy.example.test/v1', openaiProtocol: 'responses' }),
  ])('uses the final $provider tool-image projection when identifying ordinary history', async (config) => {
    const turnContext = { id: 'live', content: [text('Turn data')] }
    const viewCall = createTestToolCall('view', 'view_image', {})
    const request = modelRequest({
      modelId: config.model,
      messages: [
        userTextMessage('Look'),
        { role: 'assistant', content: [], toolCalls: [viewCall] },
        { role: 'tool', content: [text('Image result'), image], toolResult: { callId: 'view', toolName: 'view_image', status: 'completed', isError: false } },
        userTextMessage('Continue'),
      ],
      context: [
        { id: 'session', metadata: { placement: 'session_prefix' }, content: [text('Session data')] },
        { id: 'branch', metadata: { placement: 'fork_prefix', forkMessageIndex: 3 }, content: [text('Branch data')] },
        turnContext,
      ],
    })
    const transport = { stream: vi.fn<ResponsesHarnessModelTransport['stream']>(async () => immediateStream([completedEvent([])])) }
    await collectModelEvents(createModelWithTransport(transport, () => config).model.stream(request))
    const [wire, options] = transport.stream.mock.calls[0]!
    const finalInput = wire.input
    if (!Array.isArray(finalInput)) throw new Error('Expected a final wire input.')
    const history = options.historyInput
    expect(history).toEqual(createResponsesHarnessModelRequest(config, { ...request, context: [turnContext] }).input)
    expect(history.every((item) => finalInput.some((wireItem) => wireItem === item))).toBe(true)
    expect(JSON.stringify(history)).toContain(PIXEL)
    if (config.provider === 'xai') {
      expect(history).toContainEqual({ type: 'function_call_output', call_id: 'view', output: 'Image result' })
      expect(JSON.stringify(history)).toContain('Host tool-result images follow')
    }
  })

  it('preserves the complete input prefix across Core tool continuations with external context', async () => {
    const requests: Parameters<ResponsesHarnessModelTransport['stream']>[0][] = []
    const transport: ResponsesHarnessModelTransport = {
      async stream(request) {
        requests.push(request)
        const step = requests.length
        return step <= 2
          ? immediateStream([completedEvent([
              { id: `reasoning-${step}`, type: 'reasoning', summary: [], encrypted_content: `opaque-${step}` },
              functionCallOutput(`item-${step}`, `call-${step}`, 'read', '{}'),
            ], { id: `response-${step}` })])
          : immediateStream([outputTextDoneEvent('Done.'), completedEvent([], { id: `response-${step}` })])
      },
    }
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [text('Observed.')] }))
    const core = createHarnessCore({
      model: createModelWithTransport(transport).model,
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }],
    })
    const events = []
    for await (const event of core.runTurn({
      sessionId: 'external-context-prefix', modelId: CONFIG.model, message: [text('Inspect twice.')],
      systemPrompt: 'Use actual observations.', context: [{ id: 'workspace', content: [text('Current workspace.')] }],
      automaticTokenCompaction: false,
    })) events.push(event)

    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(execute).toHaveBeenCalledTimes(2)
    expect(requests).toHaveLength(3)
    for (let index = 1; index < requests.length; index += 1) {
      const previous = requests[index - 1]!, current = requests[index]!
      expect(Array.isArray(previous.input) && Array.isArray(current.input)).toBe(true)
      if (!Array.isArray(previous.input) || !Array.isArray(current.input)) throw new Error('Expected input arrays.')
      expect(current.input.slice(0, previous.input.length)).toEqual(previous.input)
      expect(current.prompt_cache_key).toBe(previous.prompt_cache_key)
      expect(current.instructions).toBe(previous.instructions)
      expect(current.tools).toEqual(previous.tools)
    }
    expect(requests[2]!.input).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'reasoning', id: 'reasoning-1', encrypted_content: 'opaque-1' }),
      expect.objectContaining({ type: 'reasoning', id: 'reasoning-2', encrypted_content: 'opaque-2' }),
      expect.objectContaining({ type: 'function_call_output', call_id: 'call-1' }),
      expect.objectContaining({ type: 'function_call_output', call_id: 'call-2' }),
    ]))

    const nextEvents = []
    for await (const event of core.runTurn({
      sessionId: 'external-context-prefix', message: [text('Use the updated workspace.')],
      context: [{ id: 'workspace', content: [text('Updated workspace.')] }], automaticTokenCompaction: false,
    })) nextEvents.push(event)
    expect(nextEvents.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(requests).toHaveLength(4)
    const updated = requests[3]!
    expect(JSON.stringify(updated.input)).not.toContain('Current workspace.')
    expect(updated.input).toEqual(expect.arrayContaining([{ role: 'user', content: [{ type: 'input_text', text: 'Use the updated workspace.' }] }]))
    expect(Array.isArray(updated.input) && updated.input.at(-1)).toEqual({
      role: 'user',
      content: [{ type: 'input_text', text: '[Harness external context "workspace"]\nUpdated workspace.\n[End Harness external context]\n' }],
    })
    expect(updated.instructions).toBe(requests[0]!.instructions)
    expect(updated.instructions).not.toContain('workspace')
  })

  it('fails closed on provider tool calls with missing identity', async () => {
    const events = await collectModelEvents(createModelWithTransport({
      stream: async () => immediateStream([completedEvent([functionCallOutput('item-bad', '', 'read', '{}')])]),
    }).model.stream(modelRequest()))
    expect(events).toEqual([{
      type: 'error',
      code: 'xai_harness_tool_call_invalid',
      message: 'xAI Responses returned a malformed tool-call transaction.',
      retryable: false,
    }])
  })

  it.each([
    ['conflicting', { arguments: '{"path":"OTHER.md"}' }, 'response_tool_call_reconciliation_failed'],
    ['unfinished', { status: 'incomplete' }, 'response_tool_call_incomplete'],
  ] as const)('never hands off a %s function item in a completed response', async (_label, changes, code) => {
    const item = functionCallOutput('fc-1', 'call-1', 'read', '{"path":"README.md"}')
    const events = await collectModelEvents(createModelWithTransport({
      stream: async () => immediateStream([
        wireEvent({ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } }),
        wireEvent({ type: 'response.function_call_arguments.done', output_index: 0, item_id: 'fc-1', arguments: item.arguments }),
        completedEvent([{ ...item, ...changes }]),
      ]),
    }).model.stream(modelRequest()))

    expect(events.some((event) => event.type === 'tool_call' || event.type === 'done')).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'error', code })
  })

  it('keeps an added-only function call unexecutable when the terminal omits output', async () => {
    const events = await collectModelEvents(createModelWithTransport({
      stream: async () => immediateStream([
        wireEvent({ type: 'response.output_item.added', output_index: 2, item: { type: 'function_call', call_id: 'call', id: 'fc', name: 'read_record', arguments: '{}' } }),
        wireEvent({ type: 'response.completed', response: { id: 'resp', status: 'completed' } }),
      ]),
    }).model.stream(modelRequest()))
    expect(events.some((event) => event.type === 'tool_call')).toBe(false)
    expect(events.at(-1)?.type).toBe('error')
  })

  it.each([
    ['metered', [], 'failed'],
    ['hosted', [{ type: 'web_search_call', id: 'search-1', status: 'completed', action: { type: 'search', query: 'README' } }], 'completed'],
  ] as const)('keeps %s evidence for a rejected call without poisoning the next request', async (_label, hosted, firstStatus) => {
    const call = functionCallOutput('fc-1', 'call-1', 'read', '{}')
    const requests: Parameters<ResponsesHarnessModelTransport['stream']>[0][] = []
    const transport: ResponsesHarnessModelTransport = {
      async stream(request) {
        requests.push(request)
        if (requests.length > 1) return immediateStream([completedEvent([], { output_text: 'Done.' })])
        const outputIndex = hosted.length + 1
        return immediateStream([
          wireEvent({ type: 'response.output_item.added', output_index: outputIndex, item: { ...call, arguments: '', status: 'in_progress' } }),
          wireEvent({ type: 'response.function_call_arguments.done', output_index: outputIndex, item_id: 'fc-1', arguments: '{}' }),
          completedEvent([...hosted, assistantMessageOutput('Checking.'), { ...call, arguments: '{"changed":true}' }], {
            usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25, cost_in_usd_ticks: 12 },
          }),
        ])
      },
    }
    const executed = vi.fn(() => ({ status: 'completed' as const, content: [] }))
    const core = createHarnessCore({
      model: createModelWithTransport(transport).model,
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute: executed }],
    })
    const first = []
    for await (const event of core.runTurn({ sessionId: 'terminal-evidence', message: [text('Look up README.')] })) first.push(event)
    const assistant = (await core.getSession('terminal-evidence'))?.messages.at(-1)
    expect(first.at(-1)?.type).toBe(`turn_${firstStatus}`)
    expect(assistant).not.toHaveProperty('providerContinuation')
    expect(assistant?.modelMetadata).toContainEqual(expect.objectContaining({
      providerReportedUsage: expect.objectContaining({ cost: expect.objectContaining({ value: 12 }) }),
    }))
    if (hosted.length) {
      expect(assistant?.providerActivities).toContainEqual(expect.objectContaining({ nativeId: 'search-1', status: 'completed' }))
    }
    const next = []
    for await (const event of core.runTurn({ sessionId: 'terminal-evidence', message: [text('Continue.')] })) next.push(event)
    expect(next.at(-1)?.type).toBe('turn_completed')
    expect(JSON.stringify(requests.at(-1)?.input)).not.toContain('call-1')
    expect(executed).not.toHaveBeenCalled()
  })
})

describe('Codex phase and freeform custom apply_patch replay', () => {
  it.each(['openai', 'openai-codex'] as const)('replays completed visible phases across %s route changes while isolating native state', (provider) => {
    const modelId = 'gpt-6.2-sol'
    const endpoint = provider === 'openai' ? 'https://api.openai.com/v1' : 'https://chatgpt.com/backend-api/codex'
    const scope = { provider, protocol: 'openai-responses', modelId, endpoint }
    const reasoning = { type: 'reasoning', id: 'rs', summary: [], encrypted_content: 'synthetic-ciphertext' }
    const outputItems = ['commentary', 'final_answer'].map((phase, index) =>
      assistantMessageOutput(index === 0 ? 'Checking.' : 'Done.', { id: `m-${phase}`, created_by: 'source-actor', phase }))
    const history = modelRequest({
      modelId,
      messages: [
        userTextMessage('Start'),
        { role: 'assistant', content: [], providerContinuation: createProviderContinuation(scope, { outputItems: [reasoning] }) },
        userTextMessage('Continue'),
        { role: 'assistant', content: [text('Checking.Done.')], providerContinuation: createProviderContinuation(scope, { outputItems }) },
        userTextMessage('Next'),
      ],
    })
    const original = createResponsesHarnessModelRequest(createTestProviderConfig({ provider, model: modelId, baseUrl: endpoint }), history).input
    expect(original).toContainEqual(reasoning)
    expect(JSON.stringify(original)).not.toContain('source-actor')
    for (const target of [
      createTestProviderConfig({ provider: provider === 'openai' ? 'openai-codex' : 'openai', model: modelId }),
      createTestProviderConfig({ provider, model: 'gpt-6.2-astra' }),
    ]) {
      const projected = createResponsesHarnessModelRequest(target, { ...history, modelId: target.model }).input
      expect(projected.filter((item) => 'role' in item && item.role === 'assistant')).toEqual([
        { type: 'message', role: 'assistant', phase: 'commentary', content: 'Checking.' },
        { type: 'message', role: 'assistant', phase: 'final_answer', content: 'Done.' },
      ])
      expect(JSON.stringify(projected)).not.toMatch(/synthetic-ciphertext|source-actor/u)
    }
  })

  it('projects visible phase from older subscription history without passing its native signatures to the API', () => {
    const modelId = 'gpt-6.2-sol'
    const scope = { provider: 'openai-codex', protocol: 'openai-codex-responses', modelId, endpoint: 'https://chatgpt.com/backend-api/codex' }
    const native = createProviderContinuation(scope, {
      content: [
        { type: 'thinking', thinking: 'summary', thinkingSignature: 'private-native-state' },
        { type: 'text', text: 'Done.', textSignature: '{"v":1,"id":"native-message","phase":"final_answer"}' },
      ],
    })
    const projected = createResponsesHarnessModelRequest(
      createTestProviderConfig({ provider: 'openai', model: modelId }),
      modelRequest({ modelId, messages: [userTextMessage('Start'), { role: 'assistant', content: [text('Done.')], providerContinuation: native }, userTextMessage('Continue')] }),
    ).input
    expect(projected).toContainEqual({ type: 'message', role: 'assistant', phase: 'final_answer', content: 'Done.' })
    expect(JSON.stringify(projected)).not.toMatch(/private-native-state|native-message|thinkingSignature/u)
  })

  it('uses freeform custom apply_patch only on official OpenAI and Codex GPT-5+ Responses routes and replays custom_tool_call_output', () => {
    const applyPatchDef = {
      name: 'apply_patch', description: 'Patch files',
      inputSchema: { type: 'object' as const, properties: { patch: { type: 'string' as const } }, required: ['patch'] },
    }
    const patchText = '*** Begin Patch\n*** Update File: demo.ts\n@@\n-a\n+b\n*** End Patch'
    const patchCall = createTestToolCall('call-patch-1', 'apply_patch', { patch: patchText })
    const resultText = '{"operations":[{"tool":"edit","status":"completed"}]}'
    const historyWithPatch = (modelId: string) => modelRequest({
      modelId,
      tools: [applyPatchDef],
      messages: [
        userTextMessage('Patch demo.ts'),
        { role: 'assistant', content: [], toolCalls: [patchCall] },
        createTestToolResultMessage(patchCall, resultText),
        userTextMessage('Verify'),
      ],
    })

    for (const route of [
      createTestProviderConfig({ provider: 'openai', model: 'gpt-6.2-sol', baseUrl: 'https://api.openai.com/v1' }),
      createTestProviderConfig({ provider: 'openai', model: 'gpt-5.4', baseUrl: 'https://eu.api.openai.com/v1' }),
      createTestProviderConfig({ provider: 'openai-codex', model: 'gpt-6.2-sol', baseUrl: 'https://chatgpt.com/backend-api' }),
    ]) {
      const wire = createResponsesHarnessModelRequest(route, historyWithPatch(route.model!))
      expect(wire.tools).toEqual([expect.objectContaining({ type: 'custom', name: 'apply_patch', format: expect.objectContaining({ type: 'grammar', syntax: 'lark' }) })])
      expect(wire.input).toContainEqual({ type: 'custom_tool_call', call_id: 'call-patch-1', name: 'apply_patch', input: patchText })
      expect(wire.input).toContainEqual({ type: 'custom_tool_call_output', call_id: 'call-patch-1', output: resultText })
    }

    for (const fallbackRoute of [
      createTestProviderConfig({ provider: 'openai', model: 'gpt-4.1', baseUrl: 'https://api.openai.com/v1' }),
      createTestProviderConfig({ provider: 'openai', model: 'gpt-5.3-chat-latest', baseUrl: 'https://api.openai.com/v1' }),
      createTestProviderConfig({ provider: 'openai', model: 'gpt-oss-120b', baseUrl: 'https://api.openai.com/v1' }),
      createTestProviderConfig({ provider: 'openai', model: 'gpt-6.2-sol', baseUrl: 'https://relay.example.com/v1' }),
      createTestProviderConfig({ provider: 'deepseek', model: 'deepseek-reasoner', baseUrl: 'https://api.deepseek.com' }),
      createTestProviderConfig({ provider: 'xai', model: 'grok-4.5', baseUrl: 'https://api.x.ai/v1' }),
    ]) {
      const wire = createResponsesHarnessModelRequest(fallbackRoute, historyWithPatch(fallbackRoute.model!))
      expect(wire.tools).toEqual([expect.objectContaining({ type: 'function', name: 'apply_patch' })])
      expect(wire.input).toContainEqual(expect.objectContaining({ type: 'function_call', call_id: 'call-patch-1', name: 'apply_patch', arguments: patchCall.argumentsJson }))
      expect(wire.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'call-patch-1' }))
    }
  })

  it('replays native custom_tool_call continuations without output-only fields and counts them in request manifests', () => {
    const modelId = 'gpt-6.2-sol'
    const endpoint = 'https://api.openai.com/v1'
    const patchText = '*** Begin Patch\n*** Add File: hi.txt\n+hi\n*** End Patch'
    const scope = { provider: 'openai', protocol: 'openai-responses', modelId, endpoint }
    const nativeCustomItem = {
      type: 'custom_tool_call', id: 'ct-native-1', call_id: 'call-native-patch',
      name: 'apply_patch', input: patchText, status: 'completed', created_by: 'provider-actor',
    }
    const call = createTestToolCall('call-native-patch', 'apply_patch', { patch: patchText })
    const resultText = '{"operations":[{"tool":"write","status":"completed"}]}'
    const wire = createResponsesHarnessModelRequest(
      createTestProviderConfig({ provider: 'openai', model: modelId, baseUrl: endpoint }),
      modelRequest({
        modelId,
        tools: [{ name: 'apply_patch', inputSchema: { type: 'object', properties: { patch: { type: 'string' } } } }],
        messages: [
          userTextMessage('Add hi.txt'),
          { role: 'assistant', content: [], toolCalls: [call], providerContinuation: createProviderContinuation(scope, { outputItems: [nativeCustomItem] }) },
          createTestToolResultMessage(call, resultText),
        ],
      }),
    )
    expect(wire.input).toContainEqual({ type: 'custom_tool_call', id: 'ct-native-1', call_id: 'call-native-patch', name: 'apply_patch', input: patchText })
    expect(wire.input).toContainEqual({ type: 'custom_tool_call_output', call_id: 'call-native-patch', output: resultText })
    expect(JSON.stringify(wire.input)).not.toContain('provider-actor')
  })
})
