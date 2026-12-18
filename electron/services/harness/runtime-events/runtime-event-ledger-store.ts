// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'crypto'
import type Database from 'better-sqlite3'
import { getDb, getMessages, type DbMessage } from '../../persistence/database/app-database'
import type { RuntimeEventCarrierMessage } from '@shared/runtime/runtimeEventCarrier'
import {
  RUNTIME_EVENT_DRAFT_SCHEMA_VERSION,
  type RuntimeEventDraft,
  type RuntimeEventRef,
} from '@shared/runtime/runtimeEventEnvelope'
import {
  RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION,
  type RuntimeEventLedgerAppendResult,
  type RuntimeEventLedgerDenial,
  type RuntimeEventLedgerDenialListInput,
  type RuntimeEventLedgerDenialListResult,
  type RuntimeEventLedgerGetEventInput,
  type RuntimeEventLedgerGetEventResult,
  type RuntimeEventLedgerListInput,
  type RuntimeEventLedgerListResult,
  type RuntimeEventLedgerSkippedReason,
  type RuntimeEventLedgerSkippedRow,
  type RuntimeEventLedgerSyncInput,
  type RuntimeEventLedgerSyncResult,
  type RuntimeStorageLineageListInput,
  type RuntimeStorageLineageListResult,
} from '@shared/runtime/runtimeEventLedger'
import {
  RUNTIME_PUBLIC_NPMJS_RELEASE_GOVERNANCE_ACTION_SCHEMA_VERSION,
  RUNTIME_PUBLIC_NPMJS_RELEASE_GOVERNANCE_DECISION_SCHEMA_VERSION,
  RUNTIME_PUBLIC_NPMJS_REVOCATION_OPERATION_ACTION_SCHEMA_VERSION,
  RUNTIME_PUBLIC_NPMJS_REVOCATION_OPERATION_DECISION_SCHEMA_VERSION,
  RUNTIME_RECOVERY_CARD_ACTION_SCHEMA_VERSION,
  RUNTIME_RECOVERY_CARD_EXECUTION_DECISION_SCHEMA_VERSION,
  type RuntimePublicNpmjsReleaseGovernanceActionInput,
  type RuntimePublicNpmjsReleaseGovernanceActionReasonCode,
  type RuntimePublicNpmjsReleaseGovernanceActionResult,
  type RuntimePublicNpmjsReleaseGovernanceActionStatus,
  type RuntimePublicNpmjsReleaseGovernanceDecisionBehavior,
  type RuntimePublicNpmjsReleaseGovernanceDecisionInput,
  type RuntimePublicNpmjsReleaseGovernanceDecisionReasonCode,
  type RuntimePublicNpmjsReleaseGovernanceDecisionResult,
  type RuntimePublicNpmjsReleaseGovernanceDecisionStatus,
  type RuntimePublicNpmjsRevocationOperation,
  type RuntimePublicNpmjsRevocationOperationActionInput,
  type RuntimePublicNpmjsRevocationOperationActionReasonCode,
  type RuntimePublicNpmjsRevocationOperationActionResult,
  type RuntimePublicNpmjsRevocationOperationActionStatus,
  type RuntimePublicNpmjsRevocationOperationDecisionBehavior,
  type RuntimePublicNpmjsRevocationOperationDecisionInput,
  type RuntimePublicNpmjsRevocationOperationDecisionReasonCode,
  type RuntimePublicNpmjsRevocationOperationDecisionResult,
  type RuntimePublicNpmjsRevocationOperationDecisionStatus,
  type RuntimeRecoveryCardActionInput,
  type RuntimeRecoveryCardActionReasonCode,
  type RuntimeRecoveryCardActionResult,
  type RuntimeRecoveryCardActionStatus,
  type RuntimeRecoveryCardExecutionDecisionBehavior,
  type RuntimeRecoveryCardExecutionDecisionInput,
  type RuntimeRecoveryCardExecutionDecisionReasonCode,
  type RuntimeRecoveryCardExecutionDecisionResult,
  type RuntimeRecoveryCardExecutionDecisionStatus,
} from '@shared/runtime/runtimeGovernanceActions'
import {
  extractRuntimeEventDraftRecords,
  inspectRuntimeEventDraftCarrierParity,
  readRuntimeEventDraftRecordsFromMessage,
  type RuntimeEventDraftIngestionSource,
  type RuntimeEventDraftRecord,
} from '@shared/runtime/events/runtimeEventDraftIngestion'
import type { RuntimeCapabilityExecutionBridgePayload } from '@shared/runtime/capabilities/runtimeCapabilityExecutionBridgePayload'
import type { RuntimeCapabilityExecutionEventAppendSourceId } from './runtime-capability-execution-event-append-inventory'
import {
  prepareRuntimeEventWrite,
  sortRuntimeEvents,
  type RuntimeEvent,
  type RuntimeEventAppendResult,
  type RuntimeEventWriteDenyReason,
  type RuntimeEventWriteDenied,
} from '@shared/runtime/events/runtimeEventLedger'
import {
  getRuntimeRecoveryCardRequestActionsForEvent,
  isRuntimeRecoveryCardRequestAction,
  type RuntimeRecoveryCardRequestAction,
} from '@shared/runtime/recovery/runtimeRecoveryReadback'
import {
  buildStorageLineageFromRuntimeEvents,
  STORAGE_LINEAGE_SCHEMA_VERSION,
  type StorageLineageRecord,
  type StorageLineageSkippedRecord,
} from '@shared/runtime/governance/storageLineage'

import {
  createRuntimeRecoveryCardActionEventDraft,
  createRuntimeRecoveryCardActionDraftRecord,
  createRuntimePublicNpmjsReleaseGovernanceActionEventDraft,
  createRuntimePublicNpmjsReleaseGovernanceActionDraftRecord,
  createRuntimePublicNpmjsRevocationOperationActionEventDraft,
  createRuntimePublicNpmjsRevocationOperationActionDraftRecord,
  createRuntimeRecoveryCardExecutionDecisionEventDraft,
  createRuntimeRecoveryCardExecutionDecisionDraftRecord,
  createRuntimePublicNpmjsReleaseGovernanceDecisionEventDraft,
  createRuntimePublicNpmjsReleaseGovernanceDecisionDraftRecord,
  createRuntimePublicNpmjsRevocationOperationDecisionEventDraft,
  createRuntimePublicNpmjsRevocationOperationDecisionDraftRecord,
  isPublicNpmjsPublicationEvent,
  isPublicNpmjsReleaseGovernanceActionEvent,
  isPublicNpmjsReleaseGovernanceEvent,
  getPublicNpmjsRevocationOperationFromActionEvent,
  normalizeRuntimePublicNpmjsReleaseGovernanceDecision,
  normalizeRuntimePublicNpmjsRevocationOperation,
  normalizeRuntimePublicNpmjsRevocationOperationDecision,
  normalizePublicNpmjsReleaseGovernanceDecisionRefs,
  normalizePublicNpmjsRevocationOperationDecisionRefs,
  isPublicNpmjsReleaseGovernanceDecisionBoundToAction,
  isPublicNpmjsRevocationOperationDecisionBoundToAction,
  getRuntimeRecoveryCardActionFromActionEvent,
  normalizeRuntimeRecoveryCardExecutionDecision,
  createRuntimeRecoveryCardActionResult,
  createRuntimeRecoveryCardExecutionDecisionResult,
  createRuntimePublicNpmjsReleaseGovernanceActionResult,
  createRuntimePublicNpmjsReleaseGovernanceDecisionResult,
  createRuntimePublicNpmjsRevocationOperationActionResult,
  createRuntimePublicNpmjsRevocationOperationDecisionResult,
  mapDenialRow,
  normalizeRefList,
  mapRuntimeEventRow,
  mergeSkippedRows,
} from './runtime-event-ledger-governance-codec'

export type RuntimeCapabilityExecutionLiveAppendSource =
  RuntimeCapabilityExecutionEventAppendSourceId

export interface RuntimeCapabilityExecutionLiveAppendInput {
  source: RuntimeCapabilityExecutionLiveAppendSource
  payload: RuntimeCapabilityExecutionBridgePayload
  record?: RuntimeEventDraftRecord
  ingestedAt?: Date | number | string
}

export type RuntimeEventLedgerAppendObservationType =
  | 'direct_accepted'
  | 'direct_duplicate'
  | 'direct_denied'
  | 'direct_write_failed'
  | 'duplicate_payload_mismatch'
  | 'rebuild_accepted'
  | 'rebuild_duplicate'
  | 'rebuild_denied'
  | 'rebuild_skipped'

export interface RuntimeEventLedgerAppendObservation {
  type: RuntimeEventLedgerAppendObservationType
  source: string
  draftId?: string
  sessionId?: string
  reason?: string
  error?: string
}

export type RuntimeEventLedgerAppendObserver = (event: RuntimeEventLedgerAppendObservation) => void

type RuntimeEventLedgerRow = {
  id: string
  schema_version: string
  draft_id: string
  dedupe_key: string
  type: RuntimeEvent['type']
  timestamp: string
  ingested_at: string
  actor_ref: string
  session_id?: string | null
  turn_id?: string | null
  scope_id?: string | null
  action_intent_ref?: string | null
  host_tool_intent_ref?: string | null
  policy_decision_ref?: string | null
  tool_result_ref?: string | null
  recovery_policy_ref?: string | null
  source: RuntimeEvent['attribution']['source']
  status?: string | null
  executed: number
  user_action_required: number
  message_timestamp: number
  attribution_json: string
  facts_json: string
  lineage_json: string
}

type RuntimeEventRefRow = {
  event_id: string
  ref_list: RuntimeEventRefList
  ref_index: number
  kind: RuntimeEventRef['kind']
  ref_id: string
  label?: string | null
  source?: string | null
  quality?: RuntimeEventRef['quality'] | null
}

type RuntimeEventDenialRow = {
  id: string
  draft_id?: string | null
  session_id?: string | null
  reason: RuntimeEventWriteDenyReason
  ingestion_source?: RuntimeEventDraftIngestionSource | null
  message_id?: string | null
  trace_id?: string | null
  trace_event_id?: string | null
  created_at: string
}

type CountRow = {
  total?: number
}

type RuntimeEventRefList = 'object' | 'evidence' | 'artifact' | 'storage'

type RuntimeEventLedgerMessageReader = typeof getMessages

const RUNTIME_EVENT_LEDGER_DEFAULT_LIMIT = 200
const RUNTIME_EVENT_LEDGER_MAX_LIMIT = 500

function normalizeLimit(value: unknown): number {
  return Math.max(1, Math.min(RUNTIME_EVENT_LEDGER_MAX_LIMIT, typeof value === 'number'
    ? Math.trunc(value)
    : RUNTIME_EVENT_LEDGER_DEFAULT_LIMIT))
}

function optionalString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function stableRuntimeEventJson(value: unknown): string {
  if (!value || typeof value !== 'object') {
    const serialized = JSON.stringify(value)
    return serialized === undefined ? 'null' : serialized
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableRuntimeEventJson(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, child]) => child !== undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${stableRuntimeEventJson(child)}`)
  return `{${entries.join(',')}}`
}

function runtimeEventPayloadFingerprint(event: RuntimeEvent): string {
  const {
    ingestedAt: _ingestedAt,
    lineage: _lineage,
    timestamp: _timestamp,
    ...payload
  } = event
  return stableRuntimeEventJson(payload)
}

function hostOutboxEventPayloadFingerprint(event: RuntimeEvent): string {
  const { ingestedAt: _ingestedAt, ...payload } = event
  return stableRuntimeEventJson(payload)
}

function runtimeEventPayloadsMatch(
  left: RuntimeEvent,
  right: RuntimeEvent,
  mode: 'legacy' | 'host-outbox-exact' = 'legacy',
): boolean {
  const fingerprint = mode === 'host-outbox-exact'
    ? hostOutboxEventPayloadFingerprint
    : runtimeEventPayloadFingerprint
  return fingerprint(left) === fingerprint(right)
}

function createRuntimeEventPayloadMismatchDenial(record: RuntimeEventDraftRecord): RuntimeEventWriteDenied {
  return {
    decision: 'deny',
    reason: 'draft_payload_mismatch',
    draftId: record.draftId,
    detail: 'RuntimeEvent draft id conflicts with an existing event payload.',
  }
}

const RUNTIME_EVENT_LEDGER_LOG_WINDOW_MS = 1_000
const RUNTIME_EVENT_LEDGER_MAX_LOGS_PER_WINDOW = 20
let runtimeEventLedgerLogWindowStartedAtMs = 0
let runtimeEventLedgerLogCount = 0
let runtimeEventLedgerSuppressedLogCount = 0

function isRuntimeEventLedgerDebugEnabled() {
  const value = process.env.HBS_DEBUG_LEDGER?.trim().toLowerCase()
  return value === '1' || value === 'true'
}

function emitBoundedRuntimeEventLedgerLog(
  level: 'info' | 'warn',
  event: RuntimeEventLedgerAppendObservation,
) {
  const currentTime = Date.now()
  if (
    runtimeEventLedgerLogWindowStartedAtMs === 0
    || currentTime - runtimeEventLedgerLogWindowStartedAtMs >= RUNTIME_EVENT_LEDGER_LOG_WINDOW_MS
  ) {
    if (runtimeEventLedgerSuppressedLogCount > 0) {
      console.warn('[RuntimeEventLedgerAppend] suppressed repetitive observations', {
        count: runtimeEventLedgerSuppressedLogCount,
      })
    }
    runtimeEventLedgerLogWindowStartedAtMs = currentTime
    runtimeEventLedgerLogCount = 0
    runtimeEventLedgerSuppressedLogCount = 0
  }
  if (runtimeEventLedgerLogCount >= RUNTIME_EVENT_LEDGER_MAX_LOGS_PER_WINDOW) {
    runtimeEventLedgerSuppressedLogCount += 1
    return
  }
  runtimeEventLedgerLogCount += 1
  console[level]('[RuntimeEventLedgerAppend]', event)
}

function defaultRuntimeEventLedgerAppendObserver(event: RuntimeEventLedgerAppendObservation) {
  const isWarning = event.type === 'direct_write_failed'
    || event.type === 'direct_denied'
    || event.type === 'duplicate_payload_mismatch'
    || event.type === 'rebuild_denied'
  if (!isWarning && !isRuntimeEventLedgerDebugEnabled()) return
  emitBoundedRuntimeEventLedgerLog(isWarning ? 'warn' : 'info', event)
}

export function observeRuntimeEventLedgerAppend(event: RuntimeEventLedgerAppendObservation) {
  defaultRuntimeEventLedgerAppendObserver(event)
}

function observeAppendResult(
  observeAppend: RuntimeEventLedgerAppendObserver,
  prefix: 'direct' | 'rebuild',
  source: string,
  result: RuntimeEventLedgerAppendResult,
) {
  const acceptedType = prefix === 'direct' ? 'direct_accepted' : 'rebuild_accepted'
  const duplicateType = prefix === 'direct' ? 'direct_duplicate' : 'rebuild_duplicate'
  const deniedType = prefix === 'direct' ? 'direct_denied' : 'rebuild_denied'
  for (const event of result.accepted) {
    observeAppend({
      type: acceptedType,
      source,
      draftId: event.draftId,
      ...(event.sessionId ? { sessionId: event.sessionId } : {}),
    })
  }
  for (const event of result.duplicates) {
    observeAppend({
      type: duplicateType,
      source,
      draftId: event.draftId,
      ...(event.sessionId ? { sessionId: event.sessionId } : {}),
    })
  }
  for (const denial of result.denied) {
    observeAppend({
      type: deniedType,
      source,
      ...(denial.draftId ? { draftId: denial.draftId } : {}),
      reason: denial.reason,
    })
    if (denial.reason === 'draft_payload_mismatch') {
      observeAppend({
        type: 'duplicate_payload_mismatch',
        source,
        ...(denial.draftId ? { draftId: denial.draftId } : {}),
        reason: denial.reason,
      })
    }
  }
  if (prefix === 'rebuild') {
    for (const skipped of result.skipped) {
      observeAppend({
        type: 'rebuild_skipped',
        source,
        ...(skipped.draftId ? { draftId: skipped.draftId } : {}),
        reason: skipped.reason,
      })
    }
  }
}

function normalizeTimestamp(value: Date | number | string | undefined): string {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString()
  }
  return new Date().toISOString()
}

function normalizeTimestampMs(value: Date | number | string | undefined): number {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

function shortRuntimeCapabilityExecutionHash(value: string): string {
  return createHash('sha256').update(value).digest('hex').slice(0, 16)
}

function createLiveRuntimeCapabilityExecutionDraftRecord(
  source: RuntimeCapabilityExecutionLiveAppendSource,
  payload: RuntimeCapabilityExecutionBridgePayload,
): RuntimeEventDraftRecord {
  const draft = payload.runtime_event_draft
  const hash = shortRuntimeCapabilityExecutionHash([
    source,
    draft.id,
    payload.sessionId ?? '',
    payload.capability_id,
    payload.status,
  ].join('\0'))
  return {
    draft,
    draftId: draft.id,
    messageId: `runtime-capability-execution:${source}:${hash}`,
    messageRole: 'system',
    messageTimestamp: normalizeTimestampMs(payload.timestamp),
    ingestionSource: 'runtime-capability-execution',
    traceId: `runtime-trace:${source}:${hash}`,
    traceEventId: `runtime-trace-event:${source}:${hash}`,
  }
}

function safeJsonParse(value: string | null | undefined): unknown {
  if (!value) return undefined
  try {
    return JSON.parse(value)
  } catch {
    return undefined
  }
}

function safeJsonObject(value: string | null | undefined): Record<string, unknown> {
  const parsed = safeJsonParse(value)
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? parsed as Record<string, unknown>
    : {}
}

function parseJsonObject(
  value: string | null | undefined,
  reason: RuntimeEventLedgerSkippedReason,
): { value: Record<string, unknown> } | { skippedReason: RuntimeEventLedgerSkippedReason } {
  if (!value) return { value: {} }
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? { value: parsed as Record<string, unknown> }
      : { skippedReason: reason }
  } catch {
    return { skippedReason: reason }
  }
}

function normalizeMessageRole(value: string): RuntimeEventCarrierMessage['role'] {
  return value === 'user' || value === 'assistant' || value === 'system' ? value : 'system'
}

function dbMessageToRuntimeEventCarrierMessage(row: DbMessage): RuntimeEventCarrierMessage {
  return {
    id: row.id,
    role: normalizeMessageRole(row.role),
    timestamp: row.timestamp,
    meta: safeJsonObject(row.metadata),
  }
}

export function ensureRuntimeEventLedgerSchema(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS runtime_events (
      id TEXT PRIMARY KEY,
      schema_version TEXT NOT NULL,
      draft_id TEXT NOT NULL,
      dedupe_key TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL,
      timestamp TEXT NOT NULL,
      ingested_at TEXT NOT NULL,
      actor_ref TEXT NOT NULL,
      session_id TEXT,
      turn_id TEXT,
      scope_id TEXT,
      action_intent_ref TEXT,
      host_tool_intent_ref TEXT,
      policy_decision_ref TEXT,
      tool_result_ref TEXT,
      recovery_policy_ref TEXT,
      source TEXT NOT NULL,
      status TEXT,
      executed INTEGER NOT NULL DEFAULT 0,
      user_action_required INTEGER NOT NULL DEFAULT 0,
      message_timestamp INTEGER NOT NULL DEFAULT 0,
      attribution_json TEXT NOT NULL,
      facts_json TEXT NOT NULL,
      lineage_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runtime_event_refs (
      event_id TEXT NOT NULL,
      ref_list TEXT NOT NULL,
      ref_index INTEGER NOT NULL,
      kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      label TEXT,
      source TEXT,
      quality TEXT,
      PRIMARY KEY (event_id, ref_list, ref_index),
      FOREIGN KEY (event_id) REFERENCES runtime_events(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS runtime_event_write_denials (
      id TEXT PRIMARY KEY,
      denial_key TEXT NOT NULL UNIQUE,
      draft_id TEXT,
      session_id TEXT,
      reason TEXT NOT NULL,
      ingestion_source TEXT,
      message_id TEXT,
      trace_id TEXT,
      trace_event_id TEXT,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_runtime_events_session_time
      ON runtime_events(session_id, timestamp DESC, ingested_at DESC);

    CREATE INDEX IF NOT EXISTS idx_runtime_events_type_source_status
      ON runtime_events(type, source, status);

    CREATE INDEX IF NOT EXISTS idx_runtime_event_refs_ref
      ON runtime_event_refs(ref_id, kind);

    CREATE INDEX IF NOT EXISTS idx_runtime_event_write_denials_draft
      ON runtime_event_write_denials(draft_id, created_at DESC);
  `)
  const columns = database
    .prepare('PRAGMA table_info(runtime_events)')
    .all() as Array<{ name?: string }>
  if (!columns.some((column) => column.name === 'message_timestamp')) {
    database.exec('ALTER TABLE runtime_events ADD COLUMN message_timestamp INTEGER NOT NULL DEFAULT 0;')
  }
  const denialColumns = database
    .prepare('PRAGMA table_info(runtime_event_write_denials)')
    .all() as Array<{ name?: string }>
  if (!denialColumns.some((column) => column.name === 'session_id')) {
    database.exec('ALTER TABLE runtime_event_write_denials ADD COLUMN session_id TEXT;')
  }
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_runtime_events_session_order
      ON runtime_events(session_id, timestamp DESC, message_timestamp DESC, dedupe_key ASC);

    CREATE INDEX IF NOT EXISTS idx_runtime_event_write_denials_session
      ON runtime_event_write_denials(session_id, created_at DESC, draft_id ASC);
  `)
}

export function createRuntimeEventLedgerStore(
  database: Database.Database,
  options: {
    readMessages?: RuntimeEventLedgerMessageReader
    observeAppend?: RuntimeEventLedgerAppendObserver
  } = {},
) {
  ensureRuntimeEventLedgerSchema(database)
  const readMessages = options.readMessages ?? getMessages
  const observeAppend = options.observeAppend ?? defaultRuntimeEventLedgerAppendObserver

  function list(input: RuntimeEventLedgerListInput = {}): RuntimeEventLedgerListResult {
    const sessionId = optionalString(input.sessionId)
    const limit = normalizeLimit(input.limit)
    const rows = sessionId
      ? database
          .prepare(`
            SELECT *
            FROM runtime_events
            WHERE session_id = ?
            ORDER BY timestamp DESC, message_timestamp DESC, dedupe_key ASC
            LIMIT ?
          `)
          .all(sessionId, limit) as RuntimeEventLedgerRow[]
      : database
          .prepare(`
            SELECT *
            FROM runtime_events
            ORDER BY timestamp DESC, message_timestamp DESC, dedupe_key ASC
            LIMIT ?
          `)
          .all(limit) as RuntimeEventLedgerRow[]

    return mapRuntimeEventRows(rows)
  }

  function getEventById(input: RuntimeEventLedgerGetEventInput = {}): RuntimeEventLedgerGetEventResult {
    const eventId = optionalString(input.eventId)
    const sessionId = optionalString(input.sessionId)
    if (!eventId) {
      return {
        schemaVersion: RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION,
      }
    }
    const row = sessionId
      ? database
          .prepare(`
            SELECT *
            FROM runtime_events
            WHERE id = ?
              AND session_id = ?
            LIMIT 1
          `)
          .get(eventId, sessionId) as RuntimeEventLedgerRow | undefined
      : database
          .prepare(`
            SELECT *
            FROM runtime_events
            WHERE id = ?
            LIMIT 1
          `)
          .get(eventId) as RuntimeEventLedgerRow | undefined
    if (!row) {
      return {
        schemaVersion: RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION,
      }
    }
    const mapped = mapRuntimeEventRows([row])
    return {
      schemaVersion: RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION,
      ...(mapped.events[0] ? { event: mapped.events[0] } : {}),
      ...(mapped.skipped[0] ? { skipped: mapped.skipped[0] } : {}),
    }
  }

  function appendRecords(
    records: readonly RuntimeEventDraftRecord[],
    options: {
      ingestedAt?: Date | number | string
      payloadMatchMode?: 'legacy' | 'host-outbox-exact'
    } = {},
  ): RuntimeEventLedgerAppendResult {
    const accepted: RuntimeEvent[] = []
    const denied: RuntimeEventWriteDenied[] = []
    const duplicates: RuntimeEvent[] = []
    const skipped: RuntimeEventLedgerSkippedRow[] = []
    const seenKeys = new Map<string, RuntimeEvent>()
    const ingestedAt = normalizeTimestamp(options.ingestedAt)

    for (const record of records) {
      const prepared = prepareRuntimeEventWrite(record, { ingestedAt })
      if (prepared.decision === 'deny') {
        denied.push(prepared)
        insertDenial(prepared, record, ingestedAt)
        continue
      }

      const seenDuplicate = seenKeys.get(prepared.event.dedupeKey)
      const duplicate = seenDuplicate
        ? { event: seenDuplicate }
        : getEventByDedupeKey(prepared.event.dedupeKey)
      if (duplicate.event) {
        if (!runtimeEventPayloadsMatch(
          duplicate.event,
          prepared.event,
          options.payloadMatchMode,
        )) {
          const denial = createRuntimeEventPayloadMismatchDenial(record)
          denied.push(denial)
          insertDenial(denial, record, ingestedAt)
          continue
        }
        seenKeys.set(prepared.event.dedupeKey, duplicate.event)
        duplicates.push(duplicate.event)
        continue
      }
      if (duplicate.skipped) {
        skipped.push(duplicate.skipped)
        continue
      }

      const inserted = insertEvent(prepared.event)
      if (!inserted) {
        const conflict = getEventByDedupeKey(prepared.event.dedupeKey)
        if (conflict.event) {
          if (!runtimeEventPayloadsMatch(
            conflict.event,
            prepared.event,
            options.payloadMatchMode,
          )) {
            const denial = createRuntimeEventPayloadMismatchDenial(record)
            denied.push(denial)
            insertDenial(denial, record, ingestedAt)
            continue
          }
          seenKeys.set(prepared.event.dedupeKey, conflict.event)
          duplicates.push(conflict.event)
        } else if (conflict.skipped) {
          skipped.push(conflict.skipped)
        }
        continue
      }
      seenKeys.set(prepared.event.dedupeKey, prepared.event)
      accepted.push(prepared.event)
    }

    return {
      schemaVersion: RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION,
      events: sortRuntimeEvents([...accepted, ...duplicates]),
      accepted,
      denied,
      duplicates,
      skipped,
    }
  }

  function appendRuntimeCapabilityExecutionRecord(
    record: RuntimeEventDraftRecord,
    options: { ingestedAt?: Date | number | string } = {},
  ): RuntimeEventLedgerAppendResult {
    const ingestedAt = normalizeTimestamp(options.ingestedAt)
    if (record.draft.type !== 'runtime.capability.execution') {
      const denial: RuntimeEventWriteDenied = {
        decision: 'deny',
        reason: 'malformed_draft',
        draftId: record.draftId,
        detail: 'Runtime capability direct append requires a runtime.capability.execution draft.',
      }
      insertDenial(denial, record, ingestedAt)
      return {
        schemaVersion: RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION,
        events: [],
        accepted: [],
        denied: [denial],
        duplicates: [],
        skipped: [],
      }
    }
    if (
      record.messageRole !== 'system'
      || record.ingestionSource !== 'runtime-capability-execution'
      || record.messageId.trim().length === 0
      || !Number.isFinite(record.messageTimestamp)
    ) {
      const denial: RuntimeEventWriteDenied = {
        decision: 'deny',
        reason: 'invalid_runtime_capability_execution_lineage',
        draftId: record.draftId,
        detail: 'Runtime capability direct append requires persisted system diagnostic runtime-capability-execution lineage.',
      }
      insertDenial(denial, record, ingestedAt)
      return {
        schemaVersion: RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION,
        events: [],
        accepted: [],
        denied: [denial],
        duplicates: [],
        skipped: [],
      }
    }
    return appendRecords([record], { ingestedAt })
  }

  function appendRuntimeCommandLifecycleRecord(
    record: RuntimeEventDraftRecord,
    options: { ingestedAt?: Date | number | string } = {},
  ): RuntimeEventLedgerAppendResult {
    const ingestedAt = normalizeTimestamp(options.ingestedAt)
    if (
      record.draft.type !== 'runtime.command.lifecycle'
      || record.draft.attribution.source !== 'runtime-command'
      || record.messageRole !== 'system'
      || record.ingestionSource !== 'runtime-command-outbox'
      || record.messageId.trim().length === 0
      || !Number.isFinite(record.messageTimestamp)
    ) {
      const denial: RuntimeEventWriteDenied = {
        decision: 'deny',
        reason: 'malformed_draft',
        draftId: record.draftId,
        detail: 'Runtime command lifecycle append requires a Host-authored outbox record.',
      }
      insertDenial(denial, record, ingestedAt)
      return {
        schemaVersion: RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION,
        events: [],
        accepted: [],
        denied: [denial],
        duplicates: [],
        skipped: [],
      }
    }
    return appendRecords([record], {
      ingestedAt,
      payloadMatchMode: 'host-outbox-exact',
    })
  }

  function appendRuntimeDurableExecutionRecord(
    record: RuntimeEventDraftRecord,
    options: { ingestedAt?: Date | number | string } = {},
  ): RuntimeEventLedgerAppendResult {
    const ingestedAt = normalizeTimestamp(options.ingestedAt)
    if (
      record.draft.type !== 'runtime.capability.execution'
      || record.draft.attribution.source !== 'runtime-capability'
      || record.messageRole !== 'system'
      || record.ingestionSource !== 'runtime-durable-execution-outbox'
      || record.messageId.trim().length === 0
      || !Number.isFinite(record.messageTimestamp)
    ) {
      const denial: RuntimeEventWriteDenied = {
        decision: 'deny',
        reason: 'malformed_draft',
        draftId: record.draftId,
        detail: 'Runtime durable execution append requires a Host-authored outbox record.',
      }
      insertDenial(denial, record, ingestedAt)
      return {
        schemaVersion: RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION,
        events: [],
        accepted: [],
        denied: [denial],
        duplicates: [],
        skipped: [],
      }
    }
    return appendRecords([record], {
      ingestedAt,
      payloadMatchMode: 'host-outbox-exact',
    })
  }

  function appendLiveRuntimeCapabilityExecution(
    input: RuntimeCapabilityExecutionLiveAppendInput,
  ): RuntimeEventLedgerAppendResult {
    const record = input.record ?? createLiveRuntimeCapabilityExecutionDraftRecord(input.source, input.payload)
    const result = appendRecords([record], { ingestedAt: input.ingestedAt })
    observeAppendResult(observeAppend, 'direct', input.source, result)
    return result
  }

  function collectCarrierParityWriteDenials(
    messages: readonly RuntimeEventCarrierMessage[],
    ingestedAt: string,
  ): {
    denied: RuntimeEventWriteDenied[]
    deniedDraftIds: Set<string>
  } {
    const denied: RuntimeEventWriteDenied[] = []
    const deniedDraftIds = new Set<string>()
    const seen = new Set<string>()
    for (const message of messages) {
      const recordsById = new Map(
        readRuntimeEventDraftRecordsFromMessage(message).map((record) => [record.draftId, record]),
      )
      for (const issue of inspectRuntimeEventDraftCarrierParity(message)) {
        const record = recordsById.get(issue.draftId)
        if (!record) continue
        const key = `${record.messageId}|${issue.draftId}`
        if (seen.has(key)) continue
        seen.add(key)
        deniedDraftIds.add(issue.draftId)
        const denial: RuntimeEventWriteDenied = {
          decision: 'deny',
          reason: 'draft_payload_mismatch',
          draftId: issue.draftId,
          detail: `RuntimeEventDraft carriers disagree for source(s): ${issue.sources.join(', ')}`,
        }
        denied.push(denial)
        insertDenial(denial, record, ingestedAt)
      }
    }
    return { denied, deniedDraftIds }
  }

  function syncSession(input: RuntimeEventLedgerSyncInput): RuntimeEventLedgerSyncResult {
    const sessionId = optionalString(input.sessionId)
    if (!sessionId) {
      return {
        ...appendRecords([], { ingestedAt: input.ingestedAt }),
        draftCount: 0,
      }
    }
    const messages = readMessages(sessionId, { imageRead: 'text' }).map(dbMessageToRuntimeEventCarrierMessage)
    const ingestedAt = normalizeTimestamp(input.ingestedAt)
    const records = extractRuntimeEventDraftRecords(messages).slice(0, normalizeLimit(input.limit))
    const carrierParity = collectCarrierParityWriteDenials(messages, ingestedAt)
    const result = appendRecords(
      records.filter((record) => !carrierParity.deniedDraftIds.has(record.draftId)),
      { ingestedAt },
    )
    const listed = list({ sessionId, limit: input.limit })
    const synced = {
      ...result,
      events: listed.events,
      denied: [...carrierParity.denied, ...result.denied],
      skipped: mergeSkippedRows(result.skipped, listed.skipped),
      draftCount: records.length,
    }
    observeAppendResult(observeAppend, 'rebuild', 'runtime-event-ledger-session-sync', synced)
    return synced
  }

  function listDenials(input: RuntimeEventLedgerDenialListInput = {}): RuntimeEventLedgerDenialListResult {
    const sessionId = optionalString(input.sessionId)
    const limit = normalizeLimit(input.limit)
    const rows = sessionId
      ? database
          .prepare(`
            SELECT id, draft_id, session_id, reason, ingestion_source, message_id, trace_id, trace_event_id, created_at
            FROM runtime_event_write_denials
            WHERE session_id = ?
            ORDER BY created_at DESC, draft_id ASC
            LIMIT ?
          `)
          .all(sessionId, limit) as RuntimeEventDenialRow[]
      : database
          .prepare(`
            SELECT id, draft_id, session_id, reason, ingestion_source, message_id, trace_id, trace_event_id, created_at
            FROM runtime_event_write_denials
            ORDER BY created_at DESC, draft_id ASC
            LIMIT ?
          `)
          .all(limit) as RuntimeEventDenialRow[]
    const count = sessionId
      ? database
          .prepare('SELECT COUNT(*) AS total FROM runtime_event_write_denials WHERE session_id = ?')
          .get(sessionId) as CountRow | undefined
      : database
          .prepare('SELECT COUNT(*) AS total FROM runtime_event_write_denials')
          .get() as CountRow | undefined

    return {
      schemaVersion: RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION,
      denials: rows.map(mapDenialRow),
      total: typeof count?.total === 'number' ? count.total : rows.length,
    }
  }

  function listStorageLineage(input: RuntimeStorageLineageListInput = {}): RuntimeStorageLineageListResult {
    const sessionId = optionalString(input.sessionId)
    const limit = normalizeLimit(input.limit)
    const sourceEventTotal = countRuntimeEvents(sessionId)
    const source = list({
      ...(sessionId ? { sessionId } : {}),
      limit: RUNTIME_EVENT_LEDGER_MAX_LIMIT,
    })
    const built = buildStorageLineageFromRuntimeEvents(source.events)

    return {
      schemaVersion: STORAGE_LINEAGE_SCHEMA_VERSION,
      records: built.records.slice(0, limit),
      total: built.records.length,
      sourceEventScanned: source.events.length,
      sourceEventTotal,
      sourceEventLimit: RUNTIME_EVENT_LEDGER_MAX_LIMIT,
      sourceEventCapped: sourceEventTotal > source.events.length || sourceEventTotal > RUNTIME_EVENT_LEDGER_MAX_LIMIT,
      skipped: [...source.skipped, ...built.skipped],
    }
  }

  function requestRecoveryCardAction(input: RuntimeRecoveryCardActionInput = {}): RuntimeRecoveryCardActionResult {
    const sessionId = optionalString(input.sessionId)
    const eventId = optionalString(input.eventId)
    const action = isRuntimeRecoveryCardRequestAction(input.action) ? input.action : null
    if (!sessionId) {
      return createRuntimeRecoveryCardActionResult({
        status: 'unavailable',
        reasonCode: 'missing_session',
      })
    }
    if (!eventId) {
      return createRuntimeRecoveryCardActionResult({
        status: 'unavailable',
        reasonCode: 'missing_event',
        sessionId,
      })
    }
    if (!action) {
      return createRuntimeRecoveryCardActionResult({
        status: 'blocked',
        reasonCode: 'unsupported_action',
        sessionId,
        eventId,
      })
    }
    const sourceEvent = list({ sessionId, limit: RUNTIME_EVENT_LEDGER_MAX_LIMIT })
      .events
      .find((event) => event.id === eventId && event.sessionId === sessionId)
    if (!sourceEvent) {
      return createRuntimeRecoveryCardActionResult({
        status: 'unavailable',
        reasonCode: 'missing_event',
        sessionId,
        eventId,
        action,
      })
    }
    const requestableActions = getRuntimeRecoveryCardRequestActionsForEvent(sourceEvent)
    if (!requestableActions.includes(action)) {
      return createRuntimeRecoveryCardActionResult({
        status: 'blocked',
        reasonCode: 'event_not_recovery_actionable',
        sessionId,
        eventId,
        action,
      })
    }
    const draft = createRuntimeRecoveryCardActionEventDraft(sourceEvent, action)
    const appended = appendRecords([createRuntimeRecoveryCardActionDraftRecord(draft)])
    const actionRequestRef = draft.evidenceRefs.find((ref) => ref.label === 'recovery-card-action-request')?.id
    const actionEvidenceRef = draft.evidenceRefs.find((ref) => ref.label === 'recovery-card-action-evidence')?.id
    if (appended.accepted.length > 0) {
      return createRuntimeRecoveryCardActionResult({
        status: 'recorded',
        reasonCode: 'recovery_action_recorded',
        sessionId,
        eventId,
        action,
        actionRequestRef,
        actionEvidenceRef,
        toolResultRef: draft.toolResultRef,
        accepted: appended.accepted,
        duplicates: appended.duplicates,
        denied: appended.denied,
      })
    }
    if (appended.duplicates.length > 0) {
      return createRuntimeRecoveryCardActionResult({
        status: 'duplicate',
        reasonCode: 'recovery_action_duplicate',
        sessionId,
        eventId,
        action,
        actionRequestRef,
        actionEvidenceRef,
        toolResultRef: draft.toolResultRef,
        accepted: appended.accepted,
        duplicates: appended.duplicates,
        denied: appended.denied,
      })
    }
    return createRuntimeRecoveryCardActionResult({
      status: 'blocked',
      reasonCode: 'runtime_event_write_denied',
      sessionId,
      eventId,
      action,
      actionRequestRef,
      actionEvidenceRef,
      toolResultRef: draft.toolResultRef,
      accepted: appended.accepted,
      duplicates: appended.duplicates,
      denied: appended.denied,
    })
  }

  function requestPublicNpmjsReleaseGovernanceAction(
    input: RuntimePublicNpmjsReleaseGovernanceActionInput = {},
  ): RuntimePublicNpmjsReleaseGovernanceActionResult {
    const sessionId = optionalString(input.sessionId)
    const eventId = optionalString(input.eventId)
    if (!sessionId) {
      return createRuntimePublicNpmjsReleaseGovernanceActionResult({
        status: 'unavailable',
        reasonCode: 'missing_session',
      })
    }
    if (!eventId) {
      return createRuntimePublicNpmjsReleaseGovernanceActionResult({
        status: 'unavailable',
        reasonCode: 'missing_event',
        sessionId,
      })
    }
    const sourceEvent = list({ sessionId, limit: RUNTIME_EVENT_LEDGER_MAX_LIMIT })
      .events
      .find((event) => event.id === eventId && event.sessionId === sessionId)
    if (!sourceEvent) {
      return createRuntimePublicNpmjsReleaseGovernanceActionResult({
        status: 'unavailable',
        reasonCode: 'missing_event',
        sessionId,
        eventId,
      })
    }
    if (!isPublicNpmjsPublicationEvent(sourceEvent)) {
      return createRuntimePublicNpmjsReleaseGovernanceActionResult({
        status: 'blocked',
        reasonCode: 'event_not_public_npmjs_publication',
        sessionId,
        eventId,
      })
    }
    const draft = createRuntimePublicNpmjsReleaseGovernanceActionEventDraft(sourceEvent)
    const appended = appendRecords([createRuntimePublicNpmjsReleaseGovernanceActionDraftRecord(draft)])
    const actionRequestRef = draft.evidenceRefs.find((ref) => (
      ref.label === 'public-npmjs-release-governance-action-request'
    ))?.id
    const actionEvidenceRef = draft.evidenceRefs.find((ref) => (
      ref.label === 'public-npmjs-release-governance-action-evidence'
    ))?.id
    if (appended.accepted.length > 0) {
      return createRuntimePublicNpmjsReleaseGovernanceActionResult({
        status: 'recorded',
        reasonCode: 'release_governance_action_recorded',
        sessionId,
        eventId,
        actionRequestRef,
        actionEvidenceRef,
        toolResultRef: draft.toolResultRef,
        accepted: appended.accepted,
        duplicates: appended.duplicates,
        denied: appended.denied,
      })
    }
    if (appended.duplicates.length > 0) {
      return createRuntimePublicNpmjsReleaseGovernanceActionResult({
        status: 'duplicate',
        reasonCode: 'release_governance_action_duplicate',
        sessionId,
        eventId,
        actionRequestRef,
        actionEvidenceRef,
        toolResultRef: draft.toolResultRef,
        accepted: appended.accepted,
        duplicates: appended.duplicates,
        denied: appended.denied,
      })
    }
    return createRuntimePublicNpmjsReleaseGovernanceActionResult({
      status: 'blocked',
      reasonCode: 'runtime_event_write_denied',
      sessionId,
      eventId,
      actionRequestRef,
      actionEvidenceRef,
      toolResultRef: draft.toolResultRef,
      accepted: appended.accepted,
      duplicates: appended.duplicates,
      denied: appended.denied,
    })
  }

  function requestPublicNpmjsRevocationOperationAction(
    input: RuntimePublicNpmjsRevocationOperationActionInput = {},
  ): RuntimePublicNpmjsRevocationOperationActionResult {
    const sessionId = optionalString(input.sessionId)
    const eventId = optionalString(input.eventId)
    const operation = normalizeRuntimePublicNpmjsRevocationOperation(input.operation)
    if (!sessionId) {
      return createRuntimePublicNpmjsRevocationOperationActionResult({
        status: 'unavailable',
        reasonCode: 'missing_session',
      })
    }
    if (!eventId) {
      return createRuntimePublicNpmjsRevocationOperationActionResult({
        status: 'unavailable',
        reasonCode: 'missing_event',
        sessionId,
        operation,
      })
    }
    if (!operation) {
      return createRuntimePublicNpmjsRevocationOperationActionResult({
        status: 'blocked',
        reasonCode: 'unsupported_operation',
        sessionId,
        eventId,
      })
    }
    const sourceEvent = list({ sessionId, limit: RUNTIME_EVENT_LEDGER_MAX_LIMIT })
      .events
      .find((event) => event.id === eventId && event.sessionId === sessionId)
    if (!sourceEvent) {
      return createRuntimePublicNpmjsRevocationOperationActionResult({
        status: 'unavailable',
        reasonCode: 'missing_event',
        sessionId,
        eventId,
        operation,
      })
    }
    if (!isPublicNpmjsReleaseGovernanceEvent(sourceEvent)) {
      return createRuntimePublicNpmjsRevocationOperationActionResult({
        status: 'blocked',
        reasonCode: 'event_not_public_npmjs_release_governance',
        sessionId,
        eventId,
        operation,
      })
    }
    const draft = createRuntimePublicNpmjsRevocationOperationActionEventDraft(sourceEvent, operation)
    const appended = appendRecords([createRuntimePublicNpmjsRevocationOperationActionDraftRecord(draft)])
    const actionRequestRef = draft.evidenceRefs.find((ref) => (
      ref.label === 'public-npmjs-revocation-operation-action-request'
    ))?.id
    const actionEvidenceRef = draft.evidenceRefs.find((ref) => (
      ref.label === 'public-npmjs-revocation-operation-action-evidence'
    ))?.id
    if (appended.accepted.length > 0) {
      return createRuntimePublicNpmjsRevocationOperationActionResult({
        status: 'recorded',
        reasonCode: 'revocation_operation_action_recorded',
        sessionId,
        eventId,
        operation,
        actionRequestRef,
        actionEvidenceRef,
        toolResultRef: draft.toolResultRef,
        accepted: appended.accepted,
        duplicates: appended.duplicates,
        denied: appended.denied,
      })
    }
    if (appended.duplicates.length > 0) {
      return createRuntimePublicNpmjsRevocationOperationActionResult({
        status: 'duplicate',
        reasonCode: 'revocation_operation_action_duplicate',
        sessionId,
        eventId,
        operation,
        actionRequestRef,
        actionEvidenceRef,
        toolResultRef: draft.toolResultRef,
        accepted: appended.accepted,
        duplicates: appended.duplicates,
        denied: appended.denied,
      })
    }
    return createRuntimePublicNpmjsRevocationOperationActionResult({
      status: 'blocked',
      reasonCode: 'runtime_event_write_denied',
      sessionId,
      eventId,
      operation,
      actionRequestRef,
      actionEvidenceRef,
      toolResultRef: draft.toolResultRef,
      accepted: appended.accepted,
      duplicates: appended.duplicates,
      denied: appended.denied,
    })
  }

  function recordRecoveryCardExecutionDecisionForMain(
    input: RuntimeRecoveryCardExecutionDecisionInput = {},
  ): RuntimeRecoveryCardExecutionDecisionResult {
    const sessionId = optionalString(input.sessionId)
    const actionEventId = optionalString(input.actionEventId)
    const requestedAction = isRuntimeRecoveryCardRequestAction(input.action) ? input.action : null
    if (!sessionId) {
      return createRuntimeRecoveryCardExecutionDecisionResult({
        status: 'unavailable',
        reasonCode: 'missing_session',
      })
    }
    if (!actionEventId) {
      return createRuntimeRecoveryCardExecutionDecisionResult({
        status: 'unavailable',
        reasonCode: 'missing_action_event',
        sessionId,
      })
    }
    if (!requestedAction) {
      return createRuntimeRecoveryCardExecutionDecisionResult({
        status: 'blocked',
        reasonCode: 'unsupported_action',
        sessionId,
        actionEventId,
      })
    }
    const sourceActionEvent = list({ sessionId, limit: RUNTIME_EVENT_LEDGER_MAX_LIMIT })
      .events
      .find((event) => event.id === actionEventId && event.sessionId === sessionId)
    if (!sourceActionEvent) {
      return createRuntimeRecoveryCardExecutionDecisionResult({
        status: 'unavailable',
        reasonCode: 'missing_action_event',
        sessionId,
        actionEventId,
        action: requestedAction,
      })
    }
    const action = getRuntimeRecoveryCardActionFromActionEvent(sourceActionEvent)
    if (!action) {
      return createRuntimeRecoveryCardExecutionDecisionResult({
        status: 'blocked',
        reasonCode: 'source_action_not_recovery_card_request',
        sessionId,
        actionEventId,
        action: requestedAction,
      })
    }
    if (action !== requestedAction) {
      return createRuntimeRecoveryCardExecutionDecisionResult({
        status: 'blocked',
        reasonCode: 'execution_decision_binding_mismatch',
        sessionId,
        actionEventId,
        action: requestedAction,
      })
    }
    const decision = normalizeRuntimeRecoveryCardExecutionDecision(input.decision, input.now)
    if (!decision) {
      return createRuntimeRecoveryCardExecutionDecisionResult({
        status: 'blocked',
        reasonCode: 'main_authored_execution_decision_required',
        sessionId,
        actionEventId,
        action,
      })
    }
    const nowMs = Date.parse(normalizeTimestamp(input.now ?? decision.createdAt))
    const expiresAtMs = Date.parse(decision.expiresAt)
    if (!Number.isFinite(expiresAtMs) || (Number.isFinite(nowMs) && nowMs > expiresAtMs)) {
      return createRuntimeRecoveryCardExecutionDecisionResult({
        status: 'blocked',
        reasonCode: 'execution_decision_expired',
        sessionId,
        actionEventId,
        action,
        behavior: decision.behavior,
      })
    }

    const draft = createRuntimeRecoveryCardExecutionDecisionEventDraft({
      sourceActionEvent,
      action,
      decision,
    })
    const appended = appendRecords([createRuntimeRecoveryCardExecutionDecisionDraftRecord(draft)])
    const executionDecisionRef = draft.evidenceRefs.find((ref) => ref.label === 'recovery-card-execution-decision')?.id
    const executionEvidenceRef = draft.evidenceRefs.find((ref) => ref.label === 'recovery-card-execution-evidence')?.id
    if (appended.accepted.length > 0) {
      return createRuntimeRecoveryCardExecutionDecisionResult({
        status: 'recorded',
        reasonCode: 'execution_decision_recorded',
        sessionId,
        actionEventId,
        action,
        behavior: decision.behavior,
        executionDecisionRef,
        executionEvidenceRef,
        toolResultRef: draft.toolResultRef,
        accepted: appended.accepted,
        duplicates: appended.duplicates,
        denied: appended.denied,
      })
    }
    if (appended.duplicates.length > 0) {
      return createRuntimeRecoveryCardExecutionDecisionResult({
        status: 'duplicate',
        reasonCode: 'execution_decision_duplicate',
        sessionId,
        actionEventId,
        action,
        behavior: decision.behavior,
        executionDecisionRef,
        executionEvidenceRef,
        toolResultRef: draft.toolResultRef,
        accepted: appended.accepted,
        duplicates: appended.duplicates,
        denied: appended.denied,
      })
    }
    return createRuntimeRecoveryCardExecutionDecisionResult({
      status: 'blocked',
      reasonCode: 'runtime_event_write_denied',
      sessionId,
      actionEventId,
      action,
      behavior: decision.behavior,
      executionDecisionRef,
      executionEvidenceRef,
      toolResultRef: draft.toolResultRef,
      accepted: appended.accepted,
      duplicates: appended.duplicates,
      denied: appended.denied,
    })
  }

  function recordPublicNpmjsReleaseGovernanceDecisionForMain(
    input: RuntimePublicNpmjsReleaseGovernanceDecisionInput = {},
  ): RuntimePublicNpmjsReleaseGovernanceDecisionResult {
    const sessionId = optionalString(input.sessionId)
    const actionEventId = optionalString(input.actionEventId)
    if (!sessionId) {
      return createRuntimePublicNpmjsReleaseGovernanceDecisionResult({
        status: 'unavailable',
        reasonCode: 'missing_session',
      })
    }
    if (!actionEventId) {
      return createRuntimePublicNpmjsReleaseGovernanceDecisionResult({
        status: 'unavailable',
        reasonCode: 'missing_action_event',
        sessionId,
      })
    }
    const sourceActionEvent = list({ sessionId, limit: RUNTIME_EVENT_LEDGER_MAX_LIMIT })
      .events
      .find((event) => event.id === actionEventId && event.sessionId === sessionId)
    if (!sourceActionEvent) {
      return createRuntimePublicNpmjsReleaseGovernanceDecisionResult({
        status: 'unavailable',
        reasonCode: 'missing_action_event',
        sessionId,
        actionEventId,
      })
    }
    if (!isPublicNpmjsReleaseGovernanceActionEvent(sourceActionEvent)) {
      return createRuntimePublicNpmjsReleaseGovernanceDecisionResult({
        status: 'blocked',
        reasonCode: 'source_action_not_public_npmjs_release_governance_request',
        sessionId,
        actionEventId,
      })
    }
    const governanceRefs = normalizePublicNpmjsReleaseGovernanceDecisionRefs(input.governanceRefs)
    if (!governanceRefs) {
      return createRuntimePublicNpmjsReleaseGovernanceDecisionResult({
        status: 'blocked',
        reasonCode: 'governance_evidence_refs_required',
        sessionId,
        actionEventId,
      })
    }
    const decision = normalizeRuntimePublicNpmjsReleaseGovernanceDecision(input.decision, input.now)
    if (!decision) {
      return createRuntimePublicNpmjsReleaseGovernanceDecisionResult({
        status: 'blocked',
        reasonCode: 'main_authored_governance_decision_required',
        sessionId,
        actionEventId,
      })
    }
    const nowMs = Date.parse(normalizeTimestamp(input.now ?? decision.createdAt))
    const expiresAtMs = Date.parse(decision.expiresAt)
    if (!Number.isFinite(expiresAtMs) || (Number.isFinite(nowMs) && nowMs > expiresAtMs)) {
      return createRuntimePublicNpmjsReleaseGovernanceDecisionResult({
        status: 'blocked',
        reasonCode: 'governance_decision_expired',
        sessionId,
        actionEventId,
        behavior: decision.behavior,
      })
    }
    if (!isPublicNpmjsReleaseGovernanceDecisionBoundToAction(sourceActionEvent, governanceRefs)) {
      return createRuntimePublicNpmjsReleaseGovernanceDecisionResult({
        status: 'blocked',
        reasonCode: 'governance_decision_binding_mismatch',
        sessionId,
        actionEventId,
        behavior: decision.behavior,
      })
    }
    const draft = createRuntimePublicNpmjsReleaseGovernanceDecisionEventDraft({
      sourceActionEvent,
      governanceRefs,
      decision,
    })
    const appended = appendRecords([createRuntimePublicNpmjsReleaseGovernanceDecisionDraftRecord(draft)])
    const governanceDecisionRef = draft.evidenceRefs.find((ref) => (
      ref.label === 'public-npmjs-release-governance-decision'
    ))?.id
    const governanceDecisionEvidenceRef = draft.evidenceRefs.find((ref) => (
      ref.label === 'public-npmjs-release-governance-decision-evidence'
    ))?.id
    if (appended.accepted.length > 0) {
      return createRuntimePublicNpmjsReleaseGovernanceDecisionResult({
        status: 'recorded',
        reasonCode: 'release_governance_decision_recorded',
        sessionId,
        actionEventId,
        behavior: decision.behavior,
        governanceDecisionRef,
        governanceDecisionEvidenceRef,
        toolResultRef: draft.toolResultRef,
        accepted: appended.accepted,
        duplicates: appended.duplicates,
        denied: appended.denied,
      })
    }
    if (appended.duplicates.length > 0) {
      return createRuntimePublicNpmjsReleaseGovernanceDecisionResult({
        status: 'duplicate',
        reasonCode: 'release_governance_decision_duplicate',
        sessionId,
        actionEventId,
        behavior: decision.behavior,
        governanceDecisionRef,
        governanceDecisionEvidenceRef,
        toolResultRef: draft.toolResultRef,
        accepted: appended.accepted,
        duplicates: appended.duplicates,
        denied: appended.denied,
      })
    }
    return createRuntimePublicNpmjsReleaseGovernanceDecisionResult({
      status: 'blocked',
      reasonCode: 'runtime_event_write_denied',
      sessionId,
      actionEventId,
      behavior: decision.behavior,
      governanceDecisionRef,
      governanceDecisionEvidenceRef,
      toolResultRef: draft.toolResultRef,
      accepted: appended.accepted,
      duplicates: appended.duplicates,
      denied: appended.denied,
    })
  }

  function recordPublicNpmjsRevocationOperationDecisionForMain(
    input: RuntimePublicNpmjsRevocationOperationDecisionInput = {},
  ): RuntimePublicNpmjsRevocationOperationDecisionResult {
    const sessionId = optionalString(input.sessionId)
    const actionEventId = optionalString(input.actionEventId)
    const requestedOperation = normalizeRuntimePublicNpmjsRevocationOperation(input.operation)
    if (!sessionId) {
      return createRuntimePublicNpmjsRevocationOperationDecisionResult({
        status: 'unavailable',
        reasonCode: 'missing_session',
      })
    }
    if (!actionEventId) {
      return createRuntimePublicNpmjsRevocationOperationDecisionResult({
        status: 'unavailable',
        reasonCode: 'missing_action_event',
        sessionId,
        operation: requestedOperation,
      })
    }
    if (!requestedOperation) {
      return createRuntimePublicNpmjsRevocationOperationDecisionResult({
        status: 'blocked',
        reasonCode: 'unsupported_operation',
        sessionId,
        actionEventId,
      })
    }
    const sourceActionEvent = list({ sessionId, limit: RUNTIME_EVENT_LEDGER_MAX_LIMIT })
      .events
      .find((event) => event.id === actionEventId && event.sessionId === sessionId)
    if (!sourceActionEvent) {
      return createRuntimePublicNpmjsRevocationOperationDecisionResult({
        status: 'unavailable',
        reasonCode: 'missing_action_event',
        sessionId,
        actionEventId,
        operation: requestedOperation,
      })
    }
    const operation = getPublicNpmjsRevocationOperationFromActionEvent(sourceActionEvent)
    if (!operation) {
      return createRuntimePublicNpmjsRevocationOperationDecisionResult({
        status: 'blocked',
        reasonCode: 'source_action_not_public_npmjs_revocation_operation_request',
        sessionId,
        actionEventId,
        operation: requestedOperation,
      })
    }
    if (operation !== requestedOperation) {
      return createRuntimePublicNpmjsRevocationOperationDecisionResult({
        status: 'blocked',
        reasonCode: 'revocation_operation_decision_binding_mismatch',
        sessionId,
        actionEventId,
        operation: requestedOperation,
      })
    }
    const operationRefs = normalizePublicNpmjsRevocationOperationDecisionRefs(input.operationRefs)
    if (!operationRefs) {
      return createRuntimePublicNpmjsRevocationOperationDecisionResult({
        status: 'blocked',
        reasonCode: 'revocation_operation_evidence_refs_required',
        sessionId,
        actionEventId,
        operation,
      })
    }
    const decision = normalizeRuntimePublicNpmjsRevocationOperationDecision(input.decision, input.now)
    if (!decision) {
      return createRuntimePublicNpmjsRevocationOperationDecisionResult({
        status: 'blocked',
        reasonCode: 'main_authored_revocation_operation_decision_required',
        sessionId,
        actionEventId,
        operation,
      })
    }
    const nowMs = Date.parse(normalizeTimestamp(input.now ?? decision.createdAt))
    const expiresAtMs = Date.parse(decision.expiresAt)
    if (!Number.isFinite(expiresAtMs) || (Number.isFinite(nowMs) && nowMs > expiresAtMs)) {
      return createRuntimePublicNpmjsRevocationOperationDecisionResult({
        status: 'blocked',
        reasonCode: 'revocation_operation_decision_expired',
        sessionId,
        actionEventId,
        operation,
        behavior: decision.behavior,
      })
    }
    if (!isPublicNpmjsRevocationOperationDecisionBoundToAction(sourceActionEvent, operationRefs, operation)) {
      return createRuntimePublicNpmjsRevocationOperationDecisionResult({
        status: 'blocked',
        reasonCode: 'revocation_operation_decision_binding_mismatch',
        sessionId,
        actionEventId,
        operation,
        behavior: decision.behavior,
      })
    }
    const draft = createRuntimePublicNpmjsRevocationOperationDecisionEventDraft({
      sourceActionEvent,
      operation,
      operationRefs,
      decision,
    })
    const appended = appendRecords([createRuntimePublicNpmjsRevocationOperationDecisionDraftRecord(draft)])
    const operationDecisionRef = draft.evidenceRefs.find((ref) => (
      ref.label === 'public-npmjs-revocation-operation-decision'
    ))?.id
    const operationEvidenceRef = draft.evidenceRefs.find((ref) => (
      ref.label === 'public-npmjs-revocation-operation-decision-evidence'
    ))?.id
    if (appended.accepted.length > 0) {
      return createRuntimePublicNpmjsRevocationOperationDecisionResult({
        status: 'recorded',
        reasonCode: 'revocation_operation_decision_recorded',
        sessionId,
        actionEventId,
        operation,
        behavior: decision.behavior,
        operationDecisionRef,
        operationEvidenceRef,
        toolResultRef: draft.toolResultRef,
        accepted: appended.accepted,
        duplicates: appended.duplicates,
        denied: appended.denied,
      })
    }
    if (appended.duplicates.length > 0) {
      return createRuntimePublicNpmjsRevocationOperationDecisionResult({
        status: 'duplicate',
        reasonCode: 'revocation_operation_decision_duplicate',
        sessionId,
        actionEventId,
        operation,
        behavior: decision.behavior,
        operationDecisionRef,
        operationEvidenceRef,
        toolResultRef: draft.toolResultRef,
        accepted: appended.accepted,
        duplicates: appended.duplicates,
        denied: appended.denied,
      })
    }
    return createRuntimePublicNpmjsRevocationOperationDecisionResult({
      status: 'blocked',
      reasonCode: 'runtime_event_write_denied',
      sessionId,
      actionEventId,
      operation,
      behavior: decision.behavior,
      operationDecisionRef,
      operationEvidenceRef,
      toolResultRef: draft.toolResultRef,
      accepted: appended.accepted,
      duplicates: appended.duplicates,
      denied: appended.denied,
    })
  }

  function countRuntimeEvents(sessionId: string | null): number {
    const count = sessionId
      ? database
          .prepare('SELECT COUNT(*) AS total FROM runtime_events WHERE session_id = ?')
          .get(sessionId) as CountRow | undefined
      : database
          .prepare('SELECT COUNT(*) AS total FROM runtime_events')
          .get() as CountRow | undefined
    return typeof count?.total === 'number' ? count.total : 0
  }

  function getEventByDedupeKey(dedupeKey: string): { event?: RuntimeEvent; skipped?: RuntimeEventLedgerSkippedRow } {
    const row = database
      .prepare('SELECT * FROM runtime_events WHERE dedupe_key = ? LIMIT 1')
      .get(dedupeKey) as RuntimeEventLedgerRow | undefined
    if (!row) return {}
    const mapped = mapRuntimeEventRows([row])
    return {
      ...(mapped.events[0] ? { event: mapped.events[0] } : {}),
      ...(mapped.skipped[0] ? { skipped: mapped.skipped[0] } : {}),
    }
  }

  const insertEventTransaction = database.transaction((event: RuntimeEvent): boolean => {
    const result = database
      .prepare(`
        INSERT INTO runtime_events (
          id, schema_version, draft_id, dedupe_key, type, timestamp, ingested_at,
          actor_ref, session_id, turn_id, scope_id, action_intent_ref, host_tool_intent_ref,
          policy_decision_ref, tool_result_ref, recovery_policy_ref, source, status,
          executed, user_action_required, message_timestamp, attribution_json, facts_json, lineage_json
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(dedupe_key) DO NOTHING
      `)
      .run(
        event.id,
        event.schemaVersion,
        event.draftId,
        event.dedupeKey,
        event.type,
        event.timestamp,
        event.ingestedAt,
        event.actorRef,
        event.sessionId ?? null,
        event.turnId ?? null,
        event.scopeId ?? null,
        event.actionIntentRef ?? null,
        event.hostToolIntentRef ?? null,
        event.policyDecisionRef ?? null,
        event.toolResultRef ?? null,
        event.recoveryPolicyRef ?? null,
        event.attribution.source,
        event.facts.status ?? null,
        event.facts.executed === true ? 1 : 0,
        event.facts.userActionRequired === true ? 1 : 0,
        event.lineage.messageTimestamp,
        JSON.stringify(event.attribution),
        JSON.stringify(event.facts),
        JSON.stringify(event.lineage),
      )
    if (result.changes < 1) {
      return false
    }

    insertRefs(event.id, 'object', event.objectRefs)
    insertRefs(event.id, 'evidence', event.evidenceRefs)
    insertRefs(event.id, 'artifact', event.artifactRefs)
    insertRefs(event.id, 'storage', event.storageRefs)
    return true
  })

  function insertEvent(event: RuntimeEvent): boolean {
    return insertEventTransaction.immediate(event)
  }

  function insertRefs(eventId: string, refList: RuntimeEventRefList, refs: readonly RuntimeEventRef[]): void {
    const stmt = database.prepare(`
      INSERT INTO runtime_event_refs (
        event_id, ref_list, ref_index, kind, ref_id, label, source, quality
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(event_id, ref_list, ref_index) DO NOTHING
    `)
    refs.forEach((ref, index) => {
      stmt.run(
        eventId,
        refList,
        index,
        ref.kind,
        ref.id,
        ref.label ?? null,
        ref.source ?? null,
        ref.quality ?? null,
      )
    })
  }

  function insertDenial(
    denial: RuntimeEventWriteDenied,
    record: RuntimeEventDraftRecord,
    createdAt: string,
  ): void {
    const denialKey = [
      record.draft.sessionId ?? '',
      denial.draftId ?? record.draftId,
      denial.reason,
      record.ingestionSource,
      record.messageId,
      record.traceId ?? '',
      record.traceEventId ?? '',
    ].join('|')
    database
      .prepare(`
        INSERT INTO runtime_event_write_denials (
          id, denial_key, draft_id, session_id, reason, ingestion_source, message_id, trace_id, trace_event_id, created_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(denial_key) DO NOTHING
      `)
      .run(
        `runtime-event-denial:${denialKey}`,
        denialKey,
        denial.draftId ?? record.draftId ?? null,
        record.draft.sessionId ?? null,
        denial.reason,
        record.ingestionSource,
        record.messageId,
        record.traceId ?? null,
        record.traceEventId ?? null,
        createdAt,
      )
  }

  function mapRuntimeEventRows(rows: RuntimeEventLedgerRow[]): RuntimeEventLedgerListResult {
    const refsByEvent = readRefsForEvents(rows.map((item) => item.id))
    const events: RuntimeEvent[] = []
    const skipped: RuntimeEventLedgerSkippedRow[] = []
    for (const row of rows) {
      const mapped = mapRuntimeEventRow(row, refsByEvent)
      if (mapped.event) {
        events.push(mapped.event)
      } else if (mapped.skipped) {
        skipped.push(mapped.skipped)
        console.warn('[RuntimeEventLedger] skipped unreadable persisted row:', mapped.skipped)
      }
    }
    return {
      schemaVersion: RUNTIME_EVENT_LEDGER_VIEW_SCHEMA_VERSION,
      events,
      skipped,
    }
  }

  function readRefsForEvents(eventIds: string[]): Map<string, Record<RuntimeEventRefList, RuntimeEventRef[]>> {
    const refsByEvent = new Map<string, Record<RuntimeEventRefList, RuntimeEventRef[]>>()
    const ids = [...new Set(eventIds.filter(Boolean))]
    if (ids.length === 0) return refsByEvent
    const placeholders = ids.map(() => '?').join(', ')
    const rows = database
      .prepare(`
        SELECT event_id, ref_list, ref_index, kind, ref_id, label, source, quality
        FROM runtime_event_refs
        WHERE event_id IN (${placeholders})
        ORDER BY event_id ASC, ref_list ASC, ref_index ASC
      `)
      .all(...ids) as RuntimeEventRefRow[]
    for (const row of rows) {
      const refList = normalizeRefList(row.ref_list)
      if (!refList) continue
      const eventRefs = refsByEvent.get(row.event_id) ?? {
        object: [],
        evidence: [],
        artifact: [],
        storage: [],
      }
      eventRefs[refList].push({
        kind: row.kind,
        id: row.ref_id,
        ...(optionalString(row.label) ? { label: optionalString(row.label) as string } : {}),
        ...(optionalString(row.source) ? { source: optionalString(row.source) as string } : {}),
        ...(row.quality === 'strong' || row.quality === 'weak' || row.quality === 'locator' || row.quality === 'none'
          ? { quality: row.quality }
          : {}),
      })
      refsByEvent.set(row.event_id, eventRefs)
    }
    return refsByEvent
  }

  return {
    appendRecords,
    appendLiveRuntimeCapabilityExecution,
    appendRuntimeCapabilityExecutionRecord,
    appendRuntimeCommandLifecycleRecord,
    appendRuntimeDurableExecutionRecord,
    getEventById,
    list,
    listDenials,
    recordPublicNpmjsReleaseGovernanceDecisionForMain,
    recordPublicNpmjsRevocationOperationDecisionForMain,
    recordRecoveryCardExecutionDecisionForMain,
    requestPublicNpmjsReleaseGovernanceAction,
    requestPublicNpmjsRevocationOperationAction,
    requestRecoveryCardAction,
    listStorageLineage,
    syncSession,
  }
}

let singleton: ReturnType<typeof createRuntimeEventLedgerStore> | null = null

export function getRuntimeEventLedgerStore() {
  if (!singleton) {
    singleton = createRuntimeEventLedgerStore(getDb())
  }
  return singleton
}
