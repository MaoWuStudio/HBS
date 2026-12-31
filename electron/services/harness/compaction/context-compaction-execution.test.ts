// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { readRegexRulesSettings } from '@shared/regex'
import {
  HarnessContextWindowError,
  HarnessModelProtocolError,
  HarnessStorageWriteError,
  UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
  type HarnessExternalContext,
  type HarnessInputTokenEstimator,
  type HarnessModel,
  type HarnessModelRequest,
  type HarnessReasoningOptions,
  type HarnessSessionCompactionInput,
  type HarnessSessionCompactionResult,
  type HarnessSessionSnapshot,
  type HarnessToolDefinition,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import type {
  ContextWindowCapability,
  ContextWindowCapabilityIdentity,
} from '@shared/providers/modelCapabilities'
import { describe, expect, it, vi } from 'vitest'

import * as database from '../../persistence/database/app-database'
import { ensureWorkbenchSchema } from '../../persistence/database/workbench-schema'
import { ensureAgentUsageLedger } from '../../persistence/agent-usage-ledger'
import { readAgentUsageInDatabase } from '../../persistence/agent-usage-read-model'
import { meterModel } from '../../persistence/agent-usage-observer'
import { buildProviderRequestManifest } from '../../providers/protocol/provider-request-manifest'
import { publishProviderRequestManifest } from '../../providers/protocol/provider-request-manifest-observer'
import { withProviderRequestFailure } from '../../providers/protocol/provider-request-failure'
import { base64ImagePart, createTestHarnessModelRequest, createTestProviderConfig } from '../../providers/test-support'
import { createProviderContinuation } from '../../providers/protocol/provider-continuation'
import { createResponsesHarnessModelRequest } from '../../providers/openai-responses/harness-request'
import type { AppConfig } from '../../config/config-store'
import type { ChatChunk, ProviderConfig } from '../../ai/types'
import { getCapabilityBroker } from '../../ai/capability-broker'

import {
  createHbsHarnessCorePlanningInputTokenEstimator,
} from '../model-adapters/harness-model-adapter'
import {
  createHbsHarnessCoreManualCompaction,
  type HbsHarnessCoreManualCompactionDependencies,
} from './manual-compaction-runtime'
import {
  createHbsHarnessCoreCompactionModel,
  resolveHbsCompactionModelOverride,
  withHbsCompactionReasoning,
} from './compaction-model'
import { withHbsCompactionDiagnostics } from './compaction-diagnostics'
import { withCompactionSource } from './compaction-source'

const metadata = Object.freeze({
  sessionExecutionRouteV1: Object.freeze({
    version: 1,
    backendType: 'native_agent',
    apiProvider: 'openai',
    model: 'gpt-test',
    selectionId: 'api_openai::gpt-test',
  }),
})

const ROUTE_IDENTITY = Object.freeze({
  provider: 'openai',
  backendType: 'native_agent',
  productRoute: 'openai',
  endpointFingerprint: 'ep_0123456789abcdef',
  model: 'gpt-test',
  modelVersion: 'gpt-test',
}) satisfies ContextWindowCapabilityIdentity

const emptySession = Object.freeze({
  schemaVersion: 1,
  id: 'session-1',
  revision: 7,
  createdAt: 1,
  updatedAt: 2,
  messages: Object.freeze([{
    id: 'message-1',
    role: 'user' as const,
    content: Object.freeze([{ type: 'text' as const, text: 'hello' }]),
    createdAt: 1,
  }, {
    id: 'message-2',
    role: 'assistant' as const,
    content: Object.freeze([{ type: 'text' as const, text: 'hi' }]),
    createdAt: 2,
  }]),
  turns: Object.freeze([]),
  contextCheckpoints: Object.freeze([]),
} satisfies HarnessSessionSnapshot)

const rawModel = Object.freeze<HarnessModel>({
  async *stream() {
    yield { type: 'done' as const }
  },
})

function fixture() {
  const release = vi.fn()
  type TestLease = Readonly<{
    model?: HarnessModel
    error?: Extract<ChatChunk, { type: 'error' }>
    release: () => void
  }>
  const manager = {
    configureForExecutionRoute: vi.fn(),
    getSessionContextHistoryOwnership: vi.fn(
      (): 'host_full' | 'provider_thread' => 'host_full',
    ),
    getSessionProviderName: vi.fn(() => 'openai-compatible-openai'),
    acquireHarnessCoreSessionModelLease: vi.fn((): TestLease => ({
      model: rawModel,
      release,
    })),
    destroyAll: vi.fn(),
  }
  const compactSession = vi.fn(async (
    _input: Readonly<HarnessSessionCompactionInput>,
  ): Promise<HarnessSessionCompactionResult> => ({
    status: 'compacted' as const,
    session: emptySession,
    checkpoint: {
      id: 'core-checkpoint-1',
      createdAt: 2,
      sourceMessageCount: 2,
      sourceMessageIds: Object.freeze(['message-1', 'message-2']),
      summary: Object.freeze([{ type: 'text' as const, text: 'stable summary' }]),
      estimatedTokensBefore: 5_000,
      estimatedTokensAfter: 1_200,
    },
  }))
  const createPlanningInputTokenEstimator = vi.fn(
    createHbsHarnessCorePlanningInputTokenEstimator,
  )
  const dependencies = {
    loadConfig: vi.fn(() => ({
      providers: {
        openai: { baseUrl: 'https://api.example.test' },
      },
    })),
    getSessionMetadata: vi.fn((): Record<string, unknown> | null => metadata),
    getPersistedToolPrefix: vi.fn((): readonly HarnessToolDefinition[] | undefined => undefined),
    rebuildHarnessCoreRequestPrefix: vi.fn(() => ({
      routeIdentity: ROUTE_IDENTITY,
      context: Object.freeze([]) as readonly HarnessExternalContext[],
      tools: Object.freeze([]) as readonly HarnessToolDefinition[],
      reasoning: undefined as Readonly<HarnessReasoningOptions> | undefined,
    })),
    resolveApiProviderConfig: vi.fn((): ProviderConfig | null => createTestProviderConfig({
      provider: 'openai',
      apiKey: 'secret',
      model: 'gpt-test',
      maxTokens: undefined,
    })),
    resolveProviderRouteBaseUrl: vi.fn(() => 'https://api.example.test'),
    resolveEndpointScopedContextWindowOverrides: vi.fn(() => undefined),
    resolveMainDispatchContextWindowCapability: vi.fn((): ContextWindowCapability => ({
      status: 'known' as const,
      tokens: 30_000,
      baseTokens: 32_000,
      source: 'maintained_catalog' as const,
      identity: ROUTE_IDENTITY,
    })),
    resolveInputTokenEstimator: vi.fn(
      (): Readonly<HarnessInputTokenEstimator> | undefined => (
        UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR
      ),
    ),
    createPlanningInputTokenEstimator,
    createProviderManager: vi.fn(() => manager),
    createRuntime: vi.fn<HbsHarnessCoreManualCompactionDependencies['createRuntime']>(() => ({ compactSession })),
  }
  const compact = createHbsHarnessCoreManualCompaction(
    dependencies as unknown as HbsHarnessCoreManualCompactionDependencies,
  )
  return { compact, compactSession, dependencies, manager, release }
}

describe('HBS Harness Core manual compaction', () => {
  it('projects a remote summary override on a local answer route using the parent session vault', async () => {
    const { compactSession, dependencies, manager } = fixture()
    const secret = '李小明'
    const packs = readRegexRulesSettings({ packs: [{ id: 'privacy', name: 'Privacy', rules: [{ id: 'mask', name: 'Names', pattern: secret,
      stages: ['prompt_projection'], action: { type: 'vault', category: '人名', remoteOnly: true } }] }] }).packs
    dependencies.getSessionMetadata.mockReturnValue({ ...metadata, runtimeContextPolicyOverride: { compaction: { enabled: true,
      summaryModel: { backendType: 'native_agent', apiProvider: 'openai', model: 'remote-summary' } } } })
    dependencies.resolveProviderRouteBaseUrl.mockReturnValue('http://127.0.0.1:8080')
    dependencies.resolveApiProviderConfig.mockReturnValue(createTestProviderConfig({
      provider: 'openai',
      baseUrl: 'https://summary.example',
      apiKey: 'test',
      maxTokens: undefined,
    }))
    let sampled = false
    manager.acquireHarnessCoreSessionModelLease.mockReturnValue({ release: vi.fn(), model: { async *stream(request) {
      sampled = true
      expect(request.messages[0]?.content).toEqual([{ type: 'text', text: '⟦人名#1⟧' }])
      yield { type: 'done' }
    } } })
    dependencies.createRuntime.mockImplementation(({ summaryModel }) => ({ async compactSession(input) {
      const events = summaryModel!.stream(createTestHarnessModelRequest({
        sessionId: input.sessionId,
        turnId: 'manual',
        modelId: undefined,
        messages: [{ role: 'user', content: [{ type: 'text', text: secret }] }],
        cacheHint: { key: 'test', stablePrefixMessageCount: 0 },
      }))
      for await (const event of events) expect(event.type).not.toBe('error')
      return compactSession(input)
    } }))
    const compact = createHbsHarnessCoreManualCompaction({ ...dependencies, resolveRegexPacks: () => packs } as unknown as HbsHarnessCoreManualCompactionDependencies)
    expect(await compact({ sessionId: 'session-1', mode: 'commit' })).toMatchObject({ status: 'compacted' })
    expect(sampled).toBe(true)
  })
  it('uses the admitted primary session lease for an explicitly identical summary selection', async () => {
    const { compact, compactSession, dependencies, manager, release } = fixture()
    dependencies.getSessionMetadata.mockReturnValue({ ...metadata, runtimeContextPolicyOverride: { compaction: { enabled: true,
      summaryModel: { backendType: 'native_agent', apiProvider: 'openai', model: 'gpt-test' }, summaryReasoning: 'inherit' } } })
    const sampled: string[] = []
    manager.acquireHarnessCoreSessionModelLease.mockReturnValue({ release, model: {
      async *stream(request) { sampled.push(request.sessionId); yield { type: 'done' } },
    } })
    dependencies.createRuntime.mockImplementation(({ model, summaryModel }) => ({
      async compactSession(input) {
        const events = (summaryModel ?? model).stream(createTestHarnessModelRequest({
          sessionId: input.sessionId,
          turnId: 'summary',
          modelId: undefined,
          messages: [],
          cacheHint: { key: 'retained', stablePrefixMessageCount: 0 },
        }))
        for await (const event of events) expect(event.type).not.toBe('error')
        return compactSession(input)
      },
    }))
    expect(await compact({ sessionId: 'session-1', mode: 'commit' })).toMatchObject({ status: 'compacted' })
    expect(sampled).toEqual(['session-1'])
    expect(dependencies.createProviderManager).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
  })
  it.each(['planning', 'review', 'executing'] as const)('leases the %s slot and rebuilds with the same phase and assembly reader', async phase => {
    const { compact, dependencies, manager } = fixture()
    const get = vi.fn().mockReturnValueOnce({ assistantMessageId: 'assistant' })
      .mockReturnValueOnce({ metadata: JSON.stringify({ providerStats: { source: 'hbs-orchestrator', phase } }) })
    const db = vi.spyOn(database, 'getDb').mockReturnValue({ prepare: () => ({ get }) } as unknown as ReturnType<typeof database.getDb>)
    try {
      const config = { ...dependencies.loadConfig(), orchestratorSettings: { version: 1 as const,
        orchestratorModel: { provider: 'openai', model: 'global-planner' },
        executorModel: { provider: 'deepseek', model: 'deepseek-chat', thinkingTier: 'high' as const },
      } }
      dependencies.loadConfig.mockReturnValue(config)
      dependencies.getSessionMetadata.mockReturnValue({ ...metadata, orchestratorConfigV1: {
        enabled: true, orchestratorModel: { provider: 'openai', model: 'session-planner', thinkingTier: 'low' },
      } })
      const [provider, model, thinkingTier] = phase === 'executing'
        ? ['deepseek', 'deepseek-chat', 'high'] : ['openai', 'session-planner', 'low']
      await expect(compact({ sessionId: 'session-1', mode: 'commit' })).resolves.toMatchObject({ status: 'compacted' })
      expect(dependencies.resolveApiProviderConfig).toHaveBeenCalledWith(provider, model, config, 'session-1')
      expect(manager.acquireHarnessCoreSessionModelLease).toHaveBeenCalledWith(expect.objectContaining({
        executionRoute: expect.objectContaining({ providerId: provider, modelId: model }), model,
      }))
      const read = vi.mocked(dependencies.getPersistedToolPrefix as NonNullable<HbsHarnessCoreManualCompactionDependencies['getPersistedToolPrefix']>).mock.calls[0]![0]
      expect(read.orchestratorPhase).toBe(phase)
      expect(dependencies.rebuildHarnessCoreRequestPrefix).toHaveBeenCalledWith(expect.objectContaining({
        readAssembly: read.readAssembly, orchestrator: expect.objectContaining({ phase, provider, model, thinkingTier }),
      }))
    } finally { db.mockRestore() }
  })

  it('uses current Host compaction policy even when automatic compaction is disabled', async () => {
    const { compact, dependencies, compactSession } = fixture()
    const policy = { enabled: false, summaryPrompt: 'Preserve work remaining.' }
    const config = { ...dependencies.loadConfig(), runtimeContextPolicy: { compaction: policy } }
    dependencies.loadConfig.mockReturnValue(config)
    await expect(compact({ sessionId: 'session-1', mode: 'commit' })).resolves.toMatchObject({ status: 'compacted' })
    expect(dependencies.createRuntime).toHaveBeenCalledWith(expect.objectContaining({ compactionPolicy: policy }))
    expect(compactSession).toHaveBeenCalledOnce()
  })

  it('rejects preview without configuring a Provider or mutating Core', async () => {
    const { compact, dependencies } = fixture()

    await expect(compact({
      sessionId: 'session-1',
      mode: 'preview',
    })).resolves.toEqual({
      status: 'not_viable',
      sourceTokens: 0,
      replacementTokens: 0,
      savedTokens: 0,
      reason: 'harness_core_preview_unavailable',
    })

    expect(dependencies.getSessionMetadata).not.toHaveBeenCalled()
    expect(dependencies.createProviderManager).not.toHaveBeenCalled()
    expect(dependencies.createRuntime).not.toHaveBeenCalled()
  })

  it('configures one isolated direct-model owner and maps the durable Core checkpoint', async () => {
    const { compact, compactSession, dependencies, manager, release } = fixture()

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit', focusInstruction: 'Preserve API names',
    })).resolves.toEqual({
      status: 'compacted',
      sourceTokens: 5_000,
      replacementTokens: 1_200,
      savedTokens: 3_800,
      checkpointId: 'core-checkpoint-1',
      sourceMessageCount: 2,
      summary: 'stable summary',
      anchorMessageId: 'message-2',
      reason: 'harness_core_checkpoint_persisted',
    })

    expect(manager.configureForExecutionRoute).toHaveBeenCalledWith({
      kind: 'direct_model',
      backendType: 'native_agent',
      providerId: 'openai',
      modelId: 'gpt-test',
      authOwner: 'host',
    }, expect.objectContaining({
      sessionId: 'session-1',
      persistedState: null,
      providerConfig: expect.objectContaining({ provider: 'openai', model: 'gpt-test' }),
    }))
    expect(manager.acquireHarnessCoreSessionModelLease).toHaveBeenCalledWith({
      sessionId: 'session-1',
      executionRoute: expect.objectContaining({
        kind: 'direct_model',
        providerId: 'openai',
        modelId: 'gpt-test',
      }),
      model: 'gpt-test',
    })
    expect(dependencies.resolveInputTokenEstimator)
      .toHaveBeenCalledWith('openai-compatible-openai')
    expect(dependencies.getPersistedToolPrefix).toHaveBeenCalledWith({
      sessionId: 'session-1', routeIdentity: ROUTE_IDENTITY, metadata,
      appConfig: dependencies.loadConfig.mock.results.at(-1)?.value,
      readAssembly: expect.any(Function), orchestratorPhase: null, observe: expect.any(Function),
    })
    expect(dependencies.createPlanningInputTokenEstimator).toHaveBeenCalledWith({
      provider: 'openai',
      model: 'gpt-test',
    })
    const planningInputTokenEstimator = dependencies.createPlanningInputTokenEstimator
      .mock.results[0]?.value
    expect(dependencies.createRuntime).toHaveBeenCalledWith({
      model: rawModel,
      summaryModel: expect.objectContaining({ stream: expect.any(Function) }),
      inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
      planningInputTokenEstimator,
    })
    expect(compactSession).toHaveBeenCalledWith({
      cacheIdentity: 'session-1',
      focusInstruction: 'Preserve API names',
      sessionId: 'session-1',
      inputCapacityTokens: 30_000,
      context: [],
      tools: [],
    })
    expect(release).toHaveBeenCalledOnce()
    expect(manager.destroyAll).toHaveBeenCalledOnce()
    expect(release.mock.invocationCallOrder[0]).toBeLessThan(
      manager.destroyAll.mock.invocationCallOrder[0]!,
    )
  })

  it('uses validated persisted tool definitions with current context and reasoning', async () => {
    const { compact, compactSession, dependencies } = fixture()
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
      name: 'read_file',
      description: 'Read one file',
      inputSchema: Object.freeze({
        type: 'object' as const,
        properties: Object.freeze({
          path: Object.freeze({ type: 'string' }),
        }),
        required: Object.freeze(['path']),
        additionalProperties: false,
      }),
    })]) satisfies readonly HarnessToolDefinition[]
    dependencies.getPersistedToolPrefix.mockReturnValue(tools)
    dependencies.rebuildHarnessCoreRequestPrefix.mockReturnValue({
      routeIdentity: ROUTE_IDENTITY,
      context,
      tools: [{ name: 'current_read', inputSchema: { type: 'object', properties: {} } }],
      reasoning: { enabled: false, effort: 'none', summary: 'none' },
    })

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({ status: 'compacted' }))

    const compactionInput = compactSession.mock.calls[0]?.[0]
    expect(compactionInput).toEqual({
      cacheIdentity: 'session-1',
      sessionId: 'session-1',
      inputCapacityTokens: 30_000,
      context,
      tools,
      reasoning: { enabled: false, effort: 'none', summary: 'none' },
    })
    expect(compactionInput?.context).toEqual(context)
    expect(compactionInput?.tools).toEqual(tools)
    expect(dependencies.rebuildHarnessCoreRequestPrefix).toHaveBeenCalledOnce()
    expect(dependencies.getPersistedToolPrefix).toHaveBeenCalledWith({
      sessionId: 'session-1', routeIdentity: ROUTE_IDENTITY, metadata,
      appConfig: dependencies.loadConfig.mock.results.at(-1)?.value,
      readAssembly: expect.any(Function), orchestratorPhase: null, observe: expect.any(Function),
    })
  })

  it('falls back to current tools after persisted selection validation is invalidated', async () => {
    const { compact, compactSession, dependencies } = fixture()
    const persistedTools = [{ name: 'previous_read', inputSchema: { type: 'object' as const, properties: {} } }]
    const currentTools = [{ name: 'current_read', inputSchema: { type: 'object' as const, properties: {} } }]
    const context = [{ id: 'current-context', content: [{ type: 'text' as const, text: 'Use current runtime observations.' }] }]
    dependencies.getPersistedToolPrefix.mockReturnValue(persistedTools)
    dependencies.rebuildHarnessCoreRequestPrefix.mockReturnValue({
      routeIdentity: ROUTE_IDENTITY, context, tools: currentTools, reasoning: undefined,
    })
    await expect(compact({ sessionId: 'session-1', mode: 'commit' })).resolves.toMatchObject({ status: 'compacted' })
    expect(compactSession.mock.calls[0]?.[0].tools).toEqual(persistedTools)

    const updatedConfig = { ...dependencies.loadConfig.mock.results.at(-1)!.value,
      providers: { openai: { baseUrl: 'https://current-api.example.test' } },
    }
    dependencies.loadConfig.mockReturnValue(updatedConfig)
    dependencies.getPersistedToolPrefix.mockReturnValue(undefined)
    await expect(compact({ sessionId: 'session-1', mode: 'commit' })).resolves.toMatchObject({ status: 'compacted' })

    expect(dependencies.getPersistedToolPrefix).toHaveBeenLastCalledWith({
      sessionId: 'session-1', routeIdentity: ROUTE_IDENTITY, metadata, appConfig: updatedConfig,
      readAssembly: expect.any(Function), orchestratorPhase: null, observe: expect.any(Function),
    })
    expect(compactSession.mock.calls[1]?.[0]).toMatchObject({ context, tools: currentTools })
    expect(compactSession.mock.calls[1]?.[0].tools).toEqual(currentTools)
    expect(dependencies.rebuildHarnessCoreRequestPrefix).toHaveBeenCalledTimes(2)
  })

  it('keeps the sampled fork reasoning at the current cut while respecting the plugin owner during manual compaction', async () => {
    const { compact, compactSession, dependencies } = fixture()
    const block = (id: string, value: string, index: number): HarnessExternalContext => ({ id, content: [{ type: 'text', text: value }],
      metadata: { placement: 'fork_prefix', forkTaskId: 'forked', forkMessageIndex: index } })
    const identity = block('agent-identity:forked', 'Child identity', 2)
    const role = block('plugin-role:demo:worker', 'Current role instructions', 2)
    const baseline = { enabled: true, effort: 'high' }
    const sampled = [identity, role, block('plugin-role:removed:worker', 'Revoked', 6)].map(entry => ({
      ...entry, metadata: { ...entry.metadata, forkMessageIndex: 6, parentReasoningBaseline: baseline },
      content: entry.id === role.id ? [{ type: 'text' as const, text: 'Former role instructions' }] : entry.content,
    }))
    const broker = getCapabilityBroker()
    broker.recordHarnessCoreRequestPrefix('session-1', { routeIdentity: ROUTE_IDENTITY, tools: [], context: sampled })
    try {
      dependencies.getPersistedToolPrefix.mockReturnValue([])
      dependencies.rebuildHarnessCoreRequestPrefix.mockReturnValue({ routeIdentity: ROUTE_IDENTITY, tools: [], context: [identity, role], reasoning: undefined })
      expect(await compact({ sessionId: 'session-1', mode: 'commit' })).toMatchObject({ status: 'compacted' })
      expect(compactSession.mock.calls[0]?.[0].context).toEqual([identity, role].map(entry => ({
        ...entry, metadata: { ...entry.metadata, parentReasoningBaseline: baseline },
      })))
    } finally { broker.clearHarnessCoreRequestPrefix('session-1') }
  })

  it('rebuilds the normal request fields when no validated tool snapshot exists', async () => {
    const { compact, compactSession, dependencies } = fixture()
    dependencies.getPersistedToolPrefix.mockReturnValue(undefined)
    const rebuilt = {
      routeIdentity: ROUTE_IDENTITY,
      context: [{ id: 'pending-status', content: [{ type: 'text' as const, text: 'Command completed.' }] }],
      tools: [{ name: 'read_file', inputSchema: { type: 'object' as const, properties: {} } }],
      reasoning: { enabled: false, effort: 'none' as const, summary: 'none' as const },
    }
    dependencies.rebuildHarnessCoreRequestPrefix.mockReturnValue(rebuilt)

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({ status: 'compacted' }))

    expect(compactSession).toHaveBeenCalledWith({
      cacheIdentity: 'session-1',
      sessionId: 'session-1',
      inputCapacityTokens: 30_000,
      context: rebuilt.context,
      tools: rebuilt.tools,
      reasoning: rebuilt.reasoning,
    })
    expect(dependencies.rebuildHarnessCoreRequestPrefix).toHaveBeenCalledWith({
      sessionId: 'session-1', metadata, executionRoute: expect.objectContaining({ kind: 'direct_model' }),
      orchestrator: null, readAssembly: expect.any(Function), model: 'gpt-test',
    })
  })

  it('does not block compaction or execute current tools when the persisted prefix read fails', async () => {
    const { compact, compactSession, dependencies } = fixture()
    dependencies.getPersistedToolPrefix.mockImplementation(() => {
      throw new Error('synthetic transient prefix read failure')
    })
    const execute = vi.fn(() => { throw new Error('Compaction must not execute tools') })
    const currentTool = { name: 'current_read', inputSchema: { type: 'object' as const, properties: {} }, execute }
    const currentPrefix = { routeIdentity: ROUTE_IDENTITY, tools: [currentTool],
      context: [{ id: 'current-context', content: [{ type: 'text' as const, text: 'Current background result.' }] }],
      reasoning: { enabled: true, effort: 'high' as const, summary: 'auto' as const },
    }
    dependencies.rebuildHarnessCoreRequestPrefix.mockReturnValue(currentPrefix)

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({ status: 'compacted' }))

    expect(compactSession).toHaveBeenCalledWith({
      cacheIdentity: 'session-1',
      sessionId: 'session-1',
      inputCapacityTokens: 30_000,
      context: currentPrefix.context,
      tools: currentPrefix.tools,
      reasoning: currentPrefix.reasoning,
    })
    expect(execute).not.toHaveBeenCalled()
  })

  it('uses the current projection when the optional persisted prefix reader is unavailable', async () => {
    const { dependencies, compactSession } = fixture()
    const { getPersistedToolPrefix, ...withoutReader } = dependencies
    const currentTools = [{ name: 'current_read', inputSchema: { type: 'object' as const, properties: {} } }]
    dependencies.rebuildHarnessCoreRequestPrefix.mockReturnValue({
      routeIdentity: ROUTE_IDENTITY, context: [], tools: currentTools, reasoning: undefined,
    })
    const compact = createHbsHarnessCoreManualCompaction(withoutReader as unknown as HbsHarnessCoreManualCompactionDependencies)
    await expect(compact({ sessionId: 'session-1', mode: 'commit' })).resolves.toMatchObject({ status: 'compacted' })
    expect(compactSession.mock.calls[0]?.[0].tools).toEqual(currentTools)
    expect(getPersistedToolPrefix).not.toHaveBeenCalled()
  })

  it('preserves an explicitly empty validated tool prefix instead of substituting current tools', async () => {
    const { compact, compactSession, dependencies } = fixture()
    const emptyTools = Object.freeze([]) as readonly HarnessToolDefinition[]
    dependencies.getPersistedToolPrefix.mockReturnValue(emptyTools)
    dependencies.rebuildHarnessCoreRequestPrefix.mockReturnValue({
      routeIdentity: ROUTE_IDENTITY, context: [], reasoning: undefined,
      tools: [{ name: 'current_read', inputSchema: { type: 'object', properties: {} } }],
    })
    await expect(compact({ sessionId: 'session-1', mode: 'commit' })).resolves.toMatchObject({ status: 'compacted' })
    expect(compactSession.mock.calls[0]?.[0].tools).toEqual(emptyTools)
    expect(dependencies.rebuildHarnessCoreRequestPrefix).toHaveBeenCalledOnce()
  })

  it('leaves configured Provider output handling to the normal model adapter', async () => {
    const { compact, compactSession, dependencies } = fixture()
    dependencies.resolveApiProviderConfig.mockReturnValue(createTestProviderConfig({
      provider: 'openai',
      apiKey: 'secret',
      model: 'gpt-test',
      maxTokens: 2_048,
    }))

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({ status: 'compacted' }))

    expect(compactSession).toHaveBeenCalledWith({
      cacheIdentity: 'session-1',
      sessionId: 'session-1',
      inputCapacityTokens: 30_000,
      context: [],
      tools: [],
    })
  })

  it('anchors the presentation to the last covered assistant when the prefix ends in a tool', async () => {
    const { compact, compactSession } = fixture()
    const sessionWithTool = Object.freeze({
      ...emptySession,
      messages: Object.freeze([...emptySession.messages, {
        id: 'tool-result-1',
        role: 'tool' as const,
        content: Object.freeze([{ type: 'text' as const, text: 'tool output' }]),
        createdAt: 3,
      }]),
    })
    compactSession.mockResolvedValueOnce({
      status: 'compacted',
      session: sessionWithTool,
      checkpoint: {
        id: 'core-checkpoint-tool',
        createdAt: 3,
        sourceMessageCount: 3,
        sourceMessageIds: Object.freeze(['message-1', 'message-2', 'tool-result-1']),
        summary: Object.freeze([{ type: 'text' as const, text: 'summary after tool' }]),
        estimatedTokensBefore: 50,
        estimatedTokensAfter: 60,
      },
    })

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toMatchObject({
      status: 'compacted',
      checkpointId: 'core-checkpoint-tool',
      summary: 'summary after tool',
      anchorMessageId: 'message-2',
    })
  })

  it('maps an unchanged Core session without creating a fake checkpoint', async () => {
    const { compact, compactSession, manager, release } = fixture()
    compactSession.mockResolvedValueOnce({
      status: 'unchanged',
      session: emptySession,
    })

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual({
      status: 'not_viable',
      sourceTokens: 0,
      replacementTokens: 0,
      savedTokens: 0,
      reason: 'insufficient_compressible_history',
    })
    expect(release).toHaveBeenCalledOnce()
    expect(manager.destroyAll).toHaveBeenCalledOnce()
  })

  it('keeps external-agent compatibility routes outside Core', async () => {
    const { compact, dependencies } = fixture()
    dependencies.getSessionMetadata.mockReturnValue({
      sessionExecutionRouteV1: {
        version: 1,
        backendType: 'codex',
        model: 'gpt-5-codex',
        selectionId: 'codex::gpt-5-codex',
      },
    })

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({
      status: 'not_viable',
      reason: 'harness_core_route_not_required',
    }))
    expect(dependencies.resolveApiProviderConfig).not.toHaveBeenCalled()
    expect(dependencies.createProviderManager).not.toHaveBeenCalled()
  })

  it('uses capability ownership instead of blacklisting a Provider name', async () => {
    const { compact, dependencies, manager } = fixture()
    manager.getSessionProviderName.mockReturnValue('claude-code-sdk')

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({
      status: 'compacted',
      checkpointId: 'core-checkpoint-1',
    }))
    expect(dependencies.resolveInputTokenEstimator).toHaveBeenCalledWith('claude-code-sdk')
    expect(manager.acquireHarnessCoreSessionModelLease).toHaveBeenCalledOnce()
    expect(dependencies.createRuntime).toHaveBeenCalledOnce()
    expect(manager.destroyAll).toHaveBeenCalledOnce()
  })

  it('rejects Provider-owned history regardless of the Provider name', async () => {
    const { compact, dependencies, manager } = fixture()
    manager.getSessionProviderName.mockReturnValue('future-user-transport')
    manager.getSessionContextHistoryOwnership.mockReturnValue('provider_thread')

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({
      status: 'not_viable',
      reason: 'provider_owned_history_not_supported',
    }))
    expect(manager.acquireHarnessCoreSessionModelLease).not.toHaveBeenCalled()
    expect(dependencies.createRuntime).not.toHaveBeenCalled()
    expect(manager.destroyAll).toHaveBeenCalledOnce()
  })

  it('lets Core use its bounded default when a custom model context window is unknown', async () => {
    const { compact, compactSession, dependencies, manager, release } = fixture()
    dependencies.resolveMainDispatchContextWindowCapability.mockReturnValue({
      status: 'unknown',
      tokens: 0,
      source: 'unknown',
    })

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({
      status: 'compacted',
      checkpointId: 'core-checkpoint-1',
    }))
    expect(compactSession).toHaveBeenCalledWith({
      cacheIdentity: 'session-1',
      sessionId: 'session-1',
      context: [],
      tools: [],
    })
    expect(manager.acquireHarnessCoreSessionModelLease).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
    expect(manager.destroyAll).toHaveBeenCalledOnce()
  })

  it('rejects an invalid known context-window capacity before acquiring the model', async () => {
    const { compact, dependencies, manager } = fixture()
    dependencies.resolveMainDispatchContextWindowCapability.mockReturnValue({
      status: 'known',
      tokens: 0,
      baseTokens: 0,
      source: 'maintained_catalog',
    })

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({
      status: 'not_viable',
      reason: 'context_window_invalid',
    }))
    expect(manager.acquireHarnessCoreSessionModelLease).not.toHaveBeenCalled()
    expect(dependencies.createRuntime).not.toHaveBeenCalled()
    expect(manager.destroyAll).toHaveBeenCalledOnce()
  })

  it('fails closed when no bounded estimator exists for the actual Provider', async () => {
    const { compact, dependencies, manager } = fixture()
    dependencies.resolveInputTokenEstimator.mockReturnValue(undefined)

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({
      status: 'not_viable',
      reason: 'harness_core_token_estimator_unavailable',
    }))
    expect(manager.acquireHarnessCoreSessionModelLease).not.toHaveBeenCalled()
    expect(dependencies.createRuntime).not.toHaveBeenCalled()
    expect(manager.destroyAll).toHaveBeenCalledOnce()
  })

  it('returns the typed raw-model admission error and releases the rejected lease', async () => {
    const { compact, dependencies, manager, release } = fixture()
    manager.acquireHarnessCoreSessionModelLease.mockReturnValue({
      error: {
        type: 'error',
        code: 'harness_core_model_provider_unsupported',
        content: 'unsupported',
      },
      release,
    })

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({
      status: 'not_viable',
      reason: 'harness_core_model_provider_unsupported',
    }))
    expect(dependencies.createRuntime).not.toHaveBeenCalled()
    expect(release).toHaveBeenCalledOnce()
    expect(manager.destroyAll).toHaveBeenCalledOnce()
  })

  it('maps a Core CAS failure and performs both cleanup steps', async () => {
    const { compact, compactSession, manager, release } = fixture()
    compactSession.mockRejectedValueOnce(new HarnessStorageWriteError(new Error('cas conflict')))

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual({
      status: 'failed',
      sourceTokens: 0,
      replacementTokens: 0,
      savedTokens: 0,
      reason: 'checkpoint_persistence_failed',
    })
    expect(release).toHaveBeenCalledOnce()
    expect(manager.destroyAll).toHaveBeenCalledOnce()
  })

  it('keeps truncated-summary details behind the generic failure boundary', async () => {
    const { compact, compactSession, manager, release } = fixture()
    compactSession.mockRejectedValueOnce(new HarnessModelProtocolError(
      'compaction_summary_incomplete',
      'SECRET provider response body',
    ))

    const result = await compact({
      sessionId: 'session-1',
      mode: 'commit',
    })

    expect(result).toEqual(expect.objectContaining({
      status: 'failed',
      reason: 'harness_core_manual_compaction_failed',
    }))
    expect(JSON.stringify(result)).not.toContain('SECRET')
    expect(release).toHaveBeenCalledOnce()
    expect(manager.destroyAll).toHaveBeenCalledOnce()
  })

  it('keeps unrecognized model protocol failures behind the generic boundary', async () => {
    const { compact, compactSession } = fixture()
    compactSession.mockRejectedValueOnce(new HarnessModelProtocolError(
      'unexpected_provider_protocol',
      'SECRET protocol details',
    ))

    const result = await compact({
      sessionId: 'session-1',
      mode: 'commit',
    })

    expect(result).toEqual(expect.objectContaining({
      status: 'failed',
      reason: 'harness_core_manual_compaction_failed',
    }))
    expect(JSON.stringify(result)).not.toContain('SECRET')
  })

  it('maps an unexpected raw-lease failure and still destroys the isolated manager', async () => {
    const { compact, manager, release } = fixture()
    manager.acquireHarnessCoreSessionModelLease.mockImplementation(() => {
      throw new Error('lease owner disappeared')
    })

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual({
      status: 'failed',
      sourceTokens: 0,
      replacementTokens: 0,
      savedTokens: 0,
      reason: 'harness_core_manual_compaction_failed',
    })
    expect(release).not.toHaveBeenCalled()
    expect(manager.destroyAll).toHaveBeenCalledOnce()
  })

  it('maps ineffective Core compaction to a typed non-viable result', async () => {
    const { compact, compactSession, manager } = fixture()
    compactSession.mockRejectedValueOnce(new HarnessContextWindowError(
      'context_compaction_ineffective',
      'replacement expanded',
    ))

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({
      status: 'not_viable',
      reason: 'replacement_history_non_viable',
    }))
    expect(manager.destroyAll).toHaveBeenCalledOnce()
  })

  it('continues manager cleanup when lease release throws', async () => {
    const { compact, manager, release } = fixture()
    release.mockImplementation(() => {
      throw new Error('release failed')
    })

    await expect(compact({
      sessionId: 'session-1',
      mode: 'commit',
    })).resolves.toEqual(expect.objectContaining({ status: 'compacted' }))
    expect(release).toHaveBeenCalledOnce()
    expect(manager.destroyAll).toHaveBeenCalledOnce()
  })
})

const summaryModelRequest: HarnessModelRequest = createTestHarnessModelRequest({
  sessionId: 'session-1',
  turnId: 'summary-turn',
  modelId: 'answer-model',
  messages: [],
  cacheHint: { key: 'summary', stablePrefixMessageCount: 0 },
})

function createSummaryModelFixture() {
  const requests: HarnessModelRequest[] = []
  const summaryRawModel: HarnessModel = {
    async *stream(input) {
      requests.push(input)
      yield { type: 'text_delta', delta: 'summary' }
      yield { type: 'done' }
    },
  }
  const release = vi.fn()
  const manager = {
    configureForExecutionRoute: vi.fn(),
    getSessionContextHistoryOwnership: vi.fn(() => 'host_full' as const),
    acquireHarnessCoreSessionModelLease: vi.fn(() => ({ model: summaryRawModel, release })),
    destroyAll: vi.fn(),
  }
  const dependencies = {
    loadConfig: vi.fn(() => ({ providers: {} }) as AppConfig),
    resolveApiProviderConfig: vi.fn(() => createTestProviderConfig({
      provider: 'openai',
      model: 'summary-model',
      apiKey: 'test',
      maxTokens: undefined,
    })),
    createProviderManager: vi.fn(() => manager),
  }
  return { requests, release, manager, dependencies }
}

async function drainAsyncIterable(source: AsyncIterable<unknown>) {
  for await (const _ of source) { /* drain */ }
}

describe('configured Harness Core summary model', () => {
  it.each(['supported', 'unsupported'] as const)('only shares permitted historical pixels with a %s summary route', async capability => {
    const { dependencies, requests } = createSummaryModelFixture()
    const summaryModel = { backendType: 'native_agent', apiProvider: 'openai', model: 'summary-model' }
    const binding = createHbsHarnessCoreCompactionModel({ sessionId: summaryModelRequest.sessionId, summaryModel }, {
      ...dependencies,
      resolveApiProviderConfig: () => createTestProviderConfig({
        provider: 'openai', model: summaryModel.model, visionCapabilityOverride: capability, apiKey: 'test', maxTokens: undefined,
      }),
    })
    const model = withHbsCompactionReasoning(binding.model, { enabled: true, summaryModel }, {
      backendType: 'native_agent', apiProvider: 'openai', model: 'answer-model', thinkingTier: 'high',
    })
    const picture = (name: string) => ({
      type: 'image' as const, name, detail: 'original' as const,
      source: { type: 'base64' as const, mediaType: 'image/png', data: 'AQ==' },
    })
    const request: HarnessModelRequest = {
      ...summaryModelRequest,
      turnStartMessageIndex: 3,
      messages: [
        { role: 'user', content: [picture('reference')] },
        { role: 'tool', toolResult: { callId: 'a', toolName: 'observe', status: 'completed', isError: false },
          content: [{ type: 'text', text: 'desktop info' }, picture('desktop')] },
        { role: 'tool', toolResult: { callId: 'b', toolName: 'view_image', status: 'completed', isError: false },
          content: [picture('restricted-file')] },
      ],
    }
    try { await drainAsyncIterable(model.stream(request)) } finally { binding.release() }
    const parts = requests[0]!.messages.flatMap(message => message.content)
    expect(parts.filter(part => part.type === 'image')).toEqual(capability === 'supported'
      ? [picture('reference'), picture('desktop')] : [])
    expect(parts).toContainEqual({ type: 'text', text: 'desktop info' })
    expect(parts).toContainEqual(expect.objectContaining({ text: expect.stringContaining('Historical image withheld') }))
    expect(request.messages.flatMap(m => m.content).filter(part => part.type === 'image')).toHaveLength(3)
  })

  it('meters only samples admitted by the auxiliary credential pool and clears the marker per request', async ({ onTestFinished }) => {
    const usageDb = new Database(':memory:')
    onTestFinished(() => { usageDb.close() })
    ensureWorkbenchSchema(usageDb)
    ensureAgentUsageLedger(usageDb)
    const { manager, dependencies } = createSummaryModelFixture()
    const selection = { backendType: 'native_agent', apiProvider: 'google', model: 'summary', auxiliary: true, localOnly: false }
    const config: AppConfig = { activeMode: 'api', providers: { google: { apiKey: 'test', defaultModel: 'summary' } },
      auxiliaryRouting: { default: { mode: 'model', target: { provider: 'google', modelId: 'summary' } },
        tasks: { compaction: { mode: 'inherit' } }, groups: [] } }
    dependencies.loadConfig.mockReturnValue(config)
    let options: ProviderConfig | undefined
    manager.configureForExecutionRoute.mockImplementation((_, input) => { options = input.providerConfig })
    const model: HarnessModel = { async *stream(input) {
      if (input.requestId === 'sent') {
        options!.credentialRouting!.onSampling!()
        yield { type: 'done' }
      } else yield { type: 'error', message: 'No credentials', retryable: false }
    } }
    manager.acquireHarnessCoreSessionModelLease.mockReturnValue({ model, release: vi.fn() })
    const binding = createHbsHarnessCoreCompactionModel({ sessionId: summaryModelRequest.sessionId, summaryModel: selection }, {
      ...dependencies,
      resolveApiProviderConfig: () => createTestProviderConfig({
        provider: 'google',
        model: 'summary',
        apiKey: undefined,
        maxTokens: undefined,
        credentialRouting: { select: () => null },
      }),
    })
    const measured = meterModel(binding.model, {
      database: usageDb, rootRunId: 'root', runId: 'summary', origin: 'chat', executor: 'chat', trigger: 'manual', mode: 'foreground',
    }, { kind: 'summary', sampled: binding.sampled, provider: 'google', model: 'summary' })
    try {
      for (const requestId of ['blocked', 'sent', 'blocked-again']) await drainAsyncIterable(measured.stream({ ...summaryModelRequest, requestId }))
      expect(readAgentUsageInDatabase(usageDb, { kind: 'summary' })).toMatchObject({ measuredRequests: 0, unmeasuredRequests: 1 })
    } finally { binding.release() }
  })

  it('pins an auxiliary summary to its own checked first route, even on the same model, and stops after revocation', async () => {
    const { dependencies, requests, manager } = createSummaryModelFixture()
    const selected = { backendType: 'native_agent', apiProvider: 'api_local', model: 'local', auxiliary: true, localOnly: true }
    const answer = { kind: 'direct_model', backendType: 'native_agent', authOwner: 'host', providerId: 'api_local', modelId: 'local' } as const
    expect(resolveHbsCompactionModelOverride(selected, answer)).toBe(selected)
    const baseUrl = 'http://127.0.0.1:11434/v1'
    const config: AppConfig = { activeMode: 'api', providers: { api_local: { baseUrl, apiKey: 'test', defaultModel: 'local', localRuntime: { engine: 'compatible', startup: 'connect' } } },
      auxiliaryRouting: { default: { mode: 'group', groupId: 'one', localOnly: true }, tasks: { compaction: { mode: 'inherit' } },
        groups: [{ id: 'one', name: 'One', targets: [{ provider: 'api_local', modelId: 'local' }, { provider: 'other', modelId: 'backup' }] }] } }
    dependencies.loadConfig.mockReturnValue(config)
    const make = (endpoint: string) => createHbsHarnessCoreCompactionModel({ sessionId: summaryModelRequest.sessionId, summaryModel: selected }, {
      ...dependencies,
      resolveApiProviderConfig: (provider, model) => createTestProviderConfig({
        provider: provider!,
        model,
        apiKey: undefined,
        maxTokens: undefined,
        localRuntime: { engine: 'compatible', startup: 'connect' },
        baseUrl: endpoint,
      }),
    })
    const wrongEndpoint = make('https://conflicting-key.example/v1')
    await expect(drainAsyncIterable(wrongEndpoint.model.stream(summaryModelRequest))).rejects.toMatchObject({ code: 'compaction_route_revoked' })
    expect(wrongEndpoint.sampled?.()).toBe(false)
    expect(manager.configureForExecutionRoute).not.toHaveBeenCalled()
    wrongEndpoint.release()
    const binding = make(baseUrl)
    try {
      await drainAsyncIterable(binding.model.stream(summaryModelRequest))
      expect(binding.sampled?.()).toBe(true)
      expect(requests.map(entry => entry.modelId)).toEqual(['local'])
      expect(requests[0]?.sessionId).not.toBe(summaryModelRequest.sessionId)
      config.auxiliaryRouting = undefined
      await expect(drainAsyncIterable(binding.model.stream(summaryModelRequest))).rejects.toMatchObject({ code: 'compaction_route_revoked' })
      expect(binding.sampled?.()).toBe(false)
      expect(requests).toHaveLength(1)
    } finally { binding.release() }
  })

  it('reuses only the resolved direct channel and model, preserving independent and unsupported selections', () => {
    const answer = { kind: 'direct_model', backendType: 'native_agent', authOwner: 'host', providerId: 'openai-codex', modelId: 'gpt-test' } as const
    const same = { backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-test' }
    expect(resolveHbsCompactionModelOverride(same, answer)).toBeUndefined()
    for (const selection of [{ ...same, apiProvider: 'openai' }, { ...same, model: 'other' }, { ...same, backendType: 'codex' }]) {
      expect(resolveHbsCompactionModelOverride(selection, answer)).toBe(selection)
    }
    expect(resolveHbsCompactionModelOverride(same, { ...answer, modelId: undefined })).toBe(same)
  })

  it('overrides only summary reasoning and lets an independently selected model use its own default', async () => {
    const { requests, manager } = createSummaryModelFixture()
    const model = manager.acquireHarnessCoreSessionModelLease().model
    const answer = { ...summaryModelRequest, reasoning: { enabled: true, effort: 'high' as const, summary: 'auto' as const } }
    const selection = { backendType: 'native_agent', apiProvider: 'openai', model: 'gpt-5.4', thinkingTier: 'high' as const }
    const policy = { enabled: true }
    await drainAsyncIterable(withHbsCompactionReasoning(model, policy, selection).stream(answer))
    await drainAsyncIterable(withHbsCompactionReasoning(model, { ...policy, summaryReasoning: 'low' }, selection).stream(answer))
    await drainAsyncIterable(withHbsCompactionReasoning(model, { ...policy, summaryModel: { backendType: 'native_agent', apiProvider: 'deepseek', model: 'deepseek-v4-flash' } }, selection).stream(answer))
    await drainAsyncIterable(model.stream(answer))
    expect(requests.map(item => item.reasoning?.effort)).toEqual(['high', 'low', undefined, 'high'])
    expect(requests[2]).not.toHaveProperty('reasoning')
    expect(answer.reasoning.effort).toBe('high')
  })

  it('inherits the effective tier across Providers without forwarding their wire-specific budget or effort', async () => {
    const { requests, manager } = createSummaryModelFixture()
    const model = manager.acquireHarnessCoreSessionModelLease().model
    const policy = { enabled: true, summaryReasoning: 'inherit' as const }
    const google = { backendType: 'native_agent', apiProvider: 'google', model: 'gemini-2.5-pro', thinkingTier: 'high' as const }
    const budgeted = { ...summaryModelRequest, reasoning: { enabled: true, effort: 'high' as const, budgetTokens: 32000, summary: 'auto' as const } }
    await drainAsyncIterable(withHbsCompactionReasoning(model, { ...policy, summaryModel: { backendType: 'native_agent', apiProvider: 'anthropic', model: 'claude-opus-5-5' } }, google).stream(budgeted))
    expect(requests[0].reasoning).toMatchObject({ enabled: true, effort: 'high' })
    expect(requests[0].reasoning).not.toHaveProperty('budgetTokens')
    await drainAsyncIterable(withHbsCompactionReasoning(model, { ...policy, summaryModel: { backendType: 'native_agent', apiProvider: 'xai', model: 'grok-4.7' } }, {
      backendType: 'native_agent', apiProvider: 'openai', model: 'gpt-6-sol', thinkingTier: 'max',
    }).stream({ ...summaryModelRequest, reasoning: { enabled: true, effort: 'max' } }))
    expect(requests[1].reasoning).toMatchObject({ enabled: true, effort: 'xhigh' })
    await drainAsyncIterable(withHbsCompactionReasoning(model, { ...policy, summaryModel: google }, google).stream(budgeted))
    expect(requests[2].reasoning).toBe(budgeted.reasoning)
    expect(budgeted.reasoning.budgetTokens).toBe(32000)
  })

  it('retains only the scoped image setting for an independent summary lease on the same model', async () => {
    const { requests, manager } = createSummaryModelFixture()
    const selection = { backendType: 'native_agent', apiProvider: 'openai', model: 'gpt-6.1-terra' }
    const config = createTestProviderConfig({ provider: 'openai', model: selection.model, baseUrl: 'https://api.openai.com/v1' })
    const wrapped = withHbsCompactionReasoning(manager.acquireHarnessCoreSessionModelLease().model,
      { enabled: true, summaryModel: { ...selection, auxiliary: true } }, selection)
    const image = base64ImagePart()
    const providerContinuation = createProviderContinuation({
      provider: 'openai', protocol: 'openai-responses', modelId: selection.model, endpoint: config.baseUrl!,
    }, { imageContextCompression: 'disabled', outputItems: [{ type: 'reasoning', encrypted_content: 'PRIVATE' }] })
    await drainAsyncIterable(wrapped.stream({ ...summaryModelRequest, modelId: selection.model, messages: [
      { role: 'user', content: [image] },
      { role: 'assistant', content: [{ type: 'text', text: 'Result' }], providerContinuation },
    ], trailingUserInstruction: 'Summarize.' }))
    const request = { ...requests[0]!, sessionId: 'independent-lease' }
    expect(request.messages.every(m => !m.providerContinuation)).toBe(true)
    const wire = createResponsesHarnessModelRequest(config, request)
    expect(wire.image).toEqual({ context_compression: 'disabled' })
    expect(JSON.stringify(wire.input)).toContain(image.source.data)
    expect(JSON.stringify(wire)).not.toContain('PRIVATE')
    expect(createResponsesHarnessModelRequest({ ...config, baseUrl: 'https://eu.api.openai.com/v1' }, request).image).toBeUndefined()
    expect(createResponsesHarnessModelRequest({ ...config, model: 'gpt-5.5' }, { ...request, modelId: 'gpt-5.5' }).image).toBeUndefined()

    const codexSelection = { backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-6.2-sol' }
    const codexConfig = createTestProviderConfig({
      provider: 'openai-codex', model: codexSelection.model, baseUrl: 'https://chatgpt.com/backend-api',
    })
    const codexWrapped = withHbsCompactionReasoning(manager.acquireHarnessCoreSessionModelLease().model,
      { enabled: true, summaryModel: { ...codexSelection, auxiliary: true } }, codexSelection)
    const codexContinuation = createProviderContinuation({
      provider: 'openai-codex', protocol: 'openai-responses', modelId: codexSelection.model, endpoint: codexConfig.baseUrl!,
    }, { imageContextCompression: 'enabled', outputItems: [] })
    await drainAsyncIterable(codexWrapped.stream({ ...summaryModelRequest, modelId: codexSelection.model, messages: [
      { role: 'user', content: [image] },
      { role: 'assistant', content: [{ type: 'text', text: 'Result' }], providerContinuation: codexContinuation },
    ], trailingUserInstruction: 'Summarize.' }))
    const codexWire = createResponsesHarnessModelRequest(codexConfig, { ...requests[1]!, sessionId: 'codex-lease' })
    expect(codexWire.image).toBeUndefined()
    expect(JSON.stringify(codexWire.input)).toContain(image.source.data)
  })

  it('uses the summary route for expression and converts tool history to text without exposing tools or persona', async () => {
    const { requests, manager } = createSummaryModelFixture()
    const summary = withHbsCompactionReasoning(manager.acquireHarnessCoreSessionModelLease().model,
      { enabled: true, summaryModel: { backendType: 'native_agent', apiProvider: 'summary', model: 'deepseek-test' } },
      { model: 'gpt-test', thinkingTier: 'off' }, { rules: [{ id: 'express', modelMatchers: ['summary::deepseek*'],
        traits: { concise_no_boilerplate: true, proactive_execution: true }, customInstructions: 'PRIVATE ROLE' }] })
    await drainAsyncIterable(summary.stream({ ...summaryModelRequest, systemPrompt: 'PRIVATE ROLE', systemPromptCachePrefixLength: 12, tools: [{ name: 'act', inputSchema: { type: 'object' } }],
      context: [{ content: [{ type: 'text', text: 'turn state' }] }], trailingUserInstruction: 'Keep the plot.',
      messages: [{ role: 'assistant', content: [], toolCalls: [{ id: 'call', name: 'act', arguments: {}, argumentsJson: '{}' }] },
        { role: 'tool', toolResult: { callId: 'call', toolName: 'act', status: 'completed', isError: false }, content: [{ type: 'text', text: 'fact' }] }] }))
    const sampled = requests[0]!
    expect(sampled).toMatchObject({ tools: [], context: [], trailingUserInstruction: 'Keep the plot.', systemPrompt: expect.stringContaining('直接给出结果') })
    expect(sampled.systemPrompt).not.toMatch(/PRIVATE ROLE|工具|动手/u)
    expect(sampled.messages.every(item => !item.toolCalls && !item.toolResult && item.content.every(part => part.type === 'text'))).toBe(true)
    expect(JSON.stringify(sampled.messages)).toContain('fact')
  })

  it('preserves the exact prompt cache prefix, tools, and native transcript when compacting on the same model', async () => {
    const { requests, manager } = createSummaryModelFixture()
    const raw = manager.acquireHarnessCoreSessionModelLease().model
    const selection = { backendType: 'native_agent', apiProvider: 'openai', model: 'answer-model', thinkingTier: 'high' as const }
    const inherited = withHbsCompactionReasoning(raw, { enabled: true }, selection)
    expect(inherited).toBe(raw)
    const lowered = withHbsCompactionReasoning(raw, { enabled: true, summaryReasoning: 'low' }, selection)
    const cachedRequest: HarnessModelRequest = {
      ...summaryModelRequest,
      systemPrompt: 'CACHED SYSTEM PREFIX',
      systemPromptCachePrefixLength: 20,
      tools: [{ name: 'read', inputSchema: { type: 'object' } }],
      context: [{ id: 'project-memory', content: [{ type: 'text', text: 'MEM' }] }],
      messages: [
        { role: 'assistant', content: [], toolCalls: [{ id: 'c1', name: 'read', arguments: {}, argumentsJson: '{}' }] },
        { role: 'tool', toolResult: { callId: 'c1', toolName: 'read', status: 'completed', isError: false }, content: [{ type: 'text', text: 'ok' }] },
      ],
    }
    await drainAsyncIterable(lowered.stream(cachedRequest))
    expect(requests[0]).toMatchObject({
      systemPrompt: 'CACHED SYSTEM PREFIX',
      systemPromptCachePrefixLength: 20,
      tools: cachedRequest.tools,
      context: cachedRequest.context,
      messages: cachedRequest.messages,
      cacheHint: cachedRequest.cacheHint,
      reasoning: { enabled: true, effort: 'low' },
    })
  })

  it('lazily pins a separate summary route without changing the answer request', async () => {
    const { dependencies, manager, requests, release } = createSummaryModelFixture()
    const binding = createHbsHarnessCoreCompactionModel({ sessionId: 'session-1', summaryModel: {
      backendType: 'native_agent', apiProvider: 'openai', model: 'summary-model',
    } }, dependencies)
    expect(dependencies.createProviderManager).not.toHaveBeenCalled()
    await drainAsyncIterable(binding.model.stream(summaryModelRequest))
    await drainAsyncIterable(binding.model.stream(summaryModelRequest))
    const summarySessionId = requests[0].sessionId
    expect(summarySessionId).not.toBe(summaryModelRequest.sessionId)
    expect(requests).toEqual([expect.objectContaining({ sessionId: summarySessionId, modelId: 'summary-model' }), expect.objectContaining({ sessionId: summarySessionId, modelId: 'summary-model' })])
    expect(summaryModelRequest.modelId).toBe('answer-model')
    expect(manager.configureForExecutionRoute).toHaveBeenCalledOnce()
    expect(manager.acquireHarnessCoreSessionModelLease).toHaveBeenCalledWith(expect.objectContaining({ sessionId: summarySessionId, model: 'summary-model' }))
    expect(dependencies.resolveApiProviderConfig).toHaveBeenCalledWith('openai', 'summary-model', expect.any(Object), summarySessionId)
    binding.release()
    binding.release()
    expect(release).toHaveBeenCalledOnce()
    expect(manager.destroyAll).toHaveBeenCalledOnce()
    await expect(drainAsyncIterable(binding.model.stream(summaryModelRequest))).rejects.toMatchObject({ code: 'compaction_model_lease_released' })
  })

  it('preserves an unsupported configured route and fails only when summary sampling is needed', async () => {
    const { dependencies } = createSummaryModelFixture()
    const binding = createHbsHarnessCoreCompactionModel({ sessionId: 'session-1', summaryModel: {
      backendType: 'codex', model: 'configured-cli',
    } }, dependencies)
    expect(dependencies.loadConfig).not.toHaveBeenCalled()
    await expect(drainAsyncIterable(binding.model.stream(summaryModelRequest))).rejects.toMatchObject({ code: 'compaction_model_route_unsupported' })
    expect(dependencies.createProviderManager).not.toHaveBeenCalled()
    binding.release()
  })

  it('reports missing credentials without sampling a fallback model', async () => {
    const { dependencies } = createSummaryModelFixture()
    const binding = createHbsHarnessCoreCompactionModel({ sessionId: 'session-1', summaryModel: {
      backendType: 'native_agent', apiProvider: 'openai', model: 'summary-model',
    } }, { ...dependencies, resolveApiProviderConfig: () => null })
    await expect(drainAsyncIterable(binding.model.stream(summaryModelRequest))).rejects.toMatchObject({ code: 'compaction_model_provider_not_configured' })
    expect(dependencies.createProviderManager).not.toHaveBeenCalled()
    binding.release()
  })

  it('omits continuation-only empty assistant messages and empty text parts on separate summary routes', async () => {
    const seen: HarnessModelRequest[] = []
    const baseModel: HarnessModel = {
      async *stream(summaryRequest) {
        seen.push(summaryRequest)
        yield { type: 'text_delta', delta: 'summary' }
        yield { type: 'done', finishReason: 'stop' }
      },
    }
    const wrapped = withHbsCompactionReasoning(
      baseModel,
      { enabled: true, summaryModel: { backendType: 'native_agent', apiProvider: 'anthropic', model: 'claude-haiku-4-5' } },
      { backendType: 'native_agent', apiProvider: 'anthropic', model: 'claude-sonnet-4-6', thinkingTier: 'mid' },
    )
    await drainAsyncIterable(wrapped.stream({
      ...summaryModelRequest,
      messages: [
        { role: 'user', content: [{ type: 'text', text: '' }, { type: 'text', text: 'Summarize this' }] },
        {
          role: 'assistant',
          content: [],
          providerContinuation: {
            provider: 'anthropic',
            protocol: 'anthropic-messages',
            modelId: 'claude-sonnet-4-6',
            schemaVersion: 1,
            data: { content: [{ type: 'server_tool_use', id: 'srv_1', name: 'web_search', input: {} }] },
          },
        },
        { role: 'assistant', content: [{ type: 'text', text: '   ' }] },
        { role: 'assistant', content: [{ type: 'text', text: 'Answer text' }] },
      ],
    }))
    expect(seen).toHaveLength(1)
    expect(seen[0]!.messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Summarize this' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Answer text' }] },
    ])
    expect(seen[0]!.turnStartMessageIndex).toBe(2)
  })

  it('defaults Google and Vertex summary leases (including pooled credentials) to stateless google_generate_content unless Interactions is explicit', async () => {
    const { dependencies, manager } = createSummaryModelFixture()
    const configured: ProviderConfig[] = []
    manager.configureForExecutionRoute.mockImplementation((_, input) => {
      configured.push(input.providerConfig)
    })
    const vertexSummary = { backendType: 'native_agent', apiProvider: 'google-vertex', model: 'google/gemini-helium' }
    const poolSelectionConfig = createTestProviderConfig({
      provider: 'google-vertex',
      model: 'google/gemini-helium',
      apiKey: 'vertex-key',
      maxTokens: undefined,
    })
    const binding = createHbsHarnessCoreCompactionModel({ sessionId: 'session-vertex', summaryModel: vertexSummary }, {
      ...dependencies,
      resolveApiProviderConfig: () => createTestProviderConfig({
        provider: 'google-vertex',
        model: 'google/gemini-helium',
        apiKey: 'vertex-key',
        maxTokens: undefined,
        credentialRouting: {
          select: () => ({ credentialId: 'cred-1', reason: 'round_robin', config: poolSelectionConfig }),
          selectForLegacyContinuation: () => ({ credentialId: 'cred-1', reason: 'fixed', config: poolSelectionConfig }),
        },
      }),
    })
    try {
      await drainAsyncIterable(binding.model.stream({ ...summaryModelRequest, sessionId: 'session-vertex' }))
      expect(configured[0]?.openaiProtocol).toBe('google_generate_content')
      expect(configured[0]?.credentialRouting?.select([])?.config.openaiProtocol).toBe('google_generate_content')
      expect(configured[0]?.credentialRouting?.selectForLegacyContinuation?.([])?.config.openaiProtocol).toBe('google_generate_content')
    } finally {
      binding.release()
    }

    const explicitBinding = createHbsHarnessCoreCompactionModel({ sessionId: 'session-vertex-explicit', summaryModel: vertexSummary }, {
      ...dependencies,
      resolveApiProviderConfig: () => createTestProviderConfig({
        provider: 'google-vertex',
        model: 'google/gemini-helium',
        apiKey: 'vertex-key',
        openaiProtocol: 'google_interactions',
        maxTokens: undefined,
      }),
    })
    try {
      await drainAsyncIterable(explicitBinding.model.stream({ ...summaryModelRequest, sessionId: 'session-vertex-explicit' }))
      expect(configured[1]?.openaiProtocol).toBe('google_interactions')
    } finally {
      explicitBinding.release()
    }
  })
})

function createDiagnosticRequest(): HarnessModelRequest {
  return createTestHarnessModelRequest({
    sessionId: 'summary-session',
    turnId: 'summary-turn',
    requestId: 'summary-request',
    modelId: 'summary-model',
    systemPrompt: 'Private system text',
    messages: [],
    cacheHint: { key: 'private-cache-key', stablePrefixMessageCount: 0 },
    reasoning: { enabled: true, effort: 'high' },
  })
}

describe('summary request diagnostics', () => {
  it.each(['done', 'error'] as const)('retains the exact wire fingerprints on provider %s without retaining request text', async (terminal) => {
    const observed: JsonObject[] = []
    const input = createDiagnosticRequest()
    const wireRequest = { model: 'actual-summary-model', reasoning: { effort: 'high' },
      input: [{ role: 'user', content: 'Private conversation' }], instructions: 'Private system text', tools: [], prompt_cache_key: 'private-cache-key' }
    const manifest = buildProviderRequestManifest({ protocol: 'openai-responses', operation: 'responses.create',
      messages: wireRequest.input, system: wireRequest.instructions, tools: wireRequest.tools, wireRequest })
    const raw: HarnessModel = { async *stream(received) {
      expect(received).toBe(input)
      expect(publishProviderRequestManifest(received.cacheHint, manifest)).toBe(true)
      yield { type: 'metadata', metadata: { providerUsage: { model: 'actual-summary-model' } } }
      if (terminal === 'error') yield { type: 'error', message: 'Upstream failure with private details' }
      else yield { type: 'done' }
    } }
    const model = withHbsCompactionDiagnostics(raw, { prefix: { source: 'persisted', sourceRequestId: 'original-request' },
      observe: (_, diagnostic) => observed.push(diagnostic) })
    const events = []
    for await (const event of model.stream(input)) events.push(event)
    expect(observed.at(-1)).toMatchObject({ status: terminal === 'done' ? 'provider_done' : 'provider_error',
      hostRequestId: 'summary-request', prefix: { source: 'persisted', sourceRequestId: 'original-request' },
      wire: { systemHash: manifest.systemHash, toolsHash: manifest.toolsHash, promptCacheKeyHash: manifest.promptCacheKeyHash, wireOptionsHash: manifest.wireOptionsHash } })
    const diagnosticText = JSON.stringify(observed)
    for (const secret of ['Private system text', 'Private conversation', 'private-cache-key', 'private details']) expect(diagnosticText).not.toContain(secret)
    expect(events.at(-1)?.type).toBe(terminal)
    expect(publishProviderRequestManifest(input.cacheHint, manifest)).toBe(false)
  })

  it('retains thrown/cancelled outcomes and treats observation failures as diagnostic only', async () => {
    const input = createDiagnosticRequest()
    const failure = new Error('Private transport failure')
    const observe = vi.fn()
    const model = withHbsCompactionDiagnostics({ async *stream() { throw failure } }, { observe })
    await expect(drainAsyncIterable(model.stream(input))).rejects.toBe(failure)
    expect(observe.mock.calls.at(-1)?.[1]).toMatchObject({ status: 'stream_failed' })
    expect(JSON.stringify(observe.mock.calls)).not.toContain(failure.message)
    const tolerant = withHbsCompactionDiagnostics({ async *stream() { yield { type: 'done' } } }, { observe: () => { throw failure } })
    await expect(drainAsyncIterable(tolerant.stream(input))).resolves.toBeUndefined()
  })

  it('finishes diagnostics for an empty stream including a wire observation with no yielded event', async () => {
    const input = createDiagnosticRequest()
    const observe = vi.fn()
    const manifest = buildProviderRequestManifest({ protocol: 'openai-responses', operation: 'responses.create', messages: [] })
    const model = withHbsCompactionDiagnostics({ async *stream(received) {
      publishProviderRequestManifest(received.cacheHint, manifest)
    } }, { observe })
    await drainAsyncIterable(model.stream(input))
    expect(observe.mock.calls.at(-1)?.[1]).toMatchObject({ status: 'stream_incomplete', endedAt: expect.any(Number), wire: manifest })
  })

  it('strips historical tool result images in withCompactionSource before downstream compaction while keeping user uploads', async () => {
    const receivedMessages: Array<readonly import('@hongbaoshu/harness-core').HarnessModelMessage[]> = []
    const compactor = withCompactionSource({
      async compact(request) {
        receivedMessages.push(request.messages)
        return { summary: [{ type: 'text', text: 'Compacted cleanly' }] }
      },
    })
    const userImg = base64ImagePart()
    const toolImg = base64ImagePart()
    const result = await compactor.compact({
      sessionId: 'sess-img-compact',
      turnId: 'compaction:1',
      inputCapacityTokens: 100_000,
      previousSummaryMessageCount: 0,
      sourceMessageCount: 3,
      tokenAccounting: { approximateCharactersPerToken: 4, messageOverheadTokens: 4, imageTokenEstimate: 1000 },
      inputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
      planningInputTokenEstimator: UTF8_BYTE_UPPER_BOUND_INPUT_TOKEN_ESTIMATOR,
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'Look at this' }, userImg] },
        { role: 'assistant', content: [], toolCalls: [{ id: 'tc-view', name: 'view_image', arguments: { path: 'a.png' }, argumentsJson: '{"path":"a.png"}' }] },
        { role: 'tool', toolResult: { callId: 'tc-view', toolName: 'view_image', status: 'completed', isError: false }, content: [{ type: 'text', text: 'ok' }, toolImg] },
      ],
      context: [],
      tools: [],
      targetTokens: 2000,
      signal: new AbortController().signal,
    })
    expect(result.summary[0]).toEqual({ type: 'text', text: 'Compacted cleanly' })
    expect(receivedMessages).toHaveLength(1)
    expect(receivedMessages[0]![0]!.content.some(part => part.type === 'image')).toBe(true)
    expect(receivedMessages[0]![2]!.content.some(part => part.type === 'image')).toBe(false)
    expect(receivedMessages[0]![2]!.content.some(part => part.type === 'text' && part.text.includes('Historical image withheld'))).toBe(true)
  })

  it('records body-free error codes, HTTP status, and finish outcomes while preserving hbsHarnessCoreLastFailedCompactionRequest across later successes', async () => {
    const input = createDiagnosticRequest()
    const observed: JsonObject[] = []
    const failedEvent = withProviderRequestFailure({
      type: 'error' as const,
      code: 'google_http_404',
      message: 'SECRET upstream error payload',
      retryable: false,
    }, Object.assign(new Error('SECRET upstream error payload'), { status: 404 }))
    const errorModel = withHbsCompactionDiagnostics({
      async *stream() { yield failedEvent },
    }, { observe: (_, diag) => observed.push(diag) })
    await drainAsyncIterable(errorModel.stream(input))
    expect(observed.at(-1)).toMatchObject({
      status: 'provider_error',
      errorCode: 'google_http_404',
      httpStatus: 404,
      retryable: false,
    })
    expect(JSON.stringify(observed)).not.toContain('SECRET')

    const doneObserved: JsonObject[] = []
    const incompleteDoneModel = withHbsCompactionDiagnostics({
      async *stream() {
        yield {
          type: 'done' as const,
          finishReason: 'length',
          nextAction: 'incomplete' as const,
          outcome: { status: 'incomplete' as const, reason: 'max_tokens', retryable: false, message: 'SECRET partial output note' },
        }
      },
    }, { observe: (_, diag) => doneObserved.push(diag) })
    await drainAsyncIterable(incompleteDoneModel.stream(input))
    expect(doneObserved.at(-1)).toMatchObject({
      status: 'provider_done',
      finishReason: 'length',
      outcomeStatus: 'incomplete',
      outcomeReason: 'max_tokens',
    })
    expect(JSON.stringify(doneObserved)).not.toContain('SECRET')

    const patchSpy = vi.spyOn(database, 'patchMainSessionMetadataFields').mockImplementation(() => ({
      updatedAt: Date.now(),
      metadata: null,
    }))
    try {
      await drainAsyncIterable(withHbsCompactionDiagnostics({
        async *stream() { yield failedEvent },
      }, { modelId: 'google/gemini-helium' }).stream(input))
      const failedPatch = patchSpy.mock.calls.at(-1)?.[1]?.set as Record<string, JsonObject>
      expect(failedPatch.hbsHarnessCoreCompactionRequest).toMatchObject({
        status: 'provider_error',
        requestedModelId: 'google/gemini-helium',
        errorCode: 'google_http_404',
        httpStatus: 404,
      })
      expect(failedPatch.hbsHarnessCoreLastFailedCompactionRequest).toEqual(failedPatch.hbsHarnessCoreCompactionRequest)

      await drainAsyncIterable(withHbsCompactionDiagnostics({
        async *stream() { yield { type: 'done' as const, finishReason: 'stop' } },
      }, { modelId: 'google/gemini-4-hydrogen' }).stream(input))
      const successPatch = patchSpy.mock.calls.at(-1)?.[1]?.set as Record<string, JsonObject>
      expect(successPatch.hbsHarnessCoreCompactionRequest).toMatchObject({
        status: 'provider_done',
        requestedModelId: 'google/gemini-4-hydrogen',
        finishReason: 'stop',
      })
      expect(successPatch).not.toHaveProperty('hbsHarnessCoreLastFailedCompactionRequest')
    } finally {
      patchSpy.mockRestore()
    }
  })
})
