// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  createInMemoryHarnessStorage,
  HarnessStorageWriteError,
  projectCompactionSourceMessages,
  projectModelMessages,
  type HarnessContentPart,
  type HarnessEvent,
  type HarnessExternalContext,
  type HarnessMessage,
  type HarnessModel,
  type HarnessSessionSnapshot,
  type HarnessTool,
  type JsonObject,
} from '../src/index.js'
import {
  collectEvents,
  contentText,
  createApproxHarnessCore,
  deterministicRuntimeServices,
  eventTypes,
  providerAbortError,
  RecordingStorage,
  scriptedModel,
  text,
} from './support/harnessTestHelpers.js'

function unusedTool(): HarnessTool {
  return {
    name: 'unused_lookup',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    execute: () => ({ status: 'completed', content: [text('unused')] }),
  }
}

const terminalMetadataFailures: ReadonlyArray<{
  name: string
  resolve: () => JsonObject | undefined
  message: RegExp
}> = [
  {
    name: 'resolver throws',
    resolve: () => { throw new Error('terminal metadata callback failed') },
    message: /terminal metadata callback failed/u,
  },
  {
    name: 'resolver returns non-JSON metadata',
    resolve: () => ({ invalid: Number.NaN }) as unknown as JsonObject,
    message: /resolveTerminalAssistantMetadata result/u,
  },
  {
    name: 'resolver returns oversized metadata',
    resolve: () => ({ staticRoute: 'unvalidated replacement', diagnostic: 'x'.repeat(66_000) }),
    message: /terminal assistant metadata exceeds 65536 durable characters/u,
  },
]

describe('Harness Core core turn execution and durable turn contract', () => {
  it('persists two text turns, sends history on the second, lists and deletes sessions', async () => {
    const fake = scriptedModel([
      [{ type: 'text_delta', delta: 'first answer' }, { type: 'done', finishReason: 'stop' }],
      [{ type: 'text_delta', delta: 'second answer' }, { type: 'done', finishReason: 'stop' }],
    ])
    const core = createApproxHarnessCore({ model: fake.model, runtimeServices: deterministicRuntimeServices() })

    const firstEvents = await collectEvents(core.runTurn({ sessionId: 'two-turns', message: [text('first question')] }))
    const secondEvents = await collectEvents(core.runTurn({ sessionId: 'two-turns', message: [text('second question')] }))

    expect(eventTypes(firstEvents)).toEqual(['turn_started', 'model_started', 'text_delta', 'turn_completed'])
    expect(eventTypes(secondEvents)).toEqual(['turn_started', 'model_started', 'text_delta', 'turn_completed'])
    expect(fake.requests[1]?.messages.map((entry) => entry.role)).toEqual(['user', 'assistant', 'user'])
    expect(fake.requests[1]?.messages.map(contentText)).toEqual(['first question', 'first answer', 'second question'])

    const saved = await core.getSession('two-turns')
    expect(saved?.messages.map((entry: HarnessMessage) => entry.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(saved?.messages.map(contentText)).toEqual(['first question', 'first answer', 'second question', 'second answer'])
    expect((await core.listSessions()).map((entry: HarnessSessionSnapshot) => entry.id)).toEqual(['two-turns'])
    await core.deleteSession('two-turns')
    expect(await core.getSession('two-turns')).toBeNull()
  })

  it('passes a base64 image and external context through the provider-neutral request', async () => {
    const fake = scriptedModel([[{ type: 'text_delta', delta: 'image received' }, { type: 'done', finishReason: 'stop' }]])
    const imageMessage: readonly HarnessContentPart[] = [
      text('Inspect this image.'),
      {
        type: 'image',
        source: { type: 'base64', mediaType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB' },
        detail: 'high',
        name: 'pixel.png',
        width: 1,
        height: 1,
      },
    ]
    const externalContext: readonly HarnessExternalContext[] = [{
      id: 'workspace-note',
      label: 'Workspace note',
      content: [text('The highlighted pixel is the target.')],
      metadata: { source: 'test-fixture' },
    }]
    const core = createApproxHarnessCore({ model: fake.model, runtimeServices: deterministicRuntimeServices() })

    const events = await collectEvents(core.runTurn({ sessionId: 'multimodal', message: imageMessage, context: externalContext }))
    expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'text_delta', 'turn_completed'])
    expect(fake.requests).toHaveLength(1)
    expect(fake.requests[0]?.messages[0]?.content).toEqual(imageMessage)
    expect(fake.requests[0]?.context).toEqual(externalContext)
  })

  it('persists a paired tool result and supplies canonicalized arguments to the next model turn', async () => {
    const call = { id: 'call-1', name: 'lookup', arguments: { query: 'station' }, argumentsJson: '{ "query": "station" }' } as const
    const fake = scriptedModel([
      [{ type: 'tool_call', call }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', delta: 'The station is open.' }, { type: 'done', finishReason: 'stop' }],
    ])
    const executions: unknown[] = []
    const core = createApproxHarnessCore({
      model: fake.model,
      runtimeServices: deterministicRuntimeServices(),
      tools: [{
        name: 'lookup',
        inputSchema: { type: 'object', additionalProperties: false, required: ['query'], properties: { query: { type: 'string' } } },
        execute(context) {
          executions.push({ sessionId: context.sessionId, turnId: context.turnId, callId: context.callId, arguments: context.arguments })
          return { status: 'completed', content: [text('Open until 22:00')] }
        },
      }],
    })

    const events = await collectEvents(core.runTurn({ sessionId: 'tool-loop', message: [text('Is the station open?')] }))
    expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'tool_call', 'tool_result', 'model_started', 'text_delta', 'turn_completed'])
    expect(executions).toEqual([{ sessionId: 'tool-loop', turnId: 'turn-1', callId: 'call-1', arguments: { query: 'station' } }])
    expect(fake.requests[1]?.messages.map((entry) => entry.role)).toEqual(['user', 'assistant', 'tool'])
    expect(fake.requests[1]?.messages[1]?.toolCalls?.[0]).toEqual({ ...call, argumentsJson: '{"query":"station"}' })
    expect(fake.requests[1]?.messages[2]).toMatchObject({
      role: 'tool',
      content: [text('Open until 22:00')],
      toolResult: { callId: 'call-1', toolName: 'lookup', status: 'completed', isError: false },
    })
    const saved = await core.getSession('tool-loop')
    expect(saved?.messages.map((entry: HarnessMessage) => entry.role)).toEqual(['user', 'assistant', 'tool', 'assistant'])
    expect(saved?.messages[1]?.toolCalls?.[0]?.id).toBe(saved?.messages[2]?.toolResult?.callId)
  })

  it('binds caller identities and persists terminal assistant observations outside model projection', async () => {
    const fake = scriptedModel([[
      { type: 'reasoning_delta', delta: 'route ' },
      { type: 'reasoning_delta', delta: 'safely' },
      { type: 'metadata', metadata: { requestId: 'provider-request-1' } },
      { type: 'metadata', metadata: { cache: { hit: true } } },
      { type: 'done', finishReason: 'stop' },
    ]])
    const storage = new RecordingStorage()
    const core = createHarnessCore({ model: fake.model, storage })

    const events = await collectEvents(core.runTurn({
      sessionId: 'bound-identities',
      turnId: 'host-turn-1',
      inputMessageId: 'host-user-1',
      assistantMessageId: 'host-assistant-1',
      message: [text('hello')],
      metadata: { inputCorrelation: 'input-1' },
      assistantMetadata: { outputCorrelation: 'output-1' },
    }))

    expect(events.at(-1)).toMatchObject({ type: 'turn_completed', turnId: 'host-turn-1', finishReason: 'stop' })
    expect(storage.saves[0]).toMatchObject({
      expectedRevision: null,
      snapshot: {
        revision: 0,
        messages: [expect.objectContaining({ id: 'host-user-1' })],
        turns: [expect.objectContaining({
          id: 'host-turn-1',
          assistantMessageId: 'host-assistant-1',
          assistantMetadata: { outputCorrelation: 'output-1' },
          status: 'running',
          outputMessageIds: [],
        })],
      },
    })
    const session = await core.getSession('bound-identities')
    expect(session?.messages).toEqual([
      expect.objectContaining({ id: 'host-user-1', role: 'user', metadata: { inputCorrelation: 'input-1' } }),
      expect.objectContaining({
        id: 'host-assistant-1',
        role: 'assistant',
        content: [],
        reasoning: 'route safely',
        finishReason: 'stop',
        modelMetadata: [{ requestId: 'provider-request-1' }, { cache: { hit: true } }],
        metadata: { outputCorrelation: 'output-1' },
      }),
    ])
    expect(session?.turns).toEqual([expect.objectContaining({
      id: 'host-turn-1',
      inputMessageId: 'host-user-1',
      assistantMessageId: 'host-assistant-1',
      assistantMetadata: { outputCorrelation: 'output-1' },
      outputMessageIds: ['host-assistant-1'],
      status: 'completed',
    })])
    const projected = projectModelMessages(session!, core.config)
    expect(projected.find((message) => message.role === 'assistant')).toBeUndefined()
    expect(projectCompactionSourceMessages(session!.messages, core.config)).toEqual(projected)
  })

  it('resolves terminal assistant metadata once after streamed usage and reserves generated identity when supplied alone', async () => {
    const fake = scriptedModel([[
      { type: 'usage', usage: { inputTokens: 321, outputTokens: 17, totalTokens: 338 } },
      { type: 'text_delta', delta: 'accepted' },
      { type: 'done', finishReason: 'stop' },
    ]])
    const core = createHarnessCore({ model: fake.model })
    let acceptedInputTokens: number | undefined
    const resolveTerminalAssistantMetadata = vi.fn(() => ({
      ...(acceptedInputTokens === undefined ? {} : { acceptedInputTokens }),
      terminal: true,
    }))
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: 'late-terminal-metadata',
      assistantMetadata: { staticRoute: 'route-1' },
      resolveTerminalAssistantMetadata,
      message: [text('hello')],
    })) {
      events.push(event)
      if (event.type === 'usage') acceptedInputTokens = event.usage.inputTokens
    }

    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(resolveTerminalAssistantMetadata).toHaveBeenCalledOnce()
    const session = await core.getSession('late-terminal-metadata')
    expect(session?.turns[0]?.assistantMessageId).toEqual(expect.any(String))
    expect(session?.messages.at(-1)).toMatchObject({
      id: session?.turns[0]?.assistantMessageId,
      role: 'assistant',
      metadata: { staticRoute: 'route-1', acceptedInputTokens: 321, terminal: true },
    })
  })

  it.each([false, true])('persists one empty bound assistant outcome on model failure (toolEnabled=%s)', async (toolEnabled) => {
    const model: HarnessModel = {
      ...(toolEnabled ? { capabilities: { toolCalls: true, reasoning: false } } : {}),
      async *stream() {
        yield { type: 'error', code: 'provider_failed', message: 'provider failed before output', retryable: false }
      },
    }
    const core = createHarnessCore({ model, ...(toolEnabled ? { tools: [unusedTool()] } : {}) })
    const sessionId = `empty-failed-${toolEnabled}`
    const events = await collectEvents(core.runTurn({
      sessionId,
      assistantMessageId: 'failed-assistant',
      assistantMetadata: { correlation: 'failed-1' },
      message: [text('hello')],
    }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'provider_failed' })
    const session = await core.getSession(sessionId)
    expect(session?.messages.filter((message) => message.role === 'assistant')).toEqual([
      expect.objectContaining({ id: 'failed-assistant', content: [], metadata: { correlation: 'failed-1', incomplete: true } }),
    ])
    expect(session?.turns[0]).toMatchObject({ status: 'failed', outputMessageIds: ['failed-assistant'] })
  })

  it.each([false, true])('persists one empty bound assistant outcome on cancellation (toolEnabled=%s)', async (toolEnabled) => {
    let started!: () => void
    const modelStarted = new Promise<void>((resolve) => { started = resolve })
    const model: HarnessModel = {
      ...(toolEnabled ? { capabilities: { toolCalls: true, reasoning: false } } : {}),
      async *stream(request) {
        started()
        await new Promise<never>((_resolve, reject) => {
          request.signal.addEventListener('abort', () => reject(providerAbortError('cancelled')), { once: true })
        })
      },
    }
    const core = createHarnessCore({ model, ...(toolEnabled ? { tools: [unusedTool()] } : {}) })
    const sessionId = `empty-cancelled-${toolEnabled}`
    const turn = collectEvents(core.runTurn({
      sessionId,
      assistantMessageId: 'cancelled-assistant',
      assistantMetadata: { correlation: 'cancelled-1' },
      message: [text('hello')],
    }))
    await modelStarted
    expect(core.cancelTurn(sessionId)).toBe(true)
    const events = await turn
    expect(events.at(-1)?.type).toBe('turn_cancelled')
    const session = await core.getSession(sessionId)
    expect(session?.messages.filter((message) => message.role === 'assistant')).toEqual([
      expect.objectContaining({ id: 'cancelled-assistant', content: [], metadata: { correlation: 'cancelled-1', incomplete: true } }),
    ])
    expect(session?.turns[0]).toMatchObject({ status: 'cancelled', outputMessageIds: ['cancelled-assistant'] })
  })

  it('rejects caller identity collisions and oversized assistant metadata before storage or model work', async () => {
    const storage = new RecordingStorage()
    await storage.delegate.save({
      schemaVersion: 1,
      id: 'identity-collision',
      revision: 0,
      createdAt: 1,
      updatedAt: 1,
      messages: [
        { id: 'existing-message', role: 'user', content: [text('existing')], createdAt: 1 },
        { id: 'reserved-existing-assistant', role: 'assistant', content: [text('existing answer')], createdAt: 1 },
      ],
      turns: [{
        id: 'existing-turn',
        status: 'completed',
        startedAt: 1,
        completedAt: 1,
        inputMessageId: 'existing-message',
        assistantMessageId: 'reserved-existing-assistant',
        outputMessageIds: ['reserved-existing-assistant'],
      }],
      contextCheckpoints: [],
    }, null)
    const stream = vi.fn(async function* () { yield { type: 'done' as const } })
    const core = createHarnessCore({ model: { stream }, storage, config: { transcript: { maxAssistantMetadataCharacters: 16 } } })

    const collisions = [
      { turnId: 'existing-turn', inputMessageId: 'new-input-1', assistantMessageId: 'new-assistant-1', expected: /turnId.*already in use/u },
      { turnId: 'new-turn-2', inputMessageId: 'existing-message', assistantMessageId: 'new-assistant-2', expected: /inputMessageId.*already in use/u },
      { turnId: 'new-turn-3', inputMessageId: 'new-input-3', assistantMessageId: 'reserved-existing-assistant', expected: /assistantMessageId.*already in use/u },
      { turnId: 'new-turn-4', inputMessageId: 'same-message-id', assistantMessageId: 'same-message-id', expected: /must be distinct/u },
    ]
    for (const collision of collisions) {
      await expect(collectEvents(core.runTurn({
        sessionId: 'identity-collision',
        turnId: collision.turnId,
        inputMessageId: collision.inputMessageId,
        assistantMessageId: collision.assistantMessageId,
        message: [text('must not persist')],
      }))).rejects.toThrow(collision.expected)
    }

    await expect(collectEvents(core.runTurn({
      sessionId: 'assistant-metadata-limit',
      message: [text('hello')],
      assistantMetadata: { correlation: 'too-large' },
    }))).rejects.toThrow(/assistantMetadata exceeds 16/u)

    expect(storage.saves).toEqual([])
    expect(stream).not.toHaveBeenCalled()
    expect((await storage.load('identity-collision'))?.revision).toBe(0)
    expect(await storage.load('assistant-metadata-limit')).toBeNull()
  })

  it('reuses one exact unowned user tail and rejects unsafe reuse before storage or model work', async () => {
    const fake = scriptedModel([[{ type: 'text_delta', delta: 'replayed answer' }, { type: 'done', finishReason: 'stop' }]])
    const storage = new RecordingStorage()
    await storage.delegate.save({
      schemaVersion: 1,
      id: 'reuse-user-tail',
      revision: 4,
      createdAt: 1,
      updatedAt: 3,
      messages: [
        { id: 'prior-user', role: 'user', content: [text('prior')], createdAt: 1 },
        { id: 'prior-assistant', role: 'assistant', content: [text('prior answer')], createdAt: 2 },
        { id: 'replay-user', role: 'user', content: [text('replay this exactly')], createdAt: 3, metadata: { durablePresentation: 'unchanged' } },
      ],
      turns: [{
        id: 'prior-turn',
        status: 'completed',
        startedAt: 1,
        completedAt: 2,
        inputMessageId: 'prior-user',
        assistantMessageId: 'prior-assistant',
        outputMessageIds: ['prior-assistant'],
      }],
      contextCheckpoints: [],
    }, null)
    const core = createHarnessCore({ model: fake.model, storage })

    const invalidInputs = [
      { inputMessageId: undefined, message: [text('replay this exactly')], expected: /requires inputMessageId/u },
      { inputMessageId: 'prior-user', message: [text('prior')], expected: /existing user transcript tail/u },
      { inputMessageId: 'replay-user', message: [text('changed tail')], expected: /content must exactly match/u },
      { inputMessageId: 'missing-tail', message: [text('replay this exactly')], expected: /existing user transcript tail/u },
    ]
    for (const invalid of invalidInputs) {
      await expect(collectEvents(core.runTurn({
        sessionId: 'reuse-user-tail',
        turnId: `invalid-${String(invalid.inputMessageId)}`,
        ...(invalid.inputMessageId === undefined ? {} : { inputMessageId: invalid.inputMessageId }),
        reuseInputMessage: true,
        message: invalid.message,
      }))).rejects.toThrow(invalid.expected)
    }
    await expect(collectEvents(core.runTurn({
      sessionId: 'missing-reuse-session',
      inputMessageId: 'replay-user',
      reuseInputMessage: true,
      message: [text('replay this exactly')],
    }))).rejects.toThrow(/existing user transcript tail/u)
    expect(storage.saves).toEqual([])

    const events = await collectEvents(core.runTurn({
      sessionId: 'reuse-user-tail',
      turnId: 'replay-turn',
      inputMessageId: 'replay-user',
      reuseInputMessage: true,
      assistantMessageId: 'replay-assistant',
      message: [text('replay this exactly')],
      metadata: { ignoredReplacement: true },
    }))
    expect(events[0]).toMatchObject({
      type: 'turn_started',
      inputMessage: { id: 'replay-user', createdAt: 3, metadata: { durablePresentation: 'unchanged' } },
    })
    expect(storage.saves[0]).toMatchObject({
      expectedRevision: 4,
      snapshot: { revision: 5, turns: [expect.objectContaining({ id: 'prior-turn' }), expect.objectContaining({ id: 'replay-turn', inputMessageId: 'replay-user', status: 'running' })] },
    })
    expect(storage.saves[0]?.snapshot.messages).toHaveLength(3)
    const session = await core.getSession('reuse-user-tail')
    expect(session?.messages.map((message) => message.id)).toEqual(['prior-user', 'prior-assistant', 'replay-user', 'replay-assistant'])
    expect(session?.turns.at(-1)).toMatchObject({ id: 'replay-turn', inputMessageId: 'replay-user', status: 'completed', outputMessageIds: ['replay-assistant'] })
  })

  it('keeps caller terminal identity and metadata off intermediate tool-loop messages', async () => {
    const call = { id: 'lookup-call', name: 'lookup', arguments: { query: 'room' }, argumentsJson: '{"query":"room"}' } as const
    const fake = scriptedModel([
      [{ type: 'reasoning_delta', delta: 'need lookup' }, { type: 'metadata', metadata: { request: 1 } }, { type: 'tool_call', call }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', delta: 'final answer' }, { type: 'done', finishReason: 'stop' }],
    ])
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [text('room 12')] }))
    const core = createHarnessCore({
      model: fake.model,
      tools: [{ name: 'lookup', inputSchema: { type: 'object', required: ['query'], properties: { query: { type: 'string' } }, additionalProperties: false }, execute }],
    })

    await collectEvents(core.runTurn({
      sessionId: 'tool-terminal-identity',
      message: [text('find the room')],
      assistantMessageId: 'terminal-assistant',
      assistantMetadata: { correlation: 'terminal-only' },
    }))
    const assistants = (await core.getSession('tool-terminal-identity'))?.messages.filter((message) => message.role === 'assistant') ?? []
    expect(assistants).toHaveLength(2)
    expect(assistants[0]).toMatchObject({ reasoning: 'need lookup', modelMetadata: [{ request: 1 }], toolCalls: [call] })
    expect(assistants[0]?.id).not.toBe('terminal-assistant')
    expect(assistants[0]?.metadata).toBeUndefined()
    expect(assistants[1]).toMatchObject({ id: 'terminal-assistant', content: [text('final answer')], metadata: { correlation: 'terminal-only' } })
    expect(execute).toHaveBeenCalledTimes(1)
  })
})

describe('terminal metadata failure settlement', () => {
  const config = { transcript: { maxAssistantMetadataCharacters: 65_536 } }

  it.each(terminalMetadataFailures)('keeps a local finalization failure out of hosted-search outcomes when $name', async (failure) => {
    const storage = createInMemoryHarnessStorage()
    const observed = { id: 'search-one', tool: 'web_search', provider: 'test', protocol: 'native', declared: true, status: 'completed' as const }
    const fake = scriptedModel([
      [{ type: 'provider_activity', activity: observed }, { type: 'text_delta', delta: 'Answer already generated' }, { type: 'done' }],
      [{ type: 'text_delta', delta: 'Next answer' }, { type: 'done' }],
      [{ type: 'text_delta', delta: 'Another answer' }, { type: 'done' }],
    ])
    let core = createHarnessCore({ model: fake.model, storage, config })
    const input = { sessionId: 'hosted-finalization', message: [text('question')], hostedTools: [{ capability: 'web.search' as const, profileId: 'test:search' }] }
    const events = await collectEvents(core.runTurn({ ...input, assistantMessageId: 'first-answer', resolveTerminalAssistantMetadata: failure.resolve }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'terminal_assistant_metadata_failed', message: expect.stringMatching(failure.message) })
    const failed = (await core.getSession(input.sessionId))!
    expect(failed.turns[0]?.outcome).toBeUndefined()
    expect(failed.messages.at(-1)).toMatchObject({
      content: [text('Answer already generated')],
      providerActivities: [{ ...observed, id: expect.stringContaining('search-one') }],
    })

    core = createHarnessCore({ model: fake.model, storage })
    for (let index = 0; index < 2; index += 1) {
      expect((await collectEvents(core.runTurn(input))).at(-1)).toMatchObject({ type: 'turn_completed' })
    }
    const reopened = (await core.getSession(input.sessionId))!
    expect(reopened.turns.map((turn) => turn.status)).toEqual(['failed', 'completed', 'completed'])
    expect(reopened.turns.slice(1).every((turn) => !turn.error && !turn.outcome)).toBe(true)
    expect(reopened.messages.find((message) => message.id === 'first-answer')).toEqual(failed.messages.at(-1))
  })

  it.each(terminalMetadataFailures)('preserves Provider failure, consumer return, explicit cancel, and failed-done baselines when $name', async (failure) => {
    // 1) Provider failure
    const providerCore = createHarnessCore({
      config,
      model: scriptedModel([[
        { type: 'reasoning_delta', delta: 'partial reasoning' },
        { type: 'metadata', metadata: { requestId: 'provider-request' } },
        { type: 'text_delta', delta: 'partial answer' },
        { type: 'error', code: 'provider_failed', message: 'original Provider failure', retryable: false },
      ]]).model,
    })
    const providerResolver = vi.fn(failure.resolve)
    const providerEvents = await collectEvents(providerCore.runTurn({
      sessionId: 'metadata-provider-failure',
      assistantMessageId: 'bound-assistant',
      assistantMetadata: { staticRoute: 'validated route' },
      resolveTerminalAssistantMetadata: providerResolver,
      message: [text('hello')],
    }))
    expect(providerEvents.at(-1)).toMatchObject({
      type: 'turn_failed',
      code: 'provider_failed',
      message: 'original Provider failure',
      details: { terminalAssistantMetadataError: { code: 'terminal_assistant_metadata_failed', message: expect.stringMatching(failure.message) } },
    })
    expect(providerResolver).toHaveBeenCalledOnce()
    expect((await providerCore.getSession('metadata-provider-failure'))?.messages.at(-1)).toMatchObject({
      id: 'bound-assistant',
      content: [text('partial answer')],
      reasoning: 'partial reasoning',
      modelMetadata: [{ requestId: 'provider-request' }],
      metadata: { staticRoute: 'validated route', incomplete: true },
    })

    // 2) Consumer early return
    const returnCore = createHarnessCore({
      config,
      model: scriptedModel([[{ type: 'text_delta', delta: 'delivered partial' }, { type: 'text_delta', delta: 'not delivered' }, { type: 'done' }]]).model,
    })
    const returnResolver = vi.fn(failure.resolve)
    await expect((async () => {
      for await (const event of returnCore.runTurn({
        sessionId: 'metadata-consumer-return',
        assistantMessageId: 'bound-assistant',
        assistantMetadata: { staticRoute: 'validated route' },
        resolveTerminalAssistantMetadata: returnResolver,
        message: [text('hello')],
      })) {
        if (event.type === 'text_delta') break
      }
    })()).rejects.toThrow(failure.message)
    expect((await returnCore.getSession('metadata-consumer-return'))?.turns[0]).toMatchObject({
      status: 'cancelled',
      error: { code: 'terminal_assistant_metadata_failed', message: expect.stringMatching(failure.message) },
    })

    // 3) Explicit cancel
    const cancelCore = createHarnessCore({
      config,
      model: scriptedModel([[{ type: 'text_delta', delta: 'delivered partial' }, { type: 'done' }]]).model,
    })
    const cancelEvents: HarnessEvent[] = []
    for await (const event of cancelCore.runTurn({
      sessionId: 'metadata-explicit-cancel',
      assistantMessageId: 'bound-assistant',
      assistantMetadata: { staticRoute: 'validated route' },
      resolveTerminalAssistantMetadata: failure.resolve,
      message: [text('hello')],
    })) {
      cancelEvents.push(event)
      if (event.type === 'text_delta') expect(cancelCore.cancelTurn(event.sessionId)).toBe(true)
    }
    expect(cancelEvents.at(-1)).toMatchObject({
      type: 'turn_cancelled',
      session: { turns: [expect.objectContaining({ status: 'cancelled', error: { code: 'terminal_assistant_metadata_failed', message: expect.stringMatching(failure.message) } })] },
    })

    // 4) Failed after done
    const doneCore = createHarnessCore({
      config,
      model: scriptedModel([[{ type: 'text_delta', delta: 'answer before metadata' }, { type: 'done' }]]).model,
    })
    const doneEvents = await collectEvents(doneCore.runTurn({
      sessionId: 'metadata-after-done',
      assistantMessageId: 'bound-assistant',
      assistantMetadata: { staticRoute: 'validated route' },
      resolveTerminalAssistantMetadata: failure.resolve,
      message: [text('hello')],
    }))
    expect(doneEvents.at(-1)).toMatchObject({ type: 'turn_failed', message: expect.stringMatching(failure.message) })
    expect((await doneCore.getSession('metadata-after-done'))?.messages.at(-1)).toMatchObject({
      id: 'bound-assistant',
      content: [text('answer before metadata')],
      metadata: { staticRoute: 'validated route', incomplete: true },
    })
  })

  it('distinguishes callback HarnessStorageWriteError from Core storage failures during metadata fallback', async () => {
    const callbackError = new HarnessStorageWriteError(new Error('Host metadata failed'))
    const callbackCore = createHarnessCore({
      model: scriptedModel([[{ type: 'text_delta', delta: 'delivered partial' }, { type: 'done' }]]).model,
    })
    const callbackEvents = await collectEvents(callbackCore.runTurn({
      sessionId: 'metadata-error-origin',
      assistantMessageId: 'bound-assistant',
      assistantMetadata: { staticRoute: 'validated route' },
      resolveTerminalAssistantMetadata: () => { throw callbackError },
      message: [text('hello')],
    }))
    expect(callbackEvents.at(-1)).toMatchObject({ type: 'turn_failed', message: callbackError.message })
    expect((await callbackCore.getSession('metadata-error-origin'))?.messages.at(-1)).toMatchObject({
      id: 'bound-assistant',
      content: [text('delivered partial')],
      metadata: { staticRoute: 'validated route', incomplete: true },
    })

    for (const { mode, stage } of [
      { mode: 'provider error', stage: 'assistant output' },
      { mode: 'consumer return', stage: 'terminal status' },
    ] as const) {
      const storage = new RecordingStorage()
      const save = storage.save.bind(storage)
      let saveCount = 0
      let failedWrite: number | undefined
      const saveSpy = vi.spyOn(storage, 'save').mockImplementation(async (snapshot, expectedRevision) => {
        saveCount += 1
        if (failedWrite === undefined && (stage === 'assistant output'
          ? snapshot.messages.some((message) => message.id === 'bound-assistant')
          : snapshot.turns.some((turn) => turn.status !== 'running'))) {
          failedWrite = saveCount
          throw new Error('persistence failed')
        }
        await save(snapshot, expectedRevision)
      })
      const core = createHarnessCore({
        storage,
        model: scriptedModel([[
          { type: 'text_delta', delta: 'partial answer' },
          { type: 'error', code: 'provider_failed', message: 'original Provider failure', retryable: false },
        ]]).model,
      })
      const resolver = vi.fn(terminalMetadataFailures[0]!.resolve)
      await expect((async () => {
        for await (const event of core.runTurn({
          sessionId: 'metadata-storage-failure',
          assistantMessageId: 'bound-assistant',
          assistantMetadata: { staticRoute: 'validated route' },
          resolveTerminalAssistantMetadata: resolver,
          message: [text('hello')],
        })) {
          if (mode === 'consumer return' && event.type === 'text_delta') break
        }
      })()).rejects.toMatchObject({ code: 'storage_write_failed', message: 'Harness storage write failed: persistence failed' })
      expect(resolver).toHaveBeenCalledOnce()
      expect(saveSpy).toHaveBeenCalledTimes(failedWrite!)
      const recovered = await core.recoverSession('metadata-storage-failure')
      expect(recovered?.turns[0]).toMatchObject({ status: 'failed', outputMessageIds: ['bound-assistant'] })
      expect(recovered?.messages.at(-1)).toMatchObject({
        id: 'bound-assistant',
        content: [text('partial answer')],
        metadata: { staticRoute: 'validated route', incomplete: true },
      })
    }
  })
})

describe('reserved terminal assistants across incomplete and indeterminate tool batches', () => {
  const config = { transcript: { maxAssistantMetadataCharacters: 65_536 } }

  it.each([
    { end: 'Provider error', metadataFails: false },
    { end: 'Provider error', metadataFails: true },
    { end: 'consumer return', metadataFails: false },
    { end: 'consumer return', metadataFails: true },
    { end: 'explicit cancel', metadataFails: false },
    { end: 'explicit cancel', metadataFails: true },
  ])('settles incomplete calls and reserved output on $end (metadata fails: $metadataFails)', async ({ end, metadataFails }) => {
    const call = { id: 'call-1', name: 'unused_lookup', arguments: {}, argumentsJson: '{}' }
    const fake = scriptedModel([[
      { type: 'text_delta', delta: 'before tool execution' },
      { type: 'tool_call', call },
      { type: 'error', code: 'provider_failed', message: 'original Provider failure', retryable: false },
    ]])
    const tool = unusedTool()
    const execute = vi.fn(tool.execute)
    const core = createHarnessCore({ model: fake.model, tools: [{ ...tool, execute }] })
    const resolver = vi.fn(() => {
      if (metadataFails) throw new Error('terminal metadata callback failed')
      return { observed: true }
    })
    const events: HarnessEvent[] = []
    const consume = async () => {
      for await (const event of core.runTurn({
        sessionId: 'incomplete-tool-batch',
        assistantMessageId: 'bound-assistant',
        assistantMetadata: { staticRoute: 'validated route' },
        resolveTerminalAssistantMetadata: resolver,
        message: [text('hello')],
      })) {
        events.push(event)
        if (event.type !== 'tool_call') continue
        if (end === 'consumer return') break
        if (end === 'explicit cancel') expect(core.cancelTurn(event.sessionId)).toBe(true)
      }
    }
    if (end === 'consumer return' && metadataFails) await expect(consume()).rejects.toThrow('terminal metadata callback failed')
    else await expect(consume()).resolves.toBeUndefined()

    const session = await core.getSession('incomplete-tool-batch')
    expect(session?.messages).toHaveLength(4)
    expect(session?.messages[1]).toMatchObject({ role: 'assistant', toolCalls: [call], content: [text('before tool execution')] })
    expect(session?.messages[2]).toMatchObject({
      role: 'tool',
      toolResult: { callId: 'call-1', toolName: 'unused_lookup', status: 'cancelled', isError: true },
      metadata: { executed: false },
    })
    expect(session?.messages[3]).toMatchObject({
      id: 'bound-assistant',
      role: 'assistant',
      content: [],
      metadata: { staticRoute: 'validated route', ...(!metadataFails ? { observed: true } : {}), incomplete: true },
    })
    expect(session?.turns[0]).toMatchObject({
      status: end === 'Provider error' ? 'failed' : 'cancelled',
      assistantMessageId: 'bound-assistant',
      outputMessageIds: [session?.messages[1]?.id, session?.messages[2]?.id, 'bound-assistant'],
    })
    expect(resolver).toHaveBeenCalledOnce()
    expect(execute).not.toHaveBeenCalled()
    await expect(core.deleteSession('incomplete-tool-batch')).resolves.toBeUndefined()
  })

  it('does not retry writes on reserved terminal write failure, and recovers non-storage draft rejection', async () => {
    const storage = new RecordingStorage()
    const save = storage.save.bind(storage)
    let saveCount = 0
    let failedWrite: number | undefined
    const saveSpy = vi.spyOn(storage, 'save').mockImplementation(async (snapshot, expectedRevision) => {
      saveCount += 1
      if (snapshot.messages.some((message) => message.id === 'bound-assistant')) {
        failedWrite ??= saveCount
        throw new Error('reserved assistant write failed')
      }
      await save(snapshot, expectedRevision)
    })
    const call = { id: 'call-1', name: 'unused_lookup', arguments: {}, argumentsJson: '{}' }
    const execute = vi.fn(unusedTool().execute)
    const core = createHarnessCore({
      storage,
      tools: [{ ...unusedTool(), execute }],
      model: scriptedModel([[{ type: 'tool_call', call }, { type: 'error', code: 'provider_failed', message: 'original Provider failure', retryable: false }]]).model,
    })
    await expect(collectEvents(core.runTurn({
      sessionId: 'incomplete-tool-storage-failure',
      assistantMessageId: 'bound-assistant',
      assistantMetadata: { staticRoute: 'validated route' },
      resolveTerminalAssistantMetadata: () => { throw new Error('terminal metadata callback failed') },
      message: [text('hello')],
    }))).rejects.toMatchObject({ code: 'storage_write_failed', message: 'Harness storage write failed: reserved assistant write failed' })
    const failedSession = await core.getSession('incomplete-tool-storage-failure')
    expect(failedSession?.turns[0]?.status).toBe('running')
    expect(failedSession?.messages[2]?.toolResult?.status).toBe('cancelled')
    expect(saveSpy).toHaveBeenCalledTimes(failedWrite!)
    expect(execute).not.toHaveBeenCalled()
    expect(core.cancelTurn('incomplete-tool-storage-failure')).toBe(false)

    // Non-storage snapshot rejection on uncommitted draft fields still commits turn_failed with bound assistant.
    const draftCore = createHarnessCore({
      storage: new RecordingStorage(),
      model: scriptedModel([[
        { type: 'reasoning_delta', delta: 'draft reasoning' },
        { type: 'text_delta', delta: 'draft answer' },
        { type: 'provider_activity', activity: { id: 'act-1', tool: 'web_search', provider: 'test', protocol: 'native', declared: true, status: 'completed' as const } },
        { type: 'done' },
      ]]).model,
    })
    const appendSpy = vi.spyOn(
      draftCore as unknown as { appendTurnMessages: (...args: unknown[]) => Promise<unknown> },
      'appendTurnMessages',
    )
    let rejectedCount = 0
    appendSpy.mockImplementation(async function (this: unknown, ...args: unknown[]) {
      const messages = args[2] as Array<{ providerActivities?: readonly unknown[] }>
      if (messages.some((message) => (message.providerActivities?.length ?? 0) > 0)) {
        rejectedCount += 1
        throw new TypeError('synthetic snapshot revision rejection on uncommitted activity')
      }
      const proto = Object.getPrototypeOf(draftCore) as { appendTurnMessages: (...inner: unknown[]) => Promise<unknown> }
      return proto.appendTurnMessages.apply(this, args)
    })
    const draftEvents = await collectEvents(draftCore.runTurn({
      sessionId: 'non-storage-draft-rejection',
      assistantMessageId: 'bound-assistant',
      assistantMetadata: { staticRoute: 'validated route' },
      message: [text('hello')],
    }))
    expect(rejectedCount).toBe(2)
    expect(draftEvents.at(-1)).toMatchObject({ type: 'turn_failed', message: 'synthetic snapshot revision rejection on uncommitted activity' })
    expect((await draftCore.getSession('non-storage-draft-rejection'))?.messages.at(-1)).toMatchObject({
      id: 'bound-assistant',
      content: [text('draft answer')],
      reasoning: 'draft reasoning',
      metadata: { staticRoute: 'validated route', incomplete: true },
    })
  })

  it.each([
    { name: 'resolver succeeds', resolve: () => ({ observed: true }), message: undefined },
    ...terminalMetadataFailures,
  ])('preserves an uncertain tool result and later Provider failure when $name', async (metadata) => {
    const call = { id: 'call-1', name: 'unused_lookup', arguments: {}, argumentsJson: '{}' }
    const fake = scriptedModel([
      [{ type: 'tool_call', call }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'error', code: 'provider_unavailable', message: 'The provider disconnected after receiving the tool result.', retryable: false }],
    ])
    const result = {
      status: 'indeterminate' as const,
      content: [text('The Host lost contact after starting the operation.')],
      metadata: { operationId: 'host-operation', code: 'host_outcome_unknown' },
      retryable: false,
    }
    const execute = vi.fn(() => result)
    const core = createHarnessCore({ model: fake.model, tools: [{ ...unusedTool(), execute }], config })
    const resolver = vi.fn(metadata.resolve)
    const events = await collectEvents(core.runTurn({
      sessionId: 'indeterminate-tool-batch',
      assistantMessageId: 'bound-assistant',
      assistantMetadata: { staticRoute: 'validated route' },
      resolveTerminalAssistantMetadata: resolver,
      message: [text('hello')],
    }))

    expect(events.at(-1)).toMatchObject({
      type: 'turn_failed',
      code: 'provider_unavailable',
      message: 'The provider disconnected after receiving the tool result.',
      ...(metadata.message !== undefined ? { details: { terminalAssistantMetadataError: { code: 'terminal_assistant_metadata_failed', message: expect.stringMatching(metadata.message) } } } : {}),
    })
    const session = await core.getSession('indeterminate-tool-batch')
    expect(session?.messages[2]).toMatchObject({
      role: 'tool',
      content: result.content,
      toolResult: { callId: call.id, toolName: call.name, status: 'indeterminate', isError: true },
      metadata: { ...result.metadata, retryable: false, handlerStarted: true },
    })
    expect(session?.messages[3]).toMatchObject({
      id: 'bound-assistant',
      content: [],
      metadata: { staticRoute: 'validated route', ...(metadata.message === undefined ? { observed: true } : {}), incomplete: true },
    })
    expect(resolver).toHaveBeenCalledOnce()
    expect(execute).toHaveBeenCalledOnce()
    expect(fake.requests).toHaveLength(2)
    expect(events.some((event) => event.type === 'retry_scheduled')).toBe(false)
  })
})
