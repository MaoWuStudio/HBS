// SPDX-License-Identifier: MPL-2.0
import { isAgentExecutionActive } from '@shared/agents/agentTasks'
import type { DesktopControllerIdentity } from '@shared/computer-use/computerUseState'
import { getDb, getSessionById } from '../persistence/database/app-database'
import { AgentTaskStore, readAgentTaskSessionRelation } from '../persistence/database/agent-task-store'

export function desktopControllerIdentity(
  sessionId: string,
  turnId: string,
  callId: string,
): DesktopControllerIdentity {
  const prefix = 'hbs-harness-tool-invocation:v1:'
  if (callId.startsWith(prefix)) {
    try {
      const identity: unknown = JSON.parse(callId.slice(prefix.length))
      if (
        Array.isArray(identity)
        && identity.length === 5
        && identity[0] === sessionId
        && typeof identity[1] === 'string'
        && identity[1]
      ) {
        turnId = identity[1]
      }
    } catch {
      // Non-prefixed or legacy callers retain their captured turn identity.
    }
  }

  try {
    const db = getDb()
    const relation = readAgentTaskSessionRelation(db, sessionId)
    const task = relation ? new AgentTaskStore(getDb).get(relation.id) : undefined
    const execution = task?.executions.find(
      item => item.status !== 'queued' && isAgentExecutionActive(item.status),
    )
    const label = task?.title || getSessionById(sessionId)?.title || sessionId
    return Object.freeze({
      sessionId,
      rootSessionId: relation?.rootSessionId ?? sessionId,
      turnId,
      callId,
      actor: relation ? 'agent-task' as const : 'main-agent' as const,
      label,
      ...(relation ? { taskId: relation.id } : {}),
      ...(execution ? { executionId: execution.id } : {}),
    })
  } catch {
    return Object.freeze({
      sessionId,
      rootSessionId: sessionId,
      turnId,
      callId,
      actor: 'main-agent' as const,
      label: sessionId,
    })
  }
}
