// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { HostAuthorizedPathIdentity } from '../../workspace/files/workspace-filesystem-authority-port'
import { readFileBatchResult, type FileBatchResult, type FileBatchItemResult } from '@shared/workspace/fileBatchOperations'

export interface FileBatchRecord {
  schemaVersion: 1
  id: string
  sessionId: string
  invocationId: string
  requestDigest: string
  workspaceId: string
  root: string
  rootIdentity: HostAuthorizedPathIdentity
  action: 'move' | 'delete'
  status: FileBatchResult['status']
  lastAction?: 'undo'
  createdDirectories?: Array<{ path: string; identity: HostAuthorizedPathIdentity }>
  items: Array<{ -readonly [Key in keyof FileBatchItemResult]: FileBatchItemResult[Key] } & {
    source: string
    destination?: string
    before: HostAuthorizedPathIdentity
    after?: HostAuthorizedPathIdentity
    beforeTree?: string
    afterTree?: string
    undoStarted?: boolean
  }>
}
function identity(value: unknown): boolean {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    && ['deviceId', 'fileId', 'birthtimeNs', 'modifiedAtNs', 'byteLength', 'linkCount'].every((key) => typeof (value as Record<string, unknown>)[key] === 'string')
    && ((value as Record<string, unknown>).mode === undefined || typeof (value as Record<string, unknown>).mode === 'string')
    && ['file', 'directory'].includes(String((value as Record<string, unknown>).kind))
}
function decode(raw: unknown): FileBatchRecord {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('file_batch_record_invalid')
  const value = raw as FileBatchRecord
  if (value.schemaVersion !== 1) throw new Error('file_batch_record_version_unsupported')
  if (!['id', 'sessionId', 'invocationId', 'requestDigest', 'workspaceId', 'root'].every((key) => typeof (raw as Record<string, unknown>)[key] === 'string')
      || value.action !== 'move' && value.action !== 'delete' || !identity(value.rootIdentity)
      || value.lastAction !== undefined && value.lastAction !== 'undo'
      || value.createdDirectories !== undefined && (!Array.isArray(value.createdDirectories)
        || value.createdDirectories.some(dir => !dir || typeof dir.path !== 'string' || !identity(dir.identity) || dir.identity.kind !== 'directory'))
      || !readFileBatchResult({ ...value, kind: 'file-operations' })
      || value.items.some((item) => typeof item.source !== 'string' || item.destination !== undefined && typeof item.destination !== 'string'
        || !identity(item.before) || item.after !== undefined && !identity(item.after)
        || item.beforeTree !== undefined && typeof item.beforeTree !== 'string' || item.afterTree !== undefined && typeof item.afterTree !== 'string')) throw new Error('file_batch_record_invalid')
  return value
}
type BatchChange = { item: number } | { directory: number }
type BatchParts = { format: 'item-rows'; header: Omit<FileBatchRecord, 'items' | 'createdDirectories'>; items: number; directories: number; revision: number }
type CurrentBatch = { raw: string; parts?: BatchParts }

function isPartEnvelope(value: unknown): value is Record<string, unknown> & { header: Record<string, unknown>; revision: number } {
  if (value === null || typeof value !== 'object' || !('format' in value)
      || value.format !== 'item-rows' || 'schemaVersion' in value) return false
  if (Object.keys(value).some(key => !['format','header','items','directories','revision'].includes(key))) {
    throw new Error('file_batch_record_version_unsupported')
  }
  if (!('header' in value) || value.header === null || typeof value.header !== 'object' || Array.isArray(value.header)
      || 'items' in value.header || 'createdDirectories' in value.header
      || !('revision' in value) || typeof value.revision !== 'number' || !Number.isSafeInteger(value.revision) || value.revision < 0) {
    throw new Error('file_batch_record_invalid')
  }
  return true
}

function partsFor(record: FileBatchRecord, revision: number): BatchParts {
  const { items, createdDirectories, ...header } = record
  return { format: 'item-rows', header, items: items.length, directories: createdDirectories?.length ?? 0, revision }
}

export class FileBatchStore {
  private readonly versions = new WeakMap<FileBatchRecord, CurrentBatch>()
  private readonly statements = new WeakMap<Database.Database, Map<string, Database.Statement>>()
  constructor(private readonly database: () => Database.Database) {}
  private statement(sql: string) {
    const db = this.database()
    let cache = this.statements.get(db)
    if (!cache) { cache = new Map(); this.statements.set(db, cache) }
    let statement = cache.get(sql)
    if (!statement) { statement = db.prepare(sql); cache.set(sql, statement) }
    return statement
  }
  initialize(): void {
    this.database().exec(`CREATE TABLE IF NOT EXISTS file_operation_batches (
      id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      invocation_id TEXT NOT NULL, document_json TEXT NOT NULL, UNIQUE(session_id, invocation_id));
      CREATE TABLE IF NOT EXISTS file_operation_batch_parts (
      batch_id TEXT NOT NULL REFERENCES file_operation_batches(id) ON DELETE CASCADE,
      kind TEXT NOT NULL, ordinal INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY(batch_id,kind,ordinal)) WITHOUT ROWID;`)
  }
  get(id: string): FileBatchRecord | undefined {
    return this.database().transaction(() => {
      const row = this.statement('SELECT session_id, invocation_id, document_json FROM file_operation_batches WHERE id=?').get(id) as
        { session_id: string; invocation_id: string; document_json: string } | undefined
      if (!row) return
      const stored: unknown = JSON.parse(row.document_json)
      let record: FileBatchRecord
      let parts: BatchParts | undefined
      if (isPartEnvelope(stored)) {
        const items: unknown[] = [], directories: unknown[] = []
        for (const piece of this.statement('SELECT kind,ordinal,json FROM file_operation_batch_parts WHERE batch_id=? ORDER BY kind,ordinal').iterate(id) as Iterable<{ kind: string; ordinal: number; json: string }>) {
          const target = piece.kind === 'item' ? items : piece.kind === 'directory' ? directories : undefined
          if (!target || piece.ordinal !== target.length) throw new Error('file_batch_record_invalid')
          target.push(JSON.parse(piece.json))
        }
        if (items.length !== stored.items || directories.length !== stored.directories) throw new Error('file_batch_record_invalid')
        record = decode({ ...stored.header, items, ...(directories.length ? { createdDirectories: directories } : {}) })
        parts = partsFor(record, stored.revision)
      } else record = decode(stored)
      if (record.id !== id || record.sessionId !== row.session_id || record.invocationId !== row.invocation_id) throw new Error('file_batch_record_identity_changed')
      this.versions.set(record, { raw: row.document_json, parts })
      return record
    })()
  }
  find(sessionId: string, invocationId: string): FileBatchRecord | undefined {
    const row = this.statement('SELECT id FROM file_operation_batches WHERE session_id = ? AND invocation_id = ?').get(sessionId, invocationId) as { id: string } | undefined
    return row ? this.get(row.id) : undefined
  }
  private insertParts(record: FileBatchRecord): void {
    const insert = this.statement('INSERT INTO file_operation_batch_parts(batch_id,kind,ordinal,json) VALUES (?,?,?,?)')
    record.items.forEach((item, index) => insert.run(record.id, 'item', index, JSON.stringify(item)))
    record.createdDirectories?.forEach((dir, index) => insert.run(record.id, 'directory', index, JSON.stringify(dir)))
  }
  create(record: FileBatchRecord): FileBatchRecord | undefined {
    decode(record)
    const parts = partsFor(record, 0), raw = JSON.stringify(parts)
    const existing = this.database().transaction(() => {
      const inserted = this.statement(`INSERT INTO file_operation_batches VALUES (?,?,?,?)
        ON CONFLICT(session_id,invocation_id) DO NOTHING`).run(record.id, record.sessionId, record.invocationId, raw)
      if (!inserted.changes) {
        const winner = this.find(record.sessionId, record.invocationId)
        if (!winner) throw new Error('file_batch_record_identity_changed')
        return winner
      }
      this.insertParts(record)
    })()
    if (existing) return existing
    this.versions.set(record, { parts, raw })
  }
  save(record: FileBatchRecord, change?: BatchChange): void {
    const current = this.versions.get(record)
    if (!current) throw new Error('file_batch_record_identity_changed')
    const parts = change ? partsFor(record, (current.parts?.revision ?? 0) + 1) : undefined
    const raw = JSON.stringify(parts ?? decode(record))
    this.database().transaction(() => {
      const updated = this.statement(`UPDATE file_operation_batches SET document_json=?
        WHERE id=? AND session_id=? AND invocation_id=? AND document_json=?`)
        .run(raw, record.id, record.sessionId, record.invocationId, current.raw)
      if (updated.changes !== 1) throw new Error('file_batch_record_identity_changed')
      if (!change) {
        // Fold completed and interrupted receipts into the original portable representation.
        this.statement('DELETE FROM file_operation_batch_parts WHERE batch_id=?').run(record.id)
      } else if (!current.parts) {
        decode(record)
        this.insertParts(record)
      } else if ('item' in change) {
        const item = record.items[change.item]
        decode({ ...record, items: [item], createdDirectories: undefined })
        const saved = this.statement("UPDATE file_operation_batch_parts SET json=? WHERE batch_id=? AND kind='item' AND ordinal=?")
          .run(JSON.stringify(item), record.id, change.item)
        if (saved.changes !== 1) throw new Error('file_batch_record_invalid')
      } else {
        const directory = record.createdDirectories?.[change.directory]
        if (change.directory !== current.parts.directories) throw new Error('file_batch_record_invalid')
        decode({ ...record, items: [], createdDirectories: [directory] })
        this.statement("INSERT INTO file_operation_batch_parts VALUES (?,'directory',?,?)").run(record.id, change.directory, JSON.stringify(directory))
      }
    })()
    this.versions.set(record, { raw, parts })
  }
}
