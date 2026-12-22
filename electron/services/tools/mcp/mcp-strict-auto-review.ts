// SPDX-License-Identifier: MPL-2.0
import { presentHumanDecision } from '../permissions/protected-input-interlock'
import { randomUUID } from 'node:crypto'
import { publishWorkbenchAttention, settleWorkbenchDecision } from '../../notifications/workbench-notification-events'

import type { McpServerAsset, McpToolApprovalMode } from '@shared/assets/assetContracts'
import type { HbsCommandApprovalReviewerFailure } from '@shared/commands/commandApprovalFailure'
import {
  HBS_TOOL_APPROVAL_REQUESTED_CHANNEL,
  HBS_TOOL_APPROVAL_RESOLVED_CHANNEL,
  type HbsMcpToolApprovalRequestedEvent,
  type RespondHbsToolApprovalResult,
} from '@shared/permissions/toolApprovals'
import type { RuntimeCapabilityEntry } from '@shared/runtime/runtimeCapability'
import type { BrowserActionEvidence } from '@shared/browser/browserActionEvidence'
import { browserActionNeedsReview, isRoutineSecretaryBrowserAction, resolveRoutineBrowserInteractionOrigin } from '../../browser/browser-action-approval'
import { autonomousSecretarySession } from '../../secretary/secretary-runtime'
import type { BrowserWindow } from 'electron'
import {
  captureHbsApprovalReviewEvidence,
  revalidateHbsApprovalReviewEvidence,
  type HbsApprovalReviewEvidenceSnapshot,
  type ResolvedHbsApprovalReviewTurnBinding,
} from '../permissions/approval-review-turn-binding'
import {
  bindApprovalReviewerReadOnlyEnvironment,
} from '../permissions/bind-approval-reviewer-environment'
import {
  createHbsToolInvocationDigest,
} from '../permissions/baseline-tool-execution-grant'
import {
  describeParentDeniedReadPolicy,
  isIssuedHbsApprovalReviewerDecisionForFacts,
  issueHbsApprovalReviewFacts,
  type HbsApprovalReviewer,
} from '../permissions/approval-reviewer'
import { activeHbsEnvironmentProfileId } from '../permissions/environment-permission-snapshot'
import { reviewHbsGuardianApprovalAction } from '../permissions/guardian-approval-action'
import { runHbsPermissionRequestHooks } from '../permissions/permission-request-hook-runtime'
import {
  isSessionBrowserOriginApproved,
  rememberSessionBrowserOrigin,
} from '../permissions/session-out-of-bounds-grants'
import {
  isHbsFullAccessTurn,
  markHbsUserInputRequestedDuringTurn,
  resolveHbsTurnApprovalReviewBinding,
  type HbsTurnPermissionState,
} from '../permissions/turn-permission-state'
import { runHbsMcpPermissionRequestHook } from './mcp-permission-request-hook'
import {
  isHbsMcpToolApprovalRemembered,
  rememberHbsMcpToolApprovalForSession,
  rememberHbsMcpToolApprovalPersistently,
  type HbsMcpToolPersistentApprovalScope,
} from './mcp-tool-approval-memory'
import {
  hbsMcpApprovalCanBeRemembered,
  hbsMcpToolRequiresApproval,
  resolveHbsMcpToolApprovalMode,
} from './mcp-tool-approval-policy'

export interface HbsMcpStrictAutoReviewIntent {
  readonly permissionState: Readonly<HbsTurnPermissionState>
  readonly providerToolCallIdentity: string
  readonly capability: Readonly<RuntimeCapabilityEntry>
  readonly arguments: Readonly<Record<string, unknown>>
  readonly model?: string
  readonly signal?: AbortSignal
  /** Only the Main-selected browser owner supplies these facts after its capability binding is checked. */
  readonly browserActionEvidence?: Readonly<BrowserActionEvidence>
}

function secretaryBrowserReview(intent: Readonly<HbsMcpToolApprovalIntent>, mode: McpToolApprovalMode) {
  const evidence = intent.browserActionEvidence
  if (!evidence || intent.permissionState.sandboxMode !== 'danger-full-access' || !browserActionNeedsReview(evidence)
    || !autonomousSecretarySession(intent.permissionState.sessionId)) return null
  return isRoutineSecretaryBrowserAction(evidence) && intent.permissionState.approvalSettings?.autoApproveReads !== false && (mode === 'auto' || mode === 'approve')
    ? 'allow' : 'ask'
}

function requiresActionApproval(intent: Readonly<HbsMcpToolApprovalIntent>, mode: McpToolApprovalMode): boolean {
  if (mode === 'auto' && intent.browserActionEvidence) {
    return browserActionNeedsReview(intent.browserActionEvidence)
      || intent.browserActionEvidence.kind === 'observation' && intent.permissionState.approvalSettings?.autoApproveReads === false
  }
  return hbsMcpToolRequiresApproval({ mode, capability: intent.capability })
}

export interface HbsMcpToolApprovalIntent extends HbsMcpStrictAutoReviewIntent {
  readonly asset: Readonly<McpServerAsset>
  /** Main-resolved ConfigToml-equivalent layer for a durable tool approval. */
  readonly persistentApprovalScope?: Readonly<HbsMcpToolPersistentApprovalScope>
}

export type HbsMcpToolApprovalResolution = Readonly<
  | { status: 'not_required' }
  | { status: 'approved' }
  | {
      status: 'denied' | 'timed_out' | 'aborted' | 'unavailable'
      reasonCode: string
      message: string
      reviewerFailure?: HbsCommandApprovalReviewerFailure
    }
>

interface PendingMcpUserApproval {
  readonly intent: Readonly<HbsMcpToolApprovalIntent>
  readonly event: Readonly<HbsMcpToolApprovalRequestedEvent>
  readonly mode: McpToolApprovalMode
  readonly persistentScope?: Readonly<HbsMcpToolPersistentApprovalScope>
  readonly window: BrowserWindow
  readonly resolve: (resolution: HbsMcpToolApprovalResolution) => void
  readonly detach: () => void
}

function resolvePersistentApprovalScope(
  intent: Readonly<HbsMcpToolApprovalIntent>,
): Readonly<HbsMcpToolPersistentApprovalScope> | undefined {
  if (intent.persistentApprovalScope) return intent.persistentApprovalScope
  if (intent.asset.scope === 'session' || intent.asset.scope === 'agent') return undefined
  if (intent.asset.scope === 'workspace' || intent.asset.workspaceScoped === true) {
    const projectRoot = intent.permissionState.workspaceRoots[0]
    return projectRoot ? Object.freeze({ type: 'project' as const, projectRoot }) : undefined
  }
  return Object.freeze({ type: 'user' as const })
}

let installedHost: HbsMcpStrictAutoReviewHost | undefined

export function installHbsMcpStrictAutoReviewHost(
  host: HbsMcpStrictAutoReviewHost,
): () => void {
  installedHost = host
  return () => {
    if (installedHost === host) installedHost = undefined
  }
}

export async function requestHbsMcpToolApproval(
  intent: Readonly<HbsMcpToolApprovalIntent>,
): Promise<HbsMcpToolApprovalResolution> {
  if (isHbsFullAccessTurn(intent.permissionState)) {
    return Object.freeze({ status: 'not_required' })
  }
  if (!installedHost) {
    const mode = resolveHbsMcpToolApprovalMode(intent.asset, intent.capability.name)
    const secretaryReview = secretaryBrowserReview(intent, mode)
    const requiresApproval = secretaryReview ? secretaryReview === 'ask' : requiresActionApproval(intent, mode)
    if (!requiresApproval) {
      return Object.freeze({ status: 'not_required' })
    }
    if (intent.permissionState.approvalPolicy === 'never') {
      return Object.freeze({
        status: 'denied',
        reasonCode: 'hbs_mcp_tool_approval_policy_never',
        message: 'The active approval policy does not allow this MCP tool call.',
      })
    }
    return approvalUnavailable(
          'hbs_mcp_tool_approval_owner_unavailable',
          'The MCP tool approval owner is unavailable.',
        )
  }
  return await installedHost.approve(intent)
}

function approvalUnavailable(
  reasonCode: string,
  message: string,
  reviewerFailure?: HbsCommandApprovalReviewerFailure,
): HbsMcpToolApprovalResolution {
  return Object.freeze({
    status: 'unavailable' as const,
    reasonCode,
    message,
    ...(reviewerFailure ? { reviewerFailure } : {}),
  })
}

function annotationsFromCapability(capability: Readonly<RuntimeCapabilityEntry>) {
  if (capability.mcpAnnotations) {
    return Object.freeze({
      ...(capability.mcpAnnotations.destructiveHint !== undefined
        ? { destructiveHint: capability.mcpAnnotations.destructiveHint }
        : {}),
      ...(capability.mcpAnnotations.openWorldHint !== undefined
        ? { openWorldHint: capability.mcpAnnotations.openWorldHint }
        : {}),
      ...(capability.mcpAnnotations.readOnlyHint !== undefined
        ? { readOnlyHint: capability.mcpAnnotations.readOnlyHint }
        : {}),
    })
  }
  return Object.freeze({})
}

export class HbsMcpStrictAutoReviewHost {
  private readonly pending = new Map<string, PendingMcpUserApproval>()

  constructor(private readonly options: Readonly<{
    reviewer: Readonly<HbsApprovalReviewer>
    getMainWindow?: () => BrowserWindow | null
    isWindowTrusted?: (window: BrowserWindow) => boolean
    captureReviewerEvidence?: (
      binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
    ) => Readonly<HbsApprovalReviewEvidenceSnapshot> | null
    revalidateReviewerEvidence?: (
      binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
      evidence: Readonly<HbsApprovalReviewEvidenceSnapshot>,
    ) => boolean
    now?: () => Date
    userApprovalTimeoutMs?: number
  }>) {}

  async approve(
    intent: Readonly<HbsMcpToolApprovalIntent>,
  ): Promise<HbsMcpToolApprovalResolution> {
    const mode = resolveHbsMcpToolApprovalMode(intent.asset, intent.capability.name)
    const persistentScope = resolvePersistentApprovalScope(intent)
    if (intent.signal?.aborted) {
      return Object.freeze({
        status: 'aborted',
        reasonCode: 'hbs_mcp_tool_approval_aborted',
        message: 'user cancelled MCP tool call',
      })
    }
    {
      if (isHbsFullAccessTurn(intent.permissionState)) {
        return Object.freeze({ status: 'not_required' })
      }
      const secretaryReview = await secretaryBrowserReview(intent, mode)
      if (secretaryReview === 'allow') return Object.freeze({ status: 'not_required' })
      if (secretaryReview === 'ask') return this.requestUserApproval(intent, 'prompt', undefined)
      const requiresApproval = requiresActionApproval(intent, mode)
      if (!requiresApproval) return Object.freeze({ status: 'not_required' })
      const routineBrowserOrigin = mode === 'auto'
        ? resolveRoutineBrowserInteractionOrigin(intent.browserActionEvidence)
        : null
      if (
        routineBrowserOrigin
        && isSessionBrowserOriginApproved(intent.permissionState.sessionId, routineBrowserOrigin)
      ) {
        return Object.freeze({ status: 'approved' })
      }
      if (
        hbsMcpApprovalCanBeRemembered(mode)
        && isHbsMcpToolApprovalRemembered({
          sessionId: intent.permissionState.sessionId,
          serverId: intent.capability.sourceRef.id,
          toolName: intent.capability.name,
          ...(persistentScope ? { persistentScope } : {}),
        })
      ) return Object.freeze({ status: 'approved' })
    }

    const configuredHook = await runHbsPermissionRequestHooks({
      permissionState: intent.permissionState,
      cwd: intent.permissionState.environment.cwd,
      model: intent.model ?? '',
      toolName: `mcp__${intent.capability.sourceRef.id}__${intent.capability.name}`,
      matcherAliases: Object.freeze([
        intent.capability.name,
        `${intent.capability.sourceRef.id}/${intent.capability.name}`,
      ]),
      runIdSuffix: intent.providerToolCallIdentity,
      toolInput: intent.arguments,
      ...(intent.signal ? { signal: intent.signal } : {}),
    })
    const hook = configuredHook ?? await runHbsMcpPermissionRequestHook({
      sessionId: intent.permissionState.sessionId,
      turnId: intent.permissionState.turnId,
      cwd: intent.permissionState.environment.cwd,
      ...(intent.model ? { model: intent.model } : {}),
      permissionMode: intent.permissionState.profileId,
      toolName: `mcp__${intent.capability.sourceRef.id}__${intent.capability.name}`,
      matcherAliases: Object.freeze([
        intent.capability.name,
        `${intent.capability.sourceRef.id}/${intent.capability.name}`,
      ]),
      runIdSuffix: intent.providerToolCallIdentity,
      toolInput: intent.arguments,
      serverId: intent.capability.sourceRef.id,
      mcpToolName: intent.capability.name,
      approvalMode: mode,
      ...(intent.signal ? { signal: intent.signal } : {}),
    })
    if (hook?.behavior === 'allow') {
      return Object.freeze({ status: 'approved' })
    }
    if (hook?.behavior === 'deny') {
      return Object.freeze({
        status: 'denied',
        reasonCode: 'hbs_mcp_permission_hook_denied',
        message: hook.message,
      })
    }
    if (intent.permissionState.approvalPolicy === 'never') {
      return Object.freeze({
        status: 'denied',
        reasonCode: 'hbs_mcp_tool_approval_policy_never',
        message: 'The active approval policy does not allow this MCP tool call.',
      })
    }
    if (intent.permissionState.reviewer === 'reviewer') {
      const reviewed = await this.reviewWithGuardian(intent)
      if (reviewed.status === 'approved' && mode === 'auto') {
        const routineBrowserOrigin = resolveRoutineBrowserInteractionOrigin(intent.browserActionEvidence)
        if (routineBrowserOrigin) {
          rememberSessionBrowserOrigin(intent.permissionState.sessionId, routineBrowserOrigin)
        }
      }
      return reviewed
    }
    return await this.requestUserApproval(intent, mode, persistentScope)
  }

  private async reviewWithGuardian(
    intent: Readonly<HbsMcpStrictAutoReviewIntent>,
  ): Promise<HbsMcpToolApprovalResolution> {
    if (intent.signal?.aborted) {
      return Object.freeze({
        status: 'aborted',
        reasonCode: 'hbs_mcp_strict_auto_review_aborted',
        message: 'user cancelled MCP tool call',
      })
    }
    const binding = resolveHbsTurnApprovalReviewBinding(intent.permissionState)
    const evidence = binding
      ? (this.options.captureReviewerEvidence ?? captureHbsApprovalReviewEvidence)(binding)
      : null
    const invocationDigest = createHbsToolInvocationDigest(
      intent.capability.id,
      intent.arguments,
    )
    const now = this.options.now?.() ?? new Date()
    const requestId = randomUUID()
    const facts = binding && evidence && invocationDigest
      ? issueHbsApprovalReviewFacts({
          schemaVersion: 1,
          requestId,
          sessionId: intent.permissionState.sessionId,
          turnId: intent.permissionState.turnId,
          principalKind: 'root-agent',
          principalId: intent.permissionState.principalId,
          providerToolCallIdentity: intent.providerToolCallIdentity,
          capabilityId: intent.capability.id,
          invocationDigest,
          permissionStateDigest: intent.permissionState.stateDigest,
          reviewBindingDigest: binding.digest,
          authorizationContextDigest: binding.authorizationContext.digest,
          reviewerOwnerDigest: binding.reviewerOwner.digest,
          authorizationContext: binding.authorizationContext,
          reviewEvidenceContextDigest: evidence.digest,
          reviewEvidenceContext: evidence,
          parentTurnDeniedReadPolicy: describeParentDeniedReadPolicy(intent.permissionState),
          requestKind: 'mcp_tool_call',
          command: 'mcp_tool_call',
          ...(intent.browserActionEvidence ? { browserActionEvidence: intent.browserActionEvidence } : {}),
          canonicalWorkdir: intent.permissionState.environment.cwd,
          workdirOutsideWorkspace: false,
          justification: `Review MCP tool ${intent.capability.sourceRef.id}/${intent.capability.name}.`,
          ...(intent.model ? { originatingModel: intent.model } : {}),
          activeProfileId: activeHbsEnvironmentProfileId(
            intent.permissionState.environment,
            intent.permissionState.profileId,
          ),
          mcpToolCall: Object.freeze({
            server: intent.capability.sourceRef.id,
            toolName: intent.capability.name,
            arguments: intent.arguments,
            ...(intent.capability.description
              ? { toolDescription: intent.capability.description }
              : {}),
            annotations: annotationsFromCapability(intent.capability),
          }),
          expiresAt: new Date(now.getTime() + 5 * 60_000).toISOString(),
        })
      : null
    if (!binding || !evidence) {
      return approvalUnavailable(
        'hbs_mcp_strict_auto_reviewer_unavailable',
        'The automatic MCP approval reviewer could not bind this exact tool call.',
      )
    }
    if (!facts) {
      return approvalUnavailable(
        'hbs_mcp_strict_auto_review_facts_invalid',
        'The automatic MCP approval reviewer could not bind this exact tool call.',
      )
    }
    if (!bindApprovalReviewerReadOnlyEnvironment(facts, intent.permissionState, binding)) {
      return approvalUnavailable(
        'hbs_mcp_strict_auto_review_environment_invalid',
        'The automatic MCP approval reviewer could not bind this exact tool call.',
      )
    }

    const reviewed = await reviewHbsGuardianApprovalAction({
      reviewer: this.options.reviewer,
      facts,
      binding,
      ...(intent.signal ? { signal: intent.signal } : {}),
    })
    if (reviewed.status === 'cancelled') {
      return Object.freeze({
        status: 'aborted',
        reasonCode: 'hbs_mcp_strict_auto_review_aborted',
        message: 'user cancelled MCP tool call',
      })
    }
    if (reviewed.status === 'failed') {
      return approvalUnavailable(
        'hbs_mcp_strict_auto_review_could_not_complete',
        'automatic approval review could not complete',
      )
    }
    const decision = reviewed.decision
    if (!isIssuedHbsApprovalReviewerDecisionForFacts(decision, facts)) {
      return approvalUnavailable(
        'hbs_mcp_strict_auto_review_decision_invalid',
        'automatic approval review could not complete',
      )
    }
    if (decision.status === 'aborted') {
      return Object.freeze({
        status: 'aborted',
        reasonCode: 'hbs_mcp_strict_auto_review_aborted',
        message: 'user cancelled MCP tool call',
        ...(decision.reviewerFailure ? { reviewerFailure: decision.reviewerFailure } : {}),
      })
    }
    if (decision.status === 'timed_out') {
      return Object.freeze({
        status: 'timed_out',
        reasonCode: 'hbs_mcp_strict_auto_review_timed_out',
        message: decision.rationale || 'Automatic approval review timed out. The MCP tool was not started.',
        ...(decision.reviewerFailure ? { reviewerFailure: decision.reviewerFailure } : {}),
      })
    }
    if (decision.status === 'failed_closed') {
      return approvalUnavailable(
        'hbs_mcp_strict_auto_review_could_not_complete',
        decision.rationale,
        decision.reviewerFailure,
      )
    }
    if (decision.decision === 'deny' || decision.authorizationDisposition === 'explicitly_denied') {
      return Object.freeze({
        status: 'denied',
        reasonCode: 'hbs_mcp_strict_auto_review_denied',
        message: decision.rationale,
      })
    }
    if (
      decision.status !== 'completed'
      || decision.decision !== 'approve'
      || decision.authorizationDisposition !== 'not_explicitly_denied'
    ) {
      return approvalUnavailable(
        'hbs_mcp_strict_auto_review_decision_invalid',
        'automatic approval review could not complete',
        decision.reviewerFailure,
      )
    }
    if (!(this.options.revalidateReviewerEvidence ?? revalidateHbsApprovalReviewEvidence)(
      binding,
      evidence,
    )) {
      return approvalUnavailable(
        'hbs_mcp_strict_auto_review_state_changed',
        'The automatic approval review context changed before the MCP tool could start.',
      )
    }
    return Object.freeze({ status: 'approved' })
  }

  private async requestUserApproval(
    intent: Readonly<HbsMcpToolApprovalIntent>,
    mode: McpToolApprovalMode,
    persistentScope: Readonly<HbsMcpToolPersistentApprovalScope> | undefined,
  ): Promise<HbsMcpToolApprovalResolution> {
    const window = this.options.getMainWindow?.() ?? null
    if (!window || this.options.isWindowTrusted?.(window) !== true) {
      return approvalUnavailable(
        'hbs_mcp_tool_approval_window_unavailable',
        'The trusted Main window is unavailable for MCP tool approval.',
      )
    }
    const requestId = randomUUID()
    const nowMs = (this.options.now?.() ?? new Date()).getTime()
    const approvalTimeoutMs = Math.max(1, this.options.userApprovalTimeoutMs ?? 5 * 60_000)
    const expiresAtMs = nowMs + approvalTimeoutMs
    const remember = hbsMcpApprovalCanBeRemembered(mode)
    const event: HbsMcpToolApprovalRequestedEvent = Object.freeze({
      schemaVersion: 2,
      requestId,
      sessionId: intent.permissionState.sessionId,
      turnId: intent.permissionState.turnId,
      principalKind: 'root-agent',
      principalId: 'root-agent:main',
      toolName: 'mcp_tool_call',
      requestKind: 'mcp_tool_call',
      serverId: intent.capability.sourceRef.id,
      serverName: intent.capability.sourceRef.name,
      mcpToolName: intent.capability.name,
      ...(intent.capability.description
        ? { toolDescription: intent.capability.description }
        : {}),
      arguments: intent.arguments,
      annotations: annotationsFromCapability(intent.capability),
      approvalMode: mode === 'approve' ? 'prompt' : mode,
      allowSessionRemember: remember,
      allowPersistentApproval: remember && persistentScope !== undefined,
      expiresAt: new Date(expiresAtMs).toISOString(),
    })
    const contents = window.webContents
    return await new Promise<HbsMcpToolApprovalResolution>((resolve) => {
      const onAbort = () => this.settleUserApproval(requestId, {
        status: 'aborted',
        reasonCode: 'hbs_mcp_tool_approval_aborted',
        message: 'user cancelled MCP tool call',
      })
      const onWindowClosed = () => this.settleUserApproval(requestId, approvalUnavailable(
        'hbs_mcp_tool_approval_window_unavailable',
        'The trusted Main window closed during MCP tool approval.',
      ))
      const onNavigation = (
        _event: unknown,
        _url: string,
        _isInPlace: boolean,
        isMainFrame: boolean,
      ) => {
        if (isMainFrame) {
          this.settleUserApproval(requestId, approvalUnavailable(
            'hbs_mcp_tool_approval_navigation_cancelled',
            'Main-frame navigation cancelled the MCP tool approval request.',
          ))
        }
      }
      const timer = setTimeout(() => {
        this.settleUserApproval(requestId, {
          status: 'timed_out',
          reasonCode: 'hbs_mcp_tool_approval_timed_out',
          message: 'MCP tool approval timed out.',
        })
      }, approvalTimeoutMs)
      timer.unref?.()
      const detach = () => {
        clearTimeout(timer)
        intent.signal?.removeEventListener('abort', onAbort)
        window.removeListener('closed', onWindowClosed)
        contents.removeListener('destroyed', onWindowClosed)
        contents.removeListener('did-start-navigation', onNavigation)
      }
      this.pending.set(requestId, {
        intent,
        event,
        mode,
        window,
        resolve,
        detach,
        ...(persistentScope ? { persistentScope } : {}),
      })
      intent.signal?.addEventListener('abort', onAbort, { once: true })
      window.once('closed', onWindowClosed)
      window.webContents.once('destroyed', onWindowClosed)
      window.webContents.on('did-start-navigation', onNavigation)
      markHbsUserInputRequestedDuringTurn(intent.permissionState)
      presentHumanDecision(requestId, () => {
        try {
          window.webContents.send(HBS_TOOL_APPROVAL_REQUESTED_CHANNEL, event)
          const detail = `调用 ${event.serverName || event.serverId} · ${event.mcpToolName}`
          publishWorkbenchAttention({ window, kind: 'approval', sessionId: event.sessionId, id: event.requestId, detail })
        } catch {
          this.settleUserApproval(requestId, approvalUnavailable(
            'hbs_mcp_tool_approval_projection_failed',
            'The MCP tool approval request could not be shown.',
          ))
        }
      }, event.sessionId)
    })
  }

  respond(value: unknown): RespondHbsToolApprovalResult {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, status: 'ignored' }
    }
    const input = value as Record<string, unknown>
    const requestId = typeof input.requestId === 'string' ? input.requestId.trim() : ''
    const pending = this.pending.get(requestId)
    if (!pending) return { ok: false, status: 'ignored' }
    if (input.decision === 'reject') {
      this.settleUserApproval(requestId, {
        status: 'denied',
        reasonCode: 'hbs_mcp_tool_approval_denied',
        message: 'user rejected MCP tool call',
      })
      return { ok: true, status: 'accepted' }
    }
    if (input.decision === 'grant_for_session') {
      if (hbsMcpApprovalCanBeRemembered(pending.mode)) {
        const routineBrowserOrigin = resolveRoutineBrowserInteractionOrigin(pending.intent.browserActionEvidence)
        if (routineBrowserOrigin) {
          rememberSessionBrowserOrigin(pending.intent.permissionState.sessionId, routineBrowserOrigin)
        } else {
          rememberHbsMcpToolApprovalForSession({
            sessionId: pending.intent.permissionState.sessionId,
            serverId: pending.event.serverId,
            toolName: pending.event.mcpToolName,
          })
        }
      }
    } else if (input.decision === 'allow_always') {
      if (hbsMcpApprovalCanBeRemembered(pending.mode)) {
        rememberHbsMcpToolApprovalPersistently({
          sessionId: pending.intent.permissionState.sessionId,
          serverId: pending.event.serverId,
          toolName: pending.event.mcpToolName,
          ...(pending.persistentScope ? { persistentScope: pending.persistentScope } : {}),
        })
      }
    } else if (input.decision !== 'allow_once') {
      return { ok: false, status: 'ignored' }
    }
    this.settleUserApproval(requestId, Object.freeze({
      status: 'approved',
    }))
    return { ok: true, status: 'accepted' }
  }

  cancelSession(sessionId: string): void {
    for (const [requestId, pending] of this.pending) {
      if (pending.intent.permissionState.sessionId !== sessionId) continue
      this.settleUserApproval(requestId, {
        status: 'aborted',
        reasonCode: 'hbs_mcp_tool_approval_aborted',
        message: 'user cancelled MCP tool call',
      })
    }
  }

  cancelAll(): void {
    for (const requestId of [...this.pending.keys()]) {
      this.settleUserApproval(requestId, approvalUnavailable(
        'hbs_mcp_tool_approval_owner_unavailable',
        'The MCP tool approval owner shut down.',
      ))
    }
  }

  private settleUserApproval(
    requestId: string,
    resolution: HbsMcpToolApprovalResolution,
  ): void {
    const pending = this.pending.get(requestId)
    if (!pending) return
    settleWorkbenchDecision(requestId)
    this.pending.delete(requestId)
    pending.detach()
    pending.resolve(Object.freeze(resolution))
    try {
      pending.window.webContents.send(HBS_TOOL_APPROVAL_RESOLVED_CHANNEL, Object.freeze({
        schemaVersion: 1,
        requestId,
        sessionId: pending.intent.permissionState.sessionId,
        status: resolution.status === 'approved'
          ? 'approved'
          : resolution.status === 'denied'
            ? 'rejected'
            : resolution.status === 'timed_out'
              ? 'expired'
              : resolution.status === 'aborted'
                ? 'aborted'
                : 'unavailable',
        reasonCode: 'reasonCode' in resolution
          ? resolution.reasonCode
          : 'hbs_mcp_tool_approval_approved',
      }))
    } catch {
      // The approval decision is already settled; projection failure cannot replay it.
    }
  }
}
