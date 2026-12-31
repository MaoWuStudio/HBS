// SPDX-License-Identifier: MPL-2.0
import { isAgentExecutionActive } from '@shared/agents/agentTasks'
import type { DesktopControllerIdentity } from '@shared/computer-use/computerUseState'
import { diagnosticKey } from '../harness/runtime-events/diagnostic-events'
import { getDb, getSessionById } from '../persistence/database/app-database'
import { AgentTaskStore, readAgentTaskSessionRelation } from '../persistence/database/agent-task-store'

function desktopInvocation(sessionId: string, callId: string) {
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
        return {
          turnId: identity[1],
          callId: typeof identity[3] === 'string' && identity[3] ? identity[3] : callId,
          modelTurn: identity[2],
          capability: identity[4],
        }
      }
    } catch {
      // Non-prefixed or legacy callers retain their captured turn identity.
    }
  }
}

/** Only a direct, numbered act can be the origin or consumer of a crop. */
export function desktopClickInvocation(identity: DesktopControllerIdentity) {
  const invocation = desktopInvocation(identity.sessionId, identity.callId)
  if (invocation?.turnId !== identity.turnId || invocation.capability !== 'builtin:profile-tools:act'
    || invocation.callId === identity.callId || typeof invocation.modelTurn !== 'number'
    || !Number.isSafeInteger(invocation.modelTurn) || invocation.modelTurn < 1) return
  return invocation
}

/** Match tool_call and tool_result without changing the invocation used for execution. */
export function desktopTimingKeys({ sessionId, turnId, callId }: DesktopControllerIdentity) {
  const invocation = desktopInvocation(sessionId, callId)
  return {
    session: diagnosticKey(sessionId), turn: diagnosticKey(sessionId, turnId),
    call: diagnosticKey(invocation?.callId ?? callId),
  }
}

export function desktopControllerIdentity(
  sessionId: string,
  turnId: string,
  callId: string,
): DesktopControllerIdentity {
  turnId = desktopInvocation(sessionId, callId)?.turnId ?? turnId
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
