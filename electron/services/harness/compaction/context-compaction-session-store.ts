// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

import { getDb } from '../../persistence/database/app-database'
import {
  CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE,
  CONTEXT_COMPACTION_SESSION_MAX_SEGMENT_BYTES,
  CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE,
  ensureContextCompactionSessionSchema,
  requireContextCompactionSessionHistoryState,
} from '../../persistence/database/context-compaction-schema'
import {
  assertHarnessSessionTranscriptOwnerInDatabase,
} from '../../persistence/database/harness-session-transcript-owner'
import { materializeSessionHistoryRollout } from '../../persistence/database/session-history-lineage'
import {
  isContextCompactionReplacementUsable,
  parseContextCompactionSegment,
  type ContextCompactionSegment,
} from './context-compaction'

export { CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE }
export const DEFAULT_CONTEXT_COMPACTION_SESSION_MAX_SEGMENTS = 10_000
export const DEFAULT_CONTEXT_COMPACTION_SESSION_MAX_SEGMENT_BYTES =
  CONTEXT_COMPACTION_SESSION_MAX_SEGMENT_BYTES
export const DEFAULT_CONTEXT_COMPACTION_SESSION_MAX_BYTES = 256 * 1024 * 1024

export interface ContextCompactionSessionStoreLimits {
  readonly maxSegments: number
  readonly maxSegmentBytes: number
  readonly maxSessionBytes: number
}

export interface ContextCompactionSessionStoredRow {
  readonly sessionId: string
  readonly segmentId: string
  readonly parentSegmentId: string | null
  readonly serialized: string
  readonly byteLength: number
  readonly createdAt: number
  readonly updatedAt: number
  readonly checkpointKind: string
  readonly prefixEndSequence: number | null
  readonly prefixEndMessageId: string | null
  readonly sourceHistoryRevision: number | null
  readonly projectionKey: string | null
}

export class ContextCompactionCheckpointConflictError extends Error {
  constructor(message = 'Context compaction history changed before checkpoint commit.') {
    super(message)
    this.name = 'ContextCompactionCheckpointConflictError'
  }
}

function assertIdempotentSegmentBytes(
  existingSerialized: string,
  incomingSerialized: string,
): void {
  const existingBytes = Buffer.from(existingSerialized, 'utf8')
  const incomingBytes = Buffer.from(incomingSerialized, 'utf8')
  if (!existingBytes.equals(incomingBytes)) {
    throw new ContextCompactionCheckpointConflictError(
      'Context compaction segment ID already exists with different bytes.',
    )
  }
}

export interface ContextCompactionSessionStorageCommitResult {
  readonly retainedSegmentIds: readonly string[]
  readonly prunedSegmentIds: readonly string[]
}

export interface ContextCompactionSessionStorageAdapter {
  loadSegments(sessionId: string): readonly ContextCompactionSessionStoredRow[]
  commitSegment(
    row: ContextCompactionSessionStoredRow,
    limits: ContextCompactionSessionStoreLimits,
  ): ContextCompactionSessionStorageCommitResult
  deleteSegments(sessionId: string, segmentIds: readonly string[]): void
  deleteSession(sessionId: string): void
}

export interface ContextCompactionSessionStoreOptions {
  readonly maxSegments?: number
  readonly maxSegmentBytes?: number
  readonly maxSessionBytes?: number
}

export interface ContextCompactionSessionCommitResult {
  readonly segment: ContextCompactionSegment
  readonly retainedSegmentIds: readonly string[]
  readonly prunedSegmentIds: readonly string[]
}

type SqliteStoredRow = {
  session_id: string
  segment_id: string
  parent_segment_id: string | null
  segment_json: string
  segment_bytes: number
  created_at: number
  updated_at: number
  checkpoint_kind: string
  prefix_end_sequence: number | null
  prefix_end_message_id: string | null
  source_history_revision: number | null
  projection_key: string | null
}

type SqliteRetentionRow = {
  session_id: string
  segment_id: string
  parent_segment_id: string | null
  segment_json: string
  segment_bytes: number
  serialized_bytes: number
  checkpoint_kind: string
  prefix_end_sequence: number | null
  prefix_end_message_id: string | null
  source_history_revision: number | null
  projection_key: string | null
}

type ParsedRetentionRow = {
  readonly segmentId: string
  readonly serializedBytes: number
  readonly requiredParentSegmentId?: string
  readonly valid: boolean
}

function normalizedPositiveLimit(
  value: number | undefined,
  fallback: number,
  hardMaximum: number,
): number {
  return Number.isSafeInteger(value) && Number(value) > 0
    ? Math.min(Number(value), hardMaximum)
    : fallback
}

function normalizeLimits(
  options: ContextCompactionSessionStoreOptions,
): ContextCompactionSessionStoreLimits {
  return Object.freeze({
    maxSegments: normalizedPositiveLimit(
      options.maxSegments,
      DEFAULT_CONTEXT_COMPACTION_SESSION_MAX_SEGMENTS,
      DEFAULT_CONTEXT_COMPACTION_SESSION_MAX_SEGMENTS,
    ),
    maxSegmentBytes: normalizedPositiveLimit(
      options.maxSegmentBytes,
      DEFAULT_CONTEXT_COMPACTION_SESSION_MAX_SEGMENT_BYTES,
      DEFAULT_CONTEXT_COMPACTION_SESSION_MAX_SEGMENT_BYTES,
    ),
    maxSessionBytes: normalizedPositiveLimit(
      options.maxSessionBytes,
      DEFAULT_CONTEXT_COMPACTION_SESSION_MAX_BYTES,
      DEFAULT_CONTEXT_COMPACTION_SESSION_MAX_BYTES,
    ),
  })
}

function normalizeTimestamp(value: number): number {
  if (!Number.isFinite(value)) return Date.now()
  return Math.max(0, Math.floor(value))
}

function createdAtTimestamp(segment: ContextCompactionSegment, fallback: number): number {
  const parsed = Date.parse(segment.createdAt)
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : fallback
}

function isPersistableCheckpointSegment(
  segment: ContextCompactionSegment,
): boolean {
  return segment.replacementCheckpoint?.kind === 'history-replacement'
    && isContextCompactionReplacementUsable(segment)
    && segment.replacementCheckpoint.parentSegmentId !== segment.id
}

function storedRowMatchesCheckpoint(
  segment: ContextCompactionSegment,
  row: ContextCompactionSessionStoredRow,
): boolean {
  const checkpoint = segment.replacementCheckpoint
  return Boolean(checkpoint)
    && checkpoint?.kind === 'history-replacement'
    && row.checkpointKind === 'history-replacement'
    && (
      checkpoint.prefixEndSequence === row.prefixEndSequence
      && checkpoint.prefixEndMessageId === row.prefixEndMessageId
      && checkpoint.sourceHistoryRevision === row.sourceHistoryRevision
      && checkpoint.projectionKey === row.projectionKey
    )
}

function requiredParentSegmentId(
  segment: ContextCompactionSegment,
): string | undefined {
  const checkpoint = segment.replacementCheckpoint
  const parentSegmentId = checkpoint?.parentSegmentId
  if (!parentSegmentId) return undefined
  return (
    (segment.summaryCoverage?.droppedPrefixMessageCount ?? 0) > 0
    || (checkpoint.unsummarizedPrefixRefs?.length ?? 0) > 0
  ) ? parentSegmentId : undefined
}

function sqliteRowToStoredRow(row: SqliteStoredRow): ContextCompactionSessionStoredRow {
  return {
    sessionId: row.session_id,
    segmentId: row.segment_id,
    parentSegmentId: row.parent_segment_id,
    serialized: row.segment_json,
    byteLength: row.segment_bytes,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    checkpointKind: row.checkpoint_kind,
    prefixEndSequence: row.prefix_end_sequence,
    prefixEndMessageId: row.prefix_end_message_id,
    sourceHistoryRevision: row.source_history_revision,
    projectionKey: row.projection_key,
  }
}

function validateCommitSnapshot(
  database: Database.Database,
  row: ContextCompactionSessionStoredRow,
): void {
  if (
    row.checkpointKind !== 'history-replacement'
    || !Number.isSafeInteger(row.sourceHistoryRevision)
    || Number(row.sourceHistoryRevision) < 0
    || !Number.isSafeInteger(row.prefixEndSequence)
    || Number(row.prefixEndSequence) < 0
    || !row.prefixEndMessageId
    || !row.projectionKey
  ) {
    throw new ContextCompactionCheckpointConflictError(
      'Context compaction checkpoint is missing its history binding.',
    )
  }
  const sourceHistoryRevision = Number(row.sourceHistoryRevision)
  const state = requireContextCompactionSessionHistoryState(database, row.sessionId)
  if (state.revision !== sourceHistoryRevision) {
    throw new ContextCompactionCheckpointConflictError(
      'Context compaction history changed before checkpoint commit.',
    )
  }
  const canonicalHistory = materializeSessionHistoryRollout(database, {
    sessionId: row.sessionId,
  })
  const anchor = canonicalHistory.find((message) => message.id === row.prefixEndMessageId)
  if (anchor?.historySequence !== row.prefixEndSequence) {
    throw new ContextCompactionCheckpointConflictError(
      'Context compaction prefix anchor changed before checkpoint commit.',
    )
  }
  const persistedState = database.prepare(`
    SELECT revision
    FROM ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
    WHERE session_id = ?
  `).get(row.sessionId) as { revision?: unknown } | undefined
  if (
    typeof persistedState?.revision !== 'number'
    || persistedState.revision !== sourceHistoryRevision
  ) {
    throw new ContextCompactionCheckpointConflictError(
      'Context compaction history changed before checkpoint commit.',
    )
  }
}

function deleteSqliteRows(
  database: Database.Database,
  sessionId: string,
  segmentIds: readonly string[],
): void {
  if (segmentIds.length === 0) return
  const placeholders = segmentIds.map(() => '?').join(', ')
  database.prepare(`
    DELETE FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
    WHERE session_id = ? AND segment_id IN (${placeholders})
  `).run(sessionId, ...segmentIds)
}

function selectRetainedRows(
  rows: readonly SqliteRetentionRow[],
  limits: ContextCompactionSessionStoreLimits,
  requiredSegmentId: string,
): ContextCompactionSessionStorageCommitResult {
  const parsedRows: ParsedRetentionRow[] = rows.map((row) => {
    let segment: ContextCompactionSegment | null = null
    try {
      segment = parseContextCompactionSegment(JSON.parse(row.segment_json))
    } catch {
      // Invalid stored bytes cannot participate in a retained dependency closure.
    }
    const serializedBytes = Number(row.serialized_bytes)
    const actualBytes = typeof row.segment_json === 'string'
      ? Buffer.byteLength(row.segment_json, 'utf8')
      : 0
    const valid = Boolean(
      segment
      && isPersistableCheckpointSegment(segment)
      && segment.sessionId === row.session_id
      && segment.id === row.segment_id
      && (segment.replacementCheckpoint?.parentSegmentId ?? null) === row.parent_segment_id
      && storedRowMatchesCheckpoint(segment, {
        sessionId: row.session_id,
        segmentId: row.segment_id,
        parentSegmentId: row.parent_segment_id,
        serialized: row.segment_json,
        byteLength: Number(row.segment_bytes),
        createdAt: 0,
        updatedAt: 0,
        checkpointKind: row.checkpoint_kind,
        prefixEndSequence: row.prefix_end_sequence,
        prefixEndMessageId: row.prefix_end_message_id,
        sourceHistoryRevision: row.source_history_revision,
        projectionKey: row.projection_key,
      })
      && Number.isSafeInteger(serializedBytes)
      && serializedBytes > 0
      && Number.isSafeInteger(Number(row.segment_bytes))
      && actualBytes === serializedBytes
      && actualBytes === Number(row.segment_bytes),
    )
    return {
      segmentId: row.segment_id,
      serializedBytes,
      ...(segment && valid
        ? { requiredParentSegmentId: requiredParentSegmentId(segment) }
        : {}),
      valid,
    }
  })
  const byId = new Map(parsedRows.map((row) => [row.segmentId, row]))
  const retainedIds = new Set<string>()
  let retainedBytes = 0

  const tryRetainDependencyClosure = (segmentId: string): boolean => {
    const additions: ParsedRetentionRow[] = []
    const visiting = new Set<string>()
    let currentId: string | undefined = segmentId
    while (currentId && !retainedIds.has(currentId)) {
      if (visiting.has(currentId)) return false
      visiting.add(currentId)
      const current = byId.get(currentId)
      if (!current?.valid || current.serializedBytes > limits.maxSegmentBytes) return false
      additions.push(current)
      currentId = current.requiredParentSegmentId
    }
    const additionalBytes = additions.reduce((total, row) => total + row.serializedBytes, 0)
    if (
      retainedIds.size + additions.length > limits.maxSegments
      || retainedBytes + additionalBytes > limits.maxSessionBytes
    ) return false
    for (const addition of additions) retainedIds.add(addition.segmentId)
    retainedBytes += additionalBytes
    return true
  }

  // The checkpoint being committed owns retention priority. Its real parent
  // closure must fit as a unit; otherwise the adapter rejects the transaction
  // instead of persisting an orphan and destroying the prior valid chain.
  tryRetainDependencyClosure(requiredSegmentId)
  for (const row of parsedRows) {
    if (!retainedIds.has(row.segmentId)) tryRetainDependencyClosure(row.segmentId)
  }

  const retainedSegmentIds = parsedRows
    .filter((row) => retainedIds.has(row.segmentId))
    .map((row) => row.segmentId)
  const prunedSegmentIds = parsedRows
    .filter((row) => !retainedIds.has(row.segmentId))
    .map((row) => row.segmentId)
  return { retainedSegmentIds, prunedSegmentIds }
}

function readStoredSegments(database: Database.Database, sessionId: string): readonly ContextCompactionSessionStoredRow[] {
  return (database.prepare(`
    SELECT
      session_id,
      segment_id,
      parent_segment_id,
      CASE
        WHEN octet_length(segment_json)
          <= ${DEFAULT_CONTEXT_COMPACTION_SESSION_MAX_SEGMENT_BYTES}
        THEN segment_json
        ELSE ''
      END AS segment_json,
      segment_bytes,
      created_at,
      updated_at,
      checkpoint_kind,
      prefix_end_sequence,
      prefix_end_message_id,
      source_history_revision,
      projection_key
    FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
    WHERE session_id = ?
    ORDER BY updated_at DESC, created_at DESC, rowid DESC
    LIMIT ${DEFAULT_CONTEXT_COMPACTION_SESSION_MAX_SEGMENTS + 1}
  `).all(sessionId) as SqliteStoredRow[]).map(sqliteRowToStoredRow)
}


export class SqliteContextCompactionSessionStorageAdapter
implements ContextCompactionSessionStorageAdapter {
  private initialized = new WeakSet<object>()

  constructor(private readonly resolveDatabase: () => Database.Database = getDb) {}

  loadSegments(sessionId: string): readonly ContextCompactionSessionStoredRow[] {
    return readStoredSegments(this.database(), sessionId)
  }

  commitSegment(
    row: ContextCompactionSessionStoredRow,
    limits: ContextCompactionSessionStoreLimits,
  ): ContextCompactionSessionStorageCommitResult {
    const database = this.database()
    return database.transaction(() => {
      validateCommitSnapshot(database, row)
      const existing = database.prepare(`
        SELECT segment_json AS serialized
        FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
        WHERE session_id = ? AND segment_id = ?
      `).get(row.sessionId, row.segmentId) as { serialized: string } | undefined
      if (existing) {
        assertIdempotentSegmentBytes(existing.serialized, row.serialized)
      } else {
        database.prepare(`
          INSERT INTO ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} (
            session_id,
            segment_id,
            parent_segment_id,
            segment_json,
            segment_bytes,
            created_at,
            updated_at,
            checkpoint_kind,
            prefix_end_sequence,
            prefix_end_message_id,
            source_history_revision,
            projection_key
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          row.sessionId,
          row.segmentId,
          row.parentSegmentId,
          row.serialized,
          row.byteLength,
          row.createdAt,
          row.updatedAt,
          row.checkpointKind,
          row.prefixEndSequence ?? null,
          row.prefixEndMessageId ?? null,
          row.sourceHistoryRevision ?? null,
          row.projectionKey ?? null,
        )
      }

      const candidates = database.prepare(`
        SELECT
          session_id,
          segment_id,
          parent_segment_id,
          CASE
            WHEN octet_length(segment_json)
              <= ${DEFAULT_CONTEXT_COMPACTION_SESSION_MAX_SEGMENT_BYTES}
            THEN segment_json
            ELSE ''
          END AS segment_json,
          segment_bytes,
          octet_length(segment_json) AS serialized_bytes,
          checkpoint_kind,
          prefix_end_sequence,
          prefix_end_message_id,
          source_history_revision,
          projection_key
        FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
        WHERE session_id = ?
        ORDER BY updated_at DESC, created_at DESC, rowid DESC
      `).all(row.sessionId) as SqliteRetentionRow[]
      const retained = selectRetainedRows(candidates, limits, row.segmentId)
      if (!retained.retainedSegmentIds.includes(row.segmentId)) {
        throw new Error('Context compaction segment could not be retained after pruning.')
      }
      deleteSqliteRows(database, row.sessionId, retained.prunedSegmentIds)
      return retained
    })()
  }

  deleteSegments(sessionId: string, segmentIds: readonly string[]): void {
    deleteSqliteRows(this.database(), sessionId, segmentIds)
  }

  deleteSession(sessionId: string): void {
    this.database().prepare(`
      DELETE FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
      WHERE session_id = ?
    `).run(sessionId)
  }

  private database(): Database.Database {
    const database = this.resolveDatabase()
    if (!this.initialized.has(database as object)) {
      ensureContextCompactionSessionSchema(database)
      this.initialized.add(database as object)
    }
    return database
  }
}

function sortStoredRows(
  rows: readonly ContextCompactionSessionStoredRow[],
): ContextCompactionSessionStoredRow[] {
  return [...rows].sort((left, right) => (
    right.updatedAt - left.updatedAt
    || right.createdAt - left.createdAt
    || right.segmentId.localeCompare(left.segmentId)
  ))
}

function selectInMemoryRetainedRows(
  rows: readonly ContextCompactionSessionStoredRow[],
  limits: ContextCompactionSessionStoreLimits,
  requiredSegmentId: string,
): {
  rows: ContextCompactionSessionStoredRow[]
  result: ContextCompactionSessionStorageCommitResult
} {
  const sorted = sortStoredRows(rows)
  const retention = selectRetainedRows(
    sorted.map((row) => ({
      session_id: row.sessionId,
      segment_id: row.segmentId,
      parent_segment_id: row.parentSegmentId,
      segment_json: row.serialized,
      segment_bytes: row.byteLength,
      serialized_bytes: Buffer.byteLength(row.serialized, 'utf8'),
      checkpoint_kind: row.checkpointKind,
      prefix_end_sequence: row.prefixEndSequence,
      prefix_end_message_id: row.prefixEndMessageId,
      source_history_revision: row.sourceHistoryRevision,
      projection_key: row.projectionKey,
    })),
    limits,
    requiredSegmentId,
  )
  const retainedIds = new Set(retention.retainedSegmentIds)
  return {
    rows: sorted.filter((row) => retainedIds.has(row.segmentId)),
    result: retention,
  }
}

export class InMemoryContextCompactionSessionStorageAdapter
implements ContextCompactionSessionStorageAdapter {
  private readonly rowsBySession = new Map<
    string,
    Map<string, ContextCompactionSessionStoredRow>
  >()

  loadSegments(sessionId: string): readonly ContextCompactionSessionStoredRow[] {
    return sortStoredRows([...(this.rowsBySession.get(sessionId)?.values() ?? [])])
  }

  commitSegment(
    row: ContextCompactionSessionStoredRow,
    limits: ContextCompactionSessionStoreLimits,
  ): ContextCompactionSessionStorageCommitResult {
    const currentRows = this.rowsBySession.get(row.sessionId)
    const existing = currentRows?.get(row.segmentId)
    if (existing) {
      assertIdempotentSegmentBytes(existing.serialized, row.serialized)
    }
    const candidateRows = new Map(currentRows ?? [])
    if (!existing) candidateRows.set(row.segmentId, { ...row })
    const retained = selectInMemoryRetainedRows(
      [...candidateRows.values()],
      limits,
      row.segmentId,
    )
    if (!retained.result.retainedSegmentIds.includes(row.segmentId)) {
      throw new Error('Context compaction segment could not be retained after pruning.')
    }
    this.rowsBySession.set(
      row.sessionId,
      new Map(retained.rows.map((item) => [item.segmentId, item])),
    )
    return retained.result
  }

  deleteSegments(sessionId: string, segmentIds: readonly string[]): void {
    const rows = this.rowsBySession.get(sessionId)
    if (!rows) return
    for (const segmentId of segmentIds) rows.delete(segmentId)
    if (rows.size === 0) this.rowsBySession.delete(sessionId)
  }

  deleteSession(sessionId: string): void {
    this.rowsBySession.delete(sessionId)
  }
}

type ParsedStoredSegment = {
  readonly row: ContextCompactionSessionStoredRow
  readonly segment: ContextCompactionSegment
}

function cycleMemberIds(segments: readonly ParsedStoredSegment[]): Set<string> {
  const byId = new Map(segments.map((item) => [item.segment.id, item.segment]))
  const complete = new Set<string>()
  const visiting = new Set<string>()
  const cyclic = new Set<string>()

  const visit = (id: string, stack: string[]): void => {
    if (complete.has(id)) return
    if (visiting.has(id)) {
      const cycleStart = stack.indexOf(id)
      for (const member of stack.slice(Math.max(0, cycleStart))) cyclic.add(member)
      return
    }
    const segment = byId.get(id)
    if (!segment) return
    visiting.add(id)
    const parentId = requiredParentSegmentId(segment)
    if (parentId && byId.has(parentId)) visit(parentId, [...stack, id])
    visiting.delete(id)
    complete.add(id)
  }

  for (const id of byId.keys()) visit(id, [])
  return cyclic
}

export class ContextCompactionSessionStore {
  private readonly limits: ContextCompactionSessionStoreLimits

  constructor(
    private readonly adapter: ContextCompactionSessionStorageAdapter =
      new SqliteContextCompactionSessionStorageAdapter(),
    options: ContextCompactionSessionStoreOptions = {},
  ) {
    this.limits = normalizeLimits(options)
  }

  commit(
    segmentInput: ContextCompactionSegment,
    updatedAt = Date.now(),
  ): ContextCompactionSessionCommitResult {
    const segment = parseContextCompactionSegment(segmentInput)
    if (!segment || !isPersistableCheckpointSegment(segment)) {
      throw new Error('Invalid durable context compaction checkpoint segment.')
    }
    const checkpoint = segment.replacementCheckpoint!
    const serialized = JSON.stringify(segment)
    const byteLength = Buffer.byteLength(serialized, 'utf8')
    if (
      byteLength <= 0
      || byteLength > this.limits.maxSegmentBytes
      || byteLength > this.limits.maxSessionBytes
    ) {
      throw new Error('Context compaction segment exceeds its durable storage limit.')
    }
    const normalizedUpdatedAt = normalizeTimestamp(updatedAt)
    const result = this.adapter.commitSegment({
      sessionId: segment.sessionId,
      segmentId: segment.id,
      parentSegmentId: checkpoint.parentSegmentId ?? null,
      serialized,
      byteLength,
      createdAt: createdAtTimestamp(segment, normalizedUpdatedAt),
      updatedAt: normalizedUpdatedAt,
      checkpointKind: checkpoint.kind,
      prefixEndSequence: checkpoint.prefixEndSequence,
      prefixEndMessageId: checkpoint.prefixEndMessageId,
      sourceHistoryRevision: checkpoint.sourceHistoryRevision,
      projectionKey: checkpoint.projectionKey,
    }, this.limits)
    return {
      segment,
      retainedSegmentIds: Object.freeze([...result.retainedSegmentIds]),
      prunedSegmentIds: Object.freeze([...result.prunedSegmentIds]),
    }
  }

  loadSegments(sessionId: string): ContextCompactionSegment[] {
    let rows: readonly ContextCompactionSessionStoredRow[]
    try {
      rows = this.adapter.loadSegments(sessionId)
    } catch {
      return []
    }

    const { segments, invalidIds } = readValidSegments(rows, sessionId, this.limits)
    if (invalidIds.size > 0) {
      try {
        this.adapter.deleteSegments(sessionId, [...invalidIds])
      } catch {
        // Invalid rows stay non-authoritative even if best-effort cleanup fails.
      }
    }
    return segments
  }

  deleteSession(sessionId: string): void {
    this.adapter.deleteSession(sessionId)
  }
}

function readValidSegments(rows: readonly ContextCompactionSessionStoredRow[], sessionId: string, limits: ContextCompactionSessionStoreLimits) {
  const invalidIds = new Set<string>()
  const accepted: ParsedStoredSegment[] = []
  let acceptedBytes = 0

  for (const row of sortStoredRows(rows)) {
    const actualBytes = typeof row.serialized === 'string'
      ? Buffer.byteLength(row.serialized, 'utf8')
      : 0
    if (
      row.sessionId !== sessionId
      || typeof row.segmentId !== 'string'
      || !row.segmentId
      || typeof row.serialized !== 'string'
      || actualBytes <= 0
      || actualBytes !== row.byteLength
      || actualBytes > limits.maxSegmentBytes
      || accepted.length >= limits.maxSegments
      || acceptedBytes + actualBytes > limits.maxSessionBytes
    ) {
      if (row.sessionId === sessionId && row.segmentId) invalidIds.add(row.segmentId)
      continue
    }

    let segment: ContextCompactionSegment | null = null
    try {
      segment = parseContextCompactionSegment(JSON.parse(row.serialized))
    } catch {
      // Invalid bytes are never replacement authority.
    }
    if (
      !segment
      || !isPersistableCheckpointSegment(segment)
      || segment.sessionId !== sessionId
      || segment.id !== row.segmentId
      || (segment.replacementCheckpoint?.parentSegmentId ?? null) !== row.parentSegmentId
      || !storedRowMatchesCheckpoint(segment, row)
    ) {
      invalidIds.add(row.segmentId)
      continue
    }
    acceptedBytes += actualBytes
    accepted.push({ row, segment })
  }

  const cycleIds = cycleMemberIds(accepted)
  for (const id of cycleIds) invalidIds.add(id)
  const acceptedIds = new Set(accepted.map((item) => item.segment.id))

  let changed = true
  while (changed) {
    changed = false
    for (const item of accepted) {
      const parentId = requiredParentSegmentId(item.segment)
      if (
        !invalidIds.has(item.segment.id)
        && parentId
        && (!acceptedIds.has(parentId) || invalidIds.has(parentId))
      ) {
        invalidIds.add(item.segment.id)
        changed = true
      }
    }
  }

  const segments = accepted
    .filter((item) => !invalidIds.has(item.segment.id))
    .map((item) => item.segment)
  return { segments, invalidIds }
}

export function createInMemoryContextCompactionSessionStoreForTest(
  options: ContextCompactionSessionStoreOptions = {},
): ContextCompactionSessionStore {
  return new ContextCompactionSessionStore(
    new InMemoryContextCompactionSessionStorageAdapter(),
    options,
  )
}

let defaultStore: ContextCompactionSessionStore | undefined

export function getContextCompactionSessionStore(): ContextCompactionSessionStore {
  defaultStore ??= new ContextCompactionSessionStore()
  return defaultStore
}

export function commitContextCompactionSessionSegment(
  segment: ContextCompactionSegment,
  updatedAt = Date.now(),
): ContextCompactionSessionCommitResult {
  assertHarnessSessionTranscriptOwnerInDatabase(getDb(), segment.sessionId, 'legacy')
  return getContextCompactionSessionStore().commit(segment, updatedAt)
}

export function loadContextCompactionSessionSegments(sessionId: string): ContextCompactionSegment[] {
  return getContextCompactionSessionStore().loadSegments(sessionId)
}

/** The initialized read connection owns this snapshot. Corrupt rows are filtered without modifying it. */
export function readContextCompactionSegmentsInDatabase(database: Database.Database, sessionId: string): ContextCompactionSegment[] {
  try {
    return readValidSegments(readStoredSegments(database, sessionId), sessionId, normalizeLimits({})).segments
  } catch {
    return []
  }
}

export function deleteContextCompactionSessionSegments(sessionId: string): void {
  getContextCompactionSessionStore().deleteSession(sessionId)
}

export function setContextCompactionSessionStoreForTest(
  store: ContextCompactionSessionStore | undefined,
): void {
  defaultStore = store
}

export function resetContextCompactionSessionStoreForTest(): void {
  defaultStore = undefined
}
