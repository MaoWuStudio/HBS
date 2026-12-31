// SPDX-License-Identifier: MPL-2.0
import http from 'node:http'
import {
  createHarnessCore,
  HarnessAbortError,
  type HarnessEvent,
  type HarnessModelRequest,
} from '@hongbaoshu/harness-core'
import { FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE } from '@shared/providers/provider-context-window-error'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { clearMainContextCapabilitySnapshotForTest, replaceMainContextCapabilitySnapshot } from '../capabilities/main-context-capability-registry'
import { ModelFetcher } from '../catalog/model-fetcher'
import { observeProviderRequestManifests } from '../protocol/provider-request-manifest-observer'
import {
  collectModelEvents,
  textPart,
} from '../test-support'
import { createOpenAICodexHarnessModel } from './openai-codex-harness-model'
import {
  codexTestConfig as CONFIG,
  codexTestCredentials,
  codexTestRequest as modelRequest,
  completedCodexResponse,
  createCodexResponsesFixture,
} from './test-support/codex-responses-fixture'

describe('Codex subscription sampling over Responses WebSocket', () => {
  type Frame = Record<string, unknown>
  const created = { type: 'response.created', response: { id: 'resp-sampling', status: 'in_progress', output: [] } }
  const message = (text: string) => ({ type: 'message', id: 'msg', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] })
  const reasoningItem = (text: string, id = 'rs') => ({ type: 'reasoning', id, summary: [{ type: 'summary_text', text }] })
  const reasoningDelta = (delta: string, itemId = 'rs') => ({ type: 'response.reasoning_summary_text.delta', item_id: itemId, summary_index: 0, delta })
  const textDelta = (delta: string) => ({ type: 'response.output_text.delta', item_id: 'msg', delta })
  const tool = (args: string) => ({ type: 'function_call', id: 'fc', call_id: 'call', name: 'read_record', arguments: args, status: 'completed' })
  const completed = (output: Frame[], extra: Frame = {}) => ({
    type: 'response.completed', response: { id: 'resp-sampling', status: 'completed', output, ...extra },
  })
  const incomplete = (output: Frame[]) => ({
    type: 'response.incomplete', response: { id: 'resp-sampling', status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output },
  })
  const failed = (error: Frame, usage?: Frame) => ({
    type: 'response.failed', response: { id: 'resp-sampling', status: 'failed', output: [], error, usage },
  })

  const disposals: Array<() => void> = []

  function setup(events: Frame[], options: { closeAfterReply?: boolean; modelId?: string; responseId?: string } = {}) {
    const fixture = createCodexResponsesFixture({
      config: { ...CONFIG, model: options.modelId ?? CONFIG.model },
      closeAfterReply: options.closeAfterReply,
      reply: () => [{ ...created, response: { ...created.response, id: options.responseId ?? created.response.id } }, ...events],
    })
    disposals.push(fixture.close)
    const sample = (overrides: Partial<HarnessModelRequest> = {}) => collectModelEvents(fixture.model.stream(modelRequest({
      modelId: options.modelId ?? CONFIG.model, ...overrides,
    })))
    return { ...fixture, sample }
  }

  function continuationFixture(transport: 'websocket' | 'http', reply: (step: number) => Frame[], modelId = CONFIG.model) {
    const config = { ...CONFIG, model: modelId }
    if (transport === 'websocket') {
      const fixture = createCodexResponsesFixture({ config, reply })
      disposals.push(fixture.close)
      return fixture
    }
    const frames: Frame[] = []
    const providerFetch: typeof fetch = async (_url, init) => {
      frames.push(JSON.parse(String(init?.body)) as Frame)
      return new Response(reply(frames.length).map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''),
        { headers: { 'content-type': 'text/event-stream' } })
    }
    const model = createOpenAICodexHarnessModel({
      getConfig: () => ({ ...config, providerFetch }),
      resolveCredentials: async () => codexTestCredentials,
      registerAbortController: () => () => {},
      connectResponsesSocket: (_url, _headers, observer) => {
        queueMicrotask(() => observer.failed(Object.assign(new Error('Upgrade rejected'), { status: 426 })))
        return { readyState: 3, send: vi.fn(), close: vi.fn() }
      },
    })
    disposals.push(model.close)
    return { model, frames }
  }

  afterEach(() => { while (disposals.length) disposals.pop()!() })

  it.each([undefined, 'https://CHATGPT.com/backend-api/codex/responses//'])(
    'honors a negative effort-update capability from the subscription catalog at %s on the normalized wire route',
    async baseUrl => {
      const provider = 'openai-codex'
      const modelId = 'gpt-6.1-terra'
      const config = { baseUrl, oauthConfigured: true, authenticatedFetch: async () => Response.json({
        models: [{ slug: modelId, visibility: 'list', supports_reasoning_effort_updates: false }],
      }) }
      const fetcher = new ModelFetcher({ maintainedCatalog: null })
      const rows = await fetcher.fetchProviderCatalog(provider, config)
      replaceMainContextCapabilitySnapshot({ 'api:openai-codex': fetcher.projectProviderCatalog(provider, config, rows) })
      disposals.push(clearMainContextCapabilitySnapshotForTest)
      const { model, frames, close } = createCodexResponsesFixture({
        config: { ...CONFIG, baseUrl, model: modelId },
        reply: step => completedCodexResponse([message('OK')], `resp-${step}`),
      })
      disposals.push(close)
      const core = createHarnessCore({ model })
      for (const effort of ['low', 'high'] as const) {
        const events: HarnessEvent[] = []
        for await (const event of core.runTurn({
          sessionId: 'codex-effort', modelId, message: [textPart(effort)], reasoning: { enabled: true, effort },
        })) events.push(event)
        expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
      }
      expect(frames).toMatchObject([{ reasoning: { effort: 'low' } }, { reasoning: { effort: 'high' } }])
      expect(frames[1]!.input).not.toContainEqual(expect.objectContaining({ type: 'configuration_update' }))
    },
  )

  it.each(['websocket', 'http'] as const)('rejects foreign terminals before dispatch or continuation over %s', async transport => {
    const { model, frames } = continuationFixture(transport, step => step === 1 ? [
      created, { type: 'response.output_item.done', output_index: 0, item: tool('{}') },
      completed([message('Foreign')], { id: 'other' }),
    ] : [completed([message('Recovered')])])
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [textPart('result')] }))
    const core = createHarnessCore({ model, tools: [{ name: 'read_record', inputSchema: { type: 'object', properties: {} }, execute }] })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'id-test', message: [textPart('Read')] })) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'response_id_mismatch', retryable: false })
    expect(execute).not.toHaveBeenCalled()
    expect(frames).toHaveLength(1)
    expect(model.hasSession('id-test')).toBe(false)
  })

  it.each(['websocket', 'http'] as const)('keeps compact output items in the transcript and next request over %s', async transport => {
    const parts = ['Hello', 'World'].map((text, i) => ({
      type: 'message', role: 'assistant', ...(i === 0 ? { phase: 'commentary' } : {}),
      content: [{ type: 'output_text', text }],
    }))
    const { model, frames } = continuationFixture(transport, step => step === 1 ? [
      ...parts.map(item => ({ type: 'response.output_item.done', item })),
      { type: 'response.completed', response: { id: 'compact' } },
    ] : [completed([message('Next.')])])
    const core = createHarnessCore({ model })
    const sessionId = 'compact-transcript'
    for (const prompt of ['Start.', 'Continue.']) {
      const events: HarnessEvent[] = []
      for await (const event of core.runTurn({ sessionId, message: [textPart(prompt)] })) events.push(event)
      expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
      if (prompt === 'Start.') {
        expect(events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('HelloWorld')
        const saved = (await core.getSession(sessionId))?.messages.at(-1)
        expect(saved?.content).toEqual([textPart('HelloWorld')])
        expect(saved?.providerContinuation?.data.outputItems).toEqual(parts)
      }
    }
    expect(frames).toHaveLength(2)
    if (transport === 'websocket') expect(frames[1]?.previous_response_id).toBe('compact')
    else {
      const body = JSON.stringify(frames[1]?.input)
      expect(body).toContain('Hello')
      expect(body).toContain('World')
    }
  })

  it.each([
    ['websocket', 'compact'], ['http', 'compact'], ['websocket', 'mixed'], ['http', 'mixed'],
  ] as const)('pairs parallel calls over %s with %s indexes and replays their results', async (transport, shape) => {
    const compact = (id: string, index: number) => ({ ...tool(JSON.stringify({ index })), id: 'item-' + id, call_id: id })
    const first = compact('first', 1)
    const second = compact('second', 2)
    const firstPosition = shape === 'mixed' ? { output_index: 4 } : {}
    const secondPosition = shape === 'mixed' ? { output_index: 8 } : {}
    const { model, frames } = continuationFixture(transport, step => step === 1 ? [
      { type: 'response.output_item.added', ...firstPosition, item: { ...first, status: 'in_progress', arguments: '' } },
      { type: 'response.output_item.added', item: { ...second, status: 'in_progress', arguments: '' } },
      { type: 'response.function_call_arguments.delta', ...secondPosition, item_id: second.id, delta: second.arguments },
      { type: 'response.output_item.done', ...secondPosition, item: second },
      { type: 'response.output_item.done', item: first },
      { type: 'response.completed', response: { id: 'compact-tools' } },
    ] : [completed([message('Finished.')])], 'gpt-6-sol')
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [] }))
    const core = createHarnessCore({ model, tools: [{ name: 'read_record',
      inputSchema: { type: 'object', properties: { index: { type: 'integer' } } }, execute }] })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'compact-tools', message: [textPart('Read both.')] })) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(events.filter(e => e.type === 'tool_call').map(e => [e.call.id, e.call.arguments])).toEqual([
      ['first', { index: 1 }], ['second', { index: 2 }],
    ])
    expect(execute).toHaveBeenCalledTimes(2)
    expect(frames[1]?.input).toEqual(expect.arrayContaining(['first', 'second'].map(call_id =>
      expect.objectContaining({ type: 'function_call_output', call_id }))))
  })

  it.each([false, true])('maps enabled=%s reasoning without exposing disabled reasoning', async enabled => {
    const fixture = setup([reasoningDelta('private-'), completed([reasoningItem('private-final'), message('answer')])])
    const events = await fixture.sample({ reasoning: { enabled, effort: enabled ? 'max' : 'none', summary: enabled ? 'auto' : 'none' } })
    expect(fixture.frames[0]?.reasoning).toEqual(enabled ? { effort: 'max', summary: 'detailed' } : { effort: 'none' })
    expect(events.filter(e => e.type === 'reasoning_delta').map(e => e.delta)).toEqual(enabled ? ['private-', 'final'] : [])
    expect(events.filter(e => e.type === 'text_delta')).toEqual([{ type: 'text_delta', delta: 'answer' }])
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it.each(['concise', 'detailed'] as const)('passes explicit %s reasoning summary through Codex subscription requests', async summary => {
    const fixture = setup([reasoningDelta('step-'), completed([reasoningItem('step-done'), message('answer')])])
    const events = await fixture.sample({ reasoning: { enabled: true, effort: 'high', summary } })
    expect(fixture.frames[0]?.reasoning).toEqual({ effort: 'high', summary })
    expect(events.filter(e => e.type === 'reasoning_delta').map(e => e.delta)).toEqual(['step-', 'done'])
  })

  it.each([
    { enabled: true, effort: 'high', summary: 'auto', budgetTokens: 8192 },
    { enabled: true, effort: 'ultra', summary: 'auto' },
    { enabled: true, effort: 'high', summary: 'brief' },
  ])('rejects unsupported reasoning options before credential resolution (%j)', async reasoning => {
    const fixture = setup([])
    expect(await fixture.sample({ reasoning: reasoning as HarnessModelRequest['reasoning'] })).toEqual([{
      type: 'error', code: 'openai_codex_harness_request_invalid', message: expect.stringMatching(/reasoning/iu), retryable: false,
    }])
    expect(fixture.resolveCredentials).not.toHaveBeenCalled()
    expect(fixture.connections).toHaveLength(0)
  })

  it('reconciles partial text and reasoning and emits the canonical call, native usage, continuation and manifest', async () => {
    const cacheHint = modelRequest().cacheHint
    const observed = vi.fn()
    disposals.push(observeProviderRequestManifests(cacheHint, observed))
    const fixture = setup([textDelta('Check'), reasoningDelta('Need '), completed([
      message('Checking.'), reasoningItem('Need data.'), tool('{"a":1,"z":2}'),
    ], { usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 } })])
    const events = await fixture.sample({ cacheHint, reasoning: { enabled: true, effort: 'high', summary: 'none' } })
    expect(events.filter(e => e.type === 'text_delta').map(e => e.delta)).toEqual(['Check', 'ing.'])
    expect(events.filter(e => e.type === 'reasoning_delta').map(e => e.delta)).toEqual(['Need ', 'data.'])
    expect(events.filter(e => e.type === 'tool_call_delta').map(e => e.argumentsDelta).join('')).toBe('{"a":1,"z":2}')
    expect(events.filter(e => e.type === 'tool_call')).toEqual([{
      type: 'tool_call', call: { id: 'call', name: 'read_record', arguments: { z: 2, a: 1 }, argumentsJson: '{"a":1,"z":2}' },
    }])
    expect(events.filter(e => e.type === 'usage')).toEqual([{ type: 'usage', final: true, usage: { inputTokens: 15, outputTokens: 5, totalTokens: 20 } }])
    expect(events).toContainEqual(expect.objectContaining({ type: 'provider_continuation' }))
    expect(events).toContainEqual({ type: 'metadata', metadata: expect.objectContaining({ providerRequestId: 'resp-sampling', finishReason: 'tool_calls' }) })
    expect(observed).toHaveBeenCalledOnce()
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' })
  })

  it('reconciles separate summary blocks and a trailing paragraph separator before emitting a tool call', async () => {
    const first = 'Inspect the source.\n\nKeep its styles.'
    const fixture = setup([reasoningDelta(first + '\n\n'), textDelta('Updating.'), reasoningDelta('Check ', 'rs-2'),
      completed([reasoningItem(first), message('Updating.'), reasoningItem('Check the result.', 'rs-2'), tool('{"path":"sample.docx"}')])])
    const events = await fixture.sample()
    expect(events.filter(e => e.type === 'reasoning_delta').map(e => e.delta)).toEqual([first + '\n\n', 'Check ', 'the result.'])
    expect(events.filter(e => e.type === 'tool_call')).toEqual([{
      type: 'tool_call', call: { id: 'call', name: 'read_record', arguments: { path: 'sample.docx' }, argumentsJson: '{"path":"sample.docx"}' },
    }])
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' })
  })

  it.each(['item', 'response'])('uses exact raw %s arguments for a rejected tool call', async source => {
    const item = tool('[1]')
    const fixture = setup(source === 'item'
      ? [{ type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: { id: 'resp-sampling', status: 'completed' } }]
      : [completed([item])])
    const events = await fixture.sample()
    expect(events.find(e => e.type === 'tool_call')).toMatchObject({ call: { id: 'call', arguments: null, argumentsJson: '[1]' } })
    expect(events.filter(e => e.type === 'tool_call_delta').map(e => e.argumentsDelta).join('')).toBe('[1]')
    expect(JSON.stringify(events.find(e => e.type === 'provider_continuation'))).toContain('[1]')
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' })
  })

  it.each(['missing', 'different-name', 'different-item'])('withholds unresolved or contradictory function evidence (%s)', async mode => {
    const item = tool('[1]')
    const last = mode === 'missing' ? [] : [{ ...item, ...(mode === 'different-name' ? { name: 'other' } : { id: 'other' }) }]
    const events = await setup([{ type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress' } }, completed(last)]).sample()
    expect(events.at(-1)).toMatchObject({
      type: 'error', code: mode === 'missing' ? 'response_tool_call_incomplete' : 'response_tool_call_reconciliation_failed',
    })
    expect(events.some(e => e.type === 'tool_call')).toBe(false)
  })

  it.each([
    ['changed reasoning', [reasoningDelta('Original.\n\n'), completed([reasoningItem('Different.')])], 'response_output_reconciliation_failed'],
    ['missing reasoning', [reasoningDelta('Original.'), completed([message('Answer.')])], 'response_output_reconciliation_failed'],
    ['changed text', [textDelta('left'), completed([message('right')])], 'response_output_reconciliation_failed'],
    ['missing text', [textDelta('left'), completed([])], 'response_output_reconciliation_failed'],
    ['missing wire call identity', [completed([{ ...tool('{}'), call_id: '' }])], 'openai_codex_harness_tool_call_invalid'],
  ] as const)('fails closed on %s', async (_label, frames, code) => {
    const events = await setup([...frames]).sample()
    expect(events.at(-1)).toMatchObject({ type: 'error', code })
    expect(events.some(e => e.type === 'done')).toBe(false)
  })

  it('fails on EOF before terminal confirmation', async () => {
    const events = await setup([], { closeAfterReply: true }).sample()
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'openai_websocket_delivery_unknown' })
    expect(events.some(e => e.type === 'done')).toBe(false)
  })

  it('retains partial text without replaying a length-limited response as a complete turn', async () => {
    const events = await setup([incomplete([message('Partial')])]).sample()
    expect(events).toContainEqual({ type: 'text_delta', delta: 'Partial' })
    expect(events.some(e => e.type === 'provider_continuation')).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'done', nextAction: 'incomplete', outcome: { reason: 'max_tokens' } })
  })

  it('clears safety buffering before content and withholds all length-limited tool calls', async () => {
    const events = await setup([{ type: 'safety_buffering' }, incomplete([tool('{}')])]).sample()
    expect(events.filter(e => e.type === 'metadata' && 'providerSafetyBuffering' in e.metadata)).toEqual([true, null]
      .map(value => ({ type: 'metadata', replaySafe: true, metadata: { providerSafetyBuffering: value } })))
    expect(events.some(e => e.type === 'tool_call')).toBe(false)
    expect(events).toContainEqual(expect.objectContaining({ type: 'tool_call_delta', callId: 'call' }))
    expect(events.at(-1)).toMatchObject({ type: 'done', outcome: { reason: 'max_tokens', retryable: true } })
  })

  it.each([undefined, { input_tokens_details: { cached_tokens: -1 } }, {}])('publishes no invented usage (%j)', async usage => {
    const id = 'response-'.repeat(100)
    const events = await setup([completed([message('answer')], { usage, id, model: 42 })], { responseId: id }).sample()
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
    expect(events).toContainEqual({ type: 'text_delta', delta: 'answer' })
    expect(events.some(e => e.type === 'error' || e.type === 'usage')).toBe(false)
    expect(events.find(e => e.type === 'metadata')).toMatchObject({ metadata: { providerRequestId: id } })
  })

  it('maps a confirmed context overflow without exposing provider text', async () => {
    const secret = 'Your input exceeds the context window of this model.'
    const events = await setup([failed({ code: 'context_length_exceeded', message: secret })]).sample()
    expect(events).toEqual([{ type: 'error', code: 'openai_codex_context_window_exceeded', message: FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE,
      retryable: false, failure: { kind: 'context_window_exceeded' } }])
    expect(JSON.stringify(events)).not.toContain(secret)
  })

  it('rejects an already-aborted request before resolving credentials or opening a socket', async () => {
    const fixture = setup([])
    await expect(fixture.sample({ signal: AbortSignal.abort('cancelled') })).rejects.toBeInstanceOf(HarnessAbortError)
    expect(fixture.resolveCredentials).not.toHaveBeenCalled()
    expect(fixture.connections).toHaveLength(0)
  })

  it('aborts during credential resolution without opening a socket', async () => {
    const fixture = setup([])
    let ready!: () => void
    fixture.resolveCredentials.mockReturnValueOnce(new Promise(resolve => { ready = () => resolve(codexTestCredentials) }))
    const controller = new AbortController()
    const result = fixture.sample({ signal: controller.signal })
    await vi.waitFor(() => expect(fixture.resolveCredentials).toHaveBeenCalledOnce())
    controller.abort('cancelled')
    ready()
    await expect(result).rejects.toBeInstanceOf(HarnessAbortError)
    expect(fixture.connections).toHaveLength(0)
    expect(fixture.unregister).toHaveBeenCalledOnce()
  })

  it('relays an in-flight abort and unregisters the provider controller', async () => {
    const fixture = setup([])
    const controller = new AbortController()
    const result = fixture.sample({ signal: controller.signal })
    await vi.waitFor(() => expect(fixture.frames).toHaveLength(1))
    controller.abort('cancelled')
    await expect(result).rejects.toBeInstanceOf(HarnessAbortError)
    expect(fixture.registerAbortController).toHaveBeenCalledWith('session-1', expect.any(AbortController))
    expect(fixture.unregister).toHaveBeenCalledOnce()
  })

  it('uses low effort on mandatory-reasoning Codex models when reasoning is disabled', async () => {
    const fixture = setup([completed([message('ok')])], { modelId: 'gpt-6.2-sol' })
    const events = await fixture.sample({ reasoning: { enabled: false, effort: 'none', summary: 'none' } })
    expect(fixture.frames).toHaveLength(1)
    expect(fixture.frames[0]?.reasoning).toMatchObject({ effort: 'low' })
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it.each([
    ['server_is_overloaded', 'Our servers are currently overloaded. Please try again later.'],
    ['policy_capacity_unavailable', 'Selected model is at capacity. Please try a different model.'],
    [undefined, 'Selected model is at capacity. Please try a different model.'],
  ])('marks an overloaded subscription response as retryable (%s)', async (code, errorMessage) => {
    const events = await setup([failed({ code, message: errorMessage })]).sample()
    expect(events).toEqual([expect.objectContaining({ type: 'error', code: 'openai_codex_http_503', retryable: true, message: expect.stringContaining(errorMessage!) })])
  })

  it('emits actual terminal counters once before the failed result', async () => {
    const usage = { input_tokens: 4000, output_tokens: 100, total_tokens: 4100, input_tokens_details: { cached_tokens: 2000, cache_write_tokens: 500 } }
    const events = await setup([failed({ code: 'server_error', message: 'Failed after sampling' }, usage)]).sample()
    expect(events).toEqual([
      { type: 'usage', final: true, usage: { inputTokens: 4000, cachedInputTokens: 2000, cacheWriteInputTokens: 500, outputTokens: 100, totalTokens: 4100 } },
      expect.objectContaining({ type: 'error' }),
    ])
  })

  it.each(['websocket', 'http'] as const)('completes ordinary subscription replies with minimal response.completed frames over %s', async transport => {
    const streamFrames: Frame[] = [
      { type: 'response.created', response: { id: 'resp-minimal' } },
      textDelta('Minimal '),
      textDelta('reply.'),
      { type: 'response.output_text.done', item_id: 'msg', text: 'Minimal reply.' },
      { type: 'response.output_item.done', output_index: 0, item: message('Minimal reply.') },
      { type: 'response.completed', response: { id: 'resp-minimal', usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } } },
    ]
    let events
    if (transport === 'websocket') {
      const fixture = createCodexResponsesFixture({ reply: () => streamFrames })
      disposals.push(fixture.close)
      events = await collectModelEvents(fixture.model.stream(modelRequest()))
    } else {
      const sseBody = streamFrames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')
      const post = vi.fn<typeof fetch>(async () => new Response(sseBody, { headers: { 'content-type': 'text/event-stream' } }))
      const model = createOpenAICodexHarnessModel({
        getConfig: () => ({ ...CONFIG, providerFetch: post }),
        resolveCredentials: async () => codexTestCredentials,
        registerAbortController: () => () => {},
        connectResponsesSocket: (_url, _headers, observer) => {
          queueMicrotask(() => observer.failed(Object.assign(new Error('Upgrade rejected'), { status: 426 })))
          return { readyState: 3, send: vi.fn(), close: vi.fn() }
        },
      })
      disposals.push(model.close)
      events = await collectModelEvents(model.stream(modelRequest()))
      expect(post).toHaveBeenCalledOnce()
    }
    expect(events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('Minimal reply.')
    expect(events).toContainEqual({ type: 'usage', final: true, usage: { inputTokens: 12, outputTokens: 4, totalTokens: 16 } })
    expect(events).toContainEqual(expect.objectContaining({
      type: 'metadata', metadata: expect.objectContaining({ providerRequestId: 'resp-minimal', finishReason: 'stop' }),
    }))
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it.each([
    ['missing response id', { usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } }],
    ['blank response id', { id: '   ', usage: { input_tokens: 12, output_tokens: 4, total_tokens: 16 } }],
    ['non-string response id', { id: 123 }],
    ['contradictory failed status', { id: 'resp-bad', status: 'failed' }],
    ['contradictory incomplete status', { id: 'resp-bad', status: 'incomplete' }],
    ['contradictory in_progress status', { id: 'resp-bad', status: 'in_progress' }],
    ['omitted status with error payload', { id: 'resp-bad', error: { code: 'server_error', message: 'Boom' } }],
    ['omitted status with incomplete_details', { id: 'resp-bad', incomplete_details: { reason: 'max_output_tokens' } }],
  ] as const)('still rejects response.completed with %s', async (_label, responsePayload) => {
    const events = await setup([
      textDelta('Answer.'),
      { type: 'response.output_item.done', output_index: 0, item: message('Answer.') },
      { type: 'response.completed', response: responsePayload },
    ], { responseId: 'resp-bad' }).sample()
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'response_terminal_payload_mismatch' })
    expect(events.some(e => e.type === 'done')).toBe(false)
  })

  it('never skips a turn of WebSocket history when a terminal response lacks a response id', async () => {
    let call = 0
    const fixture = createCodexResponsesFixture({
      reply: () => {
        call += 1
        if (call === 1) {
          return [
            { type: 'response.created', response: { id: 'resp-turn-1', status: 'in_progress', output: [] } },
            textDelta('Turn 1 reply.'),
            { type: 'response.output_item.done', output_index: 0, item: message('Turn 1 reply.') },
            { type: 'response.completed', response: { id: 'resp-turn-1', usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } },
          ]
        }
        if (call === 2) {
          // Turn 2 completes with explicit status but omits both response.created and response.id.
          return [
            textDelta('Turn 2 reply.'),
            { type: 'response.output_item.done', output_index: 0, item: message('Turn 2 reply.') },
            { type: 'response.completed', response: { status: 'completed', output: [message('Turn 2 reply.')] } },
          ]
        }
        return [
          { type: 'response.created', response: { id: 'resp-turn-3', status: 'in_progress', output: [] } },
          textDelta('Turn 3 reply.'),
          { type: 'response.output_item.done', output_index: 0, item: message('Turn 3 reply.') },
          { type: 'response.completed', response: { id: 'resp-turn-3', status: 'completed', output: [message('Turn 3 reply.')] } },
        ]
      },
    })
    disposals.push(fixture.close)

    const t1 = await collectModelEvents(fixture.model.stream(modelRequest({
      turnId: 't1',
      messages: [{ role: 'user', content: [textPart('turn-1')] }],
    })))
    expect(t1.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
    const t1Continuation = t1.find(e => e.type === 'provider_continuation')?.continuation

    const t2 = await collectModelEvents(fixture.model.stream(modelRequest({
      turnId: 't2',
      messages: [
        { role: 'user', content: [textPart('turn-1')] },
        { role: 'assistant', content: [textPart('Turn 1 reply.')], providerContinuation: t1Continuation },
        { role: 'user', content: [textPart('turn-2')] },
      ],
    })))
    expect(t2.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
    expect(fixture.frames[1]).toMatchObject({ previous_response_id: 'resp-turn-1' })
    const t2Continuation = t2.find(e => e.type === 'provider_continuation')?.continuation

    const t3 = await collectModelEvents(fixture.model.stream(modelRequest({
      turnId: 't3',
      messages: [
        { role: 'user', content: [textPart('turn-1')] },
        { role: 'assistant', content: [textPart('Turn 1 reply.')], providerContinuation: t1Continuation },
        { role: 'user', content: [textPart('turn-2')] },
        { role: 'assistant', content: [textPart('Turn 2 reply.')], providerContinuation: t2Continuation },
        { role: 'user', content: [textPart('turn-3')] },
      ],
    })))
    expect(t3.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
    // Must fall back to full history (previous_response_id: null) instead of chaining onto stale resp-turn-1 and dropping turn-2.
    expect(fixture.frames[2]?.previous_response_id).toBeNull()
    expect(JSON.stringify(fixture.frames[2]?.input)).toContain('turn-2')
    expect(JSON.stringify(fixture.frames[2]?.input)).toContain('Turn 2 reply.')
  })

  it.each(['websocket', 'http'] as const)(
    'continues ordinary turns on response.completed end_turn=false and response.incomplete interrupted over %s',
    async transport => {
      for (const signal of ['end_turn_false', 'interrupted'] as const) {
        const firstFrames: Frame[] = signal === 'end_turn_false'
          ? [
              { type: 'response.created', response: { id: 'resp-cont-1' } },
              textDelta('First half. '),
              { type: 'response.output_text.done', item_id: 'msg', text: 'First half. ' },
              { type: 'response.output_item.done', output_index: 0, item: message('First half. ') },
              { type: 'response.completed', response: { id: 'resp-cont-1', end_turn: false } },
            ]
          : [
              { type: 'response.created', response: { id: 'resp-cont-1' } },
              textDelta('First half. '),
              { type: 'response.output_text.done', item_id: 'msg', text: 'First half. ' },
              { type: 'response.output_item.done', output_index: 0, item: message('First half. ') },
              { type: 'response.incomplete', response: { id: 'resp-cont-1', incomplete_details: { reason: 'interrupted' } } },
            ]
        const secondFrames: Frame[] = [
          { type: 'response.created', response: { id: 'resp-cont-2' } },
          textDelta('Second half.'),
          { type: 'response.output_text.done', item_id: 'msg-2', text: 'Second half.' },
          { type: 'response.output_item.done', output_index: 0, item: { ...message('Second half.'), id: 'msg-2' } },
          { type: 'response.completed', response: { id: 'resp-cont-2' } },
        ]
        const { model, frames } = continuationFixture(transport, step => step === 1 ? firstFrames : secondFrames)
        const core = createHarnessCore({ model })
        const events: HarnessEvent[] = []
        for await (const event of core.runTurn({
          sessionId: `codex-continue-${transport}-${signal}`,
          message: [textPart('Continue until done.')],
          automaticTokenCompaction: false,
        })) events.push(event)
        expect(frames).toHaveLength(2)
        expect(events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('First half. Second half.')
        expect(events.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })
      }
    },
  )

  it.each(['websocket', 'http'] as const)(
    'continues interrupted tool drafts and executes only confirmed siblings over %s',
    async transport => {
      for (const modelId of ['gpt-5.5', 'gpt-6-sol']) {
        for (const snapshot of ['stream-only', 'incomplete', 'without-status'] as const) {
          const mixed = snapshot !== 'stream-only'
          const draft = { ...tool(''), id: 'draft-item', call_id: 'abandoned', status: 'in_progress' }
          const confirmed = tool('{}')
          const terminalDraft = { ...draft, status: snapshot === 'incomplete' ? 'incomplete' : undefined, arguments: '{}' }
          const reply = (step: number) => step === 1 ? [
            created,
            { type: 'response.output_item.added', output_index: 0, item: draft },
            { type: 'response.function_call_arguments.delta', output_index: 0, item_id: draft.id, delta: '{"q":' },
            ...(mixed ? [{ type: 'response.output_item.done', output_index: 1, item: confirmed }] : []),
            { type: 'response.incomplete', response: { id: 'resp-sampling', status: 'incomplete',
              incomplete_details: { reason: 'interrupted' },
              ...(mixed ? { output: [terminalDraft, confirmed] } : {}),
            } },
          ] : [completed([message('Finished.')], { id: 'resp-final' })]
          const { model, frames } = continuationFixture(transport, reply, modelId)
          const execute = vi.fn(() => ({ status: 'completed' as const, content: [] }))
          const core = createHarnessCore({ model, tools: [{ name: 'read_record',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute }] })
          const sessionId = `interrupted-${modelId}-${mixed}`
          const events: HarnessEvent[] = []
          for await (const event of core.runTurn({ sessionId, message: [textPart('Read it.')] })) events.push(event)
          const last = events.at(-1)
          expect(last, last?.type === 'turn_failed' ? last.message : undefined).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })
          expect(execute).toHaveBeenCalledTimes(mixed ? 1 : 0)
          expect(events.filter(e => e.type === 'tool_call').map(e => e.call.id)).toEqual(mixed ? ['call'] : [])
          expect(frames).toHaveLength(2)
          expect(JSON.stringify(frames[1]?.input)).not.toContain('abandoned')
          if (mixed) expect(frames[1]?.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'call' }))
          const saved = await core.getSession(sessionId)
          expect(saved?.messages.at(-1)?.content).toEqual([textPart('Finished.')])
          expect(JSON.stringify(saved?.messages)).not.toContain('abandoned')
        }
      }
    },
  )

  it.each(['websocket', 'http'] as const)(
    'preserves minimal response.failed and response.incomplete reasons without inner status over %s',
    async transport => {
      const runStream = async (frames: Frame[]) => {
        if (transport === 'websocket') {
          const fixture = createCodexResponsesFixture({ reply: () => frames })
          disposals.push(fixture.close)
          return collectModelEvents(fixture.model.stream(modelRequest()))
        }
        const post = vi.fn<typeof fetch>(async () => new Response(
          frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        ))
        const httpModel = createOpenAICodexHarnessModel({
          getConfig: () => ({ ...CONFIG, providerFetch: post }),
          resolveCredentials: async () => codexTestCredentials,
          registerAbortController: () => () => {},
          connectResponsesSocket: (_url, _headers, observer) => {
            queueMicrotask(() => observer.failed(Object.assign(new Error('Upgrade rejected'), { status: 426 })))
            return { readyState: 3, send: vi.fn(), close: vi.fn() }
          },
        })
        disposals.push(httpModel.close)
        return collectModelEvents(httpModel.stream(modelRequest()))
      }

      const overflow = await runStream([
        { type: 'response.failed', response: { error: { code: 'context_length_exceeded', message: 'Context window exceeded.' } } },
      ])
      expect(overflow).toEqual([{
        type: 'error',
        code: 'openai_codex_context_window_exceeded',
        message: FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE,
        retryable: false,
        failure: { kind: 'context_window_exceeded' },
      }])

      const truncated = await runStream([
        textDelta('Partial'),
        { type: 'response.output_item.done', output_index: 0, item: message('Partial') },
        { type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' } } },
      ])
      expect(truncated).toContainEqual({ type: 'text_delta', delta: 'Partial' })
      expect(truncated.at(-1)).toMatchObject({
        type: 'done',
        finishReason: 'length',
        nextAction: 'incomplete',
        outcome: { status: 'incomplete', reason: 'max_tokens' },
      })

      const contradictoryFailed = await runStream([
        { type: 'response.failed', response: { status: 'completed', error: { code: 'context_length_exceeded', message: 'Mismatch' } } },
      ])
      expect(contradictoryFailed.at(-1)).toMatchObject({ type: 'error', code: 'response_terminal_payload_mismatch' })

      const contradictoryIncomplete = await runStream([
        { type: 'response.incomplete', response: { status: 'completed', incomplete_details: { reason: 'max_output_tokens' } } },
      ])
      expect(contradictoryIncomplete.at(-1)).toMatchObject({ type: 'error', code: 'response_terminal_payload_mismatch' })
    },
  )

  it('completes HTTP SSE immediately at response.completed even when the server keeps the stream open', async () => {
    const encoder = new TextEncoder()
    let cancelled = false
    const frames: Frame[] = [
      { type: 'response.created', response: { id: 'resp-open-sse' } },
      textDelta('Finished without EOF.'),
      { type: 'response.output_text.done', item_id: 'msg', text: 'Finished without EOF.' },
      { type: 'response.output_item.done', output_index: 0, item: message('Finished without EOF.') },
      { type: 'response.completed', response: { id: 'resp-open-sse' } },
    ]
    const post = vi.fn<typeof fetch>(async () => new Response(new ReadableStream({
      start(controller) {
        for (const frame of frames) {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(frame)}\n\n`))
        }
        // Intentionally never close the HTTP response body.
      },
      cancel() {
        cancelled = true
      },
    }), { headers: { 'content-type': 'text/event-stream' } }))
    const model = createOpenAICodexHarnessModel({
      getConfig: () => ({ ...CONFIG, providerFetch: post, streamIdleTimeoutMs: 50 }),
      resolveCredentials: async () => codexTestCredentials,
      registerAbortController: () => () => {},
      connectResponsesSocket: (_url, _headers, observer) => {
        queueMicrotask(() => observer.failed(Object.assign(new Error('Upgrade rejected'), { status: 426 })))
        return { readyState: 3, send: vi.fn(), close: vi.fn() }
      },
    })
    disposals.push(model.close)

    const events = await collectModelEvents(model.stream(modelRequest()))
    expect(post).toHaveBeenCalledOnce()
    expect(cancelled).toBe(true)
    expect(events.some(e => e.type === 'error')).toBe(false)
    expect(events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('Finished without EOF.')
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it.each(['upgrade-426', 'size-1009'] as const)(
    'compacts and recovers from context_length_exceeded over HTTP fallback (%s)',
    async fallbackKind => {
      let posts = 0
      const post = vi.fn<typeof fetch>(async () => {
        posts += 1
        const frames: Frame[] = posts === 1
          ? [
              { type: 'response.created', response: { id: 'resp-overflow' } },
              {
                type: 'response.failed',
                response: {
                  id: 'resp-overflow',
                  status: 'failed',
                  output: [],
                  error: { code: 'context_length_exceeded', message: 'Input exceeds context window.' },
                },
              },
            ]
          : [
              { type: 'response.created', response: { id: 'resp-recovered' } },
              textDelta('Recovered after compaction.'),
              { type: 'response.output_text.done', item_id: 'msg', text: 'Recovered after compaction.' },
              { type: 'response.output_item.done', output_index: 0, item: message('Recovered after compaction.') },
              { type: 'response.completed', response: { id: 'resp-recovered', status: 'completed', output: [message('Recovered after compaction.')] } },
            ]
        return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), {
          headers: { 'content-type': 'text/event-stream' },
        })
      })
      const model = createOpenAICodexHarnessModel({
        getConfig: () => ({ ...CONFIG, providerFetch: post }),
        resolveCredentials: async () => codexTestCredentials,
        registerAbortController: () => () => {},
        connectResponsesSocket: (_url, _headers, observer) => {
          if (fallbackKind === 'upgrade-426') {
            queueMicrotask(() => observer.failed(Object.assign(new Error('Upgrade rejected'), { status: 426 })))
            return { readyState: 3, send: vi.fn(), close: vi.fn() }
          }
          queueMicrotask(() => observer.opened())
          return {
            readyState: 1,
            send: () => {
              queueMicrotask(() => observer.failed(new Error('Message too big'), 1009))
            },
            close: vi.fn(),
          }
        },
      })
      disposals.push(model.close)

      const compact = vi.fn(async () => ({ summary: [textPart('Compacted earlier conversation.')] }))
      const seedEvents: HarnessEvent[] = []
      // Seed one completed prior turn so compaction has a complete message group to summarize.
      const seedModel = createCodexResponsesFixture({
        reply: () => [created, completed([message('Earlier reply.')])],
      })
      disposals.push(seedModel.close)
      const coreWithHistory = createHarnessCore({
        model: {
          capabilities: model.capabilities,
          stream(request) {
            return request.turnId === 'seed-turn' ? seedModel.model.stream(request) : model.stream(request)
          },
        },
        compactor: { compact },
      })
      for await (const event of coreWithHistory.runTurn({
        sessionId: `http-overflow-${fallbackKind}`,
        turnId: 'seed-turn',
        message: [textPart('Turn 1.')],
        automaticTokenCompaction: false,
      })) seedEvents.push(event)
      expect(seedEvents.at(-1)?.type).toBe('turn_completed')

      const events: HarnessEvent[] = []
      for await (const event of coreWithHistory.runTurn({
        sessionId: `http-overflow-${fallbackKind}`,
        turnId: 'overflow-turn',
        message: [textPart('Turn 2.')],
        automaticTokenCompaction: false,
      })) events.push(event)
      expect(compact).toHaveBeenCalledOnce()
      expect(posts).toBe(2)
      expect(events.filter(e => e.type === 'context_compacted')).toHaveLength(1)
      expect(events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('Recovered after compaction.')
      expect(events.at(-1)?.type).toBe('turn_completed')
    },
  )

  it.each(['websocket', 'http'] as const)(
    'propagates top-level safety_buffering on ordinary response events without dropping content over %s',
    async transport => {
      const frames: Frame[] = [
        { type: 'response.created', response: { id: 'resp-buf' }, safety_buffering: false },
        {
          type: 'response.in_progress',
          response: { id: 'resp-buf' },
          safety_buffering: { use_cases: ['cyber'], reasons: ['user_risk'] },
        },
        {
          type: 'response.output_text.delta',
          item_id: 'msg',
          delta: 'Buffered ',
          safety_buffering: { use_cases: ['cyber'], reasons: ['user_risk'], retry_model: 'gpt-fast' },
        },
        textDelta('answer.'),
        { type: 'response.output_text.done', item_id: 'msg', text: 'Buffered answer.' },
        { type: 'response.output_item.done', output_index: 0, item: message('Buffered answer.') },
        { type: 'response.completed', response: { id: 'resp-buf' } },
      ]
      let events
      if (transport === 'websocket') {
        const fixture = createCodexResponsesFixture({ reply: () => frames })
        disposals.push(fixture.close)
        events = await collectModelEvents(fixture.model.stream(modelRequest()))
      } else {
        const post = vi.fn<typeof fetch>(async () => new Response(
          frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        ))
        const httpModel = createOpenAICodexHarnessModel({
          getConfig: () => ({ ...CONFIG, providerFetch: post }),
          resolveCredentials: async () => codexTestCredentials,
          registerAbortController: () => () => {},
          connectResponsesSocket: (_url, _headers, observer) => {
            queueMicrotask(() => observer.failed(Object.assign(new Error('Upgrade rejected'), { status: 426 })))
            return { readyState: 3, send: vi.fn(), close: vi.fn() }
          },
        })
        disposals.push(httpModel.close)
        events = await collectModelEvents(httpModel.stream(modelRequest()))
      }
      const bufferingEvents = events.filter(e => e.type === 'metadata' && 'providerSafetyBuffering' in e.metadata)
      expect(bufferingEvents).toEqual([
        { type: 'metadata', replaySafe: true, metadata: { providerSafetyBuffering: true } },
        { type: 'metadata', replaySafe: true, metadata: { providerSafetyBuffering: null } },
      ])
      expect(events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('Buffered answer.')
      expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })

      // Non-object / false / null top-level safety_buffering must not emit buffering metadata.
      const ignoredFixture = createCodexResponsesFixture({
        reply: () => [
          { type: 'response.created', response: { id: 'resp-nobuf' }, safety_buffering: null },
          {
            type: 'response.metadata',
            safety_buffering: false,
            metadata: { type: 'safety_buffering', use_cases: ['cyber'], reasons: ['user_risk'] },
          },
          { type: 'response.in_progress', response: { id: 'resp-nobuf' }, safety_buffering: { use_cases: ['cyber'] } },
          textDelta('Plain.'),
          { type: 'response.output_text.done', item_id: 'msg', text: 'Plain.' },
          { type: 'response.output_item.done', output_index: 0, item: message('Plain.') },
          { type: 'response.completed', response: { id: 'resp-nobuf' } },
        ],
      })
      disposals.push(ignoredFixture.close)
      const ignoredEvents = await collectModelEvents(ignoredFixture.model.stream(modelRequest()))
      expect(ignoredEvents.filter(e => e.type === 'metadata' && 'providerSafetyBuffering' in e.metadata)).toEqual([])
      expect(ignoredEvents.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
    },
  )
})
