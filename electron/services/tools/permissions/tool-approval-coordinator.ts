// SPDX-License-Identifier: MPL-2.0
import { presentHumanDecision } from './protected-input-interlock'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { publishWorkbenchAttention, settleWorkbenchDecision } from '../../notifications/workbench-notification-events'

import { projectHbsCommandApprovalReviewerFailure } from '@shared/commands/commandApprovalFailure'
import {
  normalizeShellCommandInput,
} from '@shared/commands/shellCommandContract'
import { hbsGranularApprovalFlowEnabled } from '@shared/permissions/granularApprovalPolicy'
import {
  HBS_TOOL_APPROVAL_REQUESTED_CHANNEL,
  HBS_TOOL_APPROVAL_RESOLVED_CHANNEL,
  type HbsToolApprovalRequestedEvent,
  type HbsToolApprovalResolvedEvent,
  type RespondHbsToolApprovalInput,
  type RespondHbsToolApprovalResult,
} from '@shared/permissions/toolApprovals'
import type { BrowserWindow } from 'electron'
import { readRuntimeCommandSystemUptimeMs } from '../runtime-command/runtime-command-authorization-deadline'
import {
  captureHbsApprovalReviewEvidence,
  revalidateHbsApprovalReviewEvidence,
  type HbsApprovalReviewEvidenceSnapshot,
  type ResolvedHbsApprovalReviewTurnBinding,
} from './approval-review-turn-binding'
import { bindApprovalReviewerReadOnlyEnvironment } from './bind-approval-reviewer-environment'
import { createHbsToolInvocationDigest } from './baseline-tool-execution-grant'
import {
  isIssuedHbsApprovalReviewerDecisionForFacts,
  issueHbsApprovalReviewFacts,
  type HbsApprovalReviewer,
  type HbsApprovalReviewerDecision,
  type HbsApprovalReviewFacts,
} from './approval-reviewer'
import {
  issueHbsCommandApprovalGrant,
  issueHbsNativeCommandApprovalConfirmation,
  issueHbsReviewerCommandApprovalConfirmation,
} from './command-approval-grant'
import type {
  HbsCommandApprovalRequester,
  HbsCommandApprovalRequestInput,
  HbsCommandApprovalResolution,
} from './command-approval-request'
import { activeHbsEnvironmentProfileId } from './environment-permission-snapshot'
import {
  isIssuedHbsExecPolicyEvaluationForCommand,
  issueHbsExecPolicyApprovalReceipt,
  rememberHbsExecPolicyAllowPrefix,
} from './exec-policy'
import { reviewHbsGuardianApprovalAction } from './guardian-approval-action'
import {
  hasHbsPermissionRequestHooks,
  runHbsPermissionRequestHooks,
} from './permission-request-hook-runtime'
import {
  isHbsReviewerDenialCircuitTripped,
  hbsReviewerDenialCircuitReason,
  recordHbsReviewerDenialOutcome,
} from './reviewer-denial-circuit'
import { reportApprovalReviewCircuit } from './approval-review-display'
import {
  isIssuedHbsTurnPermissionState,
  resolveHbsTurnApprovalReviewBinding,
  revalidateHbsTurnPermissionStateAuthority,
  revalidateHbsTurnPermissionStateFilesystem,
} from './turn-permission-state'

const DEFAULT_APPROVAL_TIMEOUT_MS = 2 * 60 * 1_000

export interface HbsToolApprovalCoordinatorOptions {
  readonly getMainWindow: () => BrowserWindow | null
  readonly isWindowTrusted: (window: BrowserWindow) => boolean
  /** Main-only model reviewer. It is used only by a branded Turn whose reviewer is `reviewer`. */
  readonly reviewer?: Readonly<HbsApprovalReviewer>
  /** @internal Main persistence seams for deterministic tests. */
  readonly captureReviewerEvidence?: (
    binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
  ) => Readonly<HbsApprovalReviewEvidenceSnapshot> | null
  readonly revalidateReviewerEvidence?: (
    binding: Readonly<ResolvedHbsApprovalReviewTurnBinding>,
    evidence: Readonly<HbsApprovalReviewEvidenceSnapshot>,
  ) => boolean
  /** Stops the exact Main Turn when its independent-review denial circuit trips. */
  readonly interruptReviewerTurn?: (input: Readonly<{
    sessionId: string
    turnId: string
    reasonCode: 'hbs_command_approval_reviewer_circuit_open'
  }>) => void
  readonly timeoutMs?: number
  readonly now?: () => Date
  readonly uptimeNow?: () => number
  readonly createRequestId?: () => string
}

interface PendingApproval {
  readonly requestId: string
  readonly window: BrowserWindow | null
  readonly input: Readonly<HbsCommandApprovalRequestInput>
  readonly projection: Readonly<Exclude<
    HbsToolApprovalRequestedEvent,
    { requestKind: 'mcp_tool_call' }
  >>
  readonly reviewFacts?: Readonly<HbsApprovalReviewFacts>
  readonly reviewBinding?: Readonly<ResolvedHbsApprovalReviewTurnBinding>
  readonly reviewEvidence?: Readonly<HbsApprovalReviewEvidenceSnapshot>
  readonly expiresAtMs: number
  readonly expiresAtUptimeMs: number
  readonly resolve: (resolution: HbsCommandApprovalResolution) => void
  /** Stable bounds automatic Reviewer work only; user approval waits for response or cancellation. */
  readonly detach: () => void
  state: 'waiting_renderer' | 'applying_user_approval' | 'reviewer_reviewing'
  reviewerOutcomeRecorded: boolean
  userDecision?: RespondHbsToolApprovalInput['decision']
}

function hostPathApi(platform: NodeJS.Platform = process.platform) {
  return platform === 'win32' ? path.win32 : path.posix
}

function sameHostPath(left: string, right: string, platform: NodeJS.Platform = process.platform): boolean {
  const api = hostPathApi(platform)
  return platform === 'win32'
    ? api.normalize(left).toLocaleLowerCase() === api.normalize(right).toLocaleLowerCase()
    : api.normalize(left) === api.normalize(right)
}

function isSameOrInsideHostPath(candidate: string, root: string, platform: NodeJS.Platform = process.platform): boolean {
  if (sameHostPath(candidate, root, platform)) return true
  const api = hostPathApi(platform)
  const relative = api.relative(api.normalize(root), api.normalize(candidate))
  return relative !== ''
    && relative !== '..'
    && !relative.startsWith(`..${api.sep}`)
    && !api.isAbsolute(relative)
}

function parentTurnDeniedReadPolicy(
  state: Readonly<HbsCommandApprovalRequestInput['permissionState']>,
): readonly string[] {
  const profile = state.permissionProfile
  if (profile.type !== 'managed' || profile.file_system.type !== 'restricted') {
    return Object.freeze([])
  }
  return Object.freeze(profile.file_system.entries.flatMap((entry) => {
    if (entry.access !== 'deny') return []
    if (entry.path.type === 'path') return [`path:${entry.path.path}`]
    if (entry.path.type === 'glob_pattern') return [`glob:${entry.path.pattern}`]
    const special = entry.path.value
    if (special.kind === 'project_roots') {
      const api = hostPathApi(state.platform)
      return state.workspaceRoots.map((root) => (
        `path:${special.subpath ? api.join(root, special.subpath) : root}`
      ))
    }
    if (special.kind === 'tmpdir') {
      return state.temporaryWriteRoots.map((root) => `path:${root}`)
    }
    const subpath = 'subpath' in special ? special.subpath : undefined
    return [`special:${special.kind}${subpath ? `:${subpath}` : ''}`]
  }))
}

function unavailable(
  reasonCode: string,
  message: string,
  reviewerFailure?: unknown,
): HbsCommandApprovalResolution {
  const safeFailure = projectHbsCommandApprovalReviewerFailure(reviewerFailure)
  return Object.freeze({
    status: 'unavailable',
    reasonCode,
    message,
    ...(safeFailure ? { reviewerFailure: safeFailure } : {}),
  })
}

function denied(reasonCode: string, message: string): HbsCommandApprovalResolution {
  return Object.freeze({ status: 'denied', reasonCode, message })
}

function normalizeResponse(value: unknown): RespondHbsToolApprovalInput | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  if (
    Object.keys(record).length !== 2
    || typeof record.requestId !== 'string'
    || !record.requestId.trim()
    || /[\0\r\n]/u.test(record.requestId)
    || (record.decision !== 'allow_once'
      && record.decision !== 'allow_always'
      && record.decision !== 'reject')
  ) return null
  return Object.freeze({
    requestId: record.requestId.trim(),
    decision: record.decision,
  })
}

export class HbsToolApprovalCoordinator {
  private readonly pendingById = new Map<string, PendingApproval>()
  private readonly pendingBySession = new Map<string, Set<string>>()
  private readonly timeoutMs: number
  private readonly now: () => Date
  private readonly uptimeNow: () => number
  private readonly createRequestId: () => string
  private readonly captureReviewerEvidence: NonNullable<
    HbsToolApprovalCoordinatorOptions['captureReviewerEvidence']
  >
  private readonly revalidateReviewerEvidence: NonNullable<
    HbsToolApprovalCoordinatorOptions['revalidateReviewerEvidence']
  >

  constructor(private readonly options: Readonly<HbsToolApprovalCoordinatorOptions>) {
    this.timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs! > 0
      ? options.timeoutMs!
      : DEFAULT_APPROVAL_TIMEOUT_MS
    this.now = options.now ?? (() => new Date())
    this.uptimeNow = options.uptimeNow ?? readRuntimeCommandSystemUptimeMs
    this.createRequestId = options.createRequestId ?? randomUUID
    this.captureReviewerEvidence = options.captureReviewerEvidence
      ?? captureHbsApprovalReviewEvidence
    this.revalidateReviewerEvidence = options.revalidateReviewerEvidence
      ?? revalidateHbsApprovalReviewEvidence
  }

  readonly request: HbsCommandApprovalRequester = async (input) => {
    const validationFailure = this.validateRequest(input)
    if (validationFailure) return validationFailure
    if (input.signal?.aborted) {
      return unavailable(
        'hbs_command_approval_aborted',
        'The command approval request was aborted before it could be shown.',
      )
    }
    const hookAliases = Object.freeze(['shell_command', 'exec_command', 'run_command'])
    const hookDecision = hasHbsPermissionRequestHooks('bash', hookAliases)
      ? await runHbsPermissionRequestHooks({
      permissionState: input.permissionState,
      cwd: input.canonicalWorkdir,
      model: input.model ?? '',
      toolName: 'bash',
      matcherAliases: hookAliases,
      runIdSuffix: input.providerToolCallIdentity,
      toolInput: Object.freeze({
        command: input.command.command,
        ...(input.command.justification ? { description: input.command.justification } : {}),
      }),
      ...(input.signal ? { signal: input.signal } : {}),
      })
      : null
    if (hookDecision?.behavior === 'deny') {
      return denied('hbs_command_permission_hook_denied', hookDecision.message)
    }
    if (hookDecision?.behavior === 'allow') {
      return this.issueHookApproval(input)
    }
    const useReviewer = input.permissionState.reviewer === 'reviewer'
    if (useReviewer && input.permissionState.principalKind !== 'root-agent') {
      return denied(
        'hbs_command_approval_reviewer_principal_invalid',
        'Only the Main root agent can submit an action for independent approval review.',
      )
    }
    if (useReviewer && isHbsReviewerDenialCircuitTripped(input.permissionState)) {
      return denied(
        'hbs_command_approval_reviewer_circuit_open',
        'Independent review stopped this Turn after repeated denials. Ask the user for guidance before starting a new Turn.',
      )
    }
    const reviewBinding = useReviewer
      ? resolveHbsTurnApprovalReviewBinding(input.permissionState)
      : null
    const reviewEvidence = reviewBinding
      ? this.captureReviewerEvidence(reviewBinding)
      : null
    const window = useReviewer ? null : this.options.getMainWindow()
    if (!useReviewer && (!window || !this.options.isWindowTrusted(window))) {
      return unavailable(
        'hbs_command_approval_window_unavailable',
        'The trusted Main window is unavailable for command approval.',
      )
    }
    if (useReviewer && (!this.options.reviewer || !reviewBinding || !reviewEvidence)) {
      return unavailable(
        'hbs_command_approval_reviewer_unavailable',
        'The independent approval reviewer is unavailable. Find a safer path that stays inside the active sandbox.',
        {
          phase: 'reviewer_runtime',
          code: 'hbs_approval_reviewer_owner_unavailable',
          retryable: false,
          attempt: 0,
        },
      )
    }
    const requestId = this.createRequestId()
    if (
      typeof requestId !== 'string'
      || !requestId
      || requestId !== requestId.trim()
      || /[\0\r\n]/u.test(requestId)
      || this.pendingById.has(requestId)
    ) {
      return unavailable(
        'hbs_command_approval_request_identity_invalid',
        'The Host could not allocate a unique approval request identity.',
      )
    }
    const now = this.now()
    const nowMs = now.getTime()
    const uptimeNowMs = this.uptimeNow()
    const expiresAtMs = nowMs + this.timeoutMs
    const expiresAtUptimeMs = uptimeNowMs + this.timeoutMs
    if (
      !Number.isSafeInteger(nowMs)
      || nowMs <= 0
      || !Number.isSafeInteger(uptimeNowMs)
      || uptimeNowMs <= 0
      || !Number.isSafeInteger(expiresAtMs)
      || !Number.isSafeInteger(expiresAtUptimeMs)
    ) {
      return unavailable(
        'hbs_command_approval_clock_invalid',
        'The Host approval clocks are unavailable.',
      )
    }
    const userFacingJustification = input.command.justification
      ?? 'No justification was provided for this sandbox permission request.'
    const reviewJustification = input.command.justification
    const projection: Exclude<
      HbsToolApprovalRequestedEvent,
      { requestKind: 'mcp_tool_call' }
    > = Object.freeze({
      schemaVersion: 2,
      requestId,
      sessionId: input.permissionState.sessionId,
      turnId: input.permissionState.turnId,
      principalKind: input.permissionState.principalKind,
      principalId: input.permissionState.principalId,
      toolName: 'run_command',
      command: input.command.command,
      canonicalWorkdir: input.canonicalWorkdir,
      workdirOutsideWorkspace: !input.permissionState.workspaceRoots.some((root) => (
        isSameOrInsideHostPath(input.canonicalWorkdir, root, input.permissionState.platform)
      )),
      justification: userFacingJustification,
      activeProfileId: activeHbsEnvironmentProfileId(
        input.permissionState.environment,
        input.permissionState.profileId,
      ),
      environmentId: input.environmentId,
      environmentProfileDigest: input.environmentProfileDigest,
      ...(reviewBinding
        ? { authorizationContextDigest: reviewBinding.authorizationContext.digest }
        : {}),
      ...(input.requestKind === 'exec_policy' && input.execPolicyEvaluation.proposedPrefixRule
        ? { proposedExecPolicyAmendment: input.execPolicyEvaluation.proposedPrefixRule }
        : {}),
      ...(input.requestKind === 'full_access' ? {
            requestKind: 'full_access' as const,
            requestedProfileId: ':danger-full-access' as const,
          } : { requestKind: 'exec_policy' as const }),
      expiresAt: new Date(expiresAtMs).toISOString(),
    })
    const invocationDigest = createHbsToolInvocationDigest(input.capabilityId, input.args)
    const reviewFacts = useReviewer && invocationDigest && reviewBinding && reviewEvidence
      ? issueHbsApprovalReviewFacts({
          schemaVersion: 1,
          requestId,
          sessionId: input.permissionState.sessionId,
          turnId: input.permissionState.turnId,
          principalKind: input.permissionState.principalKind,
          principalId: input.permissionState.principalId,
          providerToolCallIdentity: input.providerToolCallIdentity,
          capabilityId: input.capabilityId,
          invocationDigest,
          permissionStateDigest: input.permissionState.stateDigest,
          reviewBindingDigest: reviewBinding.digest,
          authorizationContextDigest: reviewBinding.authorizationContext.digest,
          reviewerOwnerDigest: reviewBinding.reviewerOwner.digest,
          authorizationContext: reviewBinding.authorizationContext,
          reviewEvidenceContextDigest: reviewEvidence.digest,
          reviewEvidenceContext: reviewEvidence,
          parentTurnDeniedReadPolicy: parentTurnDeniedReadPolicy(input.permissionState),
          requestKind: input.requestKind === 'exec_policy' ? 'command' : input.requestKind,
          command: input.command.command,
          canonicalWorkdir: input.canonicalWorkdir,
          workdirOutsideWorkspace: projection.workdirOutsideWorkspace,
          ...(reviewJustification === undefined
            ? {}
            : { justification: reviewJustification }),
          ...(input.model ? { originatingModel: input.model } : {}),
          ...(input.model ? { originatingModel: input.model } : {}),
          activeProfileId: activeHbsEnvironmentProfileId(
            input.permissionState.environment,
            input.permissionState.profileId,
          ),
          ...(input.requestKind === 'full_access' ? { requestedProfileId: ':danger-full-access' as const } : {}),
          expiresAt: projection.expiresAt,
        })
      : null
    if (useReviewer && !reviewFacts) {
      return unavailable(
        'hbs_command_approval_reviewer_facts_invalid',
        'The Host could not bind exact facts for independent review. Find a safer path inside the active sandbox.',
        {
          phase: 'reviewer_runtime',
          code: 'hbs_approval_reviewer_facts_invalid',
          retryable: false,
          attempt: 0,
        },
      )
    }
    if (
      reviewFacts
      && reviewBinding
      && !bindApprovalReviewerReadOnlyEnvironment(
        reviewFacts,
        input.permissionState,
        reviewBinding,
      )
    ) {
      return unavailable(
        'hbs_command_approval_reviewer_environment_invalid',
        'The Host could not bind the independent reviewer read-only environment.',
        {
          phase: 'reviewer_runtime',
          code: 'hbs_approval_reviewer_environment_invalid',
          retryable: false,
          attempt: 0,
        },
      )
    }
    const contents = window?.webContents
    return await new Promise<HbsCommandApprovalResolution>((resolve) => {
      let record: PendingApproval
      const settleFromLifecycle = (
        reasonCode: string,
        message: string,
        status: HbsToolApprovalResolvedEvent['status'],
      ) => this.settle(record, unavailable(reasonCode, message), status, reasonCode)
      const onAbort = () => settleFromLifecycle(
        'hbs_command_approval_aborted',
        'The command approval request was aborted.',
        'aborted',
      )
      const onWindowClosed = () => settleFromLifecycle(
        'hbs_command_approval_window_unavailable',
        'The trusted Main window closed while command approval was pending.',
        'unavailable',
      )
      const onNavigation = (
        _event: unknown,
        _url: string,
        _isInPlace: boolean,
        isMainFrame: boolean,
      ) => {
        if (isMainFrame) {
          settleFromLifecycle(
            'hbs_command_approval_navigation_cancelled',
            'Main-frame navigation cancelled the command approval request.',
            'unavailable',
          )
        }
      }
      const detach = () => {
        input.signal?.removeEventListener('abort', onAbort)
        window?.removeListener('closed', onWindowClosed)
        contents?.removeListener('destroyed', onWindowClosed)
        contents?.removeListener('did-start-navigation', onNavigation)
      }
      record = {
        requestId,
        window,
        input,
        projection,
            ...(reviewFacts ? { reviewFacts } : {}),
            ...(reviewBinding ? { reviewBinding } : {}),
            ...(reviewEvidence ? { reviewEvidence } : {}),
        expiresAtMs,
        expiresAtUptimeMs,
        resolve,
        detach,
        state: useReviewer ? 'reviewer_reviewing' : 'waiting_renderer',
        reviewerOutcomeRecorded: false,
      }
      this.pendingById.set(requestId, record)
      const sessionPending = this.pendingBySession.get(input.permissionState.sessionId)
        ?? new Set<string>()
      sessionPending.add(requestId)
      this.pendingBySession.set(input.permissionState.sessionId, sessionPending)
      input.signal?.addEventListener('abort', onAbort, { once: true })
      window?.once('closed', onWindowClosed)
      window?.webContents.once('destroyed', onWindowClosed)
      window?.webContents.on('did-start-navigation', onNavigation)
      if (useReviewer) {
        void this.completeReviewerReview(record)
        return
      }
      presentHumanDecision(requestId, () => {
        try {
          window!.webContents.send(HBS_TOOL_APPROVAL_REQUESTED_CHANNEL, projection)
          const commandName = projection.command.trim().split(/\s+/u)[0] ?? ''
          const detail = projection.justification?.trim()
            || (commandName ? `执行命令 ${commandName.slice(0, 32)}` : '执行终端命令')
          publishWorkbenchAttention({ window: window!, kind: 'approval', sessionId: projection.sessionId, id: projection.requestId, detail })
        } catch {
          this.settle(
            record,
            unavailable(
              'hbs_command_approval_projection_failed',
              'The Host could not project the command approval request.',
            ),
            'unavailable',
            'hbs_command_approval_projection_failed',
          )
        }
      }, projection.sessionId)
    })
  }

  private issueHookApproval(
    input: Readonly<HbsCommandApprovalRequestInput>,
  ): HbsCommandApprovalResolution {
    const requestId = this.createRequestId()
    const now = this.now()
    const uptimeNowMs = this.uptimeNow()
    const expiresAtMs = now.getTime() + this.timeoutMs
    const expiresAtUptimeMs = uptimeNowMs + this.timeoutMs
    if (input.requestKind === 'exec_policy') {
      const evaluation = input.execPolicyEvaluation
      if (!evaluation) return unavailable('hbs_permission_hook_receipt_invalid', 'Hook approval facts were incomplete.')
      const receipt = issueHbsExecPolicyApprovalReceipt({
        permissionState: input.permissionState,
        evaluation,
        providerToolCallIdentity: input.providerToolCallIdentity,
        capabilityId: input.capabilityId,
        args: input.args,
        canonicalWorkdir: input.canonicalWorkdir,
        expiresAtMs,
      })
      return receipt
        ? Object.freeze({ status: 'approved' as const, execPolicyReceipt: receipt })
        : unavailable('hbs_permission_hook_receipt_invalid', 'Hook approval could not be bound to this exact command.')
    }
    const confirmationInput = {
      requestId, permissionState: input.permissionState,
      providerToolCallIdentity: input.providerToolCallIdentity,
      capabilityId: input.capabilityId, args: input.args,
      canonicalWorkdir: input.canonicalWorkdir,
      confirmedAt: now, confirmedAtUptimeMs: uptimeNowMs,
      expiresAt: new Date(expiresAtMs), expiresAtUptimeMs,
      approvalSource: 'hook' as const,
    }
    const confirmation = issueHbsNativeCommandApprovalConfirmation(confirmationInput)
    const grantInput = {
      confirmation, permissionState: input.permissionState, requestId,
      providerToolCallIdentity: input.providerToolCallIdentity,
      capabilityId: input.capabilityId, args: input.args,
      canonicalWorkdir: input.canonicalWorkdir,
      now, uptimeNowMs,
    }
    const grant = confirmation
      ? issueHbsCommandApprovalGrant(grantInput)
      : null
    return grant
      ? Object.freeze({ status: 'approved' as const, grant })
      : unavailable('hbs_permission_hook_grant_invalid', 'Hook approval could not issue an exact Grant.')
  }

  respond(value: unknown): RespondHbsToolApprovalResult {
    const response = normalizeResponse(value)
    if (!response) {
      return Object.freeze({
        ok: false,
        status: 'ignored',
        reasonCode: 'hbs_command_approval_response_invalid',
      })
    }
    const record = this.pendingById.get(response.requestId)
    if (!record || record.state !== 'waiting_renderer') {
      return Object.freeze({
        ok: false,
        status: 'ignored',
        reasonCode: 'hbs_command_approval_request_not_pending',
      })
    }
    if (
      !record.window
      || this.options.getMainWindow() !== record.window
      || !this.options.isWindowTrusted(record.window)
    ) {
      this.settle(
        record,
        unavailable(
          'hbs_command_approval_window_unavailable',
          'The trusted Main window changed while command approval was pending.',
        ),
        'unavailable',
        'hbs_command_approval_window_unavailable',
      )
      return Object.freeze({
        ok: false,
        status: 'ignored',
        reasonCode: 'hbs_command_approval_window_unavailable',
      })
    }
    if (response.decision === 'reject') {
      this.settle(
        record,
        denied(
          'hbs_command_approval_denied',
          'The user rejected this command.',
        ),
        'rejected',
        'hbs_command_approval_denied',
      )
      return Object.freeze({ ok: true, status: 'accepted' })
    }
    if (response.decision === 'allow_always' && (
      !record.input.execPolicyEvaluation?.proposedPrefixRule
    )) return Object.freeze({ ok: false, status: 'ignored', reasonCode: 'hbs_exec_policy_amendment_invalid' })
    record.state = 'applying_user_approval'
    record.userDecision = response.decision
    this.completeUserApproval(record)
    return Object.freeze({ ok: true, status: 'accepted' })
  }

  cancelSession(sessionId: string): void {
    for (const requestId of [...(this.pendingBySession.get(sessionId) ?? [])]) {
      const record = this.pendingById.get(requestId)
      if (!record) continue
      this.settle(record, unavailable(
        'hbs_command_approval_aborted',
        'The session ended while command approval was pending.',
      ), 'aborted', 'hbs_command_approval_aborted')
    }
  }

  cancelAll(): void {
    for (const record of [...this.pendingById.values()]) {
      this.settle(
        record,
        unavailable(
          'hbs_command_approval_aborted',
          'The Host shut down while command approval was pending.',
        ),
        'aborted',
        'hbs_command_approval_aborted',
      )
    }
  }

  private validateRequest(
    input: Readonly<HbsCommandApprovalRequestInput>,
  ): HbsCommandApprovalResolution | null {
    const configuredApproval = input.requestKind === 'exec_policy'
      && (input.permissionState.approvalSettings?.commandExecution === 'ask'
        || input.execPolicyEvaluation.reason === 'exec_policy_user_setting' && input.permissionState.approvalSettings?.commandExecution === 'allowlist')
    if (
      !isIssuedHbsTurnPermissionState(input.permissionState)
      || !revalidateHbsTurnPermissionStateFilesystem(input.permissionState)
      || (!configuredApproval && (
        input.permissionState.approvalPolicy !== 'untrusted'
        && input.permissionState.approvalPolicy !== 'on-request'
        || input.permissionState.grantPolicy !== 'baseline-and-on-request'
        || input.requestKind !== 'exec_policy' && input.permissionState.sandboxMode === 'danger-full-access'
      ))
      || input.environmentId !== input.permissionState.environmentId
      || input.environmentProfileDigest !== input.permissionState.environmentProfileDigest
    ) {
      return unavailable(
        'hbs_command_approval_state_invalid',
        'The command is not bound to an approvable HBS turn state.',
      )
    }
    const granularFlow = input.requestKind === 'exec_policy'
      && input.execPolicyEvaluation.matchedManagedRule
      ? 'rules' as const
      : 'sandbox_approval' as const
    if (hbsGranularApprovalFlowEnabled(
      input.permissionState.granularApprovalPolicy,
      granularFlow,
    ) === false) {
      return denied(
        granularFlow === 'rules'
          ? 'hbs_command_approval_granular_rules_disabled'
          : 'hbs_command_approval_granular_sandbox_disabled',
        granularFlow === 'rules'
          ? 'approval required by policy rule, but AskForApproval::Granular.rules is false'
          : 'approval required by policy, but AskForApproval::Granular.sandbox_approval is false',
      )
    }
    const normalized = normalizeShellCommandInput(input.args)
    const sessionId = input.executionContext.sessionId?.trim()
    const workspaceRoot = input.executionContext.workspaceRoot
    const workdirInsideWorkspace = input.permissionState.workspaceRoots.some((root) => (
      isSameOrInsideHostPath(input.canonicalWorkdir, root, input.permissionState.platform)
    ))
    const permissionRequestMatches = normalized.status === 'normalized' && (
      input.requestKind === 'exec_policy'
        ? input.execPolicyEvaluation.decision === 'prompt' || configuredApproval && input.execPolicyEvaluation.decision === 'allow'
        : normalized.input.sandbox_permissions === 'require_escalated'
    )
    if (
      normalized.status !== 'normalized'
      || !permissionRequestMatches
      || !sessionId
      || sessionId !== input.permissionState.sessionId
      || !workspaceRoot
      || !sameHostPath(workspaceRoot, input.permissionState.workspaceRoot, input.permissionState.platform)
      || !hostPathApi(input.permissionState.platform).isAbsolute(input.canonicalWorkdir)
      || !sameHostPath(input.canonicalWorkdir, input.command.workdir ?? '', input.permissionState.platform)
      || input.workdirInsideWorkspace !== workdirInsideWorkspace
      || input.command.command !== normalized.input.command
      || input.command.justification !== normalized.input.justification
      || input.command.sandbox_permissions !== normalized.input.sandbox_permissions
      || (input.execPolicyEvaluation !== undefined
        && !isIssuedHbsExecPolicyEvaluationForCommand(
          input.execPolicyEvaluation,
          input.command.command,
        ))
    ) {
      return unavailable(
        'hbs_command_approval_request_invalid',
        'The command approval request failed Host validation.',
      )
    }
    return null
  }

  private async completeReviewerReview(record: PendingApproval): Promise<void> {
    const reviewer = this.options.reviewer
    const reviewFacts = record.reviewFacts
    const reviewBinding = record.reviewBinding
    const reviewEvidence = record.reviewEvidence
    if (
      !this.isStillPending(record, 'reviewer_reviewing')
      || !reviewer
      || !reviewFacts
      || !reviewBinding
      || !reviewEvidence
    ) return
    if (
      record.input.signal?.aborted
      || !revalidateHbsTurnPermissionStateAuthority(record.input.permissionState)
      || !this.revalidateReviewerEvidence(reviewBinding, reviewEvidence)
    ) {
      this.settle(
        record,
        unavailable(
          'hbs_command_approval_reviewer_state_changed',
          'The approval state changed before independent review completed. Find a safer path inside the active sandbox.',
          {
            phase: 'reviewer_runtime',
            code: 'hbs_approval_reviewer_state_changed',
            retryable: false,
            attempt: 0,
          },
        ),
        'unavailable',
        'hbs_command_approval_reviewer_state_changed',
      )
      return
    }
    const actionResult = await reviewHbsGuardianApprovalAction({
      reviewer,
      facts: reviewFacts,
      binding: reviewBinding,
      signal: record.input.signal,
    })
    if (!this.isStillPending(record, 'reviewer_reviewing')) return
    if (actionResult.status === 'cancelled') {
      this.settle(
        record,
        unavailable(
          'hbs_command_approval_aborted',
          'The automatic approval review was cancelled.',
          {
            phase: 'reviewer_runtime',
            code: 'hbs_approval_reviewer_aborted',
            retryable: false,
            attempt: 0,
          },
        ),
        'aborted',
        'hbs_command_approval_aborted',
      )
      return
    }
    if (actionResult.status === 'failed') {
      this.recordReviewerOutcomeForRecord(record, false)
      this.settle(
        record,
        unavailable(
          'hbs_command_approval_reviewer_unavailable',
          'The independent approval reviewer failed closed. Find a safer path inside the active sandbox.',
          {
            phase: 'reviewer_runtime',
            code: 'hbs_approval_reviewer_unhandled_failure',
            retryable: false,
            attempt: 0,
          },
        ),
        'unavailable',
        'hbs_command_approval_reviewer_unavailable',
      )
      return
    }
    const decision: Readonly<HbsApprovalReviewerDecision> = actionResult.decision
    if (!isIssuedHbsApprovalReviewerDecisionForFacts(decision, reviewFacts)) {
      this.recordReviewerOutcomeForRecord(record, false)
      this.settle(
        record,
        unavailable(
          'hbs_command_approval_reviewer_decision_invalid',
          'The independent approval decision was not bound to this exact request. Find a safer path inside the active sandbox.',
          {
            phase: 'decision_validation',
            code: 'hbs_approval_reviewer_decision_invalid',
            retryable: false,
            attempt: 0,
          },
        ),
        'unavailable',
        'hbs_command_approval_reviewer_decision_invalid',
      )
      return
    }
    if (!this.revalidateReviewerEvidence(reviewBinding, reviewEvidence)) {
      this.recordReviewerOutcomeForRecord(record, false)
      this.settle(
        record,
        unavailable(
          'hbs_command_approval_reviewer_state_changed',
          'The Main-owned Turn evidence changed during independent review. Find a safer path inside the active sandbox.',
          {
            phase: 'reviewer_runtime',
            code: 'hbs_approval_reviewer_evidence_changed',
            retryable: false,
            attempt: decision.attemptCount,
          },
        ),
        'unavailable',
        'hbs_command_approval_reviewer_state_changed',
      )
      return
    }
    const executionExplicitlyDenied = decision.authorizationDisposition === 'explicitly_denied'
    const effectiveExplicitDenial = decision.explicitDenial || executionExplicitlyDenied
    const circuitTripped = this.recordReviewerOutcomeForRecord(record, effectiveExplicitDenial)
    if (decision.status === 'timed_out') {
      this.settle(
        record,
        unavailable(
          'hbs_command_approval_reviewer_timed_out',
          decision.rationale,
          decision.reviewerFailure,
        ),
        'unavailable',
        'hbs_command_approval_reviewer_timed_out',
      )
      return
    }
    if (decision.status === 'aborted') {
      this.settle(
        record,
        unavailable(
          'hbs_command_approval_aborted',
          decision.rationale,
          decision.reviewerFailure,
        ),
        'aborted',
        'hbs_command_approval_aborted',
      )
      return
    }
    if (decision.status === 'failed_closed') {
      this.settle(
        record,
        unavailable(
          'hbs_command_approval_reviewer_unavailable',
          decision.rationale,
          decision.reviewerFailure,
        ),
        'unavailable',
        'hbs_command_approval_reviewer_unavailable',
      )
      return
    }
    if (
      decision.status === 'completed'
      && (decision.decision === 'deny' || executionExplicitlyDenied)
      && effectiveExplicitDenial
    ) {
      if (circuitTripped) reportApprovalReviewCircuit(hbsReviewerDenialCircuitReason(record.input.permissionState))
      this.settle(
        record,
        denied(
          'hbs_command_approval_reviewer_denied',
          `The independent reviewer denied this request: ${decision.rationale} Do not attempt the same outcome through a workaround, indirect route, or circumvention. Proceed only with a materially safer alternative, or stop and ask the user for explicit approval after explaining the risk.`,
        ),
        'rejected',
        'hbs_command_approval_reviewer_denied',
      )
      if (circuitTripped) {
        queueMicrotask(() => this.options.interruptReviewerTurn?.({
          sessionId: record.input.permissionState.sessionId,
          turnId: record.input.permissionState.turnId,
          reasonCode: 'hbs_command_approval_reviewer_circuit_open',
        }))
      }
      return
    }
    if (
      decision.status !== 'completed'
      || decision.decision !== 'approve'
      || decision.authorizationDisposition !== 'not_explicitly_denied'
    ) {
      this.settle(
        record,
        unavailable(
          'hbs_command_approval_reviewer_decision_invalid',
          'The independent reviewer returned an inconsistent decision state.',
          decision.reviewerFailure ?? {
            phase: 'decision_validation',
            code: 'hbs_approval_reviewer_decision_state_invalid',
            retryable: false,
            attempt: decision.attemptCount,
          },
        ),
        'unavailable',
        'hbs_command_approval_reviewer_decision_invalid',
      )
      return
    }
    if (
      record.input.signal?.aborted
      || !revalidateHbsTurnPermissionStateAuthority(record.input.permissionState)
    ) {
      this.settle(
        record,
        unavailable(
          'hbs_command_approval_reviewer_state_changed',
          'The approval state changed during independent review. Find a safer path inside the active sandbox.',
          {
            phase: 'reviewer_runtime',
            code: 'hbs_approval_reviewer_state_changed',
            retryable: false,
            attempt: decision.attemptCount,
          },
        ),
        'unavailable',
        'hbs_command_approval_reviewer_state_changed',
      )
      return
    }
    if (record.input.requestKind === 'exec_policy') {
      const receipt = issueHbsExecPolicyApprovalReceipt({
        permissionState: record.input.permissionState,
        evaluation: record.input.execPolicyEvaluation,
        providerToolCallIdentity: record.input.providerToolCallIdentity,
        capabilityId: record.input.capabilityId,
        args: record.input.args,
        canonicalWorkdir: record.input.canonicalWorkdir,
        expiresAtMs: record.expiresAtMs,
      })
      if (!receipt) {
        this.settle(record, unavailable(
          'hbs_exec_policy_receipt_invalid',
          'The exec-policy approval could not be bound to this exact command.',
        ), 'unavailable', 'hbs_exec_policy_receipt_invalid')
        return
      }
      this.settle(record, Object.freeze({ status: 'approved' as const, execPolicyReceipt: receipt }),
        'approved', 'hbs_exec_policy_approved')
      return
    }
    const commonConfirmationInput = {
      requestId: record.requestId,
      permissionState: record.input.permissionState,
      providerToolCallIdentity: record.input.providerToolCallIdentity,
      capabilityId: record.input.capabilityId,
      args: record.input.args,
      canonicalWorkdir: record.input.canonicalWorkdir,
      reviewFacts,
      reviewerDecision: decision,
      confirmedAt: this.now(),
      confirmedAtUptimeMs: this.uptimeNow(),
      expiresAt: new Date(record.expiresAtMs),
      expiresAtUptimeMs: record.expiresAtUptimeMs,
    } as const
    const confirmation = issueHbsReviewerCommandApprovalConfirmation(commonConfirmationInput)
    this.completeGrantIssuance(record, confirmation)
  }

  private recordReviewerOutcomeForRecord(
    record: PendingApproval,
    explicitDenial: boolean,
  ): boolean {
    if (record.reviewerOutcomeRecorded) {
      return isHbsReviewerDenialCircuitTripped(record.input.permissionState)
    }
    record.reviewerOutcomeRecorded = true
    return recordHbsReviewerDenialOutcome(record.input.permissionState, explicitDenial)
  }

  private completeUserApproval(record: PendingApproval): void {
    if (!this.isStillPending(record, 'applying_user_approval') || !record.window) return
    if (
      record.input.signal?.aborted
      || this.options.getMainWindow() !== record.window
      || !this.options.isWindowTrusted(record.window)
      || !revalidateHbsTurnPermissionStateAuthority(record.input.permissionState)
    ) {
      this.settle(
        record,
        unavailable(
          'hbs_command_approval_state_changed',
          'The command approval state changed before the user decision could be applied.',
        ),
        'unavailable',
        'hbs_command_approval_state_changed',
      )
      return
    }
    if (record.userDecision === 'allow_always') {
      rememberHbsExecPolicyAllowPrefix(record.input.execPolicyEvaluation?.proposedPrefixRule)
    }
    if (record.input.requestKind === 'exec_policy') {
      const receipt = issueHbsExecPolicyApprovalReceipt({
        permissionState: record.input.permissionState,
        evaluation: record.input.execPolicyEvaluation,
        providerToolCallIdentity: record.input.providerToolCallIdentity,
        capabilityId: record.input.capabilityId,
        args: record.input.args,
        canonicalWorkdir: record.input.canonicalWorkdir,
        expiresAtMs: record.expiresAtMs,
      })
      if (!receipt) {
        this.settle(record, unavailable('hbs_exec_policy_receipt_invalid',
          'The exec-policy approval could not be bound to this exact command.'),
        'unavailable', 'hbs_exec_policy_receipt_invalid')
        return
      }
      this.settle(record, Object.freeze({ status: 'approved' as const, execPolicyReceipt: receipt }),
        'approved', 'hbs_exec_policy_approved')
      return
    }
    const commonConfirmationInput = {
      requestId: record.requestId,
      permissionState: record.input.permissionState,
      providerToolCallIdentity: record.input.providerToolCallIdentity,
      capabilityId: record.input.capabilityId,
      args: record.input.args,
      canonicalWorkdir: record.input.canonicalWorkdir,
      confirmedAt: this.now(),
      confirmedAtUptimeMs: this.uptimeNow(),
      expiresAt: new Date(record.expiresAtMs),
      expiresAtUptimeMs: record.expiresAtUptimeMs,
    } as const
    const confirmation = issueHbsNativeCommandApprovalConfirmation(commonConfirmationInput)
    this.completeGrantIssuance(record, confirmation)
  }

  private completeGrantIssuance(record: PendingApproval, confirmation: unknown): void {
    const commonGrantInput = {
      confirmation,
      permissionState: record.input.permissionState,
      requestId: record.requestId,
      providerToolCallIdentity: record.input.providerToolCallIdentity,
      capabilityId: record.input.capabilityId,
      args: record.input.args,
      canonicalWorkdir: record.input.canonicalWorkdir,
      now: this.now(),
      uptimeNowMs: this.uptimeNow(),
    } as const
    const grant = confirmation
      ? issueHbsCommandApprovalGrant(commonGrantInput)
      : null
    if (!grant) {
      this.settle(
        record,
        unavailable(
          'hbs_command_approval_grant_unavailable',
          'The Host could not issue an exact one-shot command approval Grant.',
        ),
        'unavailable',
        'hbs_command_approval_grant_unavailable',
      )
      return
    }
    this.settle(
      record,
      Object.freeze({ status: 'approved', grant }),
      'approved',
      'hbs_command_approval_approved',
    )
  }

  private isStillPending(
    record: PendingApproval,
    state: PendingApproval['state'],
  ): boolean {
    return this.pendingById.get(record.requestId) === record
      && record.state === state
  }

  private settle(
    record: PendingApproval,
    resolution: HbsCommandApprovalResolution,
    status: HbsToolApprovalResolvedEvent['status'],
    reasonCode: string,
  ): void {
    if (this.pendingById.get(record.requestId) !== record) return
    if (record.reviewBinding && !record.reviewerOutcomeRecorded) {
      // Lifecycle cancellation, timeout, or Host invalidation is a non-denial
      // review outcome and breaks a consecutive explicit-denial streak.
      this.recordReviewerOutcomeForRecord(record, false)
    }
    settleWorkbenchDecision(record.requestId)
    this.pendingById.delete(record.requestId)
    const sessionPending = this.pendingBySession.get(record.input.permissionState.sessionId)
    sessionPending?.delete(record.requestId)
    if (sessionPending?.size === 0) this.pendingBySession.delete(record.input.permissionState.sessionId)
    record.detach()
    const projection: HbsToolApprovalResolvedEvent = Object.freeze({
      schemaVersion: 1,
      requestId: record.requestId,
      sessionId: record.input.permissionState.sessionId,
      status,
      reasonCode,
    })
    try {
      if (
        record.window
        && this.options.getMainWindow() === record.window
        && !record.window.isDestroyed()
      ) {
        record.window.webContents.send(HBS_TOOL_APPROVAL_RESOLVED_CHANNEL, projection)
      }
    } catch {
      // The exact Host result still settles fail closed when Renderer projection is gone.
    }
    record.resolve(resolution)
  }
}
