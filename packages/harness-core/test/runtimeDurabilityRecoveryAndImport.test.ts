// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  createInMemoryHarnessStorage,
  decodeHarnessSessionSnapshot,
  HarnessAbortError,
  HarnessSessionBusyError,
  HarnessSessionImportConflictError,
  HarnessStorageImportUnsupportedError,
  HarnessStorageWriteError,
  type HarnessCore,
  type HarnessEvent,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessSessionSnapshot,
  type HarnessStorage,
  type HarnessStorageImportInput,
  type HarnessTool,
  type HarnessToolCall,
  type HarnessTurnInput,
} from '../src/index.js'
import {
  collectEvents,
  deferred,
  FailNextSaveStorage,
  nextEvent,
  providerAbortError,
  RecordingStorage,
  scriptedModel,
  text,
} from './support/harnessTestHelpers.js'

class MutableStorage implements HarnessStorage {
  private readonly sessions = new Map<string, HarnessSessionSnapshot>()

  async load(sessionId: string): Promise<HarnessSessionSnapshot | null> {
    const snapshot = this.sessions.get(sessionId)
    return snapshot === undefined ? null : structuredClone(snapshot)
  }

  async save(snapshot: HarnessSessionSnapshot, expectedRevision: number | null): Promise<void> {
    const currentRevision = this.sessions.get(snapshot.id)?.revision ?? null
    if (currentRevision !== expectedRevision) throw new Error('mutable storage revision conflict')
    this.sessions.set(snapshot.id, structuredClone(snapshot))
  }

  async delete(sessionId: string, expectedRevision: number): Promise<void> {
    const currentRevision = this.sessions.get(sessionId)?.revision ?? null
    if (currentRevision !== expectedRevision) throw new Error('mutable storage revision conflict')
    this.sessions.delete(sessionId)
  }

  async list(): Promise<readonly HarnessSessionSnapshot[]> {
    return [...this.sessions.values()].map((snapshot) => structuredClone(snapshot))
  }
}

class DelegatingImportStorage implements HarnessStorage {
  readonly base = createInMemoryHarnessStorage()
  readonly imports: HarnessStorageImportInput[] = []

  load(sessionId: string): Promise<HarnessSessionSnapshot | null> { return this.base.load(sessionId) }
  save(next: HarnessSessionSnapshot, expectedRevision: number | null): Promise<void> { return this.base.save(next, expectedRevision) }
  async importSession(input: Readonly<HarnessStorageImportInput>): Promise<void> {
    this.imports.push(input)
    await this.base.importSession?.(input)
  }
  delete(sessionId: string, expectedRevision: number): Promise<void> { return this.base.delete(sessionId, expectedRevision) }
  list(): Promise<readonly HarnessSessionSnapshot[]> { return this.base.list() }
}

class SourceRevisionStorage extends DelegatingImportStorage {
  constructor(readonly sourceToken: string) { super() }

  override async importSession(input: Readonly<HarnessStorageImportInput>): Promise<void> {
    this.imports.push(input)
    if (input.expectedSource.kind !== 'source_revision' || input.expectedSource.token !== this.sourceToken) {
      throw new HarnessSessionImportConflictError(input.snapshot.id, 'source_revision_mismatch')
    }
    await this.base.importSession?.(Object.freeze({ ...input, expectedSource: Object.freeze({ kind: 'absent' as const }) }))
  }
}

class BlockingImportStorage extends DelegatingImportStorage {
  readonly started = deferred()
  readonly release = deferred()

  override async importSession(input: Readonly<HarnessStorageImportInput>): Promise<void> {
    this.imports.push(input)
    this.started.resolve()
    await this.release.promise
    await this.base.importSession?.(input)
  }
}

function terminalSession(events: readonly HarnessEvent[]): HarnessSessionSnapshot {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!
    if (event.type === 'turn_completed' || event.type === 'turn_failed' || event.type === 'turn_cancelled') {
      return event.session
    }
  }
  throw new Error('Expected one terminal event with a session snapshot.')
}

function importSnapshot(id: string, patch: Partial<HarnessSessionSnapshot> = {}): HarnessSessionSnapshot {
  return {
    schemaVersion: 1,
    id,
    revision: 0,
    createdAt: 10,
    updatedAt: 10,
    messages: [],
    turns: [],
    contextCheckpoints: [],
    metadata: { importedFrom: 'legacy-authority', nested: { value: true } },
    ...patch,
  }
}

function importCore(storage: HarnessStorage): HarnessCore {
  return createHarnessCore({
    model: { async *stream() { yield { type: 'done' } as const } },
    storage,
    compactor: null,
  })
}

describe('Harness Core runtime durability', () => {
  it('recovers the reserved no-tool assistant idempotently after its outcome write loses durability', async () => {
    const sessionId = 'durability-reserved-assistant-write'
    const storage = new FailNextSaveStorage()
    const core = createHarnessCore({
      storage,
      model: {
        async *stream() {
          storage.failNextSave()
          yield { type: 'error', code: 'provider_failed', message: 'provider failed before output', retryable: false }
        },
      },
      runtimeId: 'reserved-assistant-runtime',
    })

    await expect(collectEvents(core.runTurn({
      sessionId,
      message: [text('hello')],
      assistantMessageId: 'reserved-assistant',
      assistantMetadata: { correlation: 'durable-1' },
    }))).rejects.toMatchObject({ code: 'storage_write_failed' })

    const pending = await storage.load(sessionId)
    expect(pending?.messages.map((message) => message.role)).toEqual(['user'])
    expect(pending?.turns[0]).toMatchObject({
      status: 'running',
      assistantMessageId: 'reserved-assistant',
      assistantMetadata: { correlation: 'durable-1' },
      outputMessageIds: [],
    })

    const recovered = await core.recoverSession(sessionId)
    expect(recovered?.messages.filter((message) => message.role === 'assistant')).toEqual([
      expect.objectContaining({
        id: 'reserved-assistant',
        content: [],
        metadata: { correlation: 'durable-1', incomplete: true },
      }),
    ])
    expect(recovered?.turns[0]).toMatchObject({ status: 'failed', outputMessageIds: ['reserved-assistant'] })
    expect(await core.recoverSession(sessionId)).toEqual(recovered)
  })

  it('leaves a tool call pending after result persistence fails and recovers it as indeterminate', async () => {
    const sessionId = 'durability-tool-result-write'
    const call = { id: 'call-write-failure', name: 'mutating_tool', arguments: {}, argumentsJson: '{}' } as const
    const model = scriptedModel([[{ type: 'tool_call', call }, { type: 'done', finishReason: 'tool_calls' }]])
    const storage = new FailNextSaveStorage()
    const execute = vi.fn(() => {
      storage.failNextSave()
      return { status: 'completed' as const, content: [text('side effect completed')] }
    })
    const core = createHarnessCore({
      storage,
      model: model.model,
      tools: [{
        name: call.name,
        concurrency: 'serial',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        execute,
      }],
      runtimeId: 'durability-runtime',
    })

    await expect(collectEvents(core.runTurn({ sessionId, message: [text('perform the action once')] })))
      .rejects.toMatchObject({ code: 'storage_write_failed' })

    expect(execute).toHaveBeenCalledTimes(1)
    expect(model.requests).toHaveLength(1)
    const pending = await storage.load(sessionId)
    expect(pending?.turns.at(-1)?.status).toBe('running')
    expect(pending?.messages.map((message) => message.role)).toEqual(['user', 'assistant'])
    expect(pending?.messages[1]?.toolCalls).toEqual([call])

    const recovered = await core.recoverSession(sessionId)
    const recoveredResults = recovered?.messages.filter((message) => message.role === 'tool' && message.toolResult?.callId === call.id) ?? []
    expect(recovered?.turns.at(-1)).toMatchObject({ status: 'failed', error: { code: 'interrupted_turn_recovered' } })
    expect(recoveredResults).toHaveLength(1)
    expect(recoveredResults[0]).toMatchObject({
      toolResult: { callId: call.id, toolName: call.name, status: 'indeterminate', isError: true },
      metadata: { code: 'interrupted_tool_execution' },
    })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('rejects early return when cleanup persistence fails, releases the lock, and checkpoints streaming fragments', async () => {
    const sessionId = 'durability-return-cleanup-write'
    const storage = new FailNextSaveStorage()
    const core = createHarnessCore({
      storage,
      model: {
        async *stream() {
          yield { type: 'text_delta', delta: 'visible but not committed' }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
      runtimeId: 'return-cleanup-runtime',
    })
    const iterator = core.runTurn({ sessionId, message: [text('start streaming')] })[Symbol.asyncIterator]()
    expect((await nextEvent(iterator)).type).toBe('turn_started')
    expect((await nextEvent(iterator)).type).toBe('model_started')
    expect(await nextEvent(iterator)).toMatchObject({ type: 'text_delta', delta: 'visible but not committed' })
    storage.failNextSave()
    await expect(iterator.return!()).rejects.toMatchObject({ code: 'storage_write_failed' })
    expect(core.cancelTurn(sessionId)).toBe(false)
    expect((await storage.load(sessionId))?.turns.at(-1)?.status).toBe('running')
    await expect(core.recoverSession(sessionId)).resolves.toMatchObject({
      messages: [
        expect.objectContaining({ role: 'user' }),
        expect.objectContaining({ role: 'assistant', content: [text('visible but not committed')], modelVisibility: 'history_only' }),
      ],
      turns: [expect.objectContaining({ status: 'failed' })],
    })

    // Streaming durability: checkpoints successive fragments even when the model stalls.
    const streamStorage = createInMemoryHarnessStorage()
    const stallModel: HarnessModel = {
      async *stream(request) {
        yield { type: 'text_delta', delta: 'first' }
        yield { type: 'text_delta', delta: ' second' }
        yield { type: 'text_delta', delta: ' third' }
        await new Promise<void>((resolve) => {
          if (request.signal.aborted) resolve()
          else request.signal.addEventListener('abort', () => resolve(), { once: true })
        })
      },
    }
    const streamCore = createHarnessCore({ storage: streamStorage, model: stallModel })
    const streamIter = streamCore.runTurn({ sessionId: 'streaming-durability', assistantMessageId: 'answer', message: [text('stream')] })[Symbol.asyncIterator]()
    expect((await nextEvent(streamIter)).type).toBe('turn_started')
    expect((await nextEvent(streamIter)).type).toBe('model_started')
    expect(await nextEvent(streamIter)).toMatchObject({ type: 'text_delta', delta: 'first' })
    expect(await nextEvent(streamIter)).toMatchObject({ type: 'text_delta', delta: ' second third' })
    const recovered = await createHarnessCore({ storage: streamStorage, model: stallModel }).recoverSession('streaming-durability')
    expect(recovered?.messages.at(-1)).toMatchObject({ id: 'answer', content: [text('first second third')] })
    await streamIter.return?.().catch(() => undefined)
  })

  it('does not let resolveTools mutate raw nested content or metadata loaded from mutable storage', async () => {
    const sessionId = 'durability-resolver-isolation'
    const storage = new MutableStorage()
    const model = scriptedModel([
      [{ type: 'text_delta', delta: 'first answer' }, { type: 'done', finishReason: 'stop' }],
      [{ type: 'text_delta', delta: 'second answer' }, { type: 'done', finishReason: 'stop' }],
    ])
    let resolverCalls = 0
    const core = createHarnessCore({
      storage,
      model: model.model,
      runtimeId: 'resolver-isolation-runtime',
      resolveTools(context) {
        resolverCalls += 1
        if (resolverCalls === 2) {
          const historical = context.session.messages[0]
          const image = historical?.content.find((part) => part.type === 'image')
          try {
            if (image?.type === 'image' && image.source.type === 'url') {
              (image.source as { url: string }).url = 'https://tampered.invalid/image.png'
            }
          } catch { /* deeply frozen canonical snapshot is acceptable */ }
          try {
            const nested = historical?.metadata?.nested
            if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
              (nested as { label: string }).label = 'tampered metadata'
            }
          } catch { /* deeply frozen canonical snapshot is acceptable */ }
        }
        return []
      },
    })

    await collectEvents(core.runTurn({
      sessionId,
      message: [
        text('preserve this input'),
        { type: 'image', source: { type: 'url', url: 'https://example.invalid/original.png' }, name: 'original.png' },
      ],
      metadata: { nested: { label: 'original metadata' } },
    }))
    await collectEvents(core.runTurn({ sessionId, message: [text('continue')] }))

    expect(resolverCalls).toBe(2)
    const durable = await storage.load(sessionId)
    expect(durable?.messages[0]?.content.find((part) => part.type === 'image')).toMatchObject({
      source: { type: 'url', url: 'https://example.invalid/original.png' },
    })
    expect(durable?.messages[0]?.metadata).toEqual({ nested: { label: 'original metadata' } })
    expect(model.requests[1]?.messages[0]).toMatchObject({
      role: 'user',
      content: expect.arrayContaining([
        expect.objectContaining({ type: 'image', source: { type: 'url', url: 'https://example.invalid/original.png' } }),
      ]),
    })
  })
})

describe('Harness Core runtime recovery and fail-closed lifecycle', () => {
  const turnInput = (sessionId: string, body = 'continue safely'): HarnessTurnInput => ({
    sessionId,
    message: [text(body)],
  })
  const toolCall = (id: string, name = 'dangerous_action'): HarnessToolCall => ({
    id,
    name,
    arguments: {},
    argumentsJson: '{}',
  })
  const serialTool = (name: string, execute: HarnessTool['execute']): HarnessTool => ({
    name,
    concurrency: 'serial',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    execute,
  })
  const interruptedSession = (calls: readonly HarnessToolCall[]): HarnessSessionSnapshot => ({
    schemaVersion: 1,
    id: 'session-recovery',
    revision: 0,
    createdAt: 10,
    updatedAt: 20,
    messages: [
      { id: 'message-old-user', role: 'user', content: [text('perform old action')], createdAt: 10 },
      { id: 'message-old-assistant', role: 'assistant', content: [], toolCalls: calls, createdAt: 20 },
    ],
    turns: [{
      id: 'turn-interrupted',
      status: 'running',
      startedAt: 10,
      inputMessageId: 'message-old-user',
      outputMessageIds: ['message-old-assistant'],
      runtimeId: 'runtime-recovery',
    }],
    contextCheckpoints: [],
  })

  it('preserves the interrupted tool call and its reserved history-only continuation target', async () => {
    const call = toolCall('interrupted-tool-call')
    const seeded = interruptedSession([call])
    const storage = new RecordingStorage()
    await storage.save({
      ...seeded,
      turns: seeded.turns.map((turn) => ({
        ...turn,
        assistantMessageId: 'reserved-terminal-assistant',
        assistantMetadata: { correlation: 'terminal-only' },
      })),
    }, null)
    const runtime = createHarnessCore({
      storage,
      model: scriptedModel([]).model,
      runtimeId: 'recovery-runtime',
    })

    const recovered = await runtime.recoverSession(seeded.id)
    expect(recovered?.messages.filter((message) => message.role === 'assistant')).toEqual([
      expect.objectContaining({ id: 'message-old-assistant', toolCalls: [call] }),
      expect.objectContaining({
        id: 'reserved-terminal-assistant',
        content: [],
        modelVisibility: 'history_only',
        metadata: { correlation: 'terminal-only', incomplete: true },
      }),
    ])
    expect(recovered?.turns[0]?.outputMessageIds.at(-1)).toBe('reserved-terminal-assistant')
    expect(recovered?.messages.flatMap((message) => message.toolCalls ?? [])).toEqual([call])
    expect(recovered?.messages).toContainEqual(expect.objectContaining({
      role: 'tool',
      toolResult: expect.objectContaining({ callId: call.id, status: 'indeterminate' }),
    }))
    expect(await runtime.recoverSession(seeded.id)).toEqual(recovered)
  })

  it('repairs every interrupted tool call before the next model turn without replaying tools', async () => {
    const calls = [toolCall('old-call-1'), toolCall('old-call-2')]
    const storage = new RecordingStorage()
    await storage.save(interruptedSession(calls), null)
    const execute = vi.fn(() => ({ status: 'completed' as const, content: [text('must never execute')] }))
    const runtime = createHarnessCore({
      storage,
      model: {
        async *stream() {
          const repaired = await storage.load('session-recovery')
          const oldTurn = repaired?.turns.find((turn) => turn.id === 'turn-interrupted')
          expect(oldTurn?.status).toBe('failed')
          expect(oldTurn?.error?.code).toMatch(/interrupt|recover/u)
          const repairedResults = repaired?.messages.filter((message) => (
            message.role === 'tool' && calls.some((call) => call.id === message.toolResult?.callId)
          )) ?? []
          expect(repairedResults.map((message) => message.toolResult?.callId).sort()).toEqual(['old-call-1', 'old-call-2'])
          expect(repairedResults.every((message) => message.toolResult?.status === 'indeterminate' && message.toolResult.isError === true)).toBe(true)
          expect(execute).not.toHaveBeenCalled()
          yield { type: 'text_delta', delta: 'safe continuation' }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
      tools: [serialTool('dangerous_action', execute)],
      runtimeId: 'runtime-recovery',
    })

    const events = await collectEvents(runtime.runTurn(turnInput('session-recovery')))
    expect(execute).not.toHaveBeenCalled()
    expect(events.filter((event) => event.type === 'turn_completed')).toHaveLength(1)
    expect((await runtime.getSession('session-recovery'))?.turns).not.toContainEqual(expect.objectContaining({ status: 'running' }))
  })

  it('rejects a concurrent turn for the same session and cleans up on cancellation', async () => {
    const started = deferred()
    const requests: HarnessModelRequest[] = []
    const runtime = createHarnessCore({
      model: {
        async *stream(request) {
          requests.push(request)
          started.resolve()
          await new Promise<never>((_resolve, reject) => {
            const abort = () => reject(providerAbortError('model request cancelled'))
            if (request.signal.aborted) abort()
            else request.signal.addEventListener('abort', abort, { once: true })
          })
        },
      },
    })
    const firstTurn = collectEvents(runtime.runTurn(turnInput('session-concurrent', 'first')))
    await started.promise

    await expect(collectEvents(runtime.runTurn(turnInput('session-concurrent', 'second'))))
      .rejects.toMatchObject({ code: 'session_turn_in_progress' })
    expect(requests).toHaveLength(1)

    expect(runtime.cancelTurn('session-concurrent')).toBe(true)
    const firstEvents = await firstTurn
    expect(firstEvents.at(-1)?.type).toBe('turn_cancelled')
    const saved = await runtime.getSession('session-concurrent')
    expect(saved?.turns).toHaveLength(1)
    expect(saved?.turns.some((entry) => entry.status === 'running')).toBe(false)
  })

  it('resets a projected sample before retrying and commits only its replacement', async () => {
    const fake = scriptedModel([
      [
        { type: 'reasoning_delta', delta: 'draft thought' },
        { type: 'text_delta', delta: 'visible prefix' },
        { type: 'tool_call_delta', callId: 'unexecuted', argumentsDelta: '{' },
        { type: 'error', code: 'provider_unavailable', message: 'provider failed after streaming', retryable: true },
      ],
      [
        { type: 'text_delta', delta: 'replacement' },
        { type: 'done', finishReason: 'stop' },
      ],
    ])
    const runtime = createHarnessCore({ model: fake.model, config: { retry: { maxAttempts: 3 } } })

    const events = await collectEvents(runtime.runTurn(turnInput('session-visible-failure')))
    expect(fake.requests).toHaveLength(2)
    expect(events.map((event) => event.type)).toEqual([
      'turn_started', 'model_started', 'reasoning_delta', 'text_delta',
      'tool_call_delta', 'attempt_reset', 'retry_scheduled', 'model_started', 'text_delta', 'turn_completed',
    ])
    expect(terminalSession(events).messages.at(-1)?.content).toEqual([text('replacement')])
    expect(JSON.stringify(fake.requests[1]?.messages)).not.toContain('visible prefix')
  })

  it('returns every timed-out tool call as indeterminate to the model without replaying it', async () => {
    const calls = [toolCall('timeout-call-1', 'slow'), toolCall('timeout-call-2', 'slow')]
    const execute = vi.fn(() => new Promise<never>(() => {}))
    const fake = scriptedModel([
      [...calls.map((call): HarnessModelEvent => ({ type: 'tool_call', call })), { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', delta: 'timeouts were paired' }, { type: 'done', finishReason: 'stop' }],
    ])
    const runtime = createHarnessCore({
      model: fake.model,
      tools: [serialTool('slow', execute)],
      config: { timeout: { toolMs: 10 } },
    })

    const events = await collectEvents(runtime.runTurn(turnInput('session-tool-timeout')))
    const settlements = events.filter((event): event is Extract<HarnessEvent, { type: 'tool_result' }> => event.type === 'tool_result')
    expect(settlements.map((event) => event.call.id).sort()).toEqual(['timeout-call-1', 'timeout-call-2'])
    expect(settlements.every((event) => event.result.status === 'indeterminate')).toBe(true)
    expect(settlements.every((event) => typeof event.result.metadata?.code === 'string' && event.result.metadata.code.includes('timeout'))).toBe(true)
    expect(execute).toHaveBeenCalledTimes(2)
    expect(fake.requests).toHaveLength(2)
    expect(fake.requests[1]?.messages.filter((message) => message.role === 'tool')).toHaveLength(2)
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(terminalSession(events).turns.at(-1)?.status).toBe('completed')
  })
})

describe('Harness Core atomic session import', () => {
  it('fully decodes and durably imports one immutable revision-zero snapshot and rejects conflicts', async () => {
    const runtime = importCore(createInMemoryHarnessStorage())
    const alreadyDecoded = decodeHarnessSessionSnapshot(importSnapshot('import-success'))

    const imported = await runtime.importSession({ snapshot: alreadyDecoded, expectedSource: { kind: 'absent' } })
    expect(imported).toEqual(alreadyDecoded)
    expect(imported).not.toBe(alreadyDecoded)
    expect(imported.revision).toBe(0)
    expect(Object.isFrozen(imported)).toBe(true)
    expect(Object.isFrozen(imported.metadata?.nested)).toBe(true)
    expect(await runtime.getSession(imported.id)).toEqual(imported)
    expect(await runtime.listSessions()).toEqual([imported])

    await expect(runtime.importSession({
      snapshot: importSnapshot('import-success', { metadata: { owner: 'replacement' } }),
      expectedSource: { kind: 'absent' },
    })).rejects.toMatchObject({
      name: 'HarnessSessionImportConflictError',
      code: 'session_import_conflict',
      sessionId: 'import-success',
      reason: 'target_exists',
    })
    expect(await runtime.getSession('import-success')).toEqual(imported)
  })

  it('passes opaque source revision tokens and validates preconditions strictly before storage', async () => {
    const sourceToken = 'legacy::revision/7?etag=abc-123'
    const storage = new SourceRevisionStorage(sourceToken)
    const runtime = importCore(storage)

    const imported = await runtime.importSession({
      snapshot: importSnapshot('source-cas-success'),
      expectedSource: { kind: 'source_revision', token: sourceToken },
    })
    expect(storage.imports).toHaveLength(1)
    expect(storage.imports[0]?.expectedSource).toEqual({ kind: 'source_revision', token: sourceToken })
    expect(await runtime.getSession(imported.id)).toEqual(imported)

    storage.imports.length = 0
    const invalidSources: unknown[] = [
      { kind: 'source_revision', token: '' },
      { kind: 'source_revision', token: '   ' },
      { kind: 'source_revision', token: ' leading' },
      { kind: 'source_revision', token: 'trailing ' },
      { kind: 'source_revision', token: 'line\nbreak' },
      { kind: 'source_revision', token: 'carriage\rreturn' },
      { kind: 'source_revision', token: 'nul\0byte' },
      { kind: 'source_revision', token: 'x'.repeat(4_097) },
      { kind: 'source_revision', token: 7 },
      { kind: 'source_revision', token: 'valid-token', extra: true },
      { kind: 'absent', token: 'not-allowed' },
    ]
    for (const expectedSource of invalidSources) {
      await expect(runtime.importSession({
        snapshot: importSnapshot('invalid-source'),
        expectedSource: expectedSource as never,
      })).rejects.toBeInstanceOf(TypeError)
    }
    expect(storage.imports).toHaveLength(0)
    expect(await runtime.getSession('invalid-source')).toBeNull()
  })

  it('reports unsupported storage ports, CAS conflicts, and storage failures without partial targets', async () => {
    const base = createInMemoryHarnessStorage()
    const withoutImport: HarnessStorage = {
      load: (id) => base.load(id),
      save: (next, rev) => base.save(next, rev),
      delete: (id, rev) => base.delete(id, rev),
      list: () => base.list(),
    }
    await expect(importCore(withoutImport).importSession({
      snapshot: importSnapshot('missing-port'),
      expectedSource: { kind: 'absent' },
    })).rejects.toMatchObject({
      name: 'HarnessStorageImportUnsupportedError',
      code: 'storage_import_unsupported',
      sessionId: 'missing-port',
      expectedSourceKind: 'absent',
    })

    const inMemory = importCore(createInMemoryHarnessStorage())
    await expect(inMemory.importSession({
      snapshot: importSnapshot('unsupported-source-cas'),
      expectedSource: { kind: 'source_revision', token: 'revision-1' },
    })).rejects.toBeInstanceOf(HarnessStorageImportUnsupportedError)

    const conflictRuntime = importCore(new SourceRevisionStorage('current-source-revision'))
    await expect(conflictRuntime.importSession({
      snapshot: importSnapshot('source-cas-conflict'),
      expectedSource: { kind: 'source_revision', token: 'stale-source-revision' },
    })).rejects.toMatchObject({
      name: 'HarnessSessionImportConflictError',
      code: 'session_import_conflict',
      reason: 'source_revision_mismatch',
    })
    expect(await conflictRuntime.getSession('source-cas-conflict')).toBeNull()

    const failedStorage = new DelegatingImportStorage()
    failedStorage.importSession = async (input) => {
      failedStorage.imports.push(input)
      throw new Error('atomic transaction failed before commit')
    }
    const failedRuntime = importCore(failedStorage)
    await expect(failedRuntime.importSession({
      snapshot: importSnapshot('storage-failure'),
      expectedSource: { kind: 'absent' },
    })).rejects.toBeInstanceOf(HarnessStorageWriteError)
    expect(await failedRuntime.getSession('storage-failure')).toBeNull()
  })

  it('shares admission across import, turns, compaction, deletion, recovery, and honors abort semantics', async () => {
    const storage = new BlockingImportStorage()
    const runtime = importCore(storage)
    const source = importSnapshot('exclusive-import')
    const importing = runtime.importSession({ snapshot: source, expectedSource: { kind: 'absent' } })
    await storage.started.promise

    await expect(collectEvents(runtime.runTurn({ sessionId: source.id, message: [text('must not start')] }))).rejects.toBeInstanceOf(HarnessSessionBusyError)
    await expect(runtime.compactSession({ sessionId: source.id })).rejects.toBeInstanceOf(HarnessSessionBusyError)
    await expect(runtime.deleteSession(source.id)).rejects.toBeInstanceOf(HarnessSessionBusyError)
    await expect(runtime.recoverSession(source.id)).rejects.toBeInstanceOf(HarnessSessionBusyError)
    await expect(runtime.importSession({ snapshot: source, expectedSource: { kind: 'absent' } })).rejects.toBeInstanceOf(HarnessSessionBusyError)
    expect(storage.imports).toHaveLength(1)

    storage.release.resolve()
    await importing

    const turn = runtime.runTurn({ sessionId: source.id, message: [text('turn owns admission')] })[Symbol.asyncIterator]()
    await expect(turn.next()).resolves.toMatchObject({ done: false, value: { type: 'turn_started' } })
    await expect(runtime.importSession({ snapshot: source, expectedSource: { kind: 'absent' } })).rejects.toBeInstanceOf(HarnessSessionBusyError)
    await turn.return?.()

    // Pre-abort must not hit storage or leak admission; late abort after storage start settles cleanly.
    const abortStorage = new DelegatingImportStorage()
    const abortRuntime = importCore(abortStorage)
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(abortRuntime.importSession({
      snapshot: importSnapshot('pre-aborted-import'),
      expectedSource: { kind: 'absent' },
      signal: preAborted.signal,
    })).rejects.toBeInstanceOf(HarnessAbortError)
    expect(abortStorage.imports).toHaveLength(0)
    await expect(abortRuntime.importSession({
      snapshot: importSnapshot('pre-aborted-import'),
      expectedSource: { kind: 'absent' },
    })).resolves.toMatchObject({ id: 'pre-aborted-import' })

    const lateStorage = new BlockingImportStorage()
    const lateRuntime = importCore(lateStorage)
    const lateController = new AbortController()
    const lateImport = lateRuntime.importSession({
      snapshot: importSnapshot('late-abort-import'),
      expectedSource: { kind: 'absent' },
      signal: lateController.signal,
    })
    await lateStorage.started.promise
    lateController.abort()
    lateStorage.release.resolve()
    await expect(lateImport).resolves.toMatchObject({ id: 'late-abort-import' })
  })

  it('rejects malformed, non-zero, and running snapshots before storage', async () => {
    const storage = new DelegatingImportStorage()
    const runtime = importCore(storage)

    await expect(runtime.importSession({
      snapshot: { ...importSnapshot('malformed-import'), messages: 'not-an-array' },
      expectedSource: { kind: 'absent' },
    })).rejects.toBeInstanceOf(TypeError)
    await expect(runtime.importSession({
      snapshot: importSnapshot('non-zero-import', { revision: 1 }),
      expectedSource: { kind: 'absent' },
    })).rejects.toThrow('revision must be zero')
    await expect(runtime.importSession({
      snapshot: importSnapshot('running-import', {
        messages: [{ id: 'running-user', role: 'user', content: [text('unfinished')], createdAt: 10 }],
        turns: [{
          id: 'running-turn',
          status: 'running',
          startedAt: 10,
          inputMessageId: 'running-user',
          outputMessageIds: [],
          runtimeId: 'previous-runtime',
        }],
      }),
      expectedSource: { kind: 'absent' },
    })).rejects.toThrow('cannot contain a running turn')

    expect(storage.imports).toHaveLength(0)
    expect(await runtime.listSessions()).toEqual([])
  })
})
