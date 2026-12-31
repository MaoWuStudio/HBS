// SPDX-License-Identifier: MPL-2.0
import { createHarnessCore, type HarnessModelEvent } from '@hongbaoshu/harness-core'
import { defaultsOpenAIReasoningSummaryToNone } from '@shared/providers/capabilities/openai'
import { FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE } from '@shared/providers/provider-context-window-error'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { ProviderConfig } from '../../ai/types'
import { readProviderRequestFailure } from '../protocol/provider-request-failure'
import { projectStoredResponsesMetadata } from '../protocol/provider-hosted-activity-projection'
import { defineHarnessModelContractTests } from '../test-support'
import {
  createResponsesHarnessModelRequest,
  type ResponsesHarnessModelTransport,
} from './harness-model'
import { markResponsesLocalControlEvent } from './local-control-event'
import {
  CONFIG,
  FINAL_OUTPUT,
  assistantMessageOutput,
  collectModelEvents,
  completedEvent,
  completedResponse,
  createModelWithTransport,
  createTestProviderConfig,
  createTestToolResultMessage,
  failedEvent,
  functionCallOutput,
  immediateStream,
  modelRequest,
  outputTextDeltaEvent,
  outputTextDoneEvent,
  text,
  userTextMessage,
  wireEvent,
} from './test-support/responses-harness-fixture'

afterEach(() => {
  vi.useRealTimers()
})

defineHarnessModelContractTests({
  name: 'OpenAI Responses',
  createRequest: (overrides) => modelRequest(overrides),
  createTextModel: (value) => createModelWithTransport({
    stream: async () => immediateStream([outputTextDeltaEvent(value), outputTextDoneEvent(value), completedEvent([], { id: 'resp-contract-text' })]),
  }).model,
  createAbortedModel() {
    const transport: ResponsesHarnessModelTransport = { stream: vi.fn(async () => immediateStream([])) }
    const fixture = createModelWithTransport(transport)
    return {
      model: fixture.model,
      assertNotDispatched: () => { expect(transport.stream).not.toHaveBeenCalled() },
      assertCleanedUp: () => { expect(fixture.unregister).toHaveBeenCalledOnce() },
    }
  },
  createStructuredOutputModel(jsonText) {
    return {
      model: createModelWithTransport({
        stream: async () => immediateStream([outputTextDeltaEvent(jsonText), outputTextDoneEvent(jsonText), completedEvent([], { id: 'resp-contract-structured' })]),
      }).model,
      assertSuccessEvents(events) {
        expect(events.map((event) => event.type)).toEqual([
          'text_delta',
          'final_output',
          'provider_continuation',
          'metadata',
          'done',
        ])
      },
    }
  },
  createContextOverflowModel() {
    return {
      model: createModelWithTransport({
        async stream() {
          throw { status: 400, error: { code: 'context_length_exceeded', max_input_tokens: 131_072, input_tokens: 140_000 } }
        },
      }).model,
      assertError(_errorEvent, events) {
        expect(events).toEqual([{
          type: 'error',
          code: 'xai_context_window_exceeded',
          message: FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE,
          retryable: false,
          failure: { kind: 'context_window_exceeded' },
        }])
      },
    }
  },
  createRateLimitModel(secret) {
    const providerError = Object.assign(new Error(`secret upstream body ${secret}`), { status: 429 })
    return {
      model: createModelWithTransport({
        stream: async () => ({ async *[Symbol.asyncIterator]() { throw providerError } }),
      }).model,
      assertError(_errorEvent, events) {
        expect(events).toEqual([{
          type: 'error',
          code: 'xai_http_429',
          message: 'xAI could not complete the model sampling request.',
          retryable: true,
        }])
        expect(JSON.stringify(events)).not.toContain('secret upstream body')
      },
    }
  },
  createIdleStreamModel() {
    let observedSignal: AbortSignal | undefined
    const fixture = createModelWithTransport({
      async stream(_request, options) {
        observedSignal = options.signal
        return { async *[Symbol.asyncIterator]() { await new Promise<never>(() => undefined) } }
      },
    }, () => createTestProviderConfig({ ...CONFIG, streamIdleTimeoutMs: 10 }))
    return {
      model: fixture.model,
      timeoutMs: 10,
      assertError(_errorEvent, events) {
        expect(events).toEqual([{
          type: 'error',
          code: 'xai_stream_idle_timeout',
          message: 'xAI Responses provider stream exceeded its idle timeout.',
          retryable: true,
        }])
      },
      assertAborted: () => { expect(observedSignal?.aborted).toBe(true) },
      assertCleanedUp: () => { expect(fixture.unregister).toHaveBeenCalledOnce() },
    }
  },
  createToolLoopModel() {
    const wireRequests: Array<Record<string, unknown>> = []
    return {
      model: createModelWithTransport({
        async stream(request) {
          wireRequests.push(request as unknown as Record<string, unknown>)
          return wireRequests.length === 1
            ? immediateStream([completedEvent([functionCallOutput('item-1', 'call-1', 'read', '{"path":"notes.txt"}')], { id: 'resp-contract-tool-1' })])
            : immediateStream([outputTextDoneEvent('Done after reading file'), completedEvent([], { id: 'resp-contract-tool-2' })])
        },
      }).model,
      toolName: 'read',
      expectedToolOutput: 'contract-file-contents',
      expectedFinalText: 'Done after reading file',
      expectedToolCallIds: ['call-1'],
      assertRequests() {
        expect(wireRequests).toHaveLength(2)
        const secondInput = wireRequests[1]!.input as readonly Record<string, unknown>[]
        expect(secondInput).toEqual(expect.arrayContaining([
          expect.objectContaining({
            type: 'function_call_output',
            call_id: 'call-1',
            output: 'contract-file-contents',
          }),
        ]))
      },
    }
  },
})

describe('Responses streaming deltas, usage, metadata, and capabilities', () => {
  it.each([
    ['glm-5-4-261123', 'resp_02A-9', 'summary'],
    ['glm-5-4-261123', 'resp_03A-9', 'content'],
    ['deepseek-v4-1-flash-261214', 'opaque.id:9', 'both'],
    ['deepseek-v4-1-flash-economy-261214', 'resp_03B-1', 'partial'],
  ])('reads Ark reasoning once and preserves the complete response ID (%s, %s, %s)', async (modelId, id, mode) => {
    const item = {
      type: 'reasoning', id: 'rs-1',
      ...(['summary', 'both'].includes(mode) && { summary: [{ type: 'summary_text', text: 'Check.' }] }),
      ...(mode !== 'summary' && { content: [{ type: 'reasoning_text', text: 'Check.' }] }),
    }
    const { model } = createModelWithTransport({
      stream: async () => immediateStream([
        ...(mode === 'partial' ? [wireEvent({ type: 'response.reasoning_summary_text.delta',
          output_index: 0, summary_index: 0, item_id: 'rs-1', delta: 'Che' })] : []),
        completedEvent([item, assistantMessageOutput('Answer.')], { id, model: modelId }),
      ]),
    }, () => createTestProviderConfig({ provider: 'volcengine', model: modelId }))
    const events = await collectModelEvents(model.stream(modelRequest({ modelId })))
    expect(events.flatMap(event => event.type === 'reasoning_delta' ? [event.delta] : []).join('')).toBe('Check.')
    expect(events).toContainEqual(expect.objectContaining({ type: 'metadata', metadata: expect.objectContaining({ providerRequestId: id }) }))
    expect(events).toContainEqual({ type: 'text_delta', delta: 'Answer.' })
  })

  it.each(['length', 'max_output_tokens'])('stops Ark on %s without executing partial tools', async reason => {
    const modelId = 'deepseek-v4-1-flash-261214'
    const { model } = createModelWithTransport({
      stream: async () => immediateStream([wireEvent({
        type: 'response.incomplete', response: completedResponse([
          { type: 'reasoning', id: 'rs-1', content: [{ type: 'reasoning_text', text: 'Check.' }] },
          assistantMessageOutput('Partial'), functionCallOutput('fc-1', 'call-1', 'read', '{'),
        ], { model: modelId, status: 'incomplete', incomplete_details: { reason } }),
      })]),
    }, () => createTestProviderConfig({ provider: 'volcengine', model: modelId }))
    const events = await collectModelEvents(model.stream(modelRequest({ modelId })))
    expect(events).toContainEqual({ type: 'reasoning_delta', delta: 'Check.' })
    expect(events).toContainEqual(expect.objectContaining({ type: 'done', finishReason: 'length' }))
    expect(events.some(event => event.type === 'tool_call')).toBe(false)
  })

  it.each([
    { output: [] },
    { output: [{ type: 'reasoning', id: 'rs-partial', summary: [], encrypted_content: 'keep-me' }] },
  ])('keeps streamed assistant content when terminal output omits its message', async ({ output }) => {
    const transport = {
      stream: vi.fn<ResponsesHarnessModelTransport['stream']>(async () => immediateStream([
        outputTextDeltaEvent('visible answer'),
        completedEvent(output),
      ])),
    }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(modelRequest()))
    const continuation = events.find((event) => event.type === 'provider_continuation')
    if (continuation?.type !== 'provider_continuation') throw new Error('Missing continuation')
    const assistant = JSON.parse(JSON.stringify({ role: 'assistant', content: [text('visible answer')], providerContinuation: continuation.continuation }))
    const wire = createResponsesHarnessModelRequest(CONFIG, modelRequest({
      messages: [modelRequest().messages[0]!, assistant, userTextMessage('Continue')],
    }))
    expect(JSON.stringify(wire.input).match(/visible answer/gu)).toHaveLength(1)
    if (output.length) expect(JSON.stringify(wire.input)).toContain('keep-me')
  })

  it.each([
    ['xiaomi_mimo', 'mimo-v2.6-pro', 'non_streaming', 'high'],
    ['xiaomi_mimo', 'mimo-v2.6-pro', 'non_streaming', undefined],
    ['xiaomi_mimo', 'mimo-v2.6-pro', 'streaming', 'high'],
    ['deepseek', 'deepseek-flash', 'non_streaming', 'high'],
    ['deepseek', 'deepseek-v4-pro', 'non_streaming', undefined],
    ['deepseek', 'deepseek-v4-flash', 'streaming', 'high'],
  ] as const)('shows %s %s reasoning once and retains the native tool continuation (%s, %s)', async (provider, modelId, requestMode, effort) => {
    const config = createTestProviderConfig({ provider, model: modelId, requestMode })
    const output = [
      { type: 'reasoning', id: 'rs-1', status: 'completed', content: [{ type: 'reasoning_text', text: 'Check.' }] },
      assistantMessageOutput('Reading.'),
      functionCallOutput('fc-1', 'call-1', 'read', '{}'),
    ]
    const part = { item_id: 'rs-1', output_index: 0, content_index: 0 }
    const { model } = createModelWithTransport({
      stream: async () => immediateStream([
        ...(requestMode === 'streaming' ? [
          wireEvent({ ...part, type: 'response.reasoning_text.delta', delta: 'Check.' }),
          wireEvent({ ...part, type: 'response.reasoning_text.done', text: 'Check.' }),
        ] : []),
        completedEvent(output, { model: modelId }),
      ]),
    }, () => config)
    const request = modelRequest({ modelId, reasoning: effort ? { enabled: true, effort } : undefined })
    const events = await collectModelEvents(model.stream(request))
    expect(events.filter(event => event.type === 'reasoning_delta')).toEqual([{ type: 'reasoning_delta', delta: 'Check.' }])
    expect(events).toContainEqual({ type: 'text_delta', delta: 'Reading.' })
    const continuation = events.find(event => event.type === 'provider_continuation')
    const call = events.find(event => event.type === 'tool_call')
    if (!continuation || !call) throw new Error('Missing native tool continuation')
    const wire = createResponsesHarnessModelRequest(config, {
      ...request,
      messages: [
        request.messages[0]!,
        { role: 'assistant', content: [text('Reading.')], toolCalls: [call.call], providerContinuation: continuation.continuation },
        createTestToolResultMessage(call.call, 'file contents'),
      ],
    })
    expect(wire.input.slice(1, 4)).toEqual(output)
  })

  it.each([
    [{ provider: 'xiaomi_mimo', model: 'mimo-v2.6-pro' }, 'none'],
    [{ provider: 'xiaomi_mimo', model: 'mimo-v2.6-pro', baseUrl: 'https://relay.example/v1' }, 'high'],
    [{ provider: 'xiaomi_mimo', model: 'mimo-v2.6-pro', protocolAdapterId: 'custom-adapter' }, 'high'],
    [{ provider: 'xiaomi_mimo', model: 'unknown' }, 'high'],
    [{ provider: 'volcengine', model: 'glm-5-4-261123', baseUrl: 'https://relay.example/v1' }, 'high'],
    [{ provider: 'volcengine', model: 'glm-5-4-261123', protocolAdapterId: 'custom' }, 'high'],
    [{ provider: 'volcengine', model: 'other' }, 'high'],
    [{ provider: 'deepseek', model: 'deepseek-v4-1-flash-261214' }, 'high'],
    [{ provider: 'deepseek', model: 'deepseek-flash' }, 'none'],
    [{ provider: 'deepseek', model: 'deepseek-flash', baseUrl: 'https://relay.example/v1' }, 'high'],
    [{ provider: 'deepseek', model: 'deepseek-flash', protocolAdapterId: 'custom' }, 'high'],
    [{ provider: 'zhipuai', model: 'glm-5-4-261123' }, 'high'],
    [{ provider: 'openai', model: 'gpt-5.6' }, 'high'],
  ] as const)('keeps terminal-only reasoning private outside supported routes (%j, %s)', async (route, effort) => {
    const { model } = createModelWithTransport({
      stream: async () => immediateStream([completedEvent([
        { type: 'reasoning', id: 'rs-1', content: [{ type: 'reasoning_text', text: 'Private.' }] },
        assistantMessageOutput('Answer.'),
      ], { model: route.model })]),
    }, () => createTestProviderConfig(route))
    const request = modelRequest({ modelId: route.model, reasoning: { enabled: effort !== 'none', effort } })
    const events = await collectModelEvents(model.stream(request))
    expect(events).toContainEqual({ type: 'text_delta', delta: 'Answer.' })
    expect(events.some(event => event.type === 'reasoning_delta')).toBe(false)
  })

  it.each(['xai', 'openai'])('retains %s native reasoning and ordered outputs through serialized tool continuation', async (provider) => {
    const config = createTestProviderConfig({ provider, model: provider === 'openai' ? 'gpt-5.6-sol' : CONFIG.model })
    const output = [
      { type: 'reasoning', id: 'rs-1', summary: [{ type: 'summary_text', text: 'First.' }, { type: 'summary_text', text: 'Next.' }], encrypted_content: 'opaque-encrypted-state' },
      assistantMessageOutput('Checking.', { id: 'msg-1' }),
      functionCallOutput('fc-1', 'call-1', 'read', '{"path":"README.md"}'),
    ]
    const transport = {
      stream: vi.fn<ResponsesHarnessModelTransport['stream']>(async () => immediateStream([
        wireEvent({ type: 'response.reasoning_summary_text.delta', item_id: 'rs-1', output_index: 0, summary_index: 0, delta: 'First' }),
        wireEvent({ type: 'response.reasoning_summary_text.done', item_id: 'rs-1', output_index: 0, summary_index: 0, text: 'First.' }),
        wireEvent({ type: 'response.reasoning_summary_text.done', item_id: 'rs-1', output_index: 0, summary_index: 1, text: 'Next.' }),
        wireEvent({ type: 'response.output_item.added', output_index: 2, item: functionCallOutput('fc-1', 'call-1', 'read', '') }),
        wireEvent({ type: 'response.function_call_arguments.delta', item_id: 'fc-1', delta: '{"path":' }),
        wireEvent({ type: 'response.function_call_arguments.delta', item_id: 'fc-1', delta: '"README.md"}' }),
        completedEvent(output, { model: config.model }),
      ])),
    }
    const events = await collectModelEvents(createModelWithTransport(transport, () => config).model.stream(modelRequest({ modelId: config.model })))
    expect(events.filter((event) => event.type === 'reasoning_delta')).toEqual([
      { type: 'reasoning_delta', delta: 'First' },
      { type: 'reasoning_delta', delta: '.' },
      { type: 'reasoning_delta', delta: 'Next.' },
    ])
    expect(events.filter((event) => event.type === 'tool_call_delta')).toEqual([
      { type: 'tool_call_delta', callId: 'call-1', name: 'read', argumentsDelta: '' },
      { type: 'tool_call_delta', callId: 'call-1', name: 'read', argumentsDelta: '{"path":' },
      { type: 'tool_call_delta', callId: 'call-1', name: 'read', argumentsDelta: '"README.md"}' },
    ])
    const continuation = events.find((event) => event.type === 'provider_continuation')
    const call = events.find((event) => event.type === 'tool_call')
    if (continuation?.type !== 'provider_continuation' || call?.type !== 'tool_call') throw new Error('Missing completed turn')
    const assistant = JSON.parse(JSON.stringify({
      role: 'assistant', content: [text('Checking.')], toolCalls: [call.call], providerContinuation: continuation.continuation,
    }))
    const replay = modelRequest({
      modelId: config.model,
      messages: [modelRequest().messages[0]!, assistant, createTestToolResultMessage(call.call, 'file contents')],
    })
    const wire = createResponsesHarnessModelRequest(config, replay)
    expect(Array.isArray(wire.input) && wire.input.slice(1, 4)).toEqual(output)
    expect(Array.isArray(wire.input) && wire.input[4]).toMatchObject({ type: 'function_call_output', call_id: 'call-1' })
    const switched = createResponsesHarnessModelRequest(createTestProviderConfig({ ...config, baseUrl: 'https://other.example' }), replay)
    expect(JSON.stringify(switched.input)).not.toContain('opaque-encrypted-state')
    expect(switched.input).toContainEqual({ role: 'assistant', content: 'Checking.' })
    expect(JSON.stringify(events.filter((event) => event.type === 'reasoning_delta' || event.type === 'text_delta')))
      .not.toContain('opaque-encrypted-state')
  })

  it.each(['openai', 'openai-codex'])('converts %s part-relative code points in live and restored URL citations', async provider => {
    const model = 'gpt-6.1-terra'
    const config = createTestProviderConfig({ provider, model })
    const output = [{
      type: 'message', id: 'msg-cited', role: 'assistant', status: 'completed',
      content: [
        { type: 'output_text', text: '🖼图', annotations: [] },
        { type: 'output_text', text: '🌏资料。', annotations: [
          { type: 'url_citation', start_index: 1, end_index: 3, title: '来源', url: 'https://cite.example/' },
          { type: 'url_citation', start_index: 3, end_index: 5, title: '越界', url: 'https://bad.example/' },
        ] },
      ],
    }]
    const fixture = createModelWithTransport({ stream: async () => immediateStream([completedEvent(output, { model })]) }, () => config)
    const events = await collectModelEvents(fixture.model.stream(modelRequest({ modelId: model })))
    const citations = { contentLength: '🖼图🌏资料。'.length, citations: [{ offset: '🖼图🌏资料'.length, source: { url: 'https://cite.example/' } }] }
    expect(events.find(event => event.type === 'metadata' && event.metadata.providerWebCitations))
      .toMatchObject({ metadata: { providerWebCitations: citations } })
    const receipt = events.find(event => event.type === 'provider_continuation')
    expect(projectStoredResponsesMetadata(receipt?.continuation, 'msg-cited', '🖼图🌏资料。', false))
      .toMatchObject({ providerWebCitations: citations })
  })

  it.each(['openai', 'openai-codex'])('uses only reported image compression on the original %s route', async provider => {
    const model = 'gpt-6.1-terra'
    const config = createTestProviderConfig({ provider, model })
    const initial = modelRequest({ modelId: model, messages: [userTextMessage('a')] })
    for (const value of ['enabled', 'disabled', 'auto', undefined]) {
      const fixture = createModelWithTransport({
        stream: async () => immediateStream([completedEvent([assistantMessageOutput('OK')], {
          model, ...(value && { image: { context_compression: value } }),
        })]),
      }, () => config)
      const events = await collectModelEvents(fixture.model.stream(initial))
      const receipt = events.find(event => event.type === 'provider_continuation')
      expect(receipt).toBeDefined()
      if (provider === 'openai-codex') {
        expect(receipt!.continuation.data).not.toHaveProperty('imageContextCompression')
      }
      const replay = modelRequest({ modelId: model, messages: [
        ...initial.messages, { role: 'assistant', content: [text('OK')], providerContinuation: receipt!.continuation }, userTextMessage('b'),
      ] })
      expect(createResponsesHarnessModelRequest(config, replay).image).toEqual(
        provider === 'openai' && (value === 'enabled' || value === 'disabled') ? { context_compression: value } : undefined)
      expect(createResponsesHarnessModelRequest({ ...config, baseUrl: 'https://gateway.example/v1' }, replay).image).toBeUndefined()
      expect(createResponsesHarnessModelRequest({ ...config, model: 'gpt-5.5' }, { ...replay, modelId: 'gpt-5.5' }).image).toBeUndefined()
    }
  })

  it('does not fill top_p for reasoning models even when the configured value is 1', () => {
    const model = 'gpt-6.1-terra'
    const config = createTestProviderConfig({ provider: 'openai', model, topP: 1 })
    const wire = createResponsesHarnessModelRequest(config, modelRequest({ modelId: model, reasoning: { enabled: true, effort: 'high' } }))
    expect(wire.reasoning?.effort).toBe('high')
    expect(wire).not.toHaveProperty('top_p')
  })

  it('emits actual Responses URL annotations as native citation metadata', async () => {
    const fixture = createModelWithTransport({
      stream: async () => immediateStream([completedEvent([{
        type: 'message', id: 'msg-cited', role: 'assistant', status: 'completed',
        content: [{
          type: 'output_text', text: 'A cited claim.',
          annotations: [{ type: 'url_citation', start_index: 0, end_index: 14, title: 'Source', url: 'https://source.example/?q=1#part' }],
        }],
      }])]),
    })
    const events = await collectModelEvents(fixture.model.stream(modelRequest()))
    expect(events.find((event) => event.type === 'metadata')).toMatchObject({
      metadata: {
        providerWebCitations: {
          schemaVersion: 1, contentLength: 14,
          citations: [{ offset: 14, source: { url: 'https://source.example/?q=1#part', title: 'Source' } }],
        },
      },
    })
  })

  it('updates structured-output capabilities with the latest pinned config', async () => {
    let config: Readonly<ProviderConfig> = CONFIG
    const transport: ResponsesHarnessModelTransport = { stream: vi.fn(async () => immediateStream([])) }
    const fixture = createModelWithTransport(transport, () => config)

    for (const next of [
      CONFIG,
      createTestProviderConfig({ ...CONFIG, baseUrl: 'https://xai-compatible.example/v1' }),
      createTestProviderConfig({ ...CONFIG, model: 'grok-unknown' }),
      createTestProviderConfig({ ...CONFIG, model: 'grok-4.6' }),
    ]) {
      config = next
      expect(fixture.model.capabilities).toEqual({ toolCalls: true, reasoning: true, finalOutputJsonSchema: true })
    }

    config = createTestProviderConfig({ ...CONFIG, finalOutputJsonSchemaCapabilityOverride: false })
    expect(fixture.model.capabilities).toEqual({ toolCalls: true, reasoning: true })
    await expect(collectModelEvents(fixture.model.stream(modelRequest({ finalOutput: FINAL_OUTPUT })))).resolves.toEqual([{
      type: 'error',
      code: 'xai_harness_request_invalid',
      message: expect.stringContaining('Invalid Harness Core xAI Responses projection at finalOutput:'),
      retryable: false,
    }])
    expect(transport.stream).not.toHaveBeenCalled()
  })

  it('streams deltas, emits bounded usage, and performs one no-retry request', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const transport: ResponsesHarnessModelTransport = {
      stream: vi.fn(async () => ({
        async *[Symbol.asyncIterator]() {
          yield wireEvent({ type: 'response.reasoning_summary_text.delta', item_id: 'reasoning-1', output_index: 0, summary_index: 0, delta: 'Checked ', sequence_number: 0 })
          yield outputTextDeltaEvent('live', { output_index: 1, sequence_number: 1 })
          await gate
          yield completedEvent([], {
            id: 'resp-live',
            usage: { input_tokens: 20, input_tokens_details: { cached_tokens: 8 }, output_tokens: 7, total_tokens: 27 },
          })
        },
      })),
    }
    const fixture = createModelWithTransport(transport)
    const iterator = fixture.model.stream(modelRequest())[Symbol.asyncIterator]()

    await expect(iterator.next()).resolves.toEqual({ done: false, value: { type: 'reasoning_delta', delta: 'Checked ' } })
    await expect(iterator.next()).resolves.toEqual({ done: false, value: { type: 'text_delta', delta: 'live' } })
    expect(transport.stream).toHaveBeenCalledOnce()
    expect(vi.mocked(transport.stream).mock.calls[0]?.[1]).toEqual(expect.objectContaining({ maxRetries: 0 }))
    release()
    const remaining: HarnessModelEvent[] = []
    for (;;) {
      const next = await iterator.next()
      if (next.done) break
      remaining.push(next.value)
    }

    expect(remaining).toEqual([
      { type: 'usage', final: true, usage: { inputTokens: 20, outputTokens: 7, cachedInputTokens: 8, totalTokens: 27 } },
      expect.objectContaining({ type: 'provider_continuation' }),
      { type: 'metadata', metadata: expect.objectContaining({ provider: 'xai', providerRequestId: 'resp-live' }) },
      { type: 'done', finishReason: 'stop' },
    ])
    expect(fixture.unregister).toHaveBeenCalledOnce()
  })

  it.each([undefined, null, 0])('keeps a native cached count of %s distinct from missing usage', async (cachedTokens) => {
    const transport: ResponsesHarnessModelTransport = {
      stream: async () => immediateStream([completedEvent([], {
        id: 'native-usage-response',
        usage: {
          input_tokens: null, output_tokens: 4,
          ...(cachedTokens === undefined ? {} : { input_tokens_details: { cached_tokens: cachedTokens } }),
        },
      })]),
    }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(modelRequest()))
    const observation = events.find((event) => event.type === 'metadata')
    expect(observation).toMatchObject({
      type: 'metadata',
      metadata: {
        providerNativeUsage: {
          source: 'response.usage', responseId: 'native-usage-response', output_tokens: 4,
          ...(cachedTokens === 0 ? { input_tokens_details: { cached_tokens: 0 } } : {}),
        },
      },
    })
    if (observation?.type !== 'metadata') throw new Error('Expected terminal metadata.')
    expect(observation.metadata.providerNativeUsage).not.toHaveProperty('input_tokens')
    if (cachedTokens !== 0) expect(observation.metadata.providerNativeUsage).not.toHaveProperty('input_tokens_details')
  })

  it.each(['gpt-5.6', 'gpt-5.6-terra', 'gpt-6-luna', 'gpt-6.1-terra-2026-10-20', 'gpt-6.2-sol', 'gpt-6.3-astra'])(
    'compares only completed official %s responses for the same session, credential and endpoint', async modelId => {
      let config = createTestProviderConfig({ provider: 'openai', model: modelId, apiKey: 'fixture-a', credentialIdentity: 'a' })
      const requests: Parameters<ResponsesHarnessModelTransport['stream']>[0][] = []
      const { model } = createModelWithTransport({
        async stream(body) {
          const id = 'resp_' + requests.push(body)
          return immediateStream([completedEvent([assistantMessageOutput('OK')], { id, model: body.model })])
        },
      }, () => config)
      const sample = async (sessionId = 'session', selected = modelId) => {
        const events = await collectModelEvents(model.stream(modelRequest({ sessionId, modelId: selected })))
        expect(events.at(-1)).toMatchObject({ type: 'done' })
        return requests.at(-1)?.prompt_cache_options?.comparison_response_id
      }
      expect(await sample()).toBeUndefined()
      expect(await sample()).toBe('resp_1')
      expect(await sample('other')).toBeUndefined()
      config = { ...config, apiKey: 'fixture-b', credentialIdentity: 'b' }
      expect(await sample('other')).toBeUndefined()
      config = { ...config, baseUrl: 'https://eu.api.openai.com/v1' }
      expect(await sample('other')).toBeUndefined()
      expect(await sample('other')).toBe('resp_5')
      expect(await sample('other', 'gpt-6-astra')).toBeUndefined()
    },
  )

  it.each<ProviderConfig>([
    { provider: 'openai', model: 'gpt-5.5' },
    { provider: 'openai', model: 'gpt-6.1-terra', baseUrl: 'https://relay.example/v1' },
    { provider: 'openai', model: 'gpt-6.1-terra', protocolAdapterId: 'adapter' },
    { provider: 'openai-codex', model: 'gpt-6.1-terra' },
  ])('never sends a diagnostic ID on unsupported routes ($provider $model $baseUrl)', async config => {
    const requests: Parameters<ResponsesHarnessModelTransport['stream']>[0][] = []
    const { model } = createModelWithTransport({
      async stream(body) {
        requests.push(body)
        return immediateStream([completedEvent([assistantMessageOutput('OK')], { id: 'resp_fixture', model: body.model })])
      },
    }, () => config)
    for (let i = 0; i < 2; i++) await collectModelEvents(model.stream(modelRequest({ modelId: config.model })))
    expect(requests).toHaveLength(2)
    expect(requests[1]?.prompt_cache_options?.comparison_response_id).toBeUndefined()
  })

  it('retains native response counters independently of normalized usage for each Core sampling', async () => {
    let sampling = 0
    const normalized: HarnessModelEvent[] = []
    const requestIds: (string | undefined)[] = []
    const requests: Parameters<ResponsesHarnessModelTransport['stream']>[0][] = []
    const transport: ResponsesHarnessModelTransport = {
      async stream(request) {
        requests.push(request)
        sampling += 1
        return immediateStream([completedEvent(
          sampling === 1 ? [functionCallOutput('read-item', 'read-call', 'read', '{}')] : [],
          {
            id: `native-response-${sampling}`,
            usage: sampling === 1
              ? { input_tokens: 100, input_tokens_details: { cached_tokens: 20 }, output_tokens: 10, total_tokens: 110, private_detail: 'DO NOT RETAIN' }
              : { input_tokens: 200, input_tokens_details: { cached_tokens: 150 }, output_tokens: 5, total_tokens: 205, private_detail: 'DO NOT RETAIN' },
          },
        )])
      },
    }
    const adapter = createModelWithTransport(transport).model
    const core = createHarnessCore({
      model: {
        async *stream(request) {
          requestIds.push(request.requestId)
          for await (const event of adapter.stream(request)) {
            if (event.type === 'usage') normalized.push(event)
            yield event
          }
        },
      },
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute: () => ({ status: 'completed', content: [text('Observed.')] }) }],
    })
    const events = []
    for await (const event of core.runTurn({ sessionId: 'native-usage-observation', message: [text('Inspect once.')], automaticTokenCompaction: false })) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(normalized).toEqual([
      { type: 'usage', final: true, usage: { inputTokens: 100, cachedInputTokens: 20, outputTokens: 10, totalTokens: 110 } },
      { type: 'usage', final: true, usage: { inputTokens: 200, cachedInputTokens: 150, outputTokens: 5, totalTokens: 205 } },
    ])
    const session = await core.getSession('native-usage-observation')
    const observations = session!.messages.flatMap((message) => message.modelMetadata ?? []).filter((metadata) => metadata.providerNativeUsage !== undefined)
    expect(observations.map((metadata) => ({ id: metadata.providerRequestId, usage: metadata.providerNativeUsage }))).toEqual([
      { id: 'native-response-1', usage: { source: 'response.usage', responseId: 'native-response-1', hostRequestId: requestIds[0], input_tokens: 100, input_tokens_details: { cached_tokens: 20 }, output_tokens: 10 } },
      { id: 'native-response-2', usage: { source: 'response.usage', responseId: 'native-response-2', hostRequestId: requestIds[1], input_tokens: 200, input_tokens_details: { cached_tokens: 150 }, output_tokens: 5 } },
    ])
    expect(requestIds.every((id) => typeof id === 'string' && id.length > 0)).toBe(true)
    expect(new Set(requestIds).size).toBe(2)
    expect(JSON.stringify(observations)).not.toContain('DO NOT RETAIN')
    expect(JSON.stringify(observations)).not.toContain('private_detail')
    for (const field of ['providerNativeUsage', 'hostRequestId', 'response.usage']) {
      expect(JSON.stringify(requests[1])).not.toContain(field)
    }
  })
})

describe('Responses reasoning effort clamping', () => {
  it.each([
    ['xai', 'grok-4-fast-non-reasoning'],
    ['xai', 'grok-3'],
  ] as const)('omits reasoning and encrypted_content include even when Core requests reasoning on non-reasoning %s/%s', (provider, model) => {
    const wire = createResponsesHarnessModelRequest(
      createTestProviderConfig({ provider, model }),
      modelRequest({ modelId: model, reasoning: { enabled: true, effort: 'high', summary: 'auto' } }),
    )
    expect(wire).not.toHaveProperty('reasoning')
    expect(wire).not.toHaveProperty('include')
  })

  it.each(['grok-4.5', 'grok-4.6'])('retains encrypted replay on %s when reasoning is off or enabled', (modelId) => {
    const config = createTestProviderConfig({ provider: 'xai', model: modelId })
    const disabled = createResponsesHarnessModelRequest(config, modelRequest({ modelId, reasoning: { enabled: false, effort: 'none', summary: 'none' } }))
    expect(disabled.reasoning?.effort).toBe('low')
    expect(disabled.include).toEqual(['reasoning.encrypted_content'])
    expect(createResponsesHarnessModelRequest(config, modelRequest({ modelId, reasoning: { enabled: true, effort: 'medium', summary: 'auto' } })).include)
      .toEqual(['reasoning.encrypted_content'])
  })

  it.each([
    ['gpt-5', 'none', 'minimal', undefined],
    ['gpt-5-mini-2025-08-07', 'max', 'high', undefined],
    ['gpt-5.2', 'none', 'none', 0.3],
    ['gpt-5.4-2026-03-05', 'high', 'high', undefined],
    ['gpt-5.4-pro', 'low', 'medium', undefined],
    ['gpt-4.1', 'high', undefined, 0.3],
    ['gpt-5.5', 'max', 'xhigh', undefined],
    ['gpt-5.5-2026-04-23', 'none', 'none', 0.3],
    ['gpt-5.6-terra', 'high', 'high', undefined],
    ['gpt-5.6-sol', 'none', 'none', 0.3],
    ['gpt-6-astra', 'none', 'low', undefined],
    ['gpt-6.1-sol', 'none', 'low', undefined],
    ['gpt-6.1-sol', 'minimal', 'low', undefined],
    ['gpt-6.2-sol', 'none', 'low', undefined],
    ['gpt-6.2-astra', 'none', 'low', undefined],
    ['gpt-6.3-astra', 'none', 'low', undefined],
    ['gpt-6.3-astra', 'minimal', 'low', undefined],
    ['gpt-6.1-terra', 'none', 'none', 0.3],
    ['gpt-6-sol', 'none', 'none', 0.3],
    ['gpt-6-luna', 'none', 'none', 0.3],
    ['gpt-6-luna', 'low', 'low', undefined],
    ['gpt-6-future', 'high', 'high', undefined],
    ['gpt-future-custom', 'high', 'high', 0.3],
  ] as const)('projects OpenAI reasoning effort and temperature for %s / %s', (model, effort, wireEffort, temperature) => {
    const wire = createResponsesHarnessModelRequest(
      createTestProviderConfig({ provider: 'openai', model, temperature: 0.3 }),
      modelRequest({ modelId: model, reasoning: { enabled: effort !== 'none', effort, summary: 'auto' } }),
    )
    expect(wire.temperature).toBe(temperature)
    if (wireEffort === undefined) {
      expect(wire.reasoning).toBeUndefined()
      expect(wire.include ?? []).not.toContain('reasoning.encrypted_content')
    } else {
      const expectedSummary = defaultsOpenAIReasoningSummaryToNone(model) ? 'detailed' : 'auto'
      expect(wire.reasoning).toEqual({ effort: wireEffort, summary: expectedSummary })
      expect(wire.include).toEqual(['reasoning.encrypted_content'])
    }
  })

  it('clamps effort:none to low and upgrades summary:auto to detailed on official openai-codex mandatory-reasoning GPT-6 models', () => {
    const wire = createResponsesHarnessModelRequest(
      createTestProviderConfig({ provider: 'openai-codex', model: 'gpt-6.2-sol', baseUrl: 'https://chatgpt.com/backend-api/codex' }),
      modelRequest({ modelId: 'gpt-6.2-sol', reasoning: { enabled: false, effort: 'none', summary: 'auto' } }),
    )
    expect(wire.reasoning).toEqual({ effort: 'low', summary: 'detailed' })
    const concise = createResponsesHarnessModelRequest(
      createTestProviderConfig({ provider: 'openai', model: 'gpt-6.3-astra' }),
      modelRequest({ modelId: 'gpt-6.3-astra', reasoning: { enabled: true, effort: 'high', summary: 'concise' } }),
    )
    expect(concise.reasoning).toEqual({ effort: 'high', summary: 'concise' })
  })

  it('applies the documented regional API contract to a dated snapshot and preserves a relay request', () => {
    const model = 'gpt-6.1-sol-2026-10-20'
    const request = modelRequest({ modelId: model, reasoning: { enabled: false, effort: 'none' } })
    expect(createResponsesHarnessModelRequest(createTestProviderConfig({ provider: 'openai', model, baseUrl: 'https://eu.api.openai.com/v1/' }), request))
      .toMatchObject({ model, reasoning: { effort: 'low' } })
    expect(createResponsesHarnessModelRequest(createTestProviderConfig({ provider: 'openai', model, baseUrl: 'https://relay.example/v1' }), request))
      .toMatchObject({ model, reasoning: { effort: 'none' } })
  })

  it('requests minimal effort and preserves server-forced reasoning when the Core sampling contract disables reasoning', async () => {
    const stream = vi.fn(async (
      _request: Parameters<ResponsesHarnessModelTransport['stream']>[0],
      _options: Parameters<ResponsesHarnessModelTransport['stream']>[1],
    ) => immediateStream([
      wireEvent({ type: 'response.reasoning_summary_text.delta', item_id: 'reasoning-1', output_index: 0, summary_index: 0, delta: 'forced summary', sequence_number: 0 }),
      completedEvent([{ type: 'reasoning', id: 'reasoning-1', summary: [{ type: 'summary_text', text: 'forced summary' }] }], { id: 'resp-no-reasoning' }),
    ]))
    const fixture = createModelWithTransport({ stream })
    expect(fixture.model.capabilities).toEqual({ toolCalls: true, reasoning: true, finalOutputJsonSchema: true })
    const events = await collectModelEvents(fixture.model.stream(modelRequest({
      reasoning: Object.freeze({ enabled: false, effort: 'none', summary: 'none' }),
    })))
    expect(events).toEqual([
      { type: 'reasoning_delta', delta: 'forced summary' },
      expect.objectContaining({ type: 'provider_continuation' }),
      { type: 'metadata', metadata: expect.objectContaining({ provider: 'xai', providerRequestId: 'resp-no-reasoning' }) },
      { type: 'done', finishReason: 'stop' },
    ])
    expect(stream.mock.calls[0]?.[0]).toMatchObject({ reasoning: { effort: 'low' } })
  })
})

describe('Responses structured final_output reconciliation', () => {
  it('uses the shared OpenAI strict-schema projection and restores optional values after final sampling', async () => {
    const transport = {
      stream: vi.fn<ResponsesHarnessModelTransport['stream']>(async () => immediateStream([
        completedEvent([assistantMessageOutput('{"required":"yes","optional":null}', { id: 'msg-schema' })]),
      ])),
    }
    const config = createTestProviderConfig({ provider: 'openai', model: 'gpt-4o' })
    const request = modelRequest({
      modelId: config.model,
      finalOutput: {
        name: 'optional_schema',
        jsonSchema: {
          type: 'object',
          properties: { required: { type: 'string' }, optional: { type: 'string' } },
          required: ['required'],
          additionalProperties: false,
        },
      },
    })
    expect(createResponsesHarnessModelRequest(config, request).text?.format).toMatchObject({
      type: 'json_schema',
      strict: true,
      schema: { required: ['required', 'optional'], properties: { optional: { anyOf: [{ type: 'string' }, { type: 'null' }] } } },
    })
    const events = await collectModelEvents(createModelWithTransport(transport, () => config).model.stream(request))
    expect(events.find((event) => event.type === 'final_output')).toEqual({ type: 'final_output', value: { required: 'yes' } })
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it('rejects structured output when streamed and done text disagree', async () => {
    const events = await collectModelEvents(createModelWithTransport({
      stream: async () => immediateStream([
        outputTextDeltaEvent('{"direction":"left"}'),
        outputTextDoneEvent('{"direction":"right"}'),
        completedEvent([], { id: 'resp-mismatched-done' }),
      ]),
    }).model.stream(modelRequest({ finalOutput: FINAL_OUTPUT })))

    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'xai_harness_final_output_reconciliation_failed', retryable: true })
    expect(events.some((event) => event.type === 'final_output' || event.type === 'done')).toBe(false)
  })

  it.each([
    ['different terminal output', { type: 'output_text', text: '{"direction":"right"}', annotations: [] }],
    ['terminal refusal', { type: 'refusal', refusal: '{"direction":"left"}' }],
  ])('rejects structured output with %s evidence', async (_name, terminalEntry) => {
    const streamed = '{"direction":"left"}'
    const events = await collectModelEvents(createModelWithTransport({
      stream: async () => immediateStream([
        outputTextDeltaEvent(streamed),
        outputTextDoneEvent(streamed),
        completedEvent([{ type: 'message', id: 'message-1', role: 'assistant', status: 'completed', content: [terminalEntry] }], { id: 'resp-terminal-evidence' }),
      ]),
    }).model.stream(modelRequest({ finalOutput: FINAL_OUTPUT })))

    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'xai_harness_final_output_reconciliation_failed', retryable: true })
    expect(events.some((event) => event.type === 'final_output' || event.type === 'done')).toBe(false)
  })

  it.each(['incomplete', 'completed'])('uses completed streamed items for a sparse structured terminal (%s)', async (status) => {
    const output = [
      ...(status === 'completed' ? [{ phase: 'commentary', text: 'Checking.' }] : []),
      { phase: status === 'completed' ? 'final_answer' : undefined, text: '{"direction":"east"}' },
    ]
    const events = output.map(({ phase, text: content }, index) => wireEvent({
      type: 'response.output_item.done',
      output_index: index,
      item: { type: 'message', role: 'assistant', id: `msg-${index}`, status, phase, content: [{ type: 'output_text', text: content }] },
    }))
    events.push(wireEvent({ type: 'response.completed', response: { id: 'resp', status: 'completed' } }))
    const modelId = 'gpt-6.2-sol'
    const { model } = createModelWithTransport(
      { stream: async () => immediateStream(events) },
      () => createTestProviderConfig({ provider: 'openai', model: modelId }),
    )
    const result = await collectModelEvents(model.stream(modelRequest({ modelId, finalOutput: FINAL_OUTPUT })))
    expect(result.some((event) => event.type === 'final_output')).toBe(status === 'completed')
    expect(result.some((event) => event.type === 'error')).toBe(status !== 'completed')
  })

  it.each(['final_answer', undefined])('validates the answer separately from commentary (phase %s)', async (phase) => {
    const output = [
      assistantMessageOutput('Checking.', { id: 'preamble', phase: 'commentary' }),
      assistantMessageOutput('{"direction":"east"}', { id: 'answer', ...(phase ? { phase } : {}) }),
    ]
    const modelId = 'gpt-6.2-sol'
    const { model } = createModelWithTransport(
      { stream: async () => immediateStream([completedEvent(output)]) },
      () => createTestProviderConfig({ provider: 'openai', model: modelId }),
    )
    const events = await collectModelEvents(model.stream(modelRequest({ modelId, finalOutput: FINAL_OUTPUT })))
    expect(events.filter((event) => event.type === 'text_delta').map((event) => event.delta).join('')).toBe('Checking.{"direction":"east"}')
    expect(events).toContainEqual({ type: 'final_output', value: { direction: 'east' } })
  })
})

describe('Responses length and incomplete terminal phases', () => {
  it('does not invent billing data or replace the completed comparison baseline when steering omits usage', async () => {
    const modelId = 'gpt-6.1-terra'
    const bodies: Parameters<ResponsesHarnessModelTransport['stream']>[0][] = []
    const { model } = createModelWithTransport({
      async stream(body) {
        const id = 'resp_' + bodies.push(body)
        if (bodies.length === 2) return immediateStream([wireEvent({
          type: 'response.incomplete', sequence_number: 2,
          response: completedResponse([], { id, model: modelId, status: 'incomplete',
            incomplete_details: { reason: 'steered' }, usage: null, service_tier: null }),
        })])
        return immediateStream([completedEvent([assistantMessageOutput('OK')], { id, model: modelId })])
      },
    }, () => ({ provider: 'openai', model: modelId, apiKey: 'fixture' }))
    const sample = () => collectModelEvents(model.stream(modelRequest({ modelId })))
    await sample()
    const interrupted = await sample()
    expect(interrupted.at(-1)).toMatchObject({ type: 'done', nextAction: 'provider_continuation' })
    expect(interrupted.some(event => event.type === 'usage')).toBe(false)
    const receipt = interrupted.find(event => event.type === 'metadata')?.metadata
    expect(receipt).not.toHaveProperty('openaiCacheDiagnostics')
    expect(receipt?.providerNativeUsage).toMatchObject({ source: 'response', responseId: 'resp_2',
      comparisonResponseId: 'resp_1', incomplete_details: { reason: 'steered' } })
    for (const field of ['input_tokens', 'input_tokens_details', 'service_tier', 'previousResponseId']) {
      expect(receipt?.providerNativeUsage).not.toHaveProperty(field)
    }
    await sample()
    expect(bodies[2]?.prompt_cache_options?.comparison_response_id).toBe('resp_1')
  })

  it('never hands off complete-looking function arguments after a failed terminal response', async () => {
    const call = functionCallOutput('fc-1', 'call-1', 'read', '{"path":"README.md"}')
    const events = await collectModelEvents(createModelWithTransport({
      stream: async () => immediateStream([
        wireEvent({ type: 'response.output_item.added', output_index: 0, item: call }),
        wireEvent({ type: 'response.output_item.done', output_index: 0, item: call }),
        failedEvent({ code: 'server_error', message: 'Interrupted' }, {}, [call]),
      ]),
    }).model.stream(modelRequest()))
    expect(events.some((event) => event.type === 'tool_call')).toBe(false)
    expect(events.some((event) => event.type === 'done' || event.type === 'provider_continuation')).toBe(false)
    expect(events.at(-1)?.type).toBe('error')
  })

  it.each([
    ['max_output_tokens', 'length', 'max_tokens', '{"path":"README.md"}'],
    ['max_output_tokens', 'length', 'max_tokens', '{"path":'],
    ['content_filter', 'content_filter', 'content_filter', '{"path":'],
  ] as const)('settles an incomplete %s response without executing or replaying the tool call (%s, %s, %s)', async (
    reason, finishReason, outcomeReason, argumentsJson,
  ) => {
    const call = functionCallOutput('fc-1', 'call-1', 'read', argumentsJson)
    const transport: ResponsesHarnessModelTransport = {
      stream: async () => immediateStream([
        outputTextDeltaEvent('Checking.'),
        wireEvent({ type: 'response.output_item.added', item: { ...call, arguments: '', status: 'in_progress' }, output_index: 1 }),
        wireEvent({ type: 'response.function_call_arguments.delta', item_id: 'fc-1', output_index: 1, delta: argumentsJson }),
        wireEvent({
          type: 'response.incomplete',
          response: completedResponse([assistantMessageOutput('Checking.'), { ...call, status: 'incomplete' }], {
            status: 'incomplete',
            incomplete_details: { reason },
            usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
          }),
        }),
      ]),
    }
    const executed = vi.fn(() => ({ status: 'completed' as const, content: [] }))
    const core = createHarnessCore({
      model: createModelWithTransport(transport).model,
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: { path: { type: 'string' } } }, execute: executed }],
    })
    const events = []
    for await (const event of core.runTurn({ sessionId: 'output-cutoff', message: [text('Read README.')] })) events.push(event)

    expect(executed).not.toHaveBeenCalled()
    expect(events).toContainEqual(expect.objectContaining({ type: 'usage', usage: expect.objectContaining({ outputTokens: 5 }) }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed', outcome: { status: 'incomplete', reason: outcomeReason, retryable: true } })
    expect((await core.getSession('output-cutoff'))?.messages.at(-1)).toMatchObject({
      role: 'assistant', content: [text('Checking.')], finishReason, modelVisibility: 'history_only',
    })
    expect((await core.getSession('output-cutoff'))?.messages.at(-1)).not.toHaveProperty('providerContinuation')
  })

  it('preserves text-only length completion and omits partial native replay', async () => {
    const response = completedResponse([assistantMessageOutput('Partial answer', { status: 'incomplete' })], {
      status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' },
    })
    const events = await collectModelEvents(createModelWithTransport({
      stream: async () => immediateStream([wireEvent({ type: 'response.incomplete', response })]),
    }).model.stream(modelRequest()))

    expect(events).toContainEqual({ type: 'text_delta', delta: 'Partial answer' })
    expect(events.some((event) => event.type === 'provider_continuation')).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'length', nextAction: 'incomplete', outcome: { reason: 'max_tokens', retryable: true } })
  })

  it('keeps the partial answer and incomplete outcome in the Core session', async () => {
    const terminal = wireEvent({
      type: 'response.incomplete',
      response: completedResponse([], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output_text: 'Partial answer' }),
    })
    const core = createHarnessCore({ model: createModelWithTransport({ stream: async () => immediateStream([terminal]) }).model })
    for await (const _event of core.runTurn({ sessionId: 'cutoff', message: [text('Write')] })) { /* drain */ }
    const session = await core.getSession('cutoff')
    expect(session?.turns.at(-1)).toMatchObject({
      outcome: { status: 'incomplete', reason: 'max_tokens', retryable: true },
      samplingCheckpoint: expect.objectContaining({ requestId: expect.any(String) }),
    })
    expect(session?.messages.at(-1)?.content).toContainEqual(text('Partial answer'))
  })

  it('settles a length-limited response when the transport also reports a pending continuation', async () => {
    const response = completedResponse([], { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, output_text: 'Partial answer' })
    const events = await collectModelEvents(createModelWithTransport({
      stream: async () => immediateStream([wireEvent({ type: 'response.incomplete', response }), markResponsesLocalControlEvent({ type: 'hbs.continuation' })]),
    }).model.stream(modelRequest()))

    expect(events.some((event) => event.type === 'provider_continuation')).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'length', nextAction: 'incomplete', outcome: { reason: 'max_tokens' } })
  })
})

describe('Responses vendor error codes and Retry-After classification', () => {
  it('retains an actionable official API error reason', async () => {
    const events = await collectModelEvents(createModelWithTransport(
      { stream: vi.fn(async () => { throw Object.assign(new Error('This model requires a verified organization.'), { status: 403 }) }) },
      () => createTestProviderConfig({ provider: 'openai', model: 'gpt-5.6-sol' }),
    ).model.stream(modelRequest({ modelId: 'gpt-5.6-sol' })))
    expect(events).toEqual([{ type: 'error', code: 'openai_http_403', message: 'This model requires a verified organization.', retryable: false }])
  })

  it.each(['id', 'late', 'second'])('discards Bailian throttle evidence from a rejected frame (%s)', async kind => {
    const error = { code: 'insufficient_quota', message: 'You exceeded your current quota, please check your plan and billing details.', retry_after_ms: 12000 }
    const events = kind === 'id'
      ? [wireEvent({ type: 'response.created', response: completedResponse([], { id: 'a', status: 'in_progress' }) }), failedEvent(error, { id: 'b' })]
      : [kind === 'late' ? completedEvent([]) : wireEvent({ type: 'error', code: 'bad_request', message: 'first' }),
        wireEvent({ type: 'error', ...error })]
    const config = createTestProviderConfig({ provider: 'qwen', model: 'qwen4-max' })
    const { model } = createModelWithTransport({ stream: async () => immediateStream(events) }, () => config)
    const failure = (await collectModelEvents(model.stream(modelRequest({ modelId: config.model })))).at(-1)!
    expect(failure).toMatchObject({ type: 'error', retryable: false })
    expect(failure).not.toHaveProperty('retryAfterMs')
    expect(readProviderRequestFailure(failure)).toBeUndefined()
  })

  it.each(['failed', 'error', 'throw'])('keeps Bailian token throttling retryable in a %s failure', async kind => {
    const error = { code: 'insufficient_quota', message: 'You exceeded your current quota, please check your plan and billing details.', retry_after_ms: 12000 }
    const config = createTestProviderConfig({ provider: 'qwen', model: 'qwen4-max' })
    const { model } = createModelWithTransport({
      async stream() {
        if (kind === 'throw') throw Object.assign(new Error(error.message), { status: 429, error })
        return immediateStream([kind === 'failed' ? failedEvent(error) : wireEvent({ type: 'error', ...error })])
      },
    }, () => config)
    const failure = (await collectModelEvents(model.stream(modelRequest({ modelId: config.model })))).at(-1)!
    expect(failure).toMatchObject({ type: 'error', retryable: true, retryAfterMs: 12000 })
    expect(readProviderRequestFailure(failure)).toMatchObject({ status: 429, kind: 'rate_limit' })
  })

  it.each([
    ['server_is_overloaded', 'Our servers are currently overloaded. Please try again later.', true],
    ['policy_capacity_unavailable', 'Selected model is at capacity. Please try a different model.', true],
    ['model_at_capacity', 'Selected model is at capacity. Please try a different model.', true],
    ['slow_down', 'Temporary rate limit.', true],
    [undefined, 'Our servers are currently overloaded. Please try again later.', true],
    [undefined, 'Selected model is at capacity. Please try a different model.', true],
    ['insufficient_quota', 'You exceeded your current quota.', false],
  ] as const)('marks server_is_overloaded and model-at-capacity stream failures as retryable (%s)', async (code, message, expectedRetryable) => {
    const failed = failedEvent({ ...(code ? { code } : {}), message })
    const { model } = createModelWithTransport(
      { stream: async () => immediateStream([failed]) },
      () => createTestProviderConfig({ provider: 'openai', model: 'gpt-6.2-sol' }),
    )
    const events = await collectModelEvents(model.stream(modelRequest({ modelId: 'gpt-6.2-sol' })))
    expect(events.at(-1)).toMatchObject({ type: 'error', message, retryable: expectedRetryable })
  })

  it.each([
    ['tencent_hunyuan', 'hy4', 429001, 429],
    ['meta_muse', 'muse-wonder-1.0', 'server_shutting_down', 503],
    ['meta_muse', 'muse-spark-1.3', 'service_overloaded', 503],
    ['meta_muse', 'muse-ember-1.1', 'backend_unavailable', 503],
  ] as const)('keeps %s %s Responses failure %s and its delay', async (provider, modelId, code, status) => {
    const error = { code, message: 'Wait', retry_after_ms: 12_000 }
    for (const kind of ['failed', 'error', 'throw']) {
      const stream = vi.fn(async () => {
        if (kind === 'throw') throw Object.assign(new Error('Wait'), { error, headers: { 'retry-after': '12' } })
        return immediateStream([kind === 'failed' ? failedEvent(error) : wireEvent({ type: 'error', ...error })])
      })
      const { model } = createModelWithTransport({ stream }, () => createTestProviderConfig({ provider, model: modelId }))
      const events = await collectModelEvents(model.stream(modelRequest({ modelId })))
      expect(stream).toHaveBeenCalledOnce()
      expect(events.at(-1)).toMatchObject({ type: 'error', message: 'Wait', retryAfterMs: 12_000, retryable: true })
      expect(readProviderRequestFailure(events.at(-1)!)).toMatchObject({
        kind: status === 429 ? 'rate_limit' : 'transient', status, retryAfterMs: 12_000,
      })
    }
  })

  it.each([
    ['tencent_hunyuan', 'hy4', '429003', 429],
    ['meta_muse', 'muse-wonder-1.0', 'server_shutting_down', 503],
  ] as const)('blocks %s retries after remote activity', async (provider, modelId, code, status) => {
    const stream = vi.fn(async () => immediateStream([
      wireEvent({ type: 'response.web_search_call.in_progress', item_id: 's', output_index: 0 }),
      failedEvent({ code, message: 'Wait', retry_after_ms: 12_000 }),
    ]))
    const { model } = createModelWithTransport({ stream }, () => createTestProviderConfig({ provider, model: modelId }))
    const events = await collectModelEvents(model.stream(modelRequest({ modelId })))
    expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false, retryAfterMs: 12_000 })
    expect(readProviderRequestFailure(events.at(-1)!)).toMatchObject({ status, activityObserved: true })
    expect(stream).toHaveBeenCalledOnce()
  })

  it('keeps numeric Retry-After on a failed Responses stream without replaying the request', async () => {
    const stream = vi.fn(async () => immediateStream([failedEvent({ code: 'rate_limit_exceeded', message: 'Please wait', retry_after_ms: 12_000 })]))
    const { model } = createModelWithTransport({ stream }, () => createTestProviderConfig({ provider: 'openai', model: 'gpt-6.2-sol' }))
    const events = await collectModelEvents(model.stream(modelRequest({ modelId: 'gpt-6.2-sol' })))
    expect(stream).toHaveBeenCalledOnce()
    expect(events.at(-1)).toMatchObject({ type: 'error', retryable: true, message: 'Please wait', retryAfterMs: 12_000 })
    expect(readProviderRequestFailure(events.at(-1)!)).toMatchObject({ kind: 'rate_limit', status: 429, retryAfterMs: 12_000 })
  })

  it.each(['context_length_exceeded', 'invalid_api_key', 'insufficient_quota', 'rate_limit_exceeded'] as const)(
    'preserves recovery evidence on a failed Responses terminal (%s)',
    async (code) => {
      const { model } = createModelWithTransport({ stream: async () => immediateStream([failedEvent({ code, message: 'Upstream rejection' })]) })
      const error = (await collectModelEvents(model.stream(modelRequest()))).at(-1)!
      if (code === 'context_length_exceeded') {
        expect(error).toMatchObject({ type: 'error', failure: { kind: 'context_window_exceeded' } })
      } else {
        expect(readProviderRequestFailure(error)?.kind).toBe({
          invalid_api_key: 'authentication', insufficient_quota: 'billing', rate_limit_exceeded: 'rate_limit',
        }[code])
      }
    },
  )

  it('recovers from an accepted response.failed by compacting once and resampling with the original user input', async () => {
    const failure = failedEvent({ code: 'context_length_exceeded', message: 'Too many input tokens.' })
    const answer = (value: string) => completedEvent([assistantMessageOutput(value, { id: 'answer' })])
    const stream = vi.fn<ResponsesHarnessModelTransport['stream']>()
      .mockResolvedValueOnce(immediateStream([answer('Original answer')]))
      .mockResolvedValueOnce(immediateStream([failure]))
      .mockResolvedValueOnce(immediateStream([answer('Recovered')]))
    const compact = vi.fn(async () => ({ summary: [text('Short summary')] }))
    const core = createHarnessCore({ model: createModelWithTransport({ stream }).model, compactor: { compact } })
    const sessionId = 'responses-overflow'
    for await (const event of core.runTurn({ sessionId, message: [text('Old context '.repeat(100))] })) expect(event.type).not.toBe('turn_failed')
    const types: string[] = []
    for await (const event of core.runTurn({ sessionId, message: [text('Continue from here')], automaticTokenCompaction: false })) types.push(event.type)
    expect(types).toContain('context_compacted')
    expect(types.at(-1)).toBe('turn_completed')
    expect(compact).toHaveBeenCalledOnce()
    expect(stream).toHaveBeenCalledTimes(3)
    expect(JSON.stringify(stream.mock.calls[2]![0].input)).toContain('Continue from here')
  })

  it('recognizes the Codex interactive context-window message on transport errors', async () => {
    const { model } = createModelWithTransport(
      { stream: async () => { throw new Error('Your input exceeds the context window of this model.') } },
      () => createTestProviderConfig({ provider: 'openai-codex', model: 'gpt-6.2-sol' }),
    )
    expect((await collectModelEvents(model.stream(modelRequest({ modelId: 'gpt-6.2-sol' })))).at(-1))
      .toMatchObject({ type: 'error', failure: { kind: 'context_window_exceeded' } })
  })
})
