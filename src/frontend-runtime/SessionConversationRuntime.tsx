// SPDX-License-Identifier: MPL-2.0
import { createContext, useContext, useLayoutEffect, useMemo, useSyncExternalStore, type PropsWithChildren } from 'react'
import type { HbsApprovalsView, HbsClarificationsView } from '@hongbaoshu/frontend-api/experimental'
import { useWorkbenchStore } from '@/store'
import { supportsConversationDecisions } from '@/features/sessions/sessionVisibility'
import { isKnownAgentTaskSession } from '@/features/agent/useAgentTasks'
import { respondToSessionClarification } from '@/features/chat/history/sessionConversationCommands'
import { createLegacyClarificationCapability } from './legacyClarificationCapability'
import { projectPendingLegacyClarifications } from './legacyClarificationProjection'
import type { LegacyApprovalController } from './legacyApprovalController'
import { anchorInterruption, forgetInterruptionPresentation } from '@/features/chat/turn-control/interruptionPresentation'
import { captureInterruptionAnchor } from '@/features/chat/turn-control/interruptionTimeline'

const ApprovalContext = createContext<LegacyApprovalController | undefined>(undefined)
const EMPTY_CLARIFICATIONS: HbsClarificationsView = Object.freeze({ current: null, pending: Object.freeze([]) })
const EMPTY_APPROVALS: HbsApprovalsView = Object.freeze({ current: null })
const noSubscription = () => () => undefined
const readEmptyApprovals = () => EMPTY_APPROVALS
const userFacingIdsCache = new WeakMap<
  ReturnType<typeof useWorkbenchStore.getState>['sessions'],
  ReadonlySet<string>
>()

function getUserFacingSessionIds(
  sessions: ReturnType<typeof useWorkbenchStore.getState>['sessions'],
): ReadonlySet<string> {
  let cached = userFacingIdsCache.get(sessions)
  if (!cached) {
    const ids = new Set<string>()
    for (const session of sessions) {
      if (supportsConversationDecisions(session)) ids.add(session.id)
    }
    cached = ids
    userFacingIdsCache.set(sessions, cached)
  }
  return cached
}

export function SessionConversationRuntimeProvider({ approval, children }: PropsWithChildren<{ approval?: LegacyApprovalController }>) {
  useLayoutEffect(() => {
    const record = () => {
      const state = useWorkbenchStore.getState()
      const seen = new Set<string>()
      for (const id of state.pendingUserQuestionQueue.order) {
        const entry = state.pendingUserQuestionQueue.entries[id]
        if (!entry) continue
        const messages = entry.sessionId === state.currentSessionId ? state.messages : state.messagesBySession[entry.sessionId] ?? []
        anchorInterruption(id, captureInterruptionAnchor(messages), seen.has(entry.sessionId))
        seen.add(entry.sessionId)
      }
    }
    record()
    return useWorkbenchStore.subscribe((state, previous) => {
      if (state.pendingUserQuestionQueue === previous.pendingUserQuestionQueue) return
      for (const id of previous.pendingUserQuestionQueue.order) {
        if (!state.pendingUserQuestionQueue.entries[id]) forgetInterruptionPresentation(id)
      }
      record()
    })
  }, [])
  return <ApprovalContext.Provider value={approval}>{children}</ApprovalContext.Provider>
}

function sessionClarifications(sessionId: string | null) {
  let snapshot = EMPTY_CLARIFICATIONS
  let inputs: readonly object[] = []
  let before: ReturnType<typeof useWorkbenchStore.getState> | undefined
  const getSnapshot = () => {
    const state = useWorkbenchStore.getState()
    if (before && before.pendingUserQuestionQueue === state.pendingUserQuestionQueue && before.clarificationResults === state.clarificationResults && before.sessions === state.sessions) return snapshot
    before = state
    const publicSessionId = sessionId && (isKnownAgentTaskSession(sessionId) || getUserFacingSessionIds(state.sessions).has(sessionId)) ? sessionId : null
    const queue = state.pendingUserQuestionQueue
    const entries = publicSessionId ? queue.order.map(key => queue.entries[key]).filter(entry =>
      entry && entry.sessionId === publicSessionId && !state.clarificationResults[entry.key]) : []
    if (entries.length === inputs.length && entries.every((entry, index) => entry === inputs[index])) return snapshot
    inputs = entries
    const pending = projectPendingLegacyClarifications({ activeSessionId: publicSessionId, queue, results: state.clarificationResults })
    snapshot = pending.length ? Object.freeze({ current: pending[0]!, pending }) : EMPTY_CLARIFICATIONS
    return snapshot
  }
  return createLegacyClarificationCapability({
    getSnapshot,
    subscribe: listener => {
      let previous = getSnapshot()
      return useWorkbenchStore.subscribe(() => {
        const next = getSnapshot()
        if (previous !== next) { previous = next; listener() }
      })
    },
    control: { respond: (input) => respondToSessionClarification(sessionId, input) },
    diagnostic: (operation, cause) => console.error(`[SessionConversation] ${operation} failed:`, cause),
  })
}

/** Private default-workbench projection; both resources retain their original Host decision contracts. */
export function useSessionConversationInterruptions(sessionId: string | null) {
  const controller = useContext(ApprovalContext)
  const approvalsCapability = useMemo(() => sessionId ? controller?.forSession(sessionId) : undefined, [controller, sessionId])
  const approvals = useSyncExternalStore(approvalsCapability?.subscribe ?? noSubscription, approvalsCapability?.getSnapshot ?? readEmptyApprovals, approvalsCapability?.getSnapshot ?? readEmptyApprovals)
  const clarificationsCapability = useMemo(() => sessionClarifications(sessionId), [sessionId])
  const clarifications = useSyncExternalStore(clarificationsCapability.subscribe, clarificationsCapability.getSnapshot, clarificationsCapability.getSnapshot)
  return {
    approvals, approvalActions: approvalsCapability ? { choose: approvalsCapability.choose } : null,
    clarifications, clarificationActions: { submit: clarificationsCapability.submit, skip: clarificationsCapability.skip },
  }
}
