// SPDX-License-Identifier: MPL-2.0
import { afterEach } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import type { HarnessSteeringInput } from '@hongbaoshu/harness-core'
import { ResponsesWebSocketTransport } from '../responses-websocket'
import { connectLoopbackResponsesSocket } from './loopback-responses-socket'
import { createResponsesHarnessModel } from '../harness-model'
import { createOpenAICodexHarnessModel } from '../../openai-codex/openai-codex-harness-model'

export function createInteractiveResponsesFixture() {
  const servers: WebSocketServer[] = [], transports: ResponsesWebSocketTransport[] = []
  afterEach(async () => {
    for (const transport of transports.splice(0)) transport.close()
    for (const server of servers.splice(0)) { for (const client of server.clients) client.terminate(); await new Promise<void>(resolve => server.close(() => resolve())) }
  })
  const text = (text: string) => ({ type: 'text' as const, text })
  const jwt = `e30.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'fixture-account' } })).toString('base64url')}.synthetic`
  const context = [{ id: 'project', content: [text('Stable project reference.'), {
    type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png',
      data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' },
  }] }]
  const message = (id: string, value: string) => ({ type: 'message', id, role: 'assistant', status: 'completed', phase: 'commentary', content: [{ type: 'output_text', text: value, annotations: [] }] })
  function send(socket: WebSocket, type: string, response: Record<string, unknown>) { socket.send(JSON.stringify({ type, response, sequence_number: 1 })) }
  const response = (id: string, output: unknown[], status = 'completed', reason?: string) => ({ id, status, output, error: null, incomplete_details: reason ? { reason } : null })
  async function setup(handler: (socket: WebSocket, event: Record<string, unknown>) => void, subscription = false, providerFetch?: typeof fetch, scope: 'session' | 'turn' = 'turn') {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' }); servers.push(server)
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (typeof address === 'string' || !address) throw new Error('Missing test address')
    const frames: Record<string, unknown>[] = []
    server.on('connection', socket => socket.on('message', bytes => { const event = JSON.parse(bytes.toString()) as Record<string, unknown>; frames.push(event); handler(socket, event) }))
    const baseUrl = `http://127.0.0.1:${address.port}/v1`
    const transport = new ResponsesWebSocketTransport(baseUrl, { Authorization: 'Bearer fixture' }, connectLoopbackResponsesSocket, { scope }); transports.push(transport)
    const model = subscription ? createOpenAICodexHarnessModel({
      getConfig: () => ({ provider: 'openai-codex', model: 'gpt-6-astra', baseUrl, providerFetch }),
      resolveCredentials: async () => ({ provider: 'openai-codex', credentialId: 'fixture-account', accountId: 'fixture-account', access: jwt, refresh: 'fixture-refresh', expires: Date.now() + 100_000 }),
      registerAbortController: () => () => {},
      connectResponsesSocket: connectLoopbackResponsesSocket,
    }) : createResponsesHarnessModel({
      getConfig: () => ({ provider: 'openai', model: 'gpt-6-astra', baseUrl }),
      getTransport: () => ({ stream: async (request, options) => transport.stream(request, options) }),
      registerAbortController: () => () => {}, releaseTurn: (sessionId, turnId) => transport.release(sessionId, turnId),
    })
    return { model, frames, transport }
  }
  function steering(input: HarnessSteeringInput = { id: 'correction', message: [text('Focus on engineers.')] }) {
    let sent = false
    return { subscribeSteering: () => () => {}, receiveSteering: () => sent ? [] : (sent = true, [input]) }
  }
  return { servers, transports, jwt, setup, text, context, message, send, response, steering }
}
