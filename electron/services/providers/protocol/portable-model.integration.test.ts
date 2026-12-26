// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../testing/fetch-loopback-server'
import fs from 'node:fs'
import { createServer } from 'node:http'
import path from 'node:path'
import Anthropic from '@anthropic-ai/sdk'
import OpenAI from 'openai'
import { createModel, type ModelProtocol } from '@hongbaoshu/ai'
import {
  createHarnessCore,
  type HarnessEvent,
  type HarnessModel,
  type HarnessTool,
} from '@hongbaoshu/harness-core'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const fixture = vi.hoisted(() => ({ root: '', fetch: vi.fn<typeof fetch>() }))
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({ net: { fetch: fixture.fetch } }).electronMock)
vi.mock('../../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => fixture.root }))
vi.mock('../testing/provider-vcr-harness', async original => ({
  ...await original<typeof import('../testing/provider-vcr-harness')>(),
  runProviderVcr: async (options: { create: () => Promise<unknown> }) => options.create(),
}))

import { collectModelEvents, createTestHarnessModelRequest, textPart } from '../test-support'
import { OpenAICompatibleProvider } from '../openai-compatible/openai-compatible-core'
import { closeDatabase, createSession, getDb } from '../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { HbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { createAnthropicHarnessModel, type AnthropicHarnessModelTransport } from '../anthropic/anthropic-harness-model'
import { AnthropicInferenceClient } from '../anthropic/anthropic-inference-client'
import { AnthropicMessagesProvider } from '../anthropic/anthropic-messages'
import { createGoogleVertexFetch } from '../auth/google-vertex-auth'
import { googleServiceAccountFixture } from '../auth/test-support/google-service-account'
import { createOpenAICompatibleHarnessModel } from '../openai-compatible/openai-compatible-harness-model'
import { createResponsesHarnessModel, type ResponsesHarnessModelTransport } from '../openai-responses/harness-model'
import { OpenAIResponsesProvider } from '../openai-responses/provider'
import type { OpenAIResponsesStreamEvent } from '../openai-responses/types'
import { OpenAIInferenceClient, readOpenAIBufferedInference } from './openai-inference-client'

describe('portable model as a Harness Core adapter', () => {
  const protocols: ModelProtocol[] = ['chat_completions', 'responses', 'anthropic_messages', 'google_generate_content']

  function response(protocol: ModelProtocol, tool: boolean) {
    const args = { key: 'x' }
    switch (protocol) {
      case 'chat_completions':
        return {
          choices: [{
            index: 0, finish_reason: tool ? 'tool_calls' : 'stop',
            message: tool
              ? { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'call', function: { name: 'lookup', arguments: JSON.stringify(args) } }] }
              : { role: 'assistant', content: 'done' },
          }],
        }
      case 'responses':
        return {
          status: 'completed',
          output: [tool
            ? { type: 'function_call', call_id: 'call', name: 'lookup', arguments: JSON.stringify(args) }
            : { type: 'message', content: [{ type: 'output_text', text: 'done' }] }],
        }
      case 'anthropic_messages':
        return {
          stop_reason: tool ? 'tool_use' : 'end_turn',
          content: [tool ? { type: 'tool_use', id: 'call', name: 'lookup', input: args } : { type: 'text', text: 'done' }],
        }
      case 'google_generate_content':
        return {
          candidates: [{
            finishReason: 'STOP',
            content: { parts: [tool ? { functionCall: { id: 'call', name: 'lookup', args }, thoughtSignature: 'signature' } : { text: 'done' }] },
          }],
        }
    }
  }

  it('never executes a Gemini call assembled across a text boundary', async () => {
    const executions: unknown[] = []
    const model = createModel({
      protocol: 'google_generate_content', model: 'sample',
      async *send() {
        if (executions.length) { yield response('google_generate_content', false); return }
        yield { candidates: [{ content: { parts: [{ functionCall: { name: 'lookup', willContinue: true, partialArgs: [{ jsonPath: '$.key', stringValue: 'first' }] } }] } }] }
        yield { candidates: [{ content: { parts: [{ text: 'intervening text' }] } }] }
        yield { candidates: [{ finishReason: 'STOP', content: { parts: [{ functionCall: { name: 'lookup', id: 'other', partialArgs: [{ jsonPath: '$.q', stringValue: 'second' }] } }] } }] }
      },
    })
    const core = createHarnessCore({
      model, runtimeServices: { sleep: async () => {} },
      tools: [{
        name: 'lookup', inputSchema: { type: 'object', properties: { key: { type: 'string' }, q: { type: 'string' } } },
        execute(context) { executions.push(context.arguments); return { status: 'completed', content: [] } },
      }],
    })
    let terminal
    for await (const event of core.runTurn({ sessionId: 'split', message: [textPart('check')] })) terminal = event.type
    expect(executions).toEqual([])
    expect(terminal).toBe('turn_failed')
  })

  it('keeps malformed Anthropic tool input out of both the failure and the stored turn', async () => {
    const marker = 'private_canary_1234'
    const model = createModel({
      protocol: 'anthropic_messages', model: 'sample', maxOutputTokens: 128,
      async *send() {
        yield { type: 'message_start', message: { type: 'message', role: 'assistant', content: [] } }
        yield { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'lookup', id: 'call', input: {} } }
        yield { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: marker } }
        yield { type: 'content_block_stop', index: 0 }
        yield { type: 'message_delta', delta: { stop_reason: 'tool_use' } }
        yield { type: 'message_stop' }
      },
    })
    const core = createHarnessCore({ model, runtimeServices: { sleep: async () => {} } })
    let terminal
    for await (const event of core.runTurn({ sessionId: 'private', message: [textPart('check')] })) terminal = event
    expect(terminal).toMatchObject({ type: 'turn_failed', message: 'Invalid Messages tool input JSON.' })
    expect(JSON.stringify((await core.getSession('private'))?.turns)).not.toContain(marker)
  })

  it.each(protocols)('keeps an interrupted %s tool draft out of execution and permits the next turn', async protocol => {
    const drafts = {
      chat_completions: [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, type: 'function', id: 'call', function: { name: 'lookup', arguments: '{}' } }] }, finish_reason: null }] }],
      responses: [
        { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', name: 'lookup', id: 'item', call_id: 'call' } },
        { type: 'response.function_call_arguments.delta', item_id: 'item', delta: '{}' },
      ],
      anthropic_messages: [
        { type: 'message_start', message: { type: 'message', role: 'assistant', content: [] } },
        { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'lookup', id: 'call', input: {} } },
        { type: 'content_block_stop', index: 0 },
      ],
      google_generate_content: [{ candidates: [{ content: { parts: [{ functionCall: { name: 'lookup', id: 'call', args: {} } }] } }] }],
    }
    let requests = 0, interrupted = true, executions = 0
    const model = createModel({
      protocol, model: 'sample', maxOutputTokens: 128,
      send() {
        requests++
        if (interrupted) return (async function* () { yield* drafts[protocol] })()
        return response(protocol, false)
      },
    })
    const core = createHarnessCore({
      model, runtimeServices: { sleep: async () => {} },
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} }, execute() { executions++; return { status: 'completed', content: [] } } }],
    })
    const run = async (text: string) => {
      let terminal
      for await (const event of core.runTurn({ sessionId: 'broken', message: [textPart(text)] })) terminal = event.type
      return terminal
    }
    expect(await run('check')).toBe('turn_failed')
    expect(requests).toBe(3)
    interrupted = false
    expect(await run('new question')).toBe('turn_completed')
    expect(requests).toBe(4)
    expect(executions).toBe(0)
    const session = await core.getSession('broken')
    expect(session?.messages.some(message => message.toolCalls?.length || message.toolResult)).toBe(false)
  })

  it.each(protocols)('runs one tool and sends its result back through %s', async protocol => {
    const requests: Record<string, unknown>[] = []
    let executions = 0
    const model: HarnessModel = createModel({
      protocol, model: 'sample', maxOutputTokens: 128, stream: false, provider: 'test',
      send: ({ body }) => { requests.push(body); return response(protocol, requests.length === 1) },
    })
    const core = createHarnessCore({
      model,
      tools: [{
        name: 'lookup', inputSchema: { type: 'object', properties: { key: { type: 'string' } }, required: ['key'] },
        execute(context) { executions++; expect(context.arguments).toEqual({ key: 'x' }); return { status: 'completed', content: [textPart('receipt')] } },
      }],
    })
    const events = []
    for await (const event of core.runTurn({ sessionId: 'smoke', message: [textPart('check')] })) events.push(event)
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(executions).toBe(1)
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1])).toContain('receipt')
    if (protocol === 'google_generate_content') {
      expect(JSON.stringify(requests[1])).toContain('signature')
      expect(JSON.stringify(requests[1])).toContain('"functionResponse":{"id":"call"')
    }
    expect((await core.getSession('smoke'))?.messages.at(-1)?.content).toEqual([textPart('done')])
  })
})

describe('tool continuation through Core', () => {
  type Protocol = 'responses' | 'chat-completions' | 'anthropic'
  interface Call { id: string; argumentsJson: string }
  interface Sample { calls?: Call[]; text?: string }
  const goodCall = (id: string): Call => ({ id, argumentsJson: JSON.stringify({ query: id }) })

  function responseEvent(sample: Sample): OpenAIResponsesStreamEvent {
    const output = sample.calls?.map((call, index) => ({
      type: 'function_call', id: `item-${index}`, call_id: call.id, name: 'lookup', arguments: call.argumentsJson, status: 'completed',
    })) ?? [{
      type: 'message', id: 'answer', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: sample.text ?? '', annotations: [] }],
    }]
    return {
      type: 'response.completed', sequence_number: 1,
      response: { id: 'response-fixture', object: 'response', created_at: 0, model: 'fixture-model', status: 'completed', output, output_text: sample.text ?? '', error: null, incomplete_details: null, usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } },
    } as unknown as OpenAIResponsesStreamEvent
  }

  function scriptedModel(protocol: Protocol, samples: Sample[]): { model: HarnessModel; requests: unknown[] } {
    const requests: unknown[] = []
    const next = (request: unknown) => {
      requests.push(request)
      const sample = samples[requests.length - 1]
      if (!sample) throw new Error('Unexpected extra model request')
      return sample
    }
    const registerAbortController = () => () => {}
    if (protocol === 'responses') {
      const transport: ResponsesHarnessModelTransport = {
        async stream(request) { const sample = next(request); return { async *[Symbol.asyncIterator]() { yield responseEvent(sample) } } },
      }
      return { requests, model: createResponsesHarnessModel({ getTransport: () => transport, getConfig: () => ({ provider: 'xai', model: 'fixture-model' }), registerAbortController }) }
    }
    if (protocol === 'chat-completions') {
      const client = {
        chat: {
          completions: {
            async create(request: unknown) {
              const sample = next(request)
              return {
                async *[Symbol.asyncIterator]() {
                  yield {
                    id: 'completion-fixture', object: 'chat.completion.chunk', created: 0, model: 'fixture-model',
                    choices: [{
                      index: 0,
                      delta: sample.calls
                        ? { tool_calls: sample.calls.map((call, index) => ({ index, id: call.id, type: 'function', function: { name: 'lookup', arguments: call.argumentsJson } })) }
                        : { content: sample.text },
                      finish_reason: sample.calls ? 'tool_calls' : 'stop',
                    }],
                  }
                },
              }
            },
          },
        },
      } as unknown as OpenAI
      return { requests, model: createOpenAICompatibleHarnessModel({ getClient: () => client, getConfig: () => ({ provider: 'openai-compatible', model: 'fixture-model' }), registerAbortController }) }
    }
    const transport: AnthropicHarnessModelTransport = {
      stream(request) {
        const sample = next(request)
        const message = {
          id: 'message-fixture', type: 'message', role: 'assistant', model: 'fixture-model',
          stop_reason: sample.calls ? 'tool_use' : 'end_turn', stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 10 },
          content: sample.calls?.map((call) => ({ type: 'tool_use', id: call.id, name: 'lookup', input: JSON.parse(call.argumentsJson) as unknown }))
            ?? [{ type: 'text', text: sample.text ?? '' }],
        } as Anthropic.Messages.Message
        return { async *[Symbol.asyncIterator]() {}, finalMessage: async () => message }
      },
    }
    return { requests, model: createAnthropicHarnessModel({ getTransport: () => transport, getConfig: () => ({ provider: 'anthropic', model: 'fixture-model', maxTokens: 4096 }), registerAbortController }) }
  }

  function lookupTool() {
    const execute = vi.fn<HarnessTool['execute']>((request) => ({ status: 'completed', content: [textPart(`found ${String(request.arguments.query)}`)] }))
    return {
      execute,
      tool: {
        name: 'lookup',
        inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'], additionalProperties: false },
        execute,
      } satisfies HarnessTool,
    }
  }

  async function run(model: HarnessModel, tool: HarnessTool) {
    const core = createHarnessCore({ model, tools: [tool] })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'tool-recovery', inputCapacityTokens: 1_000_000, message: [textPart('Look up the requested records.')] })) events.push(event)
    return { core, events }
  }

  describe.each<Protocol>(['responses', 'chat-completions', 'anthropic'])('%s batch and identity contracts', (protocol) => {
    it('executes a valid batch larger than 64 calls and returns the model answer', async () => {
      const scripted = scriptedModel(protocol, [{ calls: Array.from({ length: 65 }, (_, index) => goodCall(`record-${index}`)) }, { text: 'All records read.' }])
      const lookup = lookupTool()
      const { events } = await run(scripted.model, lookup.tool)
      expect(scripted.requests.length).toBe(2)
      const terminal = events.at(-1)
      expect(terminal?.type === 'turn_failed' ? { code: terminal.code, message: terminal.message } : terminal?.type).toBe('turn_completed')
      expect(lookup.execute).toHaveBeenCalledTimes(65)
      expect(events.filter((event) => event.type === 'tool_result')).toHaveLength(65)
      expect(events).toContainEqual(expect.objectContaining({ type: 'text_delta', delta: 'All records read.' }))
    })

    it('still rejects duplicate call identities before executing either call', async () => {
      const scripted = scriptedModel(protocol, [{ calls: [goodCall('duplicate'), goodCall('duplicate')] }])
      const lookup = lookupTool()
      const { events } = await run(scripted.model, lookup.tool)
      expect(events.at(-1)).toMatchObject({ type: 'turn_failed' })
      expect(lookup.execute).not.toHaveBeenCalled()
      expect(scripted.requests).toHaveLength(1)
    })
  })

  it.each(['null', '"not an object"', '42', 'true'])(
    'returns Anthropic non-object scalar/null argument %s alongside valid peer results with inline evidence',
    async (argumentsJson) => {
      const scripted = scriptedModel('anthropic', [{ calls: [{ id: 'bad-call', argumentsJson }, goodCall('peer')] }, { calls: [goodCall('corrected')] }, { text: 'Recovered and finished.' }])
      const lookup = lookupTool()
      const { core, events } = await run(scripted.model, lookup.tool)
      expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
      expect(lookup.execute.mock.calls.map(([request]) => request.arguments.query)).toEqual(['peer', 'corrected'])
      expect(events.find((event) => event.type === 'tool_result' && event.call.id === 'bad-call')).toMatchObject({
        result: { status: 'failed', metadata: { code: 'invalid_tool_arguments_json' } },
      })
      const history = (scripted.requests[1] as Anthropic.Messages.MessageStreamParams).messages
      const blocks = history.flatMap((message) => Array.isArray(message.content) ? message.content : [])
      expect(blocks.filter((block) => block.type === 'tool_use')).toHaveLength(1)
      expect(blocks.filter((block) => block.type === 'tool_result')).toHaveLength(1)
      const results = history.at(-1)?.content
      expect(Array.isArray(results) && results[0]?.type).toBe('tool_result')
      const evidence = blocks.find((block) => block.type === 'text' && block.text.startsWith('[Invalid-argument tool call:'))
      expect(evidence?.type === 'text' ? evidence.text : undefined).toContain(JSON.stringify(argumentsJson))
      expect(scripted.requests).toHaveLength(3)
      expect((await core.getSession('tool-recovery'))?.messages.flatMap((message) => message.toolCalls ?? []))
        .toContainEqual(expect.objectContaining({ id: 'bad-call', arguments: null, argumentsJson }))
    },
  )

  it.each([
    ['chat-completions', '{"query":'],
    ['chat-completions', ''],
    ['responses', ''],
  ] as const)('returns incomplete JSON text %s %j as a correctable argument error', async (protocol, argumentsJson) => {
    const scripted = scriptedModel(protocol, [{ calls: [{ id: 'broken-json', argumentsJson }] }, { calls: [goodCall('corrected-json')] }, { text: 'Corrected JSON.' }])
    const lookup = lookupTool()
    const { events } = await run(scripted.model, lookup.tool)
    const terminal = events.at(-1)
    expect(terminal?.type === 'turn_failed' ? { code: terminal.code, message: terminal.message, requests: scripted.requests.length } : terminal?.type).toBe('turn_completed')
    expect(lookup.execute).toHaveBeenCalledOnce()
    expect(scripted.requests).toHaveLength(3)
    expect(JSON.stringify(scripted.requests[1])).toContain('arguments must be valid JSON describing an object')
  })

  it('continues after an all-invalid Anthropic batch without executing rejected calls', async () => {
    const rejected = [{ id: 'bad-array', argumentsJson: '[]' }, { id: 'bad-null', argumentsJson: 'null' }, { id: 'bad-scalar', argumentsJson: 'true' }]
    const scripted = scriptedModel('anthropic', [{ calls: rejected }, { calls: [goodCall('corrected-batch')] }, { text: 'Batch corrected.' }])
    const lookup = lookupTool()
    const { core, events } = await run(scripted.model, lookup.tool)
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(lookup.execute.mock.calls.map(([request]) => request.arguments.query)).toEqual(['corrected-batch'])
    const results = events.filter((event) => event.type === 'tool_result')
    for (const call of rejected) {
      expect(results).toContainEqual(expect.objectContaining({
        call: expect.objectContaining({ id: call.id }),
        result: expect.objectContaining({ status: 'failed', metadata: expect.objectContaining({ code: 'invalid_tool_arguments_json' }) }),
      }))
      expect((await core.getSession('tool-recovery'))?.messages.flatMap((message) => message.toolCalls ?? []))
        .toContainEqual(expect.objectContaining({ ...call, arguments: null }))
    }
    const history = (scripted.requests[1] as Anthropic.Messages.MessageStreamParams).messages
    const blocks = history.flatMap((message) => Array.isArray(message.content) ? message.content : [])
    expect(blocks.filter((block) => block.type === 'tool_use' || block.type === 'tool_result')).toHaveLength(0)
    expect(JSON.stringify(history)).toContain('arguments must be valid JSON describing an object')
    expect(scripted.requests).toHaveLength(3)
  })

  it('uses the real xAI Responses HTTP transport to return invalid JSON and continue after correction', async () => {
    const requests: Array<{ input?: unknown[] }> = []
    const samples: Sample[] = [{ calls: [{ id: 'bad-json', argumentsJson: '{"query":' }] }, { calls: [goodCall('corrected')] }, { text: 'HTTP recovery completed.' }]
    const server = createServer(async (request, response) => {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array))
      requests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')) as { input?: unknown[] })
      const sample = samples[requests.length - 1]
      if (!sample) { response.writeHead(500); response.end('Unexpected request'); return }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(`event: response.completed\ndata: ${JSON.stringify(responseEvent(sample))}\n\ndata: [DONE]\n\n`)
    })
    const address = await listenOnFetchLoopback(server)
    const provider = new OpenAIResponsesProvider({
      provider: 'xai', model: 'fixture-model', apiKey: 'local-fixture-only',
      baseUrl: `http://127.0.0.1:${address.port}/v1`, providerFetch: fetch,
    })
    try {
      const lookup = lookupTool()
      const { events } = await run(provider.harnessModel, lookup.tool)
      expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
      expect(requests).toHaveLength(3)
      expect(requests[1]!.input).toContainEqual(expect.objectContaining({ type: 'function_call', call_id: 'bad-json', arguments: '{"query":' }))
      expect(requests[1]!.input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'bad-json', output: expect.stringContaining('arguments must be valid JSON describing an object') }))
      expect(lookup.execute).toHaveBeenCalledOnce()
      expect(lookup.execute.mock.calls[0]![0].arguments.query).toBe('corrected')
      expect(events).toContainEqual(expect.objectContaining({ type: 'text_delta', delta: 'HTTP recovery completed.' }))
    } finally {
      provider.destroy()
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))
    }
  })
})

describe.each<'chat' | 'responses' | 'anthropic'>(['chat', 'responses', 'anthropic'])(
  '%s recoverable tool arguments via SDK, Core and SQLite',
  protocol => {
    type Protocol = 'chat' | 'responses' | 'anthropic'
    const definition = { name: 'count_value', inputSchema: { type: 'object' as const, properties: { n: { type: 'number' as const } }, required: ['n'], additionalProperties: false } }
    const fragments = (value: string) => [value.slice(0, 7), value.slice(7, 9), value.slice(9)]
    const parent = path.resolve('.tmp/test-artifacts/provider-argument-recovery')
    const sessionId = 'argument-recovery'

    function response(p: Protocol, args: readonly string[] | undefined, requestNumber: number): Response {
      const emit = (event: object) => `data: ${JSON.stringify(event)}\n\n`
      const calls = args?.map((argumentsJson, index) => ({ id: requestNumber === 1 ? `call-${index}` : `corrected-${index}`, name: definition.name, argumentsJson }))
      let body: string
      if (p === 'chat') {
        const chunk = (delta: object, finish_reason: string | null = null) => ({ id: `chatcmpl-${requestNumber}`, object: 'chat.completion.chunk', created: 1, model: 'synthetic-model', choices: [{ index: 0, delta, finish_reason }] })
        body = calls ? calls.flatMap((call, index) => fragments(call.argumentsJson).map((fragment, part) => emit(chunk({ tool_calls: [{ index, ...(part === 0 ? { id: call.id, type: 'function' } : {}), function: { ...(part === 0 ? { name: call.name } : {}), arguments: fragment } }] })))).join('') + emit(chunk({}, 'tool_calls')) : emit(chunk({ content: 'Corrected.' }, 'stop'))
        body += 'data: [DONE]\n\n'
      } else if (p === 'responses') {
        const output = calls ? calls.map((call, index) => ({ type: 'function_call', id: `fc-${index}`, call_id: call.id, name: call.name, arguments: call.argumentsJson, status: 'completed' })) : [{ type: 'message', id: `msg-${requestNumber}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Corrected.', annotations: [] }] }]
        body = calls?.flatMap((call, output_index) => [
          emit({ type: 'response.output_item.added', output_index, item: { ...output[output_index], arguments: '', status: 'in_progress' } }),
          ...fragments(call.argumentsJson).map(delta => emit({ type: 'response.function_call_arguments.delta', item_id: `fc-${output_index}`, output_index, delta })),
          emit({ type: 'response.function_call_arguments.done', item_id: `fc-${output_index}`, output_index, arguments: call.argumentsJson }),
          emit({ type: 'response.output_item.done', output_index, item: output[output_index] }),
        ]).join('') ?? ''
        body += emit({ type: 'response.completed', response: { id: `resp-${requestNumber}`, status: 'completed', output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } })
      } else {
        const events: Array<Record<string, unknown>> = [{ type: 'message_start', message: { id: `msg-${requestNumber}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } }]
        if (calls) for (const [index, call] of calls.entries()) {
          events.push({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} } }, ...fragments(call.argumentsJson).map(partial_json => ({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json } })), { type: 'content_block_stop', index })
        } else events.push({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Corrected.' } }, { type: 'content_block_stop', index: 0 })
        events.push({ type: 'message_delta', delta: { stop_reason: calls ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } }, { type: 'message_stop' })
        body = events.map(event => `event: ${event.type}\n${emit(event)}`).join('')
      }
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    }

    function sdkModel(p: Protocol, args: readonly string[], bodies: unknown[], correctOnSecond = false): HarnessModel {
      const config = { provider: p === 'anthropic' ? 'anthropic' : p === 'responses' ? 'xai' : 'compatible', model: p === 'anthropic' ? 'claude-sonnet-4-6' : 'synthetic-model', baseUrl: 'https://synthetic.invalid/v1', apiKey: 'synthetic-only', maxTokens: 4096 }
      const fetchPort: typeof fetch = async (_url, init) => {
        bodies.push(JSON.parse(String(init?.body)))
        return response(p, bodies.length === 1 ? args : correctOnSecond && bodies.length === 2 ? ['{"n":2}'] : undefined, bodies.length)
      }
      const registerAbortController = () => () => {}
      if (p === 'anthropic') {
        const client = new Anthropic({ apiKey: config.apiKey, baseURL: config.baseUrl, maxRetries: 0, fetch: fetchPort })
        return createAnthropicHarnessModel({ getConfig: () => config, getTransport: () => client.messages, registerAbortController })
      }
      const client = new OpenAI({ apiKey: config.apiKey, baseURL: config.baseUrl, maxRetries: 0, fetch: fetchPort })
      return p === 'chat'
        ? createOpenAICompatibleHarnessModel({ getClient: () => client, getConfig: () => config, registerAbortController })
        : createResponsesHarnessModel({ getConfig: () => config, getTransport: () => ({ stream: async (request, options) => client.responses.create({ ...request, stream: true } as OpenAI.Responses.ResponseCreateParamsStreaming, options) }), registerAbortController })
    }

    beforeEach(() => {
      fs.mkdirSync(parent, { recursive: true })
      fixture.root = fs.mkdtempSync(path.join(parent, 'database-'))
      createSession({ id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1, hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
    })
    afterEach(async () => {
      await closeDatabase()
      if (path.dirname(fixture.root) === parent) fs.rmSync(fixture.root, { recursive: true, force: true })
    })

    it.each(['{"n":1e309}', '{"n":-1e309}', '[1,2]', '{"n":"wrong"}'])(
      'returns %s as failed input, executes only its valid peer, and replays complete evidence after reopening',
      async invalid => {
        const bodies: unknown[] = []
        const execute = vi.fn(() => ({ status: 'completed' as const, content: [textPart('Counted once.')] }))
        const model = sdkModel(protocol, [invalid, '{"n":1}'], bodies)
        const create = () => createHarnessCore({ model, compactor: null, storage: new HbsHarnessStorage({ resolveDatabase: getDb }), tools: [{ ...definition, execute }] })
        let core = create()
        const events: HarnessEvent[] = []
        for await (const event of core.runTurn({ sessionId, message: [textPart('Count.')], automaticTokenCompaction: false })) events.push(event)
        expect(events.at(-1)?.type).toBe('turn_completed')
        expect(events.filter(event => event.type === 'tool_result').map(event => event.result.status)).toEqual(['failed', 'completed'])
        expect(execute).toHaveBeenCalledOnce()
        expect(bodies).toHaveLength(2)
        expect(JSON.stringify(bodies[1]).replaceAll('\\', '')).toContain(invalid)
        const saved = await core.getSession(sessionId)
        const rejected = saved!.messages.flatMap(message => message.toolCalls ?? []).find(call => call.id === 'call-0')!
        expect(rejected.argumentsJson).toBe(invalid)
        expect(rejected.arguments).toEqual(invalid.includes('wrong') ? { n: 'wrong' } : null)
        await closeDatabase()
        core = create()
        expect((await core.getSession(sessionId))!.messages).toEqual(saved!.messages)
        for await (const event of core.runTurn({ sessionId, message: [textPart('Continue.')], automaticTokenCompaction: false })) expect(event.type).not.toBe('turn_failed')
        expect(bodies).toHaveLength(3)
        expect(JSON.stringify(bodies[2]).replaceAll('\\', '')).toContain(invalid)
        expect(execute).toHaveBeenCalledOnce()
      },
    )

    it('executes a finite boundary value without inventing an argument failure', async () => {
      const execute = vi.fn(() => ({ status: 'completed' as const, content: [textPart('Finite.')] }))
      const core = createHarnessCore({ model: sdkModel(protocol, ['{"n":1.7976931348623157e308}'], []), compactor: null, tools: [{ ...definition, execute }] })
      for await (const event of core.runTurn({ sessionId, message: [textPart('Finite count.')] })) expect(event.type).not.toBe('turn_failed')
      expect(execute).toHaveBeenCalledOnce()
    })

    it('accepts the model correction as a new call after returning the exact rejected argument evidence', async () => {
      const bodies: unknown[] = []
      const execute = vi.fn(() => ({ status: 'completed' as const, content: [textPart('Corrected call executed.')] }))
      const core = createHarnessCore({ model: sdkModel(protocol, ['{"n":1e309}'], bodies, true), compactor: null, storage: new HbsHarnessStorage({ resolveDatabase: getDb }), tools: [{ ...definition, execute }] })
      const events: HarnessEvent[] = []
      for await (const event of core.runTurn({ sessionId, message: [textPart('Correct the count.')] })) events.push(event)
      expect(events.at(-1)?.type).toBe('turn_completed')
      expect(events.filter(event => event.type === 'tool_result').map(event => event.result.status)).toEqual(['failed', 'completed'])
      expect(bodies).toHaveLength(3)
      expect(JSON.stringify(bodies[1]).replaceAll('\\', '')).toContain('{"n":1e309}')
      expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ arguments: { n: 2 } }))
    })

    it('honors user cancellation during the argument exponent without executing or replaying the call', async () => {
      const controller = new AbortController()
      const bodies: unknown[] = []
      const upstream = sdkModel(protocol, ['{"n":1e309}'], bodies)
      const execute = vi.fn(() => ({ status: 'completed' as const, content: [textPart('Must not run.')] }))
      const model: HarnessModel = {
        async *stream(request) {
          for await (const event of upstream.stream(request)) {
            yield event
            if (event.type === 'tool_call_delta' && event.argumentsDelta.includes('1e')) controller.abort()
          }
        },
      }
      const core = createHarnessCore({ model, compactor: null, tools: [{ ...definition, execute }] })
      const events: HarnessEvent[] = []
      for await (const event of core.runTurn({ sessionId, message: [textPart('Count.')], signal: controller.signal })) events.push(event)
      expect(events.at(-1)?.type).toBe('turn_cancelled')
      expect(execute).not.toHaveBeenCalled()
      expect(bodies).toHaveLength(1)
      for await (const event of core.runTurn({ sessionId, message: [textPart('Do independent work.')] })) expect(event.type).not.toBe('turn_failed')
      expect(bodies).toHaveLength(2)
      expect(execute).not.toHaveBeenCalled()
    })
  },
)

describe('desktop inference through the real SDKs', () => {
  const priorSdkDeadlineMs = 600_000
  const answer = 'Received after the old SDK deadline.'
  const localModel = 'offline-test'
  const deadlineRequest = (signal = new AbortController().signal) => createTestHarnessModelRequest({
    sessionId: 'sdk-deadline-session', turnId: 'sdk-deadline-turn', modelId: undefined,
    messages: [{ role: 'user', content: [textPart('Hello.')] }],
    cacheHint: { key: 'sdk-deadline-prefix', stablePrefixMessageCount: 0 }, signal,
  })
  const chatCompletion = { id: 'chatcmpl-offline', object: 'chat.completion', created: 1, model: localModel, choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }] }
  const anthropicMessage = { id: 'msg_offline', type: 'message', role: 'assistant', model: 'claude-sonnet-4-6', stop_reason: 'end_turn', stop_sequence: null, content: [{ type: 'text', text: answer }], usage: { input_tokens: 4, output_tokens: 5 } }
  const responsesCompletion = { id: 'resp_offline', object: 'response', created_at: 1, model: localModel, status: 'completed', output: [{ id: 'msg_offline', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: answer, annotations: [] }] }], error: null, incomplete_details: null }

  function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(settle => { resolve = settle }); return { promise, resolve } }
  function waitUntilAborted(signal: AbortSignal) {
    return new Promise<never>((_resolve, reject) => {
      const onAbort = () => reject(signal.reason)
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    })
  }
  function bufferedResponse(signal: AbortSignal, payload: unknown) {
    let send!: () => void
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        const abort = () => controller.error(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        send = () => { signal.removeEventListener('abort', abort); controller.enqueue(new TextEncoder().encode(JSON.stringify(payload))); controller.close() }
      },
    })
    return { send, response: new Response(body, { headers: { 'content-type': 'application/json' } }) }
  }

  afterEach(() => { vi.useRealTimers(); fixture.fetch.mockReset() })

  it.each([
    ['OpenAI Chat', () => new OpenAICompatibleProvider({ provider: 'openai', apiKey: 'fixture', model: localModel, requestMode: 'non_streaming' }), chatCompletion],
    ['OpenAI Responses HTTP', () => new OpenAIResponsesProvider({ provider: 'openai', apiKey: 'fixture', model: localModel, requestMode: 'non_streaming' }), responsesCompletion],
    ['xAI Responses HTTP', () => new OpenAIResponsesProvider({ provider: 'xai', apiKey: 'fixture', model: localModel, requestMode: 'non_streaming' }), responsesCompletion],
    ['Anthropic Messages', () => new AnthropicMessagesProvider({ provider: 'anthropic', apiKey: 'fixture', model: 'claude-sonnet-4-6', maxTokens: 64_000, requestMode: 'non_streaming' }), anthropicMessage],
  ] as const)('%s accepts response headers and a buffered body past the former deadline', async (_label, create, payload) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const started = deferred<AbortSignal>(), headers = deferred<Response>()
    fixture.fetch.mockImplementation(async (input, init) => {
      const signal = new Request(input, init).signal
      started.resolve(signal)
      return await Promise.race([headers.promise, waitUntilAborted(signal)])
    })
    const provider = create()
    const sampled = collectModelEvents(provider.harnessModel.stream(deadlineRequest()))
    const settled = vi.fn()
    void sampled.then(settled, settled)
    try {
      const signal = await started.promise
      await vi.advanceTimersByTimeAsync(priorSdkDeadlineMs + 1)
      expect(signal.aborted).toBe(false)
      expect(settled).not.toHaveBeenCalled()
      const buffered = bufferedResponse(signal, payload)
      headers.resolve(buffered.response)
      await vi.advanceTimersByTimeAsync(priorSdkDeadlineMs + 1)
      expect(signal.aborted).toBe(false)
      expect(settled).not.toHaveBeenCalled()
      buffered.send()
      const events = await sampled
      expect(events, JSON.stringify(events)).toContainEqual({ type: 'text_delta', delta: answer })
      expect(events.at(-1)).toMatchObject({ type: 'done' })
      expect(fixture.fetch).toHaveBeenCalledOnce()
    } finally { provider.destroy(); await sampled.catch(() => undefined) }
  })

  it.each([['client', 'headers'], ['client', 'body'], ['request', 'body']] as const)('keeps the explicit OpenAI %s timeout while waiting for %s', async (owner, phase) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const started = deferred<AbortSignal>()
    const client = new OpenAIInferenceClient({
      apiKey: 'fixture', ...(owner === 'client' ? { timeout: 75 } : {}), maxRetries: 0,
      fetch: async (input, init) => {
        const signal = new Request(input, init).signal
        started.resolve(signal)
        return phase === 'headers' ? await waitUntilAborted(signal) : bufferedResponse(signal, chatCompletion).response
      },
    })
    const requestOptions = owner === 'request' ? { timeout: 75 } : {}
    const pending = client.chat.completions.create({ model: localModel, messages: [{ role: 'user', content: 'Hello' }] }, requestOptions)
    const sampled = readOpenAIBufferedInference(client, pending, requestOptions)
    const rejected = expect(sampled).rejects.toBeInstanceOf(OpenAIInferenceClient.APIConnectionTimeoutError)
    const signal = await started.promise
    await vi.advanceTimersByTimeAsync(75)
    await rejected
    expect(signal.aborted).toBe(true)
  })

  it.each([['client', 'headers'], ['client', 'body'], ['request', 'body']] as const)('keeps the explicit Anthropic %s timeout while waiting for %s', async (owner, phase) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const started = deferred<AbortSignal>()
    const client = new AnthropicInferenceClient({
      apiKey: 'fixture', openTelemetry: false, ...(owner === 'client' ? { timeout: 75 } : {}), maxRetries: 0,
      fetch: async (input, init) => {
        const signal = new Request(input, init).signal
        started.resolve(signal)
        return phase === 'headers' ? await waitUntilAborted(signal) : bufferedResponse(signal, anthropicMessage).response
      },
    })
    const pending = client.messages.create({
      model: 'claude-sonnet-4-6', max_tokens: 64_000, messages: [{ role: 'user', content: 'Hello' }],
    }, owner === 'request' ? { timeout: 75 } : {})
    const rejected = expect(pending).rejects.toBeInstanceOf(AnthropicInferenceClient.APIConnectionTimeoutError)
    const signal = await started.promise
    await vi.advanceTimersByTimeAsync(75)
    await rejected
    expect(signal.aborted).toBe(true)
  })

  it('waits for delayed Anthropic SSE data without a default idle timeout and keeps caller cancellation', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    const caller = new AbortController()
    const started = deferred<AbortSignal>()
    const client = new AnthropicInferenceClient({
      apiKey: 'fixture', openTelemetry: false, maxRetries: 0,
      fetch: async (input, init) => {
        const signal = new Request(input, init).signal
        started.resolve(signal)
        return new Response(new ReadableStream({
          start(controller) {
            signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
          },
        }), { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    const stream = await client.messages.create({
      model: 'claude-sonnet-4-6', stream: true, max_tokens: 1024, messages: [{ role: 'user', content: 'Hello' }],
    }, { signal: caller.signal })
    const signal = await started.promise
    const next = stream[Symbol.asyncIterator]().next()
    const settled = vi.fn()
    void next.then(settled, settled)
    await vi.advanceTimersByTimeAsync(priorSdkDeadlineMs + 1)
    expect(settled).not.toHaveBeenCalled()
    expect(signal.aborted).toBe(false)
    caller.abort()
    expect(signal.aborted).toBe(true)
    await next.catch(() => undefined)
  })

  it.each(['delayed', 'cancel', 'deadline', 'read failure'] as const)('preserves the OpenAI HTTP error contract on %s bodies', async scenario => {
    const caller = new AbortController()
    const reading = deferred<void>()
    const payload = deferred<string>()
    const failure = new Response(null, { status: 429, headers: { 'retry-after': '12', 'x-request-id': 'error-receipt' } })
    vi.spyOn(failure, 'text').mockImplementation(() => {
      reading.resolve()
      return scenario === 'read failure' ? Promise.reject(new Error('unreadable body')) : payload.promise
    })
    const transport = vi.fn(async () => failure)
    const client = new OpenAIInferenceClient({ apiKey: 'fixture', maxRetries: 0, fetch: transport })
    const options = { signal: caller.signal, ...(scenario === 'deadline' ? { timeout: 150 } : {}) }
    const pending = client.chat.completions.create({ model: localModel, messages: [{ role: 'user', content: 'Hi' }] }, options)
    const result = pending.asResponse().catch((error: unknown) => error)
    await Promise.race([reading.promise, result])
    expect(failure.text).toHaveBeenCalledOnce()
    if (scenario === 'cancel') caller.abort()
    if (scenario === 'delayed') payload.resolve(JSON.stringify({ error: { message: 'slow', code: 'rate_limit_exceeded' } }))
    const error = await result
    if (scenario === 'cancel') expect(error).toBeInstanceOf(OpenAIInferenceClient.APIUserAbortError)
    else if (scenario === 'deadline') expect(error).toBeInstanceOf(OpenAIInferenceClient.APIConnectionTimeoutError)
    else {
      expect(error).toBeInstanceOf(OpenAIInferenceClient.RateLimitError)
      if (!(error instanceof OpenAIInferenceClient.RateLimitError)) throw new Error('Missing HTTP status')
      expect(error.headers?.get('retry-after')).toBe('12')
      expect(error.status).toBe(429)
      if (scenario === 'delayed') expect(error.code).toBe('rate_limit_exceeded')
    }
    payload.resolve('')
    expect(transport).toHaveBeenCalledOnce()
  })

  it('retains SDK status errors, request metadata and buffered decoding without a deadline', async () => {
    const transport = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(chatCompletion, { headers: { 'x-request-id': 'offline-request' } }))
      .mockResolvedValueOnce(new Response('invalid{', { headers: { 'content-type': 'application/json' } }))
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(new Response('non-JSON body'))
      .mockResolvedValueOnce(Response.json({ error: { message: 'Rejected.' } }, { status: 400 }))
    const client = new OpenAIInferenceClient({ apiKey: 'fixture', maxRetries: 0, fetch: transport })
    const complete = () => readOpenAIBufferedInference(client, client.chat.completions.create({ model: localModel, messages: [{ role: 'user', content: 'Hello' }] }))
    const result = await complete()
    expect(Object.getOwnPropertyDescriptor(result, '_request_id')).toMatchObject({ value: 'offline-request', enumerable: false })
    await expect(complete()).rejects.toBeInstanceOf(SyntaxError)
    await expect(complete()).resolves.toBeNull()
    await expect(complete()).resolves.toBe('non-JSON body')
    await expect(complete()).rejects.toBeInstanceOf(OpenAIInferenceClient.BadRequestError)
    expect(transport).toHaveBeenCalledTimes(5)
    expect(new Headers(transport.mock.calls[0]?.[1]?.headers).get('user-agent')).toMatch(/^OpenAI\/JS /u)
  })

  it('aborts the real OpenAI SDK transport when its streaming iterator is closed', async () => {
    const caller = new AbortController(), started = deferred<AbortSignal>()
    const client = new OpenAIInferenceClient({
      apiKey: 'fixture', maxRetries: 0,
      fetch: async (input, init) => {
        const signal = new Request(input, init).signal
        started.resolve(signal)
        const payload = { id: 'chunk', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: answer } }] }
        const body = new ReadableStream<Uint8Array>({ start: controller => { controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(payload)}\n\n`)) } })
        return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    const stream = await client.chat.completions.create({ model: localModel, stream: true, messages: [{ role: 'user', content: 'Hello' }] }, { signal: caller.signal })
    const iterator = stream[Symbol.asyncIterator]()
    expect(await iterator.next()).toMatchObject({ done: false })
    await iterator.return?.()
    expect(caller.signal.aborted).toBe(false)
    expect((await started.promise).aborted).toBe(true)
  })

  it('propagates caller cancellation to Vertex token exchange and the later model fetch independently', async () => {
    const baseUrl = googleVertexBaseUrl('hbs-test')
    const firstExchange = deferred<AbortSignal>(), secondFetch = deferred<AbortSignal>(), refresh = deferred<Response>(), joined = deferred<void>()
    const transport = vi.fn<typeof fetch>(async (input, init) => {
      const wire = new Request(input, init)
      if (wire.url === 'https://oauth2.googleapis.com/token') { firstExchange.resolve(wire.signal); return refresh.promise }
      expect(wire.url).toBe(`${baseUrl}/chat/completions`)
      expect(wire.headers.get('authorization')).toBe('Bearer fixture-token')
      secondFetch.resolve(wire.signal)
      return await waitUntilAborted(wire.signal)
    })
    const authenticate = createGoogleVertexFetch(googleServiceAccountFixture.json, baseUrl, transport)
    let callers = 0
    const client = new OpenAIInferenceClient({
      baseURL: baseUrl, apiKey: 'fixture-placeholder', maxRetries: 0,
      fetch: (input, init) => { const pending = authenticate(input, init); if (++callers === 2) joined.resolve(); return pending },
    })
    const complete = (signal: AbortSignal) => readOpenAIBufferedInference(client, client.chat.completions.create({ model: localModel, messages: [{ role: 'user', content: 'Hello' }] }, { signal }), { signal })
    const first = new AbortController(), second = new AbortController()
    const firstResult = expect(complete(first.signal)).rejects.toBeInstanceOf(OpenAIInferenceClient.APIUserAbortError)
    const firstWire = await firstExchange.promise
    const secondResult = expect(complete(second.signal)).rejects.toBeInstanceOf(OpenAIInferenceClient.APIUserAbortError)
    await joined.promise
    first.abort(new Error('stop exchange'))
    await firstResult
    expect(firstWire.aborted).toBe(false)
    refresh.resolve(Response.json({ access_token: 'fixture-token', expires_in: 3600 }))
    const secondWire = await secondFetch.promise
    expect(secondWire.aborted).toBe(false)
    second.abort(new Error('stop inference'))
    await secondResult
    expect(secondWire.aborted).toBe(true)
    expect(transport).toHaveBeenCalledTimes(2)
  })
})
