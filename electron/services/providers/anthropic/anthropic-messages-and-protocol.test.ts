// SPDX-License-Identifier: MPL-2.0
import Anthropic from '@anthropic-ai/sdk'
import type { AnthropicWireRequest } from './harness-contract'
import {
  AnthropicMessagesStreamBudget,
  AnthropicMessagesToolProjectionError,
  AnthropicMessagesToolTurnLimitError,
  normalizeAnthropicMessagesToolTurn,
  projectAnthropicMessagesTools,
} from '@hongbaoshu/ai'
import { createHarnessCore, type HarnessEvent, type HarnessModelRequest, type HarnessTool } from '@hongbaoshu/harness-core'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { asyncToolModeForRoute, createHbsHarnessInteractionTools } from '../../harness/chat/hbs-harness-interaction-tools'
import { clearMainContextCapabilitySnapshotForTest, replaceMainContextCapabilitySnapshot } from '../capabilities/main-context-capability-registry'
import { ModelFetcher } from '../catalog/model-fetcher'
import { createTestHarnessModelRequest, textPart } from '../test-support'
import {
  createBoundedAnthropicFetch,
  findAnthropicMessagesToolTurnLimitError,
} from './anthropic-bounded-fetch'
import { createAnthropicHarnessModel, createAnthropicHarnessModelRequest } from './anthropic-harness-model'
import { prepareAnthropicMessagesRequestHistory } from './anthropic-messages-request-history'

type MessageParam = Anthropic.Messages.MessageParam

describe('Anthropic final request history repair', () => {
  function toolUse(id: string): MessageParam {
    return {
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id,
        name: 'read_file',
        input: { path: 'README.md' },
      }],
    }
  }

  function toolResult(id: string): MessageParam {
    return {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }],
    }
  }

  it('rejects duplicate transaction ids instead of omitting the older turn', () => {
    expect(() => prepareAnthropicMessagesRequestHistory([
      toolUse('toolu-repeat'),
      toolResult('toolu-repeat'),
      toolUse('toolu-repeat'),
      toolResult('toolu-repeat'),
    ])).toThrowError(/duplicate tool_use id/i)
  })

  it('rejects malformed wire ids without normalizing or omitting them', () => {
    expect(() => prepareAnthropicMessagesRequestHistory([{
      role: 'assistant',
      content: [{
        type: 'tool_use',
        id: ' toolu-spaced ',
        name: 'read_file',
        input: {},
      }],
    }, {
      role: 'user',
      content: [{
        type: 'tool_result',
        tool_use_id: ' toolu-spaced ',
        content: 'unsafe',
      }],
    }] as MessageParam[])).toThrowError(/incomplete or malformed tool transaction/i)
  })

  it('keeps leading thinking and redacted_thinking blocks before text when merging consecutive assistant turns', () => {
    const prepared = prepareAnthropicMessagesRequestHistory([
      { role: 'user', content: 'Explain step by step.' },
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'First reasoning', signature: 'sig-1' },
          { type: 'text', text: 'Part 1 ' },
        ],
      },
      {
        role: 'assistant',
        content: [
          { type: 'redacted_thinking', data: 'opaque-2' },
          { type: 'thinking', thinking: 'Second reasoning', signature: 'sig-2' },
          { type: 'text', text: 'Part 2' },
          { type: 'tool_use', id: 'toolu-after-merge', name: 'read_file', input: { path: 'README.md' } },
        ],
      },
      toolResult('toolu-after-merge'),
    ])

    expect(prepared).toHaveLength(3)
    expect(prepared[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'First reasoning', signature: 'sig-1' },
        { type: 'redacted_thinking', data: 'opaque-2' },
        { type: 'thinking', thinking: 'Second reasoning', signature: 'sig-2' },
        { type: 'text', text: 'Part 1 ' },
        { type: 'text', text: 'Part 2' },
        { type: 'tool_use', id: 'toolu-after-merge', name: 'read_file', input: { path: 'README.md' } },
      ],
    })
  })
})

describe('Anthropic Messages tool protocol', () => {
  it('retains opaque long tool IDs and replay signatures without default size rejection', () => {
    const id = 'toolu-'.repeat(200)
    const signature = 's'.repeat(256 * 1024 + 1)
    const message = { stop_reason: 'tool_use', content: [
      { type: 'thinking', thinking: 'Ready.', signature },
      { type: 'tool_use', id, name: 'read', input: {} },
    ] }
    const budget = new AnthropicMessagesStreamBudget()
    expect(() => budget.observe({ type: 'content_block_delta', delta: { type: 'signature_delta', signature } })).not.toThrow()
    expect(() => budget.assertFinalMessage(message)).not.toThrow()
    expect(normalizeAnthropicMessagesToolTurn(message)).toMatchObject({ terminationStatus: 'completed', toolCalls: [{ id, status: 'ready' }] })
    expect(() => new AnthropicMessagesStreamBudget({ maxReplayMetadataChars: 8 }).assertFinalMessage(message)).toThrow(/replay metadata/u)
  })

  it('preserves the same text in one block or more than 256 streamed blocks', () => {
    const content = Array.from({ length: 300 }, () => ({ type: 'text', text: 'x' }))
    const budget = new AnthropicMessagesStreamBudget()
    for (const block of content) budget.observe({ type: 'content_block_start', content_block: block })
    expect(() => budget.assertFinalMessage({ content })).not.toThrow()
    const split = normalizeAnthropicMessagesToolTurn({ content, stop_reason: 'end_turn' })
    const whole = normalizeAnthropicMessagesToolTurn({ content: [{ type: 'text', text: 'x'.repeat(300) }], stop_reason: 'end_turn' })
    expect(split).toMatchObject({ content: whole.content, terminationStatus: 'completed' })
    expect(() => new AnthropicMessagesStreamBudget({ maxContentBlocks: 256 }).assertFinalMessage({ content })).toThrow(/content block count/u)
  })

  it('retains large and deep tool input through final validation and replay preparation', () => {
    let nested: Record<string, unknown> = { value: 1 }
    for (let index = 0; index < 200; index++) nested = { value: nested }
    const input = { content: 'x'.repeat(4 * 1024 * 1024 + 1), values: Array.from({ length: 262_143 }, () => 0), nested }
    const message = { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'toolu-large', name: 'write', input }] }
    const budget = new AnthropicMessagesStreamBudget()
    expect(() => budget.observe({ type: 'content_block_start', content_block: message.content[0] })).not.toThrow()
    expect(() => budget.assertFinalMessage(message)).not.toThrow()
    const turn = normalizeAnthropicMessagesToolTurn(message)
    expect(turn.toolCalls[0]!.status).toBe('ready')
    expect(turn.toolCalls[0]!.argumentsJson).toBe(JSON.stringify(input))
  })

  it('retains complete long output in streaming and terminal validation while honoring explicit budgets', () => {
    const text = '正文😀'.repeat(1_100_000)
    const budget = new AnthropicMessagesStreamBudget()
    expect(budget.observe({ type: 'content_block_delta', delta: { type: 'text_delta', text } })).toEqual({ type: 'text', content: text })
    expect(budget.observe({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: text } })).toEqual({ type: 'thinking', content: text })
    const message = { stop_reason: 'end_turn', content: [{ type: 'thinking', thinking: text, signature: 'signature' }, { type: 'text', text }] }
    expect(() => budget.assertFinalMessage(message)).not.toThrow()
    expect(normalizeAnthropicMessagesToolTurn(message)).toMatchObject({ content: text, reasoningContent: text })
    expect(() => new AnthropicMessagesStreamBudget({ maxContentChars: 2 }).observe({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'long' } })).toThrow(/text/u)
    expect(() => new AnthropicMessagesStreamBudget({ maxReasoningChars: 2 }).observe({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'long' } })).toThrow(/reasoning/u)
  })

  it('fails closed on an invalid portable name even when construction was bypassed', () => {
    for (const name of ['unsafe.name', 'x'.repeat(65)]) {
      expect(() => projectAnthropicMessagesTools([{
        name,
        inputSchema: { type: 'object' },
      }])).toThrowError(expect.objectContaining({
        name: 'AnthropicMessagesToolProjectionError',
        issues: [expect.objectContaining({
          code: name.includes('.') ? 'name_invalid_characters' : 'name_too_long',
          path: '$.name',
        })],
      }))
    }
  })

  it('rejects duplicate wire names as an ambiguous request', () => {
    expect(() => projectAnthropicMessagesTools([{
      name: 'file_read',
      inputSchema: { type: 'object' },
    }, {
      name: 'file_read',
      description: 'A conflicting definition.',
      inputSchema: { type: 'object' },
    }])).toThrowError(expect.objectContaining({
      name: 'AnthropicMessagesToolProjectionError',
      issues: [expect.objectContaining({ code: 'duplicate_wire_name' })],
    }))
  })

  it('rejects a non-object root schema before reaching the SDK', () => {
    expect(() => projectAnthropicMessagesTools([{
      name: 'invalid_tool',
      inputSchema: { anyOf: [{ type: 'string' }] },
    }])).toThrow(AnthropicMessagesToolProjectionError)
  })

  it('preserves valid combinator constraints on object tool schemas and safely wraps object schemas missing explicit root type', () => {
    const [projected, wrapped] = projectAnthropicMessagesTools([
      {
        name: 'external_edit',
        description: 'Edit with one mode.',
        inputSchema: {
          type: 'object',
          properties: {
            path: { type: 'string' },
            edits: { type: 'array' },
            patch: { type: 'string' },
          },
          required: ['path'],
          oneOf: [{ required: ['edits'] }, { required: ['patch'] }],
          anyOf: [{ required: ['edits'] }],
          allOf: [{ required: ['path'] }],
          not: { required: ['forbidden'] },
        },
      },
      {
        name: 'implicit_object_tool',
        inputSchema: {
          properties: { query: { type: 'string' } },
          oneOf: [{ required: ['query'] }],
        },
      },
    ])
    expect(projected?.input_schema).toEqual({
      type: 'object',
      properties: {
        path: { type: 'string' },
        edits: { type: 'array' },
        patch: { type: 'string' },
      },
      required: ['path'],
      oneOf: [{ required: ['edits'] }, { required: ['patch'] }],
      anyOf: [{ required: ['edits'] }],
      allOf: [{ required: ['path'] }],
      not: { required: ['forbidden'] },
    })
    expect(wrapped?.input_schema).toEqual({
      type: 'object',
      properties: { query: { type: 'string' } },
      oneOf: [{ required: ['query'] }],
    })
  })

  it('marks non-object input and mismatched stop reason as non-executable', () => {
    const message = {
      content: [{
        type: 'tool_use',
        id: 'toolu-2',
        name: 'file_read',
        input: ['README.md'],
      }],
      stop_reason: 'end_turn',
    } as unknown as Anthropic.Messages.Message

    expect(normalizeAnthropicMessagesToolTurn(message)).toMatchObject({
      toolCalls: [{
        id: 'toolu-2',
        name: 'file_read',
        argumentsJson: '["README.md"]',
        status: 'malformed',
      }],
      finishReason: 'stop',
      terminationStatus: 'incomplete_tool_use_turn',
    })
  })

  it('fails closed on invalid wire identifiers without throwing in the shared loop', () => {
    const turn = normalizeAnthropicMessagesToolTurn({
      content: [{
        type: 'tool_use',
        id: 17,
        name: { invalid: true },
        input: { path: 'README.md' },
      }],
      stop_reason: 'tool_use',
    })

    expect(turn).toEqual({
      content: '',
      reasoningContent: '',
      toolCalls: [],
      finishReason: 'tool_calls',
      terminationStatus: 'incomplete_provider_turn',
    })
  })

  it('fails closed on a Provider tool name outside the portable grammar', () => {
    const turn = normalizeAnthropicMessagesToolTurn({
      content: [{
        type: 'tool_use',
        id: 'toolu-unsafe',
        name: 'unsafe.name',
        input: { path: 'README.md' },
      }],
      stop_reason: 'tool_use',
    })

    expect(turn).toMatchObject({
      toolCalls: [],
      terminationStatus: 'incomplete_provider_turn',
    })
  })

  it('bounds content and argument serialization before Host execution', () => {
    const turn = normalizeAnthropicMessagesToolTurn({
      content: [{
        type: 'text',
        text: 'abcdef',
      }, {
        type: 'tool_use',
        id: 'toolu-1',
        name: 'file_read',
        input: { path: 'a'.repeat(64) },
      }, {
        type: 'tool_use',
        id: 'toolu-2',
        name: 'file_read',
        input: { path: 'README.md' },
      }],
      stop_reason: 'tool_use',
    }, {
      maxContentChars: 4,
      maxToolArgumentsChars: 16,
    })

    expect(turn.content).toBe('abcd')
    expect(turn.toolCalls).toEqual([{
      index: 1,
      id: 'toolu-1',
      name: 'file_read',
      argumentsJson: '{}',
      status: 'malformed',
      issues: ['Anthropic tool input exceeded the argument size budget.'],
    }, {
      index: 2,
      id: 'toolu-2',
      name: 'file_read',
      argumentsJson: '{}',
      status: 'malformed',
      issues: ['Anthropic tool input exceeded the argument size budget.'],
    }])
    expect(turn.terminationStatus).toBe('incomplete_tool_use_turn')
  })

  it('fails closed during streaming before unbounded deltas can accumulate', () => {
    const budget = new AnthropicMessagesStreamBudget({
      maxContentChars: 4,
    })

    expect(budget.observe({
      type: 'content_block_delta',
      delta: { type: 'text_delta', text: 'abc' },
    })).toEqual({ type: 'text', content: 'abc' })
    expect(() => budget.observe({
      type: 'content_block_delta',
      delta: { type: 'text_delta', text: 'de' },
    })).toThrow(AnthropicMessagesToolTurnLimitError)
  })

  it('bounds thinking signatures and redacted replay metadata', () => {
    const budget = new AnthropicMessagesStreamBudget({ maxReplayMetadataChars: 4 })
    expect(() => budget.assertFinalMessage({
      content: [{
        type: 'thinking',
        thinking: 'ok',
        signature: '12345',
      }],
    })).toThrow(AnthropicMessagesToolTurnLimitError)

    const turn = normalizeAnthropicMessagesToolTurn({
      content: [{
        type: 'redacted_thinking',
        data: '12345',
      }, {
        type: 'text',
        text: 'answer',
      }],
      stop_reason: 'end_turn',
    }, { maxReplayMetadataChars: 4 })
    expect(turn.terminationStatus).toBe('incomplete_provider_turn')
  })

  it('bounds citation payloads that are not represented by text deltas', () => {
    const budget = new AnthropicMessagesStreamBudget({ maxReplayContentChars: 32 })

    expect(() => budget.observe({
      type: 'content_block_delta',
      delta: {
        type: 'citations_delta',
        citation: { cited_text: 'x'.repeat(64) },
      },
    })).toThrow(AnthropicMessagesToolTurnLimitError)
  })

  it('bounds retained stream blocks and JSON nodes cumulatively across events', () => {
    const blockBudget = new AnthropicMessagesStreamBudget({
      maxContentBlocks: 1,
      maxReplayJsonNodes: 16,
    })
    expect(blockBudget.observe({
      type: 'content_block_start',
      content_block: { type: 'custom', payload: [1] },
    })).toBeNull()
    expect(() => blockBudget.observe({
      type: 'content_block_start',
      content_block: { type: 'custom', payload: [2] },
    })).toThrow(AnthropicMessagesToolTurnLimitError)

    const citationBudget = new AnthropicMessagesStreamBudget({ maxReplayJsonNodes: 5 })
    expect(citationBudget.observe({
      type: 'content_block_delta',
      delta: { type: 'citations_delta', citation: [1, 2] },
    })).toBeNull()
    expect(() => citationBudget.observe({
      type: 'content_block_delta',
      delta: { type: 'citations_delta', citation: [3, 4] },
    })).toThrow(AnthropicMessagesToolTurnLimitError)
  })

  it('rejects cyclic tool input within the adapter instead of leaking it to an SDK', () => {
    const input: Record<string, unknown> = {}
    input.self = input

    const turn = normalizeAnthropicMessagesToolTurn({
      content: [{
        type: 'tool_use',
        id: 'toolu-cycle',
        name: 'file_read',
        input,
      }],
      stop_reason: 'tool_use',
    })

    expect(turn.toolCalls).toEqual([{
      index: 0,
      id: 'toolu-cycle',
      name: 'file_read',
      argumentsJson: '{}',
      status: 'malformed',
      issues: ['Anthropic tool input contained a cycle.'],
    }])
    expect(turn.terminationStatus).toBe('completed')
  })
})

describe('Claude Messages async tools', () => {
  const provider = 'anthropic'
  const model = 'claude-opus-5-5'
  const config = { provider, model, baseUrl: 'https://api.anthropic.com', maxTokens: 4096 }
  const use = (name: string, id: string, input = {}) => ({ type: 'tool_use', name, id, input })
  const body = (content: unknown[], id: number) => ({
    id: 'msg_' + id, model, role: 'assistant', type: 'message', content, stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 5 },
    stop_reason: content.some(block => (block as { type: string }).type === 'tool_use') ? 'tool_use' : 'end_turn',
  }) as unknown as Anthropic.Messages.Message
  const schema = { type: 'object' as const, properties: {}, additionalProperties: false }

  function install(asyncTools: boolean) {
    const fetcher = new ModelFetcher({ maintainedCatalog: null })
    const models = fetcher.projectProviderCatalog(provider, { baseUrl: config.baseUrl }, [{
      provider, id: model, displayName: model, supportsThinking: true, anthropicTools: { asyncTools },
    }])
    replaceMainContextCapabilitySnapshot({ 'api:anthropic': models })
    return asyncToolModeForRoute(provider, model, config.baseUrl)
  }

  afterEach(clearMainContextCapabilitySnapshotForTest)

  it('does not opt in with missing metadata, an incompatible route, a disabled wait tool or a name collision', () => {
    expect(asyncToolModeForRoute(provider, model)).toBe(false)
    expect(install(false)).toBe(false)
    expect(install(true)).toBe('claude')
    expect(asyncToolModeForRoute(provider, model, 'https://relay.example/v1')).toBe(false)
    expect(asyncToolModeForRoute(provider, model, config.baseUrl, 'adapter')).toBe(false)
    const slow = { name: 'slow', inputSchema: schema, async: true }
    const wait = createHbsHarnessInteractionTools({ asyncToolsEnabled: 'claude' })[0]!
    for (const tools of [[slow], [slow, wait, { name: 'wait', inputSchema: schema }]]) {
      const request = createTestHarnessModelRequest({
        sessionId: 's',
        turnId: 't',
        modelId: model,
        tools,
        cacheHint: { key: 's', stablePrefixMessageCount: 0 },
      })
      expect(JSON.stringify(createAnthropicHarnessModelRequest(config, request).tools)).not.toContain('wait_20261101')
    }
  })

  it.each(['wait', 'during', 'end_turn', 'empty', 'whitespace', 'error'] as const)('delivers a single final result with the original ID (%s)', async mode => {
    const asyncToolsEnabled = install(true)
    expect(asyncToolsEnabled).toBe('claude')
    const requests: AnthropicWireRequest[] = []
    let finish!: () => void
    const gate = new Promise<void>(resolve => { finish = resolve })
    const execute = vi.fn(async () => {
      await gate
      return { status: mode === 'error' ? 'failed' as const : 'completed' as const, content: [textPart('actual result')] }
    })
    const slow: HarnessTool = { name: 'slow', async: true, concurrency: 'parallel_safe', inputSchema: schema, execute }
    const harness = createAnthropicHarnessModel({
      getConfig: () => config, registerAbortController: () => () => {},
      getTransport: () => ({ stream(request) {
        const index = requests.push(request)
        const content = index === 1 ? [use('slow', 'job')] : index === 2
          ? mode === 'empty' ? [] : mode === 'whitespace' ? [textPart('  ')] : mode === 'end_turn' ? [textPart('Working')] : [use('wait', 'waiter', { timeout_seconds: 4 })]
          : [textPart('Finished')]
        return {
          async *[Symbol.asyncIterator]() {
            if (index === 2 && mode === 'during') { finish(); await new Promise(resolve => setImmediate(resolve)) }
            if (index === 2 && mode === 'wait') {
              yield { type: 'content_block_start', index: 0, content_block: use('wait', 'waiter') }
              yield { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"timeout_seconds":4}' } }
              yield { type: 'content_block_stop', index: 0 }
            } else yield { type: 'ping' }
          },
          finalMessage: async () => body(content, index),
        }
      } }),
    })
    const core = createHarnessCore({ model: harness, tools: [slow, ...createHbsHarnessInteractionTools({ asyncToolsEnabled })] })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'test-' + mode, modelId: model, message: [textPart('Test')] })) {
      events.push(event)
      if (event.type === 'tools_waiting') finish()
    }
    expect(events.at(-1), JSON.stringify(events.at(-1)).slice(0, 330)).toMatchObject({ type: 'turn_completed' })
    expect(requests).toHaveLength(3)
    expect(execute).toHaveBeenCalledTimes(1)
    if (mode === 'wait') expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_call', call: expect.objectContaining({ name: 'wait_for_tools', id: 'waiter' }),
    }))
    for (const request of requests) {
      expect(request.tools).toContainEqual(expect.objectContaining({ type: 'wait_20261101', name: 'wait' }))
      expect(JSON.stringify(request.tools)).not.toContain('wait_for_tools')
    }
    expect(requests[1]!.messages.at(-1)).toMatchObject({ role: 'user', content: [{ type: 'tool_result', status: 'running', tool_use_id: 'job' }] })
    const last = requests[2]!.messages
    if (mode !== 'empty' && mode !== 'whitespace') expect(last.slice(0, requests[1]!.messages.length)).toEqual(requests[1]!.messages)
    const final = { type: 'tool_result', tool_use_id: 'job', content: [textPart('actual result')], ...(mode === 'error' && { is_error: true }) }
    expect(last.at(-1)).toMatchObject({ role: 'user', content: mode === 'end_turn' || mode === 'empty' || mode === 'whitespace' ? [final] : [
      { type: 'tool_result', tool_use_id: 'waiter' }, final,
    ] })
    expect(JSON.stringify(last).match(/actual result/g)).toHaveLength(1)
  })

  it('keeps ordinary calls synchronous and collapses settled async history if the tool was withdrawn', () => {
    const asyncToolsEnabled = install(true)
    const slow = { name: 'slow', inputSchema: schema, async: true }
    const ordinary = { name: 'ordinary', inputSchema: schema }
    const call = { id: 'job', name: 'slow', async: true, arguments: {}, argumentsJson: '{}' }
    const request = createTestHarnessModelRequest({
      sessionId: 's', turnId: 't', modelId: model,
      cacheHint: { key: 's', stablePrefixMessageCount: 0 },
      tools: [slow, ordinary, ...createHbsHarnessInteractionTools({ asyncToolsEnabled })],
      messages: [{ role: 'user', content: [textPart('Hello')] }, { role: 'assistant', content: [], toolCalls: [call] }],
    })
    const create = (input: HarnessModelRequest) => createAnthropicHarnessModelRequest(config, input)
    expect(() => create({ ...request, messages: [request.messages[0]!, {
      role: 'assistant', content: [], toolCalls: [{ ...call, name: 'ordinary', async: false }],
    }] })).toThrow(/missing one or more results/)
    expect(() => create({ ...request, tools: [] })).toThrow(/running tool requires/)
    const settled = create({ ...request, tools: [], messages: [...request.messages,
      { role: 'assistant', content: [textPart('Other work')] },
      { role: 'tool', content: [textPart('Saved result')], toolResult: {
        callId: 'job', toolName: 'slow', status: 'completed', isError: false,
      } }, { role: 'user', content: [textPart('Next')] },
    ] })
    expect(settled.messages[2]).toMatchObject({ role: 'user', content: [{ type: 'tool_result', content: [textPart('Saved result')] }] })
    expect(JSON.stringify(settled)).not.toContain('"running"')
    expect(settled).not.toHaveProperty('tools')
  })

  it('requires an intervening assistant response and rejects duplicate late results', () => {
    const call = { role: 'assistant' as const, content: [use('slow', 'id')] }
    const result = { type: 'tool_result', tool_use_id: 'id', content: 'ok' }
    const first = { role: 'user', content: [{ ...result, status: 'running' }] }
    const final = { role: 'user', content: [result] }
    const prepare = (...messages: unknown[]) => prepareAnthropicMessagesRequestHistory(messages as Anthropic.Messages.MessageParam[], true)
    expect(() => prepare(call, first, final)).toThrow(/orphaned/)
    expect(() => prepare(call, first, { role: 'assistant', content: 'Ready' }, final, final)).toThrow(/orphaned/)
  })
})

describe('bounded Anthropic fetch', () => {
  const encoder = new TextEncoder()

  function fetchReturning(response: Response): typeof fetch {
    return async () => response
  }

  it('passes a complete response beyond the former default byte ceiling without buffering it', async () => {
    const chunk = new Uint8Array(64 * 1024).fill(120)
    let remaining = 1025
    const response = new Response(new ReadableStream<Uint8Array>({ pull(controller) {
      if (remaining-- > 0) controller.enqueue(chunk)
      else controller.close()
    } }), { headers: { 'content-length': String(chunk.length * 1025) } })
    const fetched = await createBoundedAnthropicFetch(fetchReturning(response))('https://api.anthropic.test/messages')
    const reader = fetched.body!.getReader()
    let bytes = 0
    while (true) {
      const next = await reader.read()
      if (next.done) break
      bytes += next.value.length
    }
    expect(bytes).toBe(chunk.length * 1025)
    expect(fetched).toBe(response)
  })

  it('preserves response metadata and exposes the complete body below the limit', async () => {
    const boundedFetch = createBoundedAnthropicFetch(fetchReturning(new Response('hello', {
      status: 206,
      statusText: 'Partial Content',
      headers: {
        'content-length': '5',
        'content-type': 'text/plain',
        'x-provider-request-id': 'request-1',
      },
    })), 5)

    const response = await boundedFetch('https://api.anthropic.test/messages')

    expect(response.status).toBe(206)
    expect(response.statusText).toBe('Partial Content')
    expect(response.headers.get('content-type')).toBe('text/plain')
    expect(response.headers.get('x-provider-request-id')).toBe('request-1')
    await expect(response.text()).resolves.toBe('hello')
  })

  it('rejects and cancels the upstream reader when streamed bytes exceed the limit', async () => {
    let chunkIndex = 0
    let cancelledWith: unknown
    const chunks = [encoder.encode('abc'), encoder.encode('def')]
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const chunk = chunks[chunkIndex]
        if (!chunk) return
        controller.enqueue(chunk)
        chunkIndex += 1
      },
      cancel(reason) {
        cancelledWith = reason
      },
    })
    const boundedFetch = createBoundedAnthropicFetch(
      fetchReturning(new Response(body)),
      5,
    )

    const response = await boundedFetch('https://api.anthropic.test/messages')

    await expect(response.arrayBuffer()).rejects.toMatchObject({
      code: 'anthropic_messages_protocol_limit_exceeded',
      field: 'response body bytes',
    })
    expect(cancelledWith).toBeInstanceOf(AnthropicMessagesToolTurnLimitError)
  })

  it('exposes a declared oversized response as a non-retryable body failure', async () => {
    let cancelledWith: unknown
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(encoder.encode('unused'))
      },
      cancel(reason) {
        cancelledWith = reason
      },
    })
    const boundedFetch = createBoundedAnthropicFetch(fetchReturning(new Response(body, {
      headers: { 'content-length': '6' },
    })), 5)

    const response = await boundedFetch('https://api.anthropic.test/messages')
    await expect(response.arrayBuffer()).rejects.toMatchObject({
      code: 'anthropic_messages_protocol_limit_exceeded',
      field: 'response body bytes',
    })
    expect(cancelledWith).toBeInstanceOf(AnthropicMessagesToolTurnLimitError)
  })

  it('does not let the SDK retry a declared local protocol-limit failure', async () => {
    let calls = 0
    const boundedFetch = createBoundedAnthropicFetch(async () => {
      calls += 1
      return new Response('unused', {
        status: 200,
        headers: {
          'content-length': '1024',
          'content-type': 'text/event-stream',
        },
      })
    }, 5)
    const client = new Anthropic({
      apiKey: 'test-key',
      baseURL: 'https://api.anthropic.test',
      fetch: boundedFetch,
    })
    let caught: unknown

    try {
      const stream = client.messages.stream({
        model: 'claude-test',
        max_tokens: 1,
        messages: [{ role: 'user', content: 'hello' }],
      })
      for await (const _event of stream) {
        // No event may be decoded from the rejected response body.
      }
    } catch (error) {
      caught = error
    }

    expect(calls).toBe(1)
    expect(findAnthropicMessagesToolTurnLimitError(caught)).toMatchObject({
      code: 'anthropic_messages_protocol_limit_exceeded',
      field: 'response body bytes',
    })
  })
})
