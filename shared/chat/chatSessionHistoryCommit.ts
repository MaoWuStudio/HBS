// SPDX-License-Identifier: MPL-2.0
import type { RendererMessagePage } from './rendererMessagePage'
import type { SessionInfo } from './workbenchMessageProtocol'

export type ChatSessionHistoryCommitSource =
  | 'chat_context_reset'
  | 'chat_history_rewind'
  | 'chat_history_rewind_undo'
  | 'chat_user_admission'
  | 'chat_assistant_terminal'
  | 'chat_stop'
  | 'runtime_capability_diagnostic'
  | 'selection_ai_admission'
  | 'selection_ai_terminal'
  | 'startup_recovery'
  | 'trash_restore_recovery'

export type ChatSessionHistoryCommitPage = RendererMessagePage
export type ChatSessionHistoryCommitSession = SessionInfo

export interface ChatSessionHistoryCommitEvent {
  type: 'session_history_commit'
  source: ChatSessionHistoryCommitSource
  sessionId: string
  messageCount: number
  historyRevision: number
  messagePage: ChatSessionHistoryCommitPage
  /** Canonical session projection read from the same transaction as the history page. */
  session: ChatSessionHistoryCommitSession
}
