// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { HARNESS_NESTED_TOOL_METADATA_KEY, readHarnessNestedToolSource, type HarnessMessage } from '@hongbaoshu/harness-core'

// Only canonical Host child records are hidden. Failed samplings and legacy
// metadata retain their existing visibility; hidden rows remain in lineage.
const sourcePath = `$.harnessCoreMessageV1.metadata.${HARNESS_NESTED_TOOL_METADATA_KEY}`
export const PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE = `role <> 'tool' AND NOT (
  CASE WHEN role <> 'assistant' THEN 0 WHEN json_valid(metadata) THEN COALESCE(
    json_extract(metadata, '$.harnessCoreMessageV1.modelVisibility') = 'history_only'
    AND json_type(metadata, '${sourcePath}.parentCallId') = 'text'
    AND length(json_extract(metadata, '${sourcePath}.parentCallId')) > 0
    AND json_type(metadata, '${sourcePath}.modelTurn') = 'integer'
    AND json_extract(metadata, '${sourcePath}.modelTurn') > 0,
  0) ELSE 0 END
)`

export function isProductVisibleHarnessMessage(message: Pick<HarnessMessage, 'role' | 'metadata' | 'modelVisibility'>): boolean {
  return message.role !== 'tool' && readHarnessNestedToolSource(message) === undefined
}

export function countProductVisibleMessagesInDatabase(
  database: Database.Database,
  sessionId: string,
): number {
  const row = database.prepare(`
    SELECT COUNT(*) AS messageCount
    FROM messages
    WHERE session_id = ?
      AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE}
  `).get(sessionId) as { messageCount: number } | undefined
  const messageCount = row?.messageCount
  if (!Number.isSafeInteger(messageCount) || messageCount! < 0) {
    throw new Error(`Cannot count product-visible messages for session "${sessionId}".`)
  }
  return messageCount!
}

export function updateSessionMessageCountAfterHistoryMutation(
  database: Database.Database,
  sessionId: string,
  updatedAt: number,
): number {
  const messageCount = countProductVisibleMessagesInDatabase(database, sessionId)
  const updated = database.prepare(`
    UPDATE sessions
    SET message_count = ?, updated_at = MAX(updated_at, ?)
    WHERE id = ?
  `).run(messageCount, updatedAt, sessionId)
  if (updated.changes !== 1) {
    throw new Error(`Cannot update session "${sessionId}" after history mutation.`)
  }
  return messageCount
}
