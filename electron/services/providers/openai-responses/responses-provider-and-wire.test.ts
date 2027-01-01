// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../testing/fetch-loopback-server'
import type { ProviderReceiveTiming } from '../protocol/provider-request-manifest-observer'
import http from 'node:http'
import {
  createHarnessCore,
  type HarnessEvent,
  type HarnessModelEvent,
  type HarnessModelRequest,
} from '@hongbaoshu/harness-core'
import { net } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'

vi.mock('electron', async () => {
  const { createElectronMock } = await import('../../../test-support/electron-mock')
  return createElectronMock({ net: { WebSocket: vi.fn() } }).electronMock
})

import type { ProviderConfig } from '../../ai/types'
import { projectHbsHarnessWorkspaceToolDefinitions } from '../../harness/tool-bindings/workspace-runtime-tools'
import { buildProviderRequestManifest, type ProviderRequestManifest } from '../protocol/provider-request-manifest'
import { observeProviderRequestManifests } from '../protocol/provider-request-manifest-observer'
import {
  collectModelEvents,
  createAsyncStream,
  createTestHarnessModelRequest,
  createTestProviderConfig,
  textPart,
} from '../test-support'
import { readSessionRateLimits } from '../usage/provider-rate-observations'
import { createResponsesHarnessModel } from './harness-model'
import type {
  OpenAIResponsesRequestBody,
  OpenAIResponsesStreamEvent,
} from './index'
import { markResponsesLocalControlEvent } from './local-control-event'
import { OpenAIResponsesProvider } from './provider'
import { buildOpenAIResponsesRequest } from './request'
import { responsesWebSocketHandshakeStatus, ResponsesWebSocketTransport } from './responses-websocket'
import { connectLoopbackResponsesSocket } from './test-support/loopback-responses-socket'
import { streamOpenAIResponsesTurn } from './wire-client'

describe('OpenAIResponsesProvider raw HarnessModel integration', () => {
  const FINAL_OUTPUT = Object.freeze({
    name: 'guardian_decision',
    jsonSchema: Object.freeze({
      type: 'object' as const,
      properties: Object.freeze({
        decision: Object.freeze({ type: 'string' as const }),
      }),
      required: Object.freeze(['decision']),
      additionalProperties: false,
    }),
  })

  function modelRequest(
    overrides: Partial<HarnessModelRequest> = {},
  ): HarnessModelRequest {
    return createTestHarnessModelRequest({
      sessionId: 'raw-session',
      turnId: 'raw-turn',
      modelId: undefined,
      cacheHint: { key: 'raw-session', stablePrefixMessageCount: 0 },
      ...overrides,
    })
  }

  function completedEvent(id: string, value: string): OpenAIResponsesStreamEvent {
    return {
      type: 'response.completed',
      response: {
        id,
        object: 'response',
        created_at: 0,
        model: 'grok-test',
        status: 'completed',
        output_text: value,
        output: [{
          id: `${id}-message`,
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: value, annotations: [], logprobs: [] }],
        }],
        error: null,
        incomplete_details: null,
        instructions: null,
        metadata: null,
        parallel_tool_calls: true,
        temperature: null,
        tool_choice: 'auto',
        tools: [],
        top_p: null,
      },
      sequence_number: 0,
    } as unknown as OpenAIResponsesStreamEvent
  }

  afterEach(() => {
    vi.mocked(net.fetch).mockReset()
    vi.mocked(net.WebSocket).mockReset()
  })

  it('prepares one handshake without sending a model request and separates warm wait from reused transport', async () => {
    const model = 'gpt-6.1-sol'
    const frames: string[] = []
    const close = vi.fn()
    const opened = vi.fn()
    const provider = new OpenAIResponsesProvider(createTestProviderConfig({ provider: 'openai', model, apiKey: 'fixture' }), {
      connectWebSocket: (_url, _headers, observer) => {
        opened()
        queueMicrotask(() => observer.opened())
        return { readyState: 1, close, send(frame) {
          frames.push(String(frame))
          queueMicrotask(() => {
            const id = 'r' + frames.length
            observer.message(JSON.stringify({ type: 'response.created', response: { id } }))
            observer.message(JSON.stringify(completedEvent(id, 'OK')))
          })
        } }
      },
    })
    const capture = new AbortController()
    const timings: ProviderReceiveTiming[] = []
    try {
      provider.prepareSessionTransport('raw-session', 'other-model')
      provider.prepareSessionTransport('raw-session', model, AbortSignal.abort())
      expect(opened).not.toHaveBeenCalled()
      provider.prepareSessionTransport('raw-session', model, capture.signal)
      provider.prepareSessionTransport('raw-session', model)
      await Promise.resolve()
      expect(opened).toHaveBeenCalledOnce()
      expect(frames).toEqual([])
      for (const turnId of ['one', 'two']) {
        const request = modelRequest({ turnId })
        const off = observeProviderRequestManifests(request.cacheHint, vi.fn(), (phase, timing) => {
          if (phase === 'connected' && timing) timings.push(timing)
        })
        try {
          const events = await collectModelEvents(provider.harnessModel.stream(request))
          expect(events.at(-1)?.type).toBe('done')
          capture.abort()
          provider.harnessModel.releaseTurn?.(request.sessionId, turnId)
        } finally { off() }
      }
      expect(opened).toHaveBeenCalledOnce()
      expect(close).not.toHaveBeenCalled()
      expect(frames).toHaveLength(2)
      expect(timings[0]).toMatchObject({ connection: {
        socketMode: 'prepared', socketOpenMs: expect.any(Number), socketWaitMs: expect.any(Number),
        serializeMs: expect.any(Number), socketSendMs: expect.any(Number),
      }, preparation: { projectionMs: expect.any(Number), manifestMs: expect.any(Number) } })
      expect(timings[1]?.connection?.socketMode).toBe('reused')
      expect(timings[1]?.connection?.socketOpenMs).toBeUndefined()
    } finally { provider.destroy() }
    expect(close).toHaveBeenCalledOnce()
  })

  it('cancels only unclaimed warm sockets, isolates credentials and does not open a turn-scoped socket', () => {
    const close = vi.fn(), send = vi.fn()
    const connect = vi.fn(() => ({ readyState: 1 as const, close, send }))
    const config = createTestProviderConfig({ provider: 'openai', apiKey: 'fixture', model: 'gpt-6.1-sol' })
    const provider = new OpenAIResponsesProvider(config, { connectWebSocket: connect })
    try {
      new ResponsesWebSocketTransport('https://fixture.invalid', {}, connect).prepare('session', 'gpt-6.1-sol')
      expect(connect).not.toHaveBeenCalled()
      const controller = new AbortController()
      provider.prepareSessionTransport('session', 'gpt-6.1-sol', controller.signal)
      controller.abort()
      expect(close).toHaveBeenCalledOnce()
      provider.prepareSessionTransport('session', 'gpt-6.1-sol')
      provider.updateConfig({ ...config, apiKey: 'replacement' })
      expect(close).toHaveBeenCalledTimes(2)
      provider.prepareSessionTransport('session', 'gpt-6.1-sol')
      expect(connect).toHaveBeenCalledTimes(3)
      expect(send).not.toHaveBeenCalled()
    } finally { provider.destroy() }
    expect(close).toHaveBeenCalledTimes(3)
  })

  it.each(['direct', 'upgrade-rejected', 'size-rejected'] as const)(
    'settles the HTTP terminal before reading the connection tail (%s)', async route => {
      for (const tail of ['open', 'reset'] as const) {
        let requests = 0
        let connection: http.ServerResponse | undefined
        let closed: Promise<void> | undefined
        const server = http.createServer((_request, response) => {
          requests++
          connection = response
          closed = new Promise(resolve => response.once('close', resolve))
          response.writeHead(200, { 'content-type': 'text/event-stream' })
          response.write(`data: ${JSON.stringify(completedEvent('http-terminal', 'Finished.'))}\n\n`)
        })
        const address = await listenOnFetchLoopback(server)
        const provider = new OpenAIResponsesProvider(createTestProviderConfig({
          provider: 'openai', apiKey: 'fixture', model: 'gpt-6-sol', providerFetch: globalThis.fetch,
          baseUrl: `http://127.0.0.1:${address.port}/v1`, streamIdleTimeoutMs: 1000,
        }), route === 'direct' ? {} : { connectWebSocket: (_url, _headers, observer) => {
          if (route === 'upgrade-rejected') {
            queueMicrotask(() => observer.failed(Object.assign(new Error('Upgrade rejected'), { status: 426 })))
          } else queueMicrotask(() => observer.opened())
          return { readyState: 1, close: vi.fn(), send: () => queueMicrotask(() => observer.failed(new Error('Too large'), 1009)) }
        } })
        try {
          const events: HarnessModelEvent[] = []
          for await (const event of provider.harnessModel.stream(modelRequest())) {
            events.push(event)
            if (tail === 'reset' && event.type === 'text_delta') connection?.destroy()
          }
          expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
          expect(events.filter(event => event.type === 'text_delta').map(event => event.delta).join('')).toBe('Finished.')
          expect(requests).toBe(1)
          await closed
        } finally {
          provider.destroy()
          server.closeAllConnections()
          await new Promise<void>(resolve => server.close(() => resolve()))
        }
      }
    })

  it.each([
    { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } },
      expected: { type: 'done', finishReason: 'length', nextAction: 'incomplete' } },
    { type: 'response.failed', response: { status: 'failed', error: { code: 'fixture_failure', message: 'Failed.' } },
      expected: { type: 'error', code: 'fixture_failure' } },
    { type: 'response.completed', response: { status: 'incomplete' },
      expected: { type: 'error', code: 'response_terminal_payload_mismatch' } },
  ])('preserves the HTTP terminal result for $type/$response.status', async ({ type, response, expected }) => {
    const frame = { type, response: { id: 'terminal', output: [], ...response } }
    const provider = new OpenAIResponsesProvider(createTestProviderConfig({
      provider: 'openai', apiKey: 'fixture', model: 'gpt-6-sol',
      providerFetch: async () => new Response(`data: ${JSON.stringify(frame)}\n\ndata: invalid tail\n\n`,
        { headers: { 'content-type': 'text/event-stream' } }),
    }))
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(modelRequest()))
      expect(events.at(-1)).toMatchObject(expected)
    } finally { provider.destroy() }
  })

  it.each([
    ['HTTP Authentication failed; no valid credentials available (net::OK)', 401],
    ['Error during WebSocket handshake: Unexpected response code: 429 (net::ERR_FAILED)', 429],
    ['Error in connection establishment: net::ERR_UNEXPECTED_PROXY_AUTH', 407],
    ['Error in connection establishment: net::ERR_CONNECTION_REFUSED', undefined],
  ] as const)('keeps the HTTP status from Chromium close diagnostics %s', (reason, status) => {
    expect(responsesWebSocketHandshakeStatus(reason)).toBe(status)
  })

  it('uses HTTP Retry-After when a Chromium upgrade reports a rate limit without response headers', async () => {
    const socket = Object.assign(new EventTarget(), { readyState: 3, send: vi.fn(), close: vi.fn() })
    vi.mocked(net.WebSocket).mockImplementationOnce(function () {
      queueMicrotask(() => socket.dispatchEvent(Object.assign(new Event('close'), {
        reason: 'Error during WebSocket handshake: Unexpected response code: 429 (net::ERR_FAILED)',
      })))
      return socket as unknown as Electron.WebSocket
    })
    const fetch = vi.mocked(net.fetch)
    fetch.mockClear()
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({ error: {
      code: 'rate_limit_exceeded', message: 'Wait for capacity.',
    } }), { status: 429, headers: { 'content-type': 'application/json', 'Retry-After': '12' } }))
    const provider = new OpenAIResponsesProvider(createTestProviderConfig({ provider: 'openai', apiKey: 'fixture', model: 'gpt-6.1-sol' }))
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(modelRequest()))
      expect(events.at(-1)).toMatchObject({ type: 'error', code: 'openai_http_429', retryable: true, retryAfterMs: 12_000 })
      expect(readSessionRateLimits(modelRequest().sessionId).chat?.retryAt).toEqual(expect.any(Number))
      expect(socket.send).not.toHaveBeenCalled()
      fetch.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(completedEvent('recovered', 'Done'))}\n\n`, {
        headers: { 'content-type': 'text/event-stream' },
      }))
      const retry = await collectModelEvents(provider.harnessModel.stream(modelRequest()))
      expect(retry.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
      expect(fetch).toHaveBeenCalledTimes(2)
    } finally { provider.destroy() }
  })

  it('recognizes an SDK HTTP connection error as retryable', async () => {
    const providerFetch = vi.fn<typeof fetch>().mockRejectedValueOnce(new TypeError('fixture connection failure'))
    const provider = new OpenAIResponsesProvider(createTestProviderConfig({ provider: 'openai', apiKey: 'fixture', model: 'gpt-6.1-sol', providerFetch }))
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(modelRequest()))
      expect(events.at(-1)).toMatchObject({ type: 'error', code: 'openai_request_failed', retryable: true })
      expect(providerFetch).toHaveBeenCalledTimes(1)
    } finally { provider.destroy() }
  })

  it('scopes WebSocket rate headers and empty replies to each request on a reused connection', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected TCP server address.')
    let handshakes = 0, requests = 0
    server.on('headers', headers => {
      handshakes++
      headers.push('x-ratelimit-limit-tokens-per-minute: 9000')
    })
    server.on('connection', socket => socket.on('message', () => {
      requests++
      const id = `rate-test-${requests}`
      if (requests === 3) {
        socket.send(JSON.stringify({ type: 'error', status: 429, error: { code: 'rate_limit_exceeded',
          headers: { 'x-ratelimit-remaining-requests-per-minute': '0', 'retry-after': '6' } } }))
        return
      }
      if (requests === 1) socket.send(JSON.stringify({ type: 'response.metadata', headers: { 'X-RateLimit-Remaining-Tokens-Per-Minute': ['8500'] } }))
      socket.send(JSON.stringify({ type: 'response.created', response: { id } }))
      const done = completedEvent(id, 'OK')
      socket.send(JSON.stringify(requests === 1 ? { ...done, headers: { 'x-ratelimit-limit-requests-per-minute': '100' } } : done))
    }))
    const sessionId = 'websocket-rate-samples'
    const provider = new OpenAIResponsesProvider(createTestProviderConfig({
      provider: 'openai', model: 'gpt-6-luna', apiKey: 'local-test',
      baseUrl: `http://127.0.0.1:${address.port}/v1`,
    }), { connectWebSocket: connectLoopbackResponsesSocket })
    const sample = () => readSessionRateLimits(sessionId).chat
    try {
      for (const turnId of ['first', 'second', 'third']) {
        const events = await collectModelEvents(provider.harnessModel.stream(modelRequest({ sessionId, turnId })))
        if (turnId === 'third') {
          expect(events.at(-1)?.type).toBe('error')
          expect(sample()).toMatchObject({ source: 'websocket', httpStatus: 429, buckets: [{ metric: 'RPM', remaining: 0 }] })
          expect(sample()!.retryAt).toBe(sample()!.observedAt + 6000)
        } else {
          expect(events.at(-1)?.type).toBe('done')
          expect(sample()).toMatchObject({ source: 'websocket', buckets: turnId === 'first'
            ? [{ metric: 'TPM', remaining: 8500, limit: 9000 }, { metric: 'RPM', limit: 100 }] : [] })
        }
      }
      expect(handshakes).toBe(1)
      expect(requests).toBe(3)
    } finally {
      provider.destroy()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it.each(['https://EU.API.OPENAI.COM:443/v1//', 'https://us.api.openai.com/v1/'])('sends regional Responses over HTTP to %s', async baseUrl => {
    const providerFetch = vi.fn<typeof fetch>(async () => new Response(
      `data: ${JSON.stringify(completedEvent('regional', 'Answer'))}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    ))
    const provider = new OpenAIResponsesProvider(createTestProviderConfig({ provider: 'openai', apiKey: 'fixture', model: 'gpt-6.1-sol', baseUrl, providerFetch }))
    try {
      const events = await collectModelEvents(provider.harnessModel.stream(modelRequest()))
      expect(events).toContainEqual({ type: 'done', finishReason: 'stop' })
      expect(providerFetch.mock.calls[0]?.[0]).toBe(`https://${new URL(baseUrl).hostname}/v1/responses`)
    } finally { provider.destroy() }
  })

  it.each(['previous_response_not_found', 'websocket_connection_limit_reached'] as const)('replays the request with its saved tool result on %s', async code => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected TCP server address.')
    const frames: Record<string, unknown>[] = []
    const lookup = { type: 'function_call', id: 'fc_lookup', call_id: 'call_lookup', name: 'lookup', arguments: '{}', status: 'completed' }
    server.on('connection', socket => socket.on('message', bytes => {
      const frame = JSON.parse(bytes.toString()) as Record<string, unknown>
      frames.push(frame)
      if (frames.length === 1) {
        socket.send(JSON.stringify({ type: 'response.completed', response: { id: 'first', status: 'completed', output: [lookup] } }))
      } else if (frames.length === 2) {
        socket.send(JSON.stringify({ type: 'error', status: 400, error: { code, message: 'Cannot continue.' } }))
      } else socket.send(JSON.stringify(completedEvent('recovered', 'Done')))
    }))
    const providerFetch = vi.fn<typeof fetch>()
    const provider = new OpenAIResponsesProvider(createTestProviderConfig({
      provider: 'openai', model: 'gpt-6.1-sol', apiKey: 'fixture',
      baseUrl: `http://127.0.0.1:${address.port}/v1`, providerFetch,
    }), { connectWebSocket: connectLoopbackResponsesSocket })
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [textPart('saved lookup')] }))
    const core = createHarnessCore({ model: provider.harnessModel, tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} }, execute }] })
    try {
      const events = []
      for await (const event of core.runTurn({ sessionId: 'rebase', message: [textPart('Find the answer')] })) events.push(event)
      expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
      expect(execute).toHaveBeenCalledTimes(1)
      expect(providerFetch).not.toHaveBeenCalled()
      expect(frames).toHaveLength(3)
      expect(frames[1]).toMatchObject({ previous_response_id: 'first', input: [{ type: 'function_call_output', call_id: 'call_lookup' }] })
      expect(frames[2]).toMatchObject({ previous_response_id: null, input: [
        { role: 'user' }, lookup,
        { type: 'function_call_output', call_id: 'call_lookup', output: [{ type: 'input_text', text: 'saved lookup' }] },
      ] })
    } finally {
      provider.destroy()
      for (const client of server.clients) client.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it('settles cancellation during an unresponsive upgrade before sending any create', async () => {
    let started!: () => void
    const opening = new Promise<void>(resolve => { started = resolve })
    const controller = new AbortController(), post = vi.fn<typeof fetch>(), send = vi.fn()
    const provider = new OpenAIResponsesProvider(createTestProviderConfig({ provider: 'openai', model: 'gpt-6-sol', apiKey: 'fixture', providerFetch: post }), {
      connectWebSocket: () => { started(); return { readyState: 0, close() {}, send } },
    })
    try {
      const sampling = collectModelEvents(provider.harnessModel.stream(modelRequest({ signal: controller.signal })))
      await opening
      controller.abort()
      await expect(sampling).rejects.toThrow()
      expect(send).not.toHaveBeenCalled()
      expect(post).not.toHaveBeenCalled()
    } finally { provider.destroy() }
  })

  it('honors Retry-After then uses HTTP after a stateless create is explicitly rejected', async () => {
    const waits: number[] = []
    const post = vi.fn<typeof fetch>(async () => new Response('data: ' + JSON.stringify(completedEvent('recovered', 'OK')) + '\n\n',
      { headers: { 'content-type': 'text/event-stream' } }))
    const provider = new OpenAIResponsesProvider(createTestProviderConfig({ provider: 'openai', model: 'gpt-6-sol', apiKey: 'fixture', providerFetch: post }), {
      connectWebSocket: (_url, _headers, observer) => {
        queueMicrotask(() => observer.opened())
        return { readyState: 1, close() {}, send() {
          observer.message(JSON.stringify({ type: 'response.created', response: { id: 'rejected', output: [] } }))
          observer.message(JSON.stringify({ type: 'error', error: { code: 'rate_limit_exceeded', retry_after_ms: 9000 } }))
        } }
      },
    })
    const core = createHarnessCore({ model: provider.harnessModel, runtimeServices: { sleep: async ms => { waits.push(ms) } } })
    try {
      const events = []
      for await (const event of core.runTurn({ sessionId: 'retry', message: [textPart('Hello')] })) events.push(event)
      expect(events.at(-1)?.type).toBe('turn_completed')
      expect(waits).toEqual([9000])
      expect(post).toHaveBeenCalledOnce()
    } finally { provider.destroy() }
  })

  it('lets Core retry a disconnected sample on a new socket while keeping direct HTTP fallback scoped', async () => {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('Expected TCP server address.')
    const requests: unknown[] = []
    server.on('connection', socket => socket.on('message', bytes => {
      requests.push(JSON.parse(bytes.toString()) as unknown)
      socket.terminate()
    }))
    const providerFetch = vi.fn<typeof fetch>()
    const provider = new OpenAIResponsesProvider(createTestProviderConfig({
      provider: 'openai', model: 'gpt-6.1-sol', apiKey: 'fixture',
      baseUrl: `http://127.0.0.1:${address.port}/v1`, providerFetch,
    }), { connectWebSocket: connectLoopbackResponsesSocket })
    const core = createHarnessCore({ model: provider.harnessModel, config: { retry: { maxAttempts: 2 } } })
    try {
      const events = []
      for await (const event of core.runTurn({ sessionId: 'unknown-delivery', message: [textPart('Continue work')] })) events.push(event)
      expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'openai_websocket_delivery_unknown', retryable: true })
      expect(requests).toHaveLength(2)
      expect(providerFetch).not.toHaveBeenCalled()
    } finally {
      provider.destroy()
      for (const client of server.clients) client.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it.each([undefined, 'non_streaming'] as const)('sends the desktop edit schema and observes cache hashes from the xAI HTTP body in %s mode', async (requestMode) => {
    const bodies: Record<string, unknown>[] = []
    const providerFetch = vi.fn<typeof fetch>(async (input, init) => {
      const httpRequest = new Request(input, init)
      expect(httpRequest.headers.get('x-grok-conv-id')).toBe('raw-session')
      const body: unknown = await httpRequest.json()
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Expected a JSON request body.')
      bodies.push(body as Record<string, unknown>)
      const event = completedEvent('response-offline', 'Observed.')
      if (!('response' in event)) throw new Error('Expected a terminal response.')
      return new Response(requestMode === 'non_streaming'
        ? JSON.stringify(event.response) : `data: ${JSON.stringify(event)}\n\n`, {
        status: 200,
        headers: { 'content-type': requestMode === 'non_streaming' ? 'application/json' : 'text/event-stream' },
      })
    })
    const provider = new OpenAIResponsesProvider(createTestProviderConfig({
      provider: 'xai', model: 'grok-test', apiKey: 'offline-fixture-key', providerFetch, requestMode,
    }))
    const tools = projectHbsHarnessWorkspaceToolDefinitions(['file_edit'])
    const request = modelRequest({ tools })
    const observer = vi.fn<(manifest: ProviderRequestManifest) => void>()
    const detach = observeProviderRequestManifests(request.cacheHint, observer)
    try {
      expect(await collectModelEvents(provider.harnessModel.stream(request))).toContainEqual({ type: 'done', finishReason: 'stop' })
      expect(providerFetch).toHaveBeenCalledOnce()
      expect(observer).toHaveBeenCalledOnce()
      const body = bodies[0]!
      expect(body.stream).toBe(requestMode !== 'non_streaming')
      expect(body.tools).toMatchObject([{
        name: 'edit',
        parameters: {
          type: 'object',
          required: ['path', 'edits'],
          properties: {
            path: { type: 'string' },
            edits: { type: 'array' },
          },
        },
      }])
      expect(tools[0]?.inputSchema).not.toHaveProperty('oneOf')
      const expected = buildProviderRequestManifest({
        protocol: 'openai-responses', operation: 'responses.create', messages: [], wireRequest: body,
      })
      expect(observer.mock.calls[0]![0]).toMatchObject({
        promptCacheKeyHash: expected.promptCacheKeyHash,
        wireOptionsHash: expected.wireOptionsHash,
      })
      expect(JSON.stringify(observer.mock.calls)).not.toContain('offline-fixture-key')
      expect(JSON.stringify(observer.mock.calls)).not.toContain('raw-session')
    } finally {
      detach()
      provider.destroy()
    }
  })

  it('replaces complete auth config without retaining OAuth transport state', () => {
    const provider = new OpenAIResponsesProvider(createTestProviderConfig({
      provider: 'xai',
      apiKey: 'oauth-placeholder',
      authToken: 'oauth-access',
      providerFetch: vi.fn(),
      model: 'grok-test',
    }))

    provider.updateConfig(createTestProviderConfig({
      provider: 'xai',
      apiKey: 'real-api-key',
      model: 'grok-test',
    }))

    const config = (provider as unknown as { config: ProviderConfig }).config
    expect(config).toMatchObject({ apiKey: 'real-api-key', model: 'grok-test' })
    expect(config.authToken).toBeUndefined()
    expect(config.providerFetch).toBeUndefined()
    expect(provider).not.toHaveProperty('sendMessage')
  })

  it('exposes one stable raw model with capabilities bound to the latest Provider config', async () => {
    const requests: OpenAIResponsesRequestBody[] = []
    let response = 0
    const provider = new OpenAIResponsesProvider(createTestProviderConfig({
      provider: 'xai',
      model: 'grok-4.5',
    }), {
      createStream: async (request) => {
        requests.push(request)
        response += 1
        return createAsyncStream([completedEvent(`resp-${response}`, `answer-${response}`)])
      },
    })
    const rawModel = provider.harnessModel
    expect(rawModel.capabilities).toEqual({
      toolCalls: true,
      reasoning: true,
      finalOutputJsonSchema: true,
    })

    await expect(collectModelEvents(rawModel.stream(modelRequest({
      turnId: 'turn-before',
    })))).resolves.toContainEqual({ type: 'done', finishReason: 'stop' })
    provider.updateConfig(createTestProviderConfig({ provider: 'xai', model: 'grok-unknown' }))
    expect(rawModel.capabilities).toEqual({
      toolCalls: true,
      reasoning: true,
      finalOutputJsonSchema: true,
    })
    provider.updateConfig(createTestProviderConfig({
      provider: 'xai',
      model: 'grok-unknown',
      finalOutputJsonSchemaCapabilityOverride: false,
    }))
    expect(rawModel.capabilities).toEqual({
      toolCalls: true,
      reasoning: true,
    })
    await expect(collectModelEvents(rawModel.stream(modelRequest({
      turnId: 'turn-structured-after',
      finalOutput: FINAL_OUTPUT,
    })))).resolves.toEqual([{
      type: 'error',
      code: 'xai_harness_request_invalid',
      message: expect.stringContaining('Invalid Harness Core xAI Responses projection at finalOutput:'),
      retryable: false,
    }])
    await expect(collectModelEvents(rawModel.stream(modelRequest({
      turnId: 'turn-after',
    })))).resolves.toContainEqual({ type: 'done', finishReason: 'stop' })

    expect(provider.harnessModel).toBe(rawModel)
    expect(requests.map((request) => request.model)).toEqual(['grok-4.5', 'grok-unknown'])
  })

  it('routes Provider stop through the raw model abort registry', async () => {
    let samplingStarted!: () => void
    const started = new Promise<void>((resolve) => { samplingStarted = resolve })
    const provider = new OpenAIResponsesProvider(createTestProviderConfig({ provider: 'xai', model: 'grok-test' }), {
      createStream: async (_request, signal) => ({
        async *[Symbol.asyncIterator]() {
          samplingStarted()
          await new Promise<never>((_resolve, reject) => {
            const rejectAbort = () => {
              const error = new Error('aborted')
              error.name = 'AbortError'
              reject(error)
            }
            if (signal?.aborted) rejectAbort()
            else signal?.addEventListener('abort', rejectAbort, { once: true })
          })
        },
      }),
    })
    const sampling = collectModelEvents(provider.harnessModel.stream(modelRequest()))
    await started

    provider.stop('raw-session')

    await expect(sampling).rejects.toMatchObject({ name: 'HarnessAbortError' })
  })

  it('sends OpenAI-Beta responses_websockets=2026-02-06 and falls back to HTTP SSE on pre-first-event WebSocket gateway rejection, without retrying 401', async () => {
    const upgradeHeaders: http.IncomingHttpHeaders[] = []
    let upgradeStatus = 426
    const server = http.createServer((_req, res) => {
      res.writeHead(upgradeStatus, { 'content-type': 'text/plain' })
      res.end('upgrade rejected')
    })
    server.on('upgrade', (req, socket) => {
      upgradeHeaders.push(req.headers)
      socket.write(`HTTP/1.1 ${upgradeStatus} Rejected\r\nConnection: close\r\n\r\n`)
      socket.destroy()
    })
    const address = await listenOnFetchLoopback(server)
    const baseUrl = `http://127.0.0.1:${address.port}/v1`

    const httpCalls: number[] = []
    const providerFetch = vi.fn<typeof fetch>(async () => {
      httpCalls.push(1)
      const event = completedEvent(`http-fallback-${httpCalls.length}`, 'HTTP SSE fallback answer.')
      return new Response(`data: ${JSON.stringify(event)}\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    })

    const fallbackProvider = new OpenAIResponsesProvider(createTestProviderConfig({
      provider: 'openai',
      model: 'gpt-6-sol',
      apiKey: 'ws-test-key',
      baseUrl,
      providerFetch,
    }), { connectWebSocket: connectLoopbackResponsesSocket })
    const authFailProvider = new OpenAIResponsesProvider(createTestProviderConfig({
      provider: 'openai',
      model: 'gpt-6-sol',
      apiKey: 'ws-bad-key',
      baseUrl,
      providerFetch,
    }), { connectWebSocket: connectLoopbackResponsesSocket })

    try {
      const firstEvents = await collectModelEvents(fallbackProvider.harnessModel.stream(modelRequest({ modelId: 'gpt-6-sol' })))
      expect(firstEvents).toContainEqual({ type: 'done', finishReason: 'stop' })
      expect(upgradeHeaders).toHaveLength(1)
      expect(upgradeHeaders[0]?.['openai-beta']).toBe('responses_websockets=2026-02-06')
      expect(httpCalls).toHaveLength(1)

      // Subsequent turns on the same instance go straight to HTTP SSE without re-probing WebSocket.
      const secondEvents = await collectModelEvents(fallbackProvider.harnessModel.stream(modelRequest({ modelId: 'gpt-6-sol' })))
      expect(secondEvents).toContainEqual({ type: 'done', finishReason: 'stop' })
      expect(upgradeHeaders).toHaveLength(1)
      expect(httpCalls).toHaveLength(2)

      // A 401 on WebSocket handshake must NOT double-send over HTTP SSE.
      upgradeStatus = 401
      const authEvents = await collectModelEvents(authFailProvider.harnessModel.stream(modelRequest({ modelId: 'gpt-6-sol' })))
      expect(authEvents).toEqual([expect.objectContaining({ type: 'error', code: 'openai_http_401', retryable: false })])
      expect(upgradeHeaders).toHaveLength(2)
      expect(httpCalls).toHaveLength(2)
    } finally {
      fallbackProvider.destroy()
      authFailProvider.destroy()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('retries WebSocket cleanly once the unsupported-upgrade cooldown expires', async () => {
    let now = 1_700_000_000_000
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now)
    let acceptUpgrade = false
    let upgradeAttempts = 0
    const wsServer = new WebSocketServer({ noServer: true })
    wsServer.on('connection', socket => socket.on('message', () => {
      socket.send(JSON.stringify({ type: 'response.created', response: { id: 'ws-recovered' } }))
      socket.send(JSON.stringify(completedEvent('ws-recovered', 'WebSocket recovered.')))
    }))
    const server = http.createServer((_req, res) => {
      res.writeHead(426, { 'content-type': 'text/plain' })
      res.end('upgrade rejected')
    })
    server.on('upgrade', (req, socket, head) => {
      upgradeAttempts++
      if (!acceptUpgrade) {
        socket.write('HTTP/1.1 426 Upgrade Required\r\nConnection: close\r\n\r\n')
        socket.destroy()
        return
      }
      wsServer.handleUpgrade(req, socket, head, client => wsServer.emit('connection', client, req))
    })
    const address = await listenOnFetchLoopback(server)
    const baseUrl = `http://127.0.0.1:${address.port}/v1`
    let httpCalls = 0
    const providerFetch = vi.fn<typeof fetch>(async () => {
      httpCalls++
      const event = completedEvent(`http-cooldown-${httpCalls}`, 'HTTP fallback.')
      return new Response(`data: ${JSON.stringify(event)}\n\n`, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      })
    })
    const provider = new OpenAIResponsesProvider(createTestProviderConfig({
      provider: 'openai',
      model: 'gpt-6-sol',
      apiKey: 'ws-cooldown-key',
      baseUrl,
      providerFetch,
    }), { connectWebSocket: connectLoopbackResponsesSocket })

    try {
      const turn1 = await collectModelEvents(provider.harnessModel.stream(modelRequest({ turnId: 'turn-1', modelId: 'gpt-6-sol' })))
      expect(turn1).toContainEqual({ type: 'done', finishReason: 'stop' })
      provider.harnessModel.releaseTurn?.('raw-session', 'turn-1')
      expect(upgradeAttempts).toBe(1)
      expect(httpCalls).toBe(1)

      // Within the 5-minute cooldown, a fresh turn falls back to HTTP without probing WebSocket.
      now += 4 * 60_000
      const turn2 = await collectModelEvents(provider.harnessModel.stream(modelRequest({ turnId: 'turn-2', modelId: 'gpt-6-sol' })))
      expect(turn2).toContainEqual({ type: 'done', finishReason: 'stop' })
      provider.harnessModel.releaseTurn?.('raw-session', 'turn-2')
      expect(upgradeAttempts).toBe(1)
      expect(httpCalls).toBe(2)

      // Once the cooldown expires, WebSocket is retried and succeeds without hitting HTTP.
      acceptUpgrade = true
      now += 60_000
      const turn3 = await collectModelEvents(provider.harnessModel.stream(modelRequest({ turnId: 'turn-3', modelId: 'gpt-6-sol' })))
      expect(turn3).toContainEqual({ type: 'done', finishReason: 'stop' })
      expect(turn3.filter(event => event.type === 'text_delta').map(event => event.delta).join('')).toBe('WebSocket recovered.')
      expect(upgradeAttempts).toBe(2)
      expect(httpCalls).toBe(2)
    } finally {
      nowSpy.mockRestore()
      provider.destroy()
      for (const client of wsServer.clients) client.terminate()
      await new Promise<void>(resolve => wsServer.close(() => resolve()))
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it.each(['size', 'after-response', 'after-metadata', 'disconnect', 'http-eof', 'http-accepted-error', 'http-accepted-failed', 'http-accepted-context', 'http-429'] as const)(
    'only falls back from an explicitly rejected oversized frame (%s)', async mode => {
      const upstream = new WebSocketServer({ port: 0, host: '127.0.0.1' })
      await new Promise<void>(resolve => upstream.once('listening', resolve))
      const address = upstream.address()
      if (!address || typeof address === 'string') throw new Error('Missing test address.')
      const frames: Record<string, unknown>[] = []
      upstream.on('connection', socket => socket.on('message', bytes => {
        frames.push(JSON.parse(bytes.toString()) as Record<string, unknown>)
        if (mode === 'disconnect') { socket.terminate(); return }
        if (mode === 'after-response') socket.send(JSON.stringify({ type: 'response.created', response: { id: 'accepted' } }))
        if (mode === 'after-metadata') socket.send(JSON.stringify({ type: 'subscription.status' }))
        socket.close(1009, 'fixture size limit')
      }))
      const result = completedEvent('size-fallback', 'Accepted by HTTP SSE.')
      const created = { type: 'response.created', response: { id: 'size-fallback' } }
      const error = mode === 'http-accepted-context'
        ? { code: 'context_length_exceeded', message: 'This model\'s maximum context length is 100 tokens.' }
        : { code: 'server_error', message: 'Fixture server error.' }
      const failed = { type: 'response.failed', response: { id: 'size-fallback', status: 'failed', error, output: [] } }
      const providerFetch = vi.fn<typeof fetch>(async () => {
        if (mode === 'http-429') return Response.json({ error: { code: 'rate_limit_exceeded', message: 'Fixture rate limit.' } }, { status: 429 })
        const sse = mode === 'http-accepted-error' || mode === 'http-accepted-context' ? [created, { type: 'error', error, ...error }]
          : mode === 'http-accepted-failed' ? [created, failed] : [result]
        return new Response(
          mode === 'http-eof' ? 'data: [DONE]\n\n' : sse.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
          { headers: { 'content-type': 'text/event-stream' } },
        )
      })
      const provider = new OpenAIResponsesProvider(createTestProviderConfig({
        provider: 'openai', model: 'gpt-6-sol', apiKey: 'fixture', providerFetch,
        baseUrl: `http://127.0.0.1:${address.port}/v1`,
      }), { connectWebSocket: connectLoopbackResponsesSocket })
      const input = '请求内容 😀'.repeat(2048)
      const request = modelRequest({ modelId: 'gpt-6-sol', messages: [{ role: 'user', content: [textPart(input)] }] })
      try {
        const sample = () => collectModelEvents(provider.harnessModel.stream(request))
        const events = await sample()
        expect(frames).toHaveLength(1)
        expect(frames[0]?.type).toBe('response.create')
        if (mode === 'size') {
          expect(events).toContainEqual({ type: 'done', finishReason: 'stop' })
          expect(providerFetch).toHaveBeenCalledOnce()
          const body = JSON.parse(String(providerFetch.mock.calls[0]?.[1]?.body))
          expect(body.input).toEqual(frames[0]?.input)
          expect(body.previous_response_id).toBeUndefined()
          await sample()
          expect(frames).toHaveLength(1)
          expect(providerFetch).toHaveBeenCalledTimes(2)
          provider.harnessModel.releaseTurn?.(request.sessionId, request.turnId)
          await sample()
          expect(frames).toHaveLength(2)
        } else if (mode === 'http-eof') {
          expect(providerFetch).toHaveBeenCalledOnce()
          expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'openai_stream_early_eof', retryable: true }))
        } else if (mode.startsWith('http-accepted-')) {
          expect(providerFetch).toHaveBeenCalledOnce()
          expect(events).toContainEqual(expect.objectContaining({ type: 'error', retryable: false }))
          expect(events).not.toContainEqual(expect.objectContaining({ failure: { kind: 'context_window_exceeded' } }))
        } else if (mode === 'http-429') {
          expect(providerFetch).toHaveBeenCalledOnce()
          expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'openai_http_429', retryable: true }))
        } else {
          expect(providerFetch).not.toHaveBeenCalled()
          expect(events).toContainEqual(expect.objectContaining({ type: 'error', code: 'openai_websocket_delivery_unknown', retryable: true }))
        }
      } finally {
        provider.destroy()
        for (const socket of upstream.clients) socket.terminate()
        await new Promise<void>(resolve => upstream.close(() => resolve()))
      }
    },
  )
})

describe('streamOpenAIResponsesTurn', () => {
  it('recognizes local continuation markers by identity before projecting them', async () => {
    const request = buildOpenAIResponsesRequest({ model: 'gpt-6-sol', promptCacheKey: 'fixture', history: [] })
    const local = markResponsesLocalControlEvent({ type: 'hbs.continuation' })
    const forgedEvents: unknown[] = []

    await expect((async () => {
      for await (const event of streamOpenAIResponsesTurn({
        request, createStream: async () => createAsyncStream([{ ...local }]),
      })) forgedEvents.push(event)
    })()).rejects.toThrow('Invalid Responses stream control event.')
    expect(forgedEvents).toEqual([])

    const localEvents: unknown[] = []
    for await (const event of streamOpenAIResponsesTurn({
      request, createStream: async () => createAsyncStream([local]),
    })) localEvents.push(event)
    expect(localEvents).toEqual([{ type: 'continuation_pending' }])
  })
})

describe('Responses request recovery', () => {
  const cleanup: (() => Promise<void>)[] = []
  afterEach(async () => { for (const dispose of cleanup.splice(0)) await dispose() })

  async function fixture(first: 'http' | 'disconnect' | 'protocol' | 'protocol-headers') {
    const server = http.createServer(), websocket = new WebSocketServer({ noServer: true })
    let connections = 0
    server.on('upgrade', (request, socket, head) => {
      connections++
      if (connections === 1 && first === 'http') {
        socket.end('HTTP/1.1 429 Too Many Requests\r\nRetry-After: 12\r\nContent-Length: 0\r\nConnection: close\r\n\r\n')
        return
      }
      websocket.handleUpgrade(request, socket, head, client => {
        client.on('message', () => {
          if (connections === 1 && first === 'disconnect') { client.close(); return }
          if (connections === 1 && (first === 'protocol' || first === 'protocol-headers')) {
            client.send(JSON.stringify({ type: 'response.created', response: { id: 'admitted', output: [] } }))
            client.send(JSON.stringify({ type: 'error', error: { code: 'rate_limit_exceeded', message: 'Wait for capacity',
              ...(first === 'protocol' ? { retry_after_ms: 3_000 } : { headers: { 'Retry-After': '60' } }),
            } }))
            return
          }
          client.send(JSON.stringify({ type: 'response.created', response: { id: 'success', output: [] } }))
          client.send(JSON.stringify({ type: 'response.completed', response: {
            id: 'success', status: 'completed', error: null, incomplete_details: null,
            output: [{ type: 'message', id: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Recovered', annotations: [] }] }],
          } }))
        })
      })
    })
    const address = await listenOnFetchLoopback(server)
    const baseUrl = `http://127.0.0.1:${address.port}/v1`
    const transport = new ResponsesWebSocketTransport(baseUrl, {}, connectLoopbackResponsesSocket)
    cleanup.push(async () => {
      transport.close()
      for (const client of websocket.clients) client.terminate()
      await new Promise<void>(resolve => websocket.close(() => resolve()))
      await new Promise<void>(resolve => server.close(() => resolve()))
    })
    const progress: string[] = []
    const timings: ProviderReceiveTiming[] = []
    const model = createResponsesHarnessModel({ getConfig: () => createTestProviderConfig({ provider: 'openai', model: 'gpt-6-astra', baseUrl }),
      getTransport: () => ({ stream: async (request, options) => transport.stream(request, {
        ...options, onTransportProgress: (phase, timing) => {
          progress.push(phase)
          if (timing) timings.push(timing)
        },
      }) }),
      registerAbortController: () => () => {}, releaseTurn: (sessionId, turnId) => transport.release(sessionId, turnId),
    })
    const delays: number[] = []
    const core = createHarnessCore({ model, config: { retry: { maxAttempts: 2 } }, runtimeServices: { sleep: async delay => { delays.push(delay) } } })
    return { core, delays, connections: () => connections, progress, timings }
  }

  it.each(['http', 'protocol', 'protocol-headers'] as const)('reconnects a rejected %s attempt through Core without reusing a closed socket', async kind => {
    const { core, delays, connections, progress, timings } = await fixture(kind)
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'recovery', message: [textPart('Continue work')] })) events.push(event)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(connections()).toBe(2)
    expect(events.filter(event => event.type === 'text_delta').map(event => event.delta).join('')).toBe('Recovered')
    expect(delays).toEqual([kind === 'http' ? 12_000 : kind === 'protocol' ? 3_000 : 60_000])
    expect(progress).toEqual(kind === 'http' ? ['sent', 'connected'] : ['sent', 'connected', 'sent', 'connected'])
    expect(timings.at(-1)).toMatchObject({ transport: 'websocket', first: expect.any(Number), last: expect.any(Number) })
  })

  it('reconnects when the socket closes after submission before any tool or steering activity', async () => {
    const { core, delays, connections, progress } = await fixture('disconnect')
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'recovery', message: [textPart('Continue work')] })) events.push(event)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(connections()).toBe(2)
    expect(delays).toEqual([250])
    expect(progress).toEqual(['sent', 'sent', 'connected'])
  })
})
