// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { DbSession } from './app-database'
import { assertRendererMutableCanonicalMetadata } from './session-mutation-policy'
import {
  decodeHarnessSessionTranscriptOwner,
  decodeStoredSessionMetadata,
  validateStoredTranscriptOwnerForMetadataWrite,
  type HarnessSessionTranscriptOwner,
} from './harness-session-transcript-owner'
import { patchMainSessionMetadataFieldsInDatabase } from './session-metadata-write'

export interface RestoredSessionTranscriptState {
  readonly session: DbSession
  readonly transcriptOwner: HarnessSessionTranscriptOwner
  readonly previousUpdatedAt: number
  readonly previousVisibility: Record<string, unknown>
}

/** The caller has resolved the trash identifier. Recheck visibility under the write lock. */
export function restoreSessionFromTrashWithTranscriptOwnerInDatabase(
  database: Database.Database, sessionId: string,
  restoredAt?: number,
): RestoredSessionTranscriptState {
  return database.transaction(() => {
    const remove = ['trashKind', 'trashedAt', 'trashItemId', 'trashOriginalUpdatedAt']
    if (restoredAt !== undefined) remove.push('archivedAt', 'archiveReason')
    let previousVisibility: Record<string, unknown> = {}
    const row = database.prepare(`SELECT id, title, created_at AS createdAt, updated_at AS updatedAt, message_count AS messageCount,
      (SELECT MAX(timestamp) FROM messages WHERE session_id = sessions.id) AS lastMessageAt FROM sessions WHERE id = ?`
    ).get(sessionId) as Omit<DbSession, 'metadata'> | undefined
    if (!row) throw new Error('Trash item not found')
    const updatedAt = Math.max(row.updatedAt, restoredAt ?? row.updatedAt)
    const committed = patchMainSessionMetadataFieldsInDatabase(database, sessionId, { remove, updatedAt }, {
      assertCurrentMetadata(metadata) {
        if (metadata?.trashKind !== 'session' || typeof metadata.trashedAt !== 'string') throw new Error('Trash item not found')
        if (restoredAt !== undefined) assertRendererMutableCanonicalMetadata(metadata)
        previousVisibility = Object.fromEntries(remove.filter(key => Object.hasOwn(metadata, key)).map(key => [key, metadata[key]]))
      },
    })
    // Re-read the actual post-trigger document once. Strict decoding and the
    // row ownership checks also apply to the state returned to admission.
    const raw = database.prepare('SELECT metadata FROM sessions WHERE id = ?').pluck().get(sessionId) as string | null | undefined
    if (raw === undefined) throw new Error('session_trash_restore_projection_failed')
    const metadata = decodeStoredSessionMetadata(raw)
    const owner = validateStoredTranscriptOwnerForMetadataWrite(database, sessionId, metadata)
    if ((metadata?.trashKind === 'session' && typeof metadata.trashedAt === 'string')
        || owner !== decodeHarnessSessionTranscriptOwner(committed.metadata)) throw new Error('session_trash_restore_projection_failed')
    return { session: { ...row, updatedAt, metadata }, transcriptOwner: owner, previousVisibility, previousUpdatedAt: row.updatedAt }
  }).immediate()
}
