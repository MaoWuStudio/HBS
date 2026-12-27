// SPDX-License-Identifier: MPL-2.0
import { createHarnessCore, HarnessAbortError, type HarnessModelEvent } from '@hongbaoshu/harness-core'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProviderConfig } from '../../ai/types'
import { collectCoreEvents, collectModelEvents, modelRequest, text } from './test-support/anthropic-harness-fixture'
import { AnthropicMessagesProvider } from './anthropic-messages'

const send = vi.hoisted(() => vi.fn<typeof fetch>())
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({ net: { fetch: send } }).electronMock)

const model = 'claude-sonnet-5-6'
const beta = 'resumption-2026-10-08'
type Frame = Record<string, unknown>
const usage = { input_tokens: 10, output_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 1,
  cache_creation: { ephemeral_5m_input_tokens: 1, ephemeral_1h_input_tokens: 0 } }
const paused = (reason: string, token?: string) => ({ stop_reason: reason, stop_details: { type: reason,
  resumption: token ? { type: 'available', token } : { type: 'unavailable' } } })
const tool = { type: 'tool_use', name: 'read', id: 'toolu_read', input: {} }
const base = { id: 'msg', model, type: 'message', role: 'assistant', content: [], usage, stop_reason: 'end_turn' }
const json = (fields: Frame) => Response.json({ ...base, ...fields })

function stream(blocks: Frame[], stop: Frame, closed = true) {
  const frames = [
    { type: 'message_start', message: { ...base, stop_reason: null, usage: { ...usage, output_tokens: 0 } } },
    ...blocks,
    { type: 'message_delta', delta: { stop_sequence: null, ...stop }, usage: { output_tokens: 3 } },
    ...(closed ? [{ type: 'message_stop' }] : []),
  ]
  return new Response(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } })
}
function block(index: number, content_block: Frame, deltas: Frame[], incomplete = false) {
  return [
    { type: 'content_block_start', index, content_block },
    ...deltas.map(({ replayed, ...delta }) => ({ type: 'content_block_delta', index, delta, replayed })),
    { type: 'content_block_stop', index, incomplete },
  ]
}
function provider(config: Partial<ProviderConfig> = {}) {
  return new AnthropicMessagesProvider({ provider: 'anthropic', apiKey: 'test-only', model,
    maxTokens: 4096, anthropicResumptionTokens: 10, ...config })
}
const calls: { headers: Headers; body: Frame }[] = []
function respond(...responses: Response[]) {
  send.mockImplementation(async (url, init) => {
    const req = new Request(url, init)
    calls.push({ headers: req.headers, body: await req.json() as Frame })
    const response = responses.shift()
    if (!response) throw new Error('Unexpected extra request')
    return response
  })
}

async function run(config: Partial<ProviderConfig> = {}) {
  const client = provider(config)
  try {
    return await collectModelEvents(client.harnessModel.stream(modelRequest({ modelId: model })))
  } finally { client.destroy() }
}

describe('Claude native resumption through the SDK and Host', () => {
  beforeEach(() => {
    send.mockReset()
    calls.length = 0
  })

  it('rebuilds incomplete thinking and text across reset SSE indices without repeating output', async () => {
    const thought = { type: 'thinking', thinking: '', signature: '' }
    const thinking = { type: 'thinking_delta', thinking: 'plan' }
    const prefix = { type: 'text_delta', text: 'hel' }
    respond(
      stream(block(0, thought, [thinking], true), paused('max_tokens', 'opaque-first')),
      stream([
        ...block(0, thought, [{ ...thinking, replayed: true }, { type: 'thinking_delta', thinking: 'ning' },
          { type: 'signature_delta', signature: 'keep-this' }]),
        ...block(1, text(''), [prefix], true),
      ], { ...paused('server_timeout', 'opaque-second'), container: { id: 'container-a' } }),
      stream(block(0, text(''), [{ ...prefix, replayed: true }, { type: 'text_delta', text: 'lo' }]), { stop_reason: 'end_turn' }),
    )
    const events = await run()
    expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
    expect(calls.map(c => c.body.resumption)).toEqual([{ type: 'enabled' },
      { type: 'enabled', token: 'opaque-first' }, { type: 'enabled', token: 'opaque-second' }])
    expect(calls.map(c => c.body.max_tokens)).toEqual([4096, 10, 7])
    expect(calls.every(c => c.headers.get('anthropic-beta')?.includes(beta))).toBe(true)
    expect(calls[1].body.messages).toEqual(calls[0].body.messages)
    expect(calls[2].body.container).toBe('container-a')
    expect(calls[2].body.messages).toEqual([...(calls[0].body.messages as Frame[]),
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'planning', signature: 'keep-this' }] }])
    expect(events.filter(e => e.type === 'text_delta').map(e => e.delta).join('')).toBe('hello')
    expect(events.filter(e => e.type === 'reasoning_delta').map(e => e.delta).join('')).toBe('planning')
    expect(events.filter(e => e.type === 'usage')).toMatchObject([{ final: true,
      usage: { inputTokensScope: 'billing', requestInputTokens: 13, inputTokens: 39, outputTokens: 9, totalTokens: 48,
        cachedInputTokens: 6, cacheWriteInputTokens: 3, cacheWriteTokensByTtl: { '5m': 3 } } }])
    expect(JSON.stringify(events)).not.toContain('opaque-')
  })

  it('replays a cut JSON argument only into the SDK and commits all calls once after tool_use', async () => {
    const first = { ...tool, id: 'toolu_first' }
    const prefix = { type: 'input_json_delta', partial_json: '{"path":' }
    respond(
      stream([...block(0, first, []), ...block(1, tool, [prefix], true)], paused('max_tokens', 'continue-tool')),
      stream(block(0, tool, [{ ...prefix, replayed: true }, { type: 'input_json_delta', partial_json: '"a"}' }]),
        paused('pause_turn', 'finish-tool')),
      stream([], { stop_reason: 'tool_use' }),
    )
    const events = await run()
    expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
    const original = calls[0].body.messages as Frame[]
    expect(calls[1].body.messages).toEqual([...original, { role: 'assistant', content: [first] }])
    expect(calls[2].body.messages).toEqual([...original, { role: 'assistant', content: [first, { ...tool, input: { path: 'a' } }] }])
    expect(events.filter(e => e.type === 'tool_call').map(e => e.call)).toMatchObject([
      { id: 'toolu_first', arguments: {} }, { id: 'toolu_read', arguments: { path: 'a' } },
    ])
    expect(JSON.stringify(events)).not.toContain('continue-tool')
  })

  it('uses one Core sampling for a paused tool transaction, then sends its result without a token', async () => {
    respond(
      json({ content: [tool], ...paused('max_tokens', 'first-only') }),
      json({ stop_reason: 'tool_use' }),
      json({ content: [text('done')] }),
    )
    const client = provider({ requestMode: 'non_streaming' })
    const execute = vi.fn(async () => {
      expect(calls).toHaveLength(2)
      return { status: 'completed' as const, content: [text('ok')] }
    })
    try {
      const core = createHarnessCore({ model: client.harnessModel, tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }] })
      const events = await collectCoreEvents(core.runTurn({ sessionId: 'resume', message: [text('Read.')] }))
      expect(events.at(-1)?.type, JSON.stringify(events)).toBe('turn_completed')
      expect(events.filter(e => e.type === 'model_started')).toHaveLength(2)
      expect(execute).toHaveBeenCalledOnce()
      expect(calls[2].body.resumption).toEqual({ type: 'enabled' })
      expect(JSON.stringify(calls[2].body.messages)).toContain('tool_result')
      expect(JSON.stringify(events)).not.toContain('first-only')
    } finally { client.destroy() }
  })

  it.each(['max_tokens', 'pause_turn', 'server_timeout'])('preserves text without running tools or retrying a tokenless %s', async reason => {
    respond(json({ ...paused(reason), content: [tool], incomplete_content: [{ type: 'incomplete_text', text: 'visible' }] }))
    const events = await run({ requestMode: 'non_streaming' })
    expect(events.at(-1)).toMatchObject({ type: 'done', nextAction: 'incomplete', outcome: { reason } })
    expect(events).toContainEqual({ type: 'text_delta', delta: 'visible' })
    expect(events.some(e => e.type === 'tool_call')).toBe(false)
    expect(send).toHaveBeenCalledOnce()
  })

  it('stops on an exhausted output budget and retains an unfinished text block only for display', async () => {
    respond(stream([], paused('max_tokens', 'one')),
      stream(block(0, text(''), [{ type: 'text_delta', text: 'partial' }], true), paused('max_tokens', 'two')))
    const events = await run({ anthropicResumptionTokens: 3 })
    expect(calls.map(c => c.body.max_tokens)).toEqual([4096, 3])
    expect(events.at(-1)).toMatchObject({ type: 'done', nextAction: 'incomplete' })
    expect(events.filter(e => e.type === 'text_delta')).toHaveLength(1)
    expect(events.some(e => e.type === 'provider_continuation')).toBe(false)
  })

  it('rejects a duplicate tool identifier before emitting any calls', async () => {
    respond(json({ ...paused('max_tokens', 'tool-token'), content: [tool] }), json({ stop_reason: 'tool_use', content: [tool] }))
    const events = await run({ requestMode: 'non_streaming' })
    expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false })
    expect(events.some(e => e.type === 'tool_call')).toBe(false)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it.each(['missing stop', 'invalid JSON', 'incomplete terminal'])('never executes an unsafe tool stream with %s', async variant => {
    const frames = block(0, tool, [{ type: 'input_json_delta',
      partial_json: variant === 'invalid JSON' ? '{"path":"a"' : '{"path":"a"}' }], variant === 'incomplete terminal')
    if (variant === 'missing stop') frames.pop()
    respond(stream(frames, { stop_reason: 'tool_use' }))
    const events = await run()
    expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false })
    expect(events.some(e => e.type === 'tool_call' || e.type === 'tool_call_delta')).toBe(false)
    expect(send).toHaveBeenCalledOnce()
  })

  it('does not resume when the stream drops after a token but before message_stop', async () => {
    respond(stream(block(0, text(''), [{ type: 'text_delta', text: 'pending' }], true), paused('max_tokens', 'lost'), false))
    const events = await run()
    expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false })
    expect(send).toHaveBeenCalledOnce()

  })

  it('uses the same signed blocks, headers and tool schema on a hosted pause and counts the search once', async () => {
    const server = { type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: { query: 'test' } }
    const result = { type: 'web_search_tool_result', tool_use_id: 'srv_1', content: [
      { type: 'web_search_result', title: 'test', url: 'https://example.com', encrypted_content: 'exact' },
    ] }
    respond(
      json({ id: 'first', ...paused('pause_turn', 'a'), content: [server], usage: { ...usage, server_tool_use: { web_search_requests: 1 } } }),
      json({ ...paused('max_tokens', 'b'), content: [result] }),
      json({ content: [text('done')] }),
    )
    const client = provider({ requestMode: 'non_streaming' })
    try {
      const events = await collectModelEvents(client.harnessModel.stream(modelRequest({ modelId: model,
        hostedTools: [{ capability: 'web.search', profileId: 'anthropic-messages:web_search_20250305' }] })))
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done', nextAction: 'complete' })
      expect(calls[2].body.messages).toEqual([...(calls[0].body.messages as Frame[]), { role: 'assistant', content: [server, result] }])
      for (const call of calls.slice(1)) {
        expect(JSON.stringify(call.body.tools)).toBe(JSON.stringify(calls[0].body.tools))
        expect(call.headers.get('anthropic-beta')).toBe(calls[0].headers.get('anthropic-beta'))
      }
      expect(events.filter(e => e.type === 'provider_activity').map(e => e.activity.status)).toEqual(['running', 'completed'])
      expect(events.find(e => e.type === 'metadata')?.metadata.providerReportedUsage).toMatchObject({ toolUnits: { web_search: 1 } })
    } finally { client.destroy() }
  })

  it('stops on a repeated token and preserves partial accounting for omitted cache buckets', async () => {
    respond(json({ ...paused('max_tokens', 'repeat'), usage: { input_tokens: 2, output_tokens: 1 } }),
      json({ ...paused('server_timeout', 'repeat'), content: [text('kept')] }))
    const events = await run({ requestMode: 'non_streaming' })
    expect(send).toHaveBeenCalledTimes(2)
    expect(events.at(-1)).toMatchObject({ type: 'done', nextAction: 'incomplete' })
    expect(events.find(e => e.type === 'usage')).toMatchObject({ final: false, usage: { inputTokens: 15, outputTokens: 4 } })
  })

  it('never executes earlier tools or exports a refusal token for another model', async () => {
    respond(json({ ...paused('max_tokens', 'first'), content: [tool] }),
      json({ stop_reason: 'refusal', content: [text('stop')], stop_details: { type: 'refusal', category: null,
        explanation: 'declined', resumption: { type: 'available_on_other_model', token: 'not-for-display' } } }))
    const events = await run({ requestMode: 'non_streaming' })
    expect(events.at(-1)).toMatchObject({ type: 'done', outcome: { reason: 'refusal', message: 'declined' } })
    expect(JSON.stringify(events)).not.toContain('not-for-display')
    expect(events.some(e => e.type === 'tool_call')).toBe(false)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('keeps completed usage on a failed resumption and never retries the initial request', async () => {
    respond(json({ ...paused('server_timeout', 'sensitive-token') }), Response.json({ type: 'error',
      error: { type: 'overloaded_error', message: 'Overloaded for sensitive-token' } }, { status: 529 }))
    const events = await run({ requestMode: 'non_streaming' })
    expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false })
    expect(JSON.stringify(events)).not.toContain('sensitive-token')
    expect(events.filter(e => e.type === 'usage')).toMatchObject([{ final: false, usage: { totalTokens: 16 } }])
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('cancels the live turn before a second request', async () => {
    respond(stream(block(0, text(''), [{ type: 'text_delta', text: 'visible' }], true), paused('max_tokens', 'abort-me')))
    const client = provider()
    const abort = new AbortController()
    const events: HarnessModelEvent[] = []
    try {
      const consume = async () => {
        for await (const event of client.harnessModel.stream(modelRequest({ modelId: model, signal: abort.signal }))) {
          events.push(event)
          if (event.type === 'text_delta') abort.abort()
        }
      }
      await expect(consume()).rejects.toBeInstanceOf(HarnessAbortError)
      expect(events.some(e => e.type === 'tool_call')).toBe(false)
      expect(send).toHaveBeenCalledOnce()
    } finally { client.destroy() }
  })

  it.each([{ anthropicResumptionTokens: undefined }, { baseUrl: 'https://relay.example/v1' },
    { provider: 'moonshotai', model: 'kimi-k3.1-pro', baseUrl: 'https://api.moonshot.cn/anthropic' }])(
    'does not add beta fields on a disabled or ineligible route %#', async overrides => {
      respond(stream(block(0, text(''), [{ type: 'text_delta', text: 'done' }]), { stop_reason: 'end_turn' }))
      const client = provider(overrides)
      try {
        await collectModelEvents(client.harnessModel.stream(modelRequest({ modelId: overrides.model ?? model })))
        expect(calls).toHaveLength(1)
        expect(calls[0].headers.get('anthropic-beta') ?? '').not.toContain(beta)
        expect(calls[0].body).not.toHaveProperty('resumption')
      } finally { client.destroy() }
    })
})
