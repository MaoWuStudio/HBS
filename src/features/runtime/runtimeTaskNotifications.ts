// SPDX-License-Identifier: MPL-2.0
export type RuntimeTaskNotificationPriority = 'now' | 'next' | 'later'
export type RuntimeTaskNotificationStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'failed'
  | 'blocked'
  | 'need_help'
  | 'cancelled'
export type RuntimeTaskNotificationOrigin = 'agent' | 'user' | 'runtime' | 'system'

export interface RuntimeTaskNotification {
  id: string
  priority: RuntimeTaskNotificationPriority
  kind: string
  taskId?: string
  sessionId?: string
  workspacePath?: string | null
  origin?: RuntimeTaskNotificationOrigin
  title?: string
  status?: RuntimeTaskNotificationStatus
  message?: string
  data?: Record<string, unknown>
  createdAt: string
}

export const RUNTIME_TASK_WAIT_BUDGET_NOTIFICATION_KIND = 'background_command_wait_budget'

export function isRuntimeTaskAgentMaintenanceNotification(item: RuntimeTaskNotification) {
  return item.kind === RUNTIME_TASK_WAIT_BUDGET_NOTIFICATION_KIND
}

export function shouldShowRuntimeTaskNotificationInChat(
  item: RuntimeTaskNotification,
  currentSessionId: string | null,
) {
  if (!currentSessionId || item.sessionId !== currentSessionId || item.priority === 'later') {
    return false
  }
  if (isRuntimeTaskAgentMaintenanceNotification(item)) {
    return false
  }
  return item.status === 'failed'
    || item.status === 'blocked'
    || item.status === 'need_help'
}
