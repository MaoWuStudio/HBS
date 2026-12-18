// SPDX-License-Identifier: MPL-2.0
import type { ChatContextResetResult } from '@shared/chat/chatContextReset'
import { useWorkbenchStore } from '@/store'
import { workbenchStorePersistence } from '@/store/workbenchStorePersistence'
import { mergeReloadedMessages } from '../history/messageReloadMerge'

const pending = new Map<string, Promise<ChatContextResetResult>>()

/** Explicit slash action; the Host returns a new input boundary plus unchanged visible history. */
export function resetChatContext(sessionId: string): Promise<ChatContextResetResult> {
  const current = pending.get(sessionId)
  if (current) return current
  const operation = (async (): Promise<ChatContextResetResult> => {
    try {
      const host = window.workbench
      let expectedHistoryRevision = useWorkbenchStore.getState().messageHistoryBySession[sessionId]?.historyRevision
      if (expectedHistoryRevision === undefined) {
        const read = await host.getSessionHistoryRewindStatus({ sessionId })
        if (!read.ok) return read
        expectedHistoryRevision = read.value.historyRevision
      }
      const result = await host.resetChatSessionContext({ sessionId, requestId: crypto.randomUUID(), expectedHistoryRevision })
      if (!result.ok) return result
      const state = useWorkbenchStore.getState()
      const history = state.messageHistoryBySession[sessionId]
      if ((history?.historyRevision ?? -1) > result.value.historyRevision) return result
      const cached = state.currentSessionId === sessionId ? state.messages : state.messagesBySession[sessionId] ?? []
      const merged = mergeReloadedMessages(cached, result.value.messagePage.messages)
      const nextHistory = history ?? workbenchStorePersistence.createMessageHistoryPageState(merged, result.value.messagePage.hasMore, result.value.messagePage)
      state.setMessagesForSession(sessionId, merged, { ...nextHistory, historyRevision: result.value.historyRevision })
      return result
    } catch (cause) {
      return { ok: false, error: { code: 'unavailable', message: cause instanceof Error ? cause.message : '未能清空上下文，会话历史已保留。' } }
    }
  })()
  pending.set(sessionId, operation)
  void operation.finally(() => { if (pending.get(sessionId) === operation) pending.delete(sessionId) })
  return operation
}
