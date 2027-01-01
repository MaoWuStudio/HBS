// SPDX-License-Identifier: MPL-2.0
import { promises as fs } from 'node:fs'
import path from 'node:path'

import Database from 'better-sqlite3'
import { strFromU8, unzipSync } from 'fflate'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHarnessCore } from '@hongbaoshu/harness-core'
import {
  HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
  HBS_COMMAND_USER_APPROVAL_REASON_CODE,
  HBS_COMMAND_USER_APPROVAL_SAFE_SUMMARY,
} from '@shared/permissions/commandApprovalEvidence'
import { createProviderToolCallReference } from '@shared/providers/providerToolCallReference'
import { buildRuntimeCapabilitySystemDiagnostic } from '@shared/runtime/capabilities/runtimeCapabilitySystemDiagnostic'
import {
  sanitizeRuntimeEventDraft,
  type RuntimeEventDraftRecord,
} from '@shared/runtime/events/runtimeEventDraftIngestion'
import { prepareRuntimeEventWrite } from '@shared/runtime/events/runtimeEventLedger'
import { createRuntimeRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import type { RuntimeContextAuditExecutionRecord } from '@shared/runtime/runtimeContextAudit'
import { RUNTIME_EVENT_DRAFT_SCHEMA_VERSION } from '@shared/runtime/runtimeEventEnvelope'
import { RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION } from '@shared/runtime/runtimeEventLedger'
import type { RuntimeHarnessToolResult } from '@shared/runtime/runtimeHarnessToolResult'

const ledgerHarness = vi.hoisted(() => ({
  order: [] as string[],
  appendLiveRuntimeCapabilityExecution: vi.fn((_input: unknown) => ({})),
  observeRuntimeEventLedgerAppend: vi.fn(),
}))

vi.mock('./runtime-event-ledger-store', async (importOriginal) => ({
  ...await importOriginal<typeof import('./runtime-event-ledger-store')>(),
  getRuntimeEventLedgerStore: () => ({
    appendLiveRuntimeCapabilityExecution: (input: unknown) => {
      ledgerHarness.order.push('ledger')
      return ledgerHarness.appendLiveRuntimeCapabilityExecution(input)
    },
  }),
  observeRuntimeEventLedgerAppend: ledgerHarness.observeRuntimeEventLedgerAppend,
}))

vi.mock('../../persistence/database/app-database', () => ({
  getDb: () => {
    throw new Error('Singleton database access is not available in this test')
  },
  getMessages: () => [],
}))

import { createHbsHarnessCoreTurnId } from '../sessions/harness-turn-id'
import { createHbsHarnessSkillToolResolver } from '../tool-bindings/skill-tools'
import {
  createHarnessCoreToolCallReferenceScope,
  streamBoundHarnessCoreTurn,
} from '../model-adapters/harness-model-adapter'
import { digestCanonicalRuntimeJson } from '../runtime-control/canonical-runtime-json'
import {
  createRuntimeDurableExecutionStore,
  type RuntimeDurableExecutionObserverOutboxRow,
  type RuntimeDurableExecutionObserverPayload,
  type RuntimeDurableExecutionRecord,
} from '../runtime-control/runtime-durable-execution-store'
import { createReasoningTierDiagnostics, observeChatDiagnostics } from './chat-diagnostics'
import { buildDiagnosticArchive, buildStartupArchive } from './diagnostic-archive'
import { diagnosticKey, projectDiagnostic } from './diagnostic-events'
import { createDiagnosticJournal, startDiagnosticJournal } from './diagnostic-journal'
import {
  buildRuntimeCapabilityExecutionBridgePayload,
  RuntimeCapabilityExecutionProviderReferenceError,
} from './runtime-capability-execution-bridge-payload'
import {
  isRuntimeCapabilityExecutionCarrierPublishable,
  recordRuntimeCapabilityExecution,
} from './runtime-capability-execution-recorder'
import {
  requiresRuntimeCapabilityExecutionTrace,
  shouldEmitRuntimeCapabilityExecutionBridge,
  shouldPersistRuntimeCapabilityExecution,
} from './runtime-capability-trace-policy'
import { createRuntimeContextAuditExecutionHistoryStore } from './runtime-context-audit-execution-store'
import {
  createRuntimeDurableExecutionOutboxProjector,
  type RuntimeDurableExecutionLedgerAppender,
  type RuntimeDurableExecutionOutboxBlockedDiagnostic,
  type RuntimeDurableExecutionOutboxProjectionStore,
} from './runtime-durable-execution-outbox-projector'
import { createRuntimeCapabilityExecutionEventDraft } from './runtime-event-draft-builder'
import { createRuntimeEventLedgerStore } from './runtime-event-ledger-store'
import {
  createRuntimeProcessDiagnosticRecorder,
  createRuntimeProcessDiagnosticStore,
} from './runtime-process-diagnostic-store'

describe('runtime durable execution outbox projector', () => {
  const INVOCATION_DIGEST = '1'.repeat(64)
  const INTENT_DIGEST = '2'.repeat(64)
  const CAPABILITY_DIGEST = '3'.repeat(64)
  const WORKSPACE_DIGEST = '4'.repeat(64)
  const RESULT_DIGEST = '5'.repeat(64)
  const EVIDENCE_DIGEST = '6'.repeat(64)
  const CREATED_AT = '2026-08-29T02:11:12.345Z'
  const ATTEMPTED_AT = '2026-08-29T03:11:12.345Z'

  function admittedPayload(): RuntimeDurableExecutionObserverPayload {
    return {
      schemaVersion: 1,
      invocationId: INVOCATION_DIGEST,
      sequence: 1,
      state: 'admitted',
      intentDigest: INTENT_DIGEST,
      capabilityDigest: CAPABILITY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
    }
  }

  function createOutboxRow(
    payload: RuntimeDurableExecutionObserverPayload = admittedPayload(),
    overrides: Partial<RuntimeDurableExecutionObserverOutboxRow> = {},
  ): RuntimeDurableExecutionObserverOutboxRow {
    const payloadJson = JSON.stringify(payload)
    return {
      outboxId: `runtime-durable-execution:${payload.invocationId}:${payload.sequence}`,
      invocationId: payload.invocationId,
      sequence: payload.sequence,
      observerState: payload.state,
      payload,
      payloadJson,
      payloadSha256: digestCanonicalRuntimeJson(payload)!,
      state: 'pending',
      attemptCount: 0,
      createdAt: CREATED_AT,
      ...overrides,
    }
  }

  function createAggregate(
    overrides: Partial<RuntimeDurableExecutionRecord> = {},
  ): RuntimeDurableExecutionRecord {
    return {
      schemaVersion: 1,
      invocationId: INVOCATION_DIGEST,
      version: 1,
      state: 'admitted',
      intentDigest: INTENT_DIGEST,
      capabilityDigest: CAPABILITY_DIGEST,
      workspaceDigest: WORKSPACE_DIGEST,
      capabilityId: 'hbs.workspace.file_write',
      capabilityName: 'file_write',
      sessionId: 'session-1',
      admittedAt: CREATED_AT,
      updatedAt: CREATED_AT,
      lastOutboxId: `runtime-durable-execution:${INVOCATION_DIGEST}:1`,
      ...overrides,
    }
  }

  function createFixture(input: Readonly<{
    rows?: RuntimeDurableExecutionObserverOutboxRow[]
    aggregate?: RuntimeDurableExecutionRecord
    appendResult?: ReturnType<RuntimeDurableExecutionLedgerAppender['appendRuntimeDurableExecutionRecord']>
  }> = {}) {
    const rows = input.rows ?? [createOutboxRow()]
    const aggregate = input.aggregate ?? createAggregate()
    const store: RuntimeDurableExecutionOutboxProjectionStore = {
      listPendingOutbox: vi.fn(() => rows),
      get: vi.fn(() => aggregate),
      markOutboxProjected: vi.fn(),
      markOutboxBlocked: vi.fn(),
      recordOutboxTransientFailure: vi.fn(),
    }
    const ledger: RuntimeDurableExecutionLedgerAppender = {
      appendRuntimeDurableExecutionRecord: vi.fn(() => input.appendResult ?? ({
        accepted: [{}],
        duplicates: [],
        denied: [],
        skipped: [],
      })),
    }
    const projector = createRuntimeDurableExecutionOutboxProjector({
      store,
      ledger,
      now: () => ATTEMPTED_AT,
    })
    return { rows, aggregate, store, ledger, projector }
  }

  it('projects only safe durable transition facts from the outbox and aggregate', () => {
    const fixture = createFixture()

    expect(fixture.projector.drainPending()).toEqual({ attempted: 1, projected: 1, blocked: 0, pending: 0 })
    expect(fixture.ledger.appendRuntimeDurableExecutionRecord).toHaveBeenCalledTimes(1)
    const record = vi.mocked(fixture.ledger.appendRuntimeDurableExecutionRecord).mock.calls[0]?.[0]
    expect(record).toMatchObject({
      draftId: `runtime-event:runtime-durable-execution:${INVOCATION_DIGEST}:1`,
      messageId: `runtime-durable-execution:${INVOCATION_DIGEST}:1`,
      messageRole: 'system',
      messageTimestamp: Date.parse(CREATED_AT),
      ingestionSource: 'runtime-durable-execution-outbox',
      draft: {
        type: 'runtime.capability.execution',
        timestamp: CREATED_AT,
        sessionId: 'session-1',
        attribution: {
          source: 'runtime-capability',
          capabilityId: 'hbs.workspace.file_write',
          capabilityName: 'file_write',
        },
        facts: {
          status: 'admitted',
          sourceStatus: 'runtime_durable_execution_observer',
          executed: false,
          retryable: false,
          userActionRequired: false,
          idempotencyKey: INVOCATION_DIGEST,
          confidence: 'high',
        },
      },
    })
    expect(record?.draft.objectRefs).toEqual([
      expect.objectContaining({ id: `sha256:${CAPABILITY_DIGEST}`, label: 'capability-digest' }),
      expect.objectContaining({ id: `sha256:${WORKSPACE_DIGEST}`, label: 'workspace-digest' }),
    ])
    expect(record?.draft.evidenceRefs).toEqual([
      expect.objectContaining({
        id: `sha256:${fixture.rows[0]!.payloadSha256}`,
        label: 'transition-payload-digest',
      }),
    ])
    expect(fixture.store.markOutboxProjected).toHaveBeenCalledWith(fixture.rows[0]!.outboxId, ATTEMPTED_AT)

    const serialized = JSON.stringify(record)
    for (const forbidden of ['"args"', '"path"', '"content"', '"raw"', 'resultJson']) {
      expect(serialized).not.toContain(forbidden)
    }
  })

  it('projects safe effect and result evidence without a result body', () => {
    const effectPayload: RuntimeDurableExecutionObserverPayload = {
      schemaVersion: 1,
      invocationId: INVOCATION_DIGEST,
      sequence: 2,
      state: 'effect',
      reasonCode: 'file_write_committed',
      evidenceDigest: EVIDENCE_DIGEST,
    }
    const effectFixture = createFixture({
      rows: [createOutboxRow(effectPayload)],
      aggregate: createAggregate({
        version: 3,
        state: 'result',
        effectReasonCode: 'file_write_committed',
        effectEvidenceDigest: EVIDENCE_DIGEST,
        resultDigest: RESULT_DIGEST,
        terminalAt: CREATED_AT,
      }),
    })

    expect(effectFixture.projector.drainPending()).toMatchObject({ projected: 1 })
    const effectRecord = vi.mocked(effectFixture.ledger.appendRuntimeDurableExecutionRecord).mock.calls[0]?.[0]
    expect(effectRecord?.draft.facts).toMatchObject({ status: 'effect', reasonCode: 'file_write_committed' })
    expect(effectRecord?.draft.evidenceRefs).toContainEqual(
      expect.objectContaining({ id: `sha256:${EVIDENCE_DIGEST}` }),
    )

    const resultPayload: RuntimeDurableExecutionObserverPayload = {
      schemaVersion: 1,
      invocationId: INVOCATION_DIGEST,
      sequence: 3,
      state: 'result',
      resultDigest: RESULT_DIGEST,
    }
    const resultFixture = createFixture({
      rows: [createOutboxRow(resultPayload)],
      aggregate: createAggregate({ version: 3, state: 'result', resultDigest: RESULT_DIGEST, terminalAt: CREATED_AT }),
    })

    expect(resultFixture.projector.drainPending()).toMatchObject({ projected: 1 })
    const resultRecord = vi.mocked(resultFixture.ledger.appendRuntimeDurableExecutionRecord).mock.calls[0]?.[0]
    expect(resultRecord?.draft.evidenceRefs).toContainEqual(
      expect.objectContaining({ id: `sha256:${RESULT_DIGEST}`, label: 'result-digest' }),
    )
    expect(JSON.stringify(resultRecord)).not.toContain('resultJson')
  })

  it('blocks hash mismatches, malformed payloads, and aggregate divergence', () => {
    const hashFixture = createFixture({
      rows: [createOutboxRow(admittedPayload(), { payloadSha256: '0'.repeat(64) })],
    })
    expect(hashFixture.projector.drainPending()).toMatchObject({ blocked: 1 })
    expect(hashFixture.store.markOutboxBlocked).toHaveBeenCalledWith(
      hashFixture.rows[0]!.outboxId,
      'runtime_durable_execution_outbox_hash_mismatch',
      ATTEMPTED_AT,
    )
    expect(hashFixture.ledger.appendRuntimeDurableExecutionRecord).not.toHaveBeenCalled()

    const malformedPayload = { ...admittedPayload(), args: { path: 'D:/secret.txt', content: 'secret' } }
    const malformedFixture = createFixture({
      rows: [createOutboxRow(malformedPayload as RuntimeDurableExecutionObserverPayload)],
    })
    expect(malformedFixture.projector.drainPending()).toMatchObject({ blocked: 1 })
    expect(malformedFixture.store.markOutboxBlocked).toHaveBeenCalledWith(
      malformedFixture.rows[0]!.outboxId,
      'runtime_durable_execution_outbox_malformed_record',
      ATTEMPTED_AT,
    )

    const divergentFixture = createFixture({ aggregate: createAggregate({ workspaceDigest: '9'.repeat(64) }) })
    expect(divergentFixture.projector.drainPending()).toMatchObject({ blocked: 1 })
    expect(divergentFixture.store.markOutboxBlocked).toHaveBeenCalledWith(
      divergentFixture.rows[0]!.outboxId,
      'runtime_durable_execution_outbox_aggregate_mismatch',
      ATTEMPTED_AT,
    )
  })

  it.each([
    ['runtime_durable_execution_outbox_ledger_denied', { accepted: [], duplicates: [], denied: [{}], skipped: [] }],
    ['runtime_durable_execution_outbox_ledger_skipped', { accepted: [], duplicates: [], denied: [], skipped: [{}] }],
    ['runtime_durable_execution_outbox_empty_disposition', { accepted: [], duplicates: [], denied: [], skipped: [] }],
  ] as const)('blocks the %s ledger disposition', (diagnostic, appendResult) => {
    const fixture = createFixture({ appendResult })
    expect(fixture.projector.drainPending()).toMatchObject({ blocked: 1 })
    expect(fixture.store.markOutboxBlocked).toHaveBeenCalledWith(
      fixture.rows[0]!.outboxId,
      diagnostic satisfies RuntimeDurableExecutionOutboxBlockedDiagnostic,
      ATTEMPTED_AT,
    )
  })

  it('keeps a transient ledger failure pending', () => {
    const fixture = createFixture()
    vi.mocked(fixture.ledger.appendRuntimeDurableExecutionRecord).mockImplementation(() => {
      throw new Error('database busy')
    })

    expect(fixture.projector.drainPending()).toEqual({ attempted: 1, projected: 0, blocked: 0, pending: 1 })
    expect(fixture.store.recordOutboxTransientFailure).toHaveBeenCalledWith(
      fixture.rows[0]!.outboxId,
      'runtime_durable_execution_outbox_projection_failed',
      ATTEMPTED_AT,
    )
  })

  it('uses the strict Host-only ledger boundary and exact duplicate comparison', () => {
    const fixture = createFixture()
    fixture.projector.drainPending()
    const record = vi.mocked(fixture.ledger.appendRuntimeDurableExecutionRecord).mock.calls[0]?.[0]
    expect(record).toBeDefined()

    const database = new Database(':memory:')
    try {
      const ledger = createRuntimeEventLedgerStore(database, { readMessages: () => [] })
      expect(ledger.appendRuntimeDurableExecutionRecord(record!, { ingestedAt: ATTEMPTED_AT }).accepted).toHaveLength(1)

      const duplicate = ledger.appendRuntimeDurableExecutionRecord(record!, { ingestedAt: '2026-08-29T04:11:12.345Z' })
      expect(duplicate.duplicates).toHaveLength(1)
      expect(duplicate.denied).toHaveLength(0)

      const mismatched: RuntimeEventDraftRecord = {
        ...record!,
        draft: { ...record!.draft, timestamp: '2026-08-29T02:11:13.345Z' },
        messageTimestamp: Date.parse('2026-08-29T02:11:13.345Z'),
      }
      const conflict = ledger.appendRuntimeDurableExecutionRecord(mismatched)
      expect(conflict.accepted).toHaveLength(0)
      expect(conflict.denied).toEqual([expect.objectContaining({ reason: 'draft_payload_mismatch' })])

      const wrongLineage = ledger.appendRuntimeDurableExecutionRecord({
        ...record!,
        ingestionSource: 'runtime-capability-execution',
      })
      expect(wrongLineage.denied).toEqual([expect.objectContaining({ reason: 'malformed_draft' })])
    } finally {
      database.close()
    }
  })

  it('projects a canonical outbox row produced by the real durable store', () => {
    const database = new Database(':memory:')
    try {
      database.pragma('foreign_keys = ON')
      const store = createRuntimeDurableExecutionStore(database)
      store.admit({
        invocationId: INVOCATION_DIGEST,
        intentDigest: INTENT_DIGEST,
        capabilityDigest: CAPABILITY_DIGEST,
        workspaceDigest: WORKSPACE_DIGEST,
        capabilityId: 'hbs.workspace.file_write',
        capabilityName: 'file_write',
        sessionId: 'session-1',
        observedAt: CREATED_AT,
      })
      const ledger = createRuntimeEventLedgerStore(database, { readMessages: () => [] })
      const projector = createRuntimeDurableExecutionOutboxProjector({ store, ledger, now: () => ATTEMPTED_AT })

      expect(projector.drainPending()).toEqual({ attempted: 1, projected: 1, blocked: 0, pending: 0 })
      expect(store.listPendingOutbox(10)).toEqual([])
      expect(ledger.list({ sessionId: 'session-1' }).events).toEqual([
        expect.objectContaining({
          type: 'runtime.capability.execution',
          facts: expect.objectContaining({ status: 'admitted' }),
        }),
      ])
    } finally {
      database.close()
    }
  })
})

describe('runtime context audit execution history and process diagnostics stores', () => {
  function executionRecord(id: string): RuntimeContextAuditExecutionRecord {
    const entry = {
      id: `entry-${id}`,
      actionId: `action-${id}`,
      auditItemId: `audit-${id}`,
      lane: 'diagnostics-audit' as const,
      status: 'applied' as const,
    }
    return {
      id,
      auditViewId: `view-${id}`,
      generatedAt: '2026-08-01T00:00:00.000Z',
      entries: [entry],
      byItemId: { [entry.auditItemId]: [entry] },
      summary: {
        totalEntries: 1,
        plannedEntries: 0,
        appliedEntries: 1,
        skippedEntries: 0,
        blockedEntries: 0,
        failedEntries: 0,
        observedEntries: 0,
        affectedAnnotations: 0,
      },
    }
  }

  it('filters lineage through the central ledger and retains the newest scoped audit entries', () => {
    const database = new Database(':memory:')
    try {
      database.exec(`
        CREATE TABLE runtime_events (id TEXT PRIMARY KEY, session_id TEXT);
        INSERT INTO runtime_events (id, session_id) VALUES
          ('runtime-event:event-1', 'session-1'),
          ('runtime-event:event-2', 'session-2');
      `)
      const store = createRuntimeContextAuditExecutionHistoryStore(database)
      const scope = { kind: 'runtime' as const, sessionId: 'session-1' }
      const append = (id: string, now: string) => store.append({
        scope,
        record: executionRecord(id),
        producerId: 'runtime-context-audit-persisted-append',
        runtimeEventRefs: [
          { eventId: 'runtime-event:event-1' },
          { eventId: 'runtime-event:event-2' },
          { eventId: 'runtime-event:missing' },
        ],
        now,
        limit: 2,
      })

      const first = append('record-1', '2026-08-01T00:01:00.000Z')
      expect(first[0].runtimeEventRefs).toEqual([{ eventId: 'runtime-event:event-1' }])
      expect(first[0].record.runtimeEventRefs).toEqual([{ eventId: 'runtime-event:event-1' }])

      append('record-2', '2026-08-01T00:02:00.000Z')
      const latest = append('record-3', '2026-08-01T00:03:00.000Z')

      expect(latest.map((entry) => entry.record.id)).toEqual(['record-3', 'record-2'])
      expect(store.list({ scope, limit: 10 }).map((entry) => entry.record.id)).toEqual(['record-3', 'record-2'])
      expect(database.prepare('SELECT COUNT(*) AS count FROM runtime_context_audit_execution_history').get())
        .toEqual({ count: 2 })
    } finally {
      database.close()
    }
  })

  it('preserves existing renderer crash history and records only normalized child process facts', () => {
    const db = new Database(':memory:')
    try {
      db.exec(`
        CREATE TABLE runtime_process_diagnostics (id TEXT PRIMARY KEY, schema_version INTEGER,
          event_type TEXT CHECK (event_type IN ('render_process_gone')), reason_code TEXT, error_name TEXT,
          error_hash TEXT, stack_hash TEXT, exit_code INTEGER, signal TEXT, occurred_at TEXT);
        INSERT INTO runtime_process_diagnostics VALUES
          ('old',1,'render_process_gone','render_oom',NULL,NULL,NULL,9,NULL,'2026-01-01T00:00:00.000Z');
        CREATE INDEX idx_runtime_process_diagnostics_occurred_at ON runtime_process_diagnostics(occurred_at DESC, id DESC);
      `)
      const recorder = createRuntimeProcessDiagnosticRecorder()
      recorder.record({ eventType: 'child_process_gone', processType: 'GPU', reason: 'oom', exitCode: 9 })
      recorder.initialize(db)
      recorder.record({ eventType: 'child_process_gone', processType: 'Utility', reason: 'crashed', exitCode: 2 })
      recorder.record({ eventType: 'child_process_gone', processType: '/private/service', reason: 'private' })
      const records = createRuntimeProcessDiagnosticStore(db).list()
      expect(records).toHaveLength(4)
      expect(records).toEqual(expect.arrayContaining([
        expect.objectContaining({ id: 'old', reasonCode: 'render_oom' }),
        expect.objectContaining({ eventType: 'child_process_gone', reasonCode: 'child_gpu_oom', exitCode: 9 }),
        expect.objectContaining({ reasonCode: 'child_utility_crashed', exitCode: 2 }),
        expect.objectContaining({ reasonCode: 'child_unknown_unknown' }),
      ]))
      expect(JSON.stringify(records)).not.toContain('private')
    } finally {
      db.close()
    }
  })
})

describe('diagnostic journal and archive export', () => {
  const build = { version: '1.0.0', packaged: true }
  let directory: string

  beforeEach(async () => {
    const root = path.resolve('.tmp/test-artifacts')
    await fs.mkdir(root, { recursive: true })
    directory = await fs.mkdtemp(path.join(root, 'diagnostics-'))
  })

  afterEach(async () => {
    await fs.rm(directory, { force: true, recursive: true })
  })

  function unpack(bytes: Uint8Array) {
    const files = Object.fromEntries(Object.entries(unzipSync(bytes)).map(([key, data]) => [key, strFromU8(data)]))
    expect(Object.values(files).join(' ')).not.toMatch(/PRIVATE|sk-secret|Cookie:|C:\\Users|[a-f0-9]{64}/u)
    return files
  }

  it('exports a redacted before/after cache pair once per matching request using the last usage snapshot', async () => {
    const journal = createDiagnosticJournal(directory)
    const sessionId = 'PRIVATE-session', messageId = 'PRIVATE-message', turnId = createHbsHarnessCoreTurnId(messageId)
    const change = { from: 'mid', to: 'high', previousCacheReadInputTokens: 0, previousCacheMeasuredInputTokens: 200,
      extra: 'PRIVATE-credentials' } as const
    const observer = createReasoningTierDiagnostics(sessionId, turnId, journal.record)
    const first = { requestSequence: 1, providerRequestId: 'PRIVATE-one', inputTokens: 300, cacheMeasuredInputTokens: 200,
      cacheReadInputTokens: 999, model: 'PRIVATE-model' }
    observer.begin({ type: 'attempt_started', modelTurn: 1, attempt: 1, requestId: first.providerRequestId })
    observer.observe(first, change)
    observer.observe({ ...first, cacheReadInputTokens: 150 }, change)
    observer.observe({ ...first, providerRequestId: 'PRIVATE-foreign' }, change)
    const next = { ...first, requestSequence: 2, providerRequestId: 'PRIVATE-two' }
    observer.begin({ type: 'attempt_started', modelTurn: 1, attempt: 2, requestId: next.providerRequestId })
    observer.observe({ ...next, cacheReadInputTokens: 10 }, change)
    observer.observe({ ...next, cacheReadInputTokens: undefined }, { ...change, previousCacheReadInputTokens: 201 })
    observer.flush()
    observer.flush()
    const link = { session: diagnosticKey(sessionId), turn: diagnosticKey(sessionId, turnId), request: diagnosticKey('PRIVATE-three') }
    journal.record({ kind: 'reasoning_tier_change', ...link, reasoningTierChange: { ...change, to: 'PRIVATE-untrusted' } })
    journal.record({ kind: 'reasoning_tier_change', ...link, reasoningTierChange: change, inputTokens: 22, cacheInput: 25, cacheRead: 5 })
    journal.record({ kind: 'usage', ...link, reasoningTierChange: change })
    const files = unpack(await buildDiagnosticArchive({ kind: 'turn', sessionId, messageId }, build, journal, vi.fn()))
    const rows = files['events.jsonl'].split('\n').map(line => JSON.parse(line))
    expect(rows).toMatchObject([
      { kind: 'reasoning_tier_change', request: 'Q1', attempt: 1, reasoningTierChange: { from: 'mid', to: 'high',
        previousCacheReadInputTokens: 0, previousCacheMeasuredInputTokens: 200 }, cacheRead: 150, cacheInput: 200 },
      { kind: 'reasoning_tier_change', request: 'Q2', attempt: 2, reasoningTierChange: { from: 'mid', to: 'high' } },
      { kind: 'reasoning_tier_change', request: 'Q3' },
      { kind: 'usage', request: 'Q3' },
    ])
    expect(rows[1].reasoningTierChange).toEqual({ from: 'mid', to: 'high' })
    for (const row of rows.slice(1)) {
      expect(row).not.toHaveProperty('cacheRead')
      expect(row).not.toHaveProperty('cacheInput')
    }
    expect(rows[3]).not.toHaveProperty('reasoningTierChange')
    expect(files['summary.txt']).toContain('推理档位 mid → high · 切档前缓存读取 0 / 200（0.00%） · 切档后缓存读取 150 / 200（75.00%）')
    expect(files['summary.txt']).toContain('切档前缓存读取 未知 · 切档后缓存读取 未知')
  })

  it('keeps exact Vertex support IDs locally but excludes them from diagnostics exports and other event types', async () => {
    const journal = createDiagnosticJournal(directory)
    const vertexSupportId = 'PRIVATE+/🌏/opaque=  '
    const link = { session: diagnosticKey('s'), turn: diagnosticKey('s', createHbsHarnessCoreTurnId('m')) }
    journal.record({ kind: 'vertex_request_id', ...link, protocol: 'google-generate-content',
      vertexSupportId, vertexIdSource: 'responseId', wire: 2 })
    journal.record({ kind: 'response_receipt', ...link, protocol: 'google-interactions',
      vertexSupportId: 'unrelated', vertexIdSource: 'responseId' })
    await journal.flush()
    const local = await fs.readFile(path.join(directory, 'events-0.jsonl'), 'utf8')
    expect(JSON.parse(local.split('\n')[0]!).vertexSupportId).toBe(vertexSupportId)
    expect(local).not.toContain('unrelated')
    const files = unpack(await buildDiagnosticArchive({ kind: 'turn', sessionId: 's', messageId: 'm' }, build, journal, vi.fn()))
    expect(JSON.parse(files['events.jsonl'].split('\n')[0]!)).toMatchObject({
      kind: 'vertex_request_id', vertexIdSource: 'responseId', wire: 2, response: 'R1',
    })
    expect(files['events.jsonl']).not.toContain('vertexSupportId')
  })

  it('keeps voice attempts linked across refresh, steering and desktop work with archive-local aliases', async () => {
    const journal = createDiagnosticJournal(directory)
    const session = diagnosticKey('PRIVATE-session'), call = diagnosticKey('PRIVATE-call')
    const input = diagnosticKey('PRIVATE-session', 'PRIVATE-input'), turn = diagnosticKey('PRIVATE-session', 'PRIVATE-turn')
    const attempt = { session, call, attempt: 3, modelTurn: 2 }
    journal.record({ kind: 'voice_delegation', ...attempt, voiceStage: 'requested' })
    journal.record({ kind: 'voice_delegation', ...attempt, voiceStage: 'frame_refresh', frameRefresh: 'timeout', durationMs: 156 })
    journal.record({ kind: 'voice_delegation', ...attempt, voiceStage: 'input_bound', steerInput: input, request: diagnosticKey('PRIVATE-request') })
    journal.record({ kind: 'turn_started', session, turn, voiceDelegated: true, steerInput: input })
    journal.record({ kind: 'desktop_timing', session, turn, call: diagnosticKey('PRIVATE-tool'), tool: 'act' })
    journal.record({ kind: 'voice_delegation', session, call, attempt: 4, voiceStage: 'desktop_bound', turn: diagnosticKey('PRIVATE-direct') })
    journal.record({ kind: 'voice_delegation', ...attempt, voiceStage: 'frame_refresh', frameRefresh: 'PRIVATE-title' })
    const files = unpack(await buildDiagnosticArchive({ kind: 'recent' }, build, journal, vi.fn()))
    const data = files['events.jsonl']
    expect(data).not.toMatch(/PRIVATE|[a-f0-9]{64}/u)
    const events = data.split('\n').map(line => JSON.parse(line))
    expect(events.slice(0, 6)).toMatchObject([
      { call: 'C1', attempt: 3, voiceStage: 'requested' },
      { call: 'C1', attempt: 3, voiceStage: 'frame_refresh', frameRefresh: 'timeout', durationMs: 156 },
      { call: 'C1', request: 'Q1', steerInput: 'I1' },
      { turn: 'T1', steerInput: 'I1' },
      { turn: 'T1', call: 'C2' },
      { turn: 'T2', call: 'C1', voiceStage: 'desktop_bound' },
    ])
    expect(events[6]).not.toHaveProperty('frameRefresh')
    expect(projectDiagnostic({ kind: 'tool_call', time: 1, frameRefresh: 'timeout' })?.frameRefresh).toBeUndefined()
  })

  it('links steering, interrupted receipts and successors using archive-local aliases only', async () => {
    const journal = createDiagnosticJournal(directory)
    const session = diagnosticKey('s'), turn = diagnosticKey('s', createHbsHarnessCoreTurnId('m'))
    const steerInput = diagnosticKey('s', 'PRIVATE-input'), request = diagnosticKey('s', 'PRIVATE-request')
    const parentResponse = diagnosticKey('s', 'PRIVATE-parent'), response = diagnosticKey('s', 'PRIVATE-child')
    const link = { session, turn, request, connection: diagnosticKey('s', 'PRIVATE-socket') }
    journal.record({ kind: 'steering', session, steerInput, steerState: 'queued', voiceDelegated: true })
    journal.record({ kind: 'steering', session, steerInput: diagnosticKey('s', 'not-related'), steerState: 'queued' })
    journal.record({ kind: 'steering', ...link, steerInput, steerState: 'sent', steerFrame: diagnosticKey('frame'), steerBytes: 194 })
    journal.record({ kind: 'response_receipt', ...link, response: parentResponse, receiptInput: 62000, cacheRead: 0,
      cacheWrite: 0, responseStatus: 'incomplete', incompleteReason: 'steered', cacheReason: 'PRIVATE text' })
    journal.record({ kind: 'steering', ...link, steerInput, steerState: 'applied', parentResponse, response, steerId: diagnosticKey('steer') })
    journal.record({ kind: 'response_receipt', ...link, request: diagnosticKey('q2'), response, parentResponse,
      responseMode: 'automatic', cacheRead: 61997, steerId: 'PRIVATE raw' })
    const files = unpack(await buildDiagnosticArchive({ kind: 'turn', sessionId: 's', messageId: 'm' }, build, journal, vi.fn()))
    const data = files['events.jsonl']
    expect(data).not.toMatch(/PRIVATE|[a-f0-9]{64}/u)
    expect(data.split('\n').map(line => JSON.parse(line))).toMatchObject([
      { kind: 'steering', steerInput: 'I1', steerState: 'queued', voiceDelegated: true },
      { kind: 'steering', steerInput: 'I1', steerFrame: 'F1', steerBytes: 194, connection: 'W1', request: 'Q1' },
      { kind: 'response_receipt', response: 'R1', request: 'Q1', cacheRead: 0, cacheWrite: 0, incompleteReason: 'steered' },
      { kind: 'steering', steerInput: 'I1', steerId: 'A1', parentResponse: 'R1', response: 'R2' },
      { kind: 'response_receipt', request: 'Q2', parentResponse: 'R1', response: 'R2', cacheRead: 61997 },
    ])
  })

  it('keeps only the failed tool’s turn, using its provider reference even when ids repeat, and records subsequent recovery', async () => {
    const journal = createDiagnosticJournal(directory)
    const sessionId = 'PRIVATE-session'
    const call = {
      name: 'skills_read',
      id: 'PRIVATE-call',
      argumentsJson: 'PRIVATE-json',
      arguments: { id: 'hbs-computer-use', scope: 'system', resource: 'C:\\Users\\PRIVATE' },
    }
    const run = (id: string) => {
      const observe = observeChatDiagnostics({ protocol: 'openai-compatible', transcriptKey: 'PRIVATE-' + id }, journal.record)
      const base = { sequence: 1, sessionId, turnId: createHbsHarnessCoreTurnId(id), timestamp: 100 }
      observe({ ...base, type: 'model_started', modelTurn: 1, attempt: 1, requestId: 'PRIVATE-request' })
      for (let i = 0; i < 100; i++) observe({ ...base, type: 'text_delta', delta: 'PRIVATE-body' })
      for (const timestamp of [110, 115]) observe({ ...base, type: 'tool_call_delta', timestamp, callId: call.id, argumentsDelta: 'PRIVATE-position' })
      journal.record({ kind: 'provider_timing', session: diagnosticKey(sessionId), turn: diagnosticKey(sessionId, base.turnId),
        protocol: 'google-interactions', modelTurn: 1, wire: 2, attempt: 1, transport: 'http', firstChunkMs: 203, streamMs: 0,
        requestToSendMs: 812, imageInputMs: 46, projectionMs: 57, manifestMs: 5, socketMode: 'PRIVATE', afterStreamMs: 8 })
      observe({ ...base, type: 'tool_call', call })
      observe({
        ...base,
        type: 'tool_result',
        call,
        timestamp: 143,
        result: {
          status: 'failed',
          content: [{ type: 'text', text: 'PRIVATE-result' }],
          metadata: { reasonCode: 'selector_ambiguous', hbsProgramData: 'PRIVATE' },
        },
      })
      observe({ ...base, type: 'model_started', modelTurn: 2, attempt: 1, requestId: 'PRIVATE-retry' })
    }
    run('a')
    run('b')
    journal.record({ kind: 'renderer', code: 'TypeError' })
    const processes = vi.fn()
    const target = { kind: 'tool' as const, sessionId, callId: call.id, tool: call.name, modelTurn: 1 }
    const files = unpack(await buildDiagnosticArchive({ ...target, transcriptKey: 'PRIVATE-a' }, build, journal, processes))
    expect(processes).not.toHaveBeenCalled()
    const rows = files['events.jsonl'].split('\n').map(line => JSON.parse(line))
    expect(rows.map(row => row.kind)).toEqual(['model_started', 'first_output', 'provider_timing', 'tool_call', 'tool_result', 'model_started'])
    expect(rows[2]).toMatchObject({ protocol: 'google-interactions', transport: 'http', wire: 2, firstChunkMs: 203, streamMs: 0 })
    expect(files['summary.txt']).toContain('首批响应 203 ms · 流式接收 0 ms')
    expect(files['summary.txt']).toContain('请求开始至发送 812 ms · 图片准备 46 ms · 请求装配 57 ms · 请求清单 5 ms')
    expect(rows[2]).toMatchObject({ afterStreamMs: 8 })
    expect(rows[2]).not.toHaveProperty('socketMode')
    expect(rows[3]).toMatchObject({ first_argument_ms: 10, tool: 'skills_read', call: 'C1', focus: true, selector: 'hbs-computer-use', resource: true })
    expect(rows[4]).toMatchObject({ durationMs: 43, code: 'selector_ambiguous', session: 'S1', turn: 'T1' })
    expect(files['summary.txt']).toContain('多个技能')
    expect(unpack(await buildDiagnosticArchive(target, build, journal, processes))['events.jsonl']).toBe('')
    const reloaded = createDiagnosticJournal(directory)
    const turn = unpack(await buildDiagnosticArchive({ kind: 'turn', sessionId, messageId: 'b' }, build, reloaded, processes))
    expect(JSON.parse(turn['manifest.json']).eventCount).toBe(6)
  })

  it('records orthogonal voice, dispatch-prep, reasoning vs output stream, and reasoning-token timing breakdowns while scrubbing invalid values', async () => {
    const journal = createDiagnosticJournal(directory)
    const sessionId = 'PRIVATE-timing-session'
    const turnId = createHbsHarnessCoreTurnId('timing-msg')
    const observe = observeChatDiagnostics({
      protocol: 'openai-responses',
      transcriptKey: 'PRIVATE-timing',
      readTurnPrepTiming: () => ({
        voiceDelegated: true,
        queueWaitMs: 14,
        dispatchPrepMs: 82,
        assemblyMs: 21,
        mcpDiscoveryMs: 9,
        promptPrepMs: 37,
        durableTurnMs: 15,
      }),
    }, journal.record)
    const base = { sequence: 1, sessionId, turnId, timestamp: 1000 }
    observe({ ...base, type: 'turn_started' } as never)
    observe({ ...base, type: 'model_started', modelTurn: 1, attempt: 1, requestId: 'PRIVATE-req', timestamp: 1010 })
    observe({ ...base, type: 'reasoning_delta', delta: 'PRIVATE-thought', timestamp: 2210 })
    observe({ ...base, type: 'tool_call_delta', callId: 'call-1', argumentsDelta: '{"point":[1,2]}', timestamp: 2610 })
    observe({ ...base, type: 'usage', usage: { inputTokens: 12000, outputTokens: 43, reasoningOutputTokens: 24 }, timestamp: 2800 } as never)
    journal.record({
      kind: 'provider_timing',
      session: diagnosticKey(sessionId),
      turn: diagnosticKey(sessionId, turnId),
      protocol: 'openai-responses',
      modelTurn: 1,
      attempt: 1,
      wire: 1,
      transport: 'websocket',
      requestToSendMs: 1240,
      socketWaitMs: 1200,
      localPrepMs: 40,
      hostedToolCount: 0,
      firstChunkMs: 460,
      firstReasoningMs: 1200,
      reasoningStreamMs: 400,
      firstOutputMs: 1600,
      preOutputWaitMs: 1140,
      outputStreamMs: 200,
      streamMs: 1340,
      engineTtftMs: 900,
      engineGenerationMs: 300,
      networkAndGatewayMs: 600,
      afterStreamMs: 5,
    })
    journal.record({
      kind: 'voice_delegation',
      session: diagnosticKey(sessionId),
      turn: diagnosticKey(sessionId, turnId),
      voiceStage: 'requested',
      speechEagerness: 'high',
      screenReplies: true,
      speechDurationMs: 1850,
      micIdleMs: 520,
      inputLagMs: 180,
      delegationLagMs: 290,
      ipcMs: 3,
      rtcRttMs: 128,
    })
    // Invalid / negative / free-text fields must be scrubbed on ingress.
    journal.record({
      kind: 'provider_timing',
      session: diagnosticKey(sessionId),
      turn: diagnosticKey(sessionId, turnId),
      localPrepMs: -5,
      hostedToolCount: -1,
      preOutputWaitMs: 'PRIVATE',
      outputKind: 'PRIVATE',
      speechEagerness: 'PRIVATE',
    })
    observe({ ...base, type: 'turn_completed', timestamp: 2810 } as never)
    await journal.flush()

    const files = unpack(await buildDiagnosticArchive({ kind: 'turn', sessionId, messageId: 'timing-msg' }, build, journal, vi.fn()))
    const rows = files['events.jsonl'].split('\n').map(line => JSON.parse(line))
    expect(rows.find(row => row.kind === 'turn_started')).toMatchObject({
      voiceDelegated: true, queueWaitMs: 14, dispatchPrepMs: 82, assemblyMs: 21, mcpDiscoveryMs: 9, promptPrepMs: 37, durableTurnMs: 15,
    })
    expect(rows.find(row => row.kind === 'first_output')).toMatchObject({ outputKind: 'reasoning', durationMs: 1200 })
    expect(rows.find(row => row.kind === 'usage')).toMatchObject({ inputTokens: 12000, outputTokens: 43, reasoningTokens: 24 })
    const timingRows = rows.filter(row => row.kind === 'provider_timing')
    expect(timingRows[0]).toMatchObject({
      requestToSendMs: 1240, socketWaitMs: 1200, localPrepMs: 40,
      hostedToolCount: 0,
      firstChunkMs: 460, firstReasoningMs: 1200, reasoningStreamMs: 400,
      firstOutputMs: 1600, preOutputWaitMs: 1140, outputStreamMs: 200, streamMs: 1340,
      engineTtftMs: 900, engineGenerationMs: 300, networkAndGatewayMs: 600,
    })
    expect(timingRows[1]).not.toHaveProperty('localPrepMs')
    expect(timingRows[1]).not.toHaveProperty('hostedToolCount')
    expect(timingRows[1]).not.toHaveProperty('preOutputWaitMs')
    expect(timingRows[1]).not.toHaveProperty('outputKind')
    expect(timingRows[1]).not.toHaveProperty('speechEagerness')
    expect(rows.find(row => row.kind === 'voice_delegation')).toMatchObject({
      speechEagerness: 'high', screenReplies: true, speechDurationMs: 1850,
      micIdleMs: 520, inputLagMs: 180, delegationLagMs: 290, ipcMs: 3, rtcRttMs: 128,
    })
    expect(files['summary.txt']).toContain('本地准备 40 ms')
    expect(files['summary.txt']).toContain('首输出前等待 1140 ms · 思考流 400 ms · 输出流 200 ms')
    expect(files['summary.txt']).toContain('网络与网关 600 ms · 引擎TTFT 900 ms · 引擎生成 300 ms')
  })

  it.each([
    ['inspect_visual', 'failed', 'code', 'invalid_tool_arguments', '工具参数不符合要求'],
    ['browser', 'failed', 'reasonCode', 'browser_action_target_unavailable', '未找到可用的浏览器操作目标'],
    ['browser', 'indeterminate', 'code', 'tool_execution_outcome_unknown', '工具执行结果未知'],
  ] as const)('preserves %s %s diagnostics without exporting arguments or results', async (name, status, field, code, explanation) => {
    const journal = createDiagnosticJournal(directory)
    const sessionId = 'PRIVATE-session'
    const call = { name, id: 'PRIVATE-call', arguments: { key: 'PRIVATE' }, argumentsJson: 'PRIVATE-json' }
    const observe = observeChatDiagnostics({ protocol: 'openai-responses', transcriptKey: 'PRIVATE-key' }, journal.record)
    const base = { sequence: 1, sessionId, turnId: createHbsHarnessCoreTurnId('message'), timestamp: 100 }
    observe({ ...base, type: 'tool_call', call })
    observe({ ...base, type: 'tool_result', call, result: {
      status, content: [{ type: 'text', text: 'PRIVATE-result' }], metadata: { [field]: code, issues: ['PRIVATE'] },
    } })
    await journal.flush()
    const target = { kind: 'tool' as const, sessionId, callId: call.id, tool: name, transcriptKey: 'PRIVATE-key' }
    const files = unpack(await buildDiagnosticArchive(target, build, createDiagnosticJournal(directory), vi.fn()))
    const rows = files['events.jsonl'].split('\n').map(line => JSON.parse(line))
    expect(rows[1]).toMatchObject({ kind: 'tool_result', tool: name, state: status, code, focus: true })
    expect(files['summary.txt']).toContain(explanation)
  })

  it('scrubs free fields on disk and at export and isolates damaged rows and unavailable SQLite', async () => {
    const journal = createDiagnosticJournal(directory)
    journal.record({ kind: 'tool_call', selector: 'PRIVATE', tool: 'mcp_PRIVATE', code: 'sk-secret', scope: 'PRIVATE' })
    journal.record({ kind: 'renderer', source: 'error', line: 45, column: 62, code: 'TypeError' })
    await journal.flush()
    const file = path.join(directory, 'events-0.jsonl')
    expect(await fs.readFile(file, 'utf8')).not.toMatch(/PRIVATE|sk-secret/u)
    await fs.appendFile(file, '{damaged\n{"kind":"turn_failed","time":1,"code":"PRIVATE","message":"Cookie: PRIVATE","httpStatus":429}\n')
    const files = unpack(await buildDiagnosticArchive({ kind: 'recent' }, build, journal, () => { throw new Error('PRIVATE') }))
    expect(files['events.jsonl']).toContain('"tool":"mcp"')
    expect(files['events.jsonl']).toContain('"line":45')
    expect(files['events.jsonl']).toContain('"httpStatus":429')
    expect(JSON.parse(files['manifest.json']).missing).toEqual(['journal_partial', 'process_diagnostics_unavailable'])
    const startup = unpack(buildStartupArchive(build, 'db_init', 'SQLITE_CANTOPEN'))
    expect(startup['summary.txt']).toContain('SQLITE_CANTOPEN')
    expect(startup['summary.txt']).toContain('db_init')
    expect(unpack(buildStartupArchive(build, 'PRIVATE', 'PRIVATE'))['summary.txt']).not.toContain('PRIVATE')
  })

  it('rolls over before exceeding 8 MiB and retains complete records after restarting', async () => {
    const journal = createDiagnosticJournal(directory)
    const full = '{"kind":"boot","time":1,"code":"db_init"}\n'
    for (let i = 0; i < 4; i++) {
      const file = path.join(directory, 'events-' + i + '.jsonl')
      await fs.writeFile(file, full.padEnd(2 * 1024 * 1024 - 1, ' ') + '\n')
      await fs.utimes(file, i + 1, i + 1)
    }
    journal.record({ kind: 'turn_failed', session: diagnosticKey('PRIVATE'), httpStatus: 503, state: 'failed' })
    await journal.flush()
    const files = await fs.readdir(directory)
    expect(files).toHaveLength(4)
    for (const file of files) expect((await fs.stat(path.join(directory, file))).size).toBeLessThanOrEqual(2 * 1024 * 1024)
    const { events } = await createDiagnosticJournal(directory).snapshot()
    expect(events.at(-1)).toMatchObject({ kind: 'turn_failed', httpStatus: 503 })
  })

  it('isolates a failed writer and reports loss on recovery', async () => {
    const unavailable = path.join(directory, 'blocked')
    await fs.writeFile(unavailable, 'unrelated')
    const journal = createDiagnosticJournal(unavailable)
    journal.record({ kind: 'turn_failed', state: 'failed' })
    await journal.flush()
    expect(await fs.readFile(unavailable, 'utf8')).toEqual('unrelated')
    await fs.unlink(unavailable)
    journal.record({ kind: 'turn_started' })
    const result = await journal.snapshot()
    expect(result.incomplete).toBe(true)
    expect(result.events[0]).toMatchObject({ kind: 'records_lost', lost: 1 })
  })

  it('keeps the failure during a burst and produces a readable large compressed export', async () => {
    const journal = createDiagnosticJournal(directory)
    const session = diagnosticKey('PRIVATE')
    for (let i = 0; i < 5000; ++i) journal.record({ kind: 'model_started', session, modelTurn: i })
    journal.record({ kind: 'turn_failed', state: 'failed', session, httpStatus: 429 })
    await journal.flush()
    for (let i = 0; i < 4000; ++i) {
      journal.record({ kind: 'model_started', session, modelTurn: i })
      if (i % 250 === 0) await journal.flush()
    }
    const files = unpack(await buildDiagnosticArchive({ kind: 'recent' }, build, journal, () => []))
    expect(files['events.jsonl'].length).toBeGreaterThan(200000)
    expect(files['events.jsonl']).toContain('records_lost')
    expect(files['summary.txt']).toContain('HTTP 429')
  })

  it('traces an actual skills_read failure and subsequent historical alias recovery through the chat adapter', async () => {
    const journal = startDiagnosticJournal(directory)
    const sessionId = 'PRIVATE-session'
    const turnId = createHbsHarnessCoreTurnId('PRIVATE-message')
    const ref = createHarnessCoreToolCallReferenceScope({ sessionId, turnId, protocol: 'openai-compatible' })
    let request = 0
    const runtime = createHarnessCore({
      model: {
        async *stream() {
          request++
          if (request < 3) {
            const args = { id: request === 1 ? 'PRIVATE-unknown' : 'hbs-computer-use', scope: 'system' }
            yield { type: 'tool_call', call: { name: 'skills_read', id: 'PRIVATE-call-' + request, arguments: args, argumentsJson: JSON.stringify(args) } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'PRIVATE-output' }
            yield { type: 'done' }
          }
        },
      },
      resolveTools: createHbsHarnessSkillToolResolver({
        sessionId,
        turnId,
        runtimeAuthorityGeneration: 0,
        inventory: async () => ({
          roots: { profileRoot: '', workspaceRoot: null },
          errors: [],
          assets: [{
            kind: 'skill',
            scope: 'system',
            manifestPath: 'PRIVATE/SKILL.md',
            asset: {
              id: 'extension:hbs.computer-use:computer-use',
              name: '桌面控制',
              kind: 'skill',
              schemaVersion: 1,
              version: '1',
              scope: 'global',
              source: 'imported',
              enabled: true,
              entry: 'SKILL.md',
              metadata: { extensionSkillId: 'computer-use', body: 'PRIVATE-instructions' },
            },
          }],
        }),
      }),
    })
    const statuses: boolean[] = []
    for await (const part of streamBoundHarnessCoreTurn({
      binding: { runtime, turnInput: { sessionId, turnId, message: [{ type: 'text', text: 'PRIVATE-prompt' }] } },
      toolCallReferenceScope: ref,
    })) {
      if (part.type === 'tool_result') statuses.push(part.success)
    }
    expect(statuses).toEqual([false, true])
    const files = unpack(await buildDiagnosticArchive({
      kind: 'tool',
      tool: 'skills_read',
      sessionId,
      transcriptKey: ref.transcriptKey,
      callId: 'PRIVATE-call-1',
      modelTurn: 1,
    }, build, journal, () => []))
    expect(files['summary.txt']).toContain('selector_missing')
    expect(files['events.jsonl']).toContain('"alias":true')
    expect(files['events.jsonl']).toContain('extension:hbs.computer-use:computer-use')
    expect(files['events.jsonl']).toContain('turn_completed')
  })

  it('records faultOrigin and recoveredInTurn attribution across recovered and failed turns', async () => {
    const journal = createDiagnosticJournal(directory)
    const sessionId = 'PRIVATE-session-attr'
    const runTurn = (msgId: string, recover: boolean) => {
      const observe = observeChatDiagnostics({ protocol: 'openai-responses', transcriptKey: 'PRIVATE-' + msgId }, journal.record)
      const base = { sequence: 1, sessionId, turnId: createHbsHarnessCoreTurnId(msgId), timestamp: 100 }
      const stubSession = {
        schemaVersion: 1 as const,
        id: sessionId,
        revision: 1,
        createdAt: 100,
        updatedAt: 180,
        messages: [],
        turns: [],
        contextCheckpoints: [],
      }
      const call1 = { id: 'call-1', name: 'browser', arguments: {}, argumentsJson: '{}' }
      const call2 = { id: 'call-2', name: 'browser', arguments: {}, argumentsJson: '{}' }
      observe({
        ...base,
        type: 'turn_started',
        inputMessage: { id: msgId, role: 'user', content: [{ type: 'text', text: 'PRIVATE' }], createdAt: 100 },
      })
      observe({ ...base, type: 'tool_call', call: call1 })
      observe({
        ...base,
        type: 'tool_result',
        call: call1,
        timestamp: 120,
        result: {
          status: 'failed',
          content: [{ type: 'text', text: 'PRIVATE' }],
          metadata: { reasonCode: 'browser_action_target_unavailable' },
        },
      })
      if (recover) {
        observe({ ...base, type: 'tool_call', call: call2, timestamp: 130 })
        observe({
          ...base,
          type: 'tool_result',
          call: call2,
          timestamp: 150,
          result: { status: 'completed', content: [{ type: 'text', text: 'ok' }] },
        })
        observe({ ...base, type: 'turn_completed', timestamp: 180, session: stubSession })
      } else {
        observe({ ...base, type: 'turn_failed', code: 'internal_error', message: 'PRIVATE', timestamp: 180, session: stubSession })
      }
    }
    runTurn('recovered-msg', true)
    runTurn('failed-msg', false)
    await journal.flush()

    const recoveredFiles = unpack(await buildDiagnosticArchive(
      { kind: 'turn', sessionId, messageId: 'recovered-msg' },
      build,
      createDiagnosticJournal(directory),
      vi.fn(),
    ))
    const recoveredRows = recoveredFiles['events.jsonl'].split('\n').map(line => JSON.parse(line))
    expect(recoveredRows.find(row => row.kind === 'tool_result' && row.state === 'failed')).toMatchObject({
      faultOrigin: 'target',
      recoveredInTurn: true,
    })
    expect(recoveredRows.find(row => row.kind === 'turn_completed')).toMatchObject({ recoveredInTurn: true })
    expect(recoveredFiles['summary.txt']).toContain('归因:目标环境/脚本')
    expect(recoveredFiles['summary.txt']).toContain('同轮已自愈')

    const failedFiles = unpack(await buildDiagnosticArchive(
      { kind: 'turn', sessionId, messageId: 'failed-msg' },
      build,
      createDiagnosticJournal(directory),
      vi.fn(),
    ))
    const failedRows = failedFiles['events.jsonl'].split('\n').map(line => JSON.parse(line))
    expect(failedRows.find(row => row.kind === 'tool_result' && row.state === 'failed')).toMatchObject({
      faultOrigin: 'target',
      recoveredInTurn: false,
    })
    expect(failedRows.find(row => row.kind === 'turn_failed')).toMatchObject({ recoveredInTurn: false })
  })
})

function makeCapability(
  overrides: Partial<RuntimeCapabilityEntry> = {},
): RuntimeCapabilityEntry {
  const name = overrides.name ?? 'file_read'
  return {
    id: `builtin:${name}`,
    kind: 'builtin.tool',
    name,
    actionKind: 'read',
    sourceRef: { kind: 'builtin', id: name, name },
    enabled: true,
    mounted: true,
    risk: 'low',
    trust: 'builtin',
    workspaceScoped: true,
    labels: [],
    audit: {
      inspectable: true,
      executable: true,
      state: 'ready',
      reason: 'ready',
      warnings: [],
    },
    ...overrides,
  }
}

describe('runtime capability execution bridge Provider reference', () => {
  const timestamp = '2026-08-05T00:00:00.000Z'
  const capability = makeCapability()
  const request: RuntimeCapabilityExecutionRequest = {
    capability,
    args: { path: 'README.md' },
  }
  const result: RuntimeCapabilityExecutionResult = {
    ok: true,
    status: 'completed',
    capabilityId: capability.id,
    capabilityName: capability.name,
    startedAt: timestamp,
    completedAt: timestamp,
    durationMs: 0,
    auditEvents: [],
  }
  const providerToolCallRef = createProviderToolCallReference({
    protocol: 'openai-compatible',
    transcriptKey: `sha256:${'a'.repeat(64)}`,
    turnSequence: 3,
    toolCallId: 'call-runtime',
  })

  it('keeps a genuinely absent reference field absent', () => {
    const payload = buildRuntimeCapabilityExecutionBridgePayload({ request, result, timestamp })
    expect(Object.prototype.hasOwnProperty.call(payload, 'provider_tool_call_ref')).toBe(false)
  })

  it('preserves a valid reference without changing its identity', () => {
    const payload = buildRuntimeCapabilityExecutionBridgePayload({
      request, result, providerToolCallRef, timestamp,
    })
    expect(payload.provider_tool_call_ref).toEqual(providerToolCallRef)
  })

  it.each([undefined, { schemaVersion: 1 }])('rejects a present malformed reference instead of degrading it to absent', (malformedReference) => {
    expect(() => buildRuntimeCapabilityExecutionBridgePayload({
      request, result, providerToolCallRef: malformedReference, timestamp,
    })).toThrowError(RuntimeCapabilityExecutionProviderReferenceError)
  })

  it.each([undefined, { schemaVersion: 1 }])('drops a malformed bridge record before persistence or UI projection', (malformedReference) => {
    const recorded = recordRuntimeCapabilityExecution({
      source: 'chat-provider-runtime-capability-chunk',
      request, result, providerToolCallRef: malformedReference, timestamp,
    })
    expect(recorded).toEqual({
      append: { state: 'invalid_result', reasonCodes: ['runtime_capability_execution_provider_reference_invalid'] },
    })
  })

  it('preserves absent and valid reference states through the recorder', () => {
    const absent = recordRuntimeCapabilityExecution({
      source: 'chat-provider-runtime-capability-chunk', request, result, timestamp,
    })
    const valid = recordRuntimeCapabilityExecution({
      source: 'chat-provider-runtime-capability-chunk', request, result, providerToolCallRef, timestamp,
    })
    expect(absent.append.state).toBe('not_applicable')
    expect(Object.prototype.hasOwnProperty.call(absent.payload, 'provider_tool_call_ref')).toBe(false)
    expect(valid.append.state).toBe('not_applicable')
    expect(valid.payload?.provider_tool_call_ref).toEqual(providerToolCallRef)
  })

  it('persists safe approval provenance and a policy-decision reference', () => {
    const commandCapability = makeCapability({
      id: 'builtin:profile-tools:run_command', name: 'run_command', actionKind: 'command',
    })
    const commandRequest: RuntimeCapabilityExecutionRequest = {
      capability: commandCapability, args: { command: 'Get-Date -Format o' }, sessionId: 'session-approved-command',
    }
    const approvalEvidence = {
      schemaVersion: HBS_COMMAND_APPROVAL_EVIDENCE_SCHEMA_VERSION,
      source: 'user' as const,
      authorizationPath: 'user' as const,
      outcome: 'allow' as const,
      grantScope: 'once' as const,
      requestIdHash: `sha256:${'a'.repeat(64)}` as const,
      decisionDigest: `sha256:${'b'.repeat(64)}` as const,
      reasonCode: HBS_COMMAND_USER_APPROVAL_REASON_CODE,
      safeSummary: HBS_COMMAND_USER_APPROVAL_SAFE_SUMMARY,
    }
    const commandResult: RuntimeCapabilityExecutionResult = {
      ok: true, status: 'completed', capabilityId: commandCapability.id, capabilityName: commandCapability.name,
      startedAt: timestamp, completedAt: timestamp, durationMs: 0, approvalEvidence,
      output: { ok: true, toolName: 'run_command', data: { status: 'completed', approvalEvidence } },
      auditEvents: [],
    }

    const payload = buildRuntimeCapabilityExecutionBridgePayload({ request: commandRequest, result: commandResult, timestamp })
    expect(payload.approval_evidence).toEqual(approvalEvidence)
    expect(payload.runtime_event_draft.policyDecisionRef).toBe(`approval-decision:${'b'.repeat(64)}`)
    expect(payload.runtime_event_draft.facts.approvalEvidence).toEqual(approvalEvidence)
    expect(sanitizeRuntimeEventDraft(JSON.parse(JSON.stringify(payload.runtime_event_draft)))).toMatchObject({
      policyDecisionRef: `approval-decision:${'b'.repeat(64)}`,
      facts: { approvalEvidence },
    })
    expect(JSON.stringify(payload.runtime_event_draft)).not.toMatch(/rationale|https?:|credential|token|providerBody/iu)
  })

  it('preserves allowlisted Reviewer failure details through the recorder payload', () => {
    const reviewerFailure = Object.freeze({
      phase: 'provider_completion' as const,
      code: 'hbs_approval_reviewer_provider_failed',
      retryable: false, attempt: 1, httpStatus: 401, providerCode: 'invalid_api_key', errorType: 'authentication_error',
    })
    const failureResult: RuntimeCapabilityExecutionResult = {
      ...result, ok: false, status: 'failed', output: { status: 'unavailable', reviewerFailure },
      recoveryPolicy: createRuntimeRecoveryPolicy({
        code: 'hbs_command_approval_reviewer_unavailable', kind: 'provider_error', scope: 'command', severity: 'blocked',
        retryable: false, action: 'inspect_approval_reviewer_failure_before_new_attempt',
        title: 'Approval Reviewer unavailable', summary: 'The Reviewer failed closed.',
        modelInstruction: 'Report the Reviewer availability failure.', details: { reviewerFailure },
      }),
      auditEvents: [{
        id: 'reviewer-failure-audit', capabilityId: capability.id, capabilityName: capability.name,
        phase: 'gate.blocked', timestamp, severity: 'warn', data: { reviewerFailure },
      }],
    }

    const recorded = recordRuntimeCapabilityExecution({
      source: 'chat-provider-runtime-capability-chunk', request, result: failureResult, timestamp,
    })
    expect(recorded.append.state).toBe('not_applicable')
    expect(recorded.payload?.output).toMatchObject({ reviewerFailure })
    expect(recorded.payload?.recovery_policy?.details).toMatchObject({ reviewerFailure })
    expect(recorded.payload?.audit_events.at(0)?.data).toMatchObject({ reviewerFailure })
  })
})

describe('runtime capability execution carrier ordering', () => {
  const capability = makeCapability()
  const request: RuntimeCapabilityExecutionRequest = { capability, args: { path: 'README.md' }, sessionId: 'session-1' }
  const result: RuntimeCapabilityExecutionResult = {
    ok: true, status: 'completed', capabilityId: capability.id, capabilityName: capability.name,
    startedAt: '2026-08-28T00:00:00.000Z', completedAt: '2026-08-28T00:00:00.001Z', durationMs: 1,
    output: { ok: true, toolName: 'file_read', data: { path: 'README.md', content: 'canonical file contents' } },
    auditEvents: [],
  }

  beforeEach(() => {
    ledgerHarness.order = []
    ledgerHarness.appendLiveRuntimeCapabilityExecution.mockReset()
    ledgerHarness.appendLiveRuntimeCapabilityExecution.mockImplementation((input: unknown) => {
      const admitted = input as { record: RuntimeEventDraftRecord; ingestedAt?: number | string | Date }
      const prepared = prepareRuntimeEventWrite(admitted.record, { ingestedAt: admitted.ingestedAt })
      if (prepared.decision === 'deny') throw new Error('expected valid test event')
      return {
        schemaVersion: RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION,
        events: [prepared.event], accepted: [prepared.event], denied: [], duplicates: [], skipped: [],
      }
    })
    ledgerHarness.observeRuntimeEventLedgerAppend.mockClear()
  })

  it('promotes the canonical carrier only after ledger acceptance', () => {
    let carrier: ReturnType<typeof buildRuntimeCapabilitySystemDiagnostic> | undefined
    const recorded = recordRuntimeCapabilityExecution({
      source: 'chat-provider-runtime-capability-chunk', request, result, timestamp: 1_772_150_400_001,
      persistLineageCarrier: ({ payload, lineageMessageId }) => {
        ledgerHarness.order.push('carrier')
        carrier = buildRuntimeCapabilitySystemDiagnostic({
          payload, messageId: lineageMessageId, attachedToMessageId: 'assistant-1',
          orderAnchor: { segmentIndex: 0, textOffset: 6, ordinal: 0 },
        })
      },
    })

    expect(ledgerHarness.order).toEqual(['ledger', 'carrier'])
    expect(carrier).toMatchObject({
      id: recorded.lineageMessageId, role: 'system',
      meta: {
        runtimeCapabilityExecution: {
          attachedToMessageId: 'assistant-1',
          orderAnchor: { segmentIndex: 0, textOffset: 6, ordinal: 0 },
          outputSummary: { path: 'README.md', content: 'canonical file contents' },
          modelVisibleResult: { type: 'runtime_capability_result' },
        },
        runtimeTraceSnapshot: { target: 'capability-execution' },
      },
    })
  })

  it('keeps accepted ledger evidence when canonical carrier promotion fails', () => {
    const recorded = recordRuntimeCapabilityExecution({
      source: 'chat-provider-runtime-capability-chunk', request, result, timestamp: 1_772_150_400_001,
      persistLineageCarrier: () => {
        ledgerHarness.order.push('carrier')
        throw new Error('carrier failed')
      },
    })
    expect(ledgerHarness.order).toEqual(['ledger', 'carrier'])
    expect(recorded.append.state).toBe('write_failed')
    expect(ledgerHarness.appendLiveRuntimeCapabilityExecution).toHaveBeenCalledOnce()
  })

  it('retries carrier promotion from an exact ledger duplicate', () => {
    ledgerHarness.appendLiveRuntimeCapabilityExecution.mockImplementationOnce((input: unknown) => {
      const admitted = input as { record: RuntimeEventDraftRecord; ingestedAt?: number | string | Date }
      const prepared = prepareRuntimeEventWrite(admitted.record, { ingestedAt: admitted.ingestedAt })
      if (prepared.decision === 'deny') throw new Error('expected valid test event')
      return {
        schemaVersion: RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION,
        events: [prepared.event], accepted: [], denied: [], duplicates: [prepared.event], skipped: [],
      }
    })
    const recorded = recordRuntimeCapabilityExecution({
      source: 'chat-provider-runtime-capability-chunk', request, result,
      persistLineageCarrier: () => { ledgerHarness.order.push('carrier') },
    })
    expect(ledgerHarness.order).toEqual(['ledger', 'carrier'])
    expect(recorded.append.state).toBe('duplicate')
  })

  it('promotes standalone carrier lineage after the ledger without inventing an assistant', () => {
    let carrier: ReturnType<typeof buildRuntimeCapabilitySystemDiagnostic> | undefined
    const recorded = recordRuntimeCapabilityExecution({
      source: 'chat-provider-runtime-capability-chunk', request, result,
      persistLineageCarrier: ({ payload, lineageMessageId }) => {
        ledgerHarness.order.push('carrier')
        carrier = buildRuntimeCapabilitySystemDiagnostic({ payload, messageId: lineageMessageId })
      },
    })
    expect(ledgerHarness.order).toEqual(['ledger', 'carrier'])
    expect(recorded.lineageMessageId).toBeTruthy()
    expect(carrier?.meta?.runtimeCapabilityExecution).toMatchObject({ attachmentState: 'standalone' })
    expect(carrier?.meta?.runtimeCapabilityExecution).not.toHaveProperty('attachedToMessageId')
    expect(carrier?.meta?.runtimeCapabilityExecution).not.toHaveProperty('modelVisibleResult')
  })

  it('replays with the same execution timestamp and lineage across wall-clock ticks', () => {
    const carriers: Array<ReturnType<typeof buildRuntimeCapabilitySystemDiagnostic>> = []
    const recordAtTick = (now: number) => {
      vi.spyOn(Date, 'now').mockReturnValueOnce(now)
      return recordRuntimeCapabilityExecution({
        source: 'chat-provider-runtime-capability-chunk', request, result,
        persistLineageCarrier: ({ payload, lineageMessageId }) => {
          carriers.push(buildRuntimeCapabilitySystemDiagnostic({
            payload, messageId: lineageMessageId, attachedToMessageId: 'assistant-1',
          }))
        },
      })
    }
    const first = recordAtTick(1_772_150_500_000)
    const replay = recordAtTick(1_772_150_600_000)
    expect(first.payload?.timestamp).toBe(result.completedAt)
    expect(replay.payload?.timestamp).toBe(result.completedAt)
    expect(replay.lineageMessageId).toBe(first.lineageMessageId)
    expect(carriers).toHaveLength(2)
    expect(carriers[1]).toEqual(carriers[0])
    vi.restoreAllMocks()
  })

  it('does not create canonical history when the ledger denies the event', () => {
    ledgerHarness.appendLiveRuntimeCapabilityExecution.mockReturnValueOnce({
      schemaVersion: '2026-06-01.runtime-event-ledger.view.v1',
      events: [], accepted: [],
      denied: [{ decision: 'deny', reason: 'draft_payload_mismatch', draftId: 'runtime-event:runtime.capability.execution:test' }],
      duplicates: [], skipped: [],
    })
    const recorded = recordRuntimeCapabilityExecution({
      source: 'chat-provider-runtime-capability-chunk', request, result,
      persistLineageCarrier: () => { ledgerHarness.order.push('carrier') },
    })
    expect(ledgerHarness.order).toEqual(['ledger'])
    expect(recorded.append).toEqual({ state: 'denied', reasonCodes: ['draft_payload_mismatch'] })
    expect(isRuntimeCapabilityExecutionCarrierPublishable(recorded.append)).toBe(false)
  })

  it('does not create canonical history for an invalid ledger response', () => {
    ledgerHarness.appendLiveRuntimeCapabilityExecution.mockReturnValueOnce({})
    const recorded = recordRuntimeCapabilityExecution({
      source: 'chat-provider-runtime-capability-chunk', request, result,
      persistLineageCarrier: () => { ledgerHarness.order.push('carrier') },
    })
    expect(ledgerHarness.order).toEqual(['ledger'])
    expect(recorded.append.state).toBe('invalid_result')
    expect(isRuntimeCapabilityExecutionCarrierPublishable(recorded.append)).toBe(false)
  })
})

describe('runtime capability trace policy and draft builder', () => {
  const highRiskCommand = makeCapability({ id: 'run_command', name: 'run_command', risk: 'high', actionKind: 'command' })
  const ordinaryRead = makeCapability({ id: 'file_read', name: 'file_read', risk: 'low', actionKind: 'read' })

  it('applies trace persistence and bridge emission rules by session, risk, and explicit flag', () => {
    expect(shouldPersistRuntimeCapabilityExecution({ capability: highRiskCommand, emitTrace: true })).toBe(false)
    expect(shouldEmitRuntimeCapabilityExecutionBridge({ capability: highRiskCommand, emitTrace: true })).toBe(false)

    const highRiskRequest = { capability: highRiskCommand, sessionId: 'session-1' }
    expect(requiresRuntimeCapabilityExecutionTrace(highRiskRequest)).toBe(true)
    expect(shouldPersistRuntimeCapabilityExecution(highRiskRequest)).toBe(true)
    expect(shouldEmitRuntimeCapabilityExecutionBridge(highRiskRequest)).toBe(false)

    expect(shouldPersistRuntimeCapabilityExecution({ capability: ordinaryRead, sessionId: 'session-1', emitTrace: true })).toBe(true)
    expect(shouldEmitRuntimeCapabilityExecutionBridge({ capability: ordinaryRead, sessionId: 'session-1', emitTrace: true })).toBe(true)

    expect(shouldPersistRuntimeCapabilityExecution({ capability: ordinaryRead, sessionId: 'session-1' })).toBe(false)
    expect(shouldEmitRuntimeCapabilityExecutionBridge({ capability: ordinaryRead, sessionId: 'session-1' })).toBe(false)
  })

  it('preserves capability execution attribution and references in runtime event drafts', () => {
    const capability = makeCapability({ id: 'capability:file-read', name: 'file_read' })
    const toolResult: RuntimeHarnessToolResult = {
      id: 'result-1', hostToolIntentRef: 'native-tool-call:call-1', status: 'success', executed: true,
      retryable: false, userActionRequired: false, source: 'runtime-capability', idempotencyKey: 'idem-1',
    }
    const draft = createRuntimeCapabilityExecutionEventDraft({
      request: { capability, sessionId: 'session-1', recoveryGuard: { actor: 'main-agent', scopeId: 'scope-1', turnId: 'turn-1' } },
      toolResult,
      revisionRef: { revisionRef: 'revision:1', quality: 'strong', source: 'expectedRevisionId', explicit: true },
      timestamp: '2026-06-01T01:02:03.000Z',
    })
    expect(draft).toMatchObject({
      schemaVersion: RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
      id: 'runtime-event:runtime.capability.execution:result-1',
      type: 'runtime.capability.execution',
      timestamp: '2026-06-01T01:02:03.000Z',
      actorRef: 'runtime-actor:main-agent',
      sessionId: 'session-1', turnId: 'turn-1', scopeId: 'scope-1',
      actionIntentRef: 'synthetic-action-intent:read:file_read',
      toolResultRef: 'result-1', hostToolIntentRef: 'native-tool-call:call-1',
      objectRefs: [
        { kind: 'capability', id: 'capability:file-read', label: 'file_read', source: 'builtin' },
        { kind: 'object', id: 'revision:1', label: 'expectedRevisionId', source: 'expectedRevisionId', quality: 'strong' },
      ],
      attribution: { source: 'runtime-capability', capabilityId: 'capability:file-read', capabilityName: 'file_read', capabilityKind: 'builtin.tool' },
      facts: { status: 'success', executed: true, retryable: false, userActionRequired: false, idempotencyKey: 'idem-1', risk: 'low' },
    })
  })

  it('projects per-turn thinkingTier and per-request reasoningEffort diagnostics while dropping unknown values', () => {
    const turnStarted = projectDiagnostic({
      time: Date.now(),
      kind: 'turn_started',
      session: diagnosticKey('s1'),
      turn: diagnosticKey('s1', 't1'),
      voiceDelegated: true,
      thinkingTier: 'low',
    })
    expect(turnStarted).toMatchObject({ kind: 'turn_started', voiceDelegated: true, thinkingTier: 'low' })

    const receipt = projectDiagnostic({
      time: Date.now(),
      kind: 'response_receipt',
      session: diagnosticKey('s1'),
      turn: diagnosticKey('s1', 't1'),
      responseMode: 'delta',
      responseReason: 'matched',
      reasoningEffort: 'low',
    })
    expect(receipt).toMatchObject({ kind: 'response_receipt', responseMode: 'delta', responseReason: 'matched', reasoningEffort: 'low' })

    const rejected = projectDiagnostic({
      time: Date.now(),
      kind: 'response_receipt',
      thinkingTier: 'bogus',
      reasoningEffort: 'bogus',
    })
    expect(rejected?.thinkingTier).toBeUndefined()
    expect(rejected?.reasoningEffort).toBeUndefined()

    const conversationHandoff = projectDiagnostic({
      time: Date.now(),
      kind: 'voice_delegation',
      voiceStage: 'accepted',
      voiceDelegated: false,
      voiceDelivery: 'conversation',
    })
    expect(conversationHandoff).toMatchObject({
      kind: 'voice_delegation',
      voiceStage: 'accepted',
      voiceDelegated: false,
      voiceDelivery: 'conversation',
    })
  })
})
