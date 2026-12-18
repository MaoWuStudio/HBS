// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { getDb, type DbMessage } from '../../persistence/database/app-database'
import {
  RUNTIME_TRACE_SCHEMA_VERSION,
  type RuntimeTraceEvent,
  type RuntimeTraceSnapshot,
  type RuntimeTraceTarget,
} from '@shared/runtime/runtimeTrace'

export type RuntimeTraceSnapshotSyncReasonCode =
  | 'not_system_diagnostic'
  | 'missing_runtime_trace_snapshot'

export type RuntimeTraceSnapshotSyncResult =
  | {
    ok: true
    status: 'mirrored'
    traceId: string
    eventCount: number
    runtimeEventDraftCount: number
  }
  | {
    ok: true
    status: 'ignored'
    reasonCode: RuntimeTraceSnapshotSyncReasonCode
  }

export interface RuntimeTraceSnapshotReadbackSummary {
  schemaVersion: 1
  source: 'persisted-system-diagnostic'
  sessionId: string
  messageId: string
  traceId: string
  target: RuntimeTraceSnapshot['target']
  createdAt: string
  completedAt?: string
  eventCount: number
  runtimeEventDraftCount: number
  eventKinds: string[]
  eventPhases: string[]
}

type RuntimeTraceSnapshotRow = {
  session_id: string
  message_id: string
  trace_id: string
  created_at: number
  completed_at: number | null
  event_count: number
  runtime_event_draft_count: number
  summary_json: string
}

const RUNTIME_TRACE_TARGETS = new Set<RuntimeTraceTarget>([
  'global-health',
  'chat-preflight',
  'chat-request',
  'capability-execution',
  'session-request',
])

interface RuntimeTraceSnapshotStatement {
  run(...args: unknown[]): unknown
  all(...args: unknown[]): unknown[]
}

interface RuntimeTraceSnapshotDatabase {
  exec(sql: string): unknown
  prepare(sql: string): RuntimeTraceSnapshotStatement
}

export function ensureRuntimeTraceSnapshotSchema(database: RuntimeTraceSnapshotDatabase): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS runtime_trace_snapshot_readbacks (
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      trace_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      completed_at INTEGER,
      event_count INTEGER NOT NULL,
      runtime_event_draft_count INTEGER NOT NULL,
      summary_json TEXT NOT NULL,
      PRIMARY KEY (session_id, message_id),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_runtime_trace_snapshot_readbacks_trace
      ON runtime_trace_snapshot_readbacks(trace_id);

    CREATE INDEX IF NOT EXISTS idx_runtime_trace_snapshot_readbacks_created
      ON runtime_trace_snapshot_readbacks(session_id, created_at DESC);
  `)
}

export function createRuntimeTraceSnapshotStore(database: RuntimeTraceSnapshotDatabase) {
  ensureRuntimeTraceSnapshotSchema(database)

  function syncRuntimeTraceSnapshotMessage(row: DbMessage): RuntimeTraceSnapshotSyncResult {
    const sessionId = normalizeRequiredString(row.sessionId)
    const messageId = normalizeRequiredString(row.id)
    if (row.role !== 'system') {
      return ignored('not_system_diagnostic')
    }
    if (!sessionId || !messageId) {
      return ignored('missing_runtime_trace_snapshot')
    }
    const snapshot = readRuntimeTraceSnapshotFromMetadata(row.metadata)
    if (!snapshot) {
      return ignored('missing_runtime_trace_snapshot')
    }
    const summary = createRuntimeTraceSnapshotReadbackSummary({
      sessionId,
      messageId,
      snapshot,
    })
    database
      .prepare(`
        INSERT INTO runtime_trace_snapshot_readbacks
          (session_id, message_id, trace_id, created_at, completed_at, event_count, runtime_event_draft_count, summary_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, message_id) DO UPDATE SET
          trace_id = excluded.trace_id,
          created_at = excluded.created_at,
          completed_at = excluded.completed_at,
          event_count = excluded.event_count,
          runtime_event_draft_count = excluded.runtime_event_draft_count,
          summary_json = excluded.summary_json
      `)
      .run(
        sessionId,
        messageId,
        summary.traceId,
        timestampMs(summary.createdAt),
        summary.completedAt ? timestampMs(summary.completedAt) : null,
        summary.eventCount,
        summary.runtimeEventDraftCount,
        JSON.stringify(summary),
      )
    return {
      ok: true,
      status: 'mirrored',
      traceId: summary.traceId,
      eventCount: summary.eventCount,
      runtimeEventDraftCount: summary.runtimeEventDraftCount,
    }
  }

  function listRuntimeTraceSnapshotSummaries(sessionId: string | null | undefined): RuntimeTraceSnapshotReadbackSummary[] {
    const normalizedSessionId = normalizeRequiredString(sessionId)
    if (!normalizedSessionId) {
      return []
    }
    const rows = database
      .prepare(`
        SELECT session_id, message_id, trace_id, created_at, completed_at, event_count, runtime_event_draft_count, summary_json
        FROM runtime_trace_snapshot_readbacks
        WHERE session_id = ?
        ORDER BY created_at DESC, message_id DESC
      `)
      .all(normalizedSessionId) as RuntimeTraceSnapshotRow[]
    return rows
      .map((row) => parseRuntimeTraceSnapshotSummary(row.summary_json))
      .filter((item): item is RuntimeTraceSnapshotReadbackSummary => item !== null)
  }

  return {
    syncRuntimeTraceSnapshotMessage,
    listRuntimeTraceSnapshotSummaries,
  }
}

let singleton: ReturnType<typeof createRuntimeTraceSnapshotStore> | null = null

export function getRuntimeTraceSnapshotStore() {
  if (!singleton) {
    singleton = createRuntimeTraceSnapshotStore(getDb())
  }
  return singleton
}

function createRuntimeTraceSnapshotReadbackSummary(input: {
  sessionId: string
  messageId: string
  snapshot: RuntimeTraceSnapshot
}): RuntimeTraceSnapshotReadbackSummary {
  const events = Array.isArray(input.snapshot.events) ? input.snapshot.events : []
  return {
    schemaVersion: 1,
    source: 'persisted-system-diagnostic',
    sessionId: input.sessionId,
    messageId: input.messageId,
    traceId: input.snapshot.traceId,
    target: input.snapshot.target,
    createdAt: normalizeTimestamp(input.snapshot.createdAt),
    ...(normalizeOptionalTimestamp(input.snapshot.completedAt)
      ? { completedAt: normalizeOptionalTimestamp(input.snapshot.completedAt) }
      : {}),
    eventCount: events.length,
    runtimeEventDraftCount: events.filter(hasRuntimeEventDraftCarrier).length,
    eventKinds: uniqueStrings(events.map((event) => event.kind).filter(isSafeToken)),
    eventPhases: uniqueStrings(events.map((event) => event.phase).filter(isSafeToken)),
  }
}

function parseRuntimeTraceSnapshotSummary(value: string | null | undefined): RuntimeTraceSnapshotReadbackSummary | null {
  if (!value) {
    return null
  }
  try {
    const parsed = JSON.parse(value) as unknown
    if (!isRecord(parsed) || parsed.schemaVersion !== 1 || parsed.source !== 'persisted-system-diagnostic') {
      return null
    }
    if (
      typeof parsed.sessionId !== 'string'
      || typeof parsed.messageId !== 'string'
      || typeof parsed.traceId !== 'string'
      || typeof parsed.target !== 'string'
      || typeof parsed.createdAt !== 'string'
      || typeof parsed.eventCount !== 'number'
      || typeof parsed.runtimeEventDraftCount !== 'number'
      || !Array.isArray(parsed.eventKinds)
      || !Array.isArray(parsed.eventPhases)
    ) {
      return null
    }
    return {
      schemaVersion: 1,
      source: 'persisted-system-diagnostic',
      sessionId: parsed.sessionId,
      messageId: parsed.messageId,
      traceId: parsed.traceId,
      target: parsed.target as RuntimeTraceSnapshot['target'],
      createdAt: normalizeTimestamp(parsed.createdAt),
      ...(normalizeOptionalTimestamp(parsed.completedAt)
        ? { completedAt: normalizeOptionalTimestamp(parsed.completedAt) }
        : {}),
      eventCount: Math.max(0, Math.trunc(parsed.eventCount)),
      runtimeEventDraftCount: Math.max(0, Math.trunc(parsed.runtimeEventDraftCount)),
      eventKinds: parsed.eventKinds.filter(isSafeToken),
      eventPhases: parsed.eventPhases.filter(isSafeToken),
    }
  } catch {
    return null
  }
}

function readRuntimeTraceSnapshotFromMetadata(value: string | null | undefined): RuntimeTraceSnapshot | null {
  if (!value) {
    return null
  }
  try {
    const metadata = JSON.parse(value) as unknown
    if (!isRecord(metadata)) {
      return null
    }
    const snapshot = metadata.runtimeTraceSnapshot
    if (!isRecord(snapshot)) {
      return null
    }
    if (
      snapshot.schemaVersion !== RUNTIME_TRACE_SCHEMA_VERSION
      || typeof snapshot.traceId !== 'string'
      || !isRuntimeTraceTarget(snapshot.target)
      || typeof snapshot.createdAt !== 'string'
      || !Array.isArray(snapshot.events)
    ) {
      return null
    }
    return snapshot as unknown as RuntimeTraceSnapshot
  } catch {
    return null
  }
}

function isRuntimeTraceTarget(value: unknown): value is RuntimeTraceTarget {
  return typeof value === 'string' && RUNTIME_TRACE_TARGETS.has(value as RuntimeTraceTarget)
}

function hasRuntimeEventDraftCarrier(event: RuntimeTraceEvent): boolean {
  return isRecord(event.data) && isRecord(event.data.runtimeEventDraft)
}

function ignored(reasonCode: RuntimeTraceSnapshotSyncReasonCode): RuntimeTraceSnapshotSyncResult {
  return {
    ok: true,
    status: 'ignored',
    reasonCode,
  }
}

function normalizeRequiredString(value: unknown): string {
  if (typeof value !== 'string') {
    return ''
  }
  return value.trim()
}

function normalizeTimestamp(value: unknown): string {
  const parsed = typeof value === 'string' ? new Date(value) : null
  if (parsed && Number.isFinite(parsed.getTime())) {
    return parsed.toISOString()
  }
  return new Date(0).toISOString()
}

function normalizeOptionalTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined
  }
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined
}

function timestampMs(value: string): number {
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : 0
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isSafeToken(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z0-9_.:-]+$/i.test(value) && value.length <= 128
}

function uniqueStrings(values: readonly string[]): string[] {
  return [...new Set(values)]
}
