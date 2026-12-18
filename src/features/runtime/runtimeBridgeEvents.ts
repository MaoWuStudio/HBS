// SPDX-License-Identifier: MPL-2.0
import type { RuntimeTaskNotification } from '@/features/runtime/runtimeTaskNotifications'
import type { ProviderNeutralCommandTaskLifecycleSnapshot } from '@shared/runtime/runtimeCommandTask'
import type { RuntimeTurnCheckpointSnapshot } from '@shared/runtime/long-tasks/runtimeTurnCheckpoint'

export const RUNTIME_TASK_NOTIFICATION_BRIDGE_EVENT = 'hbs:runtime-task-notification'
export const RUNTIME_COMMAND_TASK_BRIDGE_EVENT = 'hbs:runtime-command-task'
export const PROVIDER_NEUTRAL_COMMAND_TASK_BRIDGE_EVENT = 'hbs:provider-neutral-command-task'
export const RUNTIME_CHECKPOINT_BRIDGE_EVENT = 'hbs:runtime-checkpoint'

export type RuntimeCommandTaskBridgeStatus =
  | 'running'
  | 'backgrounded'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'cancelled'

export interface RuntimeCommandTaskBridgeSnapshot {
  taskId: string
  command: string
  workspacePath: string
  sessionId?: string
  origin?: string
  autoResumeEligible?: boolean
  status: RuntimeCommandTaskBridgeStatus
  pid?: number
  startedAt: string
  completedAt?: string
  durationMs: number
  backgrounded: boolean
  exitCode?: number | null
  signal?: string | null
  logPath: string
  outputBytes: number
  maxOutputPreviewBytes?: number
  previewBytes?: number
  previewTruncated?: boolean
  stdoutPreviewTruncated?: boolean
  stderrPreviewTruncated?: boolean
  outputTailPreviewTruncated?: boolean
  producedOutputBytes?: number
  localEvidenceTruncated?: boolean
  outputTruncated?: boolean
  outputLines?: number
  outputTail?: string
  message?: string
  foregroundTimeoutMs: number
  timeoutMs: number
  stallWatchdogMs: number
  maxOutputBytes: number
  lastOutputAt?: string
}

export interface RuntimeCheckpointBridgeUpdate {
  event?: 'snapshot' | 'tombstone'
  checkpoint: RuntimeTurnCheckpointSnapshot
  workspacePath?: string | null
  checkpointPath?: string | null
  historyPath?: string | null
  timestamp?: number
}

export interface ProviderNeutralCommandTaskBridgeUpdate {
  sessionId: string
  workspacePath: string
  task: ProviderNeutralCommandTaskLifecycleSnapshot
  timestamp?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function dispatchRuntimeTaskNotificationBridgeEvent(notification: RuntimeTaskNotification) {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<RuntimeTaskNotification>(RUNTIME_TASK_NOTIFICATION_BRIDGE_EVENT, {
    detail: notification,
  }))
}

export function dispatchRuntimeCommandTaskBridgeEvent(task: RuntimeCommandTaskBridgeSnapshot) {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<RuntimeCommandTaskBridgeSnapshot>(RUNTIME_COMMAND_TASK_BRIDGE_EVENT, {
    detail: task,
  }))
}

export function dispatchProviderNeutralCommandTaskBridgeEvent(
  update: ProviderNeutralCommandTaskBridgeUpdate,
) {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<ProviderNeutralCommandTaskBridgeUpdate>(
    PROVIDER_NEUTRAL_COMMAND_TASK_BRIDGE_EVENT,
    { detail: update },
  ))
}

export function dispatchRuntimeCheckpointBridgeEvent(update: RuntimeCheckpointBridgeUpdate) {
  if (typeof window === 'undefined') return
  window.dispatchEvent(new CustomEvent<RuntimeCheckpointBridgeUpdate>(RUNTIME_CHECKPOINT_BRIDGE_EVENT, {
    detail: update,
  }))
}

export function getRuntimeTaskNotificationBridgeDetail(event: Event): RuntimeTaskNotification | null {
  if (!(event instanceof CustomEvent) || !isRecord(event.detail)) {
    return null
  }
  const detail = event.detail
  return typeof detail.id === 'string'
    && typeof detail.priority === 'string'
    && typeof detail.kind === 'string'
    && typeof detail.createdAt === 'string'
    ? detail as unknown as RuntimeTaskNotification
    : null
}

export function getRuntimeCommandTaskBridgeDetail(event: Event): RuntimeCommandTaskBridgeSnapshot | null {
  if (!(event instanceof CustomEvent) || !isRecord(event.detail)) {
    return null
  }
  const detail = event.detail
  return typeof detail.taskId === 'string'
    && typeof detail.command === 'string'
    && typeof detail.workspacePath === 'string'
    && typeof detail.status === 'string'
    && typeof detail.startedAt === 'string'
    ? detail as unknown as RuntimeCommandTaskBridgeSnapshot
    : null
}

export function getProviderNeutralCommandTaskBridgeDetail(
  event: Event,
): ProviderNeutralCommandTaskBridgeUpdate | null {
  if (
    !(event instanceof CustomEvent)
    || !isRecord(event.detail)
    || !isRecord(event.detail.task)
  ) {
    return null
  }
  return typeof event.detail.sessionId === 'string'
    && typeof event.detail.workspacePath === 'string'
    && typeof event.detail.task.taskId === 'string'
    && typeof event.detail.task.status === 'string'
    ? event.detail as unknown as ProviderNeutralCommandTaskBridgeUpdate
    : null
}

export function getRuntimeCheckpointBridgeDetail(event: Event): RuntimeCheckpointBridgeUpdate | null {
  if (!(event instanceof CustomEvent) || !isRecord(event.detail) || !isRecord(event.detail.checkpoint)) {
    return null
  }
  const checkpoint = event.detail.checkpoint
  return typeof checkpoint.id === 'string'
    && typeof checkpoint.sessionId === 'string'
    && typeof checkpoint.status === 'string'
    ? event.detail as unknown as RuntimeCheckpointBridgeUpdate
    : null
}
