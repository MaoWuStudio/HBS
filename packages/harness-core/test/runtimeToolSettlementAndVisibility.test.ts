// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  createInMemoryHarnessStorage,
  decodeHarnessSessionSnapshot,
  DEFAULT_HARNESS_CONFIG,
  projectModelMessages,
  type HarnessCompactionRequest,
  type HarnessEvent,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessStorage,
  type HarnessTool,
  type HarnessToolCall,
  type HarnessToolExecutionContext,
  type HarnessToolResult,
  type JsonObject,
} from '../src/index.js'
import { PendingTools } from '../src/pendingTools.js'
import { APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR } from './support/inputTokenEstimatorFixture.js'
import {
  collectEvents,
  createApproxHarnessCore,
  deferred,
  text,
} from './support/harnessTestHelpers.js'

const completed = (value: string): HarnessToolResult => ({ status: 'completed', content: [text(value)] })
const toolCall = (id: string, name: string, args: JsonObject = {}): HarnessToolCall => ({
  id,
  name,
  arguments: args,
  argumentsJson: JSON.stringify(args),
})
const emptySchema = { type: 'object' as const, properties: {}, additionalProperties: false }

describe('per-tool durable settlement progress', () => {
  const input = { sessionId: 'settlement-progress', message: [text('Inspect these pages.')] }
  const namedCall = (name: string) => toolCall(`call-${name}`, name)

  function modelFor(names: string[]) {
    const requests: HarnessModelRequest[] = []
    const model: HarnessModel = {
      async *stream(request) {
        requests.push(request)
        if (requests.length === 1) {
          for (const name of names) yield { type: 'tool_call', call: namedCall(name) }
          yield { type: 'done', finishReason: 'tool_calls' }
        } else {
          yield { type: 'text_delta', delta: 'Both results received.' }
          yield { type: 'done' }
        }
      },
    }
    return { model, requests }
  }

  function makeTool(
    name: string,
    execute: HarnessTool['execute'],
    concurrency: HarnessTool['concurrency'] = 'parallel_safe',
  ): HarnessTool {
    return { name, inputSchema: emptySchema, concurrency, execute }
  }

  const toolResults = (events: HarnessEvent[]) => events.filter(
    (event): event is Extract<HarnessEvent, { type: 'tool_result' }> => event.type === 'tool_result',
  )

  it.each(['success', 'failure', 'mixed', 'veto', 'steer'] as const)('gates deterministic receipts on durable settlement and stop hooks (%s)', async mode => {
    const fake = modelFor(mode === 'mixed' ? ['draw', 'other'] : ['draw'])
    const core = createHarnessCore({ model: fake.model, tools: [
      makeTool('draw', () => mode === 'failure' ? { status: 'failed', content: [text('not drawn')] } : completed('drawn')),
      makeTool('other', () => completed('other')),
    ] })
    const events: HarnessEvent[] = []
    const receipt = vi.fn(() => 'Executed')
    let steer = false
    await collectEvents(core.runTurn({ ...input,
      lifecycle: {
        toolReceipt: receipt,
        beforeStop: ({ lastAssistantText }) => {
          if (lastAssistantText === 'Executed' && mode === 'steer') steer = true
          return lastAssistantText === 'Executed' && mode === 'veto' ? [{ id: 'extra', role: 'user' as const, content: [text('check again')] }] : []
        },
      },
      receiveSteering: () => {
        if (!steer) return []
        steer = false
        return [{ id: 'new-request', message: [text('Continue.')] }]
      },
    }), events)
    expect(fake.requests).toHaveLength(mode === 'success' ? 1 : 2)
    expect(toolResults(events)).toHaveLength(mode === 'mixed' ? 2 : 1)
    expect(receipt).toHaveBeenCalledTimes(['failure','mixed'].includes(mode) ? 0 : 1)
    const session = await core.getSession(input.sessionId)
    expect(session?.messages.at(-1)?.content).toEqual([text(mode === 'success' ? 'Executed' : 'Both results received.')])
    expect(events.at(-1)?.type).toBe('turn_completed')
  })

  it.each(['serial', 'parallel_safe'] as const)(
    'publishes a completed result while another %s call remains pending and samples only after both settle',
    async (concurrency) => {
      const slow = deferred<HarnessToolResult>()
      const starts: string[] = []
      const names = concurrency === 'serial' ? ['fast', 'slow'] : ['slow', 'fast']
      const fake = modelFor(names)
      const core = createHarnessCore({
        model: fake.model,
        tools: [
          makeTool('fast', () => { starts.push('fast'); return completed('Page inspected') }, concurrency),
          makeTool('slow', () => { starts.push('slow'); return slow.promise }, concurrency),
        ],
      })
      const events: HarnessEvent[] = []
      const running = collectEvents(core.runTurn(input), events)
      try {
        await vi.waitFor(() => expect(toolResults(events)).toMatchObject([
          { call: { id: 'call-fast' }, result: { status: 'completed' } },
        ]))
        await vi.waitFor(() => expect(starts).toEqual(names))
        const pending = await core.getSession(input.sessionId)
        expect(pending?.turns[0]?.status).toBe('running')
        expect(pending?.messages.filter((message) => message.role === 'tool')).toMatchObject([
          { toolResult: { callId: 'call-fast', status: 'completed' }, metadata: { handlerStarted: true } },
        ])
        expect(pending?.messages.find((message) => message.role === 'tool')?.metadata?.executed).toBeUndefined()
        expect(fake.requests).toHaveLength(1)
        slow.resolve(completed('Review finished'))
        await running
        expect(toolResults(events).map((event) => event.call.id)).toEqual(['call-fast', 'call-slow'])
        expect(events.at(-1)?.type).toBe('turn_completed')
        expect(fake.requests).toHaveLength(2)
        expect(fake.requests[1]?.messages.filter((message) => message.role === 'tool').map((message) => message.toolResult?.callId))
          .toEqual(['call-fast', 'call-slow'])
      } finally {
        slow.resolve(completed('cleanup'))
        await running
      }
    },
  )

  it('retains the completed result and pairs an uncertain pending call exactly once on cancellation', async () => {
    const slow = deferred<HarnessToolResult>()
    const controller = new AbortController()
    const fake = modelFor(['slow', 'fast'])
    let slowSignal: AbortSignal | undefined
    const executeSlow = vi.fn((context: HarnessToolExecutionContext) => {
      slowSignal = context.signal
      return slow.promise
    })
    const core = createHarnessCore({
      model: fake.model,
      tools: [makeTool('slow', executeSlow), makeTool('fast', () => completed('Page inspected'))],
    })
    const events: HarnessEvent[] = []
    const running = collectEvents(core.runTurn({ ...input, signal: controller.signal }), events)
    try {
      await vi.waitFor(() => expect(toolResults(events)).toHaveLength(1))
      controller.abort()
      await running
      expect(slowSignal?.aborted).toBe(true)
      expect(toolResults(events)).toMatchObject([
        { call: { id: 'call-fast' }, result: { status: 'completed' } },
        { call: { id: 'call-slow' }, result: { status: 'indeterminate' } },
      ])
      expect(events.at(-1)?.type).toBe('turn_cancelled')
      expect(fake.requests).toHaveLength(1)
      const stored = await core.getSession(input.sessionId)
      expect(stored?.messages.filter((message) => message.role === 'tool')).toHaveLength(2)
      slow.resolve(completed('Late response is not another result'))
      await Promise.resolve()
      expect(await core.getSession(input.sessionId)).toEqual(stored)
      expect(executeSlow).toHaveBeenCalledOnce()
    } finally {
      controller.abort()
      slow.resolve(completed('cleanup'))
      await running
    }
  })

  it('settles the in-flight batch before releasing a consumer that returns after an early result', async () => {
    const slow = deferred<HarnessToolResult>()
    const fake = modelFor(['slow', 'fast'])
    let slowSignal: AbortSignal | undefined
    const core = createHarnessCore({
      model: fake.model,
      tools: [
        makeTool('slow', (context) => { slowSignal = context.signal; return slow.promise }),
        makeTool('fast', () => completed('Page inspected')),
      ],
    })
    const iterator = core.runTurn(input)[Symbol.asyncIterator]()
    try {
      while (true) {
        const next = await iterator.next()
        expect(next.done).toBe(false)
        if (next.value.type === 'tool_result') {
          expect(next.value.call.id).toBe('call-fast')
          break
        }
      }
      await iterator.return?.()
      expect(slowSignal?.aborted).toBe(true)
      const saved = await core.getSession(input.sessionId)
      expect(saved?.turns.at(-1)?.status).toBe('cancelled')
      expect(saved?.messages.filter((message) => message.role === 'tool').map((message) => message.toolResult)).toMatchObject([
        { callId: 'call-fast', status: 'completed' },
        { callId: 'call-slow', status: 'indeterminate' },
      ])
      expect(fake.requests).toHaveLength(1)
      expect(core.cancelTurn(input.sessionId)).toBe(false)
    } finally {
      slow.resolve(completed('cleanup'))
      await iterator.return?.()
    }
  })

  const failingSaveStorage = (shouldFail: (snapshot: Parameters<HarnessStorage['save']>[0]) => string | null): HarnessStorage => {
    const delegate = createInMemoryHarnessStorage()
    return {
      load: (id) => delegate.load(id),
      delete: (id, revision) => delegate.delete(id, revision),
      list: () => delegate.list(),
      save: async (snapshot, expectedRevision) => {
        const failure = shouldFail(snapshot)
        if (failure) throw new Error(failure)
        await delegate.save(snapshot, expectedRevision)
      },
    }
  }

  it('never publishes undurable results across parallel, serial, or cleanup-return storage failures', async () => {
    // 1) Parallel persistence failure preserves earlier saved result and recovers pending calls.
    let failedWrites = 0
    const storage = failingSaveStorage((snapshot) => {
      if (failedWrites === 0 && snapshot.messages.some((m) => m.toolResult?.callId === 'call-failing')) {
        failedWrites += 1
        return 'result persistence failed'
      }
      return null
    })
    const slow = deferred<HarnessToolResult>()
    const failing = deferred<HarnessToolResult>()
    const fake = modelFor(['slow', 'failing', 'fast'])
    let slowSignal: AbortSignal | undefined
    const core = createHarnessCore({
      model: fake.model, storage,
      tools: [
        makeTool('slow', (context) => { slowSignal = context.signal; return slow.promise }),
        makeTool('failing', () => failing.promise),
        makeTool('fast', () => completed('Page inspected')),
      ],
    })
    const events: HarnessEvent[] = []
    const running = collectEvents(core.runTurn(input), events)
    const rejected = expect(running).rejects.toMatchObject({ code: 'storage_write_failed' })
    try {
      await vi.waitFor(() => expect(toolResults(events)).toHaveLength(1))
      failing.resolve(completed('Target acted but durable result save fails'))
      await rejected
      expect(slowSignal?.aborted).toBe(true)
      expect(toolResults(events).map((event) => event.call.id)).toEqual(['call-fast'])
      expect(fake.requests).toHaveLength(1)
      const stored = await core.getSession(input.sessionId)
      expect(stored?.messages.filter((m) => m.role === 'tool').map((m) => m.toolResult?.callId)).toEqual(['call-fast'])
      expect(stored?.turns[0]?.status).toBe('running')
      const recovered = await core.recoverSession(input.sessionId)
      const byId = new Map(recovered?.messages.filter((m) => m.role === 'tool').map((m) => [m.toolResult!.callId, m.toolResult!.status]))
      expect(byId).toEqual(new Map([['call-fast', 'completed'], ['call-slow', 'indeterminate'], ['call-failing', 'indeterminate']]))
    } finally {
      slow.resolve(completed('cleanup'))
      failing.resolve(completed('cleanup'))
      await running.catch(() => {})
    }

    // 2) Serial persistence failure stops later serial calls from starting.
    const later = vi.fn(() => completed('Must not start'))
    const serialFake = modelFor(['first', 'later'])
    const serialCore = createHarnessCore({
      model: serialFake.model,
      storage: failingSaveStorage((snapshot) => (snapshot.messages.some((m) => m.role === 'tool') ? 'result persistence failed' : null)),
      tools: [makeTool('first', () => completed('First result'), 'serial'), makeTool('later', later, 'serial')],
    })
    const serialEvents: HarnessEvent[] = []
    await expect(collectEvents(serialCore.runTurn(input), serialEvents)).rejects.toMatchObject({ code: 'storage_write_failed' })
    expect(later).not.toHaveBeenCalled()
    expect(toolResults(serialEvents)).toEqual([])
    expect(serialFake.requests).toHaveLength(1)

    // 3) Consumer return cleanup persistence failure does not duplicate the already saved result.
    let failedCleanup = false
    const cleanupSlow = deferred<HarnessToolResult>()
    const cleanupFake = modelFor(['slow', 'fast'])
    const cleanupCore = createHarnessCore({
      model: cleanupFake.model,
      storage: failingSaveStorage((snapshot) => {
        if (!failedCleanup && snapshot.messages.some((m) => m.toolResult?.callId === 'call-slow')) {
          failedCleanup = true
          return 'cancelled result persistence failed'
        }
        return null
      }),
      tools: [makeTool('slow', () => cleanupSlow.promise), makeTool('fast', () => completed('Saved first'))],
    })
    const iterator = cleanupCore.runTurn(input)[Symbol.asyncIterator]()
    try {
      while (true) {
        const next = await iterator.next()
        if (!next.done && next.value.type === 'tool_result') break
        expect(next.done).toBe(false)
      }
      await expect(iterator.return?.()).rejects.toMatchObject({ code: 'storage_write_failed' })
      expect(cleanupCore.cancelTurn(input.sessionId)).toBe(false)
      expect((await cleanupCore.getSession(input.sessionId))?.messages.filter((m) => m.role === 'tool').map((m) => m.toolResult?.callId))
        .toEqual(['call-fast'])
      expect((await cleanupCore.recoverSession(input.sessionId))?.messages.filter((m) => m.role === 'tool').map((m) => m.toolResult))
        .toMatchObject([{ callId: 'call-fast', status: 'completed' }, { callId: 'call-slow', status: 'indeterminate' }])
      expect(cleanupFake.requests).toHaveLength(1)
    } finally {
      cleanupSlow.resolve(completed('cleanup'))
      await iterator.return?.()
    }
  })

  it('keeps handler admission separate from a Host-confirmed target that was not started', async () => {
    const core = createHarnessCore({
      model: modelFor(['reviewed']).model,
      tools: [makeTool('reviewed', () => ({
        status: 'failed', content: [text('Approval did not finish. Target not started.')], metadata: { executed: false, targetStarted: false },
      }))],
    })
    await collectEvents(core.runTurn(input))
    expect((await core.getSession(input.sessionId))?.messages.find((m) => m.role === 'tool')?.metadata)
      .toMatchObject({ handlerStarted: true, executed: false, targetStarted: false })
  })
})

describe('ephemeral tool progress and PendingTools queue', () => {
  const schema = { type: 'object' as const, properties: {} }

  it('coalesces same-call progress around durable events and resolves async handles cleanly', async () => {
    const pending = new PendingTools()
    const progress = (modelTurn: number, step: number) => ({ type: 'tool_progress' as const, modelTurn, callId: 'call', progress: { step } })
    pending.reportProgress(progress(1, 1))
    const message = { type: 'assistant_message' as const, text: 'visible' }
    const receipt = pending.push(message)
    pending.reportProgress(progress(2, 1))
    pending.reportProgress(progress(1, 2))
    expect(pending.shift()).toEqual(progress(1, 2))
    pending.reportProgress(progress(1, 3))
    expect(pending.shift()).toBe(message)
    pending.acknowledge(message)
    await receipt
    expect(pending.shift()).toEqual(progress(2, 1))
    expect(pending.shift()).toEqual(progress(1, 3))
    expect(pending.hasReady).toBe(false)

    pending.retainHistory([{
      id: 'message', role: 'assistant', content: [], createdAt: 1,
      toolCalls: ['a', 'duplicate', 'b', 'duplicate'].map((handle, i) => ({
        id: `c${i}`, name: 'run', async: true, arguments: { task_handle: handle }, argumentsJson: JSON.stringify({ task_handle: handle }),
      })),
    }])
    const signal = new AbortController().signal
    await expect(pending.waitForTools(['b', 'a'], signal)).resolves.toEqual({ status: 'completed', callIds: ['c2', 'c0'] })
    await expect(pending.waitForTools(['missing'], signal)).rejects.toThrow('unknown or ambiguous')
    await expect(pending.waitForTools(['duplicate'], signal)).rejects.toThrow('unknown or ambiguous')
    await expect(pending.waitForTools(['a', 'a'], signal)).rejects.toThrow('must be distinct')
  })

  it.each([false, true])('reports a pending execution without creating history or another call (nested: %s)', async (nested) => {
    const pending = deferred()
    let reporting: HarnessToolExecutionContext['reportProgress']
    let samples = 0
    let executions = 0
    const core = createHarnessCore({
      tools: [
        {
          name: 'search', inputSchema: schema,
          execute: async (context) => {
            executions += 1; reporting = context.reportProgress
            context.reportProgress?.({ phase: 'scan-progress-only', count: 1 })
            await pending.promise
            return completed('Actual search result')
          },
        },
        { name: 'container', inputSchema: schema, executionKind: 'orchestration', execute: (context) => context.invokeTool!(toolCall('child', 'search')) },
      ],
      model: {
        async *stream(request) {
          expect(JSON.stringify(request.messages)).not.toContain('scan-progress-only')
          if (++samples === 1) yield { type: 'tool_call', call: toolCall('call', nested ? 'container' : 'search') }
          else yield { type: 'text_delta', delta: 'Finished.' }
          yield { type: 'done' }
        },
      },
    })
    const events: HarnessEvent[] = []
    const running = collectEvents(core.runTurn({ sessionId: `progress-${nested}`, message: [text('Search')] }), events)
    try {
      await vi.waitFor(() => expect(events.some((event) => event.type === 'tool_progress')).toBe(true))
      expect(events.filter((event) => event.type === 'tool_result')).toHaveLength(0)
      expect(events.find((event) => event.type === 'tool_progress')).toMatchObject({
        callId: nested ? 'child' : 'call', modelTurn: 1, ...(nested ? { parentCallId: 'call' } : {}), progress: { count: 1 },
      })
      pending.resolve(); await running
      reporting?.({ phase: 'scan-progress-only', count: 999 })
      expect(events.filter((event) => event.type === 'tool_progress')).toHaveLength(1)
      expect(executions).toBe(1)
      expect(JSON.stringify((await core.getSession(`progress-${nested}`))?.messages)).not.toContain('scan-progress-only')
      expect(events.at(-1)?.type).toBe('turn_completed')
    } finally { pending.resolve(); await running }
  })

  it('stops progress after user cancellation without replaying the search', async () => {
    const controller = new AbortController()
    let reporting: HarnessToolExecutionContext['reportProgress']
    let executions = 0
    const core = createHarnessCore({
      tools: [{ name: 'search', inputSchema: schema, execute: (context) => {
        executions += 1; reporting = context.reportProgress; context.reportProgress?.({ phase: 'scanning' })
        return new Promise(() => {})
      } }],
      model: {
        async *stream() {
          yield { type: 'tool_call', call: toolCall('search', 'search') }
          yield { type: 'done' }
        },
      },
    })
    const events: HarnessEvent[] = []
    for await (const event of core.runTurn({
      sessionId: 'cancel-progress',
      signal: controller.signal,
      message: [text('Search')],
    })) {
      events.push(event)
      if (event.type === 'tool_progress') controller.abort()
    }
    reporting?.({ phase: 'late' })
    expect(executions).toBe(1)
    expect(events.filter((event) => event.type === 'tool_progress')).toHaveLength(1)
    expect(events.at(-1)?.type).toBe('turn_cancelled')
  })
})

describe('programmatic tool presentation and lifecycle availability', () => {
  it('mounts dynamic controls mid-turn and rejects a guessed hidden call', async () => {
    let exists = false
    let waited = 0
    let sampling = 0
    const surfaces: string[][] = []
    const tools: HarnessTool[] = [
      { name: 'create_task', inputSchema: emptySchema, execute: () => { exists = true; return completed('created') } },
      { name: 'wait_task', inputSchema: emptySchema, isAvailable: () => exists, execute: () => { waited += 1; exists = false; return completed('finished') } },
    ]
    const emitCall = (id: string, name: string): HarnessModelEvent => ({ type: 'tool_call', call: toolCall(id, name) })
    const core = createApproxHarnessCore({
      tools,
      model: {
        capabilities: { toolCalls: true, reasoning: false },
        async *stream(request) {
          surfaces.push(request.tools.map((tool) => tool.name))
          sampling += 1
          if (sampling === 1) {
            yield emitCall('hidden', 'wait_task')
            yield emitCall('create', 'create_task')
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          if (sampling === 2) {
            expect(waited).toBe(0)
            expect(JSON.stringify(request.messages)).toContain('was not available in this model request')
            yield emitCall('wait', 'wait_task')
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          yield { type: 'text_delta', delta: 'Complete' }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
    })
    const events = await collectEvents(core.runTurn({ sessionId: 's', message: [text('Create and wait.')] }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(surfaces).toEqual([['create_task'], ['create_task', 'wait_task'], ['create_task']])
    expect(waited).toBe(1)
  })

  it('returns a correctable direct-call error, then uses the same leaf validator and owner through orchestration', async () => {
    const executeLeaf = vi.fn((context: HarnessToolExecutionContext) => {
      expect(context.parentCallId).toBe('program-call')
      return completed(`Host lookup ${context.arguments.value}`)
    })
    const validateLeaf = vi.fn(() => ({ valid: true, issues: [], truncated: false }))
    const tools: HarnessTool[] = [
      {
        name: 'program',
        executionKind: 'orchestration',
        inputSchema: { type: 'object', properties: {} },
        execute: async (context) => {
          expect(context.availableToolNames).toEqual(['program', 'lookup', 'basic_read'])
          const invalid = await context.invokeTool!(toolCall('invalid-child', 'lookup', { value: 'wrong' }))
          expect(invalid).toMatchObject({ status: 'failed', metadata: { code: 'invalid_tool_arguments' } })
          expect((await context.invokeTool!(toolCall('valid-child', 'lookup', { value: 7 }))).status).toBe('completed')
          return completed('The Host lookup returned 7.')
        },
      },
      {
        name: 'lookup',
        modelVisibility: 'programmatic',
        description: 'FULL_LOOKUP_SCHEMA',
        inputSchema: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'], additionalProperties: false },
        validate: validateLeaf,
        execute: executeLeaf,
      },
      { name: 'basic_read', inputSchema: { type: 'object', properties: {} }, execute: () => completed('basic') },
    ]
    const requests: HarnessModelRequest[] = []
    const core = createHarnessCore({
      resolveTools: () => tools,
      compactor: null,
      model: {
        async *stream(request): AsyncGenerator<HarnessModelEvent> {
          requests.push(request)
          expect(request.tools.map((tool) => tool.name)).toEqual(['program', 'basic_read'])
          expect(JSON.stringify(request.tools)).not.toContain('FULL_LOOKUP_SCHEMA')
          if (requests.length === 1) yield { type: 'tool_call', call: toolCall('direct-guess', 'lookup', { value: 7 }) }
          else if (requests.length === 2) {
            const rejected = request.messages.find((message) => message.toolResult?.callId === 'direct-guess')
            expect(rejected).toMatchObject({ toolResult: { status: 'failed', isError: true } })
            expect(JSON.stringify(rejected?.content)).toContain('orchestration')
            expect(executeLeaf).not.toHaveBeenCalled()
            expect(validateLeaf).not.toHaveBeenCalled()
            yield { type: 'tool_call', call: toolCall('program-call', 'program') }
          } else yield { type: 'text_delta', delta: 'Finished with the returned evidence.' }
          yield { type: 'done' }
        },
      },
    })
    const events = await collectEvents(core.runTurn({ sessionId: 'presentation', message: [text('Look up 7.')] }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(requests).toHaveLength(3)
    expect(validateLeaf).toHaveBeenCalledExactlyOnceWith({ value: 7 })
    expect(executeLeaf).toHaveBeenCalledTimes(1)
    expect(events.find((event) => event.type === 'tool_result' && event.call.id === 'direct-guess')).toMatchObject({
      result: { status: 'failed', metadata: { code: 'tool_requires_orchestration' } },
    })

    const original = (await core.getSession('presentation'))!
    expect(original.messages.find((message) => message.toolResult?.callId === 'valid-child')).toMatchObject({
      modelVisibility: 'history_only',
      content: [text('Host lookup 7')],
      toolResult: { status: 'completed' },
    })
    const restoredStorage = createInMemoryHarnessStorage()
    await restoredStorage.save(decodeHarnessSessionSnapshot(JSON.parse(JSON.stringify(original))), null)
    const restored = createHarnessCore({
      storage: restoredStorage,
      resolveTools: () => tools,
      compactor: null,
      model: {
        async *stream(request) {
          expect(request.tools.map((tool) => tool.name)).toEqual(['program', 'basic_read'])
          expect(request.messages.find((message) => message.toolResult?.callId === 'program-call')?.content)
            .toEqual([text('The Host lookup returned 7.')])
          yield { type: 'text_delta', delta: 'Retained the earlier result without replay.' }
          yield { type: 'done' }
        },
      },
    })
    expect((await collectEvents(restored.runTurn({
      sessionId: 'presentation',
      message: [text('Continue from the saved result.')],
    }))).at(-1)?.type).toBe('turn_completed')
    expect((await restored.getSession('presentation'))!.messages.slice(0, original.messages.length)).toEqual(original.messages)
    expect(executeLeaf).toHaveBeenCalledTimes(1)
  })

  it('restores earlier direct calls unchanged when the Host now presents the same tool programmatically', async () => {
    const executeLeaf = vi.fn(() => completed('Previously observed result'))
    const lookup: HarnessTool = { name: 'lookup', inputSchema: { type: 'object', properties: {} }, execute: executeLeaf }
    const earlierCall = toolCall('earlier-direct-call', 'lookup')
    let step = 0
    const earlier = createHarnessCore({
      compactor: null,
      tools: [lookup],
      model: {
        async *stream() {
          if (++step === 1) yield { type: 'tool_call', call: earlierCall }
          else yield { type: 'text_delta', delta: 'Observed the original result.' }
          yield { type: 'done' }
        },
      },
    })
    expect((await collectEvents(earlier.runTurn({
      sessionId: 'changed-presentation',
      message: [text('Make the original lookup.')],
    }))).at(-1)?.type).toBe('turn_completed')
    const before = (await earlier.getSession('changed-presentation'))!
    const storage = createInMemoryHarnessStorage()
    await storage.save(decodeHarnessSessionSnapshot(JSON.parse(JSON.stringify(before))), null)
    const restored = createHarnessCore({
      storage,
      compactor: null,
      tools: [
        { ...lookup, modelVisibility: 'programmatic' },
        { name: 'program', executionKind: 'orchestration', inputSchema: { type: 'object', properties: {} }, execute: () => completed('unused') },
      ],
      model: {
        async *stream(request) {
          expect(request.tools.map((tool) => tool.name)).toEqual(['program'])
          expect(request.messages.flatMap((message) => message.toolCalls ?? [])).toEqual([earlierCall])
          expect(request.messages.find((message) => message.toolResult?.callId === earlierCall.id)).toMatchObject({
            content: [text('Previously observed result')],
            toolResult: { toolName: 'lookup', status: 'completed' },
          })
          yield { type: 'text_delta', delta: 'Continue from the retained evidence.' }
          yield { type: 'done' }
        },
      },
    })
    expect((await collectEvents(restored.runTurn({
      sessionId: 'changed-presentation',
      message: [text('Use the saved result without repeating the operation.')],
    }))).at(-1)?.type).toBe('turn_completed')
    expect((await restored.getSession('changed-presentation'))!.messages.slice(0, before.messages.length)).toEqual(before.messages)
    expect(executeLeaf).toHaveBeenCalledTimes(1)
  })

  it('keeps inactive programmatic tools out of execution inventory and rejects nested calls after removal', async () => {
    let active = true
    let step = 0
    const executeLeaf = vi.fn(() => completed('Observed'))
    const inventories: string[][] = []
    const core = createHarnessCore({
      compactor: null,
      tools: [
        {
          name: 'program',
          executionKind: 'orchestration',
          inputSchema: { type: 'object', properties: {} },
          execute: async (context) => {
            inventories.push([...(context.availableToolNames ?? [])])
            const result = await context.invokeTool!(toolCall(`child-${step}`, 'lookup'))
            if (step === 1) {
              expect(result.status).toBe('completed')
              active = false
            } else {
              expect(result).toMatchObject({ status: 'failed', metadata: { code: 'tool_not_available' } })
            }
            return completed('Observed current availability.')
          },
        },
        {
          name: 'lookup',
          modelVisibility: 'programmatic',
          isAvailable: () => active,
          inputSchema: { type: 'object', properties: {} },
          execute: executeLeaf,
        },
      ],
      model: {
        async *stream(request) {
          expect(request.tools.map((tool) => tool.name)).toEqual(['program'])
          step += 1
          if (step <= 2) yield { type: 'tool_call', call: toolCall(`program-${step}`, 'program') }
          else yield { type: 'text_delta', delta: 'The later call was unavailable.' }
          yield { type: 'done' }
        },
      },
    })
    expect((await collectEvents(core.runTurn({
      sessionId: 'availability',
      message: [text('Observe the lifecycle.')],
    }))).at(-1)?.type).toBe('turn_completed')
    expect(inventories).toEqual([['program', 'lookup'], ['program']])
    expect(executeLeaf).toHaveBeenCalledTimes(1)
  })

  it('uses only direct definitions for retries, input estimates, manual summaries, and Host estimate validation', async () => {
    const requests: HarnessModelRequest[] = []
    const estimatedDefinitions: string[][] = []
    let failedOnce = false
    const core = createHarnessCore({
      config: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } },
      inputTokenEstimator: {
        estimateInputTokens: (input) => {
          estimatedDefinitions.push(input.tools.map((tool) => tool.name))
          return APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR.estimateInputTokens(input)
        },
        estimateTextTokens: APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR.estimateTextTokens,
      },
      tools: [
        { name: 'program', executionKind: 'orchestration', inputSchema: { type: 'object', properties: {} }, execute: () => completed('unused') },
        { name: 'lookup', modelVisibility: 'programmatic', description: 'Large optional schema. '.repeat(3_000), inputSchema: { type: 'object', properties: {} }, execute: () => completed('unused') },
      ],
      model: {
        async *stream(request) {
          requests.push(request)
          expect(request.tools.map((tool) => tool.name)).toEqual(['program'])
          if (!failedOnce) {
            failedOnce = true
            yield { type: 'error', code: 'temporary_failure', message: 'Retry this sampling.', retryable: true }
            return
          }
          yield {
            type: 'text_delta',
            delta: request.turnId.startsWith('compaction:')
              ? 'Retain the task and completed response.'
              : 'A completed response. '.repeat(30),
          }
          yield { type: 'done' }
        },
      },
    })
    expect((await collectEvents(core.runTurn({
      sessionId: 'estimates',
      message: [text('Long task context. '.repeat(200))],
      automaticTokenCompaction: false,
    }))).at(-1)?.type).toBe('turn_completed')
    expect(requests).toHaveLength(2)
    expect((await collectEvents(core.runTurn({
      sessionId: 'estimates',
      message: [text('Continue.')],
      autoCompactTriggerTokens: 10_000,
    }))).at(-1)?.type).toBe('turn_completed')
    expect(requests.some((request) => request.turnId.startsWith('compaction:'))).toBe(false)
    const before = (await core.getSession('estimates'))!
    const compacted = await core.compactSession({ sessionId: 'estimates' })
    expect(compacted.status).toBe('compacted')
    expect(compacted.session.messages).toEqual(before.messages)
    expect(requests.some((request) => request.turnId.startsWith('compaction:'))).toBe(true)
    expect(estimatedDefinitions.length).toBeGreaterThan(0)
    expect(estimatedDefinitions.every((names) => JSON.stringify(names) === '["program"]')).toBe(true)
  })

  it.each([
    { visibility: 'programmatic', active: true },
    { visibility: 'programmatic', active: false },
    { visibility: 'direct', active: false },
  ] as const)('uses the Host initial estimate when its direct surface is unchanged ($visibility, active=$active)', async ({ visibility, active }) => {
    const compact = vi.fn(async (request: HarnessCompactionRequest) => {
      expect(request.tools.map((tool) => tool.name)).toEqual(['program'])
      return { summary: [text('summary')] }
    })
    const core = createHarnessCore({
      inputTokenEstimator: {
        estimateInputTokens: (input) => input.messages.length * 10 + input.tools.length,
        estimateTextTokens: (value) => Math.max(1, value.length),
      },
      compactor: { compact },
      tools: [
        { name: 'program', executionKind: 'orchestration', inputSchema: { type: 'object', properties: {} }, execute: () => completed('unused') },
        { name: 'lookup', modelVisibility: visibility, isAvailable: () => active, inputSchema: { type: 'object', properties: {} }, execute: () => completed('unused') },
      ],
      model: {
        async *stream(request) {
          expect(request.tools.map((tool) => tool.name)).toEqual(['program'])
          yield { type: 'text_delta', delta: 'Answer' }
          yield { type: 'done' }
        },
      },
    })
    await collectEvents(core.runTurn({ sessionId: 'initial-estimate', message: [text('Earlier context')], automaticTokenCompaction: false }))
    const events = await collectEvents(core.runTurn({
      sessionId: 'initial-estimate',
      message: [text('Continue')],
      inputCapacityTokens: 95,
      autoCompactTriggerTokens: 90,
      initialInputTokenEstimate: 120,
    }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.some((event) => event.type === 'context_compacted')).toBe(true)
    expect(compact).toHaveBeenCalledTimes(1)
  })

  it.each(['removed', 'replaced'] as const)('invalidates the Host estimate when a direct tool is %s before sampling', async (change) => {
    let active: 'first' | 'second' | undefined = 'first'
    const execute = vi.fn(() => completed('unused'))
    const compact = vi.fn(async () => ({ summary: [text('summary')] }))
    const requests: HarnessModelRequest[] = []
    const core = createHarnessCore({
      inputTokenEstimator: {
        estimateInputTokens: (input) => input.messages.length * 10 + input.tools.length,
        estimateTextTokens: (value) => Math.max(1, value.length),
      },
      compactor: { compact },
      tools: [
        { name: 'program', executionKind: 'orchestration', inputSchema: { type: 'object', properties: {} }, execute },
        { name: 'first', isAvailable: () => active === 'first', inputSchema: { type: 'object', properties: { value: { type: 'string' } } }, execute },
        { name: 'second', isAvailable: () => active === 'second', inputSchema: { type: 'object', properties: { value: { type: 'integer' } } }, execute },
      ],
      model: {
        async *stream(request) {
          requests.push(request)
          yield { type: 'text_delta', delta: 'Answer' }
          yield { type: 'done' }
        },
      },
    })
    await collectEvents(core.runTurn({ sessionId: 'changed-estimate', message: [text('Earlier context')], automaticTokenCompaction: false }))
    const events = await collectEvents(core.runTurn({
      sessionId: 'changed-estimate',
      message: [text('Continue')],
      inputCapacityTokens: 95,
      autoCompactTriggerTokens: 90,
      initialInputTokenEstimate: 120,
      receiveSteering: () => {
        active = change === 'replaced' ? 'second' : undefined
        return []
      },
    }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.some((event) => event.type === 'context_compacted')).toBe(false)
    expect(compact).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(requests.map((request) => request.tools.map((tool) => tool.name)))
      .toEqual([['program', 'first'], change === 'replaced' ? ['program', 'second'] : ['program']])
    if (change === 'replaced') expect(requests[1]!.tools[1]!.inputSchema.properties).toEqual({ value: { type: 'integer' } })
  })
})

describe('nested Host tool execution', () => {
  const leafCall = (id: string, value = 1): HarnessToolCall => toolCall(id, 'leaf', { value })

  function nestedFixture(
    program: HarnessTool['execute'],
    config = {},
    storage = createInMemoryHarnessStorage(),
    leafExecute?: HarnessTool['execute'],
  ) {
    const requests: HarnessModelRequest[] = []
    const writes: string[] = []
    const core = createHarnessCore({
      model: {
        async *stream(request) {
          requests.push(request)
          if (requests.length === 1) {
            yield { type: 'tool_call', call: toolCall('program', 'run_code') }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'Finished.' }
            yield { type: 'done' }
          }
        },
      },
      config,
      storage,
      tools: [
        { name: 'run_code', executionKind: 'orchestration', inputSchema: { type: 'object', properties: {} }, execute: program },
        {
          name: 'leaf',
          modelVisibility: 'programmatic',
          concurrency: 'parallel_safe',
          inputSchema: { type: 'object', properties: { value: { type: 'integer' } }, required: ['value'], additionalProperties: false },
          execute: (context) => {
            writes.push(context.callId)
            return leafExecute ? leafExecute(context) : completed(`secret-${context.arguments.value}`)
          },
        },
      ],
    })
    return { core, requests, writes }
  }

  it.each(['signal', 'cancelTurn'] as const)('settles cancellation cleanup that needs the event loop after %s', async (mode) => {
    const controller = new AbortController()
    let cleanupFinished = false
    const { core, requests, writes } = nestedFixture(async (context) => {
      await context.invokeTool!(leafCall('completed-child'))
      const pending = await context.invokeTool!(leafCall('pending-child', 2))
      expect(pending.status).toBe('indeterminate')
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      cleanupFinished = true
      return { status: 'cancelled', content: [] }
    }, {}, createInMemoryHarnessStorage(), (context) => {
      if (context.arguments.value === 1) return completed('Saved observation')
      context.reportTargetState?.('started')
      return new Promise(() => {})
    })
    const events: HarnessEvent[] = []
    const running = collectEvents(core.runTurn({ sessionId: 's', signal: controller.signal, message: [text('Go.')] }), events)
    await vi.waitFor(() => expect(writes).toEqual(['completed-child', 'pending-child']))
    if (mode === 'signal') controller.abort('user stop')
    else expect(core.cancelTurn('s')).toBe(true)
    await running
    expect(cleanupFinished).toBe(true)
    expect(events.at(-1)?.type).toBe('turn_cancelled')
    expect(requests).toHaveLength(1)
    const saved = await core.getSession('s')
    expect(decodeHarnessSessionSnapshot(saved)).toEqual(saved)
    expect(saved!.messages.filter((message) => message.toolResult).map((message) => [message.toolResult!.callId, message.toolResult!.status]))
      .toEqual([['completed-child', 'completed'], ['pending-child', 'indeterminate'], ['program', 'cancelled']])
    const continued = await collectEvents(core.runTurn({ sessionId: 's', message: [text('Continue independently.')] }))
    expect(continued.at(-1)?.type).toBe('turn_completed')
    expect(writes).toEqual(['completed-child', 'pending-child'])
  })

  it('keeps leaf timeouts from becoming a hidden deadline on the whole program', async () => {
    vi.useFakeTimers()
    const gate = deferred()
    let entered = false
    const { core } = nestedFixture(async (context) => {
      await context.invokeTool!(leafCall('fast-child'))
      entered = true
      await gate.promise
      return completed('Program finished')
    }, { timeout: { toolMs: 10 } })
    const events: HarnessEvent[] = []
    const running = collectEvents(core.runTurn({ sessionId: 's', message: [text('Go.')] }), events)
    try {
      await vi.waitFor(() => expect(entered).toBe(true))
      await vi.advanceTimersByTimeAsync(100)
      gate.resolve()
      await running
      expect(events.filter((event) => event.type === 'tool_result' && event.call.id === 'program'))
        .toMatchObject([{ result: { status: 'completed' } }])
      expect(events.at(-1)?.type).toBe('turn_completed')
    } finally {
      gate.resolve()
      await running
      vi.useRealTimers()
    }
  })

  it('recovers pending siblings before their parent without replaying their operations', async () => {
    const controller = new AbortController()
    const original = nestedFixture(async (context) => {
      await Promise.all([context.invokeTool!(leafCall('pending-a')), context.invokeTool!(leafCall('pending-b', 2))])
      return completed('Ended')
    }, {}, createInMemoryHarnessStorage(), () => new Promise(() => {}))
    const running = collectEvents(original.core.runTurn({ sessionId: 's', signal: controller.signal, message: [text('Go.')] }))
    try {
      await vi.waitFor(() => expect(original.writes).toEqual(['pending-a', 'pending-b']))
      const pending = await original.core.getSession('s')
      const storage = createInMemoryHarnessStorage()
      await storage.save(pending!, null)
      const restarted = nestedFixture(async () => { throw new Error('Must not replay') }, {}, storage)
      const recovered = await restarted.core.recoverSession('s')
      expect(decodeHarnessSessionSnapshot(recovered)).toEqual(recovered)
      expect(recovered!.messages.filter((message) => message.role === 'tool').map((message) => message.toolResult?.status))
        .toEqual(['indeterminate', 'indeterminate', 'indeterminate'])
      const parent = projectModelMessages(recovered!, DEFAULT_HARNESS_CONFIG)
        .find((message) => message.toolResult?.callId === 'program')!
      expect(JSON.parse((parent.content.at(-1) as { text: string }).text).childToolResults).toMatchObject([
        { callId: 'pending-a', status: 'indeterminate' },
        { callId: 'pending-b', status: 'indeterminate' },
      ])
      expect(restarted.writes).toEqual([])
    } finally {
      controller.abort()
      await running
    }
  })

  it('shares validation and budgets while retaining intermediate results outside model messages', async () => {
    const { core, requests, writes } = nestedFixture(async (context) => {
      const results = await Promise.all([context.invokeTool!(leafCall('child-a')), context.invokeTool!(leafCall('child-b', 2))])
      expect(results.map((result) => result.status)).toEqual(['completed', 'completed'])
      expect(context.readToolResult?.('child-a')?.content).toEqual([text('secret-1')])
      return completed('2 records aggregated')
    }, { toolLoop: { maxToolExecutions: 2 } })
    const events = await collectEvents(core.runTurn({ sessionId: 's', message: [text('Aggregate.')] }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(writes).toEqual(['child-a', 'child-b'])
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1]!.messages)).not.toContain('secret-')
    expect(requests[1]!.messages.filter((message) => message.role === 'tool')).toHaveLength(1)
    expect(events.filter((event) => event.type === 'tool_call' && event.parentCallId === 'program')).toHaveLength(2)
    const stored = await core.getSession('s')
    expect(decodeHarnessSessionSnapshot(stored)).toEqual(stored)
    expect(stored!.messages.filter((message) => message.modelVisibility === 'history_only')).toHaveLength(4)

    // Parameter and budget errors return to the program without entering leaf owners.
    const statuses: string[] = []
    const budget = nestedFixture(async (context) => {
      for (const child of [leafCall('invalid', 1.5), leafCall('first'), leafCall('over-budget')]) {
        statuses.push((await context.invokeTool!(child)).status)
      }
      return completed('Handled failures')
    }, { toolLoop: { maxToolExecutions: 1 } })
    await collectEvents(budget.core.runTurn({ sessionId: 's', message: [text('Go.')] }))
    expect(statuses).toEqual(['failed', 'completed', 'failed'])
    expect(budget.writes).toEqual(['first'])
    expect(budget.requests).toHaveLength(2)
  })

  it('publishes and saves a completed child while its program remains pending, then preserves it on stop', async () => {
    const controller = new AbortController()
    const { core, requests } = nestedFixture(async (context) => {
      await context.invokeTool!(leafCall('child'))
      await new Promise<void>((resolve) => {
        context.signal.addEventListener('abort', () => resolve(), { once: true })
      })
      return { status: 'cancelled', content: [] }
    })
    const events: HarnessEvent[] = []
    const running = collectEvents(core.runTurn({ sessionId: 's', signal: controller.signal, message: [text('Go.')] }), events)
    await vi.waitFor(() => expect(events.some((event) => event.type === 'tool_result' && event.parentCallId === 'program')).toBe(true))
    const pending = await core.getSession('s')
    expect(decodeHarnessSessionSnapshot(pending)).toEqual(pending)
    const recoveredStorage = createInMemoryHarnessStorage()
    await recoveredStorage.save(pending!, null)
    const recoveredFixture = nestedFixture(async () => { throw new Error('Recovery must not run programs') }, {}, recoveredStorage)
    const recovered = await recoveredFixture.core.recoverSession('s')
    expect(recovered!.messages.filter((message) => message.toolResult?.callId === 'child')).toHaveLength(1)
    expect(recovered!.messages.find((message) => message.toolResult?.callId === 'child')?.toolResult?.status).toBe('completed')
    expect(recoveredFixture.writes).toEqual([])
    expect(decodeHarnessSessionSnapshot(recovered)).toEqual(recovered)
    const projected = projectModelMessages(recovered!, DEFAULT_HARNESS_CONFIG)
    const parent = projected.find((message) => message.toolResult?.callId === 'program')!
    expect(JSON.parse((parent.content.at(-1) as { text: string }).text).childToolResults)
      .toMatchObject([{ callId: 'child', toolName: 'leaf', status: 'completed' }])
    expect(JSON.stringify(projected)).not.toContain('secret-1')
    controller.abort()
    await running
    expect(events.at(-1)?.type).toBe('turn_cancelled')
    expect(requests).toHaveLength(1)
    const stored = await core.getSession('s')
    expect(stored!.messages.find((message) => message.toolResult?.callId === 'child')?.toolResult?.status).toBe('completed')
    expect(decodeHarnessSessionSnapshot(stored)).toEqual(stored)
  })
})
