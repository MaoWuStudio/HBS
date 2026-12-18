// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  createInMemoryHarnessStorage,
  resolveHarnessConfig,
  type HarnessCoreConfigOverrides,
  type HarnessEvent,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessSessionSnapshot,
  type HarnessStorage,
  type HarnessTool,
  type HarnessToolCall,
} from '../src/index.js'
import {
  asIterable,
  collectEvents,
  deferred,
  deterministicRuntimeServices,
  eventIterable,
  eventTypes,
  nextEvent,
  providerAbortError,
  returnIterator,
  text,
  within,
  type Deferred,
} from './support/harnessTestHelpers.js'

function lifecycleConfig(
  overrides: HarnessCoreConfigOverrides = {},
  defaultMaxAttempts = 2,
): ReturnType<typeof resolveHarnessConfig> {
  return resolveHarnessConfig({
    ...overrides,
    retry: {
      maxAttempts: defaultMaxAttempts,
      baseDelayMs: 1,
      maxDelayMs: 1,
      ...overrides.retry,
    },
    timeout: {
      modelMs: 2_000,
      toolMs: 2_000,
      streamCleanupMs: 100,
      ...overrides.timeout,
    },
  })
}

function blockingModel(started: Deferred<void>): Readonly<{
  model: HarnessModel
  stream: ReturnType<typeof vi.fn>
}> {
  const stream = vi.fn((request: HarnessModelRequest): AsyncIterable<HarnessModelEvent> => (
    async function* waitForCancellation() {
      started.resolve()
      await new Promise<never>((_resolve, reject) => {
        const onAbort = () => reject(providerAbortError('model request cancelled'))
        if (request.signal.aborted) onAbort()
        else request.signal.addEventListener('abort', onAbort, { once: true })
      })
    }
  )())
  return { model: { stream }, stream }
}

function forbiddenModel(): Readonly<{ model: HarnessModel; stream: ReturnType<typeof vi.fn> }> {
  const stream = vi.fn((_request: HarnessModelRequest): AsyncIterable<HarnessModelEvent> => {
    throw new Error('The model must not start during this test.')
  })
  return { model: { stream }, stream }
}

function completingModel(): Readonly<{ model: HarnessModel; stream: ReturnType<typeof vi.fn> }> {
  const stream = vi.fn((_request: HarnessModelRequest): AsyncIterable<HarnessModelEvent> => (
    async function* completeTurn() {
      yield { type: 'text_delta' as const, delta: 'completed' }
      yield { type: 'done' as const, finishReason: 'stop' }
    }
  )())
  return { model: { stream }, stream }
}

function singleEventModel(event: HarnessModelEvent): Readonly<{
  model: HarnessModel
  requests: HarnessModelRequest[]
  returned: Deferred<void>
}> {
  const requests: HarnessModelRequest[] = []
  const returned = deferred()
  const model: HarnessModel = {
    stream(request) {
      requests.push(request)
      let emitted = false
      return asIterable({
        async next() {
          if (!emitted) {
            emitted = true
            return { done: false, value: event }
          }
          return new Promise<IteratorResult<HarnessModelEvent>>(() => {})
        },
        async return() {
          returned.resolve()
          return { done: true, value: undefined }
        },
      })
    },
  }
  return { model, requests, returned }
}

function toolCall(id: string, name: string): HarnessToolCall {
  return { id, name, arguments: {}, argumentsJson: '{}' }
}

function runningSession(input: Readonly<{
  sessionId: string
  runtimeId?: string
  call: HarnessToolCall
  adjacentToolResult?: HarnessSessionSnapshot['messages'][number]
}>): HarnessSessionSnapshot {
  const userMessage = {
    id: `${input.sessionId}-user`,
    role: 'user' as const,
    content: [text('perform the action')],
    createdAt: 10,
  }
  const assistantMessage = {
    id: `${input.sessionId}-assistant`,
    role: 'assistant' as const,
    content: [],
    toolCalls: [input.call],
    createdAt: 20,
  }
  const outputMessages = input.adjacentToolResult === undefined
    ? [assistantMessage]
    : [assistantMessage, input.adjacentToolResult]
  return {
    schemaVersion: 1,
    id: input.sessionId,
    revision: 0,
    createdAt: 10,
    updatedAt: 20,
    messages: [userMessage, ...outputMessages],
    turns: [{
      id: `${input.sessionId}-turn`,
      status: 'running',
      startedAt: 10,
      inputMessageId: userMessage.id,
      outputMessageIds: outputMessages.map((message) => message.id),
      ...(input.runtimeId === undefined ? {} : { runtimeId: input.runtimeId }),
    }],
    contextCheckpoints: [],
  }
}

function completedSession(sessionId: string): HarnessSessionSnapshot {
  const userMessage = { id: `${sessionId}-user`, role: 'user' as const, content: [text('finished request')], createdAt: 10 }
  const assistantMessage = { id: `${sessionId}-assistant`, role: 'assistant' as const, content: [text('finished response')], createdAt: 20 }
  return {
    schemaVersion: 1,
    id: sessionId,
    revision: 0,
    createdAt: 10,
    updatedAt: 20,
    messages: [userMessage, assistantMessage],
    turns: [{
      id: `${sessionId}-turn`,
      status: 'completed',
      startedAt: 10,
      completedAt: 20,
      inputMessageId: userMessage.id,
      outputMessageIds: [assistantMessage.id],
      runtimeId: 'runtime-a',
    }],
    contextCheckpoints: [],
  }
}

class DeleteRaceStorage implements HarnessStorage {
  winningSnapshot: HarnessSessionSnapshot | undefined
  private raced = false

  constructor(private readonly delegate: HarnessStorage) {}

  async load(sessionId: string): Promise<HarnessSessionSnapshot | null> { return this.delegate.load(sessionId) }
  async save(snapshot: HarnessSessionSnapshot, expectedRevision: number | null): Promise<void> {
    await this.delegate.save(snapshot, expectedRevision)
  }
  async delete(sessionId: string, expectedRevision: number): Promise<void> {
    if (!this.raced) {
      this.raced = true
      const current = await this.delegate.load(sessionId)
      if (current) {
        this.winningSnapshot = {
          ...current,
          revision: current.revision + 1,
          updatedAt: current.updatedAt + 1,
          metadata: { ...(current.metadata ?? {}), deleteRaceWinner: true },
        }
        await this.delegate.save(this.winningSnapshot, current.revision)
      }
    }
    await this.delegate.delete(sessionId, expectedRevision)
  }
  async list(): Promise<readonly HarnessSessionSnapshot[]> { return this.delegate.list() }
}

class SlowFirstLoadStorage implements HarnessStorage {
  readonly loadStarted = deferred()
  readonly releaseLoad = deferred()
  private shouldBlock = true

  constructor(private readonly delegate: HarnessStorage) {}

  async load(sessionId: string): Promise<HarnessSessionSnapshot | null> {
    if (this.shouldBlock) {
      this.shouldBlock = false
      this.loadStarted.resolve()
      await this.releaseLoad.promise
    }
    return this.delegate.load(sessionId)
  }
  async save(snapshot: HarnessSessionSnapshot, expectedRevision: number | null): Promise<void> {
    await this.delegate.save(snapshot, expectedRevision)
  }
  async delete(sessionId: string, expectedRevision: number): Promise<void> {
    await this.delegate.delete(sessionId, expectedRevision)
  }
  async list(): Promise<readonly HarnessSessionSnapshot[]> { return this.delegate.list() }
}

describe('Harness Core runtime ownership recovery', () => {
  it('blocks foreign Core instances from recovering or deleting a live running session', async () => {
    const sessionId = 'session-live-owner'
    const storage = createInMemoryHarnessStorage()
    const started = deferred()
    const runtimeAModel = blockingModel(started)
    const runtimeBModel = forbiddenModel()
    const runtimeA = createHarnessCore({
      storage,
      model: runtimeAModel.model,
      runtimeId: 'runtime-a',
      runtimeServices: deterministicRuntimeServices({ prefix: 'a' }),
    })
    const runtimeB = createHarnessCore({
      storage,
      model: runtimeBModel.model,
      runtimeId: 'runtime-b',
      runtimeServices: deterministicRuntimeServices({ prefix: 'b' }),
    })
    const firstTurn = collectEvents(runtimeA.runTurn({ sessionId, message: [text('keep running')] }))
    await started.promise
    const durableBefore = await storage.load(sessionId)
    const deleteSpy = vi.spyOn(storage, 'delete')

    try {
      await expect(collectEvents(runtimeB.runTurn({ sessionId, message: [text('must be rejected')] })))
        .rejects.toMatchObject({ code: 'session_turn_in_progress' })
      await expect(runtimeB.deleteSession(sessionId)).rejects.toMatchObject({ code: 'session_turn_in_progress' })
      expect(runtimeBModel.stream).not.toHaveBeenCalled()
      expect(deleteSpy).not.toHaveBeenCalled()
      expect(await storage.load(sessionId)).toEqual(durableBefore)
      expect(durableBefore?.turns.at(-1)).toMatchObject({ status: 'running', runtimeId: 'runtime-a' })
    } finally {
      deleteSpy.mockRestore()
      runtimeA.cancelTurn(sessionId)
      await firstTurn.catch(() => undefined)
    }
  })

  it.each([
    { label: 'dead owner', sessionId: 'session-dead-owner', runtimeId: 'dead-runtime' },
    { label: 'missing runtime owner ID', sessionId: 'session-missing-runtime-owner', runtimeId: undefined },
  ])('requires explicit recovery for a running turn with $label and records indeterminate tool results', async ({
    sessionId,
    runtimeId,
  }) => {
    const call = toolCall(`call-${sessionId}`, 'mutating_tool')
    const storage = createInMemoryHarnessStorage()
    await storage.save(runningSession({
      sessionId,
      ...(runtimeId === undefined ? {} : { runtimeId }),
      call,
    }), null)
    const durableBefore = await storage.load(sessionId)
    const model = forbiddenModel()
    const runtime = createHarnessCore({
      storage,
      model: model.model,
      runtimeId: 'recovery-runtime',
      runtimeServices: deterministicRuntimeServices({ prefix: 'recovery' }),
    })

    if (runtimeId === undefined) {
      await expect(collectEvents(runtime.runTurn({ sessionId, message: [text('do not recover implicitly')] })))
        .rejects.toMatchObject({ code: 'session_turn_in_progress' })
      expect(await storage.load(sessionId)).toEqual(durableBefore)
    }

    const recovered = await runtime.recoverSession(sessionId)
    expect(model.stream).not.toHaveBeenCalled()
    expect(recovered?.revision).toBe(1)
    expect(recovered?.turns).toContainEqual(expect.objectContaining({
      id: `${sessionId}-turn`,
      status: 'failed',
      error: expect.objectContaining({ code: 'interrupted_turn_recovered' }),
    }))
    const syntheticResult = recovered?.messages.find((message) => (
      message.role === 'tool' && message.toolResult?.callId === call.id && message.toolResult.toolName === call.name
    ))
    expect(syntheticResult).toMatchObject({
      toolResult: { callId: call.id, toolName: call.name, status: 'indeterminate', isError: true },
      metadata: { code: 'interrupted_tool_execution' },
    })
    expect(recovered?.turns[0]?.outputMessageIds).toContain(syntheticResult?.id)
    expect(await storage.load(sessionId)).toEqual(recovered)
  })

  it('fails closed on a stored result whose call ID matches but tool name does not', async () => {
    const sessionId = 'session-wrong-tool-name'
    const call = toolCall('reused-call-id', 'expected_tool')
    const malformed = runningSession({
      sessionId,
      runtimeId: 'dead-runtime',
      call,
      adjacentToolResult: {
        id: `${sessionId}-wrong-result`,
        role: 'tool',
        content: [text('result for another tool')],
        createdAt: 30,
        toolResult: { callId: call.id, toolName: 'different_tool', status: 'completed', isError: false },
      },
    })
    const save = vi.fn()
    const storage: HarnessStorage = {
      load: async (requestedId) => (requestedId === sessionId ? malformed : null),
      save,
      delete: vi.fn(),
      list: async () => [malformed],
    }
    const model = forbiddenModel()
    const runtime = createHarnessCore({
      storage,
      model: model.model,
      runtimeId: 'recovery-runtime',
      runtimeServices: deterministicRuntimeServices({ prefix: 'wrong-name' }),
    })

    await expect(runtime.recoverSession(sessionId)).rejects.toThrow(
      'snapshot.messages contains an invalid tool result pairing',
    )
    expect(model.stream).not.toHaveBeenCalled()
    expect(save).not.toHaveBeenCalled()
  })

  it('preserves a newer revision when a CAS delete loses a storage race', async () => {
    const sessionId = 'session-delete-race'
    const delegate = createInMemoryHarnessStorage()
    await delegate.save(completedSession(sessionId), null)
    const storage = new DeleteRaceStorage(delegate)
    const runtime = createHarnessCore({
      storage,
      model: forbiddenModel().model,
      runtimeId: 'runtime-b',
      runtimeServices: deterministicRuntimeServices({ prefix: 'delete-race' }),
    })

    await expect(runtime.deleteSession(sessionId)).rejects.toMatchObject({ code: 'storage_write_failed' })
    const durableAfter = await delegate.load(sessionId)
    expect(durableAfter).toEqual(storage.winningSnapshot)
    expect(durableAfter).toMatchObject({ revision: 1, metadata: { deleteRaceWinner: true } })
  })

  it('admits recovery or a same-instance turn, but never both during a slow load', async () => {
    const sessionId = 'session-recovery-admission-race'
    const delegate = createInMemoryHarnessStorage()
    await delegate.save(runningSession({
      sessionId,
      runtimeId: 'dead-runtime',
      call: toolCall('call-recovery-race', 'mutating_tool'),
    }), null)
    const storage = new SlowFirstLoadStorage(delegate)
    const model = forbiddenModel()
    const runtime = createHarnessCore({
      storage,
      model: model.model,
      runtimeId: 'recovery-runtime',
      runtimeServices: deterministicRuntimeServices({ prefix: 'recovery-race' }),
    })
    const recovery = runtime.recoverSession(sessionId)
    await storage.loadStarted.promise

    try {
      await expect(collectEvents(runtime.runTurn({ sessionId, message: [text('must lose admission race')] })))
        .rejects.toMatchObject({ code: 'session_turn_in_progress' })
      expect(model.stream).not.toHaveBeenCalled()
      expect((await delegate.load(sessionId))?.turns[0]?.status).toBe('running')
    } finally {
      storage.releaseLoad.resolve()
    }

    await expect(recovery).resolves.toMatchObject({
      turns: [expect.objectContaining({ status: 'failed', error: expect.objectContaining({ code: 'interrupted_turn_recovered' }) })],
    })
  })

  it('keeps event, persistence, and cleanup bound to the normalized session ID', async () => {
    const originalSessionId = 'session-normalized-input'
    const model = completingModel()
    const runtime = createHarnessCore({
      model: model.model,
      compactor: null,
      runtimeId: 'normalized-input-runtime',
      runtimeServices: deterministicRuntimeServices({ prefix: 'normalized-input' }),
    })
    const input = { sessionId: originalSessionId, message: [text('first turn')] }
    const iterator = runtime.runTurn(input)[Symbol.asyncIterator]()

    expect(await nextEvent(iterator)).toMatchObject({ type: 'turn_started', sessionId: originalSessionId })
    input.sessionId = 'session-mutated-input'
    await returnIterator(iterator)

    expect(await runtime.getSession(originalSessionId)).toMatchObject({
      id: originalSessionId,
      turns: [expect.objectContaining({ status: 'cancelled' })],
    })
    expect(await runtime.getSession('session-mutated-input')).toBeNull()
    expect(model.stream).not.toHaveBeenCalled()

    const nextTurnEvents = await collectEvents(runtime.runTurn({ sessionId: originalSessionId, message: [text('second turn')] }))
    expect(nextTurnEvents.at(-1)).toMatchObject({ type: 'turn_completed', sessionId: originalSessionId })
    expect(model.stream).toHaveBeenCalledTimes(1)
    expect((await runtime.getSession(originalSessionId))?.turns.map((turn) => turn.status)).toEqual(['cancelled', 'completed'])
  })
})

describe('Harness Core runtime lifecycle ownership and races', () => {
  it('waits for the previous model iterator return before starting a retry', async () => {
    const cleanupStarted = deferred()
    const releaseCleanup = deferred()
    const order: string[] = []
    const requests: HarnessModelRequest[] = []
    let cleanupCompleted = false
    const core = createHarnessCore({
      model: {
        stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            let emitted = false
            return asIterable({
              async next() {
                if (emitted) return { done: true, value: undefined }
                emitted = true
                return { done: false, value: { type: 'error', message: 'retry me', code: 'transient', retryable: true } }
              },
              async return() {
                order.push('return-started')
                cleanupStarted.resolve()
                await releaseCleanup.promise
                cleanupCompleted = true
                order.push('return-completed')
                return { done: true, value: undefined }
              },
            })
          }
          order.push('second-stream-started')
          if (!cleanupCompleted) throw new Error('Retry overlapped provider cleanup.')
          return eventIterable([{ type: 'text_delta', delta: 'recovered' }, { type: 'done', finishReason: 'stop' }])
        },
      },
      compactor: null,
      config: lifecycleConfig({ timeout: { streamCleanupMs: 500 } }),
      runtimeServices: deterministicRuntimeServices(),
    })
    const observed: HarnessEvent[] = []
    const turn = collectEvents(core.runTurn({ sessionId: 'cleanup-before-retry', message: [text('start')] }), observed)

    await cleanupStarted.promise
    await Promise.resolve()
    expect(requests).toHaveLength(1)
    expect(eventTypes(observed)).toEqual(['turn_started', 'model_started'])
    expect(order).toEqual(['return-started'])

    releaseCleanup.resolve()
    const events = await turn
    expect(order).toEqual(['return-started', 'return-completed', 'second-stream-started'])
    expect(eventTypes(events)).toEqual([
      'turn_started', 'model_started', 'retry_scheduled', 'model_started', 'text_delta', 'turn_completed',
    ])
  })

  it.each([
    { mode: 'timeout', expectedCode: 'model_stream_cleanup_timeout' },
    { mode: 'reject', expectedCode: 'model_stream_cleanup_failed' },
  ] as const)('fails without retry when model iterator cleanup encounters $mode', async ({ mode, expectedCode }) => {
    const requests: HarnessModelRequest[] = []
    let returnCalled = false
    const core = createHarnessCore({
      model: {
        stream(request) {
          requests.push(request)
          let emitted = false
          return asIterable({
            async next() {
              if (emitted) return { done: true, value: undefined }
              emitted = true
              return { done: false, value: { type: 'error', message: 'retryable provider failure', retryable: true } }
            },
            return() {
              returnCalled = true
              if (mode === 'reject') return Promise.reject(new Error('provider cleanup failed'))
              return new Promise<IteratorResult<HarnessModelEvent>>(() => {})
            },
          })
        },
      },
      compactor: null,
      config: lifecycleConfig({ timeout: { streamCleanupMs: 20 } }),
      runtimeServices: deterministicRuntimeServices(),
    })

    const events = await within(collectEvents(core.runTurn({ sessionId: `cleanup-${mode}`, message: [text('start')] })), 500)
    expect(returnCalled).toBe(true)
    expect(requests).toHaveLength(1)
    expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'turn_failed'])
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: expectedCode })
    expect(events.some((event) => event.type === 'retry_scheduled')).toBe(false)
    expect((await core.getSession(`cleanup-${mode}`))?.turns.at(-1)?.status).toBe('failed')
  })

  it('cancels promptly when resolveTools ignores its signal', async () => {
    const resolutionStarted = deferred()
    let modelCalls = 0
    const core = createHarnessCore({
      model: {
        stream() {
          modelCalls += 1
          return eventIterable([{ type: 'text_delta', delta: 'must not run' }, { type: 'done' }])
        },
      },
      compactor: null,
      resolveTools: () => {
        resolutionStarted.resolve()
        return new Promise<readonly HarnessTool[]>(() => {})
      },
      config: lifecycleConfig({ timeout: { toolMs: 5_000 } }),
      runtimeServices: deterministicRuntimeServices(),
    })
    const turn = collectEvents(core.runTurn({ sessionId: 'cancel-tool-resolution', message: [text('start')] }))

    await resolutionStarted.promise
    expect(core.cancelTurn('cancel-tool-resolution')).toBe(true)
    const events = await within(turn, 250)
    const saved = await core.getSession('cancel-tool-resolution')
    expect(eventTypes(events)).toEqual(['turn_started', 'turn_cancelled'])
    expect(modelCalls).toBe(0)
    expect(saved?.messages.map((message) => message.role)).toEqual(['user'])
    expect(saved?.turns.at(-1)?.status).toBe('cancelled')
  })

  it('persists incomplete assistant text or cancels an unexecuted tool call when the consumer returns', async () => {
    const textFake = singleEventModel({ type: 'text_delta', delta: 'partial answer' })
    const textCore = createHarnessCore({
      model: textFake.model,
      compactor: null,
      config: lifecycleConfig(),
      runtimeServices: deterministicRuntimeServices(),
    })
    const textIterator = textCore.runTurn({ sessionId: 'consumer-return-text', message: [text('start')] })[Symbol.asyncIterator]()
    expect((await nextEvent(textIterator)).type).toBe('turn_started')
    expect((await nextEvent(textIterator)).type).toBe('model_started')
    expect(await nextEvent(textIterator)).toMatchObject({ type: 'text_delta', delta: 'partial answer' })
    await returnIterator(textIterator)
    await textFake.returned.promise
    const textSaved = await textCore.getSession('consumer-return-text')
    expect(textSaved?.messages.map((message) => message.role)).toEqual(['user', 'assistant'])
    expect(textSaved?.messages[1]).toMatchObject({ role: 'assistant', content: [text('partial answer')], metadata: { incomplete: true } })
    expect(textSaved?.turns.at(-1)?.status).toBe('cancelled')

    const call: HarnessToolCall = { id: 'call-1', name: 'lookup', arguments: { query: 'station' }, argumentsJson: '{"query":"station"}' }
    const toolFake = singleEventModel({ type: 'tool_call', call })
    let executions = 0
    const toolCore = createHarnessCore({
      model: toolFake.model,
      tools: [{
        name: 'lookup',
        inputSchema: { type: 'object', additionalProperties: false, required: ['query'], properties: { query: { type: 'string' } } },
        execute() {
          executions += 1
          return { status: 'completed', content: [text('must not execute')] }
        },
      }],
      compactor: null,
      config: lifecycleConfig(),
      runtimeServices: deterministicRuntimeServices(),
    })
    const toolIterator = toolCore.runTurn({ sessionId: 'consumer-return-tool-call', message: [text('start')] })[Symbol.asyncIterator]()
    expect((await nextEvent(toolIterator)).type).toBe('turn_started')
    expect((await nextEvent(toolIterator)).type).toBe('model_started')
    expect(await nextEvent(toolIterator)).toMatchObject({ type: 'tool_call', call })
    await returnIterator(toolIterator)
    await toolFake.returned.promise

    const toolSaved = await toolCore.getSession('consumer-return-tool-call')
    const assistant = toolSaved?.messages.find((message) => message.role === 'assistant')
    const result = toolSaved?.messages.find((message) => message.role === 'tool')
    expect(executions).toBe(0)
    expect(assistant).toMatchObject({ role: 'assistant', toolCalls: [call], metadata: { incomplete: true } })
    expect(result).toMatchObject({
      role: 'tool',
      toolResult: { callId: 'call-1', toolName: 'lookup', status: 'cancelled', isError: true },
      metadata: { executed: false },
    })
    expect(toolSaved?.turns.at(-1)?.status).toBe('cancelled')
    expect(toolSaved?.turns.at(-1)?.outputMessageIds).toEqual([assistant?.id, result?.id])
  })

  it.each([
    ['reject', 'model_stream_cleanup_failed'],
    ['timeout', 'model_stream_cleanup_timeout'],
  ] as const)('releases session admission when consumer return meets provider cleanup %s', async (cleanupMode, expectedCode) => {
    let modelCalls = 0
    const core = createHarnessCore({
      model: {
        stream() {
          modelCalls += 1
          if (modelCalls > 1) {
            return eventIterable([{ type: 'text_delta', delta: 'second turn completed' }, { type: 'done', finishReason: 'stop' }])
          }
          let emitted = false
          return asIterable({
            async next() {
              if (!emitted) {
                emitted = true
                return { done: false, value: { type: 'text_delta', delta: 'partial first turn' } }
              }
              return new Promise<IteratorResult<HarnessModelEvent>>(() => {})
            },
            return() {
              if (cleanupMode === 'reject') return Promise.reject(new Error('provider cleanup rejected'))
              return new Promise<IteratorResult<HarnessModelEvent>>(() => {})
            },
          })
        },
      },
      compactor: null,
      config: lifecycleConfig({ timeout: { streamCleanupMs: 15 } }, 1),
      runtimeServices: deterministicRuntimeServices(),
    })
    const sessionId = `consumer-cleanup-${cleanupMode}`
    const first = core.runTurn({
      sessionId,
      assistantMessageId: `${sessionId}-assistant`,
      message: [text('first')],
    })[Symbol.asyncIterator]()

    try {
      expect((await nextEvent(first)).type).toBe('turn_started')
      expect((await nextEvent(first)).type).toBe('model_started')
      expect((await nextEvent(first)).type).toBe('text_delta')
      await within(returnIterator(first), 500)

      const failed = await core.getSession(sessionId)
      expect(failed?.turns.at(-1)).toMatchObject({ status: 'failed', error: { code: expectedCode } })
      expect(failed?.messages.filter((message) => message.role === 'assistant')).toEqual([
        expect.objectContaining({ id: `${sessionId}-assistant`, content: [text('partial first turn')], metadata: { incomplete: true } }),
      ])

      const resumed = await within(collectEvents(core.runTurn({ sessionId, message: [text('second')] })), 500)
      expect(eventTypes(resumed)).toEqual(['turn_started', 'model_started', 'text_delta', 'turn_completed'])
    } finally {
      await within(returnIterator(first), 500)
    }
  })

  it('reports timeout rather than cancellation when child abort makes model or tool resolver reject AbortError', async () => {
    let modelCalls = 0
    const modelCore = createHarnessCore({
      model: {
        stream(request) {
          modelCalls += 1
          return asIterable({
            next: () => new Promise<IteratorResult<HarnessModelEvent>>((_resolve, reject) => {
              request.signal.addEventListener('abort', () => reject(providerAbortError('provider observed timeout')), { once: true })
            }),
            return: async () => ({ done: true, value: undefined }),
          })
        },
      },
      compactor: null,
      config: lifecycleConfig({ timeout: { modelMs: 15 } }, 1),
      runtimeServices: deterministicRuntimeServices(),
    })
    const modelEvents = await within(collectEvents(modelCore.runTurn({ sessionId: 'model-timeout-abort-race', message: [text('start')] })), 500)
    expect(modelCalls).toBe(1)
    expect(eventTypes(modelEvents)).toEqual(['turn_started', 'model_started', 'turn_failed'])
    expect(modelEvents.at(-1)).toMatchObject({ type: 'turn_failed', code: 'operation_timeout' })

    let resolverModelCalls = 0
    const resolverCore = createHarnessCore({
      model: {
        stream() {
          resolverModelCalls += 1
          return eventIterable([{ type: 'done' }])
        },
      },
      compactor: null,
      resolveTools: ({ signal }) => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(providerAbortError('resolver observed timeout')), { once: true })
      }),
      config: lifecycleConfig({ timeout: { toolMs: 15 } }, 1),
      runtimeServices: deterministicRuntimeServices(),
    })
    const resolverEvents = await within(collectEvents(resolverCore.runTurn({ sessionId: 'resolver-timeout-abort-race', message: [text('start')] })), 500)
    expect(resolverModelCalls).toBe(0)
    expect(eventTypes(resolverEvents)).toEqual(['turn_started', 'turn_failed'])
    expect(resolverEvents.at(-1)).toMatchObject({ type: 'turn_failed', code: 'operation_timeout' })
  })

  it('does not retry on external cancellation and retries synchronous transient stream errors without cleanup masking', async () => {
    const readStarted = deferred()
    let cancelModelCalls = 0
    const cancelSleeps: number[] = []
    const cancelCore = createHarnessCore({
      model: {
        stream(request) {
          cancelModelCalls += 1
          return asIterable({
            next() {
              readStarted.resolve()
              return new Promise<IteratorResult<HarnessModelEvent>>((_resolve, reject) => {
                request.signal.addEventListener('abort', () => reject(providerAbortError('external cancellation')), { once: true })
              })
            },
            return: async () => ({ done: true, value: undefined }),
          })
        },
      },
      compactor: null,
      config: lifecycleConfig({ retry: { maxAttempts: 2 }, timeout: { modelMs: 5_000 } }),
      runtimeServices: deterministicRuntimeServices({ sleeps: cancelSleeps }),
    })
    const running = collectEvents(cancelCore.runTurn({ sessionId: 'external-cancel-no-retry', message: [text('start')] }))
    await within(readStarted.promise, 250)
    expect(cancelCore.cancelTurn('external-cancel-no-retry')).toBe(true)
    const cancelEvents = await within(running, 500)
    expect(cancelModelCalls).toBe(1)
    expect(cancelSleeps).toEqual([])
    expect(eventTypes(cancelEvents)).toEqual(['turn_started', 'model_started', 'turn_cancelled'])
    expect(cancelEvents.some((event) => event.type === 'retry_scheduled')).toBe(false)

    // Synchronous transient stream error must retry cleanly without cleanup masking.
    let syncModelCalls = 0
    const syncSleeps: number[] = []
    const syncCore = createHarnessCore({
      model: {
        stream() {
          syncModelCalls += 1
          if (syncModelCalls === 1) {
            throw Object.assign(new Error('synchronous transient failure'), { code: 'overloaded', retryable: true })
          }
          return eventIterable([{ type: 'text_delta', delta: 'recovered' }, { type: 'done', finishReason: 'stop' }])
        },
      },
      compactor: null,
      config: lifecycleConfig({ retry: { maxAttempts: 2 } }),
      runtimeServices: deterministicRuntimeServices({ sleeps: syncSleeps }),
    })
    const syncEvents = await collectEvents(syncCore.runTurn({ sessionId: 'synchronous-stream-retry', message: [text('start')] }))
    expect(syncModelCalls).toBe(2)
    expect(syncSleeps).toEqual([1])
    expect(eventTypes(syncEvents)).toEqual([
      'turn_started', 'model_started', 'retry_scheduled', 'model_started', 'text_delta', 'turn_completed',
    ])
    expect(syncEvents.find((event) => event.type === 'retry_scheduled')).toMatchObject({ attempt: 2, code: 'overloaded' })
  })
})
