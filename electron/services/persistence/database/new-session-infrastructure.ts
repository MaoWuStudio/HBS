// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

import { initializeContextCompactionSessionHistoryState } from './context-compaction-schema'
import { initializeEmptySessionHistoryLineage } from './session-history-lineage'

export interface NewSessionInfrastructureInput {
  readonly id: string
  readonly title: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly metadataJson: string | null
}

/**
 * Creates the product row and non-lineage infrastructure for a new session.
 * The caller must initialize a history lineage before its transaction commits.
 * This split is used by branches, whose first rollout references a source
 * prefix instead of starting empty.
 */
export function initializeNewSessionBaseInfrastructureInDatabase(
  database: Database.Database,
  input: Readonly<NewSessionInfrastructureInput>,
): 'inserted' | 'existing' {
  if (!database.inTransaction) {
    throw new Error('new_session_infrastructure_transaction_required')
  }

  // A discarded duplicate INSERT still runs BEFORE INSERT triggers. The
  // existence check keeps established session authority untouched.
  const inserted = database.prepare(`
    INSERT INTO sessions (id, title, created_at, updated_at, message_count, metadata)
    SELECT @id, @title, @createdAt, @updatedAt, 0, @metadataJson
    WHERE NOT EXISTS (SELECT 1 FROM sessions WHERE id = @id)
    ON CONFLICT(id) DO NOTHING
  `).run(input)
  if (inserted.changes === 0) return 'existing'
  if (inserted.changes !== 1) {
    throw new Error('new_session_infrastructure_insert_failed')
  }

  const security = database.prepare(`
    INSERT INTO session_security_instances (session_id, instance_id)
    VALUES (?, lower(hex(randomblob(16))))
  `).run(input.id)
  if (security.changes !== 1) {
    throw new Error('new_session_security_instance_insert_failed')
  }
  initializeContextCompactionSessionHistoryState(database, input.id)
  return 'inserted'
}

/**
 * Transaction-aware primitive shared by every Main-owned ordinary new-session
 * path. Existing sessions are never repaired here: the owner must validate
 * their complete infrastructure and exact semantic identity before reuse.
 */
export function initializeNewSessionInfrastructureInDatabase(
  database: Database.Database,
  input: Readonly<NewSessionInfrastructureInput>,
): 'inserted' | 'existing' {
  const inserted = initializeNewSessionBaseInfrastructureInDatabase(database, input)
  if (inserted === 'existing') return inserted
  initializeEmptySessionHistoryLineage(database, {
    sessionId: input.id,
    now: input.createdAt,
  })
  return inserted
}
