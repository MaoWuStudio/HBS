// SPDX-License-Identifier: MPL-2.0
import { buildConversationExportMarkdown, sanitizeInline } from '@shared/conversations/conversationExport'
import { AGENT_TASK_METADATA_KEY } from '@shared/agents/agentTasks'
import path from 'node:path'
import { formatHongbaoshuAddress } from '@shared/links/hongbaoshuAddress'
import { createTranslator } from '@shared/i18n/core'
import { compactRendererSessionIndexEntry } from '@shared/chat/sessionIndexProjection'
import { projectPackedImageReferences } from '../persistence/database/session-image-storage'
import { getDb, getMessages, getSessionById, getSessionHistoryRevision, isSessionTrashedMetadata } from '../persistence/database/app-database'
import { listRendererSessionIndex } from '../persistence/session-index-read-model'
import { projectRendererSessionInfo } from '../persistence/session-index-projection'
import { projectRendererHistoryMessage } from '../persistence/renderer-message-page-read-model'
import { projectHarnessCoreMessagesForRenderer, projectHarnessCoreTranscriptForRenderer } from '../persistence/database/harness-core-message-renderer-projection'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from '../persistence/database/harness-session-transcript-owner'
import type { SessionResourceEntry } from './app-resource-service'

function resolveSessionRootLineageId(sessionId: string): string {
  const session = getSessionById(sessionId)
  const taskMeta = session?.metadata?.[AGENT_TASK_METADATA_KEY]
  if (taskMeta && typeof taskMeta === 'object' && !Array.isArray(taskMeta)) {
    const rootSessionId = (taskMeta as Record<string, unknown>).rootSessionId
    if (typeof rootSessionId === 'string' && rootSessionId.trim()) return rootSessionId.trim()
  }
  return sessionId
}

function isDelegatedSessionAuthorizedForCaller(
  targetMetadata: Record<string, unknown> | null | undefined,
  callerSessionId: string | undefined,
): boolean {
  if (!callerSessionId) return false
  const taskMeta = targetMetadata?.[AGENT_TASK_METADATA_KEY]
  if (!taskMeta || typeof taskMeta !== 'object' || Array.isArray(taskMeta)) return false
  const rootSessionId = (taskMeta as Record<string, unknown>).rootSessionId
  if (typeof rootSessionId !== 'string' || !rootSessionId.trim()) return false
  return rootSessionId.trim() === resolveSessionRootLineageId(callerSessionId)
}

export function createSessionResourceSource() {
  return {
    list: (): SessionResourceEntry[] => listRendererSessionIndex().filter((session) => session.sessionKind === 'conversation').map((session) => ({
      id: session.id, address: formatHongbaoshuAddress({ kind: 'session', sessionId: session.id }), title: session.title,
      updatedAt: session.updatedAt, messageCount: session.messageCount, workspacePath: session.workspacePath ?? undefined, archived: Boolean(session.archivedAt),
    })),
    getById: (id: string, callerSessionId?: string): SessionResourceEntry | undefined => {
      const session = getSessionById(id)
      if (!session || isSessionTrashedMetadata(session.metadata)) return undefined
      const current = compactRendererSessionIndexEntry(projectRendererSessionInfo(session))
      if (
        current.sessionKind !== 'conversation'
        && !(current.sessionKind === 'agent_task' && isDelegatedSessionAuthorizedForCaller(session.metadata, callerSessionId))
      ) {
        return undefined
      }
      return {
        id: current.id,
        address: formatHongbaoshuAddress({ kind: 'session', sessionId: current.id }),
        title: current.title,
        updatedAt: current.updatedAt,
        messageCount: current.messageCount,
        workspacePath: current.workspacePath ?? undefined,
        archived: Boolean(current.archivedAt),
      }
    },
    read: (id: string, expectedWorkspacePath: string | undefined, callerSessionId?: string) => getDb().transaction(() => {
      const session = getSessionById(id)
      if (!session || isSessionTrashedMetadata(session.metadata)) throw new Error('resource_session_changed')
      // Recheck the approved scope in the same SQLite snapshot as the transcript.
      const current = compactRendererSessionIndexEntry(projectRendererSessionInfo(session))
      const authorizedKind = current.sessionKind === 'conversation'
        || (current.sessionKind === 'agent_task' && isDelegatedSessionAuthorizedForCaller(session.metadata, callerSessionId))
      if (!authorizedKind || (current.workspacePath ?? undefined) !== expectedWorkspacePath) {
        throw new Error('resource_session_changed')
      }
      const owner = resolveHarnessSessionTranscriptOwnerInDatabase(getDb(), id)
      const rows = owner === 'unassigned_v1' ? [] : getMessages(id, { imageRead: 'text' })
      const projected = owner === 'core_v1' ? projectHarnessCoreTranscriptForRenderer(id, rows.map(row => projectPackedImageReferences(row, true))) : projectHarnessCoreMessagesForRenderer(rows)
      const messages = projected.filter((row) => row.role === 'user' || row.role === 'assistant').map((row) => {
        const message = projectRendererHistoryMessage(id, row)
        return { ...message, attachments: message.attachments?.map((attachment) => ({ ...attachment, preview: '' })) }
      })
      const exported = buildConversationExportMarkdown(messages, { t: createTranslator('zh-CN'), exportedAt: new Date(session.updatedAt) })
      const workspace = current.workspacePath
      const header = [`# ${sanitizeInline(session.title)}`, formatHongbaoshuAddress({ kind: 'session', sessionId: id }), `开始：${new Date(session.createdAt).toISOString()}`, `更新：${new Date(session.updatedAt).toISOString()}`, `工作区：${workspace ? sanitizeInline(path.basename(workspace)) || '根目录' : '未绑定'}`].join('\n') + '\n\n'
      const offset = header.split('\n').length - 1
      return { content: header + exported.content, revision: String(getSessionHistoryRevision(id)), searchableLines: exported.searchableLines?.map((line) => line + offset) }
    })(),
  }
}
