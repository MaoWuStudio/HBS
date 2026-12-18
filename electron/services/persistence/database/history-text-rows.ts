// SPDX-License-Identifier: MPL-2.0
import { isUtf8 } from 'node:buffer'
import type Database from 'better-sqlite3'

/** In UTF-8 databases a BLOB cast gives Node the original bytes without SQLite's per-column string conversion. */
export function historyTextColumn(name: 'content' | 'metadata' | 'payload_json', bytes: boolean): string {
  return bytes ? `CASE WHEN typeof(${name}) = 'text' THEN CAST(${name} AS BLOB) END` : name
}

function decodeUtf8Rows(fields: readonly string[], source: Iterable<unknown>): unknown[] | undefined {
  const rows: unknown[] = []
  for (const value of source) {
    if (!value || typeof value !== 'object') return undefined
    const row = value as Record<string, unknown>
    for (const key of fields) {
      const buffer = row[key]
      if (!Buffer.isBuffer(buffer) || !isUtf8(buffer)) return undefined
      row[key] = buffer.toString('utf8')
    }
    rows.push(row)
  }
  return rows
}

/** Stream bytes one row at a time. A native retry runs in the same snapshot, after its iterator closes. */
export function readHistoryTextRows(
  database: Database.Database,
  fields: readonly string[],
  select: (bytes: boolean) => Iterable<unknown>,
): unknown[] {
  if (database.inTransaction && database.pragma('encoding', { simple: true }) === 'UTF-8') {
    const rows = decodeUtf8Rows(fields, select(true))
    if (rows) return rows
  }
  return Array.from(select(false))
}
