// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { createSessionExecutionRoute, readPreferredSessionExecutionRoute } from '@shared/runtime/sessionExecutionRoute'
import { collectChatDeliveredArtifacts } from '@shared/chat/chatArtifactDelivery'
import { collectChatDeliveredUiArtifacts } from '@shared/chat/chatUiArtifactDelivery'
import { readSessionExtensionAssistantApp } from '@shared/extensions/extensionAssistantApp'
import { getExtensionManager } from '../../extensions/extension-manager-instance'
import { createSessionOnly, getDb, getMessagesByIds, getSessionMetadata } from '../../persistence/database/app-database'
import { ChatComposerDraftStore } from '../../persistence/database/chat-composer-draft-store'
import { PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE } from '../../persistence/database/product-visible-message-count'
import { listRendererSessionIndex, listRendererSessionIndexByIds } from '../../persistence/session-index-read-model'
import { projectRendererHistoryMessage } from '../../persistence/renderer-message-page-read-model'
import { normalizeFilesystemPathForComparison as normalize } from '../../sandbox/filesystem/filesystem-path-normalization'
import { currentChatTurnControlService } from '../chat/chat-turn-control-service'
import { HIDDEN_DELEGATION_SQL } from '../../voice/stored-voice-metadata-sql'
import { registerCollaborationWorkspace, type collaborationWorkspaces } from './session-collaboration-workspaces'

function text(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) throw new Error('需要非空文本。')
  return value.trim()
}
function backend(value: unknown) {
  if (value !== 'native_agent' && value !== 'codex' && value !== 'claude_code') throw new Error('不支持的会话后端。')
  return value
}
export function collaborationSessions(ids?: readonly string[]) {
  const candidates = ids ? listRendererSessionIndexByIds(ids) : listRendererSessionIndex()
  return candidates.flatMap(item => {
    if (item.sessionKind !== 'conversation' || item.archivedAt) return []
    const metadata = getSessionMetadata(item.id) ?? {}
    if (metadata.secretaryBackground === true || metadata.sessionProfile === 'extension-agent') return []
    const app = readSessionExtensionAssistantApp(metadata)
    if (metadata.extensionAssistantApp && (!app || !getExtensionManager().resolveAssistantAppSessionProfile(app))) return []
    const route = readPreferredSessionExecutionRoute(metadata)
    return [{id:item.id, title:item.title, sessionKind:item.sessionKind, workspacePath:item.workspacePath ?? null,
      backendType:route?.backendType ?? item.backendType ?? 'native_agent', apiProvider:route?.apiProvider ?? null,
      model:route?.model ?? item.model ?? null, busy:currentChatTurnControlService()?.isSessionBusy(item.id) ?? false, updatedAt:item.updatedAt}]
  }).sort((a,b) => b.updatedAt - a.updatedAt)
}
function visibleSession(id: unknown) {
  const sessionId = text(id)
  const session = collaborationSessions([sessionId])[0]
  if (!session) throw new Error('目标工程会话不可用。')
  return session
}
export function listCollaborationSessions(input: Record<string, unknown>, choices: ReturnType<typeof collaborationWorkspaces>) {
  const path = input.workspacePath === undefined ? undefined : normalize(text(input.workspacePath))
  const family = input.backendType === undefined ? undefined : backend(input.backendType)
  if (input.query !== undefined && typeof input.query !== 'string') throw new Error('标题关键词须为文本。')
  const query = input.query?.trim().toLocaleLowerCase() ?? ''
  return {...choices, defaultWorkspacePath:choices.resolvedDefaultWorkspacePath, sessions:collaborationSessions().filter(item =>
    (!path || item.workspacePath && normalize(item.workspacePath) === path) && (!family || item.backendType === family) && item.title.toLocaleLowerCase().includes(query))}
}
function visibleMessageText(value: string) {
  return value
    .replace(/<(system-reminder|system_instruction|system-instructions)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/giu,'')
    .replace(/data:[^\s,]*;base64,[A-Za-z0-9+/=]+/giu,'[媒体]')
    .replace(/("(?:audioBase64|imageBase64|base64)"\s*:\s*")[A-Za-z0-9+/=]+"/giu,'$1[媒体]"')
    .replace(/(?:iVBORw0KGgo|\/9j\/|R0lGOD[lh]|JVBERi0|UklGR)[A-Za-z0-9+/=]+/gu,'[媒体]')
}
export function collaborationExcerpt(sessionId:string, messageId:string) {
  const session=visibleSession(sessionId)
  const exists=getDb().prepare(`SELECT 1 FROM messages WHERE session_id=? AND id=? AND role IN ('user','assistant') AND is_complete=1
    AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE} AND NOT (${HIDDEN_DELEGATION_SQL})`).get(sessionId,messageId)
  const row=exists ? getMessagesByIds(sessionId,[messageId],{imageRead:'references'})[0] : undefined
  if(!row) throw new Error('原消息不可用。')
  const msg=projectRendererHistoryMessage(sessionId,row)
  const tools=msg.toolCalls ?? []
  const items=[visibleMessageText(msg.content),...collectChatDeliveredArtifacts(tools).map(a=>a.name),...collectChatDeliveredUiArtifacts(tools).map(a=>a.title),...(msg.attachments ?? []).map(a=>a.name)].filter(Boolean)
  return {items, workspacePath:session.workspacePath}
}
export function readCollaborationMessages(input: Record<string, unknown>) {
  const {id, busy} = visibleSession(input.sessionId)
  const limit = input.limit === undefined ? 10 : input.limit
  if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0) throw new Error('分页条数无效。')
  const db = getDb()
  const before = input.beforeMessageId === undefined ? null : db.prepare('SELECT history_sequence FROM messages WHERE session_id=? AND id=?').pluck().get(id,text(input.beforeMessageId))
  if (before !== null && typeof before !== 'number') throw new Error('分页游标不属于目标会话。')
  const ids = db.prepare(`SELECT id FROM messages WHERE session_id=? AND role IN ('user','assistant') AND is_complete=1
    AND ${PRODUCT_VISIBLE_MESSAGE_SQL_PREDICATE} AND NOT (${HIDDEN_DELEGATION_SQL}) AND (? IS NULL OR history_sequence<?)
    ORDER BY history_sequence DESC LIMIT ?`).pluck().all(id,before,before,limit).filter((v): v is string => typeof v === 'string').reverse()
  const messages = getMessagesByIds(id, ids, {imageRead:'references'}).map(row => {
    const msg = projectRendererHistoryMessage(id,row)
    const tools = msg.toolCalls ?? []
    const content = visibleMessageText(msg.content)
    return {id:msg.id,role:msg.role,timestamp:msg.timestamp,text:content,
      artifacts:collectChatDeliveredArtifacts(tools).map(item => item.name), uiArtifacts:collectChatDeliveredUiArtifacts(tools).map(item => item.title)}
  })
  return {sessionId:id, busy, messages, beforeMessageId:messages.length === limit ? messages[0].id : null}
}

export function collaborationTarget(input: Record<string, unknown>, message: string, choices: ReturnType<typeof collaborationWorkspaces>, defaultModel?: string) {
  const existing = input.sessionId === undefined ? undefined : visibleSession(input.sessionId)
  const path = input.workspacePath === undefined ? existing?.workspacePath ?? choices.resolvedDefaultWorkspacePath : text(input.workspacePath)
  const workspace = choices.workspaces.find(item => normalize(item.path) === normalize(path))
  if (input.workspacePath !== undefined && (!workspace || existing && (!existing.workspacePath || normalize(existing.workspacePath) !== normalize(path)))) throw new Error('请选择目标会话对应的已登记工作区。')
  if (existing) return {sessionId:existing.id,title:existing.title,workspace:existing.workspacePath ? workspace?.name ?? existing.workspacePath : null,existing:true}
  const family = backend(input.backendType ?? 'native_agent')
  const model = input.model === undefined ? family === 'native_agent' ? defaultModel : undefined : text(input.model)
  const route = model && createSessionExecutionRoute({backendType:family,model})
  if (model && !route) throw new Error('模型标识与后端不匹配。')
  const tier = input.thinkingTier
  if (tier !== undefined && tier !== 'off' && tier !== 'low' && tier !== 'mid' && tier !== 'high') throw new Error('无效的推理档位。')
  const title = input.title === undefined ? message.split(/[。！？\n]|(?<=[.!?])\s/u)[0] || message : text(input.title)
  return {sessionId:randomUUID(), title, workspace:workspace?.name ?? path, existing:false,
    metadata:{preferredBackendType:family, preferredWorkspacePath:path, ...(workspace && {preferredWorkspaceId:workspace.id}),
      ...(route && {preferredModelId:route.selectionId, ...(route.apiProvider && {preferredApiProvider:route.apiProvider})}),
      ...(tier !== undefined && {preferredThinkingTier:tier})}}
}
export function createCollaborationSession(target: ReturnType<typeof collaborationTarget>) {
  const now = Date.now()
  createSessionOnly({id:target.sessionId,title:target.title,createdAt:now,updatedAt:now,metadata:target.metadata,
    hbsHarnessCoreSessionProfileSeed:'core_v1',harnessSessionTranscriptOwnerSeed:'unassigned_v1'})
}
function writeCollaborationDraft(sessionId: string, message: string) {
  const drafts = new ChatComposerDraftStore(getDb), key = {scope:'main' as const, sessionId}
  const read = drafts.request({type:'read',key})
  if (!read.ok) throw new Error(read.error)
  const {document,revision} = read.record
  const result = drafts.request({type:'write',key,expectedRevision:revision,mutationId:randomUUID(),assets:[],
    document:{...document,textRevision:document.textRevision + 1,body:{...document.body,text:message}}})
  if (!result.ok) throw new Error(result.error)
}

interface CollaborationDelivery {
  readReceipt(): unknown
  saveReceipt(result: {sessionId:string; title:string; workspace:string|null}): void
  appendBrief(sessionId: string, assertTarget: () => void): Promise<void>
  enqueue(sessionId: string): void
  assertCurrent(): void
}

/** Select and authorize the destination once per request, then revalidate before delivery.
 * Caller-owned receipts and the durable queue entry commit with the new session or draft. */
export async function sendCollaborationMessage(input: Record<string,unknown>, message: string, mode: 'send' | 'draft',
  choices: ReturnType<typeof collaborationWorkspaces>, defaultModel: string | undefined, delivery: CollaborationDelivery) {
  delivery.assertCurrent()
  const previous = delivery.readReceipt()
  if (previous) return previous
  const target = collaborationTarget(input,message,choices,defaultModel)
  if (target.metadata) {
    const path = target.metadata.preferredWorkspacePath
    const selected = await registerCollaborationWorkspace(path,choices.workspaces.some(item => item.path === path && item.isBuiltinDefault))
    target.metadata.preferredWorkspaceId = selected.id
    target.metadata.preferredWorkspacePath = selected.path
  }
  const recheck = () => {
    delivery.assertCurrent()
    if (target.existing) visibleSession(target.sessionId)
  }
  if (target.existing && mode === 'draft') await delivery.appendBrief(target.sessionId,recheck)
  return getDb().transaction(() => {
    recheck()
    const replay = delivery.readReceipt()
    if (replay) return replay
    if (!target.existing) createCollaborationSession(target)
    if (mode === 'send') delivery.enqueue(target.sessionId)
    else if (!target.existing) writeCollaborationDraft(target.sessionId,message)
    const receipt = {sessionId:target.sessionId,title:target.title,workspace:target.workspace}
    delivery.saveReceipt(receipt)
    return receipt
  }).immediate()
}
