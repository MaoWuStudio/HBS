// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it } from 'vitest'
import {
  createHarnessCore as createBaseHarnessCore,
  createInMemoryHarnessStorage,
  estimateModelContextTokens,
  resolveHarnessConfig,
  type HarnessCompactionRequest,
  type HarnessCompactionResult,
  type HarnessCore,
  type HarnessCoreConfig,
  type HarnessCoreConfigOverrides,
  type HarnessInputTokenEstimator,
  type HarnessMessage,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelMessage,
  type HarnessModelRequest,
  type HarnessRuntimeServices,
  type HarnessSessionSnapshot,
} from '../src/index.js'
import { projectCheckpointSummary } from '../src/context.js'
import { APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR } from './support/inputTokenEstimatorFixture.js'
import {
  collectEvents,
  contentText,
  createApproxHarnessCore,
  deferred,
  deterministicRuntimeServices,
  eventTypes,
  persistedMessage,
  persistedSession,
  requireSession,
  scriptedModel,
  text,
  textModel,
} from './support/harnessTestHelpers.js'

const OLD_QUESTION = 'Q'.repeat(500)
const FIRST_ANSWER = 'A'.repeat(100)
const SECOND_ANSWER = 'B'.repeat(300)

const runtimeServices = (): HarnessRuntimeServices => deterministicRuntimeServices({ startTimestamp: 10_000 })

const messageCountEstimator = (tokensPerMessage: number): HarnessInputTokenEstimator => Object.freeze<HarnessInputTokenEstimator>({
  estimateInputTokens: (input) => Math.max(1, input.messages.length * tokensPerMessage),
  estimateTextTokens: (value) => Math.max(1, value.length),
})

const summaryText = (value: string): string => contentText(projectCheckpointSummary([text(value)]))

const contextOverflow = (estimated: number): HarnessModelEvent => ({
  type: 'error',
  code: 'provider_context_window_exceeded',
  message: `The fixture Provider rejected ${estimated} input tokens.`,
  retryable: false,
  failure: { kind: 'context_window_exceeded' },
})

function compactConfig(
  context: HarnessCoreConfigOverrides['context'] = {},
  toolLoop?: HarnessCoreConfigOverrides['toolLoop'],
): Readonly<HarnessCoreConfig> {
  return resolveHarnessConfig({
    context: {
      defaultContextWindowTokens: 800,
      reservedOutputTokens: 10,
      compactAtRatio: 0.5,
      compactToRatio: 0.25,
      approximateCharactersPerToken: 1,
      imageTokenEstimate: 16,
      minimumMessagesBeforeCompaction: 2,
      retainRecentMessages: 1,
      ...context,
    },
    ...(toolLoop ? { toolLoop } : {}),
    retry: { maxAttempts: 1 },
  })
}

const softAutomaticCompactionConfig = () => compactConfig({
  defaultContextWindowTokens: 210,
  compactAtRatio: 0.25,
  compactToRatio: 0.1,
})

const defaultThresholdCompactionConfig = () => compactConfig({
  defaultContextWindowTokens: 100,
  compactAtRatio: 0.8,
  compactToRatio: 0.6,
  minimumMessagesBeforeCompaction: 8,
  retainRecentMessages: 6,
})

function estimateRequest(
  request: HarnessModelRequest,
  config: Readonly<HarnessCoreConfig>,
  estimator?: HarnessInputTokenEstimator,
): number {
  return estimateModelContextTokens(
    request.messages,
    request.context,
    request.systemPrompt,
    request.tools,
    config,
    estimator,
  )
}

async function seedStorage(
  id: string,
  messages: readonly HarnessMessage[],
  checkpoints: HarnessSessionSnapshot['contextCheckpoints'] = [],
  turns: HarnessSessionSnapshot['turns'] = [],
) {
  const storage = createInMemoryHarnessStorage()
  await storage.save(persistedSession(id, messages, checkpoints, turns), null)
  return storage
}

function boundedCompactingModel(options: Readonly<{
  config: Readonly<HarnessCoreConfig>
  maxTokens?: number
  estimator?: HarnessInputTokenEstimator
  compactionEnvelopeOverhead?: number
  summaryDelta?: (count: number) => string
  emitUsage?: boolean
}>) {
  const summaryRequests: HarnessModelRequest[] = []
  const rejectedRequests: HarnessModelRequest[] = []
  const answerRequests: HarnessModelRequest[] = []
  const model: HarnessModel = {
    async *stream(request) {
      const isCompaction = request.turnId.startsWith('compaction:')
      if (options.maxTokens !== undefined) {
        const overhead = isCompaction ? (options.compactionEnvelopeOverhead ?? 0) : 0
        const estimated = overhead + estimateRequest(request, options.config, options.estimator)
        if (estimated > options.maxTokens) {
          rejectedRequests.push(request)
          yield contextOverflow(estimated)
          return
        }
      }
      if (isCompaction) {
        summaryRequests.push(request)
        if (options.emitUsage) {
          yield {
            type: 'usage',
            usage: { inputTokens: 10, outputTokens: 2, cachedInputTokens: 1, cacheWriteInputTokens: 3, reasoningOutputTokens: 1, totalTokens: 12 },
          }
        }
        yield { type: 'text_delta', delta: options.summaryDelta?.(summaryRequests.length) ?? `s${summaryRequests.length}` }
        yield { type: 'done', finishReason: 'stop' }
        return
      }
      answerRequests.push(request)
      yield { type: 'text_delta', delta: 'answer' }
      yield { type: 'done', finishReason: 'stop' }
    },
  }
  return { model, summaryRequests, rejectedRequests, answerRequests }
}

function checkpointRollbackServices() {
  const forward = runtimeServices()
  let rollbackNext = false
  return {
    services: {
      ...forward,
      now: () => {
        const timestamp = forward.now()
        if (!rollbackNext) return timestamp
        rollbackNext = false
        return timestamp - 1_000
      },
    },
    rollbackNext: () => { rollbackNext = true },
  }
}

async function establishHistory(core: HarnessCore, sessionId: string): Promise<void> {
  const events = await collectEvents(core.runTurn({ sessionId, message: [text(OLD_QUESTION)] }))
  expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'text_delta', 'turn_completed'])
}

async function runTwoCheckpointScenario(
  services: HarnessRuntimeServices,
  sessionId: string,
  beforeCheckpoint?: (checkpointNumber: number) => void,
) {
  const fake = textModel([FIRST_ANSWER, SECOND_ANSWER, 'final answer'])
  const compactionRequests: HarnessCompactionRequest[] = []
  const core = createApproxHarnessCore({
    model: fake.model,
    compactor: {
      async compact(request) {
        compactionRequests.push(request)
        beforeCheckpoint?.(compactionRequests.length)
        return { summary: [text(compactionRequests.length === 1 ? 'S1' : 'S2')] }
      },
    },
    config: compactConfig(),
    runtimeServices: services,
  })
  const turnEvents = [
    await collectEvents(core.runTurn({ sessionId, message: [text(OLD_QUESTION)] })),
    await collectEvents(core.runTurn({ sessionId, message: [text('next1')] })),
    await collectEvents(core.runTurn({ sessionId, message: [text('next2')] })),
  ]
  return {
    core,
    modelRequests: fake.requests,
    compactionRequests,
    turnEvents,
    session: requireSession(await core.getSession(sessionId)),
  }
}

describe('Harness Core automatic compaction planning, rolling, and fallbacks', () => {
  it('does not treat the default byte upper bound as final admission evidence', async () => {
    const storage = await seedStorage('emoji-hard-bound', [persistedMessage('m1', 'assistant', '😀'.repeat(1_000))])
    let modelSamples = 0
    const core = createBaseHarnessCore({
      model: {
        async *stream() {
          modelSamples += 1
          yield { type: 'text_delta', delta: 'provider accepted' }
          yield { type: 'done', finishReason: 'stop' }
        },
      },
      compactor: null,
      storage,
      runtimeServices: runtimeServices(),
    })
    const events = await collectEvents(core.runTurn({
      sessionId: 'emoji-hard-bound',
      message: [text('q')],
      inputCapacityTokens: 600,
      maxOutputTokens: 64,
    }))
    expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'text_delta', 'turn_completed'])
    expect(modelSamples).toBe(1)
  })

  it('recovers from actual Provider overflow and accepts bounded rolling summaries and the answer', async () => {
    const inputCapacityTokens = 900
    const config = compactConfig({
      defaultContextWindowTokens: 964,
      reservedOutputTokens: 64,
      compactionMaxOutputTokens: 64,
      compactAtRatio: 0.8,
      compactToRatio: 0.4,
      approximateCharactersPerToken: 4,
      messageOverheadTokens: 4,
    })
    const messages = Array.from({ length: 10 }, (_, index) => persistedMessage(
      `m${index + 1}`,
      index % 2 === 0 ? 'user' : 'assistant',
      String.fromCharCode(65 + index).repeat(180),
    ))
    const storage = await seedStorage('utf8-byte-rolling', messages)
    const fixture = boundedCompactingModel({ config, maxTokens: inputCapacityTokens })
    const core = createBaseHarnessCore({ model: fixture.model, storage, config, runtimeServices: runtimeServices() })

    const events = await collectEvents(core.runTurn({
      sessionId: 'utf8-byte-rolling',
      message: [text('current')],
      inputCapacityTokens,
      maxOutputTokens: 64,
    }))
    expect(eventTypes(events)).toContain('context_compacted')
    expect(eventTypes(events)).toContain('turn_completed')
    expect(fixture.summaryRequests.length).toBeGreaterThan(1)
    expect(fixture.rejectedRequests.length).toBeGreaterThan(0)
    expect(fixture.answerRequests).toHaveLength(1)
    expect([...fixture.summaryRequests, ...fixture.answerRequests].every(
      (request) => estimateRequest(request, config) <= inputCapacityTokens,
    )).toBe(true)
  })

  it('uses an explicit turn output ceiling or default reserve without blocking sampling, and separates summary ceilings', async () => {
    const explicit = textModel(['answer'])
    const explicitCore = createApproxHarnessCore({ model: explicit.model, runtimeServices: runtimeServices() })
    expect(eventTypes(await collectEvents(explicitCore.runTurn({
      sessionId: 'explicit-output-reserve',
      message: [text('x'.repeat(1_000))],
      contextWindowTokens: 2_048,
      maxOutputTokens: 256,
    })))).toContain('turn_completed')
    expect(explicit.requests[0]?.maxOutputTokens).toBe(256)

    const fallback = textModel(['accepted'])
    const fallbackCore = createApproxHarnessCore({ model: fallback.model, runtimeServices: runtimeServices() })
    expect((await collectEvents(fallbackCore.runTurn({
      sessionId: 'default-output-reserve',
      message: [text('hello')],
      contextWindowTokens: 2_048,
    }))).at(-1)).toMatchObject({ type: 'turn_completed' })

    const config = compactConfig({
      defaultContextWindowTokens: 2_064,
      reservedOutputTokens: 64,
      compactionMaxOutputTokens: 512,
      compactAtRatio: 0.5,
      compactToRatio: 0.4,
      approximateCharactersPerToken: 4,
      messageOverheadTokens: 4,
    })
    const messages = Array.from({ length: 3 }, (_, i) => persistedMessage(`m${i + 1}`, i % 2 === 0 ? 'user' : 'assistant', String(i).repeat(1_500)))
    const storage = await seedStorage('independent-summary-ceiling', messages)
    const fixture = boundedCompactingModel({ config, summaryDelta: () => 's' })
    const core = createApproxHarnessCore({ model: fixture.model, storage, config, runtimeServices: runtimeServices() })
    expect(eventTypes(await collectEvents(core.runTurn({
      sessionId: 'independent-summary-ceiling',
      message: [text('now')],
      inputCapacityTokens: 2_000,
      maxOutputTokens: 64,
    })))).toContain('turn_completed')
    expect(fixture.summaryRequests).toHaveLength(1)
    expect(fixture.answerRequests).toHaveLength(1)
    expect(fixture.summaryRequests[0]?.maxOutputTokens).toBe(512)
    expect(fixture.answerRequests[0]?.maxOutputTokens).toBe(64)
  })

  it('rejects contradictory capacity contracts and invalid initial estimates, and preserves explicit inputCapacityTokens', async () => {
    const fake = textModel([])
    const core = createApproxHarnessCore({ model: fake.model, runtimeServices: runtimeServices() })
    await expect(collectEvents(core.runTurn({
      sessionId: 'contradictory-capacity',
      message: [text('hello')],
      contextWindowTokens: 2_048,
      inputCapacityTokens: 1_792,
      maxOutputTokens: 256,
    }))).rejects.toThrow(/mutually exclusive capacity contracts/)
    for (const initialInputTokenEstimate of [0, -1, 1.5]) {
      await expect(collectEvents(core.runTurn({
        sessionId: `invalid-estimate-${initialInputTokenEstimate}`,
        message: [text('hello')],
        initialInputTokenEstimate,
      }))).rejects.toThrow(/initialInputTokenEstimate must be a positive safe integer/)
    }
    expect(fake.requests).toHaveLength(0)

    const inputCapFake = textModel(['answer'])
    let compactionCalls = 0
    const inputCapCore = createApproxHarnessCore({
      model: inputCapFake.model,
      compactor: { async compact() { compactionCalls += 1; return { summary: [text('unexpected')] } } },
      config: compactConfig(),
      runtimeServices: runtimeServices(),
    })
    const events = await collectEvents(inputCapCore.runTurn({
      sessionId: 'explicit-input-capacity',
      message: [text('x'.repeat(30))],
      inputCapacityTokens: 80,
      maxOutputTokens: 70,
    }))
    expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'text_delta', 'turn_completed'])
    expect(compactionCalls).toBe(0)
    expect(inputCapFake.requests[0]?.maxOutputTokens).toBe(70)
  })

  it('starts automatic compaction exactly at an explicit absolute trigger below hard capacity', async () => {
    const config = compactConfig({
      defaultContextWindowTokens: 550, reservedOutputTokens: 5, compactionMaxOutputTokens: 8,
      compactAtRatio: 0.8, compactToRatio: 0.5, messageOverheadTokens: 4,
      minimumMessagesBeforeCompaction: 8, retainRecentTokens: 25, retainRecentMessages: Number.MAX_SAFE_INTEGER,
    })
    const runAtEstimatedInput = async (sessionId: string, currentCharacters: number) => {
      const storage = await seedStorage(sessionId, [
        persistedMessage('m1', 'user', 'Q'.repeat(500)),
        persistedMessage('m2', 'assistant', 'A'.repeat(10)),
      ])
      let compactionCalls = 0
      const core = createApproxHarnessCore({
        model: textModel(['answer']).model, storage, config, runtimeServices: runtimeServices(),
        compactor: { async compact() { compactionCalls += 1; return { summary: [text('s')] } } },
      })
      const events = await collectEvents(core.runTurn({
        sessionId, message: [text('N'.repeat(currentCharacters))],
        inputCapacityTokens: 545, autoCompactTriggerTokens: 540, maxOutputTokens: 5,
      }))
      return { events, compactionCalls }
    }

    const below = await runAtEstimatedInput('absolute-trigger-below', 17)
    const at = await runAtEstimatedInput('absolute-trigger-at', 18)
    expect(below.compactionCalls).toBe(0)
    expect(eventTypes(below.events)).not.toContain('context_compacted')
    expect(at.compactionCalls).toBe(1)
    expect(eventTypes(at.events)).toContain('context_compacted')
    expect(eventTypes(at.events)).toContain('turn_completed')
  })

  it('uses one-shot Host estimates for compaction, keeps bounds out of admission, and honors automaticTokenCompaction=false', async () => {
    const storage = await seedStorage('dual-estimator-trigger', [
      persistedMessage('m1', 'user', 'old question'),
      persistedMessage('m2', 'assistant', 'old answer'),
    ])
    const core = createApproxHarnessCore({
      model: textModel(['accepted']).model,
      storage,
      inputTokenEstimator: messageCountEstimator(1),
      planningInputTokenEstimator: messageCountEstimator(10),
      compactor: { compact: async () => ({ summary: [text('summary')] }) },
      runtimeServices: runtimeServices(),
    })
    const events = await collectEvents(core.runTurn({
      sessionId: 'dual-estimator-trigger',
      message: [text('current')],
      inputCapacityTokens: 95,
      autoCompactTriggerTokens: 90,
      initialInputTokenEstimate: 120,
    }))
    expect(eventTypes(events)).toContain('context_compacted')
    expect(events.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(core.planningInputTokenEstimator).not.toBe(core.inputTokenEstimator)

    const noLocalGate = textModel(['provider accepted'])
    const admissionCore = createApproxHarnessCore({
      model: noLocalGate.model,
      inputTokenEstimator: messageCountEstimator(10_000),
      planningInputTokenEstimator: messageCountEstimator(10),
      compactor: null,
      runtimeServices: runtimeServices(),
    })
    const admissionEvents = await collectEvents(admissionCore.runTurn({
      sessionId: 'dual-estimator-admission',
      message: [text('current')],
      inputCapacityTokens: 95,
      autoCompactTriggerTokens: 90,
    }))
    expect(eventTypes(admissionEvents)).not.toContain('context_compacted')
    expect(admissionEvents.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(noLocalGate.requests).toHaveLength(1)

    const disabledStorage = await seedStorage('auto-disabled', [
      persistedMessage('m1', 'user', 'Q'.repeat(20_000)),
      persistedMessage('m2', 'assistant', 'A'.repeat(20_000)),
    ])
    const disabledFake = textModel(['provider accepted'])
    let compactionCalls = 0
    const disabledCore = createApproxHarnessCore({
      model: disabledFake.model,
      storage: disabledStorage,
      planningInputTokenEstimator: messageCountEstimator(20_000),
      compactor: { async compact() { compactionCalls += 1; return { summary: [text('unexpected')] } } },
      runtimeServices: runtimeServices(),
    })
    const disabledEvents = await collectEvents(disabledCore.runTurn({
      sessionId: 'auto-disabled',
      message: [text('current')],
      automaticTokenCompaction: false,
    }))
    expect(compactionCalls).toBe(0)
    expect(eventTypes(disabledEvents)).not.toContain('context_compacted')
    expect(disabledEvents.at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(disabledFake.requests).toHaveLength(1)
  })

  it('updates the measured input on each sample and budgets only appended visible messages over 60 screenshots', async () => {
    const measurements: unknown[] = []
    const estimatedLengths: number[] = []
    const planning: HarnessInputTokenEstimator = {
      estimateInputTokens({ messages }) {
        estimatedLengths.push(messages.length)
        return 100 + messages.reduce((sum, message) =>
          sum + 10 + (message.content.some(part => part.type === 'image') ? 50 : 0), 0)
      },
      estimateTextTokens: value => value.length,
    }
    const steps = Array.from({ length: 60 }, (_, index) => 200 + index * 30)
    const fixture = scriptedModel([
      ...steps.map((inputTokens, index): HarnessModelEvent[] => [
        { type: 'usage', final: false, usage: { inputTokens: 10_000 } },
        { type: 'tool_call', call: { id: `observe-${index}`, name: 'observe', arguments: {}, argumentsJson: '{}' } },
        { type: 'usage', final: true, usage: index % 2 === 0
          ? { inputTokens, outputTokens: 81, totalTokens: inputTokens + 81, cachedInputTokens: 80, reasoningOutputTokens: 71 }
          : { inputTokensScope: 'billing', requestInputTokens: inputTokens, inputTokens: 30_000 } },
        { type: 'done', finishReason: 'tool_calls' },
      ]),
      [{ type: 'text_delta', delta: 'finished' }, { type: 'done' }],
    ])
    const core = createApproxHarnessCore({
      model: fixture.model,
      runtimeServices: runtimeServices(),
      planningInputTokenEstimator: planning,
      compactor: { compact: async () => ({ summary: [text('unnecessary')] }) },
      tools: [{
        name: 'observe', inputSchema: { type: 'object', properties: {} },
        execute({ contextWindow }) {
          measurements.push(contextWindow!.read().estimated_input_tokens)
          return { status: 'completed', content: [
            { type: 'image', source: { type: 'base64', mediaType: 'image/png', data: 'AQ==' } },
          ] }
        },
      }],
    })
    const events = await collectEvents(core.runTurn({
      sessionId: 'many-observations', message: [text('observe')], systemPrompt: 'Plan.',
      modelId: 'visual', inputCapacityTokens: 3_000,
      autoCompactTriggerTokens: steps.at(-1)! + 71, initialInputTokenEstimate: 201,
      lifecycle: { projectContext: () => [{ content: [text('stable')] }] },
    }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(measurements).toEqual(steps.map(tokens => tokens + 10))
    expect(eventTypes(events)).not.toContain('context_compacted')
    expect(estimatedLengths).toContain(2)
    expect(Math.max(...estimatedLengths)).toBe(2)
    expect(fixture.requests.at(-1)?.messages).toHaveLength(121)
  })

  it('triggers exactly at the measured input plus the new tool pair even when local estimates are low', async () => {
    const sessionId = 'measured-threshold'
    const storage = await seedStorage(sessionId, [
      persistedMessage('m1', 'user', 'previous'), persistedMessage('m2', 'assistant', 'prior'),
    ])
    const fixture = scriptedModel([
      [
        { type: 'tool_call', call: { id: 'step', name: 'observe', arguments: {}, argumentsJson: '{}' } },
        { type: 'usage', final: true, usage: { inputTokens: 180 } },
        { type: 'done', finishReason: 'tool_calls' },
      ],
      [{ type: 'text_delta', delta: 'finished' }, { type: 'done' }],
    ])
    const core = createApproxHarnessCore({
      model: fixture.model, storage, config: compactConfig(), runtimeServices: runtimeServices(),
      planningInputTokenEstimator: { estimateInputTokens: ({ messages }) => 5 + messages.length * 10, estimateTextTokens: s => s.length },
      compactor: { compact: async () => ({ summary: [text('short')] }) },
      tools: [{ name: 'observe', inputSchema: { type: 'object', properties: {} },
        execute: () => ({ status: 'completed', content: [text('image')] }) }],
    })
    const events = await collectEvents(core.runTurn({
      sessionId, message: [text('continue')], inputCapacityTokens: 300, autoCompactTriggerTokens: 200,
    }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(events.filter(event => event.type === 'context_compacted')).toMatchObject([
      { checkpoint: { estimatedTokensBefore: 55 } },
    ])
  })

  it.each(['missing', 'provisional', 'billing', 'zero', 'activity', 'steering', 'retry'] as const)(
    'falls back to a local projection after %s rather than carrying an earlier measurement',
    async (reason) => {
      const observed: unknown[] = []
      const tool = (id: string): HarnessModelEvent => ({
        type: 'tool_call', call: { id, name: 'inspect', arguments: {}, argumentsJson: '{}' },
      })
      const usage: HarnessModelEvent = { type: 'usage', final: true, usage: { inputTokens: 500 } }
      const sample: HarnessModelEvent[] = []
      if (reason === 'provisional') sample.push({ ...usage, final: false })
      if (reason === 'billing') sample.push({ ...usage, usage: { inputTokensScope: 'billing', inputTokens: 600 } })
      if (reason === 'zero') sample.push({ ...usage, usage: { inputTokens: 0 } })
      if (reason === 'activity') sample.push(usage, { type: 'provider_activity', activity: {
        id: 'remote', provider: 'test', tool: 'search', protocol: 'test', status: 'completed', declared: true,
      } })
      if (reason === 'steering') sample.push({ type: 'steering', status: 'accepted',
        inputs: [{ id: 'live', message: [text('continue')] }] }, usage)
      const scripts: HarnessModelEvent[][] = [[usage, tool('one'), { type: 'done' }]]
      if (reason === 'retry') scripts.push([usage, { type: 'error', message: 'retry', retryable: true }])
      scripts.push([...sample, tool('two'), { type: 'done' }], [{ type: 'text_delta', delta: 'done' }, { type: 'done' }])
      const { model } = scriptedModel(scripts)
      const core = createApproxHarnessCore({
        model, runtimeServices: runtimeServices(), config: { retry: { maxAttempts: 2 } },
        planningInputTokenEstimator: { estimateInputTokens: ({ messages }) => 5 + 10 * messages.length, estimateTextTokens: s => s.length },
        tools: [{
          name: 'inspect', inputSchema: { type: 'object', properties: {} },
          execute({ contextWindow }) {
            observed.push(contextWindow!.read().estimated_input_tokens)
            return { status: 'completed', content: [text('ok')] }
          },
        }],
      })
      const events = await collectEvents(core.runTurn({
        sessionId: `invalidate-${reason}`, message: [text('go')], automaticTokenCompaction: false,
      }))
      expect(events.at(-1)?.type).toBe('turn_completed')
      expect(observed).toEqual([510, 45])
    },
  )

  it.each(['tool', 'context', 'user'] as const)('discards pressure from a changed %s before the next automatic check', async change => {
    let changed = false
    const { model } = scriptedModel([
      [
        { type: 'usage', final: true, usage: { inputTokens: 500 } },
        { type: 'tool_call', call: { id: 'inspect', name: 'inspect', arguments: {}, argumentsJson: '{}' } },
        { type: 'done' },
      ],
      [{ type: 'text_delta', delta: 'answer' }, { type: 'done' }],
    ])
    const sessionId = `pressure-${change}`
    const storage = await seedStorage(sessionId, [
      persistedMessage('m1', 'user', 'previous'), persistedMessage('m2', 'assistant', 'prior'),
    ])
    let compactions = 0
    const core = createApproxHarnessCore({
      model, storage, runtimeServices: runtimeServices(), config: compactConfig(),
      planningInputTokenEstimator: messageCountEstimator(10),
      compactor: { async compact() { compactions++; return { summary: [text('unexpected')] } } },
      tools: [{
        name: 'inspect', inputSchema: { type: 'object', properties: {} },
        isAvailable: () => !(changed && change === 'tool'),
        execute() {
          changed = true
          return { status: 'completed', content: [text('ok')] }
        },
      }],
    })
    const events = await collectEvents(core.runTurn({
      sessionId, message: [text('go')], inputCapacityTokens: 300, autoCompactTriggerTokens: 200,
      lifecycle: { projectContext: () => [{ content: [text(changed && change === 'context' ? 'second' : 'first')] }] },
      receiveSteering: () => changed && change === 'user' ? [{ id: 'steer', message: [text('update')] }] : [],
    }))
    expect(events.at(-1)?.type).toBe('turn_completed')
    expect(compactions).toBe(0)
  })

  it('retains a token-bounded recent suffix without splitting a tool call and its result', async () => {
    const messages = Array.from({ length: 5 }, (_, index) => persistedMessage(
      `m${index + 1}`,
      index % 2 === 0 ? 'user' : 'assistant',
      String(index).repeat(index < 3 ? 100 : 10),
    ))
    const storage = await seedStorage('token-bounded-recent-suffix', messages)
    const requests: HarnessCompactionRequest[] = []
    const baseTokenBoundary = {
      defaultContextWindowTokens: 1_010, reservedOutputTokens: 10, compactionMaxOutputTokens: 10,
      compactAtRatio: 0.8, compactToRatio: 0.5, messageOverheadTokens: 4,
      minimumMessagesBeforeCompaction: 8, retainRecentMessages: Number.MAX_SAFE_INTEGER,
    }
    const core = createApproxHarnessCore({
      model: textModel(['answer']).model, storage,
      compactor: { async compact(request) { requests.push(request); return { summary: [text('summary')] } } },
      config: compactConfig({ ...baseTokenBoundary, retainRecentTokens: 35 }),
      runtimeServices: runtimeServices(),
    })
    const events = await collectEvents(core.runTurn({
      sessionId: 'token-bounded-recent-suffix', inputCapacityTokens: 1_000, compactionMaxOutputTokens: 10, autoCompactTriggerTokens: 1, message: [text('x')],
    }))
    const saved = await core.getSession('token-bounded-recent-suffix')
    expect(eventTypes(events)).toContain('context_compacted')
    expect(saved?.contextCheckpoints.at(-1)?.sourceMessageIds).toEqual(['m1', 'm2', 'm3'])
    expect(saved?.contextCheckpoints.at(-1)?.metadata).toMatchObject({ contextCompactionMode: 'automatic' })
    expect(requests[0]?.messages.map(contentText)).toEqual(['0'.repeat(100), '1'.repeat(100), '2'.repeat(100)])
    expect(saved?.messages.slice(0, messages.length)).toEqual(messages)

    const call = Object.freeze({
      id: 'call-token-boundary',
      name: 'lookup',
      arguments: Object.freeze({ query: 'x'.repeat(100) }),
      argumentsJson: JSON.stringify({ query: 'x'.repeat(100) }),
    })
    const toolMessages: HarnessMessage[] = [
      persistedMessage('m1', 'user', 'old question'.repeat(30)),
      persistedMessage('m2', 'assistant', '', { toolCalls: Object.freeze([call]) }),
      persistedMessage('m3', 'tool', 'ok', {
        toolResult: Object.freeze({ callId: call.id, toolName: call.name, status: 'completed', isError: false }),
      }),
      persistedMessage('m4', 'assistant', 'observed'),
      persistedMessage('m5', 'user', 'new'),
    ]
    const toolStorage = await seedStorage('token-bounded-tool-group', toolMessages, [], [{
      id: 'historical-turn', status: 'completed', startedAt: 1, completedAt: 4,
      inputMessageId: 'm1', assistantMessageId: 'm4', outputMessageIds: ['m2', 'm3', 'm4'], runtimeId: 'fixture-runtime',
    }])
    const toolCore = createApproxHarnessCore({
      model: textModel(['answer']).model,
      storage: toolStorage,
      compactor: { async compact() { return { summary: [text('summary')] } } },
      config: compactConfig({ ...baseTokenBoundary, retainRecentTokens: 40 }),
      runtimeServices: runtimeServices(),
    })
    const toolEvents = await collectEvents(toolCore.runTurn({
      sessionId: 'token-bounded-tool-group',
      inputCapacityTokens: 1_000,
      compactionMaxOutputTokens: 10,
      autoCompactTriggerTokens: 1,
      message: [text('x')],
    }))
    const savedTool = await toolCore.getSession('token-bounded-tool-group')
    expect(eventTypes(toolEvents)).toContain('context_compacted')
    expect(savedTool?.contextCheckpoints.at(-1)?.sourceMessageIds).toEqual(['m1', 'm2', 'm3'])
    expect(savedTool?.messages.slice(0, toolMessages.length)).toEqual(toolMessages)
  })

  it('compacts a planning-overflow history below the proactive threshold, and lets Provider decide lone oversized messages', async () => {
    const fake = textModel([FIRST_ANSWER, 'final answer'])
    const compactionRequests: HarnessCompactionRequest[] = []
    const core = createApproxHarnessCore({
      model: fake.model,
      compactor: { async compact(request) { compactionRequests.push(request); return { summary: [text('short summary')] } } },
      config: defaultThresholdCompactionConfig(),
      runtimeServices: runtimeServices(),
    })
    await establishHistory(core, 'short-hard-overflow')
    const events = await collectEvents(core.runTurn({
      sessionId: 'short-hard-overflow',
      message: [text('N'.repeat(20))],
      inputCapacityTokens: 70,
      maxOutputTokens: 40,
    }))
    expect(eventTypes(events)).toEqual(['turn_started', 'context_compacted', 'model_started', 'text_delta', 'turn_completed'])
    expect(compactionRequests[0]?.messages.map(contentText)).toEqual([OLD_QUESTION, FIRST_ANSWER])
    expect(fake.requests[1]?.messages.map(contentText)).toEqual([summaryText('short summary'), 'N'.repeat(20)])

    for (const { value, inputCapacityTokens } of [
      { value: 'x'.repeat(100), inputCapacityTokens: 40 },
      { value: ' '.repeat(1_000), inputCapacityTokens: 100 },
    ]) {
      const loneFake = textModel(['provider accepted'])
      let compactionCalls = 0
      const loneCore = createApproxHarnessCore({
        model: loneFake.model,
        compactor: { async compact() { compactionCalls += 1; return { summary: [text('unexpected')] } } },
        config: defaultThresholdCompactionConfig(),
        runtimeServices: runtimeServices(),
      })
      const loneEvents = await collectEvents(loneCore.runTurn({
        sessionId: `single-overflow-${inputCapacityTokens}`,
        message: [text(value)],
        inputCapacityTokens,
        maxOutputTokens: 20,
      }))
      expect(eventTypes(loneEvents)).toEqual(['turn_started', 'model_started', 'text_delta', 'turn_completed'])
      expect(compactionCalls).toBe(0)
      expect(loneFake.requests).toHaveLength(1)
    }
  })

  it('rolls bounded default-model summaries into one exact checkpoint and recompresses carry checkpoints', async () => {
    // 1) Multi-batch bounded rolling with usage aggregation.
    const rollingConfig = compactConfig({
      defaultContextWindowTokens: 200,
      reservedOutputTokens: 40,
      compactAtRatio: 0.8,
      compactToRatio: 0.2,
      approximateCharactersPerToken: 4,
      messageOverheadTokens: 4,
    })
    const rollingMessages = Array.from({ length: 20 }, (_, i) => persistedMessage(
      `m${i + 1}`, i % 2 === 0 ? 'user' : 'assistant', String.fromCharCode(65 + i % 26).repeat(80),
    ))
    const prior = Object.freeze({
      id: 'checkpoint-prior', createdAt: 2, sourceMessageCount: 2,
      sourceMessageIds: Object.freeze(['m1', 'm2']), summary: Object.freeze([text('prior summary')]),
      estimatedTokensBefore: 48, estimatedTokensAfter: 8,
    })
    const rollingStorage = await seedStorage('bounded-rolling', rollingMessages, [prior])
    const rollingFixture = boundedCompactingModel({
      config: rollingConfig,
      maxTokens: 160,
      estimator: APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR,
      summaryDelta: (n) => `summary-${n}`,
      emitUsage: true,
    })
    const rollingCore = createApproxHarnessCore({ model: rollingFixture.model, storage: rollingStorage, config: rollingConfig, runtimeServices: runtimeServices() })
    const rollingEvents = await collectEvents(rollingCore.runTurn({
      sessionId: 'bounded-rolling', message: [text('current')], inputCapacityTokens: 160, maxOutputTokens: 40,
    }))
    expect(eventTypes(rollingEvents)).toEqual(['turn_started', 'context_compacted', 'model_started', 'text_delta', 'turn_completed'])
    expect(rollingFixture.summaryRequests.length).toBeGreaterThanOrEqual(2)
    expect(rollingFixture.rejectedRequests.length).toBeGreaterThan(0)
    expect(new Set(rollingFixture.summaryRequests.map((r) => r.turnId)).size).toBe(rollingFixture.summaryRequests.length)
    expect(rollingFixture.summaryRequests.every((r) => (
      r.maxOutputTokens === undefined && estimateRequest(r, rollingConfig, APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR) <= 160
    ))).toBe(true)
    const rollingSaved = requireSession(await rollingCore.getSession('bounded-rolling'))
    const checkpoint = rollingSaved.contextCheckpoints[1]!
    const coveredAcrossBatches = rollingFixture.summaryRequests.reduce((total, r) => total + r.messages.length - 1, 0)
    expect(checkpoint.sourceMessageCount).toBe(2 + coveredAcrossBatches)
    expect(checkpoint.sourceMessageIds).toEqual(rollingSaved.messages.slice(0, checkpoint.sourceMessageCount).map((m) => m.id))
    expect(checkpoint.metadata).toMatchObject({
      inputTokens: rollingFixture.summaryRequests.length * 10,
      outputTokens: rollingFixture.summaryRequests.length * 2,
      cachedInputTokens: rollingFixture.summaryRequests.length,
      cacheWriteInputTokens: rollingFixture.summaryRequests.length * 3,
      reasoningOutputTokens: rollingFixture.summaryRequests.length,
      totalTokens: rollingFixture.summaryRequests.length * 12,
      compactionBatchCount: rollingFixture.summaryRequests.length,
    })

    // 2) Carry-only recompression before rolling next whole message.
    const carryConfig = compactConfig({
      defaultContextWindowTokens: 264, reservedOutputTokens: 64, compactAtRatio: 0.95, compactToRatio: 0.9,
      approximateCharactersPerToken: 4, messageOverheadTokens: 4,
    })
    const carryMessages = [
      persistedMessage('m1', 'user', 'old question'),
      persistedMessage('m2', 'assistant', 'old answer'),
      persistedMessage('m3', 'user', 'N'.repeat(300)),
    ]
    const carryStorage = await seedStorage('carry-only-rolling', carryMessages, [Object.freeze({
      id: 'checkpoint-prior', createdAt: 2, sourceMessageCount: 2, sourceMessageIds: Object.freeze(['m1', 'm2']),
      summary: Object.freeze([text('S'.repeat(300))]), estimatedTokensBefore: 100, estimatedTokensAfter: 54,
    })])
    const carryFixture = boundedCompactingModel({
      config: carryConfig, maxTokens: 200, estimator: APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR,
      summaryDelta: (n) => (n === 1 ? 'R' : 'T').repeat(40),
    })
    const carryCore = createApproxHarnessCore({ model: carryFixture.model, storage: carryStorage, config: carryConfig, runtimeServices: runtimeServices() })
    expect(eventTypes(await collectEvents(carryCore.runTurn({
      sessionId: 'carry-only-rolling', message: [text('C'.repeat(420))], inputCapacityTokens: 200, maxOutputTokens: 64,
    })))).toEqual(['turn_started', 'context_compacted', 'model_started', 'text_delta', 'turn_completed'])
    expect(carryFixture.summaryRequests).toHaveLength(2)
    expect(carryFixture.rejectedRequests.length).toBeGreaterThan(0)
    expect(carryFixture.summaryRequests[0]?.messages.some((m) => contentText(m).includes('N'.repeat(300)))).toBe(false)
    expect(carryFixture.summaryRequests.at(-1)?.messages.some((m) => contentText(m).includes('N'.repeat(300)))).toBe(true)
    expect(requireSession(await carryCore.getSession('carry-only-rolling')).contextCheckpoints[1]?.sourceMessageCount).toBe(3)

    // 3) Same-coverage checkpoint when carry-only compaction alone is sufficient.
    const sameCovConfig = compactConfig({
      defaultContextWindowTokens: 304, reservedOutputTokens: 64, compactionMaxOutputTokens: 64,
      compactAtRatio: 0.95, compactToRatio: 0.9, approximateCharactersPerToken: 4, messageOverheadTokens: 4,
    })
    const sameCovStorage = await seedStorage('carry-only-sufficient', carryMessages, [Object.freeze({
      id: 'checkpoint-prior', createdAt: 2, sourceMessageCount: 3, sourceMessageIds: Object.freeze(['m1', 'm2', 'm3']),
      summary: Object.freeze([text('S'.repeat(300))]), estimatedTokensBefore: 100, estimatedTokensAfter: 79,
    })])
    const sameCovFixture = boundedCompactingModel({ config: sameCovConfig, summaryDelta: () => 'R'.repeat(80) })
    const sameCovCore = createApproxHarnessCore({ model: sameCovFixture.model, storage: sameCovStorage, config: sameCovConfig, runtimeServices: runtimeServices() })
    expect(eventTypes(await collectEvents(sameCovCore.runTurn({
      sessionId: 'carry-only-sufficient', message: [text('C'.repeat(500))], inputCapacityTokens: 240, maxOutputTokens: 64,
    })))).toContain('turn_completed')
    expect(sameCovFixture.summaryRequests).toHaveLength(1)
    expect(sameCovFixture.summaryRequests[0]?.messages.some((m) => contentText(m).includes('N'.repeat(300)))).toBe(false)
    expect(estimateRequest(sameCovFixture.answerRequests[0]!, sameCovConfig, APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR)).toBeLessThanOrEqual(240)
    expect(requireSession(await sameCovCore.getSession('carry-only-sufficient')).contextCheckpoints[1]?.sourceMessageIds)
      .toEqual(['m1', 'm2', 'm3'])
  })

  it('counts per-message framing and compacts 30k short messages before bounded sampling', async () => {
    const inputCapacityTokens = 100_000
    const config = compactConfig({
      defaultContextWindowTokens: 100_512, reservedOutputTokens: 512, compactAtRatio: 0.8, compactToRatio: 0.2,
      approximateCharactersPerToken: 4, messageOverheadTokens: 4, minimumMessagesBeforeCompaction: 8,
    })
    const messages = Array.from({ length: 30_000 }, (_, i) => persistedMessage(`m${i + 1}`, i % 2 === 0 ? 'user' : 'assistant', 'x'))
    const storage = await seedStorage('short-message-framing', messages)
    const fixture = boundedCompactingModel({ config, maxTokens: inputCapacityTokens, estimator: APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR, summaryDelta: () => 's' })
    const core = createApproxHarnessCore({ model: fixture.model, storage, config, runtimeServices: runtimeServices() })

    const events = await collectEvents(core.runTurn({
      sessionId: 'short-message-framing', message: [text('now')], inputCapacityTokens, maxOutputTokens: 512,
    }))
    expect(eventTypes(events)).toContain('context_compacted')
    expect(eventTypes(events)).toContain('turn_completed')
    expect(fixture.summaryRequests.length).toBeGreaterThanOrEqual(1)
    expect(fixture.answerRequests).toHaveLength(1)
    expect([...fixture.summaryRequests, ...fixture.answerRequests].every(
      (r) => estimateRequest(r, config, APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR) <= inputCapacityTokens,
    )).toBe(true)
  }, 60_000)

  it('folds a 10MB tool result, lets Provider decide oversized indivisible tool units, and keeps oversized suffixes when summary fits', async () => {
    // 1) 10MB tool result folded before summary sample while retaining raw history.
    const foldConfig = compactConfig({
      defaultContextWindowTokens: 260, reservedOutputTokens: 40, compactAtRatio: 0.2, compactToRatio: 0.1,
      approximateCharactersPerToken: 4, messageOverheadTokens: 4,
    }, { maxToolResultCharacters: 128 })
    const foldCall = Object.freeze({ id: 'call-1', name: 'lookup', arguments: Object.freeze({}), argumentsJson: '{}' })
    const foldStorage = await seedStorage('bounded-tool-result', [
      persistedMessage('m1', 'user', 'look it up'),
      persistedMessage('m2', 'assistant', '', { toolCalls: Object.freeze([foldCall]) }),
      persistedMessage('m3', 'tool', 'x'.repeat(10_000_000), {
        toolResult: Object.freeze({ callId: foldCall.id, toolName: foldCall.name, status: 'completed', isError: false }),
      }),
      persistedMessage('m4', 'assistant', 'observed'),
    ], [], [{
      id: 'historical-turn', status: 'completed', startedAt: 1, completedAt: 4,
      inputMessageId: 'm1', assistantMessageId: 'm4', outputMessageIds: ['m2', 'm3', 'm4'], runtimeId: 'fixture-runtime',
    }])
    const foldFixture = boundedCompactingModel({ config: foldConfig, summaryDelta: () => 'tool summary' })
    const foldCore = createApproxHarnessCore({ model: foldFixture.model, storage: foldStorage, config: foldConfig, runtimeServices: runtimeServices() })
    expect(eventTypes(await collectEvents(foldCore.runTurn({
      sessionId: 'bounded-tool-result', message: [text('continue')], inputCapacityTokens: 220, maxOutputTokens: 40,
    })))).toContain('turn_completed')
    expect(foldFixture.summaryRequests).toHaveLength(1)
    expect(foldFixture.summaryRequests[0]!.messages.flatMap((m) => m.content)
      .filter((p) => p.type === 'text').reduce((t, p) => t + p.text.length, 0)).toBeLessThan(1_000)
    expect(estimateRequest(foldFixture.summaryRequests[0]!, foldConfig, APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR)).toBeLessThanOrEqual(220)
    expect((await foldCore.getSession('bounded-tool-result'))?.messages[2]?.content[0]).toEqual(text('x'.repeat(10_000_000)))

    // 2) Oversized indivisible tool unit passes to Provider.
    const unitConfig = compactConfig({
      defaultContextWindowTokens: 260, reservedOutputTokens: 40, compactAtRatio: 0.8, compactToRatio: 0.2,
      approximateCharactersPerToken: 4, messageOverheadTokens: 4,
    })
    const largeValue = 'x'.repeat(10_000)
    const oversizedCall = Object.freeze({
      id: 'call-1', name: 'oversized', arguments: Object.freeze({ value: largeValue }), argumentsJson: JSON.stringify({ value: largeValue }),
    })
    const prior = Object.freeze({
      id: 'checkpoint-before-tool-unit', createdAt: 1, sourceMessageCount: 1, sourceMessageIds: Object.freeze(['m0']),
      summary: Object.freeze([text('start')]), estimatedTokensBefore: 5, estimatedTokensAfter: 5,
    })
    const unitStorage = await seedStorage('oversized-tool-unit', [
      persistedMessage('m0', 'user', 'start'),
      persistedMessage('m1', 'assistant', '', { toolCalls: Object.freeze([oversizedCall]) }),
      persistedMessage('m2', 'tool', 'result', {
        toolResult: Object.freeze({ callId: oversizedCall.id, toolName: oversizedCall.name, status: 'completed', isError: false }),
      }),
    ], [prior], [{
      id: 'historical-turn', status: 'completed', startedAt: 1, completedAt: 2,
      inputMessageId: 'm0', outputMessageIds: ['m1', 'm2'], runtimeId: 'fixture-runtime',
    }])
    let unitSamples = 0
    const unitCore = createApproxHarnessCore({
      model: {
        async *stream(request) {
          unitSamples += 1
          expect(request.messages.some((m) => m.toolCalls?.[0]?.id === oversizedCall.id)).toBe(true)
          yield { type: 'done', finishReason: 'stop' }
        },
      },
      compactor: null,
      storage: unitStorage,
      config: unitConfig,
      runtimeServices: runtimeServices(),
    })
    expect((await collectEvents(unitCore.runTurn({
      sessionId: 'oversized-tool-unit', message: [text('continue')], inputCapacityTokens: 220, maxOutputTokens: 40,
    }))).at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(unitSamples).toBe(1)
    expect((await unitCore.getSession('oversized-tool-unit'))?.contextCheckpoints).toEqual([prior])

    // 3) Oversized offered suffix retained when an earlier bounded summary makes the answer fit.
    const suffixConfig = compactConfig({
      defaultContextWindowTokens: 260, reservedOutputTokens: 40, compactAtRatio: 0.5, compactToRatio: 0.1,
      approximateCharactersPerToken: 4, messageOverheadTokens: 4,
    })
    const suffixStorage = await seedStorage('retained-oversized-suffix', [
      persistedMessage('m1', 'user', 's'.repeat(400)),
      persistedMessage('m2', 'assistant', 'L'.repeat(360)),
    ])
    const suffixFixture = boundedCompactingModel({
      config: suffixConfig, maxTokens: 220, estimator: APPROXIMATE_TEST_INPUT_TOKEN_ESTIMATOR,
      compactionEnvelopeOverhead: 100, summaryDelta: () => 's',
    })
    const suffixCore = createApproxHarnessCore({ model: suffixFixture.model, storage: suffixStorage, config: suffixConfig, runtimeServices: runtimeServices() })
    expect(eventTypes(await collectEvents(suffixCore.runTurn({
      sessionId: 'retained-oversized-suffix', message: [text('now')], inputCapacityTokens: 220, maxOutputTokens: 40,
    })))).toContain('turn_completed')
    expect(suffixFixture.summaryRequests).toHaveLength(1)
    expect(suffixFixture.rejectedRequests).toHaveLength(1)
    expect(suffixFixture.rejectedRequests[0]?.messages.some((m) => contentText(m).includes('L'.repeat(360)))).toBe(true)
    expect(suffixFixture.summaryRequests[0]?.messages.some((m) => contentText(m).includes('L'.repeat(40)))).toBe(false)
    expect(suffixFixture.answerRequests[0]?.messages.map(contentText)).toEqual([summaryText('s'), 'L'.repeat(360), 'now'])
  })

  it('keeps making progress beyond the retired custom-compactor batch limit and isolates mutating compactors', async () => {
    const batchConfig = compactConfig({
      defaultContextWindowTokens: 80, compactionMaxOutputTokens: 32, compactAtRatio: 0.8, compactToRatio: 0.25, messageOverheadTokens: 4,
    })
    const messages = Array.from({ length: 50 }, (_, i) => persistedMessage(`m${i + 1}`, i % 2 === 0 ? 'user' : 'assistant', 'x'.repeat(10)))
    const storage = await seedStorage('compaction-batch-limit', messages)
    let compactionCalls = 0
    const batchFake = textModel(['answer after compaction'])
    const batchCore = createApproxHarnessCore({
      model: batchFake.model,
      compactor: { async compact() { compactionCalls += 1; return { summary: [text('s')], coveredSourceMessageCount: 1 } } },
      storage,
      config: batchConfig,
      runtimeServices: runtimeServices(),
    })
    expect((await collectEvents(batchCore.runTurn({
      sessionId: 'compaction-batch-limit', message: [text('next')], inputCapacityTokens: 70, maxOutputTokens: 10,
    }))).at(-1)).toMatchObject({ type: 'turn_completed' })
    expect(compactionCalls).toBeGreaterThan(32)
    const batchSaved = requireSession(await batchCore.getSession('compaction-batch-limit'))
    expect(batchSaved.contextCheckpoints[0]?.sourceMessageIds).toEqual(messages.map((m) => m.id))
    expect(batchSaved.messages.slice(0, messages.length)).toEqual(messages)

    // Mutating compactor cannot corrupt durable raw transcript.
    let mutationAttempted = false
    const mutCore = createApproxHarnessCore({
      model: textModel([FIRST_ANSWER, 'safe answer']).model,
      compactor: {
        async compact(request) {
          mutationAttempted = true
          const firstPart = request.messages[0]?.content[0]
          try {
            if (firstPart?.type === 'text') (firstPart as { text: string }).text = 'CORRUPTED BY COMPACTOR'
            ;(request.messages as HarnessModelMessage[]).splice(0)
          } catch { /* deep-freezing is also acceptable */ }
          return { summary: [text('sum')] }
        },
      },
      config: compactConfig(),
      runtimeServices: runtimeServices(),
    })
    await establishHistory(mutCore, 'mutation-isolation')
    expect(eventTypes(await collectEvents(mutCore.runTurn({ sessionId: 'mutation-isolation', message: [text('next1')] }))))
      .toContain('turn_completed')
    const mutSaved = requireSession(await mutCore.getSession('mutation-isolation'))
    expect(mutationAttempted).toBe(true)
    expect(mutSaved.messages.map(contentText)).toEqual([OLD_QUESTION, FIRST_ANSWER, 'next1', 'safe answer'])
    expect(mutSaved.contextCheckpoints).toHaveLength(1)
  })

  it('falls back on empty or non-shrinking summaries, and accepts summaries above planning target that shrink', async () => {
    const emptyFake = textModel([FIRST_ANSWER, 'answer after fallback'])
    const emptyCore = createApproxHarnessCore({
      model: emptyFake.model,
      compactor: { compact: async () => ({ summary: [] } satisfies HarnessCompactionResult) },
      config: compactConfig(),
      runtimeServices: runtimeServices(),
    })
    await establishHistory(emptyCore, 'invalid-summary-empty')
    expect(eventTypes(await collectEvents(emptyCore.runTurn({ sessionId: 'invalid-summary-empty', message: [text('next1')] }))))
      .toEqual(['turn_started', 'model_started', 'text_delta', 'turn_completed'])
    const emptySaved = requireSession(await emptyCore.getSession('invalid-summary-empty'))
    expect(emptySaved.contextCheckpoints).toEqual([])
    expect(emptySaved.messages.map(contentText)).toEqual([OLD_QUESTION, FIRST_ANSWER, 'next1', 'answer after fallback'])

    let nonShrinkCalls = 0
    const nonShrinkCore = createApproxHarnessCore({
      model: textModel([FIRST_ANSWER, 'answer after fallback']).model,
      compactor: { async compact() { nonShrinkCalls += 1; return { summary: [text('Z'.repeat(800))] } } },
      config: compactConfig(),
      runtimeServices: runtimeServices(),
    })
    await establishHistory(nonShrinkCore, 'automatic-summary-does-not-shrink')
    const nonShrinkEvents = await collectEvents(nonShrinkCore.runTurn({
      sessionId: 'automatic-summary-does-not-shrink', message: [text('next1')],
    }))
    expect(nonShrinkCalls).toBeGreaterThan(0)
    expect(eventTypes(nonShrinkEvents)).not.toContain('context_compacted')
    expect(requireSession(await nonShrinkCore.getSession('automatic-summary-does-not-shrink')).contextCheckpoints).toEqual([])

    const targetCore = createApproxHarnessCore({
      model: textModel([FIRST_ANSWER, 'answer']).model,
      compactor: {
        compact: async (request) => {
          expect(request.targetTokens).toBeLessThan(220)
          return { summary: [text('Z'.repeat(220))] }
        },
      },
      config: compactConfig(),
      runtimeServices: runtimeServices(),
    })
    await establishHistory(targetCore, 'summary-target-is-planning')
    expect(eventTypes(await collectEvents(targetCore.runTurn({ sessionId: 'summary-target-is-planning', message: [text('next1')] }))))
      .toContain('context_compacted')
    expect((await targetCore.getSession('summary-target-is-planning'))?.contextCheckpoints).toHaveLength(1)
  })

  it('builds rolling incremental checkpoints and prefers appended larger-prefix checkpoints across clock rollback', async () => {
    const scenario = await runTwoCheckpointScenario(runtimeServices(), 'two-checkpoints')
    const checkpoints = scenario.session.contextCheckpoints
    expect(scenario.compactionRequests.every((r) => r.inputTokenEstimator === scenario.core.inputTokenEstimator)).toBe(true)
    expect(scenario.turnEvents.map(eventTypes)).toEqual([
      ['turn_started', 'model_started', 'text_delta', 'turn_completed'],
      ['turn_started', 'context_compacted', 'model_started', 'text_delta', 'turn_completed'],
      ['turn_started', 'context_compacted', 'model_started', 'text_delta', 'turn_completed'],
    ])
    expect(scenario.compactionRequests[0]?.messages.map(contentText)).toEqual([OLD_QUESTION, FIRST_ANSWER])
    expect(scenario.compactionRequests[1]?.messages.map((m) => m.role)).toEqual(['user', 'user', 'assistant'])
    expect(scenario.compactionRequests[1]?.messages.map(contentText)).toEqual([summaryText('S1'), 'next1', SECOND_ANSWER])
    expect(checkpoints.map((c) => c.sourceMessageCount)).toEqual([2, 4])
    expect(scenario.modelRequests[2]?.messages.map(contentText)).toEqual([summaryText('S2'), 'next2'])
    expect(scenario.session.messages.map(contentText)).toEqual([
      OLD_QUESTION, FIRST_ANSWER, 'next1', SECOND_ANSWER, 'next2', 'final answer',
    ])

    const clock = checkpointRollbackServices()
    const rolled = await runTwoCheckpointScenario(clock.services, 'rollback-clock', (n) => {
      if (n === 2) clock.rollbackNext()
    })
    const [first, second] = rolled.session.contextCheckpoints
    expect(first?.sourceMessageCount).toBe(2)
    expect(second?.sourceMessageCount).toBe(4)
    expect(second!.createdAt).toBeLessThan(first!.createdAt)
    expect(rolled.modelRequests[2]?.messages.map(contentText)).toEqual([summaryText('S2'), 'next2'])
  })

  it.each([
    { label: 'soft', sessionId: 'soft-compactor-throw', config: softAutomaticCompactionConfig(), inputCapacityTokens: 200 },
    { label: 'over-capacity', sessionId: 'compactor-throw', config: compactConfig(), inputCapacityTokens: 70 },
  ])('falls back to Provider sampling when $label automatic compaction throws', async ({
    sessionId,
    config,
    inputCapacityTokens,
  }) => {
    const fake = textModel([FIRST_ANSWER, 'answer after fallback'])
    let compactionCalls = 0
    const core = createApproxHarnessCore({
      model: fake.model,
      compactor: { async compact() { compactionCalls += 1; throw new Error('summary provider unavailable') } },
      config,
      runtimeServices: runtimeServices(),
    })
    await establishHistory(core, sessionId)

    const events = await collectEvents(core.runTurn({ sessionId, message: [text('next1')], inputCapacityTokens }))
    const saved = requireSession(await core.getSession(sessionId))
    expect(compactionCalls).toBe(1)
    expect(eventTypes(events)).toEqual(['turn_started', 'model_started', 'text_delta', 'turn_completed'])
    expect(fake.requests[1]?.messages.map(contentText)).toEqual([OLD_QUESTION, FIRST_ANSWER, 'next1'])
    expect(saved.contextCheckpoints).toEqual([])
    expect(saved.messages.map(contentText)).toEqual([OLD_QUESTION, FIRST_ANSWER, 'next1', 'answer after fallback'])
    expect(saved.turns.map((entry) => entry.status)).toEqual(['completed', 'completed'])
  })

  it('does not turn soft-compaction cancellation into an uncompressed model request', async () => {
    const fake = textModel([FIRST_ANSWER])
    const started = deferred()
    const core = createApproxHarnessCore({
      model: fake.model,
      compactor: {
        compact(request) {
          started.resolve()
          return new Promise<HarnessCompactionResult>((_resolve, reject) => {
            const rejectCancelled = () => reject(Object.assign(new Error('compaction cancelled'), { name: 'AbortError' }))
            if (request.signal.aborted) rejectCancelled()
            else request.signal.addEventListener('abort', rejectCancelled, { once: true })
          })
        },
      },
      config: softAutomaticCompactionConfig(),
      runtimeServices: runtimeServices(),
    })
    await establishHistory(core, 'compactor-cancel')

    const turn = collectEvents(core.runTurn({ sessionId: 'compactor-cancel', message: [text('next1')], inputCapacityTokens: 200 }))
    await started.promise
    expect(core.cancelTurn('compactor-cancel')).toBe(true)
    const events = await turn
    const saved = requireSession(await core.getSession('compactor-cancel'))
    expect(eventTypes(events)).toEqual(['turn_started', 'turn_cancelled'])
    expect(saved.messages.map(contentText)).toEqual([OLD_QUESTION, FIRST_ANSWER, 'next1', ''])
    expect(saved.contextCheckpoints).toEqual([])
    expect(saved.turns.some((entry) => entry.status === 'running')).toBe(false)
    expect(fake.requests).toHaveLength(1)
  })
})

describe('host activity boundaries', () => {
  it('commits the restart together with the new input and plans only the retained context', async () => {
    const storage = createInMemoryHarnessStorage()
    const fake = textModel([FIRST_ANSWER, 'cold answer', 'warm answer'])
    const core = createApproxHarnessCore({ storage, model: fake.model })
    await establishHistory(core, 'activity')
    const before = (await storage.load('activity'))!
    const run = (mode: 'append' | 'restart', expectedRevision: number) => collectEvents(core.runTurn({
      sessionId: 'activity', message: [text(mode)], historyBoundary: { mode, expectedRevision },
      initialInputTokenEstimate: 999_999,
    }))
    expect((await run('restart', before.revision)).at(-1)?.type).toBe('turn_completed')
    const cold = (await storage.load('activity'))!
    expect(cold.messages.slice(0, before.messages.length)).toEqual(before.messages)
    expect(cold.contextCheckpoints).toMatchObject([{ sourceMessageIds: before.messages.map(m => m.id), summary: [] }])
    expect(fake.requests[1]!.messages.map(contentText)).toEqual(['restart'])
    await expect(run('restart', before.revision)).rejects.toThrow('revision conflict')
    expect(await storage.load('activity')).toEqual(cold)
    await collectEvents(core.runTurn({ sessionId: 'activity', message: [text('follow')],
      historyBoundary: { mode: 'append', expectedRevision: cold.revision } }))
    expect(fake.requests[2]!.messages.map(contentText)).toEqual(['restart', 'cold answer', 'follow'])
  })
})
