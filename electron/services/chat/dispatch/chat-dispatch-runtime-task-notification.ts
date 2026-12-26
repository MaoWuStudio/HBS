// SPDX-License-Identifier: MPL-2.0
import {
  claimRuntimeTaskNotification,
  drainRuntimeTaskNotifications,
  formatRuntimeTaskNotificationsForSystemPrompt,
  listRuntimeTaskNotifications,
  runtimeTaskNotificationClaimMatchesScope,
  type RuntimeTaskNotificationClaim,
  type RuntimeTaskNotificationReservationInput,
} from '../../tools/runtime-command/runtime-task-notification-queue'
import {
  acknowledgeHbsHarnessRuntimeTaskNotificationContext,
  isHbsHarnessRuntimeTaskNotificationContextActive,
  reserveHbsHarnessRuntimeTaskNotificationContext,
  rollbackHbsHarnessRuntimeTaskNotificationContext,
} from '../../harness/tool-bindings/runtime-task-notification-context'
import type { HarnessExternalContext } from '@hongbaoshu/harness-core'

export type PreparedChatDispatchRuntimeTaskNotification = Readonly<{
  status: 'ready'
  legacyPrompt?: string
  coreReservationInput?: RuntimeTaskNotificationReservationInput
}> | Readonly<{
  status: 'claim_rejected' | 'core_route_unsupported'
}>

export interface ChatDispatchRuntimeTaskNotificationContextLease {
  readonly context: readonly HarnessExternalContext[]
  verifyBeforeAnswerSample(): void
  commitFirstAnswerSample(): void
  acceptFirstAnswerSample(): void
  rollback(): void
}

export function acquireChatDispatchRuntimeTaskNotificationContext(
  input: RuntimeTaskNotificationReservationInput | undefined,
): Readonly<ChatDispatchRuntimeTaskNotificationContextLease> | undefined {
  if (!input) return undefined
  const reservation = reserveHbsHarnessRuntimeTaskNotificationContext(input)
  if (!reservation) return undefined
  let acknowledged = false
  const commit = () => {
    if (acknowledged) return
    const accepted = acknowledgeHbsHarnessRuntimeTaskNotificationContext(reservation)
    if (accepted !== reservation.lease.notificationIds.length) {
      throw new Error('runtime_task_notification_context_acknowledgement_failed')
    }
    acknowledged = true
  }
  return Object.freeze({
    context: reservation.context,
    verifyBeforeAnswerSample() {
      if (acknowledged) return
      if (!isHbsHarnessRuntimeTaskNotificationContextActive(reservation)) {
        throw new Error('runtime_task_notification_context_acknowledgement_failed')
      }
    },
    commitFirstAnswerSample: commit,
    acceptFirstAnswerSample: commit,
    rollback() {
      if (!acknowledged) rollbackHbsHarnessRuntimeTaskNotificationContext(reservation)
    },
  })
}

/**
 * Keeps the compatibility prompt mutation and the Core external-context path
 * mutually exclusive. Core notifications remain queued until the exact answer
 * model request observes positive upstream acceptance of their reserved snapshot.
 */
export function prepareChatDispatchRuntimeTaskNotification(input: Readonly<{
  sessionId: string
  workspacePath?: string
  runtimeTaskNotificationClaim?: RuntimeTaskNotificationClaim
  hasCanonicalUserTurn: boolean
  goalSources?: ReadonlySet<string>
  continuation: boolean
  coreRequired: boolean
  runtimeTaskContinuation?: Readonly<{ notificationId: string; workspacePath: string }>
  runtimeAuthorityGeneration?: number
  isNotificationSourceReachable?: (notification: { readonly data?: Record<string, unknown> }) => boolean
  signal?: AbortSignal
  selectLegacyWriterForProductMutation(): 'selected' | 'core_route_unsupported'
}>): PreparedChatDispatchRuntimeTaskNotification {
  const sourceReachable = input.isNotificationSourceReachable ?? (() => true)
  const predicateOption = input.isNotificationSourceReachable
    ? { predicate: input.isNotificationSourceReachable }
    : {}
  if (input.runtimeTaskContinuation) {
    const continuation = input.runtimeTaskContinuation
    const notification = listRuntimeTaskNotifications().find(item => item.id === continuation.notificationId)
    if (!input.coreRequired || input.continuation || input.runtimeTaskNotificationClaim
        || !notification || notification.origin !== 'agent' || notification.autoResumeEligible !== true
        || notification.data?.runtimeAuthorityGeneration !== input.runtimeAuthorityGeneration
        || !sourceReachable(notification)
        || !runtimeTaskNotificationClaimMatchesScope({
          sessionId: input.sessionId, workspacePath: continuation.workspacePath,
        }, { sessionId: input.sessionId, workspacePath: input.workspacePath })
        || !runtimeTaskNotificationClaimMatchesScope({
          sessionId: input.sessionId, workspacePath: continuation.workspacePath,
        }, notification)) return Object.freeze({ status: 'claim_rejected' })
    return Object.freeze({
      status: 'ready',
      coreReservationInput: Object.freeze({
        sessionId: input.sessionId,
        workspacePath: continuation.workspacePath,
        notificationIds: Object.freeze([notification.id]),
        ...predicateOption,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      }),
    })
  }
  const claim = input.runtimeTaskNotificationClaim
  if (claim) {
    if (
      input.hasCanonicalUserTurn
      || input.continuation
      || !runtimeTaskNotificationClaimMatchesScope(claim, {
        sessionId: input.sessionId,
        workspacePath: input.workspacePath,
      })
    ) return Object.freeze({ status: 'claim_rejected' })
    const notificationExists = listRuntimeTaskNotifications().some((notification) => (
      notification.id === claim.notificationId
      && runtimeTaskNotificationClaimMatchesScope(claim, notification)
      && sourceReachable(notification)
    ))
    if (!notificationExists) return Object.freeze({ status: 'claim_rejected' })
    if (input.selectLegacyWriterForProductMutation() === 'core_route_unsupported') {
      return Object.freeze({ status: 'core_route_unsupported' })
    }
    const claimedNotification = claimRuntimeTaskNotification(claim)
    if (!claimedNotification) return Object.freeze({ status: 'claim_rejected' })
    return Object.freeze({
      status: 'ready',
      legacyPrompt: formatRuntimeTaskNotificationsForSystemPrompt([claimedNotification]),
    })
  }

  const sources = !input.hasCanonicalUserTurn && input.coreRequired ? input.goalSources : undefined
  if (!input.hasCanonicalUserTurn && !sources?.size) return Object.freeze({ status: 'ready' })
  if (input.coreRequired) {
    const workspacePath = input.workspacePath?.trim()
    return Object.freeze({
      status: 'ready',
      ...(workspacePath
        ? {
            coreReservationInput: Object.freeze({
              sessionId: input.sessionId,
              workspacePath,
              ...(sources ? { predicate: (notification: { readonly data?: Record<string, unknown> }) => {
                const id = notification.data?.sourceTurnId
                return typeof id === 'string' && sources.has(id)
                  && notification.data?.runtimeAuthorityGeneration === input.runtimeAuthorityGeneration
                  && sourceReachable(notification)
              } } : predicateOption),
              ...(input.signal === undefined ? {} : { signal: input.signal }),
            }),
          }
        : {}),
    })
  }

  const notificationScope = {
    sessionId: input.sessionId,
    workspacePath: input.workspacePath,
    ...predicateOption,
  }
  const hasDrainableNotification = listRuntimeTaskNotifications(notificationScope)
    .some((notification) => notification.priority !== 'later' && sourceReachable(notification))
  if (!hasDrainableNotification) return Object.freeze({ status: 'ready' })
  if (input.selectLegacyWriterForProductMutation() === 'core_route_unsupported') {
    return Object.freeze({ status: 'core_route_unsupported' })
  }
  return Object.freeze({
    status: 'ready',
    legacyPrompt: formatRuntimeTaskNotificationsForSystemPrompt(
      drainRuntimeTaskNotifications(notificationScope),
    ),
  })
}
