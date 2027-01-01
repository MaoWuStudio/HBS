// SPDX-License-Identifier: MPL-2.0
import type { ComputerUseToolName } from '@shared/computer-use/computerUseTools'
import { createRuntimeRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import type { RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import { isRecord } from './computer-use-utils'
import type { ExecuteComputerUseToolOutput } from './desktop-execution'

/** Only delivery evidence is shared. The caller still owns authorization and target checks. */
export function canRetryAfterElevation({ errorCode, data }: Pick<ExecuteComputerUseToolOutput, 'errorCode' | 'data'>) {
  return errorCode === 'ERR_UIPI_ELEVATION_REQUIRED' && data.delivery === 'not_delivered'
    && (data.completed_steps ?? 0) === 0 && !deliveryFacts(data, false).unsafe
}

export function desktopDispatchFailure(completion: 'rejected' | 'unknown') {
  return completion === 'rejected'
    ? { delivery: 'not_delivered', sideEffectUnknown: false }
    : { delivery: 'delivered_unverified', sideEffectUnknown: true }
}

function deliveryFacts(data: Readonly<Record<string, unknown>>, ok: boolean) {
  // A rejected step says nothing about earlier inputs in the same batch.
  const progress = typeof data.completed_steps === 'number' && data.completed_steps > 0
  const delivered = data.delivery === 'delivered_verified' || data.delivery === 'delivered_unverified'
  const sideEffectUnknown = data.sideEffectUnknown === true || data.delivery === 'unknown'
  const targetStarted = progress || delivered || data.executed === true || (typeof data.targetStarted === 'boolean' ? data.targetStarted : ok)
  return { targetStarted, sideEffectUnknown, unsafe: targetStarted || sideEffectUnknown || data.retry === 'unsafe' }
}

/** Preserve progress if final media delivery or authority revalidation fails.
 * Never forward a retired observation or its image through the error path. */
export function desktopFailureEvidence(response?: ExecuteComputerUseToolOutput) {
  if (!response) return { targetStarted: false }
  const { data, ok } = response
  const { targetStarted, sideEffectUnknown } = deliveryFacts(data, ok)
  return {
    ...(sideEffectUnknown ? { sideEffectUnknown } : { targetStarted }),
    ...(typeof data.delivery === 'string' && { delivery: data.delivery }),
    ...(typeof data.completed_steps === 'number' && { completed_steps: data.completed_steps }),
  }
}

export function desktopDeliveryReceipt(
  toolName: ComputerUseToolName | 'live_watch',
  status: RuntimeCapabilityExecutionResult['status'],
  data: Record<string, unknown>,
  error?: string,
  explicitRetryable?: boolean,
) {
  const ok = status === 'completed'
  const { targetStarted, sideEffectUnknown, unsafe } = deliveryFacts(data, ok)
  const payloadData = { ...data }
  const auditData = sideEffectUnknown ? { sideEffectUnknown, delivery: data.delivery } : { targetStarted }
  if (ok) return { payloadData, auditData }

  if (sideEffectUnknown) {
    payloadData.sideEffectUnknown = true
    delete payloadData.targetStarted
    delete payloadData.executed
  } else {
    payloadData.targetStarted = payloadData.executed = targetStarted
  }
  if (unsafe && data.retry === 'safe') payloadData.retry = 'unsafe'
  const reasonCode = typeof data.error_code === 'string' ? data.error_code
    : typeof data.reasonCode === 'string' ? data.reasonCode : error ?? 'computer_use_tool_failed'
  const hint = explicitRetryable ?? (typeof data.retryable === 'boolean' ? data.retryable : undefined)
  const recoveryPolicy = reasonCode && (status !== 'blocked' || reasonCode === 'ERR_UIPI_ELEVATION_CANCELLED')
    ? buildComputerUseFailureRecoveryPolicy(toolName, reasonCode, payloadData, unsafe, hint)
    : undefined
  if (recoveryPolicy) payloadData.retryable = recoveryPolicy.retryable
  return { payloadData, auditData, recoveryPolicy }
}

function buildComputerUseFailureRecoveryPolicy(
  toolName: ComputerUseToolName | 'live_watch',
  reasonCode: string,
  data: Record<string, unknown>,
  unsafe: boolean,
  explicitRetryable?: boolean,
) {
  const delivery = typeof data.delivery === 'string' ? data.delivery : undefined
  const retrySafety = typeof data.retry === 'string' ? data.retry : undefined
  const deliveredUnverified = delivery === 'delivered_unverified'

  if (reasonCode === 'USER_INTERRUPTED') {
    return createRuntimeRecoveryPolicy({
      code: reasonCode,
      kind: 'tool_precondition_failed',
      scope: 'runtime',
      severity: 'warning',
      retryable: false,
      action: 'observe_desktop_window',
      title: 'Desktop control interrupted',
      summary: 'Desktop control was interrupted.',
      modelInstruction: 'Stop desktop input until the user asks to resume. Re-observe before continuing and never replay an unverified action.',
      userMessage: '已让出桌面控制权，等待你继续。',
      details: { reasonCode, toolName },
    })
  }

  if (deliveredUnverified && reasonCode !== 'computer_use_stopped_by_user' && reasonCode !== 'computer_use_cancelled_in_flight') {
    return createRuntimeRecoveryPolicy({
      code: reasonCode,
      kind: 'tool_precondition_failed',
      scope: 'runtime',
      severity: 'warning',
      retryable: false,
      action: 'observe_desktop_window',
      title: 'Desktop action outcome requires observation',
      summary: 'Input may already have reached the window before completion could be verified.',
      modelInstruction: 'Do not replay this action blindly (delivery=delivered_unverified). Call observe to inspect the live window state before issuing any distinct follow-up action.',
      userMessage: '桌面操作结果待确认，需先重新观察窗口状态。',
      details: { reasonCode, toolName, delivery },
    })
  }

  if (reasonCode === 'ERR_FOCUS_DENIED') {
    return createRuntimeRecoveryPolicy({
      code: reasonCode,
      kind: 'tool_precondition_failed',
      scope: 'runtime',
      severity: 'warning',
      retryable: false,
      action: 'stop_desktop_action',
      title: 'Target window needs foreground focus',
      summary: 'The desktop did not allow the target window to become active.',
      modelInstruction: 'Do not repeat focus or pointer input. Ask the user to activate the target window, then observe it again before continuing.',
      userMessage: '系统未允许切换到目标窗口。请将目标窗口切到前台，再继续操作。',
      details: { reasonCode, toolName },
    })
  }

  if (reasonCode === 'ERR_UIPI_ELEVATION_CANCELLED') {
    return createRuntimeRecoveryPolicy({
      code: reasonCode,
      kind: 'tool_precondition_failed',
      scope: 'runtime',
      severity: 'blocked',
      retryable: false,
      action: 'stop_desktop_action',
      title: 'Windows UAC elevation declined',
      summary: 'The user cancelled the Windows UAC elevation prompt.',
      modelInstruction: 'The user declined Windows UAC elevation for this Administrator window. Do not retry controlling it automatically; respect the user’s choice and continue with read-only observation or non-desktop tools if helpful.',
      userMessage: '已取消 Windows UAC 管理员权限授权，未对该窗口执行操控。',
      details: { reasonCode, toolName },
    })
  }

  if (reasonCode === 'ERR_UIPI_ELEVATION_REQUIRED') {
    const rawMessage = typeof data.message === 'string' && !data.message.startsWith('Failed to ')
      ? data.message
      : 'Target window runs at higher integrity (Administrator); Windows UIPI blocks focus and input injection from a standard-user HBS process.'
    return createRuntimeRecoveryPolicy({
      code: reasonCode,
      kind: 'tool_precondition_failed',
      scope: 'runtime',
      severity: 'blocked',
      retryable: false,
      action: 'stop_desktop_action',
      title: 'Target window runs as Administrator (Windows UIPI)',
      summary: rawMessage,
      modelInstruction: 'Do not ask the user to manually bring the window to the foreground or check screen-recording/accessibility settings—manual focus cannot bypass Windows UIPI. Explain clearly that the target application is running with Administrator privileges while HBS runs as a standard user, so HBS can view the screen but Windows UIPI blocks focus and input control across privilege levels.',
      userMessage: '目标窗口以管理员权限运行，受 Windows 用户界面特权隔离（UIPI）限制，普通权限下的鸿宝书只能查看画面，无法聚焦或操控该窗口。',
      details: { reasonCode, toolName },
    })
  }

  if (
    reasonCode === 'ERR_STALE_REF'
    || reasonCode === 'ERR_OCCLUDED'
    || reasonCode === 'ERR_WINDOW_MINIMIZED'
    || reasonCode === 'ERR_WINDOW_NOT_FOUND'
  ) {
    return createRuntimeRecoveryPolicy({
      code: reasonCode,
      kind: 'tool_precondition_failed',
      scope: 'runtime',
      severity: 'warning',
      retryable: !unsafe && explicitRetryable !== false,
      action: 'observe_desktop_window',
      title: 'Desktop target requires fresh observation',
      summary: typeof data.message === 'string' ? data.message : 'The target window or element state changed.',
      modelInstruction: unsafe
        ? 'Do not replay this sequence. Check completed_steps and observe the current state before considering only the remaining work.'
        : reasonCode === 'ERR_WINDOW_MINIMIZED'
        ? 'The target window is minimized. Call window_manage with op="restore", then observe before retrying.'
        : reasonCode === 'ERR_OCCLUDED'
          ? 'The target point is occluded by another window. Call window_manage with op="focus" on the intended window, then observe before retrying.'
          : reasonCode === 'ERR_STALE_REF' && isRecord(data.post_observation)
            ? 'No input was delivered because the element ref was stale. Use the fresh snapshot_id and @snapshot_id:seq refs already attached in post_observation directly instead of calling observe again.'
            : 'Use current same-turn window evidence identified in this receipt if available. Otherwise observe again. Check progress and relocate the target before retrying. Never replay points by just changing IDs.',
      userMessage: '目标窗口状态已变化，重新观察窗口后可继续。',
      details: { reasonCode, toolName },
    })
  }

  const retryable = !unsafe && (explicitRetryable ?? retrySafety === 'safe') && ![
    'computer_use_stopped_by_user',
    'ERR_HOST_WINDOW_PROTECTED',
    'ERR_UIPI_ELEVATION_REQUIRED',
    'ERR_SECURE_DESKTOP_BLOCKED',
  ].includes(reasonCode)

  return createRuntimeRecoveryPolicy({
    code: reasonCode,
    kind: 'tool_precondition_failed',
    scope: 'runtime',
    severity: reasonCode === 'computer_use_stopped_by_user' || reasonCode === 'ERR_HOST_WINDOW_PROTECTED'
      ? 'blocked'
      : 'warning',
    retryable,
    action: retryable ? 'observe_desktop_window' : 'stop_desktop_action',
    title: reasonCode === 'ERR_HOST_WINDOW_PROTECTED'
      ? 'HBS host window is protected'
      : 'Desktop tool call did not complete',
    summary: typeof data.message === 'string'
      ? data.message
      : typeof data.error === 'string'
        ? data.error
        : reasonCode,
    modelInstruction: reasonCode === 'ERR_HOST_WINDOW_PROTECTED'
      ? 'HBS workbench windows are protected from self-inspection and self-input. Target the external desktop application window instead.'
      : retryable
        ? 'Inspect the returned error_code and message, correct the arguments or re-observe the target window, then retry if appropriate.'
        : 'Do not retry this desktop action automatically. Report the constraint to the user or continue with non-desktop tools.',
    userMessage: typeof data.message === 'string' ? data.message : reasonCode,
    details: { reasonCode, toolName },
  })
}
