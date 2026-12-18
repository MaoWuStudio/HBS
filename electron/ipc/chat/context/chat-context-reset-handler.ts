// SPDX-License-Identifier: MPL-2.0
import { ipcMain, type BrowserWindow } from 'electron'
import { CHAT_CONTEXT_RESET_CHANNEL, type ChatContextResetRequest, type ChatContextResetResult } from '@shared/chat/chatContextReset'
import { resetChatSessionContext } from '../../../services/persistence/database/session-context-reset'
import { assertHostPinnedMainFrame, type HostPinnedAppLocation } from '../../runtime/host-pinned-app-trust'
import { emitProtocolMessage } from '../../../main/protocol-message-emitter'

function request(payload: unknown): ChatContextResetRequest | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const value = payload as Record<string, unknown>
  if (Object.keys(value).some((key) => !['sessionId', 'requestId', 'expectedHistoryRevision'].includes(key))
    || typeof value.sessionId !== 'string' || !value.sessionId.trim() || typeof value.requestId !== 'string' || !value.requestId.trim()
    || typeof value.expectedHistoryRevision !== 'number' || !Number.isSafeInteger(value.expectedHistoryRevision) || value.expectedHistoryRevision < 0) return null
  return { sessionId: value.sessionId.trim(), requestId: value.requestId.trim(), expectedHistoryRevision: value.expectedHistoryRevision }
}

export function registerChatContextResetHandlers(windowGetter: () => BrowserWindow | null, location: HostPinnedAppLocation): void {
  ipcMain.handle(CHAT_CONTEXT_RESET_CHANNEL, (event, payload: unknown): ChatContextResetResult => {
    assertHostPinnedMainFrame(event, windowGetter, location)
    const input = request(payload)
    if (!input) return { ok: false, error: { code: 'invalid_request', message: '上下文清空请求无效。' } }
    const result = resetChatSessionContext(input)
    if (result.ok && result.value.changed) {
      try {
        assertHostPinnedMainFrame(event, windowGetter, location)
        const win = windowGetter()
        if (win) emitProtocolMessage(win, { type: 'session_history_commit', source: 'chat_context_reset', sessionId: input.sessionId,
          messageCount: result.value.messageCount, historyRevision: result.value.historyRevision, messagePage: result.value.messagePage, session: result.value.session })
      } catch (cause) { console.warn('[ContextReset] Committed boundary publication failed:', cause) }
    }
    return result
  })
}
