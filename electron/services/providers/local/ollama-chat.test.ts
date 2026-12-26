// SPDX-License-Identifier: MPL-2.0
import { createHarnessCore, type HarnessEvent } from '@hongbaoshu/harness-core'
import type { LocalModelOptions } from '@shared/contracts/localRuntime'
import { describe, expect, it, vi } from 'vitest'
import { OpenAICompatibleProvider } from '../openai-compatible/openai-compatible-core'
import { openAICompatibleClientAuth } from '../openai-compatible/openai-compatible-client-auth'
import { createOpenAICompatibleHarnessModel } from '../openai-compatible/openai-compatible-harness-model'
import { OpenAIInferenceClient } from '../protocol/openai-inference-client'
import {
  base64ImagePart, collectModelEvents, createTestHarnessModelRequest, createTestProviderConfig, ONE_PIXEL_PNG_BASE64, textPart,
} from '../test-support'
import { ollamaChatFetch } from './ollama-chat'
import { desktopOllama } from './desktop-ollama'
import { verifyLocalModel } from './ollama-management'

const hostFetch = vi.hoisted(() => vi.fn<typeof fetch>())
vi.mock('electron', async () => (await import('../../../test-support/electron-mock')).createElectronMock({ net: { fetch: hostFetch } }).electronMock)

const root = 'http://127.0.0.1:11434', url = root + '/v1/chat/completions', model = 'qwen3:8b'
const body = { model, messages: [{ role: 'user', content: '测试' }] }
const usage = { prompt_eval_count: 102, eval_count: 14, prompt_eval_cached_count: 66 }
const result = { model, message: { role: 'assistant', content: '结果' }, done: true, done_reason: 'stop', ...usage }

function ndjson(...rows: unknown[]) {
  const bytes = new TextEncoder().encode(rows.map(row => JSON.stringify(row)).join('\r\n'))
  return new Response(new ReadableStream({
    start(output) {
      // Deliberately split the first multibyte character, with no final newline.
      const i = bytes.findIndex(value => value >= 128) + 1
      output.enqueue(bytes.slice(0, i))
      output.enqueue(bytes.slice(i))
      output.close()
    },
  }), { headers: { 'content-type': 'application/x-ndjson' } })
}

function fixture(options: LocalModelOptions = {}, stream = true) {
  const send = vi.fn<typeof fetch>()
  const config = createTestProviderConfig({
    provider: 'local-11434', model, baseUrl: root + '/v1', keyless: true, apiKey: '', temperature: 0.75,
    topP: 0.85, maxTokens: 2048, requestMode: stream ? 'streaming' : 'non_streaming',
  })
  const harness = createOpenAICompatibleHarnessModel({
    getConfig: () => config,
    getClient: request => new OpenAIInferenceClient({
      ...openAICompatibleClientAuth(undefined), baseURL: config.baseUrl,
      fetch: ollamaChatFetch(send, root, options, request.reasoning),
    }),
    registerAbortController: () => () => {},
  })
  const request = (n = 0) => JSON.parse(String(send.mock.calls[n]![1]!.body))
  return { send, request, harness }
}

describe('Ollama native chat through the Harness and OpenAI inference client', () => {
  it('does not convert a context window into a generated token limit', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json(result))
    await ollamaChatFetch(send, root, { numCtx: 32768 })(url, { method: 'POST', body: JSON.stringify(body) })
    const wire = JSON.parse(String(send.mock.calls[0]![1]!.body))
    expect(wire.options).toMatchObject({ num_ctx: 32768 })
    expect(wire.options).not.toHaveProperty('num_predict')
  })

  it.each([
    ['qwen4', 'xhigh', 'xhigh'],
    ['qwen4:35b-a3b', 'max', 'xhigh'],
    ['library/qwen4:latest', 'medium', 'high'],
    ['qwen3.8:27b', 'high', 'xhigh'],
    ['qwen3.8', 'max', 'xhigh'],
    ['gpt-oss:20b', 'xhigh', 'high'],
    ['registry.ollama.ai/library/gpt-oss:120b', 'max', 'high'],
    ['gpt-oss:20b', 'medium', 'medium'],
    ['custom/gpt-oss:20b', 'max', 'max'],
    ['custom-qwen4', 'xhigh', 'xhigh'],
    ['qwen4', 'none', false],
  ] as const)('projects %s effort %s to native think=%s', async (modelId, effort, think) => {
    const { send, harness, request } = fixture({}, false)
    send.mockResolvedValueOnce(Response.json({ ...result, model: modelId }))
    const events = await collectModelEvents(harness.stream(createTestHarnessModelRequest({
      modelId, reasoning: { enabled: effort !== 'none', effort },
    })))
    expect(events.at(-1)).toMatchObject({ type: 'done' })
    expect(request()).toMatchObject({ model: modelId, think })
  })

  it('uses saved local options and requires a real tool result echo in the desktop verification path', async () => {
    hostFetch.mockImplementation(async (target, init) => {
      if (target === root + '/api/tags') return Response.json({ models: [{ name: model }] })
      if (target !== root + '/api/chat') throw new Error('unexpected destination')
      const { messages } = JSON.parse(String(init?.body))
      const last = messages.at(-1)
      if (last.role === 'user') {
        const call = { function: { name: 'hbs_probe', arguments: {} } }
        return ndjson({ ...result, message: { role: 'assistant', content: '', tool_calls: [call] } })
      }
      return ndjson({ ...result, message: { role: 'assistant', content: last.content } })
    })
    try {
      const verified = await verifyLocalModel(root, model, undefined, {
        engine: 'ollama', startup: 'connect', models: { [model]: { numCtx: 8192, keepAlive: 0 } },
      })
      expect(verified.verification).toMatchObject({ harnessCompleted: true, toolCalled: true, toolResultConsumed: true, ok: true })
      const sent = hostFetch.mock.calls.filter(([target]) => target === root + '/api/chat').map(([, init]) => JSON.parse(String(init?.body)))
      expect(sent).toHaveLength(2)
      for (const request of sent) expect(request).toMatchObject({ model, keep_alive: 0, options: { num_ctx: 8192, num_predict: 1024 } })
      expect(sent[1].messages.at(-1)).toMatchObject({ role: 'tool', tool_name: 'hbs_probe', tool_call_id: expect.stringMatching(/^call_/) })
    } finally {
      desktopOllama.dispose()
      hostFetch.mockReset()
    }
  })

  it('connects the desktop provider, applies the correct model overrides and prevents cloud execution on a local-only route', async () => {
    const provider = new OpenAICompatibleProvider({
      provider: 'local-11434', baseUrl: root + '/v1', model, keyless: true, localOnly: true,
      localRuntime: {
        engine: 'ollama', startup: 'connect',
        models: { [model]: { temperature: 0, keepAlive: 600 }, other: { temperature: 1, numCtx: 4096 } },
      },
      topK: 20, temperature: 0.5,
    })
    try {
      const request = createTestHarnessModelRequest({ modelId: model })
      expect(hostFetch).not.toHaveBeenCalled()
      hostFetch.mockResolvedValueOnce(Response.json({ models: [{ name: model }] })).mockResolvedValueOnce(ndjson(result))
      const events = await collectModelEvents(provider.harnessModel.stream(request))
      expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done' })
      expect(hostFetch.mock.calls.map(([target]) => target)).toEqual([root + '/api/tags', root + '/api/chat'])
      const sent = JSON.parse(String(hostFetch.mock.calls[1]![1]?.body))
      expect(sent).toMatchObject({ model, options: { top_k: 20, temperature: 0 }, keep_alive: 600 })
      expect(sent.options).not.toHaveProperty('num_ctx')
      hostFetch.mockResolvedValueOnce(Response.json({ models: [{ name: model, remote_model: 'other' }] }))
      const blocked = await collectModelEvents(provider.harnessModel.stream(request))
      expect(blocked.at(-1)).toMatchObject({ type: 'error' })
      expect(hostFetch.mock.calls.map(([target]) => target)).toEqual([root + '/api/tags', root + '/api/chat', root + '/api/tags'])
    } finally {
      provider.destroy()
      desktopOllama.dispose()
      hostFetch.mockReset()
    }
  })

  it('projects images, tool definitions, settings and native reasoning with split NDJSON and measured usage', async () => {
    const { send, request, harness } = fixture({
      preload: true, keepAlive: 0, numCtx: 16384, temperature: 0, topK: 24, seed: 0, frequencyPenalty: 0.5, presencePenalty: -0.5, repeatPenalty: 1.2,
    })
    send.mockResolvedValueOnce(ndjson({ message: { thinking: '观察', content: '' }, done: false }, result))
    const events = await collectModelEvents(harness.stream(createTestHarnessModelRequest({
      modelId: model, reasoning: { enabled: true, effort: 'high' },
      messages: [{ role: 'user', content: [textPart('测试'), base64ImagePart()] }],
      tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }],
    })))
    expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'done', finishReason: 'stop' })
    expect(events).toContainEqual({ type: 'reasoning_delta', delta: '观察' })
    expect(events).toContainEqual({ type: 'text_delta', delta: '结果' })
    expect(events).toContainEqual({
      type: 'usage', final: true, usage: { inputTokens: 102, outputTokens: 14, totalTokens: 116, cachedInputTokens: 66 },
    })
    expect(send).toHaveBeenCalledExactlyOnceWith(root + '/api/chat', expect.objectContaining({
      method: 'POST', redirect: 'error', credentials: 'omit',
    }))
    expect(new Headers(send.mock.calls[0]![1]?.headers).has('authorization')).toBe(false)
    expect(request()).toMatchObject({
      model, keep_alive: 0, stream: true, truncate: false, shift: false, think: 'high',
      options: {
        num_ctx: 16384, temperature: 0, top_p: 0.85, top_k: 24, num_predict: 2048, seed: 0,
        frequency_penalty: 0.5, presence_penalty: -0.5, repeat_penalty: 1.2,
      },
      messages: [{ role: 'user', content: '测试', images: [ONE_PIXEL_PNG_BASE64] }],
      tools: [{ type: 'function', function: { name: 'read' } }],
    })
    expect(request()).not.toHaveProperty('preload')
    expect(request()).not.toHaveProperty('stream_options')
  })

  it.each([true, false])('runs an end-to-end tool loop and returns native tool names and IDs (stream=%s)', async stream => {
    const { send, harness, request } = fixture({ keepAlive: -1 }, stream)
    const tool = { id: 'native_call', function: { index: 0, name: 'lookup', arguments: { item: '杯子' } } }
    const first = { ...result, message: { role: 'assistant', content: '', tool_calls: [tool] } }
    const done = { done: true, done_reason: 'stop', ...usage }
    send.mockResolvedValueOnce(stream ? ndjson({ message: first.message, done: false }, done) : Response.json(first))
      .mockResolvedValueOnce(stream ? ndjson(result) : Response.json(result))
    const execute = vi.fn(async () => ({ status: 'completed' as const, content: [textPart('陶瓷')] }))
    const core = createHarnessCore({
      model: harness, compactor: null,
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: { item: { type: 'string' } } }, execute }],
    })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'ollama-chat', modelId: model, message: [textPart('查一下材质')] })) events.push(event)
    expect(events.at(-1), JSON.stringify(events)).toMatchObject({ type: 'turn_completed' })
    expect(execute).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledTimes(2)
    expect(request(1)).toMatchObject({
      model, stream, keep_alive: -1, options: { temperature: 0.75, top_p: 0.85 },
      messages: [
        { role: 'user', content: '查一下材质' }, { role: 'assistant', tool_calls: [tool] },
        { role: 'tool', tool_call_id: 'native_call', tool_name: 'lookup', content: '陶瓷' },
      ],
    })
  })

  it('keeps distinct IDs for parallel native calls without an ID and does not turn length termination into executable tools', async () => {
    const { send, harness } = fixture()
    const fn = { function: { index: 0, name: 'lookup', arguments: { item: '杯子' } } }
    const part = { message: { tool_calls: [fn] }, done: false }
    const options = createTestHarnessModelRequest({ modelId: model, tools: [{ name: 'lookup', inputSchema: { type: 'object' } }] })
    send.mockResolvedValueOnce(ndjson(part, part, { done: true, done_reason: 'stop' }))
    const events = await collectModelEvents(harness.stream(options))
    const ids = events.flatMap(event => event.type === 'tool_call' ? [event.call.id] : [])
    expect(new Set(ids).size, JSON.stringify(events)).toBe(2)
    send.mockResolvedValueOnce(ndjson(part, { done: true, done_reason: 'length' }))
    const interrupted = await collectModelEvents(harness.stream(options))
    expect(interrupted.some(event => event.type === 'tool_call')).toBe(false)
  })

  it('projects strict structured output and leaves unconfigured residency and reasoning defaults untouched', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(result))
    const request = ollamaChatFetch(send, root, {})
    const schema = { type: 'object', properties: { a: { type: 'string' } } }
    const response = await request(url, {
      method: 'POST', headers: { Authorization: 'Bearer local', Cookie: 'secret' },
      body: JSON.stringify({ ...body, response_format: { type: 'json_schema', json_schema: { schema } } }),
    })
    expect(await response.json()).toMatchObject({ choices: [{ message: { content: '结果' } }] })
    const sent = send.mock.calls[0]![1]!
    expect(JSON.parse(String(sent.body))).toEqual({ ...body, stream: false, options: {}, format: schema, truncate: false, shift: false })
    expect(new Headers(sent.headers).get('authorization')).toBe('Bearer local')
    expect(new Headers(sent.headers).has('cookie')).toBe(false)
  })

  it('turns off thinking when requested and preserves a native error status without retry or secret disclosure', async () => {
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({ error: 'invalid test-secret' }, { status: 403 }))
    const request = ollamaChatFetch(send, root, {}, { enabled: false, effort: 'none' })
    const response = await request(url, { method: 'POST', headers: { Authorization: 'Bearer test-secret' }, body: JSON.stringify(body) })
    expect(response.status).toBe(403)
    expect(await response.text()).not.toContain('test-secret')
    expect(send).toHaveBeenCalledOnce()
    expect(JSON.parse(String(send.mock.calls[0]![1]?.body)).think).toBe(false)
  })

  it.each(['', '  \t\n'])('replays a no-argument tool call with blank historical arguments %j', async args => {
    const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json(result))
    const messages = [
      { role: 'assistant', content: null, tool_calls: [{ id: 'a', function: { name: 'status', arguments: args } }] },
      { role: 'tool', tool_call_id: 'a', content: 'ready' },
    ]
    const response = await ollamaChatFetch(send, root, {})(url, { method: 'POST', body: JSON.stringify({ model, messages }) })
    expect(response.ok).toBe(true)
    expect(JSON.parse(String(send.mock.calls[0]![1]?.body)).messages).toMatchObject([
      { tool_calls: [{ id: 'a', function: { name: 'status', arguments: {} } }] },
      { tool_call_id: 'a', tool_name: 'status', content: 'ready' },
    ])
  })

  it('refuses other destinations, missing pairs, malformed arguments and remote images before dispatch', async () => {
    const send = vi.fn<typeof fetch>()
    expect(() => ollamaChatFetch(send, 'https://example.com', {})).toThrow()
    const request = ollamaChatFetch(send, root, {})
    for (const target of ['http://localhost:11434/v1/chat/completions', root + '/v1/responses', 'https://example.com/v1/chat/completions']) {
      expect((await request(target, { method: 'POST', body: JSON.stringify(body) })).ok).toBe(false)
    }
    for (const message of [
      { role: 'tool', tool_call_id: 'missing', content: 'text' },
      ...[undefined, null, 'oops', 'null', '[]'].map(args => ({
        role: 'assistant', content: null, tool_calls: [{ id: 'a', function: { name: 'read', arguments: args } }],
      })),
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/image.jpg' } }] },
    ]) {
      const response = await request(url, { method: 'POST', body: JSON.stringify({ model, messages: [message] }) })
      expect(response.status).toBe(400)
    }
    expect(send).not.toHaveBeenCalled()
  })

  it('never executes a tool draft after native stream failure or premature EOF', async () => {
    const { send, harness } = fixture()
    const part = { done: false, message: { tool_calls: [{ id: 'abc', function: { name: 'read', arguments: {} } }] } }
    for (const response of [ndjson(part), ndjson(part, { error: 'broken' }), ndjson(part, part, { done: true })]) {
      send.mockResolvedValueOnce(response)
      const events = await collectModelEvents(harness.stream(createTestHarnessModelRequest({ modelId: model })))
      expect(events.some(event => event.type === 'tool_call' || event.type === 'done')).toBe(false)
      expect(events.at(-1)).toMatchObject({ type: 'error' })
    }
    expect(send).toHaveBeenCalledTimes(3)
  })

  it('propagates caller abort to transport and body cancellation', async () => {
    const cancel = vi.fn()
    const send = vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(new ReadableStream({ cancel })))
    const request = ollamaChatFetch(send, root, {})
    const controller = new AbortController()
    const response = await request(url, { method: 'POST', body: JSON.stringify({ ...body, stream: true }), signal: controller.signal })
    const reading = response.text()
    controller.abort()
    await expect(reading).rejects.toMatchObject({ name: 'AbortError' })
    expect(send.mock.calls[0]![1]?.signal?.aborted).toBe(true)
    expect(cancel).toHaveBeenCalledOnce()
    await expect(request(url, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' })
    expect(send).toHaveBeenCalledOnce()
  })
})
