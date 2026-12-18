// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RuntimeVerificationPolicy } from '@shared/runtime/governance/runtimeQualityGate'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import { applyRuntimeTodoUpdate, type RuntimeTodoList } from '@shared/runtime/runtimeTodos'
import type { WorkflowProfile } from '@shared/workflows/workflowContracts'
import {
  createWorkflowRunLedgerRecord,
  normalizeWorkflowRunLedgerSnapshot,
  updateWorkflowRunLedger,
  upsertWorkflowRunLedgerRecord,
  type WorkflowRunLedger,
  type WorkflowRunLedgerMutation,
  type WorkflowRunLedgerRecord,
} from '@shared/workflows/workflowRunLedger'

const dbMock = vi.hoisted(() => ({
  getDb: vi.fn<() => Database.Database>(() => {
    throw new Error('Singleton database access is not available in this test')
  }),
  getSessionMetadata: vi.fn<(sessionId: string) => unknown>(() => null),
  listSessions: vi.fn(() => []),
}))
const hooksMock = vi.hoisted(() => ({
  broadcast: vi.fn(),
  mutateLedgerOverride: null as null | ((...args: unknown[]) => unknown),
  promoteTodoOverride: null as null | ((...args: unknown[]) => unknown),
}))

vi.mock('electron', async () => (
  await import('../../../test-support/electron-mock')
).createElectronMock().electronMock)

vi.mock('../../persistence/database/app-database', () => ({
  getDb: () => dbMock.getDb(),
  getSessionMetadata: (sessionId: string) => dbMock.getSessionMetadata(sessionId),
  listSessions: () => dbMock.listSessions(),
}))

vi.mock('../../persistence/session-index-broadcast', () => ({
  broadcastRendererSessionIndexUpdate: (...args: unknown[]) => hooksMock.broadcast(...args),
}))

vi.mock('./runtime-workflow-run-ledger-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runtime-workflow-run-ledger-store')>()
  return {
    ...actual,
    mutateRuntimeWorkflowRunLedger: (...args: Parameters<typeof actual.mutateRuntimeWorkflowRunLedger>) => (
      hooksMock.mutateLedgerOverride
        ? hooksMock.mutateLedgerOverride(...args) as ReturnType<typeof actual.mutateRuntimeWorkflowRunLedger>
        : actual.mutateRuntimeWorkflowRunLedger(...args)
    ),
  }
})

vi.mock('./runtime-evidence-promotion', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./runtime-evidence-promotion')>()
  return {
    ...actual,
    promoteRuntimeTodoEvidence: (...args: Parameters<typeof actual.promoteRuntimeTodoEvidence>) => (
      hooksMock.promoteTodoOverride
        ? hooksMock.promoteTodoOverride(...args) as ReturnType<typeof actual.promoteRuntimeTodoEvidence>
        : actual.promoteRuntimeTodoEvidence(...args)
    ),
  }
})

import {
  createRuntimeQualityGateWorkflowEvidence,
  createRuntimeTodoWorkflowEvidence,
  promoteRuntimeQualityGateEvidence,
} from './runtime-evidence-promotion'
import { createRuntimeTodoLedgerStore, readRuntimeTodoList, updateRuntimeTodos } from './runtime-todo-store'
import {
  createLegacyWorkflowRunAuthority,
  createMainPlanEvidenceWorkflowRunAuthority,
  createMainRegisteredWorkflowRunAuthority,
} from './runtime-workflow-run-authority'
import {
  executeRuntimeWorkflowRun,
  type RuntimeWorkflowRunStorePort,
} from './runtime-workflow-run-executor'
import { createRuntimeWorkflowRunLedgerStore } from './runtime-workflow-run-ledger-store'

describe('Main runtime WorkflowRun executor', () => {
  function workflow(
    stepIds: readonly string[] = ['prepare', 'finish'],
    allowedTools: readonly string[] = ['file_read'],
  ): WorkflowProfile {
    return {
      id: 'workflow.test',
      name: 'Test workflow',
      version: '1.0.0',
      description: 'Exercises the Main WorkflowRun executor.',
      category: 'test',
      source: 'official',
      lifecycle: 'active',
      requiredCapabilities: [...allowedTools],
      sandbox: { allowedTools: [...allowedTools] },
      steps: stepIds.map((id) => ({ id, label: id, goal: id })),
    }
  }

  function recordFor(profile: Readonly<WorkflowProfile>): WorkflowRunLedgerRecord {
    return createWorkflowRunLedgerRecord({
      workflowId: profile.id,
      workflowVersion: profile.version,
      sessionId: 'session-1',
      stepLabels: profile.steps.map((step) => step.label),
      sandboxTools: profile.sandbox?.allowedTools,
      nowMs: 10,
    })
  }

  function createMemoryStore() {
    let ledger = normalizeWorkflowRunLedgerSnapshot({}, 1)
    const readRecord = (runId: string): WorkflowRunLedgerRecord | null => {
      const run = ledger.runs.find((candidate) => candidate.runId === runId)
      return run ? { run, steps: ledger.stepsByRunId[runId] ?? [] } : null
    }
    const port: RuntimeWorkflowRunStorePort = {
      read: (runId) => readRecord(runId),
      upsert: (record, nowMs) => {
        ledger = upsertWorkflowRunLedgerRecord(
          ledger,
          { run: { ...record.run }, steps: record.steps.map((step) => ({ ...step })) },
          nowMs,
        )
      },
      mutate: (mutation, nowMs) => {
        ledger = updateWorkflowRunLedger(ledger, mutation as WorkflowRunLedgerMutation, nowMs)
      },
    }
    return { port, read: readRecord, ledger: (): WorkflowRunLedger => ledger }
  }

  function capability(name: string): RuntimeCapabilityEntry {
    return {
      id: `capability:${name}`,
      kind: 'builtin.tool',
      name,
      sourceRef: { kind: 'builtin', id: `source:${name}`, name, source: 'builtin' },
      enabled: true,
      mounted: true,
      risk: 'low',
      trust: 'builtin',
      workspaceScoped: true,
      labels: [],
      audit: { inspectable: true, executable: true, state: 'ready', reason: 'test capability', warnings: [] },
    }
  }

  function completedCapabilityResult(
    request: Readonly<RuntimeCapabilityExecutionRequest>,
  ): RuntimeCapabilityExecutionResult {
    return {
      ok: true,
      status: 'completed',
      capabilityId: request.capability.id,
      capabilityName: request.capability.name,
      startedAt: '2026-08-29T00:00:00.000Z',
      completedAt: '2026-08-29T00:00:00.001Z',
      durationMs: 1,
      output: { data: { text: 'ok' } },
      auditEvents: [],
    }
  }

  function tickingClock(start = 100) {
    let value = start
    return () => {
      value += 1
      return value
    }
  }

  it('completes every step and gives the next handler the latest canonical metadata', async () => {
    const profile = workflow()
    const seed = recordFor(profile)
    const store = createMemoryStore()
    const dispatch = vi.fn(async (request: RuntimeCapabilityExecutionRequest) => completedCapabilityResult(request))
    const seenSteps: string[] = []

    const result = await executeRuntimeWorkflowRun({
      workflow: profile,
      record: seed,
      store: store.port,
      capabilities: [capability('file_read')],
      capabilityDispatchPort: { dispatch },
      workspacePath: 'D:/workspace',
      now: tickingClock(),
      stepHandler: async (context) => {
        seenSteps.push(context.step.id)
        expect(context.stepRun.status).toBe('running')
        if (context.stepIndex === 0) {
          const toolResult = await context.dispatchTool({ toolName: 'file_read', args: { path: 'README.md' } })
          expect(toolResult.status).toBe('completed')
          return {
            status: 'success',
            checkpointId: 'checkpoint-prepare',
            metadata: { preparedEvidence: { digest: 'sha256:test' } },
          }
        }
        expect(context.run.metadata).toMatchObject({ preparedEvidence: { digest: 'sha256:test' } })
        return { status: 'success', outputArtifacts: ['result.md'] }
      },
    })

    expect(result).toEqual({ status: 'completed', runId: seed.run.runId, completedStepCount: 2 })
    expect(seenSteps).toEqual(['prepare', 'finish'])
    expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({
      capability: expect.objectContaining({ name: 'file_read' }),
      args: { path: 'README.md' },
      sessionId: 'session-1',
      workspacePath: 'D:/workspace',
    }))
    expect(store.read(seed.run.runId)?.run).toMatchObject({
      status: 'completed',
      currentStepIndex: 1,
      artifactIds: ['result.md'],
    })
  })

  it('fails the canonical run when the step handler throws', async () => {
    const profile = workflow(['explode'], [])
    const seed = recordFor(profile)
    const store = createMemoryStore()

    const result = await executeRuntimeWorkflowRun({
      workflow: profile,
      record: seed,
      store: store.port,
      now: tickingClock(),
      stepHandler: () => { throw new Error('boom') },
    })

    expect(result).toMatchObject({
      status: 'failed',
      runId: seed.run.runId,
      completedStepCount: 0,
      failedStepIndex: 0,
      recoveryPolicy: { code: 'workflow_step_failed', summary: 'boom' },
    })
    expect(store.read(seed.run.runId)?.run.status).toBe('failed')
    expect(store.read(seed.run.runId)?.steps[0]).toMatchObject({
      status: 'failed',
      recoveryPolicy: { code: 'workflow_step_failed' },
    })
  })

  it.each([
    ['paused' as const, 'paused' as const],
    ['waiting_approval' as const, 'waiting_approval' as const],
  ])('retains the current step as the resume point for %s', async (handlerStatus, runStatus) => {
    const profile = workflow(['checkpoint', 'later'], [])
    const seed = recordFor(profile)
    const store = createMemoryStore()

    const result = await executeRuntimeWorkflowRun({
      workflow: profile,
      record: seed,
      store: store.port,
      now: tickingClock(),
      stepHandler: () => ({ status: handlerStatus }),
    })

    expect(result).toMatchObject({ status: handlerStatus, runId: seed.run.runId, completedStepCount: 0 })
    expect(store.read(seed.run.runId)?.run).toMatchObject({ status: runStatus, currentStepIndex: 0 })
    expect(store.read(seed.run.runId)?.steps[0]?.status).toBe('running')
  })

  it('resumes from the Main store canonical step without overwriting it from a stale seed', async () => {
    const profile = workflow(['already-done', 'resume-here', 'finish'], [])
    const staleSeed = recordFor(profile)
    const store = createMemoryStore()
    await store.port.upsert(staleSeed, 20)
    await store.port.mutate({
      runId: staleSeed.run.runId,
      status: 'paused',
      currentStepIndex: 1,
      metadata: { durableOnly: true },
      step: { stepIndex: 0, status: 'success', completedAtMs: 21 },
    }, 21)
    const observed: number[] = []

    const result = await executeRuntimeWorkflowRun({
      workflow: profile,
      record: staleSeed,
      store: store.port,
      now: tickingClock(30),
      stepHandler: (context) => {
        observed.push(context.stepIndex)
        expect(context.run.metadata).toMatchObject({ durableOnly: true })
        return { status: 'success' }
      },
    })

    expect(observed).toEqual([1, 2])
    expect(result).toEqual({ status: 'completed', runId: staleSeed.run.runId, completedStepCount: 2 })
    expect(store.read(staleSeed.run.runId)?.steps[0]?.status).toBe('success')
  })

  it('blocks a tool outside the intersected allowlist before capability dispatch', async () => {
    const profile = workflow(['restricted'], ['file_read'])
    const seed = recordFor(profile)
    const store = createMemoryStore()
    const dispatch = vi.fn(async (request: RuntimeCapabilityExecutionRequest) => completedCapabilityResult(request))

    const result = await executeRuntimeWorkflowRun({
      workflow: profile,
      record: seed,
      store: store.port,
      sessionAllowedTools: ['file_read', 'file_write'],
      capabilities: [capability('file_read'), capability('file_write')],
      capabilityDispatchPort: { dispatch },
      now: tickingClock(),
      stepHandler: async (context) => {
        await context.dispatchTool({ toolName: 'file_write', args: { path: 'blocked.md' } })
        return { status: 'success' }
      },
    })

    expect(result).toMatchObject({
      status: 'failed',
      failedStepIndex: 0,
      recoveryPolicy: { code: 'workflow_tool_not_allowed' },
    })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('distinguishes an allowed but unmounted capability from a sandbox denial', async () => {
    const profile = workflow(['missing-capability'], ['file_read'])
    const seed = recordFor(profile)
    const store = createMemoryStore()

    const result = await executeRuntimeWorkflowRun({
      workflow: profile,
      record: seed,
      store: store.port,
      now: tickingClock(),
      stepHandler: async (context) => {
        await context.dispatchTool({ toolName: 'file_read', args: { path: 'README.md' } })
        return { status: 'success' }
      },
    })

    expect(result).toMatchObject({
      status: 'failed',
      recoveryPolicy: { code: 'workflow_capability_unavailable' },
    })
  })

  it('fails before the handler when a declared tool hint is outside the run allowlist', async () => {
    const profile = workflow(['restricted'], ['file_read'])
    profile.steps[0]!.toolHints = ['file_write']
    const seed = recordFor(profile)
    const store = createMemoryStore()
    const handler = vi.fn(() => ({ status: 'success' as const }))

    const result = await executeRuntimeWorkflowRun({
      workflow: profile,
      record: seed,
      store: store.port,
      capabilities: [capability('file_read'), capability('file_write')],
      capabilityDispatchPort: { dispatch: vi.fn() },
      now: tickingClock(),
      stepHandler: handler,
    })

    expect(result).toMatchObject({
      status: 'failed',
      recoveryPolicy: { code: 'workflow_tool_not_allowed' },
    })
    expect(handler).not.toHaveBeenCalled()
    expect(store.ledger().runs).toHaveLength(1)
  })
})

describe('runtime workflow run ledger store', () => {
  function createDatabase() {
    const database = new Database(':memory:')
    database.pragma('foreign_keys = ON')
    database.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY
      );

      INSERT INTO sessions (id) VALUES ('session-1'), ('session-2');
    `)
    return database
  }

  beforeEach(() => {
    hooksMock.mutateLedgerOverride = null
    hooksMock.promoteTodoOverride = null
    dbMock.getDb.mockReset().mockImplementation(() => {
      throw new Error('Singleton database access is not available in this test')
    })
    dbMock.getSessionMetadata.mockReset().mockReturnValue(null)
    dbMock.listSessions.mockReset().mockReturnValue([])
  })

  it('rejects cross-session record writes without exposing a full-ledger replacement API', () => {
    const database = createDatabase()
    try {
      const store = createRuntimeWorkflowRunLedgerStore(database)
      const foreignRecord = createWorkflowRunLedgerRecord({
        workflowId: 'workflow-foreign',
        workflowVersion: '1.0.0',
        sessionId: 'session-2',
        stepLabels: ['Foreign'],
        nowMs: 200,
      })
      expect(store.upsertRecord({ sessionId: 'session-1', record: foreignRecord })).toBeNull()
      expect(store.readRaw('session-1')).toBeNull()
    } finally {
      database.close()
    }
  })

  it('filters and repairs cross-session runs already present in a session row', () => {
    const database = createDatabase()
    try {
      const store = createRuntimeWorkflowRunLedgerStore(database)
      const localRecord = createWorkflowRunLedgerRecord({
        workflowId: 'workflow-local',
        workflowVersion: '1.0.0',
        sessionId: 'session-1',
        stepLabels: ['Local'],
        metadata: {
          runtimeWorkflowRunAuthority: {
            schemaVersion: 1,
            owner: 'main-runtime-workflow-run-service',
            kind: 'registered_execution',
            executable: true,
            workflowId: 'workflow-local',
            workflowVersion: '1.0.0',
            recordedAtMs: 100,
          },
        },
        nowMs: 100,
      })
      const foreignRecord = createWorkflowRunLedgerRecord({
        workflowId: 'workflow-foreign',
        workflowVersion: '1.0.0',
        sessionId: 'session-2',
        stepLabels: ['Foreign'],
        nowMs: 200,
      })
      const contaminated = upsertWorkflowRunLedgerRecord(
        upsertWorkflowRunLedgerRecord(normalizeWorkflowRunLedgerSnapshot({}, 90), localRecord, 100),
        foreignRecord,
        200,
      )
      database.prepare(`
        INSERT INTO runtime_workflow_run_ledgers (session_id, updated_at, ledger_json)
        VALUES (?, ?, ?)
      `).run('session-1', 200, JSON.stringify(contaminated))
      const updates: Array<{ reason: string; inTransaction: boolean }> = []
      store.onCommitted((update) => updates.push({ reason: update.reason, inTransaction: database.inTransaction }))

      const repaired = store.readRaw('session-1')!
      expect(repaired.runs.map((run) => run.runId)).toEqual([localRecord.run.runId])
      expect(repaired.runs[0]?.metadata).toMatchObject({
        runtimeWorkflowRunAuthority: {
          owner: 'legacy-renderer-import',
          kind: 'legacy_import',
          executable: false,
          source: 'renderer_sqlite_ledger',
        },
      })
      expect(repaired.stepsByRunId).toHaveProperty(localRecord.run.runId)
      expect(repaired.stepsByRunId).not.toHaveProperty(foreignRecord.run.runId)
      const stored = JSON.parse((database.prepare(`
        SELECT ledger_json FROM runtime_workflow_run_ledgers WHERE session_id = ?
      `).get('session-1') as { ledger_json: string }).ledger_json) as { runs: Array<{ sessionId: string }> }
      expect(stored.runs.map((run) => run.sessionId)).toEqual(['session-1'])
      expect(updates).toEqual([{ reason: 'legacy_renderer_ledger_migration', inTransaction: false }])
    } finally {
      database.close()
    }
  })

  it('atomically composes interleaved upserts and mutations from fresh session state', () => {
    const database = createDatabase()
    try {
      const firstStore = createRuntimeWorkflowRunLedgerStore(database)
      const secondStore = createRuntimeWorkflowRunLedgerStore(database)
      const firstRecord = createWorkflowRunLedgerRecord({
        workflowId: 'workflow-first',
        workflowVersion: '1.0.0',
        sessionId: 'session-1',
        stepLabels: ['Prepare'],
        nowMs: 100,
      })
      const secondRecord = createWorkflowRunLedgerRecord({
        workflowId: 'workflow-second',
        workflowVersion: '1.0.0',
        sessionId: 'session-1',
        stepLabels: ['Verify'],
        nowMs: 200,
      })

      expect(firstStore.upsertRecord({ sessionId: 'session-1', record: firstRecord, updatedAt: 100 })?.changed).toBe(true)
      const staleSnapshot = firstStore.readRaw('session-1')!
      expect(secondStore.upsertRecord({ sessionId: 'session-1', record: secondRecord, updatedAt: 200 })?.changed).toBe(true)

      let mutationRunIds: string[] = []
      expect(firstStore.mutate({
        sessionId: 'session-1',
        updatedAt: 300,
        mutation: (ledger) => {
          mutationRunIds = ledger.runs.map((run) => run.runId)
          return { runId: firstRecord.run.runId, metadata: { executorState: 'retained' } }
        },
      })?.changed).toBe(true)
      expect(secondStore.mutate({
        sessionId: 'session-1',
        updatedAt: 400,
        mutation: {
          runId: firstRecord.run.runId,
          step: { stepIndex: 0, status: 'running', outputArtifacts: ['artifact-interleaved'] },
        },
      })?.changed).toBe(true)

      expect(staleSnapshot.runs).toHaveLength(1)
      expect(mutationRunIds).toEqual([firstRecord.run.runId, secondRecord.run.runId])
      const ledger = firstStore.readRaw('session-1')!
      expect(ledger.runs).toHaveLength(2)
      expect(ledger.runs.find((run) => run.runId === firstRecord.run.runId)?.metadata)
        .toMatchObject({ executorState: 'retained' })
      expect(ledger.stepsByRunId[firstRecord.run.runId]?.[0]).toMatchObject({
        status: 'running',
        outputArtifacts: ['artifact-interleaved'],
      })
    } finally {
      database.close()
    }
  })

  it('taints a ledger row changed without the Main authority digest', () => {
    const database = createDatabase()
    try {
      const store = createRuntimeWorkflowRunLedgerStore(database)
      const record = createWorkflowRunLedgerRecord({
        workflowId: 'workflow-provenance',
        workflowVersion: '1.0.0',
        sessionId: 'session-1',
        stepLabels: ['Write'],
        metadata: {
          runtimeWorkflowRunAuthority: {
            schemaVersion: 1,
            owner: 'main-runtime-workflow-run-service',
            kind: 'registered_execution',
            executable: true,
            workflowId: 'workflow-provenance',
            workflowVersion: '1.0.0',
            recordedAtMs: 100,
          },
        },
        nowMs: 100,
      })
      store.upsertRecord({ sessionId: 'session-1', record, updatedAt: 100 })
      const forgedLedger = upsertWorkflowRunLedgerRecord(
        normalizeWorkflowRunLedgerSnapshot({}, 1),
        { ...record, run: { ...record.run, status: 'failed', metadata: { ...record.run.metadata, forgedByRenderer: true } } },
        200,
      )
      database.prepare(`
        UPDATE runtime_workflow_run_ledgers SET updated_at = ?, ledger_json = ? WHERE session_id = ?
      `).run(200, JSON.stringify(forgedLedger), 'session-1')

      const repaired = store.readRaw('session-1')
      expect(repaired?.runs[0]).toMatchObject({
        status: 'failed',
        metadata: {
          forgedByRenderer: true,
          runtimeWorkflowRunAuthority: {
            owner: 'legacy-renderer-import',
            kind: 'legacy_import',
            executable: false,
            source: 'renderer_sqlite_ledger',
          },
        },
      })
      const authority = database.prepare(`
        SELECT authority_version, ledger_sha256 FROM runtime_workflow_run_ledger_authority WHERE session_id = ?
      `).get('session-1') as { authority_version: number; ledger_sha256: string }
      expect(authority).toMatchObject({ authority_version: 1 })
      expect(authority.ledger_sha256).toMatch(/^[0-9a-f]{64}$/u)
    } finally {
      database.close()
    }
  })

  it('migrates legacy metadata once and notifies subscribers only after commit', () => {
    const database = createDatabase()
    try {
      const record = createWorkflowRunLedgerRecord({
        workflowId: 'workflow-legacy',
        workflowVersion: '1.0.0',
        sessionId: 'session-1',
        stepLabels: ['Legacy'],
        nowMs: 100,
      })
      const legacy = upsertWorkflowRunLedgerRecord(normalizeWorkflowRunLedgerSnapshot({}, 90), record, 100)
      dbMock.getSessionMetadata.mockReturnValue({ runtimeWorkflowRunLedger: legacy })
      const store = createRuntimeWorkflowRunLedgerStore(database)
      const updates: Array<{ reason: string; inTransaction: boolean }> = []
      const unsubscribe = store.onCommitted((update) => updates.push({
        reason: update.reason,
        inTransaction: database.inTransaction,
      }))

      expect(store.readRaw('session-1')?.runs[0]?.metadata).toMatchObject({
        runtimeWorkflowRunAuthority: {
          owner: 'legacy-renderer-import',
          kind: 'legacy_import',
          executable: false,
          source: 'session_metadata',
        },
      })
      expect(store.readRaw('session-1')?.runs).toHaveLength(1)
      expect(dbMock.getSessionMetadata).toHaveBeenCalledTimes(1)
      expect(updates).toEqual([{ reason: 'legacy_migration', inTransaction: false }])
      unsubscribe()
      store.mutate({
        sessionId: 'session-1',
        mutation: { runId: record.run.runId, metadata: { afterUnsubscribe: true } },
        updatedAt: 200,
      })
      expect(updates).toHaveLength(1)
    } finally {
      database.close()
    }
  })

  it('imports Renderer legacy records missing-only in one durable transaction', () => {
    const database = createDatabase()
    try {
      const firstStore = createRuntimeWorkflowRunLedgerStore(database)
      const canonical = createWorkflowRunLedgerRecord({
        workflowId: 'workflow-canonical',
        workflowVersion: '1.0.0',
        sessionId: 'session-1',
        stepLabels: ['Canonical'],
        metadata: { owner: 'main' },
        nowMs: 100,
      })
      const missing = createWorkflowRunLedgerRecord({
        workflowId: 'workflow-imported',
        workflowVersion: '1.0.0',
        sessionId: 'session-1',
        stepLabels: ['Imported'],
        metadata: { owner: 'legacy' },
        nowMs: 200,
      })
      firstStore.upsertRecord({ sessionId: 'session-1', record: canonical, updatedAt: 100 })
      expect(firstStore.importLegacyRecordsOnce({ sessionId: 'session-1', records: [], importedAt: 250 })).toMatchObject({
        alreadyImported: false,
        importedRunCount: 0,
        skippedRunCount: 0,
      })
      const updates: string[] = []
      firstStore.onCommitted((update) => updates.push(update.reason))

      const imported = firstStore.importLegacyRecordsOnce({
        sessionId: 'session-1',
        records: [{ ...canonical, run: { ...canonical.run, metadata: { owner: 'renderer' } } }, missing],
        importedAt: 300,
      })

      expect(imported).toMatchObject({ alreadyImported: false, importedRunCount: 1, skippedRunCount: 1 })
      expect(imported?.ledger.runs.find((run) => run.runId === canonical.run.runId)?.metadata).toEqual({ owner: 'main' })
      expect(updates).toContain('legacy_renderer_import')

      const later = createWorkflowRunLedgerRecord({
        workflowId: 'workflow-later',
        workflowVersion: '1.0.0',
        sessionId: 'session-1',
        stepLabels: ['Later'],
        nowMs: 400,
      })
      const restartedStore = createRuntimeWorkflowRunLedgerStore(database)
      const repeated = restartedStore.importLegacyRecordsOnce({
        sessionId: 'session-1',
        records: [later],
        importedAt: 500,
      })
      expect(repeated).toMatchObject({ alreadyImported: true, importedRunCount: 0, skippedRunCount: 1 })
      expect(restartedStore.readRaw('session-1')?.runs.some((run) => run.runId === later.run.runId)).toBe(false)
    } finally {
      database.close()
    }
  })
})

describe('runtime evidence promotion', () => {
  const mutateSpy = vi.fn()

  beforeEach(() => {
    mutateSpy.mockReset()
    hooksMock.mutateLedgerOverride = mutateSpy
    hooksMock.promoteTodoOverride = null
    dbMock.listSessions.mockReset().mockReturnValue([])
  })

  function verificationPolicy(status: RuntimeVerificationPolicy['status']): RuntimeVerificationPolicy {
    return {
      schemaVersion: 1,
      policyId: 'quality-1',
      status,
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:01:00.000Z',
      touchedFiles: ['src/example.ts'],
      checks: [{
        id: 'check-1',
        kind: 'test',
        title: 'Run focused test',
        status: status === 'failed' ? 'failed' : status === 'passed' ? 'passed' : 'running',
        required: true,
        createdAt: '2026-08-01T00:00:00.000Z',
        updatedAt: '2026-08-01T00:01:00.000Z',
        command: 'npm test',
        files: ['src/example.ts'],
      }],
    }
  }

  function workflowLedger() {
    const older = createWorkflowRunLedgerRecord({
      workflowId: 'workflow-1',
      workflowVersion: '1.0.0',
      sessionId: 'session-1',
      planId: 'plan-1',
      stepLabels: ['Older'],
      metadata: createMainPlanEvidenceWorkflowRunAuthority(10),
      nowMs: 10,
    })
    const newer = createWorkflowRunLedgerRecord({
      workflowId: 'workflow-2',
      workflowVersion: '1.0.0',
      sessionId: 'session-1',
      planId: 'plan-1',
      stepLabels: ['Newer'],
      metadata: createMainPlanEvidenceWorkflowRunAuthority(20),
      nowMs: 20,
    })
    return {
      older,
      newer,
      ledger: upsertWorkflowRunLedgerRecord(
        upsertWorkflowRunLedgerRecord(normalizeWorkflowRunLedgerSnapshot({}, 1), older, 10),
        newer,
        20,
      ),
    }
  }

  function todoList(input: Partial<RuntimeTodoList['items'][number]> = {}): RuntimeTodoList {
    return {
      schemaVersion: 1,
      listId: 'todo-list-1',
      sessionId: 'session-1',
      createdAt: '2026-08-01T00:00:00.000Z',
      updatedAt: '2026-08-01T00:01:00.000Z',
      items: [{
        id: 'todo-1',
        title: 'Verify behavior',
        status: 'blocked',
        createdAt: '2026-08-01T00:00:00.000Z',
        updatedAt: '2026-08-01T00:01:00.000Z',
        ...input,
      }],
    }
  }

  it('prefers an explicit workflow run over the newest session fallback', () => {
    const { older, ledger } = workflowLedger()
    const promotion = createRuntimeQualityGateWorkflowEvidence({
      policy: verificationPolicy('passed'),
      ledger,
      sessionId: 'session-1',
      planId: 'plan-1',
      workflowRunId: older.run.runId,
      nowMs: 50,
    })

    expect(promotion?.runId).toBe(older.run.runId)
    expect(promotion?.mutation.step).toMatchObject({ status: 'success', completedAtMs: 50 })
  })

  it('maps blocked todo workflow evidence to failure', () => {
    const { older, ledger } = workflowLedger()
    const promotion = createRuntimeTodoWorkflowEvidence({
      list: todoList({ workflowRunId: older.run.runId }),
      ledger,
      sessionId: 'session-1',
      planId: 'plan-1',
      nowMs: 60,
    })
    expect(promotion?.runId).toBe(older.run.runId)
    expect(promotion?.mutation.step).toMatchObject({ status: 'failed', completedAtMs: 60 })
  })

  it('atomically promotes evidence without overwriting an interleaved step update', () => {
    const { newer, ledger } = workflowLedger()
    let liveLedger = ledger
    mutateSpy.mockImplementation((input: {
      mutation: WorkflowRunLedgerMutation | ((ledger: WorkflowRunLedger) => WorkflowRunLedgerMutation | null)
    }) => {
      liveLedger = updateWorkflowRunLedger(liveLedger, {
        runId: newer.run.runId,
        step: { stepIndex: 0, status: 'running', outputArtifacts: ['artifact-interleaved'] },
      }, 30)
      const mutation = typeof input.mutation === 'function' ? input.mutation(liveLedger) : input.mutation
      if (!mutation) return { changed: false, ledger: liveLedger }
      liveLedger = updateWorkflowRunLedger(liveLedger, mutation, 40)
      return { changed: true, ledger: liveLedger }
    })

    expect(promoteRuntimeQualityGateEvidence({
      sessionId: 'session-1',
      policy: verificationPolicy('passed'),
    })).toEqual({ ok: true, workflowChanged: true })

    expect(mutateSpy).toHaveBeenCalledOnce()
    expect(liveLedger.stepsByRunId[newer.run.runId]?.[0]).toMatchObject({
      status: 'success',
      outputArtifacts: ['artifact-interleaved'],
      checks: ['passed: npm test'],
    })
    expect(liveLedger.runs.find((run) => run.runId === newer.run.runId)).toMatchObject({
      artifactIds: ['artifact-interleaved'],
      metadata: {
        lastRuntimeQualityGateId: 'quality-1',
        lastRuntimeQualityGateStatus: 'passed',
      },
    })
  })

  it('never mutates executable or legacy-imported WorkflowRuns', () => {
    const profile: WorkflowProfile = {
      id: 'workflow-executable',
      name: 'Executable',
      version: '1.0.0',
      description: 'Executable workflow.',
      category: 'test',
      source: 'official',
      lifecycle: 'active',
      steps: [{ id: 'run', label: 'Run', goal: 'Run.' }],
    }
    const executable = createWorkflowRunLedgerRecord({
      workflowId: profile.id,
      workflowVersion: profile.version,
      sessionId: 'session-1',
      planId: 'plan-1',
      stepLabels: ['Run'],
      metadata: createMainRegisteredWorkflowRunAuthority(profile, 30),
      nowMs: 30,
    })
    const legacy = createWorkflowRunLedgerRecord({
      workflowId: 'workflow-legacy',
      workflowVersion: '1.0.0',
      sessionId: 'session-1',
      planId: 'plan-1',
      stepLabels: ['Legacy'],
      metadata: createLegacyWorkflowRunAuthority('renderer_local_storage', 40),
      nowMs: 40,
    })
    const ledger = upsertWorkflowRunLedgerRecord(
      upsertWorkflowRunLedgerRecord(normalizeWorkflowRunLedgerSnapshot({}, 1), executable, 30),
      legacy,
      40,
    )

    expect(createRuntimeQualityGateWorkflowEvidence({
      policy: verificationPolicy('failed'),
      ledger,
      sessionId: 'session-1',
      workflowRunId: executable.run.runId,
    })).toBeNull()
    expect(createRuntimeTodoWorkflowEvidence({
      list: todoList({ workflowRunId: legacy.run.runId }),
      ledger,
      sessionId: 'session-1',
    })).toBeNull()
  })
})

describe('runtime todo persistence and explicit updates', () => {
  const sessionId = 'todo-session'
  const promoteSpy = vi.fn()
  let database: Database.Database
  let store: ReturnType<typeof createRuntimeTodoLedgerStore>

  const currentList = () => applyRuntimeTodoUpdate(null, {
    items: [{ id: 'one', title: 'Keep this task', status: 'pending' }],
  }, { sessionId })

  function savedBytes(): string | undefined {
    return (database.prepare('SELECT todo_json FROM runtime_todo_ledgers WHERE session_id = ?').get(sessionId) as { todo_json: string } | undefined)?.todo_json
  }

  beforeAll(() => {
    database = new Database(':memory:')
    database.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, metadata TEXT)')
    store = createRuntimeTodoLedgerStore(database)
  })

  beforeEach(() => {
    database.exec('DELETE FROM runtime_todo_ledgers; DELETE FROM sessions')
    database.prepare('INSERT INTO sessions VALUES (?, ?)').run(sessionId, '{}')
    hooksMock.broadcast.mockReset()
    promoteSpy.mockReset()
    hooksMock.mutateLedgerOverride = null
    hooksMock.promoteTodoOverride = promoteSpy
    dbMock.getDb.mockReset().mockReturnValue(database)
    dbMock.getSessionMetadata.mockReset().mockImplementation((id: string) => {
      const row = database.prepare('SELECT metadata FROM sessions WHERE id = ?').get(id) as { metadata: string } | undefined
      return row ? JSON.parse(row.metadata) as unknown : null
    })
  })

  afterAll(() => {
    database.close()
  })

  it('retains the whole stored list when a later update item is blank', () => {
    store.persist({ sessionId, todoList: currentList() })
    const before = savedBytes()
    const result = updateRuntimeTodos({
      sessionId,
      todos: [
        { content: 'Valid replacement', status: 'completed' },
        { content: ' \n\t ', status: 'pending' },
      ],
    })
    expect(result).toMatchObject({ ok: false, error: 'runtime_todo_update_invalid' })
    expect(savedBytes()).toBe(before)
    expect(hooksMock.broadcast).not.toHaveBeenCalled()
    expect(promoteSpy).not.toHaveBeenCalled()
  })

  it.each([
    ['invalid JSON', (): string => '{"schemaVersion":1,', 'runtime_todo_storage_invalid'],
    ['future version', (): string => JSON.stringify({ ...currentList(), schemaVersion: 2, future: { keep: true } }), 'runtime_todo_storage_unsupported'],
    ['unrecognized fields', (): string => JSON.stringify({ ...currentList(), future: { keep: true } }), 'runtime_todo_storage_unsupported'],
    ['invalid stored item', (): string => JSON.stringify({ ...currentList(), items: [{ title: ' ' }] }), 'runtime_todo_storage_invalid'],
    ['non-string list data', (): string => JSON.stringify({ ...currentList(), title: { retained: true } }), 'runtime_todo_storage_invalid'],
    ['unknown stored status', (): string => JSON.stringify({ ...currentList(), items: [{ ...currentList().items[0], status: 'future_status' }] }), 'runtime_todo_storage_invalid'],
    ['non-string evidence data', (): string => JSON.stringify({ ...currentList(), items: [{ ...currentList().items[0], evidenceRefs: [{ kind: 'tool', label: { retained: true } }] }] }), 'runtime_todo_storage_invalid'],
  ] as const)('does not overwrite %s or restore stale metadata over it', (_label, bytes, error) => {
    const original = bytes()
    database.prepare('INSERT INTO runtime_todo_ledgers VALUES (?, ?, ?)').run(sessionId, 1, original)
    database.prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(JSON.stringify({ runtimeTodoList: currentList() }), sessionId)

    expect(updateRuntimeTodos({ sessionId, todos: [{ content: 'Replacement', status: 'pending' }] }))
      .toMatchObject({ ok: false, error })
    expect(savedBytes()).toBe(original)
    expect(readRuntimeTodoList(sessionId)).toBeNull()
    expect(savedBytes()).toBe(original)
    expect(hooksMock.broadcast).not.toHaveBeenCalled()
  })

  it('blocks a direct save over a future record', () => {
    const original = JSON.stringify({ ...currentList(), schemaVersion: 2 })
    database.prepare('INSERT INTO runtime_todo_ledgers VALUES (?, ?, ?)').run(sessionId, 1, original)
    expect(() => store.persist({ sessionId, todoList: currentList() })).toThrow(/unsupported/u)
    expect(savedBytes()).toBe(original)
  })

  it('retains future metadata without migrating or overwriting it', () => {
    const metadata = JSON.stringify({ runtimeTodoList: { ...currentList(), schemaVersion: 2, future: true } })
    database.prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(metadata, sessionId)
    expect(updateRuntimeTodos({ sessionId, todos: [] })).toMatchObject({ ok: false, error: 'runtime_todo_storage_unsupported' })
    expect(savedBytes()).toBeUndefined()
    expect(database.prepare('SELECT metadata FROM sessions WHERE id = ?').get(sessionId)).toEqual({ metadata })
  })

  it('migrates a recognized legacy list and still permits an explicit clear', () => {
    const metadata = JSON.stringify({ runtimeTodoList: currentList(), unrelated: 'retained' })
    database.prepare('UPDATE sessions SET metadata = ? WHERE id = ?').run(metadata, sessionId)
    expect(readRuntimeTodoList(sessionId)?.items).toHaveLength(1)
    expect(savedBytes()).toBeDefined()
    expect(updateRuntimeTodos({ sessionId, todos: [] })).toMatchObject({ ok: true, todoList: { items: [] } })
    expect(JSON.parse(savedBytes()!).items).toEqual([])
    expect(database.prepare('SELECT metadata FROM sessions WHERE id = ?').get(sessionId)).toEqual({ metadata })
  })
})
