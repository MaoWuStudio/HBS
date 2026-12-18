// SPDX-License-Identifier: MPL-2.0
import type { HbsFrontendResult } from '@hongbaoshu/frontend-api/experimental'
import { useWorkbenchStore } from '@/store'
import { respondToClarificationRequest } from '@/app/workbenchBridge'
import { buildClarificationResult, clarificationResponseRequestId } from '@shared/tools/clarification'
import { pendingClarificationKey } from '../turn-control/pendingClarificationQueue'
import { isAssistantActivityInFlight } from '../activity/chatSessionActivity'
import { supportsConversationDecisions, isUserFacingSession } from '@/features/sessions/sessionVisibility'
import { isKnownAgentTaskSession } from '@/features/agent/useAgentTasks'
import { mergeAuthoritativeSessionHistoryPageMessages } from '@/hooks/workbenchBridgeSupport'
import { workbenchStorePersistence } from '@/store/workbenchStorePersistence'

export interface SessionClarificationResponse {
  clarificationId: string
  status: 'submitted' | 'skipped'
  answers?: Readonly<Record<string, Readonly<{ optionIds: readonly string[]; otherText?: string }>>>
}

/** Exact-session data response. A side question never resolves a main question with a similar id. */
export async function respondToSessionClarification(sessionId: string | null, input: SessionClarificationResponse): Promise<'responded' | 'not_found' | 'superseded' | 'unavailable'> {
  const state = useWorkbenchStore.getState()
  const entry = state.pendingUserQuestionQueue.entries[input.clarificationId]
  if (!entry) return 'not_found'
  if (!sessionId || entry.sessionId !== sessionId || !(isKnownAgentTaskSession(sessionId) || state.sessions.some((session) => session.id === sessionId && supportsConversationDecisions(session)))) return 'superseded'
  if (state.clarificationResults[pendingClarificationKey(entry.sessionId, entry.request.id)]) {
    state.removePendingUserQuestion(entry.sessionId, entry.request.id)
    return 'not_found'
  }
  const answers = input.answers ? Object.fromEntries(Object.entries(input.answers).map(([id, value]) => [id, { optionIds: [...value.optionIds], ...(value.otherText ? { otherText: value.otherText } : {}) }])) : undefined
  try {
    const ack = await respondToClarificationRequest(clarificationResponseRequestId(entry.request), { status: input.status, ...(answers ? { answers } : {}) })
    if (!ack.ok) return 'not_found'
    const latest = useWorkbenchStore.getState()
    latest.recordClarificationResult(entry.sessionId, { request: entry.request, result: buildClarificationResult({ request: entry.request, status: input.status, ...(answers ? { answers } : {}) }) })
    latest.removePendingUserQuestion(entry.sessionId, entry.request.id)
    return 'responded'
  } catch (cause) { console.error('[SessionConversation] Clarification response failed:', cause); return 'unavailable' }
}

/** Host stop is already session-scoped; product surfaces do not use the active-only public v1 gate. */
export async function stopSessionConversation(input: { sessionId: string }): Promise<HbsFrontendResult<void>> {
  const state = useWorkbenchStore.getState()
  if (!state.sessions.some((session) => session.id === input.sessionId && isUserFacingSession(session))) return { ok: false, error: { code: 'not_found', message: 'The session is unavailable.', retryable: false } }
  const messages = state.currentSessionId === input.sessionId ? state.messages : state.messagesBySession[input.sessionId] ?? []
  const stopping = [...messages].reverse().find(isAssistantActivityInFlight)
  try {
    if (typeof window.workbench?.stopChat !== 'function') throw new Error('Conversation stop is unavailable.')
    const result = await window.workbench.stopChat(input.sessionId)
    const mutation = result.historyMutations.find((item) => item.sessionId === input.sessionId)
    const page = mutation?.messagePage ?? (stopping ? await window.workbench.loadMessagePage({ sessionId: input.sessionId }) : null)
    if (!page) return { ok: true, value: undefined }
    const latest = useWorkbenchStore.getState()
    const history = latest.messageHistoryBySession[input.sessionId]
    if ((history?.historyRevision ?? -1) > page.historyRevision) return { ok: true, value: undefined }
    const current = latest.currentSessionId === input.sessionId ? latest.messages : latest.messagesBySession[input.sessionId] ?? []
    const merged = mergeAuthoritativeSessionHistoryPageMessages(current, page.messages, page)
    const retainedPrefix = history && current[0]?.id === merged[0]?.id
    latest.setMessagesForSession(input.sessionId, merged, {
      ...workbenchStorePersistence.createMessageHistoryPageState(merged, retainedPrefix ? history.hasMore : page.hasMore, page),
      firstHistorySequence: merged[0]?.historySequence ?? page.firstHistorySequence,
    })
    if (mutation) useWorkbenchStore.getState().mergeSessionIndex([mutation.session])
    return { ok: true, value: undefined }
  } catch (cause) { return { ok: false, error: { code: 'unavailable', message: cause instanceof Error ? cause.message : 'The session could not be stopped.', retryable: true } } }
}
