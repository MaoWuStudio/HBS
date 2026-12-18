// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { decode, id, natural, parseStored, positiveInt, rectSchema } from '../contracts/schema.ts'
import { requiredRow, transaction } from './database.ts'

const content = z.strictObject({
  source: z.enum(['monitor', 'transcript', 'timeline']), timeUs: natural, comment: z.string(),
  wordRange: z.strictObject({ startWordId: id, endWordId: id }).optional(),
  shotId: id.optional(), normRect: rectSchema.optional(),
})
const statusSchema = z.enum(['draft', 'sent'])
function capsule(row: Record<string, unknown>) {
  return {
    ...parseStored(content, row.data), projectId: id.parse(row.projectId), capsuleId: id.parse(row.capsuleId),
    seqNo: positiveInt.parse(row.seqNo), status: statusSchema.parse(row.status),
  }
}

export class IntentCapsuleRepo {
  private readonly db: DatabaseSync
  constructor(db: DatabaseSync) { this.db = db }

  add(projectId: unknown, input: unknown) {
    const project = id.parse(projectId)
    const fields = decode(content, input)
    return capsule(requiredRow(this.db, `INSERT INTO intent_capsules (capsuleId,projectId,seqNo,status,data)
      SELECT ?,?,COALESCE(MAX(seqNo),0)+1,'draft',? FROM intent_capsules WHERE projectId=? AND status='draft'
      RETURNING *`, randomUUID(), project, JSON.stringify(fields), project))
  }

  list(projectId: unknown, status: unknown) {
    return this.db.prepare('SELECT * FROM intent_capsules WHERE projectId=? AND status=? ORDER BY seqNo,rowid')
      .all(id.parse(projectId), statusSchema.parse(status)).map(capsule)
  }

  markDraftsSent(projectId: unknown) {
    return this.db.prepare("UPDATE intent_capsules SET status='sent' WHERE projectId=? AND status='draft'").run(id.parse(projectId)).changes
  }

  remove(projectId: unknown, capsuleId: unknown) {
    const project = id.parse(projectId)
    return transaction(this.db, () => {
      const row = this.db.prepare('DELETE FROM intent_capsules WHERE projectId=? AND capsuleId=? RETURNING seqNo,status')
        .get(project, id.parse(capsuleId))
      if (!row) return false
      if (statusSchema.parse(row.status) === 'draft') {
        const later = this.db.prepare(`SELECT capsuleId FROM intent_capsules
          WHERE projectId=? AND status='draft' AND seqNo>? ORDER BY seqNo`).all(project, positiveInt.parse(row.seqNo))
        const shift = this.db.prepare('UPDATE intent_capsules SET seqNo=seqNo-1 WHERE projectId=? AND capsuleId=?')
        for (const record of later) shift.run(project, id.parse(record.capsuleId))
      }
      return true
    })
  }
}
