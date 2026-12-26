// SPDX-License-Identifier: MPL-2.0
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import { createHarnessCore, type HarnessEvent, type HarnessSteeringInput, type HarnessTool } from '@hongbaoshu/harness-core'
import { ResponsesWebSocketTransport } from './responses-websocket'
import { connectLoopbackResponsesSocket } from './test-support/loopback-responses-socket'
import { createResponsesHarnessModel } from './harness-model'
import { createOpenAICodexHarnessModel } from '../openai-codex/openai-codex-harness-model'
import { createHbsHarnessInteractionTools } from '../../harness/tool-bindings/interaction-tools'
import * as journal from '../../harness/runtime-events/diagnostic-journal'
import { diagnosticKey, projectDiagnostic } from '../../harness/runtime-events/diagnostic-events'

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
async function run(model: Parameters<typeof createHarnessCore>[0]['model'], tools: HarnessTool[] = [], guide: boolean | HarnessSteeringInput = false) {
  let active = false
  const pending = steering(typeof guide === 'object' ? guide : undefined)
  const core = createHarnessCore({ model, tools })
  const events: HarnessEvent[] = []
  for await (const event of core.runTurn({ sessionId: 'interactive', message: [text('Start work')], context,
    ...(guide ? { subscribeSteering: pending.subscribeSteering, receiveSteering: () => active ? pending.receiveSteering() : [] } : {}),
  })) { events.push(event); if (event.type === 'model_started') active = true }
  return { core, events }
}

describe('Responses async tools and native steering', () => {
  it.each(['before_ack', 'after_ack', 'automatic'] as const)('traces each input across concurrent steering frames and %s', async outcome => {
    const log = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    onTestFinished(() => { log.mockRestore() })
    const frames: number[] = []
    let creates = 0
    const transport = new ResponsesWebSocketTransport('https://example.invalid/v1', {}, (_, _headers, observer) => {
      queueMicrotask(() => observer.opened())
      const emit = (type: string, fields: object) => observer.message(JSON.stringify({ type, ...fields }))
      const disconnect = () => observer.failed(new Error('PRIVATE socket error'), 1006)
      return { readyState: 1, close() {}, send(raw) {
        const frame = JSON.parse(String(raw))
        if (frame.type === 'response.create') {
          creates++
          emit('response.created', { response: { id: 'PRIVATE-parent' } })
          return
        }
        frames.push(Buffer.byteLength(String(raw)))
        if (outcome === 'before_ack' && frames.length === 2) return queueMicrotask(disconnect)
        emit('response.steer.accepted', { steer: { id: 'PRIVATE-' + frames.length, previous_response_id: 'PRIVATE-parent' } })
        if (frames.length < 2) return
        if (outcome === 'after_ack') { setImmediate(disconnect); return }
        emit('response.incomplete', { response: response('PRIVATE-parent', [], 'incomplete', 'steered') })
        emit('response.created', { response: { id: 'PRIVATE-child' } })
        emit('response.completed', { response: response('PRIVATE-child', []) })
      } }
    })
    transports.push(transport)
    const batches = [
      [{ id: 'PRIVATE-one', message: [text('PRIVATE guide')], context }, { id: 'PRIVATE-two', message: [text('PRIVATE next')] }],
      [{ id: 'PRIVATE-three', message: [text('PRIVATE last')] }],
    ]
    const sample = async (requestId: string) => {
      const input = [{ role: 'user' as const, content: 'PRIVATE' }]
      for await (const _event of transport.stream({ model: 'gpt-6-luna', input, store: false, stream: true }, {
        sessionId: 's', turnId: 't', requestId, signal: new AbortController().signal, historyInput: input,
        steering: { subscribe: () => () => {}, receive: async () => batches.shift() ?? [] },
      })) { /* Drain the real transport. */ }
    }
    if (outcome === 'automatic') {
      await sample('first')
      await sample('successor')
    } else await expect(sample('first')).rejects.toMatchObject({ delivery: 'unknown' })
    expect(creates).toBe(1)
    expect(frames).toHaveLength(2)
    const disconnects = log.mock.calls.map(([row]) => row).filter(row => row.kind === 'response_disconnect')
    if (outcome === 'automatic') expect(disconnects).toEqual([])
    else expect(disconnects).toEqual([expect.objectContaining({ closeCode: 1006, response: diagnosticKey('s', 'PRIVATE-parent') })])
    const rows = log.mock.calls.map(([row]) => projectDiagnostic({ ...row, time: 1 })!).filter(row => row.kind === 'steering')
    expect(rows.filter(row => row.steerBytes !== undefined).map(row => row.steerBytes)).toEqual(frames)
    expect(rows.filter(row => row.steerState === 'sent').map(row => row.steerImages)).toEqual([1, 0, 0])
    expect(new Set(rows.map(row => row.steerFrame)).size).toBe(2)
    for (const id of ['one', 'two', 'three']) {
      const trace = rows.filter(row => row.steerInput === diagnosticKey('s', 'PRIVATE-' + id))
      const accepted = outcome !== 'before_ack' || id !== 'three'
      expect(trace.map(row => row.steerState)).toEqual(['sent', ...(accepted ? ['accepted'] : []),
        outcome === 'automatic' ? 'applied' : 'unknown'])
      expect(new Set(trace.map(row => row.steerFrame)).size).toBe(1)
      expect(trace.at(-1)).toMatchObject({ parentResponse: diagnosticKey('s', 'PRIVATE-parent'),
        ...(outcome === 'automatic' ? { response: diagnosticKey('s', 'PRIVATE-child') } : { closeCode: 1006 }) })
      if (accepted) expect(trace.at(-1)?.steerId).toBe(diagnosticKey('s', id === 'three' ? 'PRIVATE-2' : 'PRIVATE-1'))
    }
    expect(JSON.stringify(log.mock.calls)).not.toMatch(/PRIVATE|iVBOR/u)
  })

  it.each(['resume both', 'cancel secondary', 'cancel primary'] as const)('preserves independent pending steering and automatic successors across samples (%s)', async action => {
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    const sockets: Array<{ close: ReturnType<typeof vi.fn>; creates: Array<string | null> }> = []
    const transport = new ResponsesWebSocketTransport('https://api.openai.com/v1', {}, (_url, _headers, observer) => {
      const index = sockets.length
      const id = `r-${index}`
      const socket = { close: vi.fn(), creates: [] as Array<string | null> }
      sockets.push(socket)
      const emit = (type: string, data: Record<string, unknown>) => observer.message(JSON.stringify({ type, ...data }))
      queueMicrotask(() => observer.opened())
      return { readyState: 1, close: socket.close, send(raw) {
        const frame = JSON.parse(String(raw))
        if (frame.type === 'response.create') {
          socket.creates.push(frame.previous_response_id)
          emit('response.created', { response: { id } })
          if (socket.creates.length > 1 || index >= 2) emit('response.completed', { response: response(id, []) })
        } else if (frame.type === 'response.steer') {
          emit('response.steer.accepted', { steer: { id: `s-${index}`, previous_response_id: id } })
          emit('response.completed', { response: response(id, []) })
          if (index === 0) {
            emit('response.steer.pending', { steer: { id: 's-0', previous_response_id: id } })
          } else {
            // The server already started the secondary turn's next response.
            emit('response.created', { response: { id: 'successor' } })
            emit('response.completed', { response: response('successor', []) })
          }
        }
      } }
    }, { scope: 'session' })
    transports.push(transport)
    const sample = async (turnId: string, withSteering = false) => {
      const input = [{ role: 'user' as const, content: turnId }]
      let received = false
      const events = []
      for await (const event of transport.stream({ model: 'gpt-6-astra', input, store: false, stream: true }, {
        sessionId: 'shared', turnId, signal: new AbortController().signal, historyInput: input,
        ...(withSteering ? { steering: {
          subscribe: () => () => {},
          receive: async () => {
            if (received) return []
            received = true
            return [{ id: `input-${turnId}`, message: [text('Correction')] }]
          },
        } } : {}),
      })) events.push(event)
      return events
    }
    for (const turn of ['primary', 'secondary']) {
      expect(await sample(turn, true)).toContainEqual(expect.objectContaining({ type: 'hbs.continuation' }))
    }
    // Both a pending tool result and a queued successor belong to their original sockets.
    vi.advanceTimersByTime(55 * 60_000)
    expect(sockets).toHaveLength(2)
    expect(sockets.every(socket => !socket.close.mock.calls.length)).toBe(true)
    // Core releases a cancelled turn even when it was between samples.
    if (action === 'cancel primary') {
      transport.release('shared', 'primary')
      expect(sockets[0]!.close).toHaveBeenCalledOnce()
      expect(sockets[1]!.close).not.toHaveBeenCalled()
    }
    if (action === 'cancel secondary') {
      transport.release('shared', 'secondary')
    } else {
      expect(await sample('secondary')).toContainEqual(expect.objectContaining({
        type: 'response.completed', response: expect.objectContaining({ id: 'successor' }),
      }))
      expect(sockets[1]!.creates).toEqual([null])
    }
    expect(sockets[1]!.close).toHaveBeenCalledOnce()
    if (action !== 'cancel primary') {
      expect(sockets[0]!.close).not.toHaveBeenCalled()
      expect(await sample('primary')).toContainEqual(expect.objectContaining({ type: 'response.completed' }))
      expect(sockets[0]!.creates).toEqual([null, 'r-0'])
      vi.advanceTimersByTime(5 * 60_000)
      expect(sockets[0]!.close).toHaveBeenCalledOnce()
    }
    expect(sockets).toHaveLength(2)
  })

  it('checks the full ordered prefix when a transport caller supplies independently copied history', async () => {
    const frames: Array<{ previous_response_id: string | null; input: unknown[] }> = []
    const answer = (index: number) => ({ type: 'message' as const, role: 'assistant' as const, id: 'm' + index,
      status: 'completed' as const, content: [{ type: 'output_text' as const, text: 'Answer ' + index, annotations: [] }] })
    const user = (value: string) => ({ role: 'user' as const, content: [{ type: 'input_text' as const, text: value }] })
    const transport = new ResponsesWebSocketTransport('https://api.openai.com/v1', {}, (_url, _headers, observer) => {
      queueMicrotask(() => observer.opened())
      return {
        readyState: 1,
        send(data: string) {
          frames.push(JSON.parse(data))
          const index = frames.length
          queueMicrotask(() => observer.message(JSON.stringify({ type: 'response.completed', response: response('r' + index, [answer(index)]) })))
        },
        close() {},
      }
    }, { scope: 'session' })
    type Item = ReturnType<typeof user> | ReturnType<typeof answer>
    async function sample(input: Item[], history: Item[]) {
      const options = { sessionId: 'copied', turnId: 't', signal: new AbortController().signal, historyInput: structuredClone(history) }
      for await (const _event of transport.stream({ model: 'gpt-6.2-sol', stream: true, store: false, input }, options)) { /* drain */ }
    }
    const equal = user('Identical'), second = user('Second'), next = user('Next')
    try {
      await sample([equal, equal], [equal])
      await sample([equal, equal, answer(1), second], [equal, answer(1), second])
      await sample([equal, answer(1), second, equal, answer(2), next], [equal, answer(1), second, answer(2), next])
      expect(frames.map(frame => frame.previous_response_id)).toEqual([null, 'r1', null])
      expect(frames[1]!.input).toEqual([second])
      expect(frames[2]!.input).toEqual([equal, answer(1), second, equal, answer(2), next])
    } finally { transport.close() }
  })

  it.each([false, true])('keeps equal user and fork items distinct when their anchor moves (subscription=%s)', async subscription => {
    const { model, frames } = await setup((socket, frame) => {
      if (frame.type !== 'response.create') return
      const id = 'reply-' + frames.length
      send(socket, 'response.created', { id })
      send(socket, 'response.completed', response(id, [message('message-' + id, id)]))
    }, subscription, undefined, 'session')
    const core = createHarnessCore({ model })
    const duplicate = '[Harness external context "note"]\nSame content.\n[End Harness external context]\n'
    for (const [index, forkMessageIndex] of [0, 0, 1, 2, 2].entries()) {
      let terminal: HarnessEvent | undefined
      for await (const event of core.runTurn({
        sessionId: 'fork-placement', message: [text(index ? 'Turn ' + index : duplicate)],
        context: [{ id: 'note', metadata: { placement: 'fork_prefix', forkMessageIndex }, content: [text('Same content.')] }],
      })) terminal = event
      expect(terminal?.type).toBe('turn_completed')
    }
    expect(frames.map(frame => frame.previous_response_id)).toEqual([null, 'reply-1', null, null, 'reply-4'])
    expect(frames[1]!.input).toEqual([{ role: 'user', content: [{ type: 'input_text', text: 'Turn 1' }] }])
    const received = frames[3]!.input as Array<Record<string, unknown>>
    const copies = received.flatMap((item, index) =>
      item.role === 'user' && JSON.stringify(item.content) === JSON.stringify([{ type: 'input_text', text: duplicate }]) ? [index] : [])
    expect(copies).toHaveLength(2)
    expect(received.slice(copies[0]! + 1, copies[1])).toMatchObject([{ id: 'message-reply-1' }])
  })

  it('falls back from a rejected subscription create without consuming pending steering, across same-turn sampling routes', async () => {
    const providerFetch = vi.fn<typeof fetch>(async () => new Response(
      `data: ${JSON.stringify({ type: 'response.completed', response: response('http-fallback', [message('done-item', 'HTTP fallback done.')]) })}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    ))
    const { model, frames } = await setup(socket => socket.close(1009, 'fixture size limit'), true, providerFetch)
    const receive = vi.fn(async () => [{ id: 'queued', message: [text('Keep me queued.')] }])
    const request = {
      sessionId: 'subscription', turnId: 'size-fallback', messages: [{ role: 'user' as const, content: [text('Start.')] }],
      tools: [], context: [], cacheHint: { key: 'subscription', stablePrefixMessageCount: 0 },
      signal: new AbortController().signal, steering: { receive, subscribe: () => () => {} },
    }
    const events = []
    try {
      for await (const event of model.stream(request)) events.push(event)
      expect(events).toContainEqual({ type: 'done', finishReason: 'stop' })
      expect(frames.map(frame => frame.type)).toEqual(['response.create'])
      expect(receive).not.toHaveBeenCalled()
      const [url, init] = providerFetch.mock.calls[0]!
      expect(String(url)).toMatch(/\/v1\/codex\/responses$/u)
      expect(new Headers(init?.headers).get('chatgpt-account-id')).toBe('fixture-account')
      expect(JSON.parse(String(init?.body))).toMatchObject({ input: frames[0]?.input, stream: true, store: false })
      for await (const event of model.stream({ ...request, steering: undefined })) events.push(event)
      expect(frames).toHaveLength(1)
      expect(providerFetch).toHaveBeenCalledTimes(2)
    } finally {
      model.releaseTurn?.(request.sessionId, request.turnId)
    }
  })

  it('starts a fresh response when quoted context changes instead of reusing stale server context', async () => {
    let creates = 0, samples = 0
    const { model, frames } = await setup((socket, event) => {
      if (event.type !== 'response.create') return
      const id = `r${++creates}`
      send(socket, 'response.created', { id })
      send(socket, 'response.completed', response(id, creates === 1
        ? [{ type: 'function_call', id: 'fc1', call_id: 'c1', name: 'lookup', arguments: '{}', status: 'completed' }]
        : [message('done', 'Done.')]))
    })
    const { events } = await run({ ...model, async *stream(request) {
      yield* model.stream(++samples === 1 ? request : { ...request,
        context: [{ id: 'project', content: [text('Updated project reference.')] }],
      })
    } }, [{ name: 'lookup', inputSchema: { type: 'object', properties: {} },
      execute: () => ({ status: 'completed', content: [text('Actual result')] }) }])
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(frames).toHaveLength(2)
    expect(frames[1]!.previous_response_id).toBeNull()
    expect(JSON.stringify(frames[1]!.input)).toContain('Updated project reference.')
    expect(JSON.stringify(frames[1]!.input)).not.toContain('Stable project reference.')
    expect(frames[1]!.input).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'function_call_output', call_id: 'c1' })]))
  })

  it.each([false, true])('sends external context once and only tool-result deltas on continuation (subscription=%s)', async subscription => {
    let creates = 0
    const { model, frames } = await setup((socket, event) => {
      if (event.type !== 'response.create') return
      const id = `r${++creates}`
      send(socket, 'response.created', { id })
      send(socket, 'response.completed', response(id, creates <= 2
        ? [{ type: 'function_call', id: `fc${creates}`, call_id: `call${creates}`, name: 'lookup', arguments: '{}', status: 'completed' }]
        : [message('done', 'Done.')]))
    }, subscription)
    const { events } = await run(model, [{ name: 'lookup', async: subscription, inputSchema: { type: 'object', properties: {} },
      execute: () => ({ status: 'completed', content: [text('Actual result')] }) }])
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(frames).toHaveLength(3)
    expect(JSON.stringify(frames[0]!.input)).toContain('Stable project reference.')
    for (let index = 1; index < frames.length; index++) {
      expect(frames[index]).toMatchObject({ previous_response_id: `r${index}` })
      expect(frames[index]!.input).toEqual([expect.objectContaining({ type: 'function_call_output', call_id: `call${index}` })])
    }
  })

  it('sends only the late result after a mixed tool batch on the subscription WebSocket', async () => {
    let releaseSlow!: () => void
    const slowGate = new Promise<void>(resolve => { releaseSlow = resolve })
    let finishSample: (() => void) | undefined
    let samples = 0
    const { model, frames } = await setup((socket, frame) => {
      if (frame.type !== 'response.create') return
      const id = 'reply-' + ++samples
      send(socket, 'response.created', { id })
      if (samples === 1) {
        send(socket, 'response.completed', response(id, [
          { type: 'function_call', id: 'fc-slow', call_id: 'slow', name: 'read_slow', arguments: '{}', async: true, status: 'completed' },
          { type: 'function_call', id: 'fc-fast', call_id: 'fast', name: 'read_fast', arguments: '{}', status: 'completed' },
        ]))
      } else if (samples === 2) {
        finishSample = () => send(socket, 'response.completed', response(id, []))
        releaseSlow()
      } else {
        send(socket, 'response.completed', response(id, [message('final', 'Read both files.')]))
      }
    }, true)
    const core = createHarnessCore({ model, tools: [
      { name: 'read_slow', async: true, concurrency: 'parallel_safe', inputSchema: { type: 'object', properties: {} },
        execute: async () => {
          await slowGate
          return { status: 'completed', content: [text('Slow result')] }
        } },
      { name: 'read_fast', concurrency: 'parallel_safe', inputSchema: { type: 'object', properties: {} },
        execute: () => ({ status: 'completed', content: [text('Fast result')] }) },
    ] })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'mixed-tool-results', message: [text('Read both files.')] })) {
      events.push(event)
      if (event.type === 'tool_result' && event.call.id === 'slow') finishSample?.()
    }
    const terminal = events.at(-1)
    expect(terminal?.type, terminal?.type === 'turn_failed' ? terminal.message : undefined).toBe('turn_completed')
    expect(events.filter(event => event.type === 'tool_result').map(event => event.call.id)).toEqual(['fast', 'slow'])
    expect(frames.map(frame => frame.previous_response_id)).toEqual([null, 'reply-1', 'reply-2'])
    expect(frames[1]?.input).toMatchObject([{ type: 'function_call_output', call_id: 'fast' }])
    expect(frames[2]?.input).toMatchObject([{ type: 'function_call_output', call_id: 'slow' }])
  })

  it.each([false, true])('keeps the WebSocket response chain as tool steps add Hook context (first sample has a hook: %s)', async initialHook => {
    let samples = 0
    const { model, frames } = await setup((socket, event) => {
      if (event.type !== 'response.create') return
      const n = ++samples
      send(socket, 'response.created', { id: `r${n}` })
      send(socket, 'response.completed', response(`r${n}`, n <= 2
        ? [{ type: 'function_call', id: `fc${n}`, call_id: `c${n}`, name: 'lookup', arguments: '{}', status: 'completed' }]
        : [message('answer', 'Done.')]))
    })
    const core = createHarnessCore({ model, tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} },
      execute: () => ({ status: 'completed', content: [text('Actual result')] }) }] })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'hook-socket', message: [text('Read twice.')], lifecycle: {
      beforeModelRequest: ({ session }) => initialHook || samples > 0 ? [{ label: 'Hook', content: [text(`hook-at-step-${samples + 1}`)],
        metadata: { placement: 'model_step', sourceMessageCount: session.messages.length } }] : [],
    } })) events.push(event)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(frames).toHaveLength(3)
    expect(JSON.stringify(frames[0]?.input).includes('hook-at-step-1')).toBe(initialHook)
    for (const n of [1, 2]) {
      expect(frames[n]?.previous_response_id).toBe(`r${n}`)
      const delta = frames[n]!.input as Record<string, unknown>[]
      expect(delta).toHaveLength(2)
      expect(delta[0]).toMatchObject({ type: 'function_call_output', call_id: `c${n}` })
      expect(delta[1]).toMatchObject({ role: 'user' })
      expect(JSON.stringify(delta[1])).toContain(`hook-at-step-${n + 1}`)
    }
  })

  it.each([false, true])('includes a steer received during request preparation in the next socket delta (subscription=%s)', async subscription => {
    let samples = 0
    const pending: HarnessSteeringInput[] = []
    const { model, frames } = await setup((socket, event) => {
      if (event.type !== 'response.create') return
      const id = 'r' + ++samples
      send(socket, 'response.created', { id })
      send(socket, 'response.completed', response(id, samples === 1
        ? [{ type: 'function_call', id: 'fc1', call_id: 'c1', name: 'lookup', arguments: '{}', status: 'completed' }]
        : [message('answer', 'Done.')]))
    }, subscription)
    const core = createHarnessCore({ model, tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {} },
      execute: () => ({ status: 'completed', content: [text('Result')] }) }] })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: 'late-steer', message: [text('Read.')], subscribeSteering: () => () => {},
      receiveSteering: () => pending.splice(0),
      lifecycle: { beforeModelRequest: () => {
        if (samples === 1) pending.push({ id: 'late', message: [text('New instruction')] })
        return []
      } },
    })) events.push(event)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.filter(event => event.type === 'input_accepted')).toHaveLength(1)
    expect(frames.map(frame => frame.type)).toEqual(['response.create', 'response.create'])
    expect(frames[1]).toMatchObject({ previous_response_id: 'r1', input: [
      { type: 'function_call_output', call_id: 'c1' },
      { role: 'user', content: [{ type: 'input_text', text: 'New instruction' }] },
    ] })
  })

  it('accepts subscription connection metadata without projecting it as model output', async () => {
    const { model } = await setup((socket) => {
      socket.send(JSON.stringify({ type: 'codex.rate_limits', plan_type: 'fixture', rate_limits: {} }))
      socket.send(JSON.stringify({ type: 'codex.response.metadata', headers: {} }))
      send(socket, 'response.created', { id: 'r1' })
      send(socket, 'response.completed', response('r1', [message('m1', 'Connected through subscription.')]))
    }, true)
    const { core, events } = await run(model, [{ name: 'ask', async: true, inputSchema: { type: 'object', properties: {} }, execute: () => ({ status: 'completed', content: [] }) }])
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect((await core.getSession('interactive'))?.messages.at(-1)?.content).toEqual([text('Connected through subscription.')])
  })

  it.each([undefined, null])('continues from completed socket items when terminal output is %s', async output => {
    const item = { type: 'function_call', id: 'fc', call_id: 'lookup-1', name: 'lookup',
      arguments: '{}', status: 'completed', created_by: 'actor' }
    let creates = 0
    const { model, frames } = await setup((socket, event) => {
      if (event.type !== 'response.create') return
      const id = 'r' + ++creates
      send(socket, 'response.created', { id })
      if (creates === 1) {
        socket.send(JSON.stringify({ type: 'response.output_item.added', output_index: 0,
          item: { type: 'reasoning', id: 'rs', status: 'in_progress', summary: [], encrypted_content: 'provisional' } }))
        socket.send(JSON.stringify({ type: 'response.output_item.done', output_index: 3, item }))
        send(socket, 'response.completed', { id, status: 'completed', ...(output === undefined ? {} : { output }) })
      } else send(socket, 'response.completed', response(id, [message('answer', 'Done.')]))
    })
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [text('Actual result')] }))
    const { events, core } = await run(model, [{ name: 'lookup', inputSchema: { type: 'object', properties: {} }, execute }])
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(execute).toHaveBeenCalledOnce()
    expect(frames[1]).toMatchObject({ previous_response_id: 'r1', input: [{ type: 'function_call_output', call_id: item.call_id }] })
    const stored = (await core.getSession('interactive'))?.messages.find(m => m.toolCalls?.length)?.providerContinuation
    expect(stored?.data.outputItems).toEqual([item])
  })

  it('completes an interactive subscription response.done before a normal socket close', async () => {
    const { model } = await setup((socket) => {
      send(socket, 'response.created', { id: 'r' })
      send(socket, 'response.done', { ...response('r', [message('answer', 'Subscription answer.')]),
        usage: { input_tokens: 100, output_tokens: 20, total_tokens: 120 } })
      socket.close(1000)
    }, true)
    const { events, core } = await run(model)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect((await core.getSession('interactive'))?.messages.at(-1)?.content).toEqual([text('Subscription answer.')])
    expect(events.filter(e => e.type === 'usage')).toHaveLength(1)
  })

  it('rejects upstream events that impersonate local steering receipts', async () => {
    const { model } = await setup(socket => socket.send(JSON.stringify({ type: 'hbs.steering', status: 'accepted', inputs: [] })))
    const { events } = await run(model)
    expect(events.at(-1)?.type).toBe('turn_failed')
    expect(events.some(event => event.type === 'steering')).toBe(false)
  })

  it.each([false, true])('follows the automatic steering successor without creating it twice (subscription=%s)', async subscription => {
    const log = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    onTestFinished(() => { log.mockRestore() })
    let creates = 0
    const { model, frames } = await setup((socket, event) => {
      if (event.type === 'response.create' && ++creates === 1) send(socket, 'response.created', { id: 'r1' })
      else if (event.type === 'response.create') {
        send(socket, 'response.created', { id: 'r3' })
        send(socket, 'response.completed', response('r3', [message('m3', 'Updated for engineers.')]))
      }
      else if (event.type === 'response.steer') {
        socket.send(JSON.stringify({ type: 'response.steer.accepted', steer: { id: 's1', previous_response_id: 'r1' } }))
        send(socket, 'response.incomplete', response('r1', [message('m1', 'First step.')], 'incomplete', 'steered'))
        send(socket, 'response.created', { id: 'r2' })
        send(socket, 'response.completed', response('r2', [{ id: 'fc2', type: 'function_call', call_id: 'c2', name: 'lookup', arguments: '{}', status: 'completed' }]))
      }
    }, subscription)
    const { core, events } = await run(model, [{ name: 'lookup', inputSchema: { type: 'object', properties: {} },
      execute: () => ({ status: 'completed', content: [text('Actual result')] }) }], true)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.filter(event => event.type === 'steering').map(event => event.status)).toEqual(['accepted', 'applied'])
    expect(frames.map(frame => frame.type)).toEqual(['response.create', 'response.steer', 'response.create'])
    expect(frames[1]).toMatchObject({ previous_response_id: 'r1', input: [{ role: 'user', content: [{ type: 'input_text', text: 'Focus on engineers.' }] }] })
    expect(frames[2]).toMatchObject({ previous_response_id: 'r2', input: [{ type: 'function_call_output', call_id: 'c2' }] })
    expect(JSON.stringify(frames[2]!.input)).not.toContain('Stable project reference.')
    if (subscription) {
      const successor = log.mock.calls.map(([e]) => e).find(e => e.kind === 'response_receipt' && e.responseMode === 'automatic')
      expect(successor).toMatchObject({ protocol: 'openai-codex-responses', parentResponse: diagnosticKey('interactive', 'r1'),
        response: diagnosticKey('interactive', 'r2') })
      expect(successor?.cacheRead).toBeUndefined()
    }
    const session = await core.getSession('interactive')
    expect(session?.messages.map(value => value.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'tool', 'assistant'])
    expect(JSON.stringify(session?.messages.find(value => value.providerContinuation)?.providerContinuation)).toContain('commentary')
  })

  it('preserves separate Terra receipts for the interrupted response and its automatic successor', async () => {
    const log = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    onTestFinished(() => { log.mockRestore() })
    let creates = 0
    const { transport, frames } = await setup((socket, event) => {
      if (event.type === 'response.create' && ++creates === 1) send(socket, 'response.created', { id: 'resp_a' })
      else if (event.type === 'response.steer') {
        socket.send(JSON.stringify({ type: 'response.steer.accepted', steer: { id: 's1', previous_response_id: 'resp_a' } }))
        send(socket, 'response.incomplete', {
          ...response('resp_a', [{ type: 'reasoning', id: 'rs1', summary: [] }], 'incomplete', 'steered'),
          service_tier: 'default',
          prompt_cache_diagnostics: { type: 'unavailable', detail: 'PRIVATE' },
          usage: { input_tokens: 111040, output_tokens: 14, total_tokens: 111054,
            input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0, private_detail: 'PRIVATE',
              cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 0, extra: 'PRIVATE' } },
            output_tokens_details: { reasoning_tokens: 14 }, private_detail: 'PRIVATE' },
        })
        send(socket, 'response.created', { id: 'resp_b' })
        send(socket, 'response.completed', {
          ...response('resp_b', [{ id: 'fc2', type: 'function_call', call_id: 'c2', name: 'lookup', arguments: '{}', status: 'completed' }]),
          service_tier: 'priority', usage: { input_tokens: 111188, output_tokens: 281,
            input_tokens_details: { cached_tokens: 111037, cache_write_tokens: 148 } },
        })
      } else if (event.type === 'response.create') {
        send(socket, 'response.created', { id: 'resp_c' })
        send(socket, 'response.completed', { ...response('resp_c', [message('m3', 'Updated.')]),
          usage: { input_tokens: 114935, output_tokens: 158, input_tokens_details: { cached_tokens: null } } })
      }
    })
    const model = createResponsesHarnessModel({
      getConfig: () => ({ provider: 'openai', model: 'gpt-6.1-terra', apiKey: 'fixture' }),
      getTransport: () => ({ stream: async (body, options) => transport.stream(body, options) }),
      registerAbortController: () => () => {},
    })
    const { core, events } = await run(model, [{ name: 'lookup', inputSchema: { type: 'object', properties: {} },
      execute: () => ({ status: 'completed', content: [text('Result')] }) }], true)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.filter(event => event.type === 'usage')).toHaveLength(3)
    expect(frames.map(frame => frame.type)).toEqual(['response.create', 'response.steer', 'response.create'])
    expect(frames[2]).toMatchObject({ previous_response_id: 'resp_b', prompt_cache_options: { comparison_response_id: 'resp_b' } })
    const session = await core.getSession('interactive')
    const receipts = session!.messages.flatMap(item => item.modelMetadata ?? []).filter(meta => meta.providerNativeUsage)
    expect(receipts).toHaveLength(3)
    expect(receipts[0]).toMatchObject({
      providerTerminalStatus: 'incomplete', openaiCacheDiagnostics: { status: 'unavailable' },
      providerNativeUsage: { responseId: 'resp_a', hostRequestId: expect.any(String), service_tier: 'default',
        incomplete_details: { reason: 'steered' }, input_tokens: 111040, output_tokens: 14, total_tokens: 111054,
        input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0, cache_write_tokens_details: { ttl_30m_tokens: 0, ttl_12h_tokens: 0 } },
        output_tokens_details: { reasoning_tokens: 14 } },
    })
    expect(receipts[1].providerNativeUsage).toMatchObject({ responseId: 'resp_b', previousResponseId: 'resp_a', service_tier: 'priority',
      input_tokens_details: { cached_tokens: 111037, cache_write_tokens: 148 } })
    expect(receipts[1].providerNativeUsage).not.toHaveProperty('comparisonResponseId')
    expect(receipts[2].providerNativeUsage).toMatchObject({ responseId: 'resp_c', previousResponseId: 'resp_b', comparisonResponseId: 'resp_b' })
    expect(receipts[2].providerNativeUsage).not.toHaveProperty('input_tokens_details')
    expect(receipts[2].providerNativeUsage).not.toHaveProperty('service_tier')
    expect(JSON.stringify(receipts)).not.toContain('PRIVATE')
    expect(JSON.stringify(frames)).not.toContain('providerNativeUsage')
    const rows = log.mock.calls.map(([row]) => projectDiagnostic({ ...row, time: 1 })!)
    const usage = rows.filter(row => row.kind === 'response_receipt')
    expect(usage).toHaveLength(3)
    expect(usage[0]).toMatchObject({ receiptInput: 111040, cacheRead: 0, cacheWrite: 0, cacheWrite30m: 0, cacheWrite12h: 0,
      responseMode: 'full', responseStatus: 'incomplete', incompleteReason: 'steered', cacheStatus: 'unavailable' })
    expect(usage[1]).toMatchObject({ receiptInput: 111188, cacheRead: 111037, cacheWrite: 148,
      responseMode: 'automatic', parentResponse: usage[0].response, observedServiceTier: 'priority' })
    expect(usage[1].comparisonResponse).toBeUndefined()
    expect(usage[2]).toMatchObject({ comparisonResponse: usage[1].response, parentResponse: usage[1].response })
    expect(usage[2].cacheRead).toBeUndefined()
    expect(usage[2].cacheWrite).toBeUndefined()
    expect(rows.find(row => row.steerState === 'applied')).toMatchObject({
      parentResponse: usage[0].response, response: usage[1].response, connection: usage[1].connection,
    })
    expect(JSON.stringify(rows)).not.toMatch(/PRIVATE|resp_a|resp_b|resp_c|Focus on/u)
  })

  it('delivers a definitively rejected live steer once after the outstanding tool batch', async () => {
    let creates = 0
    const { model, frames } = await setup((socket, event) => {
      if (event.type === 'response.create') {
        const id = 'r' + ++creates
        send(socket, 'response.created', { id })
        if (creates > 1) send(socket, 'response.completed', response(id, [message('m2', 'Done.')]))
      } else if (event.type === 'response.steer') {
        socket.send(JSON.stringify({ type: 'response.steer.failed', error: { message: 'Cannot steer this sample' } }))
        send(socket, 'response.completed', response('r1', [{ id: 'fc1', type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '{}', status: 'completed' }]))
      }
    }, true)
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [text('Actual result')] }))
    const { core, events } = await run(model, [{ name: 'lookup', inputSchema: { type: 'object', properties: {} }, execute }], true)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.filter(e => e.type === 'input_accepted')).toHaveLength(1)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(frames.map(f => f.type)).toEqual(['response.create', 'response.steer', 'response.create'])
    expect(JSON.stringify(frames[2]!.input)).toContain('Focus on engineers.')
    expect((await core.getSession('interactive'))?.messages.map(m => m.role)).toEqual(['user', 'assistant', 'tool', 'user', 'assistant'])
  })

  it.each(['completed', 'incomplete'])('uses the next create when the accepted steer cannot start its successor (%s)', async terminal => {
    const log = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    onTestFinished(() => { log.mockRestore() })
    let creates = 0
    const { model, frames } = await setup((socket, event) => {
      if (event.type === 'response.create') {
        const id = 'r' + ++creates
        send(socket, 'response.created', { id })
        if (creates > 1) send(socket, 'response.completed', response(id, [message('m' + creates, 'Done.')]))
      } else if (event.type === 'response.steer') {
        socket.send(JSON.stringify({ type: 'response.steer.accepted', steer: { id: 's1' } }))
        send(socket, 'response.' + terminal, response('r1', [message('m1', 'Initial answer.')], terminal, terminal === 'incomplete' ? 'steered' : undefined))
        socket.send(JSON.stringify({ type: 'response.steer.failed', steer: { id: 's1' }, error: { code: 'successor_creation_failed' } }))
      }
    }, true)
    const { events } = await run(model, [], true)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.filter(e => e.type === 'steering').map(e => e.status)).toEqual(['accepted', 'failed'])
    expect(log.mock.calls.filter(([e]) => e.kind === 'steering').map(([e]) => e.steerState)).toEqual(['sent', 'accepted', 'failed'])
    expect(events.filter(e => e.type === 'input_accepted')).toHaveLength(1)
    expect(frames.map(f => f.type)).toEqual(['response.create', 'response.steer', 'response.create'])
    expect(frames[2]).toMatchObject({ input: [expect.objectContaining({ role: 'user', content: [{ type: 'input_text', text: 'Focus on engineers.' }] })] })
  })

  it.each([
    { parts: [text('Focus on engineers.')] },
    { parts: [text('Focus on '), text('engineers.')] },
  ])('returns required tool output without repeating accepted steering for $parts', async ({ parts }) => {
    const log = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(() => {})
    onTestFinished(() => { log.mockRestore() })
    let creates = 0
    const { model, frames } = await setup((socket, event) => {
      if (event.type === 'response.create' && ++creates === 1) send(socket, 'response.created', { id: 'r1' })
      else if (event.type === 'response.steer') {
        socket.send(JSON.stringify({ type: 'response.steer.accepted', steer: { id: 's1', previous_response_id: 'r1' } }))
        send(socket, 'response.completed', response('r1', [{ id: 'fc1', type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '{}', status: 'completed' }]))
        socket.send(JSON.stringify({ type: 'response.steer.pending', steer: { id: 's1', previous_response_id: 'r1' }, required_input: [{ type: 'function_call_output', call_id: 'c1' }] }))
      } else if (event.type === 'response.create') {
        send(socket, 'response.created', { id: 'r2' })
        send(socket, 'response.completed', response('r2', [message('m2', 'Done.')]))
      }
    })
    const { events } = await run(model, [{ name: 'lookup', inputSchema: { type: 'object', properties: {} }, execute: () => ({ status: 'completed', content: [text('Actual result')] }) }], { id: 'correction', message: parts })
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(frames[1]!.input).toEqual([{ role: 'user', content: [{ type: 'input_text', text: 'Focus on engineers.' }] }])
    expect(frames[2]).toMatchObject({ type: 'response.create', previous_response_id: 'r1', input: [{ type: 'function_call_output', call_id: 'c1' }] })
    expect(JSON.stringify(frames[2]!.input)).not.toContain('Focus on engineers')
    expect(log.mock.calls.filter(([e]) => e.kind === 'steering').map(([e]) => e.steerState)).toEqual(['sent', 'accepted', 'pending', 'applied'])
    expect(events.filter(event => event.type === 'steering').map(event => event.status)).toEqual(['accepted', 'applied'])
  })

  it('continues two tool samples after an acknowledged subscription steer with Hook context and a long tool wait', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    onTestFinished(() => { vi.useRealTimers() })
    let creates = 0
    const call = (id: string) => ({ id: 'fc-' + id, type: 'function_call', call_id: id, name: 'lookup', arguments: '{}', status: 'completed' })
    const { model, frames } = await setup((socket, event) => {
      if (event.type === 'response.steer') {
        socket.send(JSON.stringify({ type: 'response.steer.accepted', steer: { id: 's1', previous_response_id: 'r1' } }))
        send(socket, 'response.completed', response('r1', [call('c1')]))
        socket.send(JSON.stringify({ type: 'response.steer.pending', steer: { id: 's1', previous_response_id: 'r1' },
          required_input: [{ type: 'function_call_output', call_id: 'c1' }] }))
        return
      }
      const id = 'r' + ++creates
      send(socket, 'response.created', { id })
      if (creates > 1) send(socket, 'response.completed', response(id, creates === 2 ? [call('c2')] : [message('done', 'Done.')]))
    }, true)
    const { events } = await run(model, [{ name: 'lookup', inputSchema: { type: 'object', properties: {} },
      execute: async () => {
        if (creates === 1) await vi.advanceTimersByTimeAsync(5 * 60_000)
        return { status: 'completed', content: [text('Actual result')] }
      } }], {
      id: 'correction', message: [text('Narrow scope')], context: [{ label: 'Hook', content: [text('Hook guidance')] }],
    })
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.filter(event => event.type === 'steering').map(event => event.status)).toEqual(['accepted', 'applied'])
    expect(JSON.stringify(frames[1].input)).toContain('Hook guidance')
    expect(frames.slice(2)).toMatchObject(['c1', 'c2'].map((callId, i) => ({
      type: 'response.create', previous_response_id: 'r' + (i + 1), input: [{ type: 'function_call_output', call_id: callId }],
    })))
  })

  it.each([
    { parent: 'tool', closeCode: 1000 },
    { parent: 'text', closeCode: 1000 },
    { parent: 'tool', closeCode: 1000, nextClick: 'click' },
    { parent: 'tool', closeCode: 1000, nextClick: 'new-click' },
    { parent: 'missing', closeCode: 1000 },
    { parent: 'hosted', closeCode: 1000 },
    { parent: 'tool', closeCode: 1006 },
    { parent: 'text', closeCode: 1000, incomplete: 'steered' },
    { parent: 'empty', closeCode: 1000, incomplete: 'steered' },
    { parent: 'reasoning', closeCode: 1000, incomplete: 'steered' },
    { parent: 'draft', closeCode: 1000, incomplete: 'steered' },
    { parent: 'draft-no-status', closeCode: 1000, incomplete: 'steered' },
    { parent: 'text', closeCode: 1000, incomplete: 'max_output_tokens' },
  ])('handles a subscription close after steer acceptance %# %o', async ({ parent, closeCode, nextClick, incomplete }) => {
    const call = (name: string) => ({ type: 'function_call', id: 'fc-' + name, call_id: name, name, arguments: '{}', status: 'completed' })
    const sockets = new Set<WebSocket>()
    let creates = 0
    const { model, frames } = await setup((socket, event) => {
      sockets.add(socket)
      if (event.type === 'response.create') {
        const id = 'r' + ++creates
        send(socket, 'response.created', { id })
        if (creates === 1) send(socket, 'response.completed', response(id, [call('click')]))
        if (creates === 3 && nextClick) {
          send(socket, 'response.completed', response(id, [{ ...call(nextClick), name: 'click' }]))
        } else if (creates > 2) send(socket, 'response.completed', response(id, [message('answer', 'Continued.')]))
      } else if (event.type === 'response.steer') {
        socket.send(JSON.stringify({ type: 'response.steer.accepted', steer: { id: 's1', previous_response_id: 'r2' } }))
        if (incomplete) {
          const output: unknown[] = []
          if (parent === 'text') output.push({ ...message('update', 'Clicked.'), status: 'incomplete' })
          if (parent === 'reasoning') output.push({ type: 'reasoning', id: 'rs1', summary: [] })
          if (parent === 'draft') {
            const item = { ...call('observe'), call_id: 'draft-observe', status: 'in_progress', arguments: '' }
            const delta = '{"target":"draft-fragment'
            socket.send(JSON.stringify({ type: 'response.output_item.added', output_index: 0, item }))
            socket.send(JSON.stringify({ type: 'response.function_call_arguments.delta', item_id: item.id, output_index: 0, delta }))
            output.push({ ...item, arguments: delta })
          }
          if (parent === 'draft-no-status') {
            output.push({ type: 'function_call', id: 'fc-observe', call_id: 'draft-observe', name: 'observe', arguments: '{}' })
          }
          send(socket, 'response.incomplete', response('r2', output, 'incomplete', incomplete))
        } else if (parent !== 'missing') {
          const output = parent === 'tool' ? call('observe') : message('update', 'Clicked.')
          const hosted = parent === 'hosted' ? [{ type: 'web_search_call', id: 'search', status: 'completed' }] : []
          send(socket, 'response.completed', response('r2', [...hosted, output]))
        }
        // No steer.pending, steer.failed or successor response before disconnect.
        if (closeCode === 1006) {
          // Confirm receipt of the preceding frames before dropping the connection.
          socket.once('pong', () => socket.terminate())
          socket.ping()
        } else socket.close(closeCode)
      }
    }, true)
    const click = vi.fn(() => ({ status: 'completed' as const, content: [text('Clicked once.')] }))
    const observe = vi.fn(() => ({ status: 'completed' as const, content: [text('Observed once.')] }))
    const core = createHarnessCore({ model, tools: [
      { name: 'click', inputSchema: { type: 'object', properties: {} }, execute: click },
      { name: 'observe', inputSchema: { type: 'object', properties: {} }, execute: observe },
    ] })
    const correction = { id: 'voice-correction', message: [text('Explain as you go.'), context[0].content[1]] }
    const pending = steering(correction)
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: 'interactive', message: [text('Start work')], subscribeSteering: pending.subscribeSteering,
      receiveSteering: () => creates === 2 ? pending.receiveSteering() : [],
    })) events.push(event)
    expect(click).toHaveBeenCalledTimes(nextClick === 'new-click' ? 2 : 1)
    expect((await core.getSession('interactive'))?.messages.filter(m => m.id === correction.id))
      .toMatchObject([{ content: correction.message }])
    if (parent === 'missing' || parent === 'hosted' || closeCode === 1006 || incomplete === 'max_output_tokens') {
      expect(events.at(-1)).toMatchObject(parent === 'hosted'
        ? { type: 'turn_completed', outcome: { status: 'incomplete', reason: 'provider_activity_interrupted' } }
        : { type: 'turn_failed', code: 'openai_websocket_delivery_unknown', retryable: false })
      expect(frames.map(f => f.type)).toEqual(['response.create', 'response.create', 'response.steer'])
      expect(observe).not.toHaveBeenCalled()
      return
    }
    expect(events.filter(event => event.type === 'input_accepted')).toMatchObject([{ inputMessage: { id: correction.id } }])
    const statuses = events.filter(event => event.type === 'steering').map(event => event.status)
    expect(statuses).not.toContain('unknown')
    expect(statuses).not.toContain('failed')
    if (nextClick === 'click') {
      expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'duplicate_tool_call_id', retryable: false })
    } else expect(events.at(-1)?.type).toBe('turn_completed')
    expect(sockets.size).toBe(2)
    expect(frames.map(f => f.type)).toEqual([
      'response.create', 'response.create', 'response.steer', 'response.create',
      ...(nextClick === 'new-click' ? ['response.create'] : []),
    ])
    expect(frames[3]).toMatchObject({ previous_response_id: null, input: expect.arrayContaining([
      expect.objectContaining({ type: 'function_call_output', call_id: 'click' }),
      expect.objectContaining({ role: 'user', content: [
        expect.objectContaining({ type: 'input_text', text: 'Explain as you go.' }),
        expect.objectContaining({ type: 'input_image' }),
      ] }),
    ]) })
    const restored = JSON.stringify(frames[3].input)
    expect(restored.match(/Clicked once\./g)).toHaveLength(1)
    expect(restored.match(/Explain as you go\./g)).toHaveLength(1)
    expect(restored.match(/"input_image"/g)).toHaveLength(1)
    expect(observe).toHaveBeenCalledTimes(parent === 'tool' ? 1 : 0)
    if (parent.startsWith('draft')) expect(restored).not.toMatch(/draft-observe|fc-observe|draft-fragment/)
    if (parent === 'tool') {
      expect(frames[3].input).toContainEqual(expect.objectContaining({ type: 'function_call_output', call_id: 'observe' }))
      expect(restored.match(/Observed once\./g)).toHaveLength(1)
    }
  })

  it.each(['answer', 'tool', 'manual', 'mixed', 'later-text', 'other-session', 'other-model', 'api', 'manual-recovery'] as const)(
    'uses a live delta for delegated speech only on a recovered subscription route (%s)', async scenario => {
      let notify: (() => void) | undefined
      const sockets: WebSocket[] = []
      const log = vi.spyOn(journal, 'recordDiagnostic').mockImplementation(row => {
        if (scenario !== 'later-text' || row.steerState !== 'boundary') return
        // Offer a typed correction only after Core has claimed the speech.
        if (row.voiceDelegated) setImmediate(() => notify?.())
        else send(sockets[2], 'response.completed', response('r3', [message('m3', 'First result')]))
      })
      onTestFinished(() => { log.mockRestore() })
      const useBoundary = scenario === 'answer' || scenario === 'tool' || scenario === 'later-text'
      let creates = 0
      const { model, frames } = await setup((socket, event) => {
        if (event.type === 'response.create') {
          sockets.push(socket)
          const id = 'r' + ++creates
          send(socket, 'response.created', { id })
          if (creates === 1 || (creates === 3 && (!useBoundary || scenario === 'later-text'))) return
          const output = creates === 3 && scenario === 'tool'
            ? { id: 'fc', type: 'function_call', call_id: 'move', name: 'move', arguments: '{}', status: 'completed' }
            : message('m' + creates, 'Answer ' + creates)
          send(socket, 'response.completed', response(id, [output]))
        } else if (event.type === 'response.steer') {
          const id = 'r' + creates
          socket.send(JSON.stringify({ type: 'response.steer.accepted', steer: { id: 's' + creates, previous_response_id: id } }))
          send(socket, 'response.incomplete', response(id, [], 'incomplete', 'steered'))
          if (creates === 1) socket.close(1000)
          else {
            send(socket, 'response.created', { id: 'successor' })
            send(socket, 'response.completed', response('successor', [message('final', 'Updated.')]))
          }
        }
      }, scenario !== 'api', undefined, 'session')
      const execute = vi.fn(() => ({ status: 'completed' as const, content: [text('Moved once.')] }))
      const core = createHarnessCore({ model, tools: [{ name: 'move', inputSchema: { type: 'object', properties: {} }, execute }] })
      const voice = { hbsVoiceDelegatedTurnV1: { schemaVersion: 1, internal: true, callId: 'PRIVATE-call' } }
      for (const first of [true, false]) {
        const sessionId = !first && scenario === 'other-session' ? 'other' : 'interactive'
        const manual = first ? scenario === 'manual-recovery' : scenario === 'manual'
        const correction = {
          id: first ? 'one' : 'two', message: [text(first ? 'PRIVATE first' : 'PRIVATE second'), context[0].content[1]],
          ...(!manual && { metadata: voice }),
        }
        const extra = { id: 'extra', message: [text('Typed after speech')] }
        const batches: HarnessSteeringInput[][] = [[correction]]
        if (!first && scenario === 'mixed') batches[0].push(extra)
        if (!first && scenario === 'later-text') batches.push([extra])
        const receipts = batches.flat().map(input => ({ inputMessage: { id: input.id } }))
        const events: HarnessEvent[] = []
        for await (const event of core.runTurn({
          sessionId, message: [text(first ? 'Start' : 'Continue')],
          subscribeSteering: (_session, listener) => { notify = listener; return () => {} },
          ...(!first && scenario === 'other-model' && { modelId: 'gpt-6.1-terra' }),
          receiveSteering: () => creates === (first ? 1 : 3) ? batches.shift() ?? [] : [],
        })) events.push(event)
        expect(events.filter(event => event.type === 'turn_failed').map(event => [event.code, event.message])).toEqual([])
        expect(events.at(-1)?.type).toBe('turn_completed')
        expect(events.filter(event => event.type === 'input_accepted')).toMatchObject(receipts)
        expect((await core.getSession(sessionId))?.messages.filter(m => m.id === correction.id)).toHaveLength(1)
        if (!first && useBoundary) expect(events.filter(event => event.type === 'steering')).toEqual([])
      }
      const traces = log.mock.calls.map(([row]) => projectDiagnostic({ ...row, time: 1 })!).filter(row => row.kind === 'steering')
      expect(JSON.stringify(traces)).not.toContain('PRIVATE')
      expect(traces.map(row => row.steerState)).toEqual([
        'sent', 'accepted', 'deferred',
        ...(scenario === 'api' || scenario === 'manual-recovery' ? [] : ['recovered']),
        ...(scenario === 'mixed' ? ['sent', 'sent', 'accepted', 'accepted', 'applied', 'applied']
          : scenario === 'later-text' ? ['boundary', 'boundary']
          : useBoundary ? ['boundary'] : ['sent', 'accepted', 'applied']),
      ])
      expect(sockets[1]).not.toBe(sockets[0])
      expect(frames[2]).toMatchObject({ type: 'response.create', previous_response_id: null })
      expect(execute).toHaveBeenCalledTimes(scenario === 'tool' ? 1 : 0)
      if (useBoundary) {
        expect(sockets[3]).toBe(sockets[1])
        expect(frames.map(frame => frame.type)).toEqual([
          'response.create', 'response.steer', 'response.create', 'response.create', 'response.create',
        ])
        expect(frames[4]).toMatchObject({ previous_response_id: 'r3', input: [
          ...(scenario === 'tool' ? [expect.objectContaining({ type: 'function_call_output', call_id: 'move' })] : []),
          expect.objectContaining({ role: 'user', content: [
            expect.objectContaining({ text: 'PRIVATE second' }), expect.objectContaining({ type: 'input_image' }),
          ] }),
          ...(scenario === 'later-text' ? [expect.objectContaining({ role: 'user', content: [
            expect.objectContaining({ text: 'Typed after speech' }),
          ] })] : []),
        ] })
      }
    })

  it('keeps an acknowledged user correction after a disconnect and never replays it automatically', async () => {
    const { model, frames } = await setup((socket, event) => {
      if (event.type === 'response.create') send(socket, 'response.created', { id: 'r1' })
      if (event.type === 'response.steer') {
        socket.send(JSON.stringify({ type: 'response.steer.accepted', steer: { id: 's1', previous_response_id: 'r1' } }))
        socket.close()
      }
    })
    const { core, events } = await run(model, [], true)
    expect(events.filter(event => event.type === 'steering').map(event => event.status)).toEqual(['accepted', 'unknown'])
    expect(events.at(-1)?.type).toBe('turn_failed')
    expect(frames).toHaveLength(2)
    expect((await core.getSession('interactive'))?.messages.find(value => value.id === 'correction')?.content).toEqual([text('Focus on engineers.')])
  })

  it('preserves accepted steering when an oversized tool continuation is rejected', async () => {
    const post = vi.fn<typeof fetch>()
    let creates = 0
    const { model, frames } = await setup((socket, event) => {
      if (event.type === 'response.steer') {
        socket.send(JSON.stringify({ type: 'response.steer.accepted', steer: { id: 's1', previous_response_id: 'r1' } }))
        send(socket, 'response.completed', response('r1', [{ id: 'fc1', type: 'function_call', call_id: 'c1', name: 'lookup', arguments: '{}', status: 'completed' }]))
        socket.send(JSON.stringify({ type: 'response.steer.pending', steer: { id: 's1', previous_response_id: 'r1' }, required_input: [{ type: 'function_call_output', call_id: 'c1' }] }))
      } else if (++creates === 1) {
        send(socket, 'response.created', { id: 'r1' })
      } else {
        socket.close(1009, 'fixture size limit')
      }
    }, true, post)
    const { core, events } = await run(model, [{ name: 'lookup', inputSchema: { type: 'object', properties: {} },
      execute: () => ({ status: 'completed', content: [text('Actual result')] }) }], true)
    expect(events.at(-1)?.type).toBe('turn_failed')
    expect(events.filter(event => event.type === 'steering').map(event => event.status)).toEqual(['accepted', 'unknown'])
    expect(frames.map(frame => frame.type)).toEqual(['response.create', 'response.steer', 'response.create'])
    expect(post).not.toHaveBeenCalled()
    expect((await core.getSession('interactive'))?.messages.find(value => value.id === 'correction')?.content).toEqual([text('Focus on engineers.')])
  })

  it.each([false, true])('continues Astra after delivering an interim message without replaying its text (subscription=%s)', async subscription => {
    const modelId = 'gpt-6.3-astra'
    const update = 'The first check passed.'
    const name = 'send_message_to_user_async'
    let creates = 0
    const { model, frames } = await setup((socket, event) => {
      if (event.type !== 'response.create') return
      const id = `r${++creates}`
      send(socket, 'response.created', { id })
      send(socket, 'response.completed', response(id, creates === 1
        ? [{ id: 'fc-update', type: 'function_call', call_id: 'update', name, arguments: JSON.stringify({ message: update }), status: 'completed' }]
        : [message('final', 'All checks passed.')]))
    }, subscription)
    const core = createHarnessCore({ model, tools: createHbsHarnessInteractionTools({ userMessageModel: modelId }) })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ modelId, sessionId: 'astra-notice', message: [text('Run checks.')], context })) events.push(event)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.filter(event => event.type === 'assistant_message')).toMatchObject([{ message: { content: [text(update)] } }])
    expect(frames).toHaveLength(2)
    expect(frames[0]).toMatchObject({ model: modelId, tools: expect.arrayContaining([expect.objectContaining({ name })]) })
    expect(frames[1]).toMatchObject({
      previous_response_id: 'r1',
      input: [{ type: 'function_call_output', call_id: 'update', output: [{ type: 'input_text', text: '{"accepted":true}' }] }],
    })
  })

  it('runs independent work and delivers async answers before a dependent wait receipt', async () => {
    let creates = 0
    let answer!: (result: { status: 'completed'; content: ReturnType<typeof text>[] }) => void
    const pendingAnswer = new Promise<{ status: 'completed'; content: ReturnType<typeof text>[] }>(resolve => { answer = resolve })
    const { model, frames } = await setup((socket, event) => {
      if (event.type !== 'response.create') return
      const id = `r${++creates}`
      send(socket, 'response.created', { id })
      const output = creates === 1 ? [{ id: 'fc-ask', type: 'function_call', call_id: 'original-question', name: 'ask', async: true, arguments: '{"task_handle":"audience"}', status: 'completed' }, message('m1', 'I will research while you answer.')]
        : creates === 2 ? [{ id: 'fc-work', type: 'function_call', call_id: 'work', name: 'research', arguments: '{}', status: 'completed' }]
          : creates === 3 ? [{ id: 'fc-wait', type: 'function_call', call_id: 'wait', name: 'wait_for_tools', arguments: '{"task_handles":["audience"]}', status: 'completed' }]
            : [message('final', 'Finished for engineers.')]
      send(socket, 'response.completed', response(id, output))
    })
    const core = createHarnessCore({ model, tools: [
      { name: 'ask', async: true, executionKind: 'interaction', inputSchema: { type: 'object', properties: { task_handle: { type: 'string' } } }, execute: () => pendingAnswer },
      { name: 'research', inputSchema: { type: 'object', properties: {} }, execute: () => ({ status: 'completed', content: [text('Research done')] }) },
      ...createHbsHarnessInteractionTools(),
    ] })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'async-wire', message: [text('Write a report')], context })) {
      events.push(event)
      if (event.type === 'tools_waiting') answer({ status: 'completed', content: [text('Engineers')] })
    }
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect((frames[0]!.tools as Array<Record<string, unknown>>).find(tool => tool.name === 'ask')).toMatchObject({ async: true })
    expect(JSON.stringify(frames[1]!.input)).not.toContain('function_call_output')
    expect((frames[3]!.input as Array<Record<string, unknown>>).map(item => item.call_id)).toEqual(['original-question', 'wait'])
    expect(events.filter(event => event.type === 'tool_result').map(event => event.call.id)).toEqual(['work', 'original-question', 'wait'])
  })

  it('defers desktop compaction at the budget threshold until WebSocket steering is applied', async () => {
    let creates = 0
    let steerTrigger!: () => void
    const { model: baseModel, frames } = await setup((socket, event) => {
      if (event.type === 'response.create') {
        const step = ++creates
        const id = `r${step}`
        send(socket, 'response.created', { id })
        if (step <= 2 || step === 4) {
          send(socket, 'response.completed', response(id, [
            { id: `fc${step}`, type: 'function_call', call_id: `cu-${step}`, name: 'observe', arguments: '{}', status: 'completed' },
          ]))
        } else if (step === 3) {
          steerTrigger()
        } else {
          send(socket, 'response.completed', response(id, [message('final', 'Saved exam answers.')]))
        }
      } else if (event.type === 'response.steer') {
        socket.send(JSON.stringify({ type: 'response.steer.accepted', steer: { id: 's1', previous_response_id: 'r3' } }))
        send(socket, 'response.completed', response('r3', [
          { id: 'fc3', type: 'function_call', call_id: 'cu-3', name: 'observe', arguments: '{}', status: 'completed' },
        ]))
        socket.send(JSON.stringify({
          type: 'response.steer.pending',
          steer: { id: 's1', previous_response_id: 'r3' },
          required_input: [{ type: 'function_call_output', call_id: 'cu-3' }],
        }))
      }
    }, true)

    let observeCount = 0
    const observeTool: HarnessTool = {
      name: 'observe',
      inputSchema: { type: 'object', properties: {} },
      execute: () => {
        const snap = ++observeCount
        const lines = Array.from({ length: 12 }, (_, idx) => `@snap_${snap}:${idx + 1} [list_item] [10,20,300,48] "选项 ${idx + 1} 用于测试多轮折叠稳定性"`).join('\n')
        return {
          status: 'completed',
          content: [
            text(JSON.stringify({
              ok: true,
              status: 'completed',
              capabilityName: 'observe',
              data: {
                snapshot_id: `snap_${snap}`,
                element_count: 12,
                elements_text: `<untrusted_ui_content>\n${lines}\n</untrusted_ui_content>`,
              },
            })),
            {
              type: 'image' as const,
              source: {
                type: 'base64' as const,
                mediaType: 'image/png',
                data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
              },
            },
          ],
        }
      },
    }

    let listener: (() => void) | undefined
    let steered = false
    steerTrigger = () => listener?.()
    const core = createHarnessCore({
      model: baseModel, tools: [observeTool],
      compactor: { async compact() {
        expect(creates).toBe(4)
        return { summary: [text('Previous observations')] }
      } },
      planningInputTokenEstimator: {
        estimateInputTokens: ({ messages }) => messages.filter(m => m.content.some(p => p.type === 'image')).length * 1000,
        estimateTextTokens: value => value.length,
      },
    })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: 'cu-steer',
      autoCompactTriggerTokens: 2500,
      message: [text('Answer the exam and save')],
      context,
      subscribeSteering: (_sessionId, cb) => {
        listener = cb
        return () => { listener = undefined }
      },
      receiveSteering: () => (steered || creates < 3 ? [] : (steered = true, [{ id: 'user-steer-1', message: [text('可以，尽力作答就好，做完保存看看')] }])),
    })) {
      events.push(event)
    }

    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.filter(event => event.type === 'steering').map(event => event.status)).toEqual(['accepted', 'applied'])
    const createFrames = frames.filter(frame => frame.type === 'response.create')
    expect(createFrames).toHaveLength(5)
    expect(createFrames[1]).toMatchObject({ previous_response_id: 'r1', input: [{ type: 'function_call_output', call_id: 'cu-1' }] })
    expect(createFrames[2]).toMatchObject({ previous_response_id: 'r2', input: [{ type: 'function_call_output', call_id: 'cu-2' }] })
    expect(createFrames[3]).toMatchObject({ previous_response_id: 'r3', input: [{ type: 'function_call_output', call_id: 'cu-3' }] })
    expect(createFrames[4]?.previous_response_id).toBeNull()
    const replay = createFrames[4]!.input as Array<{ type?: string; call_id?: string; output?: { type: string }[] }>
    expect(replay.filter(item => item.type === 'function_call_output' && item.output?.some(p => p.type === 'input_image'))
      .map(item => item.call_id)).toEqual(['cu-4'])
    expect(JSON.stringify(replay).match(/"input_image"/gu)).toHaveLength(2) // Includes the original project reference.
    expect(JSON.stringify(createFrames[4]?.input)).toContain('Previous observations')
  })

  it('reuses the subscription WebSocket across turns with sticky session-id headers, developer instructions, and per-turn x-codex-turn-state', async () => {
    const upgradeHeaders: Array<Record<string, string | string[] | undefined>> = []
    const httpHeaders: Headers[] = []
    let connections = 0
    let creates = 0
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    servers.push(server)
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (typeof address === 'string' || !address) throw new Error('Missing test address')
    const frames: Record<string, unknown>[] = []
    server.on('connection', (socket, req) => {
      connections += 1
      upgradeHeaders.push(req.headers)
      socket.on('message', bytes => {
        const event = JSON.parse(bytes.toString()) as Record<string, unknown>
        frames.push(event)
        if (event.type !== 'response.create') return
        const step = ++creates
        if (step === 3) {
          socket.close(1009, 'oversized continuation')
          return
        }
        socket.send(JSON.stringify({
          type: 'codex.response.metadata',
          headers: { 'x-codex-turn-state': `ts-turn-${step}` },
        }))
        send(socket, 'response.created', { id: `resp-${step}` })
        send(socket, 'response.completed', response(`resp-${step}`, step === 2
          ? [{ id: 'fc-t2', type: 'function_call', call_id: 'call-t2', name: 'lookup', arguments: '{}', status: 'completed' }]
          : [message(`m-${step}`, `Answer ${step}`)]))
      })
    })
    const providerFetch = vi.fn<typeof fetch>(async (_input, init) => {
      httpHeaders.push(new Headers(init?.headers))
      return new Response(
        `data: ${JSON.stringify({ type: 'response.completed', response: response('http-resp-3', [message('m-3', 'Fallback answer 3')]) })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      )
    })
    const baseUrl = `http://127.0.0.1:${address.port}/v1`
    const model = createOpenAICodexHarnessModel({
      getConfig: () => ({ provider: 'openai-codex', model: 'gpt-6.2-sol', baseUrl, providerFetch }),
      resolveCredentials: async () => ({
        provider: 'openai-codex',
        credentialId: 'cred-sticky-1',
        accountId: 'acct-sticky-1',
        access: jwt,
        refresh: 'fixture-refresh',
        expires: Date.now() + 100_000,
      }),
      registerAbortController: () => () => {},
      connectResponsesSocket: connectLoopbackResponsesSocket,
    })

    try {
      const core = createHarnessCore({
        model,
        tools: [{
          name: 'lookup',
          async: true,
          inputSchema: { type: 'object', properties: {} },
          execute: () => ({ status: 'completed', content: [text('Tool output for turn 2')] }),
        }],
      })
      const systemPrompt = 'Follow repository rules strictly.'

      // Turn 1: opens 1 WebSocket, sends developer instructions at input[0] with no top-level instructions
      const turn1Events: HarnessEvent[] = []
      for await (const event of core.runTurn({
        sessionId: 'sticky-session',
        message: [text('First turn question')],
        systemPrompt,
        automaticTokenCompaction: false,
      })) {
        turn1Events.push(event)
      }
      expect(turn1Events.at(-1)?.type).toBe('turn_completed')
      expect(connections).toBe(1)
      expect(frames[0]).not.toHaveProperty('instructions')
      expect((frames[0]!.input as unknown[])[0]).toEqual({
        role: 'developer',
        content: [{ type: 'input_text', text: systemPrompt }],
      })
      const wsSessionId = upgradeHeaders[0]?.['session-id']
      expect(typeof wsSessionId).toBe('string')
      expect((wsSessionId as string).length).toBeLessThanOrEqual(64)
      expect(upgradeHeaders[0]?.['x-client-request-id']).toBe(wsSessionId)

      // Turn 2: reuses the SAME WebSocket across releaseTurn, continues from resp-1 with delta-only user input,
      // then falls back to HTTP on step 3 carrying the same session-id AND captured turn-2 x-codex-turn-state!
      const turn2Events: HarnessEvent[] = []
      for await (const event of core.runTurn({
        sessionId: 'sticky-session',
        message: [text('Second turn follow-up')],
        systemPrompt,
        automaticTokenCompaction: false,
      })) {
        turn2Events.push(event)
      }
      expect(turn2Events.at(-1)?.type).toBe('turn_completed')
      expect(connections).toBe(1)
      expect(frames[1]).toMatchObject({
        previous_response_id: 'resp-1',
        input: [{ role: 'user', content: [{ type: 'input_text', text: 'Second turn follow-up' }] }],
      })
      expect(providerFetch).toHaveBeenCalledOnce()
      expect(httpHeaders[0]?.get('session-id')).toBe(wsSessionId)
      expect(httpHeaders[0]?.get('x-client-request-id')).toBe(wsSessionId)
      expect(httpHeaders[0]?.get('x-codex-turn-state')).toBe('ts-turn-2')
    } finally {
      model.close()
    }
  })

  it('falls back to HTTP on 1009 even after receiving connection-level codex.response.metadata on upgrade', async () => {
    const providerFetch = vi.fn<typeof fetch>(async () => new Response(
      `data: ${JSON.stringify({ type: 'response.completed', response: response('http-after-meta', [message('m-http', 'Recovered over HTTP.')]) })}\n\n`,
      { headers: { 'content-type': 'text/event-stream', 'x-codex-turn-state': 'ts-http-after-meta' } },
    ))
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    servers.push(server)
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (typeof address === 'string' || !address) throw new Error('Missing test address')
    server.on('connection', (socket) => {
      socket.send(JSON.stringify({ type: 'codex.response.metadata', headers: { 'x-codex-turn-state': 'ts-ws-meta' } }))
      socket.on('message', () => {
        socket.close(1009, 'message too big')
      })
    })
    const model = createOpenAICodexHarnessModel({
      getConfig: () => ({ provider: 'openai-codex', model: 'gpt-6.2-sol', baseUrl: `http://127.0.0.1:${address.port}/v1`, providerFetch }),
      resolveCredentials: async () => ({
        provider: 'openai-codex',
        credentialId: 'cred-meta-1009',
        accountId: 'acc-meta-1009',
        access: jwt,
        refresh: 'refresh',
        expires: Date.now() + 100_000,
      }),
      registerAbortController: () => () => {},
      connectResponsesSocket: connectLoopbackResponsesSocket,
    })

    const events = []
    for await (const event of model.stream({
      sessionId: 'meta-1009-session',
      turnId: 'turn-1',
      messages: [{ role: 'user', content: [text('Oversized payload')] }],
      tools: [],
      context: [],
      cacheHint: { key: 'meta-1009-session', stablePrefixMessageCount: 0 },
      signal: new AbortController().signal,
      steering: { receive: async () => [], subscribe: () => () => {} },
    })) {
      events.push(event)
    }
    expect(events).toContainEqual({ type: 'done', finishReason: 'stop' })
    expect(providerFetch).toHaveBeenCalledOnce()
  })

  it('routes Codex compaction on interactive sessions through the shared session WebSocket and preserves optional-reasoning summary baseline across off/on toggles', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    servers.push(server)
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (typeof address === 'string' || !address) throw new Error('Missing test address')

    let connections = 0
    let creates = 0
    const frames: Record<string, unknown>[] = []
    server.on('connection', (socket) => {
      connections += 1
      socket.on('message', (bytes) => {
        const frame = JSON.parse(bytes.toString()) as Record<string, unknown>
        frames.push(frame)
        if (frame.type === 'response.create') {
          const id = `r-${++creates}`
          send(socket, 'response.created', { id })
          send(socket, 'response.completed', response(id, [
            { type: 'reasoning', id: `rs-${id}`, summary: [], encrypted_content: `enc-${id}` },
            message(`msg-${id}`, `Reply ${id}`),
          ]))
        }
      })
    })

    const model = createOpenAICodexHarnessModel({
      getConfig: () => ({ provider: 'openai-codex', model: 'gpt-6-luna' }),
      resolveCredentials: async () => ({
        provider: 'openai-codex',
        credentialId: 'cred-luna',
        accountId: 'acc-luna',
        access: jwt,
        refresh: 'refresh',
        expires: Date.now() + 100_000,
      }),
      registerAbortController: () => () => {},
      connectResponsesSocket: (_url, headers, observer) => connectLoopbackResponsesSocket(
        `ws://127.0.0.1:${address.port}/responses`,
        headers,
        observer,
      ),
    })

    try {
      const idleSteering = {
        subscribeSteering: () => () => {},
        receiveSteering: async () => [],
      }
      const core = createHarnessCore({ model, tools: [] })
      // Turn 1: high effort + summary: 'auto'
      for await (const _ of core.runTurn({
        sessionId: 'luna-session',
        message: [text('Turn 1')],
        reasoning: { enabled: true, effort: 'high', summary: 'auto' },
        ...idleSteering,
        automaticTokenCompaction: false,
      })) { /* consume */ }

      // Turn 2: toggle off (effort: 'none', summary: 'none') -> top-level reasoning stays { effort: 'high', summary: 'auto' } + WebSocket continuation!
      for await (const _ of core.runTurn({
        sessionId: 'luna-session',
        message: [text('Turn 2 off')],
        reasoning: { enabled: false, effort: 'none', summary: 'none' },
        ...idleSteering,
        automaticTokenCompaction: false,
      })) { /* consume */ }

      expect(connections).toBe(1)
      expect(frames[0]?.reasoning).toEqual({ effort: 'high', summary: 'detailed' })
      expect(frames[1]?.reasoning).toEqual({ effort: 'high', summary: 'detailed' })
      expect(frames[1]?.previous_response_id).toBe('r-1')
      expect(frames[1]?.input).toEqual([
        { type: 'configuration_update', reasoning: { effort: 'none' } },
        { role: 'user', content: [{ type: 'input_text', text: 'Turn 2 off' }] },
      ])

      // Manual compaction (no steering, no async tools) still reuses the exact same interactive WebSocket!
      const compacted = await core.compactSession({ sessionId: 'luna-session' })
      expect(compacted.status).toBe('compacted')
      expect(connections).toBe(1)
      expect(frames).toHaveLength(3)
      expect(frames[2]?.previous_response_id).toBe('r-2')

      // Post-compaction Turn 3 (EVEN without steering or async tools, after compaction replaced openai-responses messages)
      // still routes through the same open session WebSocket and re-anchors prefix cleanly!
      for await (const _ of core.runTurn({
        sessionId: 'luna-session',
        message: [text('Turn 3 after compaction')],
        reasoning: { enabled: false, effort: 'none', summary: 'none' },
        automaticTokenCompaction: false,
      })) { /* consume */ }
      expect(connections).toBe(1)
      expect(frames).toHaveLength(4)
      expect(frames[3]?.previous_response_id).toBeNull()
    } finally {
      model.close()
    }
  })

  it('rolls back WebSocket continuation state on response.failed so retrying reuses the prior completed response id', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    servers.push(server)
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (typeof address === 'string' || !address) throw new Error('Missing test address')
    const frames: Record<string, unknown>[] = []
    let attempt = 0
    server.on('connection', (socket) => {
      socket.on('message', (bytes) => {
        const frame = JSON.parse(bytes.toString()) as Record<string, unknown>
        frames.push(frame)
        if (frame.type !== 'response.create') return
        attempt += 1
        const id = `r-${attempt}`
        send(socket, 'response.created', { id })
        if (attempt === 2) {
          send(socket, 'response.failed', {
            id,
            status: 'failed',
            output: [],
            error: { code: 'rate_limit_exceeded', message: 'Transient limit' },
            incomplete_details: null,
          })
          return
        }
        send(socket, 'response.completed', response(id, [message(`m-${attempt}`, `Answer ${attempt}`)]))
      })
    })
    const baseUrl = `http://127.0.0.1:${address.port}/v1`
    const transport = new ResponsesWebSocketTransport(
      baseUrl,
      { Authorization: 'Bearer fixture' },
      connectLoopbackResponsesSocket,
      { scope: 'session' },
    )
    transports.push(transport)
    const model = createResponsesHarnessModel({
      getConfig: () => ({ provider: 'openai', model: 'gpt-6-astra', baseUrl }),
      getTransport: () => ({ stream: async (request, options) => transport.stream(request, options) }),
      registerAbortController: () => () => {},
      releaseTurn: (sessionId, turnId) => transport.release(sessionId, turnId),
    })
    const core = createHarnessCore({
      model,
      tools: [],
      config: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } },
    })
    for await (const _ of core.runTurn({
      sessionId: 'ws-retry-rollback',
      message: [text('Turn 1')],
      automaticTokenCompaction: false,
    })) { /* consume */ }
    const turn2Events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: 'ws-retry-rollback',
      message: [text('Turn 2')],
      automaticTokenCompaction: false,
    })) {
      turn2Events.push(event)
    }
    expect(turn2Events.at(-1)?.type).toBe('turn_completed')
    expect(frames).toHaveLength(3)
    expect(frames[1]).toMatchObject({
      previous_response_id: 'r-1',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Turn 2' }] }],
    })
    expect(frames[2]).toMatchObject({
      previous_response_id: 'r-1',
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'Turn 2' }] }],
    })
  })

  it('evicts a session WebSocket left with pending steering after turn cancellation so same-session resume succeeds with usage', async () => {
    let connections = 0
    let turn1Socket: WebSocket | undefined
    const { model, frames } = await setup((socket, event) => {
      if (event.type === 'response.create') {
        connections += 1
        if (connections === 1) {
          turn1Socket = socket
          send(socket, 'response.created', { id: 'r-steered-1' })
          return
        }
        send(socket, 'response.created', { id: 'r-resumed-2' })
        socket.send(JSON.stringify({
          type: 'response.completed',
          sequence_number: 2,
          response: {
            ...response('r-resumed-2', [message('m-resumed-2', 'Resumed review delivered.')]),
            usage: {
              input_tokens: 1200,
              input_tokens_details: { cached_tokens: 1024 },
              output_tokens: 80,
              output_tokens_details: { reasoning_tokens: 16 },
              total_tokens: 1280,
            },
          },
        }))
        return
      }
      if (event.type === 'response.steer') {
        socket.send(JSON.stringify({ type: 'response.steer.accepted', steer: { id: 's-cancel-1', previous_response_id: 'r-steered-1' } }))
        send(socket, 'response.completed', response('r-steered-1', [message('m-steered-1', 'Partial reasoning.')]))
        socket.send(JSON.stringify({ type: 'response.steer.pending', steer: { id: 's-cancel-1', previous_response_id: 'r-steered-1' } }))
      }
    }, true)

    let active = false
    let steerSent = false
    const turn1Abort = new AbortController()
    const core = createHarnessCore({ model, tools: [] })
    const turn1Events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: 'codex-steered-cancel-resume',
      message: [text('Initial review objective')],
      signal: turn1Abort.signal,
      subscribeSteering: () => () => {},
      receiveSteering: () => {
        if (!active || steerSent) return []
        steerSent = true
        return [{ id: 'agent-message:coord-1', message: [text('Wrap up findings.')] }]
      },
    })) {
      turn1Events.push(event)
      if (event.type === 'model_started') active = true
      if (event.type === 'input_accepted' && event.inputMessage.id === 'agent-message:coord-1') {
        turn1Abort.abort(new Error('simulated_turn_cancelled_after_steer_pending'))
      }
    }
    expect(turn1Events.some(e => e.type === 'steering' && e.status === 'accepted')).toBe(true)
    expect(turn1Events.at(-1)?.type).toBe('turn_cancelled')
    // Simulate upstream disconnecting the orphaned socket before resume.
    turn1Socket?.close()
    await new Promise(resolve => setTimeout(resolve, 20))

    const turn2Events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: 'codex-steered-cancel-resume',
      message: [text('Resume from retained context')],
    })) {
      turn2Events.push(event)
    }
    expect(turn2Events.at(-1)?.type).toBe('turn_completed')
    const completed = await core.getSession('codex-steered-cancel-resume')
    const finalAssistant = completed?.messages.at(-1)
    expect(finalAssistant?.content).toEqual([text('Resumed review delivered.')])
    expect(turn2Events).toContainEqual(expect.objectContaining({
      type: 'usage',
      final: true,
      usage: expect.objectContaining({
        inputTokens: 1200,
        cachedInputTokens: 1024,
        outputTokens: 80,
        totalTokens: 1280,
      }),
    }))
    expect(frames.filter(f => f.type === 'response.create')).toHaveLength(2)
  })

  it('does not replay a disconnected subscription after remote execution', async () => {
    const providerFetch = vi.fn<typeof fetch>()
    const { model, frames } = await setup((socket, event) => {
      if (event.type !== 'response.create') return
      send(socket, 'response.created', { id: 'partial' })
      socket.send(JSON.stringify({ type: 'response.output_item.added', output_index: 0,
        item: { type: 'web_search_call', id: 'search', status: 'in_progress' } }))
      socket.close()
    }, true, providerFetch)
    const core = createHarnessCore({ model, config: { retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 } } })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'remote-drop', message: [text('Continue')] })) events.push(event)
    expect(events.at(-1)).toMatchObject({
      type: 'turn_completed', outcome: { status: 'incomplete', reason: 'provider_activity_interrupted' },
    })
    expect(frames.filter(event => event.type === 'response.create')).toHaveLength(1)
    expect(providerFetch).not.toHaveBeenCalled()
  })

  it('evicts two interrupted sockets, resets both drafts and continues over sticky SSE', async () => {
    const sockets = new Set<WebSocket>()
    const providerFetch = vi.fn<typeof fetch>(async () => new Response(
      `data: ${JSON.stringify({ type: 'response.completed', response: response('http', [message('answer', 'Recovered.')]) })}\n\n`,
      { headers: { 'content-type': 'text/event-stream' } },
    ))
    const { model } = await setup((socket, event) => {
      if (event.type !== 'response.create') return
      sockets.add(socket)
      socket.send(JSON.stringify({ type: 'response.metadata', headers: { 'x-codex-turn-state': 'sticky' }, metadata: { type: 'safety_buffering' } }))
      send(socket, 'response.created', { id: 'partial' })
      socket.send(JSON.stringify({ type: 'response.output_text.delta', item_id: 'draft', output_index: 0, content_index: 0, delta: 'discard' }))
      socket.close()
    }, true, providerFetch)
    const core = createHarnessCore({ model, config: { retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 } } })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId: 'two-drops', message: [text('Continue')] })) events.push(event)
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(sockets.size).toBe(2)
    expect(providerFetch).toHaveBeenCalledOnce()
    expect(new Headers(providerFetch.mock.calls[0]?.[1]?.headers).get('x-codex-turn-state')).toBe('sticky')
    expect(events.filter(event => event.type === 'attempt_reset')).toHaveLength(2)
    expect(events.filter(event => event.type === 'model_metadata').map(event => event.metadata.providerSafetyBuffering).filter(value => value !== undefined))
      .toEqual([true, null, true, null])
    expect((await core.getSession('two-drops'))?.messages.at(-1)?.content).toEqual([text('Recovered.')])
  })

  it('shares root session-id and prompt_cache_key across main, subagents, and workflow nodes while isolating per-thread sockets, thread-id, and x-codex-turn-state', async () => {
    const upgradeHeadersByClientId = new Map<string, Record<string, string | string[] | undefined>>()
    const httpHeadersByClientId = new Map<string, Headers>()
    const framesBySocketIndex: Array<Array<Record<string, unknown>>> = []
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    servers.push(server)
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (typeof address === 'string' || !address) throw new Error('Missing test address')

    server.on('connection', (socket, req) => {
      const socketIndex = framesBySocketIndex.push([]) - 1
      const clientId = String(req.headers['x-client-request-id'] ?? '')
      upgradeHeadersByClientId.set(clientId, req.headers)
      let socketStep = 0
      socket.on('message', bytes => {
        const event = JSON.parse(bytes.toString()) as Record<string, unknown>
        framesBySocketIndex[socketIndex]!.push(event)
        if (event.type !== 'response.create') return
        socketStep += 1
        // Force HTTP 1009 fallback on child-subA's second turn to verify HTTP fallback headers & turn-state isolation!
        if (socketStep === 2 && JSON.stringify(event.input).includes('subA-http-fallback')) {
          socket.close(1009, 'oversized child frame')
          return
        }
        socket.send(JSON.stringify({
          type: 'codex.response.metadata',
          headers: { 'x-codex-turn-state': `ts-${clientId.slice(-8)}-${socketStep}` },
        }))
        const respId = `resp-${socketIndex}-${socketStep}`
        send(socket, 'response.created', { id: respId })
        send(socket, 'response.completed', response(respId, [message(`m-${socketIndex}-${socketStep}`, `Reply ${socketIndex}-${socketStep}`)]))
      })
    })

    const providerFetch = vi.fn<typeof fetch>(async (_input, init) => {
      const headers = new Headers(init?.headers)
      httpHeadersByClientId.set(headers.get('x-client-request-id') ?? '', headers)
      return new Response(
        `data: ${JSON.stringify({ type: 'response.completed', response: response('http-subA-2', [message('m-http', 'SubA HTTP fallback reply')]) })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      )
    })

    const baseUrl = `http://127.0.0.1:${address.port}/v1`
    const lineageRootBySession: Record<string, string> = {
      'root-main': 'root-main',
      'child-subA': 'root-main',
      'child-wf': 'root-main',
    }
    const createModel = () => createOpenAICodexHarnessModel({
      getConfig: () => ({ provider: 'openai-codex', model: 'gpt-6.2-sol', baseUrl, providerFetch }),
      resolveCredentials: async () => ({
        provider: 'openai-codex',
        credentialId: 'cred-lineage-1',
        accountId: 'acct-lineage-1',
        access: jwt,
        refresh: 'fixture-refresh',
        expires: Date.now() + 100_000,
      }),
      registerAbortController: () => () => {},
      resolveSessionAffinitySessionId: sessionId => lineageRootBySession[sessionId],
      connectResponsesSocket: connectLoopbackResponsesSocket,
    })

    const models = new Map(Object.keys(lineageRootBySession).map(id => [id, createModel()]))
    try {
      // ProviderManager owns a separate model instance for each real HBS session.
      const cores = new Map([...models].map(([id, model]) => [
        id, createHarnessCore({ model, tools: [] }),
      ]))
      const runSessionTurn = async (sessionId: string, prompt: string) => {
        const out: HarnessEvent[] = []
        for await (const ev of cores.get(sessionId)!.runTurn({
          sessionId,
          cacheIdentity: lineageRootBySession[sessionId] ?? sessionId,
          message: [text(prompt)],
          systemPrompt: 'Shared subagent instructions.',
          automaticTokenCompaction: false,
        })) {
          out.push(ev)
        }
        expect(out.at(-1)?.type).toBe('turn_completed')
      }

      // Run main, subA, and workflow concurrently to prove zero socket/continuation collision!
      await Promise.all([
        runSessionTurn('root-main', 'Main turn 1'),
        runSessionTurn('child-subA', 'Subagent A turn 1'),
        runSessionTurn('child-wf', 'Workflow node turn 1'),
      ])
      // Follow-up turns: main uses incremental WS continuation, subA triggers 1009 HTTP fallback with its own turn-state.
      await runSessionTurn('root-main', 'Main turn 2')
      await runSessionTurn('child-subA', 'subA-http-fallback')

      // 3 distinct WebSocket connections (one per thread), never sharing previous_response_id across threads.
      expect(framesBySocketIndex).toHaveLength(3)
      expect(upgradeHeadersByClientId.size).toBe(3)

      const allUpgradeHeaders = [...upgradeHeadersByClientId.values()]
      const sharedSessionIds = new Set(allUpgradeHeaders.map(h => String(h['session-id'])))
      expect(sharedSessionIds.size).toBe(1)
      const rootAffinityHeader = [...sharedSessionIds][0]!
      expect(rootAffinityHeader.length).toBeLessThanOrEqual(64)

      // Root session keeps x-client-request-id === session-id and omits thread-id; children carry distinct thread-id & x-client-request-id.
      const rootUpgrade = allUpgradeHeaders.find(h => h['x-client-request-id'] === rootAffinityHeader)
      expect(rootUpgrade).toBeDefined()
      expect(rootUpgrade?.['thread-id']).toBeUndefined()
      const childUpgrades = allUpgradeHeaders.filter(h => h['x-client-request-id'] !== rootAffinityHeader)
      expect(childUpgrades).toHaveLength(2)
      for (const childHeader of childUpgrades) {
        expect(childHeader['session-id']).toBe(rootAffinityHeader)
        expect(childHeader['thread-id']).toBe(childHeader['x-client-request-id'])
      }

      // All 3 sessions share the exact same prompt_cache_key derived from cacheIdentity="root-main".
      const firstFrames = framesBySocketIndex.map(list => list[0]!)
      const cacheKeys = new Set(firstFrames.map(frame => String(frame.prompt_cache_key)))
      expect(cacheKeys.size).toBe(1)

      // SubA's HTTP 1009 fallback carries the shared root session-id, SubA's own thread-id, and a fresh turn state.
      expect(httpHeadersByClientId.size).toBe(1)
      const [subAClientId, subAHttpHeaders] = [...httpHeadersByClientId.entries()][0]!
      expect(subAHttpHeaders.get('session-id')).toBe(rootAffinityHeader)
      expect(subAHttpHeaders.get('thread-id')).toBe(subAClientId)
      expect(subAHttpHeaders.get('x-client-request-id')).toBe(subAClientId)
      expect(subAHttpHeaders.get('x-codex-turn-state')).toBeNull()
    } finally {
      for (const model of models.values()) model.close()
    }
  })

  it('delivers non-claiming subagent mailbox steering once over WebSocket and completes tool continuation without early_eof', async () => {
    let creates = 0
    let steers = 0
    let triggerMailboxMessage!: () => void
    const { model, frames } = await setup((socket, event) => {
      if (event.type === 'response.create') {
        const step = ++creates
        const id = `r-${step}`
        send(socket, 'response.created', { id })
        if (step <= 2) {
          send(socket, 'response.completed', response(id, [
            { id: `fc-${step}`, type: 'function_call', call_id: `call-${step}`, name: 'read_file', arguments: '{}', status: 'completed' },
          ]))
        } else if (step === 3) {
          // Subagent receives send_agent_message while Request #3 is actively streaming a synchronous tool call.
          triggerMailboxMessage()
        } else {
          send(socket, 'response.completed', response(id, [message('m-final', 'ACK-MOBILE-A4 verified.')]))
        }
      } else if (event.type === 'response.steer') {
        const steerIndex = ++steers
        socket.send(JSON.stringify({
          type: 'response.steer.accepted',
          steer: { id: `steer-${steerIndex}`, previous_response_id: 'r-3' },
        }))
        if (steerIndex === 1) {
          // Even if response.steer.pending arrives before or alongside response.completed (plus an orphaned duplicate frame),
          // Request #3 and Request #4 must complete cleanly without early_eof!
          socket.send(JSON.stringify({
            type: 'response.steer.pending',
            steer: { id: 'steer-1', previous_response_id: 'r-3' },
            required_input: [{ type: 'function_call_output', call_id: 'call-3' }],
          }))
          send(socket, 'response.completed', response('r-3', [
            { id: 'fc-3', type: 'function_call', call_id: 'call-3', name: 'read_file', arguments: '{}', status: 'completed' },
          ]))
          socket.send(JSON.stringify({
            type: 'response.steer.pending',
            steer: { id: 'stale-orphan-steer', previous_response_id: 'r-3' },
          }))
        }
      }
    }, true)

    let listener: (() => void) | undefined
    let mailboxDelivered = false
    let mailboxAcceptedByCore = false
    triggerMailboxMessage = () => {
      mailboxDelivered = true
      listener?.()
    }

    const core = createHarnessCore({
      model,
      tools: [{
        name: 'read_file',
        inputSchema: { type: 'object', properties: {} },
        execute: () => ({ status: 'completed', content: [text('file content')] }),
      }],
      config: { retry: { maxAttempts: 4, allowUnclassified: false, baseDelayMs: 1, maxDelayMs: 1 } },
    })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: 'subagent-steer-r4',
      message: [text('Audit mobile module')],
      subscribeSteering: (_sessionId, cb) => {
        listener = cb
        return () => { listener = undefined }
      },
      // Mirrors AgentTaskService.receiveMessages(): returns the unaccepted message on every poll until Core emits input_accepted!
      receiveSteering: () => (
        !mailboxDelivered || mailboxAcceptedByCore
          ? []
          : [{ id: 'agent-message:ack-a4', message: [text('ACK-MOBILE-A4')] }]
      ),
    })) {
      events.push(event)
      if (event.type === 'input_accepted' && event.inputMessage.id === 'agent-message:ack-a4') {
        mailboxAcceptedByCore = true
      }
    }

    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(steers).toBe(1)
    expect(creates).toBe(4)
    expect(frames.filter(f => f.type === 'response.steer')).toHaveLength(1)
    const create4 = frames.filter(f => f.type === 'response.create')[3]!
    expect(create4).toMatchObject({
      previous_response_id: 'r-3',
      input: [{ type: 'function_call_output', call_id: 'call-3' }],
    })
  })

  it('preserves cache baseline and WebSocket continuation across off->high toggles, turn-scoped context, and forked child baseline seeding', async () => {
    const server = new WebSocketServer({ port: 0, host: '127.0.0.1' })
    servers.push(server)
    await new Promise<void>(resolve => server.once('listening', resolve))
    const address = server.address()
    if (typeof address === 'string' || !address) throw new Error('Missing test address')

    let connections = 0
    let creates = 0
    const frames: Record<string, unknown>[] = []
    server.on('connection', (socket) => {
      connections += 1
      socket.on('message', (bytes) => {
        const frame = JSON.parse(bytes.toString()) as Record<string, unknown>
        frames.push(frame)
        if (frame.type === 'response.create') {
          const id = `r-cache-${++creates}`
          send(socket, 'response.created', { id })
          send(socket, 'response.completed', response(id, [message(`m-${id}`, `Reply ${id}`)]))
        }
      })
    })

    const model = createOpenAICodexHarnessModel({
      getConfig: () => ({ provider: 'openai-codex', model: 'gpt-6-luna' }),
      resolveCredentials: async () => ({
        provider: 'openai-codex',
        credentialId: 'cred-cache-switch',
        accountId: 'acc-cache-switch',
        access: jwt,
        refresh: 'refresh',
        expires: Date.now() + 100_000,
      }),
      registerAbortController: () => () => {},
      connectResponsesSocket: (_url, headers, observer) => connectLoopbackResponsesSocket(
        `ws://127.0.0.1:${address.port}/responses`,
        headers,
        observer,
      ),
    })

    try {
      const sessionPrefix = [{
        id: 'project-memory',
        metadata: { placement: 'session_prefix', source: 'project-memory' },
        content: [text('Project memory baseline.')],
      }]
      const idleSteering = { subscribeSteering: () => () => {}, receiveSteering: async () => [] }
      const core = createHarnessCore({ model, tools: [] })

      // Turn 1 starts at off (effort: 'none', summary: 'none')
      for await (const _ of core.runTurn({
        sessionId: 'off-to-high-session',
        message: [text('Turn 1 at off')],
        context: sessionPrefix,
        reasoning: { enabled: false, effort: 'none', summary: 'none' },
        ...idleSteering,
        automaticTokenCompaction: false,
      })) { /* consume */ }

      // Turn 2 switches off -> high AND attaches turn-scoped agent result context:
      // top-level reasoning stays { effort: 'none', summary: 'auto' } AND WebSocket continues from r-cache-1!
      for await (const _ of core.runTurn({
        sessionId: 'off-to-high-session',
        message: [text('Turn 2 at high with settled child notice')],
        context: [
          ...sessionPrefix,
          { id: 'agent-result-1', content: [text('Subagent A completed.')] },
        ],
        reasoning: { enabled: true, effort: 'high', summary: 'auto' },
        ...idleSteering,
        automaticTokenCompaction: false,
      })) { /* consume */ }

      expect(connections).toBe(1)
      expect(frames[0]?.reasoning).toEqual({ effort: 'none', summary: 'detailed' })
      expect(frames[1]?.reasoning).toEqual({ effort: 'none', summary: 'detailed' })
      expect(frames[1]?.previous_response_id).toBe('r-cache-1')
      expect(JSON.stringify(frames[1]?.input)).toContain('Subagent A completed.')
      expect(frames[1]?.input).toEqual(expect.arrayContaining([
        { type: 'configuration_update', reasoning: { effort: 'high' } },
      ]))

      // Turn-1 forked subagent at high seeded with parent's xhigh baseline keeps top-level effort='xhigh' + configuration_update('high')!
      for await (const _ of core.runTurn({
        sessionId: 'fork-child-turn1',
        message: [text('Fork child assignment')],
        context: [
          ...sessionPrefix,
          {
            id: 'agent-identity:task-fork-1',
            metadata: {
              placement: 'fork_prefix',
              forkMessageIndex: 0,
              forkTaskId: 'task-fork-1',
              parentReasoningBaseline: { enabled: true, effort: 'xhigh', summary: 'auto' },
            },
            content: [text('Fork child identity')],
          },
        ],
        reasoning: { enabled: true, effort: 'high', summary: 'auto' },
        ...idleSteering,
        automaticTokenCompaction: false,
      })) { /* consume */ }

      expect(frames[2]?.reasoning).toEqual({ effort: 'xhigh', summary: 'detailed' })
      expect(frames[2]?.input).toEqual(expect.arrayContaining([
        { type: 'configuration_update', reasoning: { effort: 'high' } },
      ]))
    } finally {
      model.close()
    }
  })

  it('resets previous_response_id instead of chaining across a changed prompt_cache_key on the same WebSocket', async () => {
    const frames: Array<Record<string, unknown>> = []
    const answer = (index: number) => ({
      type: 'message' as const,
      role: 'assistant' as const,
      id: `m-${index}`,
      status: 'completed' as const,
      content: [{ type: 'output_text' as const, text: `Reply ${index}`, annotations: [] }],
    })
    const user = (value: string) => ({ role: 'user' as const, content: [{ type: 'input_text' as const, text: value }] })
    const transport = new ResponsesWebSocketTransport('https://api.openai.com/v1', {}, (_url, _headers, observer) => {
      queueMicrotask(() => observer.opened())
      return {
        readyState: 1,
        send(raw: string) {
          frames.push(JSON.parse(raw))
          const index = frames.length
          queueMicrotask(() => observer.message(JSON.stringify({
            type: 'response.completed',
            response: response(`resp-${index}`, [answer(index)]),
          })))
        },
        close() {},
      }
    }, { scope: 'session' })
    transports.push(transport)
    const firstUser = user('Turn 1')
    const secondUser = user('Turn 2')
    const turn1Input = [firstUser]
    for await (const _ of transport.stream({
      model: 'gpt-6.2-sol',
      stream: true,
      store: false,
      prompt_cache_key: 'cache-key-a',
      input: turn1Input,
    }, { sessionId: 'ws-cache-key', turnId: 't1', signal: new AbortController().signal, historyInput: turn1Input })) { /* drain */ }

    const turn2Input = [firstUser, answer(1), secondUser]
    for await (const _ of transport.stream({
      model: 'gpt-6.2-sol',
      stream: true,
      store: false,
      prompt_cache_key: 'cache-key-b',
      input: turn2Input,
    }, { sessionId: 'ws-cache-key', turnId: 't2', signal: new AbortController().signal, historyInput: turn2Input })) { /* drain */ }

    expect(frames).toHaveLength(2)
    expect(frames[0]?.previous_response_id).toBeNull()
    expect(frames[1]?.previous_response_id).toBeNull()
    expect(frames[1]?.prompt_cache_key).toBe('cache-key-b')
    expect(frames[1]?.input).toEqual(turn2Input)
  })
})
