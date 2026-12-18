// SPDX-License-Identifier: MPL-2.0
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { assetSchema, factSchema, parseMediaAssetRecord, parseMediaFactIndex } from '../contracts/facts.ts'
import { intentSchema, parseEditIntent } from '../contracts/intent.ts'
import type { EditIntent } from '../contracts/intent.ts'
import { decode, id, natural, parseStored } from '../contracts/schema.ts'
import { requiredRow, transaction } from './database.ts'

const projectSchema = z.strictObject({ projectId: id, title: z.string(), revision: natural, createdAt: natural, updatedAt: natural })
const newProject = projectSchema.pick({ projectId: true, title: true })

export function readIntent(db: DatabaseSync, projectId: string) {
  const row = db.prepare('SELECT data FROM edit_intents WHERE projectId=?').get(projectId)
  return row ? parseStored(intentSchema, row.data) : null
}

// Called inside the same write transaction as the edit or snapshot.
export function writeIntent(db: DatabaseSync, input: EditIntent) {
  const updated = db.prepare(`UPDATE projects SET revision=revision+1, updatedAt=?
    WHERE projectId=? AND revision=? RETURNING revision`).get(Date.now(), input.projectId, input.revision)
  if (!updated) throw new Error('项目不存在或剪辑版本已变更')
  const next: EditIntent = Object.freeze({ ...input, revision: natural.parse(updated.revision) })
  db.prepare(`INSERT INTO edit_intents VALUES (?,?) ON CONFLICT(projectId) DO UPDATE SET data=excluded.data`)
    .run(next.projectId, JSON.stringify(next))
  return next
}

export class ProjectRepo {
  private readonly db: DatabaseSync
  constructor(db: DatabaseSync) { this.db = db }

  createProject(input: unknown) {
    const project = decode(newProject, input)
    const now = Date.now()
    const row = this.db.prepare('INSERT INTO projects(projectId,title,createdAt,updatedAt) VALUES (?,?,?,?) RETURNING *')
      .get(project.projectId, project.title, now, now)
    return decode(projectSchema, row)
  }

  getProject(projectId: unknown) {
    const row = this.db.prepare('SELECT * FROM projects WHERE projectId=?').get(id.parse(projectId))
    return row ? decode(projectSchema, row) : null
  }

  listProjects() {
    return this.db.prepare('SELECT * FROM projects ORDER BY updatedAt DESC, projectId').all().map(row => decode(projectSchema, row))
  }

  renameProject(projectId: unknown, title: unknown) {
    return decode(projectSchema, requiredRow(this.db, 'UPDATE projects SET title=?,updatedAt=? WHERE projectId=? RETURNING *',
      z.string().parse(title), Date.now(), id.parse(projectId)))
  }

  deleteProject(projectId: unknown) {
    return this.db.prepare('DELETE FROM projects WHERE projectId=?').run(id.parse(projectId)).changes > 0
  }

  saveAsset(projectId: unknown, input: unknown) {
    const asset = parseMediaAssetRecord(input)
    this.db.prepare('INSERT INTO assets VALUES (?,?,?) ON CONFLICT(projectId,assetId) DO UPDATE SET data=excluded.data')
      .run(id.parse(projectId), asset.assetId, JSON.stringify(asset))
    return asset
  }

  getAsset(projectId: unknown, assetId: unknown) {
    const row = this.db.prepare('SELECT data FROM assets WHERE projectId=? AND assetId=?').get(id.parse(projectId), id.parse(assetId))
    return row ? parseStored(assetSchema, row.data) : null
  }

  listAssets(projectId: unknown) {
    return this.db.prepare('SELECT data FROM assets WHERE projectId=? ORDER BY assetId').all(id.parse(projectId))
      .map(row => parseStored(assetSchema, row.data))
  }

  deleteAsset(projectId: unknown, assetId: unknown) {
    return this.db.prepare('DELETE FROM assets WHERE projectId=? AND assetId=?').run(id.parse(projectId), id.parse(assetId)).changes > 0
  }

  saveFactIndex(projectId: unknown, input: unknown) {
    const facts = parseMediaFactIndex(input)
    this.db.prepare('INSERT INTO fact_indexes VALUES (?,?,?) ON CONFLICT(projectId,assetId) DO UPDATE SET data=excluded.data')
      .run(id.parse(projectId), facts.assetId, JSON.stringify(facts))
    return facts
  }

  getFactIndex(projectId: unknown, assetId: unknown) {
    const row = this.db.prepare('SELECT data FROM fact_indexes WHERE projectId=? AND assetId=?').get(id.parse(projectId), id.parse(assetId))
    return row ? parseStored(factSchema, row.data) : null
  }

  listFactIndexes(projectId: unknown) {
    return this.db.prepare('SELECT data FROM fact_indexes WHERE projectId=? ORDER BY assetId').all(id.parse(projectId))
      .map(row => parseStored(factSchema, row.data))
  }

  deleteFactIndex(projectId: unknown, assetId: unknown) {
    return this.db.prepare('DELETE FROM fact_indexes WHERE projectId=? AND assetId=?').run(id.parse(projectId), id.parse(assetId)).changes > 0
  }

  saveEditIntent(input: unknown) {
    const intent = parseEditIntent(input)
    return transaction(this.db, () => writeIntent(this.db, intent))
  }

  getEditIntent(projectId: unknown) {
    return readIntent(this.db, id.parse(projectId))
  }

  deleteEditIntent(projectId: unknown, expectedRevision: unknown) {
    const project = id.parse(projectId)
    const revision = natural.parse(expectedRevision)
    return transaction(this.db, () => {
      if (!this.db.prepare('DELETE FROM edit_intents WHERE projectId=?').run(project).changes) return false
      const update = this.db.prepare('UPDATE projects SET revision=revision+1, updatedAt=? WHERE projectId=? AND revision=?')
        .run(Date.now(), project, revision)
      if (!update.changes) throw new Error('剪辑版本已变更')
      return true
    })
  }
}
