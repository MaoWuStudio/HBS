// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type {
  HarnessModel,
  HarnessModelEvent,
  HarnessModelRequest,
  HarnessSessionSnapshot,
  HarnessStorage,
} from '@hongbaoshu/harness-core'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ChatChunk, DirectModelChatParams } from '../../ai/types'
import type { HarnessCoreSessionModelLeaseInput } from '../../ai/provider-manager-harness-core-model'
import { DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT } from '../../tools/permissions/trusted-permission-profile-catalog'
import { installHbsTrustedPermissionProfileCatalog } from '../../tools/permissions/trusted-permission-profile-catalog-host'

const storage = vi.hoisted(() => ({ root: '' }))
vi.mock('../../persistence/app-storage-paths', () => ({ resolveAppStorageBaseDir: () => storage.root }))
beforeAll(() => {
  const parent = path.resolve('.tmp/test-artifacts/chat-session-lifecycle')
  fs.mkdirSync(parent, { recursive: true })
  storage.root = fs.mkdtempSync(path.join(parent, 'run-'))
})
afterAll(() => { fs.rmSync(storage.root, { recursive: true, force: true }) })

const harness = vi.hoisted(() => {
  const order: string[] = []
  const databaseStatement = {
    all: vi.fn(() => []),
    get: vi.fn(() => undefined),
    run: vi.fn(() => ({ changes: 0, lastInsertRowid: 0 })),
    iterate: vi.fn(() => []),
    pluck: vi.fn(),
    raw: vi.fn(),
  }
  databaseStatement.pluck.mockReturnValue(databaseStatement)
  databaseStatement.raw.mockReturnValue(databaseStatement)
  return {
    order,
    database: {
      inTransaction: false,
      exec: vi.fn(),
      pragma: vi.fn(() => []),
      prepare: vi.fn((sql?: string) => sql?.includes('session_security_instances')
        ? { ...databaseStatement, get: vi.fn(() => harness.hostedSessionInstanceAvailable ? { instanceId: 'a'.repeat(32) } : undefined) }
        : sql === 'SELECT id, metadata FROM sessions WHERE id = ?'
          ? { ...databaseStatement, get: (id: string) => ({ id, metadata: JSON.stringify(harness.sessionMetadata) }) }
          : databaseStatement),
      // Like better-sqlite3, report inTransaction only while the wrapped work runs.
      transaction: vi.fn((operation: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
        const outer = harness.database.inTransaction
        harness.database.inTransaction = true
        try {
          return operation(...args)
        } finally {
          harness.database.inTransaction = outer
        }
      }),
    },
    ensureSessionExists: vi.fn(),
    clearProviderSession: vi.fn(),
    configureForExecutionRoute: vi.fn(),
    destroyAllProviders: vi.fn(),
    getProviderHistoryOwnership: vi.fn(() => 'host_full'),
    // OpenAI subscription OAuth is a raw-model ingress. The lifecycle suite
    // drives it through the same Core-only path as every other direct model.
    getProviderName: vi.fn(() => 'openai-codex-oauth'),
    getProviderSessionState: vi.fn(() => null),
    patchSessionMetadata: vi.fn(),
    rawHarnessModelStream: vi.fn(),
    rawHarnessModelRequest: vi.fn(),
    legacyProviderSendRoutedMessage: vi.fn(),
    acquireCoreModelLease: vi.fn(),
    releaseCoreModelLease: vi.fn(),
    readCoreTurnHistory: vi.fn(),
    coreTerminalReadError: null as unknown,
    coreSnapshots: new Map<string, HarnessSessionSnapshot>(),
    transcriptOwners: new Map<string, 'unassigned_v1' | 'legacy' | 'core_v1' | 'malformed'>(),
    getMessages: vi.fn<() => import('../../persistence/database/app-database').DbMessage[]>(() => []),
    getSessionHistoryRevision: vi.fn(() => 0),
    admitCanonicalUserTurn: vi.fn(),
    commitCanonicalAssistantTurnTerminal: vi.fn(),
    validateCanonicalExistingUserTurn: vi.fn(),
    projectionCommit: vi.fn(),
    terminalizeInterruptedAssistantTurn: vi.fn(),
    resolveTranscriptOwner: vi.fn(),
    assertTranscriptOwner: vi.fn(),
    stopProviderSession: vi.fn(),
    runtimeAssemblyOverride: undefined as
      | import('../../harness/agents/agent-runtime-assembly').SessionRuntimeAssemblyResult
      | null
      | undefined,
    runtimeAssemblyCalls: [] as unknown[][],
    runtimeAssemblyCallKinds: [] as Array<'dispatch' | 'sync'>,
    runtimeAssemblyDispatchGate: null as Promise<void> | null,
    runtimeAssemblyDispatchError: null as unknown,
    runtimeAssemblyDispatchStarted: vi.fn(),
    sessionMetadata: {} as Record<string, unknown>,
    hostedSessionInstanceAvailable: false,
    interruptReviewerTurn: undefined as import('../../tools/permissions/tool-approval-coordinator').HbsToolApprovalCoordinatorOptions['interruptReviewerTurn'],
  }
})

function createRawHarnessModel(leaseInput: Readonly<HarnessCoreSessionModelLeaseInput>): HarnessModel {
  return Object.freeze({
    capabilities: Object.freeze({ toolCalls: false, reasoning: true }),
    async *stream(request: HarnessModelRequest): AsyncGenerator<HarnessModelEvent> {
      harness.rawHarnessModelRequest(request)
      const messages = request.messages.flatMap((message) => {
        if (message.role === 'system' || message.role === 'tool') return []
        const content = message.content
          .filter((part) => part.type === 'text')
          .map((part) => part.type === 'text' ? part.text : '')
          .join('')
        return [{ role: message.role, content }]
      })
      const source = harness.rawHarnessModelStream({
        sessionId: request.sessionId,
        model: request.modelId,
        hostExecutionRoute: leaseInput.executionRoute,
        messages,
        systemPrompt: request.systemPrompt,
        signal: request.signal,
      }) as AsyncIterable<ChatChunk>
      for await (const chunk of source) {
        if (chunk.type === 'text') {
          yield { type: 'text_delta', delta: chunk.content }
        } else if (chunk.type === 'thinking') {
          yield { type: 'reasoning_delta', delta: chunk.content }
        } else if (chunk.type === 'error') {
          yield {
            type: 'error',
            ...(chunk.code ? { code: chunk.code } : {}),
            message: chunk.content,
            retryable: chunk.recoveryPolicy?.retryable === true,
          }
          return
        } else if (chunk.type === 'done') {
          yield {
            type: 'done',
            ...(chunk.finishReason === undefined
              ? {} : { finishReason: chunk.finishReason }),
          }
          return
        }
      }
    },
  })
}

vi.mock('../../tools/permissions/tool-approval-coordinator', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../tools/permissions/tool-approval-coordinator')>()
  return {
    ...original,
    HbsToolApprovalCoordinator: class extends original.HbsToolApprovalCoordinator {
      constructor(options: import('../../tools/permissions/tool-approval-coordinator').HbsToolApprovalCoordinatorOptions) {
        super(options)
        harness.interruptReviewerTurn = options.interruptReviewerTurn
      }
    },
  }
})

vi.mock('../../ai/provider-manager', () => ({
  ProviderManager: class {
    clearSession = harness.clearProviderSession
    configureForExecutionRoute = harness.configureForExecutionRoute
    destroyAll = harness.destroyAllProviders
    getSessionContextHistoryOwnership = harness.getProviderHistoryOwnership
    getSessionProviderName = harness.getProviderName
    hasSessionHarnessCoreModel = vi.fn(() => true)
    hasSessionHarnessCoreToolModel = vi.fn(() => false)
    getSessionHarnessCoreModelOwnerIdentity = vi.fn(() => 'test-owner:chat-session-lifecycle')
    getSessionState = harness.getProviderSessionState
    acquireHarnessCoreSessionModelLease = harness.acquireCoreModelLease
    sendRoutedMessage = harness.legacyProviderSendRoutedMessage
    stop = harness.stopProviderSession
  },
}))

vi.mock('../../persistence/database/hbs-harness-storage', () => ({
  readVerifiedCoreDispatchBoundaryInDatabase: vi.fn(() => undefined),
  readHbsHarnessCoreContextCheckpointPageProjectionsInDatabase: vi.fn(() => []),
  readHbsHarnessCoreContextResetInDatabase: vi.fn(() => null),
  createHbsHarnessStorage: (): HarnessStorage => ({
    async load(sessionId) {
      return harness.coreSnapshots.get(sessionId) ?? null
    },
    async save(snapshot, expectedRevision) {
      const currentRevision = harness.coreSnapshots.get(snapshot.id)?.revision ?? null
      if (currentRevision !== expectedRevision) {
        throw new Error('core_test_storage_revision_conflict')
      }
      harness.coreSnapshots.set(snapshot.id, snapshot)
      const owner = harness.transcriptOwners.get(snapshot.id)
      if (owner === undefined || owner === 'unassigned_v1') {
        harness.transcriptOwners.set(snapshot.id, 'core_v1')
      }
    },
    async delete(sessionId, expectedRevision) {
      const currentRevision = harness.coreSnapshots.get(sessionId)?.revision ?? null
      if (currentRevision !== expectedRevision) {
        throw new Error('core_test_storage_revision_conflict')
      }
      harness.coreSnapshots.delete(sessionId)
    },
    async list() {
      return [...harness.coreSnapshots.values()]
    },
  }),
}))

vi.mock('../../providers/capabilities/main-context-capability-resolution', () => ({
  resolveMainDispatchContextWindowCapability: vi.fn(() => ({
    status: 'known',
    tokens: 128_000,
    source: 'maintained_catalog',
    identity: {
      provider: 'openai-codex-oauth',
      backendType: 'native_agent',
      productRoute: 'direct_model',
      endpointFingerprint: 'ep_0123456789abcdef',
      model: 'gpt-5.6',
      modelVersion: 'gpt-5.6',
    },
  })),
}))

vi.mock('../../config/config-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config/config-store')>(),
  loadConfig: vi.fn(() => ({
    activeMode: 'api',
    providers: {
      'openai-codex': {
        displayName: 'Configured OpenAI Codex',
        baseUrl: 'https://chatgpt.com/backend-api/codex',
        defaultModel: 'gpt-5.6',
      },
    },
    runtimeContextPolicy: null,
    webSearchSettings: { activeProviderId: 'disabled', providerConfigs: [] },
  })),
  loadRuntimeWebSearchProviderSettingsFromConfig: vi.fn(() => ({
    activeProviderId: 'disabled',
    providerConfigs: [],
  })),
}))

vi.mock('@shared/providers/providerHostedTools', async (importOriginal) => {
  const original = await importOriginal<typeof import('@shared/providers/providerHostedTools')>()
  return {
    ...original,
    resolveProviderHostedToolCandidate: vi.fn(original.resolveProviderHostedToolCandidate),
  }
})

vi.mock('../../routing/api-provider-config', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../routing/api-provider-config')>(),
  resolveApiProviderConfig: vi.fn(() => ({
    provider: 'openai-codex',
    authToken: 'test-only-subscription-token',
    baseUrl: 'https://chatgpt.com/backend-api/codex',
    model: 'gpt-5.6',
    maxTokens: 4_096,
  })),
}))

vi.mock('../../persistence/database/app-database', async (importOriginal) => {
  const sessionMetadata = () => ({
    hbsHarnessCoreSessionProfileV1: 'core_v1',
    ...harness.sessionMetadata,
  })
  return {
    ...await importOriginal<typeof import('../../persistence/database/app-database')>(),
    ensureSessionExists: harness.ensureSessionExists,
    getDb: vi.fn(() => harness.database),
    getMessages: harness.getMessages,
    getSessionByIdFromDatabase: vi.fn((_database: unknown, id: string) => ({
      id,
      title: 'Core session',
      createdAt: 0,
      updatedAt: 0,
      messageCount: 0,
      metadata: sessionMetadata(),
    })),
    getSessionHistoryRevision: harness.getSessionHistoryRevision,
    getSessionMetadata: vi.fn(sessionMetadata),
    listLiveSessionIndexCandidates: vi.fn(() => []),
    patchMainSessionMetadataFields: harness.patchSessionMetadata,
    terminalizeInterruptedAssistantTurn: harness.terminalizeInterruptedAssistantTurn,
    updateSessionMeta: vi.fn(),
  }
})

vi.mock('../../persistence/database/main-provider-user-content-projection', () => ({
  getMainProviderUserContentProjectionStore: () => ({
    commitVerified: harness.projectionCommit,
    loadVerifiedForMessages: () => new Map(),
    loadVerifiedForRefs: () => new Map(),
  }),
}))

vi.mock('../../persistence/database/hbs-harness-core-session-history-read', () => ({
  readHbsHarnessCoreSamplingRetry: vi.fn(() => null),
  readHbsHarnessCoreInterruptedContinuation: vi.fn(() => null),
  readHbsHarnessCoreTurnHistoryCommit: harness.readCoreTurnHistory,
}))

vi.mock('../../persistence/database/canonical-user-turn-admission', () => ({
  CanonicalUserTurnAdmissionError: class CanonicalUserTurnAdmissionError extends Error {
    constructor(readonly code: string) {
      super(code)
    }
  },
  admitCanonicalUserTurn: harness.admitCanonicalUserTurn,
  validateCanonicalExistingUserTurn: harness.validateCanonicalExistingUserTurn,
}))

vi.mock('../../persistence/database/canonical-assistant-turn-commit', () => ({
  commitCanonicalAssistantTurnTerminal: harness.commitCanonicalAssistantTurnTerminal,
}))

vi.mock('../../persistence/database/harness-session-transcript-owner', async (importOriginal) => ({
  ...await importOriginal<
    typeof import('../../persistence/database/harness-session-transcript-owner')
  >(),
  resolveHarnessSessionTranscriptOwnerInDatabase: harness.resolveTranscriptOwner,
  assertHarnessSessionTranscriptOwnerInDatabase: harness.assertTranscriptOwner,
}))

vi.mock('../../tools/runtime-command/provider-neutral-command-executor', async (importOriginal) => ({
  ...await importOriginal<
    typeof import('../../tools/runtime-command/provider-neutral-command-executor')
  >(),
  listProviderNeutralCommandTasks: vi.fn(() => []),
}))

vi.mock('../../harness/agents/agent-runtime-assembly', async (importOriginal) => {
  const original = await importOriginal<
    typeof import('../../harness/agents/agent-runtime-assembly')
  >()
  return {
    ...original,
    refreshSessionRuntimeAssetInventory: vi.fn(original.refreshSessionRuntimeAssetInventory),
    resolveSessionRuntimeAssembly: (
      ...args: Parameters<typeof original.resolveSessionRuntimeAssembly>
    ) => {
      harness.runtimeAssemblyCallKinds.push('sync')
      harness.runtimeAssemblyCalls.push(args)
      return harness.runtimeAssemblyOverride === undefined
        ? original.resolveSessionRuntimeAssembly(...args)
        : harness.runtimeAssemblyOverride
    },
    resolveSessionRuntimeAssemblyForDispatch: async (
      ...args: Parameters<typeof original.resolveSessionRuntimeAssemblyForDispatch>
    ) => {
      harness.runtimeAssemblyCallKinds.push('dispatch')
      harness.runtimeAssemblyCalls.push(args)
      harness.runtimeAssemblyDispatchStarted()
      if (harness.runtimeAssemblyDispatchGate) await harness.runtimeAssemblyDispatchGate
      if (harness.runtimeAssemblyDispatchError) throw harness.runtimeAssemblyDispatchError
      return harness.runtimeAssemblyOverride === undefined
        ? original.resolveSessionRuntimeAssembly(...args)
        : harness.runtimeAssemblyOverride
    },
  }
})

import {
  beginChatDispatchToSession,
  dispatchChatToSession,
  handleChatContinue,
  handleChatClearSession,
  handleChatStop,
  initializeChatRuntime,
  shutdownChatHandlers,
} from '../dispatch/chat-runtime'
import { tryAcquireChatSessionOperation } from './chat-session-operation-admission'
import { resolveApiProviderConfig } from '../../routing/api-provider-config'
import {
  pendingClarificationRequests,
  resetPendingClarificationRequestsForTests,
} from '../permissions/clarification'
import { loadConfig } from '../../config/config-store'
import { resolveProviderHostedToolCandidate } from '@shared/providers/providerHostedTools'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import {
  beginMainStartupHistoryRecovery,
  completeMainStartupHistoryRecovery,
  failMainStartupHistoryRecovery,
} from '../../persistence/startup-history-recovery-lifecycle'
import { normalizeRendererChatUserTurnDraft } from '../dispatch/chat-user-turn-admission'
import { normalizeRuntimeContextPolicy } from '@shared/runtime/runtimeContextPolicy'
import { readHbsHarnessCoreProviderMessageMetadata } from '../../persistence/database/hbs-harness-core-presentation'
import { buildSessionExecutionRouteMetadata } from '../../harness/model-adapters/chat-route-and-provider-state'
import {
  bindMainProvisionedSessionWorktree,
  clearMainHbsSessionWorkspaceRootSelection,
  resolveCurrentMainProvisionedSessionWorktreeBinding,
} from '../../tools/permissions/session-workspace-root-selection'
import { revokeMainSessionRuntimeAuthority } from '../../persistence/session-runtime-authority-lifecycle'
import { subscribeWorkbenchAttention } from '../../notifications/workbench-notification-events'
import { WorkbenchNotificationService } from '../../notifications/workbench-notification-service'

let stopNotificationObserver: (() => void) | undefined
function observeTaskNotifications() {
  const send = vi.fn()
  const window = { isDestroyed: () => false, isFocused: () => false, webContents: { send, isDestroyed: () => false } } as unknown as import('electron').BrowserWindow
  initializeChatRuntime(() => window)
  const desktop = vi.fn()
  const service = new WorkbenchNotificationService({ readStored: () => undefined, writeStored: () => {}, desktopSupported: () => true, sessionTitle: (id) => id, desktop, sound: vi.fn() })
  const committed: Array<{ kind: string; id: string; status?: string }> = []
  stopNotificationObserver = subscribeWorkbenchAttention((event) => {
    committed.push({ kind: event.kind, id: event.id, status: harness.coreSnapshots.get(event.sessionId)?.turns.at(-1)?.status })
    service.observe(event)
  })
  return { send, desktop, committed }
}

function normalizedUserTurn(messageId: string, displayContent: string) {
  const result = normalizeRendererChatUserTurnDraft({
    version: 1,
    messageId,
    displayContent,
  })
  if (!result.ok) throw new Error(result.reasonCode)
  return result.admission
}

function coreUserTurn(
  messageId: string,
  displayContent: string,
): {
  rawUserContent: string
  userMessageId: string
  rendererUserTurnClaim: 'new'
  userTurnAdmission: ReturnType<typeof normalizedUserTurn>
  allowedTools: string[]
} {
  return {
    rawUserContent: displayContent,
    userMessageId: messageId,
    rendererUserTurnClaim: 'new',
    userTurnAdmission: normalizedUserTurn(messageId, displayContent),
    allowedTools: [],
  }
}

describe('chat Session lifecycle', () => {
  beforeEach(() => {
    harness.hostedSessionInstanceAvailable = false
    completeMainStartupHistoryRecovery()
    initializeChatRuntime(() => null)
    vi.clearAllMocks()
    harness.order.length = 0
    harness.runtimeAssemblyOverride = undefined
    harness.runtimeAssemblyCalls.length = 0
    harness.runtimeAssemblyCallKinds.length = 0
    harness.runtimeAssemblyDispatchGate = null
    harness.runtimeAssemblyDispatchError = null
    harness.runtimeAssemblyOverride = {
      agentID: 'core-lifecycle-agent',
      promptParts: { persona: '', skills: { content: '', skillCount: 0 }, browserStatus: '' },
      permittedTools: [],
      mcpServerAssets: [],
      capabilityEntries: [],
      systemPromptAppend: '',
      runtimeContextPolicy: normalizeRuntimeContextPolicy(null),
    }
    harness.sessionMetadata = {}
    harness.coreTerminalReadError = null
    harness.patchSessionMetadata.mockReset()
    harness.coreSnapshots.clear()
    harness.transcriptOwners.clear()
    harness.resolveTranscriptOwner.mockImplementation((
      _database: unknown,
      sessionId: string,
    ) => {
      const owner = harness.transcriptOwners.get(sessionId)
      if (owner === 'malformed') {
        throw new Error('harness_session_transcript_owner_metadata_invalid')
      }
      return owner ?? 'unassigned_v1'
    })
    harness.assertTranscriptOwner.mockImplementation((
      _database: unknown,
      sessionId: string,
      expectedOwner: 'unassigned_v1' | 'legacy' | 'core_v1',
    ) => {
      if ((harness.transcriptOwners.get(sessionId) ?? 'unassigned_v1') !== expectedOwner) {
        throw new Error('harness_session_transcript_owner_mismatch')
      }
    })
    harness.readCoreTurnHistory.mockImplementation((input: {
      sessionId: string
      turnId: string
    }) => {
      const snapshot = harness.coreSnapshots.get(input.sessionId)
      const turn = snapshot?.turns.find((candidate) => candidate.id === input.turnId)
      if (!snapshot || !turn) {
        throw new Error('core_test_turn_history_missing')
      }
      if (turn.status !== 'running' && harness.coreTerminalReadError) {
        throw harness.coreTerminalReadError
      }
      const projectedMessages = snapshot.messages
        .filter((message) => (
          message.id === turn.inputMessageId
          || turn.outputMessageIds.includes(message.id)
        ))
        .map((message, index) => ({
          id: message.id,
          sessionId: snapshot.id,
          role: message.role,
          content: message.content
            .filter((part) => part.type === 'text')
            .map((part) => part.type === 'text' ? part.text : '')
            .join(''),
          timestamp: message.createdAt,
          historySequence: index + 1,
          isComplete: true,
          // DbMessage metadata is a JSON string, as in the real Core history read.
          ...(message.metadata === undefined ? {} : { metadata: JSON.stringify(message.metadata) }),
        }))
      return {
        sessionId: snapshot.id,
        messageCount: projectedMessages.length,
        historyRevision: snapshot.revision,
        messages: projectedMessages,
        messagePage: {
          messages: projectedMessages,
          hasMore: false,
          historyRevision: snapshot.revision,
          firstHistorySequence: 1,
          lastHistorySequence: projectedMessages.length,
        },
        session: {
          id: snapshot.id,
          title: 'Core session',
          createdAt: snapshot.createdAt,
          updatedAt: snapshot.updatedAt,
          lastMessageAt: snapshot.updatedAt,
          messageCount: projectedMessages.length,
        },
        turnSettlement: {
          id: turn.id,
          status: turn.status,
          inputMessageId: turn.inputMessageId,
          assistantMessageId: turn.assistantMessageId,
          outputMessageIds: turn.outputMessageIds,
        },
      }
    })
    harness.acquireCoreModelLease.mockImplementation((input: Readonly<HarnessCoreSessionModelLeaseInput>) => ({
      ownerIdentity: 'test-owner:chat-session-lifecycle',
      model: createRawHarnessModel(input),
      release: harness.releaseCoreModelLease,
    }))
    harness.rawHarnessModelStream.mockImplementation(() => (async function* () {
      yield { type: 'done' as const, content: '', finishReason: 'stop' as const }
    })())
    harness.getMessages.mockReturnValue([])
    harness.getSessionHistoryRevision.mockReturnValue(0)
    harness.projectionCommit.mockReturnValue({
      historyRevision: 0,
      changed: false,
    })
  })

  afterEach(() => {
    stopNotificationObserver?.()
    stopNotificationObserver = undefined
    completeMainStartupHistoryRecovery()
    resetPendingClarificationRequestsForTests()
    vi.useRealTimers()
  })

  it('notifies once only after an admitted Core turn is committed, including an in-flight replay', async () => {
    const notifications = observeTaskNotifications()
    let release!: () => void
    const hold = new Promise<void>((resolve) => { release = resolve })
    harness.rawHarnessModelStream.mockImplementation(() => (async function* () { yield { type: 'text', content: 'partial' }; await hold; yield { type: 'done', content: '', finishReason: 'stop' } })())
    const params = { sessionId: 'notification-committed', content: 'Complete this task', ...coreUserTurn('notification-user', 'Complete this task'), backendType: 'native_agent' as const, apiProvider: 'openai-codex', model: 'gpt-5.6', requestId: 'notification-request', emitResponses: true }
    const active = beginChatDispatchToSession(params)
    try {
      await expect(active.admission).resolves.toEqual({ ok: true })
      const replay = beginChatDispatchToSession(params)
      expect(notifications.desktop).not.toHaveBeenCalled()
      release()
      await expect(active.completion).resolves.toMatchObject({ ok: true, completed: true })
      await expect(replay.completion).resolves.toMatchObject({ ok: true, completed: true })
      expect(notifications.committed).toEqual([{ kind: 'completed', id: params.requestId, status: 'completed' }])
      expect(notifications.desktop).toHaveBeenCalledOnce()
      expect(harness.rawHarnessModelStream).toHaveBeenCalledOnce()
    } finally { release(); await active.completion }
  })

  it('admits many validated quotes while preserving exact replay identity', async () => {
    const quotes = Array.from({ length: 9_000 }, (_, index) => ({ sourceRole: 'user', scope: 'selection', text: String(index) }))
    const request = (entries: typeof quotes) => {
      const result = normalizeRendererChatUserTurnDraft({ version: 1, messageId: 'many-quotes-user', displayContent: 'Check quotes', quotes: entries })
      if (!result.ok) throw new Error(result.reasonCode)
      return { sessionId: 'many-quotes', requestId: 'many-quotes-request', content: 'Check quotes',
        ...coreUserTurn('many-quotes-user', 'Check quotes'), userTurnAdmission: result.admission,
        backendType: 'native_agent' as const, apiProvider: 'openai-codex', model: 'gpt-5.6', emitResponses: false }
    }
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    harness.rawHarnessModelStream.mockImplementation(() => (async function* () {
      await hold
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())
    const active = beginChatDispatchToSession(request(quotes))
    try {
      await expect(active.admission).resolves.toEqual({ ok: true })
      const retry = beginChatDispatchToSession(request(quotes))
      const changed = [...quotes.slice(0, -1), { ...quotes.at(-1)!, text: 'changed' }]
      await expect(beginChatDispatchToSession(request(changed)).admission).resolves.toMatchObject({
        ok: false, errorCode: 'chat_session_dispatch_replay_diverged',
      })
      release()
      await expect(retry.completion).resolves.toMatchObject({ ok: true })
      expect(harness.rawHarnessModelStream).toHaveBeenCalledOnce()
    } finally { release(); await active.completion }
  })

  it('cancels every waiting direct dispatch without reporting a failed task', async () => {
    const notifications = observeTaskNotifications()
    let release!: () => void
    const hold = new Promise<void>((resolve) => { release = resolve })
    harness.rawHarnessModelStream.mockImplementation(() => (async function* () { await hold; yield { type: 'done', content: '', finishReason: 'stop' } })())
    const params = (id: string) => ({ sessionId: 'notification-stopped', content: id, ...coreUserTurn(id, id), backendType: 'native_agent' as const, apiProvider: 'openai-codex', model: 'gpt-5.6', requestId: `request-${id}`, emitResponses: true })
    const active = beginChatDispatchToSession(params('notification-active'))
    try {
      await expect(active.admission).resolves.toEqual({ ok: true })
      const queued = beginChatDispatchToSession(params('notification-queued'))
      const next = beginChatDispatchToSession(params('notification-next'))
      expect(notifications.desktop).not.toHaveBeenCalled()
      const stopping = handleChatStop('notification-stopped')
      release()
      await Promise.all([stopping, active.completion, queued.completion, next.completion])
      for (const handle of [queued, next]) {
        await expect(handle.admission).resolves.toMatchObject({ ok: false, errorCode: 'chat_session_dispatch_cancelled' })
      }
      expect(notifications.committed).toEqual([])
      expect(notifications.desktop).not.toHaveBeenCalled()
      expect(notifications.send.mock.calls.some(([, event]) => event.type === 'error' && event.code === 'chat_session_dispatch_cancelled')).toBe(true)
    } finally { release(); await active.completion }
  })

  it('reports terminal projection failure without first notifying completion', async () => {
    const notifications = observeTaskNotifications()
    const sessionId = 'notification-failure-terminal-projection'
    harness.coreTerminalReadError = new Error('terminal history could not be read')
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const active = beginChatDispatchToSession({ sessionId, content: 'Complete task', ...coreUserTurn(`user-${sessionId}`, 'Complete task'), backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-5.6', requestId: `request-${sessionId}`, emitResponses: true })
      await expect(active.admission).resolves.toEqual({ ok: true })
      await expect(active.completion).resolves.toMatchObject({ ok: false })
      expect(notifications.committed.map((event) => event.kind)).toEqual(['failed'])
      expect(notifications.desktop).toHaveBeenCalledOnce()
    } finally { log.mockRestore() }
  })

  it('keeps a completed Core turn when Provider state cleanup fails', async () => {
    const notifications = observeTaskNotifications()
    const sessionId = 'notification-failure-provider-state'
    harness.patchSessionMetadata.mockImplementation((id: string) => {
      if (id === sessionId && harness.coreSnapshots.get(id)?.turns.at(-1)?.status === 'completed') {
        throw new Error('provider state persistence failed')
      }
    })
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const active = beginChatDispatchToSession({ sessionId, content: 'Complete task', ...coreUserTurn(`user-${sessionId}`, 'Complete task'), backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-5.6', requestId: `request-${sessionId}`, emitResponses: true })
      await expect(active.admission).resolves.toEqual({ ok: true })
      await expect(active.completion).resolves.toMatchObject({ ok: true, completed: true })
      expect(notifications.committed.map((event) => event.kind)).toEqual(['completed'])
      expect(notifications.send.mock.calls.some(([, event]) => event.type === 'response' && event.isComplete === true)).toBe(true)
      expect(log).toHaveBeenCalledWith('[ChatHandler] Provider state persistence failed:', expect.any(Error))
    } finally { log.mockRestore() }
  })

  it('rejects provider admission until Main startup history recovery completes', async () => {
    const params = {
      sessionId: 'session-startup-recovery',
      content: 'must not dispatch yet',
      backendType: 'native_agent' as const,
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      emitResponses: false,
    }

    beginMainStartupHistoryRecovery()
    await expect(dispatchChatToSession(params)).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_dispatch_history_recovery_unavailable',
    })
    failMainStartupHistoryRecovery()
    await expect(dispatchChatToSession(params)).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_dispatch_history_recovery_unavailable',
    })
    expect(harness.rawHarnessModelStream).not.toHaveBeenCalled()

    completeMainStartupHistoryRecovery()
  })

  it('uses only the Main runtime assembly system prompt at Provider dispatch', async () => {
    harness.runtimeAssemblyOverride = {
      agentID: 'main-owned-agent',
      promptParts: { persona: 'MAIN_OWNED_RUNTIME_SYSTEM_PROMPT', skills: { content: '', skillCount: 0 }, browserStatus: '' },
      permittedTools: [],
      mcpServerAssets: [],
      capabilityEntries: [],
      systemPromptAppend: 'MAIN_OWNED_RUNTIME_SYSTEM_PROMPT',
      runtimeContextPolicy: normalizeRuntimeContextPolicy(null),
    }
    harness.rawHarnessModelStream.mockImplementation(() => (async function* () {
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())

    const forgedParams = {
      sessionId: 'session-main-owned-system-prompt',
      content: 'hello',
      ...coreUserTurn('user-main-owned-system-prompt', 'hello'),
      systemPromptAppend: 'FORGED_RENDERER_SYSTEM_PROMPT',
      backendType: 'native_agent' as const,
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      emitResponses: false,
    } as unknown as Parameters<typeof dispatchChatToSession>[0]

    await expect(dispatchChatToSession(forgedParams)).resolves.toMatchObject({
      ok: true,
      completed: true,
    })
    expect(harness.rawHarnessModelStream).toHaveBeenCalledOnce()
    const providerParams = harness.rawHarnessModelStream.mock.calls[0]![0] as {
      systemPrompt?: string
    }
    expect(providerParams.systemPrompt).toContain('MAIN_OWNED_RUNTIME_SYSTEM_PROMPT')
    expect(providerParams.systemPrompt).not.toContain('FORGED_RENDERER_SYSTEM_PROMPT')
    expect(providerParams.systemPrompt).not.toContain('[HBS Tool Progress Guidance]')
  })

  it('derives reasoning after hydrating the canonical session route and Provider default model', async () => {
    harness.sessionMetadata = buildSessionExecutionRouteMetadata({
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
    })!
    harness.rawHarnessModelStream.mockImplementation(() => (async function* () {
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())

    const result = await dispatchChatToSession({
      sessionId: 'session-hydrated-reasoning-route',
      content: 'use the persisted route',
      ...coreUserTurn('user-hydrated-reasoning-route', 'use the persisted route'),
      thinkingTier: 'high',
      emitResponses: false,
    })

    expect(result).toMatchObject({ ok: true, completed: true })
    expect(harness.rawHarnessModelRequest.mock.calls[0]?.[0]).toMatchObject({
      modelId: 'gpt-5.6',
      reasoning: { enabled: true, effort: 'high' },
    })
  })

  it('reuses private worktree asset authority during Native Agent Stage 6 assembly', async () => {
    const sessionId = 'session-native-worktree-assets'
    const worktreePath = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-chat-worktree-assets-'))
    try {
      const binding = bindMainProvisionedSessionWorktree({
        sessionId,
        workspace: {
          id: 'worktree-native-assets',
          path: worktreePath,
          kind: 'worktree',
          sessionId,
        },
      })
      expect(binding).toBeDefined()
      harness.sessionMetadata = {
        preferredUseWorktree: true,
        preferredExecEnvironment: 'local',
      }
      harness.runtimeAssemblyOverride = {
        agentID: 'main-owned-agent',
        promptParts: { persona: '', skills: { content: '', skillCount: 0 }, browserStatus: '' },
        permittedTools: [],
        mcpServerAssets: [],
        capabilityEntries: [],
        systemPromptAppend: '',
        runtimeContextPolicy: normalizeRuntimeContextPolicy(null),
      }
      harness.rawHarnessModelStream.mockImplementation(() => (async function* () {
        yield { type: 'done', content: '', finishReason: 'stop' }
      })())

      const { refreshSessionRuntimeAssetInventory } = await import('../../harness/agents/agent-runtime-assembly')
      vi.mocked(refreshSessionRuntimeAssetInventory).mockResolvedValueOnce({
        roots: { workspaceRoot: worktreePath, profileRoot: storage.root }, errors: [],
        assets: [{ kind: 'skill', scope: 'workspace', manifestPath: path.join(worktreePath, 'skill.json'),
          asset: { id: 'fixture', kind: 'skill', schemaVersion: 1, version: '1', name: 'Fixture', source: 'local',
            scope: 'workspace', enabled: true, entry: 'SKILL.md', metadata: { body: 'Read the selected asset.' } } }],
      })
      const result = await dispatchChatToSession({
        sessionId,
        content: '/skill fixture keep worktree assets mounted',
        ...coreUserTurn('user-native-worktree-assets', '/skill fixture keep worktree assets mounted'),
        backendType: 'native_agent',
        apiProvider: 'openai-codex',
        model: 'gpt-5.6',
        emitResponses: false,
      })
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })

      expect(harness.runtimeAssemblyCalls).toHaveLength(2)
      expect(harness.runtimeAssemblyCallKinds).toEqual(['dispatch', 'dispatch'])
      const initialOptions = harness.runtimeAssemblyCalls[0]?.[1] as Record<string, unknown>
      const stageSixOptions = harness.runtimeAssemblyCalls[1]?.[1] as Record<string, unknown>
      expect(initialOptions.signal).toBeInstanceOf(AbortSignal)
      expect(stageSixOptions.signal).toBe(initialOptions.signal)
      expect(initialOptions.workspaceAuthorityIssuer).toEqual(expect.any(Function))
      expect(stageSixOptions.workspaceAuthorityIssuer)
        .toBe(initialOptions.workspaceAuthorityIssuer)
    } finally {
      clearMainHbsSessionWorkspaceRootSelection(sessionId)
      fs.rmSync(worktreePath, { recursive: true, force: true })
    }
  })

  it('fails assistant continuation closed without reading Renderer prompt, route, or tool fields', async () => {
    let privilegedFieldReads = 0
    const params = {
      sessionId: 'session-continuation-disabled',
      continuationMessageId: 'assistant-1',
    }
    for (const field of [
      'content',
      'rawUserContent',
      'systemPromptAppend',
      'capturedContext',
      'allowedTools',
      'capabilityEntries',
      'mcpServerAssets',
      'backendType',
      'apiProvider',
      'model',
      'cwd',
    ]) {
      Object.defineProperty(params, field, {
        get() {
          privilegedFieldReads += 1
          throw new Error(`must not read ${field}`)
        },
      })
    }

    await expect(handleChatContinue(params)).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_continuation_unavailable',
    })
    expect(privilegedFieldReads).toBe(0)
    expect(harness.rawHarnessModelStream).not.toHaveBeenCalled()
  })

  it('keeps the stable workspace binding when only the active generation stops', () => {
    const sessionId = 'session-stop-keeps-workspace'
    const binding = bindMainProvisionedSessionWorktree({
      sessionId,
      workspace: {
        id: 'session-stop-worktree',
        path: process.cwd(),
        kind: 'worktree',
        sessionId,
      },
    })
    expect(binding).toBeDefined()

    revokeMainSessionRuntimeAuthority(sessionId, 'chat_generation_stopped')

    expect(resolveCurrentMainProvisionedSessionWorktreeBinding(sessionId)).toBe(binding)
    clearMainHbsSessionWorkspaceRootSelection(sessionId)
  })

  it.each(['session_deleted', 'session_trashed', 'worktree_removed'] as const)(
    'retires the private workspace binding when the session lifecycle is %s',
    (reason) => {
      const sessionId = `workspace-${reason}`
      expect(bindMainProvisionedSessionWorktree({
        sessionId,
        workspace: {
          id: `${sessionId}-worktree`,
          path: process.cwd(),
          kind: 'worktree',
          sessionId,
        },
      })).toBeDefined()

      revokeMainSessionRuntimeAuthority(sessionId, reason)

      expect(resolveCurrentMainProvisionedSessionWorktreeBinding(sessionId)).toBeUndefined()
    },
  )

  it('dismisses pending clarifications when all chat generation is stopped', async () => {
    vi.spyOn(console, 'info').mockImplementation(() => undefined)
    const request = {
      id: 'clarification-global-stop',
      source: 'clarify' as const,
      questions: [{
        key: 'choice',
        title: 'Choice',
        prompt: 'Choose one',
        options: [{ id: 'yes', label: 'Yes' }],
        multiSelect: false,
        allowOther: false,
      }],
    }
    let resolveResult!: Parameters<
      typeof pendingClarificationRequests.set
    >[1]['resolve']
    const result = new Promise<Parameters<typeof resolveResult>[0]>((resolve) => {
      resolveResult = resolve
    })
    const detachLifecycleListeners = vi.fn()
    pendingClarificationRequests.set(request.id, {
      win: {
        isDestroyed: () => true,
        webContents: { isDestroyed: () => true },
      } as unknown as import('electron').BrowserWindow,
      sessionId: 'session-global-stop',
      request,
      resolve: resolveResult,
      detachLifecycleListeners,
    })

    handleChatStop()

    await expect(result).resolves.toMatchObject({
      id: request.id,
      status: 'dismissed',
    })
    expect(detachLifecycleListeners).toHaveBeenCalledOnce()
    expect(pendingClarificationRequests.size).toBe(0)
  })

  it('cancels an immediate admitted turn without inventing an assistant history row', async () => {
    const active = dispatchChatToSession({
      sessionId: 'session-immediate-stop',
      content: 'stop before provider preparation',
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      requestId: 'request-immediate-stop',
      emitResponses: true,
    })

    const stopped = handleChatStop('session-immediate-stop')

    await expect(active).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_session_dispatch_cancelled',
    })
    await expect(stopped).resolves.toEqual({ ok: true, historyMutations: [] })
    expect(harness.rawHarnessModelStream).not.toHaveBeenCalled()
    expect(harness.terminalizeInterruptedAssistantTurn).not.toHaveBeenCalled()
  })

  it('cancels promptly while a cold runtime asset assembly continues warming in the background', async () => {
    let releaseAssembly!: () => void
    harness.runtimeAssemblyDispatchGate = new Promise<void>((resolve) => {
      releaseAssembly = resolve
    })
    harness.runtimeAssemblyOverride = {
      agentID: 'cold-assembly-agent',
      promptParts: { persona: '', skills: { content: '', skillCount: 0 }, browserStatus: '' },
      permittedTools: [],
      mcpServerAssets: [],
      capabilityEntries: [],
      systemPromptAppend: '',
      runtimeContextPolicy: normalizeRuntimeContextPolicy(null),
    }
    const active = dispatchChatToSession({
      sessionId: 'session-stop-cold-assembly',
      content: 'stop during cold asset scan',
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      requestId: 'request-stop-cold-assembly',
      emitResponses: true,
    })

    await vi.waitFor(() => expect(harness.runtimeAssemblyDispatchStarted).toHaveBeenCalledOnce())
    const stopped = handleChatStop('session-stop-cold-assembly')
    try {
      await expect(active).resolves.toMatchObject({
        ok: false,
        errorCode: 'chat_session_dispatch_cancelled',
      })
    } finally {
      releaseAssembly()
    }
    await expect(stopped).resolves.toEqual({ ok: true, historyMutations: [] })
    expect(harness.rawHarnessModelStream).not.toHaveBeenCalled()
  })

  it('fails a cold asset refresh once and releases the session for a later dispatch', async () => {
    const refreshError = new Error('asset_worker_unavailable')
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    harness.runtimeAssemblyDispatchError = refreshError
    harness.runtimeAssemblyOverride = {
      agentID: 'asset-refresh-recovery-agent',
      promptParts: { persona: '', skills: { content: '', skillCount: 0 }, browserStatus: '' },
      permittedTools: [],
      mcpServerAssets: [],
      capabilityEntries: [],
      systemPromptAppend: '',
      runtimeContextPolicy: normalizeRuntimeContextPolicy(null),
    }

    await expect(dispatchChatToSession({
      sessionId: 'session-cold-asset-refresh-failure',
      content: 'first attempt',
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      requestId: 'request-cold-asset-refresh-failure',
      emitResponses: false,
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_dispatch_internal_error',
      errorMessage: 'The chat dispatch failed before a terminal result was produced.',
    })
    expect(harness.rawHarnessModelStream).not.toHaveBeenCalled()
    expect(consoleError).toHaveBeenCalledWith(
      '[ChatHandler] Unhandled chat dispatch failure:',
      refreshError,
    )

    harness.runtimeAssemblyDispatchError = null
    harness.rawHarnessModelStream.mockImplementation(() => (async function* () {
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())
    await expect(dispatchChatToSession({
      sessionId: 'session-cold-asset-refresh-failure',
      content: 'second attempt',
      ...coreUserTurn('user-after-cold-asset-refresh-failure', 'second attempt'),
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      requestId: 'request-after-cold-asset-refresh-failure',
      emitResponses: false,
    })).resolves.toMatchObject({ ok: true, completed: true })
    expect(harness.rawHarnessModelStream).toHaveBeenCalledOnce()
    consoleError.mockRestore()
  })

  it('keeps the shared session operation lease until a running Provider turn settles', async () => {
    let releaseProvider!: () => void
    const providerHold = new Promise<void>((resolve) => {
      releaseProvider = resolve
    })
    harness.rawHarnessModelStream.mockImplementation(() => (async function* () {
      await providerHold
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())

    const active = dispatchChatToSession({
      sessionId: 'session-compact-admission',
      content: 'hold this turn open',
      ...coreUserTurn('user-compact-admission', 'hold this turn open'),
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      requestId: 'request-compact-admission',
      emitResponses: false,
    })

    expect(tryAcquireChatSessionOperation({
      sessionId: 'session-compact-admission',
      owner: 'manual_context_compaction',
    })).toEqual({
      ok: false,
      activeOwner: 'chat_dispatch',
    })
    await vi.waitFor(() => {
      expect(harness.rawHarnessModelStream).toHaveBeenCalledOnce()
    })

    releaseProvider()
    await expect(active).resolves.toMatchObject({ ok: true, completed: true })
    const afterSettlement = tryAcquireChatSessionOperation({
      sessionId: 'session-compact-admission',
      owner: 'manual_context_compaction',
    })
    expect(afterSettlement.ok).toBe(true)
    if (afterSettlement.ok) afterSettlement.lease.release()
  })

  it('seeds an unassigned session and lets Core claim it before raw-model sampling', async () => {
    const sessionId = 'session-owner-first-claim'
    harness.rawHarnessModelStream.mockImplementation(() => (async function* () {
      expect(harness.transcriptOwners.get(sessionId)).toBe('core_v1')
      expect(harness.coreSnapshots.get(sessionId)?.turns.at(-1)?.status).toBe('running')
      yield { type: 'done' as const, content: '', finishReason: 'stop' as const }
    })())
    const dispatch = beginChatDispatchToSession({
      sessionId,
      content: 'claim Core with first user',
      ...coreUserTurn('user-owner-first-claim', 'claim Core with first user'),
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      emitResponses: false,
    })

    await expect(dispatch.admission).resolves.toEqual({ ok: true })
    await expect(dispatch.completion).resolves.toMatchObject({ ok: true, completed: true })
    expect(harness.ensureSessionExists).toHaveBeenCalledWith(expect.objectContaining({
      id: sessionId,
      hbsHarnessCoreSessionProfileSeed: 'core_v1',
      harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
    }))
    expect(harness.transcriptOwners.get(sessionId)).toBe('core_v1')
    expect(harness.coreSnapshots.get(sessionId)?.turns.at(-1)?.status).toBe('completed')
    expect(harness.rawHarnessModelStream).toHaveBeenCalledOnce()
    expect(harness.legacyProviderSendRoutedMessage).not.toHaveBeenCalled()
    expect(harness.admitCanonicalUserTurn).not.toHaveBeenCalled()
    expect(harness.commitCanonicalAssistantTurnTerminal).not.toHaveBeenCalled()
  })

  it('reuses an existing Core user after its claim crosses the dispatch queue', async () => {
    const sessionId = 'session-core-existing-user-replay'
    const userMessageId = 'user-core-existing-replay'
    const modelContent = '[authoritative context]\nvisible replay prompt'
    harness.transcriptOwners.set(sessionId, 'core_v1')
    harness.coreSnapshots.set(sessionId, {
      schemaVersion: 1,
      id: sessionId,
      revision: 0,
      createdAt: 10,
      updatedAt: 10,
      messages: [{
        id: userMessageId,
        role: 'user',
        content: [{ type: 'text', text: modelContent }],
        createdAt: 10,
      }],
      turns: [],
      contextCheckpoints: [],
    })
    harness.getMessages.mockReturnValue([{
      id: userMessageId,
      sessionId,
      role: 'user',
      content: 'visible replay prompt',
      timestamp: 10,
      historySequence: 1,
      isComplete: true,
    }])
    harness.rawHarnessModelStream.mockImplementation((params: DirectModelChatParams) => (
      async function* () {
        expect(params.messages.at(-1)).toMatchObject({
          role: 'user',
          content: modelContent,
        })
        yield { type: 'text' as const, content: 'regenerated answer' }
        yield { type: 'done' as const, content: '', finishReason: 'stop' as const }
      }
    )())

    const dispatch = beginChatDispatchToSession({
      sessionId,
      content: modelContent,
      rawUserContent: 'visible replay prompt',
      userMessageId,
      rendererUserTurnClaim: 'existing',
      allowedTools: [],
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      requestId: 'request-core-existing-replay',
      emitResponses: false,
    })

    await expect(dispatch.admission).resolves.toEqual({ ok: true })
    await expect(dispatch.completion).resolves.toMatchObject({ ok: true, completed: true })
    const snapshot = harness.coreSnapshots.get(sessionId)
    expect(snapshot?.messages.filter((message) => message.id === userMessageId)).toHaveLength(1)
    expect(snapshot?.messages.map((message) => message.role)).toEqual(['user', 'assistant'])
    expect(snapshot?.turns.at(-1)?.status).toBe('completed')
  })

  it('fails a malformed transcript owner closed before transcript or Provider side effects', async () => {
    harness.transcriptOwners.set('session-malformed-owner', 'malformed')
    const userTurnAdmission = normalizedUserTurn(
      'user-malformed-owner',
      'malformed owner metadata',
    )

    const dispatch = beginChatDispatchToSession({
      sessionId: 'session-malformed-owner',
      content: 'malformed owner metadata',
      rawUserContent: 'malformed owner metadata',
      userMessageId: userTurnAdmission.messageId,
      userTurnAdmission,
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      emitResponses: false,
    })

    await expect(dispatch.admission).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_session_transcript_owner_unavailable',
    })
    await expect(dispatch.completion).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_session_transcript_owner_unavailable',
    })
    expect(harness.admitCanonicalUserTurn).not.toHaveBeenCalled()
    expect(harness.rawHarnessModelStream).not.toHaveBeenCalled()
    expect(harness.commitCanonicalAssistantTurnTerminal).not.toHaveBeenCalled()
    expect(harness.terminalizeInterruptedAssistantTurn).not.toHaveBeenCalled()
  })

  it('commits only Main-resolved assistant route identity', async () => {
    harness.rawHarnessModelStream.mockImplementation(() => (async function* () {
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())
    const userTurnAdmission = normalizedUserTurn('user-main-route', 'canonical route')

    await expect(dispatchChatToSession({
      sessionId: 'session-main-route',
      content: 'canonical route',
      ...coreUserTurn(userTurnAdmission.messageId, 'canonical route'),
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      modelLabel: 'Renderer Controlled Model',
      providerLabel: 'Renderer Controlled Provider',
      emitResponses: false,
    })).resolves.toMatchObject({ ok: true, completed: true })

    const snapshot = harness.coreSnapshots.get('session-main-route')
    const assistant = snapshot?.messages.find((message) => message.role === 'assistant')
    expect(assistant?.metadata).toMatchObject({
      hbsPresentationV1: {
        backendType: 'native_agent',
        modelId: 'gpt-5.6',
        modelLabel: 'gpt-5.6',
        providerLabel: 'Configured OpenAI Codex',
      },
    })
    expect(harness.commitCanonicalAssistantTurnTerminal).not.toHaveBeenCalled()
  })

  it('rejects an early routing error without inventing an attributed terminal row', async () => {
    const userTurnAdmission = normalizedUserTurn('user-invalid-route', 'invalid route')

    await expect(dispatchChatToSession({
      sessionId: 'session-invalid-route',
      content: 'invalid route',
      rawUserContent: 'invalid route',
      userMessageId: userTurnAdmission.messageId,
      userTurnAdmission,
      backendType: 'native_agent',
      model: 'renderer-invented-model',
      modelLabel: 'Renderer Controlled Model',
      providerLabel: 'Renderer Controlled Provider',
      emitResponses: false,
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_dispatch_invalid_request',
    })

    expect(harness.admitCanonicalUserTurn).not.toHaveBeenCalled()
    expect(harness.rawHarnessModelStream).not.toHaveBeenCalled()
    expect(harness.commitCanonicalAssistantTurnTerminal).not.toHaveBeenCalled()
  })

  it.each(['claude_code', 'codex', 'grok_build'] as const)(
    'rejects the %s external Agent before main-chat transcript admission',
    async (backendType) => {
      await expect(dispatchChatToSession({
        sessionId: `session-external-agent-${backendType}`,
        content: 'must not enter HBS chat',
        backendType,
        requestId: `request-external-agent-${backendType}`,
        emitResponses: false,
      })).resolves.toMatchObject({
        ok: false,
        errorCode: 'chat_dispatch_direct_model_required',
      })

      expect(harness.admitCanonicalUserTurn).not.toHaveBeenCalled()
      expect(harness.rawHarnessModelStream).not.toHaveBeenCalled()
      expect(harness.commitCanonicalAssistantTurnTerminal).not.toHaveBeenCalled()
    },
  )

  it('rejects a persisted external Agent route before main-chat transcript admission', async () => {
    harness.sessionMetadata = buildSessionExecutionRouteMetadata({
      backendType: 'codex',
      model: 'gpt-5.6-codex',
    })!

    await expect(dispatchChatToSession({
      sessionId: 'session-persisted-external-agent',
      content: 'must not restore the legacy Agent route',
      requestId: 'request-persisted-external-agent',
      emitResponses: false,
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_dispatch_direct_model_required',
    })

    expect(harness.admitCanonicalUserTurn).not.toHaveBeenCalled()
    expect(harness.rawHarnessModelStream).not.toHaveBeenCalled()
    expect(harness.commitCanonicalAssistantTurnTerminal).not.toHaveBeenCalled()
  })

  it('continues after Renderer hydration fails for a Core-durable user turn', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const send = vi.fn((_channel: string, message: { type?: string }) => {
      if (message?.type === 'session_history_commit') {
        throw new Error('renderer was destroyed between checks')
      }
    })
    initializeChatRuntime(() => ({
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send,
      },
    } as unknown as import('electron').BrowserWindow))
    harness.rawHarnessModelStream.mockImplementation(() => (async function* () {
      expect(harness.coreSnapshots.get('session-renderer-race')?.turns.at(-1)?.status)
        .toBe('running')
      harness.order.push('provider')
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())
    const admission = normalizedUserTurn('user-renderer-race', 'durable before notify')

    const dispatch = beginChatDispatchToSession({
      sessionId: 'session-renderer-race',
      content: 'durable before notify',
      rawUserContent: 'durable before notify',
      userMessageId: 'user-renderer-race',
      rendererUserTurnClaim: 'new',
      userTurnAdmission: admission,
      allowedTools: [],
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      requestId: 'request-renderer-race',
      emitResponses: true,
    })

    await expect(dispatch.admission).resolves.toEqual({ ok: true })
    await expect(dispatch.completion).resolves.toMatchObject({ ok: true, completed: true })
    expect(harness.order).toEqual(['provider'])
    expect(harness.admitCanonicalUserTurn).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith(
      '[ChatHandler] Failed to emit chat_user_admission history commit:',
      expect.any(Error),
    )
  })

  it('fails closed and cancels the queued generation when Core terminal projection fails', async () => {
    let releaseProvider!: () => void
    const providerHold = new Promise<void>((resolve) => { releaseProvider = resolve })
    harness.rawHarnessModelStream.mockImplementation(() => (async function* () {
      await providerHold
      yield { type: 'done' as const, content: '', finishReason: 'stop' as const }
    })())
    harness.coreTerminalReadError = new Error('synthetic Core terminal projection failure')
    const activeAdmission = normalizedUserTurn('user-terminal-failure', 'active turn')
    const queuedAdmission = normalizedUserTurn('user-after-terminal-failure', 'queued turn')

    const active = beginChatDispatchToSession({
      sessionId: 'session-terminal-failure',
      content: 'active turn',
      rawUserContent: 'active turn',
      userMessageId: activeAdmission.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: activeAdmission,
      allowedTools: [],
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      emitResponses: false,
    })
    await expect(active.admission).resolves.toEqual({ ok: true })
    const queued = beginChatDispatchToSession({
      sessionId: 'session-terminal-failure',
      content: 'queued turn',
      rawUserContent: 'queued turn',
      userMessageId: queuedAdmission.messageId,
      rendererUserTurnClaim: 'new',
      userTurnAdmission: queuedAdmission,
      allowedTools: [],
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      emitResponses: false,
    })

    releaseProvider()

    await expect(active.completion).resolves.toMatchObject({
      ok: false,
      errorCode: 'assistant_turn_terminal_commit_failed',
    })
    await expect(queued.admission).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_session_dispatch_cancelled',
    })
    await expect(queued.completion).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_session_dispatch_cancelled',
    })
    expect(harness.rawHarnessModelStream).toHaveBeenCalledOnce()
    expect(harness.commitCanonicalAssistantTurnTerminal).not.toHaveBeenCalled()
  })

  it('binds replay identity to the Main admission digest', async () => {
    let releaseProvider!: () => void
    const providerHold = new Promise<void>((resolve) => { releaseProvider = resolve })
    harness.rawHarnessModelStream.mockImplementation(() => (async function* () {
      await providerHold
      yield { type: 'done', content: '', finishReason: 'stop' }
    })())
    const admission = normalizedUserTurn('user-digest-bound', 'digest-bound content')
    const params = {
      sessionId: 'session-digest-bound',
      content: 'digest-bound content',
      rawUserContent: 'digest-bound content',
      userMessageId: 'user-digest-bound',
      rendererUserTurnClaim: 'new' as const,
      backendType: 'native_agent' as const,
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      requestId: 'request-digest-bound',
      allowedTools: [],
      emitResponses: false,
    }
    const active = beginChatDispatchToSession({
      ...params,
      userTurnAdmission: admission,
    })
    await vi.waitFor(() => expect(harness.rawHarnessModelStream).toHaveBeenCalledOnce())

    const divergent = beginChatDispatchToSession({
      ...params,
      userTurnAdmission: {
        ...admission,
        admissionDigest: 'sha256:forced-different-digest' as typeof admission.admissionDigest,
      },
    })

    await expect(divergent.admission).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_session_dispatch_replay_diverged',
    })
    expect(harness.admitCanonicalUserTurn).not.toHaveBeenCalled()
    releaseProvider()
    await expect(active.completion).resolves.toMatchObject({ ok: true })
  })

  it('rejects chat admission while manual context compaction owns the session lease', async () => {
    const compaction = tryAcquireChatSessionOperation({
      sessionId: 'session-manual-compaction',
      owner: 'manual_context_compaction',
    })
    expect(compaction.ok).toBe(true)
    if (!compaction.ok) throw new Error('failed to arrange manual compaction admission')

    try {
      await expect(dispatchChatToSession({
        sessionId: 'session-manual-compaction',
        content: 'must not overlap compaction',
        backendType: 'native_agent',
        apiProvider: 'openai-codex',
        model: 'gpt-5.6',
        requestId: 'request-during-manual-compaction',
        emitResponses: false,
      })).resolves.toMatchObject({
        ok: false,
        errorCode: 'chat_session_dispatch_in_progress',
        errorMessage: 'Manual context compaction is already active for this session.',
      })
      expect(harness.rawHarnessModelStream).not.toHaveBeenCalled()
    } finally {
      compaction.lease.release()
    }
  })

  it('keeps approval-policy interruptions on their owning turn and preserves queued user work', async () => {
    let started!: () => void
    const waiting = new Promise<void>(resolve => { started = resolve })
    harness.rawHarnessModelStream.mockImplementationOnce((params: { signal?: AbortSignal }) => (
      async function* () {
        yield { type: 'text' as const, content: 'work before policy interruption' }
        started()
        await new Promise<void>(resolve => params.signal?.addEventListener('abort', () => resolve(), { once: true }))
        yield { type: 'done' as const, content: '', finishReason: 'stop' as const }
      }
    )())
    const sessionId = 'session-reviewer-interruption'
    const active = dispatchChatToSession({
      sessionId, content: 'active policy turn', ...coreUserTurn('reviewer-active-user', 'active policy turn'),
      backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-5.6',
      requestId: 'reviewer-active-request', emitResponses: false,
    })
    await waiting
    const turnId = harness.coreSnapshots.get(sessionId)!.turns[0]!.id
    const reasonCode = 'hbs_command_approval_reviewer_circuit_open' as const
    expect(harness.interruptReviewerTurn).toBeTypeOf('function')
    harness.interruptReviewerTurn!({ sessionId, turnId: 'a-retired-turn', reasonCode })
    expect(harness.coreSnapshots.get(sessionId)!.turns[0]!.status).toBe('running')
    const queued = dispatchChatToSession({
      sessionId, content: 'next user request', ...coreUserTurn('reviewer-next-user', 'next user request'),
      backendType: 'native_agent', apiProvider: 'openai-codex', model: 'gpt-5.6',
      requestId: 'reviewer-next-request', emitResponses: false,
    })
    harness.interruptReviewerTurn!({ sessionId, turnId, reasonCode })
    await expect(active).resolves.toMatchObject({
      ok: false, errorCode: reasonCode,
      assistantResponseText: 'work before policy interruption',
    })
    await expect(queued).resolves.toMatchObject({ ok: true, completed: true })
    expect(harness.coreSnapshots.get(sessionId)!.turns.map(turn => ({ status: turn.status, code: turn.error?.code })))
      .toEqual([{ status: 'failed', code: reasonCode }, { status: 'completed', code: undefined }])
    expect(harness.stopProviderSession).not.toHaveBeenCalled()
    expect(harness.terminalizeInterruptedAssistantTurn).not.toHaveBeenCalled()
  })

  it('terminalizes the exact active assistant, cancels its queued follow-up, and is repeat-safe', async () => {
    const send = vi.fn()
    initializeChatRuntime(() => ({
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send,
      },
    } as unknown as import('electron').BrowserWindow))
    let streamWaiting!: () => void
    const waiting = new Promise<void>((resolve) => {
      streamWaiting = resolve
    })
    harness.rawHarnessModelStream.mockImplementation((params: { signal?: AbortSignal }) => (
      async function* () {
        yield { type: 'text' as const, content: 'durable partial text' }
        streamWaiting()
        await new Promise<void>((resolve) => {
          params.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        yield { type: 'done' as const, content: '' as const, finishReason: 'stop' as const }
      }
    )())
    const active = dispatchChatToSession({
      sessionId: 'session-stop',
      content: 'active turn',
      ...coreUserTurn('user-stop', 'active turn'),
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      requestId: 'request-stop',
      emitResponses: true,
    })
    await waiting
    const queued = dispatchChatToSession({
      sessionId: 'session-stop',
      content: 'queued turn',
      ...coreUserTurn('user-queued-stop', 'queued turn'),
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      requestId: 'request-queued-stop',
      emitResponses: true,
    })

    const stopped = handleChatStop('session-stop')

    await expect(active).resolves.toMatchObject({
      ok: false,
      errorCode: 'user_cancelled',
      assistantResponseText: 'durable partial text',
    })
    await expect(queued).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_session_dispatch_cancelled',
    })
    const stopResult = await stopped
    expect(stopResult.historyMutations).toHaveLength(1)
    expect(harness.terminalizeInterruptedAssistantTurn).not.toHaveBeenCalled()
    expect(harness.commitCanonicalAssistantTurnTerminal).not.toHaveBeenCalled()
    expect(harness.coreSnapshots.get('session-stop')?.turns).toHaveLength(1)
    expect(harness.coreSnapshots.get('session-stop')?.turns[0]?.status).toBe('cancelled')
    expect(harness.rawHarnessModelStream).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      type: 'session_history_commit',
      source: 'chat_stop',
      sessionId: 'session-stop',
      session: expect.objectContaining({
        id: 'session-stop',
        title: 'Core session',
        messageCount: 2,
      }),
    }))

    await expect(handleChatStop('session-stop')).resolves.toEqual({
      ok: true,
      historyMutations: [],
    })
    expect(harness.terminalizeInterruptedAssistantTurn).not.toHaveBeenCalled()
  })

  it('retains one identified follow-up past 30 seconds and starts it after the active turn settles', async () => {
    let releaseActive!: () => void
    const activeHold = new Promise<void>((resolve) => {
      releaseActive = resolve
    })
    let providerCallIndex = 0
    let concurrentProviderCalls = 0
    let maxConcurrentProviderCalls = 0
    harness.rawHarnessModelStream.mockImplementation(() => {
      const callIndex = providerCallIndex
      providerCallIndex += 1
      return (async function* () {
        concurrentProviderCalls += 1
        maxConcurrentProviderCalls = Math.max(maxConcurrentProviderCalls, concurrentProviderCalls)
        try {
          if (callIndex === 0) await activeHold
          yield { type: 'done', content: '', finishReason: 'stop' }
        } finally {
          concurrentProviderCalls -= 1
        }
      })()
    })

    const active = dispatchChatToSession({
      sessionId: 'session-dispatch-wait',
      content: 'active turn',
      ...coreUserTurn('user-dispatch-wait-active', 'active turn'),
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      requestId: 'request-active',
      emitResponses: false,
    })
    await vi.waitFor(() => {
      expect(harness.rawHarnessModelStream).toHaveBeenCalledTimes(1)
    })

    let queuedSettled = false
    let queued!: ReturnType<typeof dispatchChatToSession>
    try {
      vi.useFakeTimers()
      queued = dispatchChatToSession({
        sessionId: 'session-dispatch-wait',
        content: 'queued turn',
        ...coreUserTurn('user-dispatch-wait-queued', 'queued turn'),
        backendType: 'native_agent',
        apiProvider: 'openai-codex',
        model: 'gpt-5.6',
        requestId: 'request-queued',
        emitResponses: false,
      }).finally(() => {
        queuedSettled = true
      })

      await vi.advanceTimersByTimeAsync(30_001)
      expect(queuedSettled).toBe(false)
      expect(harness.rawHarnessModelStream).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
      releaseActive()
    }

    await expect(active).resolves.toMatchObject({ ok: true, completed: true })
    await expect(queued).resolves.toMatchObject({ ok: true, completed: true })
    expect(harness.rawHarnessModelStream).toHaveBeenCalledTimes(2)
    expect(maxConcurrentProviderCalls).toBe(1)
  })

  it('promotes multiple queued user turns in order and commits each on admission', async () => {
    let releaseActive!: () => void
    const activeHold = new Promise<void>((resolve) => { releaseActive = resolve })
    let providerCall = 0
    harness.rawHarnessModelStream.mockImplementation(() => {
      const current = providerCall
      providerCall += 1
      return (async function* () {
        harness.order.push(`provider:${current}`)
        if (current === 0) await activeHold
        yield { type: 'done', content: '', finishReason: 'stop' }
      })()
    })
    const active = beginChatDispatchToSession({
      sessionId: 'session-queued-user-admission',
      content: 'active',
      ...coreUserTurn('user-active-admission', 'active'),
      requestId: 'request-active-user-admission',
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      emitResponses: false,
    })
    await vi.waitFor(() => expect(harness.rawHarnessModelStream).toHaveBeenCalledOnce())

    const queued = beginChatDispatchToSession({
      sessionId: 'session-queued-user-admission',
      content: 'queued',
      ...coreUserTurn('user-queued-admission', 'queued'),
      requestId: 'request-queued-user-admission',
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      emitResponses: false,
    })
    const next = beginChatDispatchToSession({
      sessionId: 'session-queued-user-admission',
      content: 'next',
      ...coreUserTurn('user-next-admission', 'next'),
      requestId: 'request-next-user-admission',
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      emitResponses: false,
    })
    let admitted = false
    void queued.admission.then(() => { admitted = true })
    await Promise.resolve()
    expect(admitted).toBe(false)
    expect(harness.admitCanonicalUserTurn).not.toHaveBeenCalled()
    expect(harness.coreSnapshots.get('session-queued-user-admission')?.turns).toHaveLength(1)

    releaseActive()
    await expect(active.completion).resolves.toMatchObject({ ok: true })
    await expect(queued.admission).resolves.toEqual({ ok: true })
    await expect(queued.completion).resolves.toMatchObject({ ok: true })
    await expect(next.admission).resolves.toEqual({ ok: true })
    await expect(next.completion).resolves.toMatchObject({ ok: true })
    expect(harness.order).toEqual(['provider:0', 'provider:1', 'provider:2'])
    expect(harness.coreSnapshots.get('session-queued-user-admission')?.turns.map(turn => turn.inputMessageId))
      .toEqual(['user-active-admission', 'user-queued-admission', 'user-next-admission'])
  })

  it('cancels a queued user turn without committing transcript bytes', async () => {
    harness.rawHarnessModelStream.mockImplementation((params: { signal?: AbortSignal }) => (
      async function* () {
        await new Promise<void>((resolve) => {
          params.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        yield { type: 'done', content: '', finishReason: 'stop' }
      }
    )())
    const active = beginChatDispatchToSession({
      sessionId: 'session-cancel-queued-admission',
      content: 'active',
      ...coreUserTurn('user-active-cancel-admission', 'active'),
      requestId: 'request-active-cancel-admission',
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      emitResponses: false,
    })
    await vi.waitFor(() => expect(harness.rawHarnessModelStream).toHaveBeenCalledOnce())
    const queued = beginChatDispatchToSession({
      sessionId: 'session-cancel-queued-admission',
      content: 'never commit',
      ...coreUserTurn('user-cancelled-queued', 'never commit'),
      requestId: 'request-cancelled-queued',
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-5.6',
      emitResponses: false,
    })

    const stopped = handleChatStop('session-cancel-queued-admission')
    await expect(queued.admission).resolves.toMatchObject({
      ok: false,
      errorCode: 'chat_session_dispatch_cancelled',
    })
    await expect(queued.completion).resolves.toMatchObject({ ok: false })
    await expect(active.completion).resolves.toMatchObject({ ok: false })
    await stopped
    expect(harness.admitCanonicalUserTurn).not.toHaveBeenCalled()
    expect(harness.coreSnapshots.get('session-cancel-queued-admission')?.turns).toHaveLength(1)
  })

  // 托管搜索只能消费编译后的本轮许可：调用方显式清单和 Agent permittedTools 裁掉 web_search
  // 时，Core 请求不得再带 hosted search；许可在时按偏好选路。Brave 在这些用例里都未配置。
  describe('hosted web search follows the compiled turn permission', () => {
    const webSearchCapability = createBuiltinCapability('web_search')

    function useResponsesRoute(
      route: { providerName: string; provider: string; baseUrl: string; model: string },
      execution: 'auto' | 'provider',
    ) {
      harness.hostedSessionInstanceAvailable = true
      harness.sessionMetadata.webSearchExecution = execution
      installHbsTrustedPermissionProfileCatalog({ status: 'ready', snapshot: DEFAULT_HBS_TRUSTED_PERMISSION_PROFILE_CATALOG_SNAPSHOT })
      harness.getProviderName.mockReturnValue(route.providerName)
      vi.mocked(resolveApiProviderConfig).mockReturnValue({
        provider: route.provider,
        apiKey: 'test-only-provider-key',
        baseUrl: route.baseUrl,
        model: route.model,
        maxTokens: 4_096,
      } as never)
      vi.mocked(loadConfig).mockReturnValue({
        activeMode: 'api',
        providers: {},
        runtimeContextPolicy: null,
        webSearchSettings: { activeProviderId: 'disabled', providerConfigs: [], execution },
      } as never)
      harness.rawHarnessModelStream.mockImplementation(() => (async function* () {
        yield { type: 'done', content: '', finishReason: 'stop' }
      })())
    }

    const xaiRoute = { providerName: 'xai-responses', provider: 'xai', baseUrl: 'https://api.x.ai/v1', model: 'grok-4.6' }

    function assembly(permittedTools: string[]) {
      harness.runtimeAssemblyOverride = {
        agentID: 'hosted-search-agent',
        promptParts: { persona: '', skills: { content: '', skillCount: 0 }, browserStatus: '' },
        permittedTools,
        mcpServerAssets: [],
        capabilityEntries: [webSearchCapability],
        systemPromptAppend: '',
        runtimeContextPolicy: normalizeRuntimeContextPolicy(null),
      }
    }

    async function dispatchOnce(sessionId: string, turn: Record<string, unknown>) {
      const result = await dispatchChatToSession({
        sessionId,
        content: 'what changed this week',
        ...coreUserTurn(`${sessionId}-user`, 'what changed this week'),
        backendType: 'native_agent',
        emitResponses: false,
        ...turn,
      } as Parameters<typeof dispatchChatToSession>[0])
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, completed: true })
      expect(harness.rawHarnessModelRequest).toHaveBeenCalledOnce()
      return harness.rawHarnessModelRequest.mock.calls[0]![0] as { hostedTools?: unknown; reasoning?: unknown }
    }

    afterEach(() => {
      harness.getProviderName.mockReset()
      vi.mocked(resolveApiProviderConfig).mockReset()
      vi.mocked(loadConfig).mockReset()
    })

    it('declares no hosted search when the caller passes an explicit empty allowlist', async () => {
      useResponsesRoute(xaiRoute, 'provider')
      assembly(['web_search'])
      const request = await dispatchOnce('session-hosted-search-explicit-empty', {
        apiProvider: 'xai', model: 'grok-4.6', allowedTools: [],
      })
      expect(request.hostedTools).toBeUndefined()
    })

    it('declares no hosted search when the Agent profile does not permit web_search', async () => {
      useResponsesRoute(xaiRoute, 'provider')
      assembly(['file_read'])
      const { allowedTools: _callerAllowlist, ...profileTurn } = coreUserTurn('session-hosted-search-profile-user', 'what changed this week')
      const request = await dispatchOnce('session-hosted-search-profile', {
        ...profileTurn, apiProvider: 'xai', model: 'grok-4.6', allowedTools: undefined,
      })
      expect(request.hostedTools).toBeUndefined()
    })

    it('declares hosted search for the permitted logical tool and drops the Host web_search registration', async () => {
      useResponsesRoute(xaiRoute, 'provider')
      assembly([])
      const request = await dispatchOnce('session-hosted-search-permitted', {
        apiProvider: 'xai', model: 'grok-4.6', allowedTools: ['web_search'],
      })
      expect(request.hostedTools).toEqual([{ capability: 'web.search', profileId: 'xai-responses:web_search' }])
      expect(vi.mocked(resolveProviderHostedToolCandidate).mock.calls.at(-1)?.[0]).toMatchObject({
        protocol: 'openai-responses', provider: 'xai', endpoint: 'https://api.x.ai/v1', model: 'grok-4.6', capability: 'web.search',
      })
    })

    it('uses authorized Provider search in auto mode without a local workspace or Brave', async () => {
      useResponsesRoute(xaiRoute, 'auto')
      assembly([])
      const request = await dispatchOnce('session-hosted-search-auto-deferred', {
        apiProvider: 'xai', model: 'grok-4.6', allowedTools: ['web_search'],
      })
      expect(request.hostedTools).toEqual([{ capability: 'web.search', profileId: 'xai-responses:web_search' }])
    })

    it('resolves OpenAI evidence with the reasoning effort the request will carry', async () => {
      useResponsesRoute({ providerName: 'openai-responses', provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5' }, 'provider')
      assembly([])
      const request = await dispatchOnce('session-hosted-search-openai-reasoning', {
        apiProvider: 'openai', model: 'gpt-5', allowedTools: ['web_search'], thinkingTier: 'high',
      })
      expect(request.reasoning).toMatchObject({ enabled: true, effort: 'high' })
      expect(request.hostedTools).toEqual([{ capability: 'web.search', profileId: 'openai-responses:web_search' }])
      expect(vi.mocked(resolveProviderHostedToolCandidate).mock.calls.at(-1)?.[0]).toMatchObject({
        provider: 'openai', model: 'gpt-5', reasoningEffort: 'high',
      })
    })
    it('keeps an explicit attempt on an unknown custom endpoint and records unverified compatibility for display', async () => {
      useResponsesRoute({ providerName: 'openai-responses', provider: 'openai', baseUrl: 'https://compatible.example/v1', model: 'future-model' }, 'provider')
      assembly([])
      const sessionId = 'session-hosted-unverified'
      const request = await dispatchOnce(sessionId, { apiProvider: 'openai', model: 'future-model', allowedTools: ['web_search'] })
      expect(request.hostedTools).toEqual([{ capability: 'web.search', profileId: 'openai-responses:web_search' }])
      const metadata = readHbsHarnessCoreProviderMessageMetadata(harness.coreSnapshots.get(sessionId)?.messages.at(-1)?.metadata)
      expect(metadata?.providerHostedSearchAuthorization).toMatchObject({ compatibility: 'unknown', queryReview: 'provider-delegated' })
    })
  })
})
