// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import {
  AnthropicMessagesStreamBudget,
  buildModelRequest,
  ChatCompletionDecoder,
  createModel,
  GoogleUsageAccumulator,
  googleUsage,
  mapResponsesUsage,
  normalizeAnthropicMessagesToolTurn,
  projectAnthropicMessagesTools,
  projectOpenAICompatibleTools,
  sumGoogleCacheReads,
  type ModelProtocol,
  type ProviderToolDefinition,
  type ProviderToolTurn,
} from '../src/index'

const input = { messages: [{ role: 'user', content: 'hello' }] } as const
const lookup = { name: 'lookup', inputSchema: { type: 'object', properties: { key: { type: 'string' } } } }
const chat = (text: string, finish_reason: string | null = null) => ({
  choices: [{ index: 0, delta: { content: text }, finish_reason }],
})
const terminal = { type: 'response.completed', response: {
  status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'hello' }] }],
  usage: { input_tokens: 2, output_tokens: 3, output_tokens_details: { reasoning_tokens: 1 } },
} }
const stream = (protocol: ModelProtocol, frames: unknown[]) =>
  createModel({ protocol, model: 'example', maxOutputTokens: 120, async *send() { yield* frames } })

describe('Gemini usage snapshots', () => {
  it('checks each hop independently before merging partial counters', () => {
    const usage = new GoogleUsageAccumulator()
    usage.observe({ promptTokenCount: 10, cachedContentTokenCount: 0 })
    expect(usage.hasCompleteUsage).toBe(false)
    usage.observe({ candidatesTokenCount: 0 })
    expect(usage.hasCompleteUsage).toBe(true)
    usage.beginContinuation()
    usage.observe({ totalTokenCount: -2, thoughtsTokenCount: 1 })
    expect(usage.hasCompleteUsage).toBe(false)
    usage.observe({ totalTokenCount: 24 })
    expect(usage.hasCompleteUsage).toBe(false)
    usage.observe({ promptTokenCount: 23 })
    expect(usage.hasCompleteUsage).toBe(true)
  })

  it('does not turn tool tokens into the entire input when another hop omitted its prompt count', () => {
    const usage = new GoogleUsageAccumulator()
    usage.observe({ promptTokenCount: 100, cachedContentTokenCount: 80, toolUsePromptTokenCount: 10, candidatesTokenCount: 50 })
    usage.beginContinuation()
    usage.observe({ candidatesTokenCount: 5 })
    const result = usage.event(true, false)?.usage
    expect(result).toMatchObject({ cachedInputTokens: 80, cacheMeasuredInputTokens: 110, outputTokens: 55 })
    expect(result).not.toHaveProperty('inputTokens')
  })

  it('pairs only hops with both counters and carries the measured zero across gaps', () => {
    expect(sumGoogleCacheReads([{ inputTokens: 10 }, { inputTokens: 20, cachedInputTokens: 0 },
      { inputTokens: 10, cachedInputTokens: 11 }, { cachedInputTokens: 5 }]))
      .toEqual({ cachedInputTokens: 0, cacheMeasuredInputTokens: 20 })
    const usage = new GoogleUsageAccumulator()
    for (const counters of [{ promptTokenCount: 5 }, { promptTokenCount: 12, cachedContentTokenCount: 7 }]) {
      usage.observe(counters)
      usage.beginContinuation()
    }
    usage.observe({ promptTokenCount: 15, cachedContentTokenCount: 0 })
    expect(usage.event(true, false)?.usage).toMatchObject({
      inputTokens: 32, cachedInputTokens: 7, cacheMeasuredInputTokens: 27,
    })
    usage.beginContinuation()
    expect(usage.event(true, false)?.usage).toMatchObject({
      inputTokens: 32, cachedInputTokens: 7, cacheMeasuredInputTokens: 27,
    })
  })

  it('replaces cumulative frames, adds distinct hops once and retains the first input', () => {
    const usage = new GoogleUsageAccumulator()
    usage.observe({ promptTokenCount: 12, cachedContentTokenCount: 3, candidatesTokenCount: 1 })
    usage.observe({ candidatesTokenCount: 2, totalTokenCount: 14 })
    expect(usage.hasGeneratedTokens).toBe(true)
    usage.beginContinuation()
    expect(usage.hasGeneratedTokens).toBe(false)
    usage.observe({ promptTokenCount: 14, candidatesTokenCount: 1, totalTokenCount: 15 })
    expect(usage.event(false, true)?.usage).toMatchObject({ outputTokens: 3, totalTokens: 29 })
    usage.observe({ candidatesTokenCount: 3, thoughtsTokenCount: 2, totalTokenCount: 19 })
    usage.observe({ promptTokenCount: 'invalid', candidatesTokenCount: -1, totalTokenCount: 1.5 })
    expect(usage.event(true, false)?.usage).toEqual({
      inputTokensScope: 'billing', requestInputTokens: 12, inputTokens: 26, cachedInputTokens: 3, cacheMeasuredInputTokens: 12,
      outputTokens: 7, reasoningOutputTokens: 2, totalTokens: 33,
    })
    usage.beginContinuation()
    expect(usage.event(true, true)?.usage).toMatchObject({ requestInputTokens: 12, totalTokens: 33 })
  })

  it('does not mistake a later prompt for missing initial usage or assume relay cache hits', () => {
    const usage = new GoogleUsageAccumulator()
    usage.observe(null)
    usage.beginContinuation()
    usage.observe({ promptTokenCount: 12, candidatesTokenCount: 1 })
    expect(usage.event(true, false)?.usage).toEqual({
      inputTokensScope: 'billing', inputTokens: 12, outputTokens: 1,
    })
    usage.beginContinuation()
    usage.observe({ initialPromptTokenCount: 7, thoughtsTokenCount: 1 })
    expect(usage.event(true, true)?.usage).toEqual({
      inputTokensScope: 'billing', requestInputTokens: 7, outputTokens: 2,
      reasoningOutputTokens: 1,
    })
  })

  it('preserves a separately reported initial input without inventing billing totals', () => {
    const usage = new GoogleUsageAccumulator()
    usage.beginContinuation()
    usage.observe({ initialPromptTokenCount: 8 })
    expect(usage.event(true, false)?.usage).toEqual({ inputTokensScope: 'billing', requestInputTokens: 8 })
  })
})

describe('unified sampling', () => {
  it.each([true, false])('rejects a Chat error alongside a complete tool call before emitting it (stream=%s)', async streaming => {
    const value = { choices: [{ index: 0, finish_reason: 'tool_calls', [streaming ? 'delta' : 'message']: {
      role: 'assistant', error: { message: 'private' },
      tool_calls: [{ index: 0, id: 'tool', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
    } }] }
    const model = streaming ? stream('chat_completions', [value])
      : createModel({ protocol: 'chat_completions', model: 'm', stream: false, send: () => value })
    await expect(model.stream(input).next()).rejects.toThrow(/^Chat Completions provider error\.$/)
  })

  it('retains Gemini input and cache counters when the last frame only reports output', async () => {
    const answer = await stream('google_generate_content', [
      { usageMetadata: { promptTokenCount: 10, cachedContentTokenCount: 4, candidatesTokenCount: 1 } },
      { candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }],
        usageMetadata: { candidatesTokenCount: 3, totalTokenCount: 13 } },
    ]).complete('hello')
    expect(answer.usage).toEqual({ inputTokens: 10, cachedInputTokens: 4, outputTokens: 3, totalTokens: 13 })
  })

  it('does not emit queued tools after cancellation at the usage event', async () => {
    const controller = new AbortController()
    const model = stream('responses', [{ type: 'response.completed', response: {
      status: 'completed', usage: { input_tokens: 2, output_tokens: 1 },
      output: [{ type: 'function_call', name: 'lookup', call_id: 'tool', arguments: '{}' }],
    } }])
    const events = model.stream({ ...input, signal: controller.signal })
    let event = await events.next()
    while (!event.done && event.value.type !== 'usage') event = await events.next()
    expect(event.value).toMatchObject({ type: 'usage' })
    controller.abort()
    await expect(events.next()).rejects.toBe(controller.signal.reason)
  })

  it('stops within a single frame and closes the transport without pulling another frame', async () => {
    const controller = new AbortController()
    const release = vi.fn()
    const model = createModel({ protocol: 'google_generate_content', model: 'example', async *send() {
      try {
        yield { candidates: [{ content: { parts: [{ text: 'first' }, { text: 'second' }] } }] }
        throw new Error('Unexpected transport read')
      } finally { release() }
    } })
    const events = model.stream({ ...input, signal: controller.signal })
    expect((await events.next()).value).toMatchObject({ type: 'text_delta', delta: 'first' })
    controller.abort()
    await expect(events.next()).rejects.toBe(controller.signal.reason)
    expect(release).toHaveBeenCalledOnce()
  })

  it.each([true, false])('keeps malformed HTTP JSON out of diagnostics (stream=%s)', async streaming => {
    const model = createModel({ protocol: 'responses', model: 'example', stream: streaming,
      url: 'https://example.invalid', fetch: async () => new Response(streaming ? 'data: secret-value\n\n' : 'secret-value'),
    })
    await expect(model.complete('test')).rejects.toThrow(/^Invalid model response JSON\.$/)
  })

  it('keeps per-request controls and converts native images and tools', () => {
    const request = buildModelRequest({ protocol: 'google_generate_content', model: 'gemini' }, {
      messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', data: 'AQ==', mediaType: 'image/png' } }] }],
      tools: [lookup], maxOutputTokens: 23, systemPrompt: 'context',
    })
    expect(request).toMatchObject({
      contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'AQ==' } }] }],
      generationConfig: { maxOutputTokens: 23 }, systemInstruction: { parts: [{ text: 'context' }] },
      tools: [{ functionDeclarations: [{ name: 'lookup', parametersJsonSchema: { type: 'object' } }] }],
    })
    expect(request).not.toHaveProperty('model')
    expect(() => buildModelRequest({ protocol: 'anthropic_messages', model: 'm' }, input)).toThrow('maxOutputTokens')
    expect(() => buildModelRequest({ protocol: 'responses', model: 'm' }, { ...input, tools: [lookup, lookup] })).toThrow('Duplicate')
  })

  it('reconciles Responses text once and reports provider totals', async () => {
    const events = []
    for await (const event of stream('responses', [
      { type: 'response.output_text.delta', delta: 'hel' }, terminal,
    ]).stream(input)) events.push(event)
    expect(events).toEqual([
      { type: 'text_delta', delta: 'hel' }, { type: 'text_delta', delta: 'lo' },
      { type: 'usage', final: true, usage: { inputTokens: 2, outputTokens: 3, totalTokens: 5, reasoningOutputTokens: 1 } },
      { type: 'done', finishReason: 'stop', nextAction: 'complete' },
    ])
    expect(mapResponsesUsage({ input_tokens_details: { cached_tokens: 0 } })).toEqual({ cachedInputTokens: 0 })
    expect(mapResponsesUsage({ input_tokens: 12000, input_tokens_details: {
      cached_tokens: 4000, cache_write_tokens: 7000, cache_write_tokens_details: { ttl_30m_tokens: 3000, ttl_12h_tokens: 4000 },
    } })).toEqual({ inputTokens: 12000, cachedInputTokens: 4000, cacheWriteInputTokens: 7000, cacheWriteTokensByTtl: { '30m': 3000, '12h': 4000 } })
    expect(mapResponsesUsage({ input_tokens: 2304, input_tokens_details: {
      cached_tokens: 0, cache_write_tokens: 2048, cache_write_tokens_details: { ttl_5m_tokens: 2048, ttl_1h_tokens: 0, ttl_12h_tokens: -1 },
    } })).toEqual({ inputTokens: 2304, cachedInputTokens: 0, cacheWriteInputTokens: 2048, cacheWriteTokensByTtl: { '5m': 2048, '1h': 0 } })
    expect(googleUsage({ promptTokenCount: 2 }, true, false, false)?.usage).not.toHaveProperty('cachedInputTokens')
    expect(googleUsage({ promptTokenCount: 2 }, true)?.usage.cachedInputTokens).toBe(0)
  })

  it('normalizes Ark cache reads and writes once across Chat, Responses and Messages', async () => {
    const details = { cached_tokens: 200, cache_write_tokens: 500, input_cache_write_5m_tokens: 0, input_cache_write_1h_tokens: 500 }
    const completion = await stream('chat_completions', [chat('ok', 'stop'), { choices: [], usage: {
      prompt_tokens: 1000, completion_tokens: 3, prompt_tokens_details: details,
    } }]).complete(input)
    const responses = mapResponsesUsage({ input_tokens: 1000, input_tokens_details: details })
    const messages = await stream('anthropic_messages', [
      { type: 'message_start', message: { usage: { input_tokens: 300, cache_read_input_tokens: 200, cache_creation_input_tokens: 500,
        cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 500 } } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]).complete(input)
    for (const usage of [completion.usage, responses, messages.usage]) {
      expect(usage).toMatchObject({ inputTokens: 1000, cachedInputTokens: 200,
        cacheWriteInputTokens: 500, cacheWriteTokensByTtl: { '5m': 0, '1h': 500 } })
    }
  })

  it('settles at the Responses terminal frame and closes a persistent transport', async () => {
    let closed = false
    const model = createModel({ protocol: 'responses', model: 'm', async *send() {
      try {
        yield terminal
        throw new Error('Read past terminal frame')
      } finally { closed = true }
    } })
    expect((await model.complete(input)).text).toBe('hello')
    expect(closed).toBe(true)
    await expect(stream('responses', [{ type: 'response.completed', response: { status: 'completed', output: [] } }])
      .complete(input)).rejects.toThrow('Missing Responses answer')
  })

  it('allows repeated IDs on fragments, but rejects reuse after a call closes', async () => {
    const part = (willContinue: boolean) => ({ functionCall: { name: 'lookup', id: 'one', willContinue, args: { key: 'x' } } })
    const frame = (...parts: unknown[]) => ({ candidates: [{ content: { parts }, finishReason: 'STOP' }] })
    expect((await stream('google_generate_content', [frame(part(true), part(false))]).complete(input)).toolCalls).toHaveLength(1)
    await expect(stream('google_generate_content', [frame(part(false), { functionCall: { name: 'lookup', id: 'one', args: {} } })])
      .complete(input)).rejects.toThrow(/duplicate/i)
    await expect(stream('google_generate_content', [
      frame({ functionCall: { name: 'lookup', willContinue: true } }, part(false), part(false)),
    ]).complete(input)).rejects.toThrow(/duplicate/i)
    const anonymous = { functionCall: { name: 'lookup', args: {} } }
    expect((await stream('google_generate_content', [frame(anonymous, anonymous)]).complete(input)).toolCalls).toHaveLength(2)
  })

  it('keeps the first local ID when Gemini supplies the native ID after partial arguments', async () => {
    const response = await stream('google_generate_content', [
      { candidates: [{ content: { parts: [{ functionCall: { name: 'lookup', willContinue: true,
        partialArgs: [{ jsonPath: '$.key', stringValue: 'he', willContinue: true }] } }] } }] },
      { candidates: [{ content: { parts: [{ thoughtSignature: 'opaque', functionCall: { id: 'late',
        partialArgs: [{ jsonPath: '$.key', stringValue: 'llo' }] } }] }, finishReason: 'STOP' }] },
    ]).complete(input)
    expect(response.toolCalls).toEqual([{ id: 'google_call_0', name: 'lookup', arguments: { key: 'hello' }, argumentsJson: '{"key":"hello"}' }])
    expect(response.native).toEqual({ ids: ['late'], signatures: ['opaque'] })
  })

  it('never accepts rejected Messages schema output or parses its incomplete arguments', async () => {
    const stop_reason = 'schema_enforcement_failed'
    const block = { type: 'tool_use', name: 'lookup', id: 'bad', input: { key: 'x' } }
    expect(normalizeAnthropicMessagesToolTurn({ stop_reason, content: [block] })).toMatchObject({
      toolCalls: [], content: '', terminationStatus: 'incomplete_provider_turn', finishReason: 'error',
    })
    await expect(stream('anthropic_messages', [
      { type: 'message_start', message: { usage: { input_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: block },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"broken":' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]).complete('question')).rejects.toThrow('schema_enforcement_failed')
  })

  it('merges Anthropic input and output usage and assembles block arguments', async () => {
    const response = await stream('anthropic_messages', [
      { type: 'message_start', message: { usage: { input_tokens: 4, cache_creation_input_tokens: 2, cache_read_input_tokens: 5 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'lookup', id: 'c' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"x":' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: 'false}' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } },
      { type: 'message_stop' },
    ]).complete('question')
    expect(response.usage).toMatchObject({ inputTokens: 11, outputTokens: 3, totalTokens: 14 })
    expect(response.toolCalls).toMatchObject([{ id: 'c', name: 'lookup', arguments: { x: false } }])

    // A tool_use block missing input with zero input_json_delta fragments must fail rather than fabricating {}.
    await expect(stream('anthropic_messages', [
      { type: 'message_start', message: { usage: { input_tokens: 1 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'lookup', id: 'missing_input' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 1 } },
      { type: 'message_stop' },
    ]).complete('question')).rejects.toThrow('Invalid Messages tool input.')
  })

  it('does not fabricate array entries or commit an open Gemini stream', async () => {
    for (const functionCall of [
      { name: 'lookup', partialArgs: [{ jsonPath: '$.items[2]', stringValue: 'x' }] },
      { name: 'lookup', willContinue: false, partialArgs: [{ jsonPath: '$.key', stringValue: 'unfinished', willContinue: true }] },
      { name: 'lookup', willContinue: true, partialArgs: [{ jsonPath: '$.key', stringValue: 'x' }] },
    ]) {
      await expect(stream('google_generate_content', [
        { candidates: [{ content: { parts: [{ functionCall }] }, finishReason: 'STOP' }] },
      ]).complete(input)).rejects.toThrow()
    }
  })

  it('cancels the underlying HTTP reader when the caller leaves the event loop', async () => {
    const cancel = vi.fn()
    const model = createModel({ protocol: 'chat_completions', model: 'm', url: 'https://example.invalid',
      fetch: async () => new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(chat('first')) + '\n\n'))
        },
        cancel,
      })),
    })
    for await (const event of model.stream(input)) {
      expect(event).toMatchObject({ type: 'text_delta', delta: 'first' })
      break
    }
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('reconciles Ark reasoning across the wire format change without exposing unrelated models', async () => {
    const response = { status: 'completed', output: [
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: 'Check.' }] },
      { type: 'message', content: [{ type: 'output_text', text: 'Answer.' }] },
    ] }
    const settings = { protocol: 'responses', provider: 'volcengine', model: 'glm-5-4-261123' } as const
    const model = createModel({ ...settings, stream: false, send: () => response })
    expect(await model.complete(input)).toMatchObject({ reasoning: 'Check.', text: 'Answer.' })
    expect((await model.complete({ ...input, modelId: 'other' })).reasoning).toBe('')
    const other = createModel({ ...settings, provider: 'zhipuai', stream: false, send: () => response })
    expect((await other.complete(input)).reasoning).toBe('')
    const streamed = createModel({ ...settings, async *send() {
      yield { type: 'response.reasoning_summary_text.delta', delta: 'Che' }
      yield { type: 'response.completed', response }
    } })
    expect((await streamed.complete(input)).reasoning).toBe('Check.')
  })

  it('prefers valid Ark content over a legacy summary only for the official Responses URL', async () => {
    const settings = {
      protocol: 'responses', stream: false, model: 'deepseek-v4-1-flash-economy-261214',
      provider: 'volcengine', url: 'https://ark.cn-beijing.volces.com/api/v3/responses',
      fetch: async () => Response.json({ status: 'completed', output: [
        { type: 'reasoning', summary: [{ type: 'summary_text', text: 'old' }], content: [
          { type: 'reasoning_text', text: 'new' }, { type: 'unknown', text: 'ignored' }, null,
        ] },
        { type: 'reasoning', summary: [{ type: 'summary_text', text: ' fallback' }], content: [] },
        { type: 'message', content: [{ type: 'output_text', text: 'done' }] },
      ] }),
    } as const
    expect((await createModel(settings).complete(input)).reasoning).toBe('new fallback')
    const relay = createModel({ ...settings, url: 'https://relay.example/responses' })
    expect((await relay.complete(input)).reasoning).toBe('old fallback')
  })

  it.each(['length', 'max_output_tokens'])('never offers a tool from a response truncated by %s', async reason => {
    const response = await stream('responses', [{ type: 'response.incomplete', response: {
      status: 'incomplete', incomplete_details: { reason },
      output: [{ type: 'function_call', name: 'lookup', call_id: 'x', arguments: '{}' }],
    } }]).complete(input)
    expect(response).toMatchObject({ finishReason: 'length', toolCalls: [] })
  })

  it('identifies upstream failures inside a successful HTTP stream without exposing the payload', async () => {
    const failed = stream('responses', [
      { type: 'response.created', response: { status: 'in_progress' } },
      { type: 'response.failed', response: { status: 'failed', error: {
        code: 'server_error', status_code: 503, message: 'sensitive text', headers: { authorization: 'secret' },
      } } },
    ])
    await expect(failed.complete(input)).rejects.toMatchObject({
      name: 'ResponsesProviderError', code: 'server_error', upstreamStatus: 503,
      message: 'Responses provider failure (response.failed, server_error, 503).',
    })
    await expect(stream('responses', [{ type: 'error', code: 'secret', message: 'secret' }]).complete(input))
      .rejects.toThrow(/^Responses provider failure \(error\)\.$/)
    await expect(stream('responses', [null]).complete(input)).rejects.toThrow(/^Invalid Responses event\.$/)
  })

  it('reports non-streaming Responses failures with the same safe diagnostics', async () => {
    const model = createModel({ protocol: 'responses', model: 'm', stream: false,
      send: () => ({ status: 'failed', error: { code: 'rate_limit_exceeded', message: 'private' } }) })
    await expect(model.complete(input)).rejects.toMatchObject({
      name: 'ResponsesProviderError', code: 'rate_limit_exceeded',
      message: 'Responses provider failure (response.failed, rate_limit_exceeded).',
    })
  })

  it.each<ModelProtocol>(['responses', 'google_generate_content', 'chat_completions', 'anthropic_messages'])(
    'reports an empty %s stream as a failure', async protocol => {
      await expect(stream(protocol, []).complete(input)).rejects.toThrow()
    },
  )

  it('decodes fragmented UTF-8 and multiline SSE, then releases the stream on DONE', async () => {
    const cancel = vi.fn()
    const send = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({ stream: true, model: 'm' })
      const bytes = new TextEncoder().encode(': ping\r\ndata: {\r\ndata: ' + JSON.stringify(chat('中文', 'stop')).slice(1) +
        '\r\n\r\ndata: [DONE]\n\n')
      return new Response(new ReadableStream({ start(controller) {
        for (const byte of bytes) controller.enqueue(new Uint8Array([byte]))
      }, cancel }))
    })
    const model = createModel({ protocol: 'chat_completions', model: 'm', url: 'https://example.invalid', fetch: send })
    expect((await model.complete('x')).text).toBe('中文')
    expect(cancel).toHaveBeenCalledOnce()
    const controller = new AbortController()
    controller.abort()
    await expect(model.complete({ ...input, signal: controller.signal })).rejects.toThrow()
    expect(send).toHaveBeenCalledOnce()
  })

  it('does not expose response bodies or credentials in HTTP errors', async () => {
    const model = createModel({ protocol: 'responses', model: 'm', url: 'https://example.invalid',
      headers: { Authorization: 'secret' }, fetch: async () => new Response('secret', { status: 429 }) })
    await expect(model.complete(input)).rejects.toThrow(/^Model request failed \(HTTP 429\)\.$/)
  })
})

describe('portable provider protocols', () => {
  const protocolLookup: ProviderToolDefinition = {
    name: 'lookup',
    inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
  }

  it('projects the same definition and decodes both wire formats without an SDK', () => {
    expect(projectOpenAICompatibleTools([protocolLookup])).toEqual([
      { type: 'function', function: { name: protocolLookup.name, parameters: protocolLookup.inputSchema } },
    ])
    expect(projectAnthropicMessagesTools([protocolLookup])).toEqual([
      { name: protocolLookup.name, input_schema: protocolLookup.inputSchema },
    ])

    const decoder = new ChatCompletionDecoder()
    decoder.ingestCompletion({ choices: [{ index: 0, finish_reason: 'tool_calls', message: {
      role: 'assistant', content: null, tool_calls: [{
        type: 'function', id: 'a', function: { name: protocolLookup.name, arguments: '{"key":"x"}' },
      }],
    } }] })
    const turns: ProviderToolTurn[] = [decoder.finalize(), normalizeAnthropicMessagesToolTurn({
      content: [{ type: 'tool_use', id: 'a', name: protocolLookup.name, input: { key: 'x' } }],
      stop_reason: 'tool_use',
    })]
    for (const turn of turns) {
      expect(turn).toMatchObject({
        terminationStatus: 'completed', finishReason: 'tool_calls',
        toolCalls: [{ status: 'ready', id: 'a', name: protocolLookup.name, parsedArguments: { key: 'x' } }],
      })
    }
  })

  it('keeps interleaved arguments by index, even if earlier deltas were ignored', () => {
    const decoder = new ChatCompletionDecoder()
    const batch = (calls: unknown[]) => decoder.ingestChunk({
      choices: [{ index: 0, delta: { tool_calls: calls } }],
    })
    batch([{ index: 1, function: { name: 'lookup', arguments: '{"key":' } }])
    expect(batch([{ index: 0, id: 'a', function: { name: 'lookup', arguments: '{}' } }])).toEqual([
      { type: 'tool_call_delta', callId: 'a', name: 'lookup', argumentsDelta: '{}' },
    ])
    expect(batch([{ index: 1, id: 'b', function: { arguments: '"x"' } }])).toEqual([
      { type: 'tool_call_delta', callId: 'b', name: 'lookup', argumentsDelta: '{"key":"x"' },
    ])
    expect(batch([{ index: 1, function: { arguments: '}' } }])).toEqual([
      { type: 'tool_call_delta', callId: 'b', name: 'lookup', argumentsDelta: '}' },
    ])
    decoder.ingestChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
    expect(decoder.finalize()).toMatchObject({
      protocolValid: true, hasUnidentifiedToolDraft: false,
      toolCalls: [{ id: 'a', parsedArguments: {} }, { id: 'b', parsedArguments: { key: 'x' } }],
    })
  })

  it('keeps incomplete drafts separate from executable calls', () => {
    const decoder = new ChatCompletionDecoder()
    decoder.ingestChunk({ choices: [{ index: 0, finish_reason: 'length', delta: {
      tool_calls: [{ index: 0, function: { name: 'lookup', arguments: '{' } }],
    } }] })
    expect(decoder.finalize()).toMatchObject({
      hasUnidentifiedToolDraft: true, toolCallsTruncated: true, toolCalls: [],
    })
    expect(() => decoder.ingestChunk({})).toThrow()
  })

  it('accepts unknown payloads at the boundary and reports invalid results', () => {
    const decoder = new ChatCompletionDecoder()
    decoder.ingestCompletion(null)
    expect(decoder.finalize()).toMatchObject({ protocolValid: false, toolCalls: [] })
    expect(normalizeAnthropicMessagesToolTurn(null)).toMatchObject({
      terminationStatus: 'incomplete_provider_turn', toolCalls: [],
    })
  })

  it('separates reasoning and text and retains usage after the terminal choice', () => {
    const decoder = new ChatCompletionDecoder()
    expect(decoder.ingestChunk({ choices: [{ index: 0, delta: { reasoning_content: 'plan' } }] }))
      .toEqual([{ type: 'reasoning_delta', delta: 'plan' }])
    expect(decoder.ingestChunk({ choices: [{ index: 0, delta: { content: 'answer' }, finish_reason: 'stop' }] }))
      .toEqual([{ type: 'text_delta', delta: 'answer' }])
    decoder.ingestChunk({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 3 } })
    expect(decoder.finalize()).toMatchObject({
      protocolValid: true, content: 'answer', reasoningContent: 'plan', usage: { inputTokens: 10, outputTokens: 3 },
    })
    const budget = new AnthropicMessagesStreamBudget()
    expect(budget.observe({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'plan' } }))
      .toEqual({ type: 'thinking', content: 'plan' })
  })
})
