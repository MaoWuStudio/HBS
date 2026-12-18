// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'

import type { ProviderImageSidecar } from '../../providers/assets/provider-image-sidecar'
import type { HbsTurnPermissionState } from '../../tools/permissions/turn-permission-state'
import {
  createRuntimeDurableExecutionOutboxProjector,
  type RuntimeDurableExecutionLedgerAppender,
} from '../runtime-events/runtime-durable-execution-outbox-projector'
import { digestCanonicalRuntimeJson } from './canonical-runtime-json'
import {
  MainHostDurableExecutionObserverError,
  type MainHostDurableExecutionAdmissionInput,
  type MainHostDurableExecutionObserver,
} from './main-host-durable-execution-observer'
import {
  createRuntimeDurableExecutionStore,
  type RuntimeDurableExecutionAdmissionInput,
  type RuntimeDurableExecutionStore,
} from './runtime-durable-execution-store'

const appDatabaseMock = vi.hoisted(() => ({ getDb: vi.fn() }))
const transactionDependencies = vi.hoisted(() => ({
  executeCapability: vi.fn(),
  issueBaselineGrant: vi.fn(),
}))

vi.mock('../../persistence/database/app-database', () => appDatabaseMock)
vi.mock('./runtime-capability-executor', () => ({
  executeCapability: transactionDependencies.executeCapability,
}))
vi.mock('../../tools/permissions/baseline-tool-execution-grant', () => ({
  issueHbsBaselineToolExecutionGrant: transactionDependencies.issueBaselineGrant,
}))

import { createMainHostRuntimeCapabilityExecutionTransaction } from './main-host-runtime-capability-execution-transaction'
import {
  getMainHostDurableExecutionObserver,
  initializeRuntimeDurableExecutionControlPlane,
  initializeRuntimeDurableExecutionControlPlaneWithDependencies,
  resolveMainHostDurableExecutionObserver,
  shutdownRuntimeDurableExecutionControlPlane,
} from './runtime-durable-execution-control-plane'

describe('runtime durable execution control plane', () => {
  const OBSERVED_AT = '2026-08-29T08:00:00.000Z'
  const INTENT_DIGEST = 'a'.repeat(64)
  const CAPABILITY_DIGEST = 'b'.repeat(64)
  const WORKSPACE_DIGEST = 'c'.repeat(64)

  const databases: Database.Database[] = []

  afterEach(() => {
    shutdownRuntimeDurableExecutionControlPlane()
    appDatabaseMock.getDb.mockReset()
    for (const database of databases.splice(0)) database.close()
  })

  type LedgerMode = 'accepted' | 'duplicate' | 'denied' | 'throw'

  function createFixture() {
    const database = new Database(':memory:')
    databases.push(database)
    database.pragma('foreign_keys = ON')
    const store = createRuntimeDurableExecutionStore(database)
    let mode: LedgerMode = 'accepted'
    const append = vi.fn(() => {
      if (mode === 'throw') throw new Error('fault_injected_ledger_failure')
      return {
        accepted: mode === 'accepted' ? [{}] : [],
        duplicates: mode === 'duplicate' ? [{}] : [],
        denied: mode === 'denied' ? [{}] : [],
        skipped: [],
      }
    })
    return {
      store,
      ledger: { appendRuntimeDurableExecutionRecord: append } satisfies RuntimeDurableExecutionLedgerAppender,
      setLedgerMode(nextMode: LedgerMode) { mode = nextMode },
      append,
    }
  }

  function admission(invocationId: string): RuntimeDurableExecutionAdmissionInput {
    return {
      invocationId,
      intentDigest: INTENT_DIGEST,
      capabilityDigest: CAPABILITY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      capabilityId: 'builtin:file_write:v1',
      capabilityName: 'file_write',
      sessionId: 'session-1',
      observedAt: OBSERVED_AT,
    }
  }

  function createPublishedObserverHarness() {
    let published: MainHostDurableExecutionObserver | undefined
    return {
      publishObserver(observer: MainHostDurableExecutionObserver | undefined) { published = observer },
      getPublished() { return published },
    }
  }

  function hostAdmission(stableInvocationIdentity: string): MainHostDurableExecutionAdmissionInput {
    return {
      sessionId: 'session-live',
      stableInvocationIdentity,
      capability: {
        id: 'builtin:file_write:v1',
        name: 'file_write' as const,
        kind: 'builtin.tool',
        actionKind: 'write' as const,
        sourceRef: { kind: 'builtin', id: 'builtin:file_write:v1', name: 'file_write' },
      },
      args: { path: 'relative-only.txt', content: 'private content is never persisted' },
      workspaceId: 'workspace-1',
      workspaceRoot: 'D:/workspace',
    }
  }

  function expectProjectionFailure(operation: () => unknown): void {
    try {
      operation()
      throw new Error('expected durable projection failure')
    } catch (error) {
      expect(error).toBeInstanceOf(MainHostDurableExecutionObserverError)
      expect((error as MainHostDurableExecutionObserverError).code).toBe('main_host_durable_execution_projection_failed')
    }
  }

  it('publishes through the production resolver and shutdown clears readiness', async () => {
    const database = new Database(':memory:')
    databases.push(database)
    database.pragma('foreign_keys = ON')
    appDatabaseMock.getDb.mockReturnValue(database)
    const ledger: RuntimeDurableExecutionLedgerAppender = {
      appendRuntimeDurableExecutionRecord: vi.fn(() => ({ accepted: [{}], duplicates: [], denied: [], skipped: [] })),
    }

    const initialization = initializeRuntimeDurableExecutionControlPlane({ ledger })
    const resolved = await resolveMainHostDurableExecutionObserver()

    await expect(initialization).resolves.toMatchObject({ status: 'ready' })
    expect(resolved).toBeDefined()
    expect(getMainHostDurableExecutionObserver()).toBe(resolved)

    shutdownRuntimeDurableExecutionControlPlane()
    expect(getMainHostDurableExecutionObserver()).toBeUndefined()
    await expect(resolveMainHostDurableExecutionObserver()).resolves.toBeUndefined()
    expectProjectionFailure(() => resolved?.admit(hostAdmission('call-after-shutdown-1')))
  })

  it.each([1, 501])('finishes slow production recovery without rejecting a later batch (%s old executions)', async count => {
    const fixture = createFixture()
    appDatabaseMock.getDb.mockReturnValue(databases.at(-1)!)
    for (let index = 0; index < count; index++) fixture.store.admit(admission(index.toString(16).padStart(64, '0')))
    let slow = true
    fixture.append.mockImplementation(() => {
      if (slow) { slow = false; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_100) }
      return { accepted: [{}], duplicates: [], denied: [], skipped: [] }
    })
    const first = initializeRuntimeDurableExecutionControlPlane({ ledger: fixture.ledger })
    expect(initializeRuntimeDurableExecutionControlPlane({ ledger: fixture.ledger })).toBe(first)
    const summary = await first
    expect(summary).toEqual({ status: 'ready', recovered: count, projected: count * 2 })
    const [left, right] = await Promise.all([resolveMainHostDurableExecutionObserver(), resolveMainHostDurableExecutionObserver()])
    expect(left).toBeDefined(); expect(right).toBe(left)
    expect(appDatabaseMock.getDb).toHaveBeenCalledOnce()
    expect(fixture.store.listPendingOutbox(1)).toEqual([])
    expect(fixture.append).toHaveBeenCalledTimes(count * 2)
    expect(fixture.store.get('0'.repeat(64))).toMatchObject({ state: 'unknown', version: 2 })
    expect(left!.admit(hostAdmission('new-independent-work')).kind).toBe('fresh')
    expect(fixture.store.get('0'.repeat(64))).toMatchObject({ state: 'unknown', version: 2 })
  }, 10_000)

  it('keeps the production resolver fail-closed when initialization fails', async () => {
    appDatabaseMock.getDb.mockImplementation(() => { throw new Error('fault_injected_database_unavailable') })
    const ledger: RuntimeDurableExecutionLedgerAppender = {
      appendRuntimeDurableExecutionRecord: vi.fn(() => ({ accepted: [{}], duplicates: [], denied: [], skipped: [] })),
    }

    await expect(initializeRuntimeDurableExecutionControlPlane({ ledger })).resolves.toEqual({
      status: 'unavailable',
      reasonCode: 'runtime_durable_execution_control_plane_unavailable',
      recovered: 0,
      projected: 0,
    })
    expect(getMainHostDurableExecutionObserver()).toBeUndefined()
    await expect(resolveMainHostDurableExecutionObserver()).resolves.toBeUndefined()
  })

  it('does not let a resolver waiting across shutdown enter a later lifecycle', async () => {
    const database = new Database(':memory:')
    databases.push(database)
    database.pragma('foreign_keys = ON')
    appDatabaseMock.getDb.mockReturnValue(database)
    const ledger: RuntimeDurableExecutionLedgerAppender = {
      appendRuntimeDurableExecutionRecord: vi.fn(() => ({ accepted: [{}], duplicates: [], denied: [], skipped: [] })),
    }

    const initialization = initializeRuntimeDurableExecutionControlPlane({ ledger })
    const resolving = resolveMainHostDurableExecutionObserver()
    shutdownRuntimeDurableExecutionControlPlane()

    await expect(resolving).resolves.toBeUndefined()
    await expect(initialization).resolves.toMatchObject({ status: 'unavailable' })
    expect(getMainHostDurableExecutionObserver()).toBeUndefined()
  })

  it('recovers admitted rows in batches, drains every transition, then publishes', async () => {
    const fixture = createFixture()
    const firstInvocationId = '1'.repeat(64)
    const secondInvocationId = '2'.repeat(64)
    fixture.store.admit(admission(firstInvocationId))
    fixture.store.admit(admission(secondInvocationId))
    const observerHarness = createPublishedObserverHarness()
    const yieldToEventLoop = vi.fn(async () => {})

    const summary = await initializeRuntimeDurableExecutionControlPlaneWithDependencies({
      store: fixture.store,
      projector: createRuntimeDurableExecutionOutboxProjector({ store: fixture.store, ledger: fixture.ledger, now: () => OBSERVED_AT }),
      publishObserver: observerHarness.publishObserver,
      now: () => OBSERVED_AT,
      recoveryPolicy: { batchLimit: 1, maxRows: 20, maxWallClockMs: 1_000, now: () => 0, yieldToEventLoop },
    })

    expect(summary).toEqual({ status: 'ready', recovered: 2, projected: 4 })
    expect(fixture.store.get(firstInvocationId)).toMatchObject({ state: 'unknown', version: 2 })
    expect(fixture.store.get(secondInvocationId)).toMatchObject({ state: 'unknown', version: 2 })
    expect(fixture.store.listPendingOutbox(1)).toEqual([])
    expect(fixture.store.listBlockedOutbox(1)).toEqual([])
    expect(fixture.append).toHaveBeenCalledTimes(4)
    expect(observerHarness.getPublished()).toBeDefined()
    expect(yieldToEventLoop).toHaveBeenCalled()
  })

  it('accepts an exact ledger duplicate and synchronously acknowledges the committed row', async () => {
    const fixture = createFixture()
    fixture.setLedgerMode('duplicate')
    const observerHarness = createPublishedObserverHarness()
    const projector = createRuntimeDurableExecutionOutboxProjector({ store: fixture.store, ledger: fixture.ledger, now: () => OBSERVED_AT })
    const summary = await initializeRuntimeDurableExecutionControlPlaneWithDependencies({
      store: fixture.store,
      projector,
      publishObserver: observerHarness.publishObserver,
      now: () => OBSERVED_AT,
      recoveryPolicy: { now: () => 0, yieldToEventLoop: async () => {} },
    })
    expect(summary.status).toBe('ready')

    const admitted = observerHarness.getPublished()?.admit(hostAdmission('call-duplicate-1'))
    expect(admitted?.kind).toBe('fresh')
    const invocationId = admitted?.kind === 'fresh' ? admitted.lease.invocationId : undefined
    expect(invocationId).toBeDefined()
    const record = invocationId ? fixture.store.get(invocationId) : undefined
    expect(record && fixture.store.getOutbox(record.lastOutboxId)).toMatchObject({ invocationId, state: 'projected' })
    expect(fixture.store.listPendingOutbox(1)).toEqual([])
    expect(observerHarness.getPublished()).toBeDefined()
  })

  it('rejects a projected acknowledgement for any outbox other than the exact commit', async () => {
    const fixture = createFixture()
    const observerHarness = createPublishedObserverHarness()
    const mismatchedStore: RuntimeDurableExecutionStore = {
      ...fixture.store,
      getOutbox(outboxId) {
        const row = fixture.store.getOutbox(outboxId)
        return row
          ? Object.freeze({ ...row, outboxId: `runtime-durable-execution:${'f'.repeat(64)}:${row.sequence}`, invocationId: 'f'.repeat(64) })
          : undefined
      },
    }
    const projector = createRuntimeDurableExecutionOutboxProjector({ store: mismatchedStore, ledger: fixture.ledger, now: () => OBSERVED_AT })
    const summary = await initializeRuntimeDurableExecutionControlPlaneWithDependencies({
      store: mismatchedStore,
      projector,
      publishObserver: observerHarness.publishObserver,
      now: () => OBSERVED_AT,
      recoveryPolicy: { now: () => 0, yieldToEventLoop: async () => {} },
    })
    expect(summary.status).toBe('ready')
    const observer = observerHarness.getPublished()

    expectProjectionFailure(() => observer?.admit(hostAdmission('call-mismatched-ack-1')))
    expect(observerHarness.getPublished()).toBe(observer)
    expect(fixture.store.listPendingOutbox(1)).toHaveLength(1)
    expect(fixture.store.listBlockedOutbox(1)).toEqual([])
  })

  it('keeps a failed projection pending and admits a separate operation', async () => {
    const fixture = createFixture()
    const observerHarness = createPublishedObserverHarness()
    const projector = createRuntimeDurableExecutionOutboxProjector({ store: fixture.store, ledger: fixture.ledger, now: () => OBSERVED_AT })
    const summary = await initializeRuntimeDurableExecutionControlPlaneWithDependencies({
      store: fixture.store,
      projector,
      publishObserver: observerHarness.publishObserver,
      now: () => OBSERVED_AT,
      recoveryPolicy: { now: () => 0, yieldToEventLoop: async () => {} },
    })
    expect(summary.status).toBe('ready')
    const observer = observerHarness.getPublished()
    fixture.setLedgerMode('throw')

    expectProjectionFailure(() => observer?.admit(hostAdmission('call-pending-1')))
    expect(observerHarness.getPublished()).toBe(observer)
    expect(fixture.store.listPendingOutbox(1)).toHaveLength(1)
    expect(fixture.store.listBlockedOutbox(1)).toEqual([])

    const appendCallsAfterFailure = fixture.append.mock.calls.length
    fixture.setLedgerMode('accepted')
    expect(observer?.admit(hostAdmission('call-pending-1'))).toMatchObject({ kind: 'blocked', state: 'admitted' })
    expect(observer?.admit(hostAdmission('independent-file-1'))).toMatchObject({ kind: 'fresh' })
    expect(fixture.append).toHaveBeenCalledTimes(appendCallsAfterFailure + 1)
    expect(fixture.store.listPendingOutbox(10)).toHaveLength(1)
  })

  it('retains a blocked projection and admits a separate operation after recovery', async () => {
    const fixture = createFixture()
    const observerHarness = createPublishedObserverHarness()
    const projector = createRuntimeDurableExecutionOutboxProjector({ store: fixture.store, ledger: fixture.ledger, now: () => OBSERVED_AT })
    const summary = await initializeRuntimeDurableExecutionControlPlaneWithDependencies({
      store: fixture.store,
      projector,
      publishObserver: observerHarness.publishObserver,
      now: () => OBSERVED_AT,
      recoveryPolicy: { now: () => 0, yieldToEventLoop: async () => {} },
    })
    expect(summary.status).toBe('ready')
    const observer = observerHarness.getPublished()
    fixture.setLedgerMode('denied')

    expectProjectionFailure(() => observer?.admit(hostAdmission('call-blocked-1')))
    expect(observerHarness.getPublished()).toBe(observer)
    expect(fixture.store.listPendingOutbox(1)).toEqual([])
    expect(fixture.store.listBlockedOutbox(1)).toHaveLength(1)

    fixture.setLedgerMode('accepted')
    const recovered = await initializeRuntimeDurableExecutionControlPlaneWithDependencies({
      store: fixture.store,
      projector,
      publishObserver: observerHarness.publishObserver,
      now: () => OBSERVED_AT,
    })
    expect(recovered.status).toBe('ready')
    expect(observerHarness.getPublished()?.admit(hostAdmission('call-blocked-1'))).toMatchObject({ kind: 'blocked', state: 'unknown' })
    expect(observerHarness.getPublished()?.admit(hostAdmission('independent-after-recovery'))).toMatchObject({ kind: 'fresh' })
    expect(fixture.store.listBlockedOutbox(1)).toHaveLength(1)
  })

  it('enforces row and wall-clock recovery budgets accurately on boundary batches', async () => {
    const exhaustedFixture = createFixture()
    exhaustedFixture.store.admit(admission('3'.repeat(64)))
    exhaustedFixture.store.admit(admission('4'.repeat(64)))
    const exhaustedHarness = createPublishedObserverHarness()
    expect(await initializeRuntimeDurableExecutionControlPlaneWithDependencies({
      store: exhaustedFixture.store,
      projector: createRuntimeDurableExecutionOutboxProjector({ store: exhaustedFixture.store, ledger: exhaustedFixture.ledger, now: () => OBSERVED_AT }),
      publishObserver: exhaustedHarness.publishObserver,
      now: () => OBSERVED_AT,
      recoveryPolicy: { batchLimit: 1, maxRows: 1, maxWallClockMs: 1_000, now: () => 0, yieldToEventLoop: async () => {} },
    })).toEqual({ status: 'unavailable', reasonCode: 'runtime_durable_execution_recovery_budget_exhausted', recovered: 1, projected: 0 })
    expect(exhaustedHarness.getPublished()).toBeUndefined()

    const exactFixture = createFixture()
    const exactId = '5'.repeat(64)
    const exactAdmitted = exactFixture.store.admit(admission(exactId))
    exactFixture.store.markOutboxProjected(exactAdmitted.outbox.outboxId, OBSERVED_AT)
    const exactHarness = createPublishedObserverHarness()
    expect(await initializeRuntimeDurableExecutionControlPlaneWithDependencies({
      store: exactFixture.store,
      projector: createRuntimeDurableExecutionOutboxProjector({ store: exactFixture.store, ledger: exactFixture.ledger, now: () => OBSERVED_AT }),
      publishObserver: exactHarness.publishObserver,
      now: () => OBSERVED_AT,
      recoveryPolicy: { batchLimit: 1, maxRows: 1, maxWallClockMs: 1_000, now: () => 0, yieldToEventLoop: async () => {} },
    })).toEqual({ status: 'ready', recovered: 1, projected: 1 })
    expect(exactFixture.store.get(exactId)).toMatchObject({ state: 'unknown' })
    expect(exactHarness.getPublished()).toBeDefined()

    const slowFinalFixture = createFixture()
    const slowAdmitted = slowFinalFixture.store.admit(admission('6'.repeat(64)))
    slowFinalFixture.store.markOutboxProjected(slowAdmitted.outbox.outboxId, OBSERVED_AT)
    const slowHarness = createPublishedObserverHarness()
    let clock = 0
    slowFinalFixture.append.mockImplementation(() => { clock = 1_000; return { accepted: [{}], duplicates: [], denied: [], skipped: [] } })
    expect(await initializeRuntimeDurableExecutionControlPlaneWithDependencies({
      store: slowFinalFixture.store,
      projector: createRuntimeDurableExecutionOutboxProjector({ store: slowFinalFixture.store, ledger: slowFinalFixture.ledger, now: () => OBSERVED_AT }),
      publishObserver: slowHarness.publishObserver,
      now: () => OBSERVED_AT,
      recoveryPolicy: { batchLimit: 1, maxRows: 1, maxWallClockMs: 1_000, now: () => clock, yieldToEventLoop: async () => {} },
    })).toEqual({ status: 'ready', recovered: 1, projected: 1 })
    expect(slowHarness.getPublished()).toBeDefined()
  })
})

describe('Main Host Runtime capability execution transaction', () => {
  const SESSION_ID = 'session-main-host-transaction'
  const ENVIRONMENT_ID = 'environment-main-host-transaction'
  const STABLE_INVOCATION_ID = 'stable-invocation-1'
  const DURABLE_INVOCATION_ID = 'a'.repeat(64)

  const TURN_PERMISSION_STATE = Object.freeze({
    environmentId: ENVIRONMENT_ID,
    workspaceId: 'workspace-main-host-transaction',
    workspaceRoot: 'C:\\workspace',
  }) as unknown as Readonly<HbsTurnPermissionState>

  const EXECUTION_CONTEXT = Object.freeze({
    contextId: 'context-main-host-transaction',
    sessionId: SESSION_ID,
    actor: 'main-agent',
    runPosture: 'normal-task',
    persistence: 'runtime',
  }) satisfies ToolExecutionContext

  function completedResult(capability: Pick<RuntimeCapabilityEntry, 'id' | 'name'>): RuntimeCapabilityExecutionResult {
    return {
      ok: true,
      status: 'completed',
      capabilityId: capability.id,
      capabilityName: capability.name,
      startedAt: '2026-08-29T12:00:00.000Z',
      completedAt: '2026-08-29T12:00:01.000Z',
      durationMs: 1_000,
      output: { content: 'completed' },
      auditEvents: [{
        id: 'audit-main-host-transaction',
        capabilityId: capability.id,
        capabilityName: capability.name,
        phase: 'tool.completed',
        timestamp: '2026-08-29T12:00:01.000Z',
        severity: 'info',
      }],
    }
  }

  function createTestMediaSidecar(label: string) {
    return {
      mediaType: 'image/png' as const,
      byteLength: label.length,
      width: 1,
      height: 1,
      takeBase64: vi.fn(() => label),
      dispose: vi.fn(() => undefined),
      toJSON(): never { throw new Error('provider_image_sidecar_not_serializable') },
    }
  }

  function createTransaction(input: Readonly<{
    capabilities?: readonly RuntimeCapabilityEntry[]
    isExecutionOpen?: () => boolean
    durableExecutionObserver?: MainHostDurableExecutionObserver | null
    resolveDurableResultReplay?: (binding: Readonly<{ invocationId: string; resultDigest: string }>) => unknown | null | Promise<unknown | null>
  }> = {}) {
    const capabilities = input.capabilities ?? [createBuiltinCapability('run_command')]
    const activeMediaSidecars = new Set<ProviderImageSidecar>()
    const executionSignal = new AbortController().signal
    const transaction = createMainHostRuntimeCapabilityExecutionTransaction({
      capabilityEntries: capabilities,
      sessionId: SESSION_ID,
      turnPermissionState: TURN_PERMISSION_STATE,
      executionContext: EXECUTION_CONTEXT,
      workspacePath: 'C:\\workspace',
      model: 'model-main-host-transaction',
      reasoningEffort: 'high',
      executionSignal,
      isExecutionOpen: input.isExecutionOpen ?? (() => true),
      activeMediaSidecars,
      ...(Object.hasOwn(input, 'durableExecutionObserver') ? { resolveDurableExecutionObserver: () => input.durableExecutionObserver } : {}),
      ...(input.resolveDurableResultReplay ? { resolveDurableResultReplay: input.resolveDurableResultReplay } : {}),
    })
    return { transaction, activeMediaSidecars, executionSignal, capabilities }
  }

  function createDurableObserver() {
    const admittedLease = Object.freeze({ invocationId: DURABLE_INVOCATION_ID, version: 1, state: 'admitted' as const })
    const effectLease = Object.freeze({ invocationId: DURABLE_INVOCATION_ID, version: 2, state: 'effect' as const })
    const resultBinding = Object.freeze({ invocationId: DURABLE_INVOCATION_ID, resultDigest: 'b'.repeat(64) })
    const observer = {
      admit: vi.fn((_input): ReturnType<MainHostDurableExecutionObserver['admit']> => Object.freeze({ kind: 'fresh' as const, lease: admittedLease })),
      markEffect: vi.fn(() => effectLease),
      settleResult: vi.fn(() => resultBinding),
      settleUnknown: vi.fn(() => Object.freeze({ invocationId: DURABLE_INVOCATION_ID, state: 'unknown' as const })),
    } satisfies MainHostDurableExecutionObserver
    return { observer, admittedLease, effectLease, resultBinding }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    transactionDependencies.issueBaselineGrant.mockReturnValue(Object.freeze({ kind: 'test-baseline-grant' }))
  })

  it('binds one exact capability and stable invocation identity through canonical execution', async () => {
    const firstSidecar = createTestMediaSidecar('first')
    const duplicateSidecar = createTestMediaSidecar('duplicate')
    transactionDependencies.executeCapability.mockImplementation(async (request, options) => {
      options.onProviderMediaReady(firstSidecar)
      options.onProviderMediaReady(duplicateSidecar)
      return completedResult(request.capability)
    })
    const { transaction, activeMediaSidecars, executionSignal, capabilities } = createTransaction()
    const capability = capabilities[0]!

    expect(transaction.admit({ capabilityId: 'builtin:profile-tools:not-offered', args: {}, stableInvocationIdentity: STABLE_INVOCATION_ID }))
      .toEqual({ kind: 'rejected', reason: 'capability_not_offered', executionStage: 'pre_execution' })

    const admission = transaction.admit({
      capabilityId: capability.id,
      args: { command: 'Write-Output transaction' },
      stableInvocationIdentity: STABLE_INVOCATION_ID,
    })
    expect(admission).toMatchObject({
      kind: 'admitted',
      capability,
      request: {
        capability,
        sessionId: SESSION_ID,
        backendType: 'native_agent',
        workspacePath: 'C:\\workspace',
        model: 'model-main-host-transaction',
        reasoningEffort: 'high',
      },
    })
    if (admission.kind !== 'admitted') throw new Error(admission.reason)
    expect(admission.request).not.toHaveProperty('timeoutMs')

    const execution = await admission.execute()

    expect(transactionDependencies.issueBaselineGrant).toHaveBeenCalledWith({
      permissionState: TURN_PERMISSION_STATE,
      providerToolCallIdentity: STABLE_INVOCATION_ID,
      capabilityId: capability.id,
      args: admission.request.args,
    })
    expect(transactionDependencies.executeCapability).toHaveBeenCalledWith(
      admission.request,
      expect.objectContaining({
        signal: executionSignal,
        executionContext: EXECUTION_CONTEXT,
        providerToolCallIdentity: STABLE_INVOCATION_ID,
        permissionState: TURN_PERMISSION_STATE,
        baselineGrant: { kind: 'test-baseline-grant' },
      }),
    )
    expect(execution).toMatchObject({ kind: 'executed', result: { ok: true, capabilityId: capability.id, capabilityName: capability.name } })
    expect(activeMediaSidecars).toEqual(new Set([firstSidecar]))
    expect(duplicateSidecar.dispose).toHaveBeenCalledOnce()
    if (execution.kind !== 'executed') throw new Error(execution.reason)
    expect(execution.takeMediaSidecar()).toBe(firstSidecar)
    expect(execution.takeMediaSidecar()).toBeNull()
    expect(activeMediaSidecars).toHaveLength(0)

    expect(transaction.admit({ capabilityId: capability.id, args: { command: 'Write-Output replay' }, stableInvocationIdentity: STABLE_INVOCATION_ID }))
      .toEqual({ kind: 'rejected', reason: 'invocation_replayed', executionStage: 'pre_execution' })
  })

  it('fails closed before a file mutation when the durable observer is unavailable', async () => {
    const capability = createBuiltinCapability('file_write')
    const { transaction } = createTransaction({ capabilities: [capability] })
    const invocation = { capabilityId: capability.id, args: { path: 'note.txt', content: 'safe' }, stableInvocationIdentity: STABLE_INVOCATION_ID }
    const admission = transaction.admit(invocation)
    if (admission.kind !== 'admitted') throw new Error(admission.reason)

    await expect(admission.execute()).resolves.toEqual({ kind: 'rejected', reason: 'durable_observer_unavailable', executionStage: 'pre_execution' })
    expect(transactionDependencies.executeCapability).not.toHaveBeenCalled()
    expect(transaction.admit(invocation)).toMatchObject({ kind: 'admitted' })
  })

  it('records a file mutation effect and result before returning it', async () => {
    const capability = createBuiltinCapability('file_write')
    const durable = createDurableObserver()
    const effectEvidence = Object.freeze({
      evidenceCode: 'host_authorized_file_replace_committed' as const,
      capability: 'file_write' as const,
      contentDigest: 'sha256:content',
      created: true,
      byteLength: 4,
    })
    const result = completedResult(capability)
    transactionDependencies.executeCapability.mockImplementation(async (_request, options) => {
      options.onFileMutationEffectCommitted(effectEvidence)
      return result
    })
    const { transaction } = createTransaction({ capabilities: [capability], durableExecutionObserver: durable.observer })
    const admission = transaction.admit({
      capabilityId: capability.id,
      args: { path: 'note.txt', content: 'safe', optionalArg: undefined },
      stableInvocationIdentity: STABLE_INVOCATION_ID,
    })
    if (admission.kind !== 'admitted') throw new Error(admission.reason)
    expect(admission.request.args).toEqual({ path: 'note.txt', content: 'safe' })
    expect(admission.request.args).not.toHaveProperty('optionalArg')

    await expect(admission.execute()).resolves.toMatchObject({ kind: 'executed', result, durableResultBinding: durable.resultBinding })
    expect(durable.observer.admit).toHaveBeenCalledWith({
      sessionId: SESSION_ID,
      stableInvocationIdentity: STABLE_INVOCATION_ID,
      capability,
      args: { path: 'note.txt', content: 'safe' },
      workspaceId: 'workspace-main-host-transaction',
      workspaceRoot: 'C:\\workspace',
    })
    expect(durable.observer.markEffect).toHaveBeenCalledWith(durable.admittedLease, effectEvidence)
    expect(durable.observer.settleResult).toHaveBeenCalledWith(durable.effectLease, result)
    expect(durable.observer.settleUnknown).not.toHaveBeenCalled()
  })

  it('replays an exact durable file result without executing the mutation again', async () => {
    const capability = createBuiltinCapability('file_edit')
    const durable = createDurableObserver()
    const result = completedResult(capability)
    const resultDigest = digestCanonicalRuntimeJson(result)!
    durable.observer.admit.mockReturnValue(Object.freeze({ kind: 'result_recorded' as const, invocationId: DURABLE_INVOCATION_ID, resultDigest }))
    const resolveDurableResultReplay = vi.fn(() => result)
    const { transaction } = createTransaction({ capabilities: [capability], durableExecutionObserver: durable.observer, resolveDurableResultReplay })
    const invocation = { capabilityId: capability.id, args: { path: 'note.txt', old_text: 'before', new_text: 'after' }, stableInvocationIdentity: STABLE_INVOCATION_ID }
    const admission = transaction.admit(invocation)
    if (admission.kind !== 'admitted') throw new Error(admission.reason)

    expect(await admission.execute()).toMatchObject({
      kind: 'executed',
      result,
      durableResultBinding: { invocationId: DURABLE_INVOCATION_ID, resultDigest },
    })
    expect(resolveDurableResultReplay).toHaveBeenCalledWith({ invocationId: DURABLE_INVOCATION_ID, resultDigest })
    expect(transactionDependencies.executeCapability).not.toHaveBeenCalled()
    expect(transaction.admit(invocation)).toMatchObject({ kind: 'admitted' })
  })

  it.each([
    { label: 'missing replay authority', resolve: undefined, reason: 'durable_result_replay_unavailable' },
    { label: 'digest-divergent replay', resolve: () => completedResult(createBuiltinCapability('file_write')), reason: 'durable_result_replay_invalid' },
  ] as const)('blocks a $label without executing the mutation', async ({ resolve, reason }) => {
    const capability = createBuiltinCapability('file_write')
    const durable = createDurableObserver()
    durable.observer.admit.mockReturnValue(Object.freeze({ kind: 'result_recorded' as const, invocationId: DURABLE_INVOCATION_ID, resultDigest: 'e'.repeat(64) }))
    const { transaction } = createTransaction({
      capabilities: [capability],
      durableExecutionObserver: durable.observer,
      ...(resolve ? { resolveDurableResultReplay: resolve } : {}),
    })
    const admission = transaction.admit({
      capabilityId: capability.id,
      args: { path: 'note.txt', content: 'safe', optionalArg: undefined },
      stableInvocationIdentity: STABLE_INVOCATION_ID,
    })
    if (admission.kind !== 'admitted') throw new Error(admission.reason)

    await expect(admission.execute()).resolves.toMatchObject({ kind: 'rejected', reason })
    expect(transactionDependencies.executeCapability).not.toHaveBeenCalled()
  })

  it('blocks divergent or in-doubt durable mutation admissions without execution', async () => {
    const capability = createBuiltinCapability('file_write')
    const durable = createDurableObserver()
    durable.observer.admit
      .mockImplementationOnce(() => { throw new MainHostDurableExecutionObserverError('main_host_durable_execution_intent_diverged') })
      .mockReturnValueOnce(Object.freeze({ kind: 'blocked' as const, invocationId: DURABLE_INVOCATION_ID, state: 'effect' as const }))
    const { transaction } = createTransaction({ capabilities: [capability], durableExecutionObserver: durable.observer })
    const invocation = { capabilityId: capability.id, args: { path: 'note.txt', content: 'safe' }, stableInvocationIdentity: STABLE_INVOCATION_ID }

    for (const reason of ['durable_execution_intent_diverged', 'durable_execution_in_doubt'] as const) {
      const admission = transaction.admit(invocation)
      if (admission.kind !== 'admitted') throw new Error(admission.reason)
      await expect(admission.execute()).resolves.toMatchObject({ kind: 'rejected', reason })
    }
    expect(transactionDependencies.executeCapability).not.toHaveBeenCalled()
  })

  it('marks pre-effect durable admissions unknown on invalid result snapshot or settlement failure', async () => {
    const capability = createBuiltinCapability('file_write')
    const durableInvalid = createDurableObserver()
    transactionDependencies.executeCapability.mockResolvedValueOnce({ ...completedResult(capability), output: { unsupported: Number.NaN } })
    const invalidTx = createTransaction({ capabilities: [capability], durableExecutionObserver: durableInvalid.observer }).transaction
    const invalidAdmission = invalidTx.admit({ capabilityId: capability.id, args: { path: 'note.txt', content: 'safe' }, stableInvocationIdentity: STABLE_INVOCATION_ID })
    if (invalidAdmission.kind !== 'admitted') throw new Error(invalidAdmission.reason)
    await expect(invalidAdmission.execute()).resolves.toMatchObject({ kind: 'rejected', reason: 'result_snapshot_invalid' })
    expect(durableInvalid.observer.settleUnknown).toHaveBeenCalledWith(durableInvalid.admittedLease, 'host_result_snapshot_invalid_before_effect')

    const durableSettlement = createDurableObserver()
    durableSettlement.observer.settleResult.mockImplementation(() => { throw new MainHostDurableExecutionObserverError('main_host_durable_execution_state_conflict') })
    transactionDependencies.executeCapability.mockResolvedValueOnce(completedResult(capability))
    const settleTx = createTransaction({ capabilities: [capability], durableExecutionObserver: durableSettlement.observer }).transaction
    const settleAdmission = settleTx.admit({ capabilityId: capability.id, args: { path: 'note.txt', content: 'safe' }, stableInvocationIdentity: STABLE_INVOCATION_ID })
    if (settleAdmission.kind !== 'admitted') throw new Error(settleAdmission.reason)
    await expect(settleAdmission.execute()).resolves.toEqual({ kind: 'rejected', reason: 'durable_result_settlement_failed', executionStage: 'post_execution_validation' })
    expect(durableSettlement.observer.settleUnknown).toHaveBeenCalledWith(durableSettlement.admittedLease, 'host_result_settlement_failed_before_effect')
  })

  it('omits undefined plain-object fields from Host tool results before canonical snapshotting', async () => {
    const capability = createBuiltinCapability('file_write')
    const durable = createDurableObserver()
    transactionDependencies.executeCapability.mockResolvedValue({
      ...completedResult(capability),
      output: {
        ok: true,
        toolName: 'file_write',
        optionalTopLevel: undefined,
        data: { status: 'completed', optionalNested: undefined },
        items: [{ kept: 'yes', omitted: undefined }],
      },
    })
    const { transaction } = createTransaction({ capabilities: [capability], durableExecutionObserver: durable.observer })
    const admission = transaction.admit({
      capabilityId: capability.id,
      args: { path: 'note.txt', content: 'safe', optionalArg: undefined },
      stableInvocationIdentity: STABLE_INVOCATION_ID,
    })
    if (admission.kind !== 'admitted') throw new Error(admission.reason)

    const outcome = await admission.execute()
    expect(outcome).toMatchObject({
      kind: 'executed',
      result: { output: { ok: true, toolName: 'file_write', data: { status: 'completed' }, items: [{ kept: 'yes' }] } },
    })
    if (outcome.kind !== 'executed') throw new Error(outcome.reason)
    expect(outcome.result.output).not.toHaveProperty('optionalTopLevel')
  })

  it('fails closed for duplicate capability ids, environment mismatch, and closed dispatch', async () => {
    const readCap = createBuiltinCapability('file_read')
    const duplicateTx = createTransaction({ capabilities: [readCap, { ...readCap }] }).transaction
    expect(duplicateTx.admit({ capabilityId: readCap.id, args: { path: 'README.md' }, stableInvocationIdentity: STABLE_INVOCATION_ID }))
      .toMatchObject({ kind: 'rejected', reason: 'capability_not_offered' })

    const envTx = createTransaction()
    const mismatchInvocation = { capabilityId: envTx.capabilities[0]!.id, args: { unified_exec: { environmentId: 'different-environment' } }, stableInvocationIdentity: STABLE_INVOCATION_ID }
    expect(envTx.transaction.admit(mismatchInvocation)).toMatchObject({ kind: 'rejected', reason: 'environment_id_mismatch' })
    expect(envTx.transaction.admit(mismatchInvocation)).toMatchObject({ kind: 'rejected', reason: 'invocation_replayed' })

    let executionOpen = true
    const closedTx = createTransaction({ isExecutionOpen: () => executionOpen })
    const admission = closedTx.transaction.admit({ capabilityId: closedTx.capabilities[0]!.id, args: { command: 'Write-Output closed' }, stableInvocationIdentity: STABLE_INVOCATION_ID })
    if (admission.kind !== 'admitted') throw new Error(admission.reason)
    executionOpen = false
    await expect(admission.execute()).resolves.toEqual({ kind: 'rejected', reason: 'dispatch_closed', executionStage: 'pre_execution' })

    expect(transactionDependencies.issueBaselineGrant).not.toHaveBeenCalled()
    expect(transactionDependencies.executeCapability).not.toHaveBeenCalled()
  })

  it.each([
    {
      label: 'non-canonical result',
      resultFor: (capability: RuntimeCapabilityEntry) => ({ ...completedResult(capability), output: { content: 'completed', unsupported: Number.NaN } }),
      reason: 'result_snapshot_invalid',
      validationStage: 'canonical_snapshot',
    },
    {
      label: 'result for another capability',
      resultFor: () => completedResult({ id: 'another-capability', name: 'file_read' }),
      reason: 'result_schema_invalid',
      validationStage: 'strict_schema',
    },
  ])('disposes retained media for a $label', async ({ resultFor, reason, validationStage }) => {
    const firstSidecar = createTestMediaSidecar('first-failure')
    const duplicateSidecar = createTestMediaSidecar('duplicate-failure')
    transactionDependencies.executeCapability.mockImplementation(async (request, options) => {
      options.onProviderMediaReady(firstSidecar)
      options.onProviderMediaReady(duplicateSidecar)
      return resultFor(request.capability)
    })
    const { transaction, activeMediaSidecars, capabilities } = createTransaction()
    const admission = transaction.admit({ capabilityId: capabilities[0]!.id, args: { command: 'Write-Output invalid-result' }, stableInvocationIdentity: STABLE_INVOCATION_ID })
    if (admission.kind !== 'admitted') throw new Error(admission.reason)

    await expect(admission.execute()).resolves.toEqual({
      kind: 'rejected',
      reason,
      executionStage: 'post_execution_validation',
      validationStage,
    })
    expect(activeMediaSidecars).toHaveLength(0)
    expect(firstSidecar.dispose).toHaveBeenCalledOnce()
    expect(duplicateSidecar.dispose).toHaveBeenCalledOnce()
  })
})
