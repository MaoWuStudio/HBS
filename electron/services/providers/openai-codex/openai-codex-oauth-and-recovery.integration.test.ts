// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import {
  createHarnessCore,
  HarnessAbortError,
  type HarnessEvent,
  type HarnessModel,
  type HarnessModelRequest,
  type HarnessTool,
} from '@hongbaoshu/harness-core'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'

const harness = vi.hoisted(() => ({
  resolveProviderOAuthCredentials: vi.fn(),
  connect: vi.fn(),
  send: vi.fn(),
  storageRoot: '',
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock({
  net: {
    WebSocket: class extends EventTarget {
      readyState = 1
      readonly close = vi.fn(() => { this.readyState = 3 })
      constructor(url: string, init: { headers: Record<string, string> }) {
        super()
        harness.connect(this, url, init.headers)
        queueMicrotask(() => this.dispatchEvent(new Event('open')))
      }
      send(frame: string) { harness.send(this, JSON.parse(frame)) }
    },
  },
}).electronMock)

vi.mock('../auth/provider-oauth-service', () => ({
  resolveProviderOAuthCredentials: harness.resolveProviderOAuthCredentials,
}))

vi.mock('../../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => harness.storageRoot,
}))

import {
  issueApprovalReviewerProviderTransportPolicy,
} from '../protocol/approval-reviewer-provider-transport-policy'
import { closeDatabase, createSession, getDb } from '../../persistence/database/app-database'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { HbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import type { ProviderOAuthCredentials } from '../auth/provider-oauth'
import { connectLoopbackResponsesSocket } from '../openai-responses/test-support/loopback-responses-socket'
import { collectModelEvents, createTestHarnessModelRequest, textPart } from '../test-support'
import { createOpenAICodexHarnessModel } from './openai-codex-harness-model'
import { OpenAICodexOAuthProvider } from './openai-codex-oauth-provider'

describe('OpenAI Codex OAuth provider lifecycle', () => {
  const MODEL = 'gpt-5.5'

  const CREDENTIALS: Readonly<ProviderOAuthCredentials> = Object.freeze({
    provider: 'openai-codex' as const,
    credentialId: 'test-account',
    accountId: 'chatgpt-test-account',
    access: 'test-token',
    refresh: 'test-refresh-token',
    expires: Date.now() + 5 * 60_000,
  })

  function modelRequest(
    sessionId: string,
    signal = new AbortController().signal,
  ): HarnessModelRequest {
    return createTestHarnessModelRequest({
      sessionId,
      turnId: `${sessionId}:turn`,
      modelId: MODEL,
      messages: Object.freeze([Object.freeze({
        role: 'user' as const,
        content: Object.freeze([textPart('test')]),
      })]),
      cacheHint: Object.freeze({ key: `${sessionId}:cache`, stablePrefixMessageCount: 0 }),
      signal,
    })
  }

  function createProvider(
    onOauthCredentialsUpdated?: (credentials: ProviderOAuthCredentials) => void,
  ) {
    return new OpenAICodexOAuthProvider({
      provider: 'openai-codex',
      model: MODEL,
      oauthCredentials: CREDENTIALS,
      credentialIdentity: 'oauth:test-account',
      ...(onOauthCredentialsUpdated ? { onOauthCredentialsUpdated } : {}),
    })
  }

  async function collectProviderChunks(
    provider: OpenAICodexOAuthProvider,
    input: Readonly<{
      sessionId: string
      signal?: AbortSignal
    }>,
  ) {
    const chunks = []
    for await (const chunk of provider.sendMessage({
      messages: [{ role: 'user', content: 'review this' }],
      sessionId: input.sessionId,
      ...(input.signal ? { signal: input.signal } : {}),
    })) chunks.push(chunk)
    return chunks
  }

  beforeEach(() => {
    vi.clearAllMocks()

    harness.resolveProviderOAuthCredentials.mockResolvedValue(CREDENTIALS)
    harness.send.mockImplementation((socket: EventTarget) => {
      socket.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'response.completed',
        response: { id: 'response-1', status: 'completed', model: MODEL, output: [] } }) }))
    })
  })

  it('exposes one stable Core model surface without changing the provider identity', () => {
    const provider = createProvider()

    expect(provider.harnessModel).toBe(provider.harnessModel)
    expect(provider.harnessModel.capabilities).toEqual({
      toolCalls: true,
      reasoning: true,
    })
    expect(provider.name).toBe('openai-codex-oauth')
  })

  it('exposes the strict Reviewer HarnessModel only under a Main-issued transport policy', () => {
    const config = {
      provider: 'openai-codex',
      model: MODEL,
      oauthCredentials: CREDENTIALS,
      credentialIdentity: 'oauth:test-account',
    } as const
    const reviewer = new OpenAICodexOAuthProvider(config, {
      approvalReviewerProviderTransportPolicy:
        issueApprovalReviewerProviderTransportPolicy(),
    })
    const forged = new OpenAICodexOAuthProvider(config, {
      approvalReviewerProviderTransportPolicy: Object.freeze({
        owner: 'main',
        forceNativeStructuredTransport: true,
      }) as never,
    })

    expect(reviewer.harnessModel.capabilities).toEqual({
      toolCalls: true,
      reasoning: true,
      finalOutputJsonSchema: true,
    })
    expect(forged.harnessModel.capabilities?.finalOutputJsonSchema).not.toBe(true)
    expect(harness.resolveProviderOAuthCredentials).not.toHaveBeenCalled()
  })

  it('fails ordinary legacy chat closed without resolving credentials or sampling', async () => {
    const chunks = await collectProviderChunks(createProvider(), {
      sessionId: 'ordinary-chat',
    })

    expect(chunks).toEqual([expect.objectContaining({
      type: 'error',
      code: 'legacy_provider_dispatch_unavailable',
    })])
    expect(harness.resolveProviderOAuthCredentials).not.toHaveBeenCalled()
    expect(harness.send).not.toHaveBeenCalled()
  })

  it('fails the raw model closed when the current principal differs from its admitted owner', async () => {
    harness.resolveProviderOAuthCredentials.mockResolvedValueOnce({
      ...CREDENTIALS,
      credentialId: 'different-account',
      access: 'other-token',
    })
    const provider = createProvider()

    const events = await collectModelEvents(
      provider.harnessModel.stream(modelRequest('credential-drift-session')),
    )

    expect(events).toEqual([expect.objectContaining({
      type: 'error',
      code: 'openai_codex_credentials_missing',
    })])
    expect(harness.send).not.toHaveBeenCalled()
  })

  it('admits a refreshed token only for the unchanged subscription principal', async () => {
    const onOauthCredentialsUpdated = vi.fn()
    const refreshed = Object.freeze({
      ...CREDENTIALS,
      access: 'refreshed-token',
      refresh: 'refreshed-refresh-token',
      expires: Date.now() + 10 * 60_000,
    })
    harness.resolveProviderOAuthCredentials.mockImplementationOnce(
      async (
        _provider: string,
        options?: { onUpdated?: (value: ProviderOAuthCredentials) => void },
      ) => {
        options?.onUpdated?.(refreshed)
        return refreshed
      },
    )
    const provider = createProvider(onOauthCredentialsUpdated)

    await collectModelEvents(provider.harnessModel.stream(modelRequest('refresh-session')))

    expect(harness.connect).toHaveBeenCalledWith(expect.anything(), expect.anything(),
      expect.objectContaining({ Authorization: 'Bearer refreshed-token' }))
    expect(onOauthCredentialsUpdated).toHaveBeenCalledWith(refreshed)
  })

  it('keeps concurrent raw-model cancellation scoped to the requested session', async () => {
    harness.send.mockImplementation(() => {})
    const provider = createProvider()
    const first = collectModelEvents(provider.harnessModel.stream(modelRequest('session-a')))
    const second = collectModelEvents(provider.harnessModel.stream(modelRequest('session-b')))
    await vi.waitFor(() => expect(harness.send).toHaveBeenCalledTimes(2))

    provider.stop('session-a')
    await expect(first).rejects.toBeInstanceOf(HarnessAbortError)
    expect(harness.connect.mock.calls[0]?.[0].readyState).toBe(3)
    expect(harness.connect.mock.calls[1]?.[0].readyState).toBe(1)

    provider.stop('session-b')
    await expect(second).rejects.toBeInstanceOf(HarnessAbortError)
  })

  it('does not open a raw stream when stopped during credential refresh', async () => {
    let finishCredentialResolution: ((credentials: typeof CREDENTIALS) => void) | undefined
    harness.resolveProviderOAuthCredentials.mockReturnValueOnce(new Promise((resolve) => {
      finishCredentialResolution = resolve
    }))
    const provider = createProvider()
    const turn = collectModelEvents(
      provider.harnessModel.stream(modelRequest('credential-wait-session')),
    )
    await vi.waitFor(() => expect(harness.resolveProviderOAuthCredentials).toHaveBeenCalledOnce())

    provider.stop('credential-wait-session')
    finishCredentialResolution?.(CREDENTIALS)

    await expect(turn).rejects.toBeInstanceOf(HarnessAbortError)
    expect(harness.send).not.toHaveBeenCalled()
  })

  it('rejects new legacy and raw-model work after the provider is destroyed', async () => {
    const provider = createProvider()
    provider.destroy()

    await expect(collectProviderChunks(provider, {
      sessionId: 'destroyed-legacy',
    })).resolves.toEqual([expect.objectContaining({ type: 'error' })])
    await expect(collectModelEvents(
      provider.harnessModel.stream(modelRequest('destroyed-raw-model')),
    )).resolves.toEqual([expect.objectContaining({
      type: 'error',
      code: 'openai_codex_credentials_missing',
    })])
    expect(harness.send).not.toHaveBeenCalled()
  })

  it('destroys only raw-model websocket sessions owned by that provider instance', async () => {
    const firstProvider = createProvider()
    const secondProvider = createProvider()
    await collectModelEvents(firstProvider.harnessModel.stream(modelRequest('first-session')))
    await collectModelEvents(secondProvider.harnessModel.stream(modelRequest('second-session')))
    const [first, second] = harness.connect.mock.calls
    expect(first![2]['x-client-request-id']).not.toBe(second![2]['x-client-request-id'])
    firstProvider.destroy()
    expect(first![0].close).toHaveBeenCalledOnce()
    expect(second![0].close).not.toHaveBeenCalled()

    secondProvider.destroy()
    expect(second![0].close).toHaveBeenCalledOnce()
  })

  it('closes every session when its owner is destroyed during runtime teardown', async () => {
    const provider = createProvider()
    await collectModelEvents(provider.harnessModel.stream(modelRequest('first-session')))
    await collectModelEvents(provider.harnessModel.stream(modelRequest('second-session')))
    expect(harness.connect).toHaveBeenCalledTimes(2)
    provider.destroy()
    provider.destroy()
    for (const [socket] of harness.connect.mock.calls) expect(socket.close).toHaveBeenCalledOnce()
  })
})

describe('Codex OAuth WebSocket delivery and SQLite tool argument recovery', () => {
  const parent = path.resolve('.tmp/test-artifacts/codex-argument-recovery')
  const sessionId = 'codex-argument-recovery'
  const modelId = 'gpt-5.3-codex'
  const jwt = `e30.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'synthetic-account' } })).toString('base64url')}.synthetic`

  function toolDefinition(required: boolean) {
    return {
      name: 'count_value',
      inputSchema: {
        type: 'object' as const, properties: { n: { type: 'number' as const } },
        ...(required ? { required: ['n'] } : {}), additionalProperties: false,
      },
    }
  }

  interface ToolArgumentsFixture {
    argumentsJson: string
    addedArguments?: string
    deltas?: readonly string[]
    doneArguments?: string | null
    finalArguments?: string
  }
  type SampleArguments = readonly (string | ToolArgumentsFixture)[] | undefined

  function responseEvents(argumentsList: SampleArguments, sample: number, startCallsTogether = false) {
    const calls = argumentsList?.map<ToolArgumentsFixture>(value => typeof value === 'string' ? { argumentsJson: value } : value)
    const output = calls
      ? calls.map((call, index) => ({
        type: 'function_call', id: `fc_${sample}_${index}`, call_id: `call_${sample}_${index}`,
        name: 'count_value', arguments: call.finalArguments ?? call.argumentsJson, status: 'completed',
      }))
      : [{ type: 'message', id: `message_${sample}`, role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'Finished.', annotations: [] }] }]
    const response = { id: `response_${sample}`, model: modelId, status: 'completed', output, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }
    const events: object[] = [{ type: 'response.created', response: { ...response, status: 'in_progress', output: [] } }]
    if (calls) for (const [index, call] of calls.entries()) {
      const item = output[index]
      events.push({ type: 'response.output_item.added', output_index: index, item: { ...item, arguments: call.addedArguments ?? '', status: 'in_progress' } })
      for (const delta of call.deltas ?? [call.argumentsJson]) events.push({ type: 'response.function_call_arguments.delta', output_index: index, item_id: item.id, delta })
      if (call.doneArguments !== null) events.push({ type: 'response.function_call_arguments.done', output_index: index, item_id: item.id, arguments: call.doneArguments ?? call.argumentsJson })
      events.push({ type: 'response.output_item.done', output_index: index, item })
    } else {
      const item = output[0]
      events.push(
        { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
        { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'Finished.' },
        { type: 'response.output_item.done', output_index: 0, item },
      )
    }
    events.push({ type: 'response.completed', response })
    if (!startCallsTogether) return events
    const isStart = (event: object) => 'type' in event && event.type === 'response.output_item.added'
    return [events[0]!, ...events.filter(isStart), ...events.slice(1).filter(event => !isStart(event))]
  }

  async function setupServer(plan: readonly SampleArguments[], startCallsTogether = false, rejection?: {
    readonly rejectUpgrade?: boolean
    readonly onFrame: (socket: WebSocket) => void
    readonly fetch: typeof fetch
  }) {
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0,
      ...(rejection?.rejectUpgrade ? { verifyClient: (_info, done) => done(false, 426, 'Upgrade unavailable') } : {}),
    })
    await new Promise<void>(resolve => server.once('listening', resolve))
    const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/backend-api/codex`
    const frames: Record<string, unknown>[] = []
    server.on('connection', socket => socket.on('message', raw => {
      frames.push(JSON.parse(raw.toString()) as Record<string, unknown>)
      if (rejection) { rejection.onFrame(socket); return }
      for (const event of responseEvents(plan[frames.length - 1], frames.length, startCallsTogether)) socket.send(JSON.stringify(event))
    }))
    const model = createOpenAICodexHarnessModel({
      getConfig: () => ({ provider: 'openai-codex', model: modelId, baseUrl, maxTokens: 1024, streamIdleTimeoutMs: 1000, providerFetch: rejection?.fetch }),
      resolveCredentials: async () => ({ provider: 'openai-codex', credentialId: 'synthetic-account', accountId: 'synthetic-account', access: jwt, refresh: 'synthetic', expires: Date.now() + 60_000 }),
      registerAbortController: () => () => {}, connectResponsesSocket: connectLoopbackResponsesSocket,
    })
    return {
      model, frames,
      async close() {
        model.close()
        for (const socket of server.clients) socket.terminate()
        await new Promise<void>(resolve => server.close(() => resolve()))
      },
    }
  }

  async function run(core: ReturnType<typeof createHarnessCore>, message: string, signal?: AbortSignal) {
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({ sessionId, message: [textPart(message)], automaticTokenCompaction: false, signal })) events.push(event)
    return events
  }

  function rejectedCall(argumentsJson: string) {
    return expect.objectContaining({ type: 'function_call', call_id: 'call_1_0', name: 'count_value', arguments: argumentsJson })
  }

  function expectRejectedCallResult(frame: Record<string, unknown>, argumentsJson: string) {
    expect(frame.input).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'function_call_output', call_id: 'call_1_0' })]))
    if (frame.previous_response_id) expect(frame.previous_response_id).toBe('response_1')
    else expect(frame.input).toEqual(expect.arrayContaining([rejectedCall(argumentsJson)]))
  }

  beforeEach(() => {
    fs.mkdirSync(parent, { recursive: true })
    harness.storageRoot = fs.mkdtempSync(path.join(parent, 'database-'))
    createSession({ id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
  })

  afterEach(async () => {
    await closeDatabase()
    if (path.dirname(harness.storageRoot) === parent) fs.rmSync(harness.storageRoot, { recursive: true, force: true })
  })

  describe('ordinary OAuth WebSocket delivery', () => {
    it.each(['upgrade', 'size', 'after-text', 'disconnect', 'http-eof', 'http-accepted-error', 'http-accepted-context'] as const)('allows one SSE POST only with early size rejection (%s)', async mode => {
      const success = responseEvents(undefined, 1)
      const sse = mode === 'http-accepted-context'
        ? [success[0], { type: 'error', status: 400, error: { code: 'context_length_exceeded', message: 'Maximum context length is 100 tokens.' } }]
        : mode === 'http-accepted-error'
          ? [success[0], { type: 'error', status: 500, error: { code: 'server_error', message: 'Fixture error after creation.' } }]
          : success
      const post = vi.fn<typeof fetch>(async () => new Response(
        mode === 'http-eof' ? 'data: [DONE]\n\n' : sse.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
        { headers: { 'content-type': 'text/event-stream' } },
      ))
      const upstream = await setupServer([], false, {
        rejectUpgrade: mode === 'upgrade',
        onFrame(socket) {
          if (mode === 'disconnect') { socket.terminate(); return }
          if (mode === 'after-text') socket.send(JSON.stringify({ type: 'response.created', response: { id: 'accepted' } }))
          socket.close(1009, 'fixture size limit')
        },
        fetch: post,
      })
      const request = createTestHarnessModelRequest({
        sessionId,
        turnId: 'ordinary-oversized',
        modelId: undefined,
        messages: [{ role: 'user', content: [textPart('请求内容 😀'.repeat(1024))] }],
        cacheHint: { key: sessionId, stablePrefixMessageCount: 0 },
      })
      const sample = () => collectModelEvents(upstream.model.stream(request))
      try {
        const events = await sample()
        expect(upstream.frames).toHaveLength(mode === 'upgrade' ? 0 : 1)
        if (mode === 'size' || mode === 'upgrade') {
          expect(events.at(-1)).toMatchObject({ type: 'done', finishReason: 'stop' })
          expect(post).toHaveBeenCalledOnce()
          const [url, init] = post.mock.calls[0]!
          expect(String(url)).toMatch(/\/backend-api\/codex\/responses$/u)
          expect(init?.method).toBe('POST')
          expect(new Headers(init?.headers).get('chatgpt-account-id')).toBe('synthetic-account')
          await sample()
          expect(upstream.frames).toHaveLength(mode === 'upgrade' ? 0 : 1)
          expect(post).toHaveBeenCalledTimes(2)
          upstream.model.releaseTurn?.(request.sessionId, request.turnId)
          await sample()
          expect(upstream.frames).toHaveLength(mode === 'upgrade' ? 0 : 2)
        } else if (mode === 'http-eof') {
          expect(post).toHaveBeenCalledOnce()
          expect(events.at(-1)).toMatchObject({ type: 'error', code: 'openai_codex_stream_early_eof', retryable: true })
        } else if (mode.startsWith('http-accepted-')) {
          expect(post).toHaveBeenCalledOnce()
          expect(events.at(-1)).toMatchObject({ type: 'error', retryable: false })
          expect(events.at(-1)).not.toMatchObject({ failure: { kind: 'context_window_exceeded' } })
        } else {
          expect(post).not.toHaveBeenCalled()
          expect(events.at(-1)).toMatchObject({ type: 'error', retryable: true })
        }
      } finally {
        upstream.model.releaseTurn?.(request.sessionId, request.turnId)
        await upstream.close()
      }
    })
  })

  describe.each([false, true])('Codex argument recovery with required=%s via Responses WebSocket, Core and SQLite', required => {
    it.each(['[1]', '{"n":', '{"n":1e309}', 'null'])(
      'fails only %s, runs a valid peer, and retains exact evidence after reopening', async invalid => {
        const upstream = await setupServer([[invalid, '{"n":1}'], undefined, undefined])
        const execute = vi.fn<HarnessTool['execute']>(() => ({ status: 'completed', content: [textPart('Counted.')] }))
        const create = () => createHarnessCore({ model: upstream.model, compactor: null, storage: new HbsHarnessStorage({ resolveDatabase: getDb }), tools: [{ ...toolDefinition(required), execute }] })
        try {
          let core = create()
          const events = await run(core, 'Count.')
          expect(events.at(-1)?.type, JSON.stringify(events)).toBe('turn_completed')
          expect(events.filter(event => event.type === 'tool_result').map(event => event.result.status)).toEqual(['failed', 'completed'])
          expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ arguments: { n: 1 } }))
          expect(upstream.frames).toHaveLength(2)
          expectRejectedCallResult(upstream.frames[1]!, invalid)
          const saved = await core.getSession(sessionId)
          const rejected = saved!.messages.flatMap(message => message.toolCalls ?? []).find(call => call.id === 'call_1_0')!
          expect(rejected.arguments).toBeNull()
          expect(rejected.argumentsJson).toBe(invalid)
          await closeDatabase()
          upstream.model.close()
          core = create()
          expect((await core.getSession(sessionId))!.messages).toEqual(saved!.messages)
          expect((await run(core, 'Continue.')).at(-1)?.type).toBe('turn_completed')
          expect(upstream.frames).toHaveLength(3)
          expect(upstream.frames[2]!.input).toEqual(expect.arrayContaining([rejectedCall(invalid)]))
          expect(execute).toHaveBeenCalledOnce()
        } finally { await upstream.close() }
      },
    )

    it.each([
      { label: 'argument-done buffer', deltas: ['{', '"n":'] },
      { label: 'delta-only buffer', deltas: ['{', '"n":'], doneArguments: null },
      { label: 'argument-done replacing an earlier buffer', deltas: ['{"earlier":'], doneArguments: '{"n":' },
      { label: 'initial item plus deltas', addedArguments: '{', deltas: ['"n":'], doneArguments: null },
    ])('retains the $label when final arguments are empty, including after SQLite reopen', async variant => {
      const invalid = '{"n":'
      const upstream = await setupServer([[{ argumentsJson: invalid, ...variant, finalArguments: '' },
        { argumentsJson: '{"n":1}', deltas: ['{"n"', ':1}'], doneArguments: null, finalArguments: '' }], undefined, undefined], true)
      const execute = vi.fn<HarnessTool['execute']>(() => ({ status: 'completed', content: [textPart('Counted.')] }))
      const create = () => createHarnessCore({ model: upstream.model, compactor: null, storage: new HbsHarnessStorage({ resolveDatabase: getDb }), tools: [{ ...toolDefinition(required), execute }] })
      try {
        let core = create()
        const events = await run(core, 'Count with empty final fields.')
        expect(events.at(-1)?.type, JSON.stringify(events)).toBe('turn_completed')
        expect(events.filter(event => event.type === 'tool_result').map(event => event.result.status)).toEqual(['failed', 'completed'])
        expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ arguments: { n: 1 } }))
        const saved = await core.getSession(sessionId)
        const assistant = saved!.messages.find(message => message.toolCalls?.some(call => call.id === 'call_1_0'))!
        expect(assistant.toolCalls).toContainEqual(expect.objectContaining({ id: 'call_1_0', arguments: null, argumentsJson: invalid }))
        expect(assistant.providerContinuation).toMatchObject({ protocol: 'openai-responses', data: { outputItems: expect.arrayContaining([rejectedCall(invalid)]) } })
        expectRejectedCallResult(upstream.frames[1]!, invalid)
        await closeDatabase()
        upstream.model.close()
        core = create()
        expect((await core.getSession(sessionId))!.messages).toEqual(saved!.messages)
        expect((await run(core, 'Continue after restart.')).at(-1)?.type).toBe('turn_completed')
        expect(upstream.frames[2]!.input).toEqual(expect.arrayContaining([rejectedCall(invalid)]))
        expect(execute).toHaveBeenCalledOnce()
      } finally { await upstream.close() }
    })
  })

  it('keeps a nonempty final argument value authoritative over earlier buffers', async () => {
    const invalid = '[9]'
    const upstream = await setupServer([[{ argumentsJson: invalid, deltas: ['{"earlier":'], doneArguments: '{"n":', finalArguments: invalid }], undefined])
    const execute = vi.fn<HarnessTool['execute']>(() => ({ status: 'completed', content: [textPart('Must not execute.')] }))
    try {
      const core = createHarnessCore({ model: upstream.model, compactor: null, tools: [{ ...toolDefinition(false), execute }] })
      expect((await run(core, 'Reject final value.')).at(-1)?.type).toBe('turn_completed')
      const saved = await core.getSession(sessionId)
      expect(saved!.messages.flatMap(message => message.toolCalls ?? [])).toContainEqual(expect.objectContaining({ arguments: null, argumentsJson: invalid }))
      expect(execute).not.toHaveBeenCalled()
    } finally { await upstream.close() }
  })

  it.each([
    { label: 'an entirely empty argument stream', deltas: [], doneArguments: null },
    { label: 'argument-done replacing an earlier buffer with empty text', deltas: ['{"earlier":'], doneArguments: '' },
  ])('accepts $label as defaults for an optional schema', async variant => {
    const upstream = await setupServer([[{ argumentsJson: '', ...variant, finalArguments: '' }], undefined])
    const execute = vi.fn<HarnessTool['execute']>(() => ({ status: 'completed', content: [textPart('Defaults.')] }))
    try {
      const core = createHarnessCore({ model: upstream.model, compactor: null, tools: [{ ...toolDefinition(false), execute }] })
      expect((await run(core, 'Use empty defaults.')).at(-1)?.type).toBe('turn_completed')
      expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ arguments: {} }))
    } finally { await upstream.close() }
  })

  it('accepts an actual empty-object call when every property is optional', async () => {
    const upstream = await setupServer([['{}'], undefined])
    const execute = vi.fn<HarnessTool['execute']>(() => ({ status: 'completed', content: [textPart('Empty is valid.')] }))
    try {
      const core = createHarnessCore({ model: upstream.model, compactor: null, tools: [{ ...toolDefinition(false), execute }] })
      expect((await run(core, 'Use defaults.')).at(-1)?.type).toBe('turn_completed')
      expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ arguments: {} }))
    } finally { await upstream.close() }
  })

  it('lets the model correct a rejected input on a later call without replaying it', async () => {
    const invalid = '{"n":'
    const upstream = await setupServer([[invalid], ['{"n":2}'], undefined])
    const execute = vi.fn<HarnessTool['execute']>(() => ({ status: 'completed', content: [textPart('Corrected.')] }))
    try {
      const core = createHarnessCore({ model: upstream.model, compactor: null, tools: [{ ...toolDefinition(false), execute }] })
      const events = await run(core, 'Correct the count.')
      expect(events.at(-1)?.type).toBe('turn_completed')
      expect(events.filter(event => event.type === 'tool_result').map(event => event.result.status)).toEqual(['failed', 'completed'])
      expect(execute).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ arguments: { n: 2 } }))
      expect(upstream.frames).toHaveLength(3)
      expectRejectedCallResult(upstream.frames[1]!, invalid)
    } finally { await upstream.close() }
  })

  it('keeps user cancellation during malformed argument streaming from executing or replaying the call', async () => {
    const upstream = await setupServer([['[1]'], undefined])
    const controller = new AbortController()
    const execute = vi.fn<HarnessTool['execute']>(() => ({ status: 'completed', content: [textPart('Must not execute.')] }))
    const model: HarnessModel = { async *stream(request) {
      for await (const event of upstream.model.stream(request)) {
        yield event
        if (event.type === 'tool_call_delta' && event.argumentsDelta.includes('[1]')) controller.abort()
      }
    } }
    try {
      const core = createHarnessCore({ model, compactor: null, tools: [{ ...toolDefinition(false), execute }] })
      expect((await run(core, 'Count.', controller.signal)).at(-1)?.type).toBe('turn_cancelled')
      expect(execute).not.toHaveBeenCalled()
      expect(upstream.frames).toHaveLength(1)
      expect((await run(core, 'Do independent work.')).at(-1)?.type).toBe('turn_completed')
      expect(upstream.frames).toHaveLength(2)
      expect(execute).not.toHaveBeenCalled()
    } finally { await upstream.close() }
  })
})
