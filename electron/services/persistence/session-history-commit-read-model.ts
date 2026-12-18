// SPDX-License-Identifier: MPL-2.0
import type {
  ChatSessionHistoryCommitEvent,
  ChatSessionHistoryCommitSource,
} from '@shared/chat/chatSessionHistoryCommit'

import type {
  DbSessionHistoryMutationWithSessionResult,
} from './database/app-database'
import { projectRendererSessionHistoryMutationWithSession } from './renderer-message-page-read-model'

/** Projects one transactional history commit into the typed Renderer event. */
export function projectRendererSessionHistoryCommit(
  source: ChatSessionHistoryCommitSource,
  mutation: Readonly<DbSessionHistoryMutationWithSessionResult>,
): ChatSessionHistoryCommitEvent {
  const projected = projectRendererSessionHistoryMutationWithSession(mutation)
  return {
    type: 'session_history_commit',
    source,
    ...projected,
  }
}
