// SPDX-License-Identifier: MPL-2.0
import { isAgentExecutionActive, type AgentTask, type AgentTaskExecution, type AgentExecutionStatus, type AgentWaitReason } from '@shared/agents/agentTasks'
import { AGENT_TASK_TOOL_NAMES, type AgentTaskToolName } from '@shared/agents/agentTaskTools'
import { resolveBuiltinToolLogicalName } from '@shared/tools/builtinToolWireNames'
import type { ToolCall } from '@shared/chat/workbenchMessageProtocol'
import { isToolResultRecord, readCompletedToolData } from '@/features/chat/activity/toolResultReadback'
import type { TranslationKey, TranslationParams } from '@shared/i18n/core'

type Translator = (key: TranslationKey, params?: TranslationParams) => string

// Retired names remain readable in saved transcripts, never in the callable registry.
const ASYNC_ACTIVITY_TOOLS = ['followup_agent_task', 'list_task_activity', 'wait_for_activity', 'read_task_result', 'transfer_task_service', 'control_task_worktree'] as const
export function isAsyncTaskActivityTool(name: string): name is typeof ASYNC_ACTIVITY_TOOLS[number] {
  return ASYNC_ACTIVITY_TOOLS.some(tool => tool === name)
}
export function isAgentTaskTool(name: string): name is AgentTaskToolName | 'dispatch_agent_task' | 'inspect_agent_tasks' | 'get_agent_result' | 'followup_agent' | typeof ASYNC_ACTIVITY_TOOLS[number] {
  return isAsyncTaskActivityTool(name) || [...AGENT_TASK_TOOL_NAMES, 'get_agent_result', 'followup_agent'].includes(resolveBuiltinToolLogicalName(name))
}
function taskIdForCall(call: ToolCall): string | undefined {
  const data = readCompletedToolData(call)?.data
  const result = isToolResultRecord(data?.task) ? data.task : undefined
  const raw = typeof result?.id === 'string' ? result.id
    : typeof result?.ref === 'string' ? result.ref
    : typeof call.arguments?.task_id === 'string' ? call.arguments.task_id
    : typeof call.arguments?.target === 'string' ? call.arguments.target
    : typeof call.arguments?.ref === 'string' ? call.arguments.ref : undefined
  return raw?.startsWith('./') ? raw.slice(2) : raw
}
export function agentTaskForCall(call: ToolCall, tasks: readonly AgentTask[]): AgentTask | undefined {
  const taskId = taskIdForCall(call)
  return (taskId ? tasks.find(task => task.id === taskId) : undefined)
    ?? tasks.find(task => task.spawnCallId === call.id || task.executions.some(execution => execution.requestId === call.id))
}
export function formatShortTaskModel(model?: string, provider?: string): string {
  const trimmedModel = model?.trim()
  if (trimmedModel) {
    const slash = trimmedModel.lastIndexOf('/')
    return slash >= 0 && slash < trimmedModel.length - 1 ? trimmedModel.slice(slash + 1) : trimmedModel
  }
  return provider?.trim() || '—'
}
export function formatFriendlyTaskModel(
  model?: string,
  provider?: string,
  availableModels?: readonly {
    id: string
    modelId: string
    name: string
    providerId?: string
    backendType?: string
  }[],
): string {
  const trimmedModel = model?.trim()
  const shortModel = formatShortTaskModel(model, provider)
  if (trimmedModel && availableModels && availableModels.length > 0) {
    const exact = availableModels.find(entry => entry.id === trimmedModel)
    if (exact?.name?.trim()) return exact.name.trim()
    const candidates = availableModels.filter(entry => entry.modelId === trimmedModel || entry.modelId === shortModel)
    const matched = (provider
      ? candidates.find(entry => entry.providerId === provider || entry.backendType === provider)
      : undefined) ?? candidates[0]
    if (matched?.name?.trim()) return matched.name.trim()
  }
  return shortModel
}
export function formatTaskProviderModel(provider: string, model?: string): string {
  const shortModel = model?.trim()
  if (!shortModel) return provider
  const normalized = shortModel.includes('/') ? shortModel.slice(shortModel.lastIndexOf('/') + 1) : shortModel
  return provider ? `${provider} · ${normalized}` : normalized
}
export function currentAgentTaskExecution(task: AgentTask): AgentTaskExecution | undefined {
  return task.executions.find(execution => execution.status !== 'queued' && isAgentExecutionActive(execution.status))
    ?? task.executions.find(execution => execution.status === 'queued') ?? task.executions.at(-1)
}
export function agentTaskStatusKey(task: AgentTask): `prototype.agentTask.status.${AgentExecutionStatus}` | `prototype.agentTask.wait.${AgentWaitReason}` | 'prototype.agentTask.queuePaused' {
  if (task.queuePaused) return 'prototype.agentTask.queuePaused'
  const execution = currentAgentTaskExecution(task)
  return execution?.status === 'waiting' && execution.waitReason ? `prototype.agentTask.wait.${execution.waitReason}`
    : `prototype.agentTask.status.${execution?.status ?? 'interrupted'}`
}
export function isAgentTaskWorking(task: AgentTask): boolean {
  const status = currentAgentTaskExecution(task)?.status
  return !task.queuePaused && (status === 'starting' || status === 'running')
}
/** Receipts count operations; Host task identities and executions describe the work. */
export function describeAgentTaskCalls(calls: readonly ToolCall[], tasks: readonly AgentTask[], t: Translator) {
  const referenced = new Map<string, AgentTask>()
  const operations = new Map<'spawnedMany' | 'continuedMany' | 'interruptRequestsMany' | 'queriedMany', Set<string>>()
  for (const call of calls) {
    const task = agentTaskForCall(call, tasks)
    const id = task?.id ?? taskIdForCall(call)
    if (task) referenced.set(task.id, task)
    if (call.status !== 'completed') continue
    const name = resolveBuiltinToolLogicalName(call.name)
    const isFollowup = Boolean(call.arguments?.task_id || call.arguments?.target)
    const key = (name === 'spawn_agent' || name === 'dispatch_agent_task') && !isFollowup ? 'spawnedMany'
      : name === 'spawn_agent' || name === 'dispatch_agent_task' || name === 'followup_agent' || name === 'followup_agent_task' ? 'continuedMany'
      : name === 'interrupt_agent' ? 'interruptRequestsMany' : 'queriedMany'
    if ((key === 'spawnedMany' || key === 'continuedMany') && !id) continue
    const identities = operations.get(key) ?? new Set<string>()
    identities.add(key === 'spawnedMany' || key === 'continuedMany' ? id! : call.id)
    operations.set(key, identities)
  }
  const states = new Map<ReturnType<typeof agentTaskStatusKey>, number>()
  for (const task of referenced.values()) {
    const key = agentTaskStatusKey(task)
    states.set(key, (states.get(key) ?? 0) + 1)
  }
  const requiresAttention = (key: string) => key === 'prototype.agentTask.queuePaused'
    || /\.(failed|cancelled|interrupted|approval|question)$/.test(key)
  const stateSegments = (attention: boolean) => [...states].filter(([key]) => requiresAttention(key) === attention)
    .map(([key, count]) => ({ label: t('prototype.agentTask.statusCount', { count, status: t(key) }), count }))
  return {
    tasks: [...referenced.values()], working: [...referenced.values()].some(isAgentTaskWorking),
    failed: [...referenced.values()].some(task => currentAgentTaskExecution(task)?.status === 'failed'),
    attention: stateSegments(true).map(segment => segment.label), status: stateSegments(false),
    segments: [...operations].map(([key, ids]) => ({ label: t(`prototype.agentTask.${key}`, { count: ids.size }), count: ids.size })),
  }
}
export function agentTaskElapsed(task: AgentTask, now = Date.now()): string | null {
  const execution = currentAgentTaskExecution(task)
  if (execution?.startedAt === undefined || execution.durationIncomplete) return null
  const seconds = Math.max(0, Math.floor(((execution.finishedAt ?? now) - execution.startedAt) / 1000))
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}
