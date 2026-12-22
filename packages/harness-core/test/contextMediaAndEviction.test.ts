// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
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

  it('budgets user images newest first, carries references once and summarizes complete visual tool groups', async () => {
    const reference = (index: number) => image(`ref-${index}.png`, TINY_PNG_BASE64)
    const observe = (index: number) => [
      persistedMessage(`act-${index}`, 'assistant', '', { toolCalls: [
        { id: `obs-${index}`, name: 'observe', arguments: {}, argumentsJson: '{}' },
      ] }),
      persistedMessage(`shot-${index}`, 'tool', '', {
        toolResult: { callId: `obs-${index}`, toolName: 'observe', status: 'completed', isError: false },
        content: [text('desktop'), image(`shot-${index}.png`, TINY_PNG_BASE64)],
      }),
    ]
    const messages = [
      persistedMessage('references', 'user', '', { content: [text('Design'), ...Array.from({ length: 7 }, (_, i) => reference(i))] }),
      persistedMessage('private', 'user', '', { modelVisibility: 'history_only', content: [text('hidden'), reference(99)] }),
      ...Array.from({ length: 20 }, (_, i) => observe(i)).flat(),
      persistedMessage('background', 'user', 'White background. No gradient.'),
      ...Array.from({ length: 20 }, (_, i) => observe(i + 20)).flat(),
      persistedMessage('logo', 'user', 'Keep the original logo.'),
      ...Array.from({ length: 20 }, (_, i) => observe(i + 40)).flat(),
      persistedMessage('new', 'user', 'continue'),
    ]
    const config = resolveHarnessConfig()
    const offers: HarnessCompactionRequest[] = []
    const compact = async (session: ReturnType<typeof persistedSession>, id: string) => {
      const plan = await planHarnessContextCompaction({
        session, config, context: [], definitions: [], signal: new AbortController().signal,
        settings: { inputCapacityTokens: 1_000_000, autoCompactTriggerTokens: 50_000 },
        inputTokenEstimator: {
          estimateInputTokens: ({ messages }) => messages.length + imageNames(messages).length * 10_000,
          estimateTextTokens: value => value.length,
        },
        compactor: { async compact(request) { offers.push(request); return { summary: [text('Design status')] } } },
        createId: () => id, now: () => 10_000,
      })
      return plan.checkpoint!
    }
    const session = persistedSession('image-budget', messages)
    const originals = ['Design', 'White background. No gradient.', 'Keep the original logo.']
    const originalText = (history: readonly HarnessModelMessage[]) => history.flatMap(m =>
      m.content.flatMap(p => p.type === 'text' && [...originals, 'hidden', 'continue'].includes(p.text) ? [p.text] : []))
    const first = await compact(session, 'cp-1')
    expect(first.sourceMessageCount).toBe(messages.length - 1)
    expect(imageNames(offers[0]!.messages)).toHaveLength(67)
    expect(offers[0]!.messages.filter(m => m.role === 'tool')).toHaveLength(60)
    expect(JSON.stringify(first)).not.toContain(TINY_PNG_BASE64)
    expect(JSON.stringify(first)).not.toContain('Keep the original logo.')
    expect(first.metadata?.retainedUserTextV1).toEqual(['references', 'background', 'logo'])
    const kept = [1, 2, 3, 4, 5, 6].map(i => reference(i).name!)
    const projected = projectModelMessages({ ...session, contextCheckpoints: [first] }, config)
    expect(imageNames(projected)).toEqual(kept)
    expect(originalText(projected)).toEqual([...originals, 'continue'])
    expect(projected.map(m => m.role)).toEqual(['user', 'user'])
    expect(projected[0]!.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining('历史用户原文') }))
    expect(projected[1]!.content).toEqual([text('continue')])
    expect(projected[0]!.content).toContainEqual(expect.objectContaining({ text: expect.stringContaining('原消息第 2 张图') }))

    const next = persistedSession(session.id, [
      ...messages, persistedMessage('extra', 'user', '', { content: [reference(7)] }), ...observe(60),
      persistedMessage('last', 'user', 'continue'),
    ], [first])
    const second = await compact(next, 'cp-2')
    expect(imageNames(offers[1]!.messages)).toEqual([...kept, 'ref-7.png', 'shot-60.png'])
    expect(originalText(offers[1]!.messages)).toEqual([...originals, 'continue'])
    const twice = projectModelMessages({ ...next, contextCheckpoints: [first, second] }, config)
    expect(imageNames(twice)).toEqual([...kept.slice(1), 'ref-7.png'])
    expect(originalText(twice)).toEqual([...originals, 'continue', 'continue'])
    expect(originalText(twice.slice(0, 1))).toEqual([...originals, 'continue'])
    const reset = { ...second, id: 'reset', summary: [], metadata: {} }
    const fresh = projectModelMessages({ ...next, contextCheckpoints: [first, second, reset] }, config)
    expect(imageNames(fresh)).toEqual([])
    expect(originalText(fresh)).toEqual(['continue'])
  })

  it.each([
    { budget: 21, expected: [] },
    { budget: 23, expected: ['update'] },
    { budget: 25, expected: ['goal', 'update'] },
    { budget: 29, expected: ['goal', 'long', 'update'] },
  ])('reserves images and whole admitted user messages in a shared $budget-token budget', async ({ budget, expected }) => {
    const observation = (id: string) => [
      persistedMessage('call-' + id, 'assistant', '', {
        content: [],
        toolCalls: [{ id, name: 'observe', arguments: {}, argumentsJson: '{}' }],
      }),
      persistedMessage('result-' + id, 'tool', '', {
        toolResult: { callId: id, toolName: 'observe', status: 'completed', isError: false },
        content: [image(id, TINY_PNG_BASE64)],
      }),
    ]
    const session = {
      ...persistedSession('priorities', [
        persistedMessage('goal', 'user', '', { content: [text('superseded draft'), image('reference', TINY_PNG_BASE64)] }),
        ...observation('first'),
        persistedMessage('long', 'user', '', { content: [text('part one'), text('part two')] }),
        persistedMessage('update', 'user', 'keep the logo'),
        ...observation('middle'), ...observation('latest'),
      ]),
      metadata: { reusedInputTextV1: { goal: { 0: 'admitted goal' } } },
    }
    const config = resolveHarnessConfig({ context: { retainRecentTokens: budget } })
    const { checkpoint } = await planHarnessContextCompaction({
      session, config, context: [], definitions: [], signal: new AbortController().signal,
      settings: { inputCapacityTokens: 1000, autoCompactTriggerTokens: 1 },
      inputTokenEstimator: {
        // Latest tool pair costs 10, the labeled reference costs 11. Each
        // historical text part and its source label cost another two tokens.
        estimateInputTokens: ({ messages }) => messages.flatMap(m => m.content)
          .reduce((total, part) => total + (part.type === 'image' ? 10 : 1), 0),
        estimateTextTokens: () => 1,
      },
      compactor: { async compact() { return { summary: [text('summary')] } } },
      createId: () => 'cp', now: () => 100,
    })
    expect(checkpoint!.metadata?.retainedUserTextV1 ?? []).toEqual(expected)
    const projected = projectModelMessages({ ...session, contextCheckpoints: [checkpoint!] }, config)
    expect(projected.map(m => m.role)).toEqual(['user', 'assistant', 'tool'])
    expect(projected[1]!.toolCalls?.[0]?.id).toBe('latest')
    expect(projected[2]!.toolResult?.callId).toBe('latest')
    expect(imageNames(projected)).toEqual(['reference', 'latest'])
    const content = projected[0]!.content
    expect(content).not.toContainEqual(text('superseded draft'))
    expect(content.filter(part => part.type === 'text' && !part.text.trim().startsWith('['))).toEqual([
      text('summary'),
      ...(expected.includes('goal') ? [text('admitted goal')] : []),
      ...(expected.includes('long') ? [text('part one'), text('part two')] : []),
      ...(expected.includes('update') ? [text('keep the logo')] : []),
    ])
  })

  it('references only the portion actually summarized after an overflow and keeps the remaining request live once', async () => {
    const before = persistedMessage('design', 'user', 'Build a landing page.')
    const correction = persistedMessage('tone', 'user', 'Use white instead of blue.')
    const observe = (id: string) => [
      persistedMessage('call-' + id, 'assistant', '', {
        toolCalls: [{ id, name: 'observe', arguments: {}, argumentsJson: '{}' }],
      }),
      persistedMessage('result-' + id, 'tool', '', {
        toolResult: { callId: id, toolName: 'observe', isError: false, status: 'completed' },
        content: [image(id, TINY_PNG_BASE64)],
      }),
    ]
    const session = persistedSession('partial', [
      before, ...observe('first'), correction, ...observe('second'), persistedMessage('now', 'user', 'Next'),
    ])
    const config = resolveHarnessConfig()
    const { checkpoint } = await planHarnessContextCompaction({
      session, config, context: [], definitions: [], signal: new AbortController().signal,
      settings: { inputCapacityTokens: 100_000, autoCompactTriggerTokens: 1 },
      inputTokenEstimator: APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR,
      compactor: { async compact() {
        return { summary: [text('progress')], coveredSourceMessageCount: 3, reducedAfterProviderOverflow: true }
      } },
      createId: () => 'partial-cp', now: () => 100,
    })
    expect(checkpoint!.metadata?.retainedUserTextV1).toEqual(['design'])
    const replay = projectModelMessages({ ...session, contextCheckpoints: [checkpoint!] }, config)
    expect(replay[0]!.content).toContainEqual(before.content[0])
    expect(replay[0]!.content).not.toContainEqual(correction.content[0])
    expect(replay[1]!.content).toEqual(correction.content)
    expect(imageNames(replay)).toEqual(['second'])
    const edited = projectModelMessages({
      ...session, messages: [persistedMessage('changed', 'user', 'New task'), ...session.messages.slice(1)],
      contextCheckpoints: [checkpoint!],
    }, config)
    expect(edited[0]!.content).toEqual([text('New task')])
    expect(edited.flatMap(m => m.content)).not.toContainEqual(before.content[0])
  })

  it('offers a carried picture only once on manual overflow and ignores reserved metadata from the summarizer', async () => {
    const session = persistedSession('rolling', [
      persistedMessage('original', 'user', '', { content: [image('design.png', TINY_PNG_BASE64)] }),
      persistedMessage('answer', 'assistant', 'status'),
      persistedMessage('latest', 'user', 'next'),
    ], [{
      id: 'prior', createdAt: 10, sourceMessageCount: 1, sourceMessageIds: ['original'],
      metadata: { retainedUserImagesV1: [['original', 0]] },
      summary: [text('status')], estimatedTokensBefore: 5_000, estimatedTokensAfter: 2_000,
    }])
    const offers: string[][] = []
    const config = resolveHarnessConfig()
    const plan = await planHarnessContextCompaction({
      session, config, context: [], definitions: [], mode: 'manual', settings: {},
      signal: new AbortController().signal, createId: () => 'new', now: () => 100,
      inputTokenEstimator: APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR,
      compactor: { async compact(request) {
        offers.push(imageNames(request.messages))
        return {
          summary: [text('status')],
          metadata: { retainedUserImagesV1: [['original', 0]], retainedUserTextV1: ['latest'] },
          ...(offers.length === 1 ? { coveredSourceMessageCount: 0, reducedAfterProviderOverflow: true as const } : {}),
        }
      } },
    })
    expect(offers).toEqual([['design.png'], [], []])
    expect(plan.checkpoint!.sourceMessageCount).toBe(3)
    expect(plan.checkpoint!.metadata).not.toHaveProperty('retainedUserImagesV1')
    expect(plan.checkpoint!.metadata).not.toHaveProperty('retainedUserTextV1')
    expect(imageNames(projectModelMessages({ ...session, contextCheckpoints: [plan.checkpoint!] }, config))).toEqual([])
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

  it('summarizes the prior visual history at the configured trigger', async () => {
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

  it.each(['complete', 'incomplete', 'failed', 'cancelled'] as const)('keeps previously compacted image bodies cold at %s publication', async outcome => {
    const { session: original, reads, image } = imageHistory()
    const metadata = { toolResultImageEvictionV1: {
      sourceMessageCount: 7, updatedAt: original.updatedAt, imageBindings: [[2, 'r0'], [4, 'r1'], [6, 'r2']],
    } }
    const session = decodeHarnessDeferredSessionSnapshot({ ...original, metadata })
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

  it.each(['manual', 'provider_overflow'] as const)('offers all covered tool images for %s compaction', async mode => {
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
    expect(reads).toContain('r0')
    const source = compact.mock.calls[0]![0].messages
    expect(source.filter(message => message.toolResult && message.content.some(part => part.type === 'image'))).toHaveLength(9)
    expect(session.messages.find(message => message.id === 'r0')!.content).toContainEqual(image)
  })
})

describe('visual history compaction', () => {
  it('uses one summary at the trigger and allows later manual compaction', async () => {
    const frames: (readonly HarnessModelMessage[])[] = []
    const compact = vi.fn(async (_request: HarnessCompactionRequest) => ({ summary: [text('Earlier work')] }))
    const runtime = createHarnessCore({
      planningInputTokenEstimator: {
        // Two captures reach 244,799. The third crosses the threshold.
        estimateInputTokens: ({ messages }) => 17_000 + messages.reduce((total, m) =>
          total + m.content.reduce((sum, p) => sum + (p.type === 'image' ? 2_500
            : p.type === 'text' && p.text === 'old history' ? 222_799 : 0), 0), 0),
        estimateTextTokens: value => value.length,
      },
      compactor: { compact },
      tools: [{
        name: 'observe', inputSchema: { type: 'object', properties: {} },
        execute: () => ({ status: 'completed', content: [
          { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: TINY_PNG_BASE64 } },
        ] }),
      }],
      model: { async *stream(request) {
        if (request.turnId === 'sequence') {
          frames.push(request.messages)
          if (frames.length <= 3) {
            yield { type: 'tool_call', call: { id: 'obs-' + frames.length, name: 'observe', arguments: {}, argumentsJson: '{}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
            return
          }
        }
        yield { type: 'text_delta', delta: 'done' }
        yield { type: 'done', finishReason: 'stop' }
      } },
    })
    const settings = { sessionId: 'keep-reduced-context', inputCapacityTokens: 258_400, autoCompactTriggerTokens: 244_800 }
    await collectEvents(runtime.runTurn({ ...settings, message: [text('old history')] }))
    const events = await collectEvents(runtime.runTurn({ ...settings, turnId: 'sequence', message: [text('continue')] }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(compact).toHaveBeenCalledOnce()
    expect(events.filter(e => e.type === 'context_compacted')).toHaveLength(1)
    expect(frames).toHaveLength(4)
    expect(compact.mock.calls[0]![0].messages.filter(m => m.role === 'tool').map(m => m.content[0]?.type)).toEqual(['image', 'image'])
    expect(frames[3]!.filter(m => m.role === 'tool').map(m => m.toolResult?.callId)).toEqual(['obs-3'])
    const manual = await runtime.compactSession({ ...settings, signal: new AbortController().signal })
    expect(manual).toMatchObject({
      status: 'compacted',
      checkpoint: { estimatedTokensBefore: 19_500, estimatedTokensAfter: 17_000 },
    })
    expect(compact).toHaveBeenCalledTimes(2)
  })

  it('preserves the entire tool and user image prefix across idle turns until compaction is needed', async () => {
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

    const previousPrefix = sampledRequests.at(-1)!.messages
    clock += 5 * 60_000
    turnStepsRemaining = 0
    const turn2Events = []
    for await (const event of runtime.runTurn({ sessionId: 'sess-cu', message: [text('What happened next?')], signal: new AbortController().signal })) {
      turn2Events.push(event)
      clock += 500
    }
    expect(turn2Events.map((event) => event.type)).toContain('turn_completed')

    const resumed = sampledRequests.at(-1)!.messages
    expect(resumed.slice(0, previousPrefix.length)).toEqual(previousPrefix)
    expect(resumed.find(msg => msg.role === 'user')!.content.some(part => part.type === 'image')).toBe(true)

    const savedSnapshot = (await runtime.getSession('sess-cu'))!
    expect(savedSnapshot.messages.filter((msg) => msg.role === 'tool').flatMap((msg) => msg.content.filter((part) => part.type === 'image'))).toHaveLength(8)
    expect(savedSnapshot.metadata?.toolResultImageEvictionV1).toBeUndefined()

    const start = sampledRequests.length
    clock += 24 * 60 * 60_000
    callsPerStep = 5
    turnStepsRemaining = 3
    for await (const _event of runtime.runTurn({ sessionId: 'sess-cu', message: [text('Continue')], inputCapacityTokens: 1_000_000 })) {
      clock++
    }
    const samples = sampledRequests.slice(start)
    expect(samples).toHaveLength(4)
    expect(samples[0]!.messages.slice(0, resumed.length)).toEqual(resumed)
    for (const [index, request] of samples.entries()) {
      expect(request.messages.filter(msg => msg.role === 'tool' && msg.content.some(part => part.type === 'image'))).toHaveLength(8 + callsPerStep * index)
      if (index > 0) {
        const previous = samples[index - 1]!.messages
        expect(request.messages.slice(0, previous.length)).toEqual(previous)
      }
    }
    const after = (await runtime.getSession('sess-cu'))!
    expect(after.messages.filter(msg => msg.role === 'tool' && msg.content.some(part => part.type === 'image'))).toHaveLength(23)
    expect(after.metadata?.toolResultImageEvictionV1).toBeUndefined()
  })

  it.each([11_600, 9_500])('summarizes complete actions once at %i without generating eviction receipts', async trigger => {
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
        yield { type: 'text_delta', delta: 'Completed.' }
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
      autoCompactTriggerTokens: trigger,
      signal: new AbortController().signal,
    }))

    expect(step).toBe(4)
    expect(events.map(event => event.type)).toContain('turn_completed')
    expect(compactorCalled).toBe(1)
    expect(events.some(event => event.type === 'context_compacted')).toBe(true)
    const budgetSession = (await runtime.getSession('sess-budget'))!
    expect(budgetSession.metadata?.toolResultImageEvictionV1).toBeUndefined()
    expect(() => projectModelMessages({ ...budgetSession, messages: budgetSession.messages.slice(0, 2) }, DEFAULT_HARNESS_CONFIG)).not.toThrow()
    const projected = projectModelMessages(budgetSession, DEFAULT_HARNESS_CONFIG)
    expect(projected.filter(message => message.role === 'tool' && message.content.some(part => part.type === 'image'))
      .map(message => message.content[0])).toEqual(trigger === 9_500 ? [text('obs-3'), text('obs-4')] : [text('obs-4')])
    expect(budgetSession.messages.filter(message => message.role === 'tool' && message.content.some(part => part.type === 'image'))).toHaveLength(4)
  })

  it('keeps manual compaction estimates consistent with the previous automatic checkpoint', async () => {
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

    stepCallsRemaining = 2
    await collectEvents(runtime.runTurn({
      sessionId: 'sess-p1-16',
      message: [text('Turn 2')],
      inputCapacityTokens: 200_000,
      autoCompactTriggerTokens: 85_000,
      signal: new AbortController().signal,
    }))

    expect((await runtime.getSession('sess-p1-16'))?.metadata?.toolResultImageEvictionV1).toBeUndefined()
    const outcome = await runtime.compactSession({ sessionId: 'sess-p1-16', signal: new AbortController().signal })
    expect(outcome.status).toBe('compacted')
    if (outcome.status === 'compacted') {
      expect(outcome.checkpoint!.estimatedTokensAfter).toBeLessThan(outcome.checkpoint!.estimatedTokensBefore)
    }
  })
})
