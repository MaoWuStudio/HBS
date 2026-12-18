// SPDX-License-Identifier: MPL-2.0
import type { HbsAssistantLifecycleSessionItem } from '@hongbaoshu/frontend-api/plugin'
import { getDb, patchMainSessionMetadataFields } from '../persistence/database/app-database'
import { resolveStoredMessageContent } from '../persistence/database/session-text-storage'
import { sessionLifecycle } from '../session-operations/scoped-session-lifecycle'
import { subscribeSessionPermanentDeletion } from '../session-operations/session-deletion'
import { record, type SecretaryStore, type Specialist } from './secretary-store'

export function installSecretarySessionCleanup(store: SecretaryStore) {
  store.db.exec(`CREATE TRIGGER IF NOT EXISTS secretary_delete_session_dependents AFTER DELETE ON sessions BEGIN ${companionDeletes('(OLD.id)').join(';\n')}; END`)
}

export function detachMissingRoutineRoles(store: SecretaryStore, ids: readonly string[]) {
  const { db } = store
  db.transaction(() => {
    const missing = db.prepare(`SELECT r.session_id FROM secretary_routines r JOIN sessions s ON s.id=r.session_id
      WHERE COALESCE(r.specialistId,CASE WHEN json_valid(s.metadata) THEN json_extract(s.metadata,'$.specialistId') END)
        NOT IN (SELECT value FROM json_each(?))
      AND (r.specialistId IS NOT NULL OR CASE WHEN json_valid(s.metadata) THEN json_type(s.metadata,'$.specialistId')='text' END)`).pluck().all(JSON.stringify(ids))
    for (const session of missing) if (typeof session === 'string') {
      db.prepare('UPDATE secretary_routines SET specialistId=NULL WHERE session_id=?').run(session)
      db.prepare("UPDATE secretary_sessions SET profile='secretary-topic' WHERE id=?").run(session)
      patchMainSessionMetadataFields(session,{set:{sessionProfile:'secretary-topic'},remove:['specialistId']})
    }
  })()
}

export function listSecretaryLifecycle(store: SecretaryStore, input: Record<string,unknown>, specialists: readonly Specialist[], sessionId?:string): HbsAssistantLifecycleSessionItem[] {
  if (input.filter !== undefined && !['all','archived','trashed'].includes(String(input.filter)) ||
      input.contactKind !== undefined && !['chief','specialist','topic'].includes(String(input.contactKind)) ||
      input.query !== undefined && typeof input.query !== 'string') throw new Error('历史会话过滤条件无效。')
  const query = input.query?.trim().toLowerCase() ?? ''
  const rows = store.db.prepare(`SELECT o.id,o.contactSlot,c.name,CASE
    WHEN json_type(s.metadata,'$.specialistId')='text' THEN 'specialist:'||json_extract(s.metadata,'$.specialistId')
    WHEN o.profile='secretary-chief' THEN 'chief' ELSE 'topic:'||o.id END AS backgroundOwner FROM secretary_sessions o JOIN sessions s ON s.id=o.id
    LEFT JOIN secretary_contacts c ON c.id=o.id WHERE (? IS NULL OR o.id=?) AND
    ((o.contactSlot IS NOT NULL AND json_type(s.metadata,'$.archivedAt')='integer') OR json_extract(s.metadata,'$.trashKind')='session') ORDER BY s.updated_at DESC`).all(sessionId ?? null,sessionId ?? null)
  return rows.flatMap((row): HbsAssistantLifecycleSessionItem[] => {
    if (!record(row) || typeof row.id !== 'string') return []
    const info = sessionLifecycle(row.id)
    if (info.state === 'active' || input.filter && input.filter !== 'all' && info.state !== input.filter) return []
    const contactSlot = typeof row.contactSlot === 'string' ? row.contactSlot : row.backgroundOwner
    if (typeof contactSlot !== 'string') return []
    const contactKind = contactSlot === 'chief' ? 'chief' : contactSlot.startsWith('topic:') ? 'topic' : 'specialist'
    const member = specialists.find(role => 'specialist:'+role.id === contactSlot)
    const contactName = contactKind === 'chief' ? store.profile().nickname : member?.name ?? (typeof row.name === 'string' ? row.name : info.title)
    if (input.contactKind && input.contactKind !== contactKind || !(contactName+' '+info.title).toLowerCase().includes(query)) return []
    const last = store.db.prepare("SELECT id,content,metadata FROM messages WHERE session_id=? AND role IN ('assistant','user') ORDER BY history_sequence DESC LIMIT 1").get(row.id)
    const lastPreview = record(last) && typeof last.id === 'string' && typeof last.content === 'string'
      ? resolveStoredMessageContent(store.db,[row.id,last.id],last.content,typeof last.metadata === 'string' ? last.metadata : null).split('\n')[0] ?? '' : ''
    const occupied = store.db.prepare('SELECT 1 FROM secretary_sessions WHERE slot=? AND id<>?').get(contactSlot,row.id)
    return [{ ...info, state:info.state, contactKind, contactName, contactSlot, lastPreview, canRestoreContact: row.contactSlot !== null && !occupied && (contactKind !== 'specialist' || Boolean(member)) }]
  })
}

// Run the companion-table cascade within the session owner's existing delete transaction.
// The notification also covers stores that existed before the trigger was installed.
function companionDeletes(scope:string) {
  const columns: Record<string,string[]> = {
    secretary_rich:['session'],secretary_rich_seen:['session'],secretary_contacts:['id'],secretary_topic_configs:['session'],
    memory_usage:['session'],memory_suppressed:['session'],
    secretary_source_observations:['session'],secretary_message_flags:['session'],secretary_reactions:['session'],secretary_context_requests:['session'],
    secretary_delegations:['source','target'],secretary_handoffs:['source','target'],secretary_handoff_notifications:['source','target'],
    secretary_reports:['source','target'],dream_evidence:['sessionId'],dream_feedback:['sessionId'],secretary_action_receipts:['session'],secretary_reply_format:['session'],
    secretary_work_proposals:['sourceSession','targetSession'],secretary_interactions:['session'],secretary_active_inputs:['session'],
    secretary_attention_queue:['session'],secretary_routines:['session_id'],secretary_sessions:['id'],
  }
  return [
    'DELETE FROM secretary_activity WHERE id IN (SELECT id FROM secretary_reports WHERE source IN '+scope+' OR target IN '+scope+')',
    "DELETE FROM secretary_activity WHERE id IN (SELECT 'proposal:'||id FROM secretary_work_proposals WHERE sourceSession IN "+scope+' OR targetSession IN '+scope+')',
    'DELETE FROM secretary_extension_decisions WHERE proposal IN (SELECT id FROM secretary_work_proposals WHERE sourceSession IN '+scope+' OR targetSession IN '+scope+')',
    "DELETE FROM secretary_attachment_cache WHERE json_valid(id) AND json_extract(id,'$[0]') IN "+scope,
    `DELETE FROM secretary_contact_prefs WHERE slot IN (SELECT contactSlot FROM secretary_sessions WHERE id IN ${scope})
      AND NOT EXISTS (SELECT 1 FROM secretary_sessions WHERE contactSlot=secretary_contact_prefs.slot AND id NOT IN ${scope})`,
    ...Object.entries(columns).map(([table,fields])=>'DELETE FROM '+table+' WHERE '+fields.map(col=>col+' IN '+scope).join(' OR ')),
  ]
}
subscribeSessionPermanentDeletion(ids => {
  const db = getDb()
  const known = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','trigger')").pluck().all())
  db.transaction(() => {
    const scope = '(SELECT value FROM json_each(@ids))', args = { ids:JSON.stringify(ids) }
    if (known.has('secretary_follow_events')) {
      // Keep the independent goal, but detach source text and navigation even
      // when the bundled assistant is currently disabled.
      db.prepare(`UPDATE secretary_follow_events
        SET data=json_remove(json_set(data,'$.body','原会话已删除。','$.state','expired','$.reason','来源已删除'),'$.sessionId','$.messageId','$.label')
        WHERE json_valid(data) AND json_extract(data,'$.sessionId') IN ${scope}`).run(args)
      db.prepare(`UPDATE secretary_matters SET data=json_set(data,'$.sessionIds',json(
        (SELECT json_group_array(value) FROM json_each(data,'$.sessionIds') WHERE value NOT IN ${scope})))
        WHERE json_valid(data) AND EXISTS(SELECT 1 FROM json_each(data,'$.sessionIds') WHERE value IN ${scope})`).run(args)
    }
    if (known.has('extension_agent_sessions')) db.prepare('DELETE FROM extension_agent_sessions WHERE sessionId IN '+scope).run(args)
    if (!known.has('secretary_sessions') || known.has('secretary_delete_session_dependents')) return
    const hasContactSlot=(db.pragma('table_info(secretary_sessions)') as {name:string}[]).some(col=>col.name==='contactSlot')
    for (const sql of companionDeletes(scope)) {
      const table=sql.split(' ')[2]!
      if (known.has(table) && (table!=='secretary_contact_prefs' || hasContactSlot)) db.prepare(sql).run(args)
    }
  })()
})
