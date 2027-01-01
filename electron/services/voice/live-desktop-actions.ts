// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import { createBuiltinCapability } from '@shared/runtime/runtimeCapabilityRegistry'
import { resolveHostBoundWorkspaceBinding } from '../harness/sessions/host-workspace-binding'
import { issueChatHostWorkspaceExecutionContext } from '../chat/dispatch/chat-workspace-execution-context'
import { resolveMainChatEnvironmentSelection } from '../chat/permissions/chat-turn-permission-state'
import { foregroundWindow, windowFrameKey } from '../computer-use/desktop-continuation'
import { diagnosticKey } from '../harness/runtime-events/diagnostic-events'
import { recordDiagnostic } from '../harness/runtime-events/diagnostic-journal'
import { voiceDiagnosticKeys } from './live-task-updates'
import { clickNamedButtons, type WindowGesture } from './live-window-controls'
import { ensureComputerUsePlugin, isComputerUsePluginReady } from '../computer-use/computer-use-plugin'
import { desktopPlatform } from '../host/platform-composition'
import { getComputerUseService } from '../computer-use/computer-use-service'
import { loadConfig } from '../config/config-store'
import { resolvePermissionApprovalSettings } from '../config/permission-approval-settings'
import { resolveScopedPermissionDefaults } from '../config/scoped-permission-defaults'
import { currentChatTurnControlService } from '../harness/sessions/chat-turn-control-service'
import { createMainHostRuntimeCapabilityExecutionTransaction } from '../harness/runtime-control/main-host-runtime-capability-execution-transaction'
import { recordRuntimeCapabilityExecution } from '../harness/runtime-events/runtime-capability-execution-recorder'
import { getSessionById, getSessionMetadata } from '../persistence/database/app-database'
import { getMainSessionRuntimeAuthorityGeneration } from '../persistence/session-runtime-authority-lifecycle'
import { releaseMainWorkspaceToolExecutionContext } from '../sandbox/execution-context/tool-execution-context'
import { getActiveMainSessionOperationOwner } from '../session-operations/main-session-operation-admission'
import { readMainHbsSessionEnvironmentAttachments } from '../tools/permissions/environment-attachment-store'
import { resolveSessionPermissionProfileSelection } from '../tools/permissions/session-permission-profile-state'
import { captureHbsSessionSecurityInstanceSnapshot } from '../tools/permissions/session-security-instance'
import { resolveMainWorkspaceConfigurationId } from '../tools/permissions/session-workspace-root-selection'
import { getHbsTrustedPermissionProfileCatalogHostState } from '../tools/permissions/trusted-permission-profile-catalog-host'
import { createHbsTurnPermissionState } from '../tools/permissions/turn-permission-state'
import type { VoiceGuideIntent } from './live-screen-guide'
import type { VoiceDesktopIntent } from './live-call-intent'
import { livePerception, liveRecord } from './live-perception-coordinator'

type Command = Exclude<VoiceDesktopIntent, { kind: 'control' | 'guide' }>
type Args = Record<string, unknown>
const DESKTOP_SCROLL_WHEEL_STEPS = 3
const NON_WINDOWS_DEFAULT_SCROLL_POINT = [500, 500] as const
const browsers = new Set(['msedge', 'chrome', 'firefox', 'brave', 'opera', 'vivaldi', 'chromium'])
const exe = (w: Args) => typeof w.exe_name === 'string' ? w.exe_name.toLowerCase().replace(/\.exe$/u, '') : ''

/** No raw keys, coordinates, window IDs or free-form commands from the voice model. */
export function selectDesktopAction(intent: Command, list: Args) {
  let window = foregroundWindow(list)
  if (intent.kind === 'focus') {
    const aliases: Record<string, string> = { edge: 'msedge', 谷歌浏览器: 'chrome', 火狐: 'firefox', 记事本: 'notepad' }
    const rawApp = intent.app.trim().toLowerCase()
    const app = Object.hasOwn(aliases, rawApp) ? aliases[rawApp]! : rawApp
    const windows = Array.isArray(list.windows) ? list.windows.filter(liveRecord) : []
    const exeMatches = app ? windows.filter(w => exe(w) === app) : []
    const candidates = exeMatches.length > 0
      ? exeMatches
      : rawApp
        ? windows.filter(w => {
          const title = typeof w.title === 'string' ? w.title.toLowerCase() : ''
          return !!title && (title.includes(rawApp) || title.includes(app))
        })
        : []
    if (list.next_cursor || candidates.length !== 1) return
    window = candidates[0]
  }
  if (!window || typeof window.window_id !== 'string' || !window.pid || window.pid === process.pid
    || window.is_host_workbench || window.isHostWorkbench || window.elevated || window.hung || window.minimized || window.cloaked) return
  const window_id = window.window_id
  if (intent.kind === 'focus') return { window, tool: 'window_manage' as const, args: { window_id, op: 'focus', title: '切换窗口' } }
  if (intent.kind === 'browser' && !browsers.has(exe(window))) return
  const args: Args = { window_id, auto_observe: 'none' }
  if (intent.kind === 'scroll') {
    args.action = 'scroll'
    args.scroll_delta = [0, intent.direction === 'up' ? DESKTOP_SCROLL_WHEEL_STEPS : -DESKTOP_SCROLL_WHEEL_STEPS]
    args.title = '正在滚动'
    if (intent.mode !== 'once') {
      args.scroll_mode = intent.mode
      args.scroll_speed = intent.speed
    }
  } else {
    args.action = 'hotkey'
    args.keys = intent.kind === 'page'
      ? [intent.key]
      : process.platform === 'darwin'
        ? ['Meta', intent.key === 'Left' ? '[' : ']']
        : ['Alt', intent.key]
    args.title = intent.kind === 'page' ? '正在翻页' : '切换浏览记录'
  }
  return { window, tool: 'act' as const, args }
}

function openVoiceTransaction(sessionId: string, turnId: string, signal: AbortSignal, isExecutionOpen: () => boolean) {
  const metadata = getSessionMetadata(sessionId)
  if (!getSessionById(sessionId) || metadata?.preferredExecEnvironment === 'remote') return
  const binding = resolveHostBoundWorkspaceBinding(sessionId, undefined, metadata)
  const catalog = getHbsTrustedPermissionProfileCatalogHostState()
  const security = captureHbsSessionSecurityInstanceSnapshot(sessionId)
  const attachments = readMainHbsSessionEnvironmentAttachments(sessionId)
  if (!binding || catalog.status !== 'ready' || security.status !== 'ready' || attachments.status !== 'ready') return
  const config = loadConfig()
  const workspace = resolveMainWorkspaceConfigurationId(binding)
  const defaults = resolveScopedPermissionDefaults(config, workspace)
  const selection = resolveSessionPermissionProfileSelection(sessionId, {
    catalogSnapshot: catalog.snapshot, workspaceBinding: binding,
    defaultModeId: defaults.newSessionPermissionMode, defaultProfileId: defaults.newSessionPermissionProfileId,
    defaultApprovalPolicy: defaults.newSessionApprovalPolicy, defaultApprovalReviewer: defaults.newSessionApprovalReviewer,
  })
  if (selection.status !== 'ready') return
  const environment = resolveMainChatEnvironmentSelection({
    attachments, persistedSelection: attachments.selections[0], hostBoundWorkspacePath: binding.canonicalPath,
    currentWorkspaceRoots: binding.roots.map(root => root.canonicalPath),
  })
  const permissions = createHbsTurnPermissionState({
    sessionId, turnId, workspaceBinding: binding, selection: selection.selection,
    sessionSecurityInstance: security.snapshot, catalogSnapshot: catalog.snapshot,
    approvalSettings: resolvePermissionApprovalSettings(config, workspace),
    environmentSelection: environment.selection,
  })
  // Profiles requiring a turn-bound reviewer stay on the standard delegated path.
  if (permissions.status !== 'ready') return
  const context = issueChatHostWorkspaceExecutionContext({ binding, folderPath: binding.canonicalPath, accessMode: 'read-only',
    sessionId, loadWorkspaces: () => loadConfig(['workspaces']).workspaces ?? [] })
  const capabilities = { window_manage: createBuiltinCapability('window_manage'), act: createBuiltinCapability('act'), observe: createBuiltinCapability('observe') }
  const transaction = createMainHostRuntimeCapabilityExecutionTransaction({
    sessionId, turnPermissionState: permissions.state, executionContext: context, workspacePath: binding.canonicalPath,
    capabilityEntries: Object.values(capabilities), executionSignal: signal, isExecutionOpen, activeMediaSidecars: new Set(),
  })
  return {
    close() { releaseMainWorkspaceToolExecutionContext(context) },
    async execute(tool: keyof typeof capabilities, args: Args) {
      if (!isExecutionOpen() || !isComputerUsePluginReady(tool)) throw new Error('desktop_control_expired')
      const admission = transaction.admit({ capabilityId: capabilities[tool].id, args,
        stableInvocationIdentity: turnId + ':' + randomUUID() })
      if (admission.kind !== 'admitted') throw new Error(admission.reason)
      const execution = await admission.execute()
      if (execution.kind !== 'executed') throw new Error(execution.reason)
      execution.disposeMediaSidecar()
      const { result } = execution
      const audit = recordRuntimeCapabilityExecution({ source: 'chat-provider-runtime-capability-chunk', request: admission.request, result })
      if (audit.append.state !== 'accepted' && audit.append.state !== 'duplicate') throw new Error('voice_desktop_audit_failed')
      if (!liveRecord(result.output) || !liveRecord(result.output.data)) throw new Error(result.error || 'desktop_action_failed')
      if (!result.ok) throw new Error(result.error || 'desktop_action_failed')
      return result.output.data
    },
  }
}

export interface VoiceDesktopRequest {
  intent: VoiceDesktopIntent | VoiceGuideIntent | WindowGesture
  signal?: AbortSignal
  sessionId: string
  callId: string
  source: symbol
}

const receipt = (summary: string, ok = true) => ({ ok, desktopHandoff: 'gesture', summary, ...(!ok && { error: summary }) })
const pending = new Map<string, AbortController>()

/** Undefined means the shortcut did not apply. A denial or uncertain result always consumes the command. */
export async function runVoiceDesktopAction({ intent, sessionId, callId, source, signal: parent }: VoiceDesktopRequest) {
  const desktop = getComputerUseService()
  const call = livePerception.activeCall
  let dispatched = false
  const live = () => {
    const mic = livePerception.microphoneSource(callId)
    if ('current' in intent) return process.platform === 'win32' && mic?.epoch === source
      && (!mic.pausedSessionId || dispatched && livePerception.speechPaused) && mic.grant?.windowId === intent.window
    return mic?.epoch === source && (intent.kind !== 'annotate' || (!mic.pausedSessionId && mic.grant === intent.grant))
  }
  if (!live() || call?.owner.sessionId !== sessionId || call.owner.actorKind !== 'chat' || call.owner.rootSessionId !== sessionId) return
  if (intent.kind === 'control') {
    if (intent.action === 'clear_annotations') {
      if (process.platform !== 'win32') return
      const cleared = await desktop.clearAnnotations(sessionId)
      return cleared ? receipt('屏幕标注已清除。') : receipt('未能清除屏幕标注。', false)
    }
    if (intent.action === 'pause' || intent.action === 'resume') {
      if (!livePerception.desktopForCall(callId)) return
      const ok = await livePerception.handoffDesktop(callId, sessionId, intent.action)
      return receipt(!ok ? '桌面状态已变化。' : intent.action === 'pause' ? '已暂停。' : '已恢复，正在核对目标。', ok)
    }
    if (desktop.controlScroll(sessionId, intent.action)) return receipt(intent.action === 'stop' ? '已停止发送新的滚动操作。' : '已调整滚动。')
    const run = pending.get(callId)
    if (intent.action === 'stop' && run) {
      run.abort()
      return receipt('已中止当前桌面请求，请勿重试。')
    }
    return
  }
  if (intent.kind === 'scroll' && desktop.controlScroll(sessionId,
    intent.mode === 'once' ? `step-${intent.direction}` : intent.direction)) return receipt('已调整滚动方向。')
  const busy = () => currentChatTurnControlService()?.read(sessionId).active
    || getActiveMainSessionOperationOwner(sessionId) === 'chat_dispatch'
  if (pending.has(callId)) return receipt('上一次操作尚未结束，请先停止。', false)
  if (busy() || call.videoSourceKind === 'tab' || call.videoSourceKind === 'camera'
    || desktopPlatform.kind === 'wayland' && intent.kind !== 'focus') return
  const turnId = 'voice-desktop-' + randomUUID()
  const generation = getMainSessionRuntimeAuthorityGeneration(sessionId)
  const controller = new AbortController()
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal
  const reservation = desktop.reserveVoiceInput(sessionId, turnId, () => controller.abort())
  if (!reservation) return
  pending.set(callId, controller)
  const current = () => !signal.aborted && live() && generation === getMainSessionRuntimeAuthorityGeneration(sessionId)
  const unsubscribe = livePerception.subscribe(() => {
    if (!current()) controller.abort()
  })
  let transaction: ReturnType<typeof openVoiceTransaction>
  let owned = true
  async function release() {
    try {
      const state = desktop.getState()
      if (state.turnId === turnId && state.status === 'paused' && !('current' in intent)) await desktop.stop(sessionId)
      else await desktop.finishTurn(sessionId, turnId, false)
    }
    finally {
      transaction?.close()
      reservation?.release()
      unsubscribe()
      if (pending.get(callId) === controller) pending.delete(callId)
    }
  }
  try {
    if (!await ensureComputerUsePlugin('act')) return
    if (!current() || busy()) return receipt('操作已取消。', false)
    transaction = openVoiceTransaction(sessionId, turnId, signal, current)
    if (!transaction) return
    const link = { ...voiceDiagnosticKeys(sessionId, callId), turn: diagnosticKey(sessionId, turnId) }
    recordDiagnostic({ kind: 'voice_delegation', ...link, voiceStage: 'desktop_bound' })
    if ('current' in intent) {
      if (!intent.current()) return receipt('语音指令已变化，本次未执行。', false)
      const list = await transaction.execute('window_manage', { op: 'list', query: intent.window })
      if (!current() || !intent.current() || busy()) return receipt('操作已取消。', false)
      const win = foregroundWindow(list)
      if (!win || win.window_id !== intent.window || win.pid === process.pid || win.is_host_workbench
        || win.isHostWorkbench || win.elevated || !win.dpi || !Array.isArray(win.bounds_px)
        || intent.geometry && windowFrameKey(win) !== intent.geometry) return
      reservation.bind(win, windowFrameKey(win))
      livePerception.beginDesktopDecision(sessionId)
      const decision = livePerception.bindDesktopDecision(sessionId, true)
      const active = () => current() && !busy() && !decision?.() && (dispatched || intent.current())
      const result = await clickNamedButtons(intent.buttons, intent.window, {
        execute: transaction.execute, current: active,
        waitForSpeech: livePerception.bindButtonSpeechPause(sessionId, signal),
        beforeInput: () => { dispatched = true },
      })
      if (!result) return
      recordDiagnostic({ kind: 'voice_delegation', ...link, voiceStage: 'named_buttons' })
      return result.complete ? receipt('已按顺序发出 ' + result.sent + ' 次按钮点击，请以界面结果为准。')
        : receipt('已停止，已发出 ' + result.sent + ' 次点击。请核对当前界面，勿重复执行。', false)
    }
    if (intent.kind === 'annotate') {
      if (process.platform !== 'win32') return
      let target = intent.target
      if (intent.grant) {
        const shared = target && livePerception.guideSource(sessionId, target)
        if (!shared || shared.grant !== intent.grant || shared.width !== intent.frame?.[0] || shared.height !== intent.frame[1]) {
          return receipt('共享目标已变化，未执行标注。', false)
        }
      } else {
        if (call.videoActive || intent.mark.style !== 'text') return
        const win = foregroundWindow(await transaction.execute('window_manage', { op: 'list' }))
        if (!win || typeof win.window_id !== 'string' || win.pid === process.pid || win.is_host_workbench
          || win.isHostWorkbench || win.elevated || !current() || busy()) return
        reservation.bind(win)
        target = win.window_id
      }
      dispatched = true
      const data = await transaction.execute('act', {
        action: 'annotate', window_id: target, auto_observe: 'none', title: '屏幕标注',
        ...(intent.frame && { annotation_frame: intent.frame }), annotations: [intent.mark],
      })
      if (!current() || data.status !== 'ok') return receipt('未确认标注结果，请勿重复执行。', false)
      return { ...receipt('已添加屏幕标注，无需重复播报。'), silent: true }
    }
    if (intent.kind === 'guide') {
      if (process.platform !== 'win32') return
      const target = desktop.recentGuideTarget(sessionId)
      if (!target || (call.videoActive && !livePerception.guideSource(sessionId, target))) return
      dispatched = true
      const data = await transaction.execute('act', { action: 'annotate', window_id: target, edit: intent.edit, title: '调整屏幕标注' })
      if (!current() || data.status !== 'ok') return receipt('未确认标注修改，请核对画面。', false)
      return { ...receipt('已执行标注修改，尚未复看画面。'), silent: true }
    }
    const list = await transaction.execute('window_manage', { op: 'list' })
    const command = selectDesktopAction(intent, list)
    if (!current() || busy()) return receipt('操作已取消。', false)
    if (!command) return
    const frame = livePerception.latest(sessionId, callId)
    if ((call.videoActive && !frame)
      || (frame?.sourceKind === 'window' && (!frame.windowId || frame.windowId !== command.window.window_id))
      || (frame?.sourceKind === 'screen' && (!frame.monitorId || frame.monitorId !== command.window.visible_monitor_id))) return
    reservation.bind(command.window)
    if (command.tool === 'act' && desktopPlatform.kind === 'x11') {
      const anchor = await transaction.execute('observe', { window_id: command.window.window_id, mode: 'skeleton' })
      if (!anchor.snapshot_id || !current()) return receipt('未能确认当前窗口。', false)
      command.args.snapshot_id = anchor.snapshot_id
      if (intent.kind === 'scroll') command.args.point = [...NON_WINDOWS_DEFAULT_SCROLL_POINT]
    }
    dispatched = true
    const execution = transaction.execute(command.tool, command.args)
    if (intent.kind === 'scroll' && intent.mode !== 'once') {
      owned = false
      void execution.then(data => {
        if (current()) livePerception.message(sessionId, data.reached_edge ? '[地爬] 已到达滚动边界。' : '[地爬] 滚动已停止。')
      }, () => {
        if (current()) livePerception.message(sessionId, '[地爬] 滚动已中止，未确认到达边界。')
      }).finally(release).catch(() => {})
      return receipt('已请求持续滚动，可随时叫停。请以实际进度为准。')
    }
    await execution
    return receipt('操作已发出。请根据实际画面确认结果。')
  } catch (error) {
    console.warn('[LiveDesktopAction] Desktop request failed:', error)
    if (dispatched || signal.aborted) return receipt('桌面请求未能确认完成，请勿重复执行。', false)
    // Read-only listing and observation may themselves be denied by the host.
    if (transaction) return receipt('桌面操作未获确认，本次已停止。', false)
    return
  } finally {
    if (owned) await release()
  }
}
