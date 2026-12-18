// SPDX-License-Identifier: MPL-2.0
import type { ChatMessage } from '@shared/chat/workbenchMessageProtocol'
import type { RuntimeTaskCenterTask } from './runtimeTaskCenterProjection'

export type RuntimeTaskActiveCardPhase = 'running' | 'waiting'

export interface RuntimeTaskActiveCardProjection {
  activeTasks: readonly RuntimeTaskCenterTask[]
  activeCount: number
  earliestActiveStartedAt?: string
  elapsedMs?: number
  phase?: RuntimeTaskActiveCardPhase
  turnTokens?: number
}

export interface RuntimeTaskActiveCardProjectionInput {
  tasks: readonly RuntimeTaskCenterTask[]
  hasInFlightAssistantActivity: boolean
  nowMs: number
  turnTokens?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readTaskId(value: unknown) {
  if (!isRecord(value)) {
    return undefined
  }
  const taskId = typeof value.taskId === 'string'
    ? value.taskId
    : typeof value.task_id === 'string'
      ? value.task_id
      : undefined
  return taskId?.trim() || undefined
}

function readRuntimeCapabilityTaskIds(message: ChatMessage) {
  if (!isRecord(message.meta)) {
    return new Set<string>()
  }
  const chain = message.meta.runtimeCapabilityChain
  if (!isRecord(chain) || !Array.isArray(chain.items)) {
    return new Set<string>()
  }
  const taskIds = new Set<string>()
  for (const item of chain.items) {
    if (!isRecord(item)) {
      continue
    }
    const taskId = readTaskId(item.outputSummary) ?? readTaskId(item)
    if (taskId) {
      taskIds.add(taskId)
    }
  }
  return taskIds
}

function readCompletedAssistantTurnTokens(message: ChatMessage) {
  if (message.role !== 'assistant' || message.isComplete !== true || !isRecord(message.meta)) {
    return undefined
  }
  const providerStats = message.meta.providerStats
  if (!isRecord(providerStats)) {
    return undefined
  }
  const totalTokens = providerStats.totalTokens
  return typeof totalTokens === 'number' && Number.isFinite(totalTokens) && totalTokens >= 0
    ? Math.trunc(totalTokens)
    : undefined
}

export function resolveRuntimeTaskActiveTurnTokens(
  messages: readonly ChatMessage[],
  tasks: readonly RuntimeTaskCenterTask[],
) {
  const activeTaskIds = new Set(
    tasks
      .filter((task) => task.section === 'active')
      .map((task) => task.taskId),
  )
  if (activeTaskIds.size === 0) {
    return undefined
  }

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    const totalTokens = readCompletedAssistantTurnTokens(message)
    if (totalTokens === undefined) {
      continue
    }
    const turnTaskIds = readRuntimeCapabilityTaskIds(message)
    if ([...activeTaskIds].every((taskId) => turnTaskIds.has(taskId))) {
      return totalTokens
    }
  }
  return undefined
}

export function buildRuntimeTaskActiveCardProjection(
  input: RuntimeTaskActiveCardProjectionInput,
): RuntimeTaskActiveCardProjection | null {
  const activeTasks = input.tasks.filter((task) => task.section === 'active')
  if (activeTasks.length === 0) {
    return null
  }

  const validStartedAt = activeTasks.flatMap((task) => {
    const startedAtMs = task.createdAt ? Date.parse(task.createdAt) : Number.NaN
    return Number.isFinite(startedAtMs)
      ? [{ value: task.createdAt!, timestamp: startedAtMs }]
      : []
  })
  const earliest = validStartedAt.sort((left, right) => left.timestamp - right.timestamp)[0]
  const phase: RuntimeTaskActiveCardPhase | undefined = input.hasInFlightAssistantActivity
    || activeTasks.some((task) => task.status === 'running')
    ? 'running'
    : 'waiting'
  const turnTokens = typeof input.turnTokens === 'number'
    && Number.isFinite(input.turnTokens)
    && input.turnTokens >= 0
    ? Math.trunc(input.turnTokens)
    : undefined

  return {
    activeTasks,
    activeCount: activeTasks.length,
    ...(earliest
      ? {
          earliestActiveStartedAt: earliest.value,
          elapsedMs: Math.max(0, input.nowMs - earliest.timestamp),
        }
      : {}),
    ...(phase ? { phase } : {}),
    ...(turnTokens !== undefined ? { turnTokens } : {}),
  }
}
