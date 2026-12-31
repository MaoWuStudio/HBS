// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../testing/fetch-loopback-server'
import http from 'node:http'
import {
  createHarnessCore,
  type HarnessEvent,
  type HarnessFinalOutputContract,
} from '@hongbaoshu/harness-core'
import { describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'

vi.mock('electron', async () => {
  const { createElectronMock } = await import('../../../test-support/electron-mock')
  return createElectronMock({ net: { WebSocket: vi.fn() } }).electronMock
})

import { createOpenAICodexHarnessModel } from '../openai-codex/openai-codex-harness-model'
import {
  createTestProviderConfig,
  textPart,
} from '../test-support'
import { OpenAIResponsesProvider } from './provider'
import { connectLoopbackResponsesSocket } from './test-support/loopback-responses-socket'

describe('oversized WebSocket HTTP fallback integration', () => {
  const jwt = `e30.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'synthetic-account' } })).toString('base64url')}.synthetic`
  const refreshedJwt = `${jwt}-refreshed`
  const routeNames = ['responses', 'ordinary-codex', 'interactive-codex'] as const
  const finalOutput: HarnessFinalOutputContract = {
    name: 'fixture',
    jsonSchema: {
      type: 'object',
      properties: { answer: { type: 'string' } },
      required: ['answer'],
      additionalProperties: false,
    },
  }

  function sampleSse(text: string): string {
    const item = {
      type: 'message', id: 'fixture-message', role: 'assistant', status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    }
    const response = {
      id: 'fixture-response', status: 'completed', output: [item],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    }
    return [
      { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
      { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
      { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
  }

  async function runFallback(
    route: typeof routeNames[number],
    scenario: 307 | 308 | 401 | 429 | 502 | 504 | 'schema' | 'schema-valid' | 'success',
  ) {
    const posts: { headers: http.IncomingHttpHeaders; path: string | undefined }[] = []
    const server = http.createServer(async (request, response) => {
      for await (const _chunk of request) { /* Drain the upload before responding. */ }
      posts.push({ headers: request.headers, path: request.url })
      if (posts.length === 1 && typeof scenario === 'number') {
        if (scenario === 307 || scenario === 308) {
          response.writeHead(scenario, { location: '/redirect-target' })
          response.end()
          return
        }
        response.writeHead(scenario, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'Synthetic rejection.' } }))
        return
      }
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(sampleSse(scenario === 'schema' ? '{"answer":42}' : '{"answer":"ok"}'))
    })
    const sockets = new WebSocketServer({ server })
    let webSocketRequests = 0
    sockets.on('connection', socket => socket.on('message', () => {
      webSocketRequests++
      socket.close(1009, 'Fixture size rejection.')
    }))
    const { port } = await listenOnFetchLoopback(server)
    const url = `http://127.0.0.1:${port}`
    const providerFetch: typeof fetch = (input, init) => globalThis.fetch(input, init)
    const ordinaryCodex = route === 'ordinary-codex'
    let access = jwt
    const provider = route === 'responses' ? new OpenAIResponsesProvider(createTestProviderConfig({
      provider: 'openai', model: 'gpt-6-sol', apiKey: 'synthetic-key', baseUrl: `${url}/v1`, providerFetch,
    }), { connectWebSocket: connectLoopbackResponsesSocket }) : undefined
    const codex = provider ? undefined : createOpenAICodexHarnessModel({
      getConfig: () => createTestProviderConfig({
        provider: 'openai-codex', baseUrl: `${url}/backend-api/codex`, providerFetch,
        model: ordinaryCodex ? 'gpt-5.3-codex' : 'gpt-6-astra',
      }),
      resolveCredentials: async options => {
        if (options?.forceRefresh) access = refreshedJwt
        return {
          provider: 'openai-codex', credentialId: 'synthetic-account', accountId: 'synthetic-account',
          access, refresh: 'synthetic-refresh', expires: Date.now() + 60_000,
        }
      },
      registerAbortController: () => () => {},
      connectResponsesSocket: connectLoopbackResponsesSocket,
    })
    const core = createHarnessCore({ model: provider?.harnessModel ?? codex!, config: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } } })
    const events: HarnessEvent[] = []
    try {
      for await (const event of core.runTurn({
        sessionId: 'size-fallback', message: [textPart('Synthetic request.')],
        automaticTokenCompaction: false,
        ...(route === 'interactive-codex' ? { subscribeSteering: () => () => {}, receiveSteering: () => [] } : {}),
        ...(scenario === 'schema' || scenario === 'schema-valid' ? { finalOutput } : {}),
      })) events.push(event)
      return { posts, webSocketRequests, events }
    } finally {
      provider?.destroy()
      codex?.close()
      for (const socket of sockets.clients) socket.terminate()
      server.closeAllConnections()
      await new Promise<void>(resolve => server.close(() => resolve()))
    }
  }

  describe.each(routeNames)('%s oversized WebSocket fallback', route => {
    it.each([307, 308, 502, 504] as const)('keeps one HTTP POST when the server returns %i', async status => {
      const { posts, webSocketRequests, events } = await runFallback(route, status)

      expect(webSocketRequests).toBe(1)
      expect(posts).toHaveLength(1)
      expect(events.some(event => event.type === 'retry_scheduled')).toBe(false)
      expect(events.at(-1)?.type).toBe('turn_failed')
    })

    it('preserves the retry on explicit upstream rate-limit rejection', async () => {
      const { posts, webSocketRequests, events } = await runFallback(route, 429)

      expect(webSocketRequests).toBe(1)
      expect(posts).toHaveLength(2)
      expect(events.filter(event => event.type === 'retry_scheduled')).toHaveLength(1)
      expect(events.at(-1)?.type).toBe('turn_completed')
    })
  })

  it('retains an accepted Responses schema mismatch without automatically repeating the request', async () => {
    const { posts, events } = await runFallback('responses', 'schema')

    expect(posts).toHaveLength(1)
    expect(events.some(event => event.type === 'retry_scheduled')).toBe(false)
    expect(events.at(-1)?.type).toBe('turn_failed')
  })

  it('returns accepted canonical Responses output with one HTTP POST', async () => {
    const { posts, events } = await runFallback('responses', 'schema-valid')

    expect(posts).toHaveLength(1)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events).toContainEqual(expect.objectContaining({ type: 'final_output', output: expect.objectContaining({ value: { answer: 'ok' } }) }))
  })

  it('keeps subscription identity isolated from API organization and project defaults', async () => {
    vi.stubEnv('OPENAI_ORG_ID', 'synthetic-api-org')
    vi.stubEnv('OPENAI_PROJECT_ID', 'synthetic-api-project')
    try {
      const { events, posts } = await runFallback('interactive-codex', 'success')

      expect(events.at(-1)?.type).toBe('turn_completed')
      expect(posts).toHaveLength(1)
      expect(posts[0]?.headers['chatgpt-account-id']).toBe('synthetic-account')
      expect(posts[0]?.headers['openai-organization']).toBeUndefined()
      expect(posts[0]?.headers['openai-project']).toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it.each(['ordinary-codex', 'interactive-codex'] as const)(
    'refreshes subscription credentials once on an HTTP 401 fallback rejection (%s)',
    async route => {
      const { posts, webSocketRequests, events } = await runFallback(route, 401)

      expect(webSocketRequests).toBe(1)
      expect(posts).toHaveLength(2)
      expect(posts[0]?.headers.authorization).toBe(`Bearer ${jwt}`)
      expect(posts[1]?.headers.authorization).toBe(`Bearer ${refreshedJwt}`)
      expect(events.some(event => event.type === 'retry_scheduled')).toBe(false)
      expect(events.at(-1)?.type).toBe('turn_completed')
    },
  )
})
