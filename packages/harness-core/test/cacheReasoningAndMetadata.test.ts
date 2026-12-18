// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'
import { createModelCacheHint } from '../src/cache.js'
import { projectModelMessages } from '../src/context.js'
import { resolveHarnessConfig } from '../src/defaultConfig.js'
import {
  createHarnessCore,
  createInMemoryHarnessStorage,
  createModelHarnessCompactor,
  type HarnessCompactionRequest,
  type HarnessCompactor,
  type HarnessEvent,
  type HarnessHostedToolDescriptor,
  type HarnessMessage,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessReasoningEffort,
  type HarnessReasoningOptions,
  type HarnessReasoningSummary,
  type HarnessTool,
  type JsonObject,
} from '../src/index.js'
import { APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR } from './support/inputTokenEstimatorFixture.js'
import {
  collectEvents,
  createApproxHarnessCore,
  eventTypes,
  persistedSession,
  scriptedModel,
  text,
} from './support/harnessTestHelpers.js'

describe('stable prompt cache hints', () => {
  it('keeps the current user turn outside the stable prefix and changes on prompt changes', () => {
    const first = createModelCacheHint({
      systemPrompt: 'Be useful.',
      messages: [
        { role: 'user', content: [text('first')] },
        { role: 'assistant', content: [text('answer')] },
        { role: 'user', content: [text('second')] },
      ],
      tools: [],
    })
    const changedTail = createModelCacheHint({
      systemPrompt: 'Be useful.',
      messages: [
        { role: 'user', content: [text('first')] },
        { role: 'assistant', content: [text('answer')] },
        { role: 'user', content: [text('different second')] },
      ],
      tools: [],
    })
    expect(first.stablePrefixMessageCount).toBe(2)
    expect(changedTail.key).toBe(first.key)

    const input = { messages: [{ role: 'user' as const, content: [text('hello')] }], tools: [] }
    expect(createModelCacheHint({ ...input, systemPrompt: 'A' }).key).not.toBe(
      createModelCacheHint({ ...input, systemPrompt: 'B' }).key,
    )
  })

  it('keeps one session cache identity stable while its visible prefix changes', () => {
    const first = createModelCacheHint({
      cacheIdentity: 'session-cache-identity',
      systemPrompt: 'First prompt projection.',
      messages: [
        { role: 'user', content: [text('first')] },
        { role: 'assistant', content: [text('answer')] },
        { role: 'user', content: [text('second')] },
      ],
      tools: [],
    })
    const rewrittenPrefix = createModelCacheHint({
      cacheIdentity: 'session-cache-identity',
      systemPrompt: 'A changed projection must not change the session identity.',
      messages: [
        { role: 'user', content: [text('checkpoint summary')] },
        { role: 'user', content: [text('continue')] },
      ],
      tools: [{ name: 'lookup', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
    })
    const otherSession = createModelCacheHint({
      cacheIdentity: 'another-session',
      systemPrompt: 'First prompt projection.',
      messages: [
        { role: 'user', content: [text('first')] },
        { role: 'assistant', content: [text('answer')] },
        { role: 'user', content: [text('second')] },
      ],
      tools: [],
    })

    expect(rewrittenPrefix.key).toBe(first.key)
    expect(otherSession.key).not.toBe(first.key)
    expect(first.key).toMatch(/^harness:v1:[a-f0-9]{16}$/u)
    expect(first.key).not.toContain('session-cache-identity')
  })

  it('does not rewrite the stable prefix when current-turn tool results grow', () => {
    const call = (id: string): HarnessMessage => ({
      id: `assistant-${id}`,
      role: 'assistant',
      content: [],
      createdAt: 1,
      toolCalls: [{ id, name: 'lookup', arguments: {}, argumentsJson: '{}' }],
    })
    const result = (id: string, value: string): HarnessMessage => ({
      id: `result-${id}`,
      role: 'tool',
      content: [text(value)],
      createdAt: 1,
      toolResult: { callId: id, toolName: 'lookup', status: 'completed', isError: false },
    })
    const priorTurn: readonly HarnessMessage[] = [
      { id: 'u1', role: 'user', content: [text('first')], createdAt: 1 },
      call('old'),
      result('old', 'old-result-with-a-long-tail-error'),
      { id: 'a1', role: 'assistant', content: [text('done')], createdAt: 1 },
      { id: 'u2', role: 'user', content: [text('continue')], createdAt: 1 },
    ]
    const config = resolveHarnessConfig()
    const firstMessages = projectModelMessages(persistedSession('cache-tool-history', [...priorTurn, call('current-1'), result('current-1', 'one')]), config)
    const secondMessages = projectModelMessages(
      persistedSession('cache-tool-history', [...priorTurn, call('current-1'), result('current-1', 'one'), call('current-2'), result('current-2', 'two')]),
      config,
    )

    const first = createModelCacheHint({ messages: firstMessages, tools: [] })
    const second = createModelCacheHint({ messages: secondMessages, tools: [] })
    expect(first.stablePrefixMessageCount).toBe(4)
    expect(second.stablePrefixMessageCount).toBe(4)
    expect(second.key).toBe(first.key)
    expect(firstMessages.slice(0, 4)).toEqual(secondMessages.slice(0, 4))
  })
})

describe('Harness cache request observations', () => {
  const answer = (value = 'Completed.'): readonly HarnessModelEvent[] => [
    { type: 'text_delta', delta: value },
    { type: 'done', finishReason: 'stop' },
  ]

  async function collectModelStarts(events: AsyncIterable<HarnessEvent>) {
    const collected = await collectEvents(events)
    expect(collected.at(-1), JSON.stringify(collected.at(-1))).toMatchObject({ type: 'turn_completed' })
    return collected.filter((event) => event.type === 'model_started')
  }

  it('recovers the system cache boundary with its prompt and clears it when the prompt is replaced', async () => {
    const storage = createInMemoryHarnessStorage()
    const requests: HarnessModelRequest[] = []
    const model: HarnessModel = { async *stream(request) { requests.push(request); yield* answer() } }
    const core = createHarnessCore({ model, storage })
    const systemPrompt = 'Stable 🌏\n\nDynamic workspace'
    const systemPromptCachePrefixLength = 'Stable 🌏'.length
    await collectModelStarts(core.runTurn({ sessionId: 'prefix', message: [text('One')], systemPrompt, systemPromptCachePrefixLength }))
    const recovered = createHarnessCore({ model, storage })
    await recovered.recoverSession('prefix')
    await collectModelStarts(recovered.runTurn({ sessionId: 'prefix', message: [text('Two')] }))
    expect(requests.slice(0, 2)).toMatchObject([
      { systemPrompt, systemPromptCachePrefixLength },
      { systemPrompt, systemPromptCachePrefixLength },
    ])
    await collectModelStarts(recovered.runTurn({ sessionId: 'prefix', message: [text('Three')], systemPrompt: 'Different prompt' }))
    expect(requests[2]).not.toHaveProperty('systemPromptCachePrefixLength')
    expect(await storage.load('prefix')).not.toHaveProperty('systemPromptCachePrefixLength')
    await collectModelStarts(recovered.runTurn({ sessionId: 'prefix', message: [text('Four')], systemPrompt: 'Only dynamic', systemPromptCachePrefixLength: 0 }))
    expect(requests[3]?.systemPromptCachePrefixLength).toBe(0)
  })

  it('distinguishes session start, tool continuation, later turns, retries, and post-compaction requests across recovery', async () => {
    const storage = createInMemoryHarnessStorage()
    const tool: HarnessTool = {
      name: 'inspect',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async execute() { return { status: 'completed', content: [text('Observed.')] } },
    }
    const core = createHarnessCore({
      model: scriptedModel([
        [{ type: 'tool_call', call: { id: 'inspect-1', name: 'inspect', arguments: {}, argumentsJson: '{}' } }, { type: 'done', finishReason: 'tool_calls' }],
        answer(),
        answer(),
        answer(),
      ]).model,
      storage,
      tools: [tool],
    })
    expect(await collectModelStarts(core.runTurn({ sessionId: 'one', message: [text('Inspect.')] }))).toMatchObject([
      { requestKind: 'session_start', afterCompaction: false },
      { requestKind: 'continuation', afterCompaction: false },
    ])
    expect(await collectModelStarts(core.runTurn({ sessionId: 'one', message: [text('Continue.')] }))).toMatchObject([
      { requestKind: 'turn_start', afterCompaction: false },
    ])
    const recovered = createHarnessCore({ model: scriptedModel([answer()]).model, storage, tools: [tool] })
    await recovered.recoverSession('one')
    expect(await collectModelStarts(recovered.runTurn({ sessionId: 'one', message: [text('Another question.')] }))).toMatchObject([
      { requestKind: 'turn_start', afterCompaction: false },
    ])

    const retryEvents = await collectModelStarts(createHarnessCore({
      model: scriptedModel([[{ type: 'error', message: 'Temporarily unavailable.', code: 'overloaded', retryable: true }], answer()]).model,
      config: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } },
    }).runTurn({ sessionId: 'retry', message: [text('Try once more.')] }))
    expect(retryEvents).toMatchObject([
      { requestKind: 'session_start', modelTurn: 1, attempt: 1, afterCompaction: false },
      { requestKind: 'retry', modelTurn: 1, attempt: 2, afterCompaction: false },
    ])
    expect(retryEvents[0]?.requestId).not.toBe(retryEvents[1]?.requestId)

    const explicitCore = createHarnessCore({
      model: scriptedModel([
        [{ type: 'done', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'output_interrupted', retryable: true } }],
        [{ type: 'tool_call', call: { id: 'inspect-retry', name: 'inspect', arguments: {}, argumentsJson: '{}' } }, { type: 'done', finishReason: 'tool_calls' }],
        answer(),
      ]).model,
      tools: [tool],
    })
    const input = { sessionId: 'explicit-retry', message: [text('Inspect.')] }
    await collectModelStarts(explicitCore.runTurn(input))
    const checkpoint = (await explicitCore.getSession(input.sessionId))?.turns.at(-1)?.samplingCheckpoint
    expect(checkpoint).toBeDefined()
    expect(await collectModelStarts(explicitCore.runTurn({ ...input, retryOf: checkpoint!.requestId }))).toMatchObject([
      { requestKind: 'retry', modelTurn: 1 },
      { requestKind: 'continuation', modelTurn: 2 },
    ])
  })

  it('marks only the first request after manual compaction and shares cacheIdentity across child and compaction requests', async () => {
    const compactStorage = createInMemoryHarnessStorage()
    const compactOpts = {
      model: scriptedModel([answer('A'.repeat(700)), answer('B'.repeat(700)), answer(), answer()]).model,
      storage: compactStorage,
      compactor: { async compact() { return { summary: [text('Preserve the completed work and pending task.')] } } },
    }
    const core = createApproxHarnessCore(compactOpts)
    await collectModelStarts(core.runTurn({ sessionId: 'compact', message: [text('First task. '.repeat(100))] }))
    await collectModelStarts(core.runTurn({ sessionId: 'compact', message: [text('Second task. '.repeat(100))] }))
    expect((await core.compactSession({ sessionId: 'compact', inputCapacityTokens: 4_000 })).status).toBe('compacted')

    const recovered = createApproxHarnessCore(compactOpts)
    await recovered.recoverSession('compact')
    expect(await collectModelStarts(recovered.runTurn({ sessionId: 'compact', message: [text('Continue after summary.')] }))).toMatchObject([
      { requestKind: 'turn_start', afterCompaction: true },
    ])
    expect(await collectModelStarts(recovered.runTurn({ sessionId: 'compact', message: [text('Continue again.')] }))).toMatchObject([
      { requestKind: 'turn_start', afterCompaction: false },
    ])

    const sharedStorage = createInMemoryHarnessStorage()
    const requests: HarnessModelRequest[] = []
    const sharedModel: HarnessModel = {
      async *stream(request) {
        requests.push(request)
        yield* answer('Summary and answer payload. '.repeat(40))
      },
    }
    const sharedCore = createApproxHarnessCore({
      model: sharedModel,
      storage: sharedStorage,
      compactor: createModelHarnessCompactor(sharedModel),
    })
    await collectModelStarts(sharedCore.runTurn({ sessionId: 'root-session', message: [text('Root prompt. '.repeat(60))] }))
    await collectModelStarts(sharedCore.runTurn({ sessionId: 'child-session-1', cacheIdentity: 'root-session', message: [text('Child prompt. '.repeat(60))] }))
    await collectModelStarts(sharedCore.runTurn({ sessionId: 'child-session-1', cacheIdentity: 'root-session', message: [text('Child follow-up. '.repeat(60))] }))
    expect((await sharedCore.compactSession({ sessionId: 'child-session-1', cacheIdentity: 'root-session', inputCapacityTokens: 4_000 })).status).toBe('compacted')
    expect(requests.length).toBeGreaterThanOrEqual(4)
    const rootCacheKey = requests[0]!.cacheHint.key
    for (const req of requests) expect(req.cacheHint.key).toBe(rootCacheKey)
    const persistedChild = await sharedStorage.load('child-session-1')
    expect(persistedChild?.id).toBe('child-session-1')
    expect(persistedChild).not.toHaveProperty('cacheIdentity')
  })
})

describe('provider-neutral reasoning sampling contract', () => {
  it('projects one detached frozen snapshot across retries and answer model turns', async () => {
    const reasoning: {
      enabled: boolean
      effort: HarnessReasoningEffort
      budgetTokens: number
      summary: HarnessReasoningSummary
    } = { enabled: true, effort: 'high', budgetTokens: 1_237, summary: 'auto' }
    const requests: HarnessModelRequest[] = []
    const model: HarnessModel = {
      capabilities: Object.freeze({ toolCalls: true, reasoning: true }),
      async *stream(request) {
        requests.push(request)
        if (requests.length === 1) {
          reasoning.enabled = false
          reasoning.effort = 'low'
          reasoning.budgetTokens = 1
          reasoning.summary = 'none'
          yield { type: 'error', message: 'retry the unchanged sampling contract', code: 'overloaded', retryable: true }
          return
        }
        if (requests.length === 2) {
          yield { type: 'tool_call', call: { id: 'call-1', name: 'lookup', arguments: {}, argumentsJson: '{}' } }
          yield { type: 'done', finishReason: 'tool_calls' }
          return
        }
        yield { type: 'text_delta', delta: 'done' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const sleeps: number[] = []
    const core = createApproxHarnessCore({
      model,
      tools: [{ name: 'lookup', inputSchema: { type: 'object', additionalProperties: false, properties: {} }, execute: () => ({ status: 'completed', content: [text('looked up')] }) }],
      config: { retry: { maxAttempts: 2, baseDelayMs: 1, maxDelayMs: 1 } },
      runtimeServices: { sleep: async (milliseconds) => { sleeps.push(milliseconds) } },
    })

    const events = await collectEvents(core.runTurn({
      sessionId: 'reasoning-retry-tool-loop',
      message: [text('Use the tool.')],
      systemPrompt: 'Answer concisely.',
      reasoning,
    }))

    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(sleeps).toEqual([1])
    expect(requests).toHaveLength(3)
    const snapshot = requests[0]?.reasoning
    expect(snapshot).toEqual({ enabled: true, effort: 'high', budgetTokens: 1_237, summary: 'auto' })
    expect(Object.isFrozen(snapshot)).toBe(true)
    expect(requests.every((request) => request.reasoning === snapshot && Object.isFrozen(request))).toBe(true)

    const firstRequest = requests[0]!
    expect(firstRequest.cacheHint).toEqual(createModelCacheHint({
      cacheIdentity: firstRequest.sessionId,
      ...(firstRequest.systemPrompt === undefined ? {} : { systemPrompt: firstRequest.systemPrompt }),
      messages: firstRequest.messages,
      tools: firstRequest.tools,
    }))
    expect(JSON.stringify({
      systemPrompt: firstRequest.systemPrompt,
      messages: firstRequest.messages,
      context: firstRequest.context,
      tools: firstRequest.tools,
    })).not.toContain('1237')
    expect('metadata' in firstRequest).toBe(false)
  })

  it('does not change the stable prompt-prefix cache hint or gate on capabilities, and rejects malformed reasoning', async () => {
    async function sample(reasoning?: Readonly<HarnessReasoningOptions>): Promise<HarnessModelRequest> {
      let request: HarnessModelRequest | undefined
      const core = createApproxHarnessCore({
        model: {
          capabilities: Object.freeze({ toolCalls: false, reasoning: false }),
          async *stream(captured) {
            request = captured
            yield { type: 'text_delta', delta: 'answer' }
            yield { type: 'done', finishReason: 'stop' }
          },
        },
      })
      await collectEvents(core.runTurn({
        sessionId: 'reasoning-cache-contract',
        message: [text('same question')],
        systemPrompt: 'same prompt',
        ...(reasoning === undefined ? {} : { reasoning }),
      }))
      if (request === undefined) throw new Error('Expected one model request.')
      return request
    }

    const baseline = await sample()
    const withReasoning = await sample({ enabled: true, effort: 'medium', summary: 'none' })
    const withDetailedSummary = await sample({ enabled: true, effort: 'high', summary: 'detailed' })
    const withConciseSummary = await sample({ enabled: true, effort: 'low', summary: 'concise' })
    const withExplicitUndefined = await sample({ enabled: true, effort: 'medium', budgetTokens: undefined, summary: undefined } as unknown as HarnessReasoningOptions)
    expect(withReasoning.reasoning).toEqual({ enabled: true, effort: 'medium', summary: 'none' })
    expect(withDetailedSummary.reasoning).toEqual({ enabled: true, effort: 'high', summary: 'detailed' })
    expect(withConciseSummary.reasoning).toEqual({ enabled: true, effort: 'low', summary: 'concise' })
    expect(withExplicitUndefined.reasoning).toEqual({ enabled: true, effort: 'medium' })
    expect(withReasoning.cacheHint).toEqual(baseline.cacheHint)
    expect(baseline.reasoning).toBeUndefined()

    let modelCalls = 0
    const rejectCore = createApproxHarnessCore({
      model: { async *stream() { modelCalls += 1; yield { type: 'done', finishReason: 'stop' } } },
    })
    const accessorReasoning = Object.defineProperties({}, {
      enabled: { enumerable: true, get: () => true },
      effort: { enumerable: true, value: 'high' },
    })
    const invalidCases: readonly Readonly<{ label: string; value: unknown }>[] = [
      { label: 'null', value: null },
      { label: 'array', value: [] },
      { label: 'missing enabled', value: { effort: 'high' } },
      { label: 'missing effort', value: { enabled: true } },
      { label: 'non-boolean enabled', value: { enabled: 1, effort: 'high' } },
      { label: 'unknown effort', value: { enabled: true, effort: 'extreme' } },
      { label: 'zero budget', value: { enabled: true, effort: 'high', budgetTokens: 0 } },
      { label: 'fractional budget', value: { enabled: true, effort: 'high', budgetTokens: 1.5 } },
      { label: 'unsafe budget', value: { enabled: true, effort: 'high', budgetTokens: Number.MAX_SAFE_INTEGER + 1 } },
      { label: 'unknown summary', value: { enabled: true, effort: 'high', summary: 'brief' } },
      { label: 'provider field', value: { enabled: true, effort: 'high', thinking: true } },
      { label: 'class instance', value: new (class Reasoning {})() },
      { label: 'accessor', value: accessorReasoning },
    ]
    for (const [index, testCase] of invalidCases.entries()) {
      await expect(collectEvents(rejectCore.runTurn({
        sessionId: `invalid-reasoning-${index}`,
        message: [text(testCase.label)],
        reasoning: testCase.value as HarnessReasoningOptions,
      })), testCase.label).rejects.toThrow()
    }
    expect(modelCalls).toBe(0)
  })
})

describe('hosted tool descriptors', () => {
  const HOSTED: readonly HarnessHostedToolDescriptor[] = Object.freeze([
    Object.freeze({
      capability: 'web.search',
      profileId: 'xai-responses:web_search',
      options: Object.freeze({ searchContextSize: 'low' }),
    }),
  ])

  const lookupTool = (): HarnessTool => ({
    name: 'lookup',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    execute: () => ({ status: 'completed', content: [text('found')] }),
  })

  it('shows inherited Host declarations without admitting them to the child execution lease', async () => {
    const fake = scriptedModel([
      [{ type: 'tool_call', call: { id: 'parent-call', name: 'parent_setting', arguments: {}, argumentsJson: '{}' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', delta: 'Continue within the delegation.' }, { type: 'done', finishReason: 'stop' }],
    ])
    const core = createHarnessCore({ model: fake.model, tools: [lookupTool()] })
    const declarations = [{ name: 'parent_setting', inputSchema: { type: 'object' as const, properties: {} } }]
    const events = await collectEvents(core.runTurn({ sessionId: 'fork', message: [text('Proceed')], forkToolDeclarations: declarations }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(fake.requests.map(request => request.tools)).toEqual([declarations, declarations])
    expect(fake.requests[1]?.messages.at(-1)?.toolResult).toMatchObject({ callId: 'parent-call', status: 'failed' })
    expect(fake.requests.every(request => !request.hostedTools)).toBe(true)
  })

  it('relays the Host selection to answer samplings only and keeps hosted tools out of compaction', async () => {
    const fake = scriptedModel([
      [{ type: 'tool_call', call: { id: 'call-1', name: 'lookup', arguments: {}, argumentsJson: '{}' } }, { type: 'done', finishReason: 'tool_calls' }],
      [{ type: 'text_delta', delta: 'answer' }, { type: 'done', finishReason: 'stop' }],
      [{ type: 'text_delta', delta: 'plain' }, { type: 'done', finishReason: 'stop' }],
    ])
    const core = createHarnessCore({ model: fake.model, tools: [lookupTool()] })
    const events = await collectEvents(core.runTurn({ sessionId: 'hosted', message: [text('search this')], hostedTools: HOSTED }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(fake.requests).toHaveLength(2)
    for (const request of fake.requests) {
      expect(request.hostedTools).toEqual(HOSTED)
      expect(Object.isFrozen(request.hostedTools)).toBe(true)
      expect(request.tools.map((tool) => tool.name)).toEqual(['lookup'])
    }
    await collectEvents(core.runTurn({ sessionId: 'hosted', message: [text('and now?')] }))
    expect(fake.requests).toHaveLength(3)
    expect('hostedTools' in fake.requests[2]!).toBe(false)

    const compactionRequests: HarnessCompactionRequest[] = []
    const compactor: HarnessCompactor = {
      async compact(request) { compactionRequests.push(request); return { summary: [text('summary')] } },
    }
    const compactFake = scriptedModel([
      [{ type: 'text_delta', delta: 'A'.repeat(100) }, { type: 'done', finishReason: 'stop' }],
      [{ type: 'text_delta', delta: 'after compaction' }, { type: 'done', finishReason: 'stop' }],
    ])
    const compactCore = createHarnessCore({
      model: compactFake.model,
      compactor,
      inputTokenEstimator: APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR,
      config: resolveHarnessConfig({
        context: {
          defaultContextWindowTokens: 800,
          reservedOutputTokens: 10,
          compactAtRatio: 0.5,
          compactToRatio: 0.25,
          approximateCharactersPerToken: 1,
          imageTokenEstimate: 16,
          minimumMessagesBeforeCompaction: 2,
          retainRecentMessages: 1,
        },
        retry: { maxAttempts: 1 },
      }),
    })
    await collectEvents(compactCore.runTurn({ sessionId: 'compact', message: [text('Q'.repeat(500))] }))
    const compactEvents = await collectEvents(compactCore.runTurn({
      sessionId: 'compact',
      message: [text('next')],
      hostedTools: HOSTED,
      initialInputTokenEstimate: 100_000,
    }))
    expect(compactEvents.some((event) => event.type === 'context_compacted')).toBe(true)
    expect(compactionRequests).toHaveLength(1)
    expect('hostedTools' in compactionRequests[0]!).toBe(false)
    expect(compactFake.requests.at(-1)?.hostedTools).toEqual(HOSTED)
  })

  it.each([
    ['a non-array', 'web_search'],
    ['a non-object entry', ['web_search']],
    ['a missing profile', [{ capability: 'web.search' }]],
    ['a duplicate profile', [HOSTED[0], HOSTED[0]]],
    ['non-JSON options', [{ capability: 'web.search', profileId: 'p', options: { bad: () => 1 } }]],
  ])('rejects %s before any sampling', async (_name, hostedTools) => {
    const fake = scriptedModel([])
    const core = createHarnessCore({ model: fake.model })
    await expect(collectEvents(core.runTurn({
      sessionId: 'invalid',
      message: [text('hi')],
      hostedTools: hostedTools as never,
    }))).rejects.toThrow(TypeError)
    expect(fake.requests).toHaveLength(0)
  })
})

describe('Harness Core model metadata observations', () => {
  it('preserves paired cache usage denominators and large batched metadata through storage and reload', async () => {
    const writes = { '5m': 0, '1h': 4 }
    const usageEvents = await collectEvents(createHarnessCore({
      model: {
        async *stream() {
          yield { type: 'text_delta', delta: 'done' }
          yield {
            type: 'usage',
            final: true,
            usage: { inputTokens: 15, cachedInputTokens: 6, cacheMeasuredInputTokens: 10, cacheWriteInputTokens: 4, cacheWriteTokensByTtl: writes },
          }
          writes['1h'] = 10
          yield { type: 'done' }
        },
      },
    }).runTurn({ sessionId: 'cache', message: [text('ok')] }))
    const usageEvent = usageEvents.find(entry => entry.type === 'usage')
    expect(usageEvent?.usage).toEqual({
      inputTokens: 15,
      cachedInputTokens: 6,
      cacheMeasuredInputTokens: 10,
      cacheWriteInputTokens: 4,
      cacheWriteTokensByTtl: { '5m': 0, '1h': 4 },
    })
    expect(Object.isFrozen(usageEvent?.usage.cacheWriteTokensByTtl)).toBe(true)

    for (const batchSize of [1, 300]) {
      const entries = Array.from({ length: 300 }, (_, index) => ({ index, title: '引文😀'.repeat(100) }))
      const storage = createInMemoryHarnessStorage()
      const assistantMetadata = { notes: '中'.repeat(70_000) }
      const terminalNotes = '终'.repeat(70_000)
      const model: HarnessModel = {
        async *stream() {
          for (let offset = 0; offset < entries.length; offset += batchSize) {
            yield { type: 'metadata', metadata: { entries: entries.slice(offset, offset + batchSize) } }
          }
          yield { type: 'text_delta', delta: 'Completed.' }
          yield { type: 'done' }
        },
      }
      const core = createHarnessCore({ model, storage })
      const events = await collectEvents(core.runTurn({
        sessionId: 'large-metadata',
        message: [text('Inspect citations.')],
        assistantMetadata,
        resolveTerminalAssistantMetadata: () => ({ terminalNotes }),
      }))
      expect(events.at(-1)?.type).toBe('turn_completed')
      const reloaded = await createHarnessCore({ model, storage }).getSession('large-metadata')
      const assistant = reloaded!.messages.at(-1)!
      expect(assistant.modelMetadata!.flatMap(entry => entry.entries)).toEqual(entries)
      expect(assistant.metadata).toMatchObject({ ...assistantMetadata, terminalNotes })
      expect(Object.isFrozen(assistant.modelMetadata)).toBe(true)
      expect(assistant.content).toEqual([text('Completed.')])
    }
  })

  it('relays detached deeply frozen metadata in stream order and resets non-replay-safe metadata on retry', async () => {
    const mutableMetadata = { provider: { requestId: 'request-1', tokenBuckets: [3, 5] } } satisfies JsonObject
    const core = createHarnessCore({
      model: {
        async *stream() {
          yield { type: 'text_delta', delta: 'before' }
          yield { type: 'metadata', metadata: mutableMetadata }
          mutableMetadata.provider.requestId = 'mutated-after-yield'
          mutableMetadata.provider.tokenBuckets.push(8)
          yield { type: 'reasoning_delta', delta: 'after' }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
    })
    const events = await collectEvents(core.runTurn({ sessionId: 'metadata-order', message: [text('hello')] }))
    expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'text_delta', 'model_metadata', 'reasoning_delta', 'turn_completed'])
    expect(events.map((event) => event.sequence)).toEqual([1, 2, 3, 4, 5, 6])
    const observation = events.find((event) => event.type === 'model_metadata')
    if (observation?.type !== 'model_metadata') throw new Error('Missing model metadata event.')
    expect(observation.metadata).toEqual({ provider: { requestId: 'request-1', tokenBuckets: [3, 5] } })
    expect(Object.isFrozen(observation)).toBe(true)
    expect(Object.isFrozen((observation.metadata.provider as JsonObject).tokenBuckets)).toBe(true)
    const session = await core.getSession('metadata-order')
    expect(session?.messages[1]).toMatchObject({
      role: 'assistant',
      reasoning: 'after',
      finishReason: 'stop',
      modelMetadata: [{ provider: { requestId: 'request-1', tokenBuckets: [3, 5] } }],
    })

    let requests = 0
    const retryCore = createHarnessCore({
      model: {
        async *stream() {
          requests += 1
          yield { type: 'metadata', metadata: {} }
          if (requests === 1) {
            yield { type: 'error', message: 'retryable transport error after observation', code: 'provider_error', retryable: true }
            return
          }
          yield { type: 'text_delta', delta: 'recovered' }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
      runtimeServices: { sleep: async () => {} },
      config: { retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 1 } },
    })
    const retryEvents = await collectEvents(retryCore.runTurn({ sessionId: 'metadata-is-projected', message: [text('hello')] }))
    expect(eventTypes(retryEvents)).toEqual([
      'turn_started', 'model_started', 'model_metadata', 'attempt_reset', 'retry_scheduled', 'model_started', 'model_metadata', 'text_delta', 'turn_completed',
    ])
    expect(requests).toBe(2)
    expect((await retryCore.getSession('metadata-is-projected'))?.messages[1]).toMatchObject({
      role: 'assistant',
      content: [text('recovered')],
      modelMetadata: [{}],
    })
  })

  it.each([
    ['array', []],
    ['non-finite nested number', { nested: { value: Number.NaN } }],
  ])('fails closed on %s model metadata', async (_name, invalidMetadata) => {
    const core = createHarnessCore({
      model: {
        async *stream() {
          yield { type: 'metadata', metadata: invalidMetadata } as HarnessModelEvent
          yield { type: 'done' }
        },
      },
    })
    const events = await collectEvents(core.runTurn({ sessionId: `invalid-metadata-${_name}`, message: [text('hello')] }))
    expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'turn_failed'])
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'invalid_model_metadata' })
  })

  it.each([
    {
      name: 'observation count',
      config: { maxModelMetadataEvents: 1 },
      events: [{ type: 'metadata', metadata: { first: true } }, { type: 'metadata', metadata: { second: true } }] satisfies HarnessModelEvent[],
    },
    {
      name: 'serialized size',
      config: { maxModelMetadataCharacters: 12 },
      events: [{ type: 'metadata', metadata: { value: 'too large' } }] satisfies HarnessModelEvent[],
    },
  ])('fails closed when durable model metadata exceeds the $name bound', async ({ config, events }) => {
    const core = createHarnessCore({
      model: { async *stream() { for (const event of events) yield event; yield { type: 'done' } } },
      config: { transcript: config },
    })
    const observed = await collectEvents(core.runTurn({
      sessionId: `metadata-bound-${config.maxModelMetadataEvents ?? 'size'}`,
      assistantMessageId: 'bounded-assistant',
      message: [text('hello')],
    }))
    expect(observed.at(-1)).toMatchObject({ type: 'turn_failed', code: 'model_metadata_limit_exceeded' })
    const terminal = observed.at(-1)
    if (terminal?.type !== 'turn_failed') throw new Error('Expected failed terminal event.')
    expect(terminal.session.messages.filter((message) => message.role === 'assistant').map(m => m.id)).toEqual(['bounded-assistant'])
  })

  it('fails closed at the reasoning bound and durably keeps only the accepted prefix', async () => {
    const core = createHarnessCore({
      model: {
        async *stream() {
          yield { type: 'reasoning_delta', delta: 'safe' }
          yield { type: 'reasoning_delta', delta: ' overflow' }
          yield { type: 'done' }
        },
      },
      config: { transcript: { maxAssistantReasoningCharacters: 4 } },
    })
    const events = await collectEvents(core.runTurn({
      sessionId: 'reasoning-bound',
      assistantMessageId: 'reasoning-assistant',
      message: [text('hello')],
    }))
    expect(events.at(-1)).toMatchObject({ type: 'turn_failed', code: 'assistant_reasoning_limit_exceeded' })
    expect((await core.getSession('reasoning-bound'))?.messages[1]).toMatchObject({
      id: 'reasoning-assistant',
      reasoning: 'safe',
      content: [],
      metadata: { incomplete: true },
    })
  })
})
