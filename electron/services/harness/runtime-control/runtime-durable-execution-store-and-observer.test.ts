// SPDX-License-Identifier: MPL-2.0
import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'

import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'

import {
  createMainHostDurableExecutionObserver,
  MainHostDurableExecutionObserverError,
  type MainHostDurableExecutionAdmissionInput,
} from './main-host-durable-execution-observer'
import {
  createRuntimeDurableExecutionStore,
  RuntimeDurableExecutionStoreError,
  type RuntimeDurableExecutionAdmissionInput,
  type RuntimeDurableExecutionStore,
} from './runtime-durable-execution-store'

function serializeDurableStoreRows(database: Database.Database): string {
  return JSON.stringify({
    executions: database.prepare('SELECT * FROM runtime_durable_executions').all(),
    outbox: database.prepare('SELECT * FROM runtime_durable_execution_observer_outbox').all(),
  })
}

describe('runtime durable execution store', () => {
  const INVOCATION_ID = '1'.repeat(64)
  const SECOND_INVOCATION_ID = '2'.repeat(64)
  const THIRD_INVOCATION_ID = '3'.repeat(64)
  const INTENT_DIGEST = 'a'.repeat(64)
  const CAPABILITY_DIGEST = 'b'.repeat(64)
  const WORKSPACE_DIGEST = 'c'.repeat(64)
  const EVIDENCE_DIGEST = 'd'.repeat(64)
  const CAPABILITY_ID = 'builtin:file_write:v1'
  const CAPABILITY_NAME = 'file_write'
  const SESSION_ID = 'session-1'
  const ADMITTED_AT = '2026-08-29T00:00:00.000Z'
  const EFFECT_AT = '2026-08-29T00:00:01.000Z'
  const RESULT_AT = '2026-08-29T00:00:02.000Z'

  const databases: Database.Database[] = []
  afterEach(() => {
    for (const database of databases.splice(0)) database.close()
  })

  function createStore(): { database: Database.Database; store: RuntimeDurableExecutionStore } {
    const database = new Database(':memory:')
    databases.push(database)
    database.pragma('foreign_keys = ON')
    return { database, store: createRuntimeDurableExecutionStore(database) }
  }

  function admission(
    overrides: Partial<RuntimeDurableExecutionAdmissionInput> = {},
  ): RuntimeDurableExecutionAdmissionInput {
    return {
      invocationId: INVOCATION_ID,
      intentDigest: INTENT_DIGEST,
      capabilityDigest: CAPABILITY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      capabilityId: CAPABILITY_ID,
      capabilityName: CAPABILITY_NAME,
      sessionId: SESSION_ID,
      observedAt: ADMITTED_AT,
      ...overrides,
    }
  }

  function completedResult(
    output: unknown = { bytesWritten: 12, secretReadback: 'result-is-canonical' },
  ): RuntimeCapabilityExecutionResult {
    return {
      ok: true,
      status: 'completed',
      capabilityId: CAPABILITY_ID,
      capabilityName: CAPABILITY_NAME,
      startedAt: EFFECT_AT,
      completedAt: RESULT_AT,
      durationMs: 1_000,
      output,
      auditEvents: [
        { id: 'audit-requested', capabilityId: CAPABILITY_ID, capabilityName: CAPABILITY_NAME, phase: 'requested', timestamp: EFFECT_AT, severity: 'info' },
        { id: 'audit-started', capabilityId: CAPABILITY_ID, capabilityName: CAPABILITY_NAME, phase: 'tool.started', timestamp: EFFECT_AT, severity: 'info' },
        { id: 'audit-completed', capabilityId: CAPABILITY_ID, capabilityName: CAPABILITY_NAME, phase: 'tool.completed', timestamp: RESULT_AT, severity: 'info' },
      ],
    }
  }

  function expectStoreError(operation: () => unknown, code: RuntimeDurableExecutionStoreError['code']): void {
    try {
      operation()
      throw new Error('expected durable execution store error')
    } catch (error) {
      expect(error).toBeInstanceOf(RuntimeDurableExecutionStoreError)
      expect((error as RuntimeDurableExecutionStoreError).code).toBe(code)
    }
  }

  function countRows(database: Database.Database, table: string): number {
    return (database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count
  }

  it('admits by digest only, writes one safe outbox event, and rejects raw request-shaped input', () => {
    const { database, store } = createStore()
    const rawStableIdentity = 'provider-call-id-that-must-never-be-stored'
    const rawPath = 'C:\\hospital\\private-map.json'
    const unsafe = {
      ...admission(),
      stableInvocationIdentity: rawStableIdentity,
      args: { path: rawPath, content: 'private-content' },
    } as unknown as RuntimeDurableExecutionAdmissionInput

    expectStoreError(() => store.admit(unsafe), 'runtime_durable_execution_invalid_input')
    expect(countRows(database, 'runtime_durable_executions')).toBe(0)
    expect(countRows(database, 'runtime_durable_execution_observer_outbox')).toBe(0)

    const admitted = store.admit(admission())
    expect(admitted.exactRetry).toBe(false)
    expect(admitted.record).toMatchObject({
      invocationId: INVOCATION_ID,
      state: 'admitted',
      version: 1,
      intentDigest: INTENT_DIGEST,
      capabilityDigest: CAPABILITY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
    })
    expect(admitted.outbox.payload).toEqual({
      schemaVersion: 1,
      invocationId: INVOCATION_ID,
      sequence: 1,
      state: 'admitted',
      intentDigest: INTENT_DIGEST,
      capabilityDigest: CAPABILITY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
    })
    expect(admitted.outbox.payloadJson).not.toContain(CAPABILITY_ID)
    expect(admitted.outbox.payloadJson).not.toContain(SESSION_ID)

    const storedValues = database.prepare('SELECT * FROM runtime_durable_executions WHERE invocation_id = ?').get(INVOCATION_ID)
    const serialized = JSON.stringify(storedValues)
    expect(serialized).not.toContain(rawStableIdentity)
    expect(serialized).not.toContain(rawPath)
    expect(serialized).not.toContain('private-content')
    expect(database.prepare('PRAGMA table_info(runtime_durable_executions)').all())
      .not.toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'request_json' }),
        expect.objectContaining({ name: 'args_json' }),
      ]))
  })

  it('treats identical admission as an exact retry and rejects invocation intent divergence', () => {
    const { database, store } = createStore()
    const first = store.admit(admission())
    const retry = store.admit(admission({ observedAt: '2026-08-29T00:00:09.000Z' }))

    expect(retry.exactRetry).toBe(true)
    expect(retry.record).toEqual(first.record)
    expect(retry.outbox).toEqual(first.outbox)
    expect(countRows(database, 'runtime_durable_execution_observer_outbox')).toBe(1)

    expectStoreError(() => store.admit(admission({ intentDigest: 'e'.repeat(64) })), 'runtime_durable_execution_intent_diverged')
    expect(countRows(database, 'runtime_durable_execution_observer_outbox')).toBe(1)
  })

  it('reads one exact outbox row by its validated identity', () => {
    const { database, store } = createStore()
    const recoveryQueryPlan = database.prepare(`
      EXPLAIN QUERY PLAN
      SELECT 1 FROM runtime_durable_executions
      WHERE state = 'admitted'
      LIMIT 1
    `).all() as Array<{ detail: string }>
    expect(recoveryQueryPlan.some((row) => row.detail.includes('runtime_durable_executions_recovery_idx'))).toBe(true)
    expect(store.hasAdmitted()).toBe(false)
    const admitted = store.admit(admission())
    expect(store.hasAdmitted()).toBe(true)

    expect(store.getOutbox(admitted.outbox.outboxId)).toEqual(admitted.outbox)
    expect(store.getOutbox(`runtime-durable-execution:${SECOND_INVOCATION_ID}:1`)).toBeUndefined()
    expectStoreError(() => store.getOutbox('runtime-durable-execution:not-a-digest:1'), 'runtime_durable_execution_invalid_input')

    store.markOutboxProjected(admitted.outbox.outboxId, EFFECT_AT)
    expect(store.getOutbox(admitted.outbox.outboxId)).toMatchObject({ state: 'projected', projectedAt: EFFECT_AT })
    store.recoverAdmittedAsUnknown({ reasonCode: 'host_restart_before_effect_observation', observedAt: RESULT_AT })
    expect(store.hasAdmitted()).toBe(false)
  })

  it('supports admitted to effect to result with CAS and exact, strictly validated result replay', () => {
    const { database, store } = createStore()
    store.admit(admission())

    const effect = store.markEffect({
      invocationId: INVOCATION_ID,
      expectedVersion: 1,
      reasonCode: 'effect_may_have_occurred',
      evidenceDigest: EVIDENCE_DIGEST,
      observedAt: EFFECT_AT,
    })
    expect(effect.record).toMatchObject({
      state: 'effect',
      version: 2,
      effectReasonCode: 'effect_may_have_occurred',
      effectEvidenceDigest: EVIDENCE_DIGEST,
    })

    const effectRetry = store.markEffect({
      invocationId: INVOCATION_ID,
      expectedVersion: 1,
      reasonCode: 'effect_may_have_occurred',
      evidenceDigest: EVIDENCE_DIGEST,
      observedAt: '2026-08-29T00:00:09.000Z',
    })
    expect(effectRetry.exactRetry).toBe(true)
    expect(effectRetry.record.state).toBe('effect')
    expect(countRows(database, 'runtime_durable_execution_observer_outbox')).toBe(2)

    expectStoreError(
      () => store.settleUnknown({ invocationId: INVOCATION_ID, expectedVersion: 2, reasonCode: 'post_execution_unknown', observedAt: RESULT_AT }),
      'runtime_durable_execution_invalid_transition',
    )

    const result = completedResult({
      z: 2,
      a: 1,
      data: {
        path: 'C:\\private\\patient-map.json',
        content: 'private-file-content',
        frozenDiff: 'private-frozen-diff',
        secretReadback: 'private-secret-readback',
      },
    })
    const settled = store.settleResult({ invocationId: INVOCATION_ID, expectedVersion: 2, result, observedAt: RESULT_AT })
    expect(settled.record.state).toBe('result')
    expect(settled.record.version).toBe(3)
    expect(settled.record.resultDigest).toMatch(/^[0-9a-f]{64}$/u)
    expect('result' in settled.record).toBe(false)
    expect(settled.outbox.payload).toEqual({
      schemaVersion: 1,
      invocationId: INVOCATION_ID,
      sequence: 3,
      state: 'result',
      resultDigest: settled.record.resultDigest,
    })
    expect(settled.outbox.payloadJson).not.toContain('"z"')
    expect(settled.outbox.payloadJson).not.toContain('"a"')

    const serializedDatabase = serializeDurableStoreRows(database)
    for (const secret of ['C:\\\\private', 'private-file-content', 'private-frozen-diff', 'private-secret-readback', 'secretReadback', 'frozenDiff']) {
      expect(serializedDatabase).not.toContain(secret)
    }

    const reordered = completedResult({
      a: 1,
      data: {
        content: 'private-file-content',
        frozenDiff: 'private-frozen-diff',
        path: 'C:\\private\\patient-map.json',
        secretReadback: 'private-secret-readback',
      },
      z: 2,
    })
    const replay = store.settleResult({ invocationId: INVOCATION_ID, expectedVersion: 2, result: reordered, observedAt: '2026-08-29T00:00:10.000Z' })
    expect(replay.exactRetry).toBe(true)
    expect(replay.record.resultDigest).toBe(settled.record.resultDigest)
    expect('result' in replay.record).toBe(false)
    expect(countRows(database, 'runtime_durable_execution_observer_outbox')).toBe(3)

    const admissionReplay = store.admit(admission({ observedAt: '2026-08-29T00:00:10.500Z' }))
    expect(admissionReplay.exactRetry).toBe(true)
    expect(admissionReplay.record).toMatchObject({ state: 'result', version: 3, resultDigest: settled.record.resultDigest })
    expect('result' in admissionReplay.record).toBe(false)
    expect(countRows(database, 'runtime_durable_execution_observer_outbox')).toBe(3)

    expectStoreError(
      () => store.settleResult({
        invocationId: INVOCATION_ID,
        expectedVersion: 2,
        result: completedResult({
          a: 2,
          data: { content: 'private-file-content', frozenDiff: 'private-frozen-diff', path: 'C:\\private\\patient-map.json', secretReadback: 'private-secret-readback' },
          z: 2,
        }),
        observedAt: '2026-08-29T00:00:11.000Z',
      }),
      'runtime_durable_execution_result_replay_diverged',
    )
    expectStoreError(
      () => store.markEffect({ invocationId: INVOCATION_ID, expectedVersion: 3, reasonCode: 'effect_may_have_occurred', observedAt: '2026-08-29T00:00:12.000Z' }),
      'runtime_durable_execution_invalid_transition',
    )
  })

  it('supports direct result, rejects malformed results, and detects persisted result corruption', () => {
    const { database, store } = createStore()
    store.admit(admission())
    const malformed = { ...completedResult(), capabilityId: 'different-capability' }
    expectStoreError(
      () => store.settleResult({ invocationId: INVOCATION_ID, expectedVersion: 1, result: malformed, observedAt: RESULT_AT }),
      'runtime_durable_execution_result_schema_invalid',
    )
    expect(store.get(INVOCATION_ID)?.state).toBe('admitted')
    expect(countRows(database, 'runtime_durable_execution_observer_outbox')).toBe(1)

    const direct = store.settleResult({ invocationId: INVOCATION_ID, expectedVersion: 1, result: completedResult(), observedAt: RESULT_AT })
    expect(direct.record).toMatchObject({ state: 'result', version: 2 })

    database.prepare('UPDATE runtime_durable_executions SET result_digest = ? WHERE invocation_id = ?').run('f'.repeat(64), INVOCATION_ID)
    expectStoreError(() => store.get(INVOCATION_ID), 'runtime_durable_execution_persistence_failed')
  })

  it('settles admitted as unknown, keeps unknown terminal, and rejects stale CAS', () => {
    const { database, store } = createStore()
    store.admit(admission())
    expectStoreError(
      () => store.settleUnknown({ invocationId: INVOCATION_ID, expectedVersion: 2, reasonCode: 'post_execution_unknown', observedAt: RESULT_AT }),
      'runtime_durable_execution_version_conflict',
    )

    const unknown = store.settleUnknown({
      invocationId: INVOCATION_ID,
      expectedVersion: 1,
      reasonCode: 'post_execution_unknown',
      evidenceDigest: EVIDENCE_DIGEST,
      observedAt: RESULT_AT,
    })
    expect(unknown.record).toMatchObject({
      state: 'unknown',
      version: 2,
      unknownReasonCode: 'post_execution_unknown',
      unknownEvidenceDigest: EVIDENCE_DIGEST,
    })
    expect(unknown.outbox.payloadJson).not.toContain(CAPABILITY_ID)
    expect(unknown.outbox.payloadJson).not.toContain(SESSION_ID)
    expectStoreError(
      () => store.settleResult({ invocationId: INVOCATION_ID, expectedVersion: 2, result: completedResult(), observedAt: '2026-08-29T00:00:03.000Z' }),
      'runtime_durable_execution_invalid_transition',
    )
    expect(countRows(database, 'runtime_durable_execution_observer_outbox')).toBe(2)
  })

  it('recovers only admitted rows as unknown and atomically inserts matching outbox rows', () => {
    const { database, store } = createStore()
    store.admit(admission())
    store.admit(admission({ invocationId: SECOND_INVOCATION_ID }))
    store.admit(admission({ invocationId: THIRD_INVOCATION_ID }))
    store.markEffect({ invocationId: THIRD_INVOCATION_ID, expectedVersion: 1, reasonCode: 'effect_may_have_occurred', observedAt: EFFECT_AT })

    const recovered = store.recoverAdmittedAsUnknown({
      reasonCode: 'host_restart_before_effect_observation',
      evidenceDigest: EVIDENCE_DIGEST,
      observedAt: RESULT_AT,
      limit: 10,
    })
    expect(recovered).toHaveLength(2)
    expect(recovered.map((entry) => entry.record.invocationId)).toEqual([INVOCATION_ID, SECOND_INVOCATION_ID])
    expect(recovered.every((entry) => entry.record.state === 'unknown')).toBe(true)
    expect(store.get(THIRD_INVOCATION_ID)?.state).toBe('effect')
    expect(store.recoverAdmittedAsUnknown({ reasonCode: 'host_restart_before_effect_observation', observedAt: '2026-08-29T00:00:03.000Z' })).toEqual([])
    expect(countRows(database, 'runtime_durable_execution_observer_outbox')).toBe(6)
  })

  it('rolls back admission and recovery state when the observer outbox insert fails', () => {
    const admissionPair = createStore()
    admissionPair.database.exec(`
      CREATE TRIGGER reject_durable_admission_outbox
      BEFORE INSERT ON runtime_durable_execution_observer_outbox
      WHEN NEW.sequence = 1
      BEGIN
        SELECT RAISE(ABORT, 'fault_injected_admission_outbox_failure');
      END;
    `)
    expectStoreError(() => admissionPair.store.admit(admission()), 'runtime_durable_execution_persistence_failed')
    expect(countRows(admissionPair.database, 'runtime_durable_executions')).toBe(0)
    expect(countRows(admissionPair.database, 'runtime_durable_execution_observer_outbox')).toBe(0)

    const recoveryPair = createStore()
    recoveryPair.store.admit(admission())
    recoveryPair.database.exec(`
      CREATE TRIGGER reject_durable_recovery_outbox
      BEFORE INSERT ON runtime_durable_execution_observer_outbox
      WHEN NEW.sequence = 2 AND NEW.observer_state = 'unknown'
      BEGIN
        SELECT RAISE(ABORT, 'fault_injected_recovery_outbox_failure');
      END;
    `)
    expectStoreError(
      () => recoveryPair.store.recoverAdmittedAsUnknown({ reasonCode: 'host_restart_before_effect_observation', observedAt: RESULT_AT }),
      'runtime_durable_execution_persistence_failed',
    )
    expect(recoveryPair.store.get(INVOCATION_ID)).toMatchObject({ state: 'admitted', version: 1 })
    expect(countRows(recoveryPair.database, 'runtime_durable_execution_observer_outbox')).toBe(1)
  })

  it('exposes a bounded outbox lifecycle without mutating observer payloads', () => {
    const { database, store } = createStore()
    const admitted = store.admit(admission())
    store.recordOutboxTransientFailure(admitted.outbox.outboxId, 'runtime_durable_execution_outbox_projection_failed', EFFECT_AT)
    expect(store.listPendingOutbox(10)[0]).toMatchObject({
      outboxId: admitted.outbox.outboxId,
      attemptCount: 1,
      lastError: 'runtime_durable_execution_outbox_projection_failed',
      lastAttemptAt: EFFECT_AT,
      state: 'pending',
    })
    const payloadBefore = database.prepare('SELECT payload_json, payload_sha256 FROM runtime_durable_execution_observer_outbox WHERE outbox_id = ?').get(admitted.outbox.outboxId)

    store.markOutboxBlocked(admitted.outbox.outboxId, 'observer_projection_schema_blocked', RESULT_AT)
    expect(store.listPendingOutbox(10)).toEqual([])
    expect(store.listBlockedOutbox(10)[0]).toMatchObject({
      state: 'blocked',
      attemptCount: 2,
      lastError: 'observer_projection_schema_blocked',
    })
    const payloadAfter = database.prepare('SELECT payload_json, payload_sha256 FROM runtime_durable_execution_observer_outbox WHERE outbox_id = ?').get(admitted.outbox.outboxId)
    expect(payloadAfter).toEqual(payloadBefore)
  })
})

describe('main host durable execution observer', () => {
  const SESSION_ID = 'durable-observer-session'
  const WORKSPACE_ID = 'durable-observer-workspace'
  const WORKSPACE_ROOT = 'C:\\private-workspace\\patient-routing'
  const STABLE_INVOCATION_IDENTITY = 'provider-call-raw-secret-1'
  const ADMITTED_AT = '2026-08-29T00:00:00.000Z'
  const EFFECT_AT = '2026-08-29T00:00:01.000Z'
  const RESULT_AT = '2026-08-29T00:00:02.000Z'

  const databases: Database.Database[] = []
  afterEach(() => {
    for (const database of databases.splice(0)) database.close()
  })

  function createCapability(name: 'file_write' | 'file_edit' = 'file_write'): Readonly<RuntimeCapabilityEntry> {
    return Object.freeze<RuntimeCapabilityEntry>({
      id: `builtin:${name}:v1`,
      kind: 'builtin.tool',
      name,
      actionKind: 'write',
      sourceRef: {
        kind: 'builtin',
        id: `builtin:${name}`,
        name,
        source: 'builtin',
        manifestPath: 'C:\\private-manifest\\tools.json',
      },
      enabled: true,
      mounted: true,
      risk: 'medium',
      trust: 'builtin',
      workspaceScoped: true,
      labels: [],
      audit: { inspectable: true, executable: true, state: 'ready', reason: 'test', warnings: [] },
    })
  }

  function admissionInput(
    overrides: Partial<MainHostDurableExecutionAdmissionInput> = {},
  ): MainHostDurableExecutionAdmissionInput {
    return {
      sessionId: SESSION_ID,
      stableInvocationIdentity: STABLE_INVOCATION_IDENTITY,
      capability: createCapability(),
      args: { path: 'private-map.json', content: 'private-patient-route-content' },
      workspaceId: WORKSPACE_ID,
      workspaceRoot: WORKSPACE_ROOT,
      ...overrides,
    }
  }

  function completedResult(capability = createCapability()): RuntimeCapabilityExecutionResult {
    return {
      ok: true,
      status: 'completed',
      capabilityId: capability.id,
      capabilityName: capability.name,
      startedAt: EFFECT_AT,
      completedAt: RESULT_AT,
      durationMs: 1_000,
      output: { toolName: capability.name, data: { path: 'private-map.json', frozenDiff: 'private-before -> private-after' } },
      auditEvents: [
        { id: 'audit-requested', capabilityId: capability.id, capabilityName: capability.name, phase: 'requested', timestamp: EFFECT_AT, severity: 'info' },
        { id: 'audit-completed', capabilityId: capability.id, capabilityName: capability.name, phase: 'tool.completed', timestamp: RESULT_AT, severity: 'info' },
      ],
    }
  }

  function createFixture(times = [ADMITTED_AT, EFFECT_AT, RESULT_AT]) {
    const database = new Database(':memory:')
    databases.push(database)
    database.pragma('foreign_keys = ON')
    const store = createRuntimeDurableExecutionStore(database)
    let timeIndex = 0
    const observer = createMainHostDurableExecutionObserver({
      store,
      now: () => times[Math.min(timeIndex++, times.length - 1)]!,
    })
    return { database, store, observer }
  }

  function expectObserverError(operation: () => unknown, code: MainHostDurableExecutionObserverError['code']): void {
    try {
      operation()
      throw new Error('expected observer error')
    } catch (error) {
      expect(error).toBeInstanceOf(MainHostDurableExecutionObserverError)
      expect((error as MainHostDurableExecutionObserverError).code).toBe(code)
    }
  }

  it('hashes raw invocation, arguments, workspace, and manifest data before admission', () => {
    const { database, observer } = createFixture()
    const first = observer.admit(admissionInput())
    expect(first.kind).toBe('fresh')
    if (first.kind !== 'fresh') throw new Error('expected fresh admission')
    expect(first.lease.invocationId).toMatch(/^[0-9a-f]{64}$/u)
    expect(Object.isFrozen(first.lease)).toBe(true)

    const stored = serializeDurableStoreRows(database)
    for (const privateValue of [
      STABLE_INVOCATION_IDENTITY,
      WORKSPACE_ROOT,
      'private-map.json',
      'private-patient-route-content',
      'C:\\\\private-manifest',
    ]) expect(stored).not.toContain(privateValue)

    const exactRetry = observer.admit(admissionInput({ args: { content: 'private-patient-route-content', path: 'private-map.json' } }))
    expect(exactRetry).toEqual({ kind: 'blocked', invocationId: first.lease.invocationId, state: 'admitted' })

    expectObserverError(
      () => observer.admit(admissionInput({ args: { path: 'different.json', content: 'different' } })),
      'main_host_durable_execution_intent_diverged',
    )
  })

  it('records effect and result digests without becoming a second result store', () => {
    const { database, observer } = createFixture()
    const admitted = observer.admit(admissionInput())
    if (admitted.kind !== 'fresh') throw new Error('expected fresh admission')

    const effectLease = observer.markEffect(admitted.lease, Object.freeze({
      capability: 'file_write',
      evidenceCode: 'host_authorized_file_replace_committed',
      contentDigest: 'sha1:private-content-digest',
      created: true,
      byteLength: 42,
    }))
    expect(effectLease).toMatchObject({ state: 'effect', version: 2 })

    const binding = observer.settleResult(effectLease, completedResult())
    expect(binding.resultDigest).toMatch(/^[0-9a-f]{64}$/u)
    expect(observer.admit(admissionInput())).toEqual({
      kind: 'result_recorded',
      invocationId: binding.invocationId,
      resultDigest: binding.resultDigest,
    })

    const stored = serializeDurableStoreRows(database)
    for (const privateValue of ['private-map.json', 'private-before', 'private-after', 'sha1:private-content-digest']) {
      expect(stored).not.toContain(privateValue)
    }
  })

  it('keeps admitted and effect re-entry blocked and never demotes effect to unknown', () => {
    const { observer } = createFixture()
    const admitted = observer.admit(admissionInput())
    if (admitted.kind !== 'fresh') throw new Error('expected fresh admission')
    expect(observer.admit(admissionInput())).toMatchObject({ kind: 'blocked', state: 'admitted' })

    const effectLease = observer.markEffect(admitted.lease, {
      capability: 'file_write',
      evidenceCode: 'host_authorized_file_replace_committed',
      contentDigest: 'sha1:digest',
      created: false,
      byteLength: 3,
    })
    expect(observer.admit(admissionInput())).toMatchObject({ kind: 'blocked', state: 'effect' })
    expectObserverError(
      () => observer.settleUnknown(effectLease, 'post_effect_result_missing'),
      'main_host_durable_execution_state_conflict',
    )
  })

  it('settles pre-effect uncertainty terminally and blocks later execution', () => {
    const { observer } = createFixture()
    const admitted = observer.admit(admissionInput())
    if (admitted.kind !== 'fresh') throw new Error('expected fresh admission')
    expect(observer.settleUnknown(admitted.lease, 'runtime_execution_failed_before_effect_settlement')).toEqual({
      invocationId: admitted.lease.invocationId,
      state: 'unknown',
    })
    expect(observer.admit(admissionInput())).toMatchObject({ kind: 'blocked', state: 'unknown' })
  })

  it('rejects mismatched effect evidence and invalid result bindings', () => {
    const { observer } = createFixture()
    expectObserverError(
      () => observer.admit(admissionInput({ args: [] as unknown as Readonly<Record<string, unknown>> })),
      'main_host_durable_execution_invalid_input',
    )
    const admitted = observer.admit(admissionInput())
    if (admitted.kind !== 'fresh') throw new Error('expected fresh admission')
    expectObserverError(
      () => observer.markEffect(admitted.lease, {
        capability: 'file_edit',
        evidenceCode: 'host_authorized_file_replace_committed',
        contentDigest: 'sha1:digest',
        created: false,
        byteLength: 3,
      }),
      'main_host_durable_execution_invalid_input',
    )
    expectObserverError(
      () => observer.markEffect(admitted.lease, {
        capability: 'file_write',
        evidenceCode: 'host_authorized_file_replace_committed',
        contentDigest: 'sha1:digest',
        created: false,
        byteLength: -1,
      }),
      'main_host_durable_execution_invalid_input',
    )
    expectObserverError(
      () => observer.settleResult(admitted.lease, completedResult()),
      'main_host_durable_execution_state_conflict',
    )
    const effectLease = observer.markEffect(admitted.lease, {
      capability: 'file_write',
      evidenceCode: 'host_authorized_file_replace_committed',
      contentDigest: 'sha1:digest',
      created: false,
      byteLength: 3,
    })
    expectObserverError(
      () => observer.settleResult(effectLease, completedResult(createCapability('file_edit'))),
      'main_host_durable_execution_result_invalid',
    )
  })

  it('keeps a committed admission blocked when post-commit projection fails', () => {
    const database = new Database(':memory:')
    databases.push(database)
    database.pragma('foreign_keys = ON')
    const store = createRuntimeDurableExecutionStore(database)
    const observer = createMainHostDurableExecutionObserver({
      store,
      now: () => ADMITTED_AT,
      onCommitted: () => { throw new Error('fault_injected_projection_failure') },
    })
    expectObserverError(() => observer.admit(admissionInput()), 'main_host_durable_execution_projection_failed')
    expect(store.listPendingOutbox(10)).toHaveLength(1)

    const recoveredObserver = createMainHostDurableExecutionObserver({ store, now: () => EFFECT_AT })
    expect(recoveredObserver.admit(admissionInput())).toMatchObject({ kind: 'blocked', state: 'admitted' })
  })
})
