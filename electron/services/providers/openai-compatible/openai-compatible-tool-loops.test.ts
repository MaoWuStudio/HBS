// SPDX-License-Identifier: MPL-2.0
import OpenAI from 'openai'
import {
  createHarnessCore,
  type HarnessEvent,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessTool,
} from '@hongbaoshu/harness-core'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { collectModelEvents, createTestProviderConfig } from '../test-support'
import { createOpenAICompatibleHarnessModel } from './openai-compatible-harness-model'
import {
  CONFIG,
  TOOL_RESULT_PNG_DATA,
  chunk,
  collectCoreEvents,
  completionCreateMock,
  completionStream,
  createModelWithClient,
  modelRequest,
  text,
  toolResultImage,
  usage,
} from './test-support/harness-model-fixture'

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
})

describe('OpenAI-compatible Core tool loop invariants', () => {
  it('allows a structured-output investigation to use its admitted Chat Completions tool before the final JSON', async () => {
    let calls = 0
    const create = completionCreateMock(() => {
      const first = ++calls === 1
      return completionStream(chunk(
        first
          ? { tool_calls: [{ index: 0, id: 'structured-read', type: 'function', function: { name: 'read', arguments: '{}' } }] }
          : { content: '{"direction":"left"}' },
        first ? 'tool_calls' : 'stop',
      ))
    })
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [text('Observed left')] }))
    const core = createHarnessCore({
      model: createModelWithClient(create).model,
      compactor: null,
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }],
    })
    const finalOutput = {
      name: 'direction',
      toolMode: 'available' as const,
      jsonSchema: {
        type: 'object' as const,
        properties: { direction: { type: 'string' as const } },
        required: ['direction'],
        additionalProperties: false as const,
      },
    }
    const events = await collectCoreEvents(core.runTurn({
      sessionId: 'compatible-structured-tools',
      message: [text('Inspect and return the direction.')],
      finalOutput,
    }))
    expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'turn_completed' })
    expect(execute).toHaveBeenCalledOnce()
    expect(create).toHaveBeenCalledTimes(2)
    expect(events.find((event) => event.type === 'final_output')).toMatchObject({
      output: { canonicalJson: '{"direction":"left"}' },
    })
  })

  it('executes large tool arguments and preserves them in the next model request', async () => {
    const input = { content: 'x'.repeat(4 * 1024 * 1024 + 1), values: Array.from({ length: 262_143 }, () => 0) }
    const requests: Record<string, unknown>[] = []
    const create = completionCreateMock((body) => {
      requests.push(body)
      return completionStream(requests.length === 1
        ? chunk({ tool_calls: [{ index: 0, id: 'large-input', type: 'function', function: { name: 'write', arguments: JSON.stringify(input) } }] }, 'tool_calls', { usage: usage() })
        : chunk({ content: 'Done.' }, 'stop', { usage: usage() }))
    })
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [text('saved')] }))
    const stringSchema = { type: 'string' as const }
    const tool: HarnessTool = {
      name: 'write',
      inputSchema: {
        type: 'object',
        properties: {
          ...Object.fromEntries(Array.from({ length: 17_000 }, (_, index) => [`optional${index}`, stringSchema])),
          content: stringSchema,
          values: { type: 'array', items: { type: 'number' } },
        },
      },
      execute,
    }
    const core = createHarnessCore({
      model: createModelWithClient(create).model,
      compactor: null,
      tools: [tool],
      config: { context: { defaultContextWindowTokens: 20_000_000 } },
    })
    const events = await collectCoreEvents(core.runTurn({
      sessionId: 'large-tool-input',
      message: [text('Save the complete input.')],
    }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(execute).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(2)
    const assistant = (requests[1]!.messages as Array<{ tool_calls?: Array<{ function: { arguments: string } }> }>)
      .find((message) => message.tool_calls?.length)
    const retained = JSON.parse(assistant!.tool_calls![0]!.function.arguments)
    expect(retained.content).toBe(input.content)
    expect(retained.values.length).toBe(input.values.length)
  }, 15_000)

  it('returns malformed arguments to the model for correction without executing them', async () => {
    const requests: Record<string, unknown>[] = []
    const create = completionCreateMock((body) => {
      requests.push(body)
      if (requests.length > 2) return completionStream(chunk({ content: 'Done.' }, 'stop', { usage: usage() }))
      return completionStream(chunk({
        tool_calls: [{
          index: 0,
          id: `correct-${requests.length}`,
          type: 'function',
          function: { name: 'read', arguments: requests.length === 1 ? '{broken' : '{}' },
        }],
      }, 'tool_calls', { usage: usage() }))
    })
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [text('observed')] }))
    const core = createHarnessCore({
      model: createModelWithClient(create).model,
      compactor: null,
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }],
    })
    const events = await collectCoreEvents(core.runTurn({
      sessionId: 'correct-tool-arguments',
      message: [text('Read the record.')],
    }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(execute).toHaveBeenCalledOnce()
    expect(requests).toHaveLength(3)
    expect(requests[1]!.messages).toEqual(expect.arrayContaining([expect.objectContaining({
      role: 'tool',
      tool_call_id: 'correct-1',
      content: expect.stringContaining('Correct the arguments'),
    })]))
  })

  it.each(['deepseek', 'openai', 'google', 'custom', 'openrouter'])(
    'keeps the full input prefix across %s tool continuations with external context',
    async (provider) => {
      const requests: Record<string, unknown>[] = []
      const create = completionCreateMock((request) => {
        requests.push(request)
        const step = requests.length
        return completionStream(chunk(step <= 2 ? {
          content: 'Inspecting.',
          ...(provider === 'deepseek' ? { reasoning_content: `Reasoning ${step}.` } : {}),
          ...(provider === 'openrouter' ? { reasoning_details: [{ type: 'reasoning.encrypted', index: 0, data: `opaque-${step}` }] } : {}),
          tool_calls: [{ index: 0, id: `call-${step}`, type: 'function', function: { name: 'read', arguments: '{}' } }],
        } : { content: 'Done.' }, step <= 2 ? 'tool_calls' : 'stop', { id: `completion-${step}`, usage: usage() }))
      })
      const execute = vi.fn(async () => ({ status: 'completed' as const, content: [text('Observed.')] }))
      const core = createHarnessCore({
        model: createModelWithClient(create, createTestProviderConfig({ ...CONFIG, provider, model: 'fixture-model' })).model,
        compactor: null,
        tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }],
      })
      const events = await collectCoreEvents(core.runTurn({
        sessionId: `context-prefix-${provider}`,
        message: [text('Inspect twice.')],
        systemPrompt: 'Use observations.',
        context: [{ id: 'workspace', content: [text('Current workspace.')] }],
        reasoning: { enabled: true, effort: 'high' },
      }))
      expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
      expect(execute).toHaveBeenCalledTimes(2)
      expect(requests).toHaveLength(3)
      for (let index = 1; index < requests.length; index += 1) {
        const previous = requests[index - 1]!.messages as Record<string, unknown>[]
        const current = requests[index]!.messages as Record<string, unknown>[]
        expect(current.slice(0, previous.length)).toEqual(previous)
        expect(requests[index]!.tools).toEqual(requests[0]!.tools)
      }
      if (provider === 'openrouter') {
        expect((requests[2]!.messages as Record<string, unknown>[])
          .filter((message) => message.role === 'assistant')
          .map((message) => message.reasoning_details)).toEqual([1, 2].map((step) => [{ type: 'reasoning.encrypted', index: 0, data: `opaque-${step}` }]))
      }
      if (provider === 'deepseek') {
        expect(requests[2]!.messages).toEqual(expect.arrayContaining([
          expect.objectContaining({ reasoning_content: 'Reasoning 1.' }),
          expect.objectContaining({ reasoning_content: 'Reasoning 2.' }),
        ]))
      }
      const next = await collectCoreEvents(core.runTurn({
        sessionId: `context-prefix-${provider}`,
        message: [text('Next task.')],
        context: [{ id: 'workspace', content: [text('Updated workspace.')] }],
      }))
      expect(next.at(-1)).toMatchObject({ type: 'turn_completed' })
      expect(JSON.stringify(requests[3]!.messages)).not.toContain('Current workspace.')
      expect((requests[3]!.messages as Record<string, unknown>[]).at(-1)).toEqual({
        role: 'user',
        content: '[Harness external context "workspace"]\nUpdated workspace.\n[End Harness external context]\n',
      })
    },
  )

  it.each([false, true])('replays deep tool arguments through the SDK and lets Core handle Host-owned or correctable parameters (host=%s)', async (host) => {
    const argumentsJson = '{"payload":' + '{"value":'.repeat(3_000) + '"leaf"' + '}'.repeat(3_000) + '}'
    let requests = 0
    const client = new OpenAI({
      apiKey: 'synthetic',
      baseURL: 'https://compatible.invalid/v1',
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as { messages: Array<{ role: string; tool_calls?: Array<{ function: { arguments: string } }> }> }
        if (++requests === 2) {
          const replay = body.messages.find((message) => message.role === 'assistant')!.tool_calls![0]!.function.arguments
          expect(replay).toBe(argumentsJson)
          expect(body.messages.some((message) => message.role === 'tool')).toBe(true)
        }
        const events = requests === 1
          ? [chunk({ tool_calls: [{ index: 0, id: 'deep-call', type: 'function', function: { name: 'accept_value', arguments: argumentsJson } }] }, 'tool_calls')]
          : [chunk({ content: 'Finished after the tool feedback' }, 'stop')]
        return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    })
    const execute = vi.fn<HarnessTool['execute']>(async () => ({ status: 'completed', content: [text('accepted')] }))
    const tool: HarnessTool = host
      ? {
          name: 'accept_value',
          schemaValidation: 'host',
          inputSchema: { type: 'object', properties: { payload: { type: 'object', additionalProperties: true } }, required: ['payload'], additionalProperties: false },
          validate: () => ({ valid: true, issues: [], truncated: false }),
          execute,
        }
      : {
          name: 'accept_value',
          inputSchema: { type: 'object', properties: { payload: { type: 'string' } }, required: ['payload'], additionalProperties: false },
          execute,
        }
    const model = createOpenAICompatibleHarnessModel({ getClient: () => client, getConfig: () => CONFIG, registerAbortController: () => () => {} })
    const core = createHarnessCore({ model, compactor: null, tools: [tool] })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: `deep-${host}`, message: [text('Call the tool and correct arguments if needed')] })) {
      events.push(event)
    }
    expect(requests).toBe(2)
    expect(execute).toHaveBeenCalledTimes(host ? 1 : 0)
    expect(events.find((event) => event.type === 'tool_result')).toMatchObject({ result: { status: host ? 'completed' : 'failed' } })
    expect(events.at(-1)?.type).toBe('turn_completed')
  })

  it.each([true, false])('executes and completes one call regardless of fragment grouping (grouped=%s)', async (grouped) => {
    const argumentsJson = JSON.stringify({ value: 'a'.repeat(117) })
    const fragments = [...argumentsJson].map((character, offset) => ({
      index: 0,
      ...(offset === 0 ? { id: 'fragmented-call', type: 'function' } : {}),
      function: { ...(offset === 0 ? { name: 'accept_value' } : {}), arguments: character },
    }))
    let requests = 0
    const client = new OpenAI({
      apiKey: 'synthetic',
      baseURL: 'https://compatible.invalid/v1',
      fetch: async () => {
        const chunks = ++requests === 1
          ? [...(grouped ? [chunk({ tool_calls: fragments })] : fragments.map((fragment) => chunk({ tool_calls: [fragment] }))), chunk({}, 'tool_calls')]
          : [chunk({ content: 'Finished' }, 'stop')]
        return new Response(chunks.map((value) => `data: ${JSON.stringify(value)}\n\n`).join('') + 'data: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    })
    const execute = vi.fn<HarnessTool['execute']>(async (context) => {
      expect(context.arguments).toEqual(JSON.parse(argumentsJson))
      return { status: 'completed', content: [text('observed')] }
    })
    const model = createOpenAICompatibleHarnessModel({ getClient: () => client, getConfig: () => CONFIG, registerAbortController: () => () => {} })
    const core = createHarnessCore({
      model,
      compactor: null,
      tools: [{
        name: 'accept_value',
        inputSchema: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false },
        execute,
      }],
    })
    const events = await collectCoreEvents(core.runTurn({ sessionId: `fragments-${grouped}`, message: [text('Call the tool.')] }))
    expect(requests).toBe(2)
    expect(execute).toHaveBeenCalledOnce()
    expect(events.filter((event) => event.type === 'tool_result')).toHaveLength(1)
    expect(events.at(-1)?.type).toBe('turn_completed')
  })

  it.each([['first', 'different'], ['first', 'bad\nidentity'], ['first', 42]] as const)(
    'continues a complete tool transaction despite inconsistent completion metadata %j',
    async (first, next) => {
      let calls = 0
      const create = completionCreateMock(() => ++calls === 1
        ? completionStream(
            chunk({ content: 'Partial' }, null, { id: first }),
            chunk({ tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name: 'observe', arguments: '{}' } }] }, 'tool_calls', { id: next }),
          )
        : completionStream(chunk({ content: 'Observed.' }, 'stop')))
      const execute = vi.fn(() => ({ status: 'completed' as const, content: [text('Observed once.')] }))
      const core = createHarnessCore({
        model: createModelWithClient(create).model,
        compactor: null,
        tools: [{ name: 'observe', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, execute }],
      })
      const events = await collectCoreEvents(core.runTurn({ sessionId: 'invalid-completion', message: [text('Observe.')] }))
      expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
      expect(execute).toHaveBeenCalledOnce()
      expect(create).toHaveBeenCalledTimes(2)
    },
  )
})

describe('OpenAI-compatible tool-result image replay, Google replay, and malformed call recovery', () => {
  it('replays tool-result images in both the current continuation and later history', async () => {
    const wireRequests: Record<string, unknown>[] = []
    const create = completionCreateMock((request: Record<string, unknown>) => {
      wireRequests.push(request)
      if (wireRequests.length === 1) {
        return completionStream(chunk({
          tool_calls: [{ index: 0, id: 'call-core-image', type: 'function', function: { name: 'view_image', arguments: '{"path":"map.png"}' } }],
        }, 'tool_calls'))
      }
      if (wireRequests.length === 2) return completionStream(chunk({ content: 'The image is visible.' }, 'stop'))
      if (wireRequests.length === 3) return completionStream(chunk({ content: 'The prior image remains in context.' }, 'stop'))
      throw new Error('Unexpected hidden Provider continuation.')
    })
    const providerModel = createModelWithClient(create).model
    const coreRequests: HarnessModelRequest[] = []
    const recordingModel: HarnessModel = {
      capabilities: providerModel.capabilities,
      stream(request) {
        coreRequests.push(request)
        return providerModel.stream(request)
      },
    }
    const viewImage: HarnessTool = {
      name: 'view_image',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
      execute: () => ({ status: 'completed', content: [text('pixels'), toolResultImage()] }),
    }
    const core = createHarnessCore({ model: recordingModel, tools: [viewImage] })

    const firstTurn = await collectCoreEvents(core.runTurn({
      sessionId: 'core-openai-compatible-image-loop',
      message: [text('Inspect map.png')],
    }))
    const secondTurn = await collectCoreEvents(core.runTurn({
      sessionId: 'core-openai-compatible-image-loop',
      message: [text('What did you inspect?')],
    }))

    expect(firstTurn.at(-1)?.type).toBe('turn_completed')
    expect(secondTurn.at(-1)?.type).toBe('turn_completed')
    expect(wireRequests).toHaveLength(3)
    expect(coreRequests).toHaveLength(3)
    expect(coreRequests[1]?.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'tool'])
    expect(coreRequests[1]?.messages[2]?.content).toEqual([text('pixels'), toolResultImage()])
    expect(coreRequests[1]?.cacheHint.stablePrefixMessageCount).toBe(0)
    expect(coreRequests[2]?.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant', 'user'])
    expect(coreRequests[2]?.messages[2]?.content).toEqual([text('pixels'), toolResultImage()])
    expect(coreRequests[2]?.cacheHint.stablePrefixMessageCount).toBe(4)
    expect(coreRequests[2]?.cacheHint.key).toBe(coreRequests[1]?.cacheHint.key)

    const expectedImageMessage = {
      role: 'user',
      content: [
        { type: 'text', text: 'Host tool-result images for call "call-core-image" follow.' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${TOOL_RESULT_PNG_DATA}` } },
      ],
    }
    expect(wireRequests[1]?.messages).toEqual([
      { role: 'user', content: 'Inspect map.png' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call-core-image', type: 'function', function: { name: 'view_image', arguments: '{"path":"map.png"}' } }],
      },
      { role: 'tool', tool_call_id: 'call-core-image', content: 'pixels' },
      expectedImageMessage,
    ])
    expect(wireRequests[2]?.messages).toEqual([
      { role: 'user', content: 'Inspect map.png' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 'call-core-image', type: 'function', function: { name: 'view_image', arguments: '{"path":"map.png"}' } }],
      },
      { role: 'tool', tool_call_id: 'call-core-image', content: 'pixels' },
      expectedImageMessage,
      { role: 'assistant', content: 'The image is visible.' },
      { role: 'user', content: 'What did you inspect?' },
    ])
  })

  it('rejects a non-replayable Provider call id before Core executes the tool', async () => {
    const create = completionCreateMock(() => completionStream(chunk({
      tool_calls: [{ index: 0, id: ' call-with-wire-whitespace ', type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } }],
    }, 'tool_calls')))
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [text('must not run')] }))
    const core = createHarnessCore({
      model: createModelWithClient(create).model,
      tools: [{
        name: 'read',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
        execute,
      }],
    })
    const events = await collectCoreEvents(core.runTurn({
      sessionId: 'core-invalid-openai-tool-id',
      message: [text('Read a.txt')],
    }))

    expect(create).toHaveBeenCalledOnce()
    expect(execute).not.toHaveBeenCalled()
    expect(events.some((event) => event.type === 'tool_result')).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'openai_compatible_harness_tool_call_invalid' })
  })

  it('keeps separately emitted Google calls distinct when neither includes an index', async () => {
    const create = completionCreateMock(() => completionStream(
      chunk({ tool_calls: [{ id: 'first', type: 'function', function: { name: 'lookup', arguments: '{"query":"first"}' } }] }),
      chunk({ tool_calls: [{ id: 'second', type: 'function', function: { name: 'lookup', arguments: '{"query":"second"}' } }] }),
      chunk({}, 'stop'),
    ))
    const events = await collectModelEvents(createModelWithClient(
      create,
      createTestProviderConfig({ ...CONFIG, provider: 'google' }),
    ).model.stream(modelRequest({
      modelId: 'gemini-3.8-flash',
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }],
    })))
    expect(events.filter((event) => event.type === 'tool_call')).toMatchObject([
      { call: { id: 'first', arguments: { query: 'first' } } },
      { call: { id: 'second', arguments: { query: 'second' } } },
    ])
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' })
  })

  it('routes Google <thought> summaries to reasoning events and keeps only the signature for replay', async () => {
    const create = completionCreateMock(() => completionStream(
      chunk({ role: 'assistant', content: '<thought>**Plan**\n\nThink.', extra_content: { google: { thought: true } } }),
      chunk({ content: '</thought>Answer.' }),
      chunk({ role: 'assistant', extra_content: { google: { thought_signature: 'opaque' } } }, 'stop'),
    ))
    const events = await collectModelEvents(createModelWithClient(
      create,
      createTestProviderConfig({ ...CONFIG, provider: 'google', model: 'gemini-3.8-flash' }),
    ).model.stream(modelRequest({
      modelId: 'gemini-3.8-flash',
      reasoning: { enabled: true, effort: 'medium', summary: 'auto' },
    })))
    expect(events.filter((event) => event.type === 'reasoning_delta' || event.type === 'text_delta')).toEqual([
      { type: 'reasoning_delta', delta: '**Plan**\n\nThink.' },
      { type: 'text_delta', delta: 'Answer.' },
    ])
    expect(JSON.stringify(events)).not.toContain('<thought>')
    expect(JSON.stringify(events)).not.toContain('"thought":true')
    expect(JSON.stringify(events.find((event) => event.type === 'provider_continuation'))).toContain('opaque')
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it('streams Google text before the tool transaction finishes, including split arguments', async () => {
    const googleConfig = createTestProviderConfig({ ...CONFIG, provider: 'google', model: 'gemini-compatible' })
    let resume: () => void = () => {}
    const pending = new Promise<void>((resolve) => { resume = resolve })
    const create = completionCreateMock(async () => ({
      async *[Symbol.asyncIterator]() {
        yield chunk({ content: 'Searching now.' })
        await pending
        yield chunk({ tool_calls: [{ id: 'call-google', type: 'function', function: { name: 'lookup', arguments: '{"query":' } }] })
        yield chunk({ tool_calls: [{ function: { arguments: '"ward"}' } }] })
        yield chunk({}, 'stop')
        yield { id: 'chatcmpl-1', choices: [], usage: usage() }
      },
    }))
    const iterator = createModelWithClient(create, googleConfig).model.stream(modelRequest({
      modelId: 'gemini-compatible',
      tools: [{
        name: 'lookup',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
      }],
    }))[Symbol.asyncIterator]()

    expect(await iterator.next()).toEqual({ done: false, value: { type: 'text_delta', delta: 'Searching now.' } })
    resume()
    const events: HarnessModelEvent[] = []
    for (let next = await iterator.next(); !next.done; next = await iterator.next()) events.push(next.value)

    expect(create).toHaveBeenCalledOnce()
    expect(create.mock.calls[0]?.[0]).toMatchObject({
      model: 'gemini-compatible',
      stream: true,
      stream_options: { include_usage: true },
      tool_choice: 'auto',
    })
    expect(create.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ maxRetries: 0 }))
    expect(events.find((event) => event.type === 'tool_call')).toEqual({
      type: 'tool_call',
      call: { id: 'call-google', name: 'lookup', arguments: { query: 'ward' }, argumentsJson: '{"query":"ward"}' },
    })
    expect(events.at(-1)).toEqual({ type: 'done', finishReason: 'tool_calls' })
  })

  it('recovers from malformed model tool-call names in the tool loop without executing partial calls or polluting wire history', async () => {
    const wireRequests: Array<Record<string, unknown>> = []
    let callNumber = 0
    const create = completionCreateMock((wireRequest) => {
      wireRequests.push(wireRequest)
      callNumber += 1
      if (callNumber === 1) {
        return completionStream(
          chunk({ reasoning_content: 'Inspecting repository layout.' }),
          chunk({
            tool_calls: [
              { index: 0, id: 'call-malformed-1', type: 'function', function: { name: 'runtime.get_status', arguments: '{}' } },
              { index: 1, id: 'call-sibling-1', type: 'function', function: { name: 'read', arguments: '{"path":"early.txt"}' } },
            ],
          }, 'tool_calls', { usage: usage() }),
        )
      }
      if (callNumber === 2) {
        return completionStream(
          chunk({ content: 'Checking go.mod next.' }),
          chunk({
            tool_calls: [{ index: 0, id: 'call-malformed-2', type: 'function', function: { name: '', arguments: '{"path":"go.mod"}' } }],
          }, 'tool_calls', { usage: usage() }),
        )
      }
      if (callNumber === 3) {
        return completionStream(chunk({
          tool_calls: [{ index: 0, id: 'call-valid-3', type: 'function', function: { name: 'read', arguments: '{"path":"go.mod"}' } }],
        }, 'tool_calls', { usage: usage() }))
      }
      return completionStream(chunk({ content: 'Manifest stream updated.' }, 'stop', { usage: usage() }))
    })

    const executedPaths: string[] = []
    const core = createHarnessCore({
      model: createModelWithClient(create, createTestProviderConfig({
        ...CONFIG,
        provider: 'deepseek',
        baseUrl: 'https://api.deepseek.com/v1',
        model: 'deepseek-flash',
      })).model,
      compactor: null,
      config: { toolLoop: { maxTruncatedToolCallRecoveries: 3 } },
      tools: [{
        name: 'read',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
        execute: async (ctx) => {
          executedPaths.push(String(ctx.arguments.path))
          return { status: 'completed', content: [text('module helm.sh/helm/v4')] }
        },
      }],
    })

    const events = await collectCoreEvents(core.runTurn({
      sessionId: 'deepseek-malformed-tool-recovery',
      message: [text('Unify manifest stream output.')],
    }))

    expect(callNumber).toBe(4)
    expect(executedPaths).toEqual(['go.mod'])
    expect(events.filter((event) => event.type === 'usage' && event.final)).toHaveLength(4)
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })
    expect(events.at(-1)).not.toHaveProperty('outcome')

    // Call 1 had no visible prose, so its empty malformed draft stayed history_only off the wire on call 2.
    const secondMessages = wireRequests[1]?.messages as Array<Record<string, unknown>>
    expect(secondMessages.some((msg) => msg.role === 'assistant')).toBe(false)
    expect(JSON.stringify(secondMessages)).toContain('MALFORMED_FUNCTION_CALL')

    // Call 2 emitted visible prose before the malformed call; that prose is kept without broken tool_calls on call 3.
    const thirdMessages = wireRequests[2]?.messages as Array<Record<string, unknown>>
    expect(thirdMessages).toContainEqual({ role: 'assistant', content: 'Checking go.mod next.' })
    expect(thirdMessages.some((msg) => 'tool_calls' in msg)).toBe(false)
  })

  it('retries spurious no-tool malformed tool_calls finishes transiently and still fails closed on structural wire corruption', async () => {
    let attempts = 0
    const transientCreate = completionCreateMock(() => {
      attempts += 1
      return attempts === 1
        ? completionStream(chunk({}, 'tool_calls', { usage: usage() }))
        : completionStream(chunk({ content: 'Recovered answer.' }, 'stop', { usage: usage() }))
    })
    const retryCore = createHarnessCore({
      model: createModelWithClient(transientCreate).model,
      compactor: null,
      config: { retry: { maxAttempts: 3, allowUnclassified: false, baseDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 } },
    })
    const retryEvents = await collectCoreEvents(retryCore.runTurn({
      sessionId: 'no-tool-malformed-finish-retry',
      message: [text('Summarize.')],
    }))
    expect(attempts).toBe(2)
    expect(retryEvents.some((event) => (
      event.type === 'retry_scheduled' && event.code === 'openai_compatible_harness_response_invalid'
    ))).toBe(true)
    expect(retryEvents.at(-1)).toMatchObject({ type: 'turn_completed', finishReason: 'stop' })

    // Missing call IDs and non-string wire function names are gateway framing errors and must fail closed.
    for (const badToolCall of [
      { index: 0, id: '', type: 'function', function: { name: 'read', arguments: '{}' } },
      { index: 0, id: 'call-non-string-name', type: 'function', function: { name: 123, arguments: '{}' } },
    ]) {
      const badCreate = completionCreateMock(() => completionStream(chunk({ tool_calls: [badToolCall] }, 'tool_calls')))
      const badEvents = await collectModelEvents(createModelWithClient(badCreate).model.stream(modelRequest({
        tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }],
      })))
      expect(badEvents.at(-1)).toMatchObject({
        type: 'error',
        code: 'openai_compatible_harness_response_invalid',
        retryable: false,
      })
    }
  })
})
