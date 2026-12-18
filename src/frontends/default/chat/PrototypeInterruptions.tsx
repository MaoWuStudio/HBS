// SPDX-License-Identifier: MPL-2.0
import { Suspense, lazy, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useHbsApprovalsV1, useHbsApprovalActionsV1 } from '@hongbaoshu/frontend-api/experimental'
import { useSessionConversationInterruptions } from '@/frontend-runtime/SessionConversationRuntime'
import { useInterruptionPresentation, useInterruptionTimelineAvailable } from '@/features/chat/turn-control/interruptionPresentation'
import { pendingInterruptionEntries, PrototypeInterruptionCapsule } from './PrototypeInterruptionTimeline'
import './PrototypeInterruptions.css'

// Keep the decision UI out of normal chat startup; the owner still applies the approval gate immediately.
const Approval = lazy(() => import('./PrototypeInterruptionCards').then(module => ({ default: module.Approval })))
const Clarification = lazy(() => import('./PrototypeInterruptionCards').then(module => ({ default: module.Clarification })))

export function PrototypeInterruptions({ sessionId, visible = true, children, onStop }: { sessionId: string | null; visible?: boolean; children?: ReactNode; onStop?: () => Promise<unknown> }) {
  const runtime = useSessionConversationInterruptions(sessionId)
  const approval = runtime.approvals.current
  const clarification = runtime.clarifications.current
  const questions = runtime.clarifications.pending ?? (clarification ? [clarification] : [])
  const approvalPresentation = useInterruptionPresentation(approval?.id ?? null)
  const approvalExpanded = Boolean(approval && !approvalPresentation.draft.collapsed)
  const timelineAvailable = useInterruptionTimelineAvailable(sessionId)
  const pending = pendingInterruptionEntries(approval, runtime.clarifications)
  const interruptions = visible && <div className="prototype-interruptions" data-kind={approvalExpanded ? 'approval' : 'clarification'}><Suspense fallback={null}>
    {questions.length > 0 && runtime.clarificationActions && !approvalExpanded && <div className="prototype-question-stack">{questions.map((question, index) => <Clarification key={question.id} request={question} actions={runtime.clarificationActions!} initiallyCollapsed={index > 0} />)}</div>}
    {approval && runtime.approvalActions && <Approval key={approval.id} approval={approval} choose={runtime.approvalActions.choose} onStop={onStop} />}
  </Suspense>{!timelineAvailable && <div className="prototype-interruption-fallback-capsules">{pending.map(request => <PrototypeInterruptionCapsule key={request.id} request={request} peers={pending.map(entry => entry.id)} />)}</div>}</div>
  return children === undefined ? interruptions : <div className="prototype-interruption-composer">
    <div inert={visible && approvalExpanded}>{children}</div>
    {interruptions}
  </div>
}

export function PrototypeApprovalFallback({ visibleSessionIds }: { visibleSessionIds: readonly (string | null)[] }) {
  const approvals = useHbsApprovalsV1()
  const actions = useHbsApprovalActionsV1()
  const approval = approvals?.current
  const visible = Boolean(approval && actions && !visibleSessionIds.includes(approval.sessionId))
  if (!visible || !approval || !actions) return null
  return createPortal(<div className="prototype-approval-fallback"><Suspense fallback={null}><Approval key={approval.id} approval={approval} choose={actions.choose} /></Suspense><PrototypeInterruptionCapsule request={{ id: approval.id, kind: 'approval', title: approval.title, initiallyCollapsed: false }} /></div>, document.body)
}
