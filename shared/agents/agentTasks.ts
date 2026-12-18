// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '../chat/workbenchMessageProtocol'

export const AGENT_TASK_CHANNEL = 'agent-task:command'
export const AGENT_TASK_CHANGED_CHANNEL = 'agent-task:changed'
export const AGENT_TASK_METADATA_KEY = 'hbsAgentTask'
export type AgentExecutionStatus = 'queued' | 'starting' | 'running' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
export type AgentWaitReason = 'approval' | 'question' | 'children' | 'background'
export type AgentTaskIsolation = 'inherit' | 'worktree'
export interface AgentTaskUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
  readonly cachedInputTokens?: number
  readonly cacheWriteInputTokens?: number
  readonly reasoningOutputTokens?: number
}
export interface AgentTaskExecution {
  readonly id: string
  readonly requestId: string
  readonly prompt: string
  readonly status: AgentExecutionStatus
  readonly createdAt: number
  readonly startedAt?: number
  readonly finishedAt?: number
  readonly waitReason?: AgentWaitReason
  readonly result?: string
  readonly error?: string
  readonly usage?: AgentTaskUsage
  readonly usageIncomplete?: boolean
  readonly durationIncomplete?: boolean
  readonly goalId?: string
}
export interface AgentTask {
  readonly id: string
  readonly rootSessionId: string
  readonly parentSessionId: string
  readonly parentTurnId: string
  readonly spawnCallId: string
  readonly childSessionId: string
  readonly title: string
  readonly prompt: string
  readonly provider: string
  readonly model?: string
  readonly profileId?: string
  readonly goalId?: string
  readonly isolation?: AgentTaskIsolation
  readonly worktreePath?: string
  readonly worktreeBranch?: string
  readonly createdAt: number
  readonly updatedAt: number
  readonly revision: number
  readonly executions: readonly AgentTaskExecution[]
  /** Derived by the owner; queued follow-ups remain stopped after an execution failure. */
  readonly queuePaused?: boolean
}
export interface AgentTaskSnapshot { readonly sessionId: string; readonly tasks: readonly AgentTask[] }
export interface AgentTaskDetail { readonly task: AgentTask; readonly messages: readonly ChatMessage[]; readonly beforeMessageId?: string; readonly hasMore: boolean }
export type AgentTaskRequest =
  | { readonly type: 'list'; readonly sessionId: string }
  | { readonly type: 'detail'; readonly sessionId: string; readonly taskId: string; readonly beforeMessageId?: string }
  | { readonly type: 'interrupt'; readonly sessionId: string; readonly taskId: string; readonly executionId: string }
  | { readonly type: 'continue'; readonly sessionId: string; readonly taskId: string; readonly requestId: string }
export type AgentTaskResponse = { readonly ok: true; readonly snapshot: AgentTaskSnapshot; readonly detail?: AgentTaskDetail }
  | { readonly ok: false; readonly error: string }
export interface AgentTaskChanged { readonly sessionId: string; readonly taskId: string; readonly revision: number }
export function isAgentExecutionActive(status: AgentExecutionStatus): boolean {
  return status === 'queued' || status === 'starting' || status === 'running' || status === 'waiting'
}
export function latestAgentExecution(task: AgentTask): AgentTaskExecution | undefined { return task.executions.at(-1) }
export function parseAgentTaskRequest(value: unknown): AgentTaskRequest | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const row = value as Record<string, unknown>
  const text = (key: string) => typeof row[key] === 'string' && Boolean((row[key] as string).trim())
  const fields: Record<string, readonly string[]> = {
    list: ['type', 'sessionId'], detail: ['type', 'sessionId', 'taskId', 'beforeMessageId'],
    interrupt: ['type', 'sessionId', 'taskId', 'executionId'], continue: ['type', 'sessionId', 'taskId', 'requestId'],
  }
  if (typeof row.type !== 'string' || !Object.hasOwn(fields, row.type) || !text('sessionId')
    || Object.keys(row).some(key => !fields[row.type as string]!.includes(key))) return null
  if (row.type !== 'list' && !text('taskId')) return null
  if (row.type === 'interrupt' && !text('executionId') || row.type === 'continue' && !text('requestId')) return null
  if (row.beforeMessageId !== undefined && !text('beforeMessageId')) return null
  return value as AgentTaskRequest
}
