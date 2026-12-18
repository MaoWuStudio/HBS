// SPDX-License-Identifier: MPL-2.0
import type { DatabaseSync } from 'node:sqlite'
import {
  decodeHarnessSessionSnapshot, HarnessStorageConflictError, type HarnessStorage,
} from '@hongbaoshu/harness-core'

// Small snapshots for this example. Keep the revision check and write in one SQL statement.
export function sqliteStorage(db: DatabaseSync): HarnessStorage {
  db.exec('CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, revision INTEGER, snapshot TEXT)')
  const load = db.prepare('SELECT snapshot FROM sessions WHERE id = ?')
  const create = db.prepare('INSERT INTO sessions VALUES (?, ?, ?) ON CONFLICT(id) DO NOTHING')
  const update = db.prepare('UPDATE sessions SET revision = ?, snapshot = ? WHERE id = ? AND revision = ?')
  const remove = db.prepare('DELETE FROM sessions WHERE id = ? AND revision = ?')
  const list = db.prepare('SELECT snapshot FROM sessions ORDER BY json_extract(snapshot, \'$.createdAt\'), id')
  function decode(row: Record<string, unknown>) {
    if (typeof row.snapshot !== 'string') throw new Error('Invalid session record')
    return decodeHarnessSessionSnapshot(JSON.parse(row.snapshot))
  }
  return {
    async load(id) {
      const row = load.get(id)
      return row ? decode(row) : null
    },
    async save(snapshot, expected) {
      const { id, revision } = snapshot
      const json = JSON.stringify(snapshot)
      const result = expected === null
        ? create.run(id, revision, json)
        : update.run(revision, json, id, expected)
      if (!result.changes) throw new HarnessStorageConflictError(id)
    },
    async delete(id, expected) {
      if (!remove.run(id, expected).changes) throw new HarnessStorageConflictError(id)
    },
    async list() {
      return list.all().map(decode)
    },
  }
}
