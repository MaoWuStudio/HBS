// SPDX-License-Identifier: MPL-2.0
import type { SessionInfo } from '@shared/chat/workbenchMessageProtocol'
import { readSessionProvisionalMetadata } from '@shared/chat/provisionalSessionLifecycle'
import type { WorkbenchState } from '@/app/workbenchStoreTypes'

const sessionsBySnapshot = new WeakMap<readonly SessionInfo[], Map<string, SessionInfo>>()

/** Share one ID index across selectors for each immutable session-list snapshot. */
export function selectSessionById(state: { sessions: readonly SessionInfo[] }, id: string | null | undefined): SessionInfo | undefined {
  if (id == null) return undefined
  let index = sessionsBySnapshot.get(state.sessions)
  if (!index) {
    index = new Map()
    for (const session of state.sessions) {
      if (!index.has(session.id)) index.set(session.id, session)
    }
    sessionsBySnapshot.set(state.sessions, index)
  }
  return index.get(id)
}

/** A history page can arrive before the matching index delta. */
export function selectSessionDraft(
  state: Pick<WorkbenchState, 'sessions' | 'currentSessionId' | 'messages' | 'messagesBySession'>,
  id: string | null,
) {
  if (!id) return null
  const messages = id === state.currentSessionId ? state.messages : state.messagesBySession[id]
  return readSessionProvisionalMetadata(selectSessionById(state, id), messages?.length)
}
