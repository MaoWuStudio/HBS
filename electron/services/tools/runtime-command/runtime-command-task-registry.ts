// SPDX-License-Identifier: MPL-2.0
import { isAppShutdownCommitted, registerAppShutdownActivity } from '../../config/app-shutdown-activity'
import { isSupervisedManagedServiceTask } from './managed-task-service-registry'
import {
  RecoveryPolicyError,
  createToolPreconditionFailedRecoveryPolicy,
} from '@shared/runtime/recoveryPolicy'
import {
  closeRuntimeCommandLogTarget,
  runtimeCommandLogTargets,
} from './runtime-command-task-log'
import {
  MAX_TASK_SNAPSHOTS,
  RUNTIME_COMMAND_TASK_BRIDGE_THROTTLE_MS,
  RUNTIME_COMMAND_TASK_CAPACITY_EXHAUSTED,
  hashRuntimeCommandWorkspacePath,
  isTerminalTaskStatus,
  normalizeOptionalString,
  normalizeWorkspacePath,
} from './runtime-command-task-policy'
import type {
  RuntimeCommandCancellationController,
  RuntimeCommandProcessHandle,
  RuntimeCommandTaskControlResult,
  RuntimeCommandTaskExtendInput,
  RuntimeCommandTaskListFilter,
  RuntimeCommandTaskListener,
  RuntimeCommandTaskSnapshot,
  RuntimeCommandTerminationTarget,
} from './runtime-command-task-contracts'

export const runtimeCommandTasks: RuntimeCommandTaskSnapshot[] = []

export const runtimeCommandProcesses = new Map<string, RuntimeCommandProcessHandle>()

export const runtimeCommandBackgrounders = new Map<string, (
  reason?: string,
) => Promise<RuntimeCommandTaskSnapshot | null>>()

export const runtimeCommandTimeoutExtenders = new Map<string, (
  input: RuntimeCommandTaskExtendInput,
) => Promise<RuntimeCommandTaskControlResult>>()

export const runtimeCommandTerminationTargets = new Map<string, RuntimeCommandTerminationTarget>()

export const runtimeCommandCancellationControllers = new Map<string, RuntimeCommandCancellationController>()

export const pendingRuntimeCommandTaskInputWrites = new Set<string>()

export const pendingRuntimeCommandTaskAdmissions = new Set<string>()
registerAppShutdownActivity(sink => {
  for (const id of pendingRuntimeCommandTaskAdmissions) sink.command(id, undefined, false)
  for (const task of runtimeCommandTasks) {
    if ((task.status === 'running' || task.status === 'backgrounded') && !isSupervisedManagedServiceTask(task.taskId)) {
      sink.command(task.taskId, task.sessionId, task.backgrounded || task.status === 'backgrounded')
    }
  }
})

export const runtimeCommandTaskListeners = new Set<RuntimeCommandTaskListener>()

export const pendingRuntimeCommandTaskUpdates = new Map<string, RuntimeCommandTaskSnapshot>()

export const runtimeCommandTaskPublishTimers = new Map<string, ReturnType<typeof setTimeout>>()

export const lastRuntimeCommandTaskPublishKeys = new Map<string, string>()

export function matchesTaskFilter(task: RuntimeCommandTaskSnapshot, filter: RuntimeCommandTaskListFilter) {
  const filterSessionId = normalizeOptionalString(filter.sessionId)
  if (filterSessionId && task.sessionId !== filterSessionId) {
    return false
  }

  const filterWorkspacePath = normalizeWorkspacePath(filter.workspacePath)
  const taskWorkspacePath = normalizeWorkspacePath(task.workspacePath)
  if (filterWorkspacePath) {
    if (taskWorkspacePath) {
      if (taskWorkspacePath !== filterWorkspacePath) return false
    } else if (task.workspaceHash !== hashRuntimeCommandWorkspacePath(filter.workspacePath!)) {
      return false
    }
  }

  return true
}

export function cloneRuntimeCommandTask(task: RuntimeCommandTaskSnapshot): RuntimeCommandTaskSnapshot {
  return { ...task }
}

export function getRuntimeCommandTaskPublishKey(task: RuntimeCommandTaskSnapshot) {
  return [
    task.taskId,
    task.executionId ?? '',
    task.status,
    task.backgrounded ? '1' : '0',
    task.pid ?? '',
    task.durationMs,
    task.completedAt ?? '',
    task.outputBytes,
    task.outputLines ?? '',
    task.lastOutputAt ?? '',
    task.message ?? '',
  ].join('|')
}

export function isHighPriorityRuntimeCommandTaskUpdate(
  previous: RuntimeCommandTaskSnapshot | undefined,
  task: RuntimeCommandTaskSnapshot,
) {
  return !previous
    || previous.status !== task.status
    || previous.backgrounded !== task.backgrounded
    || previous.pid !== task.pid
    || previous.completedAt !== task.completedAt
    || previous.message !== task.message
    || task.status === 'blocked'
    || isTerminalTaskStatus(task.status)
}

export function emitRuntimeCommandTaskUpdate(task: RuntimeCommandTaskSnapshot) {
  const snapshot = cloneRuntimeCommandTask(task)
  const publishKey = getRuntimeCommandTaskPublishKey(snapshot)
  if (lastRuntimeCommandTaskPublishKeys.get(snapshot.taskId) === publishKey) {
    return
  }
  lastRuntimeCommandTaskPublishKeys.set(snapshot.taskId, publishKey)
  for (const listener of runtimeCommandTaskListeners) {
    try {
      listener(snapshot)
    } catch {
      // Live task listeners are advisory; listRuntimeCommandTasks remains the source of truth.
    }
  }
}

export function scheduleRuntimeCommandTaskUpdate(
  task: RuntimeCommandTaskSnapshot,
  previous: RuntimeCommandTaskSnapshot | undefined,
) {
  const snapshot = cloneRuntimeCommandTask(task)
  if (isHighPriorityRuntimeCommandTaskUpdate(previous, snapshot)) {
    const timer = runtimeCommandTaskPublishTimers.get(snapshot.taskId)
    if (timer) {
      clearTimeout(timer)
      runtimeCommandTaskPublishTimers.delete(snapshot.taskId)
    }
    pendingRuntimeCommandTaskUpdates.delete(snapshot.taskId)
    emitRuntimeCommandTaskUpdate(snapshot)
    return
  }

  pendingRuntimeCommandTaskUpdates.set(snapshot.taskId, snapshot)
  if (runtimeCommandTaskPublishTimers.has(snapshot.taskId)) {
    return
  }
  const timer = setTimeout(() => {
    runtimeCommandTaskPublishTimers.delete(snapshot.taskId)
    const latest = pendingRuntimeCommandTaskUpdates.get(snapshot.taskId)
    pendingRuntimeCommandTaskUpdates.delete(snapshot.taskId)
    if (latest) {
      emitRuntimeCommandTaskUpdate(latest)
    }
  }, RUNTIME_COMMAND_TASK_BRIDGE_THROTTLE_MS)
  timer.unref?.()
  runtimeCommandTaskPublishTimers.set(snapshot.taskId, timer)
}

export function upsertRuntimeCommandTask(task: RuntimeCommandTaskSnapshot) {
  pendingRuntimeCommandTaskAdmissions.delete(task.taskId)
  const existingIndex = runtimeCommandTasks.findIndex((item) => item.taskId === task.taskId)
  const previous = existingIndex >= 0 ? runtimeCommandTasks[existingIndex] : undefined
  if (existingIndex >= 0) {
    runtimeCommandTasks[existingIndex] = task
  } else {
    runtimeCommandTasks.push(task)
  }
  scheduleRuntimeCommandTaskUpdate(task, previous)
}

export function cleanupRuntimeCommandTaskProjection(taskId: string) {
  void closeRuntimeCommandLogTarget(taskId, true)
  const timer = runtimeCommandTaskPublishTimers.get(taskId)
  if (timer) {
    clearTimeout(timer)
    runtimeCommandTaskPublishTimers.delete(taskId)
  }
  pendingRuntimeCommandTaskUpdates.delete(taskId)
  lastRuntimeCommandTaskPublishKeys.delete(taskId)
}

export function hasLiveRuntimeCommandTaskAttachment(taskId: string) {
  return runtimeCommandProcesses.has(taskId)
    || runtimeCommandTerminationTargets.has(taskId)
    || runtimeCommandBackgrounders.has(taskId)
    || runtimeCommandTimeoutExtenders.has(taskId)
}

export function admitRuntimeCommandTask(taskId: string) {
  if (isAppShutdownCommitted()) throw new Error('runtime_command_host_shutting_down')
  if (
    pendingRuntimeCommandTaskAdmissions.has(taskId)
    || runtimeCommandTasks.some((task) => task.taskId === taskId)
  ) {
    throw new Error(`Runtime command task already exists: ${taskId}`)
  }

  if (runtimeCommandTasks.length + pendingRuntimeCommandTaskAdmissions.size >= MAX_TASK_SNAPSHOTS) {
    const evictableIndex = runtimeCommandTasks.findIndex((task) => (
      isTerminalTaskStatus(task.status)
      && !hasLiveRuntimeCommandTaskAttachment(task.taskId)
    ))
    if (evictableIndex >= 0) {
      const [removed] = runtimeCommandTasks.splice(evictableIndex, 1)
      if (removed) {
        cleanupRuntimeCommandTaskProjection(removed.taskId)
      }
    } else {
      throw new RecoveryPolicyError(createToolPreconditionFailedRecoveryPolicy({
        toolName: 'run_command',
        code: RUNTIME_COMMAND_TASK_CAPACITY_EXHAUSTED,
        reason: `Runtime command task capacity is exhausted (${MAX_TASK_SNAPSHOTS} active, unsettled, or pre-spawn tasks).`,
        suggestions: ['Wait for or cancel an existing runtime command task before retrying.'],
        details: {
          maxTaskSnapshots: MAX_TASK_SNAPSHOTS,
        },
      }))
    }
  }

  pendingRuntimeCommandTaskAdmissions.add(taskId)
}

export function releaseRuntimeCommandTaskAdmission(taskId: string) {
  pendingRuntimeCommandTaskAdmissions.delete(taskId)
}

export function patchRuntimeCommandTask(taskId: string, patch: Partial<RuntimeCommandTaskSnapshot>) {
  const existing = runtimeCommandTasks.find((item) => item.taskId === taskId)
  if (!existing) {
    return
  }
  upsertRuntimeCommandTask({ ...existing, ...patch })
}

export function listRuntimeCommandTasks(filter: RuntimeCommandTaskListFilter = {}): RuntimeCommandTaskSnapshot[] {
  const limit = typeof filter.limit === 'number'
    ? Math.max(1, Math.trunc(filter.limit))
    : 50
  return runtimeCommandTasks
    .filter((item) => matchesTaskFilter(item, filter))
    .slice()
    .sort((left, right) => right.startedAt.localeCompare(left.startedAt))
    .slice(0, limit)
    .map((item) => ({ ...item }))
}

export function resetRuntimeCommandTasksForTests() {
  for (const controller of runtimeCommandCancellationControllers.values()) {
    controller.dispose()
  }
  runtimeCommandTasks.splice(0, runtimeCommandTasks.length)
  runtimeCommandProcesses.clear()
  runtimeCommandTerminationTargets.clear()
  runtimeCommandCancellationControllers.clear()
  pendingRuntimeCommandTaskInputWrites.clear()
  pendingRuntimeCommandTaskAdmissions.clear()
  runtimeCommandBackgrounders.clear()
  runtimeCommandTimeoutExtenders.clear()
  for (const taskId of runtimeCommandLogTargets.keys()) {
    void closeRuntimeCommandLogTarget(taskId, true)
  }
  for (const timer of runtimeCommandTaskPublishTimers.values()) {
    clearTimeout(timer)
  }
  runtimeCommandTaskPublishTimers.clear()
  pendingRuntimeCommandTaskUpdates.clear()
  lastRuntimeCommandTaskPublishKeys.clear()
}

export function subscribeRuntimeCommandTaskUpdates(listener: RuntimeCommandTaskListener) {
  runtimeCommandTaskListeners.add(listener)
  return () => {
    runtimeCommandTaskListeners.delete(listener)
  }
}
