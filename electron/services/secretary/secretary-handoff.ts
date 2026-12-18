// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { getDb } from '../persistence/database/app-database'
import { collaborationSessions, listCollaborationSessions, readCollaborationMessages, sendCollaborationMessage } from '../harness/sessions/session-collaboration-service'
import type { collaborationWorkspaces } from '../harness/sessions/session-collaboration-workspaces'
import { persistSecretaryReport } from './secretary-transcript'
import { secretaryHistorySessions } from './secretary-im'
import { record, required } from './secretary-store'
import { secretaryModelCatalog } from './secretary-routing'

export async function codingHandoff(source: string, turn: string, call: string, raw: unknown,
  enqueue: (sessionId: string, text: string, requestId: string) => void, assertCurrent: () => void,
  choices: ReturnType<typeof collaborationWorkspaces>, visibleSource: boolean, bind?: (sessionId:string, requestId:string, draft:boolean)=>void) {
  assertCurrent()
  if (!record(raw)) throw new Error('无效的协同请求。')
  if (raw.action === 'list_sessions' || raw.action === 'list_workspaces_and_sessions') return listCollaborationSessions(raw, choices)
  if (raw.action === 'read_messages') return readCollaborationMessages(raw)
  if (raw.action !== 'send_message' && raw.action !== 'handoff') throw new Error('未知协同操作。')
  for (const field of ['autoStart','notifyOnComplete']) if (raw[field] !== undefined && typeof raw[field] !== 'boolean') throw new Error('无效的投递选项。')
  const mode = raw.mode ?? (raw.autoStart ? 'send' : 'draft')
  if (mode !== 'draft' && mode !== 'send') throw new Error('无效的投递模式。')
  const db = getDb()
  const readReceipt = () => db.prepare('SELECT target AS sessionId,title,workspace FROM secretary_handoffs WHERE source=? AND turn=? AND call=?').get(source, turn, call)
  const message = raw.message === undefined ? ['故障现象',required(raw.symptom),'诊断结论',required(raw.diagnosis),'建议处理方向',required(raw.nextSteps)].join('\n\n') : required(raw.message)
  const catalog = secretaryModelCatalog()
  const model = catalog.models.find(item => item.modelId === raw.model && (raw.backendType === undefined || raw.backendType === 'native_agent'))?.id ?? raw.model
  const requestId = 'handoff:' + createHash('sha256').update(JSON.stringify([source,turn,call])).digest('hex')
  return sendCollaborationMessage({...raw,model},message,mode,choices,catalog.appDefault,{
    assertCurrent, readReceipt,
    appendBrief: (sessionId,recheck) => persistSecretaryReport({version:1,id:requestId,kind:'report',fromSessionId:source,toSessionId:sessionId,
      text:'秘书移交简报\n\n'+message,createdAt:Date.now()},recheck),
    enqueue(sessionId) {
      if (visibleSource && raw.notifyOnComplete !== false) db.prepare('INSERT INTO secretary_handoff_notifications VALUES(?,?,?)').run(requestId,source,sessionId)
      enqueue(sessionId,message,requestId)
    },
    saveReceipt({sessionId,title,workspace}) {
      bind?.(sessionId,requestId,mode==='draft')
      db.prepare('INSERT INTO secretary_handoffs VALUES(?,?,?,?,?,?)').run(source,turn,call,sessionId,title,workspace)
    },
  })
}
export function resolveCodingHandoff(source: string, target: string) {
  const receipt = getDb().prepare(`SELECT 1 FROM secretary_handoffs h WHERE h.target=? AND (h.source=? OR EXISTS (
    SELECT 1 FROM secretary_reports r WHERE r.target=? AND r.source=h.source AND h.turn='hbs-core-turn:' || r.id AND r.delivered=1))
    UNION ALL SELECT 1 FROM secretary_reports r WHERE r.source=? AND r.delivered=1 AND r.source<>r.target
      AND r.target IN (SELECT value FROM json_each(?)) LIMIT 1`).get(target, source, source, target, JSON.stringify(secretaryHistorySessions(source)))
  if (!receipt || !collaborationSessions([target]).length) throw new Error('工程会话已不可用。')
  return { sessionId: target }
}
