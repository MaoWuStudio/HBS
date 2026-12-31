// SPDX-License-Identifier: MPL-2.0
import { DEFAULT_PERMISSION_APPROVAL_SETTINGS } from '@shared/permissions/permissionApprovalSettings'
import type { RuntimeCapabilityExecutionRequest } from '@shared/runtime/runtimeCapabilityExecution'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  currentSettingsApprovalHost,
  installSettingsApprovalHost,
  type SettingsApprovalHost,
} from '../config/settings-approval-host'
import { clearSessionOutOfBoundsGrants } from '../tools/permissions/session-out-of-bounds-grants'
import type { HbsTurnPermissionState } from '../tools/permissions/turn-permission-state'
import {
  approveComputerUseAction,
  canRememberComputerUseTargetWindow,
  ComputerUseActionApprovalError,
  computerUseActionEvidence,
} from './computer-use-action-approval'

vi.mock('../host/platform-composition', async (original) => ({
  ...await original<typeof import('../host/platform-composition')>(),
  desktopPlatform: { kind: 'windows', initialEnabled: true },
}))

describe('computer-use-action-approval', () => {
  let previousHost: SettingsApprovalHost | undefined

  beforeEach(() => {
    previousHost = currentSettingsApprovalHost()
  })

  afterEach(() => {
    installSettingsApprovalHost(previousHost as SettingsApprovalHost)
    clearSessionOutOfBoundsGrants()
    vi.restoreAllMocks()
  })

  it('requires independent decisions for desktop shares without an active portal grant', async () => {
    const requestBuiltinTool = vi.fn().mockResolvedValue({ approved: true })
    installSettingsApprovalHost({ requestBuiltinTool } as unknown as SettingsApprovalHost)
    const fullPerm = { sessionId: 'screen', approvalPolicy: 'never', sandboxMode: 'danger-full-access', reviewer: 'user' } as HbsTurnPermissionState

    const portalTarget = { windowId: 'portal:123', title: 'Wayland', sharedDesktop: true, className: null, exeName: null, elevated: false }
    expect(canRememberComputerUseTargetWindow(portalTarget)).toBe(false)
    const share = computerUseActionEvidence('window_manage', { op: 'share', access: 'control' }, null)
    expect(share).toMatchObject({ kind: 'high_risk', riskReason: 'share_desktop_control' })
    for (const evidence of [
      share,
      computerUseActionEvidence('observe', {}, portalTarget),
      computerUseActionEvidence('act', { action: 'click' }, portalTarget),
    ]) {
      await approveComputerUseAction({ capability: { id: evidence.toolName }, args: {} } as RuntimeCapabilityExecutionRequest,
        evidence, { permissionState: fullPerm, providerToolCallIdentity: evidence.action })
    }
    expect(requestBuiltinTool).toHaveBeenCalledTimes(3)
    for (const [req] of requestBuiltinTool.mock.calls) {
      expect(req).toMatchObject({ requireDecision: true, forceUser: true })
      expect(req).not.toHaveProperty('sessionRemember')
    }

    for (const reviewer of ['user', 'reviewer'] as const) {
      requestBuiltinTool.mockClear()
      const wbTarget = { windowId: 'hwnd:0x1', title: '鸿宝书', pid: process.pid, className: 'Workbench', exeName: 'hbs.exe', elevated: false }
      expect(canRememberComputerUseTargetWindow(wbTarget)).toBe(true)
      const obsEvidence = computerUseActionEvidence('observe', {}, wbTarget)
      const perm = { sessionId: 'chief', approvalPolicy: 'never', sandboxMode: 'danger-full-access', reviewer } as HbsTurnPermissionState
      for (const id of ['one', 'two']) {
        await approveComputerUseAction({ capability: { id: 'observe' }, args: {} } as RuntimeCapabilityExecutionRequest, obsEvidence, { permissionState: perm, providerToolCallIdentity: id })
      }
      expect(requestBuiltinTool).not.toHaveBeenCalled()
    }
  })

  it('reuses an active Wayland share only in full access and within its access level', async () => {
    const requestBuiltinTool = vi.fn().mockResolvedValue({ approved: true })
    installSettingsApprovalHost({ requestBuiltinTool } as unknown as SettingsApprovalHost)
    const portal = { windowId: 'portal:123', title: 'Wayland', sharedDesktop: true, className: null, exeName: null, elevated: false }
    const full = { sessionId: 'screen', approvalPolicy: 'never', sandboxMode: 'danger-full-access', reviewer: 'user' } as HbsTurnPermissionState
    const approve = (tool: 'observe' | 'inspect_visual' | 'act' | 'window_manage', args: Record<string, unknown>,
      portalAccess: 'view' | 'control', permissionState = full) =>
      approveComputerUseAction({ capability: createBuiltinCapability(tool), args }, computerUseActionEvidence(tool, args, portal), {
        permissionState, providerToolCallIdentity: tool, portalAccess,
      })
    await approve('observe', {}, 'view')
    await approve('inspect_visual', {}, 'view')
    for (let i = 0; i < 2; i++) {
      await approve('observe', {}, 'control')
      await approve('act', { action: 'click' }, 'control')
    }
    expect(requestBuiltinTool).not.toHaveBeenCalled()
    await approve('act', { action: 'click' }, 'view')
    await approve('act', { action: 'hotkey', keys: ['alt', 'tab'] }, 'control')
    await approve('window_manage', { op: 'share', access: 'control' }, 'control')
    expect(requestBuiltinTool).toHaveBeenCalledTimes(3)
    for (const reviewer of ['user', 'reviewer'] as const) {
      const permissionState = { ...full, sandboxMode: 'workspace-write', approvalPolicy: 'on-request', reviewer } as const
      await approve('observe', {}, 'control', permissionState)
      await approve('act', { action: 'click' }, 'control', permissionState)
    }
    expect(requestBuiltinTool).toHaveBeenCalledTimes(7)
  })

  it('reuses owned Windows display approvals without granting the portal or system hotkeys', async () => {
    const requestBuiltinTool = vi.fn().mockResolvedValue({ approved: true })
    installSettingsApprovalHost({ requestBuiltinTool } as unknown as SettingsApprovalHost)
    const windowId = 'monitor:primary'
    const display = { windowId, title: windowId, sharedDesktop: true, className: null, exeName: null, elevated: false }
    const full = { sessionId: 'monitor', approvalPolicy: 'never', sandboxMode: 'danger-full-access', reviewer: 'user' } as HbsTurnPermissionState
    const ask = { ...full, sandboxMode: 'workspace-write', reviewer: 'reviewer', approvalPolicy: 'on-request' } as HbsTurnPermissionState
    const approve = (permissionState: HbsTurnPermissionState, target: typeof display | null, args = { action: 'click', keys: [] as string[] }) =>
      approveComputerUseAction({ capability: { id: 'act' }, args } as unknown as RuntimeCapabilityExecutionRequest,
        computerUseActionEvidence('act', args, target), { permissionState, providerToolCallIdentity: 'display' })
    await approve(full, null)
    await approve(full, display)
    await approve(full, display)
    expect(requestBuiltinTool).not.toHaveBeenCalled()
    expect(canRememberComputerUseTargetWindow(display)).toBe(true)
    await approve(ask, display)
    await approve(ask, display)
    expect(requestBuiltinTool).toHaveBeenCalledOnce()
    expect(requestBuiltinTool.mock.calls[0]?.[0].sessionRemember).toMatchObject({ kind: 'desktop_window', windowId })
    await approve(ask, display, { action: 'hotkey', keys: ['alt', 'tab'] })
    expect(requestBuiltinTool).toHaveBeenCalledTimes(2)
    expect(requestBuiltinTool.mock.calls[1]?.[0]).toMatchObject({ forceUser: true })
    expect(requestBuiltinTool.mock.calls[1]?.[0]).not.toHaveProperty('sessionRemember')
  })

  it('classifies observation, window management, interaction, and high-risk desktop actions accurately', () => {
    const regularWindow = { windowId: 'hwnd:0x100', title: 'Untitled - Notepad', exeName: 'C:\\Windows\\System32\\notepad.exe', className: 'Notepad', elevated: false }
    const terminalWindow = { windowId: 'hwnd:0x200', title: 'Windows PowerShell', exeName: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe', className: 'CASCADIA_HOSTING_WINDOW_CLASS', elevated: false }
    const elevatedWindow = { ...regularWindow, elevated: true }

    expect(computerUseActionEvidence('observe', { window_id: 'hwnd:0x100' }, regularWindow)).toMatchObject({ kind: 'observation', riskReason: null })
    expect(computerUseActionEvidence('window_manage', { op: 'list' }, null)).toMatchObject({ kind: 'observation', riskReason: null })
    expect(computerUseActionEvidence('window_manage', { op: 'focus', window_id: 'hwnd:0x100' }, regularWindow)).toMatchObject({ kind: 'window_management', riskReason: null })
    expect(computerUseActionEvidence('window_manage', { op: 'close', window_id: 'hwnd:0x100' }, regularWindow)).toMatchObject({ kind: 'interaction', riskReason: null })
    expect(computerUseActionEvidence('window_manage', { op: 'launch', app: 'notepad.exe' }, null)).toMatchObject({ kind: 'interaction', riskReason: 'launch_desktop_application' })
    expect(computerUseActionEvidence('window_manage', { op: 'launch', app: 'powershell.exe' }, null)).toMatchObject({ kind: 'high_risk', riskReason: 'sensitive_launch_executable' })
    expect(computerUseActionEvidence('act', { window_id: 'hwnd:0x100', action: 'hover', point: [500, 500] }, regularWindow)).toMatchObject({ kind: 'window_management', riskReason: null })
    expect(computerUseActionEvidence('act', { window_id: 'hwnd:0x100', action: 'click', point: [500, 500] }, regularWindow)).toMatchObject({ kind: 'interaction', riskReason: null })
    expect(computerUseActionEvidence('act', { window_id: 'hwnd:0x200', action: 'type', text: 'dir' }, terminalWindow)).toMatchObject({ kind: 'high_risk', riskReason: 'sensitive_target_window' })
    expect(computerUseActionEvidence('act', { window_id: 'hwnd:0x100', action: 'click', point: [100, 100] }, elevatedWindow)).toMatchObject({ kind: 'high_risk', riskReason: 'elevated_target_window' })
    expect(computerUseActionEvidence('act', { window_id: 'hwnd:0x100', action: 'click', point: [100, 100] }, elevatedWindow, null, { elevationGranted: true })).toMatchObject({ kind: 'interaction', riskReason: null })
    expect(canRememberComputerUseTargetWindow(elevatedWindow, { elevationGranted: false })).toBe(false)
    expect(canRememberComputerUseTargetWindow(elevatedWindow, { elevationGranted: true })).toBe(true)
    for (const keys of [['alt', 'f4'], ['ctrl', 'esc'], ['alt', 'tab'], ['alt', 'space']]) {
      expect(computerUseActionEvidence('act', { window_id: 'hwnd:0x100', action: 'hotkey', keys }, regularWindow))
        .toMatchObject({ kind: 'high_risk', riskReason: 'system_hotkey' })
    }
    expect(computerUseActionEvidence('act', { window_id: 'hwnd:0x100', action: 'click', target_ref: '@snap_1:2' }, regularWindow,
      { ref: '@snap_1:2', role: 'button', name: '保存试卷', automationId: 'save_paper' }))
      .toMatchObject({ kind: 'interaction', targetElement: { ref: '@snap_1:2', role: 'button', name: '保存试卷', automationId: 'save_paper' } })
  })

  it('enforces full-access HBS workbench protection, autonomous secretary launch gating, and reviewer window leases', async () => {
    const requestBuiltinTool = vi.fn().mockResolvedValue({ approved: false, status: 'denied', message: 'Declined' })
    installSettingsApprovalHost({ requestBuiltinTool } as unknown as SettingsApprovalHost)

    // Full-access admits external elevated click AND HBS workbench actions (unless a human approval card is pending), while non-full-access requires explicit user confirmation for HBS workbench clicks
    const fullPerm = { sessionId: 'chief', approvalPolicy: 'never', reviewer: 'user', sandboxMode: 'danger-full-access' } as HbsTurnPermissionState
    const clickArgs = { action: 'click', window_id: 'hwnd:0x11' }
    const clickReq = { capability: createBuiltinCapability('act'), args: clickArgs }
    const target = { windowId: clickArgs.window_id, title: 'Editor', exeName: 'editor.exe', elevated: true, className: 'Editor' }
    await approveComputerUseAction(clickReq, computerUseActionEvidence('act', clickArgs, { ...target, isHostWorkbench: false }), { permissionState: fullPerm, providerToolCallIdentity: 'c1' })
    await approveComputerUseAction(clickReq, computerUseActionEvidence('act', clickArgs, { ...target, isHostWorkbench: true }), { permissionState: fullPerm, providerToolCallIdentity: 'c2' })
    expect(requestBuiltinTool).not.toHaveBeenCalled()

    const onReqPerm = { sessionId: 'chief-onreq', approvalPolicy: 'on-request', reviewer: 'reviewer', sandboxMode: 'workspace-write' } as HbsTurnPermissionState
    await expect(approveComputerUseAction(clickReq, computerUseActionEvidence('act', clickArgs, { ...target, elevated: false, isHostWorkbench: true }), { permissionState: onReqPerm, providerToolCallIdentity: 'c2-onreq' }))
      .rejects.toBeInstanceOf(ComputerUseActionApprovalError)
    expect(requestBuiltinTool).toHaveBeenCalledWith(expect.objectContaining({
      requireDecision: true,
      forceUser: true,
      sessionRemember: expect.objectContaining({ kind: 'desktop_window', windowId: clickArgs.window_id }),
    }))

    // Autonomous secretary admits ordinary launch, routes sensitive launch to user
    const runtime = await import('../secretary/secretary-runtime')
    const modeSpy = vi.spyOn(runtime, 'autonomousSecretarySession').mockReturnValue(true)
    requestBuiltinTool.mockReset().mockResolvedValue({ approved: true })
    const secOptions = { permissionState: { sessionId: 'chief', approvalPolicy: 'on-request', reviewer: 'user', sandboxMode: 'danger-full-access' } as HbsTurnPermissionState, providerToolCallIdentity: 'call' }
    for (const app of ['notepad.exe', 'powershell.exe']) {
      const args = { op: 'launch', app }
      await approveComputerUseAction({ args, capability: { id: 'builtin.tool:window_manage' } } as unknown as RuntimeCapabilityExecutionRequest, computerUseActionEvidence('window_manage', args, null), secOptions)
    }
    expect(requestBuiltinTool).toHaveBeenCalledTimes(1)
    expect(requestBuiltinTool).toHaveBeenCalledWith(expect.objectContaining({ forceUser: true }))
    modeSpy.mockRestore()

    // Reviewer window lease: high_risk forces user; ordinary launch/click uses reviewer; repeat click uses lease; hotkey forces user
    requestBuiltinTool.mockReset().mockResolvedValue({ approved: true })
    const reviewerPerm = { sessionId: 'sess-cu-lease', approvalPolicy: 'on-request', sandboxMode: 'workspace-write', reviewer: 'reviewer' } as HbsTurnPermissionState
    const psEvidence = computerUseActionEvidence('window_manage', { op: 'launch', app: 'powershell.exe' }, null)
    const psReq = { capability: { id: 'builtin.tool:window_manage', kind: 'builtin.tool', name: 'window_manage' }, args: { op: 'launch', app: 'powershell.exe' }, model: 'claude-opus-4-6' } as unknown as RuntimeCapabilityExecutionRequest
    await approveComputerUseAction(psReq, psEvidence, { permissionState: reviewerPerm, providerToolCallIdentity: 'l1' })
    expect(requestBuiltinTool.mock.calls[0]?.[0]).toMatchObject({ tool: 'window_manage', forceUser: true, arguments: { op: 'launch', app: 'powershell.exe', desktopObservation: psEvidence } })

    const calcEvidence = computerUseActionEvidence('window_manage', { op: 'launch', app: 'calc.exe' }, null)
    await approveComputerUseAction({ ...psReq, args: { op: 'launch', app: 'calc.exe' }, model: 'deepseek-chat' } as unknown as RuntimeCapabilityExecutionRequest, calcEvidence, { permissionState: reviewerPerm, providerToolCallIdentity: 'l2' })
    expect(requestBuiltinTool.mock.calls[1]?.[0]).toMatchObject({ tool: 'window_manage', forceUser: false })

    const calcWin = { windowId: 'hwnd:0x300', title: '计算器', exeName: 'CalculatorApp.exe', className: 'ApplicationFrameWindow', elevated: false }
    const actReq = { capability: { id: 'builtin.tool:act', kind: 'builtin.tool', name: 'act' }, args: { window_id: 'hwnd:0x300', action: 'click' }, model: 'deepseek-chat' } as unknown as RuntimeCapabilityExecutionRequest
    await approveComputerUseAction(actReq, computerUseActionEvidence('act', { window_id: 'hwnd:0x300', action: 'click', target_ref: '@s1:1' }, calcWin), { permissionState: reviewerPerm, providerToolCallIdentity: 'a1' })
    expect(requestBuiltinTool.mock.calls[2]?.[0]).toMatchObject({ tool: 'act', forceUser: false, sessionRemember: { kind: 'desktop_window', windowId: 'hwnd:0x300' } })
    await approveComputerUseAction(actReq, computerUseActionEvidence('act', { window_id: 'hwnd:0x300', action: 'click', target_ref: '@s1:2' }, calcWin), { permissionState: reviewerPerm, providerToolCallIdentity: 'a2' })
    expect(requestBuiltinTool).toHaveBeenCalledTimes(3)

    await approveComputerUseAction(actReq, computerUseActionEvidence('act', { window_id: 'hwnd:0x300', action: 'hotkey', keys: ['alt', 'f4'] }, calcWin), { permissionState: reviewerPerm, providerToolCallIdentity: 'a3' })
    expect(requestBuiltinTool).toHaveBeenCalledTimes(4)
    expect(requestBuiltinTool.mock.calls[3]?.[0]).toMatchObject({ forceUser: true })

    const visualArgs = { ...actReq.args, post_visual_region: [100, 100, 900, 900] }
    await approveComputerUseAction({ ...actReq, args: visualArgs }, computerUseActionEvidence('act', visualArgs, calcWin), {
      permissionState: { ...reviewerPerm, approvalSettings: { ...DEFAULT_PERMISSION_APPROVAL_SETTINGS, autoApproveReads: false } },
      providerToolCallIdentity: 'visual',
    })
    expect(requestBuiltinTool).toHaveBeenCalledTimes(5)
    expect(requestBuiltinTool.mock.calls[4]?.[0]).not.toHaveProperty('sessionRemember')

    for (const field of ['post_wait', 'live_frame']) {
      const args = { ...actReq.args, [field]: field === 'live_frame' ? 'fresh' : {} }
      const evidence = computerUseActionEvidence('act', args, calcWin)
      await approveComputerUseAction({ ...actReq, args }, evidence, {
        permissionState: { ...reviewerPerm, approvalSettings: { ...DEFAULT_PERMISSION_APPROVAL_SETTINGS, autoApproveReads: false } },
        providerToolCallIdentity: field,
      })
      expect(requestBuiltinTool.mock.calls.at(-1)?.[0]).not.toHaveProperty('sessionRemember')
    }
    expect(requestBuiltinTool).toHaveBeenCalledTimes(7)

    requestBuiltinTool.mockResolvedValueOnce({ approved: false, status: 'denied', message: 'User rejected launch' })
    await expect(approveComputerUseAction(psReq, psEvidence, { permissionState: reviewerPerm, providerToolCallIdentity: 'l3' }))
      .rejects.toBeInstanceOf(ComputerUseActionApprovalError)
  })
})
