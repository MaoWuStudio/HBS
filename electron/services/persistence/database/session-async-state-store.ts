// SPDX-License-Identifier: MPL-2.0
import { createHash, randomUUID } from 'node:crypto'
import type Database from 'better-sqlite3'
import { AGENT_EXECUTION_SAMPLES_SQL } from './agent-task-samples'
import { isAgentTaskAuthorizationSource, type AgentTaskAuthorizationSource } from './agent-task-store'

export interface SessionWakeState {
  readonly sessionId: string
  readonly wakeEpoch: number
  readonly stopEpoch: number
  readonly revision: number
  readonly updatedAt: number
}

export type SessionInboxProducerKind =
  | 'agent_task'
  | 'stage_workflow'
  | 'runtime_command'
  | 'agent_message'
  | 'managed_service'
export type SessionInboxDeliveryStatus = 'pending' | 'reserved' | 'observed' | 'committed' | 'uncertain'

export interface SessionInboxEventInput {
  readonly rootSessionId: string
  readonly recipientSessionId: string
  readonly producerKind: SessionInboxProducerKind
  readonly producerFactId: string
  readonly factVersion: number
  readonly kind: string
  readonly sourceSessionId: string
  readonly sourceTurnId?: string
  readonly sourceMessageId?: string
  readonly sourceCallId?: string
  readonly sourceWakeEpoch?: number
  readonly payload: unknown
  readonly createdAt?: number
}

export interface SessionInboxEventRecord {
  readonly eventId: string
  readonly rootSessionId: string
  readonly recipientSessionId: string
  readonly seq: number
  readonly producerKind: SessionInboxProducerKind
  readonly producerFactId: string
  readonly factVersion: number
  readonly kind: string
  readonly sourceSessionId: string
  readonly sourceTurnId?: string
  readonly sourceMessageId?: string
  readonly sourceCallId?: string
  readonly sourceWakeEpoch: number
  readonly payloadHash: string
  readonly payloadJson: string
  readonly createdAt: number
}

export interface AgentExecutionSourceRecord {
  readonly taskId: string
  readonly executionId: string
  readonly parentSessionId: string
  readonly parentTurnId: string
  readonly sourceMessageId: string
  readonly callId?: string
  readonly wakeEpoch: number
  readonly authorization: AgentTaskAuthorizationSource
  readonly admittedChildTurnIds: readonly string[]
  readonly revokedReason?: string
}

export interface AgentExecutionSampleFinalityRecord {
  readonly taskId: string
  readonly executionId: string
  readonly requestId: string
  readonly usageFinal: boolean
  readonly streamCompleted: boolean
}

export type WorkflowActionReceiptState = 'applying' | 'settled' | 'uncertain'

export interface WorkflowActionReceiptRecord {
  readonly workflowId: string
  readonly requestId: string
  readonly action: 'pause' | 'resume' | 'cancel'
  readonly state: WorkflowActionReceiptState
  readonly updatedAt: number
}

const isRecord = (value: unknown): value is Record<string, unknown> => (
  value !== null && typeof value === 'object' && !Array.isArray(value)
)
const isNonEmptyString = (value: unknown): value is string => (
  typeof value === 'string' && value.trim().length > 0
)
const isSafeNonNegativeInt = (value: unknown): value is number => (
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
)

function hasSessionsRow(database: Database.Database, sessionId: string): boolean {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get()) {
    return false
  }
  return Boolean(database.prepare('SELECT 1 FROM sessions WHERE id = ?').get(sessionId))
}

export function ensureSessionAsyncStateSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS session_wake_state (
      session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      wake_epoch INTEGER NOT NULL DEFAULT 0,
      stop_epoch INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS session_inbox_events (
      event_id TEXT PRIMARY KEY,
      root_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      recipient_session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      producer_kind TEXT NOT NULL,
      producer_fact_id TEXT NOT NULL,
      fact_version INTEGER NOT NULL,
      kind TEXT NOT NULL,
      source_session_id TEXT NOT NULL,
      source_turn_id TEXT,
      source_message_id TEXT,
      source_call_id TEXT,
      source_wake_epoch INTEGER NOT NULL DEFAULT 0,
      payload_hash TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(recipient_session_id, seq),
      UNIQUE(recipient_session_id, producer_kind, producer_fact_id, fact_version, kind)
    );
    CREATE INDEX IF NOT EXISTS session_inbox_events_recipient_seq
      ON session_inbox_events(recipient_session_id, seq);
    CREATE TABLE IF NOT EXISTS session_inbox_deliveries (
      event_id TEXT NOT NULL REFERENCES session_inbox_events(event_id) ON DELETE CASCADE,
      consuming_turn_id TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'reserved', 'observed', 'committed', 'uncertain')),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(event_id, consuming_turn_id)
    );
    CREATE INDEX IF NOT EXISTS session_inbox_deliveries_turn
      ON session_inbox_deliveries(consuming_turn_id, status);
    CREATE TABLE IF NOT EXISTS agent_execution_sources (
      task_id TEXT NOT NULL REFERENCES agent_tasks(id) ON DELETE CASCADE,
      execution_id TEXT NOT NULL,
      parent_session_id TEXT NOT NULL,
      parent_turn_id TEXT NOT NULL,
      source_message_id TEXT NOT NULL,
      call_id TEXT,
      wake_epoch INTEGER NOT NULL DEFAULT 0,
      authorization_json TEXT NOT NULL,
      admitted_child_turn_ids_json TEXT NOT NULL DEFAULT '[]',
      revoked_reason TEXT,
      PRIMARY KEY(task_id, execution_id)
    );
    CREATE INDEX IF NOT EXISTS agent_execution_sources_parent
      ON agent_execution_sources(parent_session_id, parent_turn_id);
    ${AGENT_EXECUTION_SAMPLES_SQL}
    CREATE TABLE IF NOT EXISTS goal_sample_finality (
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      goal_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      usage_final INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(session_id, goal_id, request_id)
    );
    CREATE TABLE IF NOT EXISTS workflow_action_receipts (
      workflow_id TEXT NOT NULL REFERENCES stage_workflows(id) ON DELETE CASCADE,
      request_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('pause', 'resume', 'cancel')),
      state TEXT NOT NULL CHECK (state IN ('applying', 'settled', 'uncertain')),
      updated_at INTEGER NOT NULL,
      PRIMARY KEY(workflow_id, request_id)
    );
    CREATE TABLE IF NOT EXISTS wake_dispatches (
      dispatch_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('claiming', 'running', 'settled', 'aborted')),
      wake_epoch INTEGER NOT NULL,
      stop_epoch INTEGER NOT NULL,
      event_ids_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS wake_dispatches_single_live
      ON wake_dispatches(session_id) WHERE status IN ('claiming', 'running');
    CREATE TABLE IF NOT EXISTS agent_task_aliases (
      parent_session_id TEXT NOT NULL,
      name TEXT NOT NULL,
      task_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(parent_session_id, name)
    );
    CREATE INDEX IF NOT EXISTS agent_task_aliases_task
      ON agent_task_aliases(task_id);
    CREATE TABLE IF NOT EXISTS agent_execution_contracts (
      task_id TEXT NOT NULL,
      execution_id TEXT NOT NULL,
      context_mode TEXT,
      fidelity TEXT,
      output_schema_json TEXT,
      detail_ref TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY(task_id, execution_id)
    );
  `)
}

export function readSessionWakeState(database: Database.Database, sessionId: string): SessionWakeState {
  ensureSessionAsyncStateSchema(database)
  const row = database.prepare(`
    SELECT session_id AS sessionId, wake_epoch AS wakeEpoch, stop_epoch AS stopEpoch,
           revision, updated_at AS updatedAt
    FROM session_wake_state WHERE session_id = ?
  `).get(sessionId)
  if (!isRecord(row)) {
    return Object.freeze({ sessionId, wakeEpoch: 0, stopEpoch: 0, revision: 0, updatedAt: 0 })
  }
  if (
    row.sessionId !== sessionId
    || !isSafeNonNegativeInt(row.wakeEpoch)
    || !isSafeNonNegativeInt(row.stopEpoch)
    || !isSafeNonNegativeInt(row.revision)
    || !isSafeNonNegativeInt(row.updatedAt)
  ) {
    throw new Error('session_wake_state_storage_invalid')
  }
  return Object.freeze({
    sessionId,
    wakeEpoch: row.wakeEpoch,
    stopEpoch: row.stopEpoch,
    revision: row.revision,
    updatedAt: row.updatedAt,
  })
}

/**
 * Raises the session's durable stop fence even when no turn or queue item is
 * active. Pre-stop background work stays suppressed; future user work starts in
 * the advanced wakeEpoch.
 */
export function recordSessionStopFence(
  database: Database.Database,
  sessionId: string,
  now = Date.now(),
): SessionWakeState | null {
  return database.transaction(() => {
    if (!hasSessionsRow(database, sessionId)) return null
    ensureSessionAsyncStateSchema(database)
    const current = readSessionWakeState(database, sessionId)
    const nextEpoch = Math.max(current.wakeEpoch, current.stopEpoch) + 1
    const nextRevision = current.revision + 1
    database.prepare(`
      INSERT INTO session_wake_state (session_id, wake_epoch, stop_epoch, revision, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        wake_epoch = excluded.wake_epoch,
        stop_epoch = excluded.stop_epoch,
        revision = excluded.revision,
        updated_at = excluded.updated_at
    `).run(sessionId, nextEpoch, nextEpoch, nextRevision, now)
    return Object.freeze({
      sessionId,
      wakeEpoch: nextEpoch,
      stopEpoch: nextEpoch,
      revision: nextRevision,
      updatedAt: now,
    })
  }).immediate()
}

export function recordAllSessionsStopFence(
  database: Database.Database,
  now = Date.now(),
): void {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions'").get()) return
  database.transaction(() => {
    const rows = database.prepare('SELECT id FROM sessions').all() as Array<{ id?: unknown }>
    for (const row of rows) {
      if (isNonEmptyString(row.id)) recordSessionStopFence(database, row.id, now)
    }
  }).immediate()
}

export function appendSessionInboxEvent(
  database: Database.Database,
  input: SessionInboxEventInput,
): SessionInboxEventRecord | null {
  return database.transaction(() => {
    if (!hasSessionsRow(database, input.rootSessionId)) return null
    ensureSessionAsyncStateSchema(database)
    const payloadJson = JSON.stringify(input.payload ?? null)
    const payloadHash = createHash('sha256').update(payloadJson).digest('hex')
    const existing = database.prepare(`
      SELECT event_id AS eventId, root_session_id AS rootSessionId, recipient_session_id AS recipientSessionId,
             seq, producer_kind AS producerKind, producer_fact_id AS producerFactId,
             fact_version AS factVersion, kind, source_session_id AS sourceSessionId,
             source_turn_id AS sourceTurnId, source_message_id AS sourceMessageId,
             source_call_id AS sourceCallId, source_wake_epoch AS sourceWakeEpoch,
             payload_hash AS payloadHash, payload_json AS payloadJson, created_at AS createdAt
      FROM session_inbox_events
      WHERE recipient_session_id = ? AND producer_kind = ? AND producer_fact_id = ? AND fact_version = ? AND kind = ?
    `).get(
      input.recipientSessionId,
      input.producerKind,
      input.producerFactId,
      input.factVersion,
      input.kind,
    )
    if (isRecord(existing)) {
      if (existing.payloadHash !== payloadHash) {
        throw new Error('session_inbox_event_replay_diverged')
      }
      return decodeInboxEventRow(existing)
    }
    const maxRow = database.prepare(`
      SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM session_inbox_events WHERE recipient_session_id = ?
    `).get(input.recipientSessionId) as { maxSeq?: unknown } | undefined
    const seq = (typeof maxRow?.maxSeq === 'number' ? maxRow.maxSeq : 0) + 1
    const eventId = randomUUID()
    const createdAt = input.createdAt ?? Date.now()
    const sourceWakeEpoch = input.sourceWakeEpoch ?? 0
    database.prepare(`
      INSERT INTO session_inbox_events (
        event_id, root_session_id, recipient_session_id, seq,
        producer_kind, producer_fact_id, fact_version, kind,
        source_session_id, source_turn_id, source_message_id, source_call_id,
        source_wake_epoch, payload_hash, payload_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      eventId,
      input.rootSessionId,
      input.recipientSessionId,
      seq,
      input.producerKind,
      input.producerFactId,
      input.factVersion,
      input.kind,
      input.sourceSessionId,
      input.sourceTurnId ?? null,
      input.sourceMessageId ?? null,
      input.sourceCallId ?? null,
      sourceWakeEpoch,
      payloadHash,
      payloadJson,
      createdAt,
    )
    return Object.freeze({
      eventId,
      rootSessionId: input.rootSessionId,
      recipientSessionId: input.recipientSessionId,
      seq,
      producerKind: input.producerKind,
      producerFactId: input.producerFactId,
      factVersion: input.factVersion,
      kind: input.kind,
      sourceSessionId: input.sourceSessionId,
      ...(input.sourceTurnId ? { sourceTurnId: input.sourceTurnId } : {}),
      ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
      ...(input.sourceCallId ? { sourceCallId: input.sourceCallId } : {}),
      sourceWakeEpoch,
      payloadHash,
      payloadJson,
      createdAt,
    })
  }).immediate()
}

function decodeInboxEventRow(row: Record<string, unknown>): SessionInboxEventRecord {
  if (
    !isNonEmptyString(row.eventId)
    || !isNonEmptyString(row.rootSessionId)
    || !isNonEmptyString(row.recipientSessionId)
    || !isSafeNonNegativeInt(row.seq)
    || !['agent_task', 'stage_workflow', 'runtime_command', 'agent_message', 'managed_service'].includes(String(row.producerKind))
    || !isNonEmptyString(row.producerFactId)
    || !isSafeNonNegativeInt(row.factVersion)
    || !isNonEmptyString(row.kind)
    || !isNonEmptyString(row.sourceSessionId)
    || !isSafeNonNegativeInt(row.sourceWakeEpoch)
    || !isNonEmptyString(row.payloadHash)
    || typeof row.payloadJson !== 'string'
    || !isSafeNonNegativeInt(row.createdAt)
  ) {
    throw new Error('session_inbox_event_storage_invalid')
  }
  return Object.freeze({
    eventId: row.eventId,
    rootSessionId: row.rootSessionId,
    recipientSessionId: row.recipientSessionId,
    seq: row.seq,
    producerKind: row.producerKind as SessionInboxProducerKind,
    producerFactId: row.producerFactId,
    factVersion: row.factVersion,
    kind: row.kind,
    sourceSessionId: row.sourceSessionId,
    ...(isNonEmptyString(row.sourceTurnId) ? { sourceTurnId: row.sourceTurnId } : {}),
    ...(isNonEmptyString(row.sourceMessageId) ? { sourceMessageId: row.sourceMessageId } : {}),
    ...(isNonEmptyString(row.sourceCallId) ? { sourceCallId: row.sourceCallId } : {}),
    sourceWakeEpoch: row.sourceWakeEpoch,
    payloadHash: row.payloadHash,
    payloadJson: row.payloadJson,
    createdAt: row.createdAt,
  })
}

export function sessionInboxResultRef(event: SessionInboxEventRecord): string | undefined {
  try {
    const payload: unknown = JSON.parse(event.payloadJson)
    return isRecord(payload) && typeof payload.resultRef === 'string' ? payload.resultRef : undefined
  } catch { return undefined }
}

export function recordSessionInboxDeliveryState(
  database: Database.Database,
  input: Readonly<{
    recipientSessionId: string
    producerKind: SessionInboxProducerKind
    producerFactId: string
    factVersion?: number
    consumingTurnId: string
    status: SessionInboxDeliveryStatus
    now?: number
  }>,
): void {
  ensureSessionAsyncStateSchema(database)
  const rows = database.prepare(`
    SELECT event_id AS eventId FROM session_inbox_events
    WHERE recipient_session_id = ? AND producer_kind = ? AND producer_fact_id = ? AND (? IS NULL OR fact_version = ?)
  `).all(input.recipientSessionId, input.producerKind, input.producerFactId, input.factVersion ?? null, input.factVersion ?? null) as Array<{ eventId?: unknown }>
  const now = input.now ?? Date.now()
  const upsert = database.prepare(`
    INSERT INTO session_inbox_deliveries (event_id, consuming_turn_id, status, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(event_id, consuming_turn_id) DO UPDATE SET
      status = excluded.status,
      updated_at = excluded.updated_at
  `)
  for (const row of rows) {
    if (isNonEmptyString(row.eventId)) {
      upsert.run(row.eventId, input.consumingTurnId, input.status, now)
    }
  }
}

export function readCommittedConsumerTurnIds(
  database: Database.Database,
  recipientSessionId: string,
  producerKind: SessionInboxProducerKind,
  producerFactId: string,
  factVersion?: number,
): readonly string[] {
  ensureSessionAsyncStateSchema(database)
  const rows = database.prepare(`
    SELECT d.consuming_turn_id AS consumingTurnId
    FROM session_inbox_deliveries d
    INNER JOIN session_inbox_events e ON e.event_id = d.event_id
    WHERE e.recipient_session_id = ? AND e.producer_kind = ? AND e.producer_fact_id = ?
      AND d.status = 'committed' AND (? IS NULL OR e.fact_version = ?)
  `).all(recipientSessionId, producerKind, producerFactId, factVersion ?? null, factVersion ?? null) as Array<{ consumingTurnId?: unknown }>
  return Object.freeze(rows.flatMap((row) => isNonEmptyString(row.consumingTurnId) ? [row.consumingTurnId] : []))
}

export function upsertAgentExecutionSource(
  database: Database.Database,
  input: Readonly<{
    taskId: string
    executionId: string
    parentSessionId: string
    parentTurnId: string
    sourceMessageId: string
    callId?: string
    wakeEpoch?: number
    authorization: AgentTaskAuthorizationSource
  }>,
): void {
  ensureSessionAsyncStateSchema(database)
  database.prepare(`
    INSERT INTO agent_execution_sources (
      task_id, execution_id, parent_session_id, parent_turn_id,
      source_message_id, call_id, wake_epoch, authorization_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(task_id, execution_id) DO NOTHING
  `).run(
    input.taskId,
    input.executionId,
    input.parentSessionId,
    input.parentTurnId,
    input.sourceMessageId,
    input.callId ?? null,
    input.wakeEpoch ?? 0,
    JSON.stringify(input.authorization),
  )
}

export function readAgentExecutionSource(
  database: Database.Database,
  taskId: string,
  executionId: string,
): AgentExecutionSourceRecord | undefined {
  ensureSessionAsyncStateSchema(database)
  const row = database.prepare(`
    SELECT task_id AS taskId, execution_id AS executionId,
           parent_session_id AS parentSessionId, parent_turn_id AS parentTurnId,
           source_message_id AS sourceMessageId, call_id AS callId,
           wake_epoch AS wakeEpoch, authorization_json AS authorizationJson,
           admitted_child_turn_ids_json AS admittedChildTurnIdsJson,
           revoked_reason AS revokedReason
    FROM agent_execution_sources WHERE task_id = ? AND execution_id = ?
  `).get(taskId, executionId)
  return decodeExecutionSourceRow(row)
}

export function listAgentExecutionSourcesForTask(
  database: Database.Database,
  taskId: string,
  onUnreadable?: (error: unknown) => void,
): readonly AgentExecutionSourceRecord[] {
  ensureSessionAsyncStateSchema(database)
  const rows = database.prepare(`
    SELECT task_id AS taskId, execution_id AS executionId,
           parent_session_id AS parentSessionId, parent_turn_id AS parentTurnId,
           source_message_id AS sourceMessageId, call_id AS callId,
           wake_epoch AS wakeEpoch, authorization_json AS authorizationJson,
           admitted_child_turn_ids_json AS admittedChildTurnIdsJson,
           revoked_reason AS revokedReason
    FROM agent_execution_sources WHERE task_id = ?
  `).all(taskId)
  const records: AgentExecutionSourceRecord[] = []
  for (const row of rows) {
    try {
      const decoded = decodeExecutionSourceRow(row)
      if (decoded) records.push(decoded)
    } catch (error) {
      if (!onUnreadable) throw error
      onUnreadable(error)
    }
  }
  return Object.freeze(records)
}

function decodeExecutionSourceRow(row: unknown): AgentExecutionSourceRecord | undefined {
  if (row === undefined) return undefined
  if (
    !isRecord(row)
    || !isNonEmptyString(row.taskId)
    || !isNonEmptyString(row.executionId)
    || !isNonEmptyString(row.parentSessionId)
    || !isNonEmptyString(row.parentTurnId)
    || !isNonEmptyString(row.sourceMessageId)
    || !isSafeNonNegativeInt(row.wakeEpoch)
    || typeof row.authorizationJson !== 'string'
    || typeof row.admittedChildTurnIdsJson !== 'string'
  ) {
    throw new Error('agent_execution_source_storage_invalid')
  }
  const authorization: unknown = JSON.parse(row.authorizationJson)
  const childTurnIds: unknown = JSON.parse(row.admittedChildTurnIdsJson)
  if (
    !isAgentTaskAuthorizationSource(authorization)
    || !Array.isArray(childTurnIds)
    || childTurnIds.some((item) => !isNonEmptyString(item))
    || (row.revokedReason !== null && row.revokedReason !== undefined && !isNonEmptyString(row.revokedReason))
  ) {
    throw new Error('agent_execution_source_storage_invalid')
  }
  return Object.freeze({
    taskId: row.taskId,
    executionId: row.executionId,
    parentSessionId: row.parentSessionId,
    parentTurnId: row.parentTurnId,
    sourceMessageId: row.sourceMessageId,
    ...(isNonEmptyString(row.callId) ? { callId: row.callId } : {}),
    wakeEpoch: row.wakeEpoch,
    authorization,
    admittedChildTurnIds: Object.freeze([...childTurnIds]),
    ...(isNonEmptyString(row.revokedReason) ? { revokedReason: row.revokedReason } : {}),
  })
}

export function markAgentExecutionSourceRevoked(
  database: Database.Database,
  taskId: string,
  executionId: string,
  reason: string,
): void {
  ensureSessionAsyncStateSchema(database)
  database.prepare(`
    UPDATE agent_execution_sources SET revoked_reason = ? WHERE task_id = ? AND execution_id = ?
  `).run(reason, taskId, executionId)
}

export function clearAgentExecutionSourceRevocationIfRestored(
  database: Database.Database,
  parentSessionId: string,
  restoredTurnIds: ReadonlySet<string>,
  restoredMessageIds: ReadonlySet<string>,
): void {
  // Undo only clears existing revocations. Creating unrelated tables here
  // would change the schema cookie after the restored checkpoint was sealed.
  if (!database.prepare("SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'agent_execution_sources'").get()) return
  const rows = database.prepare(`
    SELECT task_id AS taskId, execution_id AS executionId,
           parent_turn_id AS parentTurnId, source_message_id AS sourceMessageId
    FROM agent_execution_sources
    WHERE parent_session_id = ? AND revoked_reason IS NOT NULL
  `).all(parentSessionId) as Array<{
    taskId?: unknown
    executionId?: unknown
    parentTurnId?: unknown
    sourceMessageId?: unknown
  }>
  const clear = database.prepare(`
    UPDATE agent_execution_sources SET revoked_reason = NULL WHERE task_id = ? AND execution_id = ?
  `)
  for (const row of rows) {
    if (
      isNonEmptyString(row.taskId)
      && isNonEmptyString(row.executionId)
      && isNonEmptyString(row.parentTurnId)
      && isNonEmptyString(row.sourceMessageId)
      && restoredTurnIds.has(row.parentTurnId)
      && restoredMessageIds.has(row.sourceMessageId)
    ) {
      clear.run(row.taskId, row.executionId)
    }
  }
}

export function recordAgentExecutionAdmittedChildTurns(
  database: Database.Database,
  taskId: string,
  executionId: string,
  childTurnIds: readonly string[],
): void {
  ensureSessionAsyncStateSchema(database)
  const existing = readAgentExecutionSource(database, taskId, executionId)
  if (!existing) return
  const merged = [...new Set([...existing.admittedChildTurnIds, ...childTurnIds.filter(isNonEmptyString)])]
  database.prepare(`
    UPDATE agent_execution_sources SET admitted_child_turn_ids_json = ? WHERE task_id = ? AND execution_id = ?
  `).run(JSON.stringify(merged), taskId, executionId)
}

export function recordAgentExecutionSampleFinality(
  database: Database.Database,
  input: Readonly<{
    taskId: string
    executionId: string
    requestId: string
    usageFinal?: boolean
    streamCompleted?: boolean
  }>,
): void {
  ensureSessionAsyncStateSchema(database)
  database.prepare(`
    INSERT INTO agent_execution_samples (task_id, execution_id, request_id, usage_final, stream_completed)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(task_id, execution_id, request_id) DO UPDATE SET
      usage_final = CASE
        WHEN excluded.usage_final = 1 THEN 1
        ELSE agent_execution_samples.usage_final
      END,
      stream_completed = CASE
        WHEN excluded.stream_completed = 1 THEN 1
        ELSE agent_execution_samples.stream_completed
      END
  `).run(
    input.taskId,
    input.executionId,
    input.requestId,
    input.usageFinal === true ? 1 : 0,
    input.streamCompleted === true ? 1 : 0,
  )
}

export function readAgentExecutionSampleFinalityMap(
  database: Database.Database,
  taskId: string,
  executionId: string,
): ReadonlyMap<string, { usageFinal: boolean; streamCompleted: boolean }> {
  ensureSessionAsyncStateSchema(database)
  const rows = database.prepare(`
    SELECT request_id AS requestId, usage_final AS usageFinal, stream_completed AS streamCompleted
    FROM agent_execution_samples WHERE task_id = ? AND execution_id = ?
  `).all(taskId, executionId) as Array<{ requestId?: unknown; usageFinal?: unknown; streamCompleted?: unknown }>
  const map = new Map<string, { usageFinal: boolean; streamCompleted: boolean }>()
  for (const row of rows) {
    if (isNonEmptyString(row.requestId)) {
      map.set(row.requestId, {
        usageFinal: row.usageFinal === 1,
        streamCompleted: row.streamCompleted === 1,
      })
    }
  }
  return map
}

export function recordGoalSampleUsageFinality(
  database: Database.Database,
  sessionId: string,
  goalId: string,
  requestId: string,
  usageFinal: boolean,
): void {
  if (!hasSessionsRow(database, sessionId)) return
  ensureSessionAsyncStateSchema(database)
  database.prepare(`
    INSERT INTO goal_sample_finality (session_id, goal_id, request_id, usage_final)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(session_id, goal_id, request_id) DO UPDATE SET
      usage_final = CASE
        WHEN excluded.usage_final = 1 THEN 1
        ELSE goal_sample_finality.usage_final
      END
  `).run(sessionId, goalId, requestId, usageFinal ? 1 : 0)
}

export function readGoalNonFinalRequestIds(
  database: Database.Database,
  sessionId: string,
  goalId: string,
): ReadonlySet<string> {
  ensureSessionAsyncStateSchema(database)
  const rows = database.prepare(`
    SELECT request_id AS requestId FROM goal_sample_finality
    WHERE session_id = ? AND goal_id = ? AND usage_final = 0
  `).all(sessionId, goalId) as Array<{ requestId?: unknown }>
  return new Set(rows.flatMap((row) => isNonEmptyString(row.requestId) ? [row.requestId] : []))
}

export function upsertWorkflowActionReceipt(
  database: Database.Database,
  input: Readonly<{
    workflowId: string
    requestId: string
    action: 'pause' | 'resume' | 'cancel'
    state: WorkflowActionReceiptState
    now?: number
  }>,
): void {
  ensureSessionAsyncStateSchema(database)
  database.prepare(`
    INSERT INTO workflow_action_receipts (workflow_id, request_id, action, state, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(workflow_id, request_id) DO UPDATE SET
      state = excluded.state,
      updated_at = excluded.updated_at
  `).run(input.workflowId, input.requestId, input.action, input.state, input.now ?? Date.now())
}

export function readWorkflowActionReceipt(
  database: Database.Database,
  workflowId: string,
  requestId: string,
): WorkflowActionReceiptRecord | undefined {
  ensureSessionAsyncStateSchema(database)
  const row = database.prepare(`
    SELECT workflow_id AS workflowId, request_id AS requestId, action, state, updated_at AS updatedAt
    FROM workflow_action_receipts WHERE workflow_id = ? AND request_id = ?
  `).get(workflowId, requestId)
  if (
    !isRecord(row)
    || row.workflowId !== workflowId
    || row.requestId !== requestId
    || !['pause', 'resume', 'cancel'].includes(String(row.action))
    || !['applying', 'settled', 'uncertain'].includes(String(row.state))
    || !isSafeNonNegativeInt(row.updatedAt)
  ) {
    return undefined
  }
  return Object.freeze({
    workflowId,
    requestId,
    action: row.action as 'pause' | 'resume' | 'cancel',
    state: row.state as WorkflowActionReceiptState,
    updatedAt: row.updatedAt,
  })
}

/** A mailbox idempotency key covers both ordinary messages and reports.
 * Check it across kinds without decoding any other message or attachment. */
export function readAgentMailboxReceipt(database: Database.Database, recipientSessionId: string, messageRef: string) {
  ensureSessionAsyncStateSchema(database)
  const row: unknown = database.prepare(`
    SELECT kind, payload_json AS payloadJson FROM session_inbox_events
    WHERE recipient_session_id = ? AND producer_kind = 'agent_message' AND producer_fact_id = ? AND fact_version = 1
  `).get(recipientSessionId, messageRef)
  if (isRecord(row) && typeof row.kind === 'string' && typeof row.payloadJson === 'string') {
    return { kind: row.kind, payloadJson: row.payloadJson }
  }
}

export function listSessionInboxEvents(
  database: Database.Database,
  recipientSessionId: string,
  afterSeq = 0,
  producer?: SessionInboxProducerKind,
): readonly SessionInboxEventRecord[] {
  ensureSessionAsyncStateSchema(database)
  const rows = database.prepare(`
    SELECT event_id AS eventId, root_session_id AS rootSessionId, recipient_session_id AS recipientSessionId,
           seq, producer_kind AS producerKind, producer_fact_id AS producerFactId,
           fact_version AS factVersion, kind, source_session_id AS sourceSessionId,
           source_turn_id AS sourceTurnId, source_message_id AS sourceMessageId,
           source_call_id AS sourceCallId, source_wake_epoch AS sourceWakeEpoch,
           payload_hash AS payloadHash, payload_json AS payloadJson, created_at AS createdAt
    FROM session_inbox_events
    WHERE recipient_session_id = ? AND seq > ? ${producer ? 'AND producer_kind = ?' : ''}
    ORDER BY seq ASC
  `).all(recipientSessionId, afterSeq, ...producer ? [producer] : [])
  const result: SessionInboxEventRecord[] = []
  for (const row of rows) {
    if (isRecord(row)) {
      try { result.push(decodeInboxEventRow(row)) } catch { /* Isolate corrupt rows. */ }
    }
  }
  return Object.freeze(result)
}

export function recordSessionInboxEventDeliveryById(
  database: Database.Database,
  eventId: string,
  consumingTurnId: string,
  status: SessionInboxDeliveryStatus,
  now = Date.now(),
): void {
  ensureSessionAsyncStateSchema(database)
  database.prepare(`
    INSERT INTO session_inbox_deliveries (event_id, consuming_turn_id, status, updated_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(event_id, consuming_turn_id) DO UPDATE SET
      status = excluded.status,
      updated_at = excluded.updated_at
  `).run(eventId, consumingTurnId, status, now)
}

export function readCommittedConsumerTurnIdsForEvent(
  database: Database.Database,
  eventId: string,
): readonly string[] {
  ensureSessionAsyncStateSchema(database)
  const rows = database.prepare(`
    SELECT consuming_turn_id AS consumingTurnId
    FROM session_inbox_deliveries
    WHERE event_id = ? AND status = 'committed'
  `).all(eventId) as Array<{ consumingTurnId?: unknown }>
  return Object.freeze(rows.flatMap((row) => isNonEmptyString(row.consumingTurnId) ? [row.consumingTurnId] : []))
}

export function tryClaimSessionWakeDispatch(
  database: Database.Database,
  input: Readonly<{
    dispatchId: string
    sessionId: string
    eventIds: readonly string[]
    now?: number
  }>,
): { claimed: true; wakeEpoch: number; stopEpoch: number } | { claimed: false } {
  return database.transaction(() => {
    if (!hasSessionsRow(database, input.sessionId)) return { claimed: false as const }
    ensureSessionAsyncStateSchema(database)
    const existing = database.prepare(`
      SELECT dispatch_id FROM wake_dispatches
      WHERE session_id = ? AND status IN ('claiming', 'running')
    `).get(input.sessionId)
    if (existing) return { claimed: false as const }
    const wakeState = readSessionWakeState(database, input.sessionId)
    const now = input.now ?? Date.now()
    database.prepare(`
      INSERT INTO wake_dispatches (
        dispatch_id, session_id, status, wake_epoch, stop_epoch, event_ids_json, created_at, updated_at
      ) VALUES (?, ?, 'claiming', ?, ?, ?, ?, ?)
    `).run(
      input.dispatchId,
      input.sessionId,
      wakeState.wakeEpoch,
      wakeState.stopEpoch,
      JSON.stringify(input.eventIds),
      now,
      now,
    )
    database.prepare(`
      INSERT INTO session_wake_state (session_id, wake_epoch, stop_epoch, revision, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        revision = session_wake_state.revision + 1,
        updated_at = excluded.updated_at
    `).run(input.sessionId, wakeState.wakeEpoch, wakeState.stopEpoch, wakeState.revision + 1, now)
    return { claimed: true as const, wakeEpoch: wakeState.wakeEpoch, stopEpoch: wakeState.stopEpoch }
  }).immediate()
}

export function settleSessionWakeDispatch(
  database: Database.Database,
  dispatchId: string,
  status: 'running' | 'settled' | 'aborted',
  now = Date.now(),
): void {
  ensureSessionAsyncStateSchema(database)
  database.prepare(`
    UPDATE wake_dispatches SET status = ?, updated_at = ? WHERE dispatch_id = ?
  `).run(status, now, dispatchId)
}

export function recoverLiveSessionWakeDispatches(
  database: Database.Database,
  now = Date.now(),
): void {
  ensureSessionAsyncStateSchema(database)
  database.prepare(`
    UPDATE wake_dispatches SET status = 'aborted', updated_at = ?
    WHERE status IN ('claiming', 'running')
  `).run(now)
}

export function hasActiveSessionComposerDraft(
  database: Database.Database,
  sessionId: string,
): boolean {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'chat_composer_drafts'").get()) {
    return false
  }
  const rows = database.prepare(`
    SELECT document_json AS json FROM chat_composer_drafts WHERE session_id = ? AND scope = 'main'
  `).all(sessionId) as Array<{ json?: unknown }>
  for (const row of rows) {
    if (typeof row.json !== 'string') continue
    try {
      const parsed: unknown = JSON.parse(row.json)
      if (!isRecord(parsed) || !isRecord(parsed.body)) continue
      const text = typeof parsed.body.text === 'string' ? parsed.body.text.trim() : ''
      const attachments = Array.isArray(parsed.body.attachments) ? parsed.body.attachments.length : 0
      const quotes = Array.isArray(parsed.body.quotes) ? parsed.body.quotes.length : 0
      const hasEdit = parsed.edit !== undefined && parsed.edit !== null
      // If submission already covers the exact current textRevision and attachments/quotes, it is being sent, not an unsubmitted draft.
      if (isRecord(parsed.submission) && parsed.submission.textRevision === parsed.textRevision && !hasEdit) {
        continue
      }
      if (text.length > 0 || attachments > 0 || quotes > 0 || hasEdit) return true
    } catch {
      continue
    }
  }
  return false
}

export function registerAgentTaskAlias(
  database: Database.Database,
  parentSessionId: string,
  name: string,
  taskId: string,
  now = Date.now(),
): { ok: true } | { ok: false; existingTaskId: string } {
  ensureSessionAsyncStateSchema(database)
  return database.transaction(() => {
    const existing = database.prepare(`
      SELECT task_id AS taskId FROM agent_task_aliases WHERE parent_session_id = ? AND name = ?
    `).get(parentSessionId, name) as { taskId?: unknown } | undefined
    if (isNonEmptyString(existing?.taskId)) {
      return existing.taskId === taskId ? { ok: true as const } : { ok: false as const, existingTaskId: existing.taskId }
    }
    database.prepare(`
      INSERT INTO agent_task_aliases (parent_session_id, name, task_id, created_at)
      VALUES (?, ?, ?, ?)
    `).run(parentSessionId, name, taskId, now)
    return { ok: true as const }
  }).immediate()
}

export function findAgentTaskIdByAlias(
  database: Database.Database,
  parentSessionId: string,
  name: string,
): string | undefined {
  ensureSessionAsyncStateSchema(database)
  const row = database.prepare(`
    SELECT task_id AS taskId FROM agent_task_aliases WHERE parent_session_id = ? AND name = ?
  `).get(parentSessionId, name) as { taskId?: unknown } | undefined
  return isNonEmptyString(row?.taskId) ? row.taskId : undefined
}

export function findAgentTaskAliasByTaskId(
  database: Database.Database,
  taskId: string,
): string | undefined {
  ensureSessionAsyncStateSchema(database)
  const row = database.prepare(`
    SELECT name FROM agent_task_aliases WHERE task_id = ? LIMIT 1
  `).get(taskId) as { name?: unknown } | undefined
  return isNonEmptyString(row?.name) ? row.name : undefined
}

export interface AgentExecutionContractRecord {
  readonly taskId: string
  readonly executionId: string
  readonly contextMode?: 'fresh' | 'fork' | 'portable'
  readonly fidelity?: 'fresh' | 'native_prefix' | 'portable' | 'configured_handoff'
  readonly outputSchemaJson?: string
  readonly detailRef?: string
}

export function upsertAgentExecutionContract(
  database: Database.Database,
  input: AgentExecutionContractRecord & { readonly now?: number },
): void {
  ensureSessionAsyncStateSchema(database)
  database.prepare(`
    INSERT INTO agent_execution_contracts (
      task_id, execution_id, context_mode, fidelity, output_schema_json, detail_ref, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(task_id, execution_id) DO UPDATE SET
      context_mode = COALESCE(excluded.context_mode, agent_execution_contracts.context_mode),
      fidelity = COALESCE(excluded.fidelity, agent_execution_contracts.fidelity),
      output_schema_json = COALESCE(excluded.output_schema_json, agent_execution_contracts.output_schema_json),
      detail_ref = COALESCE(excluded.detail_ref, agent_execution_contracts.detail_ref)
  `).run(
    input.taskId,
    input.executionId,
    input.contextMode ?? null,
    input.fidelity ?? null,
    input.outputSchemaJson ?? null,
    input.detailRef ?? null,
    input.now ?? Date.now(),
  )
}

export function readAgentExecutionContract(
  database: Database.Database,
  taskId: string,
  executionId: string,
): AgentExecutionContractRecord | undefined {
  ensureSessionAsyncStateSchema(database)
  const row = database.prepare(`
    SELECT task_id AS taskId, execution_id AS executionId, context_mode AS contextMode,
           fidelity, output_schema_json AS outputSchemaJson, detail_ref AS detailRef
    FROM agent_execution_contracts WHERE task_id = ? AND execution_id = ?
  `).get(taskId, executionId)
  if (!isRecord(row) || row.taskId !== taskId || row.executionId !== executionId) return undefined
  return Object.freeze({
    taskId,
    executionId,
    ...(row.contextMode === 'fresh' || row.contextMode === 'fork' || row.contextMode === 'portable'
      ? { contextMode: row.contextMode }
      : {}),
    ...(row.fidelity === 'fresh' || row.fidelity === 'native_prefix' || row.fidelity === 'portable' || row.fidelity === 'configured_handoff'
      ? { fidelity: row.fidelity }
      : {}),
    ...(isNonEmptyString(row.outputSchemaJson) ? { outputSchemaJson: row.outputSchemaJson } : {}),
    ...(isNonEmptyString(row.detailRef) ? { detailRef: row.detailRef } : {}),
  })
}
