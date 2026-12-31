// SPDX-License-Identifier: MPL-2.0
import { livePerception } from '../../voice/live-perception-coordinator'
import { currentChatGoalController } from '../sessions/chat-goal-controller'
import { executeLiveWatch } from '../../voice/live-watch'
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
  approveComputerUseUacElevation,
  canRememberComputerUseTargetWindow,
  isProtectedDesktopTarget,
  ComputerUseActionApprovalError,
  computerUseActionEvidence,
} from '../../computer-use/computer-use-action-approval'
import { currentSettingsApprovalHost } from '../../config/settings-approval-host'
import { ensureComputerUsePlugin } from '../../computer-use/computer-use-plugin'
import {
  canonicalizeWindowId,
  ComputerUseServiceError,
  getComputerUseService,
} from '../../computer-use/computer-use-service'
import { desktopControllerIdentity } from '../../computer-use/desktop-controller-identity'
import { windowFrameKey } from '../../computer-use/desktop-continuation'
import { startsWindowRecording } from '../../computer-use/desktop-recording'
import { startWindowListTiming } from '../../computer-use/window-list-timing'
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
  toolName: ComputerUseToolName | 'live_watch',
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
    const partial = typeof data.completed_steps === 'number' && data.completed_steps > 0
    return createRuntimeRecoveryPolicy({
      code: reasonCode,
      kind: 'tool_precondition_failed',
      scope: 'runtime',
      severity: 'warning',
      retryable: !partial && retrySafety !== 'unsafe' && explicitRetryable !== false,
      action: 'observe_desktop_window',
      title: 'Desktop target requires fresh observation',
      summary: typeof data.message === 'string' ? data.message : 'The target window or element state changed.',
      modelInstruction: partial || retrySafety === 'unsafe'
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
  if (!isComputerUseToolName(rawName) && rawName !== 'live_watch') {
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

  const toolName = rawName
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

    const recoveryPolicy = !ok && reasonCode && (status !== 'blocked' || reasonCode === 'ERR_UIPI_ELEVATION_CANCELLED')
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
  const pointOnly = toolName === 'act' && request.args?.point != null && Object.keys(request.args).length === 1
  const lineInput = toolName === 'act' && request.args?.lines !== undefined
  const checkDecision = toolName === 'act' && request.args?.action !== 'clear_annotations'
    ? livePerception.bindDesktopDecision(sessionId, pointOnly || lineInput) : undefined
  const assertDecision = () => {
    const reason = checkDecision?.()
    if (reason) throw new ComputerUseServiceError(reason, reason === 'ERR_SHARE_ENDED'
      ? '本次共享已结束或换源，连续操作已停止。' : '指令已更新，未下发旧动作。核对当前进度后按最新要求继续。', false, false)
  }
  const assertCurrent = () => {
    options.signal?.throwIfAborted()
    if (
      !isCurrentMainWorkspaceToolExecutionContext(context)
      || !revalidateHbsTurnPermissionStateFilesystem(permissionState)
    ) {
      throw new Error('computer_use_tool_authority_expired')
    }
  }

  let listTiming: ReturnType<typeof startWindowListTiming> | undefined
  try {
    assertCurrent()
    assertDecision()
    const identity = desktopControllerIdentity(sessionId, permissionState.turnId, options.providerToolCallIdentity)
    if (toolName === 'window_manage' && request.args?.op === 'list') listTiming = startWindowListTiming(identity)
    const goalSignal = identity.actor === 'main-agent'
      ? currentChatGoalController()?.resourceSignal(sessionId, identity.turnId) : undefined
    if (toolName === 'live_watch') {
      assertCurrent()
      const result = await executeLiveWatch(sessionId, request.args, options.signal, async (window, audio) => {
        const evidence = computerUseActionEvidence('inspect_visual', { action: 'record_start', audio }, window)
        await approveComputerUseAction(request, evidence, { permissionState, providerToolCallIdentity: options.providerToolCallIdentity!,
          signal: options.signal, waitForUser: options.waitForUser })
        assertCurrent()
      }, goalSignal)
      assertCurrent()
      if (result.ok && result.frame && options.onProviderMediaReady) {
        const { createProviderImageSidecar } = await import('../../providers/assets/provider-image-sidecar')
        options.onProviderMediaReady(createProviderImageSidecar(Buffer.from(result.frame.data, 'base64')))
      }
      return settle(result.ok ? 'completed' : 'failed', result.data, result.error)
    }
    if (process.platform !== 'win32' && toolName === 'inspect_visual' && startsWindowRecording(request.args)) {
      return settle('failed', { reasonCode: 'desktop_recording_unavailable', targetStarted: false },
        'Window recording is not available on this platform.')
    }
    listTiming?.enter('desktop_plugin_ms')
    if (!await ensureComputerUsePlugin(toolName)) {
      throw new Error('computer_use_plugin_not_installed_or_enabled')
    }
    listTiming?.enter('desktop_host_ms')
    assertCurrent()

    const service = getComputerUseService()
    const stopRevision = service.stopRevision
    const clearGuides = toolName === 'act' && request.args?.action === 'clear_annotations' && request.args.batch === undefined
    const pointBinding = pointOnly && request.args ? service.bindPointInput(identity, request.args) : undefined
    const lineBinding = lineInput && request.args ? service.bindLineInput(identity, request.args) : undefined
    const binding = lineBinding ?? pointBinding ?? (!clearGuides && toolName === 'act' && request.args?.window_id == null && request.args?.target_ref != null
      ? service.bindObservedControl(identity, request.args) : undefined)
    const args: Readonly<Record<string, unknown>> = binding?.args ?? request.args ?? {}
    const targetedRequest = binding ? { ...request, args } : request
    const epoch = toolName === 'act' ? service.controlEpochFor(identity.rootSessionId) : undefined
    const windowId = !clearGuides && typeof args.window_id === 'string' ? args.window_id : undefined
    if (toolName === 'act' && !clearGuides && !windowId?.trim()) {
      throw new ComputerUseServiceError('ERR_INVALID_ARGS', '请指定操作窗口，或使用刚才观察到的单个控件引用。', true, false)
    }
    const guide = toolName === 'act' && args.action === 'annotate' && windowId ? canonicalizeWindowId(windowId) : undefined
    const originalSource = guide ? livePerception.guideSource(sessionId, guide)?.grant : undefined
    const apiProvider = request.apiProvider ?? readSessionApiProvider(sessionId)
    const targetId = toolName === 'inspect_visual'
      ? service.inspectWindowForApproval(identity.rootSessionId,args,apiProvider,request.model) : windowId
    let targetWindow = service.getCachedWindow(targetId)
    let approvedFrameKey: string | undefined
    const needsFreshTarget = toolName === 'act' && args.live_frame !== undefined
    if ((!targetWindow || needsFreshTarget) && targetId && !targetId.startsWith('monitor:') && !(toolName === 'window_manage' && args.op === 'list')) {
      // Resolve only the supplied HWND. Unknown/changed targets still meet the native guard.
      const list = await service.executeTool({toolName:'window_manage',args:{op:'list',query:canonicalizeWindowId(targetId)},identity,
        signal:options.signal,waitForUser:options.waitForUser})
      assertCurrent()
      const refreshed = service.getCachedWindow(targetId)
      if (needsFreshTarget) {
        const win = list.ok && refreshed?.pid && Array.isArray(list.data.windows)
          && list.data.windows.find(item => isRecord(item) && item.window_id === refreshed.windowId && item.pid === refreshed.pid)
        if (!isRecord(win) || win.minimized || win.cloaked || win.hung || !Array.isArray(win.bounds_px) || !win.dpi) {
          throw new ComputerUseServiceError('ERR_STALE_REF', '目标窗口已变化。请重新观察。', true, false)
        }
        approvedFrameKey = windowFrameKey(win)
      }
      targetWindow = refreshed
    }
    listTiming?.enter('desktop_elevation_ms')
    await service.ensurePersistentElevationSynced()
    listTiming?.enter('desktop_host_ms')
    assertCurrent()
    const elevationGranted = service.isElevationGranted(identity.rootSessionId)
    const monitorId = targetId && canonicalizeWindowId(targetId)
    if (monitorId?.startsWith('monitor:') && toolName !== 'window_manage') {
      if (!service.ownsMonitor(identity.rootSessionId, monitorId)) {
        throw new ComputerUseServiceError('ERR_SHARE_ENDED', '请先用 window_manage share 授权该显示器。', true, false)
      }
      // A live grant can precede the first native share response.
      targetWindow ??= { windowId: monitorId, title: monitorId, sharedDesktop: true, exeName: null, className: null, elevated: false }
    }
    const targetElement = toolName === 'act'
      ? service.resolveTargetElementSummary(identity.rootSessionId, args)
      : null
    const evidence = computerUseActionEvidence(toolName, args, targetWindow, targetElement, { elevationGranted })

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

    const approvedHostWindowId = !monitorId?.startsWith('monitor:') && isProtectedDesktopTarget(targetWindow)
      && evidence.action !== 'window_manage:list'
      && evidence.action !== 'window_manage:unshare'
      ? targetWindow?.windowId
      : undefined

    const runExecuteTool = (useTransientElevation?: boolean) => {
      assertDecision()
      if (guide && originalSource !== livePerception.guideSource(sessionId, guide)?.grant) {
        throw new ComputerUseServiceError('ERR_STALE_REF', '共享画面已变化，请重新观察。', true, false)
      }
      if (epoch !== undefined && epoch !== service.controlEpochFor(identity.rootSessionId)) {
        throw new ComputerUseServiceError('USER_INTERRUPTED', '等待期间目标或控制权已变化，请重新观察。', false, false)
      }
      return service.executeTool({
        toolName,
        args,
        ...(listTiming && { listTiming }),
        ...(binding?.assertObservation && { assertObservation: binding.assertObservation }),
        ...(pointBinding && { pointFrameKey: pointBinding.pointFrameKey }),
        ...(lineBinding && { pointFrameKey: lineBinding.pointFrameKey ?? approvedFrameKey }),
        assertCurrent: checkDecision ? () => { assertCurrent(); assertDecision() } : assertCurrent,
        ...(approvedHostWindowId ? { approvedHostWindowId } : {}),
        ...(approvedFrameKey ? { approvedFrameKey } : {}),
        ...(toolName === 'act' && permissionState.approvalSettings?.autoApproveReads !== false && !options.signal?.aborted
          && { allowLiveFeedback: true }),
        ...(useTransientElevation ? { useTransientElevation: true } : {}),
        identity,
        ...(goalSignal && { goalSignal }),
        ...(apiProvider ? { apiProvider } : {}),
        ...(request.model ? { model: request.model } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
        ...(wrappedWaitForUser ? { waitForUser: wrappedWaitForUser } : {}),
      })
    }

    const providerToolCallIdentity = options.providerToolCallIdentity
    const promptAndElevate = async () => {
      const scope = await approveComputerUseUacElevation(targetedRequest, evidence, {
        permissionState,
        providerToolCallIdentity,
        signal: options.signal,
        waitForUser: wrappedWaitForUser,
      })
      assertCurrent()
      if (service.stopRevision !== stopRevision) {
        throw new ComputerUseServiceError('computer_use_stopped_by_user', 'Desktop control was stopped by the user.', false, false)
      }
      const elevateCall = () => service.requestElevation({
        rootSessionId: identity.rootSessionId,
        scope,
        signal: options.signal,
      })
      await (wrappedWaitForUser ? wrappedWaitForUser(elevateCall) : elevateCall())
      assertCurrent()
      if (service.stopRevision !== stopRevision) {
        throw new ComputerUseServiceError('computer_use_stopped_by_user', 'Desktop control was stopped by the user.', false, false)
      }
      return scope
    }

    const canOfferInteractiveUac = service.isElevationSupported()
      && !elevationGranted
      && Boolean(currentSettingsApprovalHost())
    const needsProactiveUac = canOfferInteractiveUac && evidence.riskReason === 'elevated_target_window'

    let result
    if (needsProactiveUac) {
      if (isProtectedDesktopTarget(targetWindow)) {
        await approveComputerUseAction(targetedRequest, evidence, {
          permissionState,
          providerToolCallIdentity: options.providerToolCallIdentity,
          elevationGranted,
          signal: options.signal,
          waitForUser: wrappedWaitForUser,
        })
        assertCurrent()
        if (service.stopRevision !== stopRevision) {
          throw new ComputerUseServiceError('computer_use_stopped_by_user', 'Desktop control was stopped by the user.', false, false)
        }
      }
      const uacScope = await promptAndElevate()
      result = await runExecuteTool(uacScope === 'once')
    } else {
      const liveShare = evidence.action === 'window_manage:share' && args.source === 'monitor'
        && livePerception.hasMonitor(identity.rootSessionId, typeof args.monitor_id === 'string' ? args.monitor_id : 'monitor:primary')
      const grantedRead = evidence.kind === 'observation' && targetId && service.ownsMonitor(identity.rootSessionId, targetId)
      listTiming?.enter('desktop_approval_ms')
      if (!liveShare && !grantedRead) await approveComputerUseAction(targetedRequest, evidence, {
        permissionState,
        providerToolCallIdentity: options.providerToolCallIdentity,
        portalAccess: targetWindow?.windowId.startsWith('portal:')
          ? service.portalShareAccess(identity.rootSessionId, targetWindow.windowId) : undefined,
        elevationGranted,
        signal: options.signal,
        waitForUser: wrappedWaitForUser,
      })
      listTiming?.enter('desktop_host_ms')
      assertCurrent()
      if (service.stopRevision !== stopRevision) {
        throw new ComputerUseServiceError('computer_use_stopped_by_user', 'Desktop control was stopped by the user.', false, false)
      }
      result = await runExecuteTool(false)
      if (!result.ok && result.errorCode === 'ERR_UIPI_ELEVATION_REQUIRED' && canOfferInteractiveUac
        && !targetId?.startsWith('monitor:') && result.data.delivery === 'not_delivered' && (result.data.completed_steps ?? 0) === 0 && result.data.retry !== 'unsafe') {
        result.imageSidecar?.dispose()
        const uacScope = await promptAndElevate()
        result = await runExecuteTool(uacScope === 'once')
      }
    }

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
      const nowElevated = service.isElevationGranted(identity.rootSessionId)
      if (canRememberComputerUseTargetWindow(launchedWindow, { elevationGranted: nowElevated })) {
        rememberSessionDesktopWindow({
          sessionId,
          windowId: launchedWindow.windowId,
          exeName: launchedWindow.exeName,
          className: launchedWindow.className,
          elevated: launchedWindow.elevated,
          allowElevated: nowElevated,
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
        error.reasonCode === 'computer_use_stopped_by_user' || error.reasonCode === 'ERR_UIPI_ELEVATION_CANCELLED'
          ? 'blocked'
          : 'failed',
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
  } finally {
    listTiming?.finish()
  }
}
