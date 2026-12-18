// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeRecoveryPolicy,
  RuntimeRecoveryPolicyKind,
} from '../recoveryPolicy'
import type {
  RuntimeHarnessToolResult,
  RuntimeHarnessToolResultSource,
  RuntimeHarnessToolResultStatus,
} from '../runtimeHarnessToolResult'
import type {
  RuntimeCapabilityExecutionResult,
  RuntimeRunCommandDecision,
} from '../runtimeCapabilityExecution'
import { DEFAULT_UNSAFE_TOOL_RESULT_PROJECTION_KEYS } from '../../tools/toolResultProjectionSafety'

export const TOOL_RESULT_TAXONOMY_SCHEMA_VERSION = '2026-06-10.tool-result-taxonomy.v1' as const

export const TOOL_RESULT_TAXONOMY_STATUSES = [
  'completed',
  'blocked',
  'unavailable',
  'requires_target',
  'requires_candidate',
  'requires_observation',
  'stale',
  'failed_retryable',
  'failed_terminal',
  'partial',
  'interrupted',
] as const

export type ToolResultTaxonomyStatus = typeof TOOL_RESULT_TAXONOMY_STATUSES[number]

export type ToolResultTaxonomySource =
  | RuntimeHarnessToolResultSource
  | 'openai-native'
  | 'direct-api-native'
  | 'runtime-capability'

export type ToolResultNextActionKind =
  | 'answer'
  | 'ask_user'
  | 'observe'
  | 'create_candidate'
  | 'retry_different_args'
  | 'stop'

export interface ToolResultTaxonomyReason {
  code?: string
  kind?: RuntimeRecoveryPolicyKind
  title: string
  safeSummary: string
}

export interface ToolResultTaxonomyNextAction {
  kind: ToolResultNextActionKind
  instruction: string
  allowedActions?: string[]
}

export interface ToolResultTaxonomyProjection {
  schemaVersion: typeof TOOL_RESULT_TAXONOMY_SCHEMA_VERSION
  ok: boolean
  status: ToolResultTaxonomyStatus
  source: ToolResultTaxonomySource
  toolName?: string
  capabilityName?: string
  sourceStatus?: string
  executed?: boolean
  retryable?: boolean
  userActionRequired?: boolean
  reason?: ToolResultTaxonomyReason
  runtimeDecision?: RuntimeRunCommandDecision
  nextAction: ToolResultTaxonomyNextAction
}

export type ToolResultTaxonomyProjectionInput =
  | {
      kind: 'runtime-capability'
      result: RuntimeCapabilityExecutionResult
      source?: ToolResultTaxonomySource
      harnessResult?: RuntimeHarnessToolResult
    }
  | {
      kind: 'harness'
      result: RuntimeHarnessToolResult
      source?: ToolResultTaxonomySource
    }
  | {
      kind: 'synthetic'
      status: ToolResultTaxonomyStatus
      source?: ToolResultTaxonomySource
      toolName?: string
      sourceStatus?: string
      ok?: boolean
      executed?: boolean
      retryable?: boolean
      userActionRequired?: boolean
      reasonCode?: string
      safeSummary?: string
      nextAllowedActions?: string[]
    }

const RUNTIME_RECOVERY_REQUIRES_OBSERVATION_KINDS = new Set<RuntimeRecoveryPolicyKind>([
  'file_not_found',
  'file_window_required',
  'workspace_file_observation_required',
])

const RUNTIME_RECOVERY_STALE_KINDS = new Set<RuntimeRecoveryPolicyKind>([
  'workspace_save_conflict',
  'stale_write_state',
  'checkpoint_stale',
  'checkpoint_conflict',
  'vcr_replay_mismatch',
])

const RUNTIME_RECOVERY_UNAVAILABLE_KINDS = new Set<RuntimeRecoveryPolicyKind>([
  'context_overflow',
  'model_unavailable',
  'provider_quota_exceeded',
  'provider_rate_limited',
  'workbench_projection_unavailable',
])

/**
 * `tool_precondition_failed` covers two very different situations, and only one
 * of them is about the tool. "Your input or state was wrong, fix it and retry"
 * must not be projected as `unavailable`: that tells the model the capability
 * is gone for the turn, so it abandons a working tool and starts guessing at
 * other tool names instead of correcting the call. Only the codes below mean
 * the capability genuinely cannot be invoked in this turn.
 */
const CAPABILITY_NOT_INVOCABLE_REASON_CODES = new Set([
  'capability_not_executable',
  'runtime_host_execution_context_required',
  'runtime_host_execution_context_invalid',
])

const RUNTIME_RECOVERY_BLOCKED_KINDS = new Set<RuntimeRecoveryPolicyKind>([
  'provider_content_blocked',
])

export function classifyRuntimeRecoveryPolicy(
  policy: RuntimeRecoveryPolicy | null | undefined,
  fallback: ToolResultTaxonomyStatus = 'failed_terminal',
): ToolResultTaxonomyStatus {
  if (!policy) return fallback
  if (policy.kind === 'provider_auth_required') {
    return 'unavailable'
  }
  if (RUNTIME_RECOVERY_BLOCKED_KINDS.has(policy.kind)) {
    return 'blocked'
  }
  if (RUNTIME_RECOVERY_STALE_KINDS.has(policy.kind)) {
    return 'stale'
  }
  if (RUNTIME_RECOVERY_REQUIRES_OBSERVATION_KINDS.has(policy.kind)) {
    return 'requires_observation'
  }
  if (RUNTIME_RECOVERY_UNAVAILABLE_KINDS.has(policy.kind)) {
    return 'unavailable'
  }
  if (
    policy.kind === 'tool_precondition_failed'
    && CAPABILITY_NOT_INVOCABLE_REASON_CODES.has(policy.code)
  ) {
    return 'unavailable'
  }
  return policy.retryable ? 'failed_retryable' : fallback
}

export function classifyHarnessToolResult(result: RuntimeHarnessToolResult): ToolResultTaxonomyStatus {
  if (result.status === 'success') return 'completed'
  if (result.status === 'partial') return 'partial'
  if (result.status === 'interrupted') return 'interrupted'
  if (result.recoveryPolicy) {
    return classifyRuntimeRecoveryPolicy(result.recoveryPolicy, harnessStatusFallback(result.status, result.retryable))
  }
  return harnessStatusFallback(result.status, result.retryable)
}

export function classifyRuntimeCapabilityResult(
  result: RuntimeCapabilityExecutionResult,
): ToolResultTaxonomyStatus {
  if (result.ok && result.status === 'completed') {
    return 'completed'
  }
  if (isCorrectableCommandPermissionRequest(result)) return 'failed_retryable'
  switch (result.status) {
    case 'completed':
      return classifyRuntimeRecoveryPolicy(result.recoveryPolicy, 'failed_terminal')
    case 'unsupported':
      return 'unavailable'
    case 'blocked':
      return classifyVerificationCommandResult(result)
        ?? classifyRuntimeCommandResult(result)
        ?? classifyWorkspaceCommandResult(result)
        ?? classifyWebFetchResult(result)
        ?? classifyWebSearchResult(result)
        ?? classifyRuntimeRecoveryPolicy(result.recoveryPolicy, 'blocked')
    case 'failed':
      {
        const verificationStatus = classifyVerificationCommandResult(result)
        if (verificationStatus) return verificationStatus
        const runtimeCommandStatus = classifyRuntimeCommandResult(result)
        if (runtimeCommandStatus) return runtimeCommandStatus
        const workspaceCommandStatus = classifyWorkspaceCommandResult(result)
        if (workspaceCommandStatus) return workspaceCommandStatus
        const webFetchStatus = classifyWebFetchResult(result)
        if (webFetchStatus) return webFetchStatus
        const webSearchStatus = classifyWebSearchResult(result)
        if (webSearchStatus) return webSearchStatus
      }
      if (readPathNotFoundRuntimeToolError(result.output)) {
        return 'failed_retryable'
      }
      if (!result.recoveryPolicy && hasTypedRuntimeRecoveryOutput(result.output)) {
        return 'failed_retryable'
      }
      return classifyRuntimeRecoveryPolicy(result.recoveryPolicy, 'failed_terminal')
  }
}

export function projectToolResultForModel(
  input: ToolResultTaxonomyProjectionInput,
): ToolResultTaxonomyProjection {
  return projectTool(input)
}

export function projectToolResultForUser(
  input: ToolResultTaxonomyProjectionInput,
): ToolResultTaxonomyProjection {
  return projectTool(input)
}

export function findUnsafeToolResultProjectionKeys(
  value: unknown,
  unsafeKeys: readonly string[] = DEFAULT_UNSAFE_TOOL_RESULT_PROJECTION_KEYS,
): string[] {
  const unsafe = new Set(unsafeKeys)
  const found = new Set<string>()
  visitProjectionKeys(value, unsafe, found)
  return [...found].sort()
}

export function assertNoUnsafeToolResultProjectionKeys(
  value: unknown,
  unsafeKeys: readonly string[] = DEFAULT_UNSAFE_TOOL_RESULT_PROJECTION_KEYS,
): void {
  const found = findUnsafeToolResultProjectionKeys(value, unsafeKeys)
  if (found.length > 0) {
    throw new Error(`Unsafe ToolResult projection keys: ${found.join(', ')}`)
  }
}

function projectTool(input: ToolResultTaxonomyProjectionInput): ToolResultTaxonomyProjection {
  if (input.kind === 'synthetic') {
    return withoutUndefined({
      schemaVersion: TOOL_RESULT_TAXONOMY_SCHEMA_VERSION,
      ok: input.ok ?? input.status === 'completed',
      status: input.status,
      source: input.source ?? 'synthetic',
      toolName: input.toolName,
      sourceStatus: input.sourceStatus,
      executed: input.executed ?? false,
      retryable: input.retryable ?? input.status === 'failed_retryable',
      userActionRequired: input.userActionRequired ?? userActionRequiredForStatus(input.status),
      reason: {
        code: input.reasonCode,
        title: titleForStatus(input.status),
        safeSummary: input.safeSummary ?? safeSummaryForStatus(input.status),
      },
      nextAction: nextActionForStatus(input.status, input.nextAllowedActions),
    })
  }

  if (input.kind === 'harness') {
    const status = classifyHarnessToolResult(input.result)
    const nonRetryableStatus = status === 'completed'
      || status === 'blocked'
      || status === 'unavailable'
      || status === 'failed_terminal'
      || status === 'partial'
      || status === 'interrupted'
    return withoutUndefined({
      schemaVersion: TOOL_RESULT_TAXONOMY_SCHEMA_VERSION,
      ok: status === 'completed',
      status,
      source: input.source ?? input.result.source,
      sourceStatus: input.result.sourceStatus ?? input.result.status,
      executed: input.result.executed,
      retryable: nonRetryableStatus ? false : input.result.retryable,
      userActionRequired: input.result.userActionRequired,
      reason: reasonForRecoveryPolicy(input.result.recoveryPolicy, status),
      nextAction: nextActionForStatus(status, undefined, input.result.recoveryPolicy),
    })
  }

  const status = classifyRuntimeCapabilityResult(input.result)
  const nonRetryableStatus = status === 'completed'
    || status === 'blocked'
    || status === 'unavailable'
    || status === 'failed_terminal'
    || status === 'partial'
    || status === 'interrupted'
  const retryable = nonRetryableStatus
    ? false
    : status === 'failed_retryable'
      ? true
      : input.result.capabilityName === 'web_fetch'
        ? false
        : isCorrectableCommandPermissionRequest(input.result)
          ? true
          : input.result.recoveryPolicy?.retryable ?? input.harnessResult?.retryable ?? false
  return withoutUndefined({
    schemaVersion: TOOL_RESULT_TAXONOMY_SCHEMA_VERSION,
    ok: status === 'completed',
    status,
    source: input.source ?? 'runtime-capability',
    capabilityName: input.result.capabilityName,
    sourceStatus: input.result.status,
    executed: input.harnessResult?.executed,
    retryable,
    userActionRequired: input.harnessResult?.userActionRequired ?? userActionRequiredForStatus(status),
    reason: reasonForRuntimeCapabilityResult(input.result, status),
    runtimeDecision: input.result.runtimeDecision,
    nextAction: nextActionForStatus(status, undefined, input.result.recoveryPolicy),
  })
}

function harnessStatusFallback(
  status: RuntimeHarnessToolResultStatus,
  retryable: boolean,
): ToolResultTaxonomyStatus {
  switch (status) {
    case 'success':
      return 'completed'
    case 'denied':
      return 'blocked'
    case 'stale':
      return 'stale'
    case 'unavailable':
      return 'unavailable'
    case 'needs_user':
      return 'blocked'
    case 'needs_observation':
      return 'requires_observation'
    case 'interrupted':
      return 'interrupted'
    case 'partial':
      return 'partial'
    case 'failed':
      return retryable ? 'failed_retryable' : 'failed_terminal'
  }
}

function reasonForRecoveryPolicy(
  policy: RuntimeRecoveryPolicy | null | undefined,
  status: ToolResultTaxonomyStatus,
): ToolResultTaxonomyReason | undefined {
  if (!policy && status === 'completed') return undefined
  const editArgumentError = policy?.kind === 'text_match_not_found'
    || policy?.kind === 'text_multiple_matches'
    || policy?.kind === 'text_no_change'
  return {
    code: policy?.code,
    kind: policy?.kind,
    title: editArgumentError ? policy.title : titleForStatus(status),
    safeSummary: editArgumentError ? policy.summary : safeSummaryForStatus(status),
  }
}

function reasonForRuntimeCapabilityResult(
  result: RuntimeCapabilityExecutionResult,
  status: ToolResultTaxonomyStatus,
): ToolResultTaxonomyReason | undefined {
  const ordinaryToolError = readPathNotFoundRuntimeToolError(result.output)
  const base: ToolResultTaxonomyReason | undefined = result.recoveryPolicy
    ? reasonForRecoveryPolicy(result.recoveryPolicy, status)
    : ordinaryToolError
      ? {
          code: ordinaryToolError.code,
          title: titleForStatus(status),
          safeSummary: ordinaryToolError.message,
        }
      : reasonForTypedRuntimeRecoveryOutput(result.output, status) ?? reasonForRecoveryPolicy(undefined, status)
  const verificationData = readVerificationCommandData(result)
  const runtimeCommandData = result.capabilityName === 'run_command' ? readWorkspaceCommandData(result) : null
  const workspaceCommandData = readWorkspaceCommandData(result)
  const webFetchData = readWebFetchData(result)
  const webSearchData = readWebSearchData(result)
  const sourceData = verificationData ?? runtimeCommandData ?? workspaceCommandData ?? webFetchData ?? webSearchData
  if (!sourceData) return base
  return {
    code: sourceData.reasonCode ?? base?.code,
    kind: base?.kind,
    title: titleForStatus(status),
    safeSummary: sourceData.message ?? base?.safeSummary ?? safeSummaryForStatus(status),
  }
}

function reasonForTypedRuntimeRecoveryOutput(
  output: unknown,
  status: ToolResultTaxonomyStatus,
): ToolResultTaxonomyReason | undefined {
  if (!hasTypedRuntimeRecoveryOutput(output)) return undefined
  const outputRecord = output as Record<string, unknown>
  const error = isRecord(outputRecord.error) ? outputRecord.error : null
  const recovery = isRecord(outputRecord.recovery) ? outputRecord.recovery : null
  const code = typeof error?.code === 'string'
    ? error.code
    : (typeof recovery?.action === 'string' ? recovery.action : undefined)
  return {
    code,
    kind: 'unknown',
    title: titleForStatus(status),
    safeSummary: safeSummaryForStatus(status),
  }
}

function nextActionForStatus(
  status: ToolResultTaxonomyStatus,
  allowedActions?: string[],
  policy?: RuntimeRecoveryPolicy,
): ToolResultTaxonomyNextAction {
  if (status === 'failed_retryable' && (
    policy?.kind === 'text_match_not_found'
    || policy?.kind === 'text_multiple_matches'
    || policy?.kind === 'text_no_change'
  )) {
    return { kind: 'retry_different_args', instruction: policy.modelInstruction }
  }
  const base = (() => {
    switch (status) {
      case 'completed':
        return {
          kind: 'answer' as const,
          instruction: 'Use the completed tool result and continue the user task.',
        }
      case 'requires_target':
        return {
          kind: 'ask_user' as const,
          instruction: 'Resolve or ask for the intended target before retrying.',
        }
      case 'requires_candidate':
        return {
          kind: 'create_candidate' as const,
          instruction: 'Create a structured candidate for the intended action before retrying.',
        }
      case 'requires_observation':
        return {
          kind: 'observe' as const,
          instruction: 'Refresh the relevant observation before retrying.',
        }
      case 'stale':
        return {
          kind: 'observe' as const,
          instruction: 'Refresh state and reconcile the stale reference before retrying.',
        }
      case 'unavailable':
        return {
          kind: 'stop' as const,
          instruction: 'Do not retry unchanged; explain that the tool is unavailable for this turn.',
        }
      case 'failed_retryable':
        return {
          kind: 'retry_different_args' as const,
          instruction: 'Retry only after changing the arguments or execution conditions.',
        }
      case 'partial':
        return {
          kind: 'stop' as const,
          instruction: 'Stop and report that the action may have partially completed.',
        }
      case 'interrupted':
        return {
          kind: 'stop' as const,
          instruction: 'Stop and report that the tool call was interrupted before a complete result.',
        }
      case 'blocked':
      case 'failed_terminal':
        return {
          kind: 'stop' as const,
          instruction: 'Do not retry unchanged; report the blocked or terminal failure state.',
        }
    }
  })()
  return allowedActions?.length
    ? { ...base, allowedActions }
    : base
}

function titleForStatus(status: ToolResultTaxonomyStatus): string {
  switch (status) {
    case 'completed':
      return 'Tool completed'
    case 'blocked':
      return 'Tool blocked'
    case 'unavailable':
      return 'Tool unavailable'
    case 'requires_target':
      return 'Target required'
    case 'requires_candidate':
      return 'Candidate required'
    case 'requires_observation':
      return 'Observation required'
    case 'stale':
      return 'State is stale'
    case 'failed_retryable':
      return 'Retryable tool failure'
    case 'failed_terminal':
      return 'Terminal tool failure'
    case 'partial':
      return 'Partial tool result'
    case 'interrupted':
      return 'Interrupted tool result'
  }
}

function safeSummaryForStatus(status: ToolResultTaxonomyStatus): string {
  switch (status) {
    case 'completed':
      return 'The tool completed successfully.'
    case 'blocked':
      return 'The host blocked the tool call.'
    case 'unavailable':
      return 'The requested tool is unavailable in the current turn.'
    case 'requires_target':
      return 'The tool call needs a trusted target before it can run.'
    case 'requires_candidate':
      return 'The tool call needs a structured action candidate before it can run.'
    case 'requires_observation':
      return 'The tool call needs a fresh observation before it can run.'
    case 'stale':
      return 'The tool call used stale state and needs a refreshed reference.'
    case 'failed_retryable':
      return 'The tool failed, but a changed retry may be possible.'
    case 'failed_terminal':
      return 'The tool failed and should not be retried unchanged.'
    case 'partial':
      return 'The tool may have partially completed and requires reconciliation.'
    case 'interrupted':
      return 'The tool call ended before a complete result was available.'
  }
}

function userActionRequiredForStatus(status: ToolResultTaxonomyStatus): boolean {
  return status === 'blocked'
    || status === 'requires_target'
    || status === 'failed_terminal'
    || status === 'partial'
    || status === 'interrupted'
}

function hasTypedRuntimeRecoveryOutput(value: unknown): boolean {
  return isRecord(value) && isRecord(value.recovery)
}

function readPathNotFoundRuntimeToolError(value: unknown): { code: 'path_not_found', message: string } | null {
  if (!isRecord(value) || !isRecord(value.error)) return null
  const code = typeof value.error.code === 'string' ? value.error.code.trim() : ''
  const message = typeof value.error.message === 'string' ? value.error.message.trim() : ''
  if (code !== 'path_not_found' || !message) return null
  return {
    code,
    message: message.slice(0, 8_192),
  }
}

function classifyVerificationCommandResult(
  result: RuntimeCapabilityExecutionResult,
): ToolResultTaxonomyStatus | null {
  const verificationData = readVerificationCommandData(result)
  if (!verificationData) return null
  if (result.status === 'blocked' || verificationData.status === 'blocked') {
    return 'blocked'
  }
  if (verificationData.status === 'unavailable') {
    return 'unavailable'
  }
  if (verificationData.status === 'timeout') {
    return 'failed_retryable'
  }
  if (verificationData.status === 'failed') {
    return result.recoveryPolicy?.retryable ? 'failed_retryable' : 'failed_terminal'
  }
  return null
}

function isCorrectableCommandPermissionRequest(result: RuntimeCapabilityExecutionResult): boolean {
  const data = readWorkspaceCommandData(result)
  return result.capabilityName === 'run_command' && result.status === 'failed'
    && result.runtimeDecision?.outcome !== 'blocked' && data?.status === 'unavailable'
    && data.reasonCode === 'hbs_command_approval_policy_mismatch'
}

function classifyRuntimeCommandResult(
  result: RuntimeCapabilityExecutionResult,
): ToolResultTaxonomyStatus | null {
  if (result.capabilityName !== 'run_command') return null
  const data = readWorkspaceCommandData(result)
  if (!data) return null
  if (result.status === 'blocked' || data.status === 'blocked') {
    return 'blocked'
  }
  if (data.status === 'timeout' || data.status === 'timed_out') {
    return 'failed_retryable'
  }
  if (data.status === 'failed') {
    return result.recoveryPolicy?.retryable ? 'failed_retryable' : 'failed_terminal'
  }
  return null
}

function classifyWorkspaceCommandResult(
  result: RuntimeCapabilityExecutionResult,
): ToolResultTaxonomyStatus | null {
  const data = readWorkspaceCommandData(result)
  if (!data) return null
  if (result.status === 'blocked' || data.status === 'blocked') {
    return 'blocked'
  }
  if (data.status === 'unavailable') {
    return 'unavailable'
  }
  if (data.status === 'timeout' || data.status === 'timed_out') {
    return 'failed_retryable'
  }
  if (data.status === 'failed') {
    return result.recoveryPolicy?.retryable ? 'failed_retryable' : 'failed_terminal'
  }
  return null
}

function classifyWebFetchResult(
  result: RuntimeCapabilityExecutionResult,
): ToolResultTaxonomyStatus | null {
  const data = readWebFetchData(result)
  if (!data) return null
  if (result.status === 'blocked' || data.status === 'blocked') {
    return 'blocked'
  }
  if (data.status === 'unavailable') {
    return 'unavailable'
  }
  if (data.status === 'timeout') {
    return 'failed_retryable'
  }
  if (data.status === 'failed') {
    if (data.reasonCode === 'web_fetch_no_readable_content') return 'requires_observation'
    if (data.reasonCode && ['web_fetch_cursor_invalid', 'web_fetch_snapshot_unavailable', 'web_fetch_snapshot_url_mismatch'].includes(data.reasonCode)) {
      return 'failed_retryable'
    }
    return (data.retryable ?? result.recoveryPolicy?.retryable) ? 'failed_retryable' : 'failed_terminal'
  }
  return null
}

function classifyWebSearchResult(
  result: RuntimeCapabilityExecutionResult,
): ToolResultTaxonomyStatus | null {
  const data = readWebSearchData(result)
  if (!data) return null
  if (result.status === 'blocked' || data.status === 'blocked') {
    return 'blocked'
  }
  if (data.status === 'disabled') {
    return 'unavailable'
  }
  if (data.status === 'failed') {
    return result.recoveryPolicy?.retryable ? 'failed_retryable' : 'failed_terminal'
  }
  return null
}

function readVerificationCommandData(result: RuntimeCapabilityExecutionResult): {
  status?: string
  reasonCode?: string
  message?: string
} | null {
  if (result.capabilityName !== 'run_verification_command') return null
  if (!isRecord(result.output)) return null
  if (result.output.toolName !== 'run_verification_command') return null
  const data = isRecord(result.output.data) ? result.output.data : null
  if (!data) return null
  return withoutUndefined({
    status: typeof data.status === 'string' ? data.status : undefined,
    reasonCode: typeof data.reasonCode === 'string' ? data.reasonCode : undefined,
    message: typeof data.message === 'string' && data.message.trim().length > 0
      ? data.message
      : undefined,
  })
}

function readWebFetchData(result: RuntimeCapabilityExecutionResult): {
  status?: string
  reasonCode?: string
  message?: string
  retryable?: boolean
} | null {
  if (result.capabilityName !== 'web_fetch') return null
  if (!isRecord(result.output)) return null
  if (result.output.toolName !== 'web_fetch') return null
  const data = isRecord(result.output.data) ? result.output.data : null
  if (!data) return null
  return withoutUndefined({
    status: typeof data.status === 'string' ? data.status : undefined,
    reasonCode: typeof data.reasonCode === 'string' ? data.reasonCode : undefined,
    retryable: typeof data.retryable === 'boolean' ? data.retryable : undefined,
    message: typeof data.message === 'string' && data.message.trim().length > 0
      ? data.message
      : undefined,
  })
}

function readWebSearchData(result: RuntimeCapabilityExecutionResult): {
  status?: string
  reasonCode?: string
  message?: string
} | null {
  if (result.capabilityName !== 'web_search') return null
  if (!isRecord(result.output)) return null
  if (result.output.toolName !== 'web_search') return null
  const data = isRecord(result.output.data) ? result.output.data : null
  if (!data) return null
  return withoutUndefined({
    status: typeof data.status === 'string' ? data.status : undefined,
    reasonCode: typeof data.reasonCode === 'string' ? data.reasonCode : undefined,
    message: typeof data.safeSummary === 'string' && data.safeSummary.trim().length > 0
      ? data.safeSummary
      : undefined,
  })
}

function readWorkspaceCommandData(result: RuntimeCapabilityExecutionResult): {
  status?: string
  reasonCode?: string
  message?: string
} | null {
  const isWorkspaceCommand = result.capabilityName === 'run_workspace_command'
  const isRuntimeCommand = result.capabilityName === 'run_command'
  if (!isWorkspaceCommand && !isRuntimeCommand) return null
  if (!isRecord(result.output)) return null
  if (
    (isWorkspaceCommand && result.output.toolName !== 'run_workspace_command')
    || (isRuntimeCommand && result.output.toolName !== 'run_command')
  ) return null
  const data = isRecord(result.output.data) ? result.output.data : null
  if (!data) return null
  return withoutUndefined({
    status: typeof data.status === 'string' ? data.status : undefined,
    reasonCode: typeof data.reasonCode === 'string' ? data.reasonCode : undefined,
    message: typeof data.message === 'string' && data.message.trim().length > 0
      ? data.message
      : undefined,
  })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function visitProjectionKeys(
  value: unknown,
  unsafeKeys: Set<string>,
  found: Set<string>,
): void {
  if (!value || typeof value !== 'object') return
  if (Array.isArray(value)) {
    for (const item of value) {
      visitProjectionKeys(item, unsafeKeys, found)
    }
    return
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (unsafeKeys.has(key)) {
      found.add(key)
    }
    visitProjectionKeys(nested, unsafeKeys, found)
  }
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  const entries = Object.entries(value).filter(([, entryValue]) => entryValue !== undefined)
  return Object.fromEntries(entries) as T
}
