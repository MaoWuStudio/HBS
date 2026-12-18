// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import { installToolReadbackGenerationSources, sourceGenerationTable } from './database/source-row-generation'
import { randomUUID } from 'node:crypto'
import type { RendererToolResultReadRequest } from '@shared/chat/rendererToolResultReadback'
import { INHERITED_PLAIN_MESSAGE_METADATA_KEY, isInheritedPlainMessageMetadata } from './database/session-branch-plain-projection'

type Statement = Database.Statement
interface Connection {
  schema: number
  tables: Set<string>
  statements: Map<string, Statement>
}

const connections = new WeakMap<Database.Database, Connection>()
function connection(db: Database.Database): Connection {
  const cookie = Number(db.pragma('main.schema_version', { simple: true }))
  const existing = connections.get(db)
  if (existing?.schema === cookie) return existing
  const tables = installToolReadbackGenerationSources(db)
  db.exec(`CREATE TEMP TABLE IF NOT EXISTS hbs_open_tool_results(reader TEXT PRIMARY KEY,locator TEXT NOT NULL,token TEXT NOT NULL) WITHOUT ROWID;
    CREATE TEMP TABLE IF NOT EXISTS hbs_open_tool_result_sources(reader TEXT,kind TEXT,owner TEXT,slot TEXT,generation TEXT,
      PRIMARY KEY(reader,kind,owner,slot)) WITHOUT ROWID;
    DELETE FROM hbs_open_tool_results; DELETE FROM hbs_open_tool_result_sources;`)
  const value = { schema: Number(db.pragma('main.schema_version', { simple: true })), tables, statements: new Map<string, Statement>() }
  connections.set(db, value)
  return value
}

function statement(db: Database.Database, owner: Connection, sql: string) {
  let stmt = owner.statements.get(sql)
  if (!stmt) { stmt = db.prepare(sql); owner.statements.set(sql, stmt) }
  return stmt
}

export const toolResultLocatorKey = (r: RendererToolResultReadRequest) => JSON.stringify([r.sessionId, r.messageId, r.historySequence, r.toolCallId, r.resultVersion])

export function releaseToolResultPages(db: Database.Database, reader: string) {
  const owner = connections.get(db)
  if (!db.open || !owner) return
  if (!db.prepare("SELECT 1 FROM temp.sqlite_schema WHERE name='hbs_open_tool_results'").get()) return
  statement(db, owner, 'DELETE FROM temp.hbs_open_tool_result_sources WHERE reader=?').run(reader)
  statement(db, owner, 'DELETE FROM temp.hbs_open_tool_results WHERE reader=?').run(reader)
}

export function currentToolResultWitness(db: Database.Database, reader: string, request: RendererToolResultReadRequest): string | undefined {
  // A cache miss is handled by capture in an IMMEDIATE transaction. Never
  // install triggers or upgrade a deferred read snapshot in this path.
  const owner = connections.get(db)
  if (!owner || owner.schema !== db.pragma('main.schema_version', { simple: true })) return undefined
  const token = statement(db, owner, `SELECT r.token FROM temp.hbs_open_tool_results r
    JOIN main.sessions s ON s.id=? JOIN main.messages m ON m.session_id=s.id AND m.id=? AND m.history_sequence=? AND m.role='assistant'
    WHERE r.reader=? AND r.locator=? AND NOT EXISTS (
      SELECT 1 FROM temp.hbs_open_tool_result_sources d LEFT JOIN main.${sourceGenerationTable} g USING(kind,owner,slot)
      WHERE d.reader=r.reader AND d.generation IS NOT g.generation)`).pluck().get(request.sessionId, request.messageId, request.historySequence, reader, toolResultLocatorKey(request))
  return typeof token === 'string' ? token : undefined
}

export function captureToolResultWitness(db: Database.Database, reader: string, request: RendererToolResultReadRequest): string {
  const owner = connection(db)
  const existing = currentToolResultWitness(db, reader, request)
  if (existing) return existing
  const prefix = `{"${INHERITED_PLAIN_MESSAGE_METADATA_KEY}":`
  const row = statement(db, owner, `SELECT CASE WHEN substr(metadata,1,?)=? THEN metadata ELSE NULL END AS binding
    FROM main.messages WHERE session_id=? AND id=? AND history_sequence=? AND role='assistant'`).get(prefix.length, prefix, request.sessionId, request.messageId, request.historySequence) as { binding: string | null } | undefined
  if (!row) throw new Error('renderer_tool_result_readback_unavailable')
  releaseToolResultPages(db, reader)
  const ensure = statement(db, owner, `INSERT OR IGNORE INTO main.${sourceGenerationTable}(kind,owner,slot,generation) VALUES (?,?,?,hex(randomblob(16)))`)
  const attach = statement(db, owner, `INSERT OR IGNORE INTO temp.hbs_open_tool_result_sources SELECT ?,kind,owner,slot,generation FROM main.${sourceGenerationTable} WHERE kind=? AND owner=? AND slot=?`)
  const depend = (kind: string, id: string, slot = '') => { ensure.run(kind, id, slot); attach.run(reader, kind, id, slot) }
  depend('session', request.sessionId)
  depend('message', request.sessionId, request.messageId)
  if (owner.tables.has('message_text_refs') && owner.tables.has('session_text_blobs')) {
    const digests = statement(db, owner, 'SELECT digest FROM main.message_text_refs WHERE owner=? AND slot_key=?').pluck().all(request.sessionId, request.messageId)
    if (digests.length > 0) {
      depend('message_texts', request.sessionId, request.messageId)
      for (const digest of digests) if (typeof digest === 'string') depend('text_blob', digest)
    }
  }
  if (isInheritedPlainMessageMetadata(row.binding)) {
    // The worker still verifies the actual witness, visibility and image bytes.
    // Extract only the compact branch marker here, never a canonical result.
    const ref: unknown = JSON.parse(row.binding!)[INHERITED_PLAIN_MESSAGE_METADATA_KEY]
    if (!Array.isArray(ref) || typeof ref[0] !== 'string' || !Number.isSafeInteger(ref[1]) || ref[1] < 0) throw new Error('renderer_tool_result_readback_unavailable')
    const [rollout, ordinal] = ref as [string, number, ...unknown[]]
    depend('head', request.sessionId)
    const path = statement(db, owner, `WITH RECURSIVE path(id,cutoff) AS (
      SELECT current_rollout_id,NULL FROM main.session_history_heads WHERE session_id=?
      UNION SELECT r.history_base_rollout_id,r.history_base_end_ordinal_exclusive FROM path p
        JOIN main.session_history_rollouts r ON r.rollout_id=p.id WHERE r.history_base_rollout_id IS NOT NULL
        AND NOT (p.id=? AND coalesce(p.cutoff,0)>?))
      SELECT id FROM path`).pluck().all(request.sessionId, rollout, ordinal)
    for (const id of path) if (typeof id === 'string') depend('rollout', id)
    depend('entry', rollout, String(ordinal))
    if (owner.tables.has('history_image_refs')) {
      depend('images', rollout, String(ordinal))
      const digests = statement(db, owner, 'SELECT digest FROM main.history_image_refs WHERE owner=? AND slot_key=?').pluck().all(rollout, ordinal)
      for (const digest of digests) if (typeof digest === 'string') depend('blob', digest)
    }
    if (owner.tables.has('history_text_refs') && owner.tables.has('session_text_blobs')) {
      const digests = statement(db, owner, 'SELECT digest FROM main.history_text_refs WHERE owner=? AND slot_key=?').pluck().all(rollout, ordinal)
      if (digests.length > 0) {
        depend('history_texts', rollout, String(ordinal))
        for (const digest of digests) if (typeof digest === 'string') depend('text_blob', digest)
      }
    }
  }
  const token = randomUUID()
  statement(db, owner, 'INSERT INTO temp.hbs_open_tool_results VALUES(?,?,?)').run(reader, toolResultLocatorKey(request), token)
  return token
}
