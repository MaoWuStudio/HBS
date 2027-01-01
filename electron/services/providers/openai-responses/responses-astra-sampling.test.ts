// SPDX-License-Identifier: MPL-2.0
import type { ProviderReceiveTiming } from '../protocol/provider-request-manifest-observer'
import {
  createHarnessCore,
  createInMemoryHarnessStorage,
  type HarnessModelRequest,
  type HarnessProviderContinuation,
} from '@hongbaoshu/harness-core'
import { normalizeProviderMessageMetadata } from '@shared/providers/messageMetadata'
import { parseAstraTurnOptions, type AstraTurnOptions } from '@shared/providers/openaiAstra'
import { describe, expect, it, vi } from 'vitest'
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

import {
  collectModelEvents,
  createTestHarnessModelRequest,
  createTestProviderConfig,
  textPart,
} from '../test-support'
import { matchingIntervals, projectAstraMedia, type AstraSource, type VideoSource } from './astra-media'
import { withAstraTurn } from './astra-turn'
import { createResponsesHarnessModel } from './harness-model'
import type {
  OpenAIResponsesRequestBody,
  OpenAIResponsesStreamEvent,
} from './index'
import { OpenAIResponsesProvider } from './provider'
import { ResponsesWebSocketTransport } from './responses-websocket'
import { mapResponsesUsage } from './stream-aggregator'
import { connectLoopbackResponsesSocket } from './test-support/loopback-responses-socket'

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
