// SPDX-License-Identifier: MPL-2.0
import type { CoreWakeState } from '../../persistence/database/hbs-harness-storage'
import { isJsonObject, type JsonValue } from '@hongbaoshu/harness-core'
import { CHAT_CALLER_TOOL_SELECTION_METADATA_KEY } from '../../persistence/database/hbs-harness-core-presentation'
import {
  listRuntimeTaskNotifications,
  runtimeTaskNotificationClaimMatchesScope,
  subscribeRuntimeTaskNotifications,
  type RuntimeTaskNotification,
} from '../../tools/runtime-command/runtime-task-notification-queue'

export { CHAT_CALLER_TOOL_SELECTION_METADATA_KEY }

/** A caller selection is not the previous turn's executable or model-visible projection. */
function readCallerToolSelection(value: JsonValue | undefined): Readonly<{ allowedTools?: readonly string[] }> | undefined {
  if (value === undefined) return undefined
  if (!isJsonObject(value) || (value.allowedTools !== undefined
    && (!Array.isArray(value.allowedTools) || value.allowedTools.some(name => typeof name !== 'string')))) {
    throw new Error('background_command_caller_tool_selection_invalid')
  }
  return value.allowedTools === undefined ? {} : { allowedTools: [...value.allowedTools as string[]] }
}

export interface BackgroundCommandResumeRequest {
  readonly sessionId: string
  readonly userMessageId: string
  readonly fromTurnId: string
  readonly notificationId: string
  readonly workspacePath: string
  readonly toolSelection?: Readonly<{ allowedTools?: readonly string[] }>
}

/** Completion events wake an idle conversation; user dispatches always go first. */
export function createChatBackgroundCommandResumeController(dependencies: Readonly<{
  isBusy(sessionId: string): boolean
  readState(sessionId: string): Readonly<{
    snapshot: CoreWakeState | null
    workspacePath?: string
    runtimeAuthorityGeneration: number
    stopEpoch?: number
  }>
  dispatch(request: BackgroundCommandResumeRequest): Promise<unknown>
  canResume?(sessionId: string, sourceTurnId: string): boolean
  hasLiveComposerDraft?(sessionId: string): boolean
  allowCrossUserTurnResume?: boolean
  onError(error: unknown): void
}>) {
  const inFlight = new Set<string>()
  const attempted = new WeakSet<RuntimeTaskNotification>()
  let disposed = false
  const isTransientSessionBusyRejection = (value: unknown): boolean => (
    value !== null
    && typeof value === 'object'
    && (value as Record<string, unknown>).ok === false
    && (value as Record<string, unknown>).errorCode === 'chat_session_dispatch_in_progress'
  )

  function wake(sessionId: string): void {
    if (disposed || inFlight.has(sessionId) || dependencies.isBusy(sessionId)) return
    try {
      if (dependencies.hasLiveComposerDraft?.(sessionId) === true) return
      const notifications = listRuntimeTaskNotifications({ sessionId }).filter(item => (
        item.origin === 'agent' && item.autoResumeEligible === true
        && !attempted.has(item) && item.workspacePath
        && ['background_command_completed', 'background_command_failed', 'background_command_timed_out'].includes(item.kind)
      ))
      if (!notifications.length) return
      const state = dependencies.readState(sessionId)
      const snapshot = state.snapshot
      const latest = snapshot?.turns.at(-1)
      if (!snapshot || !latest || latest.status !== 'completed' || latest.outcome !== undefined
          || snapshot.messages.at(-1)?.id !== latest.outputMessageIds.at(-1)
          || !state.workspacePath) return
      const stopEpoch = state.stopEpoch ?? 0
      for (const notification of notifications) {
        const sourceWakeEpoch = typeof notification.data?.sourceWakeEpoch === 'number'
          ? notification.data.sourceWakeEpoch
          : 0
        if (!runtimeTaskNotificationClaimMatchesScope({ sessionId, workspacePath: state.workspacePath }, notification)
            || notification.data?.runtimeAuthorityGeneration !== state.runtimeAuthorityGeneration
            || sourceWakeEpoch < stopEpoch) continue
        const source = snapshot.turns.find(turn => turn.id === notification.data?.sourceTurnId)
        if (!source || source.status !== 'completed' || source.outcome !== undefined) continue
        if (!dependencies.allowCrossUserTurnResume && source.inputMessageId !== latest.inputMessageId) continue
        if (!snapshot.messages.some(message => message.id === source.inputMessageId && message.role === 'user')) continue
        if (dependencies.canResume?.(sessionId, source.id) === false) continue
        const targetInputId = dependencies.allowCrossUserTurnResume ? latest.inputMessageId : source.inputMessageId
        const userMessage = snapshot.messages.find(message => message.id === targetInputId)
        if (userMessage?.role !== 'user' || dependencies.isBusy(sessionId)) return
        const toolSelection = readCallerToolSelection(latest.assistantMetadata?.[CHAT_CALLER_TOOL_SELECTION_METADATA_KEY])
        attempted.add(notification)
        inFlight.add(sessionId)
        const request = {
          sessionId,
          userMessageId: userMessage.id,
          fromTurnId: latest.id,
          notificationId: notification.id,
          workspacePath: state.workspacePath,
          ...(toolSelection ? { toolSelection } : {}),
        }
        void (async () => {
          let retryOnIdle = false
          try {
            const result = await dependencies.dispatch(request)
            if (isTransientSessionBusyRejection(result)) {
              attempted.delete(notification)
              retryOnIdle = true
            }
          }
          catch (error) { dependencies.onError(error) }
          finally {
            inFlight.delete(sessionId)
            if (!retryOnIdle) {
              queueMicrotask(() => wake(sessionId))
            }
          }
        })()
        return
      }
    } catch (error) {
      dependencies.onError(error)
    }
  }

  const unsubscribe = subscribeRuntimeTaskNotifications(notification => {
    if (notification.sessionId) queueMicrotask(() => wake(notification.sessionId!))
  })
  return Object.freeze({
    wake,
    dispose() { disposed = true; unsubscribe() },
  })
}
