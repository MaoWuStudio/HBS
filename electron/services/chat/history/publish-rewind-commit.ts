// SPDX-License-Identifier: MPL-2.0
import type { BrowserWindow } from 'electron'
import type { SessionHistoryRewindMutationResult } from '@shared/chat/chatHistoryRewind'
import type { ChatSessionHistoryCommitEvent } from '@shared/chat/chatSessionHistoryCommit'
import { emitProtocolMessage } from '../../../main/protocol-message-emitter'

export function publishSessionHistoryRewindCommit(
  win: BrowserWindow | null,
  source: 'chat_history_rewind' | 'chat_history_rewind_undo',
  value: SessionHistoryRewindMutationResult,
): void {
  if (!win || win.isDestroyed()) return
  const commit: ChatSessionHistoryCommitEvent = {
    type: 'session_history_commit', source,
    sessionId: value.sessionId, messageCount: value.messageCount, historyRevision: value.historyRevision,
    messagePage: value.messagePage, session: value.session,
  }
  emitProtocolMessage(win, commit)
}
