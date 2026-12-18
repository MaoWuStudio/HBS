// SPDX-License-Identifier: MPL-2.0
import {
  getDb,
  type DbMessage,
} from '../app-database'
import { requireContextCompactionSessionHistoryState } from '../context-compaction-schema'
import { assertHarnessSessionTranscriptOwnerInDatabase } from '../harness-session-transcript-owner'
import { bumpSessionHistoryRevision } from '../legacy-session-history-revision'
import { updateSessionMessageCountAfterHistoryMutation } from '../product-visible-message-count'
import {
  appendSessionHistoryMessageSnapshot,
  getSessionHistoryLineageHead,
  materializeSessionHistoryRollout,
  rebuildCompletedMessageProjectionFromCurrentRollout,
} from '../session-history-lineage'

function requireFixtureIdentity(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || value.trim() !== value) {
    throw new Error(`legacy_session_history_fixture_${label}_invalid`)
  }
  return value
}

/**
 * Test-only, insert-only history seeding for legacy HBS sessions.
 *
 * This deliberately is not an upsert API: it rejects empty batches, duplicate
 * identities, updates, replays and overwrites. Completed rows are first
 * appended to the immutable rollout; incomplete rows exist only to reproduce
 * pre-Main-authority live projections for recovery and corruption tests.
 */
export function appendLegacySessionHistoryForTest(
  sessionIdInput: string,
  messages: readonly Readonly<DbMessage>[],
): void {
  const sessionId = requireFixtureIdentity(sessionIdInput, 'session_id')
  if (messages.length === 0) {
    throw new Error('legacy_session_history_fixture_empty_batch_forbidden')
  }
  const database = getDb()
  database.transaction(() => {
    assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
    getSessionHistoryLineageHead(database, sessionId)
    requireContextCompactionSessionHistoryState(database, sessionId)

    const existingIds = new Set(
      materializeSessionHistoryRollout(database, { sessionId }).map((message) => message.id),
    )
    const projectionRows = database.prepare(`
      SELECT id
      FROM messages
      WHERE session_id = ?
    `).all(sessionId) as Array<{ id: string }>
    for (const row of projectionRows) existingIds.add(row.id)

    let latestTimestamp = 0
    for (const messageInput of messages) {
      const messageId = requireFixtureIdentity(messageInput.id, 'message_id')
      if (messageInput.sessionId !== sessionId) {
        throw new Error('legacy_session_history_fixture_session_mismatch')
      }
      if (existingIds.has(messageId)) {
        throw new Error('legacy_session_history_fixture_duplicate_forbidden')
      }
      if (
        typeof messageInput.isComplete !== 'boolean'
        || !Number.isSafeInteger(messageInput.timestamp)
        || messageInput.timestamp < 0
      ) {
        throw new Error('legacy_session_history_fixture_message_invalid')
      }
      const state = requireContextCompactionSessionHistoryState(database, sessionId)
      const historySequence = state.nextSequence
      if (
        messageInput.historySequence !== undefined
        && messageInput.historySequence !== historySequence
      ) {
        throw new Error('legacy_session_history_fixture_sequence_mismatch')
      }
      const message = {
        ...messageInput,
        sessionId,
        historySequence,
      }
      if (message.isComplete) {
        appendSessionHistoryMessageSnapshot(database, { sessionId, message })
      } else {
        const inserted = database.prepare(`
          INSERT INTO messages (
            id, session_id, role, content, backend_type, model_id, model_label,
            provider_label, thinking, timestamp, history_sequence, is_complete,
            agent_name, segments, tool_calls, attachments, metadata
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
        `).run(
          message.id,
          message.sessionId,
          message.role,
          message.content,
          message.backendType ?? null,
          message.modelId ?? null,
          message.modelLabel ?? null,
          message.providerLabel ?? null,
          message.thinking ?? null,
          message.timestamp,
          message.historySequence,
          message.agentName ?? null,
          message.segments ?? null,
          message.toolCalls ?? null,
          message.attachments ?? null,
          message.metadata ?? null,
        )
        if (inserted.changes !== 1) {
          throw new Error('legacy_session_history_fixture_insert_failed')
        }
      }
      bumpSessionHistoryRevision(database, sessionId, historySequence + 1)
      existingIds.add(messageId)
      latestTimestamp = Math.max(latestTimestamp, message.timestamp)
    }

    rebuildCompletedMessageProjectionFromCurrentRollout(database, sessionId)
    updateSessionMessageCountAfterHistoryMutation(database, sessionId, latestTimestamp)
  }).immediate()
}
