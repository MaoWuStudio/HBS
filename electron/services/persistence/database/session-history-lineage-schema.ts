// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { ensureSessionImageSchema } from './session-image-storage'
import { ensureSessionTextSchema } from './session-text-storage'

export const SESSION_HISTORY_ROLLOUTS_TABLE = 'session_history_rollouts' as const
export const SESSION_HISTORY_ENTRIES_TABLE = 'session_history_entries' as const
export const SESSION_HISTORY_HEADS_TABLE = 'session_history_heads' as const
export const SESSION_HISTORY_REWINDS_TABLE = 'session_history_rewinds' as const
export const SESSION_HISTORY_LINEAGE_SCHEMA_VERSION = 3 as const
export const SESSION_HISTORY_LINEAGE_OPERATION_KINDS = [
  'initial',
  'edit_resend',
  'regenerate',
  'revert',
  'branch_reference',
] as const
export type SessionHistoryLineageOperationKind =
  typeof SESSION_HISTORY_LINEAGE_OPERATION_KINDS[number]

const OPERATION_KIND_SQL = SESSION_HISTORY_LINEAGE_OPERATION_KINDS
  .map((operation) => `'${operation}'`)
  .join(', ')

interface LineageTableNames {
  readonly rollouts: string
  readonly entries: string
  readonly heads: string
}

const CURRENT_TABLES: LineageTableNames = {
  rollouts: SESSION_HISTORY_ROLLOUTS_TABLE,
  entries: SESSION_HISTORY_ENTRIES_TABLE,
  heads: SESSION_HISTORY_HEADS_TABLE,
}

function createTables(database: Database.Database, tables: LineageTableNames): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${tables.rollouts} (
      rollout_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      history_base_rollout_id TEXT,
      history_base_end_ordinal_exclusive INTEGER,
      created_from_rollout_id TEXT,
      operation_kind TEXT NOT NULL,
      boundary_message_id TEXT,
      origin_session_id TEXT,
      origin_rollout_id TEXT,
      schema_version INTEGER NOT NULL DEFAULT ${SESSION_HISTORY_LINEAGE_SCHEMA_VERSION},
      created_at INTEGER NOT NULL,
      sealed_at INTEGER,
      CHECK (operation_kind IN (${OPERATION_KIND_SQL})),
      CHECK (
        (history_base_rollout_id IS NULL AND history_base_end_ordinal_exclusive IS NULL)
        OR (
          history_base_rollout_id IS NOT NULL
          AND history_base_end_ordinal_exclusive >= 0
        )
      )
    );

    CREATE TABLE IF NOT EXISTS ${tables.entries} (
      rollout_id TEXT NOT NULL,
      entry_ordinal INTEGER NOT NULL CHECK (entry_ordinal >= 0),
      message_id TEXT NOT NULL,
      history_sequence INTEGER NOT NULL CHECK (history_sequence >= 1),
      item_kind TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (rollout_id, entry_ordinal),
      FOREIGN KEY (rollout_id)
        REFERENCES ${tables.rollouts}(rollout_id)
        ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS ${tables.heads} (
      session_id TEXT PRIMARY KEY,
      current_rollout_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
      FOREIGN KEY (current_rollout_id)
        REFERENCES ${tables.rollouts}(rollout_id)
    );
  `)
}

function createIndexes(database: Database.Database): void {
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_session_history_rollouts_session
      ON ${SESSION_HISTORY_ROLLOUTS_TABLE}(session_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_session_history_rollouts_base
      ON ${SESSION_HISTORY_ROLLOUTS_TABLE}(history_base_rollout_id);
    CREATE INDEX IF NOT EXISTS idx_session_history_entries_message
      ON ${SESSION_HISTORY_ENTRIES_TABLE}(rollout_id, history_sequence, entry_ordinal);
    CREATE INDEX IF NOT EXISTS idx_session_history_entries_message_id
      ON ${SESSION_HISTORY_ENTRIES_TABLE}(rollout_id, message_id, entry_ordinal);
  `)
}

// Check the original recovery envelope once on write. Expanding a pending
// rewind can then validate recoverability without paging in auxiliary_json.
export const RECOVERABLE_REWIND_PREDICATE = `status IN ('pending','superseded') AND
  CASE WHEN json_valid(auxiliary_json) THEN json_type(auxiliary_json, '$.schemaVersion') IN ('integer','real')
    AND json_extract(auxiliary_json, '$.schemaVersion') = 1 ELSE 0 END`

function createRewindTable(database: Database.Database): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${SESSION_HISTORY_REWINDS_TABLE} (
      rewind_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      schema_version INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL CHECK (status IN ('pending', 'committed', 'undone', 'superseded')),
      original_rewind_id TEXT,
      source_rollout_id TEXT NOT NULL,
      source_end_ordinal_exclusive INTEGER NOT NULL CHECK (source_end_ordinal_exclusive >= 0),
      source_history_revision INTEGER NOT NULL CHECK (source_history_revision >= 0),
      rewound_rollout_id TEXT NOT NULL,
      boundary_message_id TEXT NOT NULL,
      boundary_history_sequence INTEGER NOT NULL CHECK (boundary_history_sequence >= 1),
      prefix_anchor_message_id TEXT,
      archived_turn_count INTEGER NOT NULL CHECK (archived_turn_count >= 1),
      created_at INTEGER NOT NULL,
      committed_message_id TEXT,
      committed_at INTEGER,
      auxiliary_json TEXT,
      UNIQUE (session_id, request_id),
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
      FOREIGN KEY (source_rollout_id) REFERENCES ${SESSION_HISTORY_ROLLOUTS_TABLE}(rollout_id)
    );
    CREATE INDEX IF NOT EXISTS idx_session_history_rewinds_recoverable
      ON ${SESSION_HISTORY_REWINDS_TABLE}(session_id, rewind_id) WHERE ${RECOVERABLE_REWIND_PREDICATE};
    CREATE UNIQUE INDEX IF NOT EXISTS idx_session_history_rewinds_pending
      ON ${SESSION_HISTORY_REWINDS_TABLE}(session_id) WHERE status = 'pending';
    CREATE INDEX IF NOT EXISTS idx_session_history_rewinds_session
      ON ${SESSION_HISTORY_REWINDS_TABLE}(session_id, created_at, rewind_id);
  `)
}

/**
 * Provider-neutral immutable rollout storage. `messages` is the current
 * materialized projection; a head selects one append-only rollout whose
 * optional HistoryPosition base references an immutable prefix.
 */
export function ensureSessionHistoryLineageSchema(database: Database.Database): void {
  createTables(database, CURRENT_TABLES)
  createIndexes(database)
  createRewindTable(database)
  ensureSessionImageSchema(database)
  ensureSessionTextSchema(database)
}
