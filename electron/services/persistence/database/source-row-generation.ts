// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'

export const sourceGenerationTable = 'hbs_tool_result_source_generations'
const schema = `CREATE TABLE ${sourceGenerationTable} (
  kind TEXT NOT NULL, owner TEXT NOT NULL, slot TEXT NOT NULL, generation TEXT NOT NULL,
  PRIMARY KEY(kind,owner,slot)) WITHOUT ROWID`
const sourceTriggers = new Map<string, { table: string; sql: string }>()
const ownerKey = '$.harnessSessionTranscriptOwnerV1'

// Generation rows contain no payload. A writer on any SQLite connection revokes only
// the watched source keys it replaces; rollback restores the generation with the data.
function watch(table: string, kind: string, first: string, second: string | undefined, columns: string, updateWhen?: string) {
  for (const event of ['INSERT', 'UPDATE', 'DELETE'] as const) {
    const name = 'hbs_tool_readback_' + table + '_' + event.toLowerCase()
    const match = (row: string) => `(kind='${kind}' AND owner=${row}.${first} AND slot=${second ? 'CAST(' + row + '.' + second + ' AS TEXT)' : "''"})`
    const conditions = event === 'UPDATE' ? match('OLD') + ' OR ' + match('NEW') : match(event === 'INSERT' ? 'NEW' : 'OLD')
    const changes = event === 'UPDATE' ? 'UPDATE OF ' + columns : event
    const when = event === 'UPDATE' && updateWhen
      ? ` WHEN CASE WHEN EXISTS (SELECT 1 FROM ${sourceGenerationTable} WHERE ${conditions}) THEN (${updateWhen}) ELSE 0 END` : ''
    const sql = `CREATE TRIGGER ${name} BEFORE ${changes} ON ${table}${when} BEGIN DELETE FROM ${sourceGenerationTable} WHERE ${conditions}; END`
    sourceTriggers.set(name, { table, sql })
  }
}
watch('messages', 'message', 'session_id', 'id', 'session_id,id,role,history_sequence,metadata,tool_calls,content,segments,thinking,attachments')
watch('sessions', 'session', 'id', undefined, 'id,metadata', `OLD.id IS NOT NEW.id OR CASE
  WHEN OLD.metadata IS NEW.metadata THEN 0
  WHEN json_valid(OLD.metadata) IS NOT 1 OR json_valid(NEW.metadata) IS NOT 1 THEN 1
  WHEN json_type(OLD.metadata) <> 'object' OR json_type(NEW.metadata) <> 'object' THEN 1
  WHEN json_extract(OLD.metadata,'${ownerKey}') IS NOT json_extract(NEW.metadata,'${ownerKey}') THEN 1
  ELSE (SELECT count(*) FROM json_each(OLD.metadata) WHERE key='harnessSessionTranscriptOwnerV1')>1
    OR (SELECT count(*) FROM json_each(NEW.metadata) WHERE key='harnessSessionTranscriptOwnerV1')>1 END`)
watch('session_history_heads', 'head', 'session_id', undefined, 'session_id,current_rollout_id')
watch('session_history_rollouts', 'rollout', 'rollout_id', undefined, 'rollout_id,session_id,history_base_rollout_id,history_base_end_ordinal_exclusive')
watch('session_history_entries', 'entry', 'rollout_id', 'entry_ordinal', 'rollout_id,entry_ordinal,message_id,history_sequence,item_kind,payload_json')
watch('history_image_refs', 'images', 'owner', 'slot_key', 'owner,slot_key,digest')
watch('session_image_blobs', 'blob', 'digest', undefined, 'digest,bytes')
watch('message_text_refs', 'message_texts', 'owner', 'slot_key', 'owner,slot_key,digest')
watch('history_text_refs', 'history_texts', 'owner', 'slot_key', 'owner,slot_key,digest')
watch('session_text_blobs', 'text_blob', 'digest', undefined, 'digest,encoding,raw_byte_length,bytes')

type Objects = Map<string, { name: string; type: string; sql: string | null }>

function schemaObjects(db: Database.Database): Objects {
  const rows = db.prepare('SELECT name,type,sql FROM main.sqlite_schema').all() as Array<{ name: string; type: string; sql: string | null }>
  return new Map(rows.map(row => [row.name, row]))
}

// Preflight every name before DDL so a private collision is left untouched.
function install(db: Database.Database, objects: Objects, tables: Set<string>): boolean {
  const ledger = objects.get(sourceGenerationTable)
  if (ledger && (ledger.type !== 'table' || ledger.sql !== schema)) return false
  const missing: string[] = []
  for (const [name, trigger] of sourceTriggers) {
    if (!tables.has(trigger.table)) continue
    const existing = objects.get(name)
    if (existing && (existing.type !== 'trigger' || existing.sql !== trigger.sql)) return false
    if (!existing) missing.push(trigger.sql)
  }
  if (!ledger) db.exec(schema)
  for (const sql of missing) db.exec(sql)
  return true
}

export function installToolReadbackGenerationSources(db: Database.Database): Set<string> {
  const objects = schemaObjects(db)
  const tables = new Set([...objects.values()].filter(object => object.type === 'table').map(object => object.name))
  if (!install(db, objects, tables)) throw new Error('renderer_tool_result_generation_schema_changed')
  return tables
}
