// SPDX-License-Identifier: MPL-2.0
import { fixtureGit as git, initializeGitFixture } from '../../workspace/registry/test-support/git-fixture'
import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import type Database from 'better-sqlite3'
import {
  decodeHarnessSessionSnapshot,
  validateObjectJsonSchema,
  type HarnessSessionSnapshot,
} from '@hongbaoshu/harness-core'
import {
  ASYNC_TASK_V2_TOOL_NAMES,
  ASYNC_TASK_V2_TOOL_SPECS,
} from '@shared/agents/asyncTaskToolContractsV2'
import { getCanonicalToolRegistryEntryByWireName } from '@shared/tools/canonicalToolRegistry'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const testStorage = vi.hoisted(() => ({ root: '' }))

vi.mock('../../persistence/app-storage-paths', () => ({
  resolveAppStorageBaseDir: () => testStorage.root,
}))

import { createSessionInboxWakeArbiter } from '../../chat/dispatch/session-inbox-wake-arbiter'
import {
  closeDatabase,
  createSession,
  getDb,
} from '../../persistence/database/app-database'
import { AgentTaskStore } from '../../persistence/database/agent-task-store'
import { HBS_HARNESS_CORE_SESSION_PROFILE } from '../../persistence/database/hbs-harness-core-session-profile'
import { HbsHarnessStorage, loadHbsHarnessCoreSnapshotInDatabase } from '../../persistence/database/hbs-harness-storage'
import {
  appendSessionInboxEvent,
  ensureSessionAsyncStateSchema,
  recordSessionStopFence,
} from '../../persistence/database/session-async-state-store'
import { StageWorkflowStore } from '../../persistence/database/stage-workflow-store'
import {
  hasLiveManagedServicesInDirectory,
  registerManagedTaskService,
  transferManagedTaskService,
} from '../../tools/runtime-command/managed-task-service-registry'
import { installWorkspaceRuntimeLocaleGuardPort } from '../../workspace/registry/runtime-locale-guard-port'
import {
  controlTaskWorktree,
  isWorktreePathPinnedByTaskOrService,
  recordTaskWorktreeBound,
  recordTaskWorktreeProvisioning,
  resetTaskWorktreePinsForTests,
} from '../../workspace/registry/task-worktree-lifecycle-service'
import {
  createRuntimeOutputDecoder,
  createRuntimeProcessLocaleGuard,
} from '../runtime-control/runtime-locale-guard'
import { issueAgentTaskScope } from './agent-task-authority'
import {
  materializePlannedContextForkIntoChild,
  planAndPersistAgentTaskContextFork,
  resolveAgentRouteScopeIdentity,
} from './agent-task-context-fork'
import { AgentTaskService } from './agent-task-service'
import { StageWorkflowService } from './stage-workflow-service'
import {
  ASYNC_RESULT_CONTEXT_TOKEN_BUDGET,
  estimateUtf8Tokens,
  projectAsyncNoticesWithinBudget,
  putImmutableAsyncResult,
  readTaskResultPage,
} from './task-result-reader'
import { captureAgentTaskResultContext } from './agent-task-result-context'
import {
  createHbsHarnessAsyncToolsV2Resolver,
  projectAsyncToolsV2Definitions,
} from '../tool-bindings/async-task-tools'

beforeAll(() => {
  installWorkspaceRuntimeLocaleGuardPort({
    createRuntimeOutputDecoder,
    createRuntimeProcessLocaleGuard,
  })
})

const ARTIFACT_RUN_ROOT = path.resolve(process.cwd(), '.tmp', 'test-artifacts', `p1-p2-${randomUUID().slice(0, 8)}`)

function makeWritableAndRemove(targetPath: string): void {
  if (!targetPath || !fs.existsSync(targetPath)) return
  try {
    const visit = (entryPath: string) => {
      let stat: fs.Stats
      try { stat = fs.lstatSync(entryPath) } catch { return }
      if (stat.isDirectory()) {
        try { fs.chmodSync(entryPath, 0o700) } catch { /* ignore */ }
        for (const child of fs.readdirSync(entryPath)) visit(path.join(entryPath, child))
      } else {
        try { fs.chmodSync(entryPath, 0o600) } catch { /* ignore */ }
      }
    }
    visit(targetPath)
    fs.rmSync(targetPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  } catch { /* Best-effort Windows temp cleanup */ }
}

function createCoreSessionRow(sessionId: string, owner: 'core_v1' | 'unassigned_v1' = 'core_v1'): void {
  createSession({
    id: sessionId,
    title: sessionId,
    createdAt: 1,
    updatedAt: 1,
    hbsHarnessCoreSessionProfileSeed: HBS_HARNESS_CORE_SESSION_PROFILE,
    harnessSessionTranscriptOwnerSeed: owner,
  })
}

async function seedCoreSnapshot(database: Database.Database, snapshot: HarnessSessionSnapshot): Promise<void> {
  const storage = new HbsHarnessStorage({ resolveDatabase: () => database })
  await storage.save({ ...snapshot, revision: 0 }, null)
}

describe('HBS async tasks, inbox wake, context fork, services, and V2 tools', () => {
  let runDir = ''

  beforeEach(() => {
    fs.mkdirSync(ARTIFACT_RUN_ROOT, { recursive: true })
    runDir = fs.mkdtempSync(path.join(ARTIFACT_RUN_ROOT, 'case-'))
    testStorage.root = path.join(runDir, 'app-data')
    fs.mkdirSync(testStorage.root, { recursive: true })
    resetTaskWorktreePinsForTests()
  })

  afterEach(async () => {
    resetTaskWorktreePinsForTests()
    await closeDatabase()
    makeWritableAndRemove(runDir)
    if (fs.existsSync(ARTIFACT_RUN_ROOT) && fs.readdirSync(ARTIFACT_RUN_ROOT).length === 0) {
      makeWritableAndRemove(ARTIFACT_RUN_ROOT)
    }
  })

  it('suppresses duplicate passive notice and auto-wake after explicit tool_read, and re-opens if the reading turn is rewound (N16)', async () => {
    const db = getDb()
    createCoreSessionRow('parent-n16')
    const activeTurns = new Set(['t1', 't2'])
    const service = new AgentTaskService({
      store: new AgentTaskStore(() => db),
      assertSession: () => {},
      isTurnActive: (_sid, tid) => activeTurns.has(tid),
      changed: () => {},
      onError: (err) => { throw err },
      adapter: {
        validate: () => {},
        resolveSettings: (p) => p.settings,
        run: async () => ({ status: 'completed', result: 'Child finding XYZ' }),
        readDetail: (task) => ({ task: { ...task, queuePaused: false }, messages: [], hasMore: false }),
      },
    })

    const scope = issueAgentTaskScope({
      parentSessionId: 'parent-n16',
      rootSessionId: 'parent-n16',
      parentTurnId: 't1',
      authorization: { sessionId: 'parent-n16', messageId: 'u1', content: 'start', timestamp: 1 },
      settings: { provider: 'deepseek', model: 'deepseek-chat', thinkingTier: 'off' },
      assertCurrent: () => {},
    })
    const spawned = service.spawn(scope, { name: 'finder', title: 'Finder', prompt: 'Find XYZ' }, 'inv-1', 'call-1')
    const waited = await service.wait('parent-n16', spawned.id, spawned.executions[0]!.id, 5_000, new AbortController().signal)
    expect(waited.timedOut).toBe(false)

    expect(service.pendingResults('parent-n16')).toHaveLength(1)

    service.markResultsReadByTool('parent-n16', [{ taskId: spawned.id, executionId: spawned.executions[0]!.id }], 't2')
    expect(service.pendingResults('parent-n16')).toHaveLength(0)
    expect(captureAgentTaskResultContext(service, 'parent-n16', 't3').context).toHaveLength(0)

    activeTurns.delete('t2')
    expect(service.pendingResults('parent-n16')).toHaveLength(1)
    expect(captureAgentTaskResultContext(service, 'parent-n16', 't3').context).toHaveLength(1)
  })

  it('delivers short notices inline within 10K budget, indexes >12KB multi-byte UTF-8 results, and pages UTF-8 & binary losslessly', () => {
    const db = getDb()
    createCoreSessionRow('root-results')

    const shortRef = 'result:task-short:exec-1'
    const shortResult = {
      resultRef: shortRef,
      rootSessionId: 'root-results',
      ownerSessionId: 'root-results',
      sourceKind: 'agent_execution' as const,
      sourceId: 'task-short:exec-1',
      mediaType: 'text/plain; charset=utf-8',
      text: 'Concise conclusion: 42.',
    }
    const shortManifest = putImmutableAsyncResult(db, shortResult)
    expect(putImmutableAsyncResult(db, { ...shortResult, text: 'Changed duplicate' })).toEqual(shortManifest)

    const unit = '鸿宝书异步分页测试🔍🚀✨—Line\n'
    const largeText = unit.repeat(750)
    expect(Buffer.byteLength(largeText, 'utf8')).toBeGreaterThan(18_000)
    const largeRef = 'result:task-large:exec-1'
    const largeManifest = putImmutableAsyncResult(db, {
      resultRef: largeRef,
      rootSessionId: 'root-results',
      ownerSessionId: 'root-results',
      sourceKind: 'agent_execution',
      sourceId: 'task-large:exec-1',
      mediaType: 'text/plain; charset=utf-8',
      text: largeText,
    })

    const projected = projectAsyncNoticesWithinBudget([
      {
        eventRef: 'ev-short',
        sourceRef: 'task-short',
        kind: 'agent.completed',
        status: 'completed',
        manifest: {
          result_ref: shortRef,
          media_type: 'text/plain; charset=utf-8',
          content_hash: 'sha256:short',
          byte_length: Buffer.byteLength('Concise conclusion: 42.', 'utf8'),
        },
        inlineText: 'Concise conclusion: 42.',
      },
      {
        eventRef: 'ev-large',
        sourceRef: 'task-large',
        kind: 'agent.completed',
        status: 'completed',
        manifest: largeManifest,
        inlineText: largeText,
      },
    ], ASYNC_RESULT_CONTEXT_TOKEN_BUDGET)

    expect(projected.notices).toHaveLength(2)
    expect(projected.notices[0]?.delivery.mode).toBe('inline')
    expect(projected.notices[1]?.delivery.mode).toBe('indexed')
    expect(estimateUtf8Tokens(JSON.stringify(projected.notices))).toBeLessThanOrEqual(ASYNC_RESULT_CONTEXT_TOKEN_BUDGET)

    let cursor: string | undefined
    const chunks: string[] = []
    let pageCount = 0
    while (true) {
      const page = readTaskResultPage(db, {
        ref: largeRef,
        callerSessionId: 'root-results',
        callerRootSessionId: 'root-results',
        callerTurnId: 'reader-turn',
        ...(cursor ? { cursor } : {}),
        pageTokens: 120,
      })
      expect(page.ok).toBe(true)
      if (!page.ok) break
      expect(page.content).not.toContain('\uFFFD')
      chunks.push(page.content)
      pageCount += 1
      if (!page.page.has_more) {
        expect(page.page.next_cursor).toBeUndefined()
        break
      }
      expect(page.page.next_cursor).toBeTruthy()
      cursor = page.page.next_cursor
    }
    expect(pageCount).toBeGreaterThan(10)
    expect(chunks.join('')).toBe(largeText)

    const firstPage = readTaskResultPage(db, {
      ref: largeRef,
      callerSessionId: 'root-results',
      callerRootSessionId: 'root-results',
      pageTokens: 120,
    })
    expect(firstPage.ok && firstPage.page.next_cursor).toBeTruthy()
    if (firstPage.ok && firstPage.page.next_cursor) {
      const wrongSession = readTaskResultPage(db, {
        ref: largeRef,
        callerSessionId: 'other-session',
        callerRootSessionId: 'root-results',
        cursor: firstPage.page.next_cursor,
      })
      expect(wrongSession).toMatchObject({ ok: false, code: 'stale_scope' })

      const badCursor = readTaskResultPage(db, {
        ref: largeRef,
        callerSessionId: 'root-results',
        callerRootSessionId: 'root-results',
        cursor: 'tampered.cursor',
      })
      expect(badCursor).toMatchObject({ ok: false, code: 'invalid_cursor' })
    }
  })

  it('arbitrates session inbox auto-wake: coalesces completions, supports cross-user-turn T1->T2, defers on live composer draft, and honors Stop fence', async () => {
    const db = getDb()
    ensureSessionAsyncStateSchema(db)
    createCoreSessionRow('wake-session', 'unassigned_v1')

    const snapshot = decodeHarnessSessionSnapshot({
      schemaVersion: 1,
      id: 'wake-session',
      revision: 0,
      createdAt: 1,
      updatedAt: 10,
      messages: [
        { id: 'u1', role: 'user', content: [{ type: 'text', text: 'Delegate two tasks' }], createdAt: 1 },
        { id: 'a1', role: 'assistant', content: [{ type: 'text', text: 'Both delegated.' }], createdAt: 2 },
        { id: 'u2', role: 'user', content: [{ type: 'text', text: 'Unrelated quick question' }], createdAt: 5 },
        { id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'Quick answer.' }], createdAt: 6 },
      ],
      turns: [
        { id: 't1', status: 'completed', startedAt: 1, completedAt: 2, inputMessageId: 'u1', assistantMessageId: 'a1', outputMessageIds: ['a1'] },
        { id: 't2', status: 'completed', startedAt: 5, completedAt: 6, inputMessageId: 'u2', assistantMessageId: 'a2', outputMessageIds: ['a2'] },
      ],
      contextCheckpoints: [],
    })
    await seedCoreSnapshot(db, snapshot)

    const ev1 = appendSessionInboxEvent(db, {
      rootSessionId: 'wake-session',
      recipientSessionId: 'wake-session',
      producerKind: 'agent_task',
      producerFactId: 'task-a:exec-1',
      factVersion: 1,
      kind: 'agent.completed',
      sourceSessionId: 'wake-session',
      sourceTurnId: 't1',
      sourceMessageId: 'u1',
      sourceWakeEpoch: 0,
      payload: { taskId: 'task-a', executionId: 'exec-1', status: 'completed', autoWakeEligible: true },
    })
    const ev2 = appendSessionInboxEvent(db, {
      rootSessionId: 'wake-session',
      recipientSessionId: 'wake-session',
      producerKind: 'agent_task',
      producerFactId: 'task-b:exec-1',
      factVersion: 1,
      kind: 'agent.completed',
      sourceSessionId: 'wake-session',
      sourceTurnId: 't1',
      sourceMessageId: 'u1',
      sourceWakeEpoch: 0,
      payload: { taskId: 'task-b', executionId: 'exec-1', status: 'completed', autoWakeEligible: true },
    })

    const workflowEvent = {
      rootSessionId: 'wake-session', recipientSessionId: 'wake-session', producerKind: 'stage_workflow' as const,
      producerFactId: 'workflow-a', sourceSessionId: 'wake-session', sourceTurnId: 't1', sourceMessageId: 'u1', sourceWakeEpoch: 0,
    }
    appendSessionInboxEvent(db, { ...workflowEvent, factVersion: 1, kind: 'workflow.failed', payload: { resultRef: 'result:workflow:workflow-a' } })
    const resumedEvent = appendSessionInboxEvent(db, { ...workflowEvent, factVersion: 3, kind: 'workflow.completed', payload: { resultRef: 'result:workflow:workflow-a:3' } })
    let draftOpen = true
    let currentWakeSnapshot = snapshot
    const dispatches: Array<{ fromTurnId: string; userMessageId: string; eventIds: readonly string[] }> = []
    const arbiter = createSessionInboxWakeArbiter({
      resolveDatabase: () => db,
      isBusy: () => false,
      hasLiveComposerDraft: () => draftOpen,
      readSessionSnapshot: () => currentWakeSnapshot,
      dispatch: async (req) => {
        dispatches.push({ fromTurnId: req.fromTurnId, userMessageId: req.userMessageId, eventIds: req.eventIds })
        const wakeTurnId = `t3-wake-${dispatches.length}`
        const wakeAssistantId = `a3-wake-${dispatches.length}`
        currentWakeSnapshot = decodeHarnessSessionSnapshot({
          ...currentWakeSnapshot,
          revision: currentWakeSnapshot.revision + 1,
          updatedAt: currentWakeSnapshot.updatedAt + 1,
          messages: [
            ...currentWakeSnapshot.messages,
            { id: wakeAssistantId, role: 'assistant', content: [{ type: 'text', text: 'Reported.' }], createdAt: 20 },
          ],
          turns: [
            ...currentWakeSnapshot.turns,
            {
              id: wakeTurnId,
              status: 'completed',
              startedAt: 19,
              completedAt: 20,
              continuationOf: req.fromTurnId,
              inputMessageId: req.userMessageId,
              assistantMessageId: wakeAssistantId,
              outputMessageIds: [wakeAssistantId],
            },
          ],
        })
        for (const id of req.eventIds) {
          db.prepare(`
            INSERT OR REPLACE INTO session_inbox_deliveries (event_id, consuming_turn_id, status, updated_at)
            VALUES (?, ?, 'committed', ?)
          `).run(id, wakeTurnId, Date.now())
        }
        return { ok: true }
      },
      onError: (err) => { throw err },
    })

    expect(arbiter.inspectHoldReason('wake-session')).toBe('composer_draft')
    arbiter.wake('wake-session')
    await new Promise(r => setTimeout(r, 20))
    expect(dispatches).toHaveLength(0)

    draftOpen = false
    expect(arbiter.inspectHoldReason('wake-session')).toBe('none')
    arbiter.wake('wake-session')
    await vi.waitFor(() => expect(dispatches).toHaveLength(1))
    expect(dispatches[0]).toEqual({
      fromTurnId: 't2',
      userMessageId: 'u2',
      eventIds: [ev1!.eventId, ev2!.eventId, resumedEvent!.eventId],
    })

    recordSessionStopFence(db, 'wake-session')
    appendSessionInboxEvent(db, {
      rootSessionId: 'wake-session',
      recipientSessionId: 'wake-session',
      producerKind: 'agent_task',
      producerFactId: 'task-c:exec-1',
      factVersion: 1,
      kind: 'agent.completed',
      sourceSessionId: 'wake-session',
      sourceTurnId: 't1',
      sourceMessageId: 'u1',
      sourceWakeEpoch: 0,
      payload: { taskId: 'task-c', executionId: 'exec-1', status: 'completed', autoWakeEligible: true },
    })
    expect(arbiter.inspectHoldReason('wake-session')).toBe('no_eligible_events')
    arbiter.dispose()
  })

  it('does not read Core history when a session wake has no pending inbox events', async () => {
    const database = getDb()
    createCoreSessionRow('empty-wake-session', 'unassigned_v1')
    const readSessionSnapshot = vi.fn(() => null)
    const dispatch = vi.fn(async () => undefined)
    const arbiter = createSessionInboxWakeArbiter({
      resolveDatabase: () => database,
      isBusy: () => false,
      readSessionSnapshot,
      dispatch,
      onError: error => { throw error },
    })
    try {
      arbiter.wake('empty-wake-session')
      await Promise.resolve()
      expect(readSessionSnapshot).not.toHaveBeenCalled()
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      arbiter.dispose()
    }
  })

  it('plans native same-route fork vs cross-provider portable context handoff with sanitization and prefix-byte verification', async () => {
    const db = getDb()
    createCoreSessionRow('fork-parent', 'unassigned_v1')
    createCoreSessionRow('fork-child-same', 'unassigned_v1')
    createCoreSessionRow('fork-child-portable', 'unassigned_v1')

    const parentSnapshot = decodeHarnessSessionSnapshot({
      schemaVersion: 1,
      id: 'fork-parent',
      revision: 0,
      createdAt: 1,
      updatedAt: 10,
      systemPrompt: 'System prompt v1',
      messages: [
        {
          id: 'u1',
          role: 'user',
          content: [
            { type: 'text', text: 'Analyze private screenshot' },
            { type: 'image', source: { type: 'url', url: 'https://private.internal/secret.png?token=xyz' } },
          ],
          createdAt: 1,
        },
        {
          id: 'a1',
          role: 'assistant',
          content: [{ type: 'text', text: 'Initial analysis complete.' }],
          reasoning: 'SECRET_CHAIN_OF_THOUGHT',
          providerContinuation: {
            schemaVersion: 1,
            provider: 'anthropic',
            protocol: 'anthropic-messages',
            data: { token: 'opaque-state-1' },
          },
          metadata: { anthropicPrivate: 'strip-me', displayContent: 'keep' },
          createdAt: 2,
        },
        { id: 'u2-live', role: 'user', content: [{ type: 'text', text: 'Now fork subagents' }], createdAt: 9 },
      ],
      turns: [
        { id: 't1', status: 'completed', startedAt: 1, completedAt: 2, inputMessageId: 'u1', assistantMessageId: 'a1', outputMessageIds: ['a1'] },
        { id: 't2-live', status: 'running', startedAt: 9, inputMessageId: 'u2-live', outputMessageIds: [], runtimeId: 'rt-live' },
      ],
      contextCheckpoints: [],
    })
    await seedCoreSnapshot(db, parentSnapshot)

    const parentRoute = resolveAgentRouteScopeIdentity({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      baseUrl: 'https://api.anthropic.com',
      credentialKey: 'cred-A',
    })
    const sameChildRoute = resolveAgentRouteScopeIdentity({
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      baseUrl: 'https://api.anthropic.com',
      credentialKey: 'cred-A',
    })
    const crossProviderRoute = resolveAgentRouteScopeIdentity({
      provider: 'deepseek',
      model: 'deepseek-chat',
      baseUrl: 'https://api.deepseek.com',
      credentialKey: 'cred-B',
    })

    const rejectedFork = planAndPersistAgentTaskContextFork(db, {
      taskId: 'task-cross-fork',
      childSessionId: 'fork-child-rejected',
      rootSessionId: 'fork-parent',
      parentSessionId: 'fork-parent',
      parentTurnId: 't2-live',
      modeRequested: 'fork',
      parentRoute,
      childRoute: crossProviderRoute,
    })
    expect(rejectedFork).toMatchObject({
      ok: false,
      code: 'fork_route_incompatible',
      effect: 'not_started',
    })

    const sameFork = planAndPersistAgentTaskContextFork(db, {
      taskId: 'task-same-fork',
      childSessionId: 'fork-child-same',
      rootSessionId: 'fork-parent',
      parentSessionId: 'fork-parent',
      parentTurnId: 't2-live',
      modeRequested: 'fork',
      parentRoute,
      childRoute: sameChildRoute,
      parentSystemPrompt: 'System prompt v1',
      childSystemPrompt: 'System prompt v1',
    })
    expect(sameFork.ok).toBe(true)
    if (sameFork.ok) {
      expect(sameFork.plan.fidelity).toBe('native_prefix')
      expect(typeof sameFork.plan.matchedPrefixBytes).toBe('number')
      expect(sameFork.plan.matchedPrefixBytes).toBeGreaterThan(50)
      expect(sameFork.plan.firstDivergence).toBe('post_cut_assignment')
      await materializePlannedContextForkIntoChild(db, sameFork.plan, new AbortController().signal)
      const childLoaded = db.transaction(() => loadHbsHarnessCoreSnapshotInDatabase(db, 'fork-child-same'))()!
      expect(childLoaded.messages.map(m => m.id)).toEqual(['u1', 'a1'])
      expect(childLoaded.messages[1]?.reasoning).toBe('SECRET_CHAIN_OF_THOUGHT')
    }

    const portable = planAndPersistAgentTaskContextFork(db, {
      taskId: 'task-portable',
      childSessionId: 'fork-child-portable',
      rootSessionId: 'fork-parent',
      parentSessionId: 'fork-parent',
      parentTurnId: 't2-live',
      modeRequested: 'portable',
      parentRoute,
      childRoute: crossProviderRoute,
    })
    expect(portable.ok).toBe(true)
    if (portable.ok) {
      expect(portable.plan.fidelity).toBe('portable')
      expect(portable.plan.omittedPrivateTypes).toEqual(
        expect.arrayContaining(['authenticated_image_url', 'provider_metadata', 'reasoning']),
      )
      await materializePlannedContextForkIntoChild(db, portable.plan, new AbortController().signal)
      const portableChild = db.transaction(() => loadHbsHarnessCoreSnapshotInDatabase(db, 'fork-child-portable'))()!
      const serialized = JSON.stringify(portableChild.messages)
      expect(serialized).not.toContain('SECRET_CHAIN_OF_THOUGHT')
      expect(serialized).not.toContain('opaque-state-1')
      expect(serialized).not.toContain('token=xyz')
      expect(serialized).toContain('[Omitted external image reference]')
    }
  })

  it('transfers supervised session_service ownership to parent with CAS revision and pins worktree against cleanup', () => {
    const db = getDb()
    createCoreSessionRow('svc-parent')
    createCoreSessionRow('svc-child')
    const wtDir = path.join(runDir, 'wt-service')
    fs.mkdirSync(wtDir, { recursive: true })

    const registered = registerManagedTaskService({
      database: db,
      commandTaskId: 'cmd-daemon-1',
      rootSessionId: 'svc-parent',
      ownerSessionId: 'svc-child',
      workspacePath: wtDir,
    })
    expect(registered.status).toBe('supervised')
    expect(hasLiveManagedServicesInDirectory(wtDir, db)).toBe(true)
    expect(isWorktreePathPinnedByTaskOrService(wtDir, db)).toBe(true)

    expect(transferManagedTaskService({
      database: db,
      resourceRef: registered.resourceRef,
      callerSessionId: 'stranger',
      verifiedDirectParentSessionId: 'svc-parent',
      ifRevision: 0,
    })).toMatchObject({ ok: false, code: 'not_owner', effect: 'none' })

    expect(transferManagedTaskService({
      database: db,
      resourceRef: registered.resourceRef,
      callerSessionId: 'svc-child',
      verifiedDirectParentSessionId: 'svc-parent',
      ifRevision: 99,
    })).toMatchObject({ ok: false, code: 'revision_conflict', effect: 'none' })

    const transferred = transferManagedTaskService({
      database: db,
      resourceRef: registered.resourceRef,
      callerSessionId: 'svc-child',
      verifiedDirectParentSessionId: 'svc-parent',
      ifRevision: 0,
    })
    expect(transferred).toMatchObject({
      ok: true,
      resource_ref: registered.resourceRef,
      revision: 1,
      owner: 'svc-parent',
      status: 'transferred',
    })
  })

  it('executes real Git task worktree inspect, prepare_merge (including untracked files), non-destructive apply_merge preserving unrelated dirty target files, and conflict detection', async () => {
    const db = getDb()
    createCoreSessionRow('wt-root')
    createCoreSessionRow('wt-child')

    const repoDir = path.join(runDir, 'main-repo')
    const childWtDir = path.join(runDir, 'child-wt')
    fs.mkdirSync(repoDir, { recursive: true })
    initializeGitFixture(repoDir)
    fs.writeFileSync(path.join(repoDir, 'base.txt'), 'line 1\n', 'utf8')
    fs.writeFileSync(path.join(repoDir, 'unrelated.txt'), 'clean parent\n', 'utf8')
    git(repoDir, 'add', '.')
    git(repoDir, 'commit', '-m', 'Initial')

    await recordTaskWorktreeProvisioning(db, {
      taskId: 'task-wt-1',
      childSessionId: 'wt-child',
      parentSessionId: 'wt-root',
      rootSessionId: 'wt-root',
      basePath: repoDir,
    })

    git(repoDir, 'worktree', 'add', '-b', 'hbs/task-wt-1', childWtDir, 'HEAD')
    await recordTaskWorktreeBound(db, {
      taskId: 'task-wt-1',
      managedWorktreeId: 'mw-1',
      worktreePath: childWtDir,
      branch: 'hbs/task-wt-1',
    })
    expect(isWorktreePathPinnedByTaskOrService(childWtDir, db)).toBe(true)

    fs.writeFileSync(path.join(childWtDir, 'base.txt'), 'line 1\nchild committed line\n', 'utf8')
    git(childWtDir, 'add', 'base.txt')
    git(childWtDir, 'commit', '-m', 'Child commit')
    fs.writeFileSync(path.join(childWtDir, 'untracked-feature.ts'), 'export const feature = true\n', 'utf8')

    fs.writeFileSync(path.join(repoDir, 'unrelated.txt'), 'parent local dirty edit\n', 'utf8')

    const inspected = await controlTaskWorktree(db, {
      callerSessionId: 'wt-root',
      callerRootSessionId: 'wt-root',
      ref: 'task-wt-1',
      action: 'inspect',
      markReviewReady: true,
    })
    expect(inspected.ok).toBe(true)
    if (!inspected.ok) return
    expect(inspected.worktree.state).toBe('review_ready')
    expect(inspected.worktree.dirty_state).toBe('dirty')
    expect(inspected.worktree.files_ref).toBeTruthy()
    expect(inspected.worktree.diff_ref).toBeTruthy()

    const prepared = await controlTaskWorktree(db, {
      callerSessionId: 'wt-root',
      callerRootSessionId: 'wt-root',
      ref: 'task-wt-1',
      action: 'prepare_merge',
      targetRef: 'HEAD',
      ifRevision: inspected.worktree.revision,
    })
    expect(prepared.ok).toBe(true)
    if (!prepared.ok) return
    expect(prepared.worktree.state).toBe('merge_planned')
    expect(prepared.worktree.plan_ref).toBeTruthy()

    const applied = await controlTaskWorktree(db, {
      callerSessionId: 'wt-root',
      callerRootSessionId: 'wt-root',
      ref: 'task-wt-1',
      action: 'apply_merge',
      planRef: prepared.worktree.plan_ref,
      ifRevision: prepared.worktree.revision,
    })
    expect(applied.ok, JSON.stringify(applied)).toBe(true)
    if (!applied.ok) return
    expect(applied.worktree.state).toBe('merged')

    expect(fs.readFileSync(path.join(repoDir, 'base.txt'), 'utf8').replace(/\r\n/gu, '\n')).toBe('line 1\nchild committed line\n')
    expect(fs.readFileSync(path.join(repoDir, 'untracked-feature.ts'), 'utf8').replace(/\r\n/gu, '\n')).toBe('export const feature = true\n')
    expect(fs.readFileSync(path.join(repoDir, 'unrelated.txt'), 'utf8').replace(/\r\n/gu, '\n')).toBe('parent local dirty edit\n')

    const childWt2 = path.join(runDir, 'child-wt-conflict')
    await recordTaskWorktreeProvisioning(db, {
      taskId: 'task-wt-conflict',
      childSessionId: 'wt-child',
      parentSessionId: 'wt-root',
      rootSessionId: 'wt-root',
      basePath: repoDir,
    })
    git(repoDir, 'worktree', 'add', '-b', 'hbs/task-wt-conflict', childWt2, 'HEAD')
    await recordTaskWorktreeBound(db, {
      taskId: 'task-wt-conflict',
      managedWorktreeId: 'mw-2',
      worktreePath: childWt2,
      branch: 'hbs/task-wt-conflict',
    })
    fs.writeFileSync(path.join(childWt2, 'base.txt'), 'CHILD_CONFLICTING_CHANGE\n', 'utf8')
    git(childWt2, 'add', 'base.txt')
    git(childWt2, 'commit', '-m', 'Child conflict')

    fs.writeFileSync(path.join(repoDir, 'base.txt'), 'PARENT_CONFLICTING_CHANGE\n', 'utf8')
    git(repoDir, 'add', 'base.txt')
    git(repoDir, 'commit', '-m', 'Parent conflict')

    const conflictPlan = await controlTaskWorktree(db, {
      callerSessionId: 'wt-root',
      callerRootSessionId: 'wt-root',
      ref: 'task-wt-conflict',
      action: 'prepare_merge',
      targetRef: 'HEAD',
    })
    expect(conflictPlan).toMatchObject({
      ok: true,
      worktree: {
        state: 'conflict',
        conflicts_ref: expect.any(String),
      },
    })
    if (conflictPlan.ok && conflictPlan.worktree.plan_ref && conflictPlan.worktree.conflicts_ref) {
      const conflictReport = readTaskResultPage(db, {
        ref: conflictPlan.worktree.conflicts_ref,
        callerSessionId: 'wt-root',
        callerRootSessionId: 'wt-root',
      })
      expect(conflictReport.ok && conflictReport.content).toContain('base.txt')

      const rejectedApply = await controlTaskWorktree(db, {
        callerSessionId: 'wt-root',
        callerRootSessionId: 'wt-root',
        ref: 'task-wt-conflict',
        action: 'apply_merge',
        planRef: conflictPlan.worktree.plan_ref,
      })
      expect(rejectedApply).toMatchObject({
        ok: false,
        code: 'merge_conflict',
        effect: 'not_started',
        detail_ref: conflictPlan.worktree.conflicts_ref,
      })
    }

    git(repoDir, 'worktree', 'remove', '--force', childWtDir)
    git(repoDir, 'worktree', 'remove', '--force', childWt2)
  }, 25_000)

  it('keeps V2 13-tool schemas byte-stable across profile/task mutations and executes V2 tree addressing, mailbox, and activity wait', async () => {
    expect(ASYNC_TASK_V2_TOOL_NAMES).toHaveLength(13)
    const defsA = projectAsyncToolsV2Definitions({ spawnEnabled: true, workflowStartEnabled: true, includeCommands: true })
    const defsB = projectAsyncToolsV2Definitions({ spawnEnabled: true, workflowStartEnabled: true, includeCommands: true })
    expect(defsA.map(d => d.name)).toEqual([...ASYNC_TASK_V2_TOOL_NAMES])
    expect(JSON.stringify(defsA)).toBe(JSON.stringify(defsB))
    for (const name of ['exec_command', 'control_command']) {
      expect(defsA.find(tool => tool.name === name)?.description).toBe(getCanonicalToolRegistryEntryByWireName(name)?.description)
    }

    for (const name of ASYNC_TASK_V2_TOOL_NAMES) {
      const schema = ASYNC_TASK_V2_TOOL_SPECS[name].createInputSchema()
      expect(schema).toMatchObject({ type: 'object', additionalProperties: false })
    }
    expect(validateObjectJsonSchema(
      ASYNC_TASK_V2_TOOL_SPECS.dispatch_agent_task.createInputSchema() as never,
      { name: 'auditor', title: 'Audit', prompt: 'Inspect module', context_mode: 'fresh' },
    ).valid).toBe(true)

    const db = getDb()
    createCoreSessionRow('v2-parent')
    const service = new AgentTaskService({
      store: new AgentTaskStore(() => db),
      assertSession: () => {},
      changed: () => {},
      onError: (err) => { throw err },
      adapter: {
        validate: () => {},
        resolveSettings: (p) => p.settings,
        run: async (_task, execution) => ({ status: 'completed', result: `Executed: ${execution.prompt}` }),
        readDetail: (task) => ({ task: { ...task, queuePaused: false }, messages: [], hasMore: false }),
      },
    })
    const workflows = new StageWorkflowService({
      store: new StageWorkflowStore(() => db),
      agents: service,
      assertSession: () => {},
      validate: () => {},
      changed: () => {},
      onError: (err) => { throw err },
    })

    const buildV2ToolCaller = async () => {
      const resolveV2 = createHbsHarnessAsyncToolsV2Resolver({
        service,
        workflows,
        sessionId: 'v2-parent',
        turnId: 'turn-v2-1',
        runtimeAuthorityGeneration: 0,
        provider: 'deepseek',
        model: 'deepseek-chat',
        profiles: [
          { id: 'same-route', name: 'Same Route Helper', role: 'Helper', provider: 'deepseek', model: 'deepseek-chat' },
          { id: 'cross-route', name: 'Cross Route Reviewer', role: 'Reviewer', provider: 'anthropic', model: 'claude-sonnet-4-5' },
        ],
        createScope: () => issueAgentTaskScope({
          parentSessionId: 'v2-parent',
          rootSessionId: 'v2-parent',
          parentTurnId: 'turn-v2-1',
          authorization: { sessionId: 'v2-parent', messageId: 'u1', content: 'v2', timestamp: 1 },
          settings: { provider: 'deepseek', model: 'deepseek-chat', thinkingTier: 'off' },
          assertCurrent: () => {},
        }),
      })
      const tools = await resolveV2({
        sessionId: 'v2-parent',
        turnId: 'turn-v2-1',
        session: decodeHarnessSessionSnapshot({
          schemaVersion: 1,
          id: 'v2-parent',
          revision: 0,
          createdAt: 1,
          updatedAt: 1,
          messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'v2' }], createdAt: 1 }],
          turns: [{ id: 'turn-v2-1', status: 'running', startedAt: 1, inputMessageId: 'u1', outputMessageIds: [], runtimeId: 'rt-1' }],
          contextCheckpoints: [],
        }),
        signal: new AbortController().signal,
      })
      const byName = new Map(tools.map(t => [t.name, t]))
      return async (name: string, args: Record<string, unknown>, inv: string = randomUUID()) => {
        const tool = byName.get(name)!
        const res = await tool.execute({
          sessionId: 'v2-parent',
          turnId: 'turn-v2-1',
          modelTurn: 1,
          callId: `call-${inv}`,
          arguments: args as never,
          signal: new AbortController().signal,
        })
        const firstPart = res.content[0]
        expect(firstPart?.type).toBe('text')
        const parsed = JSON.parse((firstPart as { type: 'text'; text: string }).text) as Record<string, unknown>
        if (parsed.ok === false) {
          expect(res.status).toBe('failed')
        } else {
          expect(res.status).toBe('completed')
        }
        return parsed
      }
    }

    const callTool = await buildV2ToolCaller()

    const profileList = await callTool('list_task_activity', { kind: 'profiles' })
    expect(profileList).toMatchObject({
      ok: true,
      items: [
        { ref: 'same-route', kind: 'profile', allowed_context_modes: ['fresh', 'fork', 'portable'] },
        { ref: 'cross-route', kind: 'profile', allowed_context_modes: ['fresh', 'portable'] },
      ],
    })

    const badFork = await callTool('dispatch_agent_task', {
      name: 'bad',
      title: 'Bad Fork',
      prompt: 'Do not start',
      profile_id: 'cross-route',
      context_mode: 'fork',
    })
    expect(badFork).toMatchObject({
      ok: false,
      code: 'fork_route_incompatible',
      effect: 'not_started',
    })

    const dispatched = await callTool('dispatch_agent_task', {
      name: 'worker',
      title: 'Worker One',
      prompt: 'Step 1',
    }, 'inv-worker-1')
    expect(dispatched).toMatchObject({
      ok: true,
      task: { ref: './worker', fidelity: 'fresh' },
    })
    const firstExecRef = (dispatched.task as { execution_ref: string }).execution_ref

    const dupAlias = await callTool('dispatch_agent_task', {
      name: 'worker',
      title: 'Duplicate',
      prompt: 'Step X',
    })
    expect(dupAlias).toMatchObject({
      ok: false,
      code: 'alias_conflict',
      effect: 'not_started',
    })

    const wait1 = await callTool('wait_for_activity', { targets: ['./worker'], timeout_ms: 5_000 })
    expect(wait1).toMatchObject({ ok: true, reason: 'activity' })
    const waitDup = await callTool('wait_for_activity', { targets: ['./worker'], timeout_ms: 5_000 })
    expect(waitDup).toMatchObject({ ok: true, reason: 'already_reported' })

    const msg1 = await callTool('send_agent_message', { target: './worker', message: 'Coordination note' }, 'inv-msg-1')
    expect(msg1).toMatchObject({ ok: true, target: './worker', receipt: 'stored' })
    const callToolAfterRestart = await buildV2ToolCaller()
    const msgReplay = await callToolAfterRestart('send_agent_message', { target: './worker', message: 'Coordination note' }, 'inv-msg-1')
    expect(msgReplay).toMatchObject({ ok: true, target: './worker', receipt: 'already_stored' })
    expect(service.list('v2-parent')[0]?.executions).toHaveLength(1)

    const staleFollowup = await callTool('followup_agent_task', {
      target: './worker',
      prompt: 'Step 2',
      if_execution: 'stale-exec-id',
    })
    expect(staleFollowup).toMatchObject({
      ok: false,
      code: 'execution_conflict',
      effect: 'not_started',
      current_ref: firstExecRef,
    })

    const goodFollowup = await callTool('followup_agent_task', {
      target: './worker',
      prompt: 'Step 2',
      if_execution: firstExecRef,
    })
    expect(goodFollowup).toMatchObject({ ok: true, task: { ref: './worker' } })

    const agentList = await callTool('list_task_activity', { kind: 'agents' })
    const resultRef = ((agentList.items as Array<{ result_ref?: string }>)[0])?.result_ref
    expect(resultRef).toBeTruthy()
    const readPage = await callTool('read_task_result', { ref: resultRef! })
    expect(readPage).toMatchObject({
      ok: true,
      encoding: 'utf8',
      content: expect.stringContaining('Executed:'),
    })
  })
})
