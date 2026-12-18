// SPDX-License-Identifier: MPL-2.0
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { listLiveSessionIndexCandidates } from './database/app-database'
import { projectRendererSessionIndexCandidates } from './session-index-projection'

export function listRendererSessionIndex(): SessionInfo[] {
  return projectRendererSessionIndexCandidates(listLiveSessionIndexCandidates())
}

/**
 * Projects only the rows named by a live update. Long-running tools commonly
 * touch one session at a time; rebuilding the complete index for each write
 * needlessly reparses every session metadata document and retransmits it.
 */
export function listRendererSessionIndexByIds(
  sessionIds: readonly string[],
): SessionInfo[] {
  return projectRendererSessionIndexCandidates(listLiveSessionIndexCandidates(sessionIds))
}
