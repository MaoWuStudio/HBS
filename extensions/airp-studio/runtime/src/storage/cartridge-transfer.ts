// SPDX-License-Identifier: MPL-2.0
import { type Db, fail, integer, type Input, one, requireDeveloper, str, uid, write } from '../types.js'
import type { LibraryStore } from './library-store.js'

// The Host's MCP stdio frame is 10 MiB. A transfer preserves the JSON byte stream across separate frames.
const frameBytes = 10 * 1024 * 1024, pageBytes = 512 * 1024
export function initializeTransfers(db: Db) {
  db.exec(`CREATE TABLE IF NOT EXISTS transfers(id TEXT PRIMARY KEY,kind TEXT NOT NULL,world TEXT,bytes INTEGER NOT NULL,received INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS transfer_parts(id TEXT REFERENCES transfers ON DELETE CASCADE,offset INTEGER NOT NULL,body BLOB NOT NULL,PRIMARY KEY(id,offset));`)
}
function begin(db: Db, kind: string, world: string | null, bytes: number) {
  const id = uid()
  write(db, 'INSERT INTO transfers VALUES (?,?,?,?,0)', id, kind, world, bytes)
  return { format: 'cartridge-json', transferId: id, byteLength: bytes, pageBytes }
}
export function exportCartridge(store: LibraryStore, id: string, paged: boolean) {
  const pack = store.export(id), bytes = Buffer.from(JSON.stringify(pack))
  if (!paged && bytes.length + 65536 < frameBytes) return pack
  const transfer = begin(store.catalog, 'export', id, bytes.length)
  write(store.catalog, 'INSERT INTO transfer_parts VALUES (?,0,?)', transfer.transferId, bytes)
  return transfer
}
export function transferAction(store: LibraryStore, action: string, i: Input) {
  const db = store.catalog
  if (action === 'beginImport') return begin(db, 'import', null, integer(i.byteLength, 'byteLength', 1))
  const id = str(i, 'transferId'), transfer = one(db, 'SELECT * FROM transfers WHERE id=?', id)
  if (action === 'closeTransfer') {
    write(db, 'DELETE FROM transfers WHERE id=?', id);
    return { closed: true }
  }
  if (action === 'readExport' && transfer.kind === 'export') {
    store.withWorld(str(transfer, 'world'), requireDeveloper)
    const offset = integer(i.offset ?? 0, 'offset'), limit = Math.min(integer(i.limit ?? pageBytes, 'limit', 1), pageBytes)
    const bytes = one(db, 'SELECT substr(body,?,?) AS bytes FROM transfer_parts WHERE id=?', offset + 1, limit, id).bytes
    if (!(bytes instanceof Uint8Array)) fail('STORAGE_INVALID', '无法读取卡带片段。')
    return { offset, base64: Buffer.from(bytes).toString('base64'), nextOffset: offset + bytes.length, done: offset + bytes.length >= Number(transfer.bytes) }
  }
  if (transfer.kind !== 'import') fail('INVALID_INPUT', '需要导入事务。')
  if (action === 'appendImport') {
    const offset = integer(i.offset, 'offset'), base64 = str(i, 'base64'), part = Buffer.from(base64, 'base64')
    if (part.toString('base64') !== base64 || offset !== transfer.received || offset + part.length > Number(transfer.bytes)) fail('INVALID_INPUT', '卡带片段位置或编码有误。')
    write(db, 'INSERT INTO transfer_parts VALUES (?,?,?)', id, offset, part)
    write(db, 'UPDATE transfers SET received=received+? WHERE id=?', part.length, id)
    return { nextOffset: offset + part.length }
  }
  if (action !== 'finishImport' || transfer.received !== transfer.bytes) fail('INCOMPLETE_TRANSFER', '卡带片段尚未完整接收。')
  const parts = db.prepare('SELECT body FROM transfer_parts WHERE id=? ORDER BY offset').all(id).map(row => {
    if (!(row.body instanceof Uint8Array)) fail('STORAGE_INVALID', '无效的卡带片段。')
    return row.body
  })
  const value: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts)))
  const result = store.import(value)
  write(db, 'DELETE FROM transfers WHERE id=?', id)
  return result
}
