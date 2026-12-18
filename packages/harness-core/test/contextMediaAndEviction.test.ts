// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import { COLD_CACHE_TOOL_IMAGE_IDLE_MS } from '../src/context.js'
import {
  planHarnessContextCompaction,
  type HarnessContextCompactionMode,
} from '../src/contextCompaction.js'
import {
  DEFAULT_HARNESS_CONFIG,
  createHarnessCore,
  createHarnessDeferredMessage,
  createInMemoryHarnessStorage,
  decodeHarnessDeferredSessionSnapshot,
  projectModelMessages,
  resolveHarnessConfig,
  type HarnessCompactionRequest,
  type HarnessExternalContext,
  type HarnessImagePart,
  type HarnessMessage,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelMessage,
  type HarnessModelRequest,
  type HarnessTool,
} from '../src/index.js'
import { APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR } from './support/inputTokenEstimatorFixture.js'
import {
  collectEvents,
  createApproxHarnessCore,
  deterministicRuntimeServices,
  persistedMessage,
  persistedSession,
  requireSession,
  text,
  textModel,
} from './support/harnessTestHelpers.js'

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

describe('Harness Core leaves media byte budgets to Provider dispatch', () => {
  const FOUR_MIB = 4 * 1024 * 1024

  function base64ForDecodedBytes(byteLength: number): string {
    const completeGroups = Math.floor(byteLength / 3)
    const remainder = byteLength % 3
    return `${'A'.repeat(completeGroups * 4 + (remainder === 0 ? 0 : remainder + 1))}${
      remainder === 1 ? '==' : remainder === 2 ? '=' : ''
    }`
  }

  const FOUR_MIB_BASE64 = base64ForDecodedBytes(FOUR_MIB)

  function image(name: string, data = FOUR_MIB_BASE64): HarnessImagePart {
    return Object.freeze({
      type: 'image',
      source: Object.freeze({ type: 'base64', mediaType: 'image/png', data }),
      detail: 'auto',
      name,
    })
  }

  function imageNames(messages: readonly HarnessModelMessage[]): string[] {
    return messages.flatMap((message) => message.content.flatMap((part) => (
      part.type === 'image' ? [part.name ?? ''] : []
    )))
  }

  function mediaCompactionConfig() {
    return resolveHarnessConfig({
      context: {
        defaultContextWindowTokens: 2_000_000,
        reservedOutputTokens: 1_024,
        compactionMaxOutputTokens: 128,
        compactAtRatio: 0.99,
        compactToRatio: 0.5,
        approximateCharactersPerToken: 4,
        messageOverheadTokens: 1,
        imageTokenEstimate: 1,
        minimumMessagesBeforeCompaction: 50,
        retainRecentMessages: 64,
      },
      retry: { maxAttempts: 1 },
    })
  }

  function externalImageContext(): readonly HarnessExternalContext[] {
    return Object.freeze([Object.freeze({ id: 'external-image', content: Object.freeze([image('external.png')]) })])
  }

  function recordingModel(outputCount: number): Readonly<{ model: HarnessModel; requests: HarnessModelRequest[] }> {
    const requests: HarnessModelRequest[] = []
    return {
      requests,
      model: {
        async *stream(request): AsyncIterable<HarnessModelEvent> {
          if (requests.length >= outputCount) throw new Error('Unexpected model request.')
          requests.push(request)
          yield { type: 'text_delta', delta: `answer-${requests.length}` }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
    }
  }

  it.each([true, false])('sends an indivisible image group and external media with automatic compaction %s', async automaticTokenCompaction => {
    const fake = recordingModel(1)
    const core = createApproxHarnessCore({ model: fake.model, config: mediaCompactionConfig() })
    const original = [image('first.png', base64ForDecodedBytes(11 * 1024 * 1024)), image('second.png', base64ForDecodedBytes(11 * 1024 * 1024))]
    const context = externalImageContext()
    const events = await collectEvents(core.runTurn({ sessionId: 'large-group', message: original, context, automaticTokenCompaction }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.some(event => event.type === 'context_compacted')).toBe(false)
    expect(fake.requests[0]!.messages[0]!.content).toEqual(original)
    expect(fake.requests[0]!.context).toEqual(context)
    expect((await core.getSession('large-group'))?.messages[0]!.content).toEqual(original)
  })

  it('retains every image across turns without byte-triggered summary or removal', async () => {
    const fake = recordingModel(7)
    const core = createApproxHarnessCore({ model: fake.model, config: mediaCompactionConfig() })
    for (let index = 0; index < 7; index += 1) {
      const events = await collectEvents(core.runTurn({ sessionId: 'image-history', message: [image(`image-${index}.png`)] }))
      expect(events.at(-1)?.type).toBe('turn_completed')
      expect(events.some(event => event.type === 'context_compacted')).toBe(false)
    }
    expect(imageNames(fake.requests[6]!.messages)).toEqual(Array.from({ length: 7 }, (_, index) => `image-${index}.png`))
    const saved = await core.getSession('image-history')
    expect(saved?.contextCheckpoints).toEqual([])
    expect(imageNames(projectModelMessages(saved!, core.config))).toEqual(imageNames(fake.requests[6]!.messages))
  })

  it.each(['manual', 'provider_overflow'] satisfies HarnessContextCompactionMode[])(
    'preserves token/group semantics at the %s compaction entry without splitting by bytes',
    async mode => {
      const config = mediaCompactionConfig()
      const messages = Array.from({ length: 8 }, (_, index): HarnessMessage => Object.freeze({
        id: `message-${index}`,
        role: 'user',
        content: Object.freeze([text(`visual-${index}-${'x'.repeat(64)}`), image(`image-${index}.png`)]),
        createdAt: index + 1,
      }))
      const session = persistedSession(`planner-${mode}`, messages)
      const context = externalImageContext()
      const requests: HarnessCompactionRequest[] = []
      const plan = await planHarnessContextCompaction({
        session,
        mode,
        settings: { inputCapacityTokens: 1_000_000 },
        context,
        definitions: [],
        config,
        compactor: { async compact(request) { requests.push(request); return { summary: [text('summary')] } } },
        inputTokenEstimator: APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR,
        signal: new AbortController().signal,
        createId: () => 'checkpoint',
        now: () => 1_000,
      })
      expect(plan.checkpoint).toBeDefined()
      expect(requests).toHaveLength(1)
      expect(imageNames(requests[0]!.messages)).toHaveLength(mode === 'manual' ? 8 : 7)
      expect(requests[0]!.context).toEqual(context)
      const projected = projectModelMessages({ ...session, contextCheckpoints: [plan.checkpoint!] }, config)
      expect(imageNames(projected)).toEqual(mode === 'manual' ? [] : ['image-7.png'])
      expect(imageNames(projectModelMessages(session, config))).toHaveLength(8)
    },
  )
})

describe('deferred transcript image lifetimes', () => {
  const OLD_QUESTION = 'Q'.repeat(500)
  const SECOND_ANSWER = 'B'.repeat(300)

  function imageHistory(toolImageBase64Chars?: number) {
    const messages: HarnessMessage[] = [persistedMessage('question', 'user', OLD_QUESTION)]
    const image = { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: 'YWJj' } }
    const reads: string[] = []
    for (let i = 0; i < 9; i++) {
      const call = { id: `c${i}`, name: 'view_image', arguments: {}, argumentsJson: '{}' }
      messages.push(persistedMessage(`a${i}`, 'assistant', '', { toolCalls: [call] }))
      const msg = persistedMessage(`r${i}`, 'tool', '', {
        content: [text(`image ${i}`), image],
        toolResult: { callId: call.id, toolName: call.name, status: 'completed', isError: false },
      })
      messages.push(createHarnessDeferredMessage(
        { id: msg.id, role: msg.role, createdAt: msg.createdAt, keys: Object.keys(msg), modelVisible: true, toolResult: msg.toolResult },
        () => { reads.push(msg.id); return msg },
        [text(`image ${i}`), { type: 'image', source: { type: 'url', url: 'hbs-stored-image:digest' } }],
        toolImageBase64Chars,
      ))
    }
    messages.push(persistedMessage('answer', 'assistant', SECOND_ANSWER))
    const session = persistedSession('image-history', messages, [], [{
      id: 'history-turn',
      status: 'completed',
      startedAt: 1,
      completedAt: 9,
      inputMessageId: 'question',
      assistantMessageId: 'answer',
      outputMessageIds: messages.slice(1).map(message => message.id),
    }])
    return { session: decodeHarnessDeferredSessionSnapshot({ ...session, updatedAt: 9 }), reads, image }
  }

  it('continues into summary compaction when the two retained images still exceed the trigger', async () => {
    const { session } = imageHistory()
    const storage = createInMemoryHarnessStorage()
    await storage.save(session, null)
    const compact = vi.fn(async () => ({ summary: [text('Earlier comparisons')] }))
    const core = createApproxHarnessCore({
      model: textModel(['done']).model,
      compactor: { compact },
      storage,
      config: { context: { imageTokenEstimate: 3_000, minimumMessagesBeforeCompaction: 2, retainRecentMessages: 1, retainRecentTokens: 64 } },
      runtimeServices: deterministicRuntimeServices({ startTimestamp: 10_000 }),
    })
    const events = await collectEvents(core.runTurn({
      sessionId: session.id,
      message: [text('next')],
      inputCapacityTokens: 20_000,
      autoCompactTriggerTokens: 5_500,
    }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(compact).toHaveBeenCalled()
    const saved = requireSession(await storage.load(session.id))
    expect(saved.contextCheckpoints.length).toBeGreaterThan(0)
    expect(saved.messages.filter(row => row.role === 'tool' && row.content.some(part => part.type === 'image'))).toHaveLength(9)
  })

  it('keeps images after an idle pause when continuing, retrying or reusing an admitted input', async () => {
    const { session } = imageHistory()
    const storage = createInMemoryHarnessStorage()
    await storage.save(session, null)
    let clock = 1_000_000
    const requests: number[] = []
    const model: HarnessModel = {
      async *stream(request) {
        requests.push(request.messages.filter(message => message.role === 'tool' && message.content.some(part => part.type === 'image')).length)
        if (requests.length === 1) {
          yield { type: 'done', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'length', retryable: true } }
        } else {
          yield { type: 'text_delta', delta: 'ok' }
          yield { type: 'done' }
        }
      },
    }
    const core = createApproxHarnessCore({
      model,
      storage,
      runtimeServices: { ...deterministicRuntimeServices({ startTimestamp: 10_000 }), now: () => clock },
    })
    const input = { sessionId: session.id, message: [text(OLD_QUESTION)], inputMessageId: 'question', inputCapacityTokens: 1_000_000 }
    await collectEvents(core.runTurn({ ...input, continueFromTurnId: 'history-turn' }))
    const incomplete = requireSession(await storage.load(session.id))
    const retryOf = incomplete.turns.at(-1)!.samplingCheckpoint!.requestId
    clock += 1_000_000
    await collectEvents(core.runTurn({ ...input, retryOf }))
    const retried = requireSession(await storage.load(session.id))
    const tail = persistedMessage('admitted-user', 'user', 'Already admitted')
    await storage.save({ ...retried, revision: retried.revision + 1, messages: [...retried.messages, tail] }, retried.revision)
    clock += 1_000_000
    await collectEvents(core.runTurn({ ...input, reuseInputMessage: true, inputMessageId: tail.id, message: tail.content }))
    expect(requests).toEqual([9, 9, 9])
    expect((await storage.load(session.id))?.metadata?.toolResultImageEvictionV1).toBeUndefined()
  })

  it('retains large warm tool images and reads each deferred body once across a transient retry', async () => {
    const { session, reads } = imageHistory(6 * 1024 * 1024)
    let attempts = 0
    const model: HarnessModel = {
      async *stream(request) {
        expect(request.messages.filter(message => message.role === 'tool' && message.content.some(part => part.type === 'image'))).toHaveLength(9)
        if (++attempts === 1) { yield { type: 'error', message: 'busy', retryable: true }; return }
        yield { type: 'text_delta', delta: 'ok' }
        yield { type: 'done' }
      },
    }
    const core = createApproxHarnessCore({
      model,
      storage: { ...createInMemoryHarnessStorage(), loadForTurn: async () => session, save: async () => {} },
      runtimeServices: deterministicRuntimeServices({ startTimestamp: 10_000 }),
    })
    const weak = vi.spyOn(WeakRef.prototype, 'deref').mockReturnValue(undefined)
    try {
      const events = await collectEvents(core.runTurn({
        sessionId: session.id,
        message: [text('next')],
        inputCapacityTokens: 1_000_000,
        automaticTokenCompaction: false,
      }))
      expect(events.at(-1)?.type).toBe('turn_completed')
      expect(attempts).toBe(2)
      expect(reads).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7', 'r8'])
    } finally {
      weak.mockRestore()
    }
  })

  it.each(['complete', 'incomplete', 'failed', 'cancelled'] as const)('keeps unconsumed image bodies cold at %s publication', async outcome => {
    const { session, reads, image } = imageHistory()
    const abort = new AbortController()
    const model: HarnessModel = {
      async *stream() {
        if (outcome === 'cancelled') { abort.abort(); return }
        if (outcome === 'failed') { yield { type: 'error', code: '429', message: 'busy', retryable: false }; return }
        if (outcome === 'incomplete') {
          yield { type: 'done', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'length', retryable: true } }
          return
        }
        yield { type: 'text_delta', delta: 'ok' }
        yield { type: 'done' }
      },
    }
    const core = createApproxHarnessCore({
      model,
      storage: { ...createInMemoryHarnessStorage(), loadForTurn: async () => session, save: async () => {} },
      runtimeServices: { ...deterministicRuntimeServices({ startTimestamp: 10_000 }), now: () => 1_000_000_000 },
    })
    const events = await collectEvents(core.runTurn({
      sessionId: session.id,
      message: [text('next')],
      signal: abort.signal,
      automaticTokenCompaction: false,
    }))
    const terminal = events.at(-1)!
    expect(terminal.type).toBe(outcome === 'cancelled' ? 'turn_cancelled' : outcome === 'failed' ? 'turn_failed' : 'turn_completed')
    if (!('session' in terminal)) throw new Error('missing terminal snapshot')
    expect(reads.filter(id => ['r0', 'r1', 'r2'].includes(id))).toEqual([])
    expect(terminal.session.messages.find(message => message.id === 'r0')!.content).toContainEqual(image)
    expect(reads.filter(id => id === 'r0')).toHaveLength(1)
  })

  it.each(['manual', 'provider_overflow'] as const)('projects only retained tool images for %s compaction', async mode => {
    const { session, reads, image } = imageHistory()
    const compact = vi.fn(async (_request: HarnessCompactionRequest) => ({ summary: [text('summary')] }))
    if (mode === 'manual') {
      const core = createApproxHarnessCore({
        model: textModel([]).model,
        compactor: { compact },
        runtimeServices: deterministicRuntimeServices({ startTimestamp: 10_000 }),
        storage: {
          ...createInMemoryHarnessStorage(),
          loadForTurn: async () => session,
          load: async () => { throw new Error('unexpected full history read') },
          save: async () => {},
        },
      })
      expect((await core.compactSession({ sessionId: session.id })).status).toBe('compacted')
    } else {
      const plan = await planHarnessContextCompaction({
        session,
        mode,
        settings: { inputCapacityTokens: 50_000 },
        compactor: { compact },
        config: resolveHarnessConfig({ context: { retainRecentMessages: 1 } }),
        inputTokenEstimator: APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR,
        signal: new AbortController().signal,
        definitions: [],
        context: [],
        now: () => 20_000,
        createId: () => 'checkpoint',
      })
      expect(plan.checkpoint).toBeDefined()
    }
    expect(compact).toHaveBeenCalled()
    expect(reads.filter(id => ['r0', 'r1', 'r2'].includes(id))).toEqual([])
    const source = compact.mock.calls[0]![0].messages
    expect(source.find(message => message.toolResult?.callId === 'c0')?.content.some(part => part.type === 'image')).toBe(false)
    expect(session.messages.find(message => message.id === 'r0')!.content).toContainEqual(image)
  })
})

describe('toolResultImageEviction', () => {
  it('preserves warm-cache prefix stability within 5 minutes and evicts older tool screenshots on cold turn entry', async () => {
    let clock = 1_000_000
    let observeCount = 0
    const sampledRequests: HarnessModelRequest[] = []

    const observeTool: HarnessTool = {
      name: 'observe',
      description: 'Observe desktop state',
      concurrency: 'parallel_safe',
      inputSchema: { type: 'object', properties: {} },
      async execute() {
        observeCount += 1
        return {
          status: 'completed',
          content: [
            text(`snapshot=s${observeCount} structured_uia_ok`),
            { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: TINY_PNG_BASE64 }, detail: 'high', width: 1, height: 1 },
          ],
        }
      },
    }

    let turnStepsRemaining = 0
    let callsPerStep = 1
    const model: HarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream(request) {
        sampledRequests.push(request)
        if (turnStepsRemaining > 0) {
          turnStepsRemaining -= 1
          for (let slot = 0; slot < callsPerStep; slot++) {
            yield { type: 'tool_call', call: { id: `call_${sampledRequests.length}_${slot}`, name: 'observe', arguments: {}, argumentsJson: '{}' } }
          }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: 'Done.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    let idSeq = 0
    const runtime = createHarnessCore({
      model,
      storage: createInMemoryHarnessStorage(),
      tools: [observeTool],
      runtimeServices: { now: () => clock, createId: (kind) => `${kind}-${++idSeq}`, sleep: async () => {} },
    })

    turnStepsRemaining = 8
    for await (const _event of runtime.runTurn({
      sessionId: 'sess-cu',
      message: [
        text('Inspect window'),
        { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: TINY_PNG_BASE64 }, detail: 'auto', width: 1, height: 1 },
      ],
      signal: new AbortController().signal,
    })) {
      clock += 1_000
    }

    const warmToolImages = sampledRequests.at(-1)!.messages
      .filter((msg) => msg.role === 'tool')
      .flatMap((msg) => msg.content.filter((part) => part.type === 'image'))
    expect(warmToolImages).toHaveLength(8)

    clock += COLD_CACHE_TOOL_IMAGE_IDLE_MS + 5_000
    turnStepsRemaining = 0
    const turn2Events = []
    for await (const event of runtime.runTurn({ sessionId: 'sess-cu', message: [text('What happened next?')], signal: new AbortController().signal })) {
      turn2Events.push(event)
      clock += 500
    }
    expect(turn2Events.map((event) => event.type)).toContain('turn_completed')

    const coldTurnRequest = sampledRequests.at(-1)!
    const toolMessages = coldTurnRequest.messages.filter((msg) => msg.role === 'tool')
    expect(toolMessages).toHaveLength(8)
    expect(toolMessages[0]!.content).toEqual([
      text('snapshot=s1 structured_uia_ok'),
      text('[Earlier tool image omitted from active model context; structured tool text retained.]'),
    ])
    expect(toolMessages[1]!.content).toEqual([
      text('snapshot=s2 structured_uia_ok'),
      text('[Earlier tool image omitted from active model context; structured tool text retained.]'),
    ])
    for (let idx = 2; idx < 8; idx += 1) {
      expect(toolMessages[idx]!.content.some((part) => part.type === 'image')).toBe(true)
    }
    expect(coldTurnRequest.messages.find((msg) => msg.role === 'user')!.content.some((part) => part.type === 'image')).toBe(true)

    const savedSnapshot = (await runtime.getSession('sess-cu'))!
    expect(savedSnapshot.messages.filter((msg) => msg.role === 'tool').flatMap((msg) => msg.content.filter((part) => part.type === 'image'))).toHaveLength(8)
    expect(() => projectModelMessages({ ...savedSnapshot, messages: savedSnapshot.messages.slice(0, 2) }, DEFAULT_HARNESS_CONFIG)).not.toThrow()

    const start = sampledRequests.length
    callsPerStep = 5
    turnStepsRemaining = 3
    for await (const _event of runtime.runTurn({ sessionId: 'sess-cu', message: [text('Continue')], inputCapacityTokens: 1_000_000 })) {
      clock++
    }
    const samples = sampledRequests.slice(start)
    expect(samples).toHaveLength(4)
    for (const [index, request] of samples.entries()) {
      expect(request.messages.filter(msg => msg.role === 'tool' && msg.content.some(part => part.type === 'image'))).toHaveLength(6 + callsPerStep * index)
      if (index > 0) {
        const previous = samples[index - 1]!.messages
        expect(request.messages.slice(0, previous.length)).toEqual(previous)
      }
    }
    const after = (await runtime.getSession('sess-cu'))!
    expect(after.messages.filter(msg => msg.role === 'tool' && msg.content.some(part => part.type === 'image'))).toHaveLength(23)
    expect(after.metadata?.toolResultImageEvictionV1).toEqual(savedSnapshot.metadata?.toolResultImageEvictionV1)
    expect(after.metadata?.toolResultImageEvictionV1).toMatchObject({ imageBindings: expect.any(Array) })
    expect(after.metadata?.toolResultImageEvictionV1).not.toHaveProperty('sourceMessageIds')
  })

  it('evicts stale tool screenshots before invoking LLM compaction when image eviction drops below compactAt', async () => {
    let clock = 2_000_000
    let compactorCalled = 0
    let step = 0
    const heavyScreenshotTool: HarnessTool = {
      name: 'observe',
      description: 'Observe',
      inputSchema: { type: 'object', properties: {} },
      async execute() {
        step += 1
        return {
          status: 'completed',
          content: [
            text(`obs-${step}`),
            { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: TINY_PNG_BASE64 }, detail: 'original', width: 1, height: 1 },
          ],
        }
      },
    }
    let remainingCalls = 4
    const model: HarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream() {
        if (remainingCalls > 0) {
          const idx = remainingCalls--
          yield { type: 'tool_call', call: { id: `c-${idx}`, name: 'observe', arguments: {}, argumentsJson: '{}' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: 'Completed without LLM compaction.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const runtime = createHarnessCore({
      model,
      storage: createInMemoryHarnessStorage(),
      tools: [heavyScreenshotTool],
      compactor: { async compact() { compactorCalled += 1; return { summary: [text('summary')] } } },
      config: { context: { imageTokenEstimate: 3_000, minimumMessagesBeforeCompaction: 2, retainRecentMessages: 2 } },
      runtimeServices: { now: () => (clock += 500), createId: (kind) => `${kind}-${clock}`, sleep: async () => {} },
    })

    const events = await collectEvents(runtime.runTurn({
      sessionId: 'sess-budget',
      message: [text('Run desktop steps')],
      inputCapacityTokens: 12_000,
      autoCompactTriggerTokens: 9_500,
      signal: new AbortController().signal,
    }))

    expect(step).toBe(4)
    expect(events.map(event => event.type)).toContain('turn_completed')
    expect(compactorCalled).toBe(0)
    const budgetSession = (await runtime.getSession('sess-budget'))!
    const projected = projectModelMessages(budgetSession, DEFAULT_HARNESS_CONFIG)
    expect(projected.filter(message => message.role === 'tool' && message.content.some(part => part.type === 'image'))
      .map(message => message.content[0])).toEqual([text('obs-3'), text('obs-4')])
    expect(budgetSession.messages.filter(message => message.role === 'tool' && message.content.some(part => part.type === 'image'))).toHaveLength(4)
  })

  it('aligns toolResultImageEvictionV1 across compactSession so previously evicted screenshots never inflate estimatedAfter (P1-16)', async () => {
    let clock = 5_000_000
    let callNum = 0
    const screenshotTool: HarnessTool = {
      name: 'observe',
      description: 'Observe',
      inputSchema: { type: 'object', properties: {} },
      async execute() {
        callNum += 1
        return {
          status: 'completed',
          content: [
            text(`detailed-observation-${callNum}-${'x'.repeat(240)}`),
            { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: TINY_PNG_BASE64 }, detail: 'high', width: 1, height: 1 },
          ],
        }
      },
    }

    let stepCallsRemaining = 0
    const model: HarnessModel = {
      capabilities: { toolCalls: true, reasoning: false },
      async *stream() {
        if (stepCallsRemaining > 0) {
          const idx = stepCallsRemaining--
          yield { type: 'tool_call', call: { id: `img-${clock}-${idx}`, name: 'observe', arguments: {}, argumentsJson: '{}' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: 'Step finished.' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }

    const runtime = createHarnessCore({
      model,
      storage: createInMemoryHarnessStorage(),
      tools: [screenshotTool],
      compactor: { async compact() { return { summary: [text('Brief summary.')] } } },
      config: {
        toolLoop: { maxToolResultImages: 1 },
        context: { imageTokenEstimate: 10_000, minimumMessagesBeforeCompaction: 2, retainRecentMessages: 4 },
      },
      runtimeServices: { now: () => (clock += 500), createId: (kind) => `${kind}-${clock}`, sleep: async () => {} },
    })

    stepCallsRemaining = 7
    await collectEvents(runtime.runTurn({ sessionId: 'sess-p1-16', message: [text('Turn 1')], signal: new AbortController().signal }))

    clock += COLD_CACHE_TOOL_IMAGE_IDLE_MS + 10_000
    stepCallsRemaining = 2
    await collectEvents(runtime.runTurn({
      sessionId: 'sess-p1-16',
      message: [text('Turn 2')],
      inputCapacityTokens: 200_000,
      autoCompactTriggerTokens: 180_000,
      signal: new AbortController().signal,
    }))

    expect((await runtime.getSession('sess-p1-16'))?.metadata?.toolResultImageEvictionV1).toBeDefined()
    const outcome = await runtime.compactSession({ sessionId: 'sess-p1-16', signal: new AbortController().signal })
    expect(outcome.status).toBe('compacted')
    if (outcome.status === 'compacted') {
      expect(outcome.checkpoint!.estimatedTokensAfter).toBeLessThan(outcome.checkpoint!.estimatedTokensBefore)
    }
  })
})
