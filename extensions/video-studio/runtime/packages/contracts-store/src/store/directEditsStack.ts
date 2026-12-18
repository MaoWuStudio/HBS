// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { decode, id, jsonValue, natural, parseStored } from '../contracts/schema.ts'
import type { JsonValue } from '../contracts/schema.ts'
import { requiredRow, transaction } from './database.ts'

const edit = z.strictObject({
  pathKey: id, targetLabel: z.string(), timecodeLabel: z.string(),
  fromValue: jsonValue, toValue: jsonValue, fromLabel: z.string(), toLabel: z.string(),
})
const stored = edit.extend({ seq: natural, editId: id, projectId: id, createdAt: natural })
function readEdit(row: Record<string, unknown>) {
  return decode(stored, { ...row, fromValue: parseStored(jsonValue, row.fromValue), toValue: parseStored(jsonValue, row.toValue) })
}

export class DirectEditsStack {
  private readonly db: DatabaseSync
  constructor(db: DatabaseSync) { this.db = db }

  list(projectId: unknown) {
    return this.db.prepare('SELECT * FROM direct_edits WHERE projectId=? ORDER BY seq').all(id.parse(projectId)).map(readEdit)
  }

  pushEdit(projectId: unknown, input: unknown, coalesceWindowMs?: unknown) {
    const project = id.parse(projectId)
    const next = decode(edit, input)
    const windowMs = natural.optional().parse(coalesceWindowMs)
    return transaction(this.db, () => {
      const now = Date.now()
      if (windowMs !== undefined) {
        const row = this.db.prepare('SELECT * FROM direct_edits WHERE projectId=? ORDER BY seq DESC LIMIT 1').get(project)
        const prev = row && readEdit(row)
        if (prev && prev.pathKey === next.pathKey && now >= prev.createdAt && now - prev.createdAt <= windowMs
          && isDeepStrictEqual(prev.toValue, next.fromValue)) {
          if (isDeepStrictEqual(prev.fromValue, next.toValue)) {
            this.db.prepare('DELETE FROM direct_edits WHERE seq=?').run(prev.seq)
            return null
          }
          return readEdit(requiredRow(this.db, `UPDATE direct_edits SET toValue=?, toLabel=?, targetLabel=?, timecodeLabel=?, createdAt=?
            WHERE seq=? RETURNING *`, JSON.stringify(next.toValue), next.toLabel, next.targetLabel, next.timecodeLabel, now, prev.seq))
        }
      }
      return readEdit(requiredRow(this.db, `INSERT INTO direct_edits
        (projectId,editId,pathKey,targetLabel,timecodeLabel,fromValue,toValue,fromLabel,toLabel,createdAt)
        VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING *`, project, randomUUID(), next.pathKey, next.targetLabel, next.timecodeLabel,
        JSON.stringify(next.fromValue), JSON.stringify(next.toValue), next.fromLabel, next.toLabel, now))
    })
  }

  private remove(row: Record<string, unknown>) {
    const rec = readEdit(row)
    const next = this.db.prepare(`SELECT seq FROM direct_edits WHERE projectId=? AND pathKey=? AND seq>?
      ORDER BY seq LIMIT 1`).get(rec.projectId, rec.pathKey, rec.seq)
    if (next) {
      this.db.prepare('UPDATE direct_edits SET fromValue=?,fromLabel=? WHERE seq=?')
        .run(JSON.stringify(rec.fromValue), rec.fromLabel, natural.parse(next.seq))
    }
    this.db.prepare('DELETE FROM direct_edits WHERE seq=?').run(rec.seq)
    return { restore: next ? null : { pathKey: rec.pathKey, value: rec.fromValue } }
  }

  undoById(projectId: unknown, editId: unknown) {
    return transaction(this.db, () => this.remove(requiredRow(this.db,
      'SELECT * FROM direct_edits WHERE projectId=? AND editId=?', id.parse(projectId), id.parse(editId))))
  }

  undoLatest(projectId: unknown) {
    return transaction(this.db, () => {
      const row = this.db.prepare('SELECT * FROM direct_edits WHERE projectId=? ORDER BY seq DESC LIMIT 1').get(id.parse(projectId))
      return row ? this.remove(row) : { restore: null }
    })
  }

  undoAll(projectId: unknown) {
    const project = id.parse(projectId)
    return transaction(this.db, () => {
      const first = new Map<string, JsonValue>()
      for (const rec of this.list(project)) {
        if (!first.has(rec.pathKey)) first.set(rec.pathKey, rec.fromValue)
      }
      this.db.prepare('DELETE FROM direct_edits WHERE projectId=?').run(project)
      return Array.from(first, ([pathKey, value]) => ({ pathKey, value }))
    })
  }
}
