// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createHarnessCore,
  type HarnessContextCheckpoint,
  type HarnessModel,
} from '@hongbaoshu/harness-core'

import { DEFAULT_INSTRUCTION_PREDICTION_SETTINGS } from '@shared/agents/instructionPrediction'
import { predictionSettingsForScope } from '@shared/agents/predictionPolicy'
import { parseHandoffRequest, type HandoffMode, type HandoffRequest } from '@shared/chat/sessionHandoff'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { RuntimeContextLedger } from '@shared/runtime/runtimeContextLedger'

const mcpMocks = vi.hoisted(() => ({
  resolve: vi.fn(),
  revalidate: vi.fn(() => true),
  inspectStub: vi.fn(),
  useRealInspector: false,
  fetchPort: undefined as typeof fetch | undefined,
}))

const handoffState = vi.hoisted(() => ({
  root: '',
  calls: 0,
  during: undefined as (() => void) | undefined,
  incomplete: false,
}))

vi.mock('../../harness/mcp/mcp-host-asset-registry', () => ({
  createHostMcpAssetProvenance: vi.fn(),
  resolveHostMcpServerToolBinding: mcpMocks.resolve,
  revalidateHostMcpServerToolBinding: mcpMocks.revalidate,
}))

vi.mock('../../tools/mcp/mcp-server-inspector', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../tools/mcp/mcp-server-inspector')>()
  return {
    ...actual,
    inspectMcpServer: (
      asset: Parameters<typeof actual.inspectMcpServer>[0],
      options: Parameters<typeof actual.inspectMcpServer>[1],
    ) => (mcpMocks.useRealInspector
      ? actual.inspectMcpServer(asset, { ...options, fetchPort: options?.fetchPort ?? mcpMocks.fetchPort })
      : mcpMocks.inspectStub(asset, options)),
  }
})

vi.mock('../../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => handoffState.root }))

vi.mock('../../config/config-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config/config-store')>(),
  loadConfig: () => ({ providers: { openai: { defaultModel: 'gpt-test', apiKey: 'fake' } } }),
}))

vi.mock('../../routing/api-provider-config', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../routing/api-provider-config')>(),
  resolveApiProviderConfig: () => ({ provider: 'openai', model: 'gpt-test', apiKey: 'fake' }),
}))

vi.mock('../../harness/prompts/harness-request-prefix', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../harness/prompts/harness-request-prefix')>(),
  rebuildHbsHarnessCoreRequestPrefix: async () => ({ context: [], tools: [] }),
}))

vi.mock('../../ai/provider-manager', () => ({
  ProviderManager: class {
    configureForExecutionRoute() {}
    getSessionContextHistoryOwnership() { return 'host_full' }
    getSessionProviderName() { return 'openai-compatible-openai' }
    acquireHarnessCoreSessionModelLease() {
      return {
        release() {},
        model: {
          async *stream() {
            handoffState.calls++
            handoffState.during?.()
            yield { type: 'text_delta', delta: '只整理证据，先别提交。' }
            yield { type: 'done', finishReason: handoffState.incomplete ? 'length' : 'stop', usage: { inputTokens: 1000, outputTokens: 20 } }
          },
        },
      }
    }
    destroyAll() {}
  },
}))

import { installChatGoalController, type ChatGoalControllerPorts } from '../../harness/sessions/chat-goal-controller'
import type { ContextCompactionSegment } from '../../harness/compaction/context-compaction'
import { projectManualContextCompactionFoldsOntoDbMessages } from '../../harness/compaction/context-compaction-message-projection'
import { projectDiscoveredHbsMcpCapability, snapshotHbsMcpTools } from '../../harness/tool-bindings/mcp-tools'
import {
  shouldEmitRuntimeCapabilityExecutionBridge,
  shouldPersistRuntimeCapabilityExecution,
} from '../../harness/runtime-events/runtime-capability-trace-policy'
import {
  closeDatabase,
  createSession,
  getDb,
  getMessages,
  patchMainSessionMetadataFields,
  type DbMessage,
} from '../../persistence/database/app-database'
import { ChatTurnControlStore } from '../../persistence/database/chat-turn-control-store'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { createHbsHarnessStorage } from '../../persistence/database/hbs-harness-storage'
import { HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE } from '../../persistence/database/hbs-harness-storage-schema'
import { revokeMainSessionRuntimeAuthority } from '../../persistence/session-runtime-authority-lifecycle'
import { readPredictionEvidence } from '../../prediction/prediction-evidence'
import { reviewPredictionContext } from '../../prediction/prediction-review'
import { tryAcquireMainSessionOperation } from '../../session-operations/main-session-operation-admission'
import { invalidateMcpDiscoveryInspectionCache } from '../../tools/mcp/mcp-discovery-inspection-cache'
import { callMcpTool } from '../../tools/mcp/mcp-server-inspector'
import { HumanToolApprovalHost, installHumanToolApprovalHost } from '../../tools/permissions/human-tool-approval-host'
import { pendingClarificationRequests } from '../permissions/clarification'
import { createChatContextCompactionTelemetryPublisher } from './chat-context-compaction-telemetry'
import {
  discoverChatEnvironmentMcpCapabilities,
  projectChatMcpCatalog,
  resolveDelegatedMcpToolNames,
} from './chat-environment-capability-projection'
import {
  createHarnessCoreContextCompactionObserver,
  projectHarnessCoreContextCompactionFold,
} from './chat-harness-core-compaction-observer'
import { readCurrentHandoff } from './handoff-evidence'
import { verifiedCoverage } from './handoff-journal'
import { inspectHandoff } from './handoff-plan'
import { handleHandoff } from './handoff-service'
import { resolveRuntimeCapabilityDiagnosticPersistencePlan } from './runtime-capability-diagnostic-policy'
import { readMainRuntimeContextLedger } from './runtime-context-ledger-read'

describe('chat context compaction telemetry publisher', () => {
  it('publishes one completed attempt and records the first authoritative post input', () => {
    const emit = vi.fn()
    const publisher = createChatContextCompactionTelemetryPublisher(emit)
    const attempt = publisher.start('proactive')
    attempt.captureSummaryUsage({
      inputTokens: 80,
      outputTokens: 20,
      providerRequestId: 'summary-request',
      usageEventSemantics: 'final_snapshot',
    })
    attempt.complete({
      checkpointStatus: 'persisted',
      segmentId: 'segment-1',
      tokenStats: { inputTokensBefore: 1_000, inputTokensAfter: 400 },
    })

    publisher.observeProviderMetadata({
      providerUsage: {
        source: 'test',
        scope: 'request',
        rawInputTokenSemantics: 'includes_cache_read_and_creation',
        rawOutputTokenSemantics: 'provider_defined',
        totalTokenSemantics: 'input_plus_output',
        inputTokens: 420,
        liveContextTokens: 420,
        liveContextSemantics: 'current_request_input',
      },
    })
    publisher.observeProviderMetadata({
      providerUsage: {
        source: 'test',
        scope: 'request',
        rawInputTokenSemantics: 'includes_cache_read_and_creation',
        rawOutputTokenSemantics: 'provider_defined',
        totalTokenSemantics: 'input_plus_output',
        inputTokens: 430,
        liveContextTokens: 430,
        liveContextSemantics: 'current_request_input',
      },
    })

    expect(emit).toHaveBeenCalledTimes(2)
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      outcome: 'succeeded',
      summaryUsage: { inputTokens: 80, outputTokens: 20 },
    })
    expect(emit.mock.calls[1]?.[0]).toMatchObject({ firstPostInputTokens: 420 })
  })

  it('finalizes an attempt once and never attaches provider usage to a failure', () => {
    const emit = vi.fn()
    const publisher = createChatContextCompactionTelemetryPublisher(emit)
    const attempt = publisher.start('proactive')
    attempt.fail({
      failureReason: 'model_summary_failed',
      checkpointStatus: 'not_attempted',
    })
    attempt.complete({ checkpointStatus: 'persisted', segmentId: 'late-segment' })
    publisher.observeProviderMetadata({ providerUsage: { liveContextTokens: 100 } })

    expect(emit).toHaveBeenCalledOnce()
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      outcome: 'failed',
      failureReason: 'model_summary_failed',
    })
  })

  it('keeps transient Core summary accounting separate from the answer usage anchor', () => {
    const emit = vi.fn()
    const publisher = createChatContextCompactionTelemetryPublisher(emit)
    const attempt = publisher.start('auto_budget')
    attempt.captureSummaryUsage({
      inputTokens: 90,
      outputTokens: 10,
      requestSequence: 1,
      usageEventSemantics: 'final_snapshot',
    })
    attempt.complete({
      checkpointStatus: 'not_attempted',
      tokenStats: { inputTokensBefore: 1_000, inputTokensAfter: 300 },
    })

    publisher.observeProviderMetadata({
      providerUsage: {
        source: 'answer-test',
        scope: 'request',
        rawInputTokenSemantics: 'includes_cache_read_and_creation',
        rawOutputTokenSemantics: 'includes_reasoning',
        totalTokenSemantics: 'input_plus_output',
        inputTokens: 300,
        outputTokens: 20,
        liveContextTokens: 300,
        liveContextSemantics: 'current_request_input',
      },
    })

    expect(emit).toHaveBeenCalledOnce()
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      trigger: 'auto_budget',
      outcome: 'succeeded',
      checkpointStatus: 'not_attempted',
      summaryUsage: { inputTokens: 90, outputTokens: 10 },
    })
    expect(emit.mock.calls[0]?.[0]).not.toHaveProperty('firstPostInputTokens')
  })
})

describe('Harness Core compaction observation', () => {
  const checkpoint: HarnessContextCheckpoint = {
    id: 'checkpoint-1',
    createdAt: Date.UTC(2026, 7, 27, 12, 0, 0),
    sourceMessageCount: 5,
    sourceMessageIds: ['seed-1', 'seed-2', 'seed-3', 'seed-4', 'seed-5'],
    summary: [{ type: 'text', text: 'Earlier context summary.' }],
    estimatedTokensBefore: 4_200,
    estimatedTokensAfter: 1_300,
    metadata: { outputTokens: 240 },
  }

  it('projects existing HBS fold metadata without claiming a durable segment', () => {
    const fold = projectHarnessCoreContextCompactionFold(checkpoint)

    expect(fold).toMatchObject({
      id: 'harness-core-context-compaction:checkpoint-1',
      summary: 'Earlier context summary.',
      channel: 'active_compaction',
      trigger: 'auto_budget',
      sourceMessageCount: 5,
      sourceTokens: 4_200,
      summaryTokens: 240,
      replacementTokens: 1_300,
      savedTokens: 2_900,
      refs: ['harness-core:checkpoint-1'],
    })
    expect('segmentId' in fold).toBe(false)
  })

  it('preserves a durable manual trigger for reload parity', () => {
    const fold = projectHarnessCoreContextCompactionFold({
      ...checkpoint,
      metadata: { ...checkpoint.metadata, contextCompactionMode: 'manual' },
    })
    expect(fold.trigger).toBe('manual')
    expect(fold.summary).toBe('Earlier context summary.')
  })

  it('attributes a Provider context-overflow recovery checkpoint to the overflow retry', () => {
    const fold = projectHarnessCoreContextCompactionFold({
      ...checkpoint,
      metadata: {
        ...checkpoint.metadata,
        contextRecovery: { schemaVersion: 1, kind: 'model_context_overflow' },
      },
    })
    expect(fold.trigger).toBe('overflow_retry')
  })

  it('emits the fold as a Backend observation only', () => {
    const send = vi.fn()
    const observe = createHarnessCoreContextCompactionObserver({
      win: { webContents: { send } } as never,
      sessionId: 'session-1',
      responseRoutingMeta: { requestId: 'request-1' },
      emitResponses: true,
      resolveAnchorMessageId: () => 'seed-assistant-anchor',
    })

    observe(checkpoint)

    expect(send).toHaveBeenCalledWith('bridge:message', expect.objectContaining({
      type: 'message_metadata',
      sessionId: 'session-1',
      requestId: 'request-1',
      messageId: 'seed-assistant-anchor',
      projectionOnly: true,
      meta: {
        contextCompactionFold: expect.objectContaining({
          id: 'harness-core-context-compaction:checkpoint-1',
        }),
      },
    }))
  })
})

describe('manual context compaction message projection', () => {
  const message = (id: string, role: 'user' | 'assistant', historySequence: number): DbMessage => ({
    id,
    sessionId: 'session-1',
    role,
    content: id,
    timestamp: historySequence,
    historySequence,
    isComplete: true,
  })

  const segment = (trigger: ContextCompactionSegment['trigger']): ContextCompactionSegment => ({
    version: 1,
    id: `segment-${trigger}`,
    sessionId: 'session-1',
    channel: 'active_compaction',
    trigger,
    scope: 'message_range',
    createdAt: '2026-08-26T00:00:00.000Z',
    createdBy: 'user',
    sourceRefs: [{ kind: 'session', id: 'session-1' }],
    summary: 'summary',
    tokenStats: { sourceTokens: 6_000, summaryTokens: 800, inputTokensBefore: 8_000, inputTokensAfter: 2_000 },
    replacementCheckpoint: {
      kind: 'history-replacement',
      sourceHistoryRevision: 4,
      prefixEndSequence: 2,
      prefixEndMessageId: 'assistant-2',
      projectionKey: 'main-provider-history-v1',
      rawHistoryPrefixMessageCount: 2,
      retainedTailMessageCount: 2,
      retainedMessageRefs: [
        { messageId: 'user-1', historySequence: 1 },
        { messageId: 'assistant-2', historySequence: 2 },
      ],
    },
  })

  it('projects a durable manual checkpoint without mutating the source rows', () => {
    const rows = [
      message('user-1', 'user', 1),
      { ...message('assistant-2', 'assistant', 2), metadata: JSON.stringify({ existing: true }) },
    ]

    const projected = projectManualContextCompactionFoldsOntoDbMessages(rows, [segment('manual_user')])

    expect(rows[1]?.metadata).toBe(JSON.stringify({ existing: true }))
    expect(JSON.parse(projected[1]!.metadata!)).toMatchObject({
      existing: true,
      contextCompactionFolds: [{
        segmentId: 'segment-manual_user',
        sourceTokens: 8_000,
        replacementTokens: 2_000,
        savedTokens: 6_000,
      }],
    })
  })

  it('does not invent a manual lifecycle record for automatic compaction', () => {
    const rows = [message('assistant-2', 'assistant', 2)]
    expect(projectManualContextCompactionFoldsOntoDbMessages(rows, [segment('auto_budget')])).toEqual(rows)
  })
})

describe('runtime capability diagnostic persistence policy', () => {
  it('persists a carrier when policy requires history but live trace emission is disabled', () => {
    const capability = {
      id: 'builtin:run_command',
      kind: 'builtin.tool',
      name: 'run_command',
      actionKind: 'command',
      sourceRef: { kind: 'builtin', id: 'run_command', name: 'run_command' },
      enabled: true,
      mounted: true,
      risk: 'high',
      trust: 'builtin',
      workspaceScoped: true,
      labels: [],
      audit: { inspectable: true, executable: true, state: 'ready', reason: 'ready', warnings: [] },
    } satisfies RuntimeCapabilityEntry
    const request = { capability, sessionId: 'session-1', emitTrace: false }

    expect(resolveRuntimeCapabilityDiagnosticPersistencePlan({
      shouldPersist: shouldPersistRuntimeCapabilityExecution(request),
      shouldEmitBridge: shouldEmitRuntimeCapabilityExecutionBridge(request),
      sessionId: 'session-1',
    })).toEqual({ status: 'record', emitBridge: false, persistCarrier: true })
  })

  it('persists a standalone carrier without an assistant target and emits live bridge when one exists', () => {
    expect(resolveRuntimeCapabilityDiagnosticPersistencePlan({
      shouldPersist: true,
      shouldEmitBridge: true,
      sessionId: 'session-1',
    })).toEqual({ status: 'record', emitBridge: false, persistCarrier: true })

    expect(resolveRuntimeCapabilityDiagnosticPersistencePlan({
      shouldPersist: true,
      shouldEmitBridge: true,
      sessionId: 'session-1',
      attachmentTarget: 'assistant-1',
    })).toEqual({ status: 'record', emitBridge: true, persistCarrier: true })
  })
})

describe('Main runtime context ledger read authority', () => {
  function createLedger(sessionId: string, workspacePath: string | null): RuntimeContextLedger {
    return {
      version: 1,
      detailLevel: 'summary',
      generatedAt: '2026-08-30T00:00:00.000Z',
      session: { id: sessionId, title: 'Session', messageCount: 0 },
      workspace: { path: workspacePath },
      route: { backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-5' },
      contextPolicy: { profileId: null, profileName: null, scope: 'profile', globalTokenBudget: 8_000, activeSources: [], sources: [], updatedAt: null },
      stats: { estimatedTotalTokens: 0, contextScopeTokens: 0, promptAppendTokens: 0, promptBlockTokens: 0, documentTokens: 0, historyTokens: 0, historyMessages: 0 },
      prompt: {
        profileId: null,
        profileName: null,
        libraryAccessEnabled: true,
        resolvedPromptModuleIds: [],
        unresolvedPromptModuleIds: [],
        disabledPromptModuleIds: [],
        hashes: null,
        blocks: [],
        chatDispatchSystemPromptMirror: null,
        providerTurnSettlementProjection: null,
      },
      documents: { manifestPath: null, pinned: [], excluded: [] },
      plan: { includedInContextScope: false, assignedPlanId: null, assignedStepId: null, sessionPlan: null, globalPlan: null, scope: null },
      tools: {
        allowedTools: [],
        compiledSurface: {
          schemaVersion: 'runtime-tools.v1',
          source: 'runtime-context-ledger',
          toolsSourceEnabled: false,
          visible: 0,
          executable: 0,
          visibleToolNames: [],
          executableToolNames: [],
        },
        commandSurface: null,
        toolScopes: [],
        mcpServers: [],
        capabilitySummary: { total: 0, availability: { ready: 0, unavailable: 0 }, risk: {} },
        capabilities: [],
        channels: [],
      },
    }
  }

  it('derives workspace from the host binding and never supplies Renderer route selectors', () => {
    const metadata = {
      preferredWorkspacePath: 'D:\\metadata-workspace',
      preferredBackendType: 'native_agent',
      preferredApiProvider: 'openai-codex',
      preferredModelId: 'gpt-5',
    }
    const resolveHostBoundWorkspaceBinding = vi.fn(() => ({ canonicalPath: 'D:\\canonical-workspace' }))
    const resolveRuntimeContextLedger = vi.fn((_input: unknown) => createLedger('session-1', 'D:\\canonical-workspace'))

    const response = readMainRuntimeContextLedger({ sessionId: 'session-1', detailLevel: 'summary' }, {
      getSessionMetadata: vi.fn(() => metadata),
      resolveHostBoundWorkspaceBinding,
      resolveRuntimeContextLedger,
      resolveRuntimeCheckpointLedger: vi.fn(),
    })

    expect(resolveHostBoundWorkspaceBinding).toHaveBeenCalledWith('session-1', undefined, metadata)
    expect(resolveRuntimeContextLedger).toHaveBeenCalledWith({
      sessionId: 'session-1',
      detailLevel: 'summary',
      workspacePath: 'D:\\canonical-workspace',
    })
    expect(resolveRuntimeContextLedger.mock.calls[0]?.[0]).not.toHaveProperty('backendType')
    expect(resolveRuntimeContextLedger.mock.calls[0]?.[0]).not.toHaveProperty('apiProvider')
    expect(resolveRuntimeContextLedger.mock.calls[0]?.[0]).not.toHaveProperty('model')
    expect(response).toMatchObject({ workspace: { path: 'D:\\canonical-workspace' } })
  })

  it('omits workspacePath when Main cannot issue a host binding', () => {
    const resolveRuntimeContextLedger = vi.fn((_input: unknown) => createLedger('session-1', null))
    readMainRuntimeContextLedger({ sessionId: 'session-1', detailLevel: 'summary' }, {
      getSessionMetadata: vi.fn(() => ({})),
      resolveHostBoundWorkspaceBinding: vi.fn(() => undefined),
      resolveRuntimeContextLedger,
      resolveRuntimeCheckpointLedger: vi.fn(),
    })

    expect(resolveRuntimeContextLedger).toHaveBeenCalledWith({
      sessionId: 'session-1',
      detailLevel: 'summary',
    })
  })

  it('keeps checkpoint reads to the minimal session identity', () => {
    const getSessionMetadata = vi.fn()
    const resolveHostBoundWorkspaceBinding = vi.fn()
    const resolveRuntimeCheckpointLedger = vi.fn(() => ({
      version: 1,
      generatedAt: '2026-08-30T00:00:00.000Z',
      runtimeCheckpoint: null,
    }))

    expect(readMainRuntimeContextLedger({ sessionId: 'session-1', checkpointOnly: true }, {
      getSessionMetadata,
      resolveHostBoundWorkspaceBinding,
      resolveRuntimeContextLedger: vi.fn(),
      resolveRuntimeCheckpointLedger,
    })).toEqual({
      version: 1,
      generatedAt: '2026-08-30T00:00:00.000Z',
      runtimeCheckpoint: null,
    })
    expect(resolveRuntimeCheckpointLedger).toHaveBeenCalledWith({ sessionId: 'session-1' })
    expect(getSessionMetadata).not.toHaveBeenCalled()
    expect(resolveHostBoundWorkspaceBinding).not.toHaveBeenCalled()
  })
})

describe('chat Environment capability projection', () => {
  const environment = Object.freeze({
    environmentId: 'local',
    environmentDigest: `sha256:${'a'.repeat(64)}`,
  }) as never
  const asset = Object.freeze({
    id: 'docs',
    kind: 'mcp-server' as const,
    schemaVersion: 1,
    version: '1',
    name: 'Docs',
    source: 'local' as const,
    scope: 'workspace' as const,
    enabled: true,
    transport: 'http' as const,
    url: 'https://docs.example/mcp',
  })
  const server = Object.freeze({
    environmentId: 'local',
    environmentDigest: `sha256:${'a'.repeat(64)}` as const,
    rootId: 'root-1',
    pluginId: 'root-1:docs-plugin',
    manifestPath: 'D:\\plugins\\.mcp.json',
    contentHash: `sha256:${'b'.repeat(64)}` as const,
    asset,
  })

  beforeEach(() => {
    vi.clearAllMocks()
    invalidateMcpDiscoveryInspectionCache()
    mcpMocks.useRealInspector = false
    mcpMocks.fetchPort = undefined
    mcpMocks.resolve.mockReturnValue({
      asset,
      scope: 'workspace',
      manifestPath: server.manifestPath,
      contentHash: server.contentHash,
      workspacePath: 'D:\\workspace',
      processDefinitionDigest: `sha256:${'d'.repeat(64)}`,
      environment,
    })
    mcpMocks.revalidate.mockReturnValue(true)
    mcpMocks.inspectStub.mockResolvedValue({
      ok: true,
      status: 'ok',
      startedAt: '2026-08-20T00:00:00.000Z',
      catalogExpiresAt: Date.now() + 60_000,
      durationMs: 1,
      tools: [{
        name: 'search_docs',
        description: 'Search docs',
        inputSchema: { type: 'object' },
        annotations: { readOnlyHint: true },
      }],
      resources: [],
      prompts: [],
      errors: [],
    })
  })

  afterEach(() => {
    invalidateMcpDiscoveryInspectionCache()
    mcpMocks.useRealInspector = false
    mcpMocks.fetchPort = undefined
  })

  it('exposes explicitly mounted and revalidated MCP tools', async () => {
    await expect(discoverChatEnvironmentMcpCapabilities({
      mountedAssets: [asset],
      environment,
      workspacePath: 'D:\\workspace',
    })).resolves.toMatchObject([{
      id: 'mcp:workspace:docs:search_docs',
      name: 'search_docs',
      sourceRef: { id: 'docs', manifestPath: server.manifestPath },
      audit: { executable: true },
    }])
    expect(mcpMocks.resolve).toHaveBeenCalledWith(expect.objectContaining({ environment }))
    expect(mcpMocks.inspectStub).toHaveBeenCalledWith(asset, expect.objectContaining({
      discoverTools: true,
      discoverResources: false,
      discoverPrompts: false,
    }))
    await expect(discoverChatEnvironmentMcpCapabilities({ environment })).resolves.toEqual([])
  })

  it('admits exact tools from the selected catalog without awaiting an unrelated discovery', async () => {
    const entries = await discoverChatEnvironmentMcpCapabilities({ mountedAssets: [asset], environment })
    const unrelated = { id: 'unrelated', name: 'Unrelated', discovery: new Promise<typeof entries>(() => {}) }
    const selected = { id: asset.id, name: asset.name, discovery: Promise.resolve(entries) }
    const project = (catalog: typeof entries) => catalog.map(projectDiscoveredHbsMcpCapability)
    const id = entries[0]!.id
    const pending = projectChatMcpCatalog([unrelated, selected], project, [id])
    expect(pending.ready).toEqual([])
    await expect(pending.pending?.resolve(asset.id)).resolves.toMatchObject([{ id }])

    const ready = projectChatMcpCatalog([unrelated, { ...selected, ready: entries }], project, [id])
    expect(ready.ready).toMatchObject([{ id }])
    expect(ready.pending).toBeUndefined()
    const unselected = projectChatMcpCatalog([unrelated, selected], project, ['mcp:workspace:docs:other'])
    await expect(unselected.pending?.resolve(asset.id)).resolves.toEqual([])
  })

  it('delegates selected leaves from cold non-browser mounts without inheriting unbound or excluded tools', async () => {
    const [raw] = await discoverChatEnvironmentMcpCapabilities({ mountedAssets: [asset], environment })
    const admitted = projectDiscoveredHbsMcpCapability(raw!)
    const resolve = vi.fn(async (id: string) => {
      if (id === 'failed') throw new Error('unavailable')
      return [admitted, { ...admitted, name: 'unbound' }]
    })
    const catalog = { servers: [{ id: 'failed' }, { id: asset.id }, { id: 'excluded' }], resolve }
    expect(await resolveDelegatedMcpToolNames(['read'], ['failed', asset.id], catalog)).toEqual(['read', admitted.name])
    expect(resolve).not.toHaveBeenCalledWith('excluded')
  })

  it('keeps mounted service declarations stable while resolving current choices and failures on demand', async () => {
    const entries = await discoverChatEnvironmentMcpCapabilities({ mountedAssets: [asset], environment })
    const failed = {
      id: 'private',
      name: 'Private',
      ready: [],
      discovery: Promise.resolve([]),
      failure: { status: 'needs-auth' as const, summary: 'Sign in to Private.' },
    }
    const docs = { id: asset.id, name: asset.name, discovery: Promise.resolve(entries) }
    const select = (raw: typeof entries) => raw.map(projectDiscoveredHbsMcpCapability)
    const cold = projectChatMcpCatalog([docs, failed], select, undefined, true)
    const warm = projectChatMcpCatalog([{ ...docs, ready: entries }, failed], select, undefined, true)
    expect(warm.pending?.servers).toEqual([{ id: docs.id, name: docs.name }, { id: failed.id, name: failed.name }])
    expect(cold.pending?.servers).toEqual(warm.pending?.servers)
    expect(warm.ready).toHaveLength(1)
    await expect(warm.pending?.resolve(docs.id)).resolves.toEqual(warm.ready)
    await expect(warm.pending?.diagnose(failed.id)).resolves.toEqual(failed.failure)
    const disabled = projectChatMcpCatalog([{ ...docs, ready: entries }], () => [], undefined, true)
    await expect(disabled.pending?.resolve(docs.id)).resolves.toEqual([])
    expect(projectChatMcpCatalog([docs, failed], select, [], true)).toEqual({ ready: [] })
    const delegated = projectChatMcpCatalog([{ ...docs, ready: entries }, failed], select, [], true, [docs.id])
    expect(delegated.pending?.servers).toEqual([{ id: docs.id, name: docs.name }])
    await expect(delegated.pending?.resolve(docs.id)).resolves.toEqual([])
    await expect(delegated.pending?.resolve(failed.id)).resolves.toEqual([])
    await expect(delegated.pending?.diagnose(failed.id)).resolves.toBeUndefined()
    expect(projectChatMcpCatalog([docs], select, [entries[0]!.id], true, []).pending).toBeUndefined()
    expect(projectChatMcpCatalog([{ ...docs, ready: entries }], select, [entries[0]!.id], true, []).ready).toHaveLength(1)
  })

  it('binds resource-only servers to three distinct protocol operations without pretending they are remote tools', async () => {
    mcpMocks.inspectStub.mockResolvedValueOnce({
      ok: true,
      status: 'ok',
      startedAt: '2026-11-06T00:00:00.000Z',
      durationMs: 1,
      advertisedCapabilities: { resources: true },
      tools: [],
      resources: [],
      prompts: [],
      errors: [],
    })
    const capabilities = await discoverChatEnvironmentMcpCapabilities({ mountedAssets: [asset], environment })
    expect(capabilities.map((entry) => entry.name)).toEqual(['resources/list', 'resources/templates/list', 'resources/read'])
    const snapshots = snapshotHbsMcpTools(capabilities.map(projectDiscoveredHbsMcpCapability))
    expect(snapshots.map((entry) => entry.binding.resourceMethod)).toEqual(capabilities.map((entry) => entry.name))
    expect(snapshots[2]!.registration.validate!({ uri: 'docs://private' })).toMatchObject({ valid: true })
    expect(snapshots[2]!.registration.validate!({ uri: 'docs://private', method: 'tools/call' })).toMatchObject({ valid: false })
    mcpMocks.revalidate.mockReturnValue(false)
    expect(() => snapshotHbsMcpTools(capabilities.map(projectDiscoveredHbsMcpCapability))).toThrow()
  })

  it('coalesces concurrent discovery and invalidates when the server identity changes', async () => {
    let resolveInspection: ((value: unknown) => void) | undefined
    mcpMocks.inspectStub.mockImplementationOnce(async () => await new Promise((resolve) => {
      resolveInspection = resolve
    }))

    const first = discoverChatEnvironmentMcpCapabilities({ mountedAssets: [asset], environment })
    const second = discoverChatEnvironmentMcpCapabilities({ mountedAssets: [asset], environment })
    await vi.waitFor(() => expect(mcpMocks.inspectStub).toHaveBeenCalledOnce())
    resolveInspection?.({
      ok: true,
      status: 'ok',
      startedAt: '2026-08-20T00:00:00.000Z',
      durationMs: 1,
      instructions: '{"use":"docs://guide"}',
      tools: [{ name: 'search_docs', inputSchema: { type: 'object' } }],
      resources: [],
      prompts: [],
      errors: [],
    })
    await expect(Promise.all([first, second])).resolves.toHaveLength(2)
    expect(mcpMocks.inspectStub).toHaveBeenCalledOnce()

    mcpMocks.resolve.mockReturnValue({
      asset,
      scope: 'workspace',
      manifestPath: server.manifestPath,
      contentHash: `sha256:${'e'.repeat(64)}` as const,
      workspacePath: 'D:\\workspace',
      processDefinitionDigest: `sha256:${'f'.repeat(64)}`,
      environment,
    })

    await discoverChatEnvironmentMcpCapabilities({ mountedAssets: [asset], environment })
    expect(mcpMocks.inspectStub).toHaveBeenCalledTimes(2)
  })

  it('does not share a private MCP catalog across different sessions', async () => {
    await discoverChatEnvironmentMcpCapabilities({ mountedAssets: [asset], environment, sessionId: 'one' })
    await discoverChatEnvironmentMcpCapabilities({ mountedAssets: [asset], environment, sessionId: 'two' })
    await discoverChatEnvironmentMcpCapabilities({ mountedAssets: [asset], environment, sessionId: 'one' })
    expect(mcpMocks.inspectStub).toHaveBeenCalledTimes(2)
  })

  it('looks up a cached inspection using the freshly resolved manifest identity', async () => {
    const discover = () => discoverChatEnvironmentMcpCapabilities({ mountedAssets: [asset], environment })
    const first = await discover()
    expect(first).toHaveLength(1)
    await expect(discover()).resolves.toMatchObject([{ name: first[0]!.name }])
    expect(mcpMocks.resolve).toHaveBeenCalledTimes(2)
    expect(mcpMocks.inspectStub).toHaveBeenCalledOnce()
    expect(mcpMocks.revalidate).toHaveBeenCalledOnce()

    const original = mcpMocks.resolve.mock.results[0]!.value
    mcpMocks.resolve.mockReturnValue({ ...original, manifestPath: original.manifestPath + '.moved' })
    mcpMocks.revalidate.mockReturnValue(false)
    await expect(discover()).resolves.toEqual([])
    expect(mcpMocks.inspectStub).toHaveBeenCalledTimes(2)
  })

  it.each([{ serverCount: 127, sessions: 1 }, { serverCount: 128, sessions: 1 }, { serverCount: 32, sessions: 4 }])(
    'preserves active discovery while $sessions chats finish $serverCount catalogs each',
    async ({ serverCount, sessions }) => {
      mcpMocks.useRealInspector = true
      invalidateMcpDiscoveryInspectionCache()
      const makeAsset = (id: string) => ({
        id,
        kind: 'mcp-server',
        schemaVersion: 1,
        version: '1',
        name: `Synthetic ${id}`,
        source: 'local',
        scope: 'workspace',
        enabled: true,
        transport: 'http',
        url: `https://catalog.example.test/${id}`,
      } as const)
      const slow = makeAsset('slow')
      const fast = Array.from({ length: serverCount }, (_, index) => makeAsset(`fast-${index}`))
      const assets = new Map([slow, ...fast].map((item) => [item.id, item]))
      mcpMocks.resolve.mockImplementation((input: { serverId: string }) => ({
        asset: assets.get(input.serverId),
        scope: 'workspace',
        manifestPath: path.resolve('.tmp/test-artifacts/mcp-cache-consumer', `${input.serverId}.json`),
        contentHash: 'fixture-content',
        processDefinitionDigest: 'fixture-process',
      }))
      let release!: () => void
      let started!: () => void
      const ready = new Promise<void>((resolve) => { started = resolve })
      const held = new Promise<void>((resolve) => { release = resolve })
      let active = 0
      let peak = 0
      let aborted = 0
      let calls = 0
      mcpMocks.fetchPort = async (url, init) => {
        active++
        peak = Math.max(peak, active)
        try {
          const id = new URL(String(url)).pathname.slice(1)
          const request = JSON.parse(String(init?.body)) as { id: unknown; method: string }
          let result: object
          if (request.method === 'server/discover') {
            result = { supportedVersions: ['2026-07-28'], capabilities: { tools: {} }, serverInfo: { name: 'Synthetic', version: '1' } }
          } else if (request.method === 'tools/list') {
            if (id === 'slow') {
              started()
              await new Promise<void>((resolve, reject) => {
                const abort = () => { aborted++; reject(new DOMException('Request aborted', 'AbortError')) }
                if (init?.signal?.aborted) { abort(); return }
                init?.signal?.addEventListener('abort', abort, { once: true })
                void held.then(() => { init?.signal?.removeEventListener('abort', abort); resolve() })
              })
            }
            result = { tools: [{ name: 'observe', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }], ttlMs: 300000, cacheScope: 'private' }
          } else if (request.method === 'tools/call') {
            calls++
            result = { content: [{ type: 'text', text: 'observed' }] }
          } else {
            result = {}
          }
          return Response.json({ jsonrpc: '2.0', id: request.id, result: { ...result, resultType: 'complete' } })
        } finally {
          active--
        }
      }
      const waiting = discoverChatEnvironmentMcpCapabilities({ sessionId: 'slow-chat', mountedAssets: [slow] })
      try {
        await ready
        for (let session = 0; session < sessions; session++) {
          const capabilities = await discoverChatEnvironmentMcpCapabilities({ sessionId: `fast-chat-${session}`, mountedAssets: fast })
          expect(snapshotHbsMcpTools(capabilities.map(projectDiscoveredHbsMcpCapability))).toHaveLength(serverCount)
        }
        expect(aborted).toBe(0)
        release()
        expect(snapshotHbsMcpTools((await waiting).map(projectDiscoveredHbsMcpCapability))).toHaveLength(1)
        expect(peak).toBeLessThanOrEqual(2)
        expect((await callMcpTool(slow, 'observe', {}, { fetchPort: mcpMocks.fetchPort })).ok).toBe(true)
        expect(calls).toBe(1)
      } finally {
        release()
        await waiting
      }
    },
  )

  it('blocks workspace-scoped stdio MCP inspection during chat discovery unless full-access local stdio is explicitly allowed', async () => {
    const stdioAsset = Object.freeze({
      ...asset,
      id: 'ws-stdio',
      transport: 'stdio' as const,
      command: 'node',
      args: ['./server.js'],
      url: undefined,
    })
    mcpMocks.resolve.mockReturnValue({
      asset: stdioAsset,
      scope: 'workspace',
      manifestPath: 'D:\\workspace\\.hongbaoshu\\mcp\\ws-stdio\\server.json',
      contentHash: server.contentHash,
      workspacePath: 'D:\\workspace',
      processDefinitionDigest: `sha256:${'e'.repeat(64)}`,
      environment,
    })
    await expect(discoverChatEnvironmentMcpCapabilities({
      mountedAssets: [stdioAsset],
      environment,
      workspacePath: 'D:\\workspace',
    })).resolves.toEqual([])
    expect(mcpMocks.inspectStub).not.toHaveBeenCalled()

    await expect(discoverChatEnvironmentMcpCapabilities({
      mountedAssets: [stdioAsset],
      environment,
      workspacePath: 'D:\\workspace',
      allowWorkspaceStdio: true,
    })).resolves.toHaveLength(1)
    expect(mcpMocks.inspectStub).toHaveBeenCalledTimes(1)
  })
})


describe('chat handoff service', () => {
  const sessionId = 'c3'
  const call = (request: HandoffRequest) => handleHandoff(request, () => null, () => true)
  const inspect = () => call({ type: 'inspect', sessionId })
  function request(mode: HandoffMode, focus?: string) {
    const plan = inspectHandoff(sessionId, focus)
    if (!plan.plan) throw new Error(plan.error)
    return { type: 'execute', sessionId, operationId: crypto.randomUUID(), planId: plan.plan.id, mode, focus } as const
  }
  const metadata = { sessionExecutionRouteV1: { version: 1, backendType: 'native_agent', apiProvider: 'openai',
    model: 'gpt-test', selectionId: 'api_openai::gpt-test' } }

  async function seed(interrupted = false) {
    createSession({ id: sessionId, title: '验收', createdAt: 1, updatedAt: 1,
      hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE, harnessSessionTranscriptOwnerSeed: 'core_v1' })
    patchMainSessionMetadataFields(sessionId, { set: metadata })
    const model: HarnessModel = { async *stream() {
      yield { type: 'text_delta', delta: '已检查本地文件，尚未提交。' }
      if (interrupted) yield { type: 'done', finishReason: 'length', nextAction: 'incomplete',
        outcome: { status: 'incomplete', reason: 'model_context_window_exceeded', retryable: false } }
      else yield { type: 'done', finishReason: 'stop' }
    } }
    const core = createHarnessCore({ storage: createHbsHarnessStorage({ resolveDatabase: getDb }), model })
    for (const message of ['整理进度，先别提交。', '检查文件。']) {
      for await (const event of core.runTurn({ sessionId, modelId: 'gpt-test', message: [{ type: 'text', text: message.repeat(80) }] })) {
        if (event.type === 'turn_failed') throw new Error('fixture failed')
      }
    }
    return core
  }

  beforeEach(() => {
    handoffState.root = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-handoff-'))
    handoffState.calls = 0
    handoffState.during = undefined
    handoffState.incomplete = false
  })
  afterEach(async () => {
    pendingClarificationRequests.clear()
    await closeDatabase()
    fs.rmSync(handoffState.root, { force: true, recursive: true })
  })

  it('admits an interrupted continuation once, on the original assistant result and only after confirmed CAS', async () => {
    const core = await seed(true)
    const snapshot = await core.getSession(sessionId)
    const assistant = snapshot!.messages.at(-1)!
    expect(inspectHandoff(sessionId).plan?.interrupted).toBe(true)
    const continued = vi.fn(async () => {
      expect((await core.getSession(sessionId))?.contextCheckpoints).toHaveLength(1)
      return { ok: true }
    })
    const command = request('continue')
    const run = () => handleHandoff(command, () => null, () => true, continued)
    expect((await run()).entries[0].state).toBe('resumed')
    expect((await run()).entries[0].state).toBe('resumed')
    expect(continued).toHaveBeenCalledExactlyOnceWith({ sessionId, continuationMessageId: assistant.id,
      continuationReason: 'manual', waitFor: 'admission' })
    expect(handoffState.calls).toBe(1)
  })

  it.each(['stale_turn', 'approval', 'question', 'revocation', 'failed_cas', 'unknown_resume'] as const)(
    'does not advance interrupted work when %s or repeat the original intent',
    async fault => {
      const core = await seed(true)
      const command = request('continue')
      const continued = vi.fn(async () => { throw new Error('lost reply') })
      const approval = new HumanToolApprovalHost({ getMainWindow: () => null, isWindowTrusted: () => true })
      const release = installHumanToolApprovalHost(approval)
      try {
        if (fault === 'stale_turn') {
          for await (const _event of core.runTurn({ sessionId, message: [{ type: 'text', text: '停止之前的任务' }] })) { /* drain */ }
        }
        if (fault === 'approval') handoffState.during = () => { vi.spyOn(approval, 'hasPendingUserApproval').mockReturnValue(true) }
        if (fault === 'question') pendingClarificationRequests.set('clarify', { sessionId } as never)
        if (fault === 'revocation') handoffState.during = () => { revokeMainSessionRuntimeAuthority(sessionId, 'worktree_removed') }
        if (fault === 'failed_cas') getDb().exec(`CREATE TEMP TRIGGER conflict BEFORE INSERT ON ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE} BEGIN SELECT RAISE(ABORT, 'cas'); END`)
        const run = () => handleHandoff(command, () => null, () => true, continued)
        const result = await run()
        await run()
        if (fault === 'unknown_resume') {
          expect(result.entries[0].state).toBe('unknown')
          expect(continued).toHaveBeenCalledOnce()
        } else {
          expect(continued).not.toHaveBeenCalled()
          expect(result.entries[0]?.state).not.toBe('resumed')
        }
        if (fault === 'question' || fault === 'stale_turn') expect(handoffState.calls).toBe(0)
        else expect(handoffState.calls).toBe(1)
      } finally { release() }
    },
  )

  it('resumes only the same paused Goal through its controller, once and without a forged user turn', async () => {
    await seed()
    const store = new ChatTurnControlStore(getDb)
    const users = getMessages(sessionId).filter(item => item.role === 'user')
    let busy = false
    const dispatch = vi.fn<ChatGoalControllerPorts['dispatch']>(() => {
      busy = true
      return { admission: Promise.resolve({ ok: true }), completion: new Promise(() => {}) }
    })
    const controller = installChatGoalController({
      store, assertSession: () => {}, normalizeSend: () => { throw new Error('no new input') },
      readUser: (_id, id) => users.find(row => row.id === id) ?? null, isBusy: () => busy,
      userMessagesPending: () => false, changed: () => {}, onError: () => {}, dispatch,
    })
    try {
      controller.create({ type: 'goal_create', sessionId, goalId: 'original', sourceMessageId: users.at(-1)!.id })
      controller.act({ type: 'goal_action', sessionId, goalId: 'original', action: 'pause' })
      expect(controller.continues(sessionId)).toBe(false)
      expect(inspectHandoff(sessionId).plan?.goalId).toBe('original')
      const command = request('continue')
      expect((await call(command)).entries[0].state).toBe('resumed')
      await call(command)
      expect(dispatch).toHaveBeenCalledOnce()
      expect(dispatch.mock.calls[0][0]).toMatchObject({ id: 'original', intentRevision: 2 })
      const work = dispatch.mock.calls[0][1]
      controller.started(work, 'current')
      controller.finish(work, { succeeded: true })
      expect(controller.continues(sessionId)).toBe(true)
      expect(getMessages(sessionId).filter(item => item.role === 'user')).toEqual(users)
    } finally { controller.shutdown() }
  })

  it('stores a real rollup before CAS, verifies it on disk, preserves the original transcript and never repeats a paid operation', async () => {
    await seed()
    const original = getMessages(sessionId)
    const command = request('compact', '保留禁止事项')
    expect(handoffState.calls).toBe(0)
    getDb().exec(`CREATE TEMP TRIGGER proof BEFORE INSERT ON ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE}
      WHEN NOT EXISTS (SELECT 1 FROM chat_handoff_revisions r JOIN chat_handoff_operations o USING(operation_id)
        WHERE o.state='prepared' AND r.version=1 AND o.checkpoint_id=NEW.checkpoint_id)
      BEGIN SELECT RAISE(ABORT, 'missing verified asset'); END;`)
    const result = await call(command)
    expect(result.entries[0]).toMatchObject({ state: 'compacted', sourceMessageCount: 4, batches: 1, attempts: 1 })
    expect(handoffState.calls).toBe(1)
    expect(readCurrentHandoff(sessionId)?.text).toBe('只整理证据，先别提交。')
    expect(getMessages(sessionId)).toEqual(original)
    await closeDatabase()
    const replayed = await call(command)
    expect(replayed.entries).toHaveLength(1)
    expect((await call(request('record', '保留禁止事项'))).entries[0]).toMatchObject({ state: 'saved', batches: 0 })
    expect(handoffState.calls).toBe(1)
    expect(inspectHandoff(sessionId, '别的重点').plan?.reusable).toBeUndefined()
  })

  it('records without compacting, versions edits separately, then reuses only the unedited original', async () => {
    const core = await seed()
    const result = await call(request('record'))
    const saved = result.entries[0]
    expect(saved.state).toBe('saved')
    expect((await core.getSession(sessionId))?.contextCheckpoints).toHaveLength(0)
    const edit = { type: 'edit', sessionId, operationId: saved.operationId, version: 1, text: '整理后仍然先别提交' } as const
    expect((await call(edit)).entries[0].versions).toHaveLength(2)
    expect((await call(edit)).error).toBe('handoff_edit_conflict')
    expect((await call(request('compact'))).entries[0]).toMatchObject({ state: 'compacted', batches: 0 })
    expect((await core.getSession(sessionId))?.contextCheckpoints[0]?.summary[0]).toMatchObject({ text: '只整理证据，先别提交。' })
    expect(handoffState.calls).toBe(1)
  })

  it.each(['write', 'readback', 'cas', 'revoked', 'truncated', 'cancel'] as const)('stops at %s, with no unverified checkpoint or duplicate charge', async fault => {
    const core = await seed()
    const command = request('compact')
    if (fault === 'write') getDb().exec("CREATE TEMP TRIGGER refuse BEFORE INSERT ON chat_handoff_revisions BEGIN SELECT RAISE(ABORT, 'disk'); END")
    if (fault === 'readback') getDb().exec("CREATE TEMP TRIGGER wrong AFTER INSERT ON chat_handoff_revisions BEGIN UPDATE chat_handoff_revisions SET body='wrong'; END")
    if (fault === 'cas') getDb().exec(`CREATE TEMP TRIGGER conflict BEFORE INSERT ON ${HBS_HARNESS_CORE_CONTEXT_CHECKPOINTS_TABLE} BEGIN SELECT RAISE(ABORT, 'cas'); END`)
    if (fault === 'revoked') handoffState.during = () => { revokeMainSessionRuntimeAuthority(sessionId, 'session_trashed') }
    if (fault === 'truncated') handoffState.incomplete = true
    if (fault === 'cancel') handoffState.during = () => { void call({ ...command, type: 'cancel' }) }
    const result = await call(command)
    const entry = result.entries[0]
    expect(entry.state).toBe(fault === 'cancel' || fault === 'revoked' ? 'cancelled' : 'failed')
    expect(entry.versions).toHaveLength(fault === 'cas' ? 1 : 0)
    expect((await core.getSession(sessionId))?.contextCheckpoints).toHaveLength(0)
    expect((await call(command)).entries).toHaveLength(1)
    expect(handoffState.calls).toBe(1)
  })

  it('recovers prepared checkpoint by ID after a restart and does not infer success from a usage receipt', async () => {
    await seed()
    const first = request('compact')
    await call(first)
    getDb().exec("UPDATE chat_handoff_operations SET state='prepared'")
    await closeDatabase()
    expect((await inspect()).entries[0]).toMatchObject({ state: 'compacted', reason: 'handoff_reconciled' })
    getDb().exec("UPDATE chat_handoff_operations SET state='generating'")
    expect((await call(first)).entries[0].state).toBe('unknown')
    expect(handoffState.calls).toBe(1)
  })

  it('rejects tool-only projections, stale source identities and resets as proof of a complete handoff', async () => {
    const core = await seed()
    const entry = (await call(request('compact'))).entries[0]
    const cp = (await core.getSession(sessionId))!.contextCheckpoints[0]
    expect(verifiedCoverage(cp, entry.sourceIds)).toBe(true)
    expect(verifiedCoverage({ ...cp, sourceProjection: 'tool_results' }, entry.sourceIds)).toBe(false)
    expect(verifiedCoverage({ ...cp, summary: [] }, entry.sourceIds)).toBe(false)
    expect(verifiedCoverage(cp, [...entry.sourceIds].reverse())).toBe(false)
    expect(verifiedCoverage(cp, [...entry.sourceIds, 'late'])).toBe(false)
  })

  it.each(['sliding_window', 'plugin_managed'] as const)('does not expose host records to %s history or accept stale plans', async mode => {
    await seed()
    await call(request('record'))
    const stale = request('compact')
    patchMainSessionMetadataFields(sessionId, { set: { runtimeContextPolicyOverride: { compaction: { mode, enabled: true } } } })
    expect(inspectHandoff(sessionId).error).toBe('handoff_managed_history')
    expect(readCurrentHandoff(sessionId)).toBeUndefined()
    expect((await call(stale)).error).toBe('handoff_managed_history')
    expect(handoffState.calls).toBe(1)
  })

  it('rechecks an ordinary handoff from a later prediction without copying the checkpoint or running a second summary', async () => {
    await seed()
    await call(request('compact'))
    const evidence = readPredictionEvidence(sessionId, 2)
    const review = await reviewPredictionContext({ sessionId, draftText: '提交', trigger: 'manual', review: 'deep', requestId: 'review' },
      predictionSettingsForScope(DEFAULT_INSTRUCTION_PREDICTION_SETTINGS), evidence, null, new AbortController().signal, 900)
    expect(review.sources).toContainEqual(expect.stringContaining('本机会话交接'))
    expect(review.sources).toContainEqual(expect.stringContaining('本会话正文检索'))
    expect(JSON.parse(review.data)).not.toHaveProperty('handoff')
    expect(handoffState.calls).toBe(1)
    review.validate()
    patchMainSessionMetadataFields(sessionId, { set: { private: true } })
    expect(() => review.validate()).toThrow('prediction_stale')
  })

  it('can wait for the already admitted task without enqueuing a second slash command', async () => {
    await seed()
    const lease = tryAcquireMainSessionOperation({ sessionId, owner: 'chat_dispatch' })
    if (!lease.ok) throw new Error('expected admission')
    const command = request('compact')
    const job = call(command)
    expect((await inspect()).entries[0].state).toBe('waiting')
    expect((await call(command)).entries).toHaveLength(1)
    lease.lease.release()
    const result = await job
    expect(result.entries[0].state).toBe('compacted')
    expect(handoffState.calls).toBe(1)
  })

  it('rejects a changed plan and never exposes one session through a reused operation ID', async () => {
    await seed()
    const command = request('compact')
    expect((await call({ ...command, focus: 'different' })).error).toBe('handoff_changed')
    expect((await call(command)).entries[0].state).toBe('compacted')
    const other = await call({ ...command, sessionId: 'unrelated' })
    expect(other.error).toBe('handoff_operation_conflict')
    expect(other.entries).toEqual([])
    expect(handoffState.calls).toBe(1)
  })

  it('rechecks the session after waiting, denies continuation without a goal, and rejects cross-purpose edits', async () => {
    await seed()
    expect((await call(request('continue'))).error).toBe('handoff_changed')
    const gate = tryAcquireMainSessionOperation({ owner: 'chat_dispatch', sessionId })
    if (!gate.ok) throw new Error('busy fixture')
    const job = call(request('compact'))
    expect((await inspect()).entries[0].state).toBe('waiting')
    patchMainSessionMetadataFields(sessionId, { set: { private: true } })
    gate.lease.release()
    expect((await job).entries).toEqual([])
    expect(handoffState.calls).toBe(0)
    expect(parseHandoffRequest({ type: 'execute', mode: 'auto', sessionId })).toBeNull()
    expect(parseHandoffRequest({ type: 'edit', version: '1', sessionId, operationId: 'other', text: 'hi' })).toBeNull()
  })
})
