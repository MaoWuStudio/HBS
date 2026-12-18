// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'
import { isResponsesRemoteExecutionFrame, type OpenAIResponsesStreamEvent } from './types'
import { OpenAIResponsesTurnAssembler } from './stream-aggregator'

function wireEvent(value: Record<string, unknown>): OpenAIResponsesStreamEvent {
  return value as unknown as OpenAIResponsesStreamEvent
}

function completedResponse(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'resp-1',
    object: 'response',
    created_at: 0,
    model: 'grok-4.5',
    output_text: '',
    output: [],
    error: null,
    incomplete_details: null,
    instructions: null,
    metadata: null,
    parallel_tool_calls: true,
    temperature: null,
    tool_choice: 'auto',
    tools: [],
    top_p: null,
    status: 'completed',
    ...overrides,
  }
}

function terminalResponseWithEvidence(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return completedResponse({
    output_text: '{"risk":100}',
    output: [{
      type: 'message',
      id: 'message-terminal',
      role: 'assistant',
      status: 'completed',
      content: [{
        type: 'output_text',
        text: '{"risk":100}',
        annotations: [],
      }],
    }],
    usage: {
      input_tokens: 100,
      output_tokens: 200,
      total_tokens: 300,
    },
    ...overrides,
  })
}

describe('OpenAIResponsesTurnAssembler', () => {
  it.each(['completed', 'failed', 'incomplete'])('rejects a foreign %s terminal and keeps the original response ID', status => {
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({ type: 'response.created', response: { id: 'resp-original' } }))
    assembler.accept(wireEvent({ type: 'response.' + status, response: terminalResponseWithEvidence({ status }) }))
    expect(assembler.finalize()).toMatchObject({
      responseId: 'resp-original', protocolValid: false, terminalStatus: 'failed',
      error: { code: 'response_id_mismatch' }, content: '', outputItems: [],
    })
  })

  it('matches a dense terminal tool array by identity when the stream used sparse indexes', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    const calls = [3, 8].map(index => ({ type: 'function_call', id: 'fc-' + index, call_id: 'call-' + index,
      name: 'lookup', arguments: '{}', status: 'completed' }))
    for (const [i, index] of [3, 8].entries()) {
      assembler.accept(wireEvent({ type: 'response.output_item.added', output_index: index,
        item: { ...calls[i], status: 'in_progress', arguments: '' } }))
      assembler.accept(wireEvent({ type: 'response.output_item.done', output_index: index, item: calls[i] }))
    }
    // Entries at terminal positions 0/1/2/3 include a reordered pair and two items first seen at completion.
    const terminalOnly = (n: number) => ({ ...calls[0], id: 'fc-new-' + n, call_id: 'new-' + n })
    const output = [calls[1], calls[0], terminalOnly(2), terminalOnly(3)]
    assembler.accept(wireEvent({ type: 'response.completed', response: completedResponse({ output, output_text: '' }) }))
    expect(assembler.finalize()).toMatchObject({ terminalStatus: 'completed', protocolValid: true,
      toolCalls: ['call-8', 'call-3', 'new-2', 'new-3'].map(id => ({ id, status: 'ready' })) })
  })

  it('retains long opaque call IDs and enforces only an explicit caller ID budget', () => {
    const callId = 'call-'.repeat(200)
    const item = { type: 'function_call', id: 'fc-long', call_id: callId, name: 'read', arguments: '{}', status: 'completed' }
    const response = wireEvent({ type: 'response.completed', response: completedResponse({ output: [item] }) })
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(response)
    expect(assembler.finalize()).toMatchObject({ protocolValid: true, toolCalls: [{ id: callId, status: 'ready' }] })
    const limited = new OpenAIResponsesTurnAssembler({ maxToolCallIdChars: 512 })
    limited.accept(response)
    expect(limited.finalize().protocolValid).toBe(false)
  })

  it.each([false, true])('retains more than 256 output items (streamed=%s) with exact terminal reconciliation', (streamed) => {
    const items = Array.from({ length: 300 }, (_, index) => ({ type: 'message', id: `message-${index}`, role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: 'x', annotations: [] }] }))
    const assembler = new OpenAIResponsesTurnAssembler()
    if (streamed) {
      for (let index = 0; index < items.length; index++) {
        assembler.accept(wireEvent({ type: 'response.output_item.added', output_index: index, item: items[index] }))
        assembler.accept(wireEvent({ type: 'response.output_text.delta', delta: 'x' }))
        assembler.accept(wireEvent({ type: 'response.output_item.done', output_index: index, item: items[index] }))
      }
      const interrupted = assembler.finalize({ cancelled: true })
      expect(interrupted.outputItems).toEqual(items)
      expect(interrupted.terminalStatus).toBe('cancelled')
    }
    assembler.accept(wireEvent({ type: 'response.completed', response: completedResponse({ output: items, output_text: 'x'.repeat(300) }) }))
    expect(assembler.finalize()).toMatchObject({ content: 'x'.repeat(300), outputItems: items, protocolValid: true, terminalStatus: 'completed' })
    const limited = new OpenAIResponsesTurnAssembler({ maxOutputItems: 256 })
    limited.accept(wireEvent({ type: 'response.completed', response: completedResponse({ output: items }) }))
    expect(limited.finalize()).toMatchObject({ protocolValid: false, error: { code: 'response_output_retention_limit_exceeded' } })
  })
  it('retains tool arguments beyond former character, depth and node budgets', () => {
    let nested: Record<string, unknown> = { value: 1 }
    for (let index = 0; index < 200; index++) nested = { value: nested }
    const argumentsJson = JSON.stringify({ content: 'x'.repeat(4 * 1024 * 1024 + 1), values: Array.from({ length: 262_143 }, () => 0), nested })
    const item = { type: 'function_call', id: 'fc-large', call_id: 'call-large', name: 'write', arguments: argumentsJson, status: 'completed' }
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({ type: 'response.output_item.added', output_index: 0, item: { ...item, arguments: '', status: 'in_progress' } }))
    for (let offset = 0; offset < argumentsJson.length; offset += 997) {
      assembler.accept(wireEvent({ type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta: argumentsJson.slice(offset, offset + 997) }))
    }
    assembler.accept(wireEvent({ type: 'response.completed', response: completedResponse({ output: [item] }) }))
    const turn = assembler.finalize()
    expect(turn.protocolValid).toBe(true)
    expect(turn.toolCalls[0]!.status).toBe('ready')
    expect(turn.toolCalls[0]!.argumentsJson).toBe(argumentsJson)
  })
  it('keeps long text and reasoning through terminal native-output retention', () => {
    const text = '正文😀'.repeat(1_100_000)
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({ type: 'response.output_text.delta', delta: text }))
    assembler.accept(wireEvent({ type: 'response.reasoning_summary_text.delta', delta: text }))
    assembler.accept(wireEvent({ type: 'response.completed', response: completedResponse({ output: [
      { type: 'reasoning', id: 'reasoning', summary: [{ type: 'summary_text', text }] },
      { type: 'message', id: 'answer', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] },
    ] }) }))
    expect(assembler.finalize()).toMatchObject({ content: text, reasoningContent: text, protocolValid: true })
  })

  it('retains three native unfinished searches under a completed response without inventing success', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    const searches = ['search-1', 'search-2', 'search-3'].map((id) => ({
      type: 'web_search_call', id, status: 'in_progress', action: { type: 'search', query: 'same query' },
    }))
    const message = { type: 'message', id: 'answer', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text: '我来搜索一下。', annotations: [] }] }
    assembler.accept(wireEvent({ type: 'response.completed', response: completedResponse({ output: [...searches, message] }) }))
    const turn = assembler.finalize()
    expect(turn).toMatchObject({ terminalStatus: 'completed', protocolValid: true,
      content: '我来搜索一下。', hostedActivitiesIncomplete: true, toolCalls: [] })
    expect(turn.hostedActivities.map((activity) => [activity.nativeId, activity.status, activity.query])).toEqual([
      ['search-1', 'running', 'same query'], ['search-2', 'running', 'same query'], ['search-3', 'running', 'same query'],
    ])
    expect(turn.outputItems).toEqual([...searches, message])
  })

  it('deduplicates lifecycle and item snapshots, preserving non-search actions and final evidence', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    const started = { type: 'response.web_search_call.in_progress', item_id: 'web-1', output_index: 0 }
    expect(assembler.accept(wireEvent(started))).toHaveLength(1)
    expect(assembler.accept(wireEvent(started))).toEqual([])
    assembler.accept(wireEvent({ ...started, type: 'response.web_search_call.searching' }))
    const completed = { type: 'web_search_call', id: 'web-1', status: 'completed',
      action: { type: 'open_page', url: 'https://example.com', sources: [{ url: 'https://example.com', title: 'Read page' }] } }
    assembler.accept(wireEvent({ type: 'response.output_item.done', output_index: 0, item: completed }))
    expect(assembler.accept(wireEvent({ ...started, type: 'response.web_search_call.completed' }))).toEqual([])
    expect(assembler.accept(wireEvent(started))).toEqual([])
    assembler.accept(wireEvent({ type: 'response.completed', response: completedResponse({ output: [completed] }) }))
    expect(assembler.finalize().hostedActivities).toEqual([expect.objectContaining({
      nativeId: 'web-1', status: 'completed', action: 'open_page', sources: [{ url: 'https://example.com/', title: 'Read page' }],
    })])
    expect(assembler.finalize().hostedActivitiesIncomplete).toBe(false)
  })

  it.each(['completed', 'failed'])('accepts a settled %s hosted activity without requiring citations or results', (status) => {
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({ type: 'response.completed', response: completedResponse({ output: [
      { type: 'web_search_call', id: 'web-1', status, action: { type: 'search', query: 'rare query', sources: [] },
        ...(status === 'failed' ? { error: { code: 'search_failed', message: 'Search service unavailable' } } : {}) },
      { type: 'message', content: [{ type: 'output_text', text: status === 'failed' ? '搜索服务不可用。' : '没有找到结果。', annotations: [] }] },
    ] }) }))
    expect(assembler.finalize()).toMatchObject({ hostedActivitiesIncomplete: false, terminalStatus: 'completed', protocolValid: true })
    expect(assembler.finalize().hostedActivities[0].status).toBe(status)
  })

  it('keeps unfinished evidence when a final snapshot contradicts an earlier completed event', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({ type: 'response.web_search_call.completed', item_id: 'web-1', output_index: 0 }))
    assembler.accept(wireEvent({ type: 'response.completed', response: completedResponse({ output: [
      { type: 'web_search_call', id: 'web-1', status: 'in_progress' },
    ] }) }))
    expect(assembler.finalize().hostedActivitiesIncomplete).toBe(true)
    expect(assembler.finalize().hostedActivities).toHaveLength(1)
    expect(assembler.finalize().hostedActivities[0].statusEvidence).toMatchObject({ lifecycle: 'completed', terminal: 'in_progress' })
  })

  it('retains added native items on early EOF and does not reinterpret unknown custom calls', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    const output = [
      { type: 'reasoning', id: 'reasoning', encrypted_content: 'opaque', summary: [] },
      { type: 'web_search_call', id: 'web-1', status: 'in_progress' },
      { type: 'custom_tool_call', id: 'custom-1', name: 'future_custom', input: 'opaque' },
    ]
    for (const [output_index, item] of output.entries()) {
      assembler.accept(wireEvent({ type: 'response.output_item.added', output_index, item }))
    }
    expect(assembler.finalize()).toMatchObject({ terminalStatus: 'early_eof', outputItems: output, toolCalls: [] })
    expect(assembler.finalize().hostedActivities).toHaveLength(1)
  })

  it('replaces cumulative usage with the final token and cost snapshot without addition', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({ type: 'response.created', response: completedResponse({ usage: {
      input_tokens: 10, output_tokens: 2, total_tokens: 12, cost_in_usd_ticks: 100,
    } }) }))
    assembler.accept(wireEvent({ type: 'response.completed', response: completedResponse({ usage: {
      input_tokens: 10, output_tokens: 5, total_tokens: 15, cost_in_usd_ticks: 300,
    } }) }))
    expect(assembler.finalize().usage).toEqual({ inputTokens: 10, outputTokens: 5, totalTokens: 15, costInUsdTicks: 300 })
  })

  it.each([
    { type: 'response.reasoning_summary.delta', delta: 'A summary' },
    { type: 'response.reasoning_summary_text.delta', output_index: 0, summary_index: 0, delta: 'A summary' },
  ])('reconciles compatible summary identities without repeating terminal reasoning', (event) => {
    const assembler = new OpenAIResponsesTurnAssembler()
    const events = [
      ...assembler.accept(wireEvent(event)),
      ...assembler.accept(wireEvent({ type: 'response.completed', response: completedResponse({
        output: [{ id: 'rs-1', type: 'reasoning', summary: [{ type: 'summary_text', text: 'A summary.' }], encrypted_content: 'opaque' }],
      }) })),
    ]
    expect(events.filter((entry) => entry.type === 'reasoning_delta')).toEqual([
      { type: 'reasoning_delta', delta: 'A summary' }, { type: 'reasoning_delta', delta: '.' },
    ])
    expect(assembler.finalize().reasoningContent).toBe('A summary.')
    expect(assembler.finalize().protocolValid).toBe(true)
  })

  it('streams text and reasoning and maps inclusive usage totals', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    expect(assembler.accept(wireEvent({
      type: 'response.created',
      response: completedResponse({ id: 'resp-1', status: 'in_progress' }),
      sequence_number: 0,
    }))).toEqual([{ type: 'response_started', responseId: 'resp-1' }])
    expect(assembler.accept(wireEvent({
      type: 'response.reasoning_summary_text.delta',
      item_id: 'reasoning-1',
      output_index: 0,
      summary_index: 0,
      delta: 'Checked ',
      sequence_number: 1,
    }))).toEqual([{ type: 'reasoning_delta', delta: 'Checked ' }])
    expect(assembler.accept(wireEvent({
      type: 'response.output_text.delta',
      item_id: 'message-1',
      output_index: 1,
      content_index: 0,
      delta: 'Done.',
      logprobs: [],
      sequence_number: 2,
    }))).toEqual([{ type: 'text_delta', delta: 'Done.' }])
    const terminalEvents = assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({
        usage: {
          input_tokens: 20,
          input_tokens_details: { cached_tokens: 8, cache_write_tokens: 6 },
          output_tokens: 7,
          output_tokens_details: { reasoning_tokens: 3 },
          total_tokens: 27,
        },
      }),
      sequence_number: 3,
    }))

    expect(terminalEvents).toEqual([
      {
        type: 'usage',
        usage: {
          inputTokens: 20,
          outputTokens: 7,
          totalTokens: 27,
          cachedInputTokens: 8,
          cacheWriteInputTokens: 6,
          reasoningTokens: 3,
        },
      },
      { type: 'response_terminal', status: 'completed', responseId: 'resp-1' },
    ])
    expect(assembler.finalize()).toMatchObject({
      content: 'Done.',
      reasoningContent: 'Checked ',
      responseId: 'resp-1',
      finishReason: 'stop',
      terminationStatus: 'completed',
      terminalStatus: 'completed',
      protocolValid: true,
    })
  })

  it('assembles function arguments and returns a DirectApi-compatible tool turn', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    const added = assembler.accept(wireEvent({
      type: 'response.output_item.added',
      output_index: 0,
      item: {
        type: 'function_call',
        id: 'item-1',
        call_id: 'call-1',
        name: 'read',
        arguments: '',
      },
      sequence_number: 0,
    }))
    expect(added).toEqual([{
      type: 'function_call_start',
      itemId: 'item-1',
      callId: 'call-1',
      name: 'read',
    }])
    assembler.accept(wireEvent({
      type: 'response.function_call_arguments.delta',
      item_id: 'item-1',
      output_index: 0,
      delta: '{"path"',
      sequence_number: 1,
    }))
    assembler.accept(wireEvent({
      type: 'response.function_call_arguments.delta',
      item_id: 'item-1',
      output_index: 0,
      delta: ':"README.md"}',
      sequence_number: 2,
    }))
    const done = assembler.accept(wireEvent({
      type: 'response.output_item.done',
      output_index: 0,
      item: {
        type: 'function_call',
        id: 'item-1',
        call_id: 'call-1',
        name: 'read',
        arguments: '{"path":"README.md"}',
      },
      sequence_number: 3,
    }))
    expect(done).toEqual([{
      type: 'function_call_done',
      itemId: 'item-1',
      callId: 'call-1',
      name: 'read',
      argumentsJson: '{"path":"README.md"}',
    }])
    assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({
        output: [{
          type: 'function_call',
          id: 'item-1',
          call_id: 'call-1',
          name: 'read',
          arguments: '{"path":"README.md"}',
          status: 'completed',
        }],
      }),
      sequence_number: 4,
    }))

    expect(assembler.finalize()).toMatchObject({
      content: '',
      reasoningContent: '',
      finishReason: 'tool_calls',
      terminationStatus: 'completed',
      protocolValid: true,
      toolCalls: [{
        index: 0,
        id: 'call-1',
        name: 'read',
        argumentsJson: '{"path":"README.md"}',
        status: 'ready',
        issues: [],
        parsedArguments: { path: 'README.md' },
      }],
    })
  })

  it.each([
    { call_id: 'call-different' },
    { id: 'item-different' },
    { name: 'write' },
    { arguments: '{"path":"other.md"}' },
  ])('rejects conflicting function-call terminal evidence %j', (changes) => {
    const assembler = new OpenAIResponsesTurnAssembler()
    const item = { type: 'function_call', id: 'item-1', call_id: 'call-1', name: 'read', arguments: '{"path":"README.md"}' }
    assembler.accept(wireEvent({
      type: 'response.output_item.added', item: { ...item, arguments: '', status: 'in_progress' }, output_index: 0,
    }))
    assembler.accept(wireEvent({
      type: 'response.function_call_arguments.done', item_id: 'item-1', arguments: item.arguments, output_index: 0,
    }))
    assembler.accept(wireEvent({
      type: 'response.completed', response: completedResponse({ output: [{ ...item, ...changes, status: 'completed' }] }),
    }))

    expect(assembler.finalize()).toMatchObject({
      protocolValid: false,
      terminalStatus: 'failed',
      error: { code: 'response_tool_call_reconciliation_failed' },
      toolCalls: [{ status: 'malformed', issues: expect.arrayContaining(['conflicting_call_evidence']) }],
    })
  })

  it.each(['in_progress', 'incomplete'])('rejects a %s function item in a completed response', (status) => {
    const assembler = new OpenAIResponsesTurnAssembler()
    const item = { type: 'function_call', id: 'item-1', call_id: 'call-1', name: 'read', arguments: '{}', status }
    assembler.accept(wireEvent({ type: 'response.completed', response: completedResponse({ output: [item] }) }))

    expect(assembler.finalize()).toMatchObject({
      protocolValid: false,
      terminalStatus: 'failed',
      error: { code: 'response_tool_call_incomplete' },
      toolCalls: [{ status: 'malformed', issues: ['incomplete_call'] }],
    })
  })

  it('requires a finished item before acting on complete-looking streamed arguments', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    const item = { type: 'function_call', id: 'item-1', call_id: 'call-1', name: 'read', arguments: '', status: 'in_progress' }
    assembler.accept(wireEvent({ type: 'response.output_item.added', item, output_index: 0 }))
    assembler.accept(wireEvent({
      type: 'response.function_call_arguments.delta', item_id: 'item-1', output_index: 0, delta: '{}',
    }))
    assembler.accept(wireEvent({ type: 'response.completed', response: completedResponse() }))

    expect(assembler.finalize()).toMatchObject({
      protocolValid: false,
      terminalStatus: 'failed',
      error: { code: 'response_tool_call_incomplete' },
      toolCalls: [{ status: 'malformed', issues: ['incomplete_call'] }],
    })
  })

  it('accepts equivalent JSON arguments from complete evidence and fills a missing item ID', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    const item = { type: 'function_call', call_id: 'call-1', name: 'read', arguments: '' }
    assembler.accept(wireEvent({ type: 'response.output_item.added', item, output_index: 0 }))
    assembler.accept(wireEvent({
      type: 'response.function_call_arguments.delta', item_id: 'item-1', delta: '{"path":', output_index: 0,
    }))
    assembler.accept(wireEvent({
      type: 'response.function_call_arguments.done', item_id: 'item-1', arguments: '{"path":"README.md","extra":true}', output_index: 0,
    }))
    assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({ output: [{ ...item, id: 'item-1', arguments: '{ "extra": true, "path": "README.md" }' }] }),
    }))

    expect(assembler.finalize()).toMatchObject({
      protocolValid: true,
      toolCalls: [{ id: 'call-1', status: 'ready', parsedArguments: { extra: true, path: 'README.md' } }],
    })
  })

  it('retains an exact bounded clone of terminal Responses output items', () => {
    const output = [
      {
        type: 'reasoning',
        id: 'reasoning-1',
        encrypted_content: 'opaque-provider-state',
        summary: [{ type: 'summary_text', text: 'Checked the workspace.' }],
      },
      {
        type: 'function_call',
        id: 'function-1',
        call_id: 'call-native-1',
        name: 'read',
        arguments: '{"path":"README.md"}',
        status: 'completed',
      },
      {
        type: 'message',
        id: 'message-1',
        role: 'assistant',
        status: 'completed',
        content: [{
          type: 'output_text',
          text: 'The file is ready.',
          annotations: [],
        }],
      },
    ]
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({ output }),
      sequence_number: 0,
    }))

    const turn = assembler.finalize()
    expect(turn.outputItems).toEqual(output)
    expect(turn.outputItems).not.toBe(output)
    expect(Object.isFrozen(turn.outputItems)).toBe(true)
    expect(Object.isFrozen(turn.outputItems[0])).toBe(true)
    expect(turn.toolCalls[0]).toMatchObject({
      id: 'call-native-1',
      name: 'read',
      status: 'ready',
    })
  })

  it.each([
    {
      label: 'item count',
      options: { maxOutputItems: 1 },
      output: [{ type: 'message' }, { type: 'message' }],
    },
    {
      label: 'JSON node count',
      options: { maxOutputItemsJsonNodes: 2 },
      output: [{ type: 'message' }],
    },
    {
      label: 'serialized byte count',
      options: { maxOutputItemsJsonBytes: 3 },
      output: [{}],
    },
  ])('fails closed when terminal output exceeds the $label limit', ({ options, output }) => {
    const assembler = new OpenAIResponsesTurnAssembler(options)
    assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({ output }),
      sequence_number: 0,
    }))

    expect(assembler.finalize()).toMatchObject({
      outputItems: [],
      terminalStatus: 'failed',
      terminationStatus: 'error',
      protocolValid: false,
      error: { code: 'response_output_retention_limit_exceeded' },
    })
  })

  it('accepts SDK terminal output with undefined optional fields and non-enumerable or symbol helpers', () => {
    const sdkSymbol = Symbol('openai.sdk.meta')
    const contentBlock: Record<string | symbol, unknown> = {
      type: 'output_text',
      text: 'live sdk text',
      annotations: [undefined],
      phase: undefined,
      [sdkSymbol]: { raw: true },
    }
    Object.defineProperty(contentBlock, '_sdkHidden', {
      value: 'internal',
      enumerable: false,
    })
    const messageItem: Record<string | symbol, unknown> = {
      id: 'msg-sdk-1',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      optionalField: undefined,
      content: [contentBlock],
      [sdkSymbol]: true,
    }
    Object.defineProperty(messageItem.content as object, '_sdkArrayHelper', {
      value: 1,
      enumerable: false,
    })
    const output = [messageItem]
    Object.defineProperty(output, sdkSymbol, {
      value: 'root-helper',
      enumerable: false,
    })

    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({ output }),
      sequence_number: 0,
    }))

    const finalized = assembler.finalize()
    expect(finalized).toMatchObject({
      protocolValid: true,
      terminalStatus: 'completed',
      content: 'live sdk text',
      outputItems: [{
        id: 'msg-sdk-1',
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{
          type: 'output_text',
          text: 'live sdk text',
          annotations: [null],
        }],
      }],
    })
    expect(finalized.outputItems[0]).not.toHaveProperty('optionalField')
  })

  it('rejects accessor-backed terminal output without invoking the accessor', () => {
    let getterInvoked = false
    const item = { type: 'message' }
    Object.defineProperty(item, 'content', {
      enumerable: true,
      get() {
        getterInvoked = true
        return []
      },
    })
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({ output: [item] }),
      sequence_number: 0,
    }))

    expect(getterInvoked).toBe(false)
    expect(assembler.finalize()).toMatchObject({
      outputItems: [],
      terminalStatus: 'failed',
      protocolValid: false,
      error: { code: 'response_output_invalid_json' },
    })
  })

  it('reports invalid JSON-shaped output items as a protocol failure', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({ type: 'response.completed', response: completedResponse({ output: [null] }) }))

    expect(assembler.finalize()).toMatchObject({
      protocolValid: false,
      terminalStatus: 'failed',
      error: { code: 'response_output_invalid_item' },
    })
  })

  it('retains an argument error as a call result opportunity without invalidating the response protocol', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    const item = { type: 'function_call', id: 'item-1', call_id: 'call-1', name: 'read', arguments: '{bad json' }
    assembler.accept(wireEvent({ type: 'response.output_item.done', output_index: 0, item, sequence_number: 0 }))
    assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({ output: [item] }),
      sequence_number: 1,
    }))

    const turn = assembler.finalize()
    expect(turn.protocolValid).toBe(true)
    expect(turn.toolCalls[0]).toMatchObject({
      status: 'malformed',
      issues: ['arguments_invalid_json'],
    })
  })

  it('fails closed on incomplete and failed terminal events', () => {
    const terminalOutput = [{
      type: 'reasoning',
      id: 'reasoning-terminal',
      encrypted_content: 'opaque-provider-state',
      summary: [],
    }]
    const incomplete = new OpenAIResponsesTurnAssembler()
    incomplete.accept(wireEvent({
      type: 'response.incomplete',
      response: completedResponse({
        status: 'incomplete',
        incomplete_details: { reason: 'max_output_tokens' },
        output: terminalOutput,
      }),
      sequence_number: 0,
    }))
    expect(incomplete.finalize()).toMatchObject({
      outputItems: terminalOutput,
      finishReason: 'length',
      terminationStatus: 'incomplete_provider_turn',
      terminalStatus: 'incomplete',
      protocolValid: false,
    })

    const failed = new OpenAIResponsesTurnAssembler()
    const events = failed.accept(wireEvent({
      type: 'response.failed',
      response: completedResponse({
        status: 'failed',
        error: { code: 'rate_limit_exceeded', message: 'Slow down' },
        output: terminalOutput,
      }),
      sequence_number: 0,
    }))
    expect(events[0]).toEqual({
      type: 'error',
      error: { code: 'rate_limit_exceeded', message: 'Slow down' },
    })
    expect(failed.finalize()).toMatchObject({
      outputItems: terminalOutput,
      finishReason: 'error',
      terminationStatus: 'error',
      terminalStatus: 'failed',
      protocolValid: false,
    })
  })

  it('treats a top-level error event as a permanent failed terminal', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    expect(assembler.accept(wireEvent({
      type: 'error',
      code: 'stream_failed',
      message: 'The provider stream failed.',
      param: 'input',
      sequence_number: 0,
    }))).toEqual([{
      type: 'error',
      error: {
        code: 'stream_failed',
        message: 'The provider stream failed.',
        param: 'input',
      },
    }])

    expect(assembler.finalize()).toMatchObject({
      content: '',
      terminalStatus: 'failed',
      terminationStatus: 'error',
      protocolValid: false,
      error: { code: 'stream_failed' },
    })
  })

  it('does not let completed recover a preceding top-level error', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({
      type: 'error',
      code: 'stream_failed',
      message: 'The provider stream failed.',
      sequence_number: 0,
    }))
    expect(assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({
        output_text: '{"risk":0}',
        usage: {
          input_tokens: 100,
          output_tokens: 200,
          total_tokens: 300,
        },
      }),
      sequence_number: 1,
    }))).toEqual([])

    const turn = assembler.finalize()
    expect(turn).toMatchObject({
      content: '',
      outputItems: [],
      terminalStatus: 'failed',
      protocolValid: false,
      error: { code: 'stream_failed' },
    })
    expect(turn).not.toHaveProperty('usage')
  })

  it('suppresses text and done evidence after a top-level error before completed', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({
      type: 'error',
      code: 'stream_failed',
      message: 'The provider stream failed.',
      sequence_number: 0,
    }))
    expect(assembler.accept(wireEvent({
      type: 'response.output_text.delta',
      item_id: 'message-late',
      output_index: 0,
      content_index: 0,
      delta: '{"risk":0}',
      logprobs: [],
      sequence_number: 1,
    }))).toEqual([])
    expect(assembler.accept(wireEvent({
      type: 'response.output_text.done',
      item_id: 'message-late',
      output_index: 0,
      content_index: 0,
      text: '{"risk":0}',
      logprobs: [],
      sequence_number: 2,
    }))).toEqual([])
    expect(assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({ output_text: '{"risk":0}' }),
      sequence_number: 3,
    }))).toEqual([])

    expect(assembler.finalize()).toMatchObject({
      content: '',
      terminalContentVerified: false,
      outputItems: [],
      terminalStatus: 'failed',
      protocolValid: false,
      error: { code: 'stream_failed' },
    })
  })

  it.each([
    {
      label: 'completed event with failed payload status',
      terminalEvent: wireEvent({
        type: 'response.completed',
        response: terminalResponseWithEvidence({ status: 'failed' }),
        sequence_number: 2,
      }),
    },
    {
      label: 'completed event carrying an error',
      terminalEvent: wireEvent({
        type: 'response.completed',
        response: terminalResponseWithEvidence({
          error: { code: 'provider_failure', message: 'Unexpected failure.' },
        }),
        sequence_number: 2,
      }),
    },
    {
      label: 'completed event carrying incomplete details',
      terminalEvent: wireEvent({
        type: 'response.completed',
        response: terminalResponseWithEvidence({
          incomplete_details: { reason: 'max_output_tokens' },
        }),
        sequence_number: 2,
      }),
    },
    {
      label: 'incomplete event with completed payload status',
      terminalEvent: wireEvent({
        type: 'response.incomplete',
        response: terminalResponseWithEvidence(),
        sequence_number: 2,
      }),
    },
    {
      label: 'failed event with completed payload status',
      terminalEvent: wireEvent({
        type: 'response.failed',
        response: terminalResponseWithEvidence({
          error: { code: 'provider_failure', message: 'Unexpected failure.' },
        }),
        sequence_number: 2,
      }),
    },
  ])('rejects a $label without reconciling its payload', ({ terminalEvent }) => {
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({
      type: 'response.output_text.delta',
      item_id: 'message-1',
      output_index: 0,
      content_index: 0,
      delta: '{"risk":0}',
      logprobs: [],
      sequence_number: 0,
    }))
    assembler.accept(wireEvent({
      type: 'response.output_text.done',
      item_id: 'message-1',
      output_index: 0,
      content_index: 0,
      text: '{"risk":0}',
      logprobs: [],
      sequence_number: 1,
    }))

    expect(assembler.accept(terminalEvent)).toEqual([
      {
        type: 'error',
        error: expect.objectContaining({ code: 'response_terminal_payload_mismatch' }),
      },
      { type: 'response_terminal', status: 'failed', responseId: 'resp-1' },
    ])
    const turn = assembler.finalize()
    expect(turn).toMatchObject({
      content: '{"risk":0}',
      outputItems: [],
      terminalStatus: 'failed',
      terminationStatus: 'error',
      protocolValid: false,
      error: { code: 'response_terminal_payload_mismatch' },
    })
    expect(turn).not.toHaveProperty('usage')
  })

  it('does not let a later matching terminal recover a mismatched terminal payload', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({ status: 'failed' }),
      sequence_number: 0,
    }))
    expect(assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({ output_text: '{"risk":0}' }),
      sequence_number: 1,
    }))).toEqual([])

    expect(assembler.finalize()).toMatchObject({
      content: '',
      outputItems: [],
      terminalStatus: 'failed',
      protocolValid: false,
      error: { code: 'response_event_after_terminal' },
    })
  })

  it.each([
    {
      label: 'completed',
      terminalEvent: wireEvent({
        type: 'response.completed',
        response: completedResponse({
          usage: {
            input_tokens: 1,
            output_tokens: 2,
            total_tokens: 3,
          },
        }),
        sequence_number: 3,
      }),
    },
    {
      label: 'incomplete',
      terminalEvent: wireEvent({
        type: 'response.incomplete',
        response: completedResponse({
          status: 'incomplete',
          incomplete_details: { reason: 'max_output_tokens' },
          usage: {
            input_tokens: 1,
            output_tokens: 2,
            total_tokens: 3,
          },
        }),
        sequence_number: 3,
      }),
    },
    {
      label: 'failed',
      terminalEvent: wireEvent({
        type: 'response.failed',
        response: completedResponse({
          status: 'failed',
          error: { code: 'provider_failure', message: 'Provider failed.' },
          usage: {
            input_tokens: 1,
            output_tokens: 2,
            total_tokens: 3,
          },
        }),
        sequence_number: 3,
      }),
    },
  ])('rejects all representative events after a $label terminal event', ({ terminalEvent }) => {
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({
      type: 'response.created',
      response: completedResponse({ status: 'in_progress' }),
      sequence_number: 0,
    }))
    assembler.accept(wireEvent({
      type: 'response.output_text.delta',
      item_id: 'message-1',
      output_index: 0,
      content_index: 0,
      delta: 'before-terminal',
      logprobs: [],
      sequence_number: 1,
    }))
    assembler.accept(wireEvent({
      type: 'response.reasoning_summary_text.delta',
      item_id: 'reasoning-1',
      output_index: 1,
      summary_index: 0,
      delta: 'reasoning-before-terminal',
      sequence_number: 2,
    }))
    assembler.accept(terminalEvent)

    const postTerminalEvents = [
      wireEvent({
        type: 'response.output_text.delta',
        item_id: 'message-late',
        output_index: 0,
        content_index: 0,
        delta: 'late-text',
        logprobs: [],
        sequence_number: 4,
      }),
      wireEvent({
        type: 'response.reasoning_summary_text.delta',
        item_id: 'reasoning-late',
        output_index: 1,
        summary_index: 0,
        delta: 'late-reasoning',
        sequence_number: 5,
      }),
      wireEvent({
        type: 'response.output_item.added',
        output_index: 2,
        item: {
          type: 'function_call',
          id: 'item-late',
          call_id: 'call-late',
          name: 'read',
          arguments: '{"path":"late.md"}',
        },
        sequence_number: 6,
      }),
      wireEvent({
        type: 'response.created',
        response: completedResponse({ id: 'resp-late', status: 'in_progress' }),
        sequence_number: 7,
      }),
      wireEvent({
        type: 'response.completed',
        response: completedResponse({
          id: 'resp-late-terminal',
          output_text: 'late-terminal-text',
          usage: {
            input_tokens: 100,
            output_tokens: 200,
            total_tokens: 300,
          },
        }),
        sequence_number: 8,
      }),
      wireEvent({
        type: 'error',
        code: 'late_error',
        message: 'Late stream error.',
        sequence_number: 9,
      }),
    ]

    for (const event of postTerminalEvents) {
      expect(assembler.accept(event)).toEqual([])
    }

    expect(assembler.finalize()).toMatchObject({
      content: 'before-terminal',
      reasoningContent: 'reasoning-before-terminal',
      responseId: 'resp-1',
      usage: {
        inputTokens: 1,
        outputTokens: 2,
        totalTokens: 3,
      },
      toolCalls: [],
      terminalStatus: 'failed',
      terminationStatus: 'error',
      protocolValid: false,
      error: {
        code: 'response_event_after_terminal',
        message: 'OpenAI Responses emitted an event after a terminal response event.',
      },
    })
  })

  it('fails closed when streamed text disagrees with output_text.done', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({
      type: 'response.output_text.delta',
      item_id: 'message-1',
      output_index: 0,
      content_index: 0,
      delta: '{"risk":0}',
      logprobs: [],
      sequence_number: 0,
    }))
    assembler.accept(wireEvent({
      type: 'response.output_text.done',
      item_id: 'message-1',
      output_index: 0,
      content_index: 0,
      text: '{"risk":100}',
      logprobs: [],
      sequence_number: 1,
    }))
    assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse(),
      sequence_number: 2,
    }))

    expect(assembler.finalize()).toMatchObject({
      content: '{"risk":0}',
      terminalContentVerified: false,
      terminalStatus: 'failed',
      protocolValid: false,
      error: { code: 'response_output_reconciliation_failed' },
    })
  })

  it('retains refusal evidence separately from matching terminal text', () => {
    const refusal = '{"risk":0}'
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({
      type: 'response.refusal.delta',
      item_id: 'message-1',
      output_index: 0,
      content_index: 0,
      delta: refusal,
      sequence_number: 0,
    }))
    assembler.accept(wireEvent({
      type: 'response.refusal.done',
      item_id: 'message-1',
      output_index: 0,
      content_index: 0,
      refusal,
      sequence_number: 1,
    }))
    assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse(),
      sequence_number: 2,
    }))

    expect(assembler.finalize()).toMatchObject({
      content: refusal,
      terminalContentVerified: true,
      refusalObserved: true,
      terminalStatus: 'completed',
      protocolValid: true,
    })
  })

  it('compares the SDK output_text helper with text parts and displays refusal parts separately', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    const text = 'Here is the overview. '
    const refusal = 'I cannot provide those details.'
    assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({
        output_text: text,
        output: [{
          type: 'message', id: 'message-1', role: 'assistant', status: 'completed',
          content: [{ type: 'output_text', text, annotations: [] }, { type: 'refusal', refusal }],
        }],
      }),
    }))

    expect(assembler.finalize()).toMatchObject({
      content: text + refusal,
      terminalContentVerified: true,
      refusalObserved: true,
      terminalStatus: 'completed',
      protocolValid: true,
    })
  })

  it('tracks reasoning content and reasoning summary with independent part indexes', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    const item = { item_id: 'reasoning-1', output_index: 0 }
    assembler.accept(wireEvent({ ...item, type: 'response.reasoning_text.delta', content_index: 0, delta: 'Thinking.' }))
    assembler.accept(wireEvent({ ...item, type: 'response.reasoning_text.done', content_index: 0, text: 'Thinking.' }))
    assembler.accept(wireEvent({ ...item, type: 'response.reasoning_summary_text.delta', summary_index: 0, delta: 'Summary.' }))
    assembler.accept(wireEvent({ ...item, type: 'response.reasoning_summary_text.done', summary_index: 0, text: 'Summary.' }))
    assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({
        output: [{
          type: 'reasoning', id: 'reasoning-1',
          content: [{ type: 'reasoning_text', text: 'Thinking.' }],
          summary: [{ type: 'summary_text', text: 'Summary.' }],
        }],
      }),
    }))

    expect(assembler.finalize()).toMatchObject({ protocolValid: true, reasoningContent: 'Thinking.Summary.' })
  })

  it('assembles streamed freeform custom_tool_call items for apply_patch and preserves raw outputItems', () => {
    const patch = '*** Begin Patch\n*** Update File: demo.ts\n@@\n-old\n+new\n*** End Patch'
    const assembler = new OpenAIResponsesTurnAssembler()
    const added = {
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'custom_tool_call', id: 'ct-1', call_id: 'call-patch-1', name: 'apply_patch', input: '', status: 'in_progress' },
    }
    expect(isResponsesRemoteExecutionFrame(added)).toBe(false)
    expect(assembler.accept(wireEvent(added))).toEqual([
      { type: 'function_call_start', itemId: 'ct-1', callId: 'call-patch-1', name: 'apply_patch' },
    ])
    expect(assembler.accept(wireEvent({
      type: 'response.custom_tool_call_input.delta',
      item_id: 'ct-1',
      output_index: 0,
      delta: '*** Begin Patch\n',
    }))).toEqual([
      { type: 'function_call_arguments_delta', itemId: 'ct-1', callId: 'call-patch-1', name: 'apply_patch', delta: '*** Begin Patch\n' },
    ])
    assembler.accept(wireEvent({
      type: 'response.custom_tool_call_input.delta',
      item_id: 'ct-1',
      output_index: 0,
      delta: '*** Update File: demo.ts\n@@\n-old\n+new\n*** End Patch',
    }))
    assembler.accept(wireEvent({
      type: 'response.custom_tool_call_input.done',
      item_id: 'ct-1',
      output_index: 0,
      input: patch,
    }))
    const doneItem = { type: 'custom_tool_call', id: 'ct-1', call_id: 'call-patch-1', name: 'apply_patch', input: patch, status: 'completed' }
    expect(assembler.accept(wireEvent({
      type: 'response.output_item.done',
      output_index: 0,
      item: doneItem,
    }))).toEqual([
      {
        type: 'function_call_done',
        itemId: 'ct-1',
        callId: 'call-patch-1',
        name: 'apply_patch',
        argumentsJson: JSON.stringify({ patch }),
      },
    ])
    assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({ output: [doneItem] }),
    }))
    const turn = assembler.finalize()
    expect(turn).toMatchObject({
      terminalStatus: 'completed',
      finishReason: 'tool_calls',
      protocolValid: true,
      outputItems: [doneItem],
      toolCalls: [{
        id: 'call-patch-1',
        name: 'apply_patch',
        status: 'ready',
        parsedArguments: { patch },
        argumentsJson: JSON.stringify({ patch }),
      }],
    })
  })

  it('retains streamed custom_tool_call input when legacy codex omits final terminal input', () => {
    const patch = '*** Begin Patch\n*** Delete File: old.ts\n*** End Patch'
    const assembler = new OpenAIResponsesTurnAssembler({ legacyCodexResponse: { exposeReasoning: true } })
    assembler.accept(wireEvent({
      type: 'response.output_item.added',
      output_index: 0,
      item: { type: 'custom_tool_call', id: 'ct-legacy', call_id: 'call-legacy-1', name: 'apply_patch', input: '' },
    }))
    assembler.accept(wireEvent({
      type: 'response.custom_tool_call_input.delta',
      item_id: 'ct-legacy',
      output_index: 0,
      delta: patch,
    }))
    assembler.accept(wireEvent({
      type: 'response.completed',
      response: completedResponse({
        output: [{ type: 'custom_tool_call', id: 'ct-legacy', call_id: 'call-legacy-1', name: 'apply_patch', input: '' }],
      }),
    }))
    const turn = assembler.finalize()
    expect(turn.protocolValid).toBe(true)
    expect(turn.toolCalls).toMatchObject([{ id: 'call-legacy-1', name: 'apply_patch', status: 'ready', parsedArguments: { patch } }])
    expect(turn.outputItems[0]).toMatchObject({ type: 'custom_tool_call', input: patch })
  })

  it('reports early EOF when no terminal Responses event arrived', () => {
    const assembler = new OpenAIResponsesTurnAssembler()
    assembler.accept(wireEvent({
      type: 'response.output_text.delta',
      item_id: 'message-1',
      output_index: 0,
      content_index: 0,
      delta: 'partial',
      logprobs: [],
      sequence_number: 0,
    }))
    expect(assembler.finalize()).toMatchObject({
      content: 'partial',
      finishReason: 'error',
      terminationStatus: 'early_eof',
      terminalStatus: 'early_eof',
      protocolValid: false,
    })
  })
})
