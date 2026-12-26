// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'
import {
  UTF8_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
  createHarnessCore,
  createInMemoryHarnessStorage,
  createModelHarnessCompactor,
  type HarnessEvent,
  type HarnessModelRequest,
} from '@hongbaoshu/harness-core'
import type { DirectModelChatParams } from '../../ai/types'
import { createTestHarnessModelRequest } from '../../providers/test-support'
import type { BindDurableHbsHarnessCoreRuntime, DurableHbsHarnessCoreRuntimeBindingInput } from '../sessions/durable-harness-runtime'
import { type HarnessCoreAnswerSampleObservation } from '../model-adapters/harness-model-dispatch'
import { ROUTE, params, collect, rawModel, contextCheckpoint, completedSession, bindRuntime, factory } from '../model-adapters/test-support/provider-dispatch-fixture'

describe('Provider context compaction and checkpoint attribution', () => {
  it('maps configured auto policy without initializing an unused summary Provider', async () => {
    const policy = { enabled: false,
      summaryPrompt: 'Keep exact decisions.', summaryModel: { backendType: 'codex', model: 'unavailable-until-used' } }
    const bind = vi.fn(async (input: Readonly<DurableHbsHarnessCoreRuntimeBindingInput>) => {
      expect(input).toMatchObject({ automaticTokenCompaction: false, autoCompactTriggerTokens: 18_947, compactionPolicy: policy })
      return bindRuntime(input)
    })
    const { result, release } = factory({ model: rawModel([{ type: 'text_delta', delta: 'answer' }, { type: 'done' }]),
      createParams: () => params({ runtimeContextPolicy: { compaction: policy } }), bindRuntime: bind })
    const output = await collect(result.createStream())
    expect(output.filter((chunk) => chunk.type === 'error')).toEqual([])
    expect(output).toContainEqual(expect.objectContaining({ type: 'text', content: 'answer' }))
    expect(release).toHaveBeenCalledOnce()
  })

  it.each([
    { known: true, explicitSame: false }, { known: false, explicitSame: false }, { known: true, explicitSame: true },
  ])('applies the conversation budget to real Core history compaction (known=$known, explicitSame=$explicitSame)', async ({ known, explicitSame }) => {
    const storage = createInMemoryHarnessStorage()
    const seed = createHarnessCore({ model: rawModel([{ type: 'text_delta', delta: 'stored' }, { type: 'done', finishReason: 'stop' }]), storage, tools: [] })
    for (let index = 0; index < 4; index += 1) await collect(seed.runTurn({
      sessionId: 'session-1', turnId: `seed-${index}`, inputMessageId: `seed-user-${index}`, assistantMessageId: `seed-assistant-${index}`,
      message: [{ type: 'text', text: `Prior ${index}: ` + 'important detail '.repeat(500) }],
      inputCapacityTokens: 200_000, automaticTokenCompaction: false,
    }))
    expect((await storage.load('session-1'))?.messages.length).toBe(8)
    expect((await storage.load('session-1'))?.contextCheckpoints).toEqual([])
    const observations: Array<{ kind: string; phase: string }> = []
    const answers: HarnessCoreAnswerSampleObservation[] = []
    const samplingRequests: HarnessModelRequest[] = []
    const bind: BindDurableHbsHarnessCoreRuntime = async (input) => ({
      ...await bindRuntime(input),
      runtime: createHarnessCore({ model: input.answerModel, storage, tools: [], compactor: createModelHarnessCompactor(input.summaryModel),
        inputTokenEstimator: input.inputTokenEstimator, planningInputTokenEstimator: input.planningInputTokenEstimator, config: { retry: { maxAttempts: 1 } } }),
    })
    const test = factory({
      createParams: () => params({ hostInputTokenBudget: 6_000,
        runtimeContextPolicy: { compaction: { enabled: true, summaryReasoning: 'low',
          ...(explicitSame ? { summaryModel: { backendType: ROUTE.backendType, apiProvider: ROUTE.providerId, model: ROUTE.modelId } } : {}) } },
        reasoningConfig: { enabled: true, codexReasoningLevel: 'high', summary: { requested: true, supported: true }, capability: { supportsBudgetTokens: false } } as DirectModelChatParams['reasoningConfig'],
        hostContextWindowCapability: known ? { status: 'known', tokens: 20_000, source: 'provider_metadata' } : { status: 'unknown', tokens: 0, source: 'unknown' },
        messages: [{ role: 'user', content: 'Continue with the retained decisions.' }],
      }),
      model: rawModel([{ type: 'text_delta', delta: 'Retained decisions and the requested result.' }, { type: 'done', finishReason: 'stop' }], samplingRequests),
      bindRuntime: bind,
      observeModelRequest: (event) => observations.push(event),
      onAnswerSamplePrepared: (event) => answers.push(event),
    })
    const output = await collect(test.result.createStream())
    expect(output.filter((chunk) => chunk.type === 'error')).toEqual([])
    expect(observations.some((event) => event.kind === 'summary' && event.phase === 'started'), JSON.stringify({ observations, answerMessages: answers[0]?.attributionMessages.length })).toBe(true)
    expect(answers).toHaveLength(1)
    expect(samplingRequests.filter(request => request.trailingUserInstruction).map(request => request.reasoning?.effort)).toEqual(expect.arrayContaining(['low']))
    expect(samplingRequests.every(request => request.sessionId === 'session-1')).toBe(true)
    expect(samplingRequests.at(-1)?.reasoning?.effort).toBe('high')
    expect(answers[0]!.attributionMessages.at(-1)?.content).toBe('Continue with the retained decisions.')
    const saved = await storage.load('session-1')
    expect(saved!.contextCheckpoints.length).toBeGreaterThan(0)
    // Compaction is a projection: original conversation data remains durable.
    expect(saved!.messages.some((message) => message.id === 'seed-user-0')).toBe(true)
  })

  it('passes the 90%-of-base trigger separately from the 95%-of-base hard capacity', async () => {
    const bind = vi.fn(async (
      input: Readonly<DurableHbsHarnessCoreRuntimeBindingInput>,
    ) => {
      expect(input.inputCapacityTokens).toBe(950_000)
      expect(input.autoCompactTriggerTokens).toBe(900_000)
      expect(input.initialInputTokenEstimate).toBe(875_000)
      expect(input.automaticTokenCompaction).toBe(true)
      expect(input).not.toHaveProperty('compactionMaxOutputTokens')
      expect(input.planningInputTokenEstimator)
        .toBe(UTF8_APPROXIMATE_INPUT_TOKEN_ESTIMATOR)
      return await bindRuntime(input)
    })
    const test = factory({
      createParams: () => params({
        hostContextWindowCapability: {
          status: 'known',
          tokens: 950_000,
          baseTokens: 1_000_000,
          autoCompactTriggerTokens: 900_000,
          source: 'user_override',
        },
        hostInitialInputTokenEstimate: 875_000,
      }),
      bindRuntime: bind,
      model: rawModel([
        { type: 'text_delta', delta: 'core' },
        { type: 'done', finishReason: 'stop' },
      ]),
    })

    await collect(test.result.createStream())

    expect(bind).toHaveBeenCalledOnce()
  })

  it('does not add a compaction-only ceiling to the Main-resolved model request', async () => {
    const bind = vi.fn(async (
      input: Readonly<DurableHbsHarnessCoreRuntimeBindingInput>,
    ) => {
      expect(input.maxOutputTokens).toBe(2_048)
      expect(input).not.toHaveProperty('compactionMaxOutputTokens')
      return await bindRuntime(input)
    })
    const test = factory({
      createParams: () => params({ hostMaxOutputTokens: 2_048 }),
      bindRuntime: bind,
      model: rawModel([
        { type: 'text_delta', delta: 'core' },
        { type: 'done', finishReason: 'stop' },
      ]),
    })

    await collect(test.result.createStream())

    expect(bind).toHaveBeenCalledOnce()
  })

  it('preserves raw model capabilities through answer and compaction wrappers', async () => {
    const capabilities = Object.freeze({
      toolCalls: false,
      reasoning: true,
      finalOutputJsonSchema: true,
    })
    const bind = vi.fn(async (
      input: Readonly<DurableHbsHarnessCoreRuntimeBindingInput>,
    ) => {
      expect(input.answerModel.capabilities).toBe(capabilities)
      expect(input.summaryModel.capabilities).toBe(capabilities)
      return await bindRuntime(input)
    })
    const test = factory({
      model: rawModel([
        { type: 'text_delta', delta: 'core' },
        { type: 'done', finishReason: 'stop' },
      ], [], capabilities),
      bindRuntime: bind,
    })

    await collect(test.result.createStream())

    expect(bind).toHaveBeenCalledOnce()
  })

  it('attributes the next answer sample to the recovered session checkpoint', async () => {
    const recoveredCheckpoint = contextCheckpoint({ id: 'checkpoint-recovered' })
    const onAnswerSamplePrepared = vi.fn()
    const bind: BindDurableHbsHarnessCoreRuntime = async (input) => ({
      ...await bindRuntime(input),
      recoveredCheckpoint,
    })
    const test = factory({
      bindRuntime: bind,
      onAnswerSamplePrepared,
      model: rawModel([
        { type: 'text_delta', delta: 'continued answer' },
        { type: 'done', finishReason: 'stop' },
      ]),
    })

    await collect(test.result.createStream())

    expect(onAnswerSamplePrepared).toHaveBeenCalledWith({
      attributionMessages: [{ role: 'user', content: 'hello' }],
      sampledSystemPrompt: undefined, sampledTurnId: 'turn-1', externalPromptContext: [],
      checkpoint: recoveredCheckpoint,
    })
  })

  it('opens a new telemetry lifecycle for each checkpoint within one turn, including a failed final attempt', async () => {
    const order: string[] = []
    const checkpoints = ['one', 'two'].map(id => contextCheckpoint({ id }))
    const session = completedSession(checkpoints)
    const bind: BindDurableHbsHarnessCoreRuntime = async input => {
      const base = await bindRuntime(input)
      const request = createTestHarnessModelRequest({ sessionId: input.sessionId, turnId: input.turnId })
      return {
        ...base,
        runtime: {
          async *runTurn(): AsyncGenerator<HarnessEvent> {
            let sequence = 0
            for (const checkpoint of checkpoints) {
              await collect(input.summaryModel.stream(request))
              await collect(input.summaryModel.stream(request))
              yield { type: 'context_compacted', sequence: ++sequence, timestamp: sequence,
                sessionId: input.sessionId, turnId: input.turnId, checkpoint }
            }
            await collect(input.summaryModel.stream(request))
            throw new Error('summary_failed')
          },
          async getSession() { return session },
        },
      }
    }
    const test = factory({ bindRuntime: bind, model: rawModel([{ type: 'done', finishReason: 'stop' }]),
      startContextCompactionTelemetry: () => {
        order.push('start')
        return { captureSummaryUsage() {}, complete() { order.push('complete') }, fail() { order.push('fail') } }
      },
    })
    await collect(test.result.createStream()).catch((error: unknown) => {
      expect(error).toMatchObject({ message: 'summary_failed' })
    })
    expect(order).toEqual(['start', 'complete', 'start', 'complete', 'start', 'fail'])
  })

  it.each([undefined, 450])('replaces recovered checkpoint attribution and excludes partial cache reads (paired input %s)', async paired => {
    const captureSummaryUsage = vi.fn()
    const recoveredCheckpoint = contextCheckpoint({ id: 'checkpoint-recovered' })
    const compactedCheckpoint = contextCheckpoint({
      id: 'checkpoint-new',
      metadata: {
        outputTokens: 25,
        contextRecovery: {
          schemaVersion: 1,
          kind: 'model_context_overflow',
        },
      },
    })
    const complete = vi.fn()
    const fail = vi.fn()
    const onAnswerSamplePrepared = vi.fn()
    const observeModelRequest = vi.fn()
    const authorizeSummaryRequest = vi.fn()
    const session = completedSession([compactedCheckpoint])
    const bind: BindDurableHbsHarnessCoreRuntime = async (input) => {
      const base = await bindRuntime(input)
      const modelRequest: HarnessModelRequest = createTestHarnessModelRequest({
        sessionId: input.sessionId,
        turnId: input.turnId,
        modelId: undefined,
        messages: Object.freeze([]),
        cacheHint: Object.freeze({ key: 'test-prefix', stablePrefixMessageCount: 0 }),
      })
      return {
        ...base,
        recoveredCheckpoint,
        runtime: Object.freeze({
          async *runTurn(): AsyncGenerator<HarnessEvent> {
            await collect(input.summaryModel.stream(modelRequest))
            yield {
              type: 'context_compacted',
              sequence: 1,
              sessionId: input.sessionId,
              turnId: input.turnId,
              timestamp: 3,
              checkpoint: compactedCheckpoint,
            }
            await collect(input.answerModel.stream(modelRequest))
            yield {
              type: 'turn_completed',
              sequence: 2,
              sessionId: input.sessionId,
              turnId: input.turnId,
              timestamp: 4,
              finishReason: 'stop',
              session,
            }
          },
          async getSession() {
            return session
          },
        }),
      }
    }
    const test = factory({
      bindRuntime: bind,
      onAnswerSamplePrepared,
      observeModelRequest, authorizeSummaryRequest,
      startContextCompactionTelemetry: () => ({
        captureSummaryUsage,
        complete,
        fail,
      }),
      model: rawModel([
        { type: 'usage', usage: { inputTokens: 500, outputTokens: 25, cachedInputTokens: 400, cacheWriteInputTokens: 70, cacheMeasuredInputTokens: paired } },
        { type: 'done', finishReason: 'stop' },
      ]),
    })

    await collect(test.result.createStream())

    expect(captureSummaryUsage).toHaveBeenCalledWith({
      inputTokens: 500, outputTokens: 25, ...(paired === undefined ? { cacheReadInputTokens: 400 } : {}), cacheWriteInputTokens: 70,
      requestSequence: 1, usageEventSemantics: 'final_snapshot',
    })
    expect(complete).toHaveBeenCalledOnce()
    expect(complete).toHaveBeenCalledWith({
      trigger: 'overflow_retry',
      checkpointStatus: 'persisted',
      tokenStats: {
        inputTokensBefore: 500,
        inputTokensAfter: 120,
        summaryTokens: 25,
      },
    })
    expect(fail).not.toHaveBeenCalled()
    expect(authorizeSummaryRequest).toHaveBeenCalledOnce()
    const observations = observeModelRequest.mock.calls.map(([entry]) => entry)
    expect(observations.map(entry => `${entry.kind}:${entry.phase}`)).toEqual(['summary:started', 'summary:usage', 'summary:finished', 'answer:started', 'answer:usage', 'answer:finished'])
    expect(new Set(observations.map(entry => entry.requestId)).size).toBe(2)
    expect(onAnswerSamplePrepared).toHaveBeenCalledWith({
      attributionMessages: [], sampledSystemPrompt: undefined, sampledTurnId: 'turn-1', externalPromptContext: [],
      checkpoint: compactedCheckpoint,
    })
  })

  it('reports a started compaction attempt without a persisted checkpoint as failed', async () => {
    const complete = vi.fn()
    const fail = vi.fn()
    const session = completedSession()
    const bind: BindDurableHbsHarnessCoreRuntime = async (input) => {
      const base = await bindRuntime(input)
      const modelRequest: HarnessModelRequest = createTestHarnessModelRequest({
        sessionId: input.sessionId,
        turnId: input.turnId,
        modelId: undefined,
        messages: Object.freeze([]),
        cacheHint: Object.freeze({ key: 'test-prefix', stablePrefixMessageCount: 0 }),
      })
      return {
        ...base,
        runtime: Object.freeze({
          async *runTurn(): AsyncGenerator<HarnessEvent> {
            try {
              await collect(input.summaryModel.stream(modelRequest))
            } catch {
              // Soft automatic compaction may continue with the legal raw context.
            }
            await collect(input.answerModel.stream(modelRequest))
            yield {
              type: 'turn_completed',
              sequence: 1,
              sessionId: input.sessionId,
              turnId: input.turnId,
              timestamp: 4,
              finishReason: 'stop',
              session,
            }
          },
          async getSession() {
            return session
          },
        }),
      }
    }
    let modelRequestCount = 0
    const test = factory({
      bindRuntime: bind,
      startContextCompactionTelemetry: () => ({
        captureSummaryUsage: vi.fn(),
        complete,
        fail,
      }),
      model: Object.freeze({
        async *stream() {
          modelRequestCount += 1
          if (modelRequestCount === 1) {
            throw new Error('summary provider unavailable')
          }
          yield { type: 'done' as const, finishReason: 'stop' as const }
        },
      }),
    })

    await collect(test.result.createStream())

    expect(modelRequestCount).toBe(2)
    expect(complete).not.toHaveBeenCalled()
    expect(fail).toHaveBeenCalledOnce()
    expect(fail).toHaveBeenCalledWith({
      failureReason: 'harness_core_compaction_stream_closed',
      checkpointStatus: 'failed',
    })
  })
})
