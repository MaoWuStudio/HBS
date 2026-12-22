// SPDX-License-Identifier: MPL-2.0
import { HBS_TOOL_APPROVAL_REQUESTED_CHANNEL, HBS_TOOL_APPROVAL_RESOLVED_CHANNEL, type HbsSettingsApprovalRequestedEvent, type RespondHbsToolApprovalResult } from '@shared/permissions/toolApprovals'
import type { SettingChange } from '@shared/settings/settingsOperations'
import type { FileOperationPreview } from '@shared/workspace/fileBatchOperations'
import type { ApprovalBuiltinToolName } from '@shared/permissions/permissionApprovalSettings'
import type { BrowserActionEvidence } from '@shared/browser/browserActionEvidence'
import type { HbsCommandApprovalReviewerFailure } from '@shared/commands/commandApprovalFailure'
import { presentHumanDecision } from '../tools/permissions/protected-input-interlock'
import type { BrowserWindow } from 'electron'
import { randomUUID } from 'node:crypto'
import { publishWorkbenchAttention, settleWorkbenchDecision } from '../notifications/workbench-notification-events'
import { captureHbsApprovalReviewEvidence, revalidateHbsApprovalReviewEvidence } from '../tools/permissions/approval-review-turn-binding'
import { bindApprovalReviewerReadOnlyEnvironment } from '../tools/permissions/bind-approval-reviewer-environment'
import { createHbsToolInvocationDigest } from '../tools/permissions/baseline-tool-execution-grant'
import { describeParentDeniedReadPolicy, isIssuedHbsApprovalReviewerDecisionForFacts, issueHbsApprovalReviewFacts, type HbsApprovalReviewer } from '../tools/permissions/approval-reviewer'
import { activeHbsEnvironmentProfileId } from '../tools/permissions/environment-permission-snapshot'
import { reviewHbsGuardianApprovalAction } from '../tools/permissions/guardian-approval-action'
import { currentHumanToolApprovalHost } from '../tools/permissions/human-tool-approval-host'
import {
  rememberSessionBrowserOrigin,
  rememberSessionDesktopWindow,
  rememberSessionExternalDirectory,
  rememberSessionWebFetchDomain,
} from '../tools/permissions/session-out-of-bounds-grants'
import { isHbsFullAccessTurn, markHbsUserInputRequestedDuringTurn, resolveHbsTurnApprovalReviewBinding, revalidateHbsTurnPermissionStateAuthority, type HbsTurnPermissionState } from '../tools/permissions/turn-permission-state'

export interface SettingsApprovalInput {
  readonly permissionState: Readonly<HbsTurnPermissionState>
  readonly providerToolCallIdentity: string
  readonly requireDecision?: boolean
  readonly changes: readonly SettingChange[]
  readonly forceUser: boolean
  readonly model?: string
  readonly signal?: AbortSignal
  readonly waitForUser?: <T>(wait: () => Promise<T>) => Promise<T>
}
export type SettingsApprovalResult = Readonly<{ approved: true } | { approved: false; status: 'denied' | 'cancelled' | 'unavailable' | 'timed_out'; message: string; reviewerFailure?: HbsCommandApprovalReviewerFailure }>
export interface FileOperationsApprovalInput extends Omit<SettingsApprovalInput, 'changes' | 'forceUser'> {
  tool: 'file_move' | 'file_delete'
  items: readonly FileOperationPreview[]
}
interface PendingSettingsApproval {
  input: SettingsApprovalInput
  event: HbsSettingsApprovalRequestedEvent
  window: BrowserWindow
  resolve: (result: SettingsApprovalResult) => void
  detach: () => void
}
export type BuiltinToolSessionRememberOption = Readonly<
  | { kind: 'domain'; domain: string }
  | { kind: 'browser_origin'; origin: string }
  | { kind: 'directory'; directoryPath: string; access: 'read' | 'write' }
  | { kind: 'desktop_window'; windowId: string; windowLabel: string; exeName: string | null; className: string | null; elevated?: boolean; allowElevated?: boolean }
  | { kind: 'desktop_uac_elevation'; windowLabel: string; onRememberSession: () => void }
>

export interface BuiltinToolApprovalInput extends Omit<SettingsApprovalInput, 'changes' | 'forceUser'> {
  readonly tool: ApprovalBuiltinToolName
  readonly capabilityId: string
  readonly arguments: Readonly<Record<string, unknown>>
  readonly browserActionEvidence?: Readonly<BrowserActionEvidence>
  readonly sessionRemember?: BuiltinToolSessionRememberOption
  readonly forceUser?: boolean
}

/** App settings approval is a real action kind, not a shell command or a filesystem grant. */
export class SettingsApprovalHost {
  private readonly pending = new Map<string, PendingSettingsApproval>()
  hasPendingUserApproval(sessionId?: string): boolean {
    return sessionId === undefined ? this.pending.size > 0 : [...this.pending.values()].some(item => item.event.sessionId === sessionId)
  }
  constructor(private readonly options: {
    getMainWindow: () => BrowserWindow | null
    isWindowTrusted: (window: BrowserWindow) => boolean
    reviewer: Readonly<HbsApprovalReviewer>
  }) {}

  async request(input: SettingsApprovalInput): Promise<SettingsApprovalResult> {
    if (input.signal?.aborted || !revalidateHbsTurnPermissionStateAuthority(input.permissionState)) return { approved: false, status: 'cancelled', message: 'settings_authority_retired' }
    const state = input.permissionState
    if (!input.requireDecision && isHbsFullAccessTurn(state)) return { approved: true }
    if (input.forceUser || input.changes.some((change) => change.key.startsWith('userProfile.'))) return await this.requestUser(input)
    if (state.reviewer === 'reviewer') return await this.review(input)
    if (state.approvalPolicy === 'never') return { approved: false, status: 'denied', message: 'settings_approval_policy_never' }
    return await this.requestUser(input)
  }

  async requestFileOperations(input: FileOperationsApprovalInput): Promise<SettingsApprovalResult> {
    const state = input.permissionState
    if (input.signal?.aborted || !revalidateHbsTurnPermissionStateAuthority(state)) return { approved: false, status: 'cancelled', message: 'file_batch_authority_retired' }
    if (isHbsFullAccessTurn(state)) return { approved: true }
    if (input.tool !== 'file_delete' && (state.reviewer === 'reviewer')) return this.review(input)
    if (state.approvalPolicy === 'never') return { approved: false, status: 'denied', message: 'file_batch_approval_policy_never' }
    const host = currentHumanToolApprovalHost()
    return host ? host.request({ permissionState: state, signal: input.signal, waitForUser: input.waitForUser, event: {
      schemaVersion: 2, requestId: randomUUID(), sessionId: state.sessionId, turnId: state.turnId, principalKind: 'root-agent', principalId: 'root-agent:main',
      toolName: input.tool, requestKind: 'file_operations', items: input.items, expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    } }) : { approved: false, status: 'unavailable', message: 'file_batch_approval_unavailable' }
  }

  async requestBuiltinTool(input: BuiltinToolApprovalInput): Promise<SettingsApprovalResult> {
    const state = input.permissionState
    if (input.signal?.aborted || !revalidateHbsTurnPermissionStateAuthority(state)) return { approved: false, status: 'cancelled', message: 'builtin_tool_authority_retired' }
    if (!input.requireDecision && isHbsFullAccessTurn(state)) return { approved: true }
    if (!input.forceUser && state.reviewer === 'reviewer') return this.review(input)
    const host = currentHumanToolApprovalHost()
    const sessionRemember = input.sessionRemember
    return host ? host.request({
      permissionState: state,
      requireDecision: input.requireDecision,
      signal: input.signal,
      waitForUser: input.waitForUser,
      ...(sessionRemember ? {
        onSessionRemember: () => {
          if (sessionRemember.kind === 'domain') {
            rememberSessionWebFetchDomain(state.sessionId, sessionRemember.domain)
          } else if (sessionRemember.kind === 'browser_origin') {
            rememberSessionBrowserOrigin(state.sessionId, sessionRemember.origin)
          } else if (sessionRemember.kind === 'desktop_window') {
            rememberSessionDesktopWindow({
              sessionId: state.sessionId,
              windowId: sessionRemember.windowId,
              exeName: sessionRemember.exeName,
              className: sessionRemember.className,
              elevated: sessionRemember.elevated,
              allowElevated: sessionRemember.allowElevated,
            })
          } else if (sessionRemember.kind === 'desktop_uac_elevation') {
            sessionRemember.onRememberSession()
          } else {
            rememberSessionExternalDirectory({
              sessionId: state.sessionId,
              directoryPath: sessionRemember.directoryPath,
              access: sessionRemember.access,
              platform: state.platform,
            })
          }
        },
      } : {}),
      event: {
        schemaVersion: 2, requestId: randomUUID(), sessionId: state.sessionId, turnId: state.turnId, principalKind: 'root-agent', principalId: 'root-agent:main',
        toolName: input.tool, requestKind: 'builtin_tool', arguments: input.browserActionEvidence ? { ...input.arguments, browserObservation: input.browserActionEvidence } : input.arguments,
        ...(sessionRemember ? {
          allowSessionRemember: true,
          sessionRememberKind: sessionRemember.kind === 'domain' || sessionRemember.kind === 'browser_origin'
            ? 'domain'
            : sessionRemember.kind === 'desktop_window' || sessionRemember.kind === 'desktop_uac_elevation'
              ? 'window'
              : 'directory',
          sessionRememberTarget: sessionRemember.kind === 'domain'
            ? sessionRemember.domain
            : sessionRemember.kind === 'browser_origin'
              ? sessionRemember.origin
              : sessionRemember.kind === 'desktop_window' || sessionRemember.kind === 'desktop_uac_elevation'
                ? sessionRemember.windowLabel
                : sessionRemember.directoryPath,
        } : {}),
        expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
      },
    }) : { approved: false, status: 'unavailable', message: 'builtin_tool_approval_unavailable' }
  }

  private async review(input: SettingsApprovalInput | FileOperationsApprovalInput | BuiltinToolApprovalInput): Promise<SettingsApprovalResult> {
    const state = input.permissionState
    const binding = resolveHbsTurnApprovalReviewBinding(state)
    const evidence = binding ? captureHbsApprovalReviewEvidence(binding) : null
    const fileOperations = 'items' in input ? { tool: input.tool, items: input.items } : undefined
    const builtinToolCall = 'arguments' in input ? { tool: input.tool, arguments: input.arguments } : undefined
    const capabilityId = 'capabilityId' in input ? input.capabilityId : fileOperations ? fileOperations.tool === 'file_move' ? 'file.move' : 'file.delete' : 'runtime.tool.update_settings'
    const invocationDigest = createHbsToolInvocationDigest(capabilityId, builtinToolCall?.arguments ?? fileOperations ?? { changes: (input as SettingsApprovalInput).changes })
    const unavailable = (message: string): Extract<SettingsApprovalResult, { approved: false }> => ({ approved: false, status: 'unavailable', message })
    if (!binding || !evidence || !invocationDigest) return unavailable('settings_reviewer_context_unavailable')
    const facts = issueHbsApprovalReviewFacts({
      schemaVersion: 1, requestId: randomUUID(), sessionId: state.sessionId, turnId: state.turnId,
      principalKind: 'root-agent', principalId: state.principalId, providerToolCallIdentity: input.providerToolCallIdentity,
      capabilityId, invocationDigest, permissionStateDigest: state.stateDigest,
      reviewBindingDigest: binding.digest, authorizationContextDigest: binding.authorizationContext.digest,
      reviewerOwnerDigest: binding.reviewerOwner.digest, authorizationContext: binding.authorizationContext,
      reviewEvidenceContextDigest: evidence.digest, reviewEvidenceContext: evidence,
      parentTurnDeniedReadPolicy: describeParentDeniedReadPolicy(state), requestKind: builtinToolCall ? 'builtin_tool' : fileOperations ? 'file_operations' : 'settings_change', command: builtinToolCall?.tool ?? fileOperations?.tool ?? 'update_settings',
      canonicalWorkdir: state.environment.cwd, workdirOutsideWorkspace: false,
      activeProfileId: activeHbsEnvironmentProfileId(state.environment, state.profileId),
      ...(builtinToolCall ? { builtinToolCall } : fileOperations ? { fileOperations } : { settingsChange: { changes: (input as SettingsApprovalInput).changes } }), ...(input.model ? { originatingModel: input.model } : {}),
      ...('browserActionEvidence' in input && input.browserActionEvidence ? { browserActionEvidence: input.browserActionEvidence } : {}),
      expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    })
    if (!facts || !bindApprovalReviewerReadOnlyEnvironment(facts, state, binding)) return unavailable('settings_review_facts_invalid')
    const result = await reviewHbsGuardianApprovalAction({ reviewer: this.options.reviewer, facts, binding, signal: input.signal })
    if (result.status === 'cancelled') return { approved: false, status: 'cancelled', message: 'settings_cancelled' }
    if (result.status !== 'completed' || !isIssuedHbsApprovalReviewerDecisionForFacts(result.decision, facts)) return unavailable('settings_review_failed')
    const decision = result.decision
    if (decision.status === 'aborted') return { approved: false, status: 'cancelled', message: decision.rationale }
    if (decision.status === 'timed_out') return { approved: false, status: 'timed_out', message: decision.rationale, reviewerFailure: decision.reviewerFailure }
    if (decision.status !== 'completed') return { ...unavailable(decision.rationale), reviewerFailure: decision.reviewerFailure }
    if (decision.decision !== 'approve' || decision.authorizationDisposition !== 'not_explicitly_denied') return { approved: false, status: 'denied', message: decision.rationale }
    if (!revalidateHbsApprovalReviewEvidence(binding, evidence) || !revalidateHbsTurnPermissionStateAuthority(state)) return unavailable('settings_review_context_changed')
    return { approved: true }
  }

  private async requestUser(input: SettingsApprovalInput): Promise<SettingsApprovalResult> {
    if (input.signal?.aborted || !revalidateHbsTurnPermissionStateAuthority(input.permissionState)) return { approved: false, status: 'cancelled', message: 'approval_authority_retired' }
    const window = this.options.getMainWindow()
    if (!window || !this.options.isWindowTrusted(window)) return { approved: false, status: 'unavailable', message: 'settings_approval_window_unavailable' }
    const contents = window.webContents
    const event: HbsSettingsApprovalRequestedEvent = {
      schemaVersion: 2, requestId: randomUUID(), sessionId: input.permissionState.sessionId, turnId: input.permissionState.turnId,
      principalKind: 'root-agent', principalId: 'root-agent:main', toolName: 'update_settings', requestKind: 'settings_change',
      changes: input.changes, expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    }
    // Like other human approvals, lifecycle cancellation ends the wait; no new approval timeout is introduced.
    const wait = () => new Promise<SettingsApprovalResult>((resolve) => {
      const cancel = () => this.settle(event.requestId, { approved: false, status: 'cancelled', message: 'settings_cancelled' })
      const navigate = (_event: unknown, _url: string, inPlace: boolean, mainFrame: boolean) => { if (mainFrame && !inPlace) cancel() }
      const detach = () => {
        input.signal?.removeEventListener('abort', cancel); window.removeListener('closed', cancel)
        contents.removeListener('destroyed', cancel); contents.removeListener('did-start-navigation', navigate)
      }
      this.pending.set(event.requestId, { input, event, window, resolve, detach })
      input.signal?.addEventListener('abort', cancel, { once: true }); window.once('closed', cancel)
      window.webContents.once('destroyed', cancel); window.webContents.on('did-start-navigation', navigate)
      markHbsUserInputRequestedDuringTurn(input.permissionState)
      presentHumanDecision(event.requestId, () => {
        try {
          window.webContents.send(HBS_TOOL_APPROVAL_REQUESTED_CHANNEL, event)
          publishWorkbenchAttention({ window, kind: 'approval', sessionId: event.sessionId, id: event.requestId, detail: '修改工作台设置' })
        } catch { this.settle(event.requestId, { approved: false, status: 'unavailable', message: 'settings_approval_projection_failed' }) }
      }, event.sessionId)
    })
    return input.waitForUser ? input.waitForUser(wait) : wait()
  }

  respond(value: unknown): RespondHbsToolApprovalResult {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, status: 'ignored' }
    const input = value as Record<string, unknown>
    if (typeof input.requestId !== 'string' || Object.keys(input).some((key) => key !== 'requestId' && key !== 'decision')
        || input.decision !== 'allow_once' && input.decision !== 'reject') return { ok: false, status: 'ignored' }
    const pending = this.pending.get(input.requestId)
    if (!pending) return { ok: false, status: 'ignored' }
    if (!this.options.isWindowTrusted(pending.window) || pending.input.signal?.aborted || !revalidateHbsTurnPermissionStateAuthority(pending.input.permissionState)) {
      this.settle(input.requestId, { approved: false, status: 'cancelled', message: 'settings_authority_retired' })
      return { ok: false, status: 'ignored', reasonCode: 'settings_authority_retired' }
    }
    this.settle(input.requestId, input.decision === 'allow_once' ? { approved: true } : { approved: false, status: 'denied', message: 'settings_user_rejected' })
    return { ok: true, status: 'accepted' }
  }
  cancelSession(sessionId: string): void { for (const [id, pending] of this.pending) if (pending.event.sessionId === sessionId) this.settle(id, { approved: false, status: 'cancelled', message: 'settings_cancelled' }) }
  cancelAll(): void { for (const id of [...this.pending.keys()]) this.settle(id, { approved: false, status: 'cancelled', message: 'settings_cancelled' }) }
  private settle(id: string, result: SettingsApprovalResult): void {
    const pending = this.pending.get(id)
    if (!pending) return
    settleWorkbenchDecision(id)
    this.pending.delete(id); pending.detach(); pending.resolve(result)
    try { pending.window.webContents.send(HBS_TOOL_APPROVAL_RESOLVED_CHANNEL, {
      schemaVersion: 1, requestId: id, sessionId: pending.event.sessionId,
      status: result.approved ? 'approved' : result.status === 'denied' ? 'rejected' : result.status === 'cancelled' ? 'aborted' : 'unavailable',
      reasonCode: result.approved ? 'settings_approved' : result.message,
    }) } catch { /* Settled decisions cannot be replayed by a projection failure. */ }
  }
}

let installedHost: SettingsApprovalHost | undefined
export function installSettingsApprovalHost(host: SettingsApprovalHost): void { installedHost = host }
export function currentSettingsApprovalHost(): SettingsApprovalHost | undefined { return installedHost }
