// SPDX-License-Identifier: MPL-2.0
import type { BrowserControllerIdentity } from '@shared/browser/browserPresentation'
import { getDb } from '../persistence/database/app-database'
import { AgentTaskStore, readAgentTaskSessionRelation } from '../persistence/database/agent-task-store'
import { isAgentExecutionActive } from '@shared/agents/agentTasks'

export function browserControllerIdentity(sessionId: string, turnId: string, callId: string): BrowserControllerIdentity {
  // The permission snapshot can predate Core admission and has its own turn id.
  // This invocation is minted by Main and already checked by the execution grant.
  const prefix = 'hbs-harness-tool-invocation:v1:'
  if (callId.startsWith(prefix)) {
    try {
      const identity: unknown = JSON.parse(callId.slice(prefix.length))
      if (Array.isArray(identity) && identity.length === 5 && identity[0] === sessionId && typeof identity[1] === 'string' && identity[1]) turnId = identity[1]
    } catch { /* Legacy callers retain their captured turn identity. */ }
  }
  const relation = readAgentTaskSessionRelation(getDb(), sessionId)
  const execution = relation ? new AgentTaskStore(getDb).get(relation.id)?.executions.find(item => item.status !== 'queued' && isAgentExecutionActive(item.status)) : undefined
  return { sessionId, turnId, callId, rootSessionId: relation?.rootSessionId ?? sessionId,
    ...(relation ? { taskId: relation.id } : {}), ...(execution ? { executionId: execution.id } : {}) }
}
