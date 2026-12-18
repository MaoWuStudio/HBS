// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE } from './product-visible-message-count'

export const LATEST_USER_MESSAGE_INDEX = 'idx_messages_latest_user'
export const LATEST_USER_MESSAGE_PREDICATE = "role = 'user'"
export const INTERRUPTED_ASSISTANT_MESSAGE_INDEX = 'idx_messages_interrupted_assistant'
export const INTERRUPTED_ASSISTANT_MESSAGE_PREDICATE =
  "role = 'assistant' AND is_complete = 0"

/** Partial indexes for bounded history views and one-shot startup recovery. */
export function ensureMessageReadIndexes(database: Database.Database): void {
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_history_identity
      ON messages(session_id, history_sequence, id, role, is_complete);
    DROP INDEX IF EXISTS idx_messages_session;
    CREATE INDEX IF NOT EXISTS idx_messages_visible_history
      ON messages(session_id, history_sequence)
      WHERE ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE};
    CREATE INDEX IF NOT EXISTS ${LATEST_USER_MESSAGE_INDEX}
      ON messages(session_id, history_sequence DESC)
      WHERE ${LATEST_USER_MESSAGE_PREDICATE};
    CREATE INDEX IF NOT EXISTS ${INTERRUPTED_ASSISTANT_MESSAGE_INDEX}
      ON messages(session_id)
      WHERE ${INTERRUPTED_ASSISTANT_MESSAGE_PREDICATE};
  `)
}
