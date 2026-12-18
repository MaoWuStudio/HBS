// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { RuntimeCapabilitySystemDiagnosticMessage } from '@shared/runtime/capabilities/runtimeCapabilitySystemDiagnostic'
import { RENDERER_MESSAGE_PAGE_SIZE } from '@shared/chat/rendererMessagePage'
import {
  bumpSessionHistoryRevision,
  getDb,
  getMessagePageFromDatabase,
  getSessionById,
  isSessionTrashedMetadata,
  type DbMessage,
  type DbSession,
  type DbSessionHistoryMutationResult,
} from './app-database'
import {
  invalidateContextCompactionCheckpointsFromSequence,
  requireContextCompactionSessionHistoryState,
} from './context-compaction-schema'
import {
  appendSessionHistoryMessageSnapshot,
  getSessionHistoryLineageHead,
  rebuildCompletedMessageProjectionFromCurrentRollout,
} from './session-history-lineage'
import { assertHarnessSessionTranscriptOwnerInDatabase } from './harness-session-transcript-owner'
import { updateSessionMessageCountAfterHistoryMutation } from './product-visible-message-count'

export interface RuntimeCapabilitySystemDiagnosticCommitInput {
  readonly sessionId: string
  readonly message: RuntimeCapabilitySystemDiagnosticMessage
}

export interface RuntimeCapabilitySystemDiagnosticCommitResult
extends DbSessionHistoryMutationResult {
  readonly status: 'inserted' | 'replayed'
  readonly message: DbMessage
  readonly session: DbSession
}

type PersistedDiagnosticRow = Omit<DbMessage, 'isComplete'> & { isComplete: number }

function normalizedIdentity(value: unknown, code: string): string {
  if (typeof value !== 'string') throw new Error(code)
  const normalized = value.trim()
  if (
    !normalized
    || normalized !== value
    || Buffer.byteLength(normalized, 'utf8') > 1_024
    || /[\0\r\n]/u.test(normalized)
  ) {
    throw new Error(code)
  }
  return normalized
}

function canonicalMessage(
  input: RuntimeCapabilitySystemDiagnosticCommitInput,
  sessionId: string,
): DbMessage {
  const messageId = normalizedIdentity(
    input.message.id,
    'runtime_capability_diagnostic_message_id_invalid',
  )
  if (
    input.message.role !== 'system'
    || typeof input.message.content !== 'string'
    || typeof input.message.timestamp !== 'number'
    || !Number.isFinite(input.message.timestamp)
    || input.message.timestamp < 0
    || input.message.isComplete !== true
    || !input.message.meta
  ) {
    throw new Error('runtime_capability_diagnostic_message_invalid')
  }
  return {
    id: messageId,
    sessionId,
    role: 'system',
    content: input.message.content,
    backendType: null,
    modelId: null,
    modelLabel: null,
    providerLabel: null,
    timestamp: Math.floor(input.message.timestamp),
    isComplete: true,
    metadata: JSON.stringify(input.message.meta),
  }
}

function readExisting(
  database: Database.Database,
  sessionId: string,
  messageId: string,
): PersistedDiagnosticRow | undefined {
  return database.prepare(`
    SELECT
      id,
      session_id AS sessionId,
      role,
      content,
      backend_type AS backendType,
      model_id AS modelId,
      model_label AS modelLabel,
      provider_label AS providerLabel,
      thinking,
      timestamp,
      history_sequence AS historySequence,
      is_complete AS isComplete,
      agent_name AS agentName,
      segments,
      tool_calls AS toolCalls,
      attachments,
      metadata
    FROM messages
    WHERE session_id = ? AND id = ?
  `).get(sessionId, messageId) as PersistedDiagnosticRow | undefined
}

function isExactReplay(existing: PersistedDiagnosticRow, message: DbMessage): boolean {
  return existing.id === message.id
    && existing.sessionId === message.sessionId
    && existing.role === message.role
    && existing.content === message.content
    && existing.backendType === null
    && existing.modelId === null
    && existing.modelLabel === null
    && existing.providerLabel === null
    && existing.thinking == null
    && existing.timestamp === message.timestamp
    && Number.isSafeInteger(existing.historySequence)
    && existing.historySequence! > 0
    && existing.isComplete === 1
    && existing.agentName == null
    && existing.segments == null
    && existing.toolCalls == null
    && existing.attachments == null
    && existing.metadata === message.metadata
}

function buildResult(
  database: Database.Database,
  status: RuntimeCapabilitySystemDiagnosticCommitResult['status'],
  message: DbMessage,
  messageCount: number,
): RuntimeCapabilitySystemDiagnosticCommitResult {
  const session = getSessionById(message.sessionId)
  if (!session) throw new Error('runtime_capability_diagnostic_session_missing')
  const state = requireContextCompactionSessionHistoryState(database, message.sessionId)
  return {
    status,
    message,
    session,
    sessionId: message.sessionId,
    messageCount,
    historyRevision: state.revision,
    messagePage: getMessagePageFromDatabase(database, {
      sessionId: message.sessionId,
      limit: RENDERER_MESSAGE_PAGE_SIZE,
    }),
  }
}

/** Main-only append boundary for typed runtime capability system diagnostics. */
export function commitRuntimeCapabilitySystemDiagnostic(
  input: RuntimeCapabilitySystemDiagnosticCommitInput,
): RuntimeCapabilitySystemDiagnosticCommitResult {
  const database = getDb()
  return database.transaction(() => {
    const sessionId = normalizedIdentity(
      input.sessionId,
      'runtime_capability_diagnostic_session_id_invalid',
    )
    const session = getSessionById(sessionId)
    if (!session) throw new Error('runtime_capability_diagnostic_session_missing')
    if (isSessionTrashedMetadata(session.metadata)) {
      throw new Error('runtime_capability_diagnostic_session_trashed')
    }
    assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
    getSessionHistoryLineageHead(database, sessionId)
    rebuildCompletedMessageProjectionFromCurrentRollout(database, sessionId)
    const state = requireContextCompactionSessionHistoryState(database, sessionId)
    const message = canonicalMessage(input, sessionId)
    const existing = readExisting(database, sessionId, message.id)
    if (existing) {
      if (!isExactReplay(existing, message)) {
        throw new Error('runtime_capability_diagnostic_replay_diverged')
      }
      const messageCount = updateSessionMessageCountAfterHistoryMutation(
        database,
        sessionId,
        message.timestamp,
      )
      return buildResult(database, 'replayed', {
        ...message,
        historySequence: existing.historySequence,
      }, messageCount)
    }

    const historySequence = state.nextSequence
    const canonical = { ...message, historySequence }
    appendSessionHistoryMessageSnapshot(database, {
      sessionId,
      message: canonical,
    })
    const inserted = database.prepare(`
      INSERT INTO messages (
        id, session_id, role, content, backend_type, model_id, model_label,
        provider_label, thinking, timestamp, history_sequence, is_complete,
        agent_name, segments, tool_calls, attachments, metadata
      ) VALUES (?, ?, 'system', ?, NULL, NULL, NULL, NULL, NULL, ?, ?, 1, NULL, NULL, NULL, NULL, ?)
    `).run(
      canonical.id,
      sessionId,
      canonical.content,
      canonical.timestamp,
      historySequence,
      canonical.metadata,
    )
    if (inserted.changes !== 1) {
      throw new Error('runtime_capability_diagnostic_insert_failed')
    }
    invalidateContextCompactionCheckpointsFromSequence(database, sessionId, historySequence)
    bumpSessionHistoryRevision(database, sessionId, historySequence + 1)
    const messageCount = updateSessionMessageCountAfterHistoryMutation(
      database,
      sessionId,
      canonical.timestamp,
    )
    return buildResult(database, 'inserted', canonical, messageCount)
  })()
}
