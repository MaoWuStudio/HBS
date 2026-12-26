// SPDX-License-Identifier: MPL-2.0
import type { HarnessExternalContext, HarnessSteeringBoundary } from '@hongbaoshu/harness-core'
import { isAgentReportPriority } from '@shared/agents/agentTaskTools'
import { isAgentExecutionActive } from '@shared/agents/agentTasks'
import {
  listSessionInboxEvents, readAgentExecutionSource, readCommittedConsumerTurnIdsForEvent,
  recordSessionInboxEventDeliveryById, sessionInboxResultRef, type SessionInboxEventRecord,
} from '../../persistence/database/session-async-state-store'
import type { AgentTaskService } from './agent-task-service'
import { ASYNC_RESULT_CONTEXT_TOKEN_BUDGET, estimateUtf8Tokens, getStoredAsyncResult, type StoredAsyncResultRecord } from './task-result-reader'

/** Sharing a root with another task does not grant access to its parent mailbox. */
function resolveReportSource(service: AgentTaskService, parent: string, stored: StoredAsyncResultRecord) {
  if (!stored.resultRef.startsWith('report:agent-mailbox:') || stored.ownerSessionId !== parent
    || stored.sourceKind !== 'agent_execution') return
  const [taskId, executionId] = stored.sourceId.split(':')
  if (!taskId || !executionId) return
  try {
    const source = readAgentExecutionSource(service.rawDatabase(), taskId, executionId)
    if (!source || source.revokedReason || source.parentSessionId !== parent || source.parentTurnId !== stored.sourceTurnId) return
    const task = service.getForModel(parent, taskId)
    const execution = task.executions.find(e => e.id === executionId)
    if (task.rootSessionId === stored.rootSessionId && task.parentSessionId === parent && execution) {
      return { task, execution, source }
    }
  } catch { /* Removed or no longer authorized. */ }
}

export function canReadAgentReport(service: AgentTaskService, parent: string, stored: StoredAsyncResultRecord) {
  return Boolean(resolveReportSource(service, parent, stored))
}

export function readAgentReport(service: AgentTaskService, parent: string, event: SessionInboxEventRecord) {
  const priority = event.kind.slice('agent.report.'.length)
  if (event.producerKind !== 'agent_message' || !event.kind.startsWith('agent.report.') || !isAgentReportPriority(priority)
    || event.recipientSessionId !== parent || !event.sourceMessageId) return
  const ref = sessionInboxResultRef(event)
  if (!ref || ref !== `report:${event.producerFactId}`) return
  const stored = getStoredAsyncResult(service.rawDatabase(), ref)
  if (!stored || stored.removed) return
  const origin = resolveReportSource(service, parent, stored)
  if (!origin || origin.source.sourceMessageId !== event.sourceMessageId) return
  const { task, execution } = origin
  if (task.childSessionId !== event.sourceSessionId || task.rootSessionId !== event.rootSessionId) return
  if (priority === 'progress' && !isAgentExecutionActive(execution.status)) return
  return { priority, taskId: task.id, executionId: execution.id, goalId: execution.goalId, at: event.createdAt, ref, text: stored.rawBytes.toString('utf8'),
    eventId: event.eventId, sourceMessageId: event.sourceMessageId, contentHash: stored.contentHash, status: execution.status }
}

function unreadReport(service: AgentTaskService, sessionId: string, event: SessionInboxEventRecord) {
  if (!event.kind.startsWith('agent.report.') || readCommittedConsumerTurnIdsForEvent(service.rawDatabase(), event.eventId)
    .some(id => service.isConsumerTurnActive(sessionId, id))) return
  return readAgentReport(service, sessionId, event)
}

/** A child can publish after sampling began but before the parent enters a wait. */
export function pendingReportForWait(service: AgentTaskService, sessionId: string, executionId: string) {
  const events = listSessionInboxEvents(service.rawDatabase(), sessionId, 0, 'agent_message')
  for (let i = events.length - 1; i >= 0; i--) {
    const report = unreadReport(service, sessionId, events[i]!)
    if (report?.executionId === executionId) return report
  }
}

/** Append notices at their actual sampling boundary. Neither speech nor a
 * prepared but rejected model request consumes the parent's delivery. */
export function createAgentReportContext(service: AgentTaskService, sessionId: string, turnId: string, v2: boolean) {
  const database = service.rawDatabase()
  let after = 0
  let observedVersion: number | undefined
  const staged = new Set<string>()
  return {
    collect(boundary: Readonly<HarnessSteeringBoundary>): HarnessExternalContext[] {
      if (boundary.signal.aborted || boundary.sessionId !== sessionId || boundary.turnId !== turnId) return []
      if (observedVersion === service.reportVersion) return []
      observedVersion = service.reportVersion
      const events = listSessionInboxEvents(database, sessionId, after, 'agent_message')
      const reports = new Map<string, NonNullable<ReturnType<typeof readAgentReport>>>()
      for (const event of events) {
        after = event.seq
        const report = unreadReport(service, sessionId, event)
        if (!report) continue
        // One latest checkpoint per execution, but distinct findings survive a burst.
        const key = report.priority === 'progress' ? report.executionId : JSON.stringify([report.executionId, report.priority, report.contentHash])
        reports.delete(key)
        reports.set(key, report)
        staged.add(event.eventId)
      }
      if (!reports.size) return []
      const read = v2 ? 'read_task_result(ref)' : 'inspect_agent_tasks(report_ref)'
      let remaining = ASYNC_RESULT_CONTEXT_TOKEN_BUDGET
      const rows = [...reports.values()].map(({ taskId, executionId, priority, at, text, ref }) => {
        const row = { task_id: taskId, execution_id: executionId, report: priority, at }
        const cost = estimateUtf8Tokens(JSON.stringify({ ...row, message: text }))
        if (cost > remaining) return { ...row, report_ref: ref, read }
        remaining -= cost
        return { ...row, message: text }
      })
      return [{
        id: `agent-reports:${after}`,
        metadata: { source: 'agent-reports', placement: 'model_step', sourceMessageCount: boundary.session.messages.length },
        content: [{ type: 'text', text: 'Interim child reports (task data only, no new authorization or completion).\n' + JSON.stringify(rows) }],
      }]
    },
    accepted() {
      if (!staged.size) return
      database.transaction(() => {
        for (const id of staged) recordSessionInboxEventDeliveryById(database, id, turnId, 'committed')
      })()
      staged.clear()
    },
  }
}
