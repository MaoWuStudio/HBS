// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

import { CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE } from './context-compaction-schema'
import { assertHarnessSessionTranscriptOwnerInDatabase } from './harness-session-transcript-owner'

/** Last-resort ownership gate shared by every legacy history revision writer. */
export function bumpSessionHistoryRevision(
  database: Database.Database,
  sessionId: string,
  nextSequence?: number,
): void {
  assertHarnessSessionTranscriptOwnerInDatabase(database, sessionId, 'legacy')
  const result = nextSequence === undefined
    ? database.prepare(`
        UPDATE ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
        SET revision = revision + 1
        WHERE session_id = ?
      `).run(sessionId)
    : database.prepare(`
        UPDATE ${CONTEXT_COMPACTION_SESSION_HISTORY_STATE_TABLE}
        SET
          revision = revision + 1,
          next_sequence = MAX(next_sequence, ?)
        WHERE session_id = ?
      `).run(nextSequence, sessionId)
  if (result.changes !== 1) {
    throw new Error(`Cannot advance message history revision for session "${sessionId}".`)
  }
}
