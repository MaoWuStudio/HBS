// SPDX-License-Identifier: MPL-2.0
import { readSessionProvisionalMetadata } from '@shared/chat/provisionalSessionLifecycle'
import { isUnfinalizedProvisionalDraftSession } from '@/features/chat/history/chatSessionLifecycle'
import { getSessionParentSessionId } from '@/features/sessions/sessionVisibility'
import { useWorkbenchStore } from '@/store'

/** 侧边会话深度封顶 1：从一条侧边会话里再开，父亲仍然是它上面那条主会话。 */
export function resolveSideSessionParentId(sessionId: string | null | undefined): string | null {
  const parent = useWorkbenchStore.getState().sessions.find((session) => session.id === sessionId)
  return parent ? getSessionParentSessionId(parent) ?? parent.id : null
}

/** 侧边会话只从这一处造：以 provisional 暂存草稿建出，首条消息发送后才转正入侧栏。 */
export async function createSideSession(parentSessionId: string | null): Promise<string> {
  const state = useWorkbenchStore.getState()
  const existingPanelSession = state.workbenchPanel.sessionId
    ? state.sessions.find((session) => session.id === state.workbenchPanel.sessionId) ?? null
    : null
  if (
    existingPanelSession
    && existingPanelSession.id !== state.currentSessionId
    && isUnfinalizedProvisionalDraftSession(existingPanelSession)
    && (state.messagesBySession[existingPanelSession.id]?.length ?? 0) === 0
  ) {
    const existingProvisional = readSessionProvisionalMetadata(existingPanelSession)
    if (existingProvisional) {
      await state.abortProvisionalSession(existingPanelSession.id, existingProvisional.ownerToken).catch(() => undefined)
    }
  }
  const latest = useWorkbenchStore.getState()
  const result = await latest.addSession(
    {
      title: '新对话',
      status: 'active',
      ...(parentSessionId ? { parentSessionId, metadata: { parentSessionId } } : {}),
    },
    { provisional: true },
  )
  latest.setWorkbenchPanelSession(result.session.id)
  return result.session.id
}

/**
 * 面板上已经挂着一条属于当前主会话的侧边会话就复用它，否则新开一条。
 *
 * `created` 是给继承上下文用的：复用的那条早就带过一次主会话记录了，不能再塞第二份。
 */
export async function ensureSideSessionForCurrentChat(): Promise<{ sessionId: string; parentSessionId: string | null; created: boolean }> {
  const state = useWorkbenchStore.getState()
  const parentSessionId = resolveSideSessionParentId(state.currentSessionId)
  const bound = state.sessions.find((session) => session.id === state.workbenchPanel.sessionId)
  if (bound && parentSessionId && getSessionParentSessionId(bound) === parentSessionId) {
    return { sessionId: bound.id, parentSessionId, created: false }
  }
  return { sessionId: await createSideSession(parentSessionId), parentSessionId, created: true }
}
