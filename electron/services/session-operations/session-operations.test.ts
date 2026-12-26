// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { HarnessSessionSnapshot } from '@hongbaoshu/harness-core'
import {
  createRuntimeTurnCheckpoint,
  createRuntimeTurnCheckpointHistoryEntry,
  RUNTIME_TURN_CHECKPOINT_HISTORY_VERSION,
} from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'
import type { ResolvedToolExecutionPath, ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const storage = vi.hoisted(() => ({ root: '' }))

vi.mock('../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => storage.root,
}))

import type { AgentTaskService } from '../harness/agents/agent-task-service'
import { StageWorkflowService } from '../harness/agents/stage-workflow-service'
import type { ContextCompactionSegment } from '../harness/compaction/context-compaction'
import { appendContextCompactionSegment, loadContextCompactionLedger } from '../harness/compaction/context-compaction-store'
import {
  getRuntimeTurnCheckpointHistoryPath,
  getRuntimeTurnCheckpointPath,
  saveRuntimeTurnCheckpointFile,
  saveRuntimeTurnCheckpointHistoryLedger,
} from '../harness/sessions/runtime-turn-checkpoint-store'
import { AgentTaskStore } from '../persistence/database/agent-task-store'
import {
  closeDatabase,
  createSession,
  createSessionOnly,
  getDb,
  getSessionById,
} from '../persistence/database/app-database'
import {
  HBS_HARNESS_CORE_STORAGE_OPERATION_CONFLICT_ERROR,
  HbsHarnessStorage,
} from '../persistence/database/hbs-harness-storage'
import { appendLegacySessionHistoryForTest } from '../persistence/database/test-support/legacy-session-history-test-fixtures'
import { StageWorkflowStore } from '../persistence/database/stage-workflow-store'
import {
  getMainSessionRuntimeAuthorityGeneration,
  registerMainSessionRuntimeAuthorityRevoker,
} from '../persistence/session-runtime-authority-lifecycle'
import * as providerNeutralCommandExecutor from '../tools/runtime-command/provider-neutral-command-executor'
import { finishHumanDecision, presentHumanDecision } from '../tools/permissions/protected-input-interlock'
import { registerManagedTaskService, resetManagedTaskServicesForTests } from '../tools/runtime-command/managed-task-service-registry'
import {
  admitRuntimeCommandTask, patchRuntimeCommandTask, resetRuntimeCommandTasksForTests, upsertRuntimeCommandTask,
} from '../tools/runtime-command/runtime-command-task-registry'
import { readAppShutdownActivity, registerAppShutdownActivity } from '../config/app-shutdown-activity'
import { moveSessionToTrash } from '../trash/trash-service'
import {
  installWorkspaceSidecarAuthorityHost,
  type WorkspaceSidecarAuthorityHost,
} from '../workspace/sidecars/workspace-sidecar-authority-port'
import { ComposerDraftCloseCoordinator } from './composer-draft-close-coordinator'
import {
  getActiveMainSessionOperationOwner,
  getActiveMainSessionRetryAt,
  subscribeMainSessionOperationChanges,
  tryAcquireMainSessionOperation,
  type MainSessionOperationLease,
} from './main-session-operation-admission'
import {
  abortEmptyProvisionalSessionCompletely,
  deleteSessionCompletely,
  deleteSessionsCompletely,
  subscribeSessionPermanentDeletion,
} from './session-deletion'
import * as sessionExternalDerivedDataLifecycle from './session-external-derived-data-lifecycle'

const COMMAND_A = 'runtime-command-11111111-1111-4111-8111-111111111111'
const COMMAND_B = 'runtime-command-22222222-2222-4222-8222-222222222222'
const COMMAND_C = 'runtime-command-33333333-3333-4333-8333-333333333333'
const EXECUTION_A = 'runtime-execution-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const EXECUTION_B = 'runtime-execution-bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const EXECUTION_C = 'runtime-execution-cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function normalizePath(value: string): string {
  const resolved = path.resolve(value).replace(/[\\/]+$/g, '')
  return process.platform === 'win32' ? resolved.toLocaleLowerCase('en-US') : resolved
}

function createContext(workspaceRoot: string): ToolExecutionContext {
  return { workspaceRoot } as ToolExecutionContext
}

function resolvePath(context: ToolExecutionContext, requestedPath: string): ResolvedToolExecutionPath {
  const workspaceRoot = path.resolve(context.workspaceRoot ?? '')
  const absolutePath = path.resolve(requestedPath)
  const relativePath = path.relative(workspaceRoot, absolutePath).replace(/\\/g, '/') || '.'
  return {
    relativePath,
    absolutePath,
    insideWorkspace: relativePath === '.' || (!relativePath.startsWith('../') && relativePath !== '..'),
    scopeRoot: workspaceRoot,
    scopeRelativePath: relativePath,
    displayPath: relativePath,
  }
}

function createHost(): WorkspaceSidecarAuthorityHost {
  return {
    createReadContext: createContext,
    resolveHostWorkspaceWriteContext: createContext,
    resolvePath: (context, requestedPath) => resolvePath(context, requestedPath),
    revalidateMutationPath: (context, resolvedPath) => resolvePath(context, resolvedPath.absolutePath),
    normalizePathForComparison: normalizePath,
  }
}

function createHistorySession(sessionId: string, workspaceRoot: string): void {
  createSession({
    id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1,
    metadata: { preferredProjectPath: workspaceRoot },
  })
  appendLegacySessionHistoryForTest(sessionId, [{
    id: `${sessionId}-message`, sessionId, role: 'user', content: sessionId, timestamp: 2, isComplete: true,
  }])
}

function createCoreSession(sessionId: string, workspaceRoot: string): void {
  createSession({
    id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1,
    metadata: { preferredProjectPath: workspaceRoot }, harnessSessionTranscriptOwnerSeed: 'core_v1',
  })
}

function createUnassignedSession(sessionId: string, workspaceRoot: string): void {
  createSession({
    id: sessionId, title: sessionId, createdAt: 1, updatedAt: 1,
    metadata: { preferredProjectPath: workspaceRoot }, harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
  })
}

function emptyCoreSnapshot(sessionId: string): HarnessSessionSnapshot {
  return { schemaVersion: 1, id: sessionId, revision: 0, createdAt: 1, updatedAt: 1, messages: [], turns: [], contextCheckpoints: [] }
}

function runningCoreSnapshot(sessionId: string): HarnessSessionSnapshot {
  return {
    schemaVersion: 1, id: sessionId, revision: 0, createdAt: 1, updatedAt: 2, modelId: 'model-1',
    messages: [{ id: `${sessionId}-user`, role: 'user', content: [{ type: 'text', text: 'Still running.' }], createdAt: 2 }],
    turns: [{ id: `${sessionId}-turn`, status: 'running', startedAt: 2, inputMessageId: `${sessionId}-user`, outputMessageIds: [], runtimeId: 'runtime-1', modelId: 'model-1' }],
    contextCheckpoints: [],
  }
}

function ensureRuntimeCommandTables(): void {
  getDb().exec(`
    CREATE TABLE runtime_command_aggregates (command_id TEXT PRIMARY KEY, session_id TEXT);
    CREATE TABLE runtime_command_execution_control (command_id TEXT PRIMARY KEY, execution_id TEXT NOT NULL UNIQUE);
  `)
}

function addRuntimeCommand(sessionId: string, commandId: string, executionId: string): void {
  getDb().prepare('INSERT INTO runtime_command_aggregates (command_id, session_id) VALUES (?, ?)').run(commandId, sessionId)
  getDb().prepare('INSERT INTO runtime_command_execution_control (command_id, execution_id) VALUES (?, ?)').run(commandId, executionId)
}

function createExternalFiles(input: {
  sessionId: string
  workspaceRoot: string
  commandId: string
  executionId: string
  localAppDataDir: string
}): Readonly<{ scope: string; evidence: string; receipt: string }> {
  const scope = sessionExternalDerivedDataLifecycle.resolveProviderNeutralCommandTaskScopePathForCleanup({
    appStorageBaseDir: storage.root, sessionId: input.sessionId, workspaceRoot: input.workspaceRoot,
  })
  const evidence = sessionExternalDerivedDataLifecycle.resolveRuntimeCommandEvidencePathForCleanup({
    appStorageBaseDir: storage.root, commandId: input.commandId,
  })
  const receipt = sessionExternalDerivedDataLifecycle.resolveRuntimeCommandReceiptPathForCleanup({
    localAppDataDir: input.localAppDataDir, commandId: input.commandId, executionId: input.executionId,
  })
  fs.mkdirSync(scope, { recursive: true })
  fs.mkdirSync(path.dirname(evidence), { recursive: true })
  fs.mkdirSync(path.dirname(receipt), { recursive: true })
  fs.writeFileSync(path.join(scope, `${input.sessionId}.log`), input.sessionId)
  fs.writeFileSync(evidence, input.sessionId)
  fs.writeFileSync(receipt, input.sessionId)
  return { scope, evidence, receipt }
}

function expectFilesExist(files: Readonly<{ scope: string; evidence: string; receipt: string }>): void {
  expect(fs.existsSync(files.scope)).toBe(true)
  expect(fs.existsSync(files.evidence)).toBe(true)
  expect(fs.existsSync(files.receipt)).toBe(true)
}

function expectFilesDeleted(files: Readonly<{ scope: string; evidence: string; receipt: string }>): void {
  expect(fs.existsSync(files.scope)).toBe(false)
  expect(fs.existsSync(files.evidence)).toBe(false)
  expect(fs.existsSync(files.receipt)).toBe(false)
}

describe('ComposerDraftCloseCoordinator', () => {
  afterEach(() => vi.useRealTimers())

  it('skips a startup page without a composer and waits for the matching live Renderer acknowledgement', async () => {
    const send = vi.fn()
    const coordinator = new ComposerDraftCloseCoordinator(send)
    await coordinator.prepareClose()
    expect(send).not.toHaveBeenCalled()
    coordinator.markReady()
    const pending = coordinator.prepareClose()
    expect(coordinator.prepareClose()).toBe(pending)
    const settled = vi.fn()
    void pending.then(settled)
    coordinator.complete({ requestId: 'stale', ok: true })
    coordinator.complete({ requestId: send.mock.calls[0]![0].requestId, ok: 'true' })
    await Promise.resolve()
    expect(settled).not.toHaveBeenCalled()
    coordinator.complete({ requestId: send.mock.calls[0]![0].requestId, ok: true })
    await pending
    expect(settled).toHaveBeenCalledOnce()
  })

  it('rejects a failed save without losing readiness to retry', async () => {
    const send = vi.fn()
    const coordinator = new ComposerDraftCloseCoordinator(send)
    coordinator.markReady()
    const first = coordinator.prepareClose()
    const failed = expect(first).rejects.toThrow('disk full')
    coordinator.complete({ requestId: send.mock.calls[0]![0].requestId, ok: false, error: 'disk full' })
    await failed
    const second = coordinator.prepareClose()
    expect(send).toHaveBeenCalledTimes(2)
    coordinator.complete({ requestId: send.mock.calls[1]![0].requestId, ok: true })
    await second
  })

  it('does not authorize closing on timeout or on an acknowledgement from a replaced document', async () => {
    vi.useFakeTimers()
    const send = vi.fn()
    const coordinator = new ComposerDraftCloseCoordinator(send)
    coordinator.markReady()
    const first = coordinator.prepareClose()
    const timedOut = expect(first).rejects.toThrow('未响应')
    await vi.advanceTimersByTimeAsync(10_000)
    await timedOut
    const second = coordinator.prepareClose()
    const reset = expect(second).rejects.toThrow('重新加载')
    coordinator.reset()
    coordinator.complete({ requestId: send.mock.calls[1]![0].requestId, ok: true })
    await reset
    await coordinator.prepareClose()
    expect(send).toHaveBeenCalledTimes(2)
  })
})

describe('Main session operation admission', () => {
  const leases: MainSessionOperationLease[] = []

  afterEach(() => {
    for (const lease of leases.splice(0)) lease.release()
  })

  it('notifies the actual lease state once on release and supports unsubscribing', () => {
    const events: unknown[] = []
    const release = subscribeMainSessionOperationChanges((sessionId, owner) => {
      events.push([sessionId, owner, getActiveMainSessionOperationOwner(sessionId)])
    })
    const admission = tryAcquireMainSessionOperation({ sessionId: 'operation-observer', owner: 'manual_context_compaction' })
    if (!admission.ok) throw new Error('Expected lease')
    admission.lease.transition('history_mutation')
    admission.lease.release()
    admission.lease.release()
    release()
    const next = tryAcquireMainSessionOperation({ sessionId: 'operation-observer', owner: 'chat_dispatch' })
    if (next.ok) leases.push(next.lease)
    expect(events).toEqual([
      ['operation-observer', 'manual_context_compaction', 'manual_context_compaction'],
      ['operation-observer', 'history_mutation', 'history_mutation'],
      ['operation-observer', null, null],
    ])
  })

  it('reads a retry deadline only from the current dispatch lease', () => {
    const sessionId = 'retry-deadline'
    let retryAt: number | undefined = 123
    const current = tryAcquireMainSessionOperation({ sessionId, owner: 'chat_dispatch', readRetryAt: () => retryAt })
    if (!current.ok) throw new Error('Expected lease')
    leases.push(current.lease)
    expect(getActiveMainSessionRetryAt(sessionId)).toBe(123)
    expect(getActiveMainSessionRetryAt('other')).toBeUndefined()
    retryAt = undefined
    expect(getActiveMainSessionRetryAt(sessionId)).toBeUndefined()
    retryAt = 456
    current.lease.transition('history_mutation')
    expect(getActiveMainSessionRetryAt(sessionId)).toBeUndefined()
    current.lease.release()
    const next = tryAcquireMainSessionOperation({ sessionId, owner: 'chat_dispatch' })
    if (!next.ok) throw new Error('Expected next lease')
    leases.push(next.lease)
    expect(getActiveMainSessionRetryAt(sessionId)).toBeUndefined()
  })

  it('transitions an active lease without exposing an unlocked interval and ignores released incarnations', () => {
    const admission = tryAcquireMainSessionOperation({ sessionId: 'session-transition', owner: 'chat_dispatch' })
    expect(admission.ok).toBe(true)
    if (!admission.ok) throw new Error('expected operation admission')
    leases.push(admission.lease)

    expect(admission.lease.transition('history_mutation')).toBe(true)
    expect(admission.lease.owner).toBe('history_mutation')
    expect(getActiveMainSessionOperationOwner('session-transition')).toBe('history_mutation')
    expect(tryAcquireMainSessionOperation({ sessionId: 'session-transition', owner: 'chat_dispatch' }))
      .toEqual({ ok: false, activeOwner: 'history_mutation' })

    expect(admission.lease.transition('chat_dispatch')).toBe(true)
    expect(getActiveMainSessionOperationOwner('session-transition')).toBe('chat_dispatch')

    const first = tryAcquireMainSessionOperation({ sessionId: 'session-incarnation', owner: 'chat_dispatch' })
    if (!first.ok) throw new Error('expected first admission')
    first.lease.release()
    const second = tryAcquireMainSessionOperation({ sessionId: 'session-incarnation', owner: 'manual_context_compaction' })
    if (!second.ok) throw new Error('expected second admission')
    leases.push(second.lease)
    expect(first.lease.transition('history_mutation')).toBe(false)
    expect(getActiveMainSessionOperationOwner('session-incarnation')).toBe('manual_context_compaction')
  })
})

describe('production session deletion orchestration', () => {
  let runRoot = ''
  let localAppDataDir = ''
  let workspaceRoot = ''
  let uninstallHost: (() => void) | undefined

  beforeEach(() => {
    runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-session-delete-'))
    storage.root = path.join(runRoot, 'user-data')
    localAppDataDir = path.join(runRoot, 'local-app-data')
    workspaceRoot = path.join(runRoot, 'workspace')
    fs.mkdirSync(storage.root, { recursive: true })
    fs.mkdirSync(localAppDataDir, { recursive: true })
    fs.mkdirSync(workspaceRoot, { recursive: true })
    vi.stubEnv('LOCALAPPDATA', localAppDataDir)
    uninstallHost = installWorkspaceSidecarAuthorityHost(createHost())
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await closeDatabase()
    uninstallHost?.()
    uninstallHost = undefined
    vi.unstubAllEnvs()
    if (runRoot) fs.rmSync(runRoot, { recursive: true, force: true })
    storage.root = ''
  })

  it('retires Renderer drafts only after confirmed permanent deletion, never on trash or rollback', async () => {
    const received: string[][] = []
    const unsubscribe = subscribeSessionPermanentDeletion(ids => {
      expect(ids.map(getSessionById)).toEqual(ids.map(() => null))
      received.push([...ids])
    })
    try {
      createUnassignedSession('draft-session', workspaceRoot)
      moveSessionToTrash({ sessionId: 'draft-session' })
      expect(received).toEqual([])
      getDb().exec("CREATE TRIGGER reject_test_delete BEFORE DELETE ON sessions BEGIN SELECT RAISE(ABORT, 'test deletion failure'); END")
      await expect(deleteSessionCompletely('draft-session')).rejects.toThrow('test deletion failure')
      expect(received).toEqual([])
      getDb().exec('DROP TRIGGER reject_test_delete')
      await deleteSessionCompletely('draft-session')
      expect(received).toEqual([['draft-session']])
      createUnassignedSession('batch-one', workspaceRoot)
      createUnassignedSession('batch-two', workspaceRoot)
      await deleteSessionsCompletely(['batch-one', 'batch-two'])
      expect(received).toEqual([['draft-session'], ['batch-one', 'batch-two']])
    } finally { unsubscribe() }
  })

  it('deletes the complete delegated session tree while keeping unrelated sessions and public counts', async () => {
    for (const id of ['root', 'child', 'grandchild', 'peer']) createCoreSession(id, workspaceRoot)
    const tasks = new AgentTaskStore(getDb)
    for (const [parent, child] of [['root', 'child'], ['child', 'grandchild']] as const) tasks.insert({
      version: 1, id: child, rootSessionId: 'root', parentSessionId: parent, childSessionId: child,
      parentTurnId: 'turn', spawnCallId: child, title: child, prompt: 'Review', provider: 'deepseek',
      createdAt: 1, updatedAt: 2, revision: 0, spawnKey: child, spawnDigest: child,
      settings: { provider: 'deepseek', thinkingTier: 'off' },
      authorization: { sessionId: 'root', messageId: 'user', content: 'Review', timestamp: 1 },
      executions: [{ id: child, requestId: child, prompt: 'Review', status: 'completed', createdAt: 1, finishedAt: 2, result: 'Done' }],
      samples: [], deliveries: [],
    })
    const workflows = new StageWorkflowStore(getDb)
    workflows.insert({
      version: 1, id: 'workflow', rootSessionId: 'root', parentSessionId: 'child', parentTurnId: 'turn', spawnCallId: 'workflow-call',
      definition: { title: 'Review', nodes: [{ id: 'node', title: 'Inspect', prompt: 'Inspect', dependsOn: [] }] },
      nodes: [{ id: 'node', status: 'completed', attempts: [{ taskId: 'grandchild', executionId: 'grandchild' }] }], status: 'completed',
      createdAt: 1, updatedAt: 2, revision: 0, spawnKey: 'workflow', spawnDigest: 'digest', settings: { provider: 'deepseek', thinkingTier: 'off' },
      authorization: { sessionId: 'root', messageId: 'user', content: 'Review', timestamp: 1 }, receipts: [],
    })
    expect(await deleteSessionsCompletely(['root'])).toBe(1)
    expect(['root', 'child', 'grandchild'].map(getSessionById)).toEqual([null, null, null])
    expect(getSessionById('peer')?.id).toBe('peer')
    expect(tasks.list('root')).toEqual([])
    expect(workflows.list('root')).toEqual([])
  })

  it('deletes a healthy session without touching malformed workflows owned by a peer', async () => {
    createUnassignedSession('target', workspaceRoot)
    createUnassignedSession('peer', workspaceRoot)
    const store = new StageWorkflowStore(getDb)
    const workflows = new StageWorkflowService({
      store, agents: {} as AgentTaskService, assertSession: vi.fn(), validate: vi.fn(), changed: vi.fn(), onError: vi.fn(),
    })
    getDb().prepare('INSERT INTO stage_workflows VALUES (?, ?, ?, ?, ?, ?)').run('broken', 'peer', 'peer', 'other', 0, '{broken')
    const unregister = registerMainSessionRuntimeAuthorityRevoker(revocation => workflows.revokeSession(revocation.sessionId))
    try {
      await expect(deleteSessionCompletely('target')).resolves.toBeUndefined()
      expect(getSessionById('target')).toBeNull()
      expect(getSessionById('peer')?.id).toBe('peer')
      expect(getDb().prepare('SELECT document_json FROM stage_workflows WHERE id = ?').get('broken')).toEqual({ document_json: '{broken' })
    } finally { unregister() }
  })

  it('inspects and deletes one session from SQLite and exact external stores while preserving peers and global files', async () => {
    createHistorySession('session-a', workspaceRoot)
    createHistorySession('session-b', workspaceRoot)
    ensureRuntimeCommandTables()
    addRuntimeCommand('session-a', COMMAND_A, EXECUTION_A)
    addRuntimeCommand('session-b', COMMAND_B, EXECUTION_B)
    const filesA = createExternalFiles({ sessionId: 'session-a', workspaceRoot, commandId: COMMAND_A, executionId: EXECUTION_A, localAppDataDir })
    const filesB = createExternalFiles({ sessionId: 'session-b', workspaceRoot, commandId: COMMAND_B, executionId: EXECUTION_B, localAppDataDir })
    const globalConfig = path.join(storage.root, '.config', 'provider-config.json')
    fs.writeFileSync(globalConfig, '{"provider":"kept"}\n')

    const inspection = sessionExternalDerivedDataLifecycle.inspectSessionExternalDerivedDataCleanup({
      appStorageBaseDir: storage.root, localAppDataDir,
      targets: [{ sessionId: 'session-a', workspaceRoots: [workspaceRoot], runtimeCommandEvidenceIds: [COMMAND_A], runtimeCommandReceipts: [{ commandId: COMMAND_A, executionId: EXECUTION_A }] }],
    })
    expect(inspection.providerNeutralTaskScopePaths).toEqual([filesA.scope])
    expect(inspection.runtimeCommandEvidencePaths).toEqual([filesA.evidence])
    expect(inspection.runtimeCommandReceiptPaths).toEqual([filesA.receipt])
    expectFilesExist(filesA)

    await deleteSessionCompletely('session-a')

    expect(getSessionById('session-a')).toBeNull()
    expect(getSessionById('session-b')).not.toBeNull()
    expect(getDb().prepare('SELECT command_id AS commandId FROM runtime_command_aggregates ORDER BY command_id').all())
      .toEqual([{ commandId: COMMAND_B }])
    expectFilesDeleted(filesA)
    expectFilesExist(filesB)
    expect(fs.readFileSync(globalConfig, 'utf8')).toBe('{"provider":"kept"}\n')
  })

  it('deletes a batch through one orchestration while preserving an unselected session', async () => {
    createHistorySession('session-a', workspaceRoot)
    createHistorySession('session-b', workspaceRoot)
    createHistorySession('session-c', workspaceRoot)
    ensureRuntimeCommandTables()
    addRuntimeCommand('session-a', COMMAND_A, EXECUTION_A)
    addRuntimeCommand('session-b', COMMAND_B, EXECUTION_B)
    addRuntimeCommand('session-c', COMMAND_C, EXECUTION_C)
    const filesA = createExternalFiles({ sessionId: 'session-a', workspaceRoot, commandId: COMMAND_A, executionId: EXECUTION_A, localAppDataDir })
    const filesB = createExternalFiles({ sessionId: 'session-b', workspaceRoot, commandId: COMMAND_B, executionId: EXECUTION_B, localAppDataDir })
    const filesC = createExternalFiles({ sessionId: 'session-c', workspaceRoot, commandId: COMMAND_C, executionId: EXECUTION_C, localAppDataDir })

    await expect(deleteSessionsCompletely(['session-a', 'session-b', 'session-a'])).resolves.toBe(2)

    expect(getSessionById('session-a')).toBeNull()
    expect(getSessionById('session-b')).toBeNull()
    expect(getSessionById('session-c')).not.toBeNull()
    expectFilesDeleted(filesA)
    expectFilesDeleted(filesB)
    expectFilesExist(filesC)
  })

  it('permanently deletes settled, running, batch, and trashed Core sessions with exact external cleanup', async () => {
    const harnessStorage = new HbsHarnessStorage({ resolveDatabase: getDb })
    createCoreSession('core-settled', workspaceRoot)
    await harnessStorage.save(emptyCoreSnapshot('core-settled'), null)
    ensureRuntimeCommandTables()
    addRuntimeCommand('core-settled', COMMAND_A, EXECUTION_A)
    const settledFiles = createExternalFiles({ sessionId: 'core-settled', workspaceRoot, commandId: COMMAND_A, executionId: EXECUTION_A, localAppDataDir })
    const settledGen = getMainSessionRuntimeAuthorityGeneration('core-settled')

    await expect(deleteSessionCompletely('core-settled')).resolves.toBeUndefined()
    expect(getSessionById('core-settled')).toBeNull()
    expect(await harnessStorage.load('core-settled')).toBeNull()
    expectFilesDeleted(settledFiles)
    expect(getMainSessionRuntimeAuthorityGeneration('core-settled')).toBe(settledGen + 1)

    createHistorySession('legacy-a', workspaceRoot)
    createCoreSession('core-batch', workspaceRoot)
    await harnessStorage.save(runningCoreSnapshot('core-batch'), null)
    addRuntimeCommand('legacy-a', COMMAND_B, EXECUTION_B)
    addRuntimeCommand('core-batch', COMMAND_C, EXECUTION_C)
    const legacyFiles = createExternalFiles({ sessionId: 'legacy-a', workspaceRoot, commandId: COMMAND_B, executionId: EXECUTION_B, localAppDataDir })
    const coreFiles = createExternalFiles({ sessionId: 'core-batch', workspaceRoot, commandId: COMMAND_C, executionId: EXECUTION_C, localAppDataDir })

    await expect(deleteSessionsCompletely(['legacy-a', 'core-batch'])).resolves.toBe(2)
    expect(getSessionById('legacy-a')).toBeNull()
    expect(getSessionById('core-batch')).toBeNull()
    expect(await harnessStorage.load('core-batch')).toBeNull()
    expectFilesDeleted(legacyFiles)
    expectFilesDeleted(coreFiles)

    createCoreSession('core-running', workspaceRoot)
    await harnessStorage.save(runningCoreSnapshot('core-running'), null)
    const runningGen = getMainSessionRuntimeAuthorityGeneration('core-running')
    expect(moveSessionToTrash({ sessionId: 'core-running' }).item?.entityId).toBe('core-running')
    expect(getMainSessionRuntimeAuthorityGeneration('core-running')).toBe(runningGen + 1)
    expect((await harnessStorage.load('core-running'))?.turns[0]?.status).toBe('running')
    await expect(deleteSessionCompletely('core-running')).resolves.toBeUndefined()
    expect(getMainSessionRuntimeAuthorityGeneration('core-running')).toBe(runningGen + 2)
    expect(getSessionById('core-running')).toBeNull()
  })

  it('blocks a Core first save while complete deletion is paused in command quiescence', async () => {
    createUnassignedSession('unassigned-delete-race', workspaceRoot)
    const harnessStorage = new HbsHarnessStorage({ resolveDatabase: getDb })
    let releaseQuiesce!: () => void
    let markQuiesceStarted!: () => void
    const quiesceStarted = new Promise<void>((resolve) => { markQuiesceStarted = resolve })
    const quiesceGate = new Promise<void>((resolve) => { releaseQuiesce = resolve })
    const originalQuiesce = providerNeutralCommandExecutor.quiesceProviderNeutralCommandSessionScopes
    vi.spyOn(providerNeutralCommandExecutor, 'quiesceProviderNeutralCommandSessionScopes').mockImplementation(async (targets) => {
      markQuiesceStarted()
      await quiesceGate
      return await originalQuiesce(targets)
    })

    const deleting = deleteSessionCompletely('unassigned-delete-race')
    await quiesceStarted
    try {
      await expect(harnessStorage.save(emptyCoreSnapshot('unassigned-delete-race'), null))
        .rejects.toThrow(HBS_HARNESS_CORE_STORAGE_OPERATION_CONFLICT_ERROR)
      expect(getSessionById('unassigned-delete-race')).not.toBeNull()
    } finally { releaseQuiesce() }

    await expect(deleting).resolves.toBeUndefined()
    expect(getSessionById('unassigned-delete-race')).toBeNull()
  })

  it('rejects polluted unassigned batches and provisional drafts before quiescence, and aborts exact empty drafts', async () => {
    createHistorySession('legacy-peer', workspaceRoot)
    createUnassignedSession('unassigned-polluted', workspaceRoot)
    getDb().prepare('UPDATE sessions SET message_count = 1 WHERE id = ?').run('unassigned-polluted')
    const quiesce = vi.spyOn(providerNeutralCommandExecutor, 'quiesceProviderNeutralCommandSessionScopes')
    const inspectExternalCleanup = vi.spyOn(sessionExternalDerivedDataLifecycle, 'inspectSessionExternalDerivedDataCleanup')

    await expect(deleteSessionsCompletely(['legacy-peer', 'unassigned-polluted']))
      .rejects.toThrow('harness_session_unassigned_transcript_not_empty')
    expect(quiesce).not.toHaveBeenCalled()
    expect(inspectExternalCleanup).not.toHaveBeenCalled()
    expect(getSessionById('legacy-peer')).not.toBeNull()

    createSessionOnly({
      id: 'draft-polluted', title: 'New chat', createdAt: 1, updatedAt: 1,
      metadata: { preferredProjectPath: workspaceRoot }, harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
      provisionalSessionMetadataSeed: { schemaVersion: 1, kind: 'empty_chat_draft', ownerToken: 'owner-polluted', createdAt: 1 },
    })
    getDb().prepare('UPDATE sessions SET message_count = 1 WHERE id = ?').run('draft-polluted')
    const pollutedGen = getMainSessionRuntimeAuthorityGeneration('draft-polluted')
    await expect(abortEmptyProvisionalSessionCompletely({ sessionId: 'draft-polluted', ownerToken: 'owner-polluted' }))
      .rejects.toThrow('harness_session_unassigned_transcript_not_empty')
    expect(getMainSessionRuntimeAuthorityGeneration('draft-polluted')).toBe(pollutedGen)
    expect(quiesce).not.toHaveBeenCalled()

    createSessionOnly({
      id: 'draft-a', title: 'New chat', createdAt: 1, updatedAt: 1,
      metadata: { preferredProjectPath: workspaceRoot }, harnessSessionTranscriptOwnerSeed: 'unassigned_v1',
      provisionalSessionMetadataSeed: { schemaVersion: 1, kind: 'empty_chat_draft', ownerToken: 'owner-a', createdAt: 1 },
    })
    ensureRuntimeCommandTables()
    addRuntimeCommand('draft-a', COMMAND_A, EXECUTION_A)
    const files = createExternalFiles({ sessionId: 'draft-a', workspaceRoot, commandId: COMMAND_A, executionId: EXECUTION_A, localAppDataDir })

    await expect(abortEmptyProvisionalSessionCompletely({ sessionId: 'draft-a', ownerToken: 'stale-owner' }))
      .resolves.toEqual({ aborted: false, reason: 'token_mismatch' })
    expectFilesExist(files)
    await expect(abortEmptyProvisionalSessionCompletely({ sessionId: 'draft-a', ownerToken: 'owner-a' }))
      .resolves.toEqual({ aborted: true, reason: 'aborted' })
    expect(getSessionById('draft-a')).toBeNull()
    expectFilesDeleted(files)
  })

  it('keeps the selected session when cleanup scope is owned, fails closed on preflight or root drift, and releases admission', async () => {
    createHistorySession('session-a', workspaceRoot)
    createHistorySession('session-b', workspaceRoot)
    ensureRuntimeCommandTables()
    addRuntimeCommand('session-a', COMMAND_A, EXECUTION_A)
    addRuntimeCommand('session-b', COMMAND_B, EXECUTION_B)
    const filesA = createExternalFiles({ sessionId: 'session-a', workspaceRoot, commandId: COMMAND_A, executionId: EXECUTION_A, localAppDataDir })
    const filesB = createExternalFiles({ sessionId: 'session-b', workspaceRoot, commandId: COMMAND_B, executionId: EXECUTION_B, localAppDataDir })
    const proof = await providerNeutralCommandExecutor.quiesceProviderNeutralCommandSessionScopes([{
      sessionId: 'session-a', workspaceRoots: [workspaceRoot],
    }])
    try {
      await expect(deleteSessionCompletely('session-a')).rejects.toThrow('provider_neutral_command_session_cleanup_in_progress')
      expectFilesExist(filesA)
      await deleteSessionCompletely('session-b')
      expect(getSessionById('session-b')).toBeNull()
      expectFilesDeleted(filesB)
    } finally { proof.release() }

    // Unexpected task-scope entry blocks deletion and releases admission cleanly
    const unexpected = path.join(filesA.scope, 'unexpected.txt')
    fs.writeFileSync(unexpected, 'preserve')
    await expect(deleteSessionCompletely('session-a')).rejects.toThrow('Unexpected file in Provider-neutral task scope')
    expect(getSessionById('session-a')).not.toBeNull()
    expect(fs.readFileSync(unexpected, 'utf8')).toBe('preserve')
    fs.unlinkSync(unexpected)

    // Root change during quiescence fails closed
    const nextWorkspaceRoot = path.join(runRoot, 'workspace-next')
    fs.mkdirSync(nextWorkspaceRoot, { recursive: true })
    let releaseQuiesce!: () => void
    let markQuiesceStarted!: () => void
    const quiesceStarted = new Promise<void>((resolve) => { markQuiesceStarted = resolve })
    const quiesceGate = new Promise<void>((resolve) => { releaseQuiesce = resolve })
    const originalQuiesce = providerNeutralCommandExecutor.quiesceProviderNeutralCommandSessionScopes
    const spy = vi.spyOn(providerNeutralCommandExecutor, 'quiesceProviderNeutralCommandSessionScopes').mockImplementation(async (targets) => {
      markQuiesceStarted()
      await quiesceGate
      return await originalQuiesce(targets)
    })
    const deleting = deleteSessionCompletely('session-a')
    await quiesceStarted
    getDb().prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(JSON.stringify({ preferredProjectPath: nextWorkspaceRoot }), 'session-a')
    releaseQuiesce()
    await expect(deleting).rejects.toThrow('session_external_cleanup_ownership_changed')
    expect(getSessionById('session-a')).not.toBeNull()
    spy.mockRestore()
    await expect(deleteSessionCompletely('session-a')).resolves.toBeUndefined()
    expect(getSessionById('session-a')).toBeNull()
  })
})

describe('session external derived-data lifecycle boundaries', () => {
  let runRoot = ''
  let appStorageBaseDir = ''
  let workspaceRoot = ''
  let uninstallHost: (() => void) | undefined

  function createSegment(sessionId: string, suffix: string): ContextCompactionSegment {
    return {
      version: 1, id: `segment-${suffix}`, sessionId, channel: 'active_compaction', trigger: 'auto_budget',
      scope: 'session', createdAt: '2026-08-25T00:00:00.000Z', createdBy: 'system',
      sourceRefs: [{ kind: 'session', id: sessionId }], summary: `summary-${suffix}`,
    }
  }

  function writeCheckpoint(root: string, sessionId: string, suffix: string): void {
    const checkpoint = createRuntimeTurnCheckpoint({
      id: `runtime-turn-${suffix}`, sessionId, createdAt: '2026-08-25T00:00:00.000Z', workspacePath: root,
      historyMessageCount: 2, retainedMessageCount: 2, estimatedInputTokens: 20, estimatedRetainedTokens: 20,
    })
    saveRuntimeTurnCheckpointFile(root, checkpoint)
    saveRuntimeTurnCheckpointHistoryLedger(root, {
      version: RUNTIME_TURN_CHECKPOINT_HISTORY_VERSION, sessionId, updatedAt: checkpoint.updatedAt,
      entries: [createRuntimeTurnCheckpointHistoryEntry({ checkpoint, event: 'snapshot', recordedAt: checkpoint.updatedAt })],
    })
  }

  async function clearWithQuiescedOwners(
    input: Omit<Parameters<typeof sessionExternalDerivedDataLifecycle.clearSessionExternalDerivedData>[0], 'commandOwnerCleanupProof'>,
  ) {
    const proof = await providerNeutralCommandExecutor.quiesceProviderNeutralCommandSessionScopes(input.targets)
    try {
      return sessionExternalDerivedDataLifecycle.clearSessionExternalDerivedData({ ...input, commandOwnerCleanupProof: proof })
    } finally { proof.release() }
  }

  beforeEach(() => {
    runRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-session-derived-files-'))
    appStorageBaseDir = path.join(runRoot, 'user-data')
    workspaceRoot = path.join(runRoot, 'workspace')
    fs.mkdirSync(appStorageBaseDir, { recursive: true })
    fs.mkdirSync(workspaceRoot, { recursive: true })
    uninstallHost = installWorkspaceSidecarAuthorityHost(createHost())
  })

  afterEach(() => {
    uninstallHost?.()
    uninstallHost = undefined
    if (runRoot) fs.rmSync(runRoot, { recursive: true, force: true })
  })

  it('removes only the selected workspace checkpoint files and ledger rows while skipping colliding filenames', async () => {
    writeCheckpoint(workspaceRoot, 'session-a', 'a')
    writeCheckpoint(workspaceRoot, 'session-b', 'b')
    appendContextCompactionSegment(workspaceRoot, createSegment('session-a', 'a'))
    appendContextCompactionSegment(workspaceRoot, createSegment('session-b', 'b'))

    const report = await clearWithQuiescedOwners({
      appStorageBaseDir, targets: [{ sessionId: 'session-a', workspaceRoots: [workspaceRoot] }],
    })
    expect(fs.existsSync(getRuntimeTurnCheckpointPath(workspaceRoot, 'session-a'))).toBe(false)
    expect(fs.existsSync(getRuntimeTurnCheckpointHistoryPath(workspaceRoot, 'session-a'))).toBe(false)
    expect(fs.existsSync(getRuntimeTurnCheckpointPath(workspaceRoot, 'session-b'))).toBe(true)
    expect(loadContextCompactionLedger(workspaceRoot).segments.map((segment) => segment.sessionId)).toEqual(['session-b'])
    expect(report).toMatchObject({
      runtimeCheckpointFilesDeleted: 1, runtimeCheckpointHistoryFilesDeleted: 1,
      contextCompactionLedgersRewritten: 1, contextCompactionSegmentsDeleted: 1, contextCompactionEdgesDeleted: 1,
    })

    // Colliding sanitized filename owned by another session is preserved
    writeCheckpoint(workspaceRoot, 'session?a', 'other')
    const collidingPath = getRuntimeTurnCheckpointPath(workspaceRoot, 'session/a')
    expect(collidingPath).toBe(getRuntimeTurnCheckpointPath(workspaceRoot, 'session?a'))
    const collisionReport = await clearWithQuiescedOwners({
      appStorageBaseDir, targets: [{ sessionId: 'session/a', workspaceRoots: [workspaceRoot] }],
    })
    expect(fs.existsSync(collidingPath)).toBe(true)
    expect(collisionReport.runtimeCheckpointFilesDeleted).toBe(0)
    expect(collisionReport.ownershipMismatchCount).toBeGreaterThanOrEqual(1)
  })

  it('refuses multiply-linked Host files and enforces single-use unrevoked stopped-owner proofs', async () => {
    const evidencePath = sessionExternalDerivedDataLifecycle.resolveRuntimeCommandEvidencePathForCleanup({
      appStorageBaseDir, commandId: COMMAND_A,
    })
    const linkedPath = path.join(runRoot, 'linked-evidence.log')
    fs.mkdirSync(path.dirname(evidencePath), { recursive: true })
    fs.writeFileSync(evidencePath, 'evidence')
    fs.linkSync(evidencePath, linkedPath)

    await expect(clearWithQuiescedOwners({
      appStorageBaseDir, targets: [{ sessionId: 'session-a', runtimeCommandEvidenceIds: [COMMAND_A] }],
    })).rejects.toThrow('not a regular single-link file')
    expect(fs.readFileSync(evidencePath, 'utf8')).toBe('evidence')
    fs.unlinkSync(linkedPath)

    expect(() => sessionExternalDerivedDataLifecycle.clearSessionExternalDerivedData({
      appStorageBaseDir, targets: [], commandOwnerCleanupProof: {},
    } as unknown as Parameters<typeof sessionExternalDerivedDataLifecycle.clearSessionExternalDerivedData>[0]))
      .toThrow('requires confirmed stopped owners')

    const targets = [{ sessionId: 'session-a', workspaceRoots: [workspaceRoot] }]
    const proof = await providerNeutralCommandExecutor.quiesceProviderNeutralCommandSessionScopes(targets)
    try {
      expect(sessionExternalDerivedDataLifecycle.clearSessionExternalDerivedData({
        appStorageBaseDir, targets, commandOwnerCleanupProof: proof,
      })).toMatchObject({ missingPathCount: expect.any(Number) })
      expect(() => sessionExternalDerivedDataLifecycle.clearSessionExternalDerivedData({
        appStorageBaseDir, targets, commandOwnerCleanupProof: proof,
      })).toThrow('requires confirmed stopped owners')
    } finally { proof.release() }

    const releasedProof = await providerNeutralCommandExecutor.quiesceProviderNeutralCommandSessionScopes([{
      sessionId: 'session-a',
    }])
    releasedProof.release()
    expect(() => sessionExternalDerivedDataLifecycle.clearSessionExternalDerivedData({
      appStorageBaseDir, targets: [{ sessionId: 'session-a', runtimeCommandEvidenceIds: [COMMAND_A] }],
      commandOwnerCleanupProof: releasedProof,
    })).toThrow('requires confirmed stopped owners')
    expect(fs.readFileSync(evidencePath, 'utf8')).toBe('evidence')
  })

  it('isolates corrupt sidecars into warnings and skips deleted workspace roots without recreating them', async () => {
    const corruptWorkspaceRoot = path.join(runRoot, 'corrupt-sidecar-workspace')
    const checkpointPath = getRuntimeTurnCheckpointPath(corruptWorkspaceRoot, 'session-a')
    fs.mkdirSync(path.dirname(checkpointPath), { recursive: true })
    fs.writeFileSync(checkpointPath, '{corrupt-checkpoint-json')

    const evidencePath = sessionExternalDerivedDataLifecycle.resolveRuntimeCommandEvidencePathForCleanup({
      appStorageBaseDir, commandId: COMMAND_A,
    })
    fs.mkdirSync(path.dirname(evidencePath), { recursive: true })
    fs.writeFileSync(evidencePath, 'evidence to remove')

    const missingWorkspaceRoot = path.join(runRoot, 'deleted-workspace')
    const scope = sessionExternalDerivedDataLifecycle.resolveProviderNeutralCommandTaskScopePathForCleanup({
      appStorageBaseDir, sessionId: 'session-a', workspaceRoot: missingWorkspaceRoot,
    })
    fs.mkdirSync(scope, { recursive: true })
    fs.writeFileSync(path.join(scope, 'cmd_a.log'), 'history')

    const report = await clearWithQuiescedOwners({
      appStorageBaseDir,
      targets: [{
        sessionId: 'session-a',
        workspaceRoots: [corruptWorkspaceRoot, missingWorkspaceRoot],
        runtimeCommandEvidenceIds: [COMMAND_A],
      }],
    })
    expect(fs.existsSync(evidencePath)).toBe(false)
    expect(fs.existsSync(missingWorkspaceRoot)).toBe(false)
    expect(fs.existsSync(scope)).toBe(false)
    expect(report.runtimeCommandEvidenceFilesDeleted).toBe(1)
    expect(report.providerNeutralTaskScopeDirectoriesDeleted).toBe(1)
    expect(report.warnings.length).toBeGreaterThan(0)
  })
})

describe('Main shutdown activity across work surfaces', () => {
  const cleanup = new Set<() => void>()
  afterEach(() => {
    for (const release of cleanup) release()
    cleanup.clear()
    resetRuntimeCommandTasksForTests()
    resetManagedTaskServicesForTests()
  })

  function turn(sessionId: string) {
    const result = tryAcquireMainSessionOperation({ sessionId, owner: 'chat_dispatch' })
    if (!result.ok) throw new Error('fixture session is already busy')
    cleanup.add(result.lease.release)
    return result.lease
  }

  function approval(id: string, sessionId: string) {
    presentHumanDecision(id, () => {}, sessionId)
    cleanup.add(() => finishHumanDecision(id))
  }

  function command(taskId: string, backgrounded: boolean) {
    upsertRuntimeCommandTask({
      taskId, sessionId: 'main', command: 'private text', workspacePath: 'private workspace',
      status: backgrounded ? 'backgrounded' : 'running', backgrounded, startedAt: '2026-01-01T00:00:00.000Z',
      durationMs: 0, logPath: '', outputBytes: 0, maxOutputPreviewBytes: 0, previewBytes: 0,
      foregroundTimeoutMs: 0, timeoutMs: 0, stallWatchdogMs: 0, maxOutputBytes: 0,
    })
  }

  it('follows leases across transition, distinguishing a replacement even when the count is unchanged', () => {
    const main = turn('main')
    turn('side')
    const before = readAppShutdownActivity()
    expect(before.ids).toHaveLength(2)
    main.transition('history_mutation')
    expect(readAppShutdownActivity()).toEqual(before)
    main.release()
    turn('main')
    expect(readAppShutdownActivity().ids).toHaveLength(2)
    expect(readAppShutdownActivity()).not.toEqual(before)
  })

  it('counts a child, its dispatch, foreground command and approval as a single affected task', () => {
    const child = {}
    cleanup.add(registerAppShutdownActivity(sink => sink.operation(child, 'main')))
    const lease = turn('main')
    command('fg', false)
    approval('first', 'main')
    approval('other', 'main')
    const before = readAppShutdownActivity()
    expect(before.ids).toHaveLength(1)
    expect(before.approvals).toBe(1)
    lease.release()
    expect(readAppShutdownActivity()).toEqual(before)
    approval('standalone', 'side')
    expect(readAppShutdownActivity().ids).toHaveLength(2)
    expect(readAppShutdownActivity().approvals).toBe(2)
    finishHumanDecision('standalone')
    expect(readAppShutdownActivity()).toEqual(before)
  })

  it('tracks independent commands once and excludes terminal, unconfirmed and supervised services', () => {
    const main = turn('main')
    command('fg', false)
    command('bg', true)
    cleanup.add(registerAppShutdownActivity(sink => sink.command('bg', 'main', true)))
    registerManagedTaskService({ commandTaskId: 'resident', rootSessionId: 'main', ownerSessionId: 'main', workspacePath: '.' })
    command('resident', true)
    command('prior', true)
    patchRuntimeCommandTask('prior', { status: 'orphaned_unconfirmed' })
    command('done', false)
    patchRuntimeCommandTask('done', { status: 'completed' })
    const active = readAppShutdownActivity()
    expect(active.ids).toHaveLength(2)
    expect(JSON.stringify(active)).not.toContain('private')
    main.release()
    expect(readAppShutdownActivity().ids).toEqual(['command:bg', 'command:fg'])
    admitRuntimeCommandTask('starting')
    expect(readAppShutdownActivity().ids).toHaveLength(3)
  })

  it('never reports an idle host on read error and detaches released owners', () => {
    const release = registerAppShutdownActivity(() => { throw new Error('cannot observe work') })
    try { expect(readAppShutdownActivity).toThrow('cannot observe work') }
    finally { release() }
    expect(readAppShutdownActivity()).toEqual({ ids: [], approvals: 0 })
  })

  it('blocks new command admissions only after irreversible shutdown', async () => {
    vi.resetModules()
    const shutdown = await import('../config/app-shutdown-activity')
    const tasks = await import('../tools/runtime-command/runtime-command-task-registry')
    try {
      tasks.admitRuntimeCommandTask('admitted')
      shutdown.commitAppShutdown()
      expect(() => tasks.admitRuntimeCommandTask('late')).toThrow('shutting_down')
      tasks.releaseRuntimeCommandTaskAdmission('admitted')
      expect(shutdown.readAppShutdownActivity().ids).toHaveLength(0)
    } finally { vi.resetModules() }
  })
})
