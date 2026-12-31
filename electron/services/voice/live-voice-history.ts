// SPDX-License-Identifier: MPL-2.0
import { readStoredLiveVoiceTurnMetadata, VOICE_HISTORY_RESULT_CHARS as RESULT_CHARS, type LiveVoiceEventDto } from '@shared/contracts/voiceRouting'
import { getDb, getSessionMetadata } from '../persistence/database/app-database'
import { PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE } from '../persistence/database/product-visible-message-count'
import { resolveStoredMessageContent, STORED_TEXT_SLOTS_MANIFEST_KEY } from '../persistence/database/session-text-storage'
import { hasSecretaryProfile } from '@shared/secretary/secretarySession'
import { HIDDEN_DELEGATION_SQL, STORED_CALL_ID_SQL } from './stored-voice-metadata-sql'

type TranscriptEvent = Extract<LiveVoiceEventDto, { type: 'turn_sealed' | 'turn_persisted' }>
interface Excerpt { at: number; role: 'user' | 'assistant'; text: string }
const EXCERPT_CHARS = 400
const RECALL_QUERY_LOOKBACK_CHARS = 40
// Even the shortest serialized excerpt needs more than 32 characters.
const MAX_ROWS_IN_BUDGET = Math.ceil(RESULT_CHARS / 32)
const PLACEHOLDER_TEXTS = ['', '（实时语音播报）', '（已接收语音）', '（无语音回复）'] as const
const IGNORED_PLACEHOLDERS = new Set<string>(PLACEHOLDER_TEXTS)
const PLACEHOLDERS_SQL = `(${PLACEHOLDER_TEXTS.map(text => `'${text.replaceAll("'", "''")}'`).join(', ')})`
const initializedHistoryDbs = new WeakSet<object>()

// A chat turn may own the canonical transcript lease for the entire call.
// Checkpoint spoken text separately and retire it when the canonical turn lands.
export function checkpointVoiceTranscript(sessionId: string, event: TranscriptEvent) {
  const db = getDb()
  if (event.turnIndex === undefined) return
  if (!initializedHistoryDbs.has(db)) {
    db.exec(`CREATE TABLE IF NOT EXISTS voice_pending_transcript (
      session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, call TEXT NOT NULL, turn INTEGER NOT NULL,
      at INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY(session,call,turn,role));
      CREATE INDEX IF NOT EXISTS voice_pending_transcript_time ON voice_pending_transcript(session,at)`)
    initializedHistoryDbs.add(db)
  }
  if (event.type === 'turn_persisted') {
    db.prepare('DELETE FROM voice_pending_transcript WHERE session=? AND call=? AND turn=?').run(sessionId, event.callId, event.turnIndex)
    return
  }
  if (event.unverifiedInput || (!event.userText.trim() && !event.autonomous)) return
  const insert = db.prepare(`INSERT INTO voice_pending_transcript VALUES(?,?,?,?,?,?)
    ON CONFLICT(session,call,turn,role) DO UPDATE SET text=excluded.text
    WHERE text <> excluded.text`)
  const at = Date.now()
  db.transaction(() => {
    for (const [role, text] of [['user', event.userText], ['assistant', event.assistantText]] as const) {
      if (text.trim()) insert.run(sessionId, event.callId, event.turnIndex, at, role, text)
    }
  })()
}

export function recallVoiceHistory(sessionId: string, args: Record<string, unknown>, onlyCallId?: string): Excerpt[] {
  const db = getDb()
  const limit = typeof args.limit === 'number' && Number.isFinite(args.limit)
    ? Math.max(1, Math.min(MAX_ROWS_IN_BUDGET, Math.floor(args.limit))) : 8
  const params = {
    session: sessionId, query: typeof args.query === 'string' ? args.query.trim() : '',
    before: typeof args.beforeTimestamp === 'number' && Number.isFinite(args.beforeTimestamp)
      ? args.beforeTimestamp : Number.MAX_SAFE_INTEGER,
    limit, chars: EXCERPT_CHARS, call: onlyCallId ?? null,
  }
  const hasTable = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name))
  const secretary = !onlyCallId && hasSecretaryProfile(getSessionMetadata(sessionId)) && hasTable('secretary_rich')
  const queries: string[] = []
  if (hasTable('voice_pending_transcript')) queries.push(`SELECT at,role,text AS body,rowid AS seq FROM voice_pending_transcript
    WHERE session=@session AND at<@before AND (@call IS NULL OR call=@call)
    ${secretary ? `AND NOT EXISTS (SELECT 1 FROM secretary_rich r JOIN secretary_message_flags f ON f.session=r.session AND f.id=r.id
      WHERE r.session=@session AND r.kind='call' AND json_valid(r.payload) AND json_extract(r.payload,'$.liveId')=voice_pending_transcript.call AND f.hidden=1)` : ''}`)
  const found: Excerpt[] = []
  // Only the Host supplies onlyCallId, at OpenAI rollover before canonical persistence.
  if (!onlyCallId) {
    const packedContentSql = `(json_valid(metadata) AND json_type(metadata,'$.${STORED_TEXT_SLOTS_MANIFEST_KEY}.c')='text')`
    const messageRows = db.prepare(`SELECT id,timestamp AS at,role,content AS body,metadata,history_sequence AS seq FROM messages
      WHERE session_id=@session AND timestamp<@before AND role IN ('user','assistant') AND is_complete=1
      AND (@query='' OR instr(lower(content),lower(@query))>0 OR ${packedContentSql})
      AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE} AND NOT (${HIDDEN_DELEGATION_SQL})
      ${secretary ? `AND NOT EXISTS (SELECT 1 FROM secretary_message_flags WHERE session=@session AND id=messages.id AND hidden<>0)
        AND NOT EXISTS (SELECT 1 FROM secretary_rich r WHERE r.session=@session AND (r.id=messages.id
          OR r.kind='call' AND json_valid(r.payload) AND (messages.id='secretary-report:' || r.id
          OR json_extract(r.payload,'$.liveId')=(${STORED_CALL_ID_SQL}) AND
             (json_array_length(r.payload,'$.transcript')>0 OR EXISTS (SELECT 1 FROM secretary_message_flags WHERE session=r.session AND id=r.id AND hidden=1)))))` : ''}
      ORDER BY timestamp DESC, history_sequence DESC`).iterate(params) as IterableIterator<{
      id: string; at: number; role: string; body: string; metadata: string | null; seq: number
    }>
    const queryLower = params.query.toLowerCase()
    let matchedMessages = 0
    for (const row of messageRows) {
      if (row.role !== 'user' && row.role !== 'assistant') continue
      if (readStoredLiveVoiceTurnMetadata(row.metadata)?.unverifiedInput) continue
      const body = resolveStoredMessageContent(db, [sessionId, row.id], row.body, row.metadata)
      if (IGNORED_PLACEHOLDERS.has(body.trim())) continue
      let startIndex = 0
      if (queryLower) {
        const hit = body.toLowerCase().indexOf(queryLower)
        if (hit < 0) continue
        startIndex = Math.max(0, hit - RECALL_QUERY_LOOKBACK_CHARS)
      }
      found.push({ at: row.at, role: row.role, text: body.slice(startIndex, startIndex + EXCERPT_CHARS) })
      matchedMessages += 1
      if (matchedMessages >= limit) break
    }
    if (secretary) {
      const visible = `r.session=@session AND r.at<@before AND json_valid(r.payload)
        AND NOT EXISTS (SELECT 1 FROM secretary_message_flags f WHERE f.session=r.session AND f.id=r.id AND f.hidden=1)`
      queries.push(`SELECT r.at,r.role,r.rowid AS seq,CASE r.kind WHEN 'voice' THEN json_extract(r.payload,'$.transcript')
        WHEN 'call' THEN json_extract(r.payload,'$.summary') ELSE json_extract(r.payload,'$.text') END AS body
        FROM secretary_rich r WHERE ${visible} AND r.kind IN ('voice','call','text')`)
      queries.push(`SELECT r.at,json_extract(line.value,'$.role') AS role,line.key AS seq,json_extract(line.value,'$.text') AS body
        FROM secretary_rich r, json_each(CASE WHEN json_valid(r.payload) THEN r.payload END,'$.transcript') line
        WHERE ${visible} AND r.kind='call' AND line.type='object'`)
    }
  }
  for (const source of queries) {
    const rows = db.prepare(`SELECT at,role,substr(body, max(1, instr(lower(body),lower(@query))-${RECALL_QUERY_LOOKBACK_CHARS}), @chars) AS text
      FROM (${source}) WHERE typeof(body)='text' AND trim(body) NOT IN ${PLACEHOLDERS_SQL}
      AND (@query='' OR instr(lower(body),lower(@query))>0) ORDER BY at DESC,seq DESC LIMIT @limit`).all(params)
    for (const row of rows) {
      if (!row || typeof row !== 'object' || !('at' in row) || typeof row.at !== 'number' ||
        !('role' in row) || (row.role !== 'user' && row.role !== 'assistant') || !('text' in row) || typeof row.text !== 'string') continue
      found.push({ at: row.at, role: row.role, text: row.text })
    }
  }
  const result: Excerpt[] = []
  let size = JSON.stringify({ ok: true, excerpts: [] }).length
  for (const entry of found.sort((a, b) => b.at - a.at).slice(0, limit)) {
    size += JSON.stringify(entry).length + 1
    if (size > RESULT_CHARS) break
    result.unshift(entry)
  }
  return result
}
