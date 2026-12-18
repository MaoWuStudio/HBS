// SPDX-License-Identifier: MPL-2.0
import type { RuntimeTaskCenterTask } from './runtimeTaskCenterProjection'

export type RuntimeTaskCenterOutputStatus = 'idle' | 'loading' | 'error' | 'ready'
export interface RuntimeTaskCenterOutputState { status: RuntimeTaskCenterOutputStatus; content: string; hasMore: boolean; truncated: boolean; previewOnly: boolean }

/**
 * UI history includes post-restart recovered records (`orphaned_unconfirmed`);
 * excluding them from active UI lists never grants terminal execution authority.
 */
export function isRuntimeTaskPanelActive(task: RuntimeTaskCenterTask): boolean {
  return task.status !== 'orphaned_unconfirmed' && task.section !== 'finished'
}

/** Presentation-independent commands and output supplied by the task controller. */
export interface RuntimeTaskCenterModel {
  tasks: readonly RuntimeTaskCenterTask[]
  outputStateByTaskKey?: Readonly<Record<string, RuntimeTaskCenterOutputState | undefined>>
  onToggleTask: (task: RuntimeTaskCenterTask) => void
  onLoadMore: (task: RuntimeTaskCenterTask) => void
  onCancel: (task: RuntimeTaskCenterTask) => void
  actionKey?: string | null
  busy?: boolean
  confirmClear?: () => boolean | Promise<boolean>
  onClear?: (tasks?: readonly RuntimeTaskCenterTask[]) => void | Promise<void>
  onRemove?: (task: RuntimeTaskCenterTask) => void | Promise<void>
}
