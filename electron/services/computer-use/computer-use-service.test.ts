// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import {
  assertObjectJsonSchema,
  DEFAULT_HARNESS_CONFIG,
  HARNESS_TOOL_SIZED_IMAGE_INDICES,
  projectCompactionSourceMessages,
  type HarnessModel,
  type HarnessModelEvent,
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
import { createHbsHarnessCorePlanningInputTokenEstimator } from '../harness/chat/provider-manager-harness-model-adapter'
import { createTestHarnessModelRequest } from '../providers/test-support'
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
import {
  pruneHistoricalComputerUseObservations,
  withPrunedHistoricalComputerUseObservations,
} from './computer-use-context-pruner'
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
import type { ComputerUseSidecarClient, SidecarToolCallResult } from './sidecar-client'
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
      expect(canRememberComputerUseTargetWindow(wbTarget)).toBe(false)
      const obsEvidence = computerUseActionEvidence('observe', {}, wbTarget)
      const perm = { sessionId: 'chief', approvalPolicy: 'never', sandboxMode: 'danger-full-access', reviewer } as HbsTurnPermissionState
      for (const id of ['one', 'two']) {
        await approveComputerUseAction({ capability: { id: 'observe' }, args: {} } as RuntimeCapabilityExecutionRequest, obsEvidence, { permissionState: perm, providerToolCallIdentity: id })
      }
      expect(requestBuiltinTool).toHaveBeenCalledTimes(2)
      expect(requestBuiltinTool.mock.calls[0]?.[0]).toMatchObject({ requireDecision: true, forceUser: reviewer === 'user' })
      expect(requestBuiltinTool.mock.calls[0]?.[0]).not.toHaveProperty('sessionRemember')
    }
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

    // Full-access skips external elevated click but forces user confirmation for HBS workbench
    const fullPerm = { sessionId: 'chief', approvalPolicy: 'never', reviewer: 'user', sandboxMode: 'danger-full-access' } as HbsTurnPermissionState
    const clickArgs = { action: 'click', window_id: 'hwnd:0x11' }
    const clickReq = { capability: createBuiltinCapability('act'), args: clickArgs }
    const target = { windowId: clickArgs.window_id, title: 'Editor', exeName: 'editor.exe', elevated: true, className: 'Editor' }
    await approveComputerUseAction(clickReq, computerUseActionEvidence('act', clickArgs, { ...target, isHostWorkbench: false }), { permissionState: fullPerm, providerToolCallIdentity: 'c1' })
    expect(requestBuiltinTool).not.toHaveBeenCalled()
    await expect(approveComputerUseAction(clickReq, computerUseActionEvidence('act', clickArgs, { ...target, isHostWorkbench: true }), { permissionState: fullPerm, providerToolCallIdentity: 'c2' }))
      .rejects.toBeInstanceOf(ComputerUseActionApprovalError)
    expect(requestBuiltinTool).toHaveBeenCalledWith(expect.objectContaining({ requireDecision: true, forceUser: true }))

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

    const launched = await service.executeTool({ toolName: 'window_manage', args: { op: 'launch', app: 'calc.exe' }, identity: sessionA, apiProvider: 'xai', model: 'grok-4.7' })
    expect(launched.ok).toBe(true)
    expect(toolCalls[0]?.args._overlay).toMatchObject({ enabled: true, lock_input: true, shield_style: 'warm-veil' })
    expect(launched.data.initial_observation).toMatchObject({ snapshot_id: 'snap_init_1', mode: 'skeleton' })

    // Lease contention rejects sessionB while sessionA holds desktop
    await expect(service.executeTool({ toolName: 'window_manage', args: { op: 'list' }, identity: sessionB }))
      .rejects.toMatchObject({ reasonCode: 'desktop_lease_busy', retryable: true } satisfies Partial<ComputerUseServiceError>)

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
  })

  it('preserves openai-codex auto detail, caps anthropic sizing at 1568, canonicalizes window IDs, transcodes grok WebP, and tracks mid-flight pause/child leases', async () => {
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

    const result = await service.executeTool({ toolName: 'window_manage', args: { op: 'list' }, identity: makeIdentity('live-win32-session'), apiProvider: 'google', model: 'models/gemini-4-carbon' })
    expect(result.ok && Array.isArray(result.data.windows)).toBe(true)
    const windows = result.data.windows as Array<{ window_id?: string; minimized?: boolean; isHostWorkbench?: boolean }>
    const hostWin = windows.find((item) => item.isHostWorkbench)
    if (hostWin) {
      expect((await service.executeTool({ toolName: 'observe', identity: makeIdentity('live-win32-session'), args: { window_id: hostWin.window_id } })).errorCode).toBe('ERR_HOST_WINDOW_PROTECTED')
    }
    const candidate = windows.find((item) => typeof item.window_id === 'string' && !item.isHostWorkbench && item.minimized !== true)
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

describe('pruneHistoricalComputerUseObservations', () => {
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

  async function streamOnce(model: HarnessModel, sessionId: string, turnId: string, messages: readonly HarnessModelMessage[]) {
    const events = []
    for await (const ev of model.stream(createTestHarnessModelRequest({
      sessionId,
      turnId,
      messages,
      cacheHint: { key: sessionId, stablePrefixMessageCount: 0 },
    }))) {
      events.push(ev)
    }
    return events
  }

  it('short-circuits small/plain transcripts, folds older semantic & visual captures while keeping latest 2 each, and ignores short action summaries', () => {
    const shortList: readonly HarnessModelMessage[] = [
      { role: 'user', content: [{ type: 'text', text: '打开计算器并点击 7' }] },
      makeDesktopMsg({ callId: 'c1', toolName: 'observe', data: { snapshot_id: 'snap_1', element_count: 12, elements_text: buildLongElements('snap_1') }, withImage: true }),
      makeDesktopMsg({ callId: 'c2', toolName: 'act', data: { status: 'ok', delivery: 'delivered_verified', post_observation: { snapshot_id: 'snap_2', element_count: 12, elements_text: buildLongElements('snap_2') } } }),
    ]
    expect(pruneHistoricalComputerUseObservations(shortList)).toBe(shortList)

    const plainChat: readonly HarnessModelMessage[] = [
      { role: 'user', content: [{ type: 'text', text: 'Explain prompt caching' }] },
      { role: 'tool', toolResult: { callId: 'r1', toolName: 'file_read', status: 'completed', isError: false }, content: [{ type: 'text', text: 'x'.repeat(25_000) }] },
    ]
    expect(pruneHistoricalComputerUseObservations(plainChat)).toBe(plainChat)

    const [s1, s2, s3, s4] = [1, 2, 3, 4].map((n) => buildLongElements(`snap_${n}`))
    const original: readonly HarnessModelMessage[] = [
      { role: 'user', content: [{ type: 'text', text: '多步操作测试' }] },
      makeDesktopMsg({ callId: 'c1', toolName: 'window_manage', data: { status: 'ok', target_window: { window_id: 'hwnd:0x100' }, initial_observation: { snapshot_id: 'snap_1', mode_used: 'skeleton', element_count: 12, elements_text: s1 } } }),
      makeDesktopMsg({ callId: 'c2', toolName: 'observe', data: { snapshot_id: 'snap_2', window_id: 'hwnd:0x100', mode_used: 'skeleton', element_count: 12, elements_text: s2 }, withImage: true }),
      makeDesktopMsg({ callId: 'c3', toolName: 'inspect_visual', data: { status: 'ok', crop_id: 'crop_1', snapshot_id: 'snap_2', window_id: 'hwnd:0x100' }, withImage: true }),
      makeDesktopMsg({ callId: 'c4', toolName: 'act', data: { status: 'ok', delivery: 'delivered_verified', retry: 'unsafe', post_observation: { snapshot_id: 'snap_3', mode_used: 'diff', element_count: 12, elements_text: s3 } } }),
      makeDesktopMsg({ callId: 'c5', toolName: 'observe', data: { snapshot_id: 'snap_4', window_id: 'hwnd:0x100', mode_used: 'full', element_count: 12, elements_text: s4 }, withImage: true }),
    ]
    const pruned = pruneHistoricalComputerUseObservations(original)
    expect(pruned).not.toBe(original)
    expect(JSON.parse((original[1]!.content[0] as { text: string }).text).data.initial_observation.elements_text).toBe(s1)
    expect(JSON.parse((pruned[1]!.content[0] as { text: string }).text).data.initial_observation).toMatchObject({ snapshot_id: 'snap_1', historical_observation_folded: true })
    expect(pruned[2]!.content.some((p) => p.type === 'image')).toBe(false)
    expect(JSON.parse((pruned[2]!.content[0] as { text: string }).text).data).toMatchObject({ historical_observation_folded: true, historical_image_folded: true })
    expect(pruned[3]!.content.some((p) => p.type === 'image')).toBe(true)
    expect(JSON.parse((pruned[4]!.content[0] as { text: string }).text).data.post_observation.elements_text).toBe(s3)
    expect(pruned[5]!.content.some((p) => p.type === 'image')).toBe(true)
    expect(JSON.parse((pruned[5]!.content[0] as { text: string }).text).data.elements_text).toBe(s4)

    // Planning token estimator reflects folded savings
    const estimator = createHbsHarnessCorePlanningInputTokenEstimator({ provider: 'anthropic', model: 'claude-sonnet-4-5' })
    const accounting = { approximateCharactersPerToken: 4, messageOverheadTokens: 4, imageTokenEstimate: 1024 }
    expect(estimator.estimateInputTokens({ messages: original, context: [], tools: [], accounting }))
      .toBe(estimator.estimateInputTokens({ messages: pruned, context: [], tools: [], accounting }))

    // Short < 180-char action summaries do not push out full semantic trees
    const shortSummary = '<untrusted_ui_content>@snap_short:1 [button] "OK"</untrusted_ui_content>'
    const mixed = pruneHistoricalComputerUseObservations([
      makeDesktopMsg({ callId: 'f1', toolName: 'observe', data: { snapshot_id: 'snap_full_1', elements_text: s1 } }),
      makeDesktopMsg({ callId: 'f2', toolName: 'observe', data: { snapshot_id: 'snap_full_2', elements_text: s2 } }),
      makeDesktopMsg({ callId: 'a3', toolName: 'act', data: { status: 'ok', post_observation: { snapshot_id: 'snap_short_3', elements_text: shortSummary } } }),
      makeDesktopMsg({ callId: 'a4', toolName: 'act', data: { status: 'ok', post_observation: { snapshot_id: 'snap_short_4', elements_text: shortSummary } } }),
    ])
    expect(JSON.parse((mixed[0]!.content[0] as { text: string }).text).data.elements_text).toBe(s1)
    expect(JSON.parse((mixed[1]!.content[0] as { text: string }).text).data.elements_text).toBe(s2)
  })

  it('folds run_tool_script desktop screenshots selectively without touching workspace read images', () => {
    const picture = { type: 'image' as const, source: { type: 'base64' as const, mediaType: 'image/png', data: 'iVBORw0KGgo=' } }
    const messages: readonly HarnessModelMessage[] = [
      { role: 'assistant', content: [], toolCalls: [{ id: 'read-script-1', name: 'run_tool_script', arguments: { code: 'return await tools.hbs.view_image({ path: "diagram.png" })' }, argumentsJson: '{}' }] },
      { role: 'tool', toolResult: { callId: 'read-script-1', toolName: 'run_tool_script', status: 'completed', isError: false }, content: [{ type: 'text', text: '{"value":"diagram"}' }, picture] },
      ...[1, 2, 3].flatMap((n): HarnessModelMessage[] => [
        { role: 'assistant', content: [], toolCalls: [{ id: `cu-script-${n}`, name: 'run_tool_script', arguments: { code: `return await tools.hbs.inspect_visual({ snapshot_id: "snap_${n}" })` }, argumentsJson: '{}' }] },
        { role: 'tool', toolResult: { callId: `cu-script-${n}`, toolName: 'run_tool_script', status: 'completed', isError: false }, content: [{ type: 'text', text: `{"value":"crop_${n}"}` }, picture] },
      ]),
    ]
    const pruned = pruneHistoricalComputerUseObservations(messages)
    expect(pruned[1]!.content.some((p) => p.type === 'image')).toBe(true)
    expect(pruned[3]!.content.some((p) => p.type === 'image')).toBe(false)
    expect(pruned[5]!.content.some((p) => p.type === 'image')).toBe(true)
    expect(pruned[7]!.content.some((p) => p.type === 'image')).toBe(true)

    const mixed = projectCompactionSourceMessages([1, 2, 3].map((index) => ({
      id: String(index), createdAt: index, role: 'tool',
      toolResult: { callId: String(index), toolName: 'run_tool_script', status: 'completed', isError: false },
      content: [picture, picture], metadata: { [HARNESS_TOOL_SIZED_IMAGE_INDICES]: [0] },
    })), DEFAULT_HARNESS_CONFIG)
    const prunedMixed = pruneHistoricalComputerUseObservations(mixed)
    expect(prunedMixed[0]?.content).toEqual([picture])
    expect(prunedMixed.slice(1)).toEqual(mixed.slice(1))
  })

  it('preserves prefix across steps/turns below watermark, defers during steering, and shares watermark across wrappers/compaction/forks', async () => {
    const captured: Array<Readonly<HarnessModelRequest>> = []
    const released: Array<[string, string]> = []
    let nextEvents: Array<{ type: string; [key: string]: unknown }> = []
    const baseModel: HarnessModel = {
      releaseTurn(s, t) { released.push([s, t]) },
      async *stream(req) {
        captured.push(req)
        for (const ev of nextEvents) yield ev as never
        yield { type: 'text_delta', delta: 'ok' }
      },
    }
    const obs = (prefix: string, n: number) => makeDesktopMsg({
      callId: `${prefix}-${n}`, toolName: 'observe',
      data: { snapshot_id: `${prefix}_${n}`, elements_text: buildLongElements(`${prefix}_${n}`, 12) }, withImage: true,
    })

    // Cross-turn watermark batching (cold start with 3 -> fold snap_1, keep 2..6 append-only -> fold at 7)
    const turn1 = withPrunedHistoricalComputerUseObservations(baseModel, baseModel)
    const step1 = [obs('s', 1), obs('s', 2), obs('s', 3)]
    await streamOnce(turn1, 's1', 'turn-1', step1.map((m) => structuredClone(m)))
    const step2 = [...step1, obs('s', 4)]
    await streamOnce(turn1, 's1', 'turn-1', step2.map((m) => structuredClone(m)))
    expect(captured[1]!.messages.slice(0, 3)).toEqual(captured[0]!.messages)
    turn1.releaseTurn?.('s1', 'turn-1')
    expect(released).toEqual([['s1', 'turn-1']])

    const turn2 = withPrunedHistoricalComputerUseObservations(baseModel, baseModel)
    const t2Base = [...step2, { role: 'user' as const, content: [{ type: 'text' as const, text: '继续' }] }]
    await streamOnce(turn2, 's1', 'turn-2', t2Base.map((m) => structuredClone(m)))
    expect(captured[2]!.messages.slice(0, 4)).toEqual(captured[1]!.messages)
    const t2With6 = [...t2Base, obs('s', 5), obs('s', 6)]
    await streamOnce(turn2, 's1', 'turn-2', t2With6.map((m) => structuredClone(m)))
    expect(captured[3]!.messages.slice(0, 5)).toEqual(captured[2]!.messages)
    await streamOnce(turn2, 's1', 'turn-2', [...t2With6, obs('s', 7)].map((m) => structuredClone(m)))
    for (const idx of [0, 1, 2, 3, 5]) expect(captured[4]!.messages[idx]!.content.some((p) => p.type === 'image')).toBe(false)
    expect(captured[4]!.messages[6]!.content.some((p) => p.type === 'image')).toBe(true)
    expect(captured[4]!.messages[7]!.content.some((p) => p.type === 'image')).toBe(true)

    // Deferring fold while steering is pending reconciliation
    const steerWrapped = withPrunedHistoricalComputerUseObservations(baseModel)
    const steerHist: HarnessModelMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'Start' }] }]
    await streamOnce(steerWrapped, 's-steer', 't-0', [...steerHist])
    for (let n = 1; n <= 5; n += 1) {
      steerHist.push(obs('f', n))
      nextEvents = n === 5
        ? [{ type: 'steering', status: 'accepted', inputs: [{ id: 'st-1', message: [{ type: 'text', text: 'Wait' }] }] }, { type: 'done', finishReason: 'tool_calls', nextAction: 'provider_continuation' }]
        : [{ type: 'done', finishReason: 'tool_calls' }]
      await streamOnce(steerWrapped, 's-steer', 't-0', [...steerHist])
    }
    steerHist.push(obs('f', 6))
    nextEvents = [{ type: 'steering', status: 'applied', inputs: [{ id: 'st-1', message: [{ type: 'text', text: 'Wait' }] }] }, { type: 'done', finishReason: 'tool_calls' }]
    await streamOnce(steerWrapped, 's-steer', 't-0', [...steerHist])
    expect(captured.at(-1)!.messages.filter((m) => m.content.some((p) => p.type === 'image'))).toHaveLength(6)
    steerHist.push(obs('f', 7))
    nextEvents = [{ type: 'done', finishReason: 'stop' }]
    await streamOnce(steerWrapped, 's-steer', 't-0', [...steerHist])
    expect(captured.at(-1)!.messages.filter((m) => m.content.some((p) => p.type === 'image'))).toHaveLength(2)

    // Shared stateOwner + readOnly compaction + forked child fallbackSessionId
    const sharedOwner = {}
    const answerSink: Array<Readonly<HarnessModelRequest>> = []
    const summarySink: Array<Readonly<HarnessModelRequest>> = []
    const makeSink = (sink: Array<Readonly<HarnessModelRequest>>): HarnessModel => Object.freeze({
      async *stream(req: HarnessModelRequest): AsyncGenerator<HarnessModelEvent> { sink.push(req); yield { type: 'text_delta', delta: 'ok' }; yield { type: 'done', finishReason: 'stop' } },
    })
    const parentHist: HarnessModelMessage[] = [{ role: 'user', content: [{ type: 'text', text: 'Run' }] }]
    const m1 = withPrunedHistoricalComputerUseObservations(makeSink(answerSink), sharedOwner, { ownerIdentity: 'route-a' })
    for (let step = 0; step <= 4; step += 1) {
      if (step > 0) parentHist.push(obs('sh', step))
      await streamOnce(m1, 'parent-cu', 'turn-1', [...parentHist])
    }
    expect(answerSink.at(-1)!.messages.filter((m) => m.content.some((p) => p.type === 'image'))).toHaveLength(4)

    const summary = withPrunedHistoricalComputerUseObservations(makeSink(summarySink), sharedOwner, { ownerIdentity: 'route-a', readOnly: true })
    await streamOnce(summary, 'parent-cu', 'compaction-1', parentHist.slice(0, 4))
    expect(summarySink[0]!.messages.filter((m) => m.content.some((p) => p.type === 'image'))).toHaveLength(3)

    const m2 = withPrunedHistoricalComputerUseObservations(makeSink(answerSink), sharedOwner, { ownerIdentity: 'route-a' })
    await streamOnce(m2, 'parent-cu', 'turn-2', [...parentHist, { role: 'user', content: [{ type: 'text', text: 'Continue' }] }])
    expect(answerSink.at(-1)!.messages.slice(0, parentHist.length)).toEqual(answerSink.at(-2)!.messages)

    const fork = withPrunedHistoricalComputerUseObservations(makeSink(answerSink), sharedOwner, { ownerIdentity: 'route-a', fallbackSessionId: 'parent-cu' })
    await streamOnce(fork, 'child-cu-fork', 'child-turn-1', [...parentHist, { role: 'user', content: [{ type: 'text', text: 'Subagent' }] }])
    expect(answerSink.at(-1)!.messages.slice(0, parentHist.length)).toEqual(answerSink.at(-2)!.messages.slice(0, parentHist.length))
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
    ['anthropic', 'claude-opus-4-6-20260501', { max_long_edge: 1_568, grid_multiple: 28, detail_hint: 'auto' }, 'sent_image_px'],
    ['google', 'models/gemini-4-carbon', { max_long_edge: 1_920, detail_hint: 'original' }, 'normalized_1000'],
    ['google-vertex', 'google/gemini-4-hydrogen', { max_long_edge: 1_920, detail_hint: 'original' }, 'normalized_1000'],
    ['google-vertex', 'anthropic/claude-sonnet-4-6@default', { max_long_edge: 1_568, grid_multiple: 28, detail_hint: 'auto' }, 'sent_image_px'],
    ['google-vertex', 'publishers/anthropic/models/claude-opus-4-6@20260205', { max_long_edge: 1_568, grid_multiple: 28, detail_hint: 'auto' }, 'sent_image_px'],
    ['openai', 'gpt-6.2-sol', { max_long_edge: 2_048, grid_multiple: 32, detail_hint: 'original' }, 'normalized_1000'],
    ['openai', 'gpt-6-mini', { max_long_edge: 2_048, grid_multiple: 32, detail_hint: 'original' }, 'normalized_1000'],
    ['openai-codex', 'openai-codex/gpt-6.2-sol', { max_long_edge: 1_600, grid_multiple: 32, detail_hint: 'auto' }, 'normalized_1000'],
    ['zhipuai', 'glm-4.6v', { max_long_edge: 1_344, grid_multiple: 28, detail_hint: 'high' }, 'normalized_1000'],
    ['custom-compatible', 'qwen-vl-max', { max_long_edge: 1_280, detail_hint: 'high' }, 'normalized_1000'],
  ] as const)('resolves vision budget for %s / %s', (provider, model, targetSizing, preferredCoordinateMode) => {
    expect(resolveComputerUseVisionBudget({ provider, model })).toEqual({ targetSizing, preferredCoordinateMode })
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
})
