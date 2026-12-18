// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'

import {
  projectHbsCommandApprovalReviewerFailure,
  type HbsCommandApprovalReviewerFailure,
} from '@shared/commands/commandApprovalFailure'
import { normalizeShellCommandInput } from '@shared/commands/shellCommandContract'
import type { RuntimeCapabilityExecutionRequest } from '@shared/runtime/runtimeCapabilityExecution'
import type { ToolExecutionContext } from '@shared/tools/toolExecutionContext'
import { resolveHbsCommandPathWithinContext } from '../runtime-command/command-path-resolution'
import { executeProviderNeutralCommand } from '../runtime-command/provider-neutral-command-executor'
import {
  consumeHbsBaselineToolExecutionGrant,
  type HbsBaselineToolExecutionGrant,
} from './baseline-tool-execution-grant'
import {
  issueHbsBaselineAuthorizedCommandPlan,
  issueHbsEscalatedAuthorizedCommandPlan,
  issueHbsExecPolicyAuthorizedCommandPlan,
} from './authorized-command-plan'
import { isIssuedHbsCommandApprovalGrant } from './command-approval-grant'
import type { HbsCommandApprovalRequester } from './command-approval-request'
import {
  consumeHbsExecPolicyApprovalReceipt,
  evaluateHbsExecPolicy,
} from './exec-policy'
import { HBS_RUN_COMMAND_CAPABILITY_ID } from './run-command-capability'
import {
  isHbsFullAccessTurn,
  isIssuedHbsTurnPermissionState,
  revalidateHbsTurnPermissionStateFilesystem,
  type HbsTurnPermissionState,
} from './turn-permission-state'

export { HBS_RUN_COMMAND_CAPABILITY_ID } from './run-command-capability'

export interface HbsToolOrchestrationInput {
  readonly request: Readonly<RuntimeCapabilityExecutionRequest>
  readonly executionContext: Readonly<ToolExecutionContext>
  readonly permissionState: Readonly<HbsTurnPermissionState>
  readonly baselineGrant: Readonly<HbsBaselineToolExecutionGrant>
  readonly providerToolCallIdentity: string
  readonly requestCommandApproval?: HbsCommandApprovalRequester
  readonly signal?: AbortSignal
}

function unavailable(
  reasonCode: string,
  message?: string,
  reviewerFailure?: HbsCommandApprovalReviewerFailure,
) {
  const safeFailure = projectHbsCommandApprovalReviewerFailure(reviewerFailure)
  return Object.freeze({
    ok: false,
    status: 'unavailable' as const,
    reasonCode,
    toolName: 'run_command' as const,
    data: Object.freeze({
      status: 'unavailable' as const,
      ok: false,
      durableCoordinationUsed: false as const,
      targetProcessSpawnState: 'not_started' as const,
      targetProcessFinalStateKnown: true,
      reasonCode,
      ...(message ? { message } : {}),
      ...(safeFailure ? { reviewerFailure: safeFailure } : {}),
    }),
  })
}

function blocked(reasonCode: string, message: string) {
  return Object.freeze({
    ok: false,
    status: 'blocked' as const,
    reasonCode,
    toolName: 'run_command' as const,
    data: Object.freeze({
      status: 'blocked' as const,
      ok: false,
      durableCoordinationUsed: false as const,
      targetProcessSpawnState: 'not_started' as const,
      targetProcessFinalStateKnown: true,
      reasonCode,
      message,
    }),
  })
}

function sameHostPath(left: string, right: string): boolean {
  const normalize = (value: string) => {
    const resolved = path.resolve(value)
    return process.platform === 'win32' ? resolved.toLocaleLowerCase() : resolved
  }
  return normalize(left) === normalize(right)
}

function isCanonicalRunCommandRequest(
  request: Readonly<RuntimeCapabilityExecutionRequest>,
): boolean {
  const capability = request.capability
  return capability.id === HBS_RUN_COMMAND_CAPABILITY_ID
    && capability.kind === 'builtin.tool'
    && capability.name === 'run_command'
    && capability.actionKind === 'command'
    && capability.sourceRef.kind === 'builtin'
    && capability.sourceRef.id === 'profile-tools'
    && capability.sourceRef.name === 'Profile Tools'
    && capability.sourceRef.source === 'builtin'
    && capability.enabled === true
    && capability.mounted === true
    && capability.trust === 'builtin'
    && capability.audit.executable === true
    && capability.audit.state === 'ready'
}

/**
 * Main-owned Phase-1 tool boundary. It accepts only the canonical built-in
 * run_command capability and consumes an exact, one-shot baseline Profile
 * binding before the command service can reach the native broker.
 */
export async function orchestrateHbsToolExecution(
  input: Readonly<HbsToolOrchestrationInput>,
) {
  if (!isIssuedHbsTurnPermissionState(input.permissionState)) {
    return unavailable('hbs_permission_turn_state_invalid')
  }
  if (!revalidateHbsTurnPermissionStateFilesystem(input.permissionState)) {
    return unavailable('hbs_permission_turn_workspace_identity_changed')
  }
  if (!isCanonicalRunCommandRequest(input.request)) {
    return unavailable('hbs_tool_orchestrator_capability_unavailable')
  }
  const sessionId = input.executionContext.sessionId?.trim()
  const workspaceRoot = input.executionContext.workspaceRoot
  if (
    !sessionId
    || sessionId !== input.permissionState.sessionId
    || input.request.sessionId !== sessionId
    || !workspaceRoot
    || !input.request.workspacePath
    || !sameHostPath(workspaceRoot, input.permissionState.workspaceRoot)
    || !sameHostPath(input.request.workspacePath, input.permissionState.workspaceRoot)
  ) {
    return unavailable('hbs_permission_turn_context_mismatch')
  }
  if (!consumeHbsBaselineToolExecutionGrant({
    grant: input.baselineGrant,
    permissionState: input.permissionState,
    providerToolCallIdentity: input.providerToolCallIdentity,
    capabilityId: input.request.capability.id,
    args: input.request.args ?? {},
  })) {
    return unavailable('hbs_baseline_grant_invalid_or_replayed')
  }
  const commandInput = normalizeShellCommandInput(input.request.args ?? {})
  if (commandInput.status === 'rejected') {
    return unavailable(commandInput.reasonCode, commandInput.message)
  }
  if (commandInput.input.login === true && !input.permissionState.environment.config.allowLoginShell) {
    return unavailable(
      'hbs_environment_login_shell_disabled',
      'Login shell is disabled by the selected Environment; omit login or set it to false.',
    )
  }
  const effectiveShell = commandInput.input.shell
    ?? input.permissionState.environment.config.shell?.program
    ?? (input.permissionState.platform === 'win32' ? 'powershell' : '/bin/bash')
  const effectiveLogin = commandInput.input.login
    ?? input.permissionState.environment.config.allowLoginShell
  const canonicalArgs = Object.freeze({
    ...commandInput.input,
    shell: effectiveShell,
    login: effectiveLogin,
  })
  let resolvedWorkdir: ReturnType<typeof resolveHbsCommandPathWithinContext>
  const pathApi = input.permissionState.platform === 'win32' ? path.win32 : path.posix
  try {
    const requestedWorkdir = commandInput.input.workdir === undefined
      ? input.permissionState.environment.cwd
      : pathApi.isAbsolute(commandInput.input.workdir)
        ? commandInput.input.workdir
        : pathApi.resolve(
            input.permissionState.environment.cwd,
            commandInput.input.workdir,
          )
    resolvedWorkdir = resolveHbsCommandPathWithinContext(
      input.executionContext,
      requestedWorkdir,
      'read',
      input.permissionState.platform,
    )
  } catch (error) {
    return unavailable(error instanceof Error
      ? error.message
      : 'runtime_command_invocation_cwd_boundary_rejected')
  }
  const workdirInsideWorkspace = input.permissionState.workspaceRoots.some((root) => {
    const relative = pathApi.relative(root, resolvedWorkdir.absolutePath)
    return relative === '' || (
      relative !== '..'
      && !relative.startsWith(`..${pathApi.sep}`)
      && !pathApi.isAbsolute(relative)
    )
  })
  const requestsEscalation = commandInput.input.sandbox_permissions === 'require_escalated'
  const usesFullAccess = isHbsFullAccessTurn(input.permissionState)
  if (usesFullAccess) {
    const authorizationPlan = issueHbsBaselineAuthorizedCommandPlan({
      permissionState: input.permissionState,
      providerToolCallIdentity: input.providerToolCallIdentity,
      capabilityId: input.request.capability.id,
      args: canonicalArgs,
      canonicalWorkdir: resolvedWorkdir.absolutePath,
      workdirInsideWorkspace,
    })
    if (!authorizationPlan) {
      return unavailable('hbs_authorized_command_plan_unavailable')
    }
    return await executeProviderNeutralCommand({
      executionContext: input.executionContext,
      authorizationPlan,
      signal: input.signal,
    })
  }
  if (
    input.permissionState.approvalPolicy !== 'on-request'
    && requestsEscalation
    && !usesFullAccess
  ) {
    return unavailable(
      'hbs_command_approval_policy_mismatch',
      `Approval policy is ${input.permissionState.approvalPolicy}; this command was not started because its permission override arguments are not allowed. `
        + 'For an operation already covered by the current Host permissions, omit sandbox_permissions and submit the ordinary command. '
        + 'This parameter rejection does not mean the command tool is unavailable. Do not bypass a real permission denial.',
    )
  }
  let authorizationPlan
  const execPolicyEvaluation = await evaluateHbsExecPolicy({
    command: commandInput.input.command,
    shell: effectiveShell,
    login: effectiveLogin,
    approvalPolicy: input.permissionState.approvalPolicy,
    granularApprovalPolicy: input.permissionState.granularApprovalPolicy,
    commandExecution: input.permissionState.approvalSettings?.commandExecution,
    sandboxPermissions: canonicalArgs.sandbox_permissions,
    sandboxMode: input.permissionState.sandboxMode,
    ...(input.request.model ? { model: input.request.model } : {}),
    prefixRule: commandInput.input.prefix_rule,
  })
  const configuredApproval = input.permissionState.approvalSettings?.commandExecution === 'ask'
    || execPolicyEvaluation.reason === 'exec_policy_user_setting'
  if (execPolicyEvaluation.decision === 'forbidden'
    || (execPolicyEvaluation.decision === 'prompt'
      && input.permissionState.approvalPolicy === 'never' && !configuredApproval)) {
    return blocked('hbs_exec_policy_forbidden', execPolicyEvaluation.reason)
  }
  const execPolicyNeedsApproval = execPolicyEvaluation.decision === 'prompt' || configuredApproval
  const normallyNeedsApproval = execPolicyNeedsApproval || (!execPolicyEvaluation.bypassSandbox && requestsEscalation)
  const issueExistingAuthorityPlan = () => {
    const common = {
      permissionState: input.permissionState,
      providerToolCallIdentity: input.providerToolCallIdentity,
      capabilityId: input.request.capability.id,
      args: canonicalArgs,
      canonicalWorkdir: resolvedWorkdir.absolutePath,
      workdirInsideWorkspace,
    } as const
    if (execPolicyEvaluation.bypassSandbox) {
      return issueHbsExecPolicyAuthorizedCommandPlan({
        ...common,
        evaluation: execPolicyEvaluation,
      })
    }
    return issueHbsBaselineAuthorizedCommandPlan(common)
  }
  if (
    normallyNeedsApproval
    && (
      execPolicyNeedsApproval
      || input.permissionState.sandboxMode !== 'danger-full-access'
    )
  ) {
    if (
      (
        !configuredApproval && (input.permissionState.approvalPolicy !== 'untrusted'
        && input.permissionState.approvalPolicy !== 'on-request'
        || input.permissionState.grantPolicy !== 'baseline-and-on-request')
      )
    ) {
      return unavailable('hbs_command_approval_policy_mismatch')
    }
    if (!input.requestCommandApproval) {
      return unavailable('hbs_command_approval_unavailable')
    }
    if (input.signal?.aborted) {
      return unavailable('hbs_command_approval_aborted')
    }
    const approvalRequestCommon = {
      permissionState: input.permissionState,
      environmentId: input.permissionState.environmentId,
      environmentProfileDigest: input.permissionState.environmentProfileDigest,
      executionContext: input.executionContext,
      providerToolCallIdentity: input.providerToolCallIdentity,
      capabilityId: input.request.capability.id,
      args: canonicalArgs,
      command: Object.freeze({
        ...canonicalArgs,
        workdir: resolvedWorkdir.absolutePath,
      }),
      canonicalWorkdir: resolvedWorkdir.absolutePath,
      workdirInsideWorkspace,
      execPolicyEvaluation,
      ...(input.request.model ? { model: input.request.model } : {}),
      ...(input.signal ? { signal: input.signal } : {}),
    } as const
    const reviewExistingAuthority = execPolicyNeedsApproval && (!requestsEscalation || input.permissionState.sandboxMode === 'danger-full-access')
    const approval = await input.requestCommandApproval(reviewExistingAuthority
      ? { ...approvalRequestCommon, requestKind: 'exec_policy', execPolicyEvaluation }
      : { ...approvalRequestCommon, requestKind: 'full_access' })
    if (approval.status === 'denied') {
      return blocked(approval.reasonCode, approval.message)
    }
    if (approval.status !== 'approved') {
      return unavailable(approval.reasonCode, approval.message, approval.reviewerFailure)
    }
    if (!revalidateHbsTurnPermissionStateFilesystem(input.permissionState)) {
      return unavailable('hbs_command_approval_state_changed')
    }
    if ('execPolicyReceipt' in approval && approval.execPolicyReceipt) {
      if (!consumeHbsExecPolicyApprovalReceipt({
        receipt: approval.execPolicyReceipt,
        permissionState: input.permissionState,
        providerToolCallIdentity: input.providerToolCallIdentity,
        capabilityId: input.request.capability.id,
        args: canonicalArgs,
        canonicalWorkdir: resolvedWorkdir.absolutePath,
        command: commandInput.input.command,
      })) return unavailable('hbs_permission_hook_receipt_invalid')
      authorizationPlan = issueExistingAuthorityPlan()
    } else if (reviewExistingAuthority) {
      const execPolicyReceipt = approval as Readonly<{ execPolicyReceipt?: unknown }>
      if (!consumeHbsExecPolicyApprovalReceipt({
        receipt: execPolicyReceipt.execPolicyReceipt,
        permissionState: input.permissionState,
        providerToolCallIdentity: input.providerToolCallIdentity,
        capabilityId: input.request.capability.id,
        args: canonicalArgs,
        canonicalWorkdir: resolvedWorkdir.absolutePath,
        command: commandInput.input.command,
      })) return unavailable('hbs_exec_policy_receipt_invalid')
      authorizationPlan = issueExistingAuthorityPlan()
    } else {
      if (!isIssuedHbsCommandApprovalGrant(approval.grant)) {
        return unavailable('hbs_command_approval_grant_invalid')
      }
      authorizationPlan = issueHbsEscalatedAuthorizedCommandPlan({
        permissionState: input.permissionState,
        approvalGrant: approval.grant,
        providerToolCallIdentity: input.providerToolCallIdentity,
        capabilityId: input.request.capability.id,
        args: canonicalArgs,
        canonicalWorkdir: resolvedWorkdir.absolutePath,
        workdirInsideWorkspace,
      })
    }
  } else {
    authorizationPlan = issueExistingAuthorityPlan()
  }
  if (!authorizationPlan) {
    return unavailable('hbs_authorized_command_plan_unavailable')
  }
  return await executeProviderNeutralCommand({
    executionContext: input.executionContext,
    authorizationPlan,
    signal: input.signal,
  })
}
