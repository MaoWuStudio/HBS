// SPDX-License-Identifier: MPL-2.0
import type { AgentTaskAuthorizationSource, AgentTaskDocument, AgentTaskSettings } from '../../persistence/database/agent-task-store'
import type { SubagentProfile } from '@shared/agents/subagentProfiles'

const scopeBrand: unique symbol = Symbol('agent-task-parent')
const workBrand: unique symbol = Symbol('agent-task-work')
export interface AgentTaskScope { readonly [scopeBrand]: true }
export interface AgentTaskWork { readonly [workBrand]: true }
export interface AgentTaskScopeClaims {
  readonly parentSessionId: string
  readonly rootSessionId: string
  readonly parentTurnId: string
  readonly authorization: AgentTaskAuthorizationSource
  readonly settings: AgentTaskSettings
  /** Only the scheduler can mark a restored workflow or its explicit rerun. */
  readonly legacyWorkflow?: boolean
  readonly goalId?: string
  /** Checks the admitted parent turn, original user source, and current Host authority. */
  readonly assertCurrent: () => void
}
export interface AgentTaskWorkClaims {
  readonly parentSessionId: string
  readonly extensionAgent?: SubagentProfile['extensionAgent']
  readonly mcpServerIds?: readonly string[]
  readonly taskId: string
  readonly executionId: string
  readonly childSessionId: string
  readonly rootSessionId: string
  readonly goalId?: string
  readonly authorization: AgentTaskAuthorizationSource
  readonly assertCurrent: () => void
}
const scopes = new WeakMap<AgentTaskScope, Readonly<AgentTaskScopeClaims>>()
const works = new WeakMap<AgentTaskWork, Readonly<AgentTaskWorkClaims>>()
function sourceSnapshot(source: AgentTaskAuthorizationSource): AgentTaskAuthorizationSource { return Object.freeze({ ...source }) }
/** Main-only issuance; wire input cannot recreate these capabilities. */
export function issueAgentTaskScope(claims: AgentTaskScopeClaims): AgentTaskScope {
  claims.assertCurrent()
  const token: AgentTaskScope = Object.freeze({ [scopeBrand]: true as const })
  scopes.set(token, Object.freeze({ ...claims, authorization: sourceSnapshot(claims.authorization),
    settings: Object.freeze({ ...claims.settings, ...(claims.settings.allowedTools ? { allowedTools: Object.freeze([...claims.settings.allowedTools]) } : {}) }) }))
  return token
}
export function resolveAgentTaskScope(token: AgentTaskScope): Readonly<AgentTaskScopeClaims> {
  const claims = scopes.get(token)
  if (!claims) throw new Error('agent_task_parent_authority_invalid')
  claims.assertCurrent()
  return claims
}
export function issueAgentTaskWork(task: AgentTaskDocument, executionId: string, assertCurrent: () => void): AgentTaskWork {
  assertCurrent()
  const token: AgentTaskWork = Object.freeze({ [workBrand]: true as const })
  works.set(token, Object.freeze({ taskId: task.id, executionId, parentSessionId: task.parentSessionId, childSessionId: task.childSessionId,
    ...(task.settings.subagent?.extensionAgent ? { extensionAgent: Object.freeze({ ...task.settings.subagent.extensionAgent }) } : {}),
    ...(task.settings.mcpServerIds ? { mcpServerIds: Object.freeze([...task.settings.mcpServerIds]) } : {}),
    rootSessionId: task.rootSessionId, goalId: task.executions.find(execution => execution.id === executionId)?.goalId,
    authorization: sourceSnapshot(task.authorization), assertCurrent }))
  return token
}
export function resolveAgentTaskWork(token: AgentTaskWork, childSessionId?: string): Readonly<AgentTaskWorkClaims> {
  const claims = readAgentTaskWorkIdentity(token, childSessionId)
  claims.assertCurrent()
  return claims
}
/** Observation may finish after cancellation; it carries no permission to execute another operation. */
export function readAgentTaskWorkIdentity(token: AgentTaskWork, childSessionId?: string): Readonly<AgentTaskWorkClaims> {
  const claims = works.get(token)
  if (!claims || childSessionId !== undefined && claims.childSessionId !== childSessionId) throw new Error('agent_task_work_authority_invalid')
  return claims
}
/**
 * Verifies that `metadata` marks an authentic in-turn agent coordination message
 * (`send_agent_message`) for the exact active `AgentTaskWork` execution rather
 * than a persisted human user steering message.
 */
export function isAuthorizedDelegatedAgentMessageMetadata(
  metadata: unknown,
  work: AgentTaskWork | undefined,
  childSessionId: string,
  messageId?: string,
): boolean {
  if (!work || !metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false
  if (messageId !== undefined && !messageId.startsWith('agent-message:')) return false
  if ('hbsPresentationV1' in metadata) return false
  const envelope = (metadata as Record<string, unknown>).delegatedAgentMessage
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return false
  const record = envelope as Record<string, unknown>
  if (typeof record.senderSessionId !== 'string' || !record.senderSessionId.trim()) return false
  let claims: Readonly<AgentTaskWorkClaims>
  try {
    claims = readAgentTaskWorkIdentity(work, childSessionId)
  } catch {
    return false
  }
  return record.taskId === claims.taskId && record.executionId === claims.executionId
}
export function retireAgentTaskWork(token: AgentTaskWork): void { works.delete(token) }
