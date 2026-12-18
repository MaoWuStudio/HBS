// SPDX-License-Identifier: MPL-2.0
import type { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { z } from 'zod'
import { intentSchema, parseEditIntent } from '../contracts/intent.ts'
import { id, parseStored } from '../contracts/schema.ts'
import { requiredRow, transaction } from './database.ts'
import { readIntent, writeIntent } from './projectRepo.ts'

function snapshot(row: Record<string, unknown>) {
  return {
    projectId: id.parse(row.projectId), turnId: id.parse(row.turnId), summary: z.string().parse(row.summary),
    beforeIntent: parseStored(intentSchema, row.beforeIntentJson), afterIntent: parseStored(intentSchema, row.afterIntentJson),
    rolledBack: z.union([z.literal(0), z.literal(1)]).parse(row.rolledBack) === 1,
  }
}

export class TurnSnapshotRepo {
  private readonly db: DatabaseSync
  constructor(db: DatabaseSync) { this.db = db }

  get(projectId: unknown, turnId: unknown) {
    const row = this.db.prepare('SELECT * FROM turn_snapshots WHERE projectId=? AND turnId=?').get(id.parse(projectId), id.parse(turnId))
    return row ? snapshot(row) : null
  }

  commitTurn(turnId: unknown, summary: unknown, input: unknown) {
    const next = parseEditIntent(input)
    const turn = id.parse(turnId)
    const label = z.string().parse(summary)
    return transaction(this.db, () => {
      const before = readIntent(this.db, next.projectId)
      if (!before) throw new Error('缺少回合开始前的剪辑版本')
      const after = writeIntent(this.db, next)
      this.db.prepare(`INSERT INTO turn_snapshots
        (projectId,turnId,summary,beforeIntentJson,afterIntentJson) VALUES (?,?,?,?,?)`)
        .run(next.projectId, turn, label, JSON.stringify(before), JSON.stringify(after))
      return after
    })
  }

  rollbackTurn(projectId: unknown, turnId: unknown) {
    const project = id.parse(projectId)
    const turn = id.parse(turnId)
    return transaction(this.db, () => {
      const saved = snapshot(requiredRow(this.db, 'SELECT * FROM turn_snapshots WHERE projectId=? AND turnId=?', project, turn))
      const current = readIntent(this.db, project)
      if (!current || saved.beforeIntent.projectId !== project || saved.afterIntent.projectId !== project) {
        throw new Error('回合快照与当前项目不匹配')
      }
      if (saved.rolledBack) return current
      // A later round may itself have been rolled back. Compare content at the current revision.
      if (!isDeepStrictEqual({ ...saved.afterIntent, revision: current.revision }, current)) {
        throw new Error('剪辑内容已变更，无法覆盖后续编辑')
      }
      const restored = writeIntent(this.db, { ...saved.beforeIntent, revision: current.revision })
      this.db.prepare('UPDATE turn_snapshots SET rolledBack=1 WHERE projectId=? AND turnId=?').run(project, turn)
      return restored
    })
  }
}
