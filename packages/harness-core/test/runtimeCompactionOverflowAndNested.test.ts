// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'
import {
  createHarnessCore,
  createInMemoryHarnessStorage,
  createModelHarnessCompactor,
  decodeHarnessSessionSnapshot,
  InMemoryHarnessStorage,
  projectModelMessages,
  resolveHarnessConfig,
  type HarnessCompactionRequest,
  type HarnessCompactor,
  type HarnessCore,
  type HarnessEvent,
  type HarnessMessage,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessSessionSnapshot,
  type HarnessTool,
  type HarnessToolResult,
} from '../src/index.js'
import { projectCheckpointSummary } from '../src/context.js'
import { APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR } from './support/inputTokenEstimatorFixture.js'
import {
  collectEvents,
  contentText,
  createApproxHarnessCore,
  eventTypes,
  persistedMessage,
  persistedSession,
  requireSession,
  scriptedModel,
  text,
} from './support/harnessTestHelpers.js'

const completedStep = (value: string): readonly HarnessModelEvent[] => Object.freeze([
  Object.freeze({ type: 'text_delta' as const, delta: value }),
  Object.freeze({ type: 'done' as const, finishReason: 'stop' }),
])

const completedToolResult = (value: string): HarnessToolResult => ({
  status: 'completed',
  content: [text(value)],
})

const summaryText = (value: string) => contentText(projectCheckpointSummary([text(value)]))

function contextOverflow(code = 'provider_context_window_exceeded'): HarnessModelEvent {
  return Object.freeze({
    type: 'error' as const,
    code,
    message: 'The provider rejected the model input as too large.',
    retryable: false,
    failure: Object.freeze({ kind: 'context_window_exceeded' as const }),
  })
}

function summaryCompactor(requests: HarnessCompactionRequest[] = []): HarnessCompactor {
  return {
    async compact(request) {
      requests.push(request)
      return Object.freeze({ summary: Object.freeze([text('short summary')]) })
    },
  }
}

class FailCheckpointStorage extends InMemoryHarnessStorage {
  failCheckpointSave = false

  override async save(
    snapshot: HarnessSessionSnapshot,
    expectedRevision: number | null,
  ): Promise<void> {
    if (this.failCheckpointSave && snapshot.contextCheckpoints.length > 0) {
      throw new Error('checkpoint save failed')
    }
    await super.save(snapshot, expectedRevision)
  }
}

async function establishHistory(core: HarnessCore, sessionId: string): Promise<void> {
  const events = await collectEvents(core.runTurn({
    sessionId,
    message: [text(`old question ${'Q'.repeat(500)}`)],
  }))
  expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'text_delta', 'turn_completed'])
}

async function completeTurn(stream: AsyncIterable<HarnessEvent>): Promise<void> {
  const events = await collectEvents(stream)
  expect(events.at(-1)?.type).toBe('turn_completed')
}

function sourceIds(request: HarnessModelRequest): string[] {
  const body = request.messages.flatMap((message) => message.content)
    .filter((part) => part.type === 'text')
    .map((part) => part.text).join('\n')
  return [...new Set(body.match(/SOURCE_\d+/gu) ?? [])]
}

describe('Harness Core provider context-overflow recovery', () => {
  it('resamples after covering raw history even when estimated tokens increase', async () => {
    const fake = scriptedModel([
      completedStep('hello'),
      Object.freeze([contextOverflow()]),
      completedStep('continued successfully'),
    ])
    const compactionRequests: HarnessCompactionRequest[] = []
    const core = createHarnessCore({
      model: fake.model,
      compactor: summaryCompactor(compactionRequests),
      config: resolveHarnessConfig({ retry: { maxAttempts: 1 } }),
    })
    await collectEvents(core.runTurn({ sessionId: 'overflow-estimate-growth', message: [text('hi')] }))

    const events = await collectEvents(core.runTurn({
      sessionId: 'overflow-estimate-growth',
      message: [text('continue')],
      automaticTokenCompaction: false,
    }))

    expect(eventTypes(events)).toEqual([
      'turn_started', 'model_started', 'context_compacted', 'model_started', 'text_delta', 'turn_completed',
    ])
    expect(compactionRequests).toHaveLength(1)
    expect(compactionRequests[0]?.sourceMessageCount).toBe(2)
    expect(fake.requests).toHaveLength(3)
    expect(fake.requests[2]?.messages.at(-1)?.content).toEqual([text('continue')])
    const session = await core.getSession('overflow-estimate-growth')
    const checkpoint = session?.contextCheckpoints[0]
    expect(checkpoint?.sourceMessageCount).toBe(2)
    expect(checkpoint!.estimatedTokensAfter).toBeGreaterThan(checkpoint!.estimatedTokensBefore)
    expect(session?.messages.map((message) => message.content)).toEqual([
      [text('hi')], [text('hello')], [text('continue')], [text('continued successfully')],
    ])
  })

  it('persists one forced checkpoint and resamples on the same model-turn lease', async () => {
    const fake = scriptedModel([
      completedStep(`old answer ${'A'.repeat(200)}`),
      Object.freeze([contextOverflow()]),
      completedStep('recovered answer'),
    ])
    const compactionRequests: HarnessCompactionRequest[] = []
    const core = createHarnessCore({
      model: fake.model,
      compactor: summaryCompactor(compactionRequests),
      config: resolveHarnessConfig({ retry: { maxAttempts: 1 }, toolLoop: { maxModelTurns: 1 } }),
    })
    await establishHistory(core, 'overflow-recovers')

    const events = await collectEvents(core.runTurn({
      sessionId: 'overflow-recovers',
      message: [text('new question')],
      automaticTokenCompaction: false,
    }))

    expect(eventTypes(events)).toEqual([
      'turn_started', 'model_started', 'context_compacted', 'model_started', 'text_delta', 'turn_completed',
    ])
    expect(events.filter((event) => event.type === 'model_started')).toMatchObject([
      { attempt: 1, modelTurn: 1 },
      { attempt: 2, modelTurn: 1 },
    ])
    expect(events.some((event) => event.type === 'retry_scheduled')).toBe(false)
    expect(compactionRequests).toHaveLength(1)
    expect(fake.requests).toHaveLength(3)
    expect(fake.requests[1]?.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(fake.requests[2]?.messages.map((message) => message.role)).toEqual(['user', 'user'])
    expect(fake.requests[2]?.messages[0]?.content.slice(1, -1)).toEqual([text('short summary')])
    expect(fake.requests[2]?.cacheHint.key).toBe(fake.requests[1]?.cacheHint.key)
    expect(fake.requests[2]?.messages).not.toEqual(fake.requests[1]?.messages)

    const session = await core.getSession('overflow-recovers')
    expect(session?.contextCheckpoints).toHaveLength(1)
    expect(session?.contextCheckpoints[0]?.metadata).toMatchObject({
      compactionBatchCount: 1,
      contextCompactionMode: 'provider_overflow',
      contextRecovery: { schemaVersion: 1, kind: 'model_context_overflow' },
    })
  })

  it('fails a second confirmed overflow without a third sampling request', async () => {
    const fake = scriptedModel([
      completedStep('old answer'),
      Object.freeze([contextOverflow('first_overflow')]),
      Object.freeze([contextOverflow('second_overflow')]),
    ])
    const core = createHarnessCore({
      model: fake.model,
      compactor: summaryCompactor(),
      config: resolveHarnessConfig({ retry: { maxAttempts: 3 } }),
    })
    await establishHistory(core, 'overflow-once-only')

    const events = await collectEvents(core.runTurn({
      sessionId: 'overflow-once-only',
      message: [text('new question')],
    }))

    expect(eventTypes(events)).toEqual([
      'turn_started', 'model_started', 'context_compacted', 'model_started', 'turn_failed',
    ])
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'second_overflow' })
    expect(fake.requests).toHaveLength(3)
    expect(events.some((event) => event.type === 'retry_scheduled')).toBe(false)
    expect((await core.getSession('overflow-once-only'))?.contextCheckpoints).toHaveLength(1)
  })

  it('resets projected prose before compacted retry and preserves visible prefix on context-window stop', async () => {
    const resetFake = scriptedModel([
      completedStep('old answer'),
      [{ type: 'text_delta', delta: 'discard' }, contextOverflow()],
      completedStep('clean'),
    ])
    const resetCore = createHarnessCore({ model: resetFake.model, compactor: summaryCompactor() })
    await establishHistory(resetCore, 'visible-overflow')
    const resetEvents = await collectEvents(resetCore.runTurn({
      sessionId: 'visible-overflow',
      message: [text('new question')],
    }))
    expect(eventTypes(resetEvents)).toEqual([
      'turn_started', 'model_started', 'text_delta', 'attempt_reset',
      'context_compacted', 'model_started', 'text_delta', 'turn_completed',
    ])
    expect(JSON.stringify(resetFake.requests.at(-1)?.messages)).not.toContain('discard')

    const partialFake = scriptedModel([
      completedStep('old answer'),
      [
        { type: 'text_delta', delta: 'first half' },
        {
          type: 'done',
          nextAction: 'incomplete',
          outcome: { status: 'incomplete', reason: 'model_context_window_exceeded', retryable: true },
        },
      ],
      completedStep(' second half'),
    ])
    const partialCore = createHarnessCore({ model: partialFake.model, compactor: summaryCompactor() })
    await establishHistory(partialCore, 'partial-overflow')
    const partialEvents = await collectEvents(partialCore.runTurn({
      sessionId: 'partial-overflow',
      message: [text('new question')],
    }))
    expect(eventTypes(partialEvents)).toContain('context_compacted')
    expect(partialFake.requests.at(-1)?.messages.at(-1)?.content).toEqual([text('first half')])
    expect(partialFake.requests.at(-1)?.trailingUserInstruction).toContain('cutoff point')
  })

  it('does not recover or execute a tool after its call was already projected', async () => {
    const fake = scriptedModel([[
      { type: 'tool_call', call: { id: 'call-visible-before-overflow', name: 'read', arguments: { path: 'map.txt' }, argumentsJson: '{"path":"map.txt"}' } },
      contextOverflow(),
    ]])
    let compactorCalls = 0
    let executions = 0
    const readTool: HarnessTool = {
      name: 'read',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
      async execute() { executions += 1; return { status: 'completed', content: [text('must not run')] } },
    }
    const core = createHarnessCore({
      model: fake.model, tools: [readTool],
      compactor: { async compact() { compactorCalls += 1; return { summary: [text('must not run')] } } },
    })
    const events = await collectEvents(core.runTurn({ sessionId: 'visible-tool-overflow', message: [text('read the map')] }))
    expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'tool_call', 'turn_failed'])
    expect(compactorCalls).toBe(0)
    expect(executions).toBe(0)
    const session = await core.getSession('visible-tool-overflow')
    expect(session?.messages.map((message) => message.role)).toEqual(['user', 'assistant', 'tool'])
    expect(session?.messages[2]?.toolResult).toMatchObject({
      callId: 'call-visible-before-overflow', toolName: 'read', status: 'cancelled', isError: true,
    })
  })

  it('preserves the Provider overflow without a compactor and rejects malformed failure discriminators', async () => {
    const fake = scriptedModel([completedStep('old answer'), [contextOverflow()]])
    const core = createHarnessCore({ model: fake.model, compactor: null })
    await establishHistory(core, 'overflow-no-compactor')
    const events = await collectEvents(core.runTurn({ sessionId: 'overflow-no-compactor', message: [text('new question')] }))
    expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'turn_failed'])
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'provider_context_window_exceeded' })
    expect(fake.requests).toHaveLength(2)

    const malformedFailure = {
      type: 'error', code: 'provider_error', message: 'bad failure discriminator', retryable: false, failure: { kind: 'unknown_failure' },
    } as unknown as HarnessModelEvent
    const malformedFake = scriptedModel([[malformedFailure]])
    const malformedEvents = await collectEvents(createHarnessCore({ model: malformedFake.model, compactor: null })
      .runTurn({ sessionId: 'invalid-failure-kind', message: [text('hello')] }))
    expect(malformedEvents.at(-1)).toMatchObject({ type: 'turn_failed', code: 'invalid_model_error' })
    expect(malformedFake.requests).toHaveLength(1)
  })

  it('executes a recovered tool call once and continues with the next logical model turn', async () => {
    const fake = scriptedModel([
      completedStep('old answer'),
      [contextOverflow()],
      [
        { type: 'tool_call', call: { id: 'call-read-once', name: 'read', arguments: { path: 'map.txt' }, argumentsJson: '{"path":"map.txt"}' } },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      completedStep('tool result received'),
    ])
    let executions = 0
    const core = createHarnessCore({
      model: fake.model, compactor: summaryCompactor(),
      tools: [{
        name: 'read',
        inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false },
        async execute() { executions += 1; return { status: 'completed', content: [text('map data')] } },
      }],
      config: resolveHarnessConfig({ retry: { maxAttempts: 1 }, toolLoop: { maxModelTurns: 2 } }),
    })
    await establishHistory(core, 'overflow-tool-once')
    const events = await collectEvents(core.runTurn({ sessionId: 'overflow-tool-once', message: [text('read the map')] }))
    expect(events.filter((event) => event.type === 'model_started')).toMatchObject([
      { attempt: 1, modelTurn: 1 }, { attempt: 2, modelTurn: 1 }, { attempt: 1, modelTurn: 2 },
    ])
    expect(eventTypes(events).at(-1)).toBe('turn_completed')
    expect(executions).toBe(1)
    expect(fake.requests).toHaveLength(4)
    expect(fake.requests[3]?.messages.map((message) => message.role)).toEqual(['user', 'user', 'assistant', 'tool'])
  })

  it('cancels during forced compaction and never resamples when the forced checkpoint cannot be persisted', async () => {
    const cancelFake = scriptedModel([completedStep('old answer'), [contextOverflow()]])
    let markCompactionStarted!: () => void
    const compactionStarted = new Promise<void>((resolve) => { markCompactionStarted = resolve })
    const cancelCore = createHarnessCore({
      model: cancelFake.model,
      compactor: {
        async compact(request) {
          markCompactionStarted()
          return await new Promise<never>((_resolve, reject) => {
            const rejectCancellation = () => reject(Object.assign(new Error('compaction cancelled'), { name: 'AbortError' }))
            if (request.signal.aborted) rejectCancellation()
            else request.signal.addEventListener('abort', rejectCancellation, { once: true })
          })
        },
      },
    })
    await establishHistory(cancelCore, 'overflow-compaction-cancel')
    const eventsPromise = collectEvents(cancelCore.runTurn({ sessionId: 'overflow-compaction-cancel', message: [text('new question')] }))
    await compactionStarted
    expect(cancelCore.cancelTurn('overflow-compaction-cancel')).toBe(true)
    expect(eventTypes(await eventsPromise)).toEqual(['turn_started', 'model_started', 'turn_cancelled'])
    expect(cancelFake.requests).toHaveLength(2)
    expect((await cancelCore.getSession('overflow-compaction-cancel'))?.contextCheckpoints).toEqual([])

    const writeFake = scriptedModel([completedStep('old answer'), [contextOverflow()]])
    const storage = new FailCheckpointStorage()
    const writeCore = createHarnessCore({ model: writeFake.model, compactor: summaryCompactor(), storage })
    await establishHistory(writeCore, 'overflow-checkpoint-write-fails')
    storage.failCheckpointSave = true
    const observed: HarnessEvent[] = []
    await expect(collectEvents(writeCore.runTurn({ sessionId: 'overflow-checkpoint-write-fails', message: [text('new question')] }), observed))
      .rejects.toMatchObject({ code: 'storage_write_failed' })
    expect(eventTypes(observed)).toEqual(['turn_started', 'model_started'])
    expect(writeFake.requests).toHaveLength(2)
    expect((await storage.load('overflow-checkpoint-write-fails'))?.contextCheckpoints).toEqual([])
  })
})

describe('compaction across grouped units, unknown windows, nested tools, and resets', () => {
  const paused = { schemaVersion: 1 as const, provider: 'anthropic', protocol: 'messages', data: { stopReason: 'pause_turn' } }
  const asyncCall = { id: 'pending', name: 'ask', arguments: {}, argumentsJson: '{}', async: true }
  const syncCall = { id: 'immediate', name: 'lookup', arguments: {}, argumentsJson: '{}' }
  const compactionGroups = [
    ['paused continuation', [
      persistedMessage('part-1', 'assistant', 'first part', { providerContinuation: paused }),
      persistedMessage('part-2', 'assistant', 'next part', { providerContinuation: paused }),
      persistedMessage('part-3', 'assistant', 'finished'),
    ], ['first part', 'next part', 'finished']],
    ['interleaved tools', [
      persistedMessage('ask', 'assistant', 'asking', { toolCalls: [asyncCall] }),
      persistedMessage('lookup', 'assistant', 'looking up', { toolCalls: [syncCall] }),
      persistedMessage('reply', 'tool', 'reply received', {
        toolResult: { callId: asyncCall.id, toolName: asyncCall.name, status: 'completed', isError: false },
      }),
      persistedMessage('found', 'tool', 'lookup completed', {
        toolResult: { callId: syncCall.id, toolName: syncCall.name, status: 'completed', isError: false },
      }),
    ], ['asking', 'reply received', 'looking up', 'lookup completed']],
  ] as const

  function groupHistory(
    sessionId: string,
    group: readonly HarnessMessage[],
    summary: string,
    tail: readonly HarnessMessage[] = [],
  ) {
    const checkpoint = {
      id: 'previous',
      createdAt: 1,
      sourceMessageIds: ['old'],
      sourceMessageCount: 1,
      summary: summary ? [text(summary)] : [],
      estimatedTokensBefore: 50,
      estimatedTokensAfter: 10,
    }
    return persistedSession(sessionId, [persistedMessage('old', 'user', 'already covered'), ...group, ...tail], [checkpoint], [{
      id: 'source-turn',
      inputMessageId: 'old',
      outputMessageIds: group.map((message) => message.id),
      startedAt: 1,
      completedAt: 2,
      status: 'completed',
    }])
  }

  it.each(compactionGroups)('retries whole %s groups and checkpoints the matching durable prefix', async (_label, group, synchronousText) => {
    const history = groupHistory('rolling', [
      group[0],
      persistedMessage('hidden', 'assistant', 'private record', { modelVisibility: 'history_only' }),
      ...group.slice(1),
    ], 'previous summary', [persistedMessage('latest', 'user', 'latest question')])
    const storage = createInMemoryHarnessStorage()
    await storage.save(history, null)
    const requests: string[][] = []
    const core = createApproxHarnessCore({
      storage,
      model: {
        async *stream(request) {
          requests.push(request.messages.map(contentText))
          if (requests.length === 1) {
            yield contextOverflow()
            return
          }
          yield { type: 'text_delta', delta: 'new summary' }
          yield { type: 'done' }
        },
      },
    })

    const result = await core.compactSession({ sessionId: 'rolling' })
    expect(requests).toEqual([
      [summaryText('previous summary'), ...synchronousText, 'latest question'],
      [summaryText('previous summary'), ...synchronousText],
      [summaryText('new summary'), 'latest question'],
    ])
    expect(result.status).toBe('compacted')
    const saved = requireSession(await core.getSession('rolling'))
    expect(saved.contextCheckpoints.at(-1)?.sourceMessageIds).toEqual(history.messages.map((message) => message.id))
    expect(saved.messages).toEqual(history.messages)
  })

  it.each(compactionGroups)('preserves the Provider overflow when a lone %s group cannot fit', async (_label, group) => {
    const storage = createInMemoryHarnessStorage()
    const history = groupHistory('indivisible', group, '')
    await storage.save(history, null)
    const requests: string[][] = []
    const core = createApproxHarnessCore({
      storage,
      model: {
        capabilities: { toolCalls: true, reasoning: false, asyncToolCalls: true },
        async *stream(request) {
          requests.push(request.messages.map(contentText))
          yield contextOverflow()
        },
      },
    })
    await expect(core.compactSession({ sessionId: 'indivisible' }))
      .rejects.toMatchObject({ code: 'provider_context_window_exceeded' })
    expect(requests).toEqual([group.map(contentText)])
    expect((await core.getSession('indivisible'))?.contextCheckpoints).toEqual(history.contextCheckpoints)
  })

  it('covers all original history with an unknown window and inflated estimates, then resumes and recompacts', async () => {
    const requests: HarnessModelRequest[] = []
    const acceptedSummarySources: string[][] = []
    let answerCount = 0
    let overflowCount = 0
    const model: HarnessModel = {
      async *stream(request) {
        requests.push(request)
        if (request.turnId.startsWith('compaction:')) {
          if (request.messages.length > 3) {
            overflowCount += 1
            yield contextOverflow('fixture_overflow')
            return
          }
          const ids = sourceIds(request)
          acceptedSummarySources.push(ids)
          yield { type: 'text_delta', delta: `Continue with these observed facts: ${ids.join(', ')}.` }
          yield { type: 'done', finishReason: 'stop' }
          return
        }
        answerCount += 1
        yield { type: 'text_delta', delta: `SOURCE_${answerCount * 2} completed step ${answerCount}` }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const core = createHarnessCore({
      model,
      compactor: createModelHarnessCompactor(model),
      inputTokenEstimator: {
        estimateInputTokens: () => 1_000_000_000,
        estimateTextTokens: (value) => value.length,
      },
    })
    for (let turn = 1; turn <= 3; turn += 1) {
      await completeTurn(core.runTurn({
        sessionId: 'unknown-capacity',
        ...(turn === 1 ? { systemPrompt: 'Follow the current user goal.' } : {}),
        automaticTokenCompaction: false,
        message: [text(`SOURCE_${turn * 2 - 1} task fact ${turn}`)],
      }))
    }
    const before = requireSession(await core.getSession('unknown-capacity'))

    const first = await core.compactSession({ sessionId: before.id })
    expect(first.status).toBe('compacted')
    expect(overflowCount).toBeGreaterThan(0)
    expect(first.session.messages).toEqual(before.messages)
    expect(first.checkpoint?.sourceMessageIds).toEqual(before.messages.map((message) => message.id))
    expect(acceptedSummarySources.at(-1)).toEqual([
      'SOURCE_1', 'SOURCE_2', 'SOURCE_3', 'SOURCE_4', 'SOURCE_5', 'SOURCE_6',
    ])
    expect(first.checkpoint?.estimatedTokensAfter).toBe(1_000_000_000)

    await completeTurn(core.runTurn({
      sessionId: before.id,
      automaticTokenCompaction: false,
      message: [text('SOURCE_7 latest correction: preserve the public API.')],
    }))
    const resumed = requests.at(-1)!
    expect(resumed.systemPrompt).toBe(before.systemPrompt)
    expect(resumed.messages.map((message) => message.role)).toEqual(['user', 'user'])
    expect(sourceIds(resumed)).toEqual([
      'SOURCE_1', 'SOURCE_2', 'SOURCE_3', 'SOURCE_4', 'SOURCE_5', 'SOURCE_6', 'SOURCE_7',
    ])

    const beforeSecond = requireSession(await core.getSession(before.id))
    const secondRequestIndex = requests.length
    const second = await core.compactSession({ sessionId: before.id })
    expect(second.status).toBe('compacted')
    expect(requests[secondRequestIndex]?.messages).toEqual(projectModelMessages(beforeSecond, core.config))
    expect(second.session.messages).toEqual(beforeSecond.messages)
    expect(second.checkpoint?.sourceMessageIds).toEqual(beforeSecond.messages.map((message) => message.id))
    expect(acceptedSummarySources.at(-1)).toEqual([
      'SOURCE_1', 'SOURCE_2', 'SOURCE_3', 'SOURCE_4', 'SOURCE_5', 'SOURCE_6', 'SOURCE_7', 'SOURCE_8',
    ])
  })

  it('starts fresh after an empty durable context replacement and keeps earlier history out of later compaction', async () => {
    const storage = createInMemoryHarnessStorage()
    const requests: HarnessModelRequest[] = []
    const compactions: HarnessCompactionRequest[] = []
    const options = {
      storage,
      model: {
        async *stream(request: HarnessModelRequest) {
          requests.push(request)
          yield { type: 'text_delta' as const, delta: 'latest answer' }
          yield { type: 'done' as const, finishReason: 'stop' }
        },
      },
      compactor: {
        async compact(request: HarnessCompactionRequest) {
          compactions.push(request)
          return { summary: [text('New work only.')] }
        },
      },
    }
    const first = createHarnessCore(options)
    await completeTurn(first.runTurn({
      sessionId: 'empty-replacement',
      message: [text('OLD_CONTEXT_SHOULD_STAY_IN_HISTORY')],
      automaticTokenCompaction: false,
    }))
    const before = requireSession(await storage.load('empty-replacement'))
    await storage.save({
      ...before,
      revision: before.revision + 1,
      contextCheckpoints: [...before.contextCheckpoints, {
        id: 'empty-replacement-checkpoint',
        createdAt: before.updatedAt,
        sourceMessageCount: before.messages.length,
        sourceMessageIds: before.messages.map((message) => message.id),
        summary: [],
        estimatedTokensBefore: 0,
        estimatedTokensAfter: 0,
      }],
    }, before.revision)
    const restarted = createHarnessCore(options)
    await restarted.recoverSession(before.id)
    expect((await restarted.compactSession({ sessionId: before.id })).status).toBe('unchanged')
    expect(compactions).toHaveLength(0)

    await completeTurn(restarted.runTurn({
      sessionId: before.id,
      message: [text('NEW_CONTEXT_AFTER_CLEAR')],
      automaticTokenCompaction: false,
    }))
    expect(requests.at(-1)?.messages).toEqual([{ role: 'user', content: [text('NEW_CONTEXT_AFTER_CLEAR')] }])
    expect((await storage.load(before.id))?.messages.slice(0, before.messages.length)).toEqual(before.messages)

    const compacted = await restarted.compactSession({ sessionId: before.id })
    expect(compacted.status).toBe('compacted')
    expect(compactions).toHaveLength(1)
    expect(compactions[0]!.previousSummaryMessageCount).toBe(0)
    expect(JSON.stringify(compactions[0]!.messages)).toContain('NEW_CONTEXT_AFTER_CLEAR')
    expect(JSON.stringify(compactions[0]!.messages)).not.toContain('OLD_CONTEXT_SHOULD_STAY_IN_HISTORY')

    await completeTurn(restarted.runTurn({
      sessionId: before.id,
      message: [text('continue')],
      automaticTokenCompaction: false,
    }))
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain('New work only.')
    expect(JSON.stringify(requests.at(-1)?.messages)).not.toContain('OLD_CONTEXT_SHOULD_STAY_IN_HISTORY')
  })

  describe('conversation and legacy tool-result checkpoint compaction', () => {
    function toolHistoryFixture() {
      const storage = createInMemoryHarnessStorage()
      const compactions: HarnessCompactionRequest[] = []
      const requests: HarnessModelRequest[] = []
      const originalToolResult = 'Original inspection result, including exact raw details. '.repeat(300)
      let first = true
      const options = {
        storage,
        model: {
          async *stream(request: HarnessModelRequest) {
            requests.push(request)
            if (first) {
              first = false
              yield { type: 'text_delta' as const, delta: 'I will inspect this exact file.' }
              yield {
                type: 'tool_call' as const,
                call: { id: 'inspection', name: 'inspect', arguments: {}, argumentsJson: '{}' },
              }
              yield { type: 'done' as const, finishReason: 'tool_calls' }
            } else {
              yield { type: 'text_delta' as const, delta: 'The observed result is ready.' }
              yield { type: 'done' as const, finishReason: 'stop' }
            }
          },
        },
        tools: [{
          name: 'inspect',
          inputSchema: { type: 'object' as const, properties: {} },
          execute: () => ({ status: 'completed' as const, content: [text(originalToolResult)] }),
        }],
        compactor: {
          async compact(request: HarnessCompactionRequest) {
            compactions.push(request)
            return { summary: [text('Inspection completed. Exact output remains in the inspection tool record.')] }
          },
        },
        inputTokenEstimator: APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR,
        config: { retry: { maxAttempts: 1 } },
      }
      return { storage, requests, compactions, originalToolResult, options, core: createHarnessCore(options) }
    }

    it('honors an explicit trigger above the planning capacity instead of clamping the user setting', async () => {
      const state = toolHistoryFixture()
      await completeTurn(state.core.runTurn({
        sessionId: 'explicit-trigger',
        message: [text('Inspect first.')],
        automaticTokenCompaction: false,
      }))
      await completeTurn(state.core.runTurn({
        sessionId: 'explicit-trigger',
        message: [text('Continue.')],
        inputCapacityTokens: 80,
        autoCompactTriggerTokens: 160,
        initialInputTokenEstimate: 100,
      }))
      expect(state.compactions).toHaveLength(0)
    })

    it('summarizes conversation and tool results while retaining every original message in storage', async () => {
      const state = toolHistoryFixture()
      await completeTurn(state.core.runTurn({
        sessionId: 'tool-history',
        message: [text('Inspect the file; preserve this user instruction exactly.')],
        automaticTokenCompaction: false,
      }))
      const before = requireSession(await state.storage.load('tool-history'))
      const result = await state.core.compactSession({ sessionId: before.id })
      expect(result.status).toBe('compacted')
      expect(result.checkpoint?.sourceProjection).toBeUndefined()
      expect(result.session.messages).toEqual(before.messages)
      const decoded = decodeHarnessSessionSnapshot(JSON.parse(JSON.stringify(result.session)))
      const projected = projectModelMessages(decoded, state.core.config)
      expect(projected).toHaveLength(1)
      expect(JSON.stringify(state.compactions[0]?.messages)).toContain('Inspect the file; preserve this user instruction exactly.')
      expect(JSON.stringify(state.compactions[0]?.messages)).toContain(state.originalToolResult)
      expect(JSON.stringify(projected)).not.toContain(state.originalToolResult)
      expect(JSON.stringify(decoded.messages)).toContain(state.originalToolResult)
      expect(result.checkpoint!.estimatedTokensAfter).toBeLessThan(result.checkpoint!.estimatedTokensBefore)

      await completeTurn(state.core.runTurn({
        sessionId: before.id,
        message: [text('Continue with this second exact user message.')],
        automaticTokenCompaction: false,
      }))
      const next = await state.core.compactSession({ sessionId: before.id })
      expect(next.status).toBe('compacted')
      expect(state.compactions[1]?.previousSummaryMessageCount).toBe(1)
      expect(projectModelMessages(next.session, state.core.config)).toHaveLength(1)
      expect(next.session.messages.slice(0, before.messages.length)).toEqual(before.messages)
    })

    it('reads a persisted tool-result checkpoint without discarding uncovered conversation, then summarizes original history', async () => {
      const state = toolHistoryFixture()
      await completeTurn(state.core.runTurn({
        sessionId: 'persisted-checkpoint',
        message: [text('ORIGINAL_USER_WORDING')],
        automaticTokenCompaction: false,
      }))
      const before = requireSession(await state.storage.load('persisted-checkpoint'))
      await state.storage.save({
        ...before,
        revision: before.revision + 1,
        contextCheckpoints: [{
          id: 'persisted-tool-summary',
          createdAt: before.updatedAt,
          sourceMessageCount: before.messages.length,
          sourceMessageIds: before.messages.map((message) => message.id),
          summary: [text('Earlier tool summary.')],
          sourceProjection: 'tool_results',
          estimatedTokensBefore: 1000,
          estimatedTokensAfter: 100,
        }],
      }, before.revision)
      const restarted = createHarnessCore(state.options)
      await restarted.recoverSession(before.id)
      await completeTurn(restarted.runTurn({
        sessionId: before.id,
        message: [text('Continue.')],
        automaticTokenCompaction: false,
      }))
      const projected = JSON.stringify(state.requests.at(-1)?.messages)
      expect(projected).toContain('ORIGINAL_USER_WORDING')
      expect(projected).toContain('I will inspect this exact file.')
      expect(projected).not.toContain(state.originalToolResult)

      const result = await restarted.compactSession({ sessionId: before.id })
      expect(result.status).toBe('compacted')
      expect(result.checkpoint?.sourceProjection).toBeUndefined()
      expect(JSON.stringify(state.compactions.at(-1)?.messages)).toContain('ORIGINAL_USER_WORDING')
      expect(JSON.stringify(state.compactions.at(-1)?.messages)).toContain(state.originalToolResult)
      expect(result.session.messages.slice(0, before.messages.length)).toEqual(before.messages)
    })
  })

  describe('compaction after nested tool execution', () => {
    const pngImage = (name: string) => ({
      type: 'image' as const,
      name,
      source: {
        type: 'base64' as const,
        mediaType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      },
    })

    function nestedFixture(partial = false, media = false) {
      const summaries: HarnessModelRequest[] = []
      let initial = true
      let overflowNext = false
      let executions = 0
      const model: HarnessModel = {
        async *stream(request) {
          expect(request.tools.map((tool) => tool.name)).toEqual(['run_code'])
          if (request.turnId.startsWith('compaction:')) {
            summaries.push(request)
            if (partial && request.messages.length > 3) {
              yield contextOverflow('fixture_overflow')
              return
            }
            yield { type: 'text_delta', delta: 'Continue the original user task using the aggregated result. Child records remain in history.' }
            yield { type: 'done' }
          } else if (overflowNext) {
            overflowNext = false
            yield contextOverflow('fixture_answer_overflow')
          } else if (initial) {
            initial = false
            yield { type: 'tool_call', call: { id: 'program', name: 'run_code', arguments: {}, argumentsJson: '{}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'The task can continue.' }
            yield { type: 'done' }
          }
        },
      }
      const core = createApproxHarnessCore({
        model,
        compactor: createModelHarnessCompactor(model),
        config: { context: { retainRecentTokens: 1, retainRecentMessages: 1 } },
        tools: [
          {
            name: 'run_code',
            executionKind: 'orchestration',
            inputSchema: { type: 'object', properties: {} },
            execute: async (context) => {
              await context.invokeTool!({ id: 'child', name: 'leaf', arguments: {}, argumentsJson: '{}' })
              return {
                ...completedToolResult('AGGREGATED_RESULT '.repeat(300)),
                content: [text('AGGREGATED_RESULT '.repeat(300)), ...(media ? [pngImage('visible-parent.png')] : [])],
              }
            },
          },
          {
            name: 'leaf',
            modelVisibility: 'programmatic',
            inputSchema: { type: 'object', properties: {} },
            execute: () => {
              executions += 1
              return {
                ...completedToolResult('PRIVATE_CHILD_BODY'),
                content: [text('PRIVATE_CHILD_BODY'), ...(media ? [pngImage('private-child.png')] : [])],
              }
            },
          },
        ],
      })
      return { core, summaries, executions: () => executions, overflow: () => { overflowNext = true } }
    }

    it.each(['manual', 'automatic', 'provider_overflow'] as const)(
      '%s compaction preserves physical history and hides nested results',
      async (mode) => {
        const fixture = nestedFixture()
        await completeTurn(fixture.core.runTurn({
          sessionId: 's',
          message: [text('Keep the user request. '.repeat(100))],
          automaticTokenCompaction: false,
        }))
        const before = requireSession(await fixture.core.getSession('s'))
        expect(before.messages.some((message) => message.modelVisibility === 'history_only')).toBe(true)

        if (mode === 'manual') {
          const compacted = await fixture.core.compactSession({ sessionId: 's' })
          expect(compacted.status).toBe('compacted')
          expect(compacted.session.messages).toEqual(before.messages)
          expect(compacted.checkpoint?.sourceMessageIds).toEqual(before.messages.map((message) => message.id))
        } else {
          if (mode === 'provider_overflow') fixture.overflow()
          const events = await collectEvents(fixture.core.runTurn({
            sessionId: 's',
            message: [text('Continue after stopping.')],
            ...(mode === 'automatic' ? { autoCompactTriggerTokens: 1 } : { automaticTokenCompaction: false }),
          }))
          expect(events.at(-1)?.type).toBe('turn_completed')
          expect(events.some((event) => event.type === 'context_compacted')).toBe(true)
        }

        expect(fixture.summaries.length).toBeGreaterThan(0)
        for (const request of fixture.summaries) {
          expect(JSON.stringify(request.messages)).not.toContain('PRIVATE_CHILD_BODY')
          const calls = request.messages.flatMap((message) => message.toolCalls ?? [])
          const results = request.messages.flatMap((message) => message.toolResult ? [message.toolResult] : [])
          expect(calls.map((call) => call.id)).toEqual(results.map((result) => result.callId))
        }
        const after = requireSession(await fixture.core.getSession('s'))
        expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages)
        expect(JSON.stringify(projectModelMessages(after, fixture.core.config))).not.toContain('PRIVATE_CHILD_BODY')
        expect(fixture.executions()).toBe(1)
        await completeTurn(fixture.core.runTurn({
          sessionId: 's',
          message: [text('A further independent turn.')],
          automaticTokenCompaction: false,
        }))
        expect(fixture.executions()).toBe(1)
      },
    )

    it('preserves original media and includes only disclosed parent images in compaction', async () => {
      const fixture = nestedFixture(false, true)
      await collectEvents(fixture.core.runTurn({
        sessionId: 's',
        message: [text('Inspect the disclosed image.')],
        automaticTokenCompaction: false,
      }))
      const before = requireSession(await fixture.core.getSession('s'))
      const compacted = await fixture.core.compactSession({ sessionId: 's' })
      expect(compacted.status).toBe('compacted')
      expect(compacted.session.messages).toEqual(before.messages)
      expect(compacted.checkpoint?.sourceMessageIds).toEqual(before.messages.map((message) => message.id))
      expect(fixture.summaries.flatMap((request) => request.messages.flatMap((message) => (
        message.content.flatMap((part) => part.type === 'image' ? [part.name] : [])
      )))).toEqual(['visible-parent.png'])
      expect(JSON.stringify(projectModelMessages(compacted.session, fixture.core.config))).not.toContain('private-child.png')
      expect(fixture.executions()).toBe(1)
    })

    it('maps rolling partial summaries back to the full durable prefix and recompacts an existing checkpoint', async () => {
      const fixture = nestedFixture(true)
      await collectEvents(fixture.core.runTurn({
        sessionId: 's',
        message: [text('Original user request')],
        automaticTokenCompaction: false,
      }))
      const before = requireSession(await fixture.core.getSession('s'))
      const first = await fixture.core.compactSession({ sessionId: 's' })
      expect(first.checkpoint?.sourceMessageIds).toEqual(before.messages.map((message) => message.id))
      expect(fixture.summaries.length).toBeGreaterThan(1)

      await collectEvents(fixture.core.runTurn({
        sessionId: 's',
        message: [text('Later correction')],
        automaticTokenCompaction: false,
      }))
      const later = requireSession(await fixture.core.getSession('s'))
      const second = await fixture.core.compactSession({ sessionId: 's' })
      expect(second.checkpoint?.sourceMessageIds).toEqual(later.messages.map((message) => message.id))
      expect(second.session.messages).toEqual(later.messages)
      expect(JSON.stringify(fixture.summaries)).not.toContain('PRIVATE_CHILD_BODY')
    })

    it('retains an empty cancelled assistant anchor without poisoning follow-up sampling or compaction', async () => {
      const requests: HarnessModelRequest[] = []
      let initial = true
      const controller = new AbortController()
      const core = createApproxHarnessCore({
        model: {
          async *stream(request) {
            requests.push(request)
            if (initial) {
              initial = false
              yield { type: 'tool_call', call: { id: 'pending-delete', name: 'delete', arguments: {}, argumentsJson: '{}' } }
              yield { type: 'done', finishReason: 'tool_calls' }
            } else {
              expect(request.messages.some((message) => (
                message.role === 'assistant'
                && !message.content.length
                && !message.toolCalls?.length
                && !message.providerContinuation
              ))).toBe(false)
              yield { type: 'text_delta', delta: 'The user stopped; the target did not start. Continue with a new request.' }
              yield { type: 'done' }
            }
          },
        },
        tools: [{
          name: 'delete',
          inputSchema: { type: 'object', properties: {} },
          execute: (context) => {
            context.reportTargetState?.('not_started')
            controller.abort()
            return { status: 'cancelled', content: [text('Cancelled before target start.')] }
          },
        }],
      })
      const events = await collectEvents(core.runTurn({
        sessionId: 'stopped',
        message: [text('Ask before deleting.')],
        assistantMessageId: 'cancelled-anchor',
        signal: controller.signal,
      }))
      expect(events.at(-1)?.type).toBe('turn_cancelled')
      const stopped = requireSession(await core.getSession('stopped'))
      expect(stopped.messages.find((message) => message.id === 'cancelled-anchor')?.content).toEqual([])
      await completeTurn(core.runTurn({
        sessionId: 'stopped',
        message: [text('Continue without replaying the delete.')],
        automaticTokenCompaction: false,
      }))
      expect(requests[1]?.messages.find((message) => message.toolResult?.callId === 'pending-delete')?.toolResult?.status)
        .toBe('cancelled')

      const beforeCompaction = requireSession(await core.getSession('stopped'))
      const compacted = await core.compactSession({ sessionId: 'stopped' })
      expect(compacted.status).toBe('compacted')
      expect(compacted.session.messages).toEqual(beforeCompaction.messages)
      expect(compacted.checkpoint?.sourceMessageIds).toEqual(beforeCompaction.messages.map((message) => message.id))
    })
  })
})
