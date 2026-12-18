// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'

export const DOCUMENT_RECORD_KINDS = ['documents', 'references', 'proposals', 'attachments', 'commands'] as const
export type DocumentRecordKind = typeof DOCUMENT_RECORD_KINDS[number]
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value)

/** Documents-owned records; immutable receipts are read only when their command is retried. */
export class DocumentsPersistence {
  private readonly fingerprints = new Map<string, string>()
  constructor(private readonly db: Database.Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS document_editing_workspaces (workspace_id TEXT PRIMARY KEY, state_json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS document_editing_records (
        workspace_id TEXT NOT NULL, kind TEXT NOT NULL, record_id TEXT NOT NULL, value_json TEXT NOT NULL,
        PRIMARY KEY(workspace_id,kind,record_id));`)
  }
  header(workspaceId: string): Record<string, unknown> | undefined {
    const row = this.db.prepare('SELECT state_json FROM document_editing_workspaces WHERE workspace_id = ?').get(workspaceId) as { state_json: string } | undefined
    if (!row) return undefined
    const original: unknown = JSON.parse(row.state_json)
    if (!record(original) || ![1, 2].includes(Number(original.schemaVersion)) || typeof original.root !== 'string' || !Array.isArray(original.entries)) throw new Error('document_storage_incompatible')
    if (original.schemaVersion === 2) {
      if (original.storageLayout !== 'records' || DOCUMENT_RECORD_KINDS.some(kind => Object.hasOwn(original, kind))) throw new Error('document_storage_incompatible')
      return original
    }
    if (original.schemaVersion !== 1 || !DOCUMENT_RECORD_KINDS.every(kind => record(original[kind]))) throw new Error('document_storage_incompatible')
    const next: Record<string, unknown> = { ...original, schemaVersion: 2, storageLayout: 'records' }
    this.db.transaction(() => {
      for (const kind of DOCUMENT_RECORD_KINDS) {
        for (const [id, value] of Object.entries(original[kind] as Record<string, unknown>)) {
          const encoded = JSON.stringify(value)
          const existing = this.db.prepare('SELECT value_json FROM document_editing_records WHERE workspace_id=? AND kind=? AND record_id=?').get(workspaceId, kind, id) as { value_json: string } | undefined
          if (existing && existing.value_json !== encoded) throw new Error('document_storage_migration_conflict')
          this.db.prepare('INSERT OR IGNORE INTO document_editing_records VALUES (?,?,?,?)').run(workspaceId, kind, id, encoded)
        }
        delete next[kind]
      }
      this.db.prepare('UPDATE document_editing_workspaces SET state_json=? WHERE workspace_id=?').run(JSON.stringify(next), workspaceId)
    })()
    return next
  }
  read(workspaceId: string, kind: DocumentRecordKind, id: string): unknown {
    const row = this.db.prepare('SELECT value_json FROM document_editing_records WHERE workspace_id=? AND kind=? AND record_id=?').get(workspaceId, kind, id) as { value_json: string } | undefined
    return row ? JSON.parse(row.value_json) as unknown : undefined
  }
  save(workspaceId: string, state: Record<string, unknown>): void {
    const header: Record<string, unknown> = { ...state, schemaVersion: 2, storageLayout: 'records' }
    for (const kind of DOCUMENT_RECORD_KINDS) delete header[kind]
    const changed: Array<[string, string]> = []
    const hasChanged = (kind: string, id: string, encoded: string) => {
      const key = JSON.stringify([workspaceId, kind, id]), fingerprint = createHash('sha256').update(encoded).digest('hex')
      if (this.fingerprints.get(key) === fingerprint) return false
      changed.push([key, fingerprint]); return true
    }
    this.db.transaction(() => {
      const encodedHeader = JSON.stringify(header)
      if (hasChanged('header', '', encodedHeader)) this.db.prepare('INSERT INTO document_editing_workspaces VALUES (?,?) ON CONFLICT(workspace_id) DO UPDATE SET state_json=excluded.state_json').run(workspaceId, encodedHeader)
      for (const kind of DOCUMENT_RECORD_KINDS) for (const [id, value] of Object.entries(state[kind] as Record<string, unknown>)) {
        const encoded = JSON.stringify(value)
        if (kind === 'commands' || hasChanged(kind, id, encoded)) this.db.prepare('INSERT INTO document_editing_records VALUES (?,?,?,?) ON CONFLICT(workspace_id,kind,record_id) DO UPDATE SET value_json=excluded.value_json').run(workspaceId, kind, id, encoded)
      }
    })()
    for (const [key, fingerprint] of changed) this.fingerprints.set(key, fingerprint)
  }
}
