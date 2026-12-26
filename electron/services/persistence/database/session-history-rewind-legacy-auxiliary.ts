// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { DbMessage } from './app-database'
import {
  CONTEXT_COMPACTION_CHECKPOINT_KIND,
  CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE,
  MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE,
  requireContextCompactionSessionHistoryState,
} from './context-compaction-schema'
import { assertHarnessSessionTranscriptOwnerInDatabase } from './harness-session-transcript-owner'
import {
  MainProviderUserContentProjectionStore,
  type MainProviderUserContentProjectionMessage,
  type MainProviderUserContentProjectionRecord,
} from './main-provider-user-content-store'
import { parseContextCompactionSegment } from '../../harness/compaction/context-compaction'

interface CheckpointSnapshot {
  readonly serialized: string
  readonly createdAt: number
  readonly updatedAt: number
}

interface StoredCheckpointRow extends CheckpointSnapshot {
  readonly segmentId: string
  readonly parentSegmentId: string | null
  readonly byteLength: number
  readonly checkpointKind: string
  readonly prefixEndSequence: number
  readonly prefixEndMessageId: string
  readonly sourceHistoryRevision: number
  readonly projectionKey: string
}

interface LegacyHistoryRewindAuxiliary {
  readonly schemaVersion: 1
  readonly sessionId: string
  readonly sourceHistoryRevision: number
  readonly userContentProjections: readonly MainProviderUserContentProjectionRecord[]
  readonly checkpoints: readonly CheckpointSnapshot[]
}

function invalid(reason: string): never {
  throw new Error(`Legacy history rewind recovery metadata is invalid: ${reason}.`)
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid(label)
  return value as Record<string, unknown>
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string') invalid(label)
  return value
}

function integer(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(label)
  return value
}

function requireLegacyTransaction(database: Database.Database, sessionId: string): void {
  if (!database.inTransaction) throw new Error('legacy_history_rewind_auxiliary_transaction_required')
  assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
}

function checkpointSnapshot(value: unknown): CheckpointSnapshot {
  const candidate = record(value, 'checkpoint row')
  return {
    serialized: text(candidate.serialized, 'checkpoint JSON'),
    createdAt: integer(candidate.createdAt, 'checkpoint creation time'),
    updatedAt: integer(candidate.updatedAt, 'checkpoint update time'),
  }
}

function parseCheckpoint(
  snapshot: CheckpointSnapshot,
  sessionId: string,
  sourceHistoryRevision: number,
  messages: ReadonlyMap<string, Pick<MainProviderUserContentProjectionMessage, 'historySequence'>>,
) {
  const raw = record(JSON.parse(snapshot.serialized) as unknown, 'checkpoint document')
  const segment = parseContextCompactionSegment(raw)
  const checkpoint = segment?.replacementCheckpoint
  if (!segment || segment.sessionId !== sessionId || !checkpoint || checkpoint.kind !== CONTEXT_COMPACTION_CHECKPOINT_KIND) {
    invalid('checkpoint schema or session binding')
  }
  if (checkpoint.sourceHistoryRevision > sourceHistoryRevision) invalid('checkpoint history revision')
  const refs = [
    { messageId: checkpoint.prefixEndMessageId, historySequence: checkpoint.prefixEndSequence },
    ...(checkpoint.retainedMessageRefs ?? []),
    ...(checkpoint.unsummarizedPrefixRefs ?? []),
    ...(checkpoint.exactRetainedMessageRefs ?? []),
    ...(checkpoint.retainedMessageContentOverrides ?? []),
  ]
  if (refs.some((ref) => messages.get(ref.messageId)?.historySequence !== ref.historySequence)) {
    invalid('checkpoint message binding')
  }
  return { raw, segment, checkpoint }
}

/** Capture auxiliary owner data before legacy truncation can cascade-delete it. */
export function captureLegacyHistoryRewindAuxiliary(
  database: Database.Database,
  input: Readonly<{ sessionId: string; messages: readonly DbMessage[] }>,
): LegacyHistoryRewindAuxiliary {
  requireLegacyTransaction(database, input.sessionId)
  const sourceHistoryRevision = requireContextCompactionSessionHistoryState(database, input.sessionId).revision
  const messages = input.messages.map((message): MainProviderUserContentProjectionMessage => {
    if (message.sessionId !== input.sessionId) invalid('source session binding')
    const historySequence = integer(message.historySequence, 'source message sequence')
    if (historySequence === 0) invalid('source message sequence')
    return { id: message.id, sessionId: message.sessionId, role: message.role, content: message.content, historySequence }
  })
  const messageById = new Map(messages.map((message) => [message.id, message]))
  const projections = new MainProviderUserContentProjectionStore(() => database)
    .loadVerifiedForMessages(messages.filter((message) => message.role === 'user'))
  const rows = database.prepare(`
    SELECT segment_id AS segmentId, parent_segment_id AS parentSegmentId,
      segment_json AS serialized, segment_bytes AS byteLength,
      created_at AS createdAt, updated_at AS updatedAt,
      checkpoint_kind AS checkpointKind, prefix_end_sequence AS prefixEndSequence,
      prefix_end_message_id AS prefixEndMessageId, source_history_revision AS sourceHistoryRevision,
      projection_key AS projectionKey
    FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
    WHERE session_id = ? ORDER BY rowid
  `).all(input.sessionId) as StoredCheckpointRow[]
  const checkpoints = rows.map((row) => {
    const snapshot = checkpointSnapshot(row)
    const { segment, checkpoint } = parseCheckpoint(snapshot, input.sessionId, sourceHistoryRevision, messageById)
    if (
      row.segmentId !== segment.id
      || row.byteLength !== Buffer.byteLength(snapshot.serialized, 'utf8')
      || row.checkpointKind !== checkpoint.kind
      || row.parentSegmentId !== (checkpoint.parentSegmentId ?? null)
      || row.prefixEndSequence !== checkpoint.prefixEndSequence
      || row.prefixEndMessageId !== checkpoint.prefixEndMessageId
      || row.sourceHistoryRevision !== checkpoint.sourceHistoryRevision
      || row.projectionKey !== checkpoint.projectionKey
    ) invalid('checkpoint stored binding')
    return snapshot
  })
  return {
    schemaVersion: 1,
    sessionId: input.sessionId,
    sourceHistoryRevision,
    userContentProjections: [...projections.values()],
    checkpoints,
  }
}

/**
 * Called after the original lineage messages have been restored and the history
 * revision has advanced, in that same transaction. It never writes messages or
 * invents a projection/checkpoint verification tier.
 */
export function restoreLegacyHistoryRewindAuxiliary(
  database: Database.Database,
  input: Readonly<{ sessionId: string; state: unknown }>,
): void {
  requireLegacyTransaction(database, input.sessionId)
  const state = record(input.state, 'auxiliary state')
  if (state.schemaVersion !== 1 || state.sessionId !== input.sessionId) invalid('auxiliary version or session')
  const sourceHistoryRevision = integer(state.sourceHistoryRevision, 'source history revision')
  const revision = requireContextCompactionSessionHistoryState(database, input.sessionId).revision
  if (revision < sourceHistoryRevision) invalid('restored history revision')
  if (!Array.isArray(state.userContentProjections) || !Array.isArray(state.checkpoints)) invalid('auxiliary collections')
  const restoredMessages = database.prepare(`
    SELECT id, session_id AS sessionId, role, content, history_sequence AS historySequence
    FROM messages WHERE session_id = ?
  `).all(input.sessionId) as MainProviderUserContentProjectionMessage[]
  const messageById = new Map(restoredMessages.map((message) => [message.id, message]))
  const checkpointRows = state.checkpoints.map((value) => {
    const snapshot = checkpointSnapshot(value)
    const parsed = parseCheckpoint(snapshot, input.sessionId, sourceHistoryRevision, messageById)
    // Preserve every original JSON field, including future fields and quality.
    // Only the known revision binding changes after returning to this history.
    const rebound = {
      ...parsed.raw,
      replacementCheckpoint: {
        ...record(parsed.raw.replacementCheckpoint, 'replacement checkpoint'),
        sourceHistoryRevision: revision,
      },
    }
    return { ...snapshot, ...parsed, serialized: JSON.stringify(rebound) }
  })
  const insertProjection = database.prepare(`
    INSERT INTO ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE} (
      session_id, message_id, history_sequence, schema_version, projection_key,
      persisted_content_hash, summary_safe_content, summary_safe_content_hash,
      provider_content, provider_content_hash, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (session_id, message_id) DO UPDATE SET
      history_sequence = excluded.history_sequence, schema_version = excluded.schema_version,
      projection_key = excluded.projection_key, persisted_content_hash = excluded.persisted_content_hash,
      summary_safe_content = excluded.summary_safe_content, summary_safe_content_hash = excluded.summary_safe_content_hash,
      provider_content = excluded.provider_content, provider_content_hash = excluded.provider_content_hash,
      created_at = excluded.created_at, updated_at = excluded.updated_at
  `)
  const seenMessageIds = new Set<string>()
  const seenSequences = new Set<number>()
  const refs = state.userContentProjections.map((value) => {
    const projection = record(value, 'user-content projection')
    if (projection.sessionId !== input.sessionId) invalid('user-content session binding')
    const messageId = text(projection.messageId, 'user-content message id')
    const historySequence = integer(projection.historySequence, 'user-content history sequence')
    if (seenMessageIds.has(messageId) || seenSequences.has(historySequence)) invalid('duplicate user-content projection')
    seenMessageIds.add(messageId)
    seenSequences.add(historySequence)
    insertProjection.run(
      input.sessionId, messageId, historySequence,
      integer(projection.schemaVersion, 'user-content schema version'),
      text(projection.projectionKey, 'user-content projection key'),
      text(projection.persistedContentHash, 'persisted content hash'),
      text(projection.summarySafeContent, 'summary-safe content'),
      text(projection.summarySafeContentHash, 'summary-safe content hash'),
      text(projection.providerContent, 'provider content'),
      text(projection.providerContentHash, 'provider content hash'),
      integer(projection.createdAt, 'user-content creation time'),
      integer(projection.updatedAt, 'user-content update time'),
    )
    return { messageId, historySequence }
  })
  // The existing owner checks the saved hashes against the restored durable
  // message and the original projection bytes; SQL insertion grants no trust.
  new MainProviderUserContentProjectionStore(() => database)
    .loadVerifiedForRefs({ sessionId: input.sessionId, refs })
  database.prepare(`DELETE FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} WHERE session_id = ?`).run(input.sessionId)
  const insertCheckpoint = database.prepare(`
    INSERT INTO ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} (
      session_id, segment_id, parent_segment_id, segment_json, segment_bytes,
      created_at, updated_at, checkpoint_kind, prefix_end_sequence,
      prefix_end_message_id, source_history_revision, projection_key
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  for (const row of checkpointRows) {
    insertCheckpoint.run(
      input.sessionId, row.segment.id, row.checkpoint.parentSegmentId ?? null,
      row.serialized, Buffer.byteLength(row.serialized, 'utf8'), row.createdAt, row.updatedAt,
      row.checkpoint.kind, row.checkpoint.prefixEndSequence, row.checkpoint.prefixEndMessageId,
      revision, row.checkpoint.projectionKey,
    )
  }
}
