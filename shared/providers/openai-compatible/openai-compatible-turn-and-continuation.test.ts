// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'

import {
  OpenAICompatibleContinuationCollector,
  projectOpenAICompatibleContinuation,
  resolveOpenAICompatibleContinuationScope,
} from './openai-compatible-continuation'
import {
  assembleOpenAICompatibleCompletion,
  OpenAICompatibleProviderTurnAssembler,
  readChatCompletionError,
} from './openai-compatible-provider-turn'

describe('OpenAI-compatible provider turn normalization', () => {
  type Completion = Parameters<typeof assembleOpenAICompatibleCompletion>[0]
  type Chunk = Parameters<OpenAICompatibleProviderTurnAssembler['ingestChunk']>[0]

  it('keeps Chat TTL details separate from overlapping write aliases', () => {
    const assembler = new OpenAICompatibleProviderTurnAssembler()
    assembler.ingestChunk({
      choices: [],
      usage: {
        prompt_tokens: 2304,
        prompt_tokens_details: {
          cached_tokens: 0,
          cache_write_tokens: 2048,
          cache_creation_input_tokens: 2048,
          cache_creation: { ephemeral_5m_input_tokens: 2048, ephemeral_1h_input_tokens: 0 },
        },
      },
    })
    expect(assembler.finalize().usage).toEqual({
      inputTokens: 2304,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 2048,
      cacheWriteTokensByTtl: { '5m': 2048, '1h': 0 },
    })
  })

  it('reads only the envelope and selected Chat choice for provider failures', () => {
    const error = { code: 429001 }
    const choices = [{ index: 1, delta: { error: 'unselected' } }, { index: 0, delta: { error } }]
    expect(readChatCompletionError({ choices }, true)).toBe(error)
    expect(readChatCompletionError({ choices, error: 'top-level' }, true)).toBe('top-level')
    expect(readChatCompletionError({ choices }, false)).toBeUndefined()
    expect(readChatCompletionError({ choices: [{ message: { error } }] }, false)).toBe(error)
    expect(readChatCompletionError({
      error: null,
      choices: [choices[0], {
        index: 0,
        delta: {
          error: null,
          content: 'error',
          tool_calls: [{ function: { arguments: '{"error":true}' } }],
        },
      }],
    }, true)).toBeUndefined()
  })

  it.each([
    [{}, 7],
    [{ prompt_tokens_details: { cached_tokens: 0 } }, 0],
    [{ cache_read_input_tokens: 5 }, 5],
  ] as const)('falls back to cache_read_tokens without adding overlapping counters %j', (fields, expected) => {
    const assembler = new OpenAICompatibleProviderTurnAssembler()
    assembler.ingestChunk({ choices: [{ index: 0, delta: { content: 'ok' }, finish_reason: 'stop' }] })
    assembler.ingestChunk({ choices: [], usage: { prompt_tokens: 20, cache_read_tokens: 7, cache_write_tokens: 4, ...fields } })
    expect(assembler.finalize().usage).toMatchObject({ inputTokens: 20, cachedInputTokens: expected, cacheWriteInputTokens: 4 })
  })

  it('accepts opaque long tool IDs, sparse indexes and additional choices without hidden limits', () => {
    const id = 'provider-call-'.repeat(100)
    const assembler = new OpenAICompatibleProviderTurnAssembler()
    assembler.ingestChunk({
      choices: [
        ...Array.from({ length: 9 }, (_, index) => ({ index: index + 1, delta: { content: 'other choice' }, finish_reason: 'stop' })),
        { index: 0, delta: { tool_calls: [{ index: 50_000, id, type: 'function', function: { name: 'read', arguments: '{}' } }] }, finish_reason: 'tool_calls' },
      ],
    })
    expect(assembler.finalize()).toMatchObject({ protocolValid: true, toolCalls: [{ id, index: 50_000, status: 'ready' }] })
  })

  it('does not let a caller diagnostic cap or malformed accounting invalidate a completed response', () => {
    const assembler = new OpenAICompatibleProviderTurnAssembler({ limits: { maxEvidenceEntries: 1 } })
    assembler.ingestChunk({ choices: [], usage: { prompt_tokens: -1, completion_tokens: 'unknown', total_tokens: null } })
    assembler.ingestChunk({ choices: [{ index: 0, delta: { content: 'Complete.' }, finish_reason: 'stop' }] })
    expect(assembler.finalize()).toMatchObject({ content: 'Complete.', protocolValid: true, evidenceTruncated: true })

    const incomplete = new OpenAICompatibleProviderTurnAssembler({ limits: { maxEvidenceEntries: 1 } })
    incomplete.ingestChunk({ choices: [], usage: 'unknown' })
    incomplete.ingestChunk({ choices: [{ index: 0, delta: { content: 'Interrupted.' }, finish_reason: null }] })
    expect(incomplete.finalize()).toMatchObject({ protocolValid: false, evidenceTruncated: true })
  })

  it.each([
    { label: 'answer', payload: { content: 'Answer.' }, text: ['Answer.'] },
    { label: 'refusal', payload: { content: null, refusal: 'Cannot answer.' }, text: ['Cannot answer.'] },
    { label: 'answer and refusal', payload: { content: 'Answer.', refusal: 'Cannot answer.' }, text: ['Answer.', 'Cannot answer.'] },
  ])('emits non-stream reasoning before the $label', ({ payload, text }) => {
    const assembler = new OpenAICompatibleProviderTurnAssembler()
    const events = assembler.ingestCompletion({
      choices: [{
        index: 0,
        message: { role: 'assistant', ...payload, reasoning_content: 'Thought.' },
        finish_reason: 'stop',
      }],
    })

    expect(events.filter(event => event.type === 'content_delta' || event.type === 'reasoning_delta')).toEqual([
      { type: 'reasoning_delta', delta: 'Thought.' },
      ...text.map(delta => ({ type: 'content_delta', delta })),
    ])
    expect(assembler.finalize()).toMatchObject({
      content: text.join(''),
      reasoningContent: 'Thought.',
      protocolValid: true,
      refusalObserved: 'refusal' in payload,
    })
  })

  it('preserves text and reasoning chronology across stream chunks', () => {
    const assembler = new OpenAICompatibleProviderTurnAssembler()
    const events = [
      { content: 'Introduction.' },
      { reasoning_content: 'Further thought.' },
      { content: 'Answer.' },
    ].flatMap(delta => assembler.ingestChunk({ choices: [{ index: 0, delta, finish_reason: null }] }))
    assembler.ingestChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })

    expect(events).toEqual([
      { type: 'content_delta', delta: 'Introduction.' },
      { type: 'reasoning_delta', delta: 'Further thought.' },
      { type: 'content_delta', delta: 'Answer.' },
    ])
    expect(assembler.finalize()).toMatchObject({ content: 'Introduction.Answer.', reasoningContent: 'Further thought.', protocolValid: true })
  })

  it('preserves large and deep tool arguments and long text/reasoning without implicit budgets', () => {
    let nested: Record<string, unknown> = { value: 1 }
    for (let index = 0; index < 200; index++) nested = { value: nested }
    const argumentsJson = JSON.stringify({ content: 'x'.repeat(4 * 1024 * 1024 + 1), values: Array.from({ length: 262_143 }, () => 0), nested })
    const call = { id: 'large-call', type: 'function', function: { name: 'write', arguments: argumentsJson } }
    const turn = assembleOpenAICompatibleCompletion({ choices: [{ index: 0, message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }] })
    expect(turn.protocolValid).toBe(true)
    expect(turn.toolCalls[0]!.status).toBe('ready')
    expect(turn.toolCalls[0]!.argumentsJson).toBe(argumentsJson)

    const stream = new OpenAICompatibleProviderTurnAssembler()
    for (let offset = 0; offset < argumentsJson.length; offset += 997) {
      stream.ingestChunk({
        choices: [{
          index: 0,
          delta: { tool_calls: [{ ...call, index: 0, function: { name: 'write', arguments: argumentsJson.slice(offset, offset + 997) } }] },
          finish_reason: null,
        }],
      })
    }
    stream.ingestChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] })
    const streamed = stream.finalize()
    expect(streamed.protocolValid).toBe(true)
    expect(streamed.toolCalls[0]!.argumentsJson).toBe(argumentsJson)

    const text = '正文😀'.repeat(1_100_000)
    const longAssembler = new OpenAICompatibleProviderTurnAssembler()
    longAssembler.ingestChunk({ choices: [{ index: 0, delta: { content: text, reasoning_content: text }, finish_reason: null }] })
    longAssembler.ingestChunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })
    expect(longAssembler.finalize()).toMatchObject({ content: text, reasoningContent: text, protocolValid: true })

    const bounded = new OpenAICompatibleProviderTurnAssembler({ limits: { maxContentChars: 2, maxReasoningChars: 2 } })
    bounded.ingestChunk({ choices: [{ index: 0, delta: { content: 'long', reasoning_content: 'long' }, finish_reason: 'stop' }] })
    expect(bounded.finalize()).toMatchObject({ content: 'lo', reasoningContent: 'lo', protocolValid: false })
  })

  it('lowers non-streaming calls, reassembles interleaved streaming calls, and remaps duplicate index 0 calls', () => {
    const turn = assembleOpenAICompatibleCompletion({
      choices: [{
        index: 0,
        finish_reason: 'tool_calls',
        logprobs: null,
        message: {
          role: 'assistant',
          content: null,
          refusal: null,
          tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'file_read', arguments: '{"path":"README.md"}' } }],
        },
      }],
    } as unknown as Completion)
    expect(turn.toolCalls).toEqual([{
      index: 0,
      id: 'call-1',
      name: 'file_read',
      argumentsJson: '{"path":"README.md"}',
      status: 'ready',
      issues: [],
      parsedArguments: { path: 'README.md' },
    }])
    expect(turn.toolCalls[0]).not.toHaveProperty('function')

    const interleaved = new OpenAICompatibleProviderTurnAssembler()
    interleaved.ingestChunk({
      choices: [{
        index: 0,
        finish_reason: null,
        delta: {
          tool_calls: [
            { index: 1, id: 'call-b', type: 'function', function: { name: 'file_read', arguments: '{"path":"b' } },
            { index: 0, id: 'call-a', type: 'function', function: { name: 'file_read', arguments: '{"path":"a' } },
          ],
        },
      }],
    } as unknown as Chunk)
    interleaved.ingestChunk({
      choices: [{
        index: 0,
        finish_reason: null,
        delta: {
          tool_calls: [
            { index: 0, function: { arguments: '.txt"}' } },
            { index: 1, function: { arguments: '.txt"}' } },
          ],
        },
      }],
    } as unknown as Chunk)
    interleaved.ingestChunk({ choices: [{ index: 0, finish_reason: 'tool_calls', delta: {} }] } as unknown as Chunk)
    expect(interleaved.finalize().toolCalls.map(({ index, id, name, argumentsJson, status }) => ({ index, id, name, argumentsJson, status }))).toEqual([
      { index: 0, id: 'call-a', name: 'file_read', argumentsJson: '{"path":"a.txt"}', status: 'ready' },
      { index: 1, id: 'call-b', name: 'file_read', argumentsJson: '{"path":"b.txt"}', status: 'ready' },
    ])

    const remapped = new OpenAICompatibleProviderTurnAssembler()
    remapped.ingestChunk({
      choices: [{ index: 0, finish_reason: null, delta: { tool_calls: [{ index: 0, id: 'call-first', type: 'function', function: { name: 'file_read', arguments: '{"path":"a.txt"}' } }] } }],
    } as unknown as Chunk)
    remapped.ingestChunk({
      choices: [{ index: 0, finish_reason: null, delta: { tool_calls: [{ index: 0, id: 'call-second', type: 'function', function: { name: 'file_read', arguments: '{"path":"b' } }] } }],
    } as unknown as Chunk)
    remapped.ingestChunk({
      choices: [{ index: 0, finish_reason: 'tool_calls', delta: { tool_calls: [{ index: 0, function: { arguments: '.txt"}' } }] } }],
    } as unknown as Chunk)
    const remappedTurn = remapped.finalize()
    expect(remappedTurn.protocolValid).toBe(true)
    expect(remappedTurn.toolCalls.map(({ index, id, name, argumentsJson, status }) => ({ index, id, name, argumentsJson, status }))).toEqual([
      { index: 0, id: 'call-first', name: 'file_read', argumentsJson: '{"path":"a.txt"}', status: 'ready' },
      { index: 1, id: 'call-second', name: 'file_read', argumentsJson: '{"path":"b.txt"}', status: 'ready' },
    ])
  })

  it('marks malformed JSON, excessive depth, and invalid tool names as non-executable evidence', () => {
    const badJson = assembleOpenAICompatibleCompletion({
      choices: [{
        index: 0,
        finish_reason: 'tool_calls',
        logprobs: null,
        message: { role: 'assistant', content: null, refusal: null, tool_calls: [{ id: 'call-bad', type: 'function', function: { name: 'file_read', arguments: '{bad-json' } }] },
      }],
    } as unknown as Completion)
    expect(badJson.toolCalls[0]).toMatchObject({ id: 'call-bad', name: 'file_read', argumentsJson: '{bad-json', status: 'malformed', issues: ['arguments_invalid_json'] })
    expect(badJson.protocolValid).toBe(true)

    const depthBounded = new OpenAICompatibleProviderTurnAssembler({ limits: { maxToolArgumentsJsonDepth: 1 } })
    depthBounded.ingestCompletion({
      choices: [{
        index: 0,
        finish_reason: 'tool_calls',
        logprobs: null,
        message: { role: 'assistant', content: null, refusal: null, tool_calls: [{ id: 'call-deep', type: 'function', function: { name: 'file_read', arguments: '{"a":{"b":{}}}' } }] },
      }],
    } as unknown as Completion)
    expect(depthBounded.finalize().toolCalls[0]).toMatchObject({ status: 'malformed', issues: ['arguments_json_depth_exceeded'] })

    const invalidName = assembleOpenAICompatibleCompletion({
      choices: [{
        index: 0,
        finish_reason: 'tool_calls',
        logprobs: null,
        message: { role: 'assistant', content: null, refusal: null, tool_calls: [{ id: 'call-unsafe', type: 'function', function: { name: 'unsafe.name', arguments: '{}' } }] },
      }],
    } as unknown as Completion)
    expect(invalidName.toolCalls[0]).toMatchObject({ id: 'call-unsafe', name: 'unsafe.name', status: 'malformed', issues: ['invalid_name'] })
    expect(invalidName.protocolValid).toBe(false)
  })

  it('retains streamed and non-stream refusals and ingests Qwen/MiniMax cache aliases with fallback', () => {
    const stream = new OpenAICompatibleProviderTurnAssembler()
    const events = stream.ingestChunk({
      choices: [{ index: 0, finish_reason: 'stop', delta: { refusal: 'I cannot provide that result.' } }],
    } as unknown as Chunk)
    expect(events).toContainEqual({ type: 'content_delta', delta: 'I cannot provide that result.' })
    expect(stream.finalize()).toMatchObject({ content: 'I cannot provide that result.', refusalObserved: true, protocolValid: true })

    for (const content of [null, '{"direction":"left"}']) {
      const turn = assembleOpenAICompatibleCompletion({
        choices: [{ index: 0, finish_reason: 'stop', logprobs: null, message: { role: 'assistant', content, refusal: 'The requested output was refused.' } }],
      } as unknown as Completion)
      expect(turn.refusalObserved).toBe(true)
      expect(turn.content).toContain('The requested output was refused.')
      expect(turn.protocolValid).toBe(true)
    }

    const qwenAssembler = new OpenAICompatibleProviderTurnAssembler()
    qwenAssembler.ingestCompletion({
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 50,
        total_tokens: 1050,
        prompt_tokens_details: { cache_read_input_tokens: 600, cache_creation_input_tokens: 300 },
      },
    } as unknown as Completion)
    expect(qwenAssembler.finalize().usage).toEqual({
      inputTokens: 1000,
      outputTokens: 50,
      totalTokens: 1050,
      cachedInputTokens: 600,
      cacheWriteInputTokens: 300,
    })

    const fallbackAssembler = new OpenAICompatibleProviderTurnAssembler()
    fallbackAssembler.ingestCompletion({
      choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'ok' } }],
      usage: {
        prompt_tokens: 500,
        completion_tokens: 20,
        total_tokens: 520,
        prompt_tokens_details: { cached_tokens: 'bad', cache_creation_tokens: 120 },
        prompt_cache_hit_tokens: 350,
      },
    } as unknown as Completion)
    expect(fallbackAssembler.finalize().usage).toEqual({
      inputTokens: 500,
      outputTokens: 20,
      totalTokens: 520,
      cachedInputTokens: 350,
      cacheWriteInputTokens: 120,
    })
  })
})

describe('portable OpenAI-compatible native continuation', () => {
  const config = { provider: ' Google ', baseUrl: ' https://provider.example/v1 ' }
  const fingerprint = (endpoint: string) => `fingerprint:${endpoint}`
  const scope = resolveOpenAICompatibleContinuationScope(config, 'gemini-3-test', fingerprint)
  const chunk = (delta: Record<string, unknown>, finishReason: string | null = null) => ({
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  })

  it.each(['repeat', ''])('replays only the last DeepSeek reasoning segment (%j) after signed server steps', tail => {
    const route = resolveOpenAICompatibleContinuationScope({ provider: 'deepseek' }, 'deepseek-flash', fingerprint)
    expect(route).toEqual(resolveOpenAICompatibleContinuationScope(
      { provider: 'deepseek', baseUrl: 'https://api.deepseek.com' }, 'deepseek-flash', fingerprint,
    ))
    const collector = new OpenAICompatibleContinuationCollector()
    const assembler = new OpenAICompatibleProviderTurnAssembler()
    const steps = [0, 1].map(index => ({ index, reasoning_content: 'repeat', calls: [{ signature: 'opaque' }] }))
    const frames = [
      ...steps.flatMap(({ index }) => [
        chunk({ reasoning_content: 'repeat' }),
        { choices: [{ index: 0, delta: {}, server_tool_event: { type: 'step_reasoning_done', step: index } }] },
      ]),
      ...(tail ? [chunk({ reasoning_content: tail })] : []),
      chunk({ content: 'answer', server_tool_calls: steps }, 'stop'),
    ]
    for (const frame of frames) { collector.ingest(frame, true); assembler.ingestChunk(frame) }
    const turn = assembler.finalize()
    expect(turn.reasoningContent).toBe('repeatrepeat' + tail)
    const providerContinuation = JSON.parse(JSON.stringify(collector.finish(route, turn)))
    expect(projectOpenAICompatibleContinuation({ providerContinuation }, route, { role: 'assistant' }))
      .toEqual({ role: 'assistant', reasoning_content: tail, server_tool_calls: steps })
    expect(collector.finish(scope, turn)?.data.reasoning_content).toBe(turn.reasoningContent)
  })

  it.each([undefined, 1, 0])('keeps all reasoning if the DeepSeek boundary (%s) lacks a matching final step', step => {
    const collector = new OpenAICompatibleContinuationCollector()
    collector.ingest(chunk({ reasoning_content: 'first' }), true)
    if (step !== undefined) collector.ingest({ choices: [{ server_tool_event: { type: 'step_reasoning_done', step } }] }, true)
    collector.ingest(chunk({
      reasoning_content: 'last',
      server_tool_calls: [{ index: 0, reasoning_content: step === 0 ? 'different' : 'first' }],
    }, 'stop'), true)
    const route = resolveOpenAICompatibleContinuationScope({ provider: 'deepseek' }, 'deepseek-flash', fingerprint)
    expect(collector.finish(route, new OpenAICompatibleProviderTurnAssembler().finalize())?.data.reasoning_content).toBe('firstlast')
  })

  it.each(['volcengine', 'qwen'])('preserves an opaque, standalone %s frame only within its route', provider => {
    const original = resolveOpenAICompatibleContinuationScope({ provider }, 'model', fingerprint)
    const collector = new OpenAICompatibleContinuationCollector()
    const turn = new OpenAICompatibleProviderTurnAssembler().finalize()
    collector.ingest(chunk({ encrypted_content: 42 }), true)
    expect(collector.finish(original, turn)).toBeUndefined()
    const encrypted_content = '  opaque+/== '
    collector.ingest(chunk({ encrypted_content }), true)
    collector.ingest(chunk({ encrypted_content }), true)
    collector.ingest(chunk({ encrypted_content: '' }), true)
    expect(collector.finish(scope, turn)).toBeUndefined()
    const stored = { providerContinuation: JSON.parse(JSON.stringify(collector.finish(original, turn))) }
    const wire = { role: 'assistant', content: 'visible' }
    expect(projectOpenAICompatibleContinuation(stored, original, wire)).toEqual({ ...wire, encrypted_content })
    for (const change of [{ modelId: 'another' }, { provider: 'custom' }, { endpointScope: 'other' }, { protocolAdapterId: 'other' }]) {
      expect(projectOpenAICompatibleContinuation(stored, { ...original, ...change }, wire)).toBe(wire)
    }
  })

  it('restores private continuation fields only on the same channel adapter', () => {
    const scoped = (id?: string, revision?: string) =>
      resolveOpenAICompatibleContinuationScope({ ...config, protocolAdapterId: id }, 'm', fingerprint, revision)
    const collector = new OpenAICompatibleContinuationCollector()
    collector.ingest(chunk({ reasoning_content: 'Route-specific reasoning' }), true)
    const turn = new OpenAICompatibleProviderTurnAssembler().finalize()
    const wire = { role: 'assistant', content: 'Visible reply' }
    const routes = [scoped(), scoped('kit:first', 'v1'), scoped('kit:first', 'v2'), scoped('kit:second', 'v1')]
    for (const original of routes) {
      const persisted = { providerContinuation: JSON.parse(JSON.stringify(collector.finish(original, turn))) }
      for (const current of routes) {
        const projected = projectOpenAICompatibleContinuation(persisted, current, wire)
        expect(projected).toEqual(original === current ? { ...wire, reasoning_content: 'Route-specific reasoning' } : wire)
      }
    }
    const legacy = { providerContinuation: JSON.parse(JSON.stringify(collector.finish(scoped('kit:first'), turn))) }
    expect(projectOpenAICompatibleContinuation(legacy, scoped('kit:first'), wire)).toBe(wire)
    expect(projectOpenAICompatibleContinuation(legacy, scoped('kit:first', 'v1'), wire)).toBe(wire)
  })

  it.each([true, false])('captures the first positional choice without index and replays native fields (streaming=%s)', streaming => {
    const collector = new OpenAICompatibleContinuationCollector()
    const assembler = new OpenAICompatibleProviderTurnAssembler()
    const message = {
      role: 'assistant',
      content: null,
      reasoning_content: 'Native thought.',
      extra_content: { google: { message_signature: 'message-state' } },
      tool_calls: [{ index: 0, id: 'call-positional', type: 'function', function: { name: 'lookup', arguments: '{}' }, extra_content: { google: { thought_signature: 'tool-state' } } }],
    }
    const value = {
      choices: [
        { ...(streaming ? { delta: message } : { message }), finish_reason: 'tool_calls' },
        { ...(streaming ? { delta: { reasoning_content: 'Other choice.' } } : { message: { ...message, reasoning_content: 'Other choice.' } }), finish_reason: 'stop' },
      ],
    }
    collector.ingest(value, streaming)
    if (streaming) assembler.ingestChunk(value)
    else assembler.ingestCompletion(value)
    const turn = assembler.finalize()
    expect(turn.protocolValid).toBe(true)
    const continuation = collector.finish(scope, turn)
    expect(continuation).toBeDefined()
    const persisted = JSON.parse(JSON.stringify(continuation))
    expect(projectOpenAICompatibleContinuation({ providerContinuation: persisted }, scope, { tool_calls: [{ id: 'call-positional' }] }))
      .toMatchObject({
        reasoning_content: 'Native thought.',
        extra_content: message.extra_content,
        tool_calls: [{ id: 'call-positional', extra_content: { google: { thought_signature: 'tool-state' } } }],
      })
  })

  it.each([true, false])('retains OpenRouter reasoning blocks in wire order through storage (streaming=%s)', streaming => {
    const collector = new OpenAICompatibleContinuationCollector()
    const blocks = [
      { index: 1, type: 'reasoning.text', text: 'a', signature: 'sig' },
      { index: 1, type: 'reasoning.encrypted', data: 'opaque' },
    ]
    if (streaming) {
      for (const block of blocks) collector.ingest(chunk({ reasoning_details: [block] }), true)
    } else {
      collector.ingest({ choices: [{ message: { reasoning_details: blocks } }] }, false)
    }
    const providerContinuation = JSON.parse(JSON.stringify(collector.finish(scope, new OpenAICompatibleProviderTurnAssembler().finalize())))
    const wire = { role: 'assistant' }
    expect(projectOpenAICompatibleContinuation({ providerContinuation }, scope, wire)).toEqual({ ...wire, reasoning_details: blocks })
    expect(projectOpenAICompatibleContinuation({ providerContinuation }, { ...scope, endpointScope: 'elsewhere' }, wire)).toBe(wire)
  })

  it('uses an explicit zero choice and rejects invalid explicit choice indices', () => {
    const collector = new OpenAICompatibleContinuationCollector()
    const assembler = new OpenAICompatibleProviderTurnAssembler()
    const value = {
      choices: [
        { index: 1, delta: { content: 'Other.', reasoning_content: 'Other thought.' }, finish_reason: 'stop' },
        { index: 0, delta: { content: 'Selected.', reasoning_content: 'Selected thought.' }, finish_reason: 'stop' },
      ],
    }
    collector.ingest(value, true)
    assembler.ingestChunk(value)
    const turn = assembler.finalize()
    expect(turn.content).toBe('Selected.')
    expect(collector.finish(scope, turn)?.data.reasoning_content).toBe('Selected thought.')

    for (const index of [null, '0', -1, 0.5, 1]) {
      const badCollector = new OpenAICompatibleContinuationCollector()
      const badAssembler = new OpenAICompatibleProviderTurnAssembler()
      const badValue = {
        choices: [
          { index, delta: { content: 'Other.', reasoning_content: 'Other thought.' }, finish_reason: 'stop' },
          { delta: { content: 'Position one.', reasoning_content: 'Position one thought.' }, finish_reason: 'stop' },
        ],
      }
      badCollector.ingest(badValue, true)
      badAssembler.ingestChunk(badValue)
      const badTurn = badAssembler.finalize()
      expect(badTurn.content).toBe('')
      expect(badCollector.finish(scope, badTurn)).toBeUndefined()
    }
  })

  it('merges native stream extensions, pairs signatures, and isolates mismatched routes', () => {
    const collector = new OpenAICompatibleContinuationCollector()
    const assembler = new OpenAICompatibleProviderTurnAssembler()
    const signature = { google: { thought_signature: 'signature', future_field: { retained: true } } }
    const chunks = [
      chunk({ reasoning_content: 'Thought. ', extra_content: { google: { future_message: { one: true } } } }),
      chunk({
        reasoning_content: 'More thought.',
        extra_content: { google: { future_message: { two: true } } },
        tool_calls: [
          { index: 0, function: { arguments: '{"query":' }, extra_content: signature },
          { index: 1, id: 'call-b', type: 'function', function: { name: 'lookup', arguments: '{"query":"B"}' } },
        ],
      }),
      chunk({ tool_calls: [{ index: 0, id: 'call-a', type: 'function', function: { name: 'lookup', arguments: '"A"}' }, extra_content: { google: { later: true } } }] }, 'tool_calls'),
    ]
    for (const value of chunks) { collector.ingest(value, true); assembler.ingestChunk(value) }
    const continuation = collector.finish(scope, assembler.finalize())!
    expect(continuation).toMatchObject({
      schemaVersion: 1,
      provider: 'google',
      modelId: 'gemini-3-test',
      data: {
        reasoning_content: 'Thought. More thought.',
        endpointScope: 'fingerprint:https://provider.example/v1',
        extra_content: { google: { future_message: { one: true, two: true } } },
        toolCalls: [{ id: 'call-a', extra_content: { google: { ...signature.google, later: true } } }],
      },
    })
    expect(Object.isFrozen(continuation.data)).toBe(true)
    signature.google.thought_signature = 'changed by caller'

    const wire = { role: 'assistant', tool_calls: [{ id: 'call-b' }, { id: 'call-a' }] }
    const replay = projectOpenAICompatibleContinuation({ providerContinuation: continuation }, scope, wire)
    expect(replay).toMatchObject({
      reasoning_content: 'Thought. More thought.',
      tool_calls: [
        { id: 'call-b' },
        { id: 'call-a', extra_content: { google: { thought_signature: 'signature', later: true } } },
      ],
    })
    expect((replay.tool_calls as Record<string, unknown>[])[0]).not.toHaveProperty('extra_content')
    expect(wire.tool_calls[1]).not.toHaveProperty('extra_content')

    for (const different of [{ ...scope, provider: 'other' }, { ...scope, modelId: 'other' }, { ...scope, protocol: 'other' }, { ...scope, endpointScope: 'other' }]) {
      expect(projectOpenAICompatibleContinuation({ providerContinuation: continuation }, different, wire)).toBe(wire)
    }
    expect(projectOpenAICompatibleContinuation({}, scope, wire)).toBe(wire)

    const emptyCollector = new OpenAICompatibleContinuationCollector()
    const emptyAssembler = new OpenAICompatibleProviderTurnAssembler()
    const nonStream = {
      choices: [{
        index: 0,
        finish_reason: 'tool_calls',
        message: {
          role: 'assistant',
          content: null,
          reasoning_content: '',
          extra_content: { future: ['opaque', { kept: true }] },
          tool_calls: [{ id: 'whole', type: 'function', function: { name: 'lookup', arguments: '{}' }, extra_content: { google: { thought_signature: 'whole-signature' } } }],
        },
      }],
    }
    emptyCollector.ingest(nonStream, false)
    emptyAssembler.ingestCompletion(nonStream)
    const emptyTurn = emptyAssembler.finalize()
    const persisted = JSON.parse(JSON.stringify(emptyCollector.finish(scope, emptyTurn)!))
    expect(projectOpenAICompatibleContinuation({ providerContinuation: persisted }, scope, { tool_calls: [{ id: 'whole' }] }))
      .toMatchObject({
        reasoning_content: '',
        extra_content: nonStream.choices[0].message.extra_content,
        tool_calls: [{ id: 'whole', extra_content: { google: { thought_signature: 'whole-signature' } } }],
      })

    const visibleOnly = new OpenAICompatibleContinuationCollector()
    visibleOnly.ingest(chunk({ content: 'Native-looking display text.' }), true)
    expect(visibleOnly.finish(scope, emptyTurn)).toBeUndefined()

    const fingerprintEndpoint = (endpoint: string) => {
      expect(endpoint).toBe('https://api.deepseek.com')
      return 'deepseek-route'
    }
    expect(resolveOpenAICompatibleContinuationScope({ provider: 'deepseek' }, 'deepseek-chat', fingerprintEndpoint).endpointScope).toBe('deepseek-route')
  })
})
