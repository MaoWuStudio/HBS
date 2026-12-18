// SPDX-License-Identifier: MPL-2.0
import type Database from 'better-sqlite3'
import type { MemoryLibrary } from '../harness/memory/memory-library'
import { HBS_HARNESS_CORE_TURNS_TABLE, HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE } from '../persistence/database/hbs-harness-storage-schema'

// Resolve the actual transcript owners, including steering and intermediate
// tool messages. Rich IM records without a Core turn keep their message identity.
export function recordSecretaryReplay(library: MemoryLibrary, session: string, turn: string,
  chapter: string, messages: readonly string[]) {
  if (!messages.length) return
  const ids = new Set(messages)
  const turns = new Set<string>()
  for (const row of library.db.prepare(`WITH ids AS (SELECT value FROM json_each(@ids)),
    turns AS (SELECT * FROM ${HBS_HARNESS_CORE_TURNS_TABLE} WHERE session_id=@chapter)
    SELECT turn_id,input_message_id AS id FROM turns WHERE input_message_id IN ids
    UNION ALL SELECT turn_id,assistant_message_id FROM turns WHERE assistant_message_id IN ids
    UNION ALL SELECT turn_id,message_id FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE}
      WHERE session_id=@chapter AND message_id IN ids
    UNION ALL SELECT turn_id,j.value FROM turns,json_each(turns.steering_message_ids_json) j WHERE j.value IN ids`)
    .iterate({ chapter,ids:JSON.stringify([...ids]) }) as Iterable<{turn_id:string;id:string}>) {
    turns.add(row.turn_id)
    ids.delete(row.id)
  }
  for (const id of ids) turns.add('message:'+id)
  library.recordReplay(session,turn,chapter,[...turns])
}

/** This projection is only for model consumers. Raw IM history remains user-owned. */
export function suppressedMessages(db: Database.Database, session: string) {
  const ids = new Set<string>()
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_suppressed'").get()) return ids
  const withheld = db.prepare('SELECT turn FROM memory_suppressed WHERE session=?').pluck().all(session)
  if (!withheld.length) return ids
  for (const turn of withheld) if (typeof turn === 'string') {
    if (turn.startsWith('message:')) ids.add(turn.slice(8))
    if (turn.startsWith('hbs-core-turn:')) ids.add(turn.slice(14))
  }
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(HBS_HARNESS_CORE_TURNS_TABLE)) return ids
  for (const id of db.prepare(`WITH withheld AS (
    SELECT turn FROM memory_suppressed WHERE session=@session
  ), turns AS (SELECT * FROM ${HBS_HARNESS_CORE_TURNS_TABLE} WHERE session_id=@session AND turn_id IN (SELECT turn FROM withheld))
  SELECT input_message_id FROM turns UNION SELECT assistant_message_id FROM turns
  UNION SELECT message_id FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} WHERE session_id=@session AND turn_id IN (SELECT turn FROM withheld)
  UNION SELECT j.value FROM turns,json_each(turns.steering_message_ids_json) j`).pluck().all({ session })) {
    if (typeof id === 'string') ids.add(id)
  }
  return ids
}
