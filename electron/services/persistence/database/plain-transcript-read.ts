// SPDX-License-Identifier: MPL-2.0
import { isUtf8 } from 'node:buffer'
import type Database from 'better-sqlite3'
import { decodeHarnessTextMessage, type HarnessMessage } from '@hongbaoshu/harness-core'
import { PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE } from './product-visible-message-count'
import { requireContextCompactionSessionHistoryState } from './context-compaction-schema'
import { SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND } from './session-history-lineage-codec'
import { SESSION_HISTORY_LINEAGE_SCHEMA_VERSION } from './session-history-lineage-schema'

// The index records a checked pair of projection and lineage ROWIDs, scalars and
// an optional equal-text source. It contains no copy of a message body.
const pairs = 'session_history_plain_pairs'
const plain = `m.role IN ('user','assistant') AND m.is_complete = 1
  AND m.backend_type IS NULL AND m.model_id IS NULL AND m.model_label IS NULL AND m.provider_label IS NULL
  AND m.thinking IS NULL AND m.agent_name IS NULL AND m.segments IS NULL AND m.tool_calls IS NULL
  AND m.attachments IS NULL AND m.history_sequence = e.entry_ordinal + 1
  AND e.item_kind = '${SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND}'
  AND e.history_sequence = m.history_sequence AND e.message_id = m.id
  AND CASE WHEN typeof(m.content) = 'text' AND typeof(m.id) = 'text'
    AND typeof(m.timestamp) = 'integer' AND typeof(m.metadata) = 'text' THEN
    m.metadata = json_object('harnessCoreMessageV1',json_object('schemaVersion',1,
      'content',json_array(json_object('type','text','text',m.content))))
    AND e.payload_json = json_object('schemaVersion',2,'message',json_object(
      'id',m.id,'role',m.role,'content',m.content,'backendType',NULL,'modelId',NULL,'modelLabel',NULL,
      'providerLabel',NULL,'thinking',NULL,'timestamp',m.timestamp,'historySequence',m.history_sequence,
      'isComplete',json('true'),'agentName',NULL,'segments',NULL,'toolCalls',NULL,'attachments',NULL,'metadata',m.metadata))
  END`

const triggerSql = new Map<string, string>()
function defineTrigger(name: string, body: string): void {
  triggerSql.set(name, `CREATE TRIGGER ${name} ${body}`)
}
defineTrigger('verify_plain_pair', `BEFORE INSERT ON ${pairs}
  WHEN NOT EXISTS (
    SELECT 1 FROM messages m JOIN session_history_entries e ON e.rowid = NEW.entry_row
    WHERE m.rowid = NEW.message_row AND m.session_id=NEW.session_id AND m.id=NEW.message_id
      AND m.timestamp=NEW.created_at AND m.role=NEW.role AND ${plain}
      AND (NEW.text_row IS NULL OR EXISTS (SELECT 1 FROM messages t WHERE t.rowid=NEW.text_row
        AND t.session_id=m.session_id AND t.content=m.content))
  ) BEGIN SELECT RAISE(IGNORE); END`)
defineTrigger('immutable_plain_pair', `BEFORE UPDATE ON ${pairs} BEGIN SELECT RAISE(IGNORE); END`)

for (const [table, key] of [['messages', 'message_row'], ['session_history_entries', 'entry_row']] as const) {
  for (const event of ['INSERT', 'UPDATE', 'DELETE']) {
    const rows = event === 'INSERT' ? 'NEW.rowid' : event === 'DELETE' ? 'OLD.rowid' : 'OLD.rowid, NEW.rowid'
    const sharedText = key === 'message_row' ? ` OR text_row IN (${rows})` : ''
    defineTrigger(`invalidate_plain_${key}_${event}`, `AFTER ${event} ON ${table}
      BEGIN DELETE FROM ${pairs} WHERE ${key} IN (${rows})${sharedText}; END`)
  }
}

// REPLACE can delete a conflicting row without firing its DELETE triggers. Its
// logical key is still visible before the INSERT/UPDATE, including with recursive_triggers off.
for (const event of ['INSERT', 'UPDATE']) {
  for (const [table, key, conflictingKey] of [
    ['messages', 'message_row', 'session_id=NEW.session_id AND (id=NEW.id OR history_sequence=NEW.history_sequence)'],
    ['session_history_entries', 'entry_row', 'rollout_id=NEW.rollout_id AND entry_ordinal=NEW.entry_ordinal'],
  ]) {
    const conflicting = `SELECT rowid FROM ${table} WHERE ${conflictingKey}${event === 'UPDATE' ? ' AND rowid<>OLD.rowid' : ''}`
    const sharedText = key === 'message_row' ? ` OR text_row IN (${conflicting})` : ''
    defineTrigger(`replace_plain_${key}_${event}`, `BEFORE ${event} ON ${table} WHEN EXISTS (${conflicting})
      BEGIN DELETE FROM ${pairs} WHERE ${key} IN (${conflicting})${sharedText}; END`)
  }
}

function installedTriggers(database: Database.Database) {
  const rows = database.prepare(`SELECT name,sql FROM main.sqlite_schema WHERE type='trigger'
    AND name IN (${Array.from(triggerSql, () => '?').join(',')})`).all(...triggerSql.keys()) as { name: string; sql: string }[]
  return new Map(rows.map(row => [row.name, row.sql]))
}

export function ensurePlainTranscriptIndex(database: Database.Database): void {
  if (database.readonly) return
  database.transaction(() => {
    const installed = database.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(pairs)
    database.exec(`
      CREATE TABLE IF NOT EXISTS ${pairs} (
        message_row INTEGER PRIMARY KEY, entry_row INTEGER NOT NULL UNIQUE, schema_cookie INTEGER NOT NULL,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, text_size INTEGER NOT NULL, text_row INTEGER,
        message_id TEXT NOT NULL, role TEXT NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_plain_pair_size ON ${pairs}(session_id,text_size);
      CREATE INDEX IF NOT EXISTS idx_plain_text_source ON ${pairs}(text_row) WHERE text_row IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_plain_pair_cookie ON ${pairs}(schema_cookie);
    `)
    const triggers = installedTriggers(database)
    for (const [name, sql] of triggerSql) {
      if (triggers.get(name) === sql) continue
      database.exec(`DROP TRIGGER IF EXISTS main.${name}`)
      database.exec(sql)
    }
    const cookie = database.pragma('main.schema_version', { simple: true }) as number
    // VACUUM can renumber ROWIDs. A schema edit can also remove an invalidation trigger.
    const stale = database.prepare(`SELECT 1 FROM ${pairs} WHERE schema_cookie < ?
      UNION ALL SELECT 1 FROM ${pairs} WHERE schema_cookie > ? LIMIT 1`).get(cookie, cookie)
    if (!installed || stale) {
      if (stale) database.exec(`DELETE FROM ${pairs}`)
      // Existing sessions get the same check as newly appended messages.
      database.prepare(bulkInsertSql(false)).run({ cookie })
    }
  })()
}

function bulkInsertSql(scoped: boolean): string {
  return `WITH candidates AS (
    SELECT m.rowid AS source, e.rowid AS entry, m.session_id AS session, octet_length(m.content) AS size,
      min(m.rowid) OVER (PARTITION BY m.session_id, octet_length(m.content)) AS candidate
    FROM session_history_heads h JOIN hbs_harness_core_session_state cs ON cs.session_id=h.session_id
    JOIN messages m ON m.session_id=h.session_id
    JOIN session_history_entries e ON e.rollout_id=h.current_rollout_id AND e.entry_ordinal=m.history_sequence-1
    WHERE m.role IN ('user','assistant') AND m.attachments IS NULL AND m.tool_calls IS NULL
      ${scoped ? 'AND m.session_id=@session AND m.history_sequence>=@first AND m.history_sequence<@end' : ''}
  )
  INSERT OR IGNORE INTO ${pairs}
  SELECT c.source,c.entry,@cookie,c.session,c.size,
    CASE WHEN c.candidate<>c.source AND candidate.content=m.content THEN c.candidate END, m.id, m.role, m.timestamp
  FROM candidates c JOIN messages m ON m.rowid=c.source JOIN messages candidate ON candidate.rowid=c.candidate`
}

export function indexPlainMessageRange(database: Database.Database, session: string, first: number, end: number): void {
  database.prepare(bulkInsertSql(true)).run({ session, first, end, cookie: database.pragma('main.schema_version', { simple: true }) })
}

const insertPair = new WeakMap<Database.Database, Database.Statement<[string, string]>>()

export function indexPlainMessagePair(database: Database.Database, sessionId: string, messageId: string): void {
  let insert = insertPair.get(database)
  if (!insert) {
    insert = database.prepare<[string, string]>(`INSERT OR IGNORE INTO ${pairs}
      SELECT m.rowid, e.rowid, (SELECT schema_version FROM pragma_schema_version), m.session_id, octet_length(m.content),
      (SELECT t.rowid FROM messages t WHERE t.rowid=(
        SELECT coalesce(p.text_row,p.message_row) FROM ${pairs} p
        WHERE p.session_id=m.session_id AND p.text_size=octet_length(m.content) LIMIT 1
      ) AND t.content=m.content AND t.rowid<>m.rowid), m.id, m.role, m.timestamp
    FROM messages m JOIN session_history_heads h ON h.session_id=m.session_id
    JOIN session_history_entries e ON e.rollout_id=h.current_rollout_id AND e.entry_ordinal=m.history_sequence-1
    WHERE m.session_id=? AND m.id=?`)
    insertPair.set(database, insert)
  }
  insert.run(sessionId, messageId)
}

function readVerifiedPlainTranscriptHead(database: Database.Database, sessionId: string, allowMixed = false) {
  if (!database.inTransaction) return
  if (database.pragma('encoding', { simple: true }) !== 'UTF-8') return
  if (!database.prepare("SELECT 1 FROM main.sqlite_schema WHERE type='table' AND name=?").get(pairs)) return
  // Standalone projection readers can open the database without running the Core schema installer.
  const triggers = installedTriggers(database)
  if (Array.from(triggerSql).some(([name, sql]) => triggers.get(name) !== sql)) return
  const shadow = database.prepare(`SELECT 1 FROM temp.sqlite_schema WHERE type IN ('table','view')
    AND name IN ('messages','sessions','session_history_heads','session_history_rollouts','session_history_entries',
      '${pairs}','context_compaction_session_history_state') LIMIT 1`).get()
  if (shadow) return
  const cookie = database.pragma('main.schema_version', { simple: true })
  if (!Number.isSafeInteger(cookie) || typeof cookie !== 'number') return
  const head = database.prepare(`
    SELECT r.rollout_id AS rolloutId, s.message_count AS count
    FROM sessions s JOIN session_history_heads h ON h.session_id = s.id
      JOIN session_history_rollouts r ON r.rollout_id = h.current_rollout_id AND r.session_id = s.id
    WHERE s.id = ? AND r.schema_version = ? AND r.operation_kind = 'initial'
      AND r.history_base_rollout_id IS NULL AND r.history_base_end_ordinal_exclusive IS NULL
  `).get(sessionId, SESSION_HISTORY_LINEAGE_SCHEMA_VERSION) as { rolloutId: string; count: number } | undefined
  if (!head || !head.count) return
  // A straight append has exactly one entry per stored message, including hidden messages.
  const counts = database.prepare(`
    SELECT (SELECT count(*) FROM messages WHERE session_id=@session) AS messages,
      (SELECT count(*) FROM session_history_entries WHERE rollout_id=@rollout) AS entries,
      (SELECT count(*) FROM session_history_entries e JOIN ${pairs} p ON p.entry_row=e.rowid
        JOIN messages origin ON origin.rowid=p.message_row AND origin.session_id=p.session_id
        WHERE e.rollout_id=@rollout AND p.schema_cookie=@cookie AND p.session_id=@session) AS indexed
  `).get({ session: sessionId, rollout: head.rolloutId, cookie }) as { messages: number; entries: number; indexed: number }
  const allPlain = counts.indexed === counts.entries
  if (!counts.indexed || counts.messages !== counts.entries || head.count > counts.entries
      || (allPlain && head.count !== counts.messages) || (!allPlain && !allowMixed)
      || requireContextCompactionSessionHistoryState(database, sessionId).nextSequence !== counts.messages + 1) return
  return { rolloutId: head.rolloutId, visibleCount: head.count, count: counts.messages, allPlain, cookie }
}

function readVerifiedPlainTranscriptWindow(
  database: Database.Database,
  sessionId: string,
  head: Readonly<{ rolloutId: string; count: number; cookie: number }>,
  start: number,
  messages: HarnessMessage[] = [],
  filled = 0,
): HarnessMessage[] | undefined {
  const query = database.prepare(`
    SELECT p.message_id, p.role, p.created_at, CAST(coalesce(p.text_row,p.message_row) AS TEXT),
      e.entry_ordinal, CAST(m.content AS BLOB)
    FROM session_history_entries e JOIN ${pairs} p ON p.entry_row=e.rowid
    LEFT JOIN messages m ON m.rowid=CASE WHEN p.text_row IS NULL THEN p.message_row END
    WHERE e.rollout_id=? AND e.entry_ordinal>=? AND p.session_id=? AND p.schema_cookie=?
    ORDER BY e.entry_ordinal
  `).raw()
  const textByRow = new Map<string, string>()
  const readSource = database.prepare('SELECT CAST(content AS BLOB) FROM messages WHERE rowid=?').pluck()
  for (const raw of query.iterate(head.rolloutId, start, sessionId, head.cookie)) {
    const [id, role, createdAt, textRow, ordinal, bytes] = raw as [string, string, number, string, number, Buffer | null]
    const index = ordinal - start
    if (!Number.isSafeInteger(ordinal) || index < 0 || ordinal >= head.count || messages[index] !== undefined) return
    let text = textByRow.get(textRow)
    if (text === undefined) {
      const data = bytes ?? readSource.get(textRow)
      if (!Buffer.isBuffer(data) || !isUtf8(data)) return
      text = data.toString('utf8')
      textByRow.set(textRow, text)
    }
    messages[index] = decodeHarnessTextMessage(id, role, text, createdAt)
    filled++
  }
  return filled === head.count - start ? messages : undefined
}

export interface UnindexedTranscriptEntry {
  ordinal: number
  id: string
  sequence: number
  kind: string
  payload: string
}

/** Reuse each verified text pair on an initial rollout; the storage owner checks the remaining entries together. */
export function readPlainTranscript(
  database: Database.Database,
  sessionId: string,
  readUnindexed?: (rolloutId: string, entries: readonly UnindexedTranscriptEntry[]) => readonly HarnessMessage[] | undefined,
): HarnessMessage[] | undefined {
  const head = readVerifiedPlainTranscriptHead(database, sessionId, Boolean(readUnindexed))
  if (!head) return
  if (head.allPlain) return readVerifiedPlainTranscriptWindow(database, sessionId, head, 0)
  if (!readUnindexed) return
  const entries = database.prepare(`
    SELECT e.entry_ordinal AS ordinal, e.message_id AS id, e.history_sequence AS sequence,
      e.item_kind AS kind, e.payload_json AS payload,
      (SELECT CASE WHEN ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE} THEN 1 ELSE 0 END
       FROM messages WHERE session_id=@session AND id=e.message_id) AS visible
    FROM session_history_entries e WHERE e.rollout_id=@rollout AND NOT EXISTS (
      SELECT 1 FROM ${pairs} p JOIN messages m ON m.rowid=p.message_row AND m.session_id=p.session_id
      WHERE p.entry_row=e.rowid AND p.session_id=@session AND p.schema_cookie=@cookie)
    ORDER BY e.entry_ordinal
  `).all({ rollout: head.rolloutId, session: sessionId, cookie: head.cookie }) as (UnindexedTranscriptEntry & { visible: number | null })[]
  if (entries.some(e => !Number.isSafeInteger(e.ordinal) || e.ordinal < 0 || e.ordinal >= head.count
      || e.sequence !== e.ordinal + 1 || e.kind !== SESSION_HISTORY_MESSAGE_SNAPSHOT_ITEM_KIND || e.visible === null)) return
  // Certified single-text user/assistant messages are all product-visible.
  if (head.count - entries.filter(entry => !entry.visible).length !== head.visibleCount) return
  const remainder = readUnindexed(head.rolloutId, entries)
  if (!remainder || remainder.length !== entries.length) return
  const messages: HarnessMessage[] = []
  entries.forEach((entry, index) => { messages[entry.ordinal] = remainder[index]! })
  return readVerifiedPlainTranscriptWindow(database, sessionId, head, 0, messages, remainder.length)
}

/** The checked projection/lineage pairs attest the skipped bodies without loading them. */
export function readVerifiedRecoverySuffix(
  database: Database.Database,
  sessionId: string,
  prefixMessageIds: readonly string[],
): {
  prefix: readonly Pick<HarnessMessage, 'id' | 'role' | 'createdAt'>[]
  messages: readonly HarnessMessage[]
  messageCount: number
  visibleMessageCount: number
} | undefined {
  const head = readVerifiedPlainTranscriptHead(database, sessionId)
  const start = prefixMessageIds.length
  if (!head || start === 0 || start >= head.count) return
  const identities = database.prepare(`
    SELECT e.entry_ordinal AS ordinal, p.message_id AS id, p.role AS role, p.created_at AS createdAt
    FROM session_history_entries e JOIN ${pairs} p ON p.entry_row=e.rowid
    WHERE e.rollout_id=? AND e.entry_ordinal<? AND p.session_id=? AND p.schema_cookie=?
    ORDER BY e.entry_ordinal
  `) as Database.Statement<[string, number, string, number], Pick<HarnessMessage, 'id' | 'role' | 'createdAt'> & { ordinal: number }>
  const prefix: Pick<HarnessMessage, 'id' | 'role' | 'createdAt'>[] = []
  for (const { ordinal, id, role, createdAt } of identities.iterate(head.rolloutId, start, sessionId, head.cookie)) {
    if (ordinal !== prefix.length || id !== prefixMessageIds[ordinal]) return
    prefix.push({ id, role, createdAt })
  }
  if (prefix.length !== start) return
  const messages = readVerifiedPlainTranscriptWindow(database, sessionId, head, start)
  if (!messages) return
  return { prefix, messages, messageCount: head.count, visibleMessageCount: head.count }
}
