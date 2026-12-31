// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../testing/fetch-loopback-server'
import type { ProviderReceiveTiming } from '../protocol/provider-request-manifest-observer'
import http from 'node:http'
import {
  createHarnessCore,
  createInMemoryHarnessStorage,
  type HarnessEvent,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessProviderContinuation,
} from '@hongbaoshu/harness-core'
import { normalizeProviderMessageMetadata } from '@shared/providers/messageMetadata'
import { parseAstraTurnOptions, type AstraTurnOptions } from '@shared/providers/openaiAstra'
import { net } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'

vi.mock('electron', async () => {
  const { createElectronMock } = await import('../../../test-support/electron-mock')
  return createElectronMock({ net: { WebSocket: vi.fn() } }).electronMock
})

const astraExtract = vi.hoisted(() => vi.fn<VideoSource['extract']>(async start => ({
  frames: [{ timestamp_seconds: start, image_url: 'data:image/png;base64,AA==' }],
  audio: { start_seconds: start, audio_url: 'data:audio/wav;base64,AA==' },
})))
const astraSource = vi.hoisted((): VideoSource => ({
  kind: 'video',
  id: 'clip',
  intervals: [{ start: 1, end: 3 }, { start: 4, end: 6 }],
  metadata: { duration_seconds: 20, source_fps: 30, width: 64, height: 48, has_audio: true },
  extract: astraExtract,
}))

vi.mock('../../workspace/media/astra-local-source', () => ({
  prepareAstraToolSource: async (part: { name: string }) => part.name === 'track.wav'
    ? { kind: 'audio', seconds: 1.5, url: 'data:audio/wav;base64,AA==' }
    : { ...astraSource, id: part.name },
  withAstraAttachment: async (_session: string, _id: string, selection: { kind: string }, _signal: AbortSignal,
    use: (input: AstraSource) => Promise<unknown>) => use(selection.kind === 'audio'
    ? { kind: 'audio', seconds: 1.5, url: 'data:audio/wav;base64,AA==' } : astraSource),
}))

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
import { matchingIntervals, projectAstraMedia, type AstraSource, type VideoSource } from './astra-media'
import { withAstraTurn } from './astra-turn'
import { createResponsesHarnessModel } from './harness-model'
import type {
  OpenAIResponsesRequestBody,
  OpenAIResponsesStreamEvent,
} from './index'
import { markResponsesLocalControlEvent } from './local-control-event'
import { OpenAIResponsesProvider } from './provider'
import { buildOpenAIResponsesRequest } from './request'
import { responsesWebSocketHandshakeStatus, ResponsesWebSocketTransport } from './responses-websocket'
import { mapResponsesUsage } from './stream-aggregator'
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

describe('official Astra answer sampling', () => {
  const modelId = 'gpt-6.3-astra'
  const deadline = { type: 'reasoning_deadline', id: 'd1', reason: 'activated', deadline: '2030-01-01T00:00:00Z' }
  const call = { type: 'video_read_call', id: 'v1', call_id: 'read1', video_id: 'clip', execution: 'client',
    start_seconds: 1, end_seconds: 3, frames: { fps: 1, size: { width: 48, height: 32 } }, modalities: ['frames', 'audio'], status: 'completed', compression: 0.05 }
  const message = { id: 'm1', type: 'message', role: 'assistant', status: 'completed', phase: 'final_answer', content: [{ type: 'output_text', text: 'done', annotations: [] }] }
  const user = { role: 'user' as const, content: [textPart('review')] }
  const video: AstraTurnOptions = { media: { index: 0, name: 'clip.mp4', kind: 'video', intervals: astraSource.intervals } }

  it.each(['message', 'function_call_output', 'custom_tool_call_output'] as const)(
    'counts inline images in %s against the strict 512 MiB Astra budget',
    async type => {
      // Reuse one frame string so the simulated replay needs only 1 MiB of payload.
      const image = 'data:image/png;base64,AA=='
      const frame = { timestamp_seconds: 1, image_url: image.padEnd(1024 * 1024, 'A') }
      const frames = Array.from({ length: 511 }, () => frame)
      frames.push({ ...frame, image_url: frame.image_url.slice(0, -image.length) })
      const project = async (image_url: string) => {
        const parts = [{ type: 'input_image' as const, image_url, detail: 'auto' as const }]
        const { input } = await projectAstraMedia([
          type === 'message' ? { type, role: 'user', content: parts } : { type, call_id: 'image', output: parts },
          { ...call, type: 'video_read_call', execution: 'client', status: 'completed', modalities: ['frames'] },
        ], { ...astraSource, extract: async () => ({ frames }) }, new AbortController().signal)
        const result = input.at(-1)
        if (result?.type !== 'video_read_call_output') throw new Error('Expected video read result')
        return typeof result.output === 'string' ? result.output : undefined
      }
      expect(await project('https://example.com/screenshot.png')).toBeUndefined()
      expect(await project(image)).toContain('exceeds the remaining inline media budget')
    },
  )

  function fixture(baseUrl?: string) {
    const bodies: OpenAIResponsesRequestBody[] = []
    let response: Record<string, unknown>
    const model = createResponsesHarnessModel({
      getConfig: () => createTestProviderConfig({ provider: 'openai', model: modelId, baseUrl, credentialIdentity: 'example' }),
      registerAbortController: () => () => {},
      getTransport: () => ({
        async stream(request) {
          bodies.push(request)
          return (async function* () {
            yield { type: 'response.' + response.status, sequence_number: 0, response } as OpenAIResponsesStreamEvent
          })()
        },
      }),
    })
    async function sample(options: AstraTurnOptions | undefined, output: unknown[], continuation?: HarnessProviderContinuation,
      extra: Partial<HarnessModelRequest> = {}, overrides: Record<string, unknown> = {}, resumeFrom?: string) {
      response = { id: 'resp_' + bodies.length, model: modelId, status: 'completed', output, ...overrides }
      const events = await collectModelEvents(withAstraTurn(model, 'msg', options, resumeFrom).stream(createTestHarnessModelRequest({
        modelId,
        sessionId: 's',
        turnId: 't',
        turnStartMessageIndex: 0,
        messages: [user, ...(continuation ? [{ role: 'assistant' as const, content: [], providerContinuation: continuation }] : [])],
        tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} } }],
        reasoning: { enabled: true, effort: 'max' },
        cacheHint: { key: 'k', stablePrefixMessageCount: 0 },
        ...extra,
      })))
      return { events, body: bodies.at(-1), state: events.find(e => e.type === 'provider_continuation')?.continuation }
    }
    return { sample, bodies }
  }

  it('performs the video handoff through the real Core loop and retains no raw media in the transcript', async () => {
    const requests: OpenAIResponsesRequestBody[] = []
    const storage = createInMemoryHarnessStorage()
    const model = createResponsesHarnessModel({
      getConfig: () => createTestProviderConfig({ provider: 'openai', model: modelId }),
      registerAbortController: () => () => {},
      getTransport: () => ({ async stream(body) {
        requests.push(body)
        if (requests.length > 2) throw new Error('unexpected sampling')
        return (async function* () {
          yield { type: 'response.completed', sequence_number: 1, response: { id: 'resp_' + requests.length,
            status: 'completed', model: modelId, output: requests.length === 1 ? [call] : [message] } } as unknown as OpenAIResponsesStreamEvent
        })()
      } }),
    })
    const core = createHarnessCore({ model: withAstraTurn(model, 'msg', parseAstraTurnOptions(video)), storage, tools: [] })
    const events = []
    for await (const event of core.runTurn({ sessionId: 's', turnId: 't', inputMessageId: 'msg', assistantMessageId: 'answer',
      modelId, message: user.content, inputCapacityTokens: 272000, automaticTokenCompaction: false })) events.push(event)
    expect(requests, JSON.stringify(events.at(-1))).toHaveLength(2)
    expect(requests[1].input).toContainEqual(expect.objectContaining({ type: 'video_read_call_output', call_id: 'read1' }))
    const persisted = JSON.stringify(await storage.load('s'))
    expect(persisted).not.toContain('base64')
    expect(persisted).toContain('done')
  })

  it.each([true, false])('preserves mixed call order and immutable versions through the Core loop (edit first = %s)', async editFirst => {
    const requests: OpenAIResponsesRequestBody[] = []
    const storage = createInMemoryHarnessStorage()
    const tool = (name: string, id: string) => ({ type: 'function_call', id: 'fc_' + id, call_id: id, name, arguments: '{}', status: 'completed' })
    const edit = tool('edit', 'edit1')
    const firstRead = { ...call, video_id: 'v1' }
    const script = [
      [tool('media_read', 'open1')],
      editFirst ? [edit, firstRead] : [firstRead, edit],
      [tool('media_read', 'open2')],
      [{ ...call, id: 'v2_call', call_id: 'read2', video_id: 'v2' }],
      [message],
    ]
    let interrupted: OpenAIResponsesRequestBody | undefined
    let edits = 0
    const model = createResponsesHarnessModel({
      getConfig: () => createTestProviderConfig({ provider: 'openai', model: modelId }),
      registerAbortController: () => () => {},
      getTransport: () => ({ async stream(body) {
        if (requests.length === 2 && !interrupted) {
          interrupted = body
          return { async *[Symbol.asyncIterator]() { throw Object.assign(new Error('stream lost'), { status: 503 }) } }
        }
        const output = script[requests.length]
        requests.push(body)
        if (!output) throw new Error('unexpected sampling')
        return (async function* () {
          yield { type: 'response.completed', sequence_number: 0, response: {
            id: 'resp_' + requests.length, status: 'completed', model: modelId, output,
          } } as unknown as OpenAIResponsesStreamEvent
        })()
      } }),
    })
    const inputSchema = { type: 'object' as const, properties: {} }
    const core = createHarnessCore({ model: withAstraTurn(model, 'msg'), storage, runtimeServices: { sleep: async () => {} }, tools: [
      { name: 'media_read', inputSchema, execute: () => ({ status: 'completed', content: [
        textPart('same.mp4'),
        { type: 'file', name: edits ? 'v2' : 'v1', source: { type: 'url', url: 'https://example.invalid/version', mediaType: 'video/mp4' } },
      ] }) },
      { name: 'edit', inputSchema, execute() { edits++; return { status: 'completed', content: [textPart('saved')] } } },
    ] })
    const events = []
    for await (const event of core.runTurn({ sessionId: 's', turnId: 't', inputMessageId: 'msg', assistantMessageId: 'answer',
      modelId, message: user.content, inputCapacityTokens: 272000, automaticTokenCompaction: false })) events.push(event)
    expect(requests, JSON.stringify(events.slice(-3))).toHaveLength(5)
    expect(edits).toBe(1)
    expect(interrupted?.input).toEqual(requests[2].input)
    expect(requests[0].tools).not.toContainEqual(expect.objectContaining({ type: 'video_read' }))
    expect(requests[1].tools).toContainEqual({ type: 'video_read', execution: 'client' })
    expect(requests[1].tools).toContainEqual(expect.objectContaining({ type: 'function', name: 'edit' }))
    const results = [{ type: 'function_call_output', call_id: 'edit1' }, { type: 'video_read_call_output', call_id: 'read1' }]
    const input = requests[2].input
    expect(Array.isArray(input) && input.slice(-2)).toMatchObject(editFirst ? results : results.reverse())
    expect(JSON.stringify(requests[2].input)).not.toContain('v2')
    expect(JSON.stringify(requests[4].input)).toContain('"video_id":"v2"')
    expect(JSON.stringify(requests[4].input)).not.toContain('example.invalid')
    expect(JSON.stringify(await storage.load('s'))).not.toContain('base64')
  })

  it('keeps manual review isolated from local tools and does not reopen historical media without a lease', async () => {
    const { sample } = fixture()
    const local = { type: 'function_call', id: 'f', call_id: 'open', name: 'media_read', arguments: '{}', status: 'completed' }
    expect((await sample(video, [local, call])).events.at(-1)).toMatchObject({ code: 'openai_invalid_media_tool' })
    const messages: HarnessModelRequest['messages'] = [user, {
      role: 'assistant', content: [], toolCalls: [{ id: 'open', name: 'media_read', arguments: {}, argumentsJson: '{}' }],
    }, {
      role: 'tool', toolResult: { callId: 'open', toolName: 'media_read', isError: false, status: 'completed' },
      content: [textPart('audio'), { type: 'file', name: 'track.wav', source: { type: 'url', url: 'https://example.invalid/', mediaType: 'audio/wav' } }],
    }]
    const tools = [{ name: 'media_read', inputSchema: { type: 'object' as const, properties: {} } }]
    const active = await sample(undefined, [message], undefined, { messages, tools })
    expect(JSON.stringify(active.body?.input)).toContain('input_audio')
    expect(active.body?.tools).not.toContainEqual(expect.objectContaining({ type: 'video_read' }))
    for (const extra of [{ messages }, { messages, tools, turnStartMessageIndex: messages.length }]) {
      const closed = await sample(undefined, [message], undefined, extra)
      expect(JSON.stringify(closed.body?.input)).not.toContain('input_audio')
    }
  })

  it('replays metadata and authorized frames and audio, scoped to the issuing turn', async () => {
    const { sample } = fixture()
    const meta = { type: 'video_metadata_call', id: 'v0', call_id: 'meta', execution: 'client', video_id: 'clip' }
    const first = await sample(video, [meta, call])
    expect(first.events.at(-1)).toMatchObject({ type: 'done', nextAction: 'provider_continuation' })
    expect(first.body?.tools).toEqual([{ type: 'video_read', execution: 'client' }])
    expect(JSON.stringify(first.body)).not.toContain('data:video')
    const second = await sample(undefined, [message], first.state)
    expect(Array.isArray(second.body?.input) && second.body.input.slice(-4).map(i => i.type))
      .toEqual(['video_metadata_call', 'video_read_call', 'video_metadata_call_output', 'video_read_call_output'])
    expect(second.body?.input).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'video_metadata_call_output', call_id: 'meta', output: astraSource.metadata }),
      expect.objectContaining({ type: 'video_read_call', compression: 0.05 }),
      expect.objectContaining({ type: 'video_read_call_output', call_id: 'read1', output: expect.objectContaining({ audio: expect.anything(), frames: expect.anything() }) }),
    ]))
    expect(second.events).toContainEqual(expect.objectContaining({ type: 'metadata', metadata: expect.objectContaining({ openaiAudioEstimatedTokens: 40 }) }))
    expect(JSON.stringify(second.state)).not.toContain('base64')
    const later = await sample(undefined, [message], first.state, { turnId: 'later' })
    expect(JSON.stringify(later.body)).not.toContain('video_read')
  })

  it('rejects duplicate native IDs before an ordinary effect can run', async () => {
    const { sample } = fixture()
    const repeated = await sample(video, [call, { ...call, id: 'another' }])
    expect(repeated.events.at(-1)).toMatchObject({ code: 'openai_invalid_video_call' })
    expect(repeated.events.some(event => event.type === 'tool_call')).toBe(false)
  })

  it('appends results after each complete native response including interleaved and trailing reasoning', async () => {
    const { sample } = fixture()
    const reasoning = { type: 'reasoning', id: 'rs_a', encrypted_content: 'opaque', summary: [] }
    const tail = { ...reasoning, id: 'rs_b' }
    const rejected = { ...call, id: 'v2', call_id: 'read2', start_seconds: 0 }
    const meta = { type: 'video_metadata_call', id: 'v3', call_id: 'meta', execution: 'client', video_id: 'clip' }
    const first = await sample(video, [call, reasoning, rejected, tail])
    const second = await sample(video, [meta, { ...call, id: 'v4', call_id: 'read4', start_seconds: 4, end_seconds: 5 }], first.state)
    const third = await sample(video, [message], second.state, {
      messages: [user, ...[first.state, second.state].map(providerContinuation => ({
        role: 'assistant' as const, content: [], providerContinuation,
      }))],
    })
    const input = third.body?.input
    expect(Array.isArray(input) && input.slice(-10)).toMatchObject([
      call, reasoning, rejected, tail,
      { type: 'video_read_call_output', call_id: 'read1', output: { frames: expect.any(Array) } },
      { type: 'video_read_call_output', call_id: 'read2', output: expect.any(String) },
      meta, { type: 'video_read_call', call_id: 'read4' },
      { type: 'video_metadata_call_output', call_id: 'meta' },
      { type: 'video_read_call_output', call_id: 'read4' },
    ])
  })

  it.each([true, false])('sends only ordered results over a live socket and rebuilds them on reconnect (review = %s)', async review => {
    const ordinary = { id: 'local', name: 'read', arguments: {}, argumentsJson: '{}' }
    const output = [
      review ? call : { type: 'function_call', id: 'fc_0', call_id: ordinary.id, name: ordinary.name, arguments: '{}', status: 'completed' },
      { id: 'rs_1', type: 'reasoning', encrypted_content: 'opaque', summary: [] },
      { ...call, id: 'v2', call_id: 'read2', start_seconds: 4, end_seconds: 5 },
    ]
    const { sample } = fixture()
    const tools = ['media_read', 'read'].map(name => ({ name, inputSchema: { type: 'object' as const, properties: {} } }))
    const messages: HarnessModelRequest['messages'] = [user, {
      role: 'assistant', content: [], toolCalls: [{ id: 'open', name: 'media_read', arguments: {}, argumentsJson: '{}' }],
    }, {
      role: 'tool', toolResult: { callId: 'open', toolName: 'media_read', isError: false, status: 'completed' },
      content: [textPart('video'), { type: 'file', name: 'clip', source: { type: 'url', url: 'https://example.invalid/', mediaType: 'video/mp4' } }],
    }]
    const first = review ? await sample(video, output) : await sample(undefined, output, undefined, { messages, tools })
    const second = review ? await sample(video, [message], first.state) : await sample(undefined, [message], undefined, {
      tools, messages: [...messages, { role: 'assistant', content: [], toolCalls: [ordinary], providerContinuation: first.state },
        { role: 'tool', toolResult: { callId: 'local', toolName: 'read', isError: false, status: 'completed' }, content: [textPart('local result')] }],
    })
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw Error('missing loopback address')
    const frames: unknown[] = []
    server.on('connection', socket => socket.on('message', data => {
      frames.push(JSON.parse(data.toString()))
      socket.send(JSON.stringify({ type: 'response.completed', response: {
        id: 'resp_' + frames.length, status: 'completed', output: frames.length === 1 ? output : [message],
      } }))
    }))
    const transport = new ResponsesWebSocketTransport('http://127.0.0.1:' + address.port + '/v1', {}, connectLoopbackResponsesSocket)
    const send = async (body: OpenAIResponsesRequestBody | undefined) => {
      if (!body || !Array.isArray(body.input)) throw Error('missing input')
      for await (const event of transport.stream(body, {
        historyInput: body.input, sessionId: 's', turnId: 't', signal: new AbortController().signal,
      })) expect(event.type).toBe('response.completed')
    }
    try {
      await send(first.body)
      await send(second.body)
      expect(frames[1]).toMatchObject({ previous_response_id: 'resp_1', input: [
        review ? { type: 'video_read_call_output', call_id: 'read1' } : { type: 'function_call_output', call_id: 'local' },
        { type: 'video_read_call_output', call_id: 'read2' },
      ] })
      transport.release('s', 't')
      await send(second.body)
      expect(frames[2]).toMatchObject({ input: second.body?.input })
    } finally {
      transport.close()
      for (const client of server.clients) client.terminate()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  })

  it.each([{ start_seconds: 0 }, { end_seconds: 5 }, { end_seconds: 1 }, { frames: { fps: -1 } },
    { frames: { fps: 1, crop: { x: 63, y: 1, width: 10, height: 1 } } }])('never decodes outside the authorized selection %j', async change => {
    astraExtract.mockClear()
    const { sample } = fixture()
    const first = await sample(video, [{ ...call, ...change }])
    const second = await sample(video, [message], first.state)
    expect(astraExtract).not.toHaveBeenCalled()
    expect(second.body?.input).toContainEqual(expect.objectContaining({ type: 'video_read_call_output', output: expect.any(String) }))
  })

  it('freezes locally matched intervals and never replays search terms as user text', async () => {
    const { sample } = fixture()
    const response = await sample({ media: { index: 0, name: 'clip.mp4', kind: 'transcript', keywords: ['private-query'] } }, [call])
    expect(response.state?.data.astra).toMatchObject({ options: { media: { kind: 'video', intervals: astraSource.intervals } } })
    expect(JSON.stringify([response.body, response.state])).not.toContain('private-query')
  })

  it('rejects a different video identity, malformed intervals and unofficial endpoints', async () => {
    expect(parseAstraTurnOptions({ media: { ...video.media, intervals: [{ start: -1, end: 3 }] } })).toBeUndefined()
    expect((await fixture().sample(video, [{ ...call, video_id: 'other' }])).events.at(-1)).toMatchObject({ code: 'openai_invalid_video_call' })
    const relay = fixture('https://example.invalid/v1')
    expect((await relay.sample(video, [])).events.at(-1)).toMatchObject({ type: 'error' })
    expect(relay.bodies).toHaveLength(0)
  })

  it('matches only local timestamped speech and never selects gaps', () => {
    expect(matchingIntervals({ segments: [{ start: 0, end: 1, text: 'ok' }, { start: 1, end: 2, text: 'no' },
      { start: 2, end: 5, text: 'OK' }] }, ['ok'], 4)).toEqual([{ start: 0, end: 1 }, { start: 2, end: 4 }])
  })

  it('sends native audio and keeps measured usage independent from an estimate', async () => {
    const { body, events } = await fixture().sample({ media: { kind: 'audio', name: 'a.wav', index: 0 } }, [message],
      undefined, {}, { usage: { input_tokens: 90, output_tokens: 2, input_tokens_details: { audio_tokens: 31 } } })
    expect(JSON.stringify(body?.input)).toContain('input_audio')
    expect(body?.tools).toBeUndefined()
    const meta = events.find(e => e.type === 'metadata')?.metadata
    expect(normalizeProviderMessageMetadata(meta)).toMatchObject({ openaiAudioInputTokens: 31, openaiAudioEstimatedTokens: 30 })
    expect(mapResponsesUsage({ input_tokens: 90, input_tokens_details: { audio_tokens: 31 } })).toMatchObject({ inputTokens: 90, audioInputTokens: 31 })
  })

  it('keeps timing items through recovery and never combines persistence with fixed effort', async () => {
    const { sample } = fixture()
    const first = await sample({ persistent: 'start' }, [deadline, message])
    expect(first.body?.reasoning).toEqual({ experimental: { persistent: { deadline: '24h' } } })
    expect(first.body?.tools).toContainEqual({ type: 'clock' })
    expect(first.body?.store).toBe(false)
    const resumed = await sample(undefined, [message], first.state)
    expect(resumed.body?.input).toContainEqual(deadline)
    const recovered = await sample(undefined, [message], first.state, { turnId: 't2' }, {}, 't')
    expect(recovered.body?.tools).toContainEqual({ type: 'clock' })
    const unrelated = await sample(undefined, [message], first.state, { turnId: 't2' }, {}, 'different')
    expect(unrelated.body?.tools).not.toContainEqual({ type: 'clock' })
    expect(resumed.body?.reasoning).not.toHaveProperty('effort')
    expect(resumed.body?.tools).toContainEqual({ type: 'clock' })
    const expired = await sample({ persistent: 'start' }, [deadline], undefined, {}, {
      status: 'incomplete', incomplete_details: { reason: 'reasoning_deadline_exceeded' },
    })
    expect(expired.events.at(-1)).toMatchObject({ nextAction: 'incomplete', outcome: { retryable: false, reason: 'reasoning_deadline_exceeded' } })
    const renewal = await sample({ persistent: 'renew' }, [message], undefined, { turnId: 't2', messages: [
      user, { role: 'assistant', content: [], providerContinuation: expired.state }, user,
    ] })
    expect(renewal.body?.input).toContainEqual({ type: 'configuration_update', reasoning: { experimental: { persistent: { deadline: '24h' } } } })
  })

  it('compares completed requests on the same route and isolates sessions', async () => {
    const { sample } = fixture()
    const first = await sample(undefined, [message])
    expect(first.body?.prompt_cache_options?.comparison_response_id).toBeUndefined()
    const second = await sample(undefined, [message], undefined, {}, { prompt_cache_diagnostics: { type: 'cache_miss', reason: 'input_changed', cache_missed_tokens: 8 } })
    expect(second.body?.prompt_cache_options?.comparison_response_id).toBe('resp_0')
    expect(normalizeProviderMessageMetadata(second.events.find(e => e.type === 'metadata')?.metadata)?.openaiCacheDiagnostics)
      .toEqual({ status: 'cache_miss', reason: 'input_changed', cache_missed_tokens: 8 })
    expect((await sample(undefined, [message], undefined, { sessionId: 'other' })).body?.prompt_cache_options?.comparison_response_id).toBeUndefined()
  })

  it('prewarms the session prefix with generate:false and chains Turn 1 with full external context then Turn 2 deltas', async () => {
    const frames: Array<Record<string, unknown>> = []
    const ctxItem = { role: 'user' as const, content: [{ type: 'input_text' as const, text: '[Context] Window bounds' }] }
    const turn1User = { role: 'user' as const, content: [{ type: 'input_text' as const, text: 'Click button' }] }
    const turn2User = { role: 'user' as const, content: [{ type: 'input_text' as const, text: 'Next step' }] }
    const answer = (id: string) => ({
      type: 'message' as const,
      role: 'assistant' as const,
      id: `msg_${id}`,
      status: 'completed' as const,
      content: [{ type: 'output_text' as const, text: `Done ${id}`, annotations: [] }],
    })
    const transport = new ResponsesWebSocketTransport('https://api.openai.com/v1', { Authorization: 'Bearer sk-test' }, (_url, _headers, observer) => {
      queueMicrotask(() => observer.opened())
      return {
        readyState: 1,
        close() {},
        send(raw: string) {
          const frame = JSON.parse(String(raw)) as Record<string, unknown>
          frames.push(frame)
          if (frame.generate === false) {
            queueMicrotask(() => {
              observer.message(JSON.stringify({ type: 'response.created', response: { id: 'resp_prewarm' } }))
              observer.message(JSON.stringify({ type: 'response.completed', response: { id: 'resp_prewarm', status: 'completed', output: [] } }))
            })
            return
          }
          const idx = frames.length - 1
          const id = `resp_${idx}`
          queueMicrotask(() => {
            observer.message(JSON.stringify({ type: 'response.created', response: { id } }))
            observer.message(JSON.stringify({ type: 'response.completed', response: { id, status: 'completed', output: [answer(id)] } }))
          })
        },
      }
    }, { scope: 'session' })
    try {
      const baseConfig = {
        model: 'gpt-6.1-terra',
        instructions: 'System rules',
        store: false,
        prompt_cache_key: 'session-prewarm-1',
      }
      await transport.prewarm('session-prewarm-1', baseConfig)
      expect(frames).toHaveLength(1)
      expect(frames[0]).toMatchObject({
        type: 'response.create',
        generate: false,
        previous_response_id: null,
        input: [],
        instructions: 'System rules',
      })

      const turn1Full = [ctxItem, turn1User]
      for await (const _ of transport.stream(
        { ...baseConfig, stream: true, input: turn1Full },
        { sessionId: 'session-prewarm-1', turnId: 't1', signal: new AbortController().signal, historyInput: [turn1User] },
      )) { /* drain */ }

      const turn1Answer = answer('resp_1')
      const turn2Full = [ctxItem, turn1User, turn1Answer, turn2User]
      const turn2History = [turn1User, turn1Answer, turn2User]
      for await (const _ of transport.stream(
        { ...baseConfig, stream: true, input: turn2Full },
        { sessionId: 'session-prewarm-1', turnId: 't2', signal: new AbortController().signal, historyInput: turn2History },
      )) { /* drain */ }

      expect(frames).toHaveLength(3)
      expect(frames[1]).toMatchObject({ previous_response_id: 'resp_prewarm', input: turn1Full })
      expect(frames[2]).toMatchObject({ previous_response_id: 'resp_1', input: [turn2User] })
    } finally {
      transport.close()
    }
  })

  it('bridges prewarm -> Turn 1 reasoning effort changes via configuration_update without dropping the chain or duplicating on tool outputs', async () => {
    const ctxItem = { role: 'user' as const, content: [{ type: 'input_text' as const, text: '[Context] Window bounds' }] }
    const turn1User = { role: 'user' as const, content: [{ type: 'input_text' as const, text: 'Click target' }] }
    const toolCall = {
      type: 'function_call' as const,
      id: 'fc_1',
      call_id: 'call_1',
      name: 'act',
      arguments: '{"point":[100,200]}',
    }
    const toolOutput = { type: 'function_call_output' as const, call_id: 'call_1', output: 'ok' }
    const turn1Answer = {
      type: 'message' as const,
      role: 'assistant' as const,
      id: 'msg_2',
      status: 'completed' as const,
      content: [{ type: 'output_text' as const, text: 'Clicked', annotations: [] }],
    }
    const turn2User = { role: 'user' as const, content: [{ type: 'input_text' as const, text: 'Next target' }] }
    const turn2Answer = {
      type: 'message' as const,
      role: 'assistant' as const,
      id: 'msg_3',
      status: 'completed' as const,
      content: [{ type: 'output_text' as const, text: 'Done', annotations: [] }],
    }

    // Case A: prewarm at low -> Turn 1 at medium (tool call) -> Step 2 tool output at medium -> Turn 2 back to low
    let connectCountA = 0
    const framesA: Array<Record<string, unknown>> = []
    const samplesA: Array<{ mode: string; reason: string; prevId?: string }> = []
    const transportA = new ResponsesWebSocketTransport('https://api.openai.com/v1', { Authorization: 'Bearer sk-test' }, (_url, _headers, observer) => {
      connectCountA += 1
      queueMicrotask(() => observer.opened())
      return {
        readyState: 1,
        close() {},
        send(raw: string) {
          const frame = JSON.parse(String(raw)) as Record<string, unknown>
          framesA.push(frame)
          if (frame.generate === false) {
            queueMicrotask(() => {
              observer.message(JSON.stringify({ type: 'response.created', response: { id: 'resp_prewarm' } }))
              observer.message(JSON.stringify({ type: 'response.completed', response: { id: 'resp_prewarm', status: 'completed', output: [] } }))
            })
            return
          }
          const idx = framesA.length - 1
          const id = `resp_${idx}`
          const output = idx === 1 ? [toolCall] : idx === 2 ? [turn1Answer] : [turn2Answer]
          queueMicrotask(() => {
            observer.message(JSON.stringify({ type: 'response.created', response: { id } }))
            observer.message(JSON.stringify({ type: 'response.completed', response: { id, status: 'completed', output } }))
          })
        },
      }
    }, { scope: 'session' })
    const { recordResponseReceipt } = await import('./response-diagnostics')
    const diagnosticJournal = await import('../../harness/runtime-events/diagnostic-journal')
    const diagSpy = vi.spyOn(diagnosticJournal, 'recordDiagnostic').mockImplementation(() => {})
    try {
      const baseConfig = {
        model: 'gpt-6.1-terra',
        instructions: 'System rules',
        store: false,
        prompt_cache_key: 'session-bridge-a',
      }
      await transportA.prewarm('session-bridge-a', {
        ...baseConfig,
        reasoning: { effort: 'low', summary: 'auto' },
      })

      const turn1Full = [ctxItem, turn1User]
      for await (const _ of transportA.stream(
        { ...baseConfig, reasoning: { effort: 'medium', summary: 'auto' }, stream: true, input: turn1Full },
        {
          sessionId: 'session-bridge-a',
          turnId: 't1',
          signal: new AbortController().signal,
          historyInput: [turn1User],
          onWebSocketSample: (sample, prevId) => {
            samplesA.push({ mode: sample.mode, reason: sample.reason, prevId })
            recordResponseReceipt(
              { sessionId: 'session-bridge-a', turnId: 't1', requestId: 'req-bridge-1' },
              sample,
              'completed',
              { responseId: 'resp_1', input_tokens: 15000, output_tokens: 19 },
              undefined,
              false,
              'medium',
            )
          },
        },
      )) { /* drain */ }

      const step2Full = [ctxItem, turn1User, toolCall, toolOutput]
      for await (const _ of transportA.stream(
        { ...baseConfig, reasoning: { effort: 'medium', summary: 'auto' }, stream: true, input: step2Full },
        {
          sessionId: 'session-bridge-a',
          turnId: 't1',
          signal: new AbortController().signal,
          historyInput: [turn1User, toolCall, toolOutput],
          onWebSocketSample: (sample, prevId) => samplesA.push({ mode: sample.mode, reason: sample.reason, prevId }),
        },
      )) { /* drain */ }

      const turn2Full = [ctxItem, turn1User, toolCall, toolOutput, turn1Answer, turn2User]
      for await (const _ of transportA.stream(
        { ...baseConfig, reasoning: { effort: 'low', summary: 'auto' }, stream: true, input: turn2Full },
        {
          sessionId: 'session-bridge-a',
          turnId: 't2',
          signal: new AbortController().signal,
          historyInput: [turn1User, toolCall, toolOutput, turn1Answer, turn2User],
          onWebSocketSample: (sample, prevId) => samplesA.push({ mode: sample.mode, reason: sample.reason, prevId }),
        },
      )) { /* drain */ }

      expect(connectCountA).toBe(1)
      expect(framesA).toHaveLength(4)
      expect(samplesA).toEqual([
        { mode: 'delta', reason: 'matched', prevId: 'resp_prewarm' },
        { mode: 'delta', reason: 'matched', prevId: 'resp_1' },
        { mode: 'delta', reason: 'matched', prevId: 'resp_2' },
      ])
      expect(framesA[1]).toMatchObject({
        previous_response_id: 'resp_prewarm',
        reasoning: { effort: 'low', summary: 'auto' },
        input: [{ type: 'configuration_update', reasoning: { effort: 'medium' } }, ctxItem, turn1User],
      })
      // Step 2 function_call_output must not inject or duplicate configuration_update.
      expect(framesA[2]).toMatchObject({
        previous_response_id: 'resp_1',
        reasoning: { effort: 'low', summary: 'auto' },
        input: [toolOutput],
      })
      expect(framesA[3]).toMatchObject({
        previous_response_id: 'resp_2',
        reasoning: { effort: 'low', summary: 'auto' },
        input: [{ type: 'configuration_update', reasoning: { effort: 'low' } }, turn2User],
      })
      expect(diagSpy).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'response_receipt',
        responseMode: 'delta',
        responseReason: 'matched',
        reasoningEffort: 'medium',
      }))
    } finally {
      diagSpy.mockRestore()
      transportA.close()
    }

    // Case B: prewarm at medium -> Turn 1 lowered to low
    let connectCountB = 0
    const framesB: Array<Record<string, unknown>> = []
    const samplesB: Array<{ mode: string; reason: string; prevId?: string }> = []
    const transportB = new ResponsesWebSocketTransport('https://api.openai.com/v1', { Authorization: 'Bearer sk-test' }, (_url, _headers, observer) => {
      connectCountB += 1
      queueMicrotask(() => observer.opened())
      return {
        readyState: 1,
        close() {},
        send(raw: string) {
          const frame = JSON.parse(String(raw)) as Record<string, unknown>
          framesB.push(frame)
          const id = frame.generate === false ? 'resp_prewarm_b' : 'resp_b1'
          queueMicrotask(() => {
            observer.message(JSON.stringify({ type: 'response.created', response: { id } }))
            observer.message(JSON.stringify({ type: 'response.completed', response: { id, status: 'completed', output: frame.generate === false ? [] : [turn1Answer] } }))
          })
        },
      }
    }, { scope: 'session' })
    try {
      const baseConfig = {
        model: 'gpt-6.1-terra',
        instructions: 'System rules',
        store: false,
        prompt_cache_key: 'session-bridge-b',
      }
      await transportB.prewarm('session-bridge-b', {
        ...baseConfig,
        reasoning: { effort: 'medium', summary: 'auto' },
      })
      for await (const _ of transportB.stream(
        { ...baseConfig, reasoning: { effort: 'low', summary: 'auto' }, stream: true, input: [turn1User] },
        {
          sessionId: 'session-bridge-b',
          turnId: 't1',
          signal: new AbortController().signal,
          historyInput: [turn1User],
          onWebSocketSample: (sample, prevId) => samplesB.push({ mode: sample.mode, reason: sample.reason, prevId }),
        },
      )) { /* drain */ }

      expect(connectCountB).toBe(1)
      expect(framesB).toHaveLength(2)
      expect(samplesB).toEqual([{ mode: 'delta', reason: 'matched', prevId: 'resp_prewarm_b' }])
      expect(framesB[1]).toMatchObject({
        previous_response_id: 'resp_prewarm_b',
        reasoning: { effort: 'medium', summary: 'auto' },
        input: [{ type: 'configuration_update', reasoning: { effort: 'low' } }, turn1User],
      })
    } finally {
      transportB.close()
    }
  })

  it('guards prewarm against stream() race, server rejection, and post-send abort desync', async () => {
    const userItem = { role: 'user' as const, content: [{ type: 'input_text' as const, text: 'Go' }] }
    // 1. Atomic claim race: stream() starts before opened resolves -> prewarm skips generate:false.
    let openSocket!: () => void
    const raceFrames: Array<Record<string, unknown>> = []
    const raceTransport = new ResponsesWebSocketTransport('https://api.openai.com/v1', { Authorization: 'Bearer sk-test' }, (_url, _headers, observer) => {
      openSocket = () => observer.opened()
      return {
        readyState: 1,
        close() {},
        send(raw: string) {
          const frame = JSON.parse(String(raw)) as Record<string, unknown>
          raceFrames.push(frame)
          queueMicrotask(() => {
            observer.message(JSON.stringify({ type: 'response.created', response: { id: 'resp_real' } }))
            observer.message(JSON.stringify({ type: 'response.completed', response: { id: 'resp_real', status: 'completed', output: [] } }))
          })
        },
      }
    }, { scope: 'session' })
    try {
      const prewarmPromise = raceTransport.prewarm('s-race', { model: 'gpt-6.1-terra', store: false })
      const streamPromise = (async () => {
        for await (const _ of raceTransport.stream(
          { model: 'gpt-6.1-terra', store: false, stream: true, input: [userItem] },
          { sessionId: 's-race', turnId: 't1', signal: new AbortController().signal, historyInput: [userItem] },
        )) { /* drain */ }
      })()
      openSocket()
      await Promise.all([prewarmPromise, streamPromise])
      expect(raceFrames).toHaveLength(1)
      expect(raceFrames[0]).not.toHaveProperty('generate')
      expect(raceFrames[0]).toMatchObject({ previous_response_id: null, input: [userItem] })
    } finally {
      raceTransport.close()
    }

    // 2. Server rejection of generate:false leaves the socket clean for full Turn 1.
    const errFrames: Array<Record<string, unknown>> = []
    const errTransport = new ResponsesWebSocketTransport('https://api.openai.com/v1', { Authorization: 'Bearer sk-test' }, (_url, _headers, observer) => {
      queueMicrotask(() => observer.opened())
      return {
        readyState: 1,
        close() {},
        send(raw: string) {
          const frame = JSON.parse(String(raw)) as Record<string, unknown>
          errFrames.push(frame)
          if (frame.generate === false) {
            queueMicrotask(() => observer.message(JSON.stringify({ type: 'error', error: { message: 'unsupported' } })))
            return
          }
          queueMicrotask(() => {
            observer.message(JSON.stringify({ type: 'response.created', response: { id: 'resp_ok' } }))
            observer.message(JSON.stringify({ type: 'response.completed', response: { id: 'resp_ok', status: 'completed', output: [] } }))
          })
        },
      }
    }, { scope: 'session' })
    try {
      await errTransport.prewarm('s-err', { model: 'gpt-6.1-terra', store: false })
      for await (const _ of errTransport.stream(
        { model: 'gpt-6.1-terra', store: false, stream: true, input: [userItem] },
        { sessionId: 's-err', turnId: 't1', signal: new AbortController().signal, historyInput: [userItem] },
      )) { /* drain */ }
      expect(errFrames).toHaveLength(2)
      expect(errFrames[1]).toMatchObject({ previous_response_id: null, input: [userItem] })
    } finally {
      errTransport.close()
    }

    // 3. Post-send abort closes the socket so stream() reconnects cleanly without stale prewarm frames.
    let socketCount = 0
    const abortController = new AbortController()
    const abortTransport = new ResponsesWebSocketTransport('https://api.openai.com/v1', { Authorization: 'Bearer sk-test' }, (_url, _headers, observer) => {
      const idx = ++socketCount
      let closed = false
      queueMicrotask(() => observer.opened())
      return {
        get readyState() { return closed ? 3 : 1 },
        close() { closed = true },
        send(raw: string) {
          const frame = JSON.parse(String(raw)) as Record<string, unknown>
          if (frame.generate === false) {
            queueMicrotask(() => abortController.abort())
            return
          }
          queueMicrotask(() => {
            observer.message(JSON.stringify({ type: 'response.created', response: { id: `resp_sock_${idx}` } }))
            observer.message(JSON.stringify({ type: 'response.completed', response: { id: `resp_sock_${idx}`, status: 'completed', output: [] } }))
          })
        },
      }
    }, { scope: 'session' })
    try {
      await abortTransport.prewarm('s-abort', { model: 'gpt-6.1-terra', store: false }, abortController.signal)
      const ids: string[] = []
      for await (const event of abortTransport.stream(
        { model: 'gpt-6.1-terra', store: false, stream: true, input: [userItem] },
        { sessionId: 's-abort', turnId: 't1', signal: new AbortController().signal, historyInput: [userItem] },
      )) {
        if (event.type === 'response.completed') ids.push(event.response.id)
      }
      expect(socketCount).toBe(2)
      expect(ids).toEqual(['resp_sock_2'])
    } finally {
      abortTransport.close()
    }
  })

  it('captures responsesapi.websocket_timing into ProviderReceiveTiming.engine and honors opt-in timing header', async () => {
    vi.stubEnv('HBS_RESPONSES_INCLUDE_TIMING_METRICS', '1')
    try {
      const seenHeaders: Array<Readonly<Record<string, string>>> = []
      const provider = new OpenAIResponsesProvider(createTestProviderConfig({
        provider: 'openai',
        model: 'gpt-6.1-terra',
        apiKey: 'sk-timing-test',
        baseUrl: 'https://api.openai.com/v1',
      }), {
        connectWebSocket: (_url, headers, observer) => {
          seenHeaders.push(headers)
          queueMicrotask(() => observer.opened())
          return {
            readyState: 1,
            close() {},
            send() {
              queueMicrotask(() => {
                observer.message(JSON.stringify({ type: 'response.created', response: { id: 'resp_t1' } }))
                observer.message(JSON.stringify({
                  type: 'responsesapi.websocket_timing',
                  response_id: 'resp_t1',
                  critical_path: { scope: 'response', num_engine_calls: 1, engine_iapi_total_ms: 1420.4, sampling_and_stream_total_ms: 210.6 },
                  pre_visible_inference: { version: 1, engine_service_ttft_ms: 1180.2, engine_service_sampling_ms: 195.8 },
                }))
                observer.message(JSON.stringify({ type: 'response.completed', response: { id: 'resp_t1', status: 'completed', output: [] } }))
              })
            },
          }
        },
      })
      try {
        provider.prepareSessionTransport('s-timing', 'gpt-6.1-terra')
        expect(seenHeaders[0]?.['x-responsesapi-include-timing-metrics']).toBe('true')
      } finally {
        provider.destroy()
      }

      const observedTimings: Array<ProviderReceiveTiming | undefined> = []
      const transport = new ResponsesWebSocketTransport('https://api.openai.com/v1', {}, (_url, _headers, observer) => {
        queueMicrotask(() => observer.opened())
        return {
          readyState: 1,
          close() {},
          send() {
            queueMicrotask(() => {
              observer.message(JSON.stringify({ type: 'response.created', response: { id: 'resp_t1' } }))
              observer.message(JSON.stringify({
                type: 'responsesapi.websocket_timing',
                response_id: 'resp_t1',
                critical_path: { scope: 'response', num_engine_calls: 1, engine_iapi_total_ms: 1420.4, sampling_and_stream_total_ms: 210.6 },
                pre_visible_inference: { version: 1, engine_service_ttft_ms: 1180.2, engine_service_sampling_ms: 195.8 },
              }))
              observer.message(JSON.stringify({ type: 'response.completed', response: { id: 'resp_t1', status: 'completed', output: [] } }))
            })
          },
        }
      })
      try {
        const input = [{ role: 'user' as const, content: [{ type: 'input_text' as const, text: 'Ping' }] }]
        for await (const _ of transport.stream(
          { model: 'gpt-6.1-terra', store: false, stream: true, input },
          {
            sessionId: 's-timing',
            turnId: 't1',
            signal: new AbortController().signal,
            historyInput: input,
            onTransportProgress: (_phase, timing) => { if (timing) observedTimings.push(timing) },
          },
        )) { /* drain */ }
        expect(observedTimings.at(-1)?.engine).toEqual({
          engineTtftMs: 1210,
          engineGenerationMs: 211,
          engineServiceTtftMs: 1180,
          engineServiceSamplingMs: 196,
        })
      } finally {
        transport.close()
      }

      const { createProviderRequestLifecycle } = await import('../protocol/provider-request-lifecycle')
      const { recordResponseReceipt } = await import('./response-diagnostics')
      const diagnosticJournal = await import('../../harness/runtime-events/diagnostic-journal')
      const recordedTimings: Array<Record<string, unknown>> = []
      const lifecycle = createProviderRequestLifecycle(
        { requestId: 'req-phase', signal: new AbortController().signal },
        { requestId: 'req-phase', modelTurn: 1, attempt: 1 },
        undefined,
        timing => recordedTimings.push(timing as unknown as Record<string, unknown>),
      )!
      lifecycle.manifest('openai-responses')
      const phaseTransport = new ResponsesWebSocketTransport('https://api.openai.com/v1', {}, (_url, _headers, observer) => {
        queueMicrotask(() => observer.opened())
        return {
          readyState: 1,
          close() {},
          send() {
            setTimeout(() => {
              observer.message(JSON.stringify({ type: 'response.created', response: { id: 'resp_phase' } }))
            }, 10)
            setTimeout(() => {
              observer.message(JSON.stringify({ type: 'response.output_item.added', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } }))
            }, 20)
            setTimeout(() => {
              observer.message(JSON.stringify({ type: 'response.output_item.done', output_index: 0, item: { type: 'reasoning', id: 'rs_1', summary: [] } }))
              observer.message(JSON.stringify({ type: 'response.output_item.added', output_index: 1, item: { type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'act', arguments: '' } }))
              observer.message(JSON.stringify({ type: 'response.function_call_arguments.delta', output_index: 1, item_id: 'fc_1', delta: '{"point":[1,2]}' }))
            }, 45)
            setTimeout(() => {
              observer.message(JSON.stringify({
                type: 'responsesapi.websocket_timing',
                response_id: 'resp_phase',
                critical_path: { scope: 'response', num_engine_calls: 1, engine_iapi_total_ms: 40, sampling_and_stream_total_ms: 15 },
              }))
              observer.message(JSON.stringify({
                type: 'response.completed',
                response: {
                  id: 'resp_phase',
                  status: 'completed',
                  output: [],
                  usage: { input_tokens: 100, output_tokens: 43, output_tokens_details: { reasoning_tokens: 24 } },
                },
              }))
            }, 65)
          },
        }
      })
      const diagSpy = vi.spyOn(diagnosticJournal, 'recordDiagnostic').mockImplementation(() => {})
      try {
        const input = [{ role: 'user' as const, content: [{ type: 'input_text' as const, text: 'Click' }] }]
        for await (const event of phaseTransport.stream(
          { model: 'gpt-6.1-terra', store: false, stream: true, input },
          {
            sessionId: 's-phase',
            turnId: 't-phase',
            signal: new AbortController().signal,
            historyInput: input,
            onTransportProgress: lifecycle.transport,
          },
        )) {
          if (event.type === 'response.completed') {
            recordResponseReceipt(
              { sessionId: 's-phase', turnId: 't-phase', requestId: 'req-phase' },
              { connectionId: 'c1', mode: 'full', reason: 'no_previous_response', fullInputItems: 1, sentInputItems: 1 },
              'completed',
              { responseId: 'resp_phase', input_tokens: 100, output_tokens: 43, output_tokens_details: { reasoning_tokens: 24 } },
            )
          }
        }
        lifecycle.close()
        expect(recordedTimings).toHaveLength(1)
        const row = recordedTimings[0]!
        expect(row).toMatchObject({
          protocol: 'openai-responses',
          transport: 'websocket',
          engineTtftMs: 25,
          engineGenerationMs: 15,
        })
        expect(typeof row.localPrepMs).toBe('number')
        expect(typeof row.firstReasoningMs).toBe('number')
        expect(typeof row.reasoningStreamMs).toBe('number')
        expect(typeof row.firstOutputMs).toBe('number')
        expect(typeof row.preOutputWaitMs).toBe('number')
        expect(typeof row.outputStreamMs).toBe('number')
        expect(typeof row.networkAndGatewayMs).toBe('number')
        expect(Number(row.preOutputWaitMs) + Number(row.outputStreamMs)).toBeGreaterThanOrEqual(Number(row.streamMs) - 1)
        expect(Number(row.preOutputWaitMs) + Number(row.outputStreamMs)).toBeLessThanOrEqual(Number(row.streamMs) + 1)
        expect(diagSpy).toHaveBeenCalledWith(expect.objectContaining({
          kind: 'response_receipt',
          responseMode: 'full',
          responseReason: 'no_previous_response',
          receiptOutput: 43,
          reasoningTokens: 24,
        }))
      } finally {
        diagSpy.mockRestore()
        phaseTransport.close()
      }
    } finally {
      vi.unstubAllEnvs()
    }
  })
})
