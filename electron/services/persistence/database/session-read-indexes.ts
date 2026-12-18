// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'

export const TRASHED_SESSION_INDEX = 'idx_sessions_trashed_at'
export const MISSING_WEB_SEARCH_EXECUTION_INDEX = 'idx_sessions_missing_web_search_exec'

/**
 * Keep this predicate aligned with isSessionTrashedMetadata(). The CASE guard
 * preserves the legacy behavior for null or malformed metadata while keeping
 * SQLite from evaluating json_extract against invalid JSON.
 */
export const TRASHED_SESSION_SQL_PREDICATE = `
  CASE
    WHEN json_valid(metadata)
    THEN COALESCE(
      json_extract(metadata, '$.trashKind') = 'session'
        AND json_type(metadata, '$.trashedAt') = 'text',
      0
    )
    ELSE 0
  END
`

export const AGENT_TASK_SESSION_SQL_PREDICATE = `
  CASE
    WHEN json_valid(metadata) AND json_type(metadata) = 'object'
    THEN json_type(metadata, '$."${AGENT_TASK_METADATA_KEY}"') IS NOT NULL
    ELSE 0
  END
`

export const MISSING_WEB_SEARCH_EXECUTION_SQL_PREDICATE = `
  metadata IS NULL OR (
    CASE
      WHEN json_valid(metadata)
      THEN json_type(metadata, '$.webSearchExecution') IS NULL
      ELSE 0
    END
  )
`

/** Keeps the persistent Trash view and startup migrations proportional to matching rows. */
export function ensureSessionReadIndexes(database: Database.Database): void {
  database.exec(`
    CREATE INDEX IF NOT EXISTS ${TRASHED_SESSION_INDEX}
      ON sessions(json_extract(metadata, '$.trashedAt') DESC)
      WHERE ${TRASHED_SESSION_SQL_PREDICATE};
    CREATE INDEX IF NOT EXISTS idx_sessions_trash_item_id
      ON sessions(json_extract(metadata, '$.trashItemId'))
      WHERE ${TRASHED_SESSION_SQL_PREDICATE};
    CREATE INDEX IF NOT EXISTS ${MISSING_WEB_SEARCH_EXECUTION_INDEX}
      ON sessions(id)
      WHERE ${MISSING_WEB_SEARCH_EXECUTION_SQL_PREDICATE};
  `)
}
