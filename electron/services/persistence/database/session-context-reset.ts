// SPDX-License-Identifier: MPL-2.0
import { HarnessStorageConflictError } from '@hongbaoshu/harness-core'
import type { ChatContextResetRequest, ChatContextResetResult } from '@shared/chat/chatContextReset'
import { RENDERER_MESSAGE_PAGE_SIZE } from '@shared/chat/rendererMessagePage'
import { getDb, getMessagePageFromDatabase, getSessionByIdFromDatabase } from './app-database'
import { appendHbsHarnessCoreContextResetInDatabase } from './hbs-harness-storage'
import { readHbsHarnessCoreSessionHistoryInDatabase } from './hbs-harness-core-session-history-read'
import { resolveHarnessSessionTranscriptOwnerInDatabase } from './harness-session-transcript-owner'
import { inspectOrdinaryChatSessionAdmissibilityInDatabase } from './ordinary-chat-session-admissibility'
import { projectRendererSessionHistoryMutationWithSession } from '../renderer-message-page-read-model'
import { tryAcquireMainSessionOperation } from '../../session-operations/main-session-operation-admission'

const failure = (code: Extract<ChatContextResetResult, { ok: false }>['error']['code'], message: string): ChatContextResetResult => ({ ok: false, error: { code, message } })

/** Clears the effective Core input prefix; canonical messages, attachments and lineages remain untouched. */
export function resetChatSessionContext(input: ChatContextResetRequest): ChatContextResetResult {
  const admission = tryAcquireMainSessionOperation({ sessionId: input.sessionId, owner: 'history_mutation' })
  if (!admission.ok) return failure('busy', '请先停止当前回复或等待会话操作完成，再清空上下文。')
  try {
    const database = getDb()
    const result = database.transaction((): ChatContextResetResult => {
      const ordinary = inspectOrdinaryChatSessionAdmissibilityInDatabase(database, input.sessionId)
      if (ordinary.status === 'missing' || ordinary.status === 'trashed') return failure('not_found', '当前会话不可用。')
      if (ordinary.status !== 'admissible') return failure('not_editable', '该会话正在由其他工作流管理。')
      const owner = resolveHarnessSessionTranscriptOwnerInDatabase(database, input.sessionId)
      if (owner === 'legacy') return failure('not_editable', '历史兼容会话不可修改模型上下文，请在新的原生会话继续。')
      const reset = appendHbsHarnessCoreContextResetInDatabase(database, { ...input, createdAt: Date.now() })
      if (owner === 'core_v1') {
        const history = readHbsHarnessCoreSessionHistoryInDatabase(database, { sessionId: input.sessionId, limit: RENDERER_MESSAGE_PAGE_SIZE })
        return { ok: true, value: { ...projectRendererSessionHistoryMutationWithSession({ ...history, sessionId: input.sessionId }), ...reset } }
      }
      const session = getSessionByIdFromDatabase(database, input.sessionId)!
      const messagePage = getMessagePageFromDatabase(database, { sessionId: input.sessionId, limit: RENDERER_MESSAGE_PAGE_SIZE })
      return { ok: true, value: { ...projectRendererSessionHistoryMutationWithSession({ sessionId: input.sessionId, session, messageCount: session.messageCount, historyRevision: messagePage.historyRevision, messagePage }), ...reset } }
    }).immediate()
    return result
  } catch (cause) {
    if (cause instanceof HarnessStorageConflictError) return failure('conflict', '会话历史已变化，请重新执行清空上下文。')
    if (cause instanceof Error && cause.message === 'hbs_harness_core_context_reset_running_turn') return failure('busy', '当前会话仍有未完成的回复，请先停止。')
    console.error('[ContextReset] Failed to append the input boundary:', cause)
    return failure('unavailable', '未能清空上下文。会话历史已保留。')
  } finally { admission.lease.release() }
}
