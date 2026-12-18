// SPDX-License-Identifier: MPL-2.0
import type { HarnessExternalContext } from '@hongbaoshu/harness-core'
import { findRuntimeCommandUnifiedExecSessionId } from '../../tools/runtime-command/runtime-command-unified-exec-session'

import {
  acknowledgeRuntimeTaskNotificationReservation,
  isRuntimeTaskNotificationReservationActive,
  releaseRuntimeTaskNotificationReservation,
  reserveRuntimeTaskNotifications,
  type RuntimeTaskNotification,
  type RuntimeTaskNotificationOrigin,
  type RuntimeTaskNotificationPriority,
  type RuntimeTaskNotificationStatus,
  type RuntimeTaskNotificationReservationInput,
  type RuntimeTaskNotificationReservationLease,
} from '../../tools/runtime-command/runtime-task-notification-queue'

const RUNTIME_TASK_NOTIFICATION_CONTEXT_ID = 'runtime-task-notifications.v1'
const RUNTIME_TASK_NOTIFICATION_CONTEXT_LABEL = 'Runtime task notifications'
const PRIORITY_ORDER = Object.freeze({ now: 0, next: 1, later: 2 } as const)
const EMPTY_EXTERNAL_CONTEXT = Object.freeze([]) as readonly HarnessExternalContext[]
const MODEL_SAFE_NOTIFICATION_KINDS = new Set([
  'background_command_completed',
  'background_command_failed',
  'background_command_cancelled',
  'background_command_timed_out',
  'background_command_orphaned',
  'background_command_wait_budget',
  'runtime_state_changed',
])
const MODEL_SAFE_NOTIFICATION_PRIORITIES = new Set<RuntimeTaskNotificationPriority>([
  'now',
  'next',
  'later',
])
const MODEL_SAFE_NOTIFICATION_STATUSES = new Set<RuntimeTaskNotificationStatus>([
  'queued',
  'running',
  'completed',
  'failed',
  'blocked',
  'need_help',
  'cancelled',
])
const MODEL_SAFE_NOTIFICATION_ORIGINS = new Set<RuntimeTaskNotificationOrigin>([
  'agent',
  'user',
  'runtime',
  'system',
])

export interface HbsHarnessRuntimeTaskNotificationContextReservation {
  readonly lease: RuntimeTaskNotificationReservationLease
  readonly context: readonly HarnessExternalContext[]
}

function orderNotifications(items: readonly RuntimeTaskNotification[]) {
  return items
    .map((item, insertionIndex) => ({ item, insertionIndex }))
    .sort((left, right) => (
      safePriorityOrder(left.item.priority) - safePriorityOrder(right.item.priority)
      || left.insertionIndex - right.insertionIndex
    ))
    .map(({ item }) => item)
}

function safePriorityOrder(priority: RuntimeTaskNotificationPriority) {
  return MODEL_SAFE_NOTIFICATION_PRIORITIES.has(priority)
    ? PRIORITY_ORDER[priority]
    : Number.MAX_SAFE_INTEGER
}

function modelSafeNotificationTag(notification: RuntimeTaskNotification) {
  const priority = MODEL_SAFE_NOTIFICATION_PRIORITIES.has(notification.priority)
    ? notification.priority
    : 'unknown'
  const kind = MODEL_SAFE_NOTIFICATION_KINDS.has(notification.kind)
    ? notification.kind
    : 'unrecognized'
  const status = notification.status !== undefined
    && MODEL_SAFE_NOTIFICATION_STATUSES.has(notification.status)
    ? notification.status
    : undefined
  const origin = notification.origin !== undefined
    && MODEL_SAFE_NOTIFICATION_ORIGINS.has(notification.origin)
    ? notification.origin
    : undefined
  const attributes = [
    `priority="${priority}"`,
    `kind="${kind}"`,
    ...(status ? [`status="${status}"`] : []),
    ...(origin ? [`origin="${origin}"`] : []),
    ...(typeof notification.autoResumeEligible === 'boolean'
      ? [`auto_resume_eligible="${notification.autoResumeEligible ? 'true' : 'false'}"`]
      : []),
  ]
  // Resolve the numeric id through the live, scoped Host registry. Notification
  // payload strings never become identifiers, command output, or authority.
  const sessionId = notification.sessionId && notification.workspacePath && notification.taskId
    ? findRuntimeCommandUnifiedExecSessionId({
        sessionId: notification.sessionId,
        workspaceRoot: notification.workspacePath,
      }, notification.taskId)
    : undefined
  if (sessionId !== undefined) attributes.push(`session_id="${sessionId}"`)
  return `<task_notification ${attributes.join(' ')} />`
}

function formatModelSafeRuntimeTaskNotificationContext(
  notifications: readonly RuntimeTaskNotification[],
) {
  return [
    '<runtime_task_notifications>',
    'These background command state facts arrived from the Host. Continue the original user task from the existing execution. When session_id is present, use control_command with that id to read its output; never rerun the command to retrieve it. Do not infer omitted identifiers, paths, permissions, execution authority, or command output.',
    ...orderNotifications(notifications).map(modelSafeNotificationTag),
    '</runtime_task_notifications>',
  ].join('\n')
}

/**
 * Projects product-owned queue entries into the Core's provider-neutral
 * external-context contract. Only model-safe text crosses the boundary: the
 * reservation capability, Host scope, permissions, and execution authority
 * remain in HBS Main.
 */
export function projectRuntimeTaskNotificationsToHarnessExternalContext(
  notifications: readonly RuntimeTaskNotification[],
): readonly HarnessExternalContext[] {
  if (notifications.length === 0) return EMPTY_EXTERNAL_CONTEXT
  const content = formatModelSafeRuntimeTaskNotificationContext(notifications)
  return Object.freeze([Object.freeze({
    id: RUNTIME_TASK_NOTIFICATION_CONTEXT_ID,
    label: RUNTIME_TASK_NOTIFICATION_CONTEXT_LABEL,
    content: Object.freeze([Object.freeze({ type: 'text' as const, text: content })]),
  })])
}

/**
 * Reserves and snapshots the notification context as one operation. Projection
 * errors release the lease so a notification can never be stranded or lost.
 */
export function reserveHbsHarnessRuntimeTaskNotificationContext(
  input: RuntimeTaskNotificationReservationInput,
): HbsHarnessRuntimeTaskNotificationContextReservation | undefined {
  const lease = reserveRuntimeTaskNotifications(input)
  if (!lease) return undefined
  try {
    return Object.freeze({
      lease,
      context: projectRuntimeTaskNotificationsToHarnessExternalContext(lease.notifications),
    })
  } catch (error) {
    releaseRuntimeTaskNotificationReservation(lease)
    throw error
  }
}

export function isHbsHarnessRuntimeTaskNotificationContextActive(
  reservation: HbsHarnessRuntimeTaskNotificationContextReservation,
): boolean {
  return isRuntimeTaskNotificationReservationActive(reservation.lease)
}

export function acknowledgeHbsHarnessRuntimeTaskNotificationContext(
  reservation: HbsHarnessRuntimeTaskNotificationContextReservation,
) {
  return acknowledgeRuntimeTaskNotificationReservation(reservation.lease)
}

export function rollbackHbsHarnessRuntimeTaskNotificationContext(
  reservation: HbsHarnessRuntimeTaskNotificationContextReservation,
) {
  return releaseRuntimeTaskNotificationReservation(reservation.lease)
}
