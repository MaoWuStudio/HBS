// SPDX-License-Identifier: MPL-2.0
import { presentHumanDecision } from './protected-input-interlock'
import type { BrowserWindow } from 'electron'
import { HBS_TOOL_APPROVAL_REQUESTED_CHANNEL, HBS_TOOL_APPROVAL_RESOLVED_CHANNEL, type HbsToolApprovalRequestedEvent, type RespondHbsToolApprovalResult } from '@shared/permissions/toolApprovals'
import { publishWorkbenchAttention, settleWorkbenchDecision } from '../../notifications/workbench-notification-events'
import { isHbsFullAccessTurn, markHbsUserInputRequestedDuringTurn, revalidateHbsTurnPermissionStateAuthority, type HbsTurnPermissionState } from './turn-permission-state'

export type HumanToolApprovalResult = Readonly<{ approved: true } | { approved: false; status: 'denied' | 'cancelled' | 'unavailable'; message: string }>
interface Input {
  event: HbsToolApprovalRequestedEvent
  permissionState: Readonly<HbsTurnPermissionState>
  signal?: AbortSignal
  waitForUser?: <T>(wait: () => Promise<T>) => Promise<T>
  requireDecision?: boolean
  onSessionRemember?: () => void
  onPersistentRemember?: () => void
}
interface Pending extends Input { window: BrowserWindow; resolve: (result: HumanToolApprovalResult) => void; detach: () => void }

/** One-shot user decisions for app resources and batched file actions, tied to the live turn. */
export class HumanToolApprovalHost {
  private readonly pending = new Map<string, Pending>()
  hasPendingUserApproval(sessionId?: string): boolean {
    return sessionId === undefined ? this.pending.size > 0 : [...this.pending.values()].some(row => row.event.sessionId === sessionId)
  }
  constructor(private readonly options: { getMainWindow: () => BrowserWindow | null; isWindowTrusted: (window: BrowserWindow) => boolean }) {}
  async request(input: Input): Promise<HumanToolApprovalResult> {
    if (input.signal?.aborted || !revalidateHbsTurnPermissionStateAuthority(input.permissionState)) return { approved: false, status: 'cancelled', message: 'app_action_authority_retired' }
    if (!input.requireDecision && isHbsFullAccessTurn(input.permissionState)) return { approved: true }
    const window = this.options.getMainWindow()
    if (!window || !this.options.isWindowTrusted(window)) return { approved: false, status: 'unavailable', message: 'app_action_window_unavailable' }
    const contents = window.webContents
    const wait = () => new Promise<HumanToolApprovalResult>((resolve) => {
      const cancel = () => this.settle(input.event.requestId, { approved: false, status: 'cancelled', message: 'app_action_cancelled' })
      const navigation = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => { if (mainFrame && !inPlace) cancel() }
      const detach = () => { input.signal?.removeEventListener('abort', cancel); window.removeListener('closed', cancel); contents.removeListener('destroyed', cancel); contents.removeListener('did-start-navigation', navigation) }
      this.pending.set(input.event.requestId, { ...input, window, resolve, detach })
      input.signal?.addEventListener('abort', cancel, { once: true }); window.once('closed', cancel); window.webContents.once('destroyed', cancel); window.webContents.on('did-start-navigation', navigation)
      markHbsUserInputRequestedDuringTurn(input.permissionState)
      presentHumanDecision(input.event.requestId, () => {
        try {
          window.webContents.send(HBS_TOOL_APPROVAL_REQUESTED_CHANNEL, input.event)
          const detail = input.event.requestKind === 'image_transfer'
            ? `跨渠道传输图片（${input.event.purpose}）`
            : `执行操作 ${input.event.toolName}`
          publishWorkbenchAttention({ window, kind: 'approval', sessionId: input.event.sessionId, id: input.event.requestId, detail })
        } catch { this.settle(input.event.requestId, { approved: false, status: 'unavailable', message: 'app_action_projection_failed' }) }
      }, input.event.sessionId)
    })
    return input.waitForUser ? input.waitForUser(wait) : wait()
  }
  respond(raw: unknown): RespondHbsToolApprovalResult {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, status: 'ignored' }
    const value = raw as Record<string, unknown>
    if (typeof value.requestId !== 'string' || Object.keys(value).some((key) => key !== 'requestId' && key !== 'decision')
      || value.decision !== 'allow_once' && value.decision !== 'grant_for_session' && value.decision !== 'allow_always' && value.decision !== 'reject') return { ok: false, status: 'ignored' }
    const pending = this.pending.get(value.requestId)
    if (!pending) return { ok: false, status: 'ignored' }
    if (value.decision === 'grant_for_session' && typeof pending.onSessionRemember !== 'function') {
      return { ok: false, status: 'ignored' }
    }
    if (value.decision === 'allow_always' && (pending.event.requestKind !== 'image_transfer' || !pending.onPersistentRemember)) {
      return { ok: false, status: 'ignored' }
    }
    if (pending.signal?.aborted || !this.options.isWindowTrusted(pending.window) || !revalidateHbsTurnPermissionStateAuthority(pending.permissionState)) {
      this.settle(value.requestId, { approved: false, status: 'cancelled', message: 'app_action_authority_retired' })
      return { ok: false, status: 'ignored' }
    }
    if (value.decision === 'grant_for_session') {
      pending.onSessionRemember?.()
    }
    if (value.decision === 'allow_always') pending.onPersistentRemember?.()
    this.settle(value.requestId, value.decision === 'allow_always' || value.decision === 'allow_once' || value.decision === 'grant_for_session'
      ? { approved: true }
      : { approved: false, status: 'denied', message: 'app_action_user_rejected' })
    return { ok: true, status: 'accepted' }
  }
  cancelSession(sessionId: string): void { for (const [id, row] of this.pending) if (row.event.sessionId === sessionId) this.settle(id, { approved: false, status: 'cancelled', message: 'app_action_cancelled' }) }
  cancelAll(): void { for (const id of [...this.pending.keys()]) this.settle(id, { approved: false, status: 'cancelled', message: 'app_action_cancelled' }) }
  private settle(id: string, result: HumanToolApprovalResult): void {
    const row = this.pending.get(id)
    if (!row) return
    settleWorkbenchDecision(id)
    this.pending.delete(id); row.detach(); row.resolve(result)
    try { row.window.webContents.send(HBS_TOOL_APPROVAL_RESOLVED_CHANNEL, { schemaVersion: 1, requestId: id, sessionId: row.event.sessionId, status: result.approved ? 'approved' : result.status === 'denied' ? 'rejected' : result.status === 'cancelled' ? 'aborted' : 'unavailable', reasonCode: result.approved ? 'app_action_approved' : result.message }) } catch { /* A closed view cannot replay a settled approval. */ }
  }
}
let installed: HumanToolApprovalHost | undefined
export function installHumanToolApprovalHost(host: HumanToolApprovalHost): () => void {
  installed = host
  return () => {
    if (installed === host) installed = undefined
  }
}
export function currentHumanToolApprovalHost(): HumanToolApprovalHost | undefined { return installed }
