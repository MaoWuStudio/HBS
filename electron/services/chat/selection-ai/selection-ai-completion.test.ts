// SPDX-License-Identifier: MPL-2.0
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createHash } from 'node:crypto'
import Database from 'better-sqlite3'
import { ensureWorkbenchSchema } from '../../persistence/database/workbench-schema'
import { ensureAgentUsageLedger } from '../../persistence/agent-usage-ledger'
import { readAgentUsageInDatabase } from '../../persistence/agent-usage-read-model'
import { projectSelectionAiPersistedProviderOutput } from './selection-ai-persisted-output'
import { runAuxiliaryInference } from './auxiliary-inference'
import { loadConfig } from '../../config/config-store'
import { withProviderRequestFailure } from '../../providers/protocol/provider-request-failure'

import type {
  HarnessModel,
  HarnessModelEvent,
  HarnessModelRequest,
} from '@hongbaoshu/harness-core'
import {
  buildContextWindowCapabilityIdentity,
  fingerprintProviderEndpoint,
} from '@shared/providers/modelCapabilities'
import { resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import type {
  ChatChunk,
  RoutedChatParams,
} from '../../ai/types'
import type { HarnessCoreSessionModelLeaseInput } from '../../ai/provider-manager-harness-core-model'
import {
  clearMainContextCapabilitySnapshotForTest,
  replaceMainContextCapabilitySnapshot,
} from '../../providers/capabilities/main-context-capability-registry'
import {
  issueSelectionAiProviderNativeToolPolicy,
} from '../../providers/protocol/provider-native-tool-policy'
import { handleSelectionAiComplete } from '../dispatch/chat-runtime'
import { resolveSelectionAiDispatchContextBudget } from './selection-ai-context-budget'
import {
  SELECTION_AI_PROVIDER_SESSION_PREFIX,
  stopSelectionAiProviderSession,
} from './selection-ai-provider-session'
import type { SelectionAiProviderManager } from './selection-ai-provider-manager'

vi.mock('../../routing/api-provider-config', () => ({
  resolveApiProviderConfig: vi.fn((provider: string | undefined, model: string | undefined) => (
    provider
      ? {
          provider,
          apiKey: 'selection-test-key',
          baseUrl: resolveProviderRouteBaseUrl(provider, undefined),
          model: model ?? 'provider-default-model',
          ...(model === 'selection-model-unconfigured' ? {} : { maxTokens: 100_000 }),
        }
      : null
  )),
}))

vi.mock('../../providers/protocol/provider-native-tool-policy', async (importOriginal) => {
  const actual = await importOriginal<
    typeof import('../../providers/protocol/provider-native-tool-policy')
  >()
  return {
    ...actual,
    issueSelectionAiProviderNativeToolPolicy: vi.fn(
      actual.issueSelectionAiProviderNativeToolPolicy,
    ),
  }
})

vi.mock('../../config/config-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/config-store')>()
  return {
    ...actual,
    // This suite runs outside Electron Main. Provider resolution is already
    // isolated above, so its ignored config argument must not touch real app storage.
    loadConfig: vi.fn(() => ({ providers: {} })),
  }
})

describe('selection AI completion', () => {
  beforeEach(() => {
    clearMainContextCapabilitySnapshotForTest()
    vi.mocked(issueSelectionAiProviderNativeToolPolicy).mockClear()
  })

  afterEach(() => {
    clearMainContextCapabilitySnapshotForTest()
  })

function replaceKnownOpenAiContextCapability(
  model = 'selection-model',
  contextWindow = 8_192,
  provider: 'openai' | 'openai-codex' = 'openai',
) {
  const endpoint = resolveProviderRouteBaseUrl(provider, undefined)!
  const identity = buildContextWindowCapabilityIdentity({
    provider,
    backendType: 'native_agent',
    productRoute: provider,
    endpointFingerprint: fingerprintProviderEndpoint(endpoint),
    model,
    modelVersion: model,
  })!
  replaceMainContextCapabilitySnapshot({
    [`api:${provider}`]: [{
      id: model,
      displayName: model,
      provider,
      supportsThinking: provider === 'openai-codex',
      contextWindow,
      contextWindowStatus: 'known',
      contextWindowSource: 'provider_metadata',
      contextWindowIdentity: identity,
    }],
  })
  return identity
}

function createHarnessCoreManager(input: Readonly<{
  events?: readonly HarnessModelEvent[]
  rawStream?: (request: HarnessModelRequest) => AsyncIterable<HarnessModelEvent>
  leaseError?: ChatChunk
  providerName?: string
  historyOwnership?: 'host_full' | 'provider_thread'
  hasRawHarnessModel?: boolean
  modelCapabilities?: HarnessModel['capabilities']
}> = {}) {
  const order: string[] = []
  const rawRequests: HarnessModelRequest[] = []
  const leaseParams: Readonly<HarnessCoreSessionModelLeaseInput>[] = []
  const configureForExecutionRoute = vi.fn<
    SelectionAiProviderManager['configureForExecutionRoute']
  >()
  const legacySend = vi.fn(async function* (
    _params: RoutedChatParams,
  ): AsyncGenerator<ChatChunk> {
    yield { type: 'text', content: 'legacy answer' }
    yield { type: 'done', content: '' }
  })
  const stop = vi.fn<SelectionAiProviderManager['stop']>()
  const destroyAll = vi.fn(() => {
    order.push('destroy')
  })
  const release = vi.fn(() => {
    order.push('release')
  })
  const model: HarnessModel = Object.freeze({
    ...(input.modelCapabilities === undefined
      ? {}
      : { capabilities: input.modelCapabilities }),
    stream(request: HarnessModelRequest): AsyncIterable<HarnessModelEvent> {
      rawRequests.push(request)
      if (input.rawStream) return input.rawStream(request)
      return (async function* () {
        for (const event of input.events ?? [
          { type: 'text_delta' as const, delta: 'core answer' },
          { type: 'done' as const, finishReason: 'stop' },
        ]) yield event
      })()
    },
  })
  const acquireLease = vi.fn((params: Readonly<HarnessCoreSessionModelLeaseInput>) => {
    leaseParams.push(params)
    return {
      ...(input.leaseError === undefined ? { model } : { error: input.leaseError }),
      release,
    }
  })
  const manager: SelectionAiProviderManager = {
    configureForExecutionRoute,
    sendRoutedMessage: legacySend,
    stop,
    destroyAll,
    getSessionContextHistoryOwnership: vi.fn(() => input.historyOwnership ?? 'host_full'),
    getSessionProviderName: vi.fn(() => input.providerName ?? 'openai-compatible-openai'),
    hasSessionHarnessCoreModel: vi.fn(() => input.hasRawHarnessModel ?? true),
    acquireHarnessCoreSessionModelLease: acquireLease,
  }
  return {
    manager,
    configureForExecutionRoute,
    legacySend,
    stop,
    destroyAll,
    acquireLease,
    release,
    rawRequests,
    leaseParams,
    order,
  }
}

describe('host auxiliary handoff around real tool-free Core sampling', () => {
  const primary = { provider: 'openai', modelId: 'selection-model' }
  const backup = { provider: 'openai', modelId: 'selection-backup' }
  const failure = { type: 'error', message: 'temporary', code: 'transient_failure', retryable: true } as const
  const answer: HarnessModelEvent[] = [{ type: 'text_delta', delta: 'ok' }, { type: 'done', finishReason: 'stop' }]
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })
  function fixture(events: (count: number) => HarnessModelEvent[], options: { signal?: AbortSignal; local?: boolean; backup?: boolean } = {}) {
    const seen: string[] = []
    const requests: HarnessModelRequest[] = []
    const consume = vi.fn((text: string) => text)
    const result = runAuxiliaryInference({
      task: 'test', systemPrompt: 'assess', userPrompt: 'fixed input', consume, signal: options.signal,
      nextOpportunity: Date.now() + 60_000,
      plan: { targets: options.backup === false ? [primary] : [primary, backup], localOnly: false },
    }, {
      config: loadConfig,
      inspect: (_config, target) => ({ model: { ...target, supportedTiers: ['off'], local: !!options.local,
        channel: 'channel', name: 'fixture' }, reason: undefined }),
      complete: (params, _factory, scope, hooks) => {
        const harness = createHarnessCoreManager({ rawStream: async function* (request) {
          seen.push(params.model!)
          requests.push(request)
          yield* events(seen.length)
        } })
        return handleSelectionAiComplete(params, () => harness.manager, scope, hooks)
      },
    }).then(output => ({ output }), (error: unknown) => ({ error }))
    return { seen, requests, consume, result }
  }
  it('uses the same route after a short Retry-After and cancels a pending wait without switching', async () => {
    const controller = new AbortController()
    const first = fixture(i => i === 1 ? [{ ...failure, retryAfterMs: 5000 }] : answer)
    const second = fixture(() => [{ ...failure, retryAfterMs: 5000 }], { signal: controller.signal })
    await vi.advanceTimersByTimeAsync(4999)
    expect(first.seen).toEqual([primary.modelId])
    controller.abort()
    await vi.advanceTimersByTimeAsync(2)
    expect(await first.result).toEqual({ output: 'ok' })
    expect(first.seen).toEqual([primary.modelId, primary.modelId])
    expect(await second.result).toMatchObject({ error: { reason: 'cancelled' } })
    expect(second.seen).toEqual([primary.modelId])
  })
  it('yields a known quota wait beyond the next opportunity without reusing session state', async () => {
    const test = fixture(i => i === 1 ? [{ ...failure, code: 'provider_quota_wait', retryAfterMs: 60001 }] : answer)
    await vi.advanceTimersByTimeAsync(0)
    expect(test.seen).toEqual([primary.modelId, backup.modelId])
    expect(test.requests[0].sessionId).not.toBe(test.requests[1].sessionId)
    expect(test.requests.map(req => req.tools)).toEqual([[], []])
    expect(test.consume).toHaveBeenCalledExactlyOnceWith('ok')
    await vi.advanceTimersByTimeAsync(70000)
    expect(test.seen).toHaveLength(2)
  })
  it('shares extra retries across routes, and retains the configured Core behavior without a backup', async () => {
    const test = fixture(() => [failure])
    const single = fixture(() => [failure], { backup: false })
    await vi.runAllTimersAsync()
    expect(await test.result).toMatchObject({ error: { reason: 'transient' } })
    expect(test.seen).toEqual([primary.modelId, primary.modelId, primary.modelId, backup.modelId])
    expect(single.seen).toEqual([primary.modelId, primary.modelId, primary.modelId])
    expect(test.consume).not.toHaveBeenCalled()
  })
  it('can move off a refused local endpoint before the normal backoff', async () => {
    const test = fixture(i => i === 1 ? [withProviderRequestFailure(failure, { cause: { code: 'ECONNREFUSED' } })] : answer, { local: true })
    await vi.advanceTimersByTimeAsync(0)
    expect(test.seen).toEqual([primary.modelId, backup.modelId])
    expect(await test.result).toEqual({ output: 'ok' })
  })
  it.each([
    ['offline', [{ ...failure, failure: { kind: 'network_unreachable' } }]],
    ['context', [{ ...failure, failure: { kind: 'context_window_exceeded' } }]],
    ['403', [withProviderRequestFailure({ ...failure, retryable: false }, { status: 403 })]],
    ['denied after activity', [withProviderRequestFailure(failure, { status: 429, activityObserved: true })]],
    ['unfinished draft', [{ type: 'text_delta', delta: 'prefix' }, { ...failure, code: 'provider_credentials_unavailable', retryable: false }]],
    ['continuation', [{ ...failure, code: 'provider_credential_continuation_unavailable', retryable: false }]],
  ] satisfies [string, HarnessModelEvent[]][])('blocks handoff after %s', async (_label, events) => {
    const test = fixture(() => events)
    await vi.runAllTimersAsync()
    expect(await test.result).toHaveProperty('error')
    expect(test.seen.length).toBeGreaterThan(0)
    expect(test.seen).not.toContain(backup.modelId)
  })
})

describe('tool-free sampling retries', () => {
  const request = {
    requestId: 'retry-selection', systemPrompt: 'Assess', userPrompt: 'Input',
    backendType: 'native_agent', apiProvider: 'openai', model: 'selection-model', thinkingTier: 'off',
  } as const
  const transient = { type: 'error', code: 'transient_failure', message: 'upstream interrupted', retryable: true } as const

  it.each([1, 2])('discards %i interrupted drafts, retaining the usage of every attempt', async failures => {
    const database = new Database(':memory:')
    onTestFinished(() => { database.close() })
    ensureWorkbenchSchema(database)
    ensureAgentUsageLedger(database)
    let attempts = 0
    const harness = createHarnessCoreManager({ rawStream: async function* () {
      const failed = ++attempts <= failures
      yield { type: 'text_delta', delta: failed ? '[{"id":"partial' : '[{"id":"valid"}]' }
      yield { type: 'usage', usage: { inputTokens: 7, outputTokens: 3, totalTokens: 10 }, final: true }
      yield failed ? transient : { type: 'done', finishReason: 'stop' }
    } })
    const result = await handleSelectionAiComplete(request, () => harness.manager, 'transient', { usageContext: {
      database, executor: 'secretary', origin: 'secretary', trigger: 'research', operation: 'research_assess',
      runId: 'assessment', rootRunId: 'scan', mode: 'background', workspacePath: null,
    } })
    expect(attempts).toBe(failures + 1)
    expect(readAgentUsageInDatabase(database, { trigger: 'research' }))
      .toMatchObject({ backgroundRequests: attempts, inputTokens: 7 * attempts, outputTokens: 3 * attempts })
    expect(result).toMatchObject({ ok: true, completed: true, assistantResponseText: '[{"id":"valid"}]' })
    expect(JSON.parse(result.assistantResponseText!)).toEqual([{ id: 'valid' }])
  })

  it.each([
    { failures: 1, retryable: true, expected: 2, ok: true },
    { failures: 3, retryable: true, expected: 3, ok: false },
    { failures: 1, retryable: false, expected: 1, ok: false },
  ])('respects pre-output failure policy ($failures failures, retryable $retryable)', async ({ failures, retryable, expected, ok }) => {
    let attempts = 0
    const harness = createHarnessCoreManager({ rawStream: async function* () {
      if (++attempts <= failures) {
        yield retryable ? transient : { type: 'error', code: 'auth_failed', message: 'Invalid key', retryable: false }
        return
      }
      yield { type: 'text_delta', delta: 'valid' }
      yield { type: 'done', finishReason: 'stop' }
    } })
    const result = await handleSelectionAiComplete(request, () => harness.manager)
    expect(attempts).toBe(expected)
    expect(result).toMatchObject({ ok, assistantResponseText: ok ? 'valid' : '' })
  })

  it('does not publish a draft when cancelled during retry backoff', async () => {
    const controller = new AbortController()
    const harness = createHarnessCoreManager({ rawStream: async function* () {
      yield { type: 'text_delta', delta: 'draft' }
      setTimeout(() => controller.abort(), 10)
      yield transient
    } })
    const result = await handleSelectionAiComplete(request, () => harness.manager, 'transient', { signal: controller.signal })
    expect(harness.rawRequests).toHaveLength(1)
    expect(result).toMatchObject({ ok: false, assistantResponseText: '' })
  })
})

describe('handleSelectionAiComplete orchestration', () => {
  it('does not publish an incomplete Provider response as a completed selection transformation', async () => {
    const harness = createHarnessCoreManager({ events: [
      { type: 'text_delta', delta: 'Partial rewrite' },
      { type: 'done', finishReason: 'stop', nextAction: 'incomplete', outcome: { status: 'incomplete', reason: 'provider_activity_incomplete', retryable: true } },
    ] })
    const result = await handleSelectionAiComplete({
      requestId: 'incomplete-selection', systemPrompt: 'Rewrite the selection.', userPrompt: 'Selected text',
      backendType: 'native_agent', apiProvider: 'openai', model: 'selection-model', thinkingTier: 'off',
    }, () => harness.manager)
    expect(result).toMatchObject({ ok: false })
    expect(harness.rawRequests).toHaveLength(1)
    expect(harness.rawRequests[0].hostedTools).toBeUndefined()
  })
  it('uses the selected credential endpoint for Bailian input capacity even on a relay channel', () => {
    const provider = 'qwen'
    const model = 'qwen3.8-max'
    const endpoint = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
    replaceMainContextCapabilitySnapshot({
      'api:qwen': [{
        id: model, displayName: model, provider, supportsThinking: true, advertisedContextWindow: 1_000_000,
        contextWindow: 991_808, contextWindowStatus: 'known', contextWindowSource: 'provider_metadata',
        contextWindowIdentity: buildContextWindowCapabilityIdentity({ provider, backendType: 'native_agent', productRoute: provider, endpoint, model })!,
      }],
    })
    const result = resolveSelectionAiDispatchContextBudget({
      executionRoute: { kind: 'direct_model', providerId: provider, modelId: model, backendType: 'native_agent', authOwner: 'host' },
      appProviderConfig: { baseUrl: 'https://relay.example/v1' },
      providerConfig: { provider, apiKey: 'fixture', baseUrl: endpoint, model },
    })
    expect(result.contextWindowCapability.tokens).toBe(800_000)
  })

  it('keeps the configured selection output limit independent of the 8K input capacity', async () => {
    const endpoint = resolveProviderRouteBaseUrl('openai', undefined)!
    const identity = buildContextWindowCapabilityIdentity({
      provider: 'openai',
      backendType: 'native_agent',
      productRoute: 'openai',
      endpointFingerprint: fingerprintProviderEndpoint(endpoint),
      model: 'selection-model',
      modelVersion: 'selection-model',
    })!
    replaceMainContextCapabilitySnapshot({
      'api:openai': [{
        id: 'selection-model',
        displayName: 'selection-model',
        provider: 'openai',
        supportsThinking: false,
        contextWindow: 8_192,
        contextWindowStatus: 'known',
        contextWindowSource: 'provider_metadata',
        contextWindowIdentity: identity,
      }],
    })
    const harness = createHarnessCoreManager()

    const result = await handleSelectionAiComplete({
      requestId: 'direct-selection-request',
      systemPrompt: 'selection system',
      userPrompt: 'selection user',
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'selection-model',
      thinkingTier: 'off',
    }, () => harness.manager)

    expect(result).toMatchObject({ ok: true, completed: true })
    expect(harness.rawRequests[0]).toMatchObject({
      modelId: 'selection-model',
      maxOutputTokens: 100_000,
    })
    expect(harness.legacySend).not.toHaveBeenCalled()
  })

  it('omits Host and Core output ceilings when the Provider setting is absent', async () => {
    const endpoint = resolveProviderRouteBaseUrl('openai', undefined)!
    const identity = buildContextWindowCapabilityIdentity({
      provider: 'openai',
      backendType: 'native_agent',
      productRoute: 'openai',
      endpointFingerprint: fingerprintProviderEndpoint(endpoint),
      model: 'selection-model-unconfigured',
      modelVersion: 'selection-model-unconfigured',
    })!
    replaceMainContextCapabilitySnapshot({
      'api:openai': [{
        id: 'selection-model-unconfigured',
        displayName: 'selection-model-unconfigured',
        provider: 'openai',
        supportsThinking: false,
        contextWindow: 8_192,
        contextWindowStatus: 'known',
        contextWindowSource: 'provider_metadata',
        contextWindowIdentity: identity,
      }],
    })
    const harness = createHarnessCoreManager()

    const result = await handleSelectionAiComplete({
      requestId: 'unconfigured-selection-request',
      systemPrompt: 'selection system',
      userPrompt: 'selection user',
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'selection-model-unconfigured',
      thinkingTier: 'off',
    }, () => harness.manager)

    expect(result).toMatchObject({ ok: true, completed: true })
    expect(harness.rawRequests[0]).not.toHaveProperty('maxOutputTokens')
  })

  it('resolves the Main Provider default before querying model reasoning capability', async () => {
    const endpoint = resolveProviderRouteBaseUrl('google', undefined)!
    const identity = buildContextWindowCapabilityIdentity({
      provider: 'google',
      backendType: 'native_agent',
      productRoute: 'google',
      endpointFingerprint: fingerprintProviderEndpoint(endpoint),
      model: 'provider-default-model',
      modelVersion: 'provider-default-model',
    })!
    replaceMainContextCapabilitySnapshot({
      'api:google': [{
        id: 'provider-default-model',
        displayName: 'provider-default-model',
        provider: 'google',
        supportsThinking: true,
        contextWindow: 8_192,
        contextWindowStatus: 'known',
        contextWindowSource: 'provider_metadata',
        contextWindowIdentity: identity,
        reasoningCapability: {
          source: 'provider_metadata',
          supportedTiers: ['low'],
          maxBudgetTokens: 1_234,
        },
      }],
    })
    const harness = createHarnessCoreManager({
      providerName: 'openai-compatible-google',
    })

    const result = await handleSelectionAiComplete({
      requestId: 'default-model-selection-request',
      systemPrompt: 'selection system',
      userPrompt: 'selection user',
      backendType: 'native_agent',
      apiProvider: 'google',
      thinkingTier: 'high',
    }, () => harness.manager)

    expect(result).toMatchObject({ ok: true, completed: true })
    expect(harness.configureForExecutionRoute).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: 'provider-default-model' }),
      expect.objectContaining({
        providerConfig: expect.objectContaining({ model: 'provider-default-model' }),
      }),
    )
    expect(harness.rawRequests[0]).toMatchObject({
      modelId: 'provider-default-model',
      reasoning: {
        enabled: true,
        effort: 'low',
        summary: 'auto',
      },
    })
    // Gemini's selected tier is translated through effort; a catalog budget
    // ceiling must not invent a second, conflicting thinking_budget parameter.
    expect(harness.rawRequests[0].reasoning).not.toHaveProperty('budgetTokens')
    expect(harness.legacySend).not.toHaveBeenCalled()
  })

  it('isolates provider identity for a Host-owned raw Core turn', async () => {
    const externalRequestId = 'renderer-selection-request'
    replaceKnownOpenAiContextCapability('selection-model', 8_192, 'openai-codex')
    const harness = createHarnessCoreManager({
      providerName: 'openai-codex-oauth',
      events: [
        { type: 'text_delta', delta: 'selection answer' },
        { type: 'done', finishReason: 'stop' },
      ],
    })

    const result = await handleSelectionAiComplete({
      requestId: externalRequestId,
      systemPrompt: 'selection system',
      userPrompt: 'selection user',
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'selection-model',
      thinkingTier: 'off',
    }, () => harness.manager)

    expect(result).toEqual({
      ok: true,
      assistantResponseText: 'selection answer',
      completed: true,
    })
    const providerSessionId = harness.rawRequests[0]?.sessionId
    expect(providerSessionId).toMatch(new RegExp(`^${SELECTION_AI_PROVIDER_SESSION_PREFIX}`))
    expect(providerSessionId).not.toBe(externalRequestId)
    expect(harness.configureForExecutionRoute).toHaveBeenCalledWith({
      kind: 'direct_model',
      backendType: 'native_agent',
      providerId: 'openai-codex',
      modelId: 'selection-model',
      authOwner: 'host',
    }, {
      providerConfig: expect.objectContaining({
        provider: 'openai-codex',
        model: 'selection-model',
      }),
      sessionId: providerSessionId,
    })
    expect(harness.leaseParams[0]).toMatchObject({
      sessionId: providerSessionId,
      executionRoute: { providerId: 'openai-codex', modelId: 'selection-model' },
    })
    expect(harness.rawRequests[0]).toMatchObject({
      messages: [expect.objectContaining({ content: [{ type: 'text', text: 'selection user' }] })],
      tools: [],
    })
    expect(harness.legacySend).not.toHaveBeenCalled()
    expect(issueSelectionAiProviderNativeToolPolicy).not.toHaveBeenCalled()
    expect(harness.release).toHaveBeenCalledOnce()
    expect(harness.destroyAll).toHaveBeenCalledOnce()
    expect(stopSelectionAiProviderSession(externalRequestId)).toBe(false)
  })

  it('releases correlation identity and destroys the temporary manager after failure', async () => {
    const externalRequestId = 'reusable-renderer-selection-request'
    replaceKnownOpenAiContextCapability('selection-model', 8_192, 'openai-codex')
    const failingHarness = createHarnessCoreManager({
      providerName: 'openai-codex-oauth',
      rawStream: async function* () {
        throw new Error('selection provider failed')
      },
    })

    const failed = await handleSelectionAiComplete({
      requestId: externalRequestId,
      systemPrompt: 'selection system',
      userPrompt: 'selection user',
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'selection-model',
      thinkingTier: 'off',
    }, () => failingHarness.manager)

    expect(failed).toMatchObject({
      ok: false,
      errorCode: 'provider_error',
      errorMessage: 'selection provider failed',
    })
    expect(failingHarness.destroyAll).toHaveBeenCalledOnce()
    expect(stopSelectionAiProviderSession(externalRequestId)).toBe(false)

    const retryHarness = createHarnessCoreManager({
      providerName: 'openai-codex-oauth',
      events: [{ type: 'done', finishReason: 'stop' }],
    })
    const retry = await handleSelectionAiComplete({
      requestId: externalRequestId,
      systemPrompt: 'selection system',
      userPrompt: 'selection user',
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'selection-model',
      thinkingTier: 'off',
    }, () => retryHarness.manager)

    expect(retry).toMatchObject({ ok: true, completed: true })
    expect(retryHarness.destroyAll).toHaveBeenCalledOnce()
  })

  it('preserves a complete OpenAI Codex selection response beyond the former byte ceiling', async () => {
    replaceKnownOpenAiContextCapability('selection-model', 8_192, 'openai-codex')
    const harness = createHarnessCoreManager({
      providerName: 'openai-codex-oauth',
      events: [
        { type: 'text_delta', delta: 'a'.repeat(1024 * 1024) },
        { type: 'text_delta', delta: 'overflow' },
        { type: 'done', finishReason: 'stop' },
      ],
    })

    const result = await handleSelectionAiComplete({
      requestId: 'bounded-selection-request',
      systemPrompt: 'selection system',
      userPrompt: 'selection user',
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'selection-model',
      thinkingTier: 'off',
    }, () => harness.manager)

    expect(result).toMatchObject({
      ok: true,
      completed: true,
      assistantResponseText: 'a'.repeat(1024 * 1024) + 'overflow',
    })
    expect(harness.stop).not.toHaveBeenCalled()
    expect(harness.destroyAll).toHaveBeenCalledOnce()
  })

  it('runs an eligible direct-model request through an isolated tool-free Core turn', async ({ onTestFinished }) => {
    const database = new Database(':memory:')
    onTestFinished(() => { database.close() })
    ensureWorkbenchSchema(database)
    ensureAgentUsageLedger(database)
    const identity = replaceKnownOpenAiContextCapability('selection-model', 4_000_000)
    const userPrompt = `${'界'.repeat(400_000)} exact prompt end`
    const harness = createHarnessCoreManager({
      modelCapabilities: Object.freeze({ toolCalls: true, reasoning: true }),
      events: [
        { type: 'reasoning_delta', delta: 'brief reasoning' },
        { type: 'text_delta', delta: 'core answer' },
        {
          type: 'usage',
          usage: { inputTokens: 17, outputTokens: 2, totalTokens: 19 },
        },
        { type: 'done', finishReason: 'stop' },
      ],
    })

    const result = await handleSelectionAiComplete({
      requestId: 'core-selection-request',
      systemPrompt: 'selection system',
      userPrompt,
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'selection-model',
      thinkingTier: 'off',
    }, () => harness.manager, 'transient', { usageContext: {
      database, executor: 'secretary', origin: 'secretary', trigger: 'research', operation: 'research_assess',
      runId: 'assessment', rootRunId: 'scan', mode: 'background', workspacePath: null,
    } })
    expect(readAgentUsageInDatabase(database, { trigger: 'research', workspace: 'unbound', provider: 'openai' }))
      .toMatchObject({ unmeasuredRequests: 1, inputTokens: 17, outputTokens: 2, totalTokens: null, backgroundRequests: 1 })
    expect(database.prepare('SELECT COUNT(*) FROM sessions').pluck().get()).toBe(0)

    expect(result).toEqual({
      ok: true,
      assistantResponseText: 'core answer',
      completed: true,
    })
    expect(harness.legacySend).not.toHaveBeenCalled()
    expect(issueSelectionAiProviderNativeToolPolicy).not.toHaveBeenCalled()
    expect(harness.acquireLease).toHaveBeenCalledOnce()
    expect(harness.leaseParams).toHaveLength(1)
    expect(harness.leaseParams[0]).toMatchObject({
      model: 'selection-model',
      executionRoute: { providerId: 'openai', modelId: 'selection-model' },
    })
    expect(harness.rawRequests).toHaveLength(1)
    expect(harness.rawRequests[0]).toMatchObject({
      systemPrompt: 'selection system',
      modelId: 'selection-model',
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: userPrompt }],
      }],
      context: [],
      tools: [],
      reasoning: {
        enabled: false,
        effort: 'none',
        summary: 'none',
      },
    })
    expect(harness.rawRequests[0]?.sessionId).toMatch(
      new RegExp(`^${SELECTION_AI_PROVIDER_SESSION_PREFIX}`),
    )
    expect(harness.release).toHaveBeenCalledOnce()
    expect(harness.destroyAll).toHaveBeenCalledOnce()
    expect(harness.order).toEqual(['release', 'destroy'])
  })

  it.each(['claude_code', 'codex', 'grok_build'] as const)(
    'rejects external Agent backend %s before creating a Provider manager',
    async (backendType) => {
      const harness = createHarnessCoreManager()
      const managerFactory = vi.fn(() => harness.manager)

      const result = await handleSelectionAiComplete({
        requestId: `external-selection-${backendType}`,
        systemPrompt: 'selection system',
        userPrompt: 'selection user',
        backendType,
        apiProvider: 'openai-codex',
        model: 'selection-model',
        thinkingTier: 'off',
      }, managerFactory)

      expect(result).toMatchObject({
        ok: false,
        errorCode: 'selection_ai_tool_free_backend_unsupported',
        assistantResponseText: '',
        recoveryPolicy: { retryable: false },
      })
      expect(managerFactory).not.toHaveBeenCalled()
      expect(harness.legacySend).not.toHaveBeenCalled()
      expect(harness.acquireLease).not.toHaveBeenCalled()
      expect(harness.rawRequests).toHaveLength(0)
      expect(issueSelectionAiProviderNativeToolPolicy).not.toHaveBeenCalled()
    },
  )

  it('runs direct openai-codex Selection AI through raw Core without a legacy fallback', async () => {
    const identity = replaceKnownOpenAiContextCapability(
      'selection-model',
      8_192,
      'openai-codex',
    )
    const harness = createHarnessCoreManager({
      providerName: 'openai-codex-oauth',
    })

    const result = await handleSelectionAiComplete({
      requestId: 'openai-codex-selection-uses-core',
      systemPrompt: 'selection system',
      userPrompt: 'selection user',
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'selection-model',
      thinkingTier: 'off',
    }, () => harness.manager)

    expect(result).toEqual({
      ok: true,
      assistantResponseText: 'core answer',
      completed: true,
    })
    expect(harness.leaseParams[0]).toMatchObject({
      executionRoute: {
        kind: 'direct_model',
        backendType: 'native_agent',
        providerId: 'openai-codex',
        modelId: 'selection-model',
        authOwner: 'host',
      },
    })
    expect(harness.legacySend).not.toHaveBeenCalled()
    expect(harness.acquireLease).toHaveBeenCalledOnce()
    expect(harness.rawRequests).toHaveLength(1)
    expect(harness.rawRequests[0]).toMatchObject({
      systemPrompt: 'selection system',
      modelId: 'selection-model',
      messages: [{
        role: 'user',
        content: [{ type: 'text', text: 'selection user' }],
      }],
      context: [],
      tools: [],
    })
    expect(issueSelectionAiProviderNativeToolPolicy).not.toHaveBeenCalled()
    expect(harness.order).toEqual(['release', 'destroy'])
  })

  it('lets an unknown-window custom model reach the Provider without a local capacity guess', async () => {
    const harness = createHarnessCoreManager()

    const result = await handleSelectionAiComplete({
      requestId: 'unknown-window-selection-uses-core',
      systemPrompt: 'selection system',
      userPrompt: 'selection user',
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'unlisted-custom-model',
      thinkingTier: 'off',
    }, () => harness.manager)

    expect(result).toEqual({
      ok: true,
      assistantResponseText: 'core answer',
      completed: true,
    })
    expect(harness.acquireLease).toHaveBeenCalledOnce()
    expect(harness.rawRequests).toHaveLength(1)
    expect(harness.legacySend).not.toHaveBeenCalled()
    expect(harness.order).toEqual(['release', 'destroy'])
  })

  it('uses the generic estimator for an unknown direct-model transport', async () => {
    replaceKnownOpenAiContextCapability()
    const harness = createHarnessCoreManager({ providerName: 'unbounded-raw-transport' })

    const result = await handleSelectionAiComplete({
      requestId: 'direct-selection-without-estimator',
      systemPrompt: 'selection system',
      userPrompt: 'selection user',
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'selection-model',
      thinkingTier: 'off',
    }, () => harness.manager)

    expect(result).toEqual({
      ok: true,
      assistantResponseText: 'core answer',
      completed: true,
    })
    expect(harness.acquireLease).toHaveBeenCalledOnce()
    expect(harness.rawRequests).toHaveLength(1)
    expect(harness.legacySend).not.toHaveBeenCalled()
    expect(issueSelectionAiProviderNativeToolPolicy).not.toHaveBeenCalled()
    expect(harness.order).toEqual(['release', 'destroy'])
  })

  it('fails closed when an admitted raw-model lease is no longer available', async () => {
    replaceKnownOpenAiContextCapability()
    const harness = createHarnessCoreManager({
      leaseError: {
        type: 'error',
        content: 'Raw model ownership changed before sampling.',
        code: 'harness_core_model_boundary_rejected',
      },
    })

    const result = await handleSelectionAiComplete({
      requestId: 'core-selection-lease-drift',
      systemPrompt: 'selection system',
      userPrompt: 'selection user',
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'selection-model',
      thinkingTier: 'off',
    }, () => harness.manager)

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'provider_error',
      errorMessage: 'Raw model ownership changed before sampling.',
    })
    expect(harness.legacySend).not.toHaveBeenCalled()
    expect(issueSelectionAiProviderNativeToolPolicy).not.toHaveBeenCalled()
    expect(harness.rawRequests).toHaveLength(0)
    expect(harness.order).toEqual(['release', 'destroy'])
  })

  it('rejects a raw-model tool call without executing tools or sampling again', async () => {
    replaceKnownOpenAiContextCapability()
    const harness = createHarnessCoreManager({
      events: [{
        type: 'tool_call',
        call: {
          id: 'unexpected-tool-call',
          name: 'read_file',
          arguments: { path: 'secret.txt' },
          argumentsJson: '{"path":"secret.txt"}',
        },
      }],
    })

    const result = await handleSelectionAiComplete({
      requestId: 'core-selection-tool-refusal',
      systemPrompt: 'selection system',
      userPrompt: 'selection user',
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'selection-model',
      thinkingTier: 'off',
    }, () => harness.manager)

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'provider_error',
      errorMessage: 'Selection AI requires a tool-free model response.',
      recoveryPolicy: {
        retryable: false,
        details: { providerCode: 'selection_ai_tool_call_not_allowed' },
      },
    })
    expect(harness.rawRequests).toHaveLength(1)
    expect(harness.legacySend).not.toHaveBeenCalled()
    expect(harness.stop).not.toHaveBeenCalled()
    expect(harness.order).toEqual(['release', 'destroy'])
  })

  it('preserves a settled raw-model error code and retryability', async () => {
    replaceKnownOpenAiContextCapability()
    const harness = createHarnessCoreManager({
      events: [{
        type: 'error',
        code: 'model_refused_request',
        message: 'The raw model refused this request.',
        retryable: false,
      }],
    })

    const result = await handleSelectionAiComplete({
      requestId: 'core-selection-model-error',
      systemPrompt: 'selection system',
      userPrompt: 'selection user',
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'selection-model',
      thinkingTier: 'off',
    }, () => harness.manager)

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'provider_error',
      errorMessage: 'The raw model refused this request.',
      recoveryPolicy: {
        retryable: false,
        details: { providerCode: 'model_refused_request' },
      },
    })
    expect(harness.rawRequests).toHaveLength(1)
    expect(harness.legacySend).not.toHaveBeenCalled()
    expect(harness.order).toEqual(['release', 'destroy'])
  })

  it('aborts the Core turn and releases its lease before manager destruction', async () => {
    replaceKnownOpenAiContextCapability()
    let markStarted: (() => void) | undefined
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const harness = createHarnessCoreManager({
      rawStream: (request) => (async function* () {
        markStarted?.()
        await new Promise<void>((resolve) => {
          if (request.signal.aborted) {
            resolve()
            return
          }
          request.signal.addEventListener('abort', () => resolve(), { once: true })
        })
        throw new Error('raw model observed cancellation')
      })(),
    })
    const pending = handleSelectionAiComplete({
      requestId: 'core-selection-cancel',
      systemPrompt: 'selection system',
      userPrompt: 'selection user',
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'selection-model',
      thinkingTier: 'off',
    }, () => harness.manager)

    await started
    expect(stopSelectionAiProviderSession('core-selection-cancel')).toBe(true)
    const result = await pending

    expect(result).toMatchObject({
      ok: false,
      errorCode: 'provider_error',
      recoveryPolicy: {
        retryable: false,
        details: { providerCode: 'user_cancelled' },
      },
    })
    expect(harness.rawRequests[0]?.signal.aborted).toBe(true)
    expect(harness.stop).toHaveBeenCalledOnce()
    expect(harness.release).toHaveBeenCalledOnce()
    expect(harness.order).toEqual(['release', 'destroy'])
    expect(stopSelectionAiProviderSession('core-selection-cancel')).toBe(false)
  })

  it.each([1023, 65_536, 2_000_000])('preserves long Unicode output and evidence with %i-unit stream chunks', async chunkSize => {
    replaceKnownOpenAiContextCapability()
    const retained = '中😀'.repeat(400_000)
    const harness = createHarnessCoreManager({
      rawStream: async function* () {
        for (let offset = 0; offset < retained.length; offset += chunkSize) yield { type: 'text_delta', delta: retained.slice(offset, offset + chunkSize) }
        yield { type: 'done', finishReason: 'stop' }
      },
    })

    const result = await handleSelectionAiComplete({
      requestId: 'core-selection-output-cap',
      systemPrompt: 'selection system',
      userPrompt: 'selection user',
      backendType: 'native_agent',
      apiProvider: 'openai',
      model: 'selection-model',
      thinkingTier: 'off',
    }, () => harness.manager)

    expect(result).toMatchObject({
      ok: true,
      completed: true,
      assistantResponseText: retained,
    })
    const projection = projectSelectionAiPersistedProviderOutput({ rawOutput: result.assistantResponseText!, outputMode: 'replacement', selectionText: 'original' })
    expect(projection).toMatchObject({ status: 'accepted', normalizedResultText: retained,
      rawOutputBytes: Buffer.byteLength(retained, 'utf8'), rawOutputSha256: createHash('sha256').update(retained, 'utf8').digest('hex') })
    expect(harness.rawRequests).toHaveLength(1)
    expect(harness.stop).not.toHaveBeenCalled()
    expect(harness.legacySend).not.toHaveBeenCalled()
    expect(harness.order).toEqual(['release', 'destroy'])
  })
})
})
