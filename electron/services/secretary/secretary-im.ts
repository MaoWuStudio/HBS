// SPDX-License-Identifier: MPL-2.0
import { HBS_HARNESS_CORE_TURNS_TABLE, HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE } from '../persistence/database/hbs-harness-storage-schema'
import { PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE } from '../persistence/database/product-visible-message-count'
import { projectHarnessCoreMessagesForRenderer } from '../persistence/database/harness-core-message-renderer-projection'
import { suppressedMessages } from './secretary-memory-history'
import { readSecretaryEvidence } from './secretary-evidence'
import { readToolCallSourceIcons } from '@shared/runtime/readback/toolCallDisplay'
import { readWebCitationsForContent } from '@shared/providers/providerWebCitations'
import { projectWebSources, type WebSource } from '@shared/runtime/readback/webSources'
import { RENDERER_MESSAGE_PAGE_SIZE } from '@shared/chat/rendererMessagePage'
import { collectChatDeliveredArtifacts } from '@shared/chat/chatArtifactDelivery'
import { collectChatDeliveredUiArtifacts, type ChatDeliveredUiArtifact } from '@shared/chat/chatUiArtifactDelivery'
import { readGenUiState, readStoredUiArtifactToolCalls } from '../gen-ui/gen-ui-state-store'
import { listRendererSessionIndexByIds } from '../persistence/session-index-read-model'
import { inferPreviewMimeTypeFromPath } from '@shared/workspace/mediaPreview'
import { projectRendererHistoryMessage } from '../persistence/renderer-message-page-read-model'
import type { HbsAssistantAttachment, HbsAssistantHistory, HbsAssistantHubEvent, HbsAssistantMessage, HbsAssistantResolvedUiArtifact, HbsAssistantUiArtifactSummary } from '@hongbaoshu/frontend-api/plugin'
import { readStoredLiveVoiceTurnMetadata, readVoiceDelegatedTurnMetadata } from '@shared/contracts/voiceRouting'
import { getDb, getMessagesByIds, getSessionById, isSessionTrashedMetadata, type DbMessage } from '../persistence/database/app-database'
import { record, required } from './secretary-store'
import { toPublicProposal, type StoredWorkProposalRow } from './secretary-work-accounts'

import { HIDDEN_DELEGATION_SQL, STORED_CALL_ID_SQL } from '../voice/stored-voice-metadata-sql'
export { HIDDEN_DELEGATION_SQL, STORED_CALL_ID_SQL } from '../voice/stored-voice-metadata-sql'
const listeners = new Set<(event: HbsAssistantHubEvent) => void>()
const live = new Map<string, string>()
const speechPending = new Map<string,Set<string>>()
export function beginSecretarySpeech(sessionId:string,messageId:string) {
  const pending=speechPending.get(sessionId) ?? new Set<string>()
  pending.add(messageId)
  speechPending.set(sessionId,pending)
  secretaryMediaChanged(sessionId)
  return (error?:string) => {
    pending.delete(messageId)
    if (!pending.size) speechPending.delete(sessionId)
    secretaryMediaChanged(sessionId,error)
  }
}
let revision = 0
export function subscribeSecretaryIM(listener: (event: HbsAssistantHubEvent) => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
function publish(event: HbsAssistantHubEvent) { for (const listener of listeners) listener(event) }
export function secretaryHistoryChanged(sessionId: string, error?: string) {
  live.delete(sessionId)
  publish({ type: 'history', sessionId, ...(error ? { error } : {}) })
}
export function secretaryStream(sessionId: string, messageId: string, update: { delta?: string; reset?: string; tool?: string }) {
  const activity = update.tool ?? ''
  live.set(sessionId, activity)
  publish({ type: 'stream', sessionId, messageId, at: Date.now(), revision: ++revision, ...update, tool: activity })
}
export function assistantAttachments(value: unknown): HbsAssistantAttachment[] {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw new Error('附件无效。')
  return value.map(item => {
    if (!record(item) || (item.type !== 'image' && item.type !== 'file')) throw new Error('附件无效。')
    if (item.leaseId !== undefined) {
      if (typeof item.leaseId !== 'string' || !item.leaseId.trim() || item.content !== undefined) throw new Error('附件租约无效。')
      return { type: item.type, leaseId: item.leaseId }
    }
    if (typeof item.content !== 'string') throw new Error('附件无效。')
    return { type: item.type, name: required(item.name), content: item.content, ...(typeof item.mimeType === 'string' ? { mimeType: item.mimeType } : {}) }
  })
}
function decoded(raw?: string | null): unknown {
  if (!raw) return null
  try { return JSON.parse(raw) } catch { return null }
}
type HistoryMessage = ReturnType<typeof projectRendererHistoryMessage>

function uiArtifactSummaryText(sessionId: string, item: ChatDeliveredUiArtifact): string {
  try {
    return readGenUiState({ sessionId, artifactId: item.artifactId, revision: item.revision }).modelSummary?.trim() || item.summaryText
  } catch {
    return item.summaryText
  }
}

function summarizeUiArtifact(sessionId: string, item: ChatDeliveredUiArtifact): HbsAssistantUiArtifactSummary {
  const { artifactId, revision, title, preferredLayout, bridgeProtocol } = item
  return { artifactId, revision, title, preferredLayout, summaryText: uiArtifactSummaryText(sessionId, item),
    ...(bridgeProtocol ? { bridgeProtocol } : {}) }
}

function projectAttachments(message: HistoryMessage) {
  const attachments: NonNullable<HbsAssistantMessage['attachments']> = (message.attachments ?? []).map(file => ({
    type: file.type, name: file.name, mimeType: file.mimeType || inferPreviewMimeTypeFromPath(file.name),
    size: file.storedFile?.byteLength ?? (file.content ? Buffer.byteLength(file.content, 'base64') : undefined),
  }))
  for (const item of collectChatDeliveredArtifacts(message.toolCalls ?? [])) {
    attachments.push({ type: item.kind === 'image' ? 'image' : 'file', name: item.name,
      artifactId: item.id, mimeType: item.mimeType ?? inferPreviewMimeTypeFromPath(item.path), size: item.byteLength,
      kind: item.kind === 'image' || item.kind === 'video' || item.kind === 'audio' ? item.kind : 'file',
      durationSec: item.durationSec, markers: item.markers, hasPoster: Boolean(item.posterPath) })
  }
  return attachments
}

function webReferences(row: DbMessage, displayed: string) {
  if (row.role !== 'assistant') return {}
  const [projected] = projectHarnessCoreMessagesForRenderer([row])
  if (!projected) return {}
  const metadata = decoded(projected.metadata)
  const sources = new Map<string, WebSource>()
  if (record(metadata) && Array.isArray(metadata.providerActivities)) for (const activity of metadata.providerActivities) {
    if (record(activity)) for (const source of projectWebSources(activity.sources)) sources.set(source.id, source)
  }
  for (const call of readStoredUiArtifactToolCalls(projected.toolCalls)) {
    if (!['web_search','web_fetch'].includes(call.name) || call.status !== 'completed') continue
    let data = decoded(call.result)
    if (record(data) && data.status === 'completed' && Array.isArray(data.content)) {
      data = decoded(data.content.flatMap(part => record(part) && part.type === 'text' && typeof part.text === 'string' ? [part.text] : []).join(''))
    }
    while (record(data) && data.ok !== false && record(data.data)) data = data.data
    if (!record(data) || data.ok === false) continue
    const candidates: unknown[] = call.name === 'web_fetch' ? [{ ...data, url: data.finalUrl ?? data.url }] : Array.isArray(data.results) ? data.results : []
    const icons = readToolCallSourceIcons(call.displayJson)
    for (const source of projectWebSources(candidates.map(value => record(value)
      ? { ...value, favicon: value.favicon ?? icons.get(String(value.sourceId)) } : value))) sources.set(source.id, source)
  }
  const offsets = new Map<number, Set<string>>()
  const start = displayed.indexOf(row.content)
  const anchored = row.content.length > 0 && start >= 0 && start === displayed.lastIndexOf(row.content)
  for (const { source, offset } of readWebCitationsForContent(record(metadata) && metadata.providerWebCitations, row.content)?.citations ?? []) {
    sources.set(source.id, source)
    if (anchored) {
      const position = start + offset
      const ids = offsets.get(position) ?? new Set<string>()
      ids.add(source.id)
      offsets.set(position, ids)
    }
  }
  return { ...(sources.size && { sources: [...sources.values()] }),
    ...(offsets.size && { citations: [...offsets].map(([offset, ids]) => ({ startOffset: offset, endOffset: offset, sourceIds: [...ids] })) }) }
}

function project(row: DbMessage): HbsAssistantMessage[] {
  if (!row.isComplete || row.role !== 'user' && row.role !== 'assistant') return []
  const metadata = decoded(row.metadata)
  const voice = readStoredLiveVoiceTurnMetadata(metadata)
  const delegated = readVoiceDelegatedTurnMetadata(metadata)
  if (delegated && row.role === 'user') return []
  const missed = record(metadata) && record(metadata.secretaryReport) && metadata.secretaryReport.kind === 'missed-call'
  const message = projectRendererHistoryMessage(row.sessionId, row)
  const attachments = projectAttachments(message)
  const uiArtifacts = row.role === 'assistant'
    ? collectChatDeliveredUiArtifacts(message.toolCalls ?? []).map(item => summarizeUiArtifact(row.sessionId, item))
    : []
  const text = voice || delegated && !delegated.deliverToChat && !attachments.length && !uiArtifacts.length ? '' : row.content
  return [{ ...webReferences(row, text), id: row.id, role: row.role, text, at: row.timestamp, attachments,
    ...(uiArtifacts.length ? { uiArtifacts } : {}),
    ...(voice ? { call: { id: voice.callId, start: voice.callStartedAt ?? row.timestamp } } : missed || row.content.startsWith('[未接来电提醒]') ? { call: { id: row.id.replace(/^secretary-report:/u,''), start: row.timestamp, missed: true } } : {}) }]
}
function assistantOutputs(sessionId: string, ids: string[]): DbMessage[] {
  const hidden = getDb().prepare('SELECT 1 FROM secretary_message_flags WHERE session=? AND id=? AND hidden=1')
  return getMessagesByIds(sessionId, ids, { imageRead: 'references', degradeCorrupted: true })
    .filter(row => row.role === 'assistant' && row.isComplete && !hidden.get(sessionId,row.id))
}

interface ReportOutputs { source: string; messages: DbMessage[] }

// A delivered report grants access to the outputs of exactly one turn in its source session.
export function secretaryReportOutputs(sessionId: string, messageId: string): ReportOutputs | null {
  if (!messageId.startsWith('secretary-report:')) return null
  const db = getDb()
  const report = db.prepare('SELECT id,source FROM secretary_reports WHERE target=? AND id=? AND delivered=1 AND source<>target')
    .get(sessionId, messageId.slice('secretary-report:'.length)) as { id: string; source: string } | undefined
  if (!report) return null
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE)) return null
  const outputMessage = db.prepare('SELECT outputMessage FROM secretary_delegations WHERE request=? AND target=?').pluck().get(report.id, report.source)
  const ids = db.prepare(`SELECT message_id FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} WHERE session_id=? AND turn_id=? ORDER BY output_ordinal`)
    .pluck().all(report.source, 'hbs-core-turn:' + (outputMessage ?? report.id)) as string[]
  return ids.length ? { source: report.source, messages: assistantOutputs(report.source, ids) } : null
}

function filesFromReport(report: ReportOutputs) {
  return report.messages.flatMap(row => {
    try {
      return projectAttachments(projectRendererHistoryMessage(report.source, row)).map((file, index) => ({
        session: report.source, messageId: row.id, index, file,
      }))
    } catch (error) { console.warn('[Secretary] Report attachment projection:', row.id, error); return [] }
  })
}

export function secretaryReportFiles(sessionId: string, messageId: string) {
  const report = secretaryReportOutputs(sessionId, messageId)
  return report ? filesFromReport(report) : []
}

function isCodingConversation(sessionId: string) {
  return listRendererSessionIndexByIds([sessionId]).some(session => session.sessionKind === 'conversation' && !session.archivedAt)
}

function secretaryReportUiArtifacts(report: ReportOutputs): HbsAssistantUiArtifactSummary[] {
  const artifacts = report.messages.flatMap(message => collectChatDeliveredUiArtifacts(readStoredUiArtifactToolCalls(message.toolCalls)))
  if (!artifacts.length) return []
  const canJumpToCodingSession = isCodingConversation(report.source)
  return artifacts.map(item => ({
    ...summarizeUiArtifact(report.source, item), sourceSessionId: report.source, canJumpToCodingSession,
  }))
}

export function resolveSecretaryUiArtifact(sessionId: string, messageId: string, artifactId: string, revision: number): HbsAssistantResolvedUiArtifact {
  const report = secretaryReportOutputs(sessionId, messageId)
  const messages = messageId.startsWith('secretary-report:') ? report?.messages ?? [] : assistantOutputs(sessionId, [messageId])
  const ownerSessionId = report?.source ?? sessionId
  for (const message of messages) {
    const item = collectChatDeliveredUiArtifacts(readStoredUiArtifactToolCalls(message.toolCalls)).find(item => item.artifactId === artifactId && item.revision === revision)
    if (!item) continue
    const { mcpApp, ...artifact } = item
    return {
      ownerSessionId, ownerMessageId: message.id, canJumpToCodingSession: ownerSessionId !== sessionId && isCodingConversation(ownerSessionId),
      artifact: {
        ...artifact, summaryText: uiArtifactSummaryText(ownerSessionId, item),
        ...(mcpApp ? { mcpApp: { ...mcpApp, permissions: mcpApp.permissions?.map(permission =>
          permission === 'clipboardWrite' ? 'clipboard-write' : permission) } } : {}),
      },
    }
  }
  throw new Error('交互视图不可用。')
}

export function readSecretaryTranscript(value: unknown): {role:"user"|"assistant";text:string;turnIndex?:number;timestamp?:number}[] {
  if (!Array.isArray(value)) return []
  return value.flatMap(entry=>{
    if (!record(entry) || (entry.role!=='user' && entry.role!=='assistant') || typeof entry.text!=='string') return []
    const text=entry.text.trim()
    if (!text || ['（实时语音播报）','（无语音回复）','（已接收语音）'].includes(text)) return []
    return [{role:entry.role, text,
      ...(typeof entry.turnIndex==='number' && Number.isSafeInteger(entry.turnIndex) && entry.turnIndex>=0 ? {turnIndex:entry.turnIndex} : {}),
      ...(typeof entry.timestamp==='number' && Number.isFinite(entry.timestamp) ? {timestamp:entry.timestamp} : {}),
    }]
  })
}
type TimelineKey = {session:string; id:string; at:number; rich:number; seq:number}
function isTimelineKey(value:unknown): value is TimelineKey {
  return record(value) && typeof value.session==='string' && typeof value.id==='string' &&
    typeof value.at==='number' && typeof value.seq==='number' && (value.rich===0 || value.rich===1)
}
const timelineSql = `WITH plain AS (
    SELECT session_id AS session,id,timestamp AS at,history_sequence AS seq,(${STORED_CALL_ID_SQL}) AS liveId FROM messages WHERE session_id IN (SELECT value FROM json_each(@sessions)) AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE} AND is_complete=1 AND role IN ('assistant','user')
    AND NOT (role='user' AND (${HIDDEN_DELEGATION_SQL}))
    AND NOT EXISTS (SELECT 1 FROM secretary_rich r WHERE r.session=messages.session_id AND
      (r.id=messages.id OR r.kind='call' AND json_valid(r.payload) AND (messages.id='secretary-report:' || r.id OR r.id=(${STORED_CALL_ID_SQL}) OR json_extract(r.payload,'$.liveId')=(${STORED_CALL_ID_SQL}))))
  ), timeline AS (
    SELECT session,id,at,0 AS rich,seq FROM plain WHERE liveId IS NULL
    UNION ALL SELECT session,id,at,0 AS rich,MAX(seq) FROM plain WHERE liveId IS NOT NULL GROUP BY session,liveId
    UNION ALL SELECT session,id,at,1 AS rich,rowid AS seq FROM secretary_rich WHERE session IN (SELECT value FROM json_each(@sessions))
  ) SELECT * FROM timeline WHERE NOT EXISTS(SELECT 1 FROM secretary_message_flags f WHERE f.session=timeline.session AND f.id=timeline.id AND f.hidden=1)`
// Use the same visibility, speech and attachment projections as the IM. Never
// feed model-only turn tails, temporary progress or the current input back in.
export function recentSecretaryBodies(session: string, inputId: string, count: number) {
  if (!count) return []
  const blocked = suppressedMessages(getDb(),session)
  // The first declaration preview can precede Core's first turn and schema creation.
  const hasTurns = getDb().prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE)
  const outputs = hasTurns ? ` AND (rich=1 OR NOT EXISTS (
      SELECT 1 FROM ${HBS_HARNESS_CORE_TURN_OUTPUTS_TABLE} o
      JOIN ${HBS_HARNESS_CORE_TURNS_TABLE} t USING (session_id,turn_id)
      WHERE o.session_id=timeline.session AND o.message_id=timeline.id
        AND (t.status<>'completed' OR t.assistant_message_id IS NOT o.message_id)
    ))` : ''
  const keys = getDb().prepare(timelineSql + `
    AND id NOT IN (SELECT value FROM json_each(@blocked)) AND id<>@inputId ${outputs}
    ORDER BY at DESC,rich DESC,seq DESC LIMIT @count`)
    .all({ sessions: JSON.stringify([session]), inputId, count, blocked: JSON.stringify([...blocked]) }).filter(isTimelineKey)
  const hidden = getDb().prepare('SELECT 1 FROM secretary_message_flags WHERE session=? AND id=? AND hidden=1')
  return projectPage(session, keys).flatMap(message => {
    const text = message.voice?.transcript || message.call?.summary || message.text
    const files = message.attachments?.map(file => file.name)
    const quote = message.quote && !blocked.has(message.quote.id) && !hidden.get(session, message.quote.id) ? message.quote : undefined
    if (!text.trim() && !files?.length && !quote) return []
    return [{ id: message.id, role: message.role, at: message.at, text, ...(files?.length && { files }), ...(quote && { quote }) }]
  })
}

export async function readSecretaryHistory(sessionId: string, before?: string): Promise<HbsAssistantHistory> {
  const keys = getDb().prepare(timelineSql + `
    AND (@before IS NULL OR (at,rich,seq)<(SELECT at,rich,seq FROM timeline WHERE id=@before))
    ORDER BY at DESC,rich DESC,seq DESC LIMIT @limit`).all({ sessions:JSON.stringify([sessionId]),before:before ?? null,limit:RENDERER_MESSAGE_PAGE_SIZE+1 }).filter(isTimelineKey)
  const page = keys.slice(0,RENDERER_MESSAGE_PAGE_SIZE).reverse()
  return {sessionId, messages:projectPage(sessionId,page),revision,before:page[0]?.id ?? null,hasEarlier:keys.length>page.length}
}
// The context ledger uses the IM projection, never the model's augmented user input.
export function secretaryTurnBodies(sessionId:string,ids:readonly string[]) {
  const blocked = suppressedMessages(getDb(),sessionId)
  const keys = getDb().prepare(timelineSql + ' AND id IN (SELECT value FROM json_each(@ids)) ORDER BY at,rich,seq')
    .all({sessions:JSON.stringify([sessionId]),ids:JSON.stringify(ids)}).filter(isTimelineKey)
  return projectPage(sessionId,keys.filter(key=>!blocked.has(key.id))).map(message => ({
    id:message.id,role:message.role,at:message.at,text:message.voice?.transcript || message.call?.summary || message.text,
    attachments:message.attachments?.map(file=>file.name),
  }))
}

function projectPage(sessionId:string,page:TimelineKey[],query?:string) {
  const db = getDb()
  const rows = getMessagesByIds(sessionId,page.filter(row => !row.rich).map(row=>row.id),{imageRead:'references',degradeCorrupted:true})
  const messages = rows.flatMap(row => {
    try { return project(row) } catch (error) { console.warn('[Secretary] Message projection:',row.id,error); return [] }
  })
  const richKeys = page.filter(row => row.rich)
  const richById = new Map<string, { role: HbsAssistantMessage['role']; kind: string; payload: string }>()
  if (richKeys.length) {
    const richRows = db.prepare('SELECT id,role,kind,payload FROM secretary_rich WHERE session=? AND id IN (SELECT DISTINCT value FROM json_each(?))')
      .all(sessionId, JSON.stringify(richKeys.map(key => key.id))) as { id: string; role: HbsAssistantMessage['role']; kind: string; payload: string }[]
    for (const row of richRows) richById.set(row.id, row)
  }
  const voiceMessages: HbsAssistantMessage[] = []
  for (const key of richKeys) {
    const row = richById.get(key.id)
    if (!row) continue
    const data = decoded(row.payload)
    if (!record(data)) continue
    const msg: HbsAssistantMessage = {id:key.id, role:row.role,at:key.at,text:''}
    if (row.kind === 'call' && row.role==='assistant' && data.outcome !== 'completed') msg.text=String(data.reason ?? '')
    if (row.kind === 'text') {
      msg.text = typeof data.text === 'string' ? data.text : ''
      if (Array.isArray(data.files)) msg.attachments = data.files.flatMap(file => record(file) && typeof file.name === 'string' ? [{
        type: file.type === 'image' ? 'image' : 'file', name:file.name,
        ...(typeof file.mimeType === 'string' ? {mimeType:file.mimeType} : {}), ...(typeof file.size === 'number' ? {size:file.size} : {})
      }] : [])
    }
    else if (row.kind === 'voice') msg.voice = {transcript:String(data.transcript),durationMs:Number(data.durationMs),played:data.played === true}
    else if (row.kind === 'sticker') msg.sticker = {id:String(data.id),name:String(data.name)}
    else if (row.kind === 'call') {
      if (query) {
        const matched=readSecretaryTranscript(data.transcript).find(line=>line.text.toLocaleLowerCase().includes(query))
        if (matched) msg.text=matched.text
      }
      const outcome=data.outcome
      if (outcome!=='completed' && outcome!=='cancelled' && outcome!=='declined' && outcome!=='busy' && outcome!=='missed' && outcome!=='failed') continue
      const direction=data.direction==='incoming' || data.direction==='outgoing' ? data.direction : row.role==='user' ? 'outgoing' : 'incoming'
      msg.call = {
        id:key.id, start:typeof data.startedAt==='number'?data.startedAt:key.at, outcome, direction,
        ...(typeof data.durationMs==='number'?{durationMs:data.durationMs}:{}),
        ...(typeof data.endedAt==='number'?{endedAt:data.endedAt}:{}),
        ...(typeof data.summary==='string'?{summary:data.summary}:{}),
        ...(data.endedBy==='user'||data.endedBy==='assistant'||data.endedBy==='system'?{endedBy:data.endedBy}:{}),
      }
    }
    if (msg.voice) voiceMessages.push(msg)
    messages.push(msg)
  }
  if (voiceMessages.length) {
    const originals = new Map(getMessagesByIds(sessionId, voiceMessages.map(msg => msg.id), { imageRead: 'references', degradeCorrupted: true }).map(item => [item.id, item]))
    for (const msg of voiceMessages) {
      const original = originals.get(msg.id)
      const projected = original && project(original)[0]
      if (projected) {
        msg.attachments = projected.attachments
        if (projected.uiArtifacts) msg.uiArtifacts = projected.uiArtifacts
        if (projected.sources) msg.sources = projected.sources
      }
    }
  }
  const assistantMessages = messages.filter(msg => msg.role === 'assistant')
  if (assistantMessages.length) {
    const assistantIdsJson = JSON.stringify(assistantMessages.map(msg => msg.id))
    const reportIds = assistantMessages
      .filter(msg => msg.id.startsWith('secretary-report:'))
      .map(msg => msg.id.slice('secretary-report:'.length))
    const outboxMetaByReportId = new Map<string, string>()
    if (reportIds.length) {
      const outboxRows = db.prepare('SELECT id,meta FROM secretary_research_outbox WHERE id IN (SELECT DISTINCT value FROM json_each(?))')
        .all(JSON.stringify(reportIds)) as { id: string; meta: unknown }[]
      for (const row of outboxRows) {
        if (typeof row.meta === 'string') outboxMetaByReportId.set(row.id, row.meta)
      }
    }
    const formatById = new Map<string, HbsAssistantMessage['replyHabit']>()
    for (const row of db.prepare('SELECT id,habit FROM secretary_reply_format WHERE session=? AND id IN (SELECT DISTINCT value FROM json_each(?))')
      .all(sessionId, assistantIdsJson) as { id: string; habit: HbsAssistantMessage['replyHabit'] }[]) {
      if (row.habit) formatById.set(row.id, row.habit)
    }
    const delegationsByMsg = new Map<string, NonNullable<HbsAssistantMessage['delegations']>>()
    for (const row of db.prepare(`WITH ids(id) AS (SELECT DISTINCT value FROM json_each(@ids))
      SELECT ids.id AS msgId,d.target AS sessionId,d.specialistId,s.title AS name,d.status
      FROM ids
      JOIN secretary_delegations d ON d.source=@session AND d.sourceTurn='hbs-core-turn:' || ids.id
      JOIN sessions s ON s.id=d.target
      ORDER BY d.at,d.rowid`)
      .all({ session: sessionId, ids: assistantIdsJson }) as ({ msgId: string } & NonNullable<HbsAssistantMessage['delegations']>[number])[]) {
      const { msgId, ...item } = row
      let list = delegationsByMsg.get(msgId)
      if (!list) { list = []; delegationsByMsg.set(msgId, list) }
      list.push(item)
    }
    const handoffsByMsg = new Map<string, NonNullable<HbsAssistantMessage['handoffs']>>()
    for (const row of db.prepare(`WITH ids(id) AS (SELECT DISTINCT value FROM json_each(@ids))
      SELECT ids.id AS msgId,h.target AS sessionId,h.title,h.workspace
      FROM ids
      JOIN secretary_handoffs h
        ON (h.source=@session AND h.turn='hbs-core-turn:' || ids.id)
        OR EXISTS (SELECT 1 FROM secretary_reports r
          WHERE r.target=@session AND r.source=h.source AND r.delivered=1 AND ids.id='secretary-report:' || r.id AND h.turn='hbs-core-turn:' || r.id)
      ORDER BY h.rowid`)
      .all({ session: sessionId, ids: assistantIdsJson }) as ({ msgId: string } & NonNullable<HbsAssistantMessage['handoffs']>[number])[]) {
      const { msgId, ...item } = row
      let list = handoffsByMsg.get(msgId)
      if (!list) { list = []; handoffsByMsg.set(msgId, list) }
      list.push(item)
    }
    const proposalsByMsg = new Map<string, NonNullable<HbsAssistantMessage['proposals']>>()
    for (const row of db.prepare(`WITH ids(id) AS (SELECT DISTINCT value FROM json_each(@ids))
      SELECT ids.id AS msgId,p.*
      FROM ids
      JOIN secretary_work_proposals p
        ON (p.sourceSession=@session AND p.sourceTurn='hbs-core-turn:' || ids.id)
        OR (p.targetSession=@session AND p.messageId=ids.id)
        OR EXISTS (SELECT 1 FROM secretary_reports r
          WHERE r.target=@session AND r.source=p.sourceSession AND r.delivered=1 AND ids.id='secretary-report:' || r.id AND p.sourceTurn='hbs-core-turn:' || r.id)
      ORDER BY p.createdAt, p.rowid`)
      .all({ session: sessionId, ids: assistantIdsJson }) as ({ msgId: string } & StoredWorkProposalRow)[]) {
      let list = proposalsByMsg.get(row.msgId)
      if (!list) { list = []; proposalsByMsg.set(row.msgId, list) }
      list.push(toPublicProposal(row))
    }
    for (const msg of assistantMessages) {
      if (msg.id.startsWith('secretary-report:')) {
        const raw = outboxMetaByReportId.get(msg.id.slice('secretary-report:'.length))
        if (typeof raw === 'string') {
          const meta: unknown = JSON.parse(raw)
          if (record(meta) && typeof meta.matterKey === 'string' && typeof meta.sourceId === 'string' && typeof meta.sourceLabel === 'string' && typeof meta.whyYouSeeThis === 'string' && Array.isArray(meta.evidence) && meta.evidence.every((v: unknown) => typeof v === 'string'))
            msg.proactiveMeta = { matterKey: meta.matterKey, sourceId: meta.sourceId, sourceLabel: meta.sourceLabel, whyYouSeeThis: meta.whyYouSeeThis, evidence: meta.evidence }
        }
      }
      const savedHabit = formatById.get(msg.id)
      if (savedHabit) msg.replyHabit = savedHabit
      const report = secretaryReportOutputs(sessionId, msg.id)
      if (report) {
        const sources = new Map(msg.sources?.map(source => [source.id, source]))
        for (const row of report.messages) {
          const projected = webReferences(row, msg.text)
          for (const source of projected.sources ?? []) sources.set(source.id, source)
          if (projected.citations) msg.citations = [...msg.citations ?? [], ...projected.citations]
        }
        if (sources.size) msg.sources = [...sources.values()]
        const files = filesFromReport(report)
        if (files.length) msg.attachments = [...msg.attachments ?? [], ...files.map(item => item.file)]
        const reported = secretaryReportUiArtifacts(report)
        if (reported.length) {
          const seen = new Set<string>()
          msg.uiArtifacts = [...reported, ...msg.uiArtifacts ?? []].filter(item => {
            const key = `${item.artifactId}@${item.revision}`
            if (seen.has(key)) return false
            seen.add(key)
            return true
          })
        }
      }
      const tasks = delegationsByMsg.get(msg.id)
      if (tasks?.length) msg.delegations = tasks
      const cards = handoffsByMsg.get(msg.id)
      if (cards?.length) msg.handoffs = cards
      const proposals = proposalsByMsg.get(msg.id)
      if (proposals?.length) msg.proposals = proposals
    }
  }
  if (messages.length) {
    const allIdsJson = JSON.stringify(messages.map(msg => msg.id))
    const flagsById = new Map<string, Record<string, unknown>>()
    for (const row of db.prepare('SELECT id,hidden,quote FROM secretary_message_flags WHERE session=? AND id IN (SELECT DISTINCT value FROM json_each(?))')
      .all(sessionId, allIdsJson)) {
      if (record(row) && typeof row.id === 'string') flagsById.set(row.id, row)
    }
    const reactionsById = new Map<string, { actor: string; symbol: string }[]>()
    for (const row of db.prepare('SELECT id,actor,symbol FROM secretary_reactions WHERE session=? AND id IN (SELECT DISTINCT value FROM json_each(?)) ORDER BY rowid')
      .all(sessionId, allIdsJson)) {
      if (record(row) && typeof row.id === 'string' && typeof row.actor === 'string' && typeof row.symbol === 'string') {
        let list = reactionsById.get(row.id)
        if (!list) { list = []; reactionsById.set(row.id, list) }
        list.push({ actor: row.actor, symbol: row.symbol })
      }
    }
    for (const msg of messages) {
      const flag = flagsById.get(msg.id)
      if (flag && flag.hidden === 2) msg.text = ''
      const quote = flag && typeof flag.quote === 'string' ? decoded(flag.quote) : null
      if (record(quote) && typeof quote.id === 'string' && typeof quote.text === 'string') msg.quote = { id: quote.id, text: quote.text }
      const reactions = reactionsById.get(msg.id)
      if (reactions?.length) msg.reactions = reactions
    }
  }
  const order=new Map(page.map((key,i)=>[key.id,i]))
  const visible = messages.filter(msg => {
    if (speechPending.get(sessionId)?.has(msg.id)) return false
    return msg.text.trim() || msg.call || msg.voice || msg.sticker || msg.attachments?.length || msg.uiArtifacts?.length || msg.delegations?.length || msg.handoffs?.length || msg.proposals?.length
  }).sort((a,b) => order.get(a.id)!-order.get(b.id)!)
  return visible
}
export function assistantBusy(sessionId: string) { return live.has(sessionId) || speechPending.has(sessionId) }
export function secretaryActivity(sessionId: string) { return live.get(sessionId) ?? (speechPending.has(sessionId) ? 'send_voice_message' : undefined) }
export function secretaryMediaChanged(sessionId: string,error?:string) { publish({type:'history',sessionId,...(error ? {error} : {})}) }

function searchPosition(value:unknown) {
  if (value === undefined) return null
  const cursor = typeof value === 'string' && decoded(value)
  if (!Array.isArray(cursor) || cursor.length !== 4 || typeof cursor[1] !== 'string' ||
    ![cursor[0],cursor[2],cursor[3]].every(Number.isSafeInteger)) throw new Error('聊天记录游标无效。')
  return [Number(cursor[0]),cursor[1],Number(cursor[2]),Number(cursor[3])] as const
}
function searchDate(value:unknown) {
  if (value === undefined) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new Error('聊天记录日期无效。')
  return value
}
function matchesHistory(message:HbsAssistantMessage, category:string, query:string) {
  const files = message.attachments ?? []
  const media = (file:typeof files[number]) => file.type==='image' || /^(image|video|audio)\//u.test(file.mimeType ?? '')
  if (category==='media' && !files.some(media) || category==='files' && !files.some(file=>!media(file))
    || category==='stickers' && !message.sticker || category==='voice_calls' && !message.voice && !message.call
    || category==='links' && !message.sources?.length && !/https?:\/\//iu.test(message.text)) return false
  return !query || [message.text,...message.sources?.flatMap(source => [source.title, source.url]) ?? [],message.voice?.transcript,message.sticker?.name,message.call?.summary,...files.map(file=>file.name),
    ...(message.uiArtifacts ?? []).flatMap(item => [item.title, item.summaryText]),
    ...(message.handoffs ?? []).map(card=>card.title)].some(text=>text?.toLocaleLowerCase().includes(query))
}
// Chief history spans the visible chapters of that contact. Other contacts own just their session.
export function secretaryHistorySessions(sessionId: string): string[] {
  if (isSessionTrashedMetadata(getSessionById(sessionId)?.metadata)) return []
  const sessions = [sessionId]
  const chapters = getDb().prepare(`SELECT chapter.id FROM secretary_sessions contact JOIN secretary_sessions chapter
    ON chapter.contactSlot=contact.contactSlot WHERE contact.id=? AND chapter.id<>contact.id`).pluck().all(sessionId)
  for (const chapter of chapters) if (typeof chapter === 'string') {
    const info = getSessionById(chapter)
    if (info && !isSessionTrashedMetadata(info.metadata) && !info.metadata?.secretaryBackground) sessions.push(chapter)
  }
  return sessions
}

export async function searchSecretaryHistory(sessions:string[], input:Record<string,unknown>, forModel = false) {
  const category = input.category ?? 'all'
  if (typeof category !== 'string' || !['all','media','files','stickers','voice_calls','links'].includes(category)) throw new Error('聊天记录分类无效。')
  const query = typeof input.query === 'string' ? input.query.trim().toLocaleLowerCase() : ''
  const limit = historyCount(input.limit, RENDERER_MESSAGE_PAGE_SIZE, 1)
  const from = searchDate(input.dateFrom), to = searchDate(input.dateTo)
  const stmt = getDb().prepare(timelineSql + `
    AND (@from IS NULL OR at>=@from) AND (@to IS NULL OR at<=@to)
    AND (@at IS NULL OR (at,session,rich,seq)<(@at,@session,@rich,@seq))
    ORDER BY at DESC,session DESC,rich DESC,seq DESC LIMIT @size`)
  const results:(HbsAssistantMessage & {sessionId:string})[] = []
  let position:readonly [number,string,number,number] | null = searchPosition(input.cursor)
  while (true) {
    const [at,session,rich,seq] = position ?? [null,null,null,null]
    const keys = stmt.all({sessions:JSON.stringify(sessions),from,to,at,session,rich,seq,size:RENDERER_MESSAGE_PAGE_SIZE}).filter(isTimelineKey)
    const found = new Map<string,Map<string,HbsAssistantMessage>>()
    for (const id of new Set(keys.map(key=>key.session))) {
      const blocked = forModel && suppressedMessages(getDb(),id)
      const page=projectPage(id,keys.filter(key=>key.session===id && (!blocked || !blocked.has(key.id))),query)
      found.set(id,new Map(page.map(msg=>[msg.id,msg])))
    }
    for (const key of keys) {
      position = [key.at,key.session,key.rich,key.seq]
      const message=found.get(key.session)?.get(key.id)
      if (message && matchesHistory(message,category,query)) {
        results.push({...message,sessionId:key.session})
        if (results.length===limit) return {results,cursor:JSON.stringify(position)}
      }
    }
    if (keys.length<RENDERER_MESSAGE_PAGE_SIZE) return {results,cursor:null}
    await new Promise<void>(resolve=>setImmediate(resolve))
  }
}

function historyCount(value: unknown, fallback: number, minimum = 0) {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum) throw new Error('消息数量无效。')
  return Math.min(value, RENDERER_MESSAGE_PAGE_SIZE)
}

export async function secretaryHistoryTool(sessionId: string, args: Record<string, unknown>, granted: readonly string[] = [],
  onRead?: (chapter: string, ids: string[]) => void) {
  const sessions = secretaryHistorySessions(sessionId)
  const chapter = args.chapterSessionId
  if (chapter !== undefined && (typeof chapter !== 'string' || !sessions.includes(chapter))) throw new Error('聊天记录不可用。')
  if (args.action === 'activities' || args.action === 'read_checkpoint' || args.action === 'read_tool') {
    if (!sessions.includes(sessionId)) throw new Error('聊天记录不可用。')
    return readSecretaryEvidence(sessionId, chapter ?? sessionId, args, granted, onRead)
  }
  if (args.action === 'search') {
    const page = await searchSecretaryHistory(sessions, args, true)
    const sources = new Map<string,string[]>()
    for (const item of page.results) {
      const ids = sources.get(item.sessionId) ?? []
      ids.push(item.id)
      sources.set(item.sessionId,ids)
    }
    for (const [id,ids] of sources) onRead?.(id,ids)
    return { cursor: page.cursor, results: page.results.map(({ id, sessionId, role, at, text, attachments, uiArtifacts, handoffs, sources, voice, call }) => ({
      messageId: id, chapterSessionId: sessionId, role, at, summary: (text || voice?.transcript || call?.summary || '').slice(0, 500), attachments, uiArtifacts, handoffs, sources,
    })) }
  }
  if (args.action !== 'read_context') throw new Error('未知的历史操作。')
  const db = getDb()
  const key = db.prepare(timelineSql + ' AND id=@id').get({ sessions: JSON.stringify(chapter ? [chapter] : sessions), id: required(args.messageId) })
  if (!isTimelineKey(key)) throw new Error('聊天记录不可用。')
  const neighbors = (before: boolean) => db.prepare(timelineSql + (before
    ? ' AND (at,rich,seq)<(@at,@rich,@seq) ORDER BY at DESC,rich DESC,seq DESC'
    : ' AND (at,rich,seq)>(@at,@rich,@seq) ORDER BY at,rich,seq') + ' LIMIT @limit')
    .all({ sessions: JSON.stringify([key.session]), at: key.at, rich: key.rich, seq: key.seq, limit: historyCount(before ? args.before : args.after, 3) }).filter(isTimelineKey)
  const blocked = suppressedMessages(db,key.session)
  const page = projectPage(key.session, [...neighbors(true).reverse(), key, ...neighbors(false)].filter(row => !blocked.has(row.id)))
  for (const msg of page) if (msg.quote && blocked.has(msg.quote.id)) delete msg.quote
  if (!page.some(message => message.id === key.id)) throw new Error('聊天记录不可用。')
  onRead?.(key.session,page.flatMap(message => message.quote ? [message.id,message.quote.id] : [message.id]))
  const transcript = getDb().prepare("SELECT payload FROM secretary_rich WHERE session=? AND id=? AND kind='call'").pluck()
  return { chapterSessionId: key.session, messageId: key.id, messages: page.map(message => {
    const payload = message.call ? decoded(transcript.get(key.session,message.id) as string | undefined) : null
    return { ...(record(payload) && { transcript: readSecretaryTranscript(payload.transcript) }),
    ...message, messageId: message.id, links: [...new Set([...(message.text.match(/https?:\/\/[^\s<>]+/gu) ?? []), ...message.sources?.map(source => source.url) ?? []])],
    }
  }) }
}
