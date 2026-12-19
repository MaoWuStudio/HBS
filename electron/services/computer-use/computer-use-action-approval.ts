// SPDX-License-Identifier: MPL-2.0
import { projectHbsCommandApprovalReviewerFailure } from '@shared/commands/commandApprovalFailure'
import type {
  ComputerUseActionApprovalFailure,
  ComputerUseActionEvidence,
  ComputerUseActionKind,
  ComputerUseTargetElementObservation,
  ComputerUseTargetWindowObservation,
} from '@shared/computer-use/computerUseState'
import type { ComputerUseToolName } from '@shared/computer-use/computerUseTools'
import type { RuntimeCapabilityExecutionRequest } from '@shared/runtime/runtimeCapabilityExecution'
import { hasPendingDesktopApproval } from '../tools/permissions/protected-input-interlock'
import { currentSettingsApprovalHost } from '../config/settings-approval-host'
import {
  isSessionDesktopWindowApproved,
  rememberSessionDesktopWindow,
} from '../tools/permissions/session-out-of-bounds-grants'
import { isHbsFullAccessTurn, type HbsTurnPermissionState } from '../tools/permissions/turn-permission-state'
import { autonomousSecretarySession } from '../secretary/secretary-runtime'
import { desktopPlatform } from '../host/platform-composition'

const SENSITIVE_EXE_PATTERNS = [
  /(?:^|[./])(?:terminal|console|konsole|xterm|kitty|alacritty|gnome-terminal|xfce4-terminal|kgx|seahorse|keepassxc|bitwarden|1password)\.desktop$/iu,
  /(?:^|[\\/])(?:bash|zsh|fish|sh|dash|wsl|xterm|kitty|konsole|gnome-terminal(?:-server)?|kgx|xfce4-terminal|polkit-gnome-authentication-agent-1|gcr-prompter|seahorse)(?:\.exe)?$/iu,
  /(?:^|[\\/])(?:powershell|pwsh|cmd|wt|windowsterminal|conhost|openconsole|mintty|alacritty|wezterm|regedit|taskmgr|mmc|mshta|rundll32|wscript|cscript|keepass|keepassxc|1password|bitwarden|credentialuibroker)(?:\.exe)?$/iu,
]

const SENSITIVE_CLASS_PATTERNS = [
  /^(?:ConsoleWindowClass|CASCADIA_HOSTING_WINDOW_CLASS|Credential Dialog Xaml Host)$/iu,
]

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function isSensitiveComputerUseExecutable(appOrExe: unknown): boolean {
  if (typeof appOrExe !== 'string') return false
  const normalized = appOrExe.trim().replace(/^"+|"+$/gu, '').trim().replace(/[. ]+$/gu, '')
  if (!normalized) return false
  return SENSITIVE_EXE_PATTERNS.some(pattern => pattern.test(normalized))
}

function isSensitiveTargetWindow(targetWindow: ComputerUseTargetWindowObservation | null): boolean {
  if (!targetWindow) return false
  if (isSensitiveComputerUseExecutable(targetWindow.exeName)) return true
  const cls = targetWindow.className?.trim() ?? ''
  if (cls && SENSITIVE_CLASS_PATTERNS.some(pattern => pattern.test(cls))) return true
  return false
}

export function isProtectedDesktopTarget(window: ComputerUseTargetWindowObservation | null): boolean {
  return window?.isHostWorkbench === true || window?.pid === process.pid || window?.sharedDesktop === true
}

export function canRememberComputerUseTargetWindow(
  targetWindow: ComputerUseTargetWindowObservation | null,
): targetWindow is ComputerUseTargetWindowObservation {
  if (!targetWindow || isProtectedDesktopTarget(targetWindow) || targetWindow.elevated) return false
  if (isSensitiveTargetWindow(targetWindow)) return false
  return Boolean(targetWindow.exeName?.trim() || targetWindow.className?.trim())
}

function isSystemHotkeyChord(keysRaw: unknown): boolean {
  if (!Array.isArray(keysRaw)) return false
  const normalized = keysRaw
    .filter((key): key is string => typeof key === 'string')
    .map(key => key.trim().toLowerCase())
  if (normalized.length === 0) return false
  const hasWin = normalized.some(key => ['win', 'meta', 'super', 'cmd', 'lwin', 'rwin'].includes(key))
  if (hasWin) return true
  const hasAlt = normalized.some(key => ['alt', 'menu', 'option', 'lalt', 'ralt'].includes(key))
  const hasCtrl = normalized.some(key => ['ctrl', 'control', 'lctrl', 'rctrl'].includes(key))
  // The Linux launcher, terminal and virtual-console shortcuts can leave
  // the approved application even when it owns the current focus.
  if (hasAlt && (desktopPlatform.kind === 'x11' || desktopPlatform.kind === 'wayland')) {
    if (normalized.includes('f2')) return true
    if (hasCtrl && normalized.some(key => key === 't' || /^f(?:[1-9]|1[0-2])$/u.test(key))) return true
  }
  if (
    hasAlt
    && (
      normalized.includes('f4')
      || normalized.includes('tab')
      || normalized.includes('esc')
      || normalized.includes('escape')
      || normalized.includes('space')
    )
  ) {
    return true
  }
  if (hasCtrl && (normalized.includes('esc') || normalized.includes('escape'))) return true
  if (hasCtrl && hasAlt && (normalized.includes('del') || normalized.includes('delete'))) return true
  return false
}

function isPassiveActStep(step: Record<string, unknown>): boolean {
  const action = typeof step.action === 'string' ? step.action : ''
  if (action !== 'hover' && action !== 'scroll') return false
  if (Array.isArray(step.modifiers) && step.modifiers.length > 0) return false
  return true
}

export function computerUseActionEvidence(
  toolName: ComputerUseToolName,
  args: Readonly<Record<string, unknown>>,
  targetWindow: ComputerUseTargetWindowObservation | null,
  targetElement: ComputerUseTargetElementObservation | null = null,
): ComputerUseActionEvidence {
  let action = toolName as string
  let kind: ComputerUseActionKind = 'interaction'
  let riskReason: string | null = null

  if (toolName === 'observe' || toolName === 'inspect_visual') {
    kind = 'observation'
  } else if (toolName === 'window_manage') {
    const op = typeof args.op === 'string' ? args.op.trim() : 'unknown'
    action = `window_manage:${op}`
    if (op === 'list') {
      kind = 'observation'
    } else if (op === 'share') {
      kind = 'high_risk'
      riskReason = args.access === 'control' ? 'share_desktop_control' : 'share_desktop_view'
    } else if (op === 'launch') {
      if (isSensitiveComputerUseExecutable(args.app)) {
        kind = 'high_risk'
        riskReason = 'sensitive_launch_executable'
      } else {
        kind = 'interaction'
        riskReason = 'launch_desktop_application'
      }
    } else if (targetWindow?.elevated) {
      kind = 'high_risk'
      riskReason = 'elevated_target_window'
    } else if (op === 'close') {
      if (isSensitiveTargetWindow(targetWindow)) {
        kind = 'high_risk'
        riskReason = 'sensitive_target_window'
      } else {
        kind = 'interaction'
      }
    } else {
      kind = 'window_management'
    }
  } else if (toolName === 'act') {
    const batchSteps = Array.isArray(args.batch)
      ? args.batch.filter(isRecord)
      : null
    const steps: readonly Record<string, unknown>[] = batchSteps && batchSteps.length > 0
      ? batchSteps
      : [args]
    action = batchSteps
      ? `act:batch(${steps.length})`
      : `act:${typeof args.action === 'string' ? args.action : 'unknown'}`

    const allPassive = steps.every(isPassiveActStep)
    if (targetWindow?.elevated) {
      kind = 'high_risk'
      riskReason = 'elevated_target_window'
    } else if (steps.some(step => (step.action === 'hotkey' && isSystemHotkeyChord(step.keys))
      || isSystemHotkeyChord(step.modifiers))) {
      kind = 'high_risk'
      riskReason = 'system_hotkey'
    } else if (!allPassive && isSensitiveTargetWindow(targetWindow)) {
      kind = 'high_risk'
      riskReason = 'sensitive_target_window'
    } else if (allPassive) {
      kind = 'window_management'
    } else {
      kind = 'interaction'
    }
  }

  return Object.freeze({
    source: 'computer-use-owner-observation' as const,
    toolName,
    action,
    kind,
    riskReason,
    targetWindow: targetWindow ? Object.freeze({ ...targetWindow }) : null,
    ...(targetElement ? { targetElement: Object.freeze({ ...targetElement }) } : {}),
  })
}

export function computerUseActionNeedsReview(evidence: ComputerUseActionEvidence): boolean {
  return evidence.kind === 'interaction' || evidence.kind === 'high_risk'
}

export class ComputerUseActionApprovalError extends Error {
  readonly failure: Readonly<ComputerUseActionApprovalFailure>

  constructor(
    status: ComputerUseActionApprovalFailure['approvalStatus'],
    message: string,
    reviewerFailure?: unknown,
  ) {
    const description = status === 'timed_out'
      ? 'Approval review timed out. The desktop action was not started. Observe the current window state before requesting approval again.'
      : `Desktop action not started: ${message}`
    super(description)
    const safeFailure = projectHbsCommandApprovalReviewerFailure(reviewerFailure)
    this.failure = Object.freeze({
      approvalStatus: status,
      reasonCode: `computer_use_action_approval_${status}`,
      message: description,
      executed: false as const,
      targetStarted: false as const,
      retryable: status === 'timed_out' || safeFailure?.retryable === true,
      ...(safeFailure ? { reviewerFailure: safeFailure } : {}),
    })
  }
}

export async function approveComputerUseAction(
  request: RuntimeCapabilityExecutionRequest,
  evidence: ComputerUseActionEvidence,
  options: {
    readonly permissionState: Readonly<HbsTurnPermissionState>
    readonly providerToolCallIdentity: string
    readonly signal?: AbortSignal
    readonly waitForUser?: <T>(wait: () => Promise<T>) => Promise<T>
  },
): Promise<void> {
  // A portal stream is independent of the AT-SPI window list and may
  // include the workbench itself. Never reuse an ordinary window grant.
  const protectedTarget = evidence.action === 'window_manage:share'
    || (isProtectedDesktopTarget(evidence.targetWindow)
      && evidence.action !== 'window_manage:list' && evidence.action !== 'window_manage:unshare')
  if (protectedTarget && (evidence.toolName === 'act' || evidence.toolName === 'window_manage') && hasPendingDesktopApproval()) {
    throw new ComputerUseActionApprovalError('denied','等待人工审批期间禁止操作宿主窗口。')
  }
  if (!protectedTarget && isHbsFullAccessTurn(options.permissionState)) return
  const explicitReadApproval = (evidence.kind === 'observation'
    || (evidence.toolName === 'act' && request.args?.post_visual_region != null))
    && options.permissionState.approvalSettings?.autoApproveReads === false
  if (!protectedTarget && !computerUseActionNeedsReview(evidence) && !explicitReadApproval) return

  if (!protectedTarget && options.permissionState.approvalPolicy === 'never') {
    throw new ComputerUseActionApprovalError(
      'denied',
      'The active approval policy does not allow this desktop action.',
    )
  }

  if (!protectedTarget && options.permissionState.sandboxMode === 'danger-full-access' && evidence.kind !== 'high_risk'
    && (evidence.kind !== 'interaction' || evidence.riskReason === 'launch_desktop_application' || canRememberComputerUseTargetWindow(evidence.targetWindow))
    && autonomousSecretarySession(options.permissionState.sessionId)) return

  const rememberableWindow = !explicitReadApproval
    && evidence.kind === 'interaction'
    && evidence.riskReason !== 'launch_desktop_application'
    && canRememberComputerUseTargetWindow(evidence.targetWindow)
    ? evidence.targetWindow
    : null
  if (
    rememberableWindow
    && isSessionDesktopWindowApproved({
      sessionId: options.permissionState.sessionId,
      windowId: rememberableWindow.windowId,
      exeName: rememberableWindow.exeName,
      className: rememberableWindow.className,
      elevated: rememberableWindow.elevated,
    })
  ) {
    return
  }

  const host = currentSettingsApprovalHost()
  if (!host) {
    throw new ComputerUseActionApprovalError(
      'unavailable',
      'Desktop approval owner is unavailable.',
    )
  }

  const windowLabel = rememberableWindow
    ? ([
        rememberableWindow.title.trim(),
        rememberableWindow.exeName?.trim() ? `(${rememberableWindow.exeName.trim()})` : '',
      ].filter(Boolean).join(' ') || rememberableWindow.windowId)
    : undefined

  const result = await host.requestBuiltinTool({
    ...options,
    tool: evidence.toolName,
    capabilityId: request.capability.id,
    requireDecision: protectedTarget,
    forceUser: protectedTarget ? options.permissionState.reviewer === 'user' : evidence.kind === 'high_risk',
    ...(rememberableWindow && windowLabel ? {
      sessionRemember: {
        kind: 'desktop_window' as const,
        windowId: rememberableWindow.windowId,
        windowLabel,
        exeName: rememberableWindow.exeName,
        className: rememberableWindow.className,
      },
    } : {}),
    arguments: {
      ...(request.args ?? {}),
      desktopObservation: evidence,
    },
    model: request.model,
  })
  if (!result.approved) {
    throw new ComputerUseActionApprovalError(
      result.status,
      result.message,
      result.reviewerFailure,
    )
  }
  if (rememberableWindow && options.permissionState.reviewer === 'reviewer') {
    rememberSessionDesktopWindow({
      sessionId: options.permissionState.sessionId,
      windowId: rememberableWindow.windowId,
      exeName: rememberableWindow.exeName,
      className: rememberableWindow.className,
      elevated: rememberableWindow.elevated,
    })
  }
}
