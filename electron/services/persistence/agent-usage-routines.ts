// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { usageRoutineKey } from './agent-usage-ledger'
import { objectRecord } from './agent-usage-policy'

/** Re-resolve the current title only when the active installation is visible.
 * Never copy the schedule prompt or a reversible routine id to the ledger. */
export function currentUsageRoutines(db: Database.Database, installation: string) {
  const choices = new Map<string, { id: string; title: string }>()
  if (!installation || db.prepare(`SELECT count(*) FROM sqlite_master WHERE type='table'
    AND name IN ('scheduled_tasks', 'secretary_routines')`).pluck().get() !== 2) return choices
  const rows = db.prepare(`SELECT r.id, s.metadata, json_extract(t.document_json,'$.title') AS title
    FROM secretary_routines r
    JOIN scheduled_tasks t ON r.id=t.id AND r.session_id=t.session_id
    JOIN sessions s ON s.id=r.session_id
    WHERE json_valid(t.document_json)
      AND json_extract(t.document_json,'$.version')=1
      AND json_extract(t.document_json,'$.id')=t.id
      AND json_extract(t.document_json,'$.sessionId')=t.session_id
      AND json_extract(t.document_json,'$.requestKey')=t.request_key
      AND json_extract(t.document_json,'$.status') IN ('active','paused')
    ORDER BY title,r.id`)
  // Release SQLite before resolving each owner. Dispatch can start a
  // transaction while a rule editor is refreshing the list of routines.
  for (const row of rows.all()) {
    if (!objectRecord(row) || typeof row.metadata !== 'string' || typeof row.id !== 'string' || typeof row.title !== 'string') continue
    try {
      const metadata: unknown = JSON.parse(row.metadata)
      if (!objectRecord(metadata) || !hasSecretaryProfile(metadata) || metadata.archivedAt || metadata.trashedAt) continue
      choices.set(usageRoutineKey(installation, row.id), { id: row.id, title: row.title })
    } catch { /* Ignore only the unreadable owner. */ }
  }
  return choices
}
