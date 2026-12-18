// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

export const CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE =
  'context_compaction_session_segments' as const
export const CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE =
  'context_compaction_session_history_state' as const
export const MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE =
  'main_provider_user_content_projections' as const
export const CONTEXT_COMPACTION_SESSION_MAX_SEGMENT_BYTES = Number.MAX_SAFE_INTEGER
export const CONTEXT_COMPACTION_CHECKPOINT_KIND = 'history-replacement'
export const CONTEXT_COMPACTION_PROJECTION_KEY =
  'host-plaintext-main-user-projection' as const

export interface ContextCompactionSessionHistoryState {
  readonly revision: number
  readonly nextSequence: number
}

/** Durable per-session history state is absent or internally inconsistent. */
export class ContextCompactionSessionHistoryIntegrityError extends Error {
  constructor(readonly sessionId: string, message: string) {
    super(message)
    this.name = 'ContextCompactionSessionHistoryIntegrityError'
  }
}

function createMainProviderUserContentProjectionSchema(
  database: Database.Database,
): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE} (
      session_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      history_sequence INTEGER NOT NULL CHECK (history_sequence >= 1),
      schema_version INTEGER NOT NULL CHECK (schema_version >= 1),
      projection_key TEXT NOT NULL,
      persisted_content_hash TEXT NOT NULL,
      summary_safe_content TEXT NOT NULL,
      summary_safe_content_hash TEXT NOT NULL,
      provider_content TEXT NOT NULL,
      provider_content_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, message_id),
      UNIQUE (session_id, history_sequence),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
      FOREIGN KEY (session_id, message_id)
        REFERENCES messages(session_id, id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_main_provider_user_content_projections_session
      ON ${MAIN_PROVIDER_USER_CONTENT_PROJECTIONS_TABLE}(session_id, history_sequence);
  `)
}

export function initializeContextCompactionSessionHistoryState(
  database: Database.Database,
  sessionId: string,
): ContextCompactionSessionHistoryState {
  const inserted = database.prepare(`
    INSERT INTO ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE} (
      session_id,
      revision,
      next_sequence
    ) VALUES (?, 0, 1)
  `).run(sessionId)
  if (inserted.changes !== 1) {
    throw new Error(`Cannot initialize message history state for session "${sessionId}".`)
  }
  return requireContextCompactionSessionHistoryState(database, sessionId)
}

export function requireContextCompactionSessionHistoryState(
  database: Database.Database,
  sessionId: string,
): ContextCompactionSessionHistoryState {
  const row = database.prepare(`
    SELECT revision, next_sequence AS nextSequence
    FROM ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
    WHERE session_id = ?
  `).get(sessionId) as ContextCompactionSessionHistoryState | undefined
  if (!row) {
    throw new ContextCompactionSessionHistoryIntegrityError(
      sessionId,
      `Session "${sessionId}" is missing its message history state.`,
    )
  }
  return row
}

export function invalidateContextCompactionCheckpointsFromSequence(
  database: Database.Database,
  sessionId: string,
  historySequence: number,
): number {
  const normalizedSequence = Math.max(1, Math.floor(historySequence))
  return database.prepare(`
    DELETE FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
    WHERE session_id = ?
      AND prefix_end_sequence >= ?
  `).run(sessionId, normalizedSequence).changes
}

export function ensureContextCompactionSessionSchema(
  database: Database.Database,
): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE} (
      session_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
      next_sequence INTEGER NOT NULL DEFAULT 1 CHECK (next_sequence >= 1),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE} (
      session_id TEXT NOT NULL,
      segment_id TEXT NOT NULL,
      parent_segment_id TEXT,
      segment_json TEXT NOT NULL,
      segment_bytes INTEGER NOT NULL CHECK (segment_bytes > 0),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      checkpoint_kind TEXT NOT NULL CHECK (
        checkpoint_kind = '${CONTEXT_COMPACTION_CHECKPOINT_KIND}'
      ),
      prefix_end_sequence INTEGER NOT NULL CHECK (prefix_end_sequence >= 0),
      prefix_end_message_id TEXT,
      source_history_revision INTEGER NOT NULL CHECK (source_history_revision >= 0),
      projection_key TEXT NOT NULL,
      PRIMARY KEY (session_id, segment_id),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
  `)

  createMainProviderUserContentProjectionSchema(database)

  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_context_compaction_session_segments_session
      ON ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}(session_id, updated_at DESC);
    CREATE INDEX IF NOT EXISTS idx_context_compaction_session_segments_boundary
      ON ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}(
        session_id,
        checkpoint_kind,
        prefix_end_sequence DESC,
        updated_at DESC
      );
  `)
}

export function clearSessionMessagesAndContextCompactionCheckpoints(
  database: Database.Database,
  sessionId: string,
): void {
  database.transaction(() => {
    requireContextCompactionSessionHistoryState(database, sessionId)
    database.prepare(`
      DELETE FROM ${CONTEXT_COMPACTION_SESSION_SEGMENTS_TABLE}
      WHERE session_id = ?
    `).run(sessionId)
    database.prepare('DELETE FROM messages WHERE session_id = ?').run(sessionId)
    database.prepare(`
      UPDATE ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
      SET revision = revision + 1
      WHERE session_id = ?
    `).run(sessionId)
  })()
}
