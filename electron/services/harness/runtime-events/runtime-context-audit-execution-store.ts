// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { getDb } from '../../persistence/database/app-database'
import {
  RUNTIME_CONTEXT_AUDIT_EXECUTION_HISTORY_VERSION,
  normalizeRuntimeContextAuditExecutionHistoryLimit,
  normalizeRuntimeContextAuditExecutionHistoryTimestamp,
  parseRuntimeContextAuditExecutionHistoryEntries,
  parseRuntimeContextAuditExecutionRecord,
  parseRuntimeContextAuditExecutionRecordJson,
  resolveRuntimeContextAuditExecutionHistoryRuntimeEventRefs,
  type RuntimeContextAuditExecutionHistoryEntry,
} from '@shared/runtime/runtimeContextAuditExecutionHistory'
import {
  getRuntimeContextAuditExecutionHistoryScopeIdentityParts,
  normalizeRuntimeContextAuditExecutionRecordRuntimeEventRefs,
  parseRuntimeContextAuditExecutionRuntimeEventRefsJson,
  requireRuntimeContextAuditExecutionHistoryScope,
  type RuntimeContextAuditExecutionHistoryRuntimeEventRef,
  type RuntimeContextAuditExecutionHistoryScope,
  type RuntimeContextAuditExecutionRecord,
} from '@shared/runtime/runtimeContextAudit'
import {
  parseRuntimeContextAuditExecutionHistoryProducerIdForScope,
  type RuntimeContextAuditExecutionHistoryProducerId,
} from '@shared/runtime/runtimeContextAuditProducers'

type RuntimeContextAuditExecutionHistoryRow = {
  id: string
  version: number
  scope_kind: string
  workspace_path?: string | null
  document_path?: string | null
  plan_id?: string | null
  session_id?: string | null
  created_at: string
  record_json: string
  runtime_event_refs_json?: string | null
  producer_id?: string | null
}

type RuntimeEventLineageRow = {
  id?: string | null
  session_id?: string | null
}

const LEGACY_HISTORY_KEY_UNUSED = 'legacy-history-key-unused'

export interface RuntimeContextAuditExecutionHistoryListInput {
  scope: RuntimeContextAuditExecutionHistoryScope
  limit?: number
}

export interface RuntimeContextAuditExecutionHistoryAppendInput extends RuntimeContextAuditExecutionHistoryListInput {
  record: RuntimeContextAuditExecutionRecord
  producerId?: RuntimeContextAuditExecutionHistoryProducerId
  runtimeEventRefs?: RuntimeContextAuditExecutionHistoryRuntimeEventRef[]
  now?: Date | number | string
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function filterRuntimeEventRefsByCentralLedger(
  database: Database.Database,
  scope: RuntimeContextAuditExecutionHistoryScope,
  refs: RuntimeContextAuditExecutionHistoryRuntimeEventRef[],
): RuntimeContextAuditExecutionHistoryRuntimeEventRef[] {
  if (refs.length === 0) {
    return []
  }
  let statement: Database.Statement<[string], RuntimeEventLineageRow>
  try {
    statement = database.prepare(`
      SELECT id, session_id
      FROM runtime_events
      WHERE id = ?
      LIMIT 1
    `) as Database.Statement<[string], RuntimeEventLineageRow>
  } catch {
    return []
  }
  const sessionId = optionalString(scope.sessionId)
  return refs.filter((ref) => {
    try {
      const row = statement.get(ref.eventId)
      if (!row?.id) {
        return false
      }
      if (sessionId) {
        return (row.session_id ?? null) === sessionId
      }
      return true
    } catch {
      return false
    }
  })
}

function resolveRuntimeEventRefs(
  database: Database.Database,
  input: RuntimeContextAuditExecutionHistoryAppendInput,
) {
  const refs = resolveRuntimeContextAuditExecutionHistoryRuntimeEventRefs({
    record: input.record,
    explicitRefs: input.runtimeEventRefs,
    producerId: input.producerId,
    scopeKind: input.scope.kind,
  })
  return filterRuntimeEventRefsByCentralLedger(
    database,
    requireRuntimeContextAuditExecutionHistoryScope(input.scope),
    refs,
  )
}

function mapRow(
  database: Database.Database,
  row: RuntimeContextAuditExecutionHistoryRow,
): RuntimeContextAuditExecutionHistoryEntry | null {
  const scope = requireRuntimeContextAuditExecutionHistoryScope({
    kind: row.scope_kind as RuntimeContextAuditExecutionHistoryScope['kind'],
    workspacePath: row.workspace_path,
    documentPath: row.document_path,
    planId: row.plan_id,
    sessionId: row.session_id,
  })
  const record = parseRuntimeContextAuditExecutionRecordJson(row.record_json)
  const runtimeEventRefs = filterRuntimeEventRefsByCentralLedger(
    database,
    scope,
    parseRuntimeContextAuditExecutionRuntimeEventRefsJson(row.runtime_event_refs_json),
  )
  const producerId = parseRuntimeContextAuditExecutionHistoryProducerIdForScope(
    row.producer_id,
    scope.kind,
  )
  if (!record) {
    return null
  }
  return parseRuntimeContextAuditExecutionHistoryEntries([{
    id: row.id,
    version: row.version,
    scope,
    createdAt: row.created_at,
    ...(producerId ? { producerId } : {}),
    ...(runtimeEventRefs.length > 0 ? { runtimeEventRefs } : {}),
    record,
  }])[0] ?? null
}

export function ensureRuntimeContextAuditExecutionHistorySchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS runtime_context_audit_execution_history (
      id TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      history_key TEXT NOT NULL,
      scope_kind TEXT NOT NULL,
      workspace_path TEXT,
      document_path TEXT,
      plan_id TEXT,
      session_id TEXT,
      created_at TEXT NOT NULL,
      record_json TEXT NOT NULL,
      runtime_event_refs_json TEXT,
      producer_id TEXT
    );

    DROP INDEX IF EXISTS idx_runtime_context_audit_execution_history_key;

    CREATE INDEX IF NOT EXISTS idx_runtime_context_audit_execution_history_scope
      ON runtime_context_audit_execution_history(scope_kind, workspace_path, document_path, plan_id, session_id, created_at DESC);
  `)
  const columns = database
    .prepare('PRAGMA table_info(runtime_context_audit_execution_history)')
    .all() as Array<{ name?: string }>
  if (!columns.some((column) => column.name === 'runtime_event_refs_json')) {
    database.exec(`
      ALTER TABLE runtime_context_audit_execution_history
      ADD COLUMN runtime_event_refs_json TEXT;
    `)
  }
  if (!columns.some((column) => column.name === 'producer_id')) {
    database.exec(`
      ALTER TABLE runtime_context_audit_execution_history
      ADD COLUMN producer_id TEXT;
    `)
  }
}

export function createRuntimeContextAuditExecutionHistoryStore(database: Database.Database) {
  ensureRuntimeContextAuditExecutionHistorySchema(database)

  function list(input: RuntimeContextAuditExecutionHistoryListInput): RuntimeContextAuditExecutionHistoryEntry[] {
    const scope = requireRuntimeContextAuditExecutionHistoryScope(input.scope)
    const rows = database
      .prepare(`
        SELECT id, version, scope_kind, workspace_path, document_path,
               plan_id, session_id, created_at, record_json, runtime_event_refs_json, producer_id
        FROM runtime_context_audit_execution_history
        WHERE scope_kind = ?
          AND workspace_path IS ?
          AND document_path IS ?
          AND plan_id IS ?
          AND session_id IS ?
        ORDER BY created_at DESC
        LIMIT ?
      `)
      .all(
        ...getRuntimeContextAuditExecutionHistoryScopeIdentityParts(scope),
        normalizeRuntimeContextAuditExecutionHistoryLimit(input.limit),
      ) as RuntimeContextAuditExecutionHistoryRow[]
    return rows.map((row) => mapRow(database, row)).filter((entry): entry is RuntimeContextAuditExecutionHistoryEntry => !!entry)
  }

  function append(input: RuntimeContextAuditExecutionHistoryAppendInput): RuntimeContextAuditExecutionHistoryEntry[] {
    const scope = requireRuntimeContextAuditExecutionHistoryScope(input.scope)
    const record = parseRuntimeContextAuditExecutionRecord(input.record)
    if (!record) {
      throw new Error('Invalid runtime context audit execution record')
    }
    const scopeIdentityParts = getRuntimeContextAuditExecutionHistoryScopeIdentityParts(scope)
    const createdAt = normalizeRuntimeContextAuditExecutionHistoryTimestamp(input.now ?? record.generatedAt)
    const id = `runtime-context-audit-history:${record.id}:${createdAt}`
    const producerId = parseRuntimeContextAuditExecutionHistoryProducerIdForScope(
      input.producerId,
      scope.kind,
    )
    const runtimeEventRefs = resolveRuntimeEventRefs(database, input)
    const normalizedRecord = normalizeRuntimeContextAuditExecutionRecordRuntimeEventRefs(record, runtimeEventRefs)
    database
      .prepare(`
        INSERT INTO runtime_context_audit_execution_history
          (id, version, history_key, scope_kind, workspace_path, document_path,
           plan_id, session_id, created_at, record_json, runtime_event_refs_json, producer_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          version = excluded.version,
          history_key = excluded.history_key,
          scope_kind = excluded.scope_kind,
          workspace_path = excluded.workspace_path,
          document_path = excluded.document_path,
          plan_id = excluded.plan_id,
          session_id = excluded.session_id,
          created_at = excluded.created_at,
          record_json = excluded.record_json,
          runtime_event_refs_json = excluded.runtime_event_refs_json,
          producer_id = excluded.producer_id
      `)
      .run(
        id,
        RUNTIME_CONTEXT_AUDIT_EXECUTION_HISTORY_VERSION,
        LEGACY_HISTORY_KEY_UNUSED,
        ...scopeIdentityParts,
        createdAt,
        JSON.stringify(normalizedRecord),
        runtimeEventRefs.length > 0 ? JSON.stringify(runtimeEventRefs) : null,
        producerId ?? null,
      )

    const limit = normalizeRuntimeContextAuditExecutionHistoryLimit(input.limit)
    database
      .prepare(`
        DELETE FROM runtime_context_audit_execution_history
        WHERE scope_kind = ?
          AND workspace_path IS ?
          AND document_path IS ?
          AND plan_id IS ?
          AND session_id IS ?
          AND id NOT IN (
            SELECT id
            FROM runtime_context_audit_execution_history
            WHERE scope_kind = ?
              AND workspace_path IS ?
              AND document_path IS ?
              AND plan_id IS ?
              AND session_id IS ?
            ORDER BY created_at DESC
            LIMIT ?
          )
      `)
      .run(...scopeIdentityParts, ...scopeIdentityParts, limit)

    return list({ scope, limit })
  }

  return {
    list,
    append,
  }
}

let singleton: ReturnType<typeof createRuntimeContextAuditExecutionHistoryStore> | null = null

export function getRuntimeContextAuditExecutionHistoryStore() {
  if (!singleton) {
    singleton = createRuntimeContextAuditExecutionHistoryStore(getDb())
  }
  return singleton
}
