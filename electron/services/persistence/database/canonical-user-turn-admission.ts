// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { ChatAttachmentSource } from '@shared/chat/chatAttachmentSource'
import type { ChatStoredFile } from '@shared/chat/chatStoredFile'

import type { ConversationContextMetadata } from '@shared/chat/conversationContext'
import { RENDERER_MESSAGE_PAGE_SIZE } from '@shared/chat/rendererMessagePage'
import {
  appendSessionHistoryMessageSnapshot,
  getSessionHistoryLineageHead,
  rebuildCompletedMessageProjectionFromCurrentRollout,
} from './session-history-lineage'
import { requireContextCompactionSessionHistoryState } from './context-compaction-schema'
import {
  bumpSessionHistoryRevision,
  getDb,
  getMessagePageFromDatabase,
  getSessionByIdFromDatabase,
  type DbMessage,
  type DbSession,
  type DbSessionHistoryMutationResult,
} from './app-database'
import { hasValidPersistedUserTurnAttachments } from './persisted-user-turn-attachments'
import {
  assertEmptyUnassignedHarnessSessionTranscriptInDatabase,
  assertHarnessSessionTranscriptOwnerInDatabase,
  claimHarnessSessionTranscriptOwnerInDatabase,
  resolveHarnessSessionTranscriptOwnerInDatabase,
} from './harness-session-transcript-owner'
import { updateSessionMessageCountAfterHistoryMutation } from './product-visible-message-count'
import { deriveFirstUserSessionTitle } from './first-user-session-title'
import { inspectOrdinaryChatSessionAdmissibilityInDatabase } from './ordinary-chat-session-admissibility'
import { CHAT_USER_TURN_QUOTES_METADATA_KEY, type ChatUserTurnDraftQuote } from '@shared/chat/chatUserTurnDraft'
import { assertFreshUserAdmissionDuringHistoryRewind, commitSessionHistoryRewindOnUserAdmission, hasPersistedUserTurnQuoteContent } from './session-history-rewind-state'

const selectionAiOwnerAuthorities = new WeakSet<object>()

type SelectionAiOwnerAuthority = Readonly<{ sessionId: string }>

export function issueSelectionAiCanonicalUserAdmissionAuthority(
  sessionId: string,
): unknown {
  const authority = Object.freeze({ sessionId })
  selectionAiOwnerAuthorities.add(authority)
  return authority
}

export interface CanonicalUserTurnAttachment {
  readonly type: 'image' | 'file'
  readonly name: string
  readonly mimeType?: string
  readonly content: string
  readonly storedFile?: ChatStoredFile
  readonly source?: ChatAttachmentSource
  readonly annotationIds?: readonly string[]
}

export interface CanonicalUserTurnAdmissionInput {
  readonly sessionId: string
  readonly messageId: string
  readonly displayContent: string
  readonly modelContent: string
  readonly attachments: readonly CanonicalUserTurnAttachment[]
  readonly quotes?: readonly ChatUserTurnDraftQuote[]
  readonly capturedContext?: ConversationContextMetadata
}

export interface CanonicalUserTurnDatabaseAdmissionInput
  extends CanonicalUserTurnAdmissionInput {
  /** Main-owned metadata merged into the canonical durable user snapshot. */
  readonly canonicalMetadata?: Readonly<Record<string, unknown>>
  /** Main-owned timestamp for a larger enclosing transaction. */
  readonly timestamp?: number
  /** Opaque Main-only owner proof for the dedicated Selection AI admission path. */
  readonly selectionAiOwnerAuthority?: unknown
}

export interface CanonicalExistingUserTurnClaimInput {
  readonly sessionId: string
  readonly messageId: string
  readonly displayContent: string
  readonly modelContent: string
}

export interface CanonicalUserTurnAdmissionResult extends DbSessionHistoryMutationResult {
  readonly status: 'inserted' | 'replayed'
  readonly session: DbSession
}

export class CanonicalUserTurnAdmissionError extends Error {
  constructor(
    readonly code:
      | 'chat_user_turn_replay_diverged'
      | 'chat_user_turn_session_missing'
      | 'chat_user_turn_session_trashed'
      | 'chat_user_turn_session_reserved',
  ) {
    super(code)
    this.name = 'CanonicalUserTurnAdmissionError'
  }
}

type PersistedUserTurnRow = {
  role: string
  content: string
  backendType: string | null
  modelId: string | null
  modelLabel: string | null
  providerLabel: string | null
  thinking: string | null
  historySequence: number
  isComplete: number
  agentName: string | null
  segments: string | null
  toolCalls: string | null
  attachments: string | null
  metadata: string | null
}

function serializeAttachments(attachments: readonly CanonicalUserTurnAttachment[]): string | null {
  if (attachments.length === 0) return null
  return JSON.stringify(attachments.map((attachment) => ({
    type: attachment.type,
    name: attachment.name,
    mimeType: attachment.mimeType ?? null,
    content: attachment.content,
    ...(attachment.storedFile ? { storedFile: attachment.storedFile } : {}),
    preview: null,
    ...(attachment.source ? { source: attachment.source } : {}),
    ...(attachment.annotationIds ? { annotationIds: attachment.annotationIds } : {}),
  })))
}

function serializeMetadata(input: CanonicalUserTurnDatabaseAdmissionInput): string | null {
  if (
    input.canonicalMetadata
    && (
      Object.prototype.hasOwnProperty.call(input.canonicalMetadata, 'modelContent')
      || Object.prototype.hasOwnProperty.call(input.canonicalMetadata, 'capturedContext')
    )
  ) {
    throw new Error('chat_user_turn_canonical_metadata_reserved_key')
  }
  const metadata: Record<string, unknown> = { ...(input.canonicalMetadata ?? {}) }
  if (input.quotes !== undefined) {
    metadata[CHAT_USER_TURN_QUOTES_METADATA_KEY] = { schemaVersion: 1, quotes: input.quotes }
  }
  if (input.modelContent !== input.displayContent) {
    metadata.modelContent = input.modelContent
  }
  if (input.capturedContext) {
    metadata.capturedContext = input.capturedContext
  }
  return Object.keys(metadata).length > 0 ? JSON.stringify(metadata) : null
}

function readExisting(
  database: Database.Database,
  sessionId: string,
  messageId: string,
): PersistedUserTurnRow | undefined {
  return database.prepare(`
    SELECT
      role,
      content,
      backend_type AS backendType,
      model_id AS modelId,
      model_label AS modelLabel,
      provider_label AS providerLabel,
      thinking,
      history_sequence AS historySequence,
      is_complete AS isComplete,
      agent_name AS agentName,
      segments,
      tool_calls AS toolCalls,
      attachments,
      metadata
    FROM messages
    WHERE session_id = ? AND id = ?
  `).get(sessionId, messageId) as PersistedUserTurnRow | undefined
}

function isExactReplay(
  row: PersistedUserTurnRow,
  content: string,
  attachments: string | null,
  metadata: string | null,
): boolean {
  return row.role === 'user'
    && row.content === content
    && row.backendType === null
    && row.modelId === null
    && row.modelLabel === null
    && row.providerLabel === null
    && row.thinking === null
    && Number.isSafeInteger(row.historySequence)
    && row.historySequence > 0
    && row.isComplete === 1
    && row.agentName === null
    && row.segments === null
    && row.toolCalls === null
    && row.attachments === attachments
    && row.metadata === metadata
}

function readPersistedModelContent(row: PersistedUserTurnRow): string {
  if (!row.metadata) return row.content
  let metadata: unknown
  try {
    metadata = JSON.parse(row.metadata)
  } catch {
    throw new CanonicalUserTurnAdmissionError('chat_user_turn_replay_diverged')
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return row.content
  }
  if (!Object.prototype.hasOwnProperty.call(metadata, 'modelContent')) {
    return row.content
  }
  const modelContent = (metadata as { modelContent?: unknown }).modelContent
  if (typeof modelContent !== 'string') {
    throw new CanonicalUserTurnAdmissionError('chat_user_turn_replay_diverged')
  }
  return modelContent
}

function requireAdmissibleSession(
  database: Database.Database,
  sessionId: string,
  selectionAiOwnerAuthority?: unknown,
): DbSession {
  const admission = inspectOrdinaryChatSessionAdmissibilityInDatabase(database, sessionId)
  if (admission.status === 'missing') {
    throw new CanonicalUserTurnAdmissionError('chat_user_turn_session_missing')
  }
  if (admission.status === 'trashed') {
    throw new CanonicalUserTurnAdmissionError('chat_user_turn_session_trashed')
  }
  if (admission.status === 'admissible') return admission.session
  if (
    !selectionAiOwnerAuthority
    || typeof selectionAiOwnerAuthority !== 'object'
    || !selectionAiOwnerAuthorities.has(selectionAiOwnerAuthority)
    || (selectionAiOwnerAuthority as SelectionAiOwnerAuthority).sessionId !== sessionId
  ) {
    throw new CanonicalUserTurnAdmissionError('chat_user_turn_session_reserved')
  }
  return admission.session
}

function buildResult(
  database: Database.Database,
  sessionId: string,
  status: CanonicalUserTurnAdmissionResult['status'],
): CanonicalUserTurnAdmissionResult {
  const session = getSessionByIdFromDatabase(database, sessionId)
  if (!session) throw new CanonicalUserTurnAdmissionError('chat_user_turn_session_missing')
  const state = requireContextCompactionSessionHistoryState(database, sessionId)
  return {
    status,
    session,
    sessionId,
    messageCount: session.messageCount,
    historyRevision: state.revision,
    messagePage: getMessagePageFromDatabase(database, {
      sessionId,
      limit: RENDERER_MESSAGE_PAGE_SIZE,
    }),
  }
}

/**
 * Main-only canonical admission for a newly composed user turn.
 *
 * The Renderer never controls role, timestamps, history sequence, completion,
 * provider attribution, or metadata. A repeated id is accepted only when its
 * complete semantic payload is byte-identical to the original admission.
 */
export function admitCanonicalUserTurn(
  input: CanonicalUserTurnAdmissionInput,
): CanonicalUserTurnAdmissionResult {
  const database = getDb()
  return database.transaction(() => admitCanonicalUserTurnInDatabase(database, {
    sessionId: input.sessionId,
    messageId: input.messageId,
    displayContent: input.displayContent,
    modelContent: input.modelContent,
    attachments: input.attachments,
    ...(input.quotes === undefined ? {} : { quotes: input.quotes }),
    ...(input.capturedContext ? { capturedContext: input.capturedContext } : {}),
  })).immediate()
}

/** Transaction-aware form used when session creation and first turn are atomic. */
export function admitCanonicalUserTurnInDatabase(
  database: Database.Database,
  input: CanonicalUserTurnDatabaseAdmissionInput,
): CanonicalUserTurnAdmissionResult {
  if (!database.inTransaction) {
    throw new Error('chat_user_turn_transaction_required')
  }
  const sessionId = input.sessionId.trim()
  requireAdmissibleSession(database, sessionId, input.selectionAiOwnerAuthority)
  const transcriptOwner = resolveHarnessSessionTranscriptOwnerInDatabase(database, sessionId)
  if (transcriptOwner === 'unassigned_v1') {
    assertEmptyUnassignedHarnessSessionTranscriptInDatabase(database, sessionId)
  } else {
    assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
  }
  getSessionHistoryLineageHead(database, sessionId)
  rebuildCompletedMessageProjectionFromCurrentRollout(database, sessionId)
  const state = requireContextCompactionSessionHistoryState(database, sessionId)
  const attachments = serializeAttachments(input.attachments)
  const metadata = serializeMetadata(input)
  const existing = readExisting(database, sessionId, input.messageId)
  if (existing) {
    assertFreshUserAdmissionDuringHistoryRewind(database, sessionId, input.messageId)
    // Replay validates legacy-owned state only. It must never turn an existing
    // row into authority to claim an explicitly unassigned session.
    assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
    if (!isExactReplay(existing, input.displayContent, attachments, metadata)) {
      throw new CanonicalUserTurnAdmissionError('chat_user_turn_replay_diverged')
    }
    return buildResult(database, sessionId, 'replayed')
  }

  const timestamp = input.timestamp ?? Date.now()
  if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
    throw new Error('chat_user_turn_timestamp_invalid')
  }
  const historySequence = state.nextSequence
  const message: DbMessage & { historySequence: number } = {
    id: input.messageId,
    sessionId,
    role: 'user',
    content: input.displayContent,
    backendType: null,
    modelId: null,
    modelLabel: null,
    providerLabel: null,
    timestamp,
    historySequence,
    isComplete: true,
    ...(attachments ? { attachments } : {}),
    metadata,
  }
  if (transcriptOwner === 'unassigned_v1') {
    claimHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
  } else {
    assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
  }
  appendSessionHistoryMessageSnapshot(database, { sessionId, message })
  const inserted = database.prepare(`
    INSERT INTO messages (
      id, session_id, role, content, backend_type, model_id, model_label,
      provider_label, thinking, timestamp, history_sequence, is_complete,
      agent_name, segments, tool_calls, attachments, metadata
    ) VALUES (?, ?, 'user', ?, NULL, NULL, NULL, NULL, NULL, ?, ?, 1, NULL, NULL, NULL, ?, ?)
  `).run(
    input.messageId,
    sessionId,
    input.displayContent,
    timestamp,
    historySequence,
    attachments,
    metadata,
  )
  if (inserted.changes !== 1) {
    throw new Error('chat_user_turn_insert_failed')
  }
  bumpSessionHistoryRevision(database, sessionId, historySequence + 1)

  const messageCount = updateSessionMessageCountAfterHistoryMutation(
    database,
    sessionId,
    timestamp,
  )
  const sessionBefore = requireAdmissibleSession(
    database,
    sessionId,
    input.selectionAiOwnerAuthority,
  )
  const title = deriveFirstUserSessionTitle({
    currentTitle: sessionBefore.title,
    messageCount,
    userContent: input.displayContent,
  })
  const titleUpdated = title
    ? database.prepare(`
        UPDATE sessions
        SET title = ?
        WHERE id = ?
      `).run(title, sessionId)
    : undefined
  if (titleUpdated && titleUpdated.changes !== 1) {
    throw new Error('chat_user_turn_session_projection_failed')
  }
  commitSessionHistoryRewindOnUserAdmission(database, sessionId, input.messageId, timestamp)
  return buildResult(database, sessionId, 'inserted')
}

/**
 * Validates the continuation-like claim used by edit/resend. This path never
 * creates transcript state: the identified completed user row must already be
 * the current durable turn and must carry the exact display and model bytes.
 */
export function validateCanonicalExistingUserTurn(
  input: CanonicalExistingUserTurnClaimInput,
): void {
  const database = getDb()
  database.transaction(() => {
    const sessionId = input.sessionId.trim()
    assertFreshUserAdmissionDuringHistoryRewind(database, sessionId, input.messageId)
    requireAdmissibleSession(database, sessionId)
    assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
    getSessionHistoryLineageHead(database, sessionId)
    rebuildCompletedMessageProjectionFromCurrentRollout(database, sessionId)
    const row = readExisting(database, sessionId, input.messageId)
    if (
      !row
      || row.role !== 'user'
      || row.content !== input.displayContent
      || readPersistedModelContent(row) !== input.modelContent
      || (
        !input.displayContent.trim()
        && !hasValidPersistedUserTurnAttachments(row.attachments)
        && !hasPersistedUserTurnQuoteContent(row.metadata)
      )
      || !Number.isSafeInteger(row.historySequence)
      || row.historySequence < 1
      || row.isComplete !== 1
    ) {
      throw new CanonicalUserTurnAdmissionError('chat_user_turn_replay_diverged')
    }
    const laterCompletedTurn = database.prepare(`
      SELECT 1 AS found
      FROM messages
      WHERE session_id = ?
        AND history_sequence > ?
        AND is_complete = 1
        AND role IN ('user', 'assistant')
      LIMIT 1
    `).get(sessionId, row.historySequence) as { found: number } | undefined
    if (laterCompletedTurn) {
      throw new CanonicalUserTurnAdmissionError('chat_user_turn_replay_diverged')
    }
  })()
}
