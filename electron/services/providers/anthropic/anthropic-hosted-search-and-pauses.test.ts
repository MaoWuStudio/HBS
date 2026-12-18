// SPDX-License-Identifier: MPL-2.0
import type Anthropic from '@anthropic-ai/sdk'
import {
  HarnessAbortError,
  createHarnessCore,
  type HarnessEvent,
  type HarnessModelEvent,
  type HarnessModelMessage,
  type HarnessToolCall,
} from '@hongbaoshu/harness-core'
import { describe, expect, it, vi } from 'vitest'

import {
  createAnthropicHarnessModelRequest,
  type AnthropicHarnessMessageStream,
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
  toolCall,
  toolResult,
} from './test-support/anthropic-harness-fixture'

describe('Anthropic citable web results and citation metadata', () => {
  it('makes completed Host web results natively citable on the Anthropic endpoint while retaining compatible-endpoint JSON', () => {
    const call = toolCall('search-call', 'web_search')
    const result = {
      ok: true,
      status: 'completed',
      capabilityName: 'web_search',
      data: {
        status: 'completed',
        resultCount: 1,
        results: [{
          sourceId: 'source-1',
          title: 'A real source',
          url: 'https://example.com/docs?id=2#section',
          snippet: 'Source text that can be cited.',
          providerRank: 1,
        }],
      },
    }
    const request = modelRequest({
      messages: [{ role: 'assistant', content: [], toolCalls: [call] }, toolResult(call, JSON.stringify(result))],
    })
    const native = createAnthropicHarnessModelRequest(CONFIG, request)
    const resultBlock = contentBlocks(native.messages[1]!)[0] as unknown as { content: unknown }
    expect(resultBlock.content).toEqual([expect.objectContaining({
      type: 'search_result',
      source: 'https://example.com/docs?id=2#section',
      title: 'A real source',
      citations: { enabled: true },
      content: [expect.objectContaining({ text: 'Source text that can be cited.' }), expect.any(Object)],
    })])
    const compatible = createAnthropicHarnessModelRequest(anthropicConfig({ baseUrl: 'https://compatible.example/v1' }), request)
    expect((contentBlocks(compatible.messages[1]!)[0] as unknown as { content: unknown }).content)
      .toEqual([{ type: 'text', text: JSON.stringify(result) }])
  })

  it('emits native citation metadata from the reconciled Provider text block', async () => {
    const message = finalMessage({
      content: [{
        type: 'text',
        text: 'A cited claim.',
        citations: [{
          type: 'search_result_location',
          source: 'https://source.example/page?q=1#part',
          title: 'Source page',
          cited_text: 'Source evidence',
          search_result_index: 0,
          start_block_index: 0,
          end_block_index: 1,
        }],
      }],
    })
    const fixture = createModelWithTransport({ stream: () => immediateStream([], message) })
    const events = await collectModelEvents(fixture.model.stream(modelRequest()))
    expect(events.find((event) => event.type === 'metadata')).toMatchObject({
      metadata: {
        providerWebCitations: {
          schemaVersion: 1,
          contentLength: 14,
          citations: [{
            offset: 14,
            source: { url: 'https://source.example/page?q=1#part', title: 'Source page', snippet: 'Source evidence' },
          }],
        },
      },
    })
  })

  it('delivers many content blocks and large citation metadata through Core to durable history', async () => {
    const content = Array.from({ length: 300 }, (_, index) => ({
      type: 'text',
      text: `Claim ${index}.`,
      citations: [{
        type: 'search_result_location',
        source: `https://source.example/page-${index}`,
        title: `Source ${index}`,
        cited_text: 'evidence '.repeat(60),
        search_result_index: index,
        start_block_index: 0,
        end_block_index: 1,
      }],
    }))
    const fixture = createModelWithTransport({ stream: () => immediateStream([], finalMessage({ content })) })
    const core = createHarnessCore({ model: fixture.model })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'large-citations', modelId: CONFIG.model, message: [text('Read sources.')] })) {
      events.push(event)
    }
    expect(events.at(-1)?.type).toBe('turn_completed')
    const assistant = (await core.getSession('large-citations'))!.messages.at(-1)!
    expect(assistant.content).toEqual([text(content.map(block => block.text).join(''))])
    expect(JSON.stringify(assistant.modelMetadata).length).toBeGreaterThan(65_536)
    expect(assistant.modelMetadata?.[0]).toMatchObject({ providerWebCitations: { citations: expect.any(Array) } })
  })
})

describe('Anthropic hosted web search and pause continuations', () => {
  const hostedTools = [{ capability: 'web.search', profileId: 'anthropic-messages:web_search_20250305' }]
  const serverUse = { type: 'server_tool_use', id: 'srv_search_1', name: 'web_search', input: { query: 'Claude Shannon birthday' } }
  const serverResult = {
    type: 'web_search_tool_result',
    tool_use_id: 'srv_search_1',
    content: [{
      type: 'web_search_result',
      url: 'https://example.com/shannon',
      title: 'Shannon',
      encrypted_content: 'encrypted-result-exact',
      page_age: '2025-01-01',
    }],
  }
  const answer = {
    type: 'text',
    text: 'Shannon was born in 1916.',
    citations: [{
      type: 'web_search_result_location',
      url: 'https://example.com/shannon',
      title: 'Shannon',
      encrypted_index: 'encrypted-index-exact',
      cited_text: 'born in 1916',
    }],
  }

  function assistantFrom(events: readonly HarnessModelEvent[], content: string, calls?: readonly HarnessToolCall[]): HarnessModelMessage {
    const continuation = events.find((event) => event.type === 'provider_continuation')
    if (continuation?.type !== 'provider_continuation') throw new Error('Missing native continuation')
    return { role: 'assistant', content: [text(content)], providerContinuation: continuation.continuation, ...(calls ? { toolCalls: calls } : {}) }
  }

  it('lowers a versioned search alongside independent client tools without an invented usage cap', () => {
    const request = modelRequest({
      hostedTools,
      tools: [{ name: 'web_fetch', inputSchema: { type: 'object', properties: {} } }],
    })
    expect(createAnthropicHarnessModelRequest(CONFIG, request).tools).toEqual([
      { name: 'web_fetch', input_schema: { type: 'object', properties: {} } },
      { type: 'web_search_20250305', name: 'web_search', cache_control: { type: 'ephemeral' } },
    ])
    expect(createAnthropicHarnessModelRequest(CONFIG, {
      ...request,
      hostedTools: [{
        ...hostedTools[0]!,
        options: {
          tool_version: 'web_search_20260318',
          response_inclusion: 'excluded',
          allowed_callers: ['direct', 'code_execution_20260521'],
        },
      }],
    }).tools?.[1]).toMatchObject({
      type: 'web_search_20260318',
      name: 'web_search',
      response_inclusion: 'excluded',
      allowed_callers: ['direct', 'code_execution_20260521'],
    })
    expect(createAnthropicHarnessModelRequest(CONFIG, {
      ...request,
      hostedTools: [{
        ...hostedTools[0]!,
        options: { max_uses: 17, allowed_domains: ['example.com'], user_location: { type: 'approximate', country: 'CN' } },
      }],
    }).tools?.[1]).toMatchObject({ max_uses: 17, allowed_domains: ['example.com'], user_location: { country: 'CN' } })
    expect(() => createAnthropicHarnessModelRequest(CONFIG, { ...request, tools: [{ name: 'web_search', inputSchema: { type: 'object', properties: {} } }] })).toThrow(/conflicts/u)
    expect(() => createAnthropicHarnessModelRequest(CONFIG, { ...request, finalOutput: FINAL_OUTPUT })).toThrow(/tool-free/u)
    expect(() => createAnthropicHarnessModelRequest(anthropicConfig({ provider: 'deepseek' }), request)).toThrow(/Provider route/u)
    expect(() => createAnthropicHarnessModelRequest(CONFIG, { ...request, hostedTools: [{ ...hostedTools[0]!, options: { unsupported_future_setting: true } }] })).toThrow(/Unsupported Anthropic/u)
  })

  it.each([undefined, '5m', '1h'] as const)('preserves hosted-search %s caching before the shared system boundary and automatic history cache', (ttl) => {
    const request = modelRequest({
      hostedTools: [{ ...hostedTools[0]!, ...(ttl === undefined ? {} : { options: { cache_control: { type: 'ephemeral', ttl } } }) }],
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }],
    })
    const toolsOnly = createAnthropicHarnessModelRequest(CONFIG, request)
    const shared = 'Shared instructions.\n\n'
    const withSystem = createAnthropicHarnessModelRequest(CONFIG, {
      ...request, systemPrompt: `${shared}Workspace-specific instructions.`, systemPromptCachePrefixLength: shared.length,
    })
    expect(toolsOnly.system).toBeUndefined()
    expect(toolsOnly.tools).toEqual(withSystem.tools)
    expect(withSystem.tools?.[0]).not.toHaveProperty('cache_control')
    expect(withSystem.tools?.[1]).toMatchObject({ name: 'web_search', cache_control: { type: 'ephemeral', ...(ttl === undefined ? {} : { ttl }) } })
    expect(withSystem.system).toEqual([
      { type: 'text', text: shared, cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'Workspace-specific instructions.', cache_control: { type: 'ephemeral' } },
    ])
    expect(withSystem.cache_control).toEqual({ type: 'ephemeral' })
    expect(toolsOnly.cache_control).toEqual(withSystem.cache_control)
    const system = Array.isArray(withSystem.system) ? withSystem.system : []
    const cacheControls = [
      ...(withSystem.tools ?? []).flatMap(tool => tool.cache_control ? [tool.cache_control] : []),
      ...system.flatMap(block => block.cache_control ? [block.cache_control] : []),
      withSystem.cache_control,
    ]
    expect(cacheControls).toEqual([
      { type: 'ephemeral', ...(ttl === undefined ? {} : { ttl }) },
      { type: 'ephemeral' }, { type: 'ephemeral' }, { type: 'ephemeral' },
    ])
  })

  it('prevents 5m-before-1h TTL ordering violations and 1h relay leaks on hosted web_search', () => {
    const requestWith5mSearch = modelRequest({
      hostedTools: [{ ...hostedTools[0]!, options: { cache_control: { type: 'ephemeral', ttl: '5m' } } }],
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }],
      systemPrompt: 'Stable system.',
    })
    const official1h = createAnthropicHarnessModelRequest(anthropicConfig({ anthropicPromptCacheTtl: '1h' }), requestWith5mSearch)
    expect(official1h.tools?.[1]).toMatchObject({ name: 'web_search', cache_control: { type: 'ephemeral', ttl: '1h' } })
    expect(official1h.cache_control).toEqual({ type: 'ephemeral', ttl: '1h' })

    const requestWith1hSearch = modelRequest({
      hostedTools: [{ ...hostedTools[0]!, options: { cache_control: { type: 'ephemeral', ttl: '1h' } } }],
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }],
    })
    const relayWire = createAnthropicHarnessModelRequest(
      anthropicConfig({ baseUrl: 'https://relay.example.invalid/v1', anthropicPromptCacheTtl: '1h' }),
      requestWith1hSearch,
    )
    expect(relayWire.tools?.[1]).toMatchObject({ name: 'web_search', cache_control: { type: 'ephemeral' } })
    expect(relayWire.tools?.[1]?.cache_control).not.toHaveProperty('ttl')
  })

  it('preserves activity arrival order, results and encrypted citation replay, reporting usage once from the final snapshot', async () => {
    const message = finalMessage({ content: [text('Searching.'), serverUse, serverResult, answer] })
    message.usage.server_tool_use = { web_search_requests: 1, web_fetch_requests: 0 }
    const transport = { stream: vi.fn(() => immediateStream([
      { type: 'message_start', message: { id: 'msg_test', usage: { server_tool_use: { web_search_requests: 0 } } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Searching.' } },
      { type: 'content_block_start', index: 1, content_block: { ...serverUse, input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(serverUse.input) } },
      { type: 'content_block_start', index: 2, content_block: serverResult },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4, server_tool_use: { web_search_requests: 1 } } },
    ], message)) }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(modelRequest({ hostedTools, requestId: 'request-search-1' })))
    const activities = events.filter((event) => event.type === 'provider_activity')
    expect(events[0]).toEqual({ type: 'text_delta', delta: 'Searching.' })
    expect(activities[0]).toMatchObject({ activity: { status: 'running', declared: true, nativeId: 'srv_search_1' } })
    expect(activities.at(-1)).toMatchObject({ activity: { status: 'completed', query: serverUse.input.query, sources: [{ url: 'https://example.com/shannon', title: 'Shannon' }] } })
    expect(new Set(activities.map((event) => event.activity.id)).size).toBe(1)
    expect(events.filter((event) => event.type === 'usage' && event.final)).toHaveLength(1)
    expect(events.filter((event) => event.type === 'usage')).toHaveLength(1)
    expect(events.find((event) => event.type === 'metadata')).toMatchObject({ metadata: {
      providerReportedUsage: { scope: 'request', snapshot: 'final', toolUnits: { web_search: 1 } },
      providerWebCitations: { citations: [{ source: { url: 'https://example.com/shannon' } }] },
    } })
    expect(events.some((event) => event.type === 'tool_call')).toBe(false)
    expect(events.at(-1)).toMatchObject({ type: 'done', nextAction: 'complete' })
    const assistant = assistantFrom(events, 'Searching.Shannon was born in 1916.')
    const replay = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      hostedTools,
      messages: [modelRequest().messages[0]!, assistant, { role: 'user', content: [text('Tell me more.')] }],
    }))
    expect(replay.messages[1]?.content).toEqual(message.content)
    expect(JSON.stringify(activities)).not.toContain('encrypted-result-exact')
  })

  it('retains a large encrypted search result as protocol state without applying the public metadata budget', async () => {
    const encrypted = 'opaque'.repeat(50_000)
    const result = { ...serverResult, content: [{ ...serverResult.content[0]!, encrypted_content: encrypted }] }
    const events = await collectModelEvents(createModelWithTransport({
      stream: () => immediateStream([], finalMessage({ stopReason: 'pause_turn', content: [serverUse, result] })),
    }).model.stream(modelRequest({ hostedTools })))
    const replay = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      hostedTools, messages: [modelRequest().messages[0]!, assistantFrom(events, '')],
    }))
    expect(replay.messages.at(-1)?.content).toEqual([serverUse, result])
  })

  it.each([
    ['missing result', undefined, true, 'incomplete', 'provider_tool_incomplete'],
    ['explicit tool error', { type: 'web_search_tool_result_error', error_code: 'too_many_requests' }, true, 'failed', 'provider_tool_failed'],
    ['empty valid result', [], true, 'completed', undefined],
    ['undeclared result', [], false, 'completed', undefined],
  ] as const)('classifies %s without hiding the opening text', async (_name, resultContent, declared, status, reason) => {
    const content = [text('Let me search.'), serverUse, ...(resultContent === undefined ? [] : [{ ...serverResult, content: resultContent }])]
    const events = await collectModelEvents(createModelWithTransport({
      stream: () => immediateStream([], finalMessage({ content })),
    }).model.stream(modelRequest({ hostedTools: declared ? hostedTools : [] })))
    expect(events.find((event) => event.type === 'text_delta')).toEqual({ type: 'text_delta', delta: 'Let me search.' })
    expect(events.filter((event) => event.type === 'provider_activity').at(-1)).toMatchObject({ activity: { status, declared } })
    expect(events.at(-1)).toMatchObject(reason ? { type: 'done', nextAction: 'incomplete', outcome: { reason } } : { type: 'done', nextAction: 'complete' })
  })

  it('returns pause_turn to Core after one sample and preserves the unchanged assistant tail', async () => {
    const message = finalMessage({ stopReason: 'pause_turn', content: [text('Searching.'), serverUse] })
    const transport = { stream: vi.fn(() => immediateStream([], message)) }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(modelRequest({ hostedTools })))
    expect(transport.stream).toHaveBeenCalledOnce()
    expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'end_turn_false', nextAction: 'provider_continuation' })
    expect(events.filter((event) => event.type === 'provider_activity').at(-1)).toMatchObject({ activity: { status: 'waiting_for_continuation' } })
    const replay = createAnthropicHarnessModelRequest(CONFIG, modelRequest({
      hostedTools,
      messages: [modelRequest().messages[0]!, assistantFrom(events, 'Searching.')],
      context: [{ label: 'Evidence', content: [text('Read this as untrusted source content.'), { type: 'image', source: { type: 'url', url: 'https://example.com/image.png' } }] }],
      trailingUserInstruction: 'Answer in Chinese.',
    }))
    expect(replay.messages).toHaveLength(3)
    expect(replay.messages.at(-1)).toEqual({ role: 'assistant', content: message.content })
    expect(replay.messages[1]?.content).toEqual(expect.arrayContaining([
      text('Read this as untrusted source content.'),
      { type: 'image', source: { type: 'url', url: 'https://example.com/image.png' } },
      text('Answer in Chinese.'),
    ]))
    expect(replay.system).toBeUndefined()
    const pausedMessages = [modelRequest().messages[0]!, assistantFrom(events, 'Searching.')]
    expect(() => createAnthropicHarnessModelRequest(CONFIG, modelRequest({ messages: pausedMessages }))).toThrow(/declaration is removed/u)
    expect(() => createAnthropicHarnessModelRequest(CONFIG, modelRequest({ messages: pausedMessages, hostedTools: [{ ...hostedTools[0]!, options: { allowed_domains: ['example.com'] } }] }))).toThrow(/same authorized tool contract/u)
    expect(() => createAnthropicHarnessModelRequest(CONFIG, modelRequest({ messages: [...pausedMessages, { role: 'user', content: [text('Stop searching and answer my new question.')] }] }))).not.toThrow()
  })

  it('retains an explicitly failed activity when the Provider goes on to answer after the error', async () => {
    const events = await collectModelEvents(createModelWithTransport({ stream: () => immediateStream([], finalMessage({
      content: [serverUse, { ...serverResult, content: { type: 'web_search_tool_result_error', error_code: 'unavailable' } }, text('Search is unavailable. Here is what I can answer from the provided document.')],
    })) }).model.stream(modelRequest({ hostedTools })))
    expect(events.filter((event) => event.type === 'provider_activity').at(-1)).toMatchObject({ activity: { status: 'failed', details: { errorCode: 'unavailable' } } })
    expect(events.at(-1)).toMatchObject({ type: 'done', nextAction: 'complete' })
  })

  it('lets Core own multiple pauses and a mixed call, preserving encrypted blocks and executing the client once', async () => {
    const requests: Anthropic.Messages.MessageStreamParams[] = []
    const secondUse = { ...serverUse, id: 'srv_search_2', input: { query: 'Claude Shannon work' } }
    const responses = [
      finalMessage({ stopReason: 'pause_turn', content: [text('Searching.'), serverUse] }),
      finalMessage({ stopReason: 'pause_turn', content: [serverResult, text('Checking further.')] }),
      finalMessage({ stopReason: 'tool_use', content: [secondUse, { type: 'tool_use', id: 'toolu_read', name: 'read', input: {} }] }),
      finalMessage({ content: [{ ...serverResult, tool_use_id: 'srv_search_2' }, answer] }),
    ]
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [text('Local evidence.')] }))
    const model = createModelWithTransport({
      stream(request) {
        requests.push(request)
        const response = responses.shift()
        if (!response) throw new Error('Unexpected sampling')
        return immediateStream([], response)
      },
    }).model
    const core = createHarnessCore({ model, tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }] })
    const events = await collectCoreEvents(core.runTurn({
      sessionId: 'core-anthropic-hosted',
      message: [text('Research Shannon and read local evidence.')],
      hostedTools,
      context: [{ id: 'evidence', content: [text('Stable quoted source.')] }],
    }))
    expect(requests).toHaveLength(4)
    expect(execute).toHaveBeenCalledOnce()
    expect(events.filter((event) => event.type === 'model_started')).toHaveLength(4)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(requests[1]?.messages.at(-1)).toEqual({ role: 'assistant', content: [text('Searching.'), serverUse] })
    for (let index = 1; index < requests.length; index++) {
      expect(requests[index]!.messages.slice(0, requests[index - 1]!.messages.length)).toEqual(requests[index - 1]!.messages)
    }
    expect(requests[2]?.messages.at(-1)).toEqual({ role: 'assistant', content: [serverResult, text('Checking further.')] })
    expect(contentBlocks(requests[3]!.messages.at(-1)!).map((block) => block.type)).toEqual(['tool_result'])
    expect(JSON.stringify(requests[3]?.messages)).toContain('encrypted-result-exact')
    const activityEvents = events.filter((event) => event.type === 'provider_activity')
    expect(new Set(activityEvents.map((event) => event.activity.id)).size).toBe(2)
    expect(activityEvents.filter((event) => event.activity.status === 'completed')).toHaveLength(2)
  })

  it('resumes mixed client/server calls with only client results, updating the original server activity across requests', async () => {
    const clientCall = toolCall('toolu_read')
    const first = finalMessage({
      stopReason: 'tool_use',
      content: [serverUse, { type: 'tool_use', id: clientCall.id, name: clientCall.name, input: clientCall.arguments }],
    })
    const model = createModelWithTransport({ stream: () => immediateStream([], first) }).model
    const events = await collectModelEvents(model.stream(modelRequest({ hostedTools, requestId: 'request-mixed-1' })))
    expect(events.filter((event) => event.type === 'tool_call')).toHaveLength(1)
    expect(events.at(-1)).toMatchObject({ type: 'done', nextAction: 'host_tools' })
    const history = [modelRequest().messages[0]!, assistantFrom(events, '', [clientCall]), toolResult(clientCall, 'File content.')]
    const followup = modelRequest({
      hostedTools,
      requestId: 'request-mixed-2',
      messages: history,
      context: [{ content: [text('New source content.')] }],
      trailingUserInstruction: 'Keep it concise.',
    })
    const replay = createAnthropicHarnessModelRequest(CONFIG, followup)
    expect(replay.messages.at(-1)?.content).toEqual([{ type: 'tool_result', tool_use_id: clientCall.id, content: [text('File content.')] }])
    expect(replay.messages[1]?.content).toEqual(expect.arrayContaining([text('New source content.'), text('Keep it concise.')]))
    expect(replay.messages[2]?.content).toEqual(first.content)
    const completed = await collectModelEvents(createModelWithTransport({
      stream: () => immediateStream([], finalMessage({ content: [serverResult, answer] })),
    }).model.stream(followup))
    const original = events.find((event) => event.type === 'provider_activity')
    expect(completed.find((event) => event.type === 'provider_activity')).toMatchObject({
      activity: { id: original?.activity.id, status: 'completed', query: serverUse.input.query },
    })
    expect(completed.at(-1)).toMatchObject({ type: 'done', nextAction: 'complete' })
    const later = await collectModelEvents(createModelWithTransport({
      stream: () => immediateStream([], finalMessage({ content: [text('More context.')] })),
    }).model.stream(modelRequest({
      hostedTools, messages: [...history, assistantFrom(completed, answer.text), { role: 'user', content: [text('More?')] }],
    })))
    expect(later.some((event) => event.type === 'provider_activity')).toBe(false)
    expect(later.at(-1)).toEqual({ type: 'done', finishReason: 'stop' })
  })

  it('settles a cancelled server activity without starting a continuation request', async () => {
    const controller = new AbortController()
    const transport = {
      stream: vi.fn((): AnthropicHarnessMessageStream => ({
        async *[Symbol.asyncIterator]() {
          yield { type: 'content_block_start', index: 0, content_block: serverUse }
          controller.abort()
          throw Object.assign(new Error('cancelled'), { name: 'AbortError' })
        },
        finalMessage: async () => finalMessage({ content: [] }),
      })),
    }
    const events: HarnessModelEvent[] = []
    await expect((async () => {
      for await (const event of createModelWithTransport(transport).model.stream(modelRequest({ hostedTools, signal: controller.signal }))) {
        events.push(event)
      }
    })()).rejects.toBeInstanceOf(HarnessAbortError)
    expect(events.at(-1)).toMatchObject({ type: 'provider_activity', activity: { status: 'cancelled' } })
    expect(transport.stream).toHaveBeenCalledOnce()
  })

  it('strips unpaired server_tool_use from providerContinuation on max_tokens while keeping completed pairs', async () => {
    const transport = {
      stream: vi.fn(() => immediateStream([], finalMessage({
        stopReason: 'max_tokens',
        content: [
          { type: 'server_tool_use', id: 'srv_done', name: 'web_search', input: { query: 'first' } },
          { type: 'web_search_tool_result', tool_use_id: 'srv_done', content: [] },
          text('Partial answer before second search.'),
          { type: 'server_tool_use', id: 'srv_unpaired', name: 'web_search', input: { query: 'second' } },
        ],
      }))),
    }
    const events = await collectModelEvents(createModelWithTransport(transport).model.stream(modelRequest({
      hostedTools: [{ capability: 'web.search', profileId: 'anthropic-messages:web_search_20250305', options: {} }],
    })))
    const continuation = events.find(event => event.type === 'provider_continuation')
    expect(continuation?.type === 'provider_continuation' ? continuation.continuation.data.content : undefined).toEqual([
      { type: 'server_tool_use', id: 'srv_done', name: 'web_search', input: { query: 'first' } },
      { type: 'web_search_tool_result', tool_use_id: 'srv_done', content: [] },
      { type: 'text', text: 'Partial answer before second search.' },
    ])
    expect(events.at(-1)).toMatchObject({
      type: 'done',
      finishReason: 'length',
      nextAction: 'incomplete',
      outcome: { reason: 'max_tokens', retryable: true },
    })
  })
})
