// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  assertObjectJsonSchema,
  DEFAULT_HARNESS_CONFIG,
  createHarnessCore,
  createInMemoryHarnessStorage,
  type HarnessModelMessage,
  type HarnessModelRequest,
} from '@hongbaoshu/harness-core'
import type { DesktopControllerIdentity } from '@shared/computer-use/computerUseState'
import { resolveControlOverlayConfig } from '@shared/computer-use/controlOverlayTheme'
import { DEFAULT_PERMISSION_APPROVAL_SETTINGS } from '@shared/permissions/permissionApprovalSettings'
import type { RuntimeCapabilityExecutionRequest } from '@shared/runtime/runtimeCapabilityExecution'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../host/platform-composition', async (original) => ({
  ...await original<typeof import('../host/platform-composition')>(),
  desktopPlatform: { kind: 'windows', initialEnabled: true },
}))

import * as browserControlPlugin from '../browser/browser-control-plugin'
import * as diagnosticJournal from '../harness/runtime-events/diagnostic-journal'
import * as appStoragePaths from '../persistence/app-storage-paths'
import * as sessionFileAttachments from '../persistence/database/session-file-attachments'
import * as configStore from '../config/config-store'
import {
  currentSettingsApprovalHost,
  installSettingsApprovalHost,
  type SettingsApprovalHost,
} from '../config/settings-approval-host'
import { parseExtensionManifest } from '../extensions/extension-manifest'
import {
  readNativeAgentTaskProfiles,
  resolveNativeAgentTaskSettings,
} from '../harness/agents/agent-task-session'
import { createHbsHarnessCorePlanningInputTokenEstimator } from '../harness/model-adapters/harness-model-adapter'
import { encodeFixture } from '../providers/assets/test-support/image-fixtures.mts'
import { runtimeCapabilityProgramDataForModel } from '../providers/direct-api/runtime-tool-loop/runtime-capability-model-result-projection'
import { McpOperationError } from '../tools/mcp/mcp-diagnostics'
import { clearSessionOutOfBoundsGrants } from '../tools/permissions/session-out-of-bounds-grants'
import type { HbsTurnPermissionState } from '../tools/permissions/turn-permission-state'
import {
  approveComputerUseAction,
  canRememberComputerUseTargetWindow,
  ComputerUseActionApprovalError,
  computerUseActionEvidence,
} from './computer-use-action-approval'
import * as computerUsePlugin from './computer-use-plugin'
import { parseCompactObserveElements, projectComputerUseProgramData } from './computer-use-program-data'
import {
  boundObserveElementsText,
  canonicalizeWindowId,
  ComputerUseService,
  ComputerUseServiceError,
  MAX_OBSERVE_ELEMENTS_TEXT_BYTES,
  toSidecarOverlayWire,
} from './computer-use-service'
import { ComputerUseSidecarClient, type SidecarToolCallResult } from './sidecar-client'
import {
  ComputerUseCoordinateAnchorStore,
  createCropCoordinateAnchor,
  createSnapshotCoordinateAnchor,
  projectNormalizedBoxForModel,
  resolveComputerUseVisionBudget,
  rewriteObservationBodyCoordinatesForModel,
  toSidecarNormalizedPoint,
  toSidecarNormalizedRegion,
} from './vision-budget-adapter'
import { resolveVerifiedComputerUseSidecarBinary } from './windows-desktop'

const TINY_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg=='

function makeIdentity(rootSessionId: string, sessionId = rootSessionId): DesktopControllerIdentity {
  return {
    sessionId,
    rootSessionId,
    turnId: `turn-${rootSessionId}`,
    callId: `call-${rootSessionId}`,
    actor: sessionId === rootSessionId ? 'main-agent' : 'agent-task',
    label: `Session ${rootSessionId}`,
  }
}

function makeSidecarClient(
  callTool: ComputerUseSidecarClient['callTool'] | ReturnType<typeof vi.fn>,
  configureOverlay: ComputerUseSidecarClient['configureOverlay'] | ReturnType<typeof vi.fn> = vi.fn(async () => {}),
): ComputerUseSidecarClient {
  return {
    callTool,
    isAlive: () => true,
    configureOverlay,
    notifyTurnEnded: vi.fn(async () => {}),
    shutdown: vi.fn(async () => {}),
  } as unknown as ComputerUseSidecarClient
}

function jsonSidecarResult(payload: unknown, extras: SidecarToolCallResult['content'] = [], isError = false): SidecarToolCallResult {
  return { isError, content: [{ type: 'text', text: JSON.stringify(payload) }, ...extras] }
}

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

  it('requires independent decisions for desktop shares and never remembers portal or workbench windows', async () => {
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

    requestBuiltinTool.mockResolvedValueOnce({ approved: false, status: 'denied', message: 'User rejected launch' })
    await expect(approveComputerUseAction(psReq, psEvidence, { permissionState: reviewerPerm, providerToolCallIdentity: 'l3' }))
      .rejects.toBeInstanceOf(ComputerUseActionApprovalError)
  })
})

describe('ComputerUseService lease, coordinates, safety fuse, overlays, and live Win32 sidecar', () => {
  const services: ComputerUseService[] = []

  afterEach(async () => {
    while (services.length > 0) await services.pop()?.shutdown()
  })

  it('hands control to the oldest active waiter, removes aborted requests and immediately refuses a paused lease', async () => {
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(vi.fn(async () => jsonSidecarResult({ status: 'ok' }))) })
    services.push(service)
    const call = (id: string, signal?: AbortSignal) => service.executeTool({ toolName: 'window_manage', identity: makeIdentity(id),
      args: { op: 'list' }, ...(signal ? { signal } : {}) })
    await call('a')
    const controller = new AbortController()
    const skipped = expect(call('skip', controller.signal)).rejects.toThrow()
    const b = call('b'), c = call('c')
    controller.abort()
    await skipped
    expect(service.getState().queuedControllers?.map(item => item.rootSessionId)).toEqual(['b', 'c'])
    await service.finishTurn('a')
    expect((await b).ok).toBe(true)
    expect(service.getState().controllerLabel).toBe('Session b')
    await service.finishTurn('b')
    expect((await c).ok).toBe(true)
    await service.pause('c')
    await expect(call('d')).rejects.toMatchObject({ reasonCode: 'desktop_lease_busy', message: expect.stringContaining('Session c') })
  })

  it('warms the selected live monitor once and retries only a rejected undelivered action after elevation', async () => {
    const { livePerception } = await import('../voice/live-perception-coordinator')
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const ready = vi.spyOn(computerUsePlugin, 'isComputerUsePluginReady').mockReturnValue(true)
    const id = 'monitor:primary'
    const identity = makeIdentity('live-ops')
    const progress = vi.spyOn(livePerception, 'reportExecutionProgress')
    const target = { window_id: id, title: id, shared_desktop: true }
    let granted = false
    let delivered = false
    const share = jsonSidecarResult({ status: 'ok', window_id: id, target_window: target })
    const normal = vi.fn(async (name: string, _args: Record<string, unknown>) => name === 'window_manage' ? share
      : jsonSidecarResult({ status: 'error', error_code: 'ERR_UIPI_ELEVATION_REQUIRED',
        delivery: delivered ? 'delivered_unverified' : 'not_delivered' }, [], true))
    const elevated = vi.fn(async (name: string, _args: Record<string, unknown>) => name === 'window_manage' ? share : jsonSidecarResult({ status: 'ok' }))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(normal), elevatedSidecarClient: makeSidecarClient(elevated) })
    services.push(service)
    vi.spyOn(service, 'isElevationGranted').mockImplementation(() => granted)
    const { callId } = await livePerception.start({ sessionId: identity.sessionId, rootSessionId: identity.rootSessionId,
      actorLabel: '实时控制', actorKind: 'chat' }, false, async id => ({ ok: true, callId: id }), async () => true)
    try {
      livePerception.authorizeSource(callId!, { sourceKind: 'screen', monitorId: id })
      livePerception.tap({ callId, frame: { sourceKind: 'screen', width: 1, height: 1, capturedAt: 1, data: '/9j/', mimeType: 'image/jpeg' } })
      await vi.waitFor(() => expect(normal.mock.calls[0]?.[1]).toMatchObject({ op: 'share', monitor_id: id }))
      const act = (step: Record<string, unknown>) => service.executeTool({ identity, toolName: 'act', args: { window_id: id, ...step } })
      expect(await act({ action: 'click', point: [321, 600], hold_ms: 700 })).toMatchObject({
        errorCode: 'ERR_UIPI_ELEVATION_REQUIRED', errorMessage: expect.stringContaining('管理员') })
      expect(normal.mock.calls[1]?.[1]).toMatchObject({ point: [321, 600], hold_ms: 700 })
      expect(elevated).not.toHaveBeenCalled()
      delivered = true
      const step = { action: 'move_relative', relative_delta: [-58, 18] }
      await act(step)
      expect(elevated).not.toHaveBeenCalled()
      delivered = false
      vi.spyOn(service, 'ensurePersistentElevationSynced').mockImplementation(async force => { if (force) granted = true })
      progress.mockClear()
      expect((await act({ ...step, title: '调整视角' })).ok).toBe(true)
      expect(progress).toHaveBeenCalledExactlyOnceWith(identity.sessionId,
        expect.objectContaining({ kind: 'step', toolName: 'act', stepTitle: '调整视角' }))
      expect(progress.mock.invocationCallOrder[0]).toBeLessThan(elevated.mock.invocationCallOrder[0]!)
      expect(elevated.mock.calls.map(row => row[0])).toEqual(['window_manage', 'act'])
      expect(elevated.mock.calls[1]?.[1]).toMatchObject(step)
      await expect(act({ ...step, relative_delta: [0, 0] })).rejects.toMatchObject({ reasonCode: 'ERR_INVALID_ARGS' })
      await expect(act({ batch: [{ action: 'hotkey', keys: ['w'], hold_ms: 5001 }] })).rejects.toMatchObject({ reasonCode: 'ERR_INVALID_ARGS' })
    } finally {
      await service.finishTurn(identity.rootSessionId)
      livePerception.end(callId!)
      progress.mockRestore()
      platform.mockRestore()
      ready.mockRestore()
    }
  })

  it('composites only committed guides from the active grant and drops stale monitor updates', async () => {
    const { livePerception } = await import('../voice/live-perception-coordinator')
    const id = 'monitor:primary'
    const identity = makeIdentity('live-guides')
    const target = { window_id: id, title: id, shared_desktop: true }
    const send = vi.fn(async (name: string, _args: Record<string, unknown>) => jsonSidecarResult(name === 'window_manage'
      ? { status: 'ok', target_window: target } : { status: 'ok', delivery: 'delivered_verified' }))
    const client = makeSidecarClient(send)
    let finish!: (value: { png: string; box: readonly [number, number, number, number] }) => void
    const read = vi.fn(async () => new Promise<{ png: string; box: readonly [number, number, number, number] }>(resolve => { finish = resolve }))
    Object.assign(client, { readGuides: read })
    const service = new ComputerUseService({ sidecarClient: client })
    services.push(service)
    const receive = vi.fn()
    const previous = livePerception.guideDelivery
    livePerception.guideDelivery = receive
    const { callId } = await livePerception.start({ sessionId: identity.sessionId, rootSessionId: identity.rootSessionId,
      actorLabel: '画面', actorKind: 'chat' }, false, async key => ({ ok: true, callId: key }), async () => true)
    try {
      livePerception.authorizeSource(callId!, { sourceKind: 'screen', monitorId: id })
      const frame = { sourceKind: 'screen', width: 1920, height: 1080, capturedAt: 1, data: '/9j/', mimeType: 'image/jpeg' }
      livePerception.tap({ callId, guideKey: 'first', frame })
      const act = (extra: Record<string, unknown>) => service.executeTool({ identity, toolName: 'act', args: { action: 'annotate', window_id: id, ...extra } })
      await act({ annotation_frame: [1920, 1080], point: [1440, 540], label: '🎉', style: 'text' })
      expect(send.mock.calls.at(-1)?.[1]).toMatchObject({ point: [750, 500] })
      expect(read).toHaveBeenCalledOnce()
      expect(service.recentGuideTarget('other')).toBeUndefined()
      expect(service.recentGuideTarget(identity.sessionId)).toBe(id)
      finish({ png: 'first-patch', box: [0,0,1,1] })
      await vi.waitFor(() => expect(receive).toHaveBeenCalledWith({ type: 'guide_patch', callId, patch: { key: 'first', png: 'first-patch', box: [0,0,1,1] } }))
      await act({ edit: { op: 'scale', scale: 2, target: 'last_text' } })
      expect(read).toHaveBeenCalledTimes(2)
      livePerception.authorizeSource(callId!, { sourceKind: 'screen', monitorId: id })
      livePerception.tap({ callId, guideKey: 'second', frame })
      expect(livePerception.tap({ callId, guideKey: 'first', frame })).toBe(false)
      finish({ png: 'stale-patch', box: [0,0,1,1] })
      await vi.waitFor(() => expect(client.configureOverlay).toHaveBeenCalledWith({ clear_annotations: true }))
      expect(JSON.stringify(receive.mock.calls)).not.toContain('stale-patch')
    } finally {
      livePerception.end(callId!)
      livePerception.guideDelivery = previous
    }
  })

  it('keeps the local shield and drops stale clicks on a switch, shares only the selected display and preserves passive annotations', async () => {
    const calls: Record<string, unknown>[] = []
    const id = 'monitor:primary'
    const target = { window_id: id, title: id, shared_desktop: true }
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(vi.fn(async (_name: string, args: Record<string, unknown>) => {
      calls.push(args)
      if (args.op === 'share') return jsonSidecarResult({ status: 'ok', target_window: target })
      if (args.action === 'click') return jsonSidecarResult({ status: 'error', error_code: 'ERR_HOST_WINDOW_PROTECTED' }, [], true)
      return jsonSidecarResult({ status: 'ok' })
    })) })
    services.push(service)
    const identity = makeIdentity('a')
    const act = (args: Record<string, unknown>) => service.executeTool({ toolName: 'act', identity, args, apiProvider: 'xai', model: 'grok-4.7' })
    const local = { window_id: 'hwnd:0x111', action: 'annotate', annotations: [{ style: 'circle', region: [20, 30, 90, 100] }] }
    await act(local)
    expect(calls[0]).toMatchObject({ _overlay: { lock_input: true }, annotations: local.annotations })
    const current = act(local)
    const stale = expect(act({ ...local, action: 'click' })).rejects.toMatchObject({ reasonCode: 'USER_INTERRUPTED' })
    const sharing = service.executeTool({ toolName: 'window_manage', identity, args: { op: 'share', source: 'monitor' } })
    await current
    await stale
    await sharing
    expect(service.getState().targetScope).toBe('desktop')
    expect(calls.at(-1)).toMatchObject({ _overlay: { cursor_only: true, lock_input: false } })
    expect(service.ownsMonitor('b', id)).toBe(false)
    const result = await act({ window_id: id, action: 'click', point: [50, 50], control_epoch: 4567, allow_protected_host_window: true, approved_host_window_id: 'hwnd:0x111' })
    expect(result.errorCode).toBe('ERR_HOST_WINDOW_PROTECTED')
    expect(calls.at(-1)).not.toHaveProperty('allow_protected_host_window')
    expect(calls.at(-1)).not.toHaveProperty('approved_host_window_id')
    expect(Number(calls.at(-1)?.control_epoch)).toBeGreaterThan(Number(calls[0]?.control_epoch))
    expect(Number(calls.at(-1)?.control_epoch)).not.toBe(4567)
    await service.finishTurn('a')
    expect(service.ownsMonitor('a', id)).toBe(false)
    for (const action of ['annotate', 'clear_annotations']) {
      expect(computerUseActionEvidence('act', { action }, null).kind).toBe('observation')
    }
  })

  it('prevents a voice canvas edit from becoming a Paint overlay, while keeping pointer guides available', async () => {
    const admission = await import('../session-operations/main-session-operation-admission')
    const voice = await import('../voice/voice-delegated-turn')
    const active = vi.spyOn(admission, 'getActiveMainSessionInputId').mockReturnValue('voice-user-1')
    const origin = vi.spyOn(voice, 'voiceDelegationForInput')
    try {
      const identity = makeIdentity('canvas')
      const window_id = 'hwnd:0x12'
      const callTool = vi.fn(async (tool: string, _args: Record<string, unknown>) => tool === 'window_manage'
        ? jsonSidecarResult({ status: 'ok', windows: [{ window_id, exe_name: 'mspaint.exe', title: '未命名 - 画图' }] })
        : jsonSidecarResult({ status: 'ok' }))
      const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
      services.push(service)
      await service.executeTool({ toolName: 'window_manage', identity, args: { op: 'list' } })
      const act = (args: Record<string, unknown>) => service.executeTool({ toolName: 'act', identity, args: { window_id, ...args } })
      const mark = { action: 'annotate', annotations: [{ style: 'circle', region: [40, 50, 110, 120] }] }
      origin.mockReturnValue({ schemaVersion: 1, internal: true, spokenRequest: '帮我画个蓝色的圈, 然后在右边画个橙色的正方形' })
      await expect(act(mark)).rejects.toMatchObject({ reasonCode: 'ERR_INVALID_ARGS' })
      expect(origin).toHaveBeenCalledWith('canvas', 'voice-user-1')
      expect(callTool).toHaveBeenCalledTimes(1)
      const drag = { action: 'drag', point: [40, 50], to_point: [110, 120] }
      await act(drag)
      expect(callTool.mock.calls.at(-1)?.[1]).toMatchObject(drag)
      origin.mockReturnValue({ schemaVersion: 1, internal: true, spokenRequest: '圈出画图的橡皮擦' })
      await act(mark)
      expect(callTool.mock.calls.at(-1)?.[1]).toMatchObject(mark)
    } finally {
      active.mockRestore()
      origin.mockRestore()
    }
  })

  it.each(['ready', 'tab-change', 'share-ended', 'hangup', 'steer', 'secret', 'article'] as const)(
    'keeps a voice browser task pending for manual verification (%s)', async scenario => {
      const { livePerception } = await import('../voice/live-perception-coordinator')
      const admission = await import('../session-operations/main-session-operation-admission')
      const voice = await import('../voice/voice-delegated-turn')
      const identity = makeIdentity('voice-browser')
      const window_id = 'hwnd:0x120'
      const monitorId = 'monitor:primary'
      const win = { window_id, exe_name: 'msedge.exe', foreground: true, pid: 1234, visible_monitor_id: monitorId, title: 'Shop' }
      const { callId } = await livePerception.start({ sessionId: identity.sessionId, rootSessionId: identity.rootSessionId,
        actorLabel: 'test', actorKind: 'chat' }, false, async key => ({ ok: true, callId: key }), async () => true)
      const active = vi.spyOn(admission, 'getActiveMainSessionInputId').mockReturnValue('voice-user-browser')
      const origin = vi.spyOn(voice, 'voiceDelegationForInput').mockReturnValue({
        schemaVersion: 1, internal: true, callId, spokenRequest: '用 Edge 打开商城，搜索台灯',
      })
      const overlay = vi.fn(async () => {})
      let reads = 0
      const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
        if (name === 'window_manage') return jsonSidecarResult({ status: 'ok', windows: [win] })
        expect(name).toBe('observe')
        const id = 'snap_' + ++reads
        const challenge = reads === 1 || scenario === 'ready' && reads === 2
        const page = [
          '[edit] [0,0,100,50] "地址和搜索栏" aid=view_1017 val="https://shop.example/"',
          '[document] [0,50,1000,950] "Shop" aid=RootWebArea',
          ...(challenge ? [
            scenario === 'article' ? '[text] [1,1,50,50] "Human verification"' : '[document] [1,1,50,50] "Human verification" aid=RootWebArea',
            '[text] [1,1,50,50] "Press &amp; hold to confirm you are a human"',
          ] : ['[combobox] [10,20,90,50] "搜索商品" aid=search']),
          ...(scenario === 'secret' ? ['[edit] [1,1,50,50] "Password" {password}'] : []),
          ...(scenario === 'tab-change' && reads > 1 ? ['[tab_item] [0,0,20,30] "Another tab"'] : []),
          '[tab_item] [20,0,40,30] "Shop" {selected,ops=invoke}',
        ]
        if (reads > 1) expect(args).toMatchObject({ window_id, mode: 'skeleton', skip_ocr: true, force_vision: false })
        return jsonSidecarResult({ status: 'ok', window_id, window_title: win.title, exe_name: win.exe_name, snapshot_id: id },
          [{ type: 'text', text: page.map((line, i) => '@' + id + ':' + (i + 1) + ' ' + line).join('\n') }])
      })
      const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool, overlay) })
      services.push(service)
      try {
        livePerception.authorizeSource(callId!, { sourceKind: 'screen', monitorId })
        livePerception.tap({ callId, frame: { sourceKind: 'screen', width: 1280, height: 720,
          capturedAt: 1, mimeType: 'image/jpeg', data: '/9j/' } })
        const waiting = vi.fn()
        const read = service.executeTool({ toolName: 'observe', identity, args: { window_id },
          waitForUser: async work => { waiting(); return work() } })
        if (scenario === 'article' || scenario === 'secret') {
          expect((await read).data.snapshot_id).toBe('snap_1')
          expect(waiting).not.toHaveBeenCalled()
          return
        }
        await vi.waitFor(() => expect(waiting).toHaveBeenCalledTimes(1))
        expect(service.getState()).toMatchObject({ waitingForScene: true, activeStepTitle: '等待你完成人机验证' })
        expect(overlay).toHaveBeenCalledWith({ user_wait: true })
        if (scenario === 'hangup') livePerception.end(callId!, true, true)
        if (scenario === 'share-ended') livePerception.tap({ callId, frame: null })
        if (scenario === 'steer') service.yieldToSteering(identity.sessionId)
        const result = await read
        if (scenario === 'ready') {
          expect(result.ok).toBe(true)
          expect(result.data.snapshot_id).toBe('snap_3')
          expect(result.data.elements_text).toContain('搜索商品')
          expect(result.data.elements_text).not.toContain('Human verification')
        } else {
          expect(result.ok).toBe(false)
          expect(result.data.elements_text).toBeUndefined()
          expect(reads).toBe(scenario === 'tab-change' ? 2 : 1)
        }
        expect(callTool.mock.calls.every(([name]) => name === 'observe' || name === 'window_manage')).toBe(true)
      } finally {
        livePerception.end(callId!)
        origin.mockRestore()
        active.mockRestore()
      }
    },
  )

  it('keeps marks until cleared, stopped or handed to a different desktop owner', async () => {
    const send = vi.fn(async () => jsonSidecarResult({ status: 'ok' }))
    const client = makeSidecarClient(send)
    const service = new ComputerUseService({ sidecarClient: client })
    services.push(service)
    const draw = async (root: string) => {
      const identity = makeIdentity(root)
      await service.executeTool({ identity, toolName: 'act', args: {
        action: 'annotate', window_id: 'hwnd:0x111', style: 'box', region: [10, 10, 40, 40], ttl_ms: 20_000,
      } })
      await service.finishTurn(root, identity.turnId)
    }
    await draw('a')
    await draw('a')
    expect(send).toHaveBeenLastCalledWith('act', expect.not.objectContaining({ ttl_ms: expect.anything() }), expect.anything())
    expect(client.notifyTurnEnded).toHaveBeenLastCalledWith('turn_ended', false)
    await service.stop('other')
    await service.clearAnnotations('other')
    expect(client.configureOverlay).not.toHaveBeenCalledWith({ clear_annotations: true })
    await draw('b')
    expect(client.configureOverlay).toHaveBeenCalledWith({ clear_annotations: true })
    vi.mocked(client.configureOverlay).mockClear()
    await service.stop('b')
    expect(client.configureOverlay).toHaveBeenCalledWith({ clear_annotations: true })
    await draw('b')
    const clear = () => service.executeTool({ identity: makeIdentity('b'), toolName: 'act', args: { action: 'clear_annotations' } })
    vi.mocked(client.configureOverlay).mockRejectedValueOnce(new Error('unavailable'))
    await expect(clear()).rejects.toMatchObject({ reasonCode: 'ERR_INTERNAL' })
    await expect(clear()).resolves.toMatchObject({ ok: true })
    vi.mocked(client.configureOverlay).mockClear()
    await clear()
    expect(client.configureOverlay).not.toHaveBeenCalled()
    expect(send).toHaveBeenCalledTimes(4)
  })

  it.runIf(process.platform === 'win32')('yields remaining desktop steps to a correction without throwing away partial delivery', async () => {
    const identity = makeIdentity('steering', 'active-child')
    const configure = vi.fn(async () => {})
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(async (...[, args, options]: Parameters<ComputerUseSidecarClient['callTool']>) => {
      options?.onInputWait?.(true)
      expect(service.getState().activeStepTitle).toBe('等待你用完键鼠')
      service.yieldToSteering('other')
      expect(service.controlEpochFor('steering')).toBe(args.control_epoch)
      options?.onInputWait?.(false)
      expect(service.getState().activeStepTitle).toBe('翻页')
      service.yieldToSteering('steering')
      expect(options?.signal?.aborted).toBe(false)
      expect(configure).toHaveBeenCalledWith({ yield_before_epoch: Number(args.control_epoch) + 1 })
      return jsonSidecarResult({ status: 'error', error_code: 'ERR_CANCELLED', completed_steps: 1,
        total_steps: 2, delivery: 'delivered_unverified' }, [], true)
    }, configure) })
    services.push(service)
    const result = await service.executeTool({ toolName: 'act', identity, args: { window_id: 'hwnd:0x11',
      title: '翻页', batch: Array.from({ length: 2 }, () => ({ action: 'hotkey', keys: ['PageDown'] })) } })
    expect(result).toMatchObject({ errorCode: 'ERR_ACTION_SUPERSEDED',
      data: { completed_steps: 1, delivery: 'delivered_unverified', retry: 'unsafe', observation_required: true } })
  })

  it('never delivers a parked action after handoff before re-observing', async () => {
    const identity = makeIdentity('paused-page')
    const call = vi.fn(async () => jsonSidecarResult({ status: 'ok', window_id: 'hwnd:0x11' }))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(call) })
    services.push(service)
    const observe = () => service.executeTool({ identity, toolName: 'observe', args: { window_id: 'hwnd:0x11' } })
    const act = () => service.executeTool({ identity, toolName: 'act', args: { window_id: 'hwnd:0x11', action: 'hotkey', keys: ['F5'] } })
    await observe()
    await service.pause(identity.sessionId)
    const parked = expect(act()).rejects.toMatchObject({ reasonCode: 'ERR_STALE_REF', targetStarted: false })
    await service.resume(identity.sessionId)
    await parked
    await expect(act()).rejects.toMatchObject({ reasonCode: 'ERR_STALE_REF' })
    expect(call).toHaveBeenCalledOnce()
    await observe()
    expect((await act()).ok).toBe(true)
  })

  it('requires an observation of the actual target even if the paused turn has already ended', async () => {
    const identity = makeIdentity('handoff-across-turns')
    const call = vi.fn(async (_name: string, args: Record<string, unknown>) =>
      jsonSidecarResult({ status: 'ok', window_id: args.window_id }))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(call) })
    services.push(service)
    const windowId = 'hwnd:0x321'
    await service.executeTool({ identity, toolName: 'observe', args: { window_id: windowId } })
    await service.pause(identity.sessionId)
    await service.finishTurn(identity.sessionId, identity.turnId)
    expect((await service.resume(identity.sessionId)).requiresContinuationTurn).toBe(true)
    const next = { ...identity, turnId: 'continuation' }
    const act = () => service.executeTool({ identity: next, toolName: 'act',
      args: { action: 'hotkey', keys: ['F5'], window_id: windowId } })
    await expect(act()).rejects.toMatchObject({ reasonCode: 'ERR_STALE_REF', targetStarted: false })
    await service.executeTool({ identity: next, toolName: 'observe', args: { window_id: 'hwnd:0x999' } })
    await expect(act()).rejects.toMatchObject({ reasonCode: 'ERR_STALE_REF', targetStarted: false })
    expect(call).toHaveBeenCalledTimes(2)
    await service.executeTool({ identity: next, toolName: 'observe', args: { window_id: windowId } })
    expect((await act()).ok).toBe(true)
  })

  it.runIf(process.platform === 'win32')('hides legacy timing and automatic act feedback choices from new declarations', async () => {
    const { currentDesktopBackend } = await import('./desktop-backend')
    const project = await currentDesktopBackend()!.prepareTools()
    const properties = { auto_observe: { type: 'string' }, ttl_ms: { type: 'integer' }, post_visual_region: { type: 'array' } }
    const tool = { name: 'act', parameters: { properties }, description: 'Act' } as const
    expect(project(tool)?.parameters.properties).toEqual({ post_visual_region: properties.post_visual_region })
    expect(project({ ...tool, name: 'window_manage' })?.parameters.properties).toEqual(properties)
    expect(properties.auto_observe).toBeDefined()
    const act = project({ ...tool, parameters: { properties: { window_id: {}, post_observe_ref: {} }, required: ['window_id'] } })
    expect(act?.parameters.required).toEqual([])
    expect(Object.keys(act?.parameters.properties ?? {})).toEqual(['window_id'])
    const read = project({ name: 'observe', description: '', parameters: {
      properties: { inspect: {}, since_snapshot_id: {}, force_vision: {}, mode: {} },
    } })
    expect(read?.parameters.properties).toEqual({ inspect: {}, mode: expect.objectContaining({ enum: ['skeleton', 'full'] }) })
  })

  it('keeps the epoch on recoverable physical collisions and stale targets, invalidates it on hard takeover', async () => {
    const issued: unknown[] = []
    const errors = ['ERR_INPUT_COLLISION', 'ERR_STALE_REF', 'USER_INTERRUPTED']
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(vi.fn(async (_name: string, args: Record<string, unknown>) => {
      issued.push(args.control_epoch)
      return jsonSidecarResult({ status: 'error', error_code: errors.shift() }, [], true)
    })) })
    services.push(service)
    const identity = makeIdentity('input')
    const act = () => service.executeTool({ toolName: 'act', identity, args: { action: 'hotkey', keys: ['F5'], window_id: 'hwnd:0x11' } })
    for (const errorCode of ['ERR_INPUT_COLLISION', 'ERR_STALE_REF']) {
      expect(await act()).toMatchObject({ errorCode, errorMessage: expect.stringContaining('observe'), data: { observation_required: true } })
    }
    await act()
    expect(new Set(issued).size).toBe(1)
    expect(service.controlEpochFor(identity.rootSessionId)).not.toBe(issued[0])
  })

  it('suppresses the local perimeter during a watch and restores it on stop', async () => {
    const { livePerception } = await import('../voice/live-perception-coordinator')
    const callTool = vi.fn().mockResolvedValue(jsonSidecarResult({ status: 'ok' }))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const input = { toolName: 'observe' as const, args: { window_id: 'hwnd:0x123' }, identity: makeIdentity('s') }
    livePerception.beginWatch({ sessionId: 's', rootSessionId: 's', actorLabel: 's', actorKind: 'plugin' },
      { sourceKind: 'window', windowId: 'hwnd:0x123' }, 'done')
    try {
      await service.executeTool(input)
      expect(callTool.mock.calls.at(-1)?.[1]._overlay).toMatchObject({ cursor_only: true, lock_input: false })
    } finally { livePerception.stopWatch() }
    await service.executeTool(input)
    expect(callTool.mock.calls.at(-1)?.[1]._overlay).toMatchObject({ lock_input: true })
  })

  it('keeps legacy crop default and rejects invalid recording scopes and timing before native dispatch', async () => {
    const callTool = vi.fn(async () => jsonSidecarResult({ status: 'ok' }))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const identity = makeIdentity('record')
    const inspect = (args: Record<string, unknown>) => service.executeTool({ toolName: 'inspect_visual', identity, args })
    expect(computerUseActionEvidence('inspect_visual', { action: 'record_clip', audio: 'system_exclude_hbs' }, null)).toMatchObject({
      kind: 'high_risk', riskReason: 'record_system_audio',
    })
    await inspect({ snapshot_id: 's1', target_ref: '@s1:1', _recording: { directory: 'untrusted' } })
    expect(callTool).toHaveBeenCalledWith('inspect_visual', expect.not.objectContaining({ _recording: expect.anything() }), expect.anything())
    for (const args of [{ action: 'record_clip', durationMs: 999 }, { action: 'record_clip', durationMs: 60001 },
      { action: 'record_start', maxDurationMs: 120001 }, { action: 'record_start', audio: 'mic' },
      { action: 'record_start', camera: 'usb', audio: 'process' }, { action: 'record_stop', durationMs: 1000 },
      { action: 'record_checkpoint', durationMs: 1000 }, { action: 'record_checkpoint', maxDurationMs: 999 },
      { action: 'record_checkpoint', region: [0, 0, 500, 500] }, { action: 'record_checkpoint', camera: 'usb' }]) {
      await expect(inspect(args)).rejects.toMatchObject({ reasonCode: 'ERR_INVALID_ARGS' })
    }
    expect(callTool).toHaveBeenCalledTimes(1)
  })

  it.each(['turn', 'goal', 'end'] as const)('keeps only the authorized recording across checkpoints (%s)', async mode => {
    let recordDir = ''
    const storageRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hbs-cu-rec-'))
    const storageSpy = vi.spyOn(appStoragePaths, 'resolveAppStorageBaseDir').mockReturnValue(storageRoot)
    const configSpy = vi.spyOn(configStore, 'loadConfig').mockReturnValue({} as ReturnType<typeof configStore.loadConfig>)
    const mp4Header = Buffer.from([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32])
    const retainSpy = vi.spyOn(sessionFileAttachments, 'retainSessionRecording').mockImplementation(async (_sessionId, source) => {
      const idx = retainSpy.mock.calls.length
      const attachmentId = `recording-${String(idx).padStart(32, 'a')}-mp4`
      return {
        attachmentId,
        attachmentUri: `hongbaoshu://attachment/${attachmentId}`,
        name: `${attachmentId}.mp4`,
        mimeType: 'video/mp4',
        byteLength: typeof source === 'object' && 'byteLength' in source ? source.byteLength : 0,
        sha256: `sha256:${String(idx).padStart(64, 'b')}`,
      }
    })
    const callTool = vi.fn(async (_name: string, args: Record<string, unknown>) => {
      if (args.action === 'record_start') {
        recordDir = (args._recording as { directory: string }).directory
        return jsonSidecarResult({ status: 'recording', maxDurationMs: 30000, window_id: 'hwnd:0x42' })
      }
      if (args.action === 'record_checkpoint') {
        fs.writeFileSync(path.join(recordDir, 'clip-1.mp4'), mp4Header)
        return jsonSidecarResult({
          status: 'completed', file: 'clip-1.mp4', segmentIndex: 1, recordingActive: true,
          window_id: 'hwnd:0x42', durationMs: 1200, width: 1280, height: 720, fps: 10,
          hasAudio: false, audioCapture: 'disabled', autoFinalized: false,
        })
      }
      if (args.action === 'record_stop') {
        fs.writeFileSync(path.join(recordDir, 'clip-2.mp4'), Buffer.concat([mp4Header, Buffer.from('seg2')]))
        return jsonSidecarResult({
          status: 'completed', file: 'clip-2.mp4', segmentIndex: 2, recordingActive: false,
          window_id: 'hwnd:0x42', durationMs: 1500, width: 1280, height: 720, fps: 10,
          hasAudio: false, audioCapture: 'disabled', autoFinalized: false,
        })
      }
      return jsonSidecarResult({ status: 'ok' })
    })
    const client = makeSidecarClient(callTool)
    const service = new ComputerUseService({ sidecarClient: client })
    services.push(service)
    const goal = new AbortController()
    const identity = makeIdentity('record-checkpoint')
    let turnId = identity.turnId
    let call = 0
    const inspect = (args: Record<string, unknown>) => service.executeTool({
      toolName: 'inspect_visual', identity: { ...identity, turnId, callId: 'capture-' + ++call }, args,
      ...(mode !== 'turn' && { goalSignal: goal.signal }),
    })
    try {
      const started = await inspect({ action: 'record_start', window_id: 'hwnd:0x42', audio: 'none' })
      expect(started.ok).toBe(true)
      expect(started.data).toMatchObject({ status: 'recording', maxDurationMs: 30000 })

      if (mode !== 'turn') {
        await service.finishTurn(identity.sessionId, turnId)
        expect(client.notifyTurnEnded).toHaveBeenLastCalledWith('turn_ended', false, true)
        expect(service.getState().status).toBe('idle')
        turnId = 'continued'
        if (mode === 'end') {
          goal.abort()
          await vi.waitFor(() => expect(fs.existsSync(recordDir)).toBe(false))
          expect(client.notifyTurnEnded).toHaveBeenLastCalledWith('stop', false)
          expect(retainSpy).not.toHaveBeenCalled()
          return
        }
        expect((await inspect({ action: 'record_stop', window_id: 'hwnd:0x77' })).ok).toBe(false)
      }
      const seg1 = await inspect({ action: 'record_checkpoint', window_id: 'hwnd:0x42', maxDurationMs: 45000 })
      expect(seg1.ok).toBe(true)
      expect(seg1.data).toMatchObject({
        status: 'completed',
        source: 'window',
        recordingActive: true,
        segmentIndex: 1,
        autoFinalized: false,
        durationMs: 1200,
      })
      expect(fs.existsSync(path.join(recordDir, 'clip-1.mp4'))).toBe(false)
      expect(fs.existsSync(recordDir)).toBe(true)

      const seg2 = await inspect({ action: 'record_stop', window_id: 'hwnd:0x42' })
      expect(seg2.ok).toBe(true)
      expect(seg2.data).toMatchObject({
        status: 'completed',
        source: 'window',
        recordingActive: false,
        segmentIndex: 2,
        autoFinalized: false,
        durationMs: 1500,
      })
      expect(seg2.data.attachmentUri).not.toBe(seg1.data.attachmentUri)
      expect(fs.existsSync(recordDir)).toBe(false)
      expect(retainSpy).toHaveBeenCalledTimes(2)
    } finally {
      retainSpy.mockRestore()
      storageSpy.mockRestore()
      configSpy.mockRestore()
      fs.rmSync(storageRoot, { recursive: true, force: true })
    }
  })

  it('keeps repeated wheel input in a single lease, can change pace and reverse, and never delivers a later step after stop', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const identity = makeIdentity('reading')
    const window_id = 'hwnd:0x123'
    const ticks: number[] = []
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'window_manage') return jsonSidecarResult({ status: 'ok', windows: [{ window_id, pid: 17, title: 'Page', foreground: true }] })
      expect(name).toBe('act')
      expect(args).not.toHaveProperty('scroll_mode')
      const delta = args.scroll_delta as number[]
      ticks.push(delta[1]!)
      return jsonSidecarResult({ status: 'ok', feedback: { vertical_scroll_percent: ticks.length } })
    })
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const job = service.executeTool({ toolName: 'act', identity, args: { window_id, action: 'scroll', scroll_mode: 'continuous', scroll_speed: 'slow' } })
    await vi.waitFor(() => expect(ticks).toEqual([-1]))
    expect(service.getState()).toMatchObject({ scrolling: true, activeStepTitle: '缓慢滚动' })
    expect(service.controlScroll('other', 'stop')).toBe(false)
    service.controlScroll('reading', 'faster')
    service.controlScroll('reading', 'reverse')
    await vi.waitFor(() => expect(ticks).toEqual([-1, 3]))
    expect(service.controlScroll('reading', 'stop')).toBe(true)
    expect(await job).toMatchObject({ ok: true, data: { completed_steps: 2, reason: 'stopped', reached_edge: false } })
    expect(service.controlScroll('reading', 'stop')).toBe(false)
    expect(service.getState().scrolling).toBeFalsy()
  })

  it('parks a continuous scroll, observes again on resume and stops if another window takes focus', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const identity = makeIdentity('handover')
    const window_id = 'hwnd:0x123'
    const names: string[] = []
    let actions = 0
    const callTool = vi.fn(async (name: string) => {
      names.push(name)
      if (name === 'window_manage') return jsonSidecarResult({ status: 'ok', windows: [{ window_id, pid: 17, title: 'Page', foreground: actions < 2 }] })
      if (name === 'observe') return jsonSidecarResult({ status: 'ok', window_id, snapshot_id: 'fresh' })
      actions++
      return jsonSidecarResult({ status: 'ok', feedback: { vertical_scroll_percent: actions } })
    })
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const job = service.executeTool({ toolName: 'act', identity, args: { window_id, action: 'scroll', scroll_mode: 'to_edge' } })
    await vi.waitFor(() => expect(actions).toBe(1))
    await service.pause('handover')
    expect(service.controlScroll('handover', 'faster')).toBe(false)
    await service.resume('handover')
    expect(await job).toMatchObject({ ok: false, data: { completed_steps: 2, reason: 'target_changed', reached_edge: false } })
    expect(names).toEqual(['window_manage', 'act', 'window_manage', 'observe', 'act', 'window_manage'])
  })

  it.each(['step-back', 'pause-switch'] as const)('does not keep scrolling after %s', async mode => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const window_id = 'hwnd:0x35'
    const ticks: number[] = []
    const win = { window_id, title: 'Reader', pid: 17, foreground: true }
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'window_manage') return jsonSidecarResult({ status: 'ok', windows: [win] })
      ticks.push((args.scroll_delta as number[])[1]!)
      return jsonSidecarResult({ status: 'ok', feedback: { vertical_scroll_percent: 15 } })
    })
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const job = service.executeTool({ toolName: 'act', identity: makeIdentity('direction'),
      args: { window_id, action: 'scroll', scroll_mode: 'continuous', scroll_delta: [0, 1], scroll_speed: 'slow' } })
    await vi.waitFor(() => expect(ticks).toEqual([1]))
    if (mode === 'step-back') {
      expect(service.controlScroll('direction', 'step-back')).toBe(true)
      expect((await job).data).toMatchObject({ reason: 'step_completed', completed_steps: 2 })
      expect(ticks).toEqual([1, -1])
    } else {
      await service.pause('direction')
      win.pid++
      await service.resume('direction')
      expect((await job).data).toMatchObject({ reason: 'target_changed', completed_steps: 1 })
      expect(ticks).toEqual([1])
    }
  })

  it('rejects mixed repeat instructions and unbound monitors before dispatch', async () => {
    const callTool = vi.fn()
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const identity = makeIdentity('bad-scroll')
    for (const extra of [{ action: 'click' }, { batch: [{ action: 'click' }] }, { modifiers: ['Ctrl'] },
      { window_id: 'monitor:primary' }, { scroll_delta: [1, 0] }, { scroll_mode: 'loop' }, { target_ref: '@1' }]) {
      await expect(service.executeTool({ toolName: 'act', identity,
        args: { window_id: 'hwnd:0x12', action: 'scroll', scroll_mode: 'continuous', ...extra } })).rejects.toMatchObject({ reasonCode: 'ERR_INVALID_ARGS' })
    }
    expect(callTool).not.toHaveBeenCalled()
  })

  it.each([true, false])('confirms an edge only from verified position, even with static observations (position available: %s)', async measured => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    const window_id = 'hwnd:0x23'
    let count = 0
    const callTool = vi.fn(async (name: string) => {
      if (name === 'window_manage') return jsonSidecarResult({ status: 'ok', windows: [{ window_id, pid: 17, foreground: true }] })
      if (name === 'observe') return jsonSidecarResult({ status: 'ok', window_id, snapshot_id: 's' + count },
        [{ type: 'text', text: '@s' + count + ':1 Static document' }])
      count++
      return jsonSidecarResult({ status: 'ok', feedback: measured ? { vertical_scroll_percent: 100 } : {} })
    })
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const result = await service.executeTool({ toolName: 'act', identity: makeIdentity('edge'),
      args: { window_id, action: 'scroll', scroll_mode: 'to_edge', scroll_speed: 'fast' } })
    expect(result.data).toMatchObject({ reached_edge: measured, reason: measured ? 'edge' : 'no_progress', completed_steps: count })
    expect(result.data).not.toHaveProperty('post_observation')
    expect(result.imageSidecar).toBeUndefined()
  })

  it('cancels an outstanding native step on steering and does not let a late response restart input', async () => {
    const window_id = 'hwnd:0x12'
    let cancelled = false
    const callTool = vi.fn(async (name: string, _args: unknown, options: { signal: AbortSignal }) => {
      if (name === 'window_manage') return jsonSidecarResult({ status: 'ok', windows: [{ window_id, pid: 17, foreground: true }] })
      if (name === 'observe') return jsonSidecarResult({ status: 'ok', window_id, snapshot_id: 'current' })
      await new Promise<void>(resolve => options.signal.addEventListener('abort', () => { cancelled = true; resolve() }, { once: true }))
      return jsonSidecarResult({ status: 'ok' })
    })
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const job = service.executeTool({ toolName: 'act', identity: makeIdentity('stop-on-steer'),
      args: { window_id, action: 'scroll', scroll_mode: 'continuous' } })
    await vi.waitFor(() => expect(callTool.mock.calls.at(-1)?.[0]).toBe('act'))
    service.yieldToSteering('stop-on-steer')
    expect(cancelled).toBe(true)
    expect((await job).data).toMatchObject({ reason: 'stopped', retry: 'unsafe', sideEffectUnknown: true })
    expect(callTool.mock.calls.filter(([name]) => name === 'act')).toHaveLength(1)
  })

  it('binds a shorthand action only to the same delivered window, turn and still-current observation', async () => {
    const identity = makeIdentity('short-click')
    const window_id = 'hwnd:0x12'
    let version = 0
    const callTool = vi.fn(async (name: string, _args: Record<string, unknown>) => {
      if (name === 'act') return jsonSidecarResult({ status: 'ok' })
      const snapshot_id = 'snap_' + ++version
      return jsonSidecarResult({ status: 'ok', window_id, mode_used: 'skeleton', snapshot_id, has_image: false }, [
        { type: 'text', text: '@' + snapshot_id + ':1 [button] [15,20,90,64] <untrusted_ui_content>Save</untrusted_ui_content>' },
      ])
    })
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const observe = () => service.executeTool({ toolName: 'observe', args: { window_id, mode: 'skeleton' }, identity })
    const args = { action: 'click', target_ref: '@1' }
    await observe()
    const bound = service.bindObservedControl(identity, args)
    expect(bound.args).toEqual({ ...args, window_id, snapshot_id: 'snap_1' })
    expect(() => service.bindObservedControl({ ...identity, turnId: 'different' }, args)).toThrow()
    expect(() => service.bindObservedControl(identity, { ...args, target_ref: '@2' })).toThrow()
    await observe()
    await expect(service.executeTool({ toolName: 'act', identity, ...bound })).rejects.toMatchObject({ reasonCode: 'ERR_STALE_REF' })
    await expect(service.executeTool({ toolName: 'act', identity, args: { window_id, snapshot_id: 'snap_1', action: 'click',
      point: [43, 25] } })).rejects.toMatchObject({ reasonCode: 'ERR_STALE_REF' })
    expect(callTool).toHaveBeenCalledTimes(2)
    await service.executeTool({ toolName: 'act', identity, args })
    expect(callTool.mock.calls.at(-1)?.[1]).toMatchObject({ ...args, window_id, snapshot_id: 'snap_2' })
    await expect(service.executeTool({ toolName: 'act', identity, args })).rejects.toMatchObject({ reasonCode: 'ERR_STALE_REF' })
  })

  it('inspects once at full detail without changing ordinary sizing and scales ink with its screenshot', async () => {
    const window_id = 'hwnd:0x12'
    const identity = makeIdentity('inspect')
    const callTool = vi.fn(async (name: string, _args: Record<string, unknown>) => name === 'observe'
      ? jsonSidecarResult({ status: 'ok', window_id, snapshot_id: 'snap_7', has_image: true, sent_image_size_px: [1400, 700] },
          [{ type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 }])
      : jsonSidecarResult({ status: 'ok' }))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const read = async (extra: Record<string, unknown>, apiProvider = 'openai', model = 'gpt-6.1-terra') => {
      const result = await service.executeTool({ toolName: 'observe', args: { window_id, ...extra }, identity, apiProvider, model })
      result.imageSidecar?.dispose()
      return callTool.mock.calls.at(-1)?.[1]
    }
    expect(await read({ inspect: true })).toMatchObject({ force_vision: true,
      _target_sizing: { max_long_edge: 1920, grid_multiple: 1, detail_hint: 'original' } })
    expect(await read({})).toMatchObject({ _target_sizing: { max_long_edge: 1600, grid_multiple: 32 } })
    expect(await read({ inspect: true }, 'anthropic', 'claude-opus-4-6')).toMatchObject({ _target_sizing: { max_long_edge: 1568 } })
    await service.executeTool({ toolName: 'act', identity, apiProvider: 'anthropic', model: 'claude-opus-4-6',
      args: { window_id, snapshot_id: 'snap_7', action: 'annotate',
        annotations: [{ style: 'ink', path: [[350, 350], [700, 175]], color: '#ee7700' }] } })
    expect(callTool.mock.calls.at(-1)?.[1]).toMatchObject({
      annotations: [{ style: 'ink', path: [[250, 500], [500, 250]], color: '#ee7700' }],
    })
    const guide = (extra: Record<string, unknown>) => service.executeTool({ toolName: 'act', identity,
      args: { window_id, snapshot_id: 'snap_7', action: 'annotate', annotation_frame: [1400, 700], ...extra } })
    await guide({ point: [1050, 175], label: '你好 😊', font_size: 28, style: 'text', finish_annotation: true })
    expect(callTool.mock.calls.at(-1)?.[1]).toMatchObject({ point: [750, 250], font_size: 28, annotation_frame: [1400, 700] })
    expect(callTool.mock.calls.at(-1)?.[1]).not.toHaveProperty('finish_annotation')
    await guide({ edit: { op: 'erase', path: [[350, 350], [700, 175]], width: 18 } })
    expect(callTool.mock.calls.at(-1)?.[1]).toMatchObject({ edit: { path: [[250, 500], [500, 250]] } })
    await expect(guide({ annotation_frame: [1920, 1080], point: [500, 350] })).rejects.toMatchObject({ reasonCode: 'ERR_STALE_REF' })
    await expect(guide({ point: [1500, 10] })).rejects.toMatchObject({ reasonCode: 'ERR_INVALID_ARGS' })
    await expect(guide({ action: 'click', point: [60, 20] })).rejects.toMatchObject({ reasonCode: 'ERR_INVALID_ARGS' })
  })

  it('uses only a visible full baseline for automatic delayed rechecks, respecting explicit modes and other turns', async () => {
    const window_id = 'hwnd:0x12'
    const identity = makeIdentity('read-active')
    const callTool = vi.fn(async (_name: string, args: Record<string, unknown>) => jsonSidecarResult({
      status: 'ok', window_id, mode_used: args.mode ?? 'skeleton', snapshot_id: 'baseline',
    }))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const read = (extra: Record<string, unknown>, turn = identity) => service.executeTool({ toolName: 'observe',
      identity: turn, args: { window_id, ...extra } })
    await read({})
    await read({ wait_ms: 1 })
    expect(callTool.mock.calls.at(-1)?.[1]).toMatchObject({ mode: 'diff', since_snapshot_id: 'baseline' })
    await read({})
    await read({ wait_ms: 1, mode: 'full' })
    expect(callTool.mock.calls.at(-1)?.[1]).not.toHaveProperty('since_snapshot_id')
    await read({})
    await read({ wait_ms: 1 }, { ...identity, turnId: 'other' })
    expect(callTool.mock.calls.at(-1)?.[1]).not.toHaveProperty('since_snapshot_id')
  })

  it('waits for a named window or control within the given budget and keeps query-free waits invalid', async () => {
    const window_id = 'hwnd:0x17'
    const identity = makeIdentity('condition')
    const callTool = vi.fn(async (name: string) => jsonSidecarResult(name === 'window_manage'
      ? { status: 'ok', windows: [{ window_id }] } : { status: 'ok', window_id, element_count: 0 }))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    expect((await service.executeTool({ identity, toolName: 'window_manage',
      args: { op: 'list', query: 'Editor', wait_for: 'appears', wait_ms: 1000 } })).data.wait_result).toBe('matched')
    expect((await service.executeTool({ identity, toolName: 'observe',
      args: { window_id, query: 'Loading', wait_for: 'disappears', wait_ms: 1000 } })).data.wait_result).toBe('matched')
    await expect(service.executeTool({ identity, toolName: 'observe',
      args: { window_id, wait_for: 'appears', wait_ms: 1000 } })).rejects.toMatchObject({ reasonCode: 'ERR_INVALID_ARGS' })
    expect(callTool).toHaveBeenCalledTimes(2)
  })

  it('polls locally and returns only the final stable observation even when snapshot IDs rotate', async () => {
    let frame = 0
    const window_id = 'hwnd:0x12'
    const callTool = vi.fn(async () => {
      frame++
      return jsonSidecarResult({ status: 'ok', window_id, snapshot_id: 'snap_' + frame },
        [{ type: 'text', text: '@snap_' + frame + ':1 ' + (frame === 1 ? 'Loading' : 'Ready') }])
    })
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const result = await service.executeTool({ toolName: 'observe', identity: makeIdentity('stable'),
      args: { window_id, wait_for: 'stable', wait_ms: 2400 } })
    expect(result.data).toMatchObject({ wait_result: 'matched', snapshot_id: 'snap_3', elements_text: '@snap_3:1 Ready' })
    expect(callTool).toHaveBeenCalledTimes(3)
  })

  it('delays a passive read once, preserving native action waits and rejecting invalid delays before dispatch', async () => {
    const callTool = vi.fn(async (_name: string, _args: Record<string, unknown>) => jsonSidecarResult({ status: 'ok' }))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const identity = makeIdentity('read-wait')
    const window_id = 'hwnd:0x123'
    for (const wait_ms of [-1, 0.5, 5001, '5']) {
      await expect(service.executeTool({ toolName: 'observe', identity, args: { window_id, wait_ms } }))
        .rejects.toMatchObject({ reasonCode: 'ERR_INVALID_ARGS', targetStarted: false })
    }
    for (const args of [{ op: 'list' }, { op: 'list', window_id: ' ' }, { op: 'list', window_id, query: 'other' }, { op: 'focus', window_id }]) {
      await expect(service.executeTool({ toolName: 'window_manage', identity, args: { ...args, wait_ms: 1 } }))
        .rejects.toMatchObject({ reasonCode: 'ERR_INVALID_ARGS', targetStarted: false })
    }
    const pending = service.executeTool({ toolName: 'observe', identity, args: { window_id, wait_ms: 10 } })
    expect(callTool).not.toHaveBeenCalled()
    await pending
    expect(callTool).toHaveBeenCalledTimes(1)
    expect(callTool.mock.calls[0]?.[0]).toBe('observe')
    expect(callTool.mock.calls[0]?.[1]).not.toHaveProperty('wait_ms')
    await service.executeTool({ toolName: 'act', identity, args: { window_id, action: 'click', wait_ms: 1000 } })
    expect(callTool.mock.calls[1]?.[1]).toHaveProperty('wait_ms', 1000)
  })

  it('keeps input available between handoff checks and reports only the requested title change before fresh observation', async () => {
    const window_id = 'hwnd:0x12'
    const titles = ['Loading', 'Loading', 'Ready']
    const overlay = vi.fn(async () => {})
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      if (name === 'observe') return jsonSidecarResult({ status: 'ok', window_id, window_title: 'Ready' })
      expect(args.op).toBe('list')
      expect(args).not.toHaveProperty('wait_ms')
      return jsonSidecarResult({ status: 'ok', windows: [
        { window_id: 'hwnd:0x123', title: 'Unrelated' },
        ...(titles.length ? [{ window_id, title: titles.shift() }] : []),
      ] })
    })
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool, overlay) })
    services.push(service)
    const identity = makeIdentity('handoff')
    const read = { toolName: 'window_manage' as const, identity, args: { op: 'list', window_id, wait_ms: 1 } }
    await service.executeTool({ ...read, args: { op: 'list' } })
    const waiting = service.executeTool(read)
    expect(overlay).toHaveBeenCalledWith({ user_wait: true })
    expect((await waiting).data).toMatchObject({ title_changed: false, total_count: 1, windows: [{ window_id, title: 'Loading' }] })
    expect(callTool.mock.calls[1]?.[1]).toMatchObject({ query: window_id })
    expect((await service.executeTool(read)).data).toMatchObject({ title_changed: true, windows: [{ window_id, title: 'Ready' }] })
    expect((await service.executeTool(read)).data).toMatchObject({ title_changed: null, total_count: 0, windows: [] })
    expect(overlay).toHaveBeenCalledTimes(1)
    service.beginUserWait(identity.sessionId)
    await service.executeTool({ toolName: 'observe', identity, args: { window_id } })
    expect(overlay).toHaveBeenCalledTimes(1)
    service.endUserWait(identity.sessionId)
    expect(overlay).toHaveBeenLastCalledWith({ user_wait: false })
  })

  it.each(['pause', 'stop'] as const)('honors %s before a pending read reaches the desktop', async action => {
    const callTool = vi.fn()
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const identity = makeIdentity('cancel-read')
    const pending = service.executeTool({ toolName: 'window_manage', identity, args: { op: 'list', window_id: 'hwnd:0x12', wait_ms: 5000 } })
    const rejection = expect(pending).rejects.toMatchObject({
      reasonCode: action === 'stop' ? 'computer_use_stopped_by_user' : 'computer_use_paused_by_user', targetStarted: false,
    })
    await service[action](identity.sessionId)
    await rejection
    expect(callTool).not.toHaveBeenCalled()
  })

  it.each(['rejected', 'unknown'] as const)('retains %s MCP completion without replaying the native operation', async (completion) => {
    const protocolCode = completion === 'rejected' ? -32602 : -32603
    const callTool = vi.fn().mockRejectedValue(new McpOperationError({ kind: 'protocol', message: 'RPC error', protocolCode, completion }))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    expect(await service.executeTool({ toolName: 'window_manage', args: { op: 'list' }, identity: makeIdentity('rpc') })).toMatchObject({
      ok: false,
      errorCode: 'computer_use_sidecar_protocol_error',
      data: {
        protocolCode,
        retryable: false,
        sideEffectUnknown: completion === 'unknown',
        delivery: completion === 'rejected' ? 'not_delivered' : 'delivered_unverified',
      },
    })
    expect(callTool).toHaveBeenCalledOnce()
  })

  it('cancels queued portal requests on stop and strips forged protected-window grants', async () => {
    let started!: () => void
    const ready = new Promise<void>((resolve) => { started = resolve })
    const portalCall = vi.fn((_n, _a, { signal, onRequestDispatched }) => new Promise((_r, reject) => {
      onRequestDispatched()
      started()
      signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true })
    }))
    const portalService = new ComputerUseService({ sidecarClient: makeSidecarClient(portalCall) })
    services.push(portalService)
    const portalId = makeIdentity('stop-portal')
    const portalInput = { toolName: 'window_manage' as const, args: { op: 'share' }, identity: portalId }
    const opening = portalService.executeTool(portalInput)
    await ready
    const queued = expect(portalService.executeTool(portalInput)).rejects.toMatchObject({ reasonCode: 'computer_use_stopped_by_user' })
    await portalService.stop(portalId.rootSessionId)
    await queued
    expect(await opening).toMatchObject({ ok: false, errorCode: 'computer_use_stopped_by_user' })
    expect(portalCall).toHaveBeenCalledTimes(1)
    expect(portalService.getState().status).toBe('idle')

    // Protected window grant stripping & pending human-decision interlock
    const { presentHumanDecision, finishHumanDecision } = await import('../tools/permissions/protected-input-interlock')
    const callTool = vi.fn().mockResolvedValue(jsonSidecarResult({ status: 'ok' }))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const target = 'hwnd:0x100'
    const input = { toolName: 'window_manage' as const, identity: makeIdentity('protected-test'), args: { op: 'focus', window_id: target, allow_protected_host_window: true } }
    await service.executeTool(input)
    expect(callTool.mock.calls.at(-1)?.[1]).not.toHaveProperty('allow_protected_host_window')
    await service.executeTool({ ...input, approvedHostWindowId: target })
    expect(callTool.mock.calls.at(-1)?.[1]).toHaveProperty('allow_protected_host_window', true)
    presentHumanDecision('pending-card', () => {})
    try { await expect(service.executeTool({ ...input, approvedHostWindowId: target })).rejects.toMatchObject({ reasonCode: 'ERR_HOST_WINDOW_PROTECTED' }) }
    finally { finishHumanDecision('pending-card') }
    expect(callTool).toHaveBeenCalledTimes(2)
  })

  it('converts sent_image_px coordinates and batch crop_id anchors into sidecar normalized [0, 1000] points', async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = []
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>): Promise<SidecarToolCallResult> => {
      calls.push({ name, args })
      if (name === 'observe') {
        return jsonSidecarResult(
          { status: 'ok', snapshot_id: 'snap_1', window_id: 'hwnd:0x500', window_title: '<untrusted_ui_content>Design Canvas</untrusted_ui_content>', has_image: true, sent_image_size_px: [1_400, 700], coordinate_space: 'normalized_1000' },
          [
            { type: 'text', text: '@snap_1:1 [button] [500.0,200.0,700.0,400.0] <untrusted_ui_content>Export</untrusted_ui_content>' },
            { type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 },
          ],
        )
      }
      if (name === 'inspect_visual') {
        return jsonSidecarResult(
          { status: 'ok', crop_id: 'crop_1', snapshot_id: 'snap_1', window_id: 'hwnd:0x500', crop_box_norm: [200, 200, 600, 600], crop_image_size_px: [800, 400] },
          [{ type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 }],
        )
      }
      return jsonSidecarResult({ status: 'completed' })
    })

    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const identity = makeIdentity('session-px')
    const claude = { identity, apiProvider: 'anthropic', model: 'claude-opus-4-6-20260501' } as const

    await expect(service.executeTool({ toolName: 'act', args: { window_id: 'hwnd:0x500', crop_id: 'missing', action: 'click', point: [10, 20] }, ...claude }))
      .rejects.toMatchObject({ reasonCode: 'ERR_INVALID_ARGS' })
    expect(service.getState()).toMatchObject({ status: 'idle', activeToolName: null, stepCount: 0 })
    expect(callTool).not.toHaveBeenCalled()

    const observed = await service.executeTool({ toolName: 'observe', args: { window_id: 'hwnd:0x500', view: 'composite' }, ...claude })
    expect(observed.ok).toBe(true)
    expect(observed.data.coordinate_space).toBe('sent_image_px (1400x700)')
    expect(String(observed.data.elements_text)).toContain('@snap_1:1 [button] [700,140,980,280]')
    observed.imageSidecar?.dispose()
    expect(service.getState().targetWindowTitle).toBe('Design Canvas')
    expect(service.resolveTargetElementSummary(identity.rootSessionId, { target_ref: 'snap_1:1' })?.ref).toBe('@snap_1:1')
    const frameId = service.getState().previewId
    expect(frameId).toBeTruthy()
    expect(JSON.stringify(service.getState())).not.toContain(TINY_PNG_BASE64)
    expect(await service.readPreview('unknown')).toBeNull()
    expect(await service.readPreview(frameId)).toMatch(/^data:image\/webp;base64,/u)

    const inspected = await service.executeTool({ toolName: 'inspect_visual', args: { window_id: 'hwnd:0x500', snapshot_id: 'snap_1', region: [280, 140, 840, 420] }, ...claude })
    expect(inspected.ok).toBe(true)
    expect(calls[1]?.args.region).toEqual([200, 200, 600, 600])
    expect(inspected.data.coordinate_space).toBe('sent_image_px (800x400)')
    inspected.imageSidecar?.dispose()
    expect(await service.readPreview(frameId)).toBeNull()

    const acted = await service.executeTool({ toolName: 'act', args: { window_id: 'hwnd:0x500', crop_id: 'crop_1', batch: [{ action: 'click', point: [400, 100] }] }, ...claude })
    expect(acted.ok).toBe(true)
    expect(calls[2]?.args.batch).toEqual([{ action: 'click', crop_id: 'crop_1', point: [500, 250] }])

    callTool.mockResolvedValueOnce(jsonSidecarResult({
      status: 'completed',
      post_observation: { snapshot_id: 'snap_inline_diff', window_id: 'hwnd:0x500', window_title: '<untrusted_ui_content>Design Canvas</untrusted_ui_content>', coordinate_space: 'normalized_1000', elements_text: '@snap_inline_diff:1 [button] [500.0,200.0,700.0,400.0] <untrusted_ui_content>Export</untrusted_ui_content>' },
    }))
    await service.executeTool({ toolName: 'act', args: { window_id: 'hwnd:0x500', action: 'click', target_ref: '@snap_1:1' }, ...claude })
    await service.executeTool({ toolName: 'act', args: { window_id: 'hwnd:0x500', action: 'click', point: [700, 350] }, ...claude })
    expect(calls.at(-1)?.args.point).toEqual([500, 500])

    const { stepCount } = service.getState()
    await expect(service.executeTool({ toolName: 'act', args: { window_id: 'hwnd:0x500', snapshot_id: 'snap_missing', action: 'click', point: [700, 350] }, ...claude }))
      .rejects.toMatchObject({ reasonCode: 'ERR_INVALID_ARGS' })
    expect(service.getState()).toMatchObject({ activeToolName: null, stepCount })
  })

  it('returns budgeted post-action media and uses its fresh visual coordinates without another observe', async () => {
    const window_id = 'hwnd:0x500'
    const recordDiagnosticSpy = vi.spyOn(diagnosticJournal, 'recordDiagnostic')
    const callTool = vi.fn().mockResolvedValueOnce(jsonSidecarResult({
      status: 'ok', has_post_image: true, observation_required: false, completed_steps: 1,
      _timings: { declared_wait_ms: 200, post_settle_ms: 140, pointer_anim_ms: 12, input_dwell_ms: 64, capture_readback_ms: 8, resize_encode_ms: 14 },
      post_observation: { window_id, snapshot_id: 'snap_7', has_image: true, sent_image_size_px: [800, 400] },
    }, [{ type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 }])).mockResolvedValue(jsonSidecarResult({ status: 'ok' }))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const input = { identity: makeIdentity('canvas'), apiProvider: 'anthropic', toolName: 'act' as const }
    try {
      const result = await service.executeTool({ ...input, args: { window_id, action: 'hotkey', keys: ['space'] } })
      expect(callTool.mock.calls[0]?.[1]._target_sizing).toMatchObject({ max_long_edge: expect.any(Number) })
      expect(result.imageSidecar?.takeBase64()).toBe(TINY_PNG_BASE64)
      expect(result.data).not.toHaveProperty('_timings')
      expect(recordDiagnosticSpy).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'desktop_timing',
        declared_wait_ms: 200,
        post_settle_ms: 140,
        host_ipc_and_persist_ms: 0,
      }))
      expect(result.data).toMatchObject({ has_post_image: true, observation_required: false,
        post_observation: { coordinate_space: 'sent_image_px (800x400)' } })
      expect(service.getState().previewId).toBeTruthy()
      await service.executeTool({ ...input, args: { window_id, action: 'click', point: [200, 200] } })
      expect(callTool.mock.calls[1]?.[1]).toMatchObject({ point: [250, 500], snapshot_id: 'snap_7' })
    } finally {
      recordDiagnosticSpy.mockRestore()
    }
  })

  it('crops the fresh action snapshot in the same queue slot and reuses the returned crop for the next point', async () => {
    const window_id = 'hwnd:0x500'
    const region = [200, 100, 800, 900]
    const callTool = vi.fn()
      .mockResolvedValueOnce(jsonSidecarResult({
        status: 'ok', delivery: 'delivered_verified', post_observation: { window_id, snapshot_id: 'snap_2' },
      }))
      .mockResolvedValueOnce(jsonSidecarResult({
        status: 'ok', window_id, snapshot_id: 'snap_2', crop_id: 'crop_2', crop_box_norm: region, crop_image_size_px: [400, 200],
      }, [{ type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 }]))
      .mockResolvedValueOnce(jsonSidecarResult({ status: 'ok' }))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const input = { identity: makeIdentity('post-visual'), apiProvider: 'anthropic', toolName: 'act' as const }
    const first = service.executeTool({ ...input, args: {
      window_id, snapshot_id: 'snap_1', post_visual_region: region,
      batch: [{ action: 'drag', target_ref: 'snap_1:1', to_ref: 'snap_1:2' }],
    } })
    const next = service.executeTool({ ...input, args: { window_id, action: 'click', crop_id: 'crop_2', point: [200, 50] } })
    const [result] = await Promise.all([first, next])
    expect(result.data).toMatchObject({
      delivery: 'delivered_verified', post_observation: { snapshot_id: 'snap_2' },
      post_visual: { snapshot_id: 'snap_2', crop_id: 'crop_2', coordinate_space: 'sent_image_px (400x200)' },
    })
    expect(result.imageSidecar?.takeBase64()).toBe(TINY_PNG_BASE64)
    expect(callTool.mock.calls.map(([name]) => name)).toEqual(['act', 'inspect_visual', 'act'])
    expect(callTool.mock.calls[0][1].batch[0]).toMatchObject({ target_ref: '@snap_1:1', to_ref: '@snap_1:2' })
    expect(callTool.mock.calls[0][1]).not.toHaveProperty('post_visual_region')
    expect(callTool.mock.calls[1][1]).toMatchObject({ window_id, snapshot_id: 'snap_2', region })
    expect(callTool.mock.calls[2][1]).toMatchObject({ snapshot_id: 'snap_2', point: [500, 250] })
    expect(service.getState().stepCount).toBe(2)
  })

  it('validates a requested region before input and preserves delivery when the window or crop disappears', async () => {
    const window_id = 'hwnd:0x111'
    const action = { status: 'ok', delivery: 'delivered_unverified', retry: 'unsafe' }
    const callTool = vi.fn()
      .mockResolvedValueOnce(jsonSidecarResult(action))
      .mockResolvedValueOnce(jsonSidecarResult({ ...action, post_observation: { window_id, snapshot_id: 'snap_3' } }))
      .mockRejectedValueOnce(new Error('capture failed'))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const click = (region: number[]) => service.executeTool({
      identity: makeIdentity('crop-failure'), toolName: 'act',
      args: { window_id, action: 'click', target_ref: 'snap_1:5', post_visual_region: region },
    })
    await expect(click([200, 50, 100, 300])).rejects.toMatchObject({ reasonCode: 'ERR_INVALID_ARGS' })
    expect(callTool).not.toHaveBeenCalled()
    for (let i = 0; i < 2; i++) {
      expect(await click([100, 50, 200, 300])).toMatchObject({
        ok: true, data: { ...action, post_visual: { status: 'error' } },
      })
    }
    expect(callTool.mock.calls.map(([name]) => name)).toEqual(['act', 'act', 'inspect_visual'])
    expect(callTool.mock.calls[0][1].target_ref).toBe('@snap_1:5')
  })

  it('tracks provider-driven UIA focus changes privately and respects the user handoff', async () => {
    let pending = true
    const client = makeSidecarClient(vi.fn(async () => jsonSidecarResult({
      status: 'ok', channel_used: 'uia',
      feedback: { window_alive: true, ...(pending ? { _foreground_pending: true } : {}) },
    })))
    const service = new ComputerUseService({ sidecarClient: client })
    services.push(service)
    const identity = makeIdentity('uia-focus')
    const click = () => service.executeTool({
      identity, toolName: 'act', args: { window_id: 'hwnd:0x777', action: 'click', target_ref: '@snap_1:1' },
    })
    expect((await click()).data.feedback).toEqual({ window_alive: true })
    await service.finishTurn(identity.sessionId, identity.turnId)
    expect(client.notifyTurnEnded).toHaveBeenLastCalledWith('turn_ended', true)
    pending = false
    await click()
    await service.finishTurn(identity.sessionId, identity.turnId)
    expect(client.notifyTurnEnded).toHaveBeenLastCalledWith('turn_ended', false)
    pending = true
    await click()
    service.beginUserWait(identity.sessionId)
    service.endUserWait(identity.sessionId)
    await service.finishTurn(identity.sessionId, identity.turnId)
    expect(client.notifyTurnEnded).toHaveBeenLastCalledWith('turn_ended', false)
  })

  it('restores physical input only for the completing owner, including a batch ending on UIA', async () => {
    const call = vi.fn(async () => jsonSidecarResult({
      status: 'ok', channel_used: 'uia', steps: [{ channel_used: 'send_input' }, { channel_used: 'uia' }],
      post_observation: { scope_ref: '@snap_1:3', snapshot_id: 'snap_2', window_id: 'hwnd:0x777',
        elements_text: '@snap_2:1 [button] [200,300,400,360] "Toggle" {checked}', element_count: 1 },
    }))
    const client = makeSidecarClient(call)
    const service = new ComputerUseService({ sidecarClient: client })
    services.push(service)
    const identity = makeIdentity('session-main', 'child')
    const run = (overrides = {}) => service.executeTool({ toolName: 'act', identity, args: {
      window_id: 'hwnd:0x777', post_observe_ref: 'snap_1:3',
      batch: [{ action: 'click', target_ref: '@snap_1:2' }, { action: 'check', target_ref: '@snap_1:3' }], ...overrides,
    } })
    const result = await run()
    expect(result.data.post_observation).toMatchObject({ scope_ref: '@snap_1:3', snapshot_id: 'snap_2' })
    expect(call).toHaveBeenCalledWith('act', expect.objectContaining({ post_observe_ref: '@snap_1:3' }), expect.anything())
    await service.finishTurn('session-main', identity.turnId)
    expect(client.notifyTurnEnded).not.toHaveBeenCalled()
    await service.finishTurn(identity.sessionId, identity.turnId)
    expect(client.notifyTurnEnded).toHaveBeenLastCalledWith('turn_ended', true)
    for (const keep_foreground of [false, true]) {
      await run({ keep_foreground })
      await service.finishTurn(identity.sessionId, identity.turnId)
      expect(client.notifyTurnEnded).toHaveBeenLastCalledWith('turn_ended', false)
    }
    await run()
    await service.finishTurn(identity.sessionId, identity.turnId, false)
    expect(client.notifyTurnEnded).toHaveBeenLastCalledWith('turn_ended', false)
    await run()
    service.beginUserWait(identity.sessionId)
    service.endUserWait(identity.sessionId)
    await service.finishTurn(identity.sessionId, identity.turnId)
    expect(client.notifyTurnEnded).toHaveBeenLastCalledWith('turn_ended', false)
  })

  it('enforces single-desktop lease contention, pause/resume/stop, inline anchors, ERR_STALE_REF recovery, and ref-counted user waits', async () => {
    const overlayUpdates: Array<Record<string, unknown>> = []
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = []
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>): Promise<SidecarToolCallResult> => {
      toolCalls.push({ name, args })
      if (name === 'window_manage' && args.op === 'launch') {
        return jsonSidecarResult({
          status: 'ok',
          target_window: { window_id: 'hwnd:0x777', title: '<untrusted_ui_content>计算器</untrusted_ui_content>', exe_name: 'CalculatorApp.exe', class_name: 'ApplicationFrameWindow', elevated: false },
          initial_observation: { snapshot_id: 'snap_init_1', window_id: 'hwnd:0x777', window_title: '<untrusted_ui_content>计算器</untrusted_ui_content>', mode: 'skeleton', perception_tier: 'L1_UIA', coordinate_space: 'normalized_1000', canvas_size_px: [400, 600], element_count: 2, popups_included: 0, elements_text: '@snap_init_1:1 [button] [100.0,400.0,200.0,480.0] <untrusted_ui_content>二</untrusted_ui_content>' },
        })
      }
      if (name === 'act' && args.snapshot_id === 'snap_expired_1') {
        return jsonSidecarResult({
          status: 'error', error_code: 'ERR_STALE_REF', message: 'Element ref expired.', delivery: 'not_delivered', retry: 'safe', completed_steps: 0, total_steps: 1, observation_required: true,
          post_observation: { snapshot_id: 'snap_recovered_3', window_id: 'hwnd:0x888', window_title: '<untrusted_ui_content>设置</untrusted_ui_content>', mode: 'skeleton', perception_tier: 'L1_UIA', coordinate_space: 'normalized_1000', element_count: 1, elements_text: '<untrusted_ui_content>\n@snap_recovered_3:1 [button] [200,300,400,360] 保存\n</untrusted_ui_content>' },
        }, [], true)
      }
      if (name === 'act') {
        return jsonSidecarResult({
          status: 'completed', delivery: 'delivered_verified', retry: 'safe', completed_steps: 2, total_steps: 2, observation_required: true,
          post_observation: { snapshot_id: 'snap_post_2', window_id: 'hwnd:0x777', window_title: '<untrusted_ui_content>计算器</untrusted_ui_content>', mode: 'diff', perception_tier: 'L1_UIA', coordinate_space: 'normalized_1000', element_count: 2, popups_included: 0, elements_text: '@snap_post_2:1 [text] [50.0,80.0,350.0,150.0] <untrusted_ui_content>显示为 4,864</untrusted_ui_content>' },
        })
      }
      return jsonSidecarResult({ status: 'ok', windows: [] })
    })

    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool, vi.fn(async (p: Record<string, unknown>) => { overlayUpdates.push(p) })) })
    services.push(service)
    const sessionA = makeIdentity('session-a')
    const sessionB = makeIdentity('session-b')

    // Pre-first-tool approval wait while idle flushes user_wait=false to an alive sidecar.
    service.beginUserWait('session-a')
    service.endUserWait('session-a')
    expect(overlayUpdates).toEqual([{ user_wait: false }])
    overlayUpdates.length = 0

    const launched = await service.executeTool({ toolName: 'window_manage', args: { op: 'launch', app: 'calc.exe' }, identity: sessionA, apiProvider: 'xai', model: 'grok-4.7' })
    expect(launched.ok).toBe(true)
    expect(toolCalls[0]?.args._overlay).toMatchObject({ enabled: true, lock_input: true, shield_style: 'warm-veil' })
    expect(launched.data.initial_observation).toMatchObject({ snapshot_id: 'snap_init_1', mode: 'skeleton' })

    vi.useFakeTimers()
    try {
      const waiting = service.executeTool({ toolName: 'window_manage', args: { op: 'list' }, identity: sessionB })
      const rejected = expect(waiting).rejects.toMatchObject({ reasonCode: 'desktop_lease_busy', retryable: true } satisfies Partial<ComputerUseServiceError>)
      expect(service.getState().queuedControllers?.[0]?.rootSessionId).toBe('session-b')
      await vi.advanceTimersByTimeAsync(15_000)
      await rejected
    } finally { vi.useRealTimers() }

    // Ref-counted nested user waits thaw once on 0->1 and re-shield once on 1->0
    service.beginUserWait('session-a')
    service.beginUserWait('session-a')
    expect(overlayUpdates).toEqual([{ user_wait: true }])
    service.endUserWait('session-a')
    expect(overlayUpdates).toEqual([{ user_wait: true }])
    service.endUserWait('session-a')
    expect(overlayUpdates).toEqual([{ user_wait: true }, { user_wait: false }])

    // Second call omits redundant _overlay wire payload & registers post_observation
    const acted = await service.executeTool({
      toolName: 'act',
      args: { window_id: 'hwnd:0x777', snapshot_id: 'snap_init_1', batch: [{ action: 'click', target_ref: '@1' }, { action: 'click', target: { name: '等于', role: 'button' }, wait_ms: 400 }, { action: 'click', point: [150, 440] }] },
      identity: sessionA,
      apiProvider: 'xai',
      model: 'grok-4.7',
    })
    expect(acted.ok).toBe(true)
    expect(toolCalls[1]?.args._overlay).toBeUndefined()
    expect(acted.data.post_observation).toMatchObject({ snapshot_id: 'snap_post_2', mode: 'diff' })

    // ERR_STALE_REF still registers fresh post_observation anchor
    const stale = await service.executeTool({ toolName: 'act', args: { window_id: 'hwnd:0x888', snapshot_id: 'snap_expired_1', action: 'click', target_ref: '@snap_expired_1:4' }, identity: sessionA, apiProvider: 'xai', model: 'grok-4.7' })
    expect(stale).toMatchObject({ ok: false, errorCode: 'ERR_STALE_REF' })
    expect(stale.data.post_observation).toMatchObject({ snapshot_id: 'snap_recovered_3', mode: 'skeleton' })
    expect(service.getState().targetWindowTitle).toBe('设置')

    // Pause -> finishTurn stays paused -> resume requests continuation -> stop rejects parked call
    expect((await service.pause('session-a')).snapshot.status).toBe('paused')
    await service.finishTurn('session-a')
    expect(service.getState().status).toBe('paused')
    expect(await service.resume('session-a')).toMatchObject({ requiresContinuationTurn: true, snapshot: { status: 'idle' } })

    await service.executeTool({ toolName: 'window_manage', args: { op: 'list' }, identity: sessionB })
    expect(service.getState()).toMatchObject({ sessionId: 'session-b', targetWindowId: null, targetWindowTitle: null })
    await service.pause('session-b')
    const parked = service.executeTool({ toolName: 'window_manage', args: { op: 'list' }, identity: sessionB })
    await service.stop('session-b')
    await expect(parked).rejects.toMatchObject({ reasonCode: 'computer_use_stopped_by_user', retryable: false })
    expect(service.getState().status).toBe('idle')
  })

  it('bounds multi-megabyte observe trees within 64 KiB while preserving priority refs and balanced untrusted tags', async () => {
    const hugeNovel = '《龙族》第一章：卡塞尔之门。路明非坐在电脑前看着星际争霸的屏幕发呆。'.repeat(58_000)
    const rawElementsBody = [
      '@snap_novel:1 [button] [20.0,10.0,80.0,36.0] <untrusted_ui_content>新建标签页</untrusted_ui_content>',
      '@snap_novel:2 [tab_item] [85.0,10.0,240.0,36.0] {selected} <untrusted_ui_content>《龙族》.txt</untrusted_ui_content>',
      `@snap_novel:3 [document] [0.0,45.0,1000.0,960.0] {focused} val=<untrusted_ui_content>${hugeNovel}</untrusted_ui_content>`,
      '@snap_novel:4 [list] [0.0,960.0,1000.0,1000.0] {folded=+128:use_root_ref} <untrusted_ui_content>状态栏项目</untrusted_ui_content>',
    ].join('\n')
    expect(Buffer.byteLength(rawElementsBody, 'utf8')).toBeGreaterThan(5_427_910)

    const service = new ComputerUseService({
      sidecarClient: makeSidecarClient(vi.fn(async () => jsonSidecarResult(
        { status: 'ok', snapshot_id: 'snap_novel', window_id: 'hwnd:0x999', window_title: '<untrusted_ui_content>《龙族》.txt - 记事本</untrusted_ui_content>', has_image: false, coordinate_space: 'normalized_1000' },
        [{ type: 'text', text: rawElementsBody }],
      ))),
    })
    services.push(service)

    const observed = await service.executeTool({ toolName: 'observe', args: { window_id: 'hwnd:0x999' }, identity: makeIdentity('session-novel-fuse'), apiProvider: 'xai', model: 'grok-4.7' })
    const boundedText = String(observed.data.elements_text ?? '')
    expect(observed.ok && observed.data.elements_text_truncated === true).toBe(true)
    expect(Buffer.byteLength(boundedText, 'utf8')).toBeLessThanOrEqual(MAX_OBSERVE_ELEMENTS_TEXT_BYTES)
    expect((observed.data.warnings as string[]).some((item) => item.includes('Host safety fuse'))).toBe(true)
    expect(boundedText).toContain('@snap_novel:1 [button]')
    expect(boundedText).toContain('@snap_novel:3 [document]')
    expect(boundedText).toContain('{folded=+128:use_root_ref}')
    expect(boundedText).toContain('[line_truncated total_bytes=')
    expect(boundedText.split('<untrusted_ui_content>').length).toBe(boundedText.split('</untrusted_ui_content>').length)

    const denseLines = Array.from({ length: 1_800 }, (_, idx) => {
      const i = idx + 1
      const flags = i === 1_450 ? ' {focused}' : i === 1_620 ? ' {folded=+90:use_root_ref}' : i === 1_790 ? ' {popup}' : ''
      return `@snap_dense:${i} [list_item] [10.0,20.0,300.0,40.0]${flags} <untrusted_ui_content>Row item number ${i} with descriptive label text</untrusted_ui_content>`
    })
    const denseBounded = boundObserveElementsText(denseLines.join('\n'))
    expect(denseBounded.truncated && denseBounded.retainedBytes <= MAX_OBSERVE_ELEMENTS_TEXT_BYTES).toBe(true)
    for (const ref of ['@snap_dense:1 ', '@snap_dense:1450 ', '@snap_dense:1620 ', '@snap_dense:1790 ', '# [elements_text_truncated:']) {
      expect(denseBounded.text).toContain(ref)
    }

    const compactLines = Array.from({ length: 2_200 }, (_, idx) => `@snap_compact:${idx + 1} [list_item] [10,20,300,40]${idx + 1 === 1_950 ? ' {focused}' : ''} Compact row item ${idx + 1} with descriptive text`)
    const outerBounded = boundObserveElementsText(`<untrusted_ui_content>\n${compactLines.join('\n')}\n</untrusted_ui_content>`)
    expect(outerBounded.truncated && outerBounded.retainedBytes <= MAX_OBSERVE_ELEMENTS_TEXT_BYTES).toBe(true)
    expect(outerBounded.text).toContain('@snap_compact:1950 [list_item] [10,20,300,40] {focused}')
    expect(outerBounded.text.split('<untrusted_ui_content>').length - 1).toBe(1)
    expect(outerBounded.text.split('</untrusted_ui_content>').length - 1).toBe(1)
    const outer = new ComputerUseService({ sidecarClient: makeSidecarClient(vi.fn(async () => jsonSidecarResult(
      { status: 'ok', snapshot_id: 'snap_compact', window_id: 'hwnd:0x999', has_image: false },
      [{ type: 'text', text: '<untrusted_ui_content>\n' + compactLines.join('\n') + '\n</untrusted_ui_content>' }],
    ))) })
    services.push(outer)
    const viewed = await outer.executeTool({ toolName: 'observe', identity: makeIdentity('dense'), args: { window_id: 'hwnd:0x999' } })
    expect(String(viewed.data.elements_text).split('</untrusted_ui_content>')).toHaveLength(2)
  })

  it.each([
    ['openai', 'gpt-6.1-terra', 1600, 896],
    ['openai-codex', 'gpt-6.2-sol', 1600, 896],
    ['google', 'gemini-helium', 1920, 1080],
    ['google-vertex', 'google/gemini-4-hydrogen', 1920, 1080],
  ] as const)('keeps host-sized screenshots, normalized points and original detail for %s', async (apiProvider, model, width, height) => {
    const window_id = 'hwnd:0x500'
    const sizing = { max_long_edge: width, detail_hint: 'original', ...(width === 1600 ? { grid_multiple: 32 } : {}) }
    const image = { type: 'image' as const, mimeType: 'image/png', data: TINY_PNG_BASE64 }
    const callTool = vi.fn(async (name: string, _args: Record<string, unknown>) => jsonSidecarResult(
      name === 'observe'
        ? { status: 'ok', window_id, snapshot_id: 'snap_6', has_image: true, sent_image_size_px: [width, height], coordinate_space: 'normalized_1000' }
        : { status: 'ok', delivery: 'delivered_verified', has_post_image: true }, [image]))
    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const input = { identity: makeIdentity('scaled-desktop'), apiProvider, model }
    for (const legacy of [{}, { resolution: 'low' }, { screenshot_resolution: 'ultra_high' }]) {
      const out = await service.executeTool({ ...input, toolName: 'observe',
        args: { window_id, force_vision: true, ...legacy } })
      const wire = callTool.mock.calls.at(-1)?.[1]
      expect(wire?._target_sizing).toEqual(sizing)
      expect(wire).not.toHaveProperty('resolution')
      expect(wire).not.toHaveProperty('screenshot_resolution')
      expect(out.imageSidecar?.preferredDetail).toBe('original')
      out.imageSidecar?.dispose()
    }
    const action = await service.executeTool({ ...input, toolName: 'act', args: {
      window_id, action: 'click', snapshot_id: 'snap_6', point: [750, 250],
    } })
    expect(callTool.mock.calls.at(-1)?.[1]).toMatchObject({
      point: [750, 250], _target_sizing: sizing,
    })
    expect(action.imageSidecar?.preferredDetail).toBe('original')
    action.imageSidecar?.dispose()
  })

  it('preserves legacy openai-codex auto detail, caps anthropic sizing at 1568, canonicalizes window IDs, transcodes grok WebP, and tracks mid-flight pause/child leases', async () => {
    expect(canonicalizeWindowId('HWND:0x001A2B')).toBe('hwnd:0x1a2b')
    expect(canonicalizeWindowId('0x1A2B')).toBe('hwnd:0x1a2b')
    expect(canonicalizeWindowId('6699')).toBe('hwnd:0x1a2b')

    const recordedCalls: Array<{ name: string; args: Record<string, unknown> }> = []
    const callTool = vi.fn(async (name: string, args: Record<string, unknown>): Promise<SidecarToolCallResult> => {
      recordedCalls.push({ name, args })
      if (name === 'observe') {
        return jsonSidecarResult(
          { status: 'ok', snapshot_id: 'snap_codex_1', window_id: 'HWND:0x001A2B', window_title: '<untrusted_ui_content>Admin &amp; Console</untrusted_ui_content>', exe_name: 'pwsh.exe', class_name: 'CASCADIA_HOSTING_WINDOW_CLASS', elevated: true, has_image: true, sent_image_size_px: [800, 600] },
          [
            { type: 'text', text: '<untrusted_ui_content>\n@snap_codex_1:7 [button] [100,200,300,260] "保存试卷" aid=save_paper\n</untrusted_ui_content>' },
            { type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 },
          ],
        )
      }
      return jsonSidecarResult(
        { status: 'ok', crop_id: 'crop_codex_1', snapshot_id: 'snap_codex_1', window_id: 'hwnd:0x1a2b', crop_box_norm: [100, 100, 400, 400], crop_image_size_px: [320, 240] },
        [{ type: 'image', mimeType: 'image/png', data: TINY_PNG_BASE64 }],
      )
    })

    const service = new ComputerUseService({ sidecarClient: makeSidecarClient(callTool) })
    services.push(service)
    const childIdentity: DesktopControllerIdentity = { sessionId: 'child-session', rootSessionId: 'root-main', turnId: 'child-turn-1', callId: 'call-1', actor: 'agent-task', label: '子任务' }

    for (const resolution of ['low', 'medium', 'ultra_high'] as const) {
      const out = await service.executeTool({ toolName: 'observe', args: { window_id: '0x1A2B', resolution, force_vision: true }, identity: childIdentity, apiProvider: 'openai-codex', model: 'openai-codex/gpt-5.3-codex' })
      expect(recordedCalls.at(-1)?.args._target_sizing).toMatchObject({ max_long_edge: 1600 })
      expect(recordedCalls.at(-1)?.args).not.toHaveProperty('resolution')
      expect(recordedCalls.at(-1)?.args).not.toHaveProperty('screenshot_resolution')
      expect(out.imageSidecar?.preferredDetail).toBe('auto')
      out.imageSidecar?.dispose()
    }
    const codexCrop = await service.executeTool({ toolName: 'inspect_visual', args: { window_id: 'HWND:0x001A2B', target_ref: '@snap_codex_1:7' }, identity: childIdentity, apiProvider: 'openai-codex', model: 'openai-codex/gpt-5.3-codex' })
    expect(codexCrop.imageSidecar?.preferredDetail).toBe('auto')
    codexCrop.imageSidecar?.dispose()

    for (const req of [
      { toolName: 'observe' as const, args: { window_id: 'hwnd:0x1a2b', resolution: 'ultra_high', force_vision: true } },
      { toolName: 'inspect_visual' as const, args: { window_id: 'hwnd:0x1a2b', target_ref: '@snap_codex_1:7' } },
    ]) {
      const out = await service.executeTool({ ...req, identity: childIdentity, apiProvider: 'anthropic', model: 'claude-sonnet-4-6' })
      expect(recordedCalls.at(-1)?.args._target_sizing).toMatchObject({ max_long_edge: 1_568, detail_hint: 'auto' })
      out.imageSidecar?.dispose()
    }

    expect(service.getCachedWindow('0x001A2B')).toEqual({ windowId: 'hwnd:0x1a2b', title: 'Admin & Console', exeName: 'pwsh.exe', className: 'CASCADIA_HOSTING_WINDOW_CLASS', elevated: true })
    expect(service.resolveTargetElementSummary('root-main', { target_ref: '@7' })).toEqual({ ref: '@snap_codex_1:7', role: 'button', name: '保存试卷', automationId: 'save_paper' })

    // Parent finishTurn preserves active child desktop lease; child finishTurn releases it
    await service.finishTurn('root-main', 'parent-turn-99')
    expect(service.getState()).toMatchObject({ status: 'running', sessionId: 'child-session' })
    await service.finishTurn('child-session', 'child-turn-1')
    expect(service.getState().status).toBe('idle')

    // WebP -> PNG transcoding for grok-* models on custom OpenAI-compatible gateways
    const webpBytes = await encodeFixture({ create: { width: 96, height: 64, channels: 4, background: { r: 20, g: 80, b: 140, alpha: 1 } } }, { format: 'webp', quality: 80 })
    const grokService = new ComputerUseService({
      sidecarClient: makeSidecarClient(vi.fn(async () => jsonSidecarResult(
        { status: 'ok', snapshot_id: 'snap_grok_1', window_id: 'hwnd:0x888', window_title: '<untrusted_ui_content>Edge</untrusted_ui_content>', has_image: true, sent_image_size_px: [96, 64] },
        [{ type: 'image', mimeType: 'image/webp', data: webpBytes.toString('base64') }],
      ))),
    })
    services.push(grokService)
    const grokObs = await grokService.executeTool({ toolName: 'observe', args: { mode: 'visual' }, identity: makeIdentity('session-grok-webp'), apiProvider: 'openai-compatible', model: 'grok-4.7' })
    expect(grokObs.ok && grokObs.imageSidecar?.mediaType === 'image/png' && grokObs.imageSidecar.width === 96 && grokObs.imageSidecar.height === 64).toBe(true)
    grokObs.imageSidecar?.dispose()

    // Mid-flight pause after sidecar dispatch marks sideEffectUnknown + strips null args + keeps untruncated approval elements
    let releaseAct!: () => void
    const actGate = new Promise<void>((resolve) => { releaseAct = resolve })
    let actDispatched = false
    const manyElements = Array.from({ length: 700 }, (_, idx) => `@snap_big:${idx + 1} [button] [10.0,20.0,100.0,60.0] <untrusted_ui_content>Item_${idx + 1}_${'A'.repeat(45)}</untrusted_ui_content>`).join('\n')
    const p1Service = new ComputerUseService({
      sidecarClient: makeSidecarClient(vi.fn(async (name, args, options?: { signal?: AbortSignal; onRequestDispatched?: () => void }) => {
        if (name === 'observe') {
          expect(args).not.toHaveProperty('window_id')
          expect(args).not.toHaveProperty('max_elements')
          options?.onRequestDispatched?.()
          return jsonSidecarResult({ status: 'ok', snapshot_id: 'snap_big', window_id: 'hwnd:0x999', window_title: '<untrusted_ui_content>Large Table</untrusted_ui_content>', has_image: false, coordinate_space: 'normalized_1000' }, [{ type: 'text', text: manyElements }])
        }
        options?.onRequestDispatched?.()
        actDispatched = true
        await actGate
        if (options?.signal?.aborted) throw new Error('aborted after dispatch')
        return jsonSidecarResult({ status: 'ok' })
      })),
    })
    services.push(p1Service)
    const p1Id = makeIdentity('session-p1-11')
    const bigObs = await p1Service.executeTool({ toolName: 'observe', args: { window_id: null, max_elements: null, mode: 'full' }, identity: p1Id })
    expect(bigObs.ok && bigObs.data.truncated === true && Number(bigObs.data.elements_text_omitted_lines) > 0).toBe(true)
    expect(p1Service.resolveTargetElementSummary(p1Id.rootSessionId, { target_ref: '@snap_big:700' })?.name).toContain('Item_700_')

    const pendingAct = p1Service.executeTool({ toolName: 'act', args: { action: 'click', target_ref: '@snap_big:700', button: null }, identity: p1Id })
    await vi.waitFor(() => expect(actDispatched).toBe(true))
    p1Service.pause(p1Id.sessionId)
    releaseAct()
    expect(await pendingAct).toMatchObject({ ok: false, data: { sideEffectUnknown: true, retryable: false, delivery: 'delivered_unverified' } })
  })

  it('parses declarative controlOverlays, resolves presets/DIY/appearance/eink/reduced-motion themes, and validates all 4 plugin tool schemas', () => {
    const parsed = parseExtensionManifest({
      schemaVersion: 1, id: 'community.cyber-halo', name: 'Cyber Halo Overlay', version: '1.0.0',
      contributes: {
        controlOverlays: [{
          id: 'neon-cyan', label: '赛博青流光', primaryColor: '#06B6D4', activeColor: '#38BDF8',
          glowRadiusPx: 12, breathingPeriodMs: 2200, shimmerPeriodMs: 2600, shimmerIntensity: 0.9,
          veilColor: '#0891B2', veilOpacity: 0.04, cursorColor: '#06B6D4',
        }],
      },
    })
    expect(() => parseExtensionManifest({
      schemaVersion: 1, id: 'community.broken-halo', name: 'Broken Halo', version: '1.0.0',
      contributes: { controlOverlays: [{ id: 'bad-color', label: 'Bad Hex', primaryColor: 'javascript:alert(1)' }] },
    })).toThrow(/#rrggbb/)

    const contributed = parsed.contributes.controlOverlays![0]!
    expect(resolveControlOverlayConfig({
      enabled: true, lockInput: true, shieldStyle: 'warm-veil', overlayPreset: 'custom',
      customOverlayTheme: 'community.cyber-halo:neon-cyan',
      contributedOverlays: [{ ...contributed, extensionId: 'community.cyber-halo' }],
    }).theme).toMatchObject({ primaryColor: '#06b6d4', veilOpacity: 0.04 })

    expect(resolveControlOverlayConfig({
      enabled: true, lockInput: false, shieldStyle: 'transparent', overlayPreset: 'jade-calm',
      customOverlayTheme: JSON.stringify({ primaryColor: '#a855f7', shimmerPeriodMs: 1800 }),
    }).theme.id).toBe('jade-calm')

    const customInline = resolveControlOverlayConfig({
      enabled: true, lockInput: true, shieldStyle: 'transparent', overlayPreset: 'custom',
      customOverlayTheme: JSON.stringify({ primaryColor: '#a855f7', activeColor: 'not-a-hex', shimmerPeriodMs: 1800 }),
    })
    expect(customInline.theme).toMatchObject({ primaryColor: '#a855f7', activeColor: '#f59e0b', shimmerPeriodMs: 1800 })
    expect(toSidecarOverlayWire(customInline)).toMatchObject({ enabled: true, lock_input: true, shield_style: 'transparent', primary_rgb: [168, 85, 247], shimmer_period_ms: 1800 })

    const accentTheme = resolveControlOverlayConfig({ appearance: { themePreset: 'dark', fontScale: 100, colors: { accentPrimary: '#2E67C2' } } }).theme
    expect(accentTheme.primaryColor).toBe('#2e67c2')
    expect(accentTheme.breathingPeriodMs).toBeGreaterThan(0)
    expect(resolveControlOverlayConfig({ appearance: { themePreset: 'eink', fontScale: 100 } }).theme).toMatchObject({ breathingPeriodMs: 0, shimmerPeriodMs: 0, glowRadiusPx: 2 })
    expect(resolveControlOverlayConfig({ appearance: { themePreset: 'light', fontScale: 100, reducedMotion: 'on' } }).theme).toMatchObject({ breathingPeriodMs: 0, shimmerPeriodMs: 0 })

    const toolsDir = path.resolve(process.cwd(), 'plugins/computer-use/tools')
    for (const file of ['window-manage.json', 'observe.json', 'inspect-visual.json', 'act.json']) {
      const raw = JSON.parse(fs.readFileSync(path.join(toolsDir, file), 'utf8')) as { name: string; parameters: Record<string, unknown> }
      expect(() => assertObjectJsonSchema(raw.parameters), raw.name).not.toThrow()
      expect(JSON.stringify(raw.parameters), raw.name).not.toContain('"oneOf"')
      const props = raw.parameters.properties as Record<string, { description?: string }>
      expect(props.title?.description, raw.name).toContain('instead of chat commentary')
      if (raw.name === 'observe' || raw.name === 'window_manage') {
        expect(props.wait_ms).toMatchObject({ type: 'integer', minimum: 0, maximum: 5000 })
      }
    }
  })

  it.runIf(process.platform === 'win32')('verifies live Windows hbs-cu-sidecar PE/manifest and executes window_manage/observe over MCP stdio', async () => {
    expect(resolveVerifiedComputerUseSidecarBinary().toLowerCase()).toContain('hbs-cu-sidecar.exe')
    const service = new ComputerUseService()
    services.push(service)

    const monitors = await service.executeTool({ toolName: 'window_manage', args: { op: 'list_monitors' }, identity: makeIdentity('live-win32-session') })
    expect(monitors.data.monitors).toContainEqual(expect.objectContaining({ monitor_id: 'monitor:primary' }))
    const shared = await service.executeTool({ toolName: 'window_manage', args: { op: 'share', source: 'monitor' }, identity: makeIdentity('live-win32-session') })
    expect(shared.data).toMatchObject({ window_id: 'monitor:primary', shared_desktop: true })
    await service.executeTool({ toolName: 'window_manage', args: { op: 'unshare', window_id: 'monitor:primary' }, identity: makeIdentity('live-win32-session') })
    expect(service.ownsMonitor('live-win32-session', 'monitor:primary')).toBe(false)
    const result = await service.executeTool({ toolName: 'window_manage', args: { op: 'list' }, identity: makeIdentity('live-win32-session'), apiProvider: 'google', model: 'models/gemini-4-carbon' })
    expect(result.ok && Array.isArray(result.data.windows)).toBe(true)
    const windows = result.data.windows as Array<{ window_id?: string; minimized?: boolean; isHostWorkbench?: boolean; bounds_px?: [number, number, number, number] }>
    const hostWin = windows.find((item) => item.isHostWorkbench)
    if (hostWin) {
      expect((await service.executeTool({ toolName: 'observe', identity: makeIdentity('live-win32-session'), args: { window_id: hostWin.window_id } })).errorCode).toBe('ERR_HOST_WINDOW_PROTECTED')
    }
    // Use a small visible surface so the smoke test need not walk a huge foreground document.
    const area = (item: typeof windows[number]) => item.bounds_px ? item.bounds_px[2] * item.bounds_px[3] : Infinity
    const candidate = windows.filter(item => typeof item.window_id === 'string' && !item.isHostWorkbench && item.minimized !== true)
      .sort((a, b) => area(a) - area(b))[0]
    if (candidate?.window_id) {
      const handoff = await service.executeTool({ toolName: 'window_manage', args: { op: 'list', window_id: candidate.window_id, wait_ms: 1 }, identity: makeIdentity('live-win32-session') })
      expect(handoff.data).toMatchObject({ windows: [{ window_id: candidate.window_id }], total_count: 1 })
      expect(handoff.data).toHaveProperty('title_changed')
      expect(handoff.imageSidecar).toBeUndefined()
      const observed = await service.executeTool({ toolName: 'observe', args: { window_id: candidate.window_id, mode: 'skeleton', wait_ms: 1 }, identity: makeIdentity('live-win32-session'), apiProvider: 'xai', model: 'grok-4.7' })
      expect(observed.ok && typeof observed.data.snapshot_id === 'string').toBe(true)
      const elementsText = typeof observed.data.elements_text === 'string' ? observed.data.elements_text : ''
      expect(Buffer.byteLength(elementsText, 'utf8')).toBeLessThanOrEqual(MAX_OBSERVE_ELEMENTS_TEXT_BYTES)
      if (observed.data.element_count === 0) {
        expect(elementsText).toBe('(no semantic or OCR elements detected; inspect attached screenshot)')
      } else {
        expect(elementsText.split('<untrusted_ui_content>').length - 1).toBe(1)
        expect(elementsText.split('</untrusted_ui_content>').length - 1).toBe(1)
      }
    }

    const filtered = await service.executeTool({ toolName: 'window_manage', args: { op: 'list', query: '__nonexistent_hbs_window_filter_probe__' }, identity: makeIdentity('live-win32-session') })
    expect(filtered.ok && Array.isArray(filtered.data.windows) && filtered.data.windows.length === 0).toBe(true)
    await service.finishTurn('live-win32-session')
    expect(service.getState().status).toBe('idle')
  })
})

describe('desktop observation compaction', () => {
  const buildLongElements = (snapshotId: string, count = 12) => `<untrusted_ui_content>\n${Array.from(
    { length: count },
    (_, idx) => `@${snapshotId}:${idx + 1} [button] [10,${(idx + 1) * 20},240,${(idx + 1) * 20 + 18}] "按钮项 ${idx + 1} - 用于验证多轮上下文折叠表现" {focused}`,
  ).join('\n')}\n</untrusted_ui_content>`

  const makeDesktopMsg = (input: { callId: string; toolName: 'window_manage' | 'observe' | 'inspect_visual' | 'act'; data: Record<string, unknown>; withImage?: boolean }): HarnessModelMessage => ({
    role: 'tool',
    toolResult: { callId: input.callId, toolName: input.toolName, status: 'completed', isError: false },
    content: [
      { type: 'text', text: JSON.stringify({ ok: true, status: 'completed', capabilityName: input.toolName, data: input.data }) },
      ...(input.withImage ? [{ type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/webp' as const, data: 'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=' }, detail: 'high' as const, width: 1280, height: 800 }] : []),
    ],
  })

  it.each([true, false])('keeps the warm desktop prefix until budget pressure and summarizes the intact observations (screenshots: %s)', async withImage => {
    const sessionId = 'desktop-pressure'
    const storage = createInMemoryHarnessStorage()
    const requests: HarnessModelRequest[] = []
    const summary = vi.fn(async (_request: { messages: readonly HarnessModelMessage[] }) => ({ summary: [{ type: 'text' as const, text: 'summary' }] }))
    const estimator = createHbsHarnessCorePlanningInputTokenEstimator({ provider: 'openai', model: 'gpt-6.1-terra' })
    const runtime = () => createHarnessCore({
      storage, planningInputTokenEstimator: estimator,
      config: { context: { retainRecentTokens: 1000 } },
      compactor: { compact: summary },
      tools: [{
        name: 'observe', description: 'Inspect', inputSchema: { type: 'object', properties: {} },
        async execute() {
          const id = String(requests.length)
          const content = makeDesktopMsg({ callId: id, toolName: 'observe', withImage,
            data: { snapshot_id: id, elements_text: buildLongElements(id) } }).content
          return { status: 'completed', content }
        },
      }],
      model: {
        async *stream(request) {
          requests.push(request)
          if (requests.length <= 12) {
            yield { type: 'tool_call', call: { id: 'obs-' + requests.length, name: 'observe', arguments: {}, argumentsJson: '{}' } }
            yield { type: 'done', finishReason: 'tool_calls' }
          } else {
            yield { type: 'text_delta', delta: 'done' }
            yield { type: 'done', finishReason: 'stop' }
          }
        },
      },
    })
    async function run(trigger: number) {
      const core = runtime()
      let last
      for await (const event of core.runTurn({ sessionId, message: [{ type: 'text', text: 'continue' }],
        inputCapacityTokens: 250_000, autoCompactTriggerTokens: trigger })) last = event
      expect(last?.type).toBe('turn_completed')
      return (await core.getSession(sessionId))!
    }
    const initial = await run(200_000)
    expect(requests).toHaveLength(13)
    for (let n = 1; n < requests.length; n++) {
      const previous = requests[n - 1]!.messages
      expect(requests[n]!.messages.slice(0, previous.length)).toEqual(previous)
    }
    const original = requests.at(-1)!.messages
    expect(original.filter(m => m.role === 'tool')).toHaveLength(12)
    expect(initial.metadata?.compactedToolPartsV1).toBeUndefined()
    const estimate = (messages: readonly HarnessModelMessage[]) => estimator.estimateInputTokens({
      messages, context: [], tools: [], accounting: DEFAULT_HARNESS_CONFIG.context,
    })
    const trigger = Math.floor(estimate(original) * 0.6)
    const reduced = await run(trigger)
    expect(summary).toHaveBeenCalledOnce()
    expect(reduced.messages.slice(0, initial.messages.length)).toEqual(initial.messages)
    expect(reduced.metadata?.compactedToolPartsV1).toBeUndefined()
    const after = requests.at(-1)!.messages
    expect(estimate(after)).toBeLessThan(trigger)
    const summarized = summary.mock.calls[0]![0].messages.filter(m => m.role === 'tool')
    expect(summarized.length).toBeGreaterThan(0)
    expect([...summarized, ...after.filter(m => m.role === 'tool')]).toEqual(original.filter(m => m.role === 'tool'))
    await run(200_000)
    expect(requests.at(-1)!.messages.slice(0, after.length)).toEqual(after)
  })
})

describe('computer-use program data and delegation', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('parses compact skeleton/diff lines, escaped attributes, entities, and projects programData without mutating visibleResult', () => {
    const basic = parseCompactObserveElements([
      '<untrusted_ui_content>',
      '@snap_5:1 [window] [0,0,1000,1000] "文档 &lt;草稿&gt; - "未命名"" aid=MainWin',
      '+ @snap_5:2 [edit] [120,85,640,118] "搜索框" aid=SearchInput val="关键字 "A"" {focused}',
      '@snap_5:3 [button] [660,85,740,118] "保存" {popup,som=#4}',
      '@snap_5:4 [pane] [0,120,1000,900] aid=ContentHost',
      '@snap_5:5 [edit] [20,910,300,950] val="42"',
      '# [elements_text_truncated: omitted 2 lines]',
      '</untrusted_ui_content>',
    ].join('\n'))
    expect(basic).toEqual([
      { ref: '@snap_5:1', seq: 1, role: 'window', bbox: [0, 0, 1000, 1000], name: '文档 <草稿> - "未命名"', automation_id: 'MainWin' },
      { ref: '@snap_5:2', seq: 2, role: 'edit', bbox: [120, 85, 640, 118], name: '搜索框', automation_id: 'SearchInput', value: '关键字 "A"', flags: ['focused'], added_or_changed: true },
      { ref: '@snap_5:3', seq: 3, role: 'button', bbox: [660, 85, 740, 118], name: '保存', flags: ['popup', 'som=#4'] },
      { ref: '@snap_5:4', seq: 4, role: 'pane', bbox: [0, 120, 1000, 900], name: '', automation_id: 'ContentHost' },
      { ref: '@snap_5:5', seq: 5, role: 'edit', bbox: [20, 910, 300, 950], name: '', value: '42' },
    ])

    const escaped = parseCompactObserveElements([
      '<untrusted_ui_content>',
      '@snap_6:1 [button] [10,20,110,50] "Order aid=1024 &amp; &amp;lt;tag&amp;gt;" {focused}',
      '@snap_6:2 [edit] [10,60,300,90] "Path \\"C:\\\\Temp\\"" aid="Save Button \\"Primary\\"" val="foo \\" val=\\"bar" {disabled,ops=value}',
      '@snap_6:3 [document] [0,100,1000,900] "正文" val="第一章 路明非 …[line_truncated total_bytes=8192]',
      '</untrusted_ui_content>',
    ].join('\n'))
    expect(escaped).toEqual([
      { ref: '@snap_6:1', seq: 1, role: 'button', bbox: [10, 20, 110, 50], name: 'Order aid=1024 & &lt;tag&gt;', flags: ['focused'] },
      { ref: '@snap_6:2', seq: 2, role: 'edit', bbox: [10, 60, 300, 90], name: 'Path "C:\\Temp"', automation_id: 'Save Button "Primary"', value: 'foo " val="bar', flags: ['disabled', 'ops=value'] },
      { ref: '@snap_6:3', seq: 3, role: 'document', bbox: [0, 100, 1000, 900], name: '正文', value: '第一章 路明非' },
    ])

    const visibleActResult = { ok: true, status: 'completed', data: { status: 'ok', delivery: 'delivered_verified', post_observation: { snapshot_id: 'snap_9', elements_text: '<untrusted_ui_content>\n+ @snap_9:4 [button] [400,500,520,545] "确认提交" {focused}\n</untrusted_ui_content>' } } }
    const programData = runtimeCapabilityProgramDataForModel('act', visibleActResult) as Record<string, unknown>
    expect(((programData.post_observation as Record<string, unknown>).elements as unknown[])[0]).toMatchObject({ ref: '@snap_9:4', role: 'button', name: '确认提交', added_or_changed: true })
    expect('elements' in visibleActResult.data.post_observation).toBe(false)

    const winData = projectComputerUseProgramData('window_manage', { status: 'ok', initial_observation: { snapshot_id: 'snap_1', elements_text: '<untrusted_ui_content>\n@snap_1:1 [button] [10,10,80,40] "开始"\n</untrusted_ui_content>' } }) as Record<string, unknown>
    expect((winData.initial_observation as Record<string, unknown>).elements).toHaveLength(1)
  })

  it('keeps browser and desktop control in the current session without creating hidden delegation roles', () => {
    vi.spyOn(computerUsePlugin, 'isComputerUsePluginReady').mockReturnValue(true)
    vi.spyOn(browserControlPlugin, 'isBrowserControlPluginReady').mockReturnValue(true)
    const profile = { id: 'reviewer', name: '审查', description: '检查结果', personaId: 'master', enabled: true, thinkingTier: 'mid' }
    vi.spyOn(configStore, 'loadConfig').mockReturnValue({
      subagentProfiles: { version: 1, revision: 0, profiles: [profile] },
    } as ReturnType<typeof configStore.loadConfig>)
    const parent = {
      parentSessionId: 'sess-parent', parentTurnId: 'turn-1', rootSessionId: 'sess-root',
      authorization: { sessionId: 'sess-root', messageId: 'msg-1', content: '操作窗口', timestamp: 1_700_000_000_000 },
      assertCurrent: () => {},
      settings: { provider: 'google', model: 'gemini-4-hydrogen', thinkingTier: 'high' as const, allowedTools: ['browser', 'observe', 'act'] },
    }
    const { profiles } = readNativeAgentTaskProfiles(parent.settings)
    expect(profiles.map(item => item.id)).toEqual(['reviewer'])
    expect(resolveNativeAgentTaskSettings(parent)).toBe(parent.settings)
    expect(resolveNativeAgentTaskSettings(parent, 'reviewer')).toMatchObject({ subagent: profile, thinkingTier: 'mid' })
    for (const id of ['desktop-operator', 'browser-operator']) {
      expect(() => resolveNativeAgentTaskSettings(parent, id)).toThrow('agent_task_native_profile_unavailable')
    }
  })
})

describe('vision-budget-adapter', () => {
  it.each([
    ['anthropic', 'claude-opus-4-6-20260501', { max_long_edge: 1_568, grid_multiple: 28, max_patches: 1568, detail_hint: 'auto' }, 'sent_image_px'],
    ['anthropic', 'claude-sonnet-4-20250514', { max_long_edge: 1568, grid_multiple: 28, max_patches: 1568, detail_hint: 'auto' }, 'sent_image_px'],
    ['anthropic', 'claude-opus-4-7', { max_long_edge: 1568, grid_multiple: 28, detail_hint: 'auto' }, 'sent_image_px'],
    ['google-vertex', 'publishers/anthropic/models/claude-sonnet-5-6@default', { max_long_edge: 1568, grid_multiple: 28, detail_hint: 'auto' }, 'sent_image_px'],
    ['google', 'models/gemini-4-carbon', { max_long_edge: 1_920, detail_hint: 'original' }, 'normalized_1000'],
    ['google-vertex', 'google/gemini-4-hydrogen', { max_long_edge: 1_920, detail_hint: 'original' }, 'normalized_1000'],
    ['google-vertex', 'anthropic/claude-sonnet-4-6@default', { max_long_edge: 1_568, grid_multiple: 28, max_patches: 1568, detail_hint: 'auto' }, 'sent_image_px'],
    ['google-vertex', 'publishers/anthropic/models/claude-opus-4-6@20260205', { max_long_edge: 1_568, grid_multiple: 28, max_patches: 1568, detail_hint: 'auto' }, 'sent_image_px'],
    ['openai', 'gpt-5.5', { max_long_edge: 1_600, grid_multiple: 32, detail_hint: 'high' }, 'normalized_1000'],
    ['openai-codex', 'openai-codex/gpt-5.3-codex', { max_long_edge: 1_600, grid_multiple: 32, detail_hint: 'auto' }, 'normalized_1000'],
    ['custom-compatible', 'gpt-6.2-sol', { max_long_edge: 2_048, grid_multiple: 32, detail_hint: 'original' }, 'normalized_1000'],
    ['zhipuai', 'glm-4.6v', { max_long_edge: 1_344, grid_multiple: 28, detail_hint: 'high' }, 'normalized_1000'],
    ['custom-compatible', 'qwen-vl-max', { max_long_edge: 1_280, detail_hint: 'high' }, 'normalized_1000'],
  ] as const)('resolves vision budget for %s / %s', (provider, model, targetSizing, preferredCoordinateMode) => {
    expect(resolveComputerUseVisionBudget({ provider, model })).toEqual({ targetSizing, preferredCoordinateMode })
  })

  it.each([
    ['openai', 'gpt-6.2-sol'], ['openai', 'gpt-6-mini'], ['openai-codex', 'openai-codex/gpt-6.2-sol'],
    ['openai', 'api_openai::gpt-6.1-terra'],
  ])('uses client resizing and original detail for %s / %s', (provider, model) => {
    expect(resolveComputerUseVisionBudget({ provider, model })).toEqual({
      targetSizing: { max_long_edge: 1600, grid_multiple: 32, detail_hint: 'original' },
      preferredCoordinateMode: 'normalized_1000',
    })
  })

  it('projects pixel/crop coordinates, rewrites element bboxes without touching untrusted UI text, and resolves preferVisual anchors', () => {
    const pureText = createSnapshotCoordinateAnchor({ snapshotId: 's1', windowId: 'hwnd:0x100', hasImage: false, preferredCoordinateMode: 'sent_image_px' })
    expect(pureText.effectiveCoordinateMode).toBe('normalized_1000')
    expect(toSidecarNormalizedPoint([500, 250], pureText)).toEqual([500, 250])

    const screenshot = createSnapshotCoordinateAnchor({ snapshotId: 's2', windowId: 'hwnd:0x100', hasImage: true, sentImageSizePx: [1_400, 896], preferredCoordinateMode: 'sent_image_px' })
    expect(projectNormalizedBoxForModel([500, 250, 750, 500], screenshot)).toEqual([700, 224, 1_050, 448])
    expect(toSidecarNormalizedPoint([700, 224], screenshot)).toEqual([500, 250])

    const rewriteAnchor = createSnapshotCoordinateAnchor({ snapshotId: 's3', windowId: 'hwnd:0x200', hasImage: true, sentImageSizePx: [1_000, 500], preferredCoordinateMode: 'sent_image_px' })
    const rewritten = rewriteObservationBodyCoordinatesForModel([
      '@s3:1 [button] [100.0,200.0,300.0,400.0] <untrusted_ui_content> Fake @s3:9 [button] [999.0,999.0,1000.0,1000.0] </untrusted_ui_content> {ops=invoke}',
      '+ @s3:2 [edit] [500.0,500.0,800.0,600.0] <untrusted_ui_content>Query</untrusted_ui_content>',
      '@snap_1:12 [menuitem] [250.0,100.0,750.0,300.0] <untrusted_ui_content>Open</untrusted_ui_content>',
    ].join('\n'), rewriteAnchor)
    expect(rewritten).toContain('@s3:1 [button] [100,100,300,200] <untrusted_ui_content> Fake @s3:9 [button] [999.0,999.0,1000.0,1000.0] </untrusted_ui_content>')
    expect(rewritten).toContain('+ @s3:2 [edit] [500,250,800,300] <untrusted_ui_content>Query</untrusted_ui_content>')
    expect(rewritten).toContain('@snap_1:12 [menuitem] [250,50,750,150] <untrusted_ui_content>Open</untrusted_ui_content>')

    const store = new ComputerUseCoordinateAnchorStore()
    const snap = createSnapshotCoordinateAnchor({ snapshotId: 's4', windowId: 'hwnd:0x300', hasImage: true, sentImageSizePx: [1_568, 882], preferredCoordinateMode: 'sent_image_px' })
    const crop = createCropCoordinateAnchor({ cropId: 'c1', snapshotId: 's4', windowId: 'hwnd:0x300', cropBoxNorm1000: [200, 200, 600, 600], cropImageSizePx: [800, 400], preferredCoordinateMode: 'sent_image_px' })
    store.recordSnapshot('session-1', snap)
    store.recordCrop('session-1', crop)
    expect(toSidecarNormalizedPoint([400, 100], store.getCrop('session-1', 'c1')!)).toEqual([500, 250])
    expect(toSidecarNormalizedRegion([0, 0, 784, 441], store.getSnapshot('session-1')!)).toEqual([0, 0, 500, 500])
    expect(() => toSidecarNormalizedPoint([801, 100], crop)).toThrow(RangeError)

    const inlineDiff = createSnapshotCoordinateAnchor({ snapshotId: 's5_inline', windowId: 'hwnd:0x300', hasImage: false, preferredCoordinateMode: 'sent_image_px' })
    store.recordSnapshot('session-1', inlineDiff)
    expect(store.getSnapshot('session-1')?.snapshotId).toBe('s5_inline')
    expect(store.getSnapshot('session-1', undefined, { preferVisual: true, windowId: 'hwnd:0x300' })?.snapshotId).toBe('s4')
    expect(store.getSnapshot('session-1', 's5_inline', { preferVisual: true, windowId: 'hwnd:0x300' })?.snapshotId).toBe('s5_inline')
  })

  it('tracks persistent Windows elevation across session revocations and routes tool calls to the elevated sidecar until explicitly revoked', async () => {
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32')
    vi.spyOn(computerUsePlugin, 'isComputerUsePlatformSupported').mockReturnValue(true)
    vi.spyOn(computerUsePlugin, 'isComputerUsePluginReady').mockReturnValue(true)

    const standardClient = new ComputerUseSidecarClient()
    const elevatedClient = new ComputerUseSidecarClient()
    const standardCall = vi.spyOn(standardClient, 'callTool').mockResolvedValue({
      content: [{ type: 'text', text: '{"status":"ok","windows":[]}' }],
      isError: false,
    })
    const elevatedCall = vi.spyOn(elevatedClient, 'callTool').mockResolvedValue({
      content: [{ type: 'text', text: '{"status":"ok","windows":[]}' }],
      isError: false,
    })

    const service = new ComputerUseService({
      sidecarClient: standardClient,
      elevatedSidecarClient: elevatedClient,
    })
    const identity: DesktopControllerIdentity = {
      sessionId: 'sess-persistent',
      rootSessionId: 'sess-persistent',
      turnId: 'turn-1',
      callId: 'call-1',
      actor: 'main-agent',
      label: '主对话',
    }

    try {
      expect(service.getState().elevated).toBe(false)
      expect(service.getState().elevationPersistent).toBe(false)

      const granted = await service.requestElevation({ scope: 'persistent' })
      expect(granted.snapshot.elevated).toBe(true)
      expect(granted.snapshot.elevationPersistent).toBe(true)
      expect(service.isElevationGranted('other-session')).toBe(true)

      await service.revokeElevation('sess-persistent')
      expect(service.isElevationGranted('sess-persistent')).toBe(true)
      expect(service.getState().elevationPersistent).toBe(true)

      elevatedCall.mockClear()
      standardCall.mockClear()
      const res = await service.executeTool({
        toolName: 'window_manage',
        args: { op: 'list' },
        identity,
      })
      expect(res.ok).toBe(true)
      expect(elevatedCall).toHaveBeenCalledTimes(1)
      expect(standardCall).not.toHaveBeenCalled()

      const revoked = await service.revokeElevation()
      expect(revoked.snapshot.elevated).toBe(false)
      expect(revoked.snapshot.elevationPersistent).toBe(false)
      expect(service.isElevationGranted('sess-persistent')).toBe(false)

      elevatedCall.mockClear()
      standardCall.mockClear()
      const afterRevoke = await service.executeTool({
        toolName: 'window_manage',
        args: { op: 'list' },
        identity,
      })
      expect(afterRevoke.ok).toBe(true)
      expect(standardCall).toHaveBeenCalledTimes(1)
      expect(elevatedCall).not.toHaveBeenCalled()
    } finally {
      await service.shutdown()
      vi.restoreAllMocks()
    }
  })
})
