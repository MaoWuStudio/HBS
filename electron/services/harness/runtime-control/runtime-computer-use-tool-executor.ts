// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { isComputerUseToolName, type ComputerUseToolName } from '@shared/computer-use/computerUseTools'
import type {
  RuntimeCapabilityExecutionRequest,
  RuntimeCapabilityExecutionResult,
} from '@shared/runtime/runtimeCapabilityExecution'
import { createRuntimeRecoveryPolicy } from '@shared/runtime/recoveryPolicy'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import {
  approveComputerUseAction,
  canRememberComputerUseTargetWindow,
  isProtectedDesktopTarget,
  ComputerUseActionApprovalError,
  computerUseActionEvidence,
} from '../../computer-use/computer-use-action-approval'
import { ensureComputerUsePlugin } from '../../computer-use/computer-use-plugin'
import {
  canonicalizeWindowId,
  ComputerUseServiceError,
  getComputerUseService,
} from '../../computer-use/computer-use-service'
import { desktopControllerIdentity } from '../../computer-use/desktop-controller-identity'
import { getSessionMetadata } from '../../persistence/database/app-database'
import { isCurrentMainWorkspaceToolExecutionContext } from '../../sandbox/execution-context/tool-execution-context'
import { consumeHbsBaselineToolExecutionGrant } from '../../tools/permissions/baseline-tool-execution-grant'
import { rememberSessionDesktopWindow } from '../../tools/permissions/session-out-of-bounds-grants'
import { revalidateHbsTurnPermissionStateFilesystem } from '../../tools/permissions/turn-permission-state'
import type { RuntimeCapabilityExecutionOptions } from './runtime-capability-executor'

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readSessionApiProvider(sessionId: string): string | undefined {
  try {
    const meta = getSessionMetadata(sessionId)
    if (!meta) return undefined
    if (isRecord(meta.agentConfig) && typeof meta.agentConfig.apiProvider === 'string' && meta.agentConfig.apiProvider.trim()) {
      return meta.agentConfig.apiProvider.trim()
    }
    if (typeof meta.apiProvider === 'string' && meta.apiProvider.trim()) {
      return meta.apiProvider.trim()
    }
  } catch {
    // Session metadata lookup is optional for vision budget hints.
  }
  return undefined
}

function buildComputerUseFailureRecoveryPolicy(
  toolName: ComputerUseToolName,
  reasonCode: string,
  data: Record<string, unknown>,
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
      title: 'Desktop action interrupted by user input',
      summary: 'Human mouse movement or Escape interrupted desktop control.',
      modelInstruction: 'Human input preempted this desktop action. Do not replay the interrupted action automatically; run observe if you need to inspect current state or ask the user before continuing.',
      userMessage: '检测到人工鼠标或 Esc 操作，已立即让出桌面控制权。',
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
      retryable: true,
      action: 'observe_desktop_window',
      title: 'Desktop target requires fresh observation',
      summary: typeof data.message === 'string' ? data.message : 'The target window or element state changed before delivery.',
      modelInstruction: reasonCode === 'ERR_WINDOW_MINIMIZED'
        ? 'The target window is minimized. Call window_manage with op="restore", then observe before retrying.'
        : reasonCode === 'ERR_OCCLUDED'
          ? 'The target point is occluded by another window. Call window_manage with op="focus" on the intended window, then observe before retrying.'
          : reasonCode === 'ERR_STALE_REF' && isRecord(data.post_observation)
            ? 'No input was delivered because the element ref was stale. Use the fresh snapshot_id and @snapshot_id:seq refs already attached in post_observation directly instead of calling observe again.'
            : 'No input was delivered because the element ref or window handle is stale. Run window_manage or observe to obtain fresh handles and refs.',
      userMessage: '目标窗口状态已变化，重新观察窗口后可继续。',
      details: { reasonCode, toolName },
    })
  }

  const retryable = explicitRetryable
    ?? (retrySafety === 'safe' && ![
      'computer_use_stopped_by_user',
      'ERR_HOST_WINDOW_PROTECTED',
      'ERR_UIPI_ELEVATION_REQUIRED',
      'ERR_SECURE_DESKTOP_BLOCKED',
    ].includes(reasonCode))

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

export async function executeHostComputerUseTool(
  request: RuntimeCapabilityExecutionRequest,
  options: RuntimeCapabilityExecutionOptions,
): Promise<RuntimeCapabilityExecutionResult> {
  const startedAt = new Date().toISOString()
  const rawName = request.capability.name
  if (!isComputerUseToolName(rawName)) {
    const completedAt = new Date().toISOString()
    return {
      ok: false,
      status: 'unsupported',
      capabilityId: request.capability.id,
      capabilityName: rawName,
      startedAt,
      completedAt,
      durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
      output: {
        ok: false,
        toolName: rawName,
        data: { reasonCode: 'computer_use_tool_unknown', targetStarted: false },
      },
      error: 'computer_use_tool_unknown',
      dispatch: { target: 'unsupported', handler: 'host-computer-use-tool', command: rawName },
      auditEvents: [],
    }
  }

  const toolName: ComputerUseToolName = rawName
  const settle = (
    status: RuntimeCapabilityExecutionResult['status'],
    data: Record<string, unknown>,
    error?: string,
    explicitRetryable?: boolean,
  ): RuntimeCapabilityExecutionResult => {
    const completedAt = new Date().toISOString()
    const ok = status === 'completed'
    const reasonCode = !ok
      ? (typeof data.error_code === 'string'
          ? data.error_code
          : typeof data.reasonCode === 'string'
            ? data.reasonCode
            : error ?? 'computer_use_tool_failed')
      : undefined
    const targetStarted = typeof data.targetStarted === 'boolean'
      ? data.targetStarted
      : ok
        ? true
        : data.delivery === 'delivered_unverified' || data.delivery === 'delivered_verified'

    const sideEffectUnknown = data.sideEffectUnknown === true
    const payloadData: Record<string, unknown> = {
      ...data,
      ...(!ok && !sideEffectUnknown ? { targetStarted, executed: targetStarted } : {}),
    }

    const recoveryPolicy = !ok && reasonCode && status !== 'blocked'
      ? buildComputerUseFailureRecoveryPolicy(toolName, reasonCode, payloadData, explicitRetryable)
      : undefined
    if (!ok && recoveryPolicy && typeof payloadData.retryable !== 'boolean') {
      payloadData.retryable = recoveryPolicy.retryable
    }

    return {
      ok,
      status,
      capabilityId: request.capability.id,
      capabilityName: toolName,
      startedAt,
      completedAt,
      durationMs: Math.max(0, Date.parse(completedAt) - Date.parse(startedAt)),
      output: {
        ok,
        toolName,
        data: payloadData,
      },
      ...(error ? { error } : {}),
      ...(recoveryPolicy ? { recoveryPolicy } : {}),
      dispatch: {
        target: 'runtime-host',
        handler: 'host-computer-use-tool',
        command: toolName,
      },
      auditEvents: [{
        id: `computer-use-tool-${randomUUID()}`,
        capabilityId: request.capability.id,
        capabilityName: toolName,
        phase: ok ? 'tool.completed' : status === 'blocked' ? 'gate.blocked' : 'tool.failed',
        severity: ok ? 'info' : 'warn',
        timestamp: completedAt,
        ...(error ? { reason: error } : {}),
        data: sideEffectUnknown ? { sideEffectUnknown, delivery: data.delivery } : { targetStarted },
      }],
    }
  }

  const permissionState = options.permissionState
  const context = options.executionContext
  const canonical = createBuiltinCapability(toolName)
  if (
    !permissionState
    || !context
    || !options.baselineGrant
    || !options.providerToolCallIdentity
    || request.capability.id !== canonical.id
    || request.capability.kind !== 'builtin.tool'
    || !request.capability.enabled
    || !request.capability.mounted
    || !request.capability.audit.executable
    || !isCurrentMainWorkspaceToolExecutionContext(context)
    || !revalidateHbsTurnPermissionStateFilesystem(permissionState)
    || context.sessionId !== request.sessionId
    || permissionState.sessionId !== request.sessionId
    || context.workspaceId !== permissionState.workspaceId
    || !consumeHbsBaselineToolExecutionGrant({
      grant: options.baselineGrant,
      permissionState,
      providerToolCallIdentity: options.providerToolCallIdentity,
      capabilityId: request.capability.id,
      args: request.args,
    })
  ) {
    return settle(
      'blocked',
      { reasonCode: 'computer_use_tool_authority_unavailable', targetStarted: false },
      'computer_use_tool_authority_unavailable',
      false,
    )
  }

  const sessionId = permissionState.sessionId
  const assertCurrent = () => {
    options.signal?.throwIfAborted()
    if (
      !isCurrentMainWorkspaceToolExecutionContext(context)
      || !revalidateHbsTurnPermissionStateFilesystem(permissionState)
    ) {
      throw new Error('computer_use_tool_authority_expired')
    }
  }

  try {
    assertCurrent()
    if (!await ensureComputerUsePlugin(toolName)) {
      throw new Error('computer_use_plugin_not_installed_or_enabled')
    }
    assertCurrent()

    const args = request.args ?? {}
    const service = getComputerUseService()
    const stopRevision = service.stopRevision
    const identity = desktopControllerIdentity(
      sessionId,
      permissionState.turnId,
      options.providerToolCallIdentity,
    )
    const windowId = typeof args.window_id === 'string' ? args.window_id : undefined
    const apiProvider = request.apiProvider ?? readSessionApiProvider(sessionId)
    const targetId = toolName === 'inspect_visual'
      ? service.inspectWindowForApproval(identity.rootSessionId,args,apiProvider,request.model) : windowId
    let targetWindow = service.getCachedWindow(targetId)
    if (!targetWindow && targetId && !(toolName === 'window_manage' && args.op === 'list')) {
      // Resolve only the supplied HWND. Unknown/changed targets still meet the native guard.
      await service.executeTool({toolName:'window_manage',args:{op:'list',query:canonicalizeWindowId(targetId)},identity,
        signal:options.signal,waitForUser:options.waitForUser})
      assertCurrent()
      targetWindow = service.getCachedWindow(targetId)
    }
    const targetElement = toolName === 'act'
      ? service.resolveTargetElementSummary(identity.rootSessionId, args)
      : null
    const evidence = computerUseActionEvidence(toolName, args, targetWindow, targetElement)

    const wrappedWaitForUser: typeof options.waitForUser = options.waitForUser
      ? async (wait) => {
        service.beginUserWait(sessionId)
        try {
          return await options.waitForUser!(wait)
        } finally {
          service.endUserWait(sessionId)
        }
      }
      : undefined

    await approveComputerUseAction(request, evidence, {
      permissionState,
      providerToolCallIdentity: options.providerToolCallIdentity,
      signal: options.signal,
      waitForUser: wrappedWaitForUser,
    })
    assertCurrent()
    if (service.stopRevision !== stopRevision) {
      throw new ComputerUseServiceError('computer_use_stopped_by_user', 'Desktop control was stopped by the user.', false, false)
    }

    const result = await service.executeTool({
      toolName,
      args,
      approvedHostWindowId: isProtectedDesktopTarget(targetWindow)
        && evidence.action !== 'window_manage:list' && evidence.action !== 'window_manage:unshare' ? targetWindow?.windowId : undefined,
      identity,
      ...(apiProvider ? { apiProvider } : {}),
      ...(request.model ? { model: request.model } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(wrappedWaitForUser ? { waitForUser: wrappedWaitForUser } : {}),
    })

    if (result.imageSidecar) {
      if (result.ok && options.onProviderMediaReady) {
        try {
          assertCurrent()
          options.onProviderMediaReady(result.imageSidecar)
        } catch (error) {
          result.imageSidecar.dispose()
          throw error
        }
      } else {
        result.imageSidecar.dispose()
      }
    }

    assertCurrent()
    if (!result.ok) {
      const errCode = result.errorCode ?? 'computer_use_sidecar_error'
      return settle('failed', result.data, result.errorMessage ?? errCode)
    }
    if (toolName === 'window_manage' && args.op === 'launch') {
      const rawTargetWindow = isRecord(result.data.target_window) ? result.data.target_window : undefined
      const launchedWindowId = typeof rawTargetWindow?.window_id === 'string' ? rawTargetWindow.window_id : undefined
      const launchedWindow = service.getCachedWindow(launchedWindowId)
      if (canRememberComputerUseTargetWindow(launchedWindow)) {
        rememberSessionDesktopWindow({
          sessionId,
          windowId: launchedWindow.windowId,
          exeName: launchedWindow.exeName,
          className: launchedWindow.className,
          elevated: launchedWindow.elevated,
        })
      }
    }
    return settle('completed', result.data)
  } catch (error) {
    if (error instanceof ComputerUseActionApprovalError) {
      return settle(
        error.failure.approvalStatus === 'denied' ? 'blocked' : 'failed',
        { ...error.failure },
        error.failure.message,
        error.failure.retryable,
      )
    }
    if (error instanceof ComputerUseServiceError) {
      return settle(
        error.reasonCode === 'computer_use_stopped_by_user' ? 'blocked' : 'failed',
        {
          reasonCode: error.reasonCode,
          error_code: error.reasonCode,
          message: error.message,
          ...(error.reasonCode === 'computer_use_cancelled_in_flight'
            ? { delivery: 'delivered_unverified', sideEffectUnknown: true }
            : { targetStarted: error.targetStarted ?? false }),
        },
        error.message,
        error.retryable,
      )
    }
    const message = error instanceof Error ? error.message : String(error)
    const reason = options.signal?.aborted
      ? 'computer_use_tool_cancelled'
      : /^[A-Za-z][A-Za-z0-9_]+$/u.test(message)
        ? message
        : 'computer_use_tool_failed'
    return settle(
      'failed',
      { reasonCode: reason, message, targetStarted: false },
      message,
      false,
    )
  }
}
