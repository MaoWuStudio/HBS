// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type {
  PendingSessionHistoryRewind,
  SessionHistoryRewindDraft,
  SessionHistoryRewindErrorCode,
  SessionHistoryRewindMarker,
  SessionHistoryRewindStatus,
} from '@shared/chat/chatHistoryRewind'
import { CHAT_USER_TURN_QUOTES_METADATA_KEY, type ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
import { readChatReferenceSource } from '@shared/chat/chatReferenceSource'
import { readStoredMediaLocation } from '@shared/chat/chatAttachmentSource'
import { projectRendererHistoryAttachments } from '../renderer-message-page-read-model'
import { HBS_HARNESS_CORE_MESSAGE_METADATA_KEY } from './hbs-harness-message-codec'
import { readSessionHistoryMessageAtPosition } from './session-history-lineage'
import { SESSION_HISTORY_REWINDS_TABLE } from './session-history-lineage-schema'

export class SessionHistoryRewindError extends Error {
  constructor(readonly code: SessionHistoryRewindErrorCode, message: string) {
    super(message)
    this.name = 'SessionHistoryRewindError'
  }
}

export interface SessionHistoryRewindRecord {
  readonly rewindId: string
  readonly sessionId: string
  readonly requestId: string
  readonly schemaVersion: number
  readonly status: 'pending' | 'committed' | 'undone' | 'superseded'
  readonly originalRewindId: string | null
  readonly sourceRolloutId: string
  readonly sourceEndOrdinalExclusive: number
  readonly sourceHistoryRevision: number
  readonly rewoundRolloutId: string
  readonly boundaryMessageId: string
  readonly boundaryHistorySequence: number
  readonly prefixAnchorMessageId: string | null
  readonly archivedTurnCount: number
  readonly createdAt: number
  readonly committedMessageId: string | null
  readonly committedAt: number | null
}

const SELECT_COLUMNS = `
  rewind_id AS rewindId, session_id AS sessionId, request_id AS requestId,
  schema_version AS schemaVersion, status, original_rewind_id AS originalRewindId,
  source_rollout_id AS sourceRolloutId, source_end_ordinal_exclusive AS sourceEndOrdinalExclusive,
  source_history_revision AS sourceHistoryRevision, rewound_rollout_id AS rewoundRolloutId,
  boundary_message_id AS boundaryMessageId, boundary_history_sequence AS boundaryHistorySequence,
  prefix_anchor_message_id AS prefixAnchorMessageId, archived_turn_count AS archivedTurnCount,
  created_at AS createdAt, committed_message_id AS committedMessageId,
  committed_at AS committedAt
`

function exists(database: Database.Database): boolean {
  return Boolean(database.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(SESSION_HISTORY_REWINDS_TABLE))
}

function validate(record: SessionHistoryRewindRecord | undefined): SessionHistoryRewindRecord | null {
  if (!record) return null
  if (
    record.schemaVersion !== 1
    || !['pending', 'committed', 'undone', 'superseded'].includes(record.status)
    || !Number.isSafeInteger(record.sourceEndOrdinalExclusive) || record.sourceEndOrdinalExclusive < 0
    || !Number.isSafeInteger(record.boundaryHistorySequence) || record.boundaryHistorySequence < 1
    || !Number.isSafeInteger(record.archivedTurnCount) || record.archivedTurnCount < 1
  ) throw new SessionHistoryRewindError('unavailable', 'The saved edit rewind uses an unsupported or invalid format. History has been retained.')
  return record
}

export function readSessionHistoryRewindRecord(database: Database.Database, sessionId: string, rewindId: string): SessionHistoryRewindRecord | null {
  if (!exists(database)) return null
  return validate(database.prepare(`SELECT ${SELECT_COLUMNS} FROM ${SESSION_HISTORY_REWINDS_TABLE} WHERE session_id = ? AND rewind_id = ?`).get(sessionId, rewindId) as SessionHistoryRewindRecord | undefined)
}

export function readSessionHistoryRewindRequest(database: Database.Database, sessionId: string, requestId: string): SessionHistoryRewindRecord | null {
  if (!exists(database)) return null
  return validate(database.prepare(`SELECT ${SELECT_COLUMNS} FROM ${SESSION_HISTORY_REWINDS_TABLE} WHERE session_id = ? AND request_id = ?`).get(sessionId, requestId) as SessionHistoryRewindRecord | undefined)
}

export function readPendingSessionHistoryRewind(database: Database.Database, sessionId: string): SessionHistoryRewindRecord | null {
  if (!exists(database)) return null
  return validate(database.prepare(`SELECT ${SELECT_COLUMNS} FROM ${SESSION_HISTORY_REWINDS_TABLE} WHERE session_id = ? AND status = 'pending'`).get(sessionId) as SessionHistoryRewindRecord | undefined)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function readPersistedUserTurnQuotes(metadataJson: string | null | undefined): readonly ChatUserTurnDraftQuote[] | undefined {
  if (!metadataJson) return undefined
  const metadata: unknown = JSON.parse(metadataJson)
  if (!isRecord(metadata)) return undefined
  const core = metadata[HBS_HARNESS_CORE_MESSAGE_METADATA_KEY]
  const ownerMetadata = isRecord(core) && isRecord(core.metadata) ? core.metadata : metadata
  const envelope = ownerMetadata[CHAT_USER_TURN_QUOTES_METADATA_KEY]
  if (envelope === undefined) return undefined
  if (!isRecord(envelope) || envelope.schemaVersion !== 1 || !Array.isArray(envelope.quotes)) {
    throw new SessionHistoryRewindError('unavailable', 'Structured message references use an unsupported format. The original message has been retained.')
  }
  return envelope.quotes.map((quote) => {
    if (
      !isRecord(quote)
      || (quote.sourceRole !== 'user' && quote.sourceRole !== 'assistant' && quote.sourceRole !== 'system')
      || (quote.scope !== 'message' && quote.scope !== 'selection')
      || typeof quote.text !== 'string'
      || (quote.sourceMessageId !== undefined && typeof quote.sourceMessageId !== 'string')
      || (quote.sourceLabel !== undefined && typeof quote.sourceLabel !== 'string')
    ) throw new SessionHistoryRewindError('unavailable', 'A stored message reference is invalid. The original message has been retained.')
    const source = quote.source === undefined ? undefined : readChatReferenceSource(quote.source)
    const media = quote.media === undefined ? undefined : readStoredMediaLocation(quote.media)
    if (media === null || media && (source || !quote.sourceMessageId || quote.scope !== 'selection' || quote.sourceRole !== 'user')) {
      throw new SessionHistoryRewindError('unavailable', 'A retained media reference is invalid. The original message has been retained.')
    }
    if (source === null) throw new SessionHistoryRewindError('unavailable', 'A stored reference source is invalid. The original message has been retained.')
    const annotation = quote.annotation
    if (annotation !== undefined && (!isRecord(annotation) || typeof annotation.note !== 'string'
      || annotation.id !== undefined && typeof annotation.id !== 'string'
      || Object.keys(annotation).some((key) => key !== 'id' && key !== 'note'))) {
      throw new SessionHistoryRewindError('unavailable', 'A stored reference annotation is invalid. The original message has been retained.')
    }
    return {
      sourceRole: quote.sourceRole,
      scope: quote.scope,
      text: quote.text,
      ...(typeof quote.sourceMessageId === 'string' ? { sourceMessageId: quote.sourceMessageId } : {}),
      ...(media ? { media } : {}),
      ...(typeof quote.sourceLabel === 'string' ? { sourceLabel: quote.sourceLabel } : {}),
      ...(source ? { source } : {}),
      ...(isRecord(annotation) ? { annotation: { ...(typeof annotation.id === 'string' ? { id: annotation.id } : {}), note: annotation.note as string } } : {}),
    }
  })
}

export function hasPersistedUserTurnQuoteContent(metadataJson: string | null | undefined): boolean {
  return readPersistedUserTurnQuotes(metadataJson)?.some((quote) => Boolean(quote.text.trim() || quote.annotation?.note.trim())) ?? false
}

function draft(database: Database.Database, record: SessionHistoryRewindRecord): SessionHistoryRewindDraft {
  const message = readSessionHistoryMessageAtPosition(database, {
    sessionId: record.sessionId,
    position: { rolloutId: record.sourceRolloutId, endOrdinalExclusive: record.sourceEndOrdinalExclusive },
    messageId: record.boundaryMessageId,
  })
  if (!message || message.role !== 'user' || message.historySequence !== record.boundaryHistorySequence) {
    throw new SessionHistoryRewindError('unavailable', 'The original edited message could not be resolved from its retained history.')
  }
  const quotes = readPersistedUserTurnQuotes(message.metadata)
  return {
    messageId: message.id,
    content: message.content,
    attachments: projectRendererHistoryAttachments(message.attachments) ?? [],
    ...(quotes === undefined ? {} : { quotes }),
  }
}

function marker(record: SessionHistoryRewindRecord): SessionHistoryRewindMarker {
  return {
    rewindId: record.rewindId,
    userMessageId: record.boundaryMessageId,
    prefixAnchorMessageId: record.prefixAnchorMessageId,
    archivedTurnCount: record.archivedTurnCount,
    createdAt: record.createdAt,
    status: record.status === 'pending' ? 'pending' : 'committed',
    ...(record.committedMessageId ? { committedMessageId: record.committedMessageId } : {}),
  }
}

/** A small projection: only the pending source message body is read on normal page loads. */
export function readSessionHistoryRewindStatusInDatabase(database: Database.Database, sessionId: string): SessionHistoryRewindStatus {
  if (!exists(database)) return { pending: null, markers: [] }
  const records = (database.prepare(`
    SELECT ${SELECT_COLUMNS} FROM ${SESSION_HISTORY_REWINDS_TABLE}
    WHERE session_id = ? AND status IN ('pending', 'committed') ORDER BY created_at, rowid
  `).all(sessionId) as SessionHistoryRewindRecord[]).map((record) => validate(record)!)
  const pendingRecord = records.find((record) => record.status === 'pending')
  const pending: PendingSessionHistoryRewind | null = pendingRecord
    ? { ...marker(pendingRecord), status: 'pending', requestId: pendingRecord.requestId, draft: draft(database, pendingRecord) }
    : null
  return { pending, markers: records.map(marker) }
}

/** A pre-rewind request cannot resurrect an archived input by replaying its old message id. */
export function assertFreshUserAdmissionDuringHistoryRewind(database: Database.Database, sessionId: string, messageId: string): void {
  const pending = readPendingSessionHistoryRewind(database, sessionId)
  if (!pending) return
  const archived = readSessionHistoryMessageAtPosition(database, {
    sessionId,
    position: { rolloutId: pending.sourceRolloutId, endOrdinalExclusive: pending.sourceEndOrdinalExclusive },
    messageId,
  })
  if (archived) throw new SessionHistoryRewindError('conflict', 'This user-turn request belongs to the history that was rewound. Compose a new turn instead of replaying the old request.')
}

/** Called only inside the transaction that first inserts a newly admitted user message. */
export function commitSessionHistoryRewindOnUserAdmission(database: Database.Database, sessionId: string, messageId: string, timestamp: number): void {
  if (!database.inTransaction) throw new Error('session_history_rewind_admission_transaction_required')
  const pending = readPendingSessionHistoryRewind(database, sessionId)
  if (!pending) return
  assertFreshUserAdmissionDuringHistoryRewind(database, sessionId, messageId)
  database.prepare(`
    UPDATE ${SESSION_HISTORY_REWINDS_TABLE}
    SET status = 'committed', committed_message_id = ?, committed_at = ?
    WHERE session_id = ? AND rewind_id = ? AND status = 'pending'
  `).run(messageId, timestamp, sessionId, pending.rewindId)
}
