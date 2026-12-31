// SPDX-License-Identifier: MPL-2.0
import { createServer, type Server } from 'node:http'
import { WebSocketServer, type WebSocket } from 'ws'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarnessCore, type HarnessModelEvent, type HarnessModelRequest } from '@hongbaoshu/harness-core'
import type { AppConfig } from '../config/config-store'
import type { ProviderOAuthCredentials } from '../providers/auth/provider-oauth'
import type { ProviderConfig } from './types'

const harness = vi.hoisted(() => ({
  useMockFetch: false,
  config: null as AppConfig | null,
  credentials: new Map<string, ProviderOAuthCredentials>(),
  resolveOAuth: vi.fn(),
  select: vi.fn(),
  fetch: vi.fn<typeof fetch>(),
  xaiConfigurations: [] as ProviderConfig[],
  xaiSamples: [] as ProviderConfig[],
  xaiBodies: [] as object[],
  xaiDestroyed: [] as ProviderConfig[],
  xaiSampleCompletion: null as Promise<void> | null,
}))

vi.mock('electron', async () => (await import('../../test-support/electron-mock')).createElectronMock({
  app: { getVersion: () => '0.1.0-test' },
  net: {
    fetch: (...args: Parameters<typeof fetch>) => (
      harness.useMockFetch ? harness.fetch(...args) : globalThis.fetch(...args)
    ),
  },
}).electronMock)
vi.mock('../tools/permissions/session-security-instance', async () => (
  await import('../tools/permissions/test-support/session-security-instance-stub')
).sessionSecurityInstanceModuleStub)
vi.mock('../config/config-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../config/config-store')>(),
  loadConfig: () => harness.config,
  updateConfig: vi.fn(),
}))
vi.mock('../providers/openai-codex/openai-codex-harness-model', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../providers/openai-codex/openai-codex-harness-model')>()
  const { connectLoopbackResponsesSocket } = await import('../providers/openai-responses/test-support/loopback-responses-socket')
  return {
    ...actual,
    createOpenAICodexHarnessModel: (options: Parameters<typeof actual.createOpenAICodexHarnessModel>[0]) =>
      actual.createOpenAICodexHarnessModel({ ...options, connectResponsesSocket: connectLoopbackResponsesSocket }),
  }
})
vi.mock('../providers/xai/xai-responses-provider', async () => {
  const { prepareProviderImageWireRequest } = await import('../providers/assets/provider-image-request-budget')
  return {
    XaiResponsesProvider: class {
      readonly name = 'xai'
      readonly contextHistoryOwnership = 'host_full'
      readonly harnessModel: { stream(request: HarnessModelRequest): AsyncIterable<HarnessModelEvent> }
      constructor(readonly config: ProviderConfig) {
        harness.xaiConfigurations.push(config)
        this.harnessModel = {
          async *stream(request) {
            harness.xaiBodies.push(await prepareProviderImageWireRequest(request, candidate => ({ model: candidate.modelId, messages: candidate.messages })))
            harness.xaiSamples.push(config)
            yield { type: 'text_delta', delta: 'sampled' }
            if (harness.xaiSampleCompletion) await harness.xaiSampleCompletion
            yield { type: 'done', finishReason: 'stop' }
          },
        }
      }
      stop() {}
      destroy() { harness.xaiDestroyed.push(this.config) }
    },
  }
})
vi.mock('../providers/auth/provider-auth-store', () => ({
  loadProviderOAuthCredentials: (_provider: string, id?: string) => (
    id ? harness.credentials.get(id) ?? null : [...harness.credentials.values()][0] ?? null
  ),
  listProviderOAuthCredentials: () => [...harness.credentials.values()],
}))
vi.mock('../providers/auth/provider-oauth-service', () => ({ resolveProviderOAuthCredentials: harness.resolveOAuth }))
vi.mock('../providers/auth/provider-credential-pool-service', () => ({ selectProviderCredential: harness.select }))

import { resolveApiProviderConfig } from '../routing/api-provider-config'
import { streamBoundHarnessCoreTurn } from '../harness/model-adapters/harness-model-adapter'
import { projectHarnessCoreMessagesForRenderer } from '../persistence/database/harness-core-message-renderer-projection'
import { projectHarnessTranscriptToHbsDbMessages } from '../persistence/database/hbs-harness-message-codec'
import { paddedPng } from '../providers/assets/test-support/padded-png'
import { createXaiOAuthFetch } from '../providers/auth/xai-oauth-fetch'
import { listenOnFetchLoopback } from '../providers/testing/fetch-loopback-server'
import { createTestHarnessModelRequest, createTestProviderConfig, textPart, userTextMessage } from '../providers/test-support'
import { ProviderManager } from './provider-manager'
import { OpenAIResponsesProvider } from '../providers/openai-responses/provider'
import { resolveProviderRuntimeConfigIdentity } from '../providers/auth/provider-config-identity'

async function collect<T>(source: AsyncIterable<T>) {
  const events: T[] = []
  for await (const event of source) events.push(event)
  return events
}

describe('Codex cached-WebSocket routing through the HBS Responses transport and manager lease', () => {
  const route = { kind: 'direct_model', backendType: 'native_agent', authOwner: 'host', providerId: 'openai-codex', modelId: 'gpt-5.5' } as const
  const managers: ProviderManager[] = []
  const servers: { server: Server; sockets: WebSocketServer }[] = []
  const token = (id: string, revision = 1) => `e30.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: id }, revision })).toString('base64url')}.signature`
  const send = (socket: WebSocket, frame: object) => socket.send(JSON.stringify(frame))

  function complete(socket: WebSocket, responseId: string, tool = false) {
    const item = tool
      ? { id: 'fc_1', call_id: 'call_1', type: 'function_call', name: 'read', arguments: '{}' }
      : { id: `msg_${responseId}`, type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'finished', annotations: [] }] }
    send(socket, { type: 'response.created', response: { id: responseId } })
    send(socket, { type: 'response.output_item.added', output_index: 0, item: { ...item, ...(tool ? { arguments: '' } : { content: [] }) } })
    if (tool) send(socket, { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{}' })
    else {
      send(socket, { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
      send(socket, { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'finished' })
    }
    send(socket, { type: 'response.output_item.done', output_index: 0, item })
    send(socket, { type: 'response.completed', response: { id: responseId, status: 'completed', model: route.modelId, output: [item], usage: { input_tokens: 10, output_tokens: 2, total_tokens: 12 } } })
  }

  async function providerServer(input: {
    handshake?: (account: string, authorization: string) => number | undefined
    respond: (socket: WebSocket, account: string, request: Record<string, unknown>) => void
    httpRespond?: (request: import('node:http').IncomingMessage, response: import('node:http').ServerResponse) => void
  }) {
    const httpRequests: string[] = []
    const server = createServer((req, res) => {
      httpRequests.push(req.url ?? '')
      if (input.httpRespond) { input.httpRespond(req, res); return }
      res.writeHead(500); res.end('Unexpected HTTP fallback')
    })
    const sockets = new WebSocketServer({ noServer: true })
    const upgrades: { account: string; authorization: string; session: string }[] = []
    const requests: { account: string; body: Record<string, unknown> }[] = []
    server.on('upgrade', (req, socket, head) => {
      const account = String(req.headers['chatgpt-account-id'])
      const authorization = String(req.headers.authorization)
      upgrades.push({ account, authorization, session: String(req.headers['session-id']) })
      const status = input.handshake?.(account, authorization)
      if (status) {
        socket.end(`HTTP/1.1 ${status} Rejected\r\nRetry-After: 17\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)
        return
      }
      sockets.handleUpgrade(req, socket, head, (peer) => {
        peer.on('message', (data) => {
          const body = JSON.parse(data.toString()) as Record<string, unknown>
          requests.push({ account, body })
          input.respond(peer, account, body)
        })
      })
    })
    servers.push({ server, sockets })
    const address = await listenOnFetchLoopback(server)
    harness.config!.providers['openai-codex'].baseUrl = `http://127.0.0.1:${address.port}/codex`
    return { upgrades, requests, httpRequests }
  }

  function configured(sessionId = 'codex-session') {
    const manager = new ProviderManager()
    managers.push(manager)
    manager.configureForExecutionRoute(route, { sessionId, providerConfig: resolveApiProviderConfig(route.providerId, route.modelId, harness.config!, sessionId) })
    const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId, executionRoute: route, model: route.modelId })
    if (!lease.model) throw new Error('Expected raw Codex lease')
    return { model: lease.model, lease, manager }
  }

  const codexRequestOverrides = {
    sessionId: 'codex-session',
    turnId: 'turn',
    modelId: route.modelId,
    messages: [userTextMessage('hello')],
    cacheHint: { key: 'codex-prefix', stablePrefixMessageCount: 0 },
  } as const

  beforeEach(() => {
    vi.clearAllMocks()
    harness.useMockFetch = false
    harness.config = { activeMode: 'api', providers: { 'openai-codex': { authType: 'oauth', activeOAuthCredentialId: 'a', defaultModel: route.modelId, keyRotationMode: 'failover' } } } as AppConfig
    harness.credentials.clear()
    for (const id of ['a', 'b']) harness.credentials.set(id, { provider: 'openai-codex', credentialId: id, accountId: id, access: token(id), refresh: `refresh-${id}`, expires: Date.now() + 3600000 })
    harness.select.mockImplementation((_provider, _config, _session, options?: { exclude?: readonly string[] }) => {
      const id = ['a', 'b'].find(candidate => !options?.exclude?.includes(candidate))
      return { credentialId: id, credentialFingerprint: `material-${id}`, reason: 'sticky' }
    })
    harness.resolveOAuth.mockImplementation(async (_provider, options: { credentialId: string; forceRefresh?: boolean; onUpdated?: (credentials: ProviderOAuthCredentials) => void }) => {
      const credentials = harness.credentials.get(options.credentialId)!
      if (!options.forceRefresh) return credentials
      const refreshed = { ...credentials, access: token(options.credentialId, 2) }
      harness.credentials.set(options.credentialId, refreshed)
      options.onUpdated?.(refreshed)
      return refreshed
    })
  })

  afterEach(async () => {
    for (const manager of managers.splice(0)) manager.destroyAll()
    for (const { server, sockets } of servers.splice(0)) {
      for (const socket of sockets.clients) socket.terminate()
      sockets.close()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })

  it('retains cache/reasoning usage, surfaces socket errors without hidden SDK retries, and recovers after handshake 500', async () => {
    await providerServer({ respond: socket => {
      send(socket, { type: 'response.created', response: { id: 'usage' } })
      send(socket, { type: 'response.completed', response: { id: 'usage', status: 'completed', model: route.modelId, output: [],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15, input_tokens_details: { cached_tokens: 3, cache_write_tokens: 2 }, output_tokens_details: { reasoning_tokens: 4 } } } })
    } })
    const u = configured()
    expect(await collect(u.model.stream(createTestHarnessModelRequest(codexRequestOverrides)))).toContainEqual({
      type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15, cachedInputTokens: 3, cacheWriteInputTokens: 2, reasoningOutputTokens: 4 }, final: true,
    })
    u.lease.release()

    for (const code of ['previous_response_not_found', 'websocket_connection_limit_reached']) {
      const { requests, httpRequests } = await providerServer({ respond: socket => send(socket, { type: 'error', code, message: 'recover through the Host' }) })
      const c = configured()
      expect((await collect(c.model.stream(createTestHarnessModelRequest(codexRequestOverrides)))).at(-1)).toMatchObject({ type: 'error' })
      expect(requests).toHaveLength(1)
      expect(httpRequests).toEqual([])
      c.lease.release()
    }

    let failing = true
    const { httpRequests, requests } = await providerServer({ handshake: () => failing ? 500 : undefined, respond: socket => complete(socket, 'recovered') })
    const h = configured()
    expect((await collect(h.model.stream(createTestHarnessModelRequest(codexRequestOverrides)))).at(-1)).toMatchObject({ type: 'error', code: 'openai_codex_http_500' })
    failing = false
    expect((await collect(h.model.stream(createTestHarnessModelRequest(codexRequestOverrides)))).at(-1)).toMatchObject({ type: 'done' })
    expect(requests).toHaveLength(1)
    expect(httpRequests).toEqual([])
    h.lease.release()
  })

  it.each([
    { type: 'error', code: 'previous_response_not_found', message: 'Previous response not found.' },
    { type: 'error', code: 'websocket_connection_limit_reached', message: 'Connection limit reached.' },
    { type: 'error', message: 'Invalid `previous_response_id`.' },
    { type: 'response.failed', code: 'previous_response_not_found', message: 'Previous response not found.' },
    { type: 'response.failed', message: 'Invalid `previous_response_id`.' },
  ])('recovers $type with $message through Core without re-executing tools', async ({ type, ...rejection }) => {
    const { requests, upgrades, httpRequests } = await providerServer({ respond: socket => {
      if (requests.length === 1) return complete(socket, 'resp_tool', true)
      if (requests.length === 2) {
        const error = { type: 'invalid_request_error', ...rejection }
        return send(socket, type === 'error' ? { type, status: 400, error } : {
          type, status_code: 400, response: { id: 'rejected', status: 'failed', output: [], error },
        })
      }
      complete(socket, 'resp_recovered')
    } })
    const { model, lease } = configured()
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [textPart('saved result')] }))
    const core = createHarnessCore({ model, runtimeServices: { sleep: async () => {} }, tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }] })
    try {
      const events = await collect(core.runTurn({ sessionId: 'codex-session', message: [textPart('Read once')] }))
      expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
      expect(events.filter(event => event.type === 'retry_scheduled')).toHaveLength(1)
      expect(execute).toHaveBeenCalledTimes(1)
      expect(upgrades.map(item => item.account)).toEqual(['a', 'a'])
      expect(requests.map(item => item.body.previous_response_id)).toEqual([null, 'resp_tool', null])
      expect(requests[2].body.input).toEqual([
        expect.objectContaining({ role: 'user' }), expect.objectContaining({ type: 'function_call', call_id: 'call_1' }),
        expect.objectContaining({ type: 'function_call_output', call_id: 'call_1', output: [{ type: 'input_text', text: 'saved result' }] }),
      ])
      expect(httpRequests).toEqual([])
    } finally { lease.release() }
  })

  it.each(['no output', 'repeated rejection', 'prior activity', 'terminal output', 'unrelated error'] as const)(
    'only replays a rejected cross-turn response.failed before activity (%s)', async phase => {
      const { requests, upgrades } = await providerServer({ respond: socket => {
        if (requests.length === 1) return complete(socket, 'resp_first')
        if (requests.length > 2 && phase !== 'repeated rejection') return complete(socket, 'resp_recovered')
        send(socket, { type: 'response.created', response: { id: 'rejected', output: [] } })
        if (phase === 'prior activity') send(socket, { type: 'response.web_search_call.in_progress', output_index: 0, item_id: 'ws_1' })
        const output = phase === 'terminal output' ? [{ id: 'm', type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'partial' }] }] : []
        const code = phase === 'unrelated error' ? 'invalid_parameter' : 'previous_response_not_found'
        send(socket, { type: 'response.failed', status: 400, response: { id: 'rejected', status: 'failed', output, error: { type: 'invalid_request_error', code, message: 'Rejected' } } })
      } })
      const { model, lease } = configured()
      const core = createHarnessCore({ model, runtimeServices: { sleep: async () => {} } })
      const turn = (message: string) => collect(core.runTurn({ sessionId: 'codex-session', message: [textPart(message)] }))
      try {
        expect((await turn('First')).at(-1)?.type).toBe('turn_completed')
        const events = await turn('Second')
        expect(requests[1].body.previous_response_id).toBe('resp_first')
        if (phase === 'no output' || phase === 'repeated rejection') {
          expect(events.at(-1)).toMatchObject(phase === 'repeated rejection' ? { type: 'turn_failed', retryable: false } : { type: 'turn_completed' })
          expect(events.filter(event => event.type === 'retry_scheduled')).toHaveLength(1)
          expect(requests).toHaveLength(3)
          expect(upgrades.map(item => item.account)).toEqual(['a', 'a'])
          expect(requests[2].body).toMatchObject({ previous_response_id: null, input: [{ role: 'user', content: [{ text: 'First' }] }, { role: 'assistant' }, { role: 'user', content: [{ text: 'Second' }] }] })
        } else {
          expect(events.at(-1)).toMatchObject({ type: 'turn_failed', retryable: false })
          expect(requests).toHaveLength(2)
        }
      } finally { lease.release() }
    },
  )

  it('rejects ineligible socket refusals and retries explicit 500, protocol-headers, and pre-activity disconnects', async () => {
    for (const phase of ['full request', 'missing code', 'after output'] as const) {
      const { requests, httpRequests } = await providerServer({ respond(socket) {
        if (phase === 'after output') send(socket, { type: 'response.output_text.delta', delta: 'partial' })
        send(socket, { type: 'error', status: 400, error: phase === 'missing code'
          ? { type: 'invalid_request_error', message: 'Invalid `previous_response_id`.' }
          : { code: phase === 'after output' ? 'websocket_connection_limit_reached' : 'previous_response_not_found' } })
      } })
      const c = configured()
      try {
        expect((await collect(c.model.stream(createTestHarnessModelRequest(codexRequestOverrides)))).at(-1)).toMatchObject({ type: 'error', retryable: false })
        expect(requests).toHaveLength(1)
        expect(httpRequests).toEqual([])
      } finally { c.lease.release() }
    }

    for (const kind of ['500', 'protocol-headers'] as const) {
      let now = Date.now()
      const date = vi.spyOn(Date, 'now').mockImplementation(() => now)
      let attempted = false
      harness.select.mockImplementation((_provider, _config, _session, options) => ({ credentialId: options?.exclude?.includes('a') ? undefined : 'a', reason: 'fixed' }))
      const { upgrades, requests, httpRequests } = await providerServer({
        handshake: () => { if (kind === '500' && !attempted) { attempted = true; return 500 } },
        respond: socket => {
          if (kind === 'protocol-headers' && !attempted) { attempted = true; send(socket, { type: 'error', status: 429, error: { code: 'rate_limit_exceeded', message: 'Wait for reset', headers: { 'Retry-After': '60' } } }); return }
          complete(socket, 'recovered')
        },
        ...(kind === 'protocol-headers' ? {
          httpRespond: (_req, res) => {
            const item = { type: 'message', id: 'http_recovered', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'ok', annotations: [] }] }
            const body = [
              { type: 'response.created', response: { id: 'http_recovered', status: 'in_progress', output: [] } },
              { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
              { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
              { type: 'response.output_item.done', output_index: 0, item },
              { type: 'response.completed', response: { id: 'http_recovered', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
            ].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')
            res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(body)
          },
        } : {}),
      })
      const c = configured()
      const delays: number[] = []
      const core = createHarnessCore({ model: c.model, runtimeServices: { sleep: async delay => { delays.push(delay); now += delay } } })
      const events = await collect(core.runTurn({ sessionId: 'codex-session', message: [textPart('Wait and recover')] }))
      expect(events.at(-1), JSON.stringify(events.at(-1))).toMatchObject({ type: 'turn_completed' })
      expect(delays).toEqual([kind === '500' ? 17_000 : 60_000])
      expect(upgrades.map(item => item.account)).toEqual(kind === '500' ? ['a', 'a'] : ['a'])
      expect(requests).toHaveLength(1)
      expect(httpRequests).toHaveLength(kind === 'protocol-headers' ? 1 : 0)
      c.lease.release(); date.mockRestore()
    }

    // Pre-activity disconnect retries once, then stops after remote execution activity.
    let attempts = 0
    const disc = await providerServer({ respond: socket => {
      attempts += 1
      if (attempts === 1) { socket.close(); return }
      send(socket, { type: 'response.web_search_call.in_progress', item_id: 'ws_1', output_index: 0 })
      socket.close()
    } })
    const d = configured()
    try {
      const events = await collect(createHarnessCore({ model: d.model, runtimeServices: { sleep: vi.fn(async () => {}) } })
        .runTurn({ sessionId: 'codex-session', message: [textPart('Recover before remote execution')] }))
      expect(events.filter(event => event.type === 'retry_scheduled')).toHaveLength(1)
      expect(events.at(-1)).toMatchObject({ type: 'turn_failed', retryable: false })
      expect(disc.upgrades.map(item => item.account)).toEqual(['a', 'a'])
      expect(disc.requests).toHaveLength(2)
      expect(disc.httpRequests).toEqual([])
    } finally { d.lease.release() }
  })

  it.each([401, 402, 429])('uses structured rejected-upgrade %i evidence, refreshing account a before 401 failover', async status => {
    const { upgrades, httpRequests } = await providerServer({ handshake: account => account === 'a' ? status : undefined, respond: socket => complete(socket, 'resp_b') })
    const { model, lease } = configured()
    expect((await collect(model.stream(createTestHarnessModelRequest(codexRequestOverrides)))).at(-1)).toMatchObject({ type: 'done' })
    expect(upgrades.map(upgrade => upgrade.authorization)).toEqual(
      status === 401 ? [`Bearer ${token('a')}`, `Bearer ${token('a', 2)}`, `Bearer ${token('b')}`] : [`Bearer ${token('a')}`, `Bearer ${token('b')}`],
    )
    if (status === 401) {
      expect(harness.resolveOAuth).toHaveBeenCalledWith('openai-codex', expect.objectContaining({ credentialId: 'a', forceRefresh: true, expectedAccess: token('a') }))
      expect(harness.resolveOAuth.mock.calls.filter(call => call[1].forceRefresh)).toHaveLength(1)
    }
    expect(upgrades.at(-1)?.session).not.toBe(upgrades[0].session)
    expect(httpRequests).toEqual([])
    lease.release()
  })

  it('fails over cached-connection sampling after tools without replaying tools or carrying previous_response_id', async () => {
    let samples = 0
    const { upgrades, requests } = await providerServer({ respond: (socket, account) => {
      samples++
      if (samples === 1) return complete(socket, 'resp_a', true)
      if (account === 'a') return send(socket, { type: 'error', status_code: 429, error: { type: 'usage_limit_reached', message: 'exhausted' }, headers: { 'Retry-After': 9 } })
      complete(socket, 'resp_b')
    } })
    const { model, lease } = configured()
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [textPart('completed once')] }))
    const core = createHarnessCore({ model, tools: [{ name: 'read', inputSchema: { type: 'object', properties: {} }, execute }] })
    const chunks = await collect(streamBoundHarnessCoreTurn({ binding: { runtime: core, turnInput: { sessionId: 'codex-session', modelId: route.modelId, message: [textPart('read')] } } }))
    expect(chunks.at(-1)).toMatchObject({ type: 'done' })
    expect(chunks).toContainEqual(expect.objectContaining({ type: 'metadata', meta: expect.objectContaining({ providerCredentialRouting: { provider: 'openai-codex', credentialId: 'b', reason: 'failover' } }) }))
    expect(execute).toHaveBeenCalledOnce()
    expect(requests.map(item => item.account)).toEqual(['a', 'a', 'b'])
    expect(upgrades.map(item => item.account)).toEqual(['a', 'b'])
    expect(requests[1].body.previous_response_id).toBe('resp_a')
    expect(requests[2].body.previous_response_id).toBeNull()
    expect(JSON.stringify(requests[2].body.input)).toContain('completed once')
    const saved = (await core.getSession('codex-session'))!
    expect(saved.messages.map(message => message.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    const rendered = projectHarnessCoreMessagesForRenderer(projectHarnessTranscriptToHbsDbMessages(saved.id, saved.messages))
    expect(JSON.parse(rendered.at(-1)!.metadata!)).toMatchObject({ providerCredentialRouting: { provider: 'openai-codex', credentialId: 'b', reason: 'failover' } })
    lease.release()
  })

  it('refreshes pre-output 401s on WS/SSE, rotates rejected refresh grants, and never reroutes after raw activity or non-numeric errors', async () => {
    // Raw provider activity stops refresh/reroute.
    for (const type of ['response.web_search_call.in_progress', 'response.output_item.added'] as const) {
      const { requests } = await providerServer({ respond: socket => {
        send(socket, { type, output_index: 0, item_id: 'activity', item: { type: 'reasoning', id: 'rs_1', summary: [] } })
        send(socket, { type: 'error', status: 401, error: { message: 'expired' } })
      } })
      const c = configured()
      expect((await collect(createHarnessCore({ model: c.model }).runTurn({ sessionId: 'codex-session', message: [textPart('hello')] }))).at(-1))
        .toMatchObject({ type: 'turn_failed', code: 'openai_codex_http_401', retryable: false })
      expect(requests).toHaveLength(1)
      expect(harness.resolveOAuth.mock.calls.some(call => call[1].forceRefresh)).toBe(false)
      c.lease.release()
    }

    // No HTTP status inferred from text without numeric status.
    const noStatus = await providerServer({ respond: socket => send(socket, { type: 'error', error: { type: 'usage_limit_reached', message: 'HTTP 429 exhausted' } }) })
    const ns = configured()
    expect((await collect(ns.model.stream(createTestHarnessModelRequest(codexRequestOverrides)))).at(-1)).toMatchObject({ type: 'error', code: 'openai_codex_request_failed' })
    expect(noStatus.requests).toHaveLength(1)
    ns.lease.release()

    // Successful 401 refresh stays on same account (both bare error and empty creation ack).
    for (const kind of ['bare', 'error', 'response.failed'] as const) {
      harness.credentials.set('a', { provider: 'openai-codex', credentialId: 'a', accountId: 'a', access: token('a'), refresh: 'refresh-a', expires: Date.now() + 3600000 })
      harness.resolveOAuth.mockClear()
      const { upgrades, requests } = await providerServer({ respond(socket) {
        if (requests.length > 1) return complete(socket, 'refreshed')
        if (kind !== 'bare') send(socket, { type: 'response.created', response: { id: 'pending', output: [] } })
        const error = { code: 'token_expired', message: 'Access expired.' }
        send(socket, kind === 'response.failed'
          ? { type: kind, status_code: 401, response: { id: 'pending', status: 'failed', output: [], error } }
          : { type: 'error', status_code: 401, error })
      } })
      const c = configured()
      expect((await collect(c.model.stream(createTestHarnessModelRequest(codexRequestOverrides)))).at(-1)).toMatchObject({ type: 'done' })
      expect(upgrades.map(u => u.authorization)).toEqual([`Bearer ${token('a')}`, `Bearer ${token('a', 2)}`])
      expect(harness.resolveOAuth.mock.calls.filter(call => call[1].forceRefresh)).toHaveLength(1)
      c.lease.release()
    }

    // SSE 401 refresh before output vs no replay after activity.
    for (const type of ['response.failed', 'error'] as const) {
      harness.credentials.set('a', { provider: 'openai-codex', credentialId: 'a', accountId: 'a', access: token('a'), refresh: 'refresh-a', expires: Date.now() + 3600000 })
      harness.resolveOAuth.mockClear()
      const accounts: string[] = []
      const sseRef = await providerServer({
        handshake: () => 426, respond: () => { throw new Error('unexpected WS request') },
        httpRespond(req, res) {
          accounts.push(String(req.headers['chatgpt-account-id']))
          const error = { code: 'invalid_api_key', message: 'expired' }
          const frames = accounts.length === 1
            ? [{ type: 'response.created', response: { id: 'pending', output: [] } },
              type === 'error' ? { type, status: 401, error } : { type, status_code: 401, response: { id: 'pending', status: 'failed', error, output: [] } }]
            : [{ type: 'response.completed', response: { id: 'fresh', status: 'completed', output: [{ type: 'message', role: 'assistant', id: 'm', content: [{ type: 'output_text', text: 'ok' }] }] } }]
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''))
        },
      })
      const c1 = configured()
      expect((await collect(c1.model.stream(createTestHarnessModelRequest(codexRequestOverrides)))).at(-1)).toMatchObject({ type: 'done' })
      expect(accounts).toEqual(['a', 'a'])
      expect(sseRef.httpRequests).toHaveLength(2)
      c1.lease.release()

      harness.resolveOAuth.mockClear()
      const sseAct = await providerServer({
        handshake: () => 426, respond: () => { throw new Error('unexpected WS request') },
        httpRespond(_req, res) {
          const error = { message: 'expired', code: 'invalid_api_key' }
          const frames = type === 'error'
            ? [{ type: 'response.output_item.added', output_index: 0, item: { type: 'message', id: 'm', content: [] } }, { type, status: 401, error }]
            : [{ type, status_code: 401, response: { id: 'failed', status: 'failed', error, output: [{ type: 'message', role: 'assistant', id: 'm', content: [] }] } }]
          res.writeHead(200, { 'content-type': 'text/event-stream' })
          res.end(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''))
        },
      })
      const c2 = configured()
      expect((await collect(c2.model.stream(createTestHarnessModelRequest(codexRequestOverrides)))).at(-1)).toMatchObject({ type: 'error', retryable: false })
      expect(sseAct.httpRequests).toHaveLength(1)
      expect(harness.resolveOAuth.mock.calls.some(([, options]) => options.forceRefresh)).toBe(false)
      c2.lease.release()
    }

    // Rejected refresh grant rotates to account b (both before sampling and after rejection).
    const baseResolve = harness.resolveOAuth.getMockImplementation()!
    for (const stage of ['before sampling', 'after rejection'] as const) {
      harness.resolveOAuth.mockImplementation(async (provider, options) => {
        if (options.credentialId === 'a' && (stage === 'before sampling' || options.forceRefresh)) {
          throw Object.assign(new Error('Refresh grant rejected'), { status: 401, code: 'invalid_grant' })
        }
        return baseResolve(provider, options)
      })
      const { requests } = await providerServer({ respond(socket, account) {
        if (account === 'a') return send(socket, { type: 'error', status: 401, error: { message: 'expired' } })
        complete(socket, 'recovered')
      } })
      const c = configured()
      expect((await collect(c.model.stream(createTestHarnessModelRequest(codexRequestOverrides)))).at(-1)).toMatchObject({ type: 'done' })
      expect(requests.map(item => item.account)).toEqual(stage === 'before sampling' ? ['b'] : ['a', 'b'])
      c.lease.release()
    }
  })

  it('honors reset deadlines across WS/SSE/HTTP, spend limits, retry delays, retry budgets, and overlapping socket failures', async () => {
    for (const transport of ['websocket', 'sse', 'http'] as const) {
      const now = Math.floor(Date.now() / 1000) * 1000
      const date = vi.spyOn(Date, 'now').mockReturnValue(now)
      const accounts: string[] = []
      const limit = (account: string) => {
        accounts.push(account)
        return { type: 'error', status: 429, error: { type: 'usage_limit_reached', message: 'exhausted', resets_at: now / 1000 + (account === 'a' ? 3600 : 1800) }, headers: { 'Retry-After': '5' } }
      }
      const { requests } = await providerServer({
        handshake: () => transport === 'websocket' ? undefined : 426,
        respond: (socket, account) => send(socket, limit(account)),
        httpRespond(req, res) {
          const frame = limit(String(req.headers['chatgpt-account-id']))
          const isSse = transport === 'sse'
          res.writeHead(isSse ? 200 : 429, { 'content-type': isSse ? 'text/event-stream' : 'application/json' })
          res.end(isSse ? `event: error\ndata: ${JSON.stringify(frame)}\n\n` : JSON.stringify(frame))
        },
      })
      const c = configured()
      try {
        for (const elapsed of [0, 1000]) {
          date.mockReturnValue(now + elapsed)
          expect((await collect(c.model.stream(createTestHarnessModelRequest(codexRequestOverrides)))).at(-1)).toMatchObject({ type: 'error', retryable: true, retryAfterMs: 1800_000 - elapsed })
        }
        expect(accounts).toEqual(['a', 'b'])
        expect(requests).toHaveLength(transport === 'websocket' ? 2 : 0)
      } finally { c.lease.release(); date.mockRestore() }
    }

    // Spend limit stops after trying pool once.
    const spend = await providerServer({ respond: socket => send(socket, { type: 'error', status: 429, error: { type: 'usage_limit_reached', code: 'spend_limit_reached', message: 'Spend limit reached' } }) })
    const sp = configured()
    const spendEvents = await collect(createHarnessCore({ model: sp.model, runtimeServices: { sleep: async () => {} } }).runTurn({ sessionId: 'codex-session', message: [textPart('Hello')] }))
    expect(spendEvents.at(-1)).toMatchObject({ type: 'turn_failed', retryable: false })
    expect(spendEvents.some(event => event.type === 'retry_scheduled')).toBe(false)
    expect(spend.requests.map(item => item.account)).toEqual(['a', 'b'])
    sp.lease.release()

    // Numeric rejection & retry delay from failed response envelope.
    await providerServer({ respond: socket => send(socket, {
      type: 'response.failed', status_code: 503, headers: { 'Retry-After': '7' },
      response: { id: 'failed', status: 'failed', output: [], error: { code: 'busy', message: 'Try later.' } },
    }) })
    const r503 = configured()
    expect((await collect(r503.model.stream(createTestHarnessModelRequest(codexRequestOverrides)))).at(-1)).toMatchObject({ type: 'error', code: 'openai_codex_http_503', retryable: true, retryAfterMs: 7_000 })
    r503.lease.release()

    // Explicit retry budget preserves user history on exhausted WebSocket pool.
    const exhausted = await providerServer({ respond: socket => send(socket, { type: 'error', status: 429, error: { type: 'usage_limit_reached', message: 'exhausted' } }) })
    const ex = configured()
    const exCore = createHarnessCore({ model: ex.model, config: { retry: { maxAttempts: 1 } } })
    const exEvents = await collect(exCore.runTurn({ sessionId: 'codex-session', message: [textPart('keep this pending request')] }))
    expect(exEvents.at(-1)).toMatchObject({ type: 'turn_failed', code: 'openai_codex_http_429', retryable: true })
    expect(exhausted.requests.map(item => item.account)).toEqual(['a', 'b'])
    expect((await exCore.getSession('codex-session'))?.messages[0].content).toEqual([textPart('keep this pending request')])
    ex.lease.release()

    // Overlapping socket failures stay attached to their own request account.
    let finishA: (() => void) | undefined
    await providerServer({ respond: (socket, account) => {
      if (account === 'a') finishA = () => complete(socket, 'resp_a')
      else send(socket, { type: 'error', status: 402, error: { message: 'not funded' } })
    } })
    harness.select.mockImplementation((_provider, _config, session: string | undefined, options?: { exclude?: readonly string[] }) => {
      const id = session === 'other-session' ? 'b' : 'a'
      return { credentialId: options?.exclude?.includes(id) ? undefined : id, credentialFingerprint: `material-${id}`, reason: 'sticky' }
    })
    const first = configured()
    const pending = collect(first.model.stream(createTestHarnessModelRequest(codexRequestOverrides)))
    await vi.waitFor(() => expect(finishA).toBeTypeOf('function'))
    const second = configured('other-session')
    expect((await collect(second.model.stream(createTestHarnessModelRequest({ ...codexRequestOverrides, sessionId: 'other-session' })))).at(-1)).toMatchObject({ type: 'error', code: 'openai_codex_http_402' })
    finishA!()
    expect((await pending).at(-1)).toMatchObject({ type: 'done' })
    first.lease.release()
    second.lease.release()
  })
})

describe('ProviderManager configuration identity and Core session lease reuse', () => {
  it('renews the model lease identity when the Claude resumption budget changes', () => {
    const base = { provider: 'anthropic', model: 'claude-sonnet-5-6' }
    const identity = (anthropicResumptionTokens?: number) =>
      resolveProviderRuntimeConfigIdentity({ ...base, anthropicResumptionTokens })
    expect(identity()).toEqual(resolveProviderRuntimeConfigIdentity(base))
    expect(identity(8000).configRevision).not.toBe(identity().configRevision)
    expect(identity(8000).configRevision).not.toBe(identity(16000).configRevision)
    expect(identity(8000).principalIdentity).toBe(identity().principalIdentity)
  })

  const route = { kind: 'direct_model', backendType: 'native_agent', providerId: 'xai', modelId: 'grok-test', authOwner: 'host' } as const
  const appConfig = { activeMode: 'api', providers: { xai: { authType: 'oauth', defaultModel: 'grok-test' } } } as AppConfig
  let manager: ProviderManager

  const resolvedConfig = (): ProviderConfig => {
    const config = resolveApiProviderConfig('xai', undefined, appConfig)
    if (!config) throw new Error('expected resolved xAI OAuth config')
    return config
  }
  const configure = (config: ProviderConfig, sessionId = 'session-a') => manager.configureForExecutionRoute(route, { sessionId, providerConfig: config })

  beforeEach(() => {
    vi.clearAllMocks()
    harness.useMockFetch = true
    harness.xaiConfigurations.length = 0
    harness.xaiSamples.length = 0
    harness.xaiBodies.length = 0
    harness.xaiDestroyed.length = 0
    harness.xaiSampleCompletion = null
    harness.credentials.clear()
    harness.credentials.set('account-a', { provider: 'xai', credentialId: 'account-a', access: 'access-a', refresh: 'refresh-a', expires: 1_000 })
    harness.select.mockImplementation(() => {
      const first = [...harness.credentials.values()][0]
      return { credentialId: first?.credentialId, reason: 'fixed' }
    })
    manager = new ProviderManager()
  })

  afterEach(() => {
    harness.useMockFetch = false
    manager.destroyAll()
  })

  it('warms only the already bound voice model and does not retain a cleared route', () => {
    const modelId = 'gpt-6.1-sol'
    const prepare = vi.spyOn(OpenAIResponsesProvider.prototype, 'prepareSessionTransport').mockImplementation(() => {})
    try {
      manager.warmVoiceSessionTransport('session-a', modelId)
      manager.configureForExecutionRoute({ ...route, providerId: 'openai', modelId }, {
        sessionId: 'session-a', providerConfig: createTestProviderConfig({ provider: 'openai', apiKey: 'fixture', model: modelId }),
      })
      const identity = manager.getSessionHarnessCoreModelOwnerIdentity('session-a')
      const controller = new AbortController()
      manager.warmVoiceSessionTransport('session-b', modelId)
      manager.warmVoiceSessionTransport('session-a', modelId, AbortSignal.abort())
      manager.warmVoiceSessionTransport('session-a', 'different')
      expect(prepare).not.toHaveBeenCalled()
      manager.warmVoiceSessionTransport('session-a', modelId, controller.signal)
      expect(prepare).toHaveBeenCalledWith('session-a', modelId, controller.signal)
      expect(manager.getSessionHarnessCoreModelOwnerIdentity('session-a')).toBe(identity)
      manager.clearSession('session-a')
      manager.warmVoiceSessionTransport('session-a', modelId)
      expect(prepare).toHaveBeenCalledOnce()
    } finally { prepare.mockRestore() }
  })

  it('warms static single-key credentialRouting routes while keeping failover pools un-warmed', () => {
    const modelId = 'gpt-6.1-terra'
    const prepare = vi.spyOn(OpenAIResponsesProvider.prototype, 'prepareSessionTransport').mockImplementation(() => {})
    const dummyRouting = (staticSingleCredential?: boolean) => ({
      staticSingleCredential,
      select: () => null,
    })
    try {
      manager.configureForExecutionRoute({ ...route, providerId: 'openai', modelId }, {
        sessionId: 'session-single',
        providerConfig: createTestProviderConfig({
          provider: 'openai', apiKey: 'fixture', model: modelId,
          credentialRouting: dummyRouting(true),
        }),
      })
      manager.configureForExecutionRoute({ ...route, providerId: 'openai', modelId }, {
        sessionId: 'session-pool',
        providerConfig: createTestProviderConfig({
          provider: 'openai', apiKey: 'fixture', model: modelId,
          credentialRouting: dummyRouting(false),
        }),
      })
      manager.warmVoiceSessionTransport('session-pool', modelId)
      expect(prepare).not.toHaveBeenCalled()
      manager.warmVoiceSessionTransport('session-single', modelId)
      expect(prepare).toHaveBeenCalledOnce()
      expect(prepare).toHaveBeenCalledWith('session-single', modelId, undefined)
    } finally { prepare.mockRestore() }
  })

  it('separates extended Kimi cache lifetimes from default without changing principals', () => {
    const base = createTestProviderConfig({ provider: 'moonshotai', model: 'kimi-k3.1-pro' })
    const implicit = resolveProviderRuntimeConfigIdentity(base)
    expect(resolveProviderRuntimeConfigIdentity({ ...base, anthropicPromptCacheTtl: '1h' })).toEqual(implicit)
    expect(resolveProviderRuntimeConfigIdentity({ ...base, kimiPromptCacheTtl: '5m' })).toEqual(implicit)
    const extended = resolveProviderRuntimeConfigIdentity({ ...base, kimiPromptCacheTtl: '1h' })
    expect(extended.configRevision).not.toBe(implicit.configRevision)
    expect(extended.principalIdentity).toBe(implicit.principalIdentity)
    expect(resolveProviderRuntimeConfigIdentity({ ...base, kimiMessagesPromptCacheTtl: '5m' })).toEqual(implicit)
    const messages = resolveProviderRuntimeConfigIdentity({ ...base, kimiMessagesPromptCacheTtl: '1h' })
    expect(messages.principalIdentity).toBe(implicit.principalIdentity)
    expect(messages.configRevision).not.toBe(implicit.configRevision)
    expect(messages.configRevision).not.toBe(extended.configRevision)
  })

  it('reuses identical IPC-resolved OAuth configs while isolating changed credentials and distinct custom transports', async () => {
    const first = resolvedConfig()
    expect(() => configure(first)).not.toThrow()
    const identity = manager.getSessionHarnessCoreModelOwnerIdentity('session-a')
    const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: 'session-a', executionRoute: route })
    if (!lease.model) throw new Error(lease.error?.content)
    let completeSample!: () => void
    harness.xaiSampleCompletion = new Promise<void>((resolve) => { completeSample = resolve })
    const stream = lease.model.stream(createTestHarnessModelRequest({
      sessionId: 'session-a', turnId: 'turn-a', modelId: undefined, messages: [], cacheHint: { key: 'test', stablePrefixMessageCount: 0 },
    }))[Symbol.asyncIterator]()
    expect((await stream.next()).value).toEqual({ type: 'text_delta', delta: 'sampled' })
    const pendingSample = stream.next()
    const second = resolvedConfig()
    expect(second.providerFetch).not.toBe(first.providerFetch)
    expect(() => configure(second)).not.toThrow()
    expect(manager.getSessionHarnessCoreModelOwnerIdentity('session-a')).toBe(identity)
    expect(harness.xaiConfigurations).toHaveLength(1)
    expect(() => configure({ ...second, authToken: 'changed-while-streaming' })).toThrow('could not be configured')
    completeSample()
    expect((await pendingSample).value).toEqual({ type: 'done', finishReason: 'stop' })
    expect((await stream.next()).done).toBe(true)
    expect(harness.xaiSamples).toEqual([first])

    // Credential switch isolates another session from the admitted lease.
    harness.credentials.clear()
    harness.credentials.set('account-b', { provider: 'xai', credentialId: 'account-b', access: 'access-b', refresh: 'refresh-b', expires: 1_000 })
    const changed = resolvedConfig()
    expect(() => configure(changed)).toThrow('could not be configured')
    expect(() => configure(changed, 'session-b')).not.toThrow()
    expect(manager.getSessionHarnessCoreModelOwnerIdentity('session-a')).toBe(identity)
    expect(manager.getSessionHarnessCoreModelOwnerIdentity('session-b')).not.toBe(identity)
    lease.release()
    expect(() => configure(changed)).not.toThrow()
    expect(harness.xaiDestroyed).toHaveLength(1)

    // Arbitrary custom transports sharing credentials are not equated.
    const customConfig = { ...resolvedConfig(), providerFetch: vi.fn<typeof fetch>() }
    const countBefore = harness.xaiConfigurations.length
    expect(() => configure(customConfig, 'custom-fetch')).not.toThrow()
    expect(() => configure({ ...customConfig, providerFetch: vi.fn<typeof fetch>() }, 'custom-fetch')).not.toThrow()
    expect(harness.xaiConfigurations).toHaveLength(countBefore + 2)
  })

  it.each(['transport', 'callback', 'token', 'endpoint', 'output budget', 'image body target', 'native image budget', 'structured output enabled', 'structured output disabled'] as const)(
    'keeps a real %s change out of an in-flight owner', (change) => {
      const first = resolvedConfig()
      expect(() => configure(first)).not.toThrow()
      const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: 'session-a', executionRoute: route })
      if (!lease.model) throw new Error(lease.error?.content)
      const changed: ProviderConfig = { ...first }
      if (change === 'transport' || change === 'callback') {
        changed.providerFetch = createXaiOAuthFetch({
          credentialId: 'account-a',
          fetch: change === 'transport' ? vi.fn<typeof fetch>() : undefined,
          onCredentialsUpdated: change === 'callback' ? vi.fn() : first.onOauthCredentialsUpdated,
        })
      }
      if (change === 'token') changed.oauthCredentials = { ...first.oauthCredentials!, access: 'rotated' }
      if (change === 'endpoint') changed.baseUrl = 'https://other.example.test/v1'
      if (change === 'output budget') changed.maxTokens = 4096
      if (change === 'image body target') changed.imageRequestMaxBytes = 8_000
      if (change === 'native image budget') changed.imageRequestMaxBytes = null
      if (change === 'structured output enabled') changed.finalOutputJsonSchemaCapabilityOverride = true
      if (change === 'structured output disabled') changed.finalOutputJsonSchemaCapabilityOverride = false
      expect(() => configure(changed)).toThrow('could not be configured')
      lease.release()
      expect(() => configure(changed)).not.toThrow()
      expect(harness.xaiConfigurations).toHaveLength(2)
      if (change.startsWith('structured output')) {
        expect(harness.xaiConfigurations.at(-1)?.finalOutputJsonSchemaCapabilityOverride).toBe(changed.finalOutputJsonSchemaCapabilityOverride)
      }
    },
  )

  it('passes a caller image-body target through the real session lease and honors a later native override', async () => {
    const original = { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: paddedPng(10_000).toString('base64') } }
    for (const target of [8_000, null]) {
      configure({ ...resolvedConfig(), imageRequestMaxBytes: target })
      const lease = manager.acquireHarnessCoreSessionModelLease({ sessionId: 'session-a', executionRoute: route })
      if (!lease.model) throw new Error(lease.error?.content)
      try {
        const core = createHarnessCore({ model: lease.model })
        const events = await collect(core.runTurn({ sessionId: 'session-a', message: [original] }))
        expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
        const body = JSON.stringify(harness.xaiBodies.at(-1))
        expect(harness.xaiBodies.at(-1)).toHaveProperty('model', 'grok-test')
        if (target === null) expect(body).toContain(original.source.data)
        else {
          expect(Buffer.byteLength(body)).toBeLessThanOrEqual(target)
          expect(events.find(event => event.type === 'model_metadata' && event.metadata.imagePreparation))
            .toMatchObject({ metadata: { imagePreparation: { originalsRetained: true, count: 1 } } })
        }
        expect((await core.getSession('session-a'))?.messages[0]?.content).toEqual([original])
      } finally { lease.release() }
    }
  })
})
