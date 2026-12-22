// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'
import { projectCheckpointSummary } from '../src/context.js'
import {
  createInMemoryHarnessStorage,
  createModelHarnessCompactor,
  HarnessAbortError,
  HarnessSessionBusyError,
  HarnessSessionNotFoundError,
  HarnessStorageWriteError,
  projectModelMessages,
  type HarnessCompactionRequest,
  type HarnessCompactionResult,
  type HarnessCompactor,
  type HarnessCore,
  type HarnessModel,
  type HarnessSessionSnapshot,
  type HarnessStorage,
  type HarnessTool,
} from '../src/index.js'
import {
  collectEvents,
  createApproxHarnessCore,
  deferred,
  RecordingStorage,
  requireSession,
  text,
  textModel,
} from './support/harnessTestHelpers.js'

function coreConfig(retainRecentMessages = 1) {
  return {
    context: {
      defaultContextWindowTokens: 100_000,
      reservedOutputTokens: 1_000,
      compactionMaxOutputTokens: 128,
      compactAtRatio: 0.95,
      compactToRatio: 0.5,
      approximateCharactersPerToken: 1,
      messageOverheadTokens: 1,
      imageTokenEstimate: 16,
      minimumMessagesBeforeCompaction: 50,
      retainRecentMessages,
    },
    retry: { maxAttempts: 1 },
  } as const
}

class RacingStorage extends RecordingStorage {
  conflictNextSave = false

  override async save(
    snapshot: HarnessSessionSnapshot,
    expectedRevision: number | null,
  ): Promise<void> {
    if (this.conflictNextSave && expectedRevision !== null) {
      this.conflictNextSave = false
      const current = await this.delegate.load(snapshot.id)
      if (!current) throw new Error('Expected a durable session before the race.')
      await this.delegate.save(Object.freeze({
        ...current,
        revision: current.revision + 1,
        updatedAt: current.updatedAt + 1,
        metadata: Object.freeze({ competingWriter: true }),
      }), current.revision)
    }
    await super.save(snapshot, expectedRevision)
  }
}

function summaryCompactor(onRequest?: (request: HarnessCompactionRequest) => void): HarnessCompactor {
  return {
    async compact(request): Promise<HarnessCompactionResult> {
      onRequest?.(request)
      return {
        summary: [text('Durable continuation summary.')],
        metadata: { inputTokens: 120, outputTokens: 8 },
      }
    },
  }
}

function createCore(input: Readonly<{
  model: HarnessModel
  compactor?: HarnessCompactor | null
  storage?: HarnessStorage
  retainRecentMessages?: number
  tools?: readonly HarnessTool[]
}>): HarnessCore {
  return createApproxHarnessCore({
    model: input.model,
    ...(input.compactor === undefined ? {} : { compactor: input.compactor }),
    ...(input.storage === undefined ? {} : { storage: input.storage }),
    ...(input.tools === undefined ? {} : { tools: input.tools }),
    config: coreConfig(input.retainRecentMessages),
  })
}

async function establishTwoTurns(core: HarnessCore, sessionId: string): Promise<void> {
  await collectEvents(core.runTurn({
    sessionId,
    modelId: 'model-bound-to-session',
    systemPrompt: 'Keep the durable facts.',
    message: [text('A'.repeat(800))],
  }))
  await collectEvents(core.runTurn({ sessionId, message: [text('B'.repeat(800))] }))
}

describe('Harness Core explicit session compaction', () => {
  it('uses observed overflow only within a manual operation and covers every group', async () => {
    const storage = createInMemoryHarnessStorage()
    const id = 'five-hundred-source-groups'
    const messages = Array.from({ length: 500 }, (_, i) => ({
      id: String(i),
      role: i % 2 === 0 ? 'user' as const : 'assistant' as const,
      content: [text(String(i))],
      createdAt: i,
    }))
    const turns = messages.filter((message) => message.role === 'user').map((message) => ({
      id: `t${message.id}`,
      inputMessageId: message.id,
      assistantMessageId: String(message.createdAt + 1),
      outputMessageIds: [String(message.createdAt + 1)],
      status: 'completed' as const,
      startedAt: message.createdAt,
      completedAt: message.createdAt + 1,
    }))
    await storage.save({
      schemaVersion: 1,
      id,
      createdAt: 0,
      updatedAt: 499,
      revision: 0,
      messages,
      turns,
      contextCheckpoints: [],
    }, null)
    const attempts: number[] = []
    const accepted: string[] = []
    const compactor = createModelHarnessCompactor({
      async *stream(request) {
        const batch = request.messages.slice(accepted.length ? 1 : 0)
        attempts.push(batch.length)
        if (batch.length > 8) {
          yield { type: 'error', message: 'overflow', failure: { kind: 'context_window_exceeded' } }
          return
        }
        accepted.push(...batch.map((message) => (message.content[0] as { text: string }).text))
        yield { type: 'text_delta', delta: 'summary' }
        yield { type: 'done', finishReason: 'stop' }
      },
    })
    const core = createCore({ model: textModel([]).model, compactor, storage })
    const prepared: string[] = []
    const result = await core.compactSession({ sessionId: id }, (checkpoint) => {
      prepared.push(checkpoint.id)
      expect(checkpoint.sourceMessageCount).toBe(500)
      return 'commit'
    })
    expect(prepared).toEqual([result.checkpoint!.id])
    expect(attempts[0]).toBe(500)
    expect(attempts.slice(7).every((size) => size <= 12)).toBe(true)
    expect(accepted).toEqual(messages.map((message) => message.id))
    expect(result.checkpoint?.sourceMessageCount).toBe(500)
  })

  it('waits for host readback under admission, retaining the original revision on request, failure or cancellation', async () => {
    const core = createCore({ model: textModel(['A', 'B']).model, compactor: summaryCompactor() })
    const input = { sessionId: 'verified-handoff' }
    await establishTwoTurns(core, input.sessionId)
    const original = await core.getSession(input.sessionId)
    const result = await core.compactSession(input, async (checkpoint, source) => {
      expect(source.revision).toEqual(original?.revision)
      expect(checkpoint.sourceMessageIds).toEqual(source.messages.map((item) => item.id))
      await expect(core.compactSession(input)).rejects.toBeInstanceOf(HarnessSessionBusyError)
      return 'retain' as const
    })
    expect(result).toEqual({ status: 'unchanged', session: original })
    await expect(core.compactSession(input, () => { throw new Error('readback') })).rejects.toThrow('readback')
    const controller = new AbortController()
    await expect(core.compactSession({ ...input, signal: controller.signal }, () => {
      controller.abort()
      return 'commit'
    })).rejects.toThrow()
    expect(await core.getSession(input.sessionId)).toEqual(original)
    expect((await core.compactSession(input, () => 'commit')).status).toBe('compacted')
  })

  it('lets a tool inspect and compact context during a turn without deleting history or unpairing calls', async () => {
    let samples = 0
    const core = createCore({
      compactor: summaryCompactor(),
      tools: [{
        name: 'context',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
        async execute(context) {
          const before = context.contextWindow!.read()
          const compact = await context.contextWindow!.compact()
          return {
            status: 'completed',
            content: [text(JSON.stringify({ before, compact, after: context.contextWindow!.read() }))],
          }
        },
      }],
      model: {
        async *stream(request) {
          samples += 1
          if (samples === 3) {
            yield { type: 'tool_call', call: { id: 'context-call', name: 'context', arguments: {}, argumentsJson: '{}' } }
            yield { type: 'usage', final: true, usage: { inputTokens: 30_000 } }
          } else {
            if (samples === 4) {
              const result = request.messages.find((message) => message.toolResult?.callId === 'context-call')!
              expect(result.toolResult?.status).toBe('completed')
              const value = JSON.parse(result.content.filter((part) => part.type === 'text').map((part) => part.text).join(''))
              expect(value.before).toMatchObject({ estimate: true, compaction_available: true })
              expect(value.before.estimated_input_tokens).toBeGreaterThan(30_000)
              expect(value.compact).toMatchObject({ status: 'compacted', history_preserved: true })
              expect(value.after.estimated_input_tokens).toBeLessThan(30_000)
            }
            yield { type: 'text_delta', delta: 'Reply' }
          }
          yield { type: 'done', finishReason: samples === 3 ? 'tool_calls' : 'stop' }
        },
      },
    })
    await establishTwoTurns(core, 'tool-compact')
    const before = requireSession(await core.getSession('tool-compact'))
    const events = await collectEvents(core.runTurn({
      sessionId: 'tool-compact',
      message: [text('Continue after summarizing')],
    }))
    expect(events.some((event) => event.type === 'context_compacted')).toBe(true)
    expect(events.at(-1)?.type).toBe('turn_completed')
    const after = requireSession(await core.getSession('tool-compact'))
    expect(after.messages.slice(0, before.messages.length)).toEqual(before.messages)
    expect(after.messages.filter((message) => message.toolResult?.callId === 'context-call')).toHaveLength(1)
  })

  it('forces the canonical compactor below the automatic threshold and atomically appends one checkpoint', async () => {
    const storage = new RecordingStorage()
    let captured: HarnessCompactionRequest | undefined
    const core = createCore({
      model: textModel(['first reply', 'second reply']).model,
      compactor: summaryCompactor((request) => { captured = request }),
      storage,
    })
    await establishTwoTurns(core, 'manual-session')
    const before = requireSession(await core.getSession('manual-session'))
    storage.saves.length = 0
    const context = Object.freeze([Object.freeze({
      id: 'ephemeral-context',
      label: 'current context',
      content: Object.freeze([text('Not part of the durable transcript.')]),
    })])
    const tools = Object.freeze([Object.freeze({
      name: 'inspect_workspace',
      description: 'Inspect the current workspace.',
      inputSchema: Object.freeze({ type: 'object' as const, properties: Object.freeze({}), additionalProperties: false }),
    })])

    const result = await core.compactSession({
      sessionId: 'manual-session',
      focusInstruction: '  Retain the data model  ',
      inputCapacityTokens: 4_000,
      compactionMaxOutputTokens: 64,
      context,
      tools,
    })

    expect(result.status).toBe('compacted')
    expect(result.session.revision).toBe(before.revision + 1)
    expect(result.session.messages).toEqual(before.messages)
    expect(result.session.turns).toEqual(before.turns)
    expect(result.session.contextCheckpoints).toEqual([...before.contextCheckpoints, result.checkpoint])
    expect(result.checkpoint?.sourceMessageIds).toEqual(before.messages.map((message) => message.id))
    expect(result.checkpoint?.metadata).toMatchObject({ contextCompactionMode: 'manual' })
    expect(captured).toMatchObject({
      sessionId: 'manual-session',
      focusInstruction: 'Retain the data model',
      modelId: 'model-bound-to-session',
      systemPrompt: 'Keep the durable facts.',
      inputCapacityTokens: 4_000,
      maxOutputTokens: 64,
      previousSummaryMessageCount: 0,
      sourceMessageCount: before.messages.length,
    })
    expect(captured?.inputTokenEstimator).toBe(core.inputTokenEstimator)
    expect(captured?.context).toEqual(context)
    expect(captured?.tools).toEqual(tools)
    expect(captured?.messages).toEqual(projectModelMessages(before, core.config))
    expect(captured?.tokenAccounting).toEqual({
      approximateCharactersPerToken: 1,
      messageOverheadTokens: 1,
      imageTokenEstimate: 16,
    })
    expect(storage.saves).toHaveLength(1)
    expect(storage.saves[0]?.expectedRevision).toBe(before.revision)
    expect(storage.saves[0]?.snapshot).toEqual(result.session)
  })

  it('compacts a single hello turn despite recent-retention and net-savings heuristics', async () => {
    const storage = new RecordingStorage()
    let compactorCalls = 0
    const core = createCore({
      model: textModel(['你好！']).model,
      compactor: summaryCompactor(() => { compactorCalls += 1 }),
      storage,
      retainRecentMessages: 8,
    })
    await collectEvents(core.runTurn({ sessionId: 'short-session', message: [text('你好')] }))
    const before = requireSession(await core.getSession('short-session'))
    storage.saves.length = 0

    const result = await core.compactSession({ sessionId: 'short-session' })
    expect(result.status).toBe('compacted')
    expect(result.checkpoint?.sourceMessageIds).toEqual(before.messages.map((message) => message.id))
    expect(result.checkpoint?.estimatedTokensAfter).toBeGreaterThanOrEqual(result.checkpoint?.estimatedTokensBefore ?? 0)
    expect(result.session.messages).toEqual(before.messages)
    expect(compactorCalls).toBe(1)
    expect(storage.saves).toHaveLength(1)
  })

  it('accounts for normalized static tool schemas without turning planning into admission', async () => {
    const withoutTools = createCore({
      model: textModel(['first reply', 'second reply']).model,
      compactor: summaryCompactor(),
    })
    await establishTwoTurns(withoutTools, 'capacity-without-tools')
    await expect(withoutTools.compactSession({
      sessionId: 'capacity-without-tools',
      inputCapacityTokens: 1_000,
    })).resolves.toMatchObject({ status: 'compacted' })

    let compactorCalls = 0
    let captured: HarnessCompactionRequest | undefined
    const schemaHeavyTool: HarnessTool = {
      name: 'schema_heavy_tool',
      inputSchema: { type: 'object', description: 'S'.repeat(2_000), properties: {}, additionalProperties: false },
      execute: () => ({ status: 'completed', content: [] }),
    }
    const withTools = createCore({
      model: textModel(['first reply', 'second reply']).model,
      compactor: summaryCompactor((request) => {
        compactorCalls += 1
        captured = request
      }),
      tools: [schemaHeavyTool],
    })
    await establishTwoTurns(withTools, 'capacity-with-tools')
    const result = await withTools.compactSession({
      sessionId: 'capacity-with-tools',
      inputCapacityTokens: 1_000,
    })

    expect(result.status).toBe('compacted')
    expect(compactorCalls).toBe(1)
    expect(captured?.tools).toEqual([{ name: schemaHeavyTool.name, inputSchema: schemaHeavyTool.inputSchema }])
    expect(result.checkpoint?.estimatedTokensAfter).toBeLessThan(result.checkpoint?.estimatedTokensBefore ?? 0)
  })

  it('rolls a later explicit checkpoint from the prior summary and incremental transcript', async () => {
    const requests: HarnessCompactionRequest[] = []
    const core = createCore({
      model: textModel(['first reply', 'second reply', 'third reply']).model,
      compactor: {
        async compact(request) {
          requests.push(request)
          return { summary: [text(`rolling summary ${requests.length}`)] }
        },
      },
    })
    await establishTwoTurns(core, 'rolling-manual')
    const first = await core.compactSession({ sessionId: 'rolling-manual', inputCapacityTokens: 4_000 })
    if (!first.checkpoint) throw new Error('Expected the first checkpoint.')

    await collectEvents(core.runTurn({ sessionId: 'rolling-manual', message: [text('C'.repeat(800))] }))
    const beforeSecond = requireSession(await core.getSession('rolling-manual'))
    const expectedSecondPrefix = projectModelMessages(beforeSecond, core.config)
    const second = await core.compactSession({ sessionId: 'rolling-manual', inputCapacityTokens: 4_000 })
    if (!second.checkpoint) throw new Error('Expected the second checkpoint.')

    expect(second.checkpoint.sourceMessageCount).toBeGreaterThan(first.checkpoint.sourceMessageCount)
    expect(second.checkpoint.sourceMessageIds).toEqual(
      second.session.messages.slice(0, second.checkpoint.sourceMessageCount).map((message) => message.id),
    )
    expect(second.session.contextCheckpoints).toEqual([first.checkpoint, second.checkpoint])
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({ previousSummaryMessageCount: 1, sourceMessageCount: 2 })
    expect(requests[1]?.messages).toEqual(expectedSecondPrefix)
    expect(requests[1]?.messages.filter((message) => (
      message.role === 'user'
      && message.content.some((part) => (
        part.type === 'text'
        && first.checkpoint?.summary.some((summaryPart) => summaryPart.type === 'text' && summaryPart.text === part.text)
      ))
    ))).toHaveLength(1)
  })

  it('lets a second explicit compaction replace the current checkpoint without new messages', async () => {
    const requests: HarnessCompactionRequest[] = []
    const summaries = [
      'Brief checkpoint.',
      `Expanded checkpoint with refreshed continuity. ${'detail '.repeat(80)}`,
    ]
    const core = createCore({
      model: textModel(['first reply', 'second reply']).model,
      compactor: {
        async compact(request) {
          requests.push(request)
          return {
            summary: [text(summaries[requests.length - 1]!)],
            ...(request.sourceMessageCount === 0 ? { coveredSourceMessageCount: 0 } : {}),
          }
        },
      },
    })
    await establishTwoTurns(core, 'repeat-manual')

    const first = await core.compactSession({ sessionId: 'repeat-manual', inputCapacityTokens: 4_000 })
    if (!first.checkpoint) throw new Error('Expected the first checkpoint.')
    const second = await core.compactSession({ sessionId: 'repeat-manual', inputCapacityTokens: 4_000 })
    if (!second.checkpoint) throw new Error('Expected the replacement checkpoint.')

    expect(second.status).toBe('compacted')
    expect(requests).toHaveLength(2)
    expect(requests[1]).toMatchObject({ previousSummaryMessageCount: 1, sourceMessageCount: 0 })
    expect(requests[1]?.messages).toEqual([projectCheckpointSummary(first.checkpoint.summary)])
    expect(second.checkpoint.sourceMessageCount).toBe(first.checkpoint.sourceMessageCount)
    expect(second.checkpoint.sourceMessageIds).toEqual(first.checkpoint.sourceMessageIds)
    expect(second.checkpoint.summary).toEqual([text(summaries[1]!)])
    expect(second.checkpoint.estimatedTokensAfter).toBeGreaterThan(second.checkpoint.estimatedTokensBefore)
    expect(second.session.contextCheckpoints).toEqual([first.checkpoint, second.checkpoint])
  })

  it('fails transparently when rolling compaction covers no pending message and does not shrink the carry', async () => {
    let compactorCalls = 0
    const core = createCore({
      model: textModel(['first reply', 'second reply', 'new reply']).model,
      compactor: {
        async compact() {
          compactorCalls += 1
          return compactorCalls === 1
            ? { summary: [text('Stable checkpoint.')] }
            : { summary: [text('Stable checkpoint.')], coveredSourceMessageCount: 0 }
        },
      },
    })
    await establishTwoTurns(core, 'manual-no-progress')
    await core.compactSession({ sessionId: 'manual-no-progress', inputCapacityTokens: 4_000 })
    await collectEvents(core.runTurn({ sessionId: 'manual-no-progress', message: [text('new question')] }))
    const before = requireSession(await core.getSession('manual-no-progress'))

    await expect(core.compactSession({ sessionId: 'manual-no-progress', inputCapacityTokens: 4_000 }))
      .rejects.toThrow('Manual rolling compaction made no progress')

    expect(compactorCalls).toBe(2)
    expect(await core.getSession('manual-no-progress')).toEqual(before)
  })

  it('does not install a partial rolling checkpoint when a later batch fails', async () => {
    const storage = new RecordingStorage()
    let shouldFail = true
    let batch = 0
    const core = createCore({
      model: textModel(['first reply', 'second reply']).model,
      compactor: {
        async compact() {
          batch += 1
          if (shouldFail && batch === 2) throw new Error('summary provider failed')
          if (shouldFail) return { summary: [text('partial rolling summary')], coveredSourceMessageCount: 1 }
          return { summary: [text('retry summary')] }
        },
      },
      storage,
    })
    await establishTwoTurns(core, 'failed-manual')
    const before = requireSession(await core.getSession('failed-manual'))
    storage.saves.length = 0

    await expect(core.compactSession({ sessionId: 'failed-manual', inputCapacityTokens: 4_000 }))
      .rejects.toThrow('summary provider failed')
    expect(await core.getSession('failed-manual')).toEqual(before)
    expect(storage.saves).toHaveLength(0)

    shouldFail = false
    await expect(core.compactSession({ sessionId: 'failed-manual', inputCapacityTokens: 4_000 }))
      .resolves.toMatchObject({ status: 'compacted' })
  })

  it('rolls every completed message into one checkpoint beyond the automatic batch limit', async () => {
    const requests: HarnessCompactionRequest[] = []
    const core = createCore({
      model: textModel(['first reply', 'second reply']).model,
      compactor: {
        async compact(request) {
          requests.push(request)
          return { summary: [text(`rolling-${requests.length}`)], coveredSourceMessageCount: 1 }
        },
      },
    })
    await establishTwoTurns(core, 'complete-rolling-manual')
    const before = requireSession(await core.getSession('complete-rolling-manual'))

    const result = await core.compactSession({ sessionId: 'complete-rolling-manual', inputCapacityTokens: 4_000 })

    expect(result.status).toBe('compacted')
    expect(requests.map((request) => request.sourceMessageCount)).toEqual([4, 3, 2, 1])
    expect(requests.map((request) => request.previousSummaryMessageCount)).toEqual([0, 1, 1, 1])
    expect(result.checkpoint?.sourceMessageIds).toEqual(before.messages.map((message) => message.id))
    expect(result.checkpoint?.metadata).toMatchObject({ compactionBatchCount: 4 })
    expect(result.session.messages).toEqual(before.messages)
  })

  it('propagates in-flight and pre-aborted cancellation without partial checkpoints or admission leaks', async () => {
    const started = deferred()
    let compactorCalls = 0
    const core = createCore({
      model: textModel(['first reply', 'second reply']).model,
      compactor: {
        managesModelLifecycle: true,
        compact(request) {
          compactorCalls += 1
          if (compactorCalls > 1) return Promise.resolve({ summary: [text('summary after cancellation')] })
          started.resolve()
          return new Promise((_resolve, reject) => {
            const abort = () => reject(new HarnessAbortError())
            if (request.signal.aborted) abort()
            else request.signal.addEventListener('abort', abort, { once: true })
          })
        },
      },
    })
    await establishTwoTurns(core, 'cancel-manual')
    const before = requireSession(await core.getSession('cancel-manual'))
    const controller = new AbortController()
    const compacting = core.compactSession({
      sessionId: 'cancel-manual',
      inputCapacityTokens: 4_000,
      signal: controller.signal,
    })
    await started.promise
    controller.abort()
    await expect(compacting).rejects.toBeInstanceOf(HarnessAbortError)
    expect(await core.getSession('cancel-manual')).toEqual(before)
    await expect(core.compactSession({ sessionId: 'cancel-manual', inputCapacityTokens: 4_000 }))
      .resolves.toMatchObject({ status: 'compacted' })

    // Pre-aborted signal must not invoke the compactor or leak admission.
    let preAbortedCalls = 0
    const preCore = createCore({
      model: textModel(['first reply', 'second reply']).model,
      compactor: summaryCompactor(() => { preAbortedCalls += 1 }),
    })
    await establishTwoTurns(preCore, 'pre-aborted-manual')
    const preBefore = requireSession(await preCore.getSession('pre-aborted-manual'))
    const preAborted = new AbortController()
    preAborted.abort()
    await expect(preCore.compactSession({
      sessionId: 'pre-aborted-manual',
      inputCapacityTokens: 4_000,
      signal: preAborted.signal,
    })).rejects.toBeInstanceOf(HarnessAbortError)
    expect(preAbortedCalls).toBe(0)
    expect(await preCore.getSession('pre-aborted-manual')).toEqual(preBefore)
    await expect(preCore.compactSession({ sessionId: 'pre-aborted-manual', inputCapacityTokens: 4_000 }))
      .resolves.toMatchObject({ status: 'compacted' })
  })

  it('enforces mutual exclusion across turns, cross-runtime running turns, and lost revision CAS', async () => {
    const allowCompactor = deferred()
    const started = deferred()
    const core = createCore({
      model: textModel(['first reply', 'second reply', 'later reply']).model,
      compactor: {
        async compact() {
          started.resolve()
          await allowCompactor.promise
          return { summary: [text('exclusive summary')] }
        },
      },
    })
    await establishTwoTurns(core, 'exclusive-session')
    const compacting = core.compactSession({ sessionId: 'exclusive-session', inputCapacityTokens: 4_000 })
    await started.promise
    await expect(collectEvents(core.runTurn({
      sessionId: 'exclusive-session',
      message: [text('must wait')],
    }))).rejects.toBeInstanceOf(HarnessSessionBusyError)
    allowCompactor.resolve()
    await compacting

    const activeTurn = core.runTurn({
      sessionId: 'exclusive-session',
      message: [text('turn owns admission')],
    })[Symbol.asyncIterator]()
    await expect(activeTurn.next()).resolves.toMatchObject({ value: { type: 'turn_started' }, done: false })
    await expect(core.compactSession({ sessionId: 'exclusive-session' })).rejects.toBeInstanceOf(HarnessSessionBusyError)
    await activeTurn.return?.()

    // Cross-runtime running turn rejection.
    const sharedStorage = createInMemoryHarnessStorage()
    const first = createCore({ model: textModel(['unused']).model, compactor: summaryCompactor(), storage: sharedStorage })
    const second = createCore({ model: textModel(['unused']).model, compactor: summaryCompactor(), storage: sharedStorage })
    const foreignTurn = first.runTurn({ sessionId: 'cross-runtime-busy', message: [text('leave running')] })[Symbol.asyncIterator]()
    await foreignTurn.next()
    await expect(second.compactSession({ sessionId: 'cross-runtime-busy' })).rejects.toBeInstanceOf(HarnessSessionBusyError)
    await foreignTurn.return?.()

    // Lost revision CAS does not make its checkpoint authoritative.
    const racingStorage = new RacingStorage()
    const racingCore = createCore({
      model: textModel(['first reply', 'second reply']).model,
      compactor: summaryCompactor(),
      storage: racingStorage,
    })
    await establishTwoTurns(racingCore, 'racing-session')
    const beforeRace = requireSession(await racingCore.getSession('racing-session'))
    racingStorage.conflictNextSave = true
    await expect(racingCore.compactSession({ sessionId: 'racing-session', inputCapacityTokens: 4_000 }))
      .rejects.toBeInstanceOf(HarnessStorageWriteError)
    const afterRace = requireSession(await racingCore.getSession('racing-session'))
    expect(afterRace.revision).toBe(beforeRace.revision + 1)
    expect(afterRace.metadata).toEqual({ competingWriter: true })
    expect(afterRace.contextCheckpoints).toEqual(beforeRace.contextCheckpoints)
    expect(afterRace.messages).toEqual(beforeRace.messages)
  })

  it('keeps assistant tool calls and latest-turn tool results paired and unfolded in the covered prefix', async () => {
    const requests: HarnessCompactionRequest[] = []
    let modelTurn = 0
    const toolOutput = `latest-tool-head-${'x'.repeat(5_000)}-latest-tool-tail`
    const lookup: HarnessTool = {
      name: 'lookup',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      execute: () => ({ status: 'completed', content: [text(toolOutput)] }),
    }
    const core = createCore({
      model: {
        async *stream() {
          modelTurn += 1
          if (modelTurn === 1) {
            yield { type: 'tool_call', call: { id: 'lookup-call', name: 'lookup', arguments: {}, argumentsJson: '{}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
          yield { type: 'text_delta', delta: `answer-${modelTurn}` }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
      compactor: summaryCompactor((request) => { requests.push(request) }),
      retainRecentMessages: 2,
      tools: [lookup],
    })
    await collectEvents(core.runTurn({ sessionId: 'tool-session', message: [text('C'.repeat(800))] }))
    const afterFirst = requireSession(await core.getSession('tool-session'))
    const normalProjection = projectModelMessages(afterFirst, core.config)
    await core.compactSession({ sessionId: 'tool-session', inputCapacityTokens: 100_000 })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.messages).toEqual(normalProjection)
    const projectedTool = requests[0]?.messages.find((message) => message.role === 'tool')
    expect(projectedTool?.content).toEqual([text(toolOutput)])
    expect(projectedTool?.content.some((part) => part.type === 'text' && part.text.includes('[Tool result folded:')))
      .toBe(false)

    // Paired tool prefix across multiple turns.
    requests.length = 0
    modelTurn = 0
    const pairCore = createCore({
      model: {
        async *stream() {
          modelTurn += 1
          if (modelTurn === 1) {
            yield { type: 'tool_call', call: { id: 'lookup-call', name: 'lookup', arguments: {}, argumentsJson: '{}' } }
          } else {
            yield { type: 'text_delta', delta: `answer-${modelTurn}` }
          }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
      compactor: summaryCompactor((request) => { requests.push(request) }),
      retainRecentMessages: 2,
      tools: [{ ...lookup, execute: () => ({ status: 'completed', content: [text('lookup result')] }) }],
    })
    await collectEvents(pairCore.runTurn({ sessionId: 'tool-pair', message: [text('C'.repeat(800))] }))
    await collectEvents(pairCore.runTurn({ sessionId: 'tool-pair', message: [text('D'.repeat(800))] }))
    const beforePair = requireSession(await pairCore.getSession('tool-pair'))
    const pairResult = await pairCore.compactSession({ sessionId: 'tool-pair', inputCapacityTokens: 4_000 })
    expect(pairResult.status).toBe('compacted')
    expect(pairResult.checkpoint?.sourceMessageCount).toBe(beforePair.messages.length)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.messages.map((message) => message.role)).toEqual([
      'user', 'assistant', 'tool', 'assistant', 'user', 'assistant',
    ])
    expect(requests[0]?.messages[1]?.toolCalls?.[0]?.id).toBe('lookup-call')
    expect(requests[0]?.messages[2]?.toolResult?.callId).toBe('lookup-call')
    expect(pairResult.session.messages).toEqual(beforePair.messages)
  })

  it('surfaces missing sessions and unavailable compactors as typed failures', async () => {
    const core = createCore({ model: textModel(['first reply', 'second reply']).model, compactor: null })
    await expect(core.compactSession({ sessionId: 'missing-session' })).rejects.toBeInstanceOf(HarnessSessionNotFoundError)

    await establishTwoTurns(core, 'no-compactor')
    await expect(core.compactSession({ sessionId: 'no-compactor', inputCapacityTokens: 4_000 })).rejects.toMatchObject({
      code: 'context_compaction_unavailable',
      message: 'Explicit context compaction requires a configured compactor.',
    })
  })
})
