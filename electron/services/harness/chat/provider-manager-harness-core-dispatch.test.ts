// SPDX-License-Identifier: MPL-2.0
import { describe, expect, it, vi } from 'vitest'

import {
  UTF8_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
  createHarnessCore,
  createInMemoryHarnessStorage,
  createModelHarnessCompactor,
  type HarnessContextCheckpoint,
  type HarnessEvent,
  type HarnessExternalContext,
  type HarnessHostedToolDescriptor,
  type HarnessInputTokenEstimator,
  type HarnessModel,
  type HarnessModelEvent,
  type HarnessModelRequest,
  type HarnessSessionSnapshot,
  type HarnessToolDefinition,
} from '@hongbaoshu/harness-core'
import type {
  ChatChunk,
  DirectModelChatParams,
} from '../../ai/types'
import { getCapabilityBroker } from '../../ai/capability-broker'
import { OpenAIResponsesProvider } from '../../providers/openai-responses/provider'
import { GoogleGenerateContentProvider } from '../../providers/google-generate-content/provider'
import { createReasoningRuntimeConfig } from '@shared/runtime/reasoningRuntime'
import * as diagnostics from '../runtime-events/diagnostic-journal'
import { buildProviderRequestManifest } from '../../providers/protocol/provider-request-manifest'
import { providerTransportProgress, publishProviderRequestManifest } from '../../providers/protocol/provider-request-manifest-observer'
import { createTestHarnessModelRequest } from '../../providers/test-support'
import {
  HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND,
  type HarnessCoreRuntimeBinding,
} from './provider-manager-harness-model-adapter'
import type {
  BindDurableHbsHarnessCoreRuntime,
  DurableHbsHarnessCoreRuntimeBindingInput,
} from './durable-hbs-harness-core-runtime'
import { projectHbsChatMessageToHarnessContent } from './provider-manager-harness-message-codec'
import {
  createHarnessCoreAwareProviderStreamFactory,
  type HarnessCoreAnswerSampleObservation,
  type HarnessCoreContextCompactionTelemetryAttempt,
  type HarnessCoreAwareProviderStreamFactoryOptions,
} from './provider-manager-harness-core-dispatch'

const ROUTE = Object.freeze({
  kind: 'direct_model' as const,
  backendType: 'native_agent' as const,
  providerId: 'anthropic',
  modelId: 'claude-test',
  authOwner: 'host' as const,
})

const ONE_PIXEL_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='

function params(
  overrides: Partial<DirectModelChatParams> = {},
): DirectModelChatParams {
  return {
    messages: [{ role: 'user', content: 'hello' }],
    sessionId: 'session-1',
    model: 'claude-test',
    hostExecutionRoute: ROUTE,
    hostContextWindowCapability: {
      status: 'known',
      tokens: 20_000,
      source: 'user_override',
    },
    allowedTools: [],
    capabilityEntries: [],
    mcpServerAssets: [],
    requiresStructuredTools: false,
    ...overrides,
  }
}

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = []
  for await (const value of source) values.push(value)
  return values
}

function chunks(values: readonly ChatChunk[]): AsyncGenerator<ChatChunk> {
  return (async function* () {
    for (const value of values) yield value
  })()
}

function rawModel(
  events: readonly HarnessModelEvent[],
  requests: HarnessModelRequest[] = [],
  capabilities?: HarnessModel['capabilities'],
): HarnessModel {
  return Object.freeze({
    ...(capabilities === undefined ? {} : { capabilities }),
    async *stream(request: HarnessModelRequest) {
      requests.push(request)
      for (const event of events) yield event
    },
  })
}

function contextCheckpoint(
  overrides: Partial<HarnessContextCheckpoint> = {},
): HarnessContextCheckpoint {
  return Object.freeze({
    id: 'checkpoint-1',
    createdAt: 2,
    sourceMessageCount: 1,
    sourceMessageIds: Object.freeze(['historical-user-1']),
    summary: Object.freeze([{ type: 'text' as const, text: 'retained summary' }]),
    estimatedTokensBefore: 500,
    estimatedTokensAfter: 120,
    ...overrides,
  })
}

function completedSession(
  checkpoints: readonly HarnessContextCheckpoint[] = Object.freeze([]),
): HarnessSessionSnapshot {
  return Object.freeze({
    schemaVersion: 1,
    id: 'session-1',
    revision: 3,
    createdAt: 1,
    updatedAt: 4,
    messages: Object.freeze([]),
    turns: Object.freeze([{
      id: 'turn-1',
      status: 'completed' as const,
      startedAt: 2,
      completedAt: 4,
      inputMessageId: 'user-1',
      assistantMessageId: 'assistant-1',
      outputMessageIds: Object.freeze(['assistant-1']),
    }]),
    contextCheckpoints: Object.freeze([...checkpoints]),
  })
}

async function bindRuntime(
  input: Readonly<DurableHbsHarnessCoreRuntimeBindingInput>,
  maxAttempts = 1,
): Promise<HarnessCoreRuntimeBinding> {
  const runtime = createHarnessCore({
    model: input.answerModel,
    storage: createInMemoryHarnessStorage(),
    tools: [],
    compactor: createModelHarnessCompactor(input.summaryModel),
    inputTokenEstimator: input.inputTokenEstimator,
    planningInputTokenEstimator: input.planningInputTokenEstimator,
    config: { retry: { maxAttempts } },
  })
  return {
    runtime,
    turnInput: {
      sessionId: input.sessionId,
      turnId: input.turnId,
      inputMessageId: input.inputMessageId,
      assistantMessageId: input.assistantMessageId,
      message: projectHbsChatMessageToHarnessContent(input.currentUserMessage),
      context: input.externalContext,
      ...(input.hostedTools === undefined ? {} : { hostedTools: input.hostedTools }),
      ...(input.model === undefined ? {} : { modelId: input.model }),
      ...(input.systemPrompt === undefined ? {} : { systemPrompt: input.systemPrompt }),
      ...(input.systemPromptCachePrefixLength === undefined
        ? {} : { systemPromptCachePrefixLength: input.systemPromptCachePrefixLength }),
      ...(input.inputCapacityTokens === undefined
        ? {} : { inputCapacityTokens: input.inputCapacityTokens }),
      ...(input.autoCompactTriggerTokens === undefined
        ? {} : { autoCompactTriggerTokens: input.autoCompactTriggerTokens }),
      ...(input.initialInputTokenEstimate === undefined
        ? {} : { initialInputTokenEstimate: input.initialInputTokenEstimate }),
      ...(input.automaticTokenCompaction === undefined
        ? {} : { automaticTokenCompaction: input.automaticTokenCompaction }),
      ...(input.maxOutputTokens === undefined
        ? {} : { maxOutputTokens: input.maxOutputTokens }),
      ...(input.reasoning === undefined ? {} : { reasoning: input.reasoning }),
      ...(input.signal === undefined ? {} : { signal: input.signal }),
    },
  }
}

function durableTurn(
  overrides: Partial<NonNullable<
    Parameters<typeof createHarnessCoreAwareProviderStreamFactory>[0]['durableTurn']
  >> = {},
) {
  return {
    bindRuntime,
    turnId: 'turn-1',
    inputMessageId: 'user-1',
    assistantMessageId: 'assistant-1',
    runtimeAuthorityGeneration: 1,
    ...overrides,
  }
}

function factory(input: Readonly<{
  createParams?: () => DirectModelChatParams
  model?: HarnessModel
  leaseError?: ChatChunk
  transcriptHistoryProvenance?: 'host_history' | 'observed_core_v1'
  hasRawHarnessModel?: boolean
  includeDurableTurn?: boolean
  bindRuntime?: BindDurableHbsHarnessCoreRuntime
  externalContext?: readonly HarnessExternalContext[]
  providerName?: string
  providerImageTokenUpperBound?: number
  planningInputTokenEstimator?: Readonly<HarnessInputTokenEstimator>
  hasLegacyRuntimeTaskNotificationPrompt?: boolean
  onFirstAnswerSampleAccepted?: () => unknown
  onFirstAnswerSampleCommitted?: () => unknown
  authorizeAnswerRequest?: (request: Readonly<HarnessModelRequest>) => void
  authorizeSummaryRequest?: HarnessCoreAwareProviderStreamFactoryOptions['authorizeSummaryRequest']
  observeModelRequest?: HarnessCoreAwareProviderStreamFactoryOptions['observeModelRequest']
  onRequestProgress?: HarnessCoreAwareProviderStreamFactoryOptions['onRequestProgress']
  hostedTools?: readonly HarnessHostedToolDescriptor[]
  onAnswerSamplePrepared?: (observation: HarnessCoreAnswerSampleObservation) => void
  onAnswerSampleObserved?: HarnessCoreAwareProviderStreamFactoryOptions['onAnswerSampleObserved']
  onContextCompacted?: (checkpoint: HarnessContextCheckpoint) => void | Promise<void>
  startContextCompactionTelemetry?: () => HarnessCoreContextCompactionTelemetryAttempt
}> = {}) {
  const release = vi.fn()
  const acquire = vi.fn(() => ({
    ...(input.model === undefined ? {} : { model: input.model }),
    ...(input.leaseError === undefined ? {} : { error: input.leaseError }),
    ownerIdentity: 'owner-1',
    toolCallReferenceProtocol: 'anthropic-messages' as const,
    release,
  }))
  const bind = input.bindRuntime ?? bindRuntime
  const result = createHarnessCoreAwareProviderStreamFactory({
    providerManager: {
      acquireHarnessCoreSessionModelLease: acquire,
    },
    createParams: input.createParams ?? (() => params()),
    providerHistoryOwnership: 'host_full',
    transcriptHistoryProvenance: input.transcriptHistoryProvenance ?? 'host_history',
    providerName: input.providerName ?? 'anthropic-messages',
    hasRawHarnessModel: input.hasRawHarnessModel ?? true,
    planningInputTokenEstimator: input.planningInputTokenEstimator
      ?? UTF8_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
    continuation: false,
    hasDirectToolPromptProjection: false,
    externalContext: input.externalContext ?? Object.freeze([]),
    ...(input.providerImageTokenUpperBound === undefined
      ? {} : { providerImageTokenUpperBound: input.providerImageTokenUpperBound }),
    ...(input.hasLegacyRuntimeTaskNotificationPrompt === undefined
      ? {}
      : {
          hasLegacyRuntimeTaskNotificationPrompt:
            input.hasLegacyRuntimeTaskNotificationPrompt,
        }),
    ...(input.onFirstAnswerSampleAccepted === undefined
      ? {} : { onFirstAnswerSampleAccepted: input.onFirstAnswerSampleAccepted }),
    ...(input.onFirstAnswerSampleCommitted === undefined
      ? {} : { onFirstAnswerSampleCommitted: input.onFirstAnswerSampleCommitted }),
    ...(input.authorizeAnswerRequest === undefined ? {} : { authorizeAnswerRequest: input.authorizeAnswerRequest }),
    ...(input.authorizeSummaryRequest === undefined ? {} : { authorizeSummaryRequest: input.authorizeSummaryRequest }),
    ...(input.observeModelRequest === undefined ? {} : { observeModelRequest: input.observeModelRequest }),
    onRequestProgress: input.onRequestProgress,
    ...(input.onAnswerSamplePrepared === undefined
      ? {} : { onAnswerSamplePrepared: input.onAnswerSamplePrepared }),
    ...(input.onAnswerSampleObserved === undefined
      ? {} : { onAnswerSampleObserved: input.onAnswerSampleObserved }),
    ...(input.onContextCompacted === undefined
      ? {} : { onContextCompacted: input.onContextCompacted }),
    ...(input.startContextCompactionTelemetry === undefined
      ? {} : { startContextCompactionTelemetry: input.startContextCompactionTelemetry }),
    hasPersistedContextReplacement: false,
    ...(input.includeDurableTurn === false
      ? {}
      : {
          durableTurn: durableTurn({
            ...(input.hostedTools === undefined ? {} : { hostedTools: input.hostedTools }),
            bindRuntime: bind,
          }),
        }),
  })
  return { result, acquire, release }
}

describe('Harness Core Provider dispatch ownership', () => {
  it.each(['google_interactions', 'google_generate_content'] as const)('reports the actual %s wire and sends Low', async openaiProtocol => {
    const model = 'gemini-4-hydrogen'
    const interactions = openaiProtocol === 'google_interactions'
    const record = vi.spyOn(diagnostics, 'recordDiagnostic')
    const bodies: unknown[] = []
    const provider = new GoogleGenerateContentProvider({ provider: 'google', model, apiKey: 'test', openaiProtocol }, async (_, init) => {
      bodies.push(await new Response(init?.body).json())
      const frames = interactions ? [
        { event_type: 'interaction.created', interaction: { id: 'i' } },
        { event_type: 'step.start', index: 0, step: { type: 'model_output' } },
        { event_type: 'step.delta', index: 0, delta: { type: 'text', text: 'ok' } },
        { event_type: 'step.stop', index: 0 },
        { event_type: 'interaction.completed', interaction: { id: 'i', status: 'completed' } },
      ] : [{ candidates: [{ finishReason: 'STOP', content: { parts: [{ text: 'ok' }] } }] }]
      return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join(''), { headers: { 'content-type': 'text/event-stream' } })
    })
    try {
      const test = factory({
        providerName: provider.name, model: provider.harnessModel,
        createParams: () => params({ model, hostExecutionRoute: { ...ROUTE, providerId: 'google', modelId: model },
          reasoningConfig: createReasoningRuntimeConfig({ provider: 'google', model, tier: 'low' }) }),
      })
      const chunks = await collect(test.result.createStream())
      expect(chunks.some(chunk => chunk.type === 'text' && chunk.content === 'ok')).toBe(true)
      expect(bodies).toHaveLength(1)
      expect(bodies[0]).toMatchObject(interactions ? { generation_config: { thinking_level: 'low' } }
        : { generationConfig: { thinkingConfig: { thinkingLevel: 'LOW' } } })
      const timings = record.mock.calls.flat().filter(event => event.kind === 'provider_timing')
      expect(timings).toHaveLength(1)
      expect(timings[0]).toMatchObject({ protocol: interactions ? 'google-interactions' : 'google-generate-content',
        transport: 'http', modelTurn: 1, attempt: 1, wire: 1, firstChunkMs: expect.any(Number), streamMs: 0 })
    } finally { record.mockRestore(); provider.destroy() }
  })

  it('keeps progress and manifest callbacks live for normal answers', async () => {
    const progress = vi.fn()
    const onProviderRequestManifest = vi.fn()
    const test = factory({
      createParams: () => params({ onProviderRequestManifest }),
      onRequestProgress: progress,
      model: { async *stream(request) {
        const payload = { model: 'demo', messages: [{ role: 'user', content: 'hello' }] }
        publishProviderRequestManifest(request.cacheHint, buildProviderRequestManifest({
          operation: 'messages.create', protocol: 'anthropic-messages', model: payload.model,
          messages: payload.messages, wireRequest: payload,
        }))
        const report = providerTransportProgress(request.cacheHint)
        report?.('sent')
        report?.('connected')
        yield { type: 'text_delta' as const, delta: 'ordinary' }
        yield { type: 'done' as const, finishReason: 'stop' as const }
      } },
    })
    const chunks = await collect(test.result.createStream())
    expect(JSON.stringify(chunks)).toContain('ordinary')
    expect(onProviderRequestManifest).toHaveBeenCalledOnce()
    expect(progress.mock.calls.map(([value]) => value.status)).toEqual(['sent', 'connected', 'responding', 'completed'])
  })

  it('cancels during backoff without reporting another send or starting another sample', async () => {
    const controller = new AbortController()
    const requests: HarnessModelRequest[] = []
    const progress = vi.fn()
    const test = factory({
      model: rawModel([{ type: 'error', code: 'openai_http_503', message: 'busy', retryable: true }], requests),
      createParams: () => params({ signal: controller.signal }),
      bindRuntime: input => bindRuntime(input, 2),
      onRequestProgress: progress,
    })
    const phases = []
    for await (const chunk of test.result.createStream()) {
      if (chunk.type === 'metadata' && chunk.meta.providerRecovery !== undefined) {
        phases.push(chunk.meta.providerRecovery?.status ?? 'clear')
        if (chunk.meta.providerRecovery?.status === 'waiting') controller.abort()
      }
    }
    expect(phases).toEqual(['waiting', 'clear'])
    expect(requests).toHaveLength(1)
    expect(progress.mock.calls).toEqual([[{
      requestId: 'turn-1:request:1:1', status: 'failed', turnSequence: 1, attempt: 1, wire: 0,
    }]])
  })

  it('reports a real Responses retry between backoff and first output without settling at HTTP headers', async () => {
    const phases: string[] = []
    const model = 'gpt-5'
    let sends = 0
    const providerFetch = vi.fn<typeof fetch>(async () => {
      phases.push('fetch')
      if (++sends === 1) return Response.json({ error: { message: 'busy' } }, { status: 503 })
      const item = { type: 'message', role: 'assistant', id: 'msg-1', status: 'completed',
        content: [{ type: 'output_text', text: 'answer', annotations: [] }] }
      const response = { id: 'resp-1', status: 'completed', output: [item], usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } }
      const body = [
        { type: 'response.created', response: { ...response, status: 'in_progress', output: [] } },
        { type: 'response.output_item.added', output_index: 0, item: { ...item, status: 'in_progress', content: [] } },
        { type: 'response.output_item.done', output_index: 0, item },
        { type: 'response.completed', response },
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
      return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
    })
    const provider = new OpenAIResponsesProvider({ provider: 'openai', model, apiKey: 'test', providerFetch })
    const test = factory({
      providerName: provider.name, model: provider.harnessModel,
      createParams: () => params({ model, hostExecutionRoute: { ...ROUTE, providerId: 'openai', modelId: model } }),
      bindRuntime: input => bindRuntime(input, 2),
      onRequestProgress: state => phases.push(`${state.status}:${state.attempt}:${state.turnSequence}`),
    })
    try {
      for await (const chunk of test.result.createStream()) {
        if (chunk.type === 'metadata' && chunk.meta.providerRecovery !== undefined) {
          phases.push(chunk.meta.providerRecovery?.status ?? 'clear')
        } else if (chunk.type === 'text' || chunk.type === 'done' || chunk.type === 'error') phases.push(chunk.type)
      }
      expect(phases).toEqual([
        'fetch', 'sent:1:1', 'failed:1:1', 'waiting', 'retrying',
        'fetch', 'sent:2:1', 'connected:2:1', 'responding:2:1', 'clear', 'text', 'completed:2:1', 'done',
      ])
      expect(providerFetch).toHaveBeenCalledTimes(2)
    } finally { provider.destroy() }
  })

  it.each([
    { events: [{ type: 'done' }], active: false },
    { events: [{ type: 'text_delta', delta: '  \n ' }, { type: 'done' }], active: false },
    { events: [{ type: 'text_delta', delta: 'A result' }, { type: 'done' }], active: true },
    { events: [{ type: 'reasoning_delta', delta: 'Working through the next step' }, { type: 'done' }], active: true },
  ] as Array<{ events: HarnessModelEvent[]; active: boolean }>)('reports actual answer activity ($active) independently of token usage', async ({ events, active }) => {
    const observeModelRequest = vi.fn()
    const { result } = factory({ model: rawModel(events), observeModelRequest })
    await collect(result.createStream())
    expect(observeModelRequest.mock.calls.map(([observation]) => observation).filter(observation => observation.phase === 'finished'))
      .toEqual([expect.objectContaining({ kind: 'answer', hasActivity: active })])
  })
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

  it('runs an admitted direct-model turn only through the retained raw model', async () => {
    const requests: HarnessModelRequest[] = []
    const test = factory({
      model: rawModel([
        { type: 'text_delta', delta: 'core' },
        { type: 'done', finishReason: 'stop' },
      ], requests),
    })

    await expect(collect(test.result.createStream())).resolves.toEqual([
      { type: 'attempt_started', content: '', modelTurn: 1, attempt: 1, requestId: 'turn-1:request:1:1' },
      { type: 'text', content: 'core' },
      { type: 'done', content: '', finishReason: 'stop' },
    ])
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({
      sessionId: 'session-1',
      modelId: 'claude-test',
    })
    expect(test.acquire).toHaveBeenCalledOnce()
    expect(test.release).toHaveBeenCalledOnce()
  })

  it('projects HBS reasoning controls through the provider-neutral Core request', async () => {
    const requests: HarnessModelRequest[] = []
    const test = factory({
      createParams: () => params({
        reasoningConfig: {
          enabled: true,
          budgetTokens: 4_096,
          codexReasoningLevel: 'high',
          summary: { requested: true, supported: true, streaming: true },
          capability: { supportsBudgetTokens: true },
        } as DirectModelChatParams['reasoningConfig'],
      }),
      model: rawModel([
        { type: 'text_delta', delta: 'core' },
        { type: 'done', finishReason: 'stop' },
      ], requests),
    })

    await collect(test.result.createStream())

    expect(requests).toHaveLength(1)
    expect(requests[0]?.reasoning).toEqual({
      enabled: true,
      effort: 'high',
      budgetTokens: 4_096,
      summary: 'auto',
    })
    expect(Object.isFrozen(requests[0]?.reasoning)).toBe(true)
  })

  it('passes projected external context through the durable Core turn', async () => {
    const requests: HarnessModelRequest[] = []
    const externalContext: readonly HarnessExternalContext[] = [{
      id: 'runtime-facts.v1',
      label: 'Runtime facts',
      content: [{ type: 'text', text: 'status=completed' }],
      metadata: { source: 'host-projection' },
    }]
    const test = factory({
      externalContext,
      hasLegacyRuntimeTaskNotificationPrompt: false,
      model: rawModel([
        { type: 'text_delta', delta: 'core' },
        { type: 'done', finishReason: 'stop' },
      ], requests),
    })

    await collect(test.result.createStream())

    expect(requests).toHaveLength(1)
    expect(requests[0]?.context).toEqual(externalContext)
  })

  it('admits supported external-context images without a token upper-bound proof', async () => {
    const bind = vi.fn(bindRuntime)
    const test = factory({
      bindRuntime: bind,
      createParams: () => params({
        hostProviderVisionCapability: 'supported',
        hostProviderImageMediaTypes: ['image/png'],
      }),
      externalContext: [{
        id: 'map-context',
        content: [{
          type: 'image',
          source: {
            type: 'base64',
            mediaType: 'image/png',
            data: ONE_PIXEL_PNG_BASE64,
          },
          width: 1,
          height: 1,
        }],
      }],
      model: rawModel([{ type: 'done', finishReason: 'stop' }]),
    })

    await collect(test.result.createStream())

    expect(test.acquire).toHaveBeenCalledOnce()
    expect(bind).toHaveBeenCalledOnce()
  })

  it('admits a validated external-context image with an exact Provider bound', async () => {
    const requests: HarnessModelRequest[] = []
    const test = factory({
      createParams: () => params({
        hostProviderVisionCapability: 'supported',
        hostProviderImageMediaTypes: ['image/png'],
      }),
      providerImageTokenUpperBound: HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND,
      externalContext: [{
        id: 'map-context',
        content: [{
          type: 'image',
          source: {
            type: 'base64',
            mediaType: 'image/png',
            data: ONE_PIXEL_PNG_BASE64,
          },
          width: 1,
          height: 1,
        }],
      }],
      model: rawModel([{ type: 'done', finishReason: 'stop' }], requests),
    })

    await collect(test.result.createStream())

    expect(requests[0]?.context[0]?.content[0]).toMatchObject({
      type: 'image',
      source: { type: 'base64', mediaType: 'image/png' },
    })
  })

  it('rejects OpenAI Codex non-auto image detail before model acquisition', () => {
    const test = factory({
      providerName: 'openai-codex-oauth',
      createParams: () => params({
        messages: [{
          role: 'user',
          content: 'inspect',
          images: [{
            type: 'image',
            mediaType: 'image/png',
            data: ONE_PIXEL_PNG_BASE64,
            detail: 'high',
          }],
        }],
        hostProviderVisionCapability: 'supported',
        hostProviderImageMediaTypes: ['image/png'],
      }),
      providerImageTokenUpperBound: HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND,
      model: rawModel([{ type: 'done', finishReason: 'stop' }]),
    })

    expect(() => test.result.createStream()).toThrow(
      'Harness Core dispatch eligibility changed after turn admission.',
    )
    expect(test.acquire).not.toHaveBeenCalled()
  })

  it('dispatches all admitted current-user and external images without an upload-batch cap', async () => {
    const requests: HarnessModelRequest[] = []
    const test = factory({
      createParams: () => params({
        messages: [{
          role: 'user',
          content: 'inspect every map',
          images: Array.from({ length: 8 }, () => ({
            type: 'image' as const,
            mediaType: 'image/png' as const,
            data: ONE_PIXEL_PNG_BASE64,
            detail: 'auto' as const,
          })),
        }],
        hostProviderVisionCapability: 'supported',
        hostProviderImageMediaTypes: ['image/png'],
      }),
      providerImageTokenUpperBound: HBS_HARNESS_CORE_IMAGE_TOKEN_UPPER_BOUND,
      externalContext: [{
        id: 'ninth-map',
        content: [{
          type: 'image',
          source: {
            type: 'base64',
            mediaType: 'image/png',
            data: ONE_PIXEL_PNG_BASE64,
          },
        }],
      }],
      model: rawModel([{ type: 'done', finishReason: 'stop' }], requests),
    })

    const chunks = await collect(test.result.createStream())
    expect(chunks.some(chunk => chunk.type === 'error')).toBe(false)
    expect(requests).toHaveLength(1)
    const images = [...requests[0]!.messages, ...requests[0]!.context].flatMap(entry => entry.content.filter(part => part.type === 'image'))
    expect(images).toHaveLength(9)
    expect(images.every(image => image.source.type === 'base64' && image.source.data === ONE_PIXEL_PNG_BASE64)).toBe(true)
    expect(test.acquire).toHaveBeenCalledOnce()
    expect(test.release).toHaveBeenCalledOnce()
  })

  it('retains explicit current-user and external image details on a GPT-6 subscription route', async () => {
    const requests: HarnessModelRequest[] = []
    const test = factory({
      providerName: 'openai-codex-oauth',
      createParams: () => params({
        model: 'gpt-6.2-sol',
        messages: [{ role: 'user', content: 'inspect', images: [{
          type: 'image', mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64, detail: 'high',
        }] }],
        hostProviderVisionCapability: 'supported', hostProviderImageMediaTypes: ['image/png'],
      }),
      externalContext: [{ id: 'test-image', content: [{
        type: 'image', source: { type: 'base64', mediaType: 'image/png', data: ONE_PIXEL_PNG_BASE64 }, detail: 'original',
      }] }],
      model: rawModel([{ type: 'done', finishReason: 'stop' }], requests),
    })
    await collect(test.result.createStream())
    expect(requests).toHaveLength(1)
    const images = [...requests[0]!.messages, ...requests[0]!.context].flatMap(message =>
      message.content.filter(part => part.type === 'image').map(part => part.detail))
    expect(images).toEqual(['high', 'original'])
  })

  it('fails closed without falling back when a Core-owned turn retains a legacy prompt overlay', () => {
    const test = factory({
      externalContext: [{
        id: 'other-context.v1',
        content: [{ type: 'text', text: 'ordinary external fact' }],
      }],
      hasLegacyRuntimeTaskNotificationPrompt: true,
      model: rawModel([{ type: 'done', finishReason: 'stop' }]),
    })

    expect(() => test.result.createStream()).toThrow(
      'Harness Core dispatch eligibility changed after turn admission.',
    )
    expect(test.acquire).not.toHaveBeenCalled()
  })

  it('fails before sampling when a Core owner has no durable binding', () => {
    const test = factory({
      model: rawModel([{ type: 'done', finishReason: 'stop' }]),
      includeDurableTurn: false,
    })

    expect(() => test.result.createStream()).toThrow(
      'Harness Core dispatch requires a durable Core turn binding.',
    )
  })

  it('fails closed when the raw capability disappears between admission and lease', async () => {
    const bind = vi.fn(bindRuntime)
    const test = factory({
      hasRawHarnessModel: true,
      leaseError: {
        type: 'error',
        code: 'harness_core_model_provider_unsupported',
        content: 'raw model disappeared',
      },
      bindRuntime: bind,
    })

    await expect(collect(test.result.createStream())).resolves.toEqual([
      {
        type: 'error',
        code: 'harness_core_model_provider_unsupported',
        content: 'raw model disappeared',
      },
    ])
    expect(bind).not.toHaveBeenCalled()
    expect(test.release).toHaveBeenCalledOnce()
  })

  it('never falls back after the raw model reports an error', async () => {
    const test = factory({
      model: rawModel([{
        type: 'error',
        code: 'provider_failed',
        message: 'provider failed',
        retryable: false,
      }]),
    })

    await expect(collect(test.result.createStream())).resolves.toEqual([
      { type: 'attempt_started', content: '', modelTurn: 1, attempt: 1, requestId: 'turn-1:request:1:1' },
      expect.objectContaining({
        type: 'error',
        code: 'provider_failed',
        content: 'provider failed',
      }),
    ])
  })

  it('never falls back when the durable Core binder fails', async () => {
    const test = factory({
      model: rawModel([{ type: 'done', finishReason: 'stop' }]),
      bindRuntime: async () => {
        throw new Error('durable binding failed')
      },
    })

    await expect(collect(test.result.createStream()))
      .rejects.toThrow('durable binding failed')
    expect(test.release).toHaveBeenCalledOnce()
  })

  it('observes exact raw answer requests without re-entering Provider chat', async () => {
    const onAnswerSamplePrepared = vi.fn()
    const requests: HarnessModelRequest[] = []
    const model = rawModel([
      { type: 'text_delta', delta: 'answer' },
      { type: 'done', finishReason: 'stop' },
    ], requests)
    const release = vi.fn()
    const result = createHarnessCoreAwareProviderStreamFactory({
      providerManager: {
        acquireHarnessCoreSessionModelLease: vi.fn(() => ({
          model,
          release,
        })),
      },
      createParams: () => params({
        systemPrompt: 'stable system',
        systemPromptCachePrefixLength: 'stable'.length,
      }),
      providerHistoryOwnership: 'host_full',
      transcriptHistoryProvenance: 'host_history',
      providerName: 'anthropic-messages',
      hasRawHarnessModel: true,
      planningInputTokenEstimator: UTF8_APPROXIMATE_INPUT_TOKEN_ESTIMATOR,
      continuation: false,
      hasDirectToolPromptProjection: false,
      externalContext: Object.freeze([]),
      hasLegacyRuntimeTaskNotificationPrompt: false,
      hasPersistedContextReplacement: false,
      durableTurn: durableTurn(),
      onAnswerSamplePrepared,
    })

    await collect(result.createStream())
    expect(onAnswerSamplePrepared).toHaveBeenCalledWith({
      attributionMessages: [{ role: 'user', content: 'hello' }],
      sampledSystemPrompt: 'stable system', sampledTurnId: 'turn-1', externalPromptContext: [],
      systemPrompt: 'stable system',
    })
    expect(requests[0]?.systemPromptCachePrefixLength).toBe('stable'.length)
    expect(release).toHaveBeenCalledOnce()
  })

  it('publishes the exact observed answer prompt only after sampling begins', async () => {
    const order: string[] = []
    const prepared = vi.fn((_observation: HarnessCoreAnswerSampleObservation) => order.push('prepared'))
    const observed = vi.fn((_observation: HarnessCoreAnswerSampleObservation | undefined) => order.push('observed'))
    const requests: HarnessModelRequest[] = []
    const bind: BindDurableHbsHarnessCoreRuntime = async (input) => bindRuntime({
      ...input,
      answerModel: {
        async *stream(request) {
          yield* input.answerModel.stream({
            ...request,
            messages: Object.freeze([
              Object.freeze({ role: 'system' as const, content: Object.freeze([
                Object.freeze({ type: 'text' as const, text: 'Core system addition' }),
              ]) }),
              ...request.messages,
            ]),
          })
        },
      },
    })
    const test = factory({
      bindRuntime: bind,
      createParams: () => params({ systemPrompt: 'stable system' }),
      onAnswerSamplePrepared: prepared,
      onAnswerSampleObserved: observed,
      model: {
        async *stream(request) {
          requests.push(request)
          order.push('sampling')
          expect(observed).not.toHaveBeenCalled()
          yield { type: 'text_delta' as const, delta: 'answer' }
          yield { type: 'done' as const, finishReason: 'stop' as const }
        },
      },
    })

    await collect(test.result.createStream())

    expect(observed).toHaveBeenCalledOnce()
    expect(observed).toHaveBeenCalledWith({
      attributionMessages: [{ role: 'user', content: 'hello' }],
      sampledSystemPrompt: 'stable system', sampledTurnId: 'turn-1', externalPromptContext: [],
      systemPrompt: 'stable system\n\nCore system addition',
    })
    expect(observed.mock.calls[0]?.[0]).toBe(prepared.mock.calls[0]?.[0])
    expect(requests[0]?.systemPrompt).toBe('stable system')
    expect(order).toEqual(['prepared', 'sampling', 'observed'])
  })

  it.each([
    { label: 'an initial Provider error', events: [{ type: 'error', message: 'rejected', retryable: false }] as HarnessModelEvent[] },
    { label: 'an empty Provider stream', events: [] as HarnessModelEvent[] },
  ])('does not publish a prompt for $label', async ({ events }) => {
    const prepared = vi.fn()
    const observed = vi.fn()
    const test = factory({
      onAnswerSamplePrepared: prepared,
      onAnswerSampleObserved: observed,
      model: rawModel(events),
    })

    await collect(test.result.createStream())

    expect(prepared).toHaveBeenCalledOnce()
    expect(observed).not.toHaveBeenCalled()
  })

  it('does not publish a prompt when cancellation precedes the first model event', async () => {
    const controller = new AbortController()
    const observed = vi.fn()
    const test = factory({
      createParams: () => params({ signal: controller.signal }),
      onAnswerSampleObserved: observed,
      model: {
        async *stream() {
          controller.abort()
          yield { type: 'text_delta' as const, delta: 'late output' }
        },
      },
    })

    await collect(test.result.createStream())

    expect(observed).not.toHaveBeenCalled()
  })

  it('does not publish a prompt when Host authorization refuses sampling', async () => {
    const observed = vi.fn()
    const sampled = vi.fn()
    const test = factory({
      authorizeAnswerRequest: () => { throw new Error('revoked') },
      onAnswerSampleObserved: observed,
      model: {
        async *stream() {
          sampled()
          yield { type: 'done' as const, finishReason: 'stop' as const }
        },
      },
    })

    await collect(test.result.createStream())

    expect(sampled).not.toHaveBeenCalled()
    expect(observed).not.toHaveBeenCalled()
  })

  it('keeps sampling independent from prompt-observation failures', async () => {
    const observed = vi.fn(() => { throw new Error('diagnostic publication failed') })
    const test = factory({
      onAnswerSamplePrepared: () => { throw new Error('diagnostic preparation failed') },
      onAnswerSampleObserved: observed,
      model: rawModel([
        { type: 'text_delta', delta: 'answer' },
        { type: 'done', finishReason: 'stop' },
      ]),
    })

    const output = await collect(test.result.createStream())

    expect(observed).toHaveBeenCalledOnce()
    expect(output).toContainEqual({ type: 'text', content: 'answer' })
    expect(output).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'done' })]))
  })

  it('projects valid base64 image tool results into deterministic attribution digests and fails closed on unprojectable URL images', async () => {
    const prepared = vi.fn()
    const observed = vi.fn()
    const bind: BindDurableHbsHarnessCoreRuntime = async (input) => bindRuntime({
      ...input,
      answerModel: {
        async *stream(request) {
          yield* input.answerModel.stream({
            ...request,
            messages: Object.freeze([
              ...request.messages,
              Object.freeze({
                role: 'assistant' as const,
                content: Object.freeze([]),
                toolCalls: Object.freeze([Object.freeze({
                  id: 'image-call', name: 'inspect_image', arguments: Object.freeze({}), argumentsJson: '{}',
                })]),
              }),
              Object.freeze({
                role: 'tool' as const,
                content: Object.freeze([
                  Object.freeze({ type: 'text' as const, text: '{"ok":true}' }),
                  Object.freeze({
                    type: 'image' as const,
                    source: Object.freeze({ type: 'base64' as const, mediaType: 'image/png' as const, data: ONE_PIXEL_PNG_BASE64 }),
                    width: 1, height: 1,
                  }),
                ]),
                toolResult: Object.freeze({
                  callId: 'image-call', toolName: 'inspect_image', status: 'completed' as const, isError: false,
                }),
              }),
            ]),
          })
        },
      },
    })
    const test = factory({
      bindRuntime: bind,
      onAnswerSamplePrepared: prepared,
      onAnswerSampleObserved: observed,
      model: rawModel([{ type: 'done', finishReason: 'stop' }]),
    })

    const output = await collect(test.result.createStream())

    expect(prepared).toHaveBeenCalledOnce()
    const attribution = prepared.mock.calls[0]?.[0]
    expect(attribution?.attributionMessages).toHaveLength(2)
    expect(attribution?.attributionMessages[1]?.toolCalls?.[0]).toMatchObject({
      id: 'image-call',
      name: 'inspect_image',
      status: 'completed',
      result: expect.stringMatching(/^\{"ok":true\}\[hbs_tool_image mediaType=image\/png detail=auto width=1 height=1 sha256=[a-f0-9]{64}\]$/u),
    })
    expect(observed).toHaveBeenCalledExactlyOnceWith(attribution)
    expect(output).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'done' })]))

    // Unprojectable URL tool-result images still fail closed to undefined observation
    const badPrepared = vi.fn()
    const badObserved = vi.fn()
    const badTest = factory({
      bindRuntime: async (input) => bindRuntime({
        ...input,
        answerModel: {
          async *stream(request) {
            yield* input.answerModel.stream({
              ...request,
              messages: Object.freeze([
                ...request.messages,
                Object.freeze({
                  role: 'assistant' as const,
                  content: Object.freeze([]),
                  toolCalls: Object.freeze([Object.freeze({
                    id: 'url-image-call', name: 'inspect_image', arguments: Object.freeze({}), argumentsJson: '{}',
                  })]),
                }),
                Object.freeze({
                  role: 'tool' as const,
                  content: Object.freeze([Object.freeze({
                    type: 'image' as const,
                    source: Object.freeze({ type: 'url' as const, url: 'https://example.com/pixel.png' }),
                  })]),
                  toolResult: Object.freeze({
                    callId: 'url-image-call', toolName: 'inspect_image', status: 'completed' as const, isError: false,
                  }),
                }),
              ]),
            })
          },
        },
      }),
      onAnswerSamplePrepared: badPrepared,
      onAnswerSampleObserved: badObserved,
      model: rawModel([{ type: 'done', finishReason: 'stop' }]),
    })
    await collect(badTest.result.createStream())
    expect(badPrepared).not.toHaveBeenCalled()
    expect(badObserved).toHaveBeenCalledExactlyOnceWith(undefined)
  })

  it('records the exact context and tools from an actual answer request', async () => {
    const sessionId = 'session-prefix-snapshot'
    const broker = getCapabilityBroker()
    broker.clearSession(sessionId)
    const routeIdentity = Object.freeze({
      provider: 'anthropic',
      backendType: 'native_agent',
      productRoute: 'anthropic',
      endpointFingerprint: 'ep_0123456789abcdef',
      model: 'claude-test',
      modelVersion: 'claude-test',
    })
    const context = Object.freeze([Object.freeze({
      id: 'runtime-facts.v1',
      label: 'Runtime facts',
      content: Object.freeze([Object.freeze({
        type: 'text' as const,
        text: 'status=completed',
      })]),
      metadata: Object.freeze({ source: 'host-projection' }),
    })]) satisfies readonly HarnessExternalContext[]
    const tools = Object.freeze([Object.freeze({
      name: 'inspect',
      description: 'Inspect one target',
      inputSchema: Object.freeze({
        type: 'object' as const,
        properties: Object.freeze({
          target: Object.freeze({ type: 'string' }),
        }),
        required: Object.freeze(['target']),
        additionalProperties: false,
      }),
    })]) satisfies readonly HarnessToolDefinition[]
    const providerRequests: HarnessModelRequest[] = []
    const model: HarnessModel = Object.freeze({
      async *stream(request: HarnessModelRequest) {
        providerRequests.push(request)
        expect(broker.getHarnessCoreRequestPrefix(sessionId)).toBeUndefined()
        const manifest = buildProviderRequestManifest({ protocol: 'anthropic-messages', operation: 'messages.create',
          messages: [], tools: [{ name: 'inspect', input_schema: { private: true } }, { type: 'web_search_20250305', name: 'web_search' }] })
        expect(publishProviderRequestManifest(request.cacheHint, manifest)).toBe(true)
        yield { type: 'done' as const, finishReason: 'stop' as const }
      },
    })
    const session = Object.freeze({
      ...completedSession(),
      id: sessionId,
    })
    const bind: BindDurableHbsHarnessCoreRuntime = async (input) => {
      const base = await bindRuntime(input)
      const request: HarnessModelRequest = createTestHarnessModelRequest({
        sessionId: input.sessionId,
        turnId: input.turnId,
        modelId: undefined,
        messages: Object.freeze([Object.freeze({
          role: 'user' as const,
          content: Object.freeze([Object.freeze({
            type: 'text' as const,
            text: 'inspect it',
          })]),
        })]),
        context,
        tools,
        cacheHint: Object.freeze({
          key: 'answer-prefix-snapshot',
          stablePrefixMessageCount: 1,
        }),
        reasoning: Object.freeze({ enabled: false, effort: 'none', summary: 'none' }),
      })
      return {
        ...base,
        runtime: Object.freeze({
          async *runTurn(): AsyncGenerator<HarnessEvent> {
            await collect(input.answerModel.stream(request))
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
    const test = factory({
      createParams: () => params({
        sessionId,
        onProviderRequestManifest: vi.fn(),
        hostContextWindowCapability: {
          status: 'known',
          tokens: 20_000,
          source: 'user_override',
          identity: routeIdentity,
        },
      }),
      bindRuntime: bind,
      model,
    })

    try {
      await collect(test.result.createStream())

      expect(providerRequests).toHaveLength(1)
      expect(broker.getHarnessCoreRequestPrefix(sessionId)).toEqual({
        routeIdentity,
        context: providerRequests[0]!.context,
        tools: providerRequests[0]!.tools,
        providerDeclaration: { protocol: 'anthropic-messages', tools: [
          { name: 'inspect' }, { type: 'web_search_20250305', name: 'web_search' },
        ] },
        reasoning: { enabled: false, effort: 'none', summary: 'none' },
      })
    } finally {
      broker.clearSession(sessionId)
    }
  })

  it('keeps the last valid prefix when the next answer request starts with an error', async () => {
    const sessionId = 'session-prefix-error'
    const broker = getCapabilityBroker()
    broker.clearSession(sessionId)
    const routeIdentity = Object.freeze({
      provider: 'anthropic',
      backendType: 'native_agent',
      productRoute: 'anthropic',
      endpointFingerprint: 'ep_0123456789abcdef',
      model: 'claude-test',
      modelVersion: 'claude-test',
    })
    const previous = Object.freeze({
      routeIdentity,
      context: Object.freeze([Object.freeze({
        id: 'previous-context',
        content: Object.freeze([Object.freeze({
          type: 'text' as const,
          text: 'last successful request',
        })]),
      })]),
      tools: Object.freeze([]),
    })
    broker.recordHarnessCoreRequestPrefix(sessionId, previous)
    const test = factory({
      createParams: () => params({
        sessionId,
        hostContextWindowCapability: {
          status: 'known',
          tokens: 20_000,
          source: 'user_override',
          identity: routeIdentity,
        },
      }),
      model: rawModel([{
        type: 'error',
        code: 'provider_failed_before_sample',
        message: 'failed before a usable event',
        retryable: false,
      }]),
    })

    try {
      await collect(test.result.createStream())

      expect(broker.getHarnessCoreRequestPrefix(sessionId)).toEqual(previous)
    } finally {
      broker.clearSession(sessionId)
    }
  })

  it('routes an exact Provider manifest through the turn-scoped Host observer', async () => {
    const manifest = buildProviderRequestManifest({
      protocol: 'openai-compatible',
      operation: 'chat.completions.create',
      messages: [{ role: 'user', content: 'hello' }],
    })
    const onProviderRequestManifest = vi.fn()
    const model: HarnessModel = Object.freeze({
      async *stream(request: HarnessModelRequest) {
        expect(publishProviderRequestManifest(request.cacheHint, manifest)).toBe(true)
        yield { type: 'done' as const, finishReason: 'stop' as const }
      },
    })
    const test = factory({
      model,
      createParams: () => params({ onProviderRequestManifest }),
    })

    await collect(test.result.createStream())

    expect(onProviderRequestManifest).toHaveBeenCalledOnce()
    expect(onProviderRequestManifest).toHaveBeenCalledWith(manifest)
    expect(test.release).toHaveBeenCalledOnce()
  })

  it('keeps observing after a complete tool exchange without splitting its pairing', async () => {
    const onAnswerSamplePrepared = vi.fn()
    const providerRequests: HarnessModelRequest[] = []
    const session = completedSession()
    const bind: BindDurableHbsHarnessCoreRuntime = async (input) => {
      const base = await bindRuntime(input)
      const request = (
        messages: HarnessModelRequest['messages'],
      ): HarnessModelRequest => createTestHarnessModelRequest({
        sessionId: input.sessionId,
        turnId: input.turnId,
        modelId: undefined,
        messages,
        cacheHint: Object.freeze({ key: 'tool-observation', stablePrefixMessageCount: 1 }),
      })
      const currentUser = Object.freeze({
        role: 'user' as const,
        content: Object.freeze([Object.freeze({
          type: 'text' as const,
          text: 'inspect it',
        })]),
      })
      const firstRequest = request(Object.freeze([currentUser]))
      const secondRequest = request(Object.freeze([
        currentUser,
        Object.freeze({
          role: 'assistant' as const,
          content: Object.freeze([]),
          toolCalls: Object.freeze([Object.freeze({
            id: 'call-observed',
            name: 'inspect',
            arguments: Object.freeze({ target: 'sample' }),
            argumentsJson: '{"target":"sample"}',
          })]),
        }),
        Object.freeze({
          role: 'tool' as const,
          content: Object.freeze([Object.freeze({
            type: 'text' as const,
            text: 'inspection result',
          })]),
          toolResult: Object.freeze({
            callId: 'call-observed',
            toolName: 'inspect',
            status: 'completed' as const,
            isError: false,
          }),
        }),
      ]))
      return {
        ...base,
        runtime: Object.freeze({
          async *runTurn(): AsyncGenerator<HarnessEvent> {
            await collect(input.answerModel.stream(firstRequest))
            await collect(input.answerModel.stream(secondRequest))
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
    const test = factory({
      bindRuntime: bind,
      onAnswerSamplePrepared,
      model: rawModel([{ type: 'done', finishReason: 'stop' }], providerRequests),
    })

    await collect(test.result.createStream())

    expect(onAnswerSamplePrepared).toHaveBeenCalledTimes(2)
    const secondObservation = onAnswerSamplePrepared.mock.calls[1]?.[0]
    expect(secondObservation).toMatchObject({
      attributionMessages: [
        { role: 'user', content: 'inspect it' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{
            id: 'call-observed',
            name: 'inspect',
            arguments: { target: 'sample' },
            argumentsJson: '{"target":"sample"}',
            status: 'completed',
            result: 'inspection result',
          }],
        },
      ],
    })
    const observedArguments = secondObservation?.attributionMessages[1]?.toolCalls?.[0]?.arguments
    const providerArguments = providerRequests[1]?.messages[1]?.toolCalls?.[0]?.arguments
    expect(observedArguments).toBe(providerArguments)
    expect(Object.isFrozen(observedArguments)).toBe(true)
    expect(Reflect.set(observedArguments as object, 'target', 'mutated')).toBe(false)
    expect(providerArguments).toEqual({ target: 'sample' })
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

  it('accepts projected external context exactly before the first raw answer sample', async () => {
    const order: string[] = []
    const onFirstAnswerSampleAccepted = vi.fn(() => order.push('accepted'))
    const test = factory({
      externalContext: [{
        id: 'runtime-facts.v1',
        content: [{ type: 'text', text: 'status=completed' }],
      }],
      onFirstAnswerSampleAccepted,
      model: Object.freeze({
        async *stream() {
          order.push('sampled')
          yield { type: 'done' as const, finishReason: 'stop' as const }
        },
      }),
    })

    await collect(test.result.createStream())

    expect(onFirstAnswerSampleAccepted).toHaveBeenCalledOnce()
    expect(order).toEqual(['accepted', 'sampled'])
  })

  it('rechecks Host authorization before a Provider continuation without entering the revoked sample', async () => {
    let authorized = true
    const sampled = vi.fn()
    const authorizeAnswerRequest = vi.fn(() => { if (!authorized) throw new Error('provider search authorization revoked') })
    const test = factory({
      authorizeAnswerRequest,
      hostedTools: [{ capability: 'web.search', profileId: 'anthropic-messages:web_search_20250305' }],
      model: {
        async *stream() {
          sampled()
          yield { type: 'text_delta' as const, delta: 'Searching…' }
          yield { type: 'provider_continuation' as const, continuation: { schemaVersion: 1 as const, provider: 'anthropic', protocol: 'anthropic-messages', data: { content: [] } } }
          authorized = false
          yield { type: 'done' as const, nextAction: 'provider_continuation' as const }
        },
      },
    })
    const chunks = await collect(test.result.createStream())
    expect(sampled).toHaveBeenCalledOnce()
    expect(authorizeAnswerRequest).toHaveBeenCalledTimes(2)
    expect(chunks).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'done', outcome: expect.objectContaining({ status: 'incomplete', message: 'provider search authorization revoked' }) })]))
  })

  it.each([
    ['no output', [] as HarnessModelEvent[], 'incomplete'],
    ['partial text', [{ type: 'text_delta', delta: 'Already started' }] as HarnessModelEvent[], 'interrupted'],
    ['observed activity', [{ type: 'provider_activity', activity: { id: 'search-1', tool: 'web_search', provider: 'anthropic', protocol: 'anthropic-messages', status: 'running', declared: true } }] as HarnessModelEvent[], 'interrupted'],
  ])('retains the unsupported failure retry boundary with %s', async (_label, preceding, expected) => {
    const requests: HarnessModelRequest[] = []
    const test = factory({
      hostedTools: [{ capability: 'web.search', profileId: 'anthropic-messages:web_search_20250305' }],
      model: rawModel([...preceding, { type: 'error', code: 'provider_hosted_search_unsupported', message: 'This model does not support web_search.' }], requests),
    })
    const chunks = await collect(test.result.createStream())
    expect(requests).toHaveLength(1)
    if (expected === 'incomplete') {
      expect(chunks).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'done', outcome: expect.objectContaining({ status: 'incomplete', reason: 'provider_hosted_search_unsupported', retryable: true }) })]))
    } else if (expected === 'interrupted') {
      expect(chunks).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'done', outcome: expect.objectContaining({ status: 'incomplete', reason: 'provider_activity_interrupted' }) })]))
    } else {
      expect(chunks).toEqual(expect.arrayContaining([expect.objectContaining({ type: 'error', code: 'provider_hosted_search_unsupported' })]))
    }
  })

  it('does not enter the raw Provider stream when first-sample acceptance fails', async () => {
    const streamEntered = vi.fn()
    const test = factory({
      onFirstAnswerSampleAccepted: () => {
        throw new Error('external context acknowledgement failed')
      },
      model: Object.freeze({
        async *stream() {
          streamEntered()
          yield { type: 'done' as const, finishReason: 'stop' as const }
        },
      }),
    })

    await expect(collect(test.result.createStream())).resolves.toEqual([
      { type: 'attempt_started', content: '', modelTurn: 1, attempt: 1, requestId: 'turn-1:request:1:1' },
      {
        type: 'error',
        code: undefined,
        content: 'external context acknowledgement failed',
      },
    ])
    expect(streamEntered).not.toHaveBeenCalled()
    expect(test.release).toHaveBeenCalledOnce()
  })

  it('rechecks eligibility after owner admission and refuses route drift', () => {
    let current = params()
    const test = factory({
      model: rawModel([{ type: 'done', finishReason: 'stop' }]),
      createParams: () => current,
    })
    current = params({
      allowedTools: ['file_read'],
      capabilityEntries: [],
    })

    expect(() => test.result.createStream()).toThrow(
      'Harness Core dispatch eligibility changed after turn admission.',
    )
    expect(test.acquire).not.toHaveBeenCalled()
  })

  it('rechecks an observed Core transcript from its current user tail only', async () => {
    const messages: DirectModelChatParams['messages'] = [{
      role: 'assistant',
      content: '',
      toolCalls: [{
        id: 'historical-call',
        name: 'read',
        arguments: { path: 'notes.txt' },
        status: 'completed',
        result: 'historical result',
      }],
    }, {
      role: 'user',
      content: 'continue without tools',
    }]
    const bind = vi.fn(bindRuntime)
    const observedCore = factory({
      transcriptHistoryProvenance: 'observed_core_v1',
      createParams: () => params({ messages }),
      model: rawModel([
        { type: 'text_delta', delta: 'continued' },
        { type: 'done', finishReason: 'stop' },
      ]),
      bindRuntime: bind,
    })

    await expect(collect(observedCore.result.createStream())).resolves.toEqual([
      { type: 'attempt_started', content: '', modelTurn: 1, attempt: 1, requestId: 'turn-1:request:1:1' },
      { type: 'text', content: 'continued' },
      { type: 'done', content: '', finishReason: 'stop' },
    ])
    expect(bind).toHaveBeenCalledWith(expect.objectContaining({
      currentUserMessage: messages.at(-1),
    }))
    const selectedButUnclaimed = factory({
      transcriptHistoryProvenance: 'host_history',
      createParams: () => params({ messages }),
      model: rawModel([{ type: 'done', finishReason: 'stop' }]),
    })
    expect(() => selectedButUnclaimed.result.createStream()).toThrow(
      'Harness Core dispatch eligibility changed after turn admission.',
    )
    expect(selectedButUnclaimed.acquire).not.toHaveBeenCalled()
  })

  it('rejects an invalid current tail even for an observed Core transcript', () => {
    const test = factory({
      transcriptHistoryProvenance: 'observed_core_v1',
      createParams: () => params({
        messages: [
          { role: 'user', content: 'current question' },
          { role: 'assistant', content: 'not the current user tail' },
        ],
      }),
      model: rawModel([{ type: 'done', finishReason: 'stop' }]),
    })

    expect(() => test.result.createStream()).toThrow(
      'Harness Core dispatch eligibility changed after turn admission.',
    )
    expect(test.acquire).not.toHaveBeenCalled()
  })

  it('lets Core sample an unknown-capacity route with token auto-compaction disabled', async () => {
    const bind = vi.fn(async (
      input: Readonly<DurableHbsHarnessCoreRuntimeBindingInput>,
    ) => {
      expect(input.inputCapacityTokens).toBeUndefined()
      expect(input.autoCompactTriggerTokens).toBeUndefined()
      expect(input.automaticTokenCompaction).toBe(false)
      return await bindRuntime(input)
    })
    const test = factory({
      model: rawModel([{ type: 'done', finishReason: 'stop' }]),
      bindRuntime: bind,
      createParams: () => params({
        hostContextWindowCapability: {
          status: 'unknown',
          tokens: 0,
          source: 'unknown',
        },
      }),
    })

    await expect(collect(test.result.createStream())).resolves.toEqual([
      { type: 'attempt_started', content: '', modelTurn: 1, attempt: 1, requestId: 'turn-1:request:1:1' },
      { type: 'done', content: '', finishReason: 'stop' },
    ])
    expect(bind).toHaveBeenCalledOnce()
    expect(test.acquire).toHaveBeenCalledOnce()
  })

  it('commits external context only after a positive non-error upstream stream witness', async () => {
    const failedBeforeWitnessCommitted = vi.fn()
    const failedBeforeWitnessAccepted = vi.fn()
    const preWitnessError = factory({
      externalContext: [{
        id: 'runtime-facts.v1',
        content: [{ type: 'text', text: 'status=completed' }],
      }],
      onFirstAnswerSampleAccepted: failedBeforeWitnessAccepted,
      onFirstAnswerSampleCommitted: failedBeforeWitnessCommitted,
      model: Object.freeze({
        async *stream() {
          const shouldFail = true
          if (shouldFail) throw new Error('ECONNRESET before first upstream event')
          yield { type: 'done' as const, finishReason: 'stop' as const }
        },
      }),
    })
    await collect(preWitnessError.result.createStream())
    expect(failedBeforeWitnessAccepted).toHaveBeenCalledOnce()
    expect(failedBeforeWitnessCommitted).not.toHaveBeenCalled()

    const immediateErrorCommitted = vi.fn()
    const immediateError = factory({
      externalContext: [{
        id: 'runtime-facts.v1',
        content: [{ type: 'text', text: 'status=completed' }],
      }],
      onFirstAnswerSampleCommitted: immediateErrorCommitted,
      model: rawModel([{ type: 'error', code: 'rate_limit', message: '429 Too Many Requests' }]),
    })
    await collect(immediateError.result.createStream())
    expect(immediateErrorCommitted).not.toHaveBeenCalled()

    const order: string[] = []
    const positiveWitness = factory({
      externalContext: [{
        id: 'runtime-facts.v1',
        content: [{ type: 'text', text: 'status=completed' }],
      }],
      onFirstAnswerSampleAccepted: async () => {
        await Promise.resolve()
        order.push('verified')
      },
      onFirstAnswerSampleCommitted: async () => {
        await Promise.resolve()
        order.push('committed')
      },
      model: Object.freeze({
        async *stream() {
          order.push('stream_opened')
          yield { type: 'text_delta' as const, delta: 'Hello' }
          order.push('after_first_delta')
          yield { type: 'done' as const, finishReason: 'stop' as const }
        },
      }),
    })
    await expect(collect(positiveWitness.result.createStream())).resolves.toEqual([
      { type: 'attempt_started', content: '', modelTurn: 1, attempt: 1, requestId: 'turn-1:request:1:1' },
      { type: 'text', content: 'Hello' },
      { type: 'done', content: '', finishReason: 'stop' },
    ])
    expect(order).toEqual(['verified', 'stream_opened', 'committed', 'after_first_delta'])
  })

  it('reports usageFinal: false when a streaming response disconnects after a non-final usage event', async () => {
    const observations: Array<{ phase: string; usageFinal?: boolean }> = []
    const disconnected = factory({
      observeModelRequest: (observation) => {
        observations.push({ phase: observation.phase, usageFinal: observation.usageFinal })
      },
      model: Object.freeze({
        async *stream() {
          yield {
            type: 'usage' as const,
            final: false,
            usage: { inputTokens: 12, outputTokens: 1, totalTokens: 13 },
          }
          yield { type: 'text_delta' as const, delta: 'Partial...' }
          throw new Error('mid-stream socket hang up')
        },
      }),
    })

    await collect(disconnected.result.createStream())

    expect(observations).toEqual([
      { phase: 'started', usageFinal: undefined },
      { phase: 'usage', usageFinal: false },
      { phase: 'finished', usageFinal: false },
    ])
  })
})
