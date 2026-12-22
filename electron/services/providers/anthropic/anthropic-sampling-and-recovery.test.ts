// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import Anthropic from '@anthropic-ai/sdk'
import {
  HarnessAbortError,
  createHarnessCore,
  createInMemoryHarnessStorage,
  type HarnessModelEvent,
  type HarnessModelMessage,
  type HarnessTool,
} from '@hongbaoshu/harness-core'
import { createHbsStoredFileContentUrl } from '@shared/providers/googleMultimodalFiles'
import { FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE } from '@shared/providers/provider-context-window-error'
import { ProviderStreamIdleTimeoutError } from '@shared/providers/provider-stream-idle-timeout'
import { describe, expect, it, vi } from 'vitest'

import * as chatStoredFile from '../../persistence/chat-stored-file'
import { bindProviderImageRequestPreparation } from '../assets/provider-image-request-budget'
import { readProviderRequestFailure } from '../protocol/provider-request-failure'
import { observeProviderRequestManifests } from '../protocol/provider-request-manifest-observer'
import { defineHarnessModelContractTests } from '../test-support'
import {
  createAnthropicHarnessModelRequest,
  type AnthropicHarnessMessageStream,
  type AnthropicHarnessModelTransport,
} from './anthropic-harness-model'
import {
  CONFIG,
  FINAL_OUTPUT,
  anthropicConfig,
  collectCoreEvents,
  collectModelEvents,
  contentBlocks,
  createModelWithTransport,
  finalMessage,
  immediateStream,
  modelRequest,
  text,
  toolResult,
} from './test-support/anthropic-harness-fixture'

defineHarnessModelContractTests({
  name: 'Anthropic',
  createRequest: modelRequest,
  createTextModel(output) {
    return createModelWithTransport({
      stream: () => immediateStream(
        [{ type: 'content_block_delta', delta: { type: 'text_delta', text: output } }],
        finalMessage({ content: [text(output)] }),
      ),
    }).model
  },
  createAbortedModel() {
    const transport = {
      stream: vi.fn(() => immediateStream([], finalMessage({ content: [] }))),
    }
    const fixture = createModelWithTransport(transport)
    return {
      model: fixture.model,
      assertNotDispatched() {
        expect(transport.stream).not.toHaveBeenCalled()
      },
      assertCleanedUp() {
        expect(fixture.unregister).toHaveBeenCalledOnce()
      },
    }
  },
  createStructuredOutputModel(jsonText) {
    const stream = vi.fn((
      _request: Anthropic.Messages.MessageStreamParams,
      _options: Readonly<{ signal: AbortSignal; maxRetries: 0 }>,
    ) => immediateStream([], finalMessage({ content: [{ type: 'text', text: jsonText }] })))
    return {
      model: createModelWithTransport({ stream }).model,
      assertSuccessEvents(events) {
        expect(events.map((event) => event.type)).toEqual([
          'usage',
          'text_delta',
          'final_output',
          'provider_continuation',
          'metadata',
          'done',
        ])
        expect(stream.mock.calls[0]?.[0]).toHaveProperty('output_config.format.type', 'json_schema')
      },
    }
  },
  createContextOverflowModel() {
    const providerError = Object.assign(
      new Error('prompt is too long: 210000 tokens > 200000 maximum'),
      { status: 400 },
    )
    return {
      model: createModelWithTransport({
        stream: (): AnthropicHarnessMessageStream => ({
          async *[Symbol.asyncIterator]() { throw providerError },
          finalMessage: async () => finalMessage({ content: [] }),
        }),
      }).model,
      assertError(_errorEvent, events) {
        expect(events).toEqual([{
          type: 'error',
          code: 'anthropic_context_window_exceeded',
          message: FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE,
          retryable: false,
          failure: { kind: 'context_window_exceeded' },
        }])
      },
    }
  },
  createRateLimitModel(secret) {
    const providerError = Object.assign(
      new Error(`429 rate_limit_error: Workspace quota exceeded for Bearer ${secret}`),
      {
        status: 429,
        error: {
          type: 'error',
          error: { type: 'rate_limit_error', message: `Workspace quota exceeded for Bearer ${secret}` },
        },
      },
    )
    return {
      model: createModelWithTransport({
        stream: (): AnthropicHarnessMessageStream => ({
          async *[Symbol.asyncIterator]() { throw providerError },
          finalMessage: async () => finalMessage({ content: [] }),
        }),
      }).model,
      assertError(_errorEvent, events) {
        expect(events).toEqual([{
          type: 'error',
          code: 'anthropic_http_429',
          message: 'Anthropic HTTP 429 (rate_limit_error): Workspace quota exceeded for Bearer [REDACTED]',
          retryable: true,
        }])
      },
    }
  },
  createIdleStreamModel() {
    let observedSignal: AbortSignal | undefined
    const transport: AnthropicHarnessModelTransport = {
      stream(_request, options) {
        observedSignal = options.signal
        return {
          async *[Symbol.asyncIterator]() {
            await new Promise<never>(() => undefined)
          },
          finalMessage: async () => finalMessage({ content: [] }),
        }
      },
    }
    const fixture = createModelWithTransport(transport, () => anthropicConfig({ streamIdleTimeoutMs: 10 }))
    return {
      model: fixture.model,
      timeoutMs: 10,
      assertError(_errorEvent, events) {
        expect(events).toEqual([{
          type: 'error',
          code: 'anthropic_stream_idle_timeout',
          message: 'Anthropic stream exceeded its idle timeout.',
          retryable: true,
        }])
      },
      assertAborted() {
        expect(observedSignal?.aborted).toBe(true)
      },
      assertCleanedUp() {
        expect(fixture.unregister).toHaveBeenCalledOnce()
      },
    }
  },
  createToolLoopModel() {
    const wireRequests: Anthropic.Messages.MessageStreamParams[] = []
    const responses = [
      finalMessage({
        stopReason: 'tool_use',
        content: [{ type: 'tool_use', id: 'toolu_read', name: 'read', input: { path: 'notes.txt' } }],
      }),
      finalMessage({ content: [{ type: 'text', text: 'Done after reading file' }] }),
    ]
    const transport: AnthropicHarnessModelTransport = {
      stream(request) {
        wireRequests.push(request)
        const response = responses.shift()
        if (!response) throw new Error('unexpected model turn')
        return immediateStream([], response)
      },
    }
    return {
      model: createModelWithTransport(transport).model,
      expectedToolCallIds: ['toolu_read'],
      assertRequests() {
        expect(wireRequests).toHaveLength(2)
        const assistantIndex = wireRequests[1]!.messages.findIndex((message) => (
          contentBlocks(message).some((block) => block.type === 'tool_use')
        ))
        expect(assistantIndex).toBeGreaterThanOrEqual(0)
        expect(wireRequests[1]!.messages[assistantIndex + 1]?.role).toBe('user')
        expect(contentBlocks(wireRequests[1]!.messages[assistantIndex + 1]!).map((block) => block.type))
          .toEqual(['tool_result'])
      },
    }
  },
})

describe('Anthropic HarnessModel sampling and usage accounting', () => {
  it('completes a valid answer when token accounting is absent or malformed', async () => {
    const message = finalMessage({ content: [{ type: 'text', text: 'Complete.' }], inputTokens: -1, outputTokens: -1 })
    const transport = { create: vi.fn().mockResolvedValue(message), stream: vi.fn(() => immediateStream([], message)) }
    const { model } = createModelWithTransport(transport)
    const events = await collectModelEvents(model.stream(modelRequest()))
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
    expect(events.some(value => value.type === 'error')).toBe(false)
  })

  it('marks absent cache buckets as incomplete accounting without changing a valid model result', async () => {
    const message = finalMessage({ content: [text('Done.')] })
    message.usage = { input_tokens: 20, output_tokens: 4 } as Anthropic.Messages.Usage
    const stream = vi.fn(() => immediateStream([], message))
    const request = modelRequest()
    const observe = vi.fn()
    const unregister = observeProviderRequestManifests(request.cacheHint, observe)
    const events = await collectModelEvents(createModelWithTransport({ stream }).model.stream(request))
    unregister()
    expect(observe).toHaveBeenCalledWith(expect.objectContaining({
      protocol: 'anthropic-messages',
      messagesHash: expect.stringMatching(/^sha256:/u),
    }))
    expect(events.find(event => event.type === 'usage')).toEqual({
      type: 'usage', final: false, usage: { inputTokens: 20, outputTokens: 4, totalTokens: 24 },
    })
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
    expect(stream).toHaveBeenCalledOnce()
  })

  it('keeps pre-output usage internal on stream failure', async () => {
    const onFinalMessage = vi.fn()
    const stream = vi.fn(() => ({
      finalMessage: onFinalMessage,
      async *[Symbol.asyncIterator]() {
        yield { type: 'message_start', message: { usage: { input_tokens: 20, cache_read_input_tokens: 10, cache_creation_input_tokens: 5 } } }
        yield { type: 'message_delta', delta: {}, usage: { output_tokens: 4 } }
        yield { type: 'message_delta', delta: {}, usage: { output_tokens: 7 } }
        throw new Error('fixture connection interrupted')
      },
    }))
    const events = await collectModelEvents(createModelWithTransport({ stream }).model.stream(modelRequest()))
    expect(events.filter(event => event.type === 'usage')).toEqual([])
    expect(events.at(-1)?.type).toBe('error')
    expect(stream).toHaveBeenCalledOnce()
    expect(onFinalMessage).not.toHaveBeenCalled()
  })

  it('preserves message_start usage counters when message_delta reports null fields', async () => {
    const message = finalMessage({ content: [text('Done.')] })
    const transport = {
      stream: vi.fn((): AnthropicHarnessMessageStream => ({
        async *[Symbol.asyncIterator]() {
          yield {
            type: 'message_start',
            message: {
              id: 'msg_test',
              usage: { input_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 0, output_tokens: 1 },
            },
          } as unknown as Anthropic.Messages.RawMessageStreamEvent
          yield {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { input_tokens: null, cache_read_input_tokens: null, cache_creation_input_tokens: null, output_tokens: 12 },
          } as unknown as Anthropic.Messages.RawMessageStreamEvent
        },
        finalMessage: async () => ({
          ...message,
          usage: { ...message.usage, input_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 0, output_tokens: 12 },
        }),
      })),
    }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(modelRequest()))
    expect(events.filter((event) => event.type === 'usage')).toEqual([{
      type: 'usage',
      final: true,
      usage: { inputTokens: 25, outputTokens: 12, cachedInputTokens: 5, cacheWriteInputTokens: 0, totalTokens: 37 },
    }])
  })

  it('extracts output_tokens_details.thinking_tokens into reasoningOutputTokens without emitting diagnostics or unconsumed metadata fields', async () => {
    const message = {
      ...finalMessage({ content: [text('Done.')], inputTokens: 100, outputTokens: 80 }),
      id: 'msg_diag_2',
      usage: {
        input_tokens: 100,
        output_tokens: 80,
        cache_read_input_tokens: 40,
        cache_creation_input_tokens: 60,
        cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 50 },
        output_tokens_details: { thinking_tokens: 55 },
        service_tier: 'standard',
        speed: 'fast',
        inference_geo: 'us',
      },
      diagnostics: {
        cache_miss_reason: { type: 'system_changed', cache_missed_input_tokens: 120 },
      },
    } as unknown as Anthropic.Messages.Message
    const { model } = createModelWithTransport({ stream: () => immediateStream([], message) })
    const events = await collectModelEvents(model.stream(modelRequest()))
    expect(events).toContainEqual({
      type: 'usage',
      final: true,
      usage: {
        inputTokens: 200,
        outputTokens: 80,
        cachedInputTokens: 40,
        cacheWriteInputTokens: 60,
        cacheWriteTokensByTtl: { '5m': 10, '1h': 50 },
        reasoningOutputTokens: 55,
        totalTokens: 280,
      },
    })
    const metadataEvent = events.find((event): event is Extract<HarnessModelEvent, { type: 'metadata' }> => event.type === 'metadata')
    expect(metadataEvent?.metadata).toMatchObject({
      provider: 'anthropic',
      protocol: 'anthropic-messages',
      providerRequestId: 'msg_diag_2',
      model: 'claude-sonnet-4-6',
      stopReason: 'end_turn',
    })
    for (const omitted of ['serviceTier', 'speed', 'inferenceGeo', 'cacheCreationBreakdown', 'cacheMissReason']) {
      expect(metadataEvent?.metadata).not.toHaveProperty(omitted)
    }
    const continuation = events.find((event): event is Extract<HarnessModelEvent, { type: 'provider_continuation' }> => event.type === 'provider_continuation')
    expect(continuation?.continuation.data).not.toHaveProperty('messageId')
    const followUp = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      messages: [
        { role: 'user', content: [text('First')] },
        { role: 'assistant', content: [text('Done.')], providerContinuation: continuation?.continuation },
        { role: 'user', content: [text('Second')] },
      ],
    }))
    expect(followUp).not.toHaveProperty('diagnostics')
  })

  it('streams deltas before finalization, emits bounded usage, and performs one no-retry request', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const stream: AnthropicHarnessMessageStream = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'content_block_delta', delta: { type: 'text_delta', text: 'live' } }
        await gate
      },
      finalMessage: async () => finalMessage({ content: [{ type: 'text', text: 'live tail' }] }),
    }
    const transport = {
      stream: vi.fn((
        _request: Anthropic.Messages.MessageStreamParams,
        _options: Readonly<{ signal: AbortSignal; maxRetries: 0 }>,
      ) => stream),
    }
    const fixture = createModelWithTransport(transport)
    const iterator = fixture.model.stream(modelRequest())[Symbol.asyncIterator]()

    await expect(iterator.next()).resolves.toEqual({ done: false, value: { type: 'text_delta', delta: 'live' } })
    expect(transport.stream).toHaveBeenCalledTimes(1)
    expect(transport.stream.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ maxRetries: 0 }))
    release()
    const remaining: HarnessModelEvent[] = []
    for (;;) {
      const next = await iterator.next()
      if (next.done) break
      remaining.push(next.value)
    }

    expect(remaining).toEqual([
      {
        type: 'usage',
        final: true,
        usage: { inputTokens: 15, outputTokens: 4, cachedInputTokens: 3, cacheWriteInputTokens: 2, totalTokens: 19 },
      },
      { type: 'text_delta', delta: ' tail' },
      expect.objectContaining({ type: 'provider_continuation' }),
      {
        type: 'metadata',
        metadata: expect.objectContaining({ provider: 'anthropic', providerRequestId: 'msg_test' }),
      },
      { type: 'done', finishReason: 'stop' },
    ])
    expect(fixture.unregister).toHaveBeenCalledOnce()
  })

  it('emits only complete final tool calls followed by usage and done', async () => {
    const message = finalMessage({
      stopReason: 'tool_use',
      content: [{ type: 'tool_use', id: 'toolu_provider', name: 'read', input: { path: 'README.md' } }],
    })
    const transport = { stream: vi.fn(() => immediateStream([], message)) }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(
      modelRequest({
        tools: [{
          name: 'read',
          inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
        }],
      }),
    ))

    expect(events.map((event) => event.type)).toEqual(['usage', 'tool_call_delta', 'tool_call', 'provider_continuation', 'metadata', 'done'])
    expect(events[2]).toEqual({
      type: 'tool_call',
      call: { id: 'toolu_provider', name: 'read', arguments: { path: 'README.md' }, argumentsJson: '{"path":"README.md"}' },
    })
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' })
  })

  it('accepts zero-arg streaming tool_use when input_json_delta emits empty partial_json', async () => {
    const message = finalMessage({
      stopReason: 'tool_use',
      content: [{ type: 'tool_use', id: 'toolu_empty', name: 'ping', input: {} }],
    })
    const events = [
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'toolu_empty', name: 'ping', input: {} } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '' } },
      { type: 'content_block_stop', index: 0 },
    ]
    const { model } = createModelWithTransport({ stream: () => immediateStream(events, message) })
    const collected = await collectModelEvents(model.stream(modelRequest()))
    expect(collected).toContainEqual({
      type: 'tool_call',
      call: { id: 'toolu_empty', name: 'ping', arguments: {}, argumentsJson: '{}' },
    })
    expect(collected.at(-1)).toMatchObject({ type: 'done', finishReason: 'tool_calls' })
  })

  it('suppresses provider reasoning when the Core sampling contract disables it', async () => {
    const stream: AnthropicHarnessMessageStream = {
      async *[Symbol.asyncIterator]() {
        yield { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'must stay hidden' } }
      },
      finalMessage: async () => finalMessage({
        content: [{ type: 'thinking', thinking: 'must stay hidden', signature: 'signed' }],
      }),
    }
    const fixture = createModelWithTransport({ stream: vi.fn(() => stream) })

    expect(fixture.model.capabilities).toEqual({
      toolCalls: true,
      reasoning: true,
      finalOutputJsonSchema: true,
    })
    const events = await collectModelEvents(fixture.model.stream(modelRequest({
      reasoning: Object.freeze({ enabled: false, effort: 'none', summary: 'none' }),
    })))

    expect(events.some((event) => event.type === 'reasoning_delta')).toBe(false)
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it('replays signed and redacted thinking after serialization and keeps tool progress non-executable', async () => {
    const content = [
      { type: 'thinking', thinking: 'Read the file first.', signature: 'signed-thinking' },
      { type: 'redacted_thinking', data: 'opaque-redacted-state' },
      { type: 'tool_use', id: 'toolu_signed', name: 'read', input: { path: 'README.md' } },
    ]
    const transport = { stream: vi.fn(() => immediateStream([
      { type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: 'toolu_signed', name: 'read', input: {} } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
      { type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '"README.md"}' } },
    ], finalMessage({ content, stopReason: 'tool_use' }))) }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(modelRequest()))
    expect(events.slice(0, 3)).toEqual([
      { type: 'tool_call_delta', callId: 'toolu_signed', name: 'read', argumentsDelta: '' },
      { type: 'tool_call_delta', callId: 'toolu_signed', name: 'read', argumentsDelta: '{"path":' },
      { type: 'tool_call_delta', callId: 'toolu_signed', name: 'read', argumentsDelta: '"README.md"}' },
    ])
    const continuation = events.find((event) => event.type === 'provider_continuation')
    const call = events.find((event) => event.type === 'tool_call')
    if (continuation?.type !== 'provider_continuation' || call?.type !== 'tool_call') throw new Error('Missing completed turn')
    const assistant: HarnessModelMessage = JSON.parse(JSON.stringify({
      role: 'assistant', content: [], toolCalls: [call.call], providerContinuation: continuation.continuation,
    }))
    const replay = modelRequest({ messages: [modelRequest().messages[0]!, assistant, toolResult(call.call, 'file contents')] })
    const wire = createAnthropicHarnessModelRequest(CONFIG, replay)
    expect(wire.messages[1]?.content).toEqual(content)
    expect(wire.messages[2]?.content).toMatchObject([{ type: 'tool_result', tool_use_id: 'toolu_signed' }])
    expect(events.filter((event) => event.type === 'reasoning_delta')).toEqual([{ type: 'reasoning_delta', delta: 'Read the file first.' }])
    expect(JSON.stringify(events.filter((event) => event.type === 'text_delta' || event.type === 'reasoning_delta'))).not.toContain('signed-thinking')
    const switched = createAnthropicHarnessModelRequest(anthropicConfig({ baseUrl: 'https://other.example' }), replay)
    expect(JSON.stringify(switched.messages)).not.toContain('signed-thinking')
  })

  it.each([
    { kind: 'array', input: [1, 2] },
    { kind: 'null', input: null },
    { kind: 'string', input: 'invalid input' },
    { kind: 'number', input: 7 },
    { kind: 'boolean', input: false },
  ])('retains final-message-only $kind arguments as replayable evidence alongside a native peer', async ({ input }) => {
    const peer = { type: 'tool_use', id: 'toolu_peer', name: 'read', input: { path: 'README.md' } }
    const signed = { type: 'thinking', thinking: 'Read the requested records.', signature: 'signed-argument-recovery' }
    const message = finalMessage({ stopReason: 'tool_use', content: [
      signed, { type: 'tool_use', id: 'toolu_invalid', name: 'read', input }, peer,
    ] })
    const events = await collectModelEvents(createModelWithTransport({ stream: () => immediateStream([], message) }).model.stream(modelRequest()))
    const continuation = events.find((event) => event.type === 'provider_continuation')
    const calls = events.filter((event) => event.type === 'tool_call').map((event) => event.call)
    if (continuation?.type !== 'provider_continuation' || calls.length !== 2) throw new Error('Missing completed calls and continuation')
    expect(calls[0]).toEqual({ id: 'toolu_invalid', name: 'read', arguments: null, argumentsJson: JSON.stringify(input) })
    const assistant: HarnessModelMessage = JSON.parse(JSON.stringify({
      role: 'assistant', content: [], toolCalls: calls, providerContinuation: continuation.continuation,
    }))
    const wire = createAnthropicHarnessModelRequest(CONFIG, modelRequest({ messages: [
      modelRequest().messages[0]!, assistant,
      toolResult(calls[0]!, 'Tool arguments must describe an object.', 'failed'),
      toolResult(calls[1]!, 'README contents.'),
    ] }))
    expect(contentBlocks(wire.messages[1]!)).toEqual([
      signed,
      { type: 'text', text: `[Invalid-argument tool call: ${JSON.stringify({
        id: 'toolu_invalid', name: 'read', argumentsJson: JSON.stringify(input),
      })}]` },
      peer,
    ])
    expect(contentBlocks(wire.messages[2]!)).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_peer', content: [{ type: 'text', text: 'README contents.' }] },
      { type: 'text', text: '[Recorded tool result: {"callId":"toolu_invalid","status":"failed"}]' },
      { type: 'text', text: 'Tool arguments must describe an object.' },
    ])
  })

  it.each(['missing', 'changed'] as const)('rejects %s invalid-argument continuation evidence', async (change) => {
    const events = await collectModelEvents(createModelWithTransport({ stream: () => immediateStream([], finalMessage({
      stopReason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu_invalid', name: 'read', input: [1, 2] }],
    })) }).model.stream(modelRequest()))
    const continuation = events.find((event) => event.type === 'provider_continuation')
    const call = events.find((event) => event.type === 'tool_call')
    if (continuation?.type !== 'provider_continuation' || call?.type !== 'tool_call') throw new Error('Missing completed call and continuation')
    const content = continuation.continuation.data.content
    if (!Array.isArray(content)) throw new Error('Missing native content')
    const altered = change === 'missing' ? [] : content.map((block) => (
      block && typeof block === 'object' && !Array.isArray(block) && block.type === 'text'
        ? { ...block, text: `${String(block.text)} altered` } : block
    ))
    const assistant: HarnessModelMessage = {
      role: 'assistant', content: [], toolCalls: [call.call],
      providerContinuation: { ...continuation.continuation, data: { ...continuation.continuation.data, content: altered } },
    }
    expect(() => createAnthropicHarnessModelRequest(CONFIG, modelRequest({ messages: [
      modelRequest().messages[0]!, assistant, toolResult(call.call, 'Invalid arguments.', 'failed'),
    ] }))).toThrow(/invalid-argument evidence does not match canonical history/u)
  })
})

describe('Anthropic HarnessModel capabilities and pre-dispatch validation', () => {
  it.each([
    ['legacy', 'claude-3-7-sonnet-20250219'],
    ['unknown', 'claude-custom-model'],
    ['dedicated suffix', 'claude-opus-4-6-thinking'],
    ['invented 4.5 snapshot', 'claude-sonnet-4-5-00000000'],
    ['invented dateless-model snapshot', 'claude-opus-4-8-20990101'],
  ])('keeps structured-output attempts available for a %s model ID', (_kind, model) => {
    const config = anthropicConfig({ model })
    const fixture = createModelWithTransport(
      { stream: vi.fn(() => immediateStream([], finalMessage({ content: [] }))) },
      () => config,
    )
    expect(fixture.model.capabilities).toMatchObject({ finalOutputJsonSchema: true })
  })

  it('allows native structured-output attempts while respecting an explicit Host disable', () => {
    const supportedDatedConfig = anthropicConfig({ model: 'claude-sonnet-4-5-20250929' })
    const customOverrideConfig = anthropicConfig({ model: 'private-claude-compatible', finalOutputJsonSchemaCapabilityOverride: true })
    const disabledKnownConfig = anthropicConfig({ finalOutputJsonSchemaCapabilityOverride: false })
    const customEndpointConfig = anthropicConfig({ baseUrl: 'https://anthropic-proxy.example/v1' })
    const customEndpointOverrideConfig = anthropicConfig({
      baseUrl: 'https://anthropic-proxy.example/v1',
      finalOutputJsonSchemaCapabilityOverride: true,
    })
    const transport = { stream: vi.fn(() => immediateStream([], finalMessage({ content: [] }))) }

    expect(createModelWithTransport(transport, () => supportedDatedConfig).model.capabilities).toMatchObject({ finalOutputJsonSchema: true })
    expect(createModelWithTransport(transport, () => customOverrideConfig).model.capabilities).toMatchObject({ finalOutputJsonSchema: true })
    expect(createModelWithTransport(transport, () => disabledKnownConfig).model.capabilities).toEqual({ toolCalls: true, reasoning: true })
    expect(() => createAnthropicHarnessModelRequest(disabledKnownConfig, modelRequest({ finalOutput: FINAL_OUTPUT })))
      .toThrow(/disabled for this Provider configuration/u)
    expect(createModelWithTransport(transport, () => customEndpointConfig).model.capabilities).toMatchObject({ finalOutputJsonSchema: true })
    expect(createModelWithTransport(transport, () => customEndpointOverrideConfig).model.capabilities).toMatchObject({ finalOutputJsonSchema: true })
  })

  it.each(['claude-opus-5-6', 'claude-sonnet-5-6'])('sends only opted-in %s titles to progress, preserving signed native content', async model => {
    const content = [
      { type: 'thinking', thinking: 'First\nSecond\n', signature: 'signed' },
      { type: 'text', text: 'answer' },
    ]
    const stream = vi.fn<AnthropicHarnessModelTransport['stream']>(() => immediateStream(
      ['First\n', '', 'Second\n'].map(thinking => ({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking } })),
      finalMessage({ content }),
    ))
    const request = modelRequest({ modelId: model, reasoning: { enabled: true, effort: 'medium' } })
    const title = vi.fn()
    const close = observeProviderRequestManifests(request.cacheHint, () => {}, undefined, undefined, title)
    const fixture = createModelWithTransport({ stream }, () => anthropicConfig({ model, anthropicThinkingTitles: true }))
    try {
      const events = await collectModelEvents(fixture.model.stream(request))
      expect(events.at(-1)).toMatchObject({ type: 'done' })
      expect(stream.mock.calls[0]![0].thinking).toMatchObject({ type: 'adaptive', display: 'titles',
        block_binding: { prefix_mismatch_behavior: 'drop_block' } })
      expect(stream.mock.calls[0]![1].headers?.['anthropic-beta']).toContain('thinking-display-titles-2026-12-01')
      expect(title.mock.calls).toEqual([['First'], ['Second']])
      expect(events.some(e => e.type === 'reasoning_delta')).toBe(false)
      expect(JSON.stringify(events.find(e => e.type === 'provider_continuation'))).toContain('signed')
      for (const config of [anthropicConfig({ model }), anthropicConfig({
        model, anthropicThinkingTitles: true, baseUrl: 'https://gateway.example/v1',
      })]) {
        const ordinary = createModelWithTransport({ stream }, () => config)
        const result = await collectModelEvents(ordinary.model.stream(request))
        expect(result.some(e => e.type === 'reasoning_delta')).toBe(true)
        expect(stream.mock.lastCall![0].thinking).toMatchObject({ display: 'summarized' })
        expect(stream.mock.lastCall![1].headers?.['anthropic-beta'] ?? '').not.toContain('thinking-display-titles')
      }
      expect(title).toHaveBeenCalledTimes(2)
    } finally { close() }
  })

  it.each(['streaming', 'non_streaming'] as const)('rejects schema failures before parsing or invoking tools in %s', async requestMode => {
    const model = 'claude-sonnet-5-6'
    const message = finalMessage({ stopReason: 'schema_enforcement_failed', content: [
      { type: 'text', text: '{"direction":"north"}' }, { type: 'tool_use', id: 'bad', name: 'bad', input: {} },
    ] })
    const create = vi.fn<NonNullable<AnthropicHarnessModelTransport['create']>>(async () => message)
    const fixture = createModelWithTransport({ stream: () => immediateStream([], message), create },
      () => anthropicConfig({ model, requestMode, anthropicThinkingTitles: true }))
    const events = await collectModelEvents(fixture.model.stream(modelRequest({ modelId: model, finalOutput: FINAL_OUTPUT })))
    expect(events.at(-1)).toMatchObject({ type: 'error', code: 'anthropic_schema_enforcement_failed' })
    expect(events.some(e => e.type === 'usage' && e.final)).toBe(true)
    expect(events.some(e => ['tool_call', 'final_output', 'provider_continuation', 'done'].includes(e.type))).toBe(false)
    if (requestMode === 'non_streaming') expect(JSON.stringify(create.mock.calls)).not.toContain('thinking-display-titles')
  })

  it.each(['claude-opus-5-5', 'claude-opus-5-6', 'claude-sonnet-5-6', 'claude-custom-model'])('dispatches structured output for %s without a local allowlist gate', async (model) => {
    const config = anthropicConfig({ model })
    const transport = {
      stream: vi.fn<AnthropicHarnessModelTransport['stream']>(() => immediateStream([], finalMessage({ content: [{ type: 'text', text: '{"direction":"north"}' }] }))),
    }
    const fixture = createModelWithTransport(transport, () => config)
    const events = await collectModelEvents(fixture.model.stream(modelRequest({ modelId: model, finalOutput: FINAL_OUTPUT })))

    expect(fixture.model.capabilities).toMatchObject({ finalOutputJsonSchema: true })
    expect(events.some(event => event.type === 'final_output')).toBe(true)
    expect(events.at(-1)?.type).toBe('done')
    expect(transport.stream).toHaveBeenCalledOnce()
    expect(transport.stream.mock.calls[0]![0]).toMatchObject({ output_config: { format: { type: 'json_schema' } } })
  })

  it('rejects a request model that differs from the pinned Provider config without dispatch', async () => {
    const transport = { stream: vi.fn(() => immediateStream([], finalMessage({ content: [] }))) }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(
      modelRequest({ modelId: 'claude-opus-4-6' }),
    ))
    expect(events).toEqual([expect.objectContaining({
      type: 'error', code: 'anthropic_harness_request_invalid', retryable: false,
    })])
    expect(transport.stream).not.toHaveBeenCalled()
  })

  it('fails closed on an unknown schema keyword before dispatching transport', async () => {
    const transport = { stream: vi.fn(() => immediateStream([], finalMessage({ content: [] }))) }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(
      modelRequest({
        finalOutput: {
          name: 'unsafe_result',
          jsonSchema: { type: 'object', properties: { value: { type: 'string', pattern: '^safe$' } } },
        } as never,
      }),
    ))
    expect(events).toEqual([{
      type: 'error',
      code: 'anthropic_harness_request_invalid',
      message: expect.stringContaining('keyword "pattern" is not supported'),
      retryable: false,
    }])
    expect(transport.stream).not.toHaveBeenCalled()

    const accessorSchema = Object.defineProperty({ type: 'object' }, 'properties', {
      enumerable: true,
      get: () => ({}),
    })
    const accessorEvents = await collectModelEvents(createModelWithTransport(transport).model.stream(
      modelRequest({ finalOutput: { name: 'unsafe_accessor_result', jsonSchema: accessorSchema } as never }),
    ))
    expect(accessorEvents).toEqual([expect.objectContaining({
      type: 'error', code: 'anthropic_harness_request_invalid', retryable: false,
    })])
    expect(transport.stream).not.toHaveBeenCalled()
  })

  it('explains an incompatible manual thinking and output budget without altering either user choice', async () => {
    const transport = { stream: vi.fn() }
    const request = modelRequest({ maxOutputTokens: 8192, reasoning: { enabled: true, effort: 'high', budgetTokens: 32768 } })
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(request))
    expect(events).toEqual([expect.objectContaining({
      type: 'error',
      code: 'anthropic_harness_request_invalid',
      message: expect.stringContaining('thinking budget (32768) must be smaller than the maximum output tokens (8192)'),
    })])
    expect(transport.stream).not.toHaveBeenCalled()
    expect(request.reasoning?.budgetTokens).toBe(32768)
    expect(request.maxOutputTokens).toBe(8192)
  })

  it('rejects manual thinking budgets below 1024 tokens before dispatching transport', async () => {
    const transport = { stream: vi.fn() }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(
      modelRequest({ reasoning: { enabled: true, effort: 'low', budgetTokens: 512 } }),
    ))
    expect(events).toEqual([expect.objectContaining({
      type: 'error',
      code: 'anthropic_harness_request_invalid',
      message: expect.stringContaining('at least 1024 tokens'),
      retryable: false,
    })])
    expect(transport.stream).not.toHaveBeenCalled()
  })

  it('throws HarnessAbortError when aborted during PDF or image pre-flight preparation', async () => {
    const pdfBytes = Buffer.from('%PDF-1.7\nabort-test')
    const storedUrl = createHbsStoredFileContentUrl({
      id: 'b'.repeat(32),
      byteLength: pdfBytes.byteLength,
      sha256: `sha256:${createHash('sha256').update(pdfBytes).digest('hex')}`,
    })
    const pdfAbortController = new AbortController()
    const readBytesSpy = vi.spyOn(chatStoredFile, 'readChatAttachmentBytes').mockImplementation(async () => {
      pdfAbortController.abort()
      return pdfBytes
    })
    const { model } = createModelWithTransport({
      stream: () => immediateStream([], finalMessage({ content: [text('Unreachable')] })),
    })
    try {
      const pdfReq = modelRequest({
        signal: pdfAbortController.signal,
        messages: Object.freeze([Object.freeze({
          role: 'user' as const,
          content: Object.freeze([
            { type: 'file' as const, name: 'abort.pdf', source: { type: 'url' as const, mediaType: 'application/pdf', url: storedUrl } },
          ]),
        })]),
      })
      await expect(collectModelEvents(model.stream(pdfReq))).rejects.toBeInstanceOf(HarnessAbortError)
    } finally {
      readBytesSpy.mockRestore()
    }

    const imageAbortController = new AbortController()
    const imageReq = modelRequest({ signal: imageAbortController.signal })
    const unbind = bindProviderImageRequestPreparation(imageReq, async () => {
      imageAbortController.abort()
      throw new DOMException('Aborted during image resize', 'AbortError')
    })
    try {
      await expect(collectModelEvents(model.stream(imageReq))).rejects.toBeInstanceOf(HarnessAbortError)
    } finally {
      unbind()
    }
  })
})

describe('Anthropic HarnessModel error boundaries, refusals, and Core recovery', () => {
  it('reports an actual endpoint rejection through the existing Provider error boundary', async () => {
    const config = anthropicConfig({ model: 'custom-model', baseUrl: 'https://anthropic-proxy.example/v1' })
    const transport = { stream: vi.fn(() => { throw Object.assign(new Error('output_config.format is unsupported by this endpoint'), { status: 400 }) }) }
    const events = await collectModelEvents(createModelWithTransport(transport, () => config).model.stream(
      modelRequest({ modelId: config.model, finalOutput: FINAL_OUTPUT }),
    ))
    expect(transport.stream).toHaveBeenCalledOnce()
    expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'anthropic_http_400', retryable: false }))
    expect(events.some(event => event.type === 'error' && event.code === 'anthropic_harness_request_invalid')).toBe(false)
  })

  it.each(['max_tokens', 'pause_turn'])('never executes tool input when the assistant stops with %s', async (stopReason) => {
    const transport = { stream: vi.fn(() => immediateStream([], finalMessage({
      stopReason, content: [{ type: 'tool_use', id: 'toolu_incomplete', name: 'read', input: { path: 'README.md' } }],
    }))) }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(modelRequest()))
    expect(events.some((event) => event.type === 'tool_call')).toBe(false)
    expect(events.at(-1)?.type).toBe(stopReason === 'max_tokens' ? 'done' : 'error')
  })

  it('rejects provider tool calls during structured-final-output sampling', async () => {
    const transport = {
      stream: vi.fn(() => immediateStream([], finalMessage({
        stopReason: 'tool_use',
        content: [{ type: 'tool_use', id: 'toolu_bad', name: 'read', input: {} }],
      }))),
    }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(
      modelRequest({ finalOutput: FINAL_OUTPUT }),
    ))
    expect(events).toEqual([expect.objectContaining({ type: 'usage', final: true }), {
      type: 'error',
      code: 'anthropic_harness_final_output_tool_call',
      message: 'Anthropic returned a tool call during structured-final-output sampling.',
      retryable: false,
    }])
  })

  it.each(['', 'partial answer'])('distinguishes empty overflow from a visible context-window cutoff (%s)', async (partial) => {
    const response = finalMessage({ stopReason: 'model_context_window_exceeded', content: partial ? [text(partial)] : [] })
    const events = await collectModelEvents(createModelWithTransport({ stream: () => immediateStream([], response) }).model.stream(modelRequest()))
    expect(events.at(-1)).toMatchObject(partial
      ? { type: 'done', finishReason: 'length', outcome: { reason: 'model_context_window_exceeded', retryable: true } }
      : { type: 'error', failure: { kind: 'context_window_exceeded' } })
    if (partial) expect(events).toContainEqual({ type: 'text_delta', delta: partial })
  })

  it.each([
    [null, 'anthropic_stream_early_eof'],
    ['unknown_reason', 'anthropic_harness_stop_reason_invalid'],
  ] as const)('fails %s without a hidden continuation or done event', async (stopReason, code) => {
    const transport = {
      stream: vi.fn(() => immediateStream([], finalMessage({ stopReason, content: [{ type: 'text', text: 'not terminal' }] }))),
    }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(modelRequest()))
    expect(transport.stream).toHaveBeenCalledOnce()
    expect(events).toEqual([expect.objectContaining({ type: 'usage', final: true }), expect.objectContaining({ type: 'error', code })])
    expect(events.some((event) => event.type === 'done')).toBe(false)
  })

  it('marks post-output idle timeout, early EOF, and transport errors as non-retryable with activityObserved', async () => {
    const failAfterText = (err: unknown) => createModelWithTransport({
      stream: () => ({
        async *[Symbol.asyncIterator]() {
          yield { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }
          throw err
        },
        async finalMessage() { throw new Error('unreachable') },
      }),
    }).model

    const idleEvents = await collectModelEvents(failAfterText(new ProviderStreamIdleTimeoutError()).stream(modelRequest()))
    expect(idleEvents.at(-1)).toMatchObject({ type: 'error', code: 'anthropic_stream_idle_timeout', retryable: false })

    const eofEvents = await collectModelEvents(
      failAfterText(new Error('stream ended without producing a Message with role=assistant')).stream(modelRequest()),
    )
    expect(eofEvents.at(-1)).toMatchObject({ type: 'error', code: 'anthropic_stream_early_eof', retryable: false })

    const missingStopModel = createModelWithTransport({
      stream: () => immediateStream(
        [{ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } }],
        finalMessage({ content: [text('partial')], stopReason: null }),
      ),
    }).model
    const missingStopEvents = await collectModelEvents(missingStopModel.stream(modelRequest()))
    expect(missingStopEvents.at(-1)).toMatchObject({ type: 'error', code: 'anthropic_stream_early_eof', retryable: false })

    const midStreamEvents = await collectModelEvents(
      failAfterText(Anthropic.APIError.generate(
        429,
        { type: 'error', error: { type: 'rate_limit_error', message: 'Too many requests' }, request_id: 'req_mid' },
        undefined,
        new Headers({ 'retry-after-ms': '1500' }),
      )).stream(modelRequest()),
    )
    const midStreamError = midStreamEvents.at(-1)!
    expect(midStreamError).toMatchObject({ type: 'error', code: 'anthropic_http_429', retryable: false, retryAfterMs: 1500 })
    expect(readProviderRequestFailure(midStreamError)).toMatchObject({ status: 429, activityObserved: true, retryAfterMs: 1500 })
  })

  it('allows recovery from an overload event in a successful HTTP stream', async () => {
    const fetch = vi.fn(async () => new Response('event: message_start\ndata: {"type":"message_start","message":{"type":"message","role":"assistant","content":[],"usage":{"input_tokens":10,"output_tokens":0}}}\n\nevent: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n', {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    }))
    const client = new Anthropic({ apiKey: 'fixture', baseURL: 'https://provider.invalid', fetch, maxRetries: 0 })
    const { model } = createModelWithTransport({ stream: client.messages.stream.bind(client.messages) })
    const events = await collectModelEvents(model.stream(modelRequest()))
    expect(fetch).toHaveBeenCalledOnce()
    expect(events).toEqual([expect.objectContaining({ type: 'error', retryable: true })])
    const core = createHarnessCore({ model, config: { retry: { maxAttempts: 2 } }, runtimeServices: { sleep: async () => {} } })
    const attempts = await collectCoreEvents(core.runTurn({ sessionId: 'overload', message: [text('Go')] }))
    expect(attempts.filter(event => event.type === 'retry_scheduled')).toHaveLength(1)
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it.each(['streaming', 'non_streaming'] as const)('retains refusal text and stop details in %s mode', async (requestMode) => {
    const details = { type: 'refusal', category: null, explanation: 'Provider explanation.' } as const
    const message = {
      ...finalMessage({
        stopReason: 'refusal',
        content: [{ type: 'text', text: 'Partial answer.' }, { type: 'tool_use', id: 'draft', name: 'read', input: {} }],
      }),
      stop_details: details,
    }
    const transport = { stream: () => immediateStream([], message), create: async () => message }
    const events = await collectModelEvents(
      createModelWithTransport(transport, () => anthropicConfig({ requestMode })).model.stream(modelRequest()),
    )
    expect(events).toContainEqual({ type: 'text_delta', delta: 'Partial answer.' })
    expect(events).toContainEqual(expect.objectContaining({
      type: 'metadata', metadata: expect.objectContaining({ stopReason: 'refusal', stopDetails: details }),
    }))
    expect(events.some(event => event.type === 'tool_call')).toBe(false)
    expect(events.at(-1)).toMatchObject({
      type: 'done', nextAction: 'incomplete', outcome: { reason: 'refusal', retryable: false, message: details.explanation },
    })
  })

  it('persists the refusal and its explanation through the non-streaming Core entry point', async () => {
    const details = { type: 'refusal', category: null, explanation: 'Request declined.' } as const
    const message = { ...finalMessage({ stopReason: 'refusal', content: [text('Visible refusal.')] }), stop_details: details }
    const create = vi.fn(async () => message)
    const { model } = createModelWithTransport({ create, stream: vi.fn() }, () => anthropicConfig({ requestMode: 'non_streaming' }))
    const core = createHarnessCore({ model, compactor: null, tools: [] })
    const events = await collectCoreEvents(core.runTurn({ sessionId: 'refused-turn', message: [text('Hello')] }))
    expect(create).toHaveBeenCalledOnce()
    expect(events.at(-1)).toMatchObject({
      type: 'turn_completed', outcome: { status: 'incomplete', reason: 'refusal', message: details.explanation },
    })
    const session = await core.getSession('refused-turn')
    expect(session?.messages.at(-1)?.content).toEqual([text('Visible refusal.')])
    expect(session?.messages.at(-1)?.modelMetadata).toContainEqual(expect.objectContaining({ stopReason: 'refusal', stopDetails: details }))
  })

  it('investigates through an admitted Host tool and returns structured output in the same Core turn', async () => {
    let calls = 0
    const stream = vi.fn(() => {
      const first = ++calls === 1
      return immediateStream([], finalMessage({
        content: first ? [{ type: 'tool_use', id: 'structured-read', name: 'read', input: {} }] : [text('{"direction":"left"}')],
        stopReason: first ? 'tool_use' : 'end_turn',
      }))
    })
    const model = createModelWithTransport({ stream }).model
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [text('Observed left')] }))
    const core = createHarnessCore({ model, compactor: null, tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }] })
    const events = await collectCoreEvents(core.runTurn({
      sessionId: 'anthropic-structured-tools',
      message: [text('Inspect and return the direction.')],
      finalOutput: { ...FINAL_OUTPUT, toolMode: 'available' },
    }))
    expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'turn_completed' })
    expect(execute).toHaveBeenCalledOnce()
    expect(stream).toHaveBeenCalledTimes(2)
    expect(events.find(event => event.type === 'final_output')).toMatchObject({ output: { canonicalJson: '{"direction":"left"}' } })
  })

  it('lets Core recover max_tokens cutoffs on structured finalOutput when toolMode is available', async () => {
    const transport = {
      stream: vi.fn(() => immediateStream([], finalMessage({
        stopReason: 'max_tokens',
        content: [
          { type: 'thinking', thinking: 'Still reasoning before deciding.', signature: 'sig-cut' },
          { type: 'tool_use', id: 'toolu_cut', name: 'read', input: { path: 'README.md' } },
        ],
      }))),
    }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(modelRequest({
      finalOutput: {
        name: 'review_decision',
        toolMode: 'available',
        jsonSchema: { type: 'object', properties: { decision: { type: 'string' } }, required: ['decision'], additionalProperties: false },
      },
    })))
    expect(events.some(event => event.type === 'error')).toBe(false)
    expect(events.at(-1)).toMatchObject({
      type: 'done', finishReason: 'length', nextAction: 'incomplete', outcome: { reason: 'max_tokens', retryable: true },
    })
  })

  it('shares the public boundary across independent Core sessions, tool loops, recovery, and compaction', async () => {
    const requests: Anthropic.Messages.MessageStreamParams[] = []
    const responses = [
      finalMessage({ content: [{ type: 'tool_use', id: 'cache-read', name: 'read', input: {} }], stopReason: 'tool_use' }),
      ...Array.from({ length: 6 }, () => finalMessage({ content: [text('Observed.')] })),
    ]
    const model = createModelWithTransport({
      stream(request) {
        requests.push(request)
        const response = responses.shift()
        if (!response) throw new Error('Unexpected sampling')
        return immediateStream([], response)
      },
    }).model
    const storage = createInMemoryHarnessStorage()
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [text('File contents.')] }))
    const tools: HarnessTool[] = [{ name: 'read', description: 'Read a file.', inputSchema: { type: 'object', properties: {} }, execute }]
    const core = createHarnessCore({ model, storage, tools, compactor: null })
    const systemPrompt = 'Preserve user instructions and use admitted tools.'

    for (const input of [
      { sessionId: 'cache-alpha', systemPrompt, message: [text('Analyze the source.')] },
      { sessionId: 'cache-beta', systemPrompt, message: [text('Explain the documentation.')] },
      { sessionId: 'cache-alpha', message: [text('Summarize the result.')] },
    ]) {
      const events = await collectCoreEvents(core.runTurn(input))
      expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    }
    const recovered = createHarnessCore({ model, storage, tools })
    expect(await recovered.recoverSession('cache-alpha')).not.toBeNull()
    const recoveredEvents = await collectCoreEvents(recovered.runTurn({ sessionId: 'cache-alpha', message: [text('Continue after recovery.')] }))
    expect((await recovered.compactSession({ sessionId: 'cache-alpha' })).status).toBe('compacted')
    const compactedEvents = await collectCoreEvents(recovered.runTurn({ sessionId: 'cache-alpha', message: [text('Continue after compaction.')] }))

    expect(recoveredEvents.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(compactedEvents.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(requests).toHaveLength(7)
    expect(execute).toHaveBeenCalledOnce()
    expect(requests[0]!.messages[0]).not.toEqual(requests[2]!.messages[0])
    for (const request of requests) {
      expect(request.system).toEqual([{ type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } }])
      expect(request.tools).toEqual(requests[0]!.tools)
      expect(request.cache_control).toEqual({ type: 'ephemeral' })
      expect(request).not.toHaveProperty('prompt_cache_key')
      expect(JSON.stringify(request.system)).not.toContain('cache-alpha')
      expect(JSON.stringify(request.system)).not.toContain('cache-beta')
    }
    for (const [previous, next] of [[0, 1], [1, 3], [3, 4], [4, 5]] as const) {
      expect(requests[next]!.messages.slice(0, requests[previous]!.messages.length)).toEqual(requests[previous]!.messages)
    }
    expect(requests[6]!.messages.length).toBeLessThan(requests[5]!.messages.length)
  })
})
