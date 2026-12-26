// SPDX-License-Identifier: MPL-2.0
import { listenOnFetchLoopback } from '../testing/fetch-loopback-server'
import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { googleVertexBaseUrl } from '@shared/providers/googleVertex'
import { GEMINI_RESPONSE_RECORDING_METADATA_KEY } from '@shared/providers/providerResponseRecording'
import { OpenAICompatibleProvider } from '../openai-compatible/openai-compatible-core'
import { createTestHarnessModelRequest, createTestProviderConfig } from '../test-support'
import {
  ProviderResponseRecordingService,
  installProviderResponseRecordingService,
  type ProviderResponseRecordingPorts,
} from './provider-response-recording'

const transport = vi.hoisted(() => ({ fetch: vi.fn<typeof fetch>() }))
vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({ net: { fetch: transport.fetch } }).electronMock)

describe('session-scoped raw Provider responses', () => {
  let root: string, service: ProviderResponseRecordingService, ports: ProviderResponseRecordingPorts
  let sessions: Map<string, Record<string, unknown>>
  const context = { sessionId: 'target', turnId: 'turn-1', requestId: 'request-1', provider: 'google', model: 'gemini-test' }

  beforeEach(async () => {
    const parent = path.resolve('.tmp/test-artifacts'); await mkdir(parent, { recursive: true })
    root = await mkdtemp(path.join(parent, 'response-recording-'))
    sessions = new Map([['target', { preferredApiProvider: 'google', unrelated: 'retained' }], ['other', { preferredApiProvider: 'google' }]])
    ports = { directory: () => root, readSession: id => { const value = sessions.get(id); if (!value) throw new Error('session_not_found'); return value }, writePreference: (id, preference) => { sessions.set(id, { ...sessions.get(id), [GEMINI_RESPONSE_RECORDING_METADATA_KEY]: preference }) }, openDirectory: vi.fn(async () => {}) }
    service = new ProviderResponseRecordingService(ports)
  })

  afterEach(async () => {
    await service.dispose()
    expect(root.startsWith(path.resolve('.tmp/test-artifacts') + path.sep)).toBe(true)
    await rm(root, { recursive: true, force: true })
  })

  async function saved() {
    const state = await service.get({ sessionId: 'target' })
    const directory = path.join(state.directory, state.lastRecording!.id)
    const manifest = JSON.parse((await readFile(path.join(directory, 'manifest.jsonl'), 'utf8')).trimEnd().split('\n').at(-1)!)
    const body = manifest.bodyFile ? await readFile(path.join(directory, manifest.bodyFile), 'utf8') : undefined
    return { state, directory, manifest, body }
  }

  it('preserves diagnostic parameters and the exact hash of a large recorded request', async () => {
    await service.set({ sessionId: 'target', enabled: true })
    const request = JSON.stringify({ messages: [{ content: 'A'.repeat(1024 * 1024) }], temperature: 0.2, stream: false })
    const recordedFetch = service.createFetch(context, async () => Response.json({ ok: true }), [])!
    await (await recordedFetch('https://example.test/v1/chat/completions', { method: 'POST', body: request })).text()
    const { manifest } = await saved()
    expect(manifest.requestBodySha256).toBe(createHash('sha256').update(request).digest('hex'))
    expect(manifest.requestParameters).toEqual({ temperature: 0.2, stream: false })
  })

  it('defaults off, persists only the selected session and does not inherit opt-in across forks', async () => {
    const stubTransport = vi.fn(async () => new Response('ok'))
    expect(service.createFetch(context, stubTransport, [])).toBeUndefined()
    await service.set({ sessionId: 'target', enabled: true })
    expect(service.createFetch(context, stubTransport, [])).toBeTypeOf('function')
    expect(service.createFetch({ ...context, sessionId: 'other' }, stubTransport, [])).toBeUndefined()
    expect(service.createFetch({ ...context, provider: 'deepseek' }, stubTransport, [])).toBeUndefined()
    sessions.set('other', { ...sessions.get('target') })
    expect(service.isEnabled('other')).toBe(false)
    expect(new ProviderResponseRecordingService(ports).isEnabled('target')).toBe(true)
    expect(sessions.get('target')?.unrelated).toBe('retained')
    expect(await readdir(root)).toEqual([])
    await expect(service.set({ sessionId: 'target', enabled: 'yes' })).rejects.toThrow('boolean')
    await expect(service.open({ sessionId: '../../outside' })).rejects.toThrow('session_not_found')
  })

  it('captures exact SSE bytes across Unicode chunks, preserves the response and excludes credentials and headers', async () => {
    await service.set({ sessionId: 'target', enabled: true })
    const secret = 'AIza-synthetic-capture-secret'
    const text = 'data: {"choices":[{"delta":{"content":"中文规划 ' + secret + '"}}]}\n\ndata: [DONE]\n\n'
    const bytes = Buffer.from(text)
    const source = new Response(new ReadableStream({ start(controller) { for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.subarray(i, i + 3)); controller.close() } }), { headers: { 'content-type': 'text/event-stream', 'set-cookie': 'private-cookie', 'x-request-id': 'response-1' } })
    const stubTransport = vi.fn(async () => source)
    const recordedFetch = service.createFetch(context, stubTransport, [secret])!
    const response = await recordedFetch('https://example.test/v1/chat/completions?key=' + secret, { method: 'POST', headers: { authorization: 'Bearer ' + secret }, body: JSON.stringify({ model: 'gemini-test', stream: true, messages: ['request-only-sensitive'] }) })
    expect(response.status).toBe(source.status)
    expect(response.headers.get('set-cookie')).toBe('private-cookie')
    expect(await response.text()).toBe(text)
    const { state, manifest, body } = await saved()
    expect(body).toBe(text.replace(secret, '[REDACTED_CREDENTIAL]'))
    expect(manifest).toMatchObject({ sessionId: 'target', turnId: 'turn-1', requestId: 'request-1', status: 'complete', sseDone: true, transportEof: true, providerRequestId: 'response-1', redactions: 1, endpoint: 'https://example.test/v1/chat/completions', requestParameters: { model: 'gemini-test', stream: true } })
    expect(manifest.sha256).toBe(createHash('sha256').update(body!).digest('hex'))
    expect(state.activeRequests).toBe(0)
    expect(JSON.stringify(manifest) + body).not.toMatch(/private-cookie|request-only-sensitive|Bearer|AIza-synthetic/u)
    expect(stubTransport).toHaveBeenCalledTimes(1)
  })

  it('records non-streaming responses and HTTP failures in separate attempts without replaying requests', async () => {
    await service.set({ sessionId: 'target', enabled: true })
    const body = JSON.stringify({ choices: [{ message: { content: '正文' } }] })
    const recordedFetch = service.createFetch(context, async () => new Response(body, { status: 429, headers: { 'content-type': 'application/json' } }), [])!
    for (let i = 0; i < 5; i++) {
      expect(await (await recordedFetch('https://example.test/completions')).text()).toBe(body)
      const current = await saved()
      expect(current.manifest.status, JSON.stringify(current.state)).toBe('complete')
    }
    const { state, manifest } = await saved()
    expect(manifest, JSON.stringify(state)).toMatchObject({ status: 'complete', responseStatus: 429, bodyFile: 'response.json' })
    expect((await readdir(state.directory)).length).toBe(5)
    expect((await new ProviderResponseRecordingService(ports).get({ sessionId: 'target' })).lastRecording?.status).toBe('complete')
  })

  it('stops recording immediately when disabled without stopping the model response or deleting old bytes', async () => {
    await service.set({ sessionId: 'target', enabled: true })
    let source!: ReadableStreamDefaultController<Uint8Array>
    const recordedFetch = service.createFetch(context, async () => new Response(new ReadableStream({ start(controller) { source = controller } }), { headers: { 'content-type': 'text/event-stream' } }), [])!
    const response = await recordedFetch('https://example.test/completions')
    const reader = response.body!.getReader()
    source.enqueue(Buffer.from('first\n'))
    expect(Buffer.from((await reader.read()).value!).toString()).toBe('first\n')
    await service.set({ sessionId: 'target', enabled: false })
    source.enqueue(Buffer.from('second\n')); source.close()
    expect(Buffer.from((await reader.read()).value!).toString()).toBe('second\n')
    await reader.read()
    const { body, manifest } = await saved()
    expect(body).toBe('first\n')
    expect(manifest).toMatchObject({ status: 'stopped', endReason: 'disabled' })
  })

  it('distinguishes partial cancellation from an SDK cancellation after the SSE terminal marker', async () => {
    await service.set({ sessionId: 'target', enabled: true })
    for (const done of [false, true]) {
      const recordedFetch = service.createFetch(context, async () => new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(done ? 'data: [DONE]\n\n' : 'data: partial\n\n')) } }), { headers: { 'content-type': 'text/event-stream' } }), [])!
      const response = await recordedFetch('https://example.test/completions'), reader = response.body!.getReader()
      await reader.read(); await reader.cancel()
      const current = await saved()
      expect(current.manifest, JSON.stringify(current.state)).toMatchObject({ status: done ? 'complete' : 'interrupted', transportEof: false })
    }
  })

  it('keeps storage failures out of the model result and reports the recording failure', async () => {
    const file = path.join(root, 'not-a-directory'); await writeFile(file, 'retained')
    ports.directory = () => file
    await service.set({ sessionId: 'target', enabled: true })
    const source = new Response('model response')
    const recordedFetch = service.createFetch(context, async () => source, [])!
    expect(await (await recordedFetch('https://example.test/completions')).text()).toBe('model response')
    expect((await service.get({ sessionId: 'target' })).lastError).toBeTruthy()
    expect(await readFile(file, 'utf8')).toBe('retained')
  })

  it('retains a partial response on network failure and reports unfinished journals after restart', async () => {
    await service.set({ sessionId: 'target', enabled: true })
    let source!: ReadableStreamDefaultController<Uint8Array>
    const recordedFetch = service.createFetch(context, async () => new Response(new ReadableStream({ start(controller) { source = controller } }), { headers: { 'content-type': 'text/event-stream' } }), [])!
    const reader = (await recordedFetch('https://example.test/completions')).body!.getReader()
    source.enqueue(Buffer.from('data: first\n\n')); await reader.read()
    const failure = new Error('connection lost'); source.error(failure)
    await expect(reader.read()).rejects.toBe(failure)
    const current = await saved()
    expect(current.manifest).toMatchObject({ status: 'interrupted', endReason: 'network_error' })
    expect(current.body).toBe('data: first\n\n')
    await appendFile(path.join(current.directory, 'manifest.jsonl'), '{"unfinished":')
    expect((await new ProviderResponseRecordingService(ports).get({ sessionId: 'target' })).lastRecording?.status).toBe('interrupted')
  })

  it('extracts native :streamGenerateContent stream flag and generationConfig thinkingConfig parameters', async () => {
    await service.set({ sessionId: 'target', enabled: true })
    const recordedFetch = service.createFetch(context, async () => Response.json({ candidates: [] }), [])!
    await recordedFetch('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse', {
      method: 'POST',
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: 'hi' }] }],
        generationConfig: {
          temperature: 0.7,
          maxOutputTokens: 1024,
          thinkingConfig: { includeThoughts: true, thinkingLevel: 'HIGH' },
        },
      }),
    })
    const { manifest } = await saved()
    expect(manifest.stream).toBe(true)
    expect(manifest.requestParameters).toMatchObject({
      temperature: 0.7,
      maxOutputTokens: 1024,
      'google.includeThoughts': true,
      'google.thinkingLevel': 'HIGH',
    })
  })
})

describe('SDK fetch response recording integration', () => {
  afterEach(() => {
    transport.fetch.mockReset()
  })

  it.each(['google', 'google-vertex'])('records %s SDK fetch bytes before thought routing, with session isolation', async providerId => {
    const parent = path.resolve('.tmp/test-artifacts'); await mkdir(parent, { recursive: true })
    const root = await mkdtemp(path.join(parent, 'response-recording-sdk-'))
    const raw = [
      { id: 'wire-response', choices: [{ index: 0, delta: { role: 'assistant', content: '<thought>内部摘要', extra_content: { google: { thought: true } } }, finish_reason: null }] },
      { id: 'wire-response', choices: [{ index: 0, delta: { content: '</thought>Visible planning in content.' }, finish_reason: null }] },
      { id: 'wire-response', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join('') + 'data: [DONE]\n\n'
    let requests = 0
    const server = createServer((request, response) => { request.resume(); requests += 1; response.writeHead(200, { 'Content-Type': 'text/event-stream' }); response.end(raw) })
    const address = await listenOnFetchLoopback(server)
    const localEndpoint = `http://127.0.0.1:${address.port}/v1/chat/completions`
    transport.fetch.mockImplementation(async (input, init) => {
      const request = new Request(input, init)
      if (providerId === 'google-vertex') {
        expect(request.url).toBe(`${googleVertexBaseUrl('test-project')}/chat/completions`)
        expect(request.headers.get('Authorization')).toBeNull()
        expect(request.headers.get('x-goog-api-key')).toBe('synthetic-sdk-secret')
      }
      return fetch(localEndpoint, { method: request.method, headers: request.headers, body: await request.text(), signal: request.signal })
    })
    const metadata = new Map<string, Record<string, unknown>>([['target', { preferredApiProvider: providerId }], ['other', { preferredApiProvider: providerId }]])
    const service = new ProviderResponseRecordingService({ directory: () => root, readSession: id => metadata.get(id)!, writePreference: (id, value) => { metadata.set(id, { ...metadata.get(id), [GEMINI_RESPONSE_RECORDING_METADATA_KEY]: value }) }, openDirectory: async () => {} })
    const uninstall = installProviderResponseRecordingService(service)
    const provider = new OpenAICompatibleProvider(createTestProviderConfig({ provider: providerId, apiKey: 'synthetic-sdk-secret', baseUrl: providerId === 'google-vertex' ? googleVertexBaseUrl('test-project') : `http://127.0.0.1:${address.port}/v1`, model: 'gemini-test', maxTokens: undefined }))
    try {
      await service.set({ sessionId: 'target', enabled: true })
      for (const sessionId of ['target', 'other']) {
        const events = []
        for await (const event of provider.harnessModel.stream(createTestHarnessModelRequest({ sessionId, turnId: 'turn', requestId: 'request', modelId: 'gemini-test', cacheHint: { key: sessionId, stablePrefixMessageCount: 0 } }))) events.push(event)
        expect(events.filter(event => event.type === 'reasoning_delta').map(event => event.delta).join('')).toBe('内部摘要')
        expect(events.filter(event => event.type === 'text_delta').map(event => event.delta).join('')).toBe('Visible planning in content.')
      }
      await vi.waitFor(async () => expect((await service.get({ sessionId: 'target' })).activeRequests).toBe(0))
      const state = await service.get({ sessionId: 'target' })
      expect(state.supported).toBe(true)
      const directory = path.join(state.directory, state.lastRecording!.id)
      expect(await readFile(path.join(directory, 'response.sse'), 'utf8')).toBe(raw)
      expect(state.lastRecording?.status).toBe('complete')
      expect(await readdir(root)).toHaveLength(1)
      expect(requests).toBe(2)
      const manifest = await readFile(path.join(directory, 'manifest.jsonl'), 'utf8')
      expect(manifest).not.toContain('synthetic-sdk-secret')
      expect(JSON.parse(manifest.trimEnd().split('\n').at(-1)!)).toMatchObject({ provider: providerId })
    } finally {
      provider.destroy(); uninstall(); await service.dispose()
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
      expect(root.startsWith(parent + path.sep)).toBe(true)
      await rm(root, { recursive: true, force: true })
    }
  })
})
