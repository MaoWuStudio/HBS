// SPDX-License-Identifier: MPL-2.0
import type {
  RuntimeCapabilityExecutionResult,
  RuntimeCapabilityExecutionStatus,
} from '@shared/runtime/runtimeCapabilityExecution'
import {
  RUNTIME_ISSUE_EXPLANATION_SCHEMA_VERSION,
  type RuntimeIssueExplanation,
  type RuntimeIssueExplanationInput,
  type RuntimeIssueExplanationSource,
  type RuntimeIssueSuggestedAction,
  type RuntimeIssueSuggestedActionKind,
} from '@shared/runtime/runtimeIssueExplanation'
import {
  RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON_CODE,
  RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_TITLE,
  RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_USER_MESSAGE,
} from '@shared/commands/runtimeCommandPolicyRootRecovery'
import { classifyHbsCommandApprovalFailure } from '@shared/commands/commandApprovalFailure'

type RuntimeIssueFamily =
  | 'surface_not_exposed'
  | 'structured_domain_required'
  | 'evidence_insufficient'
  | 'source_conflict_or_stale'
  | 'stale'
  | 'drift'
  | 'tool_surface'
  | 'tool_metadata'
  | 'background_task'
  | 'timeout'
  | 'command_policy_root_changed'
  | 'command_approval_reviewer_unavailable'
  | 'command_policy_blocked'
  | 'command_unavailable'
  | 'command_failed_terminal'
  | 'execution_failed'
  | 'generic'

const SAFE_REASON_CODE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,160}$/i
const SAFE_DEBUG_REF_PATTERN = /^[a-z][a-z0-9._-]{0,96}:[a-z0-9][a-z0-9._:-]{0,180}$/i

const RAW_LEAK_PATTERN = /(token|bearer|secret|password|stdout|stderr|raw|payload|https?:\/\/|[A-Za-z]:\\|\\\\|\/[^/\s]+\/)/i

function normalizeString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function normalizeReasonCode(value: unknown): string | undefined {
  const text = normalizeString(value)
  return text && SAFE_REASON_CODE_PATTERN.test(text) && !RAW_LEAK_PATTERN.test(text)
    ? text
    : undefined
}

function normalizeStatus(value: unknown): RuntimeCapabilityExecutionStatus | string | undefined {
  const text = normalizeString(value)
  return text && SAFE_REASON_CODE_PATTERN.test(text) ? text : undefined
}

function normalizeDebugRefs(value: readonly unknown[] | undefined): string[] {
  if (!value?.length) return []
  const refs: string[] = []
  for (const item of value) {
    const ref = normalizeString(item)
    if (!ref || refs.includes(ref)) continue
    if (!SAFE_DEBUG_REF_PATTERN.test(ref)) continue
    if (RAW_LEAK_PATTERN.test(ref)) continue
    refs.push(ref)
  }
  return refs.slice(0, 8)
}

function hasAny(haystack: string, needles: readonly string[]): boolean {
  return needles.some((needle) => haystack.includes(needle))
}

function isCommandPolicyBlockedReason(
  _text: string,
  status: string,
  source: RuntimeIssueExplanationSource | 'generic',
): boolean {
  return status === 'blocked' && source === 'command'
}

function isCommandUnavailableReason(text: string): boolean {
  return hasAny(text, [
    'runtime_command_spawn_unavailable',
    'runtime_command_execution_supervisor_unavailable',
    'runtime_command_infrastructure_unavailable',
  ])
}

function isCommandTerminalFailureReason(_text: string, source: RuntimeIssueExplanationSource | 'generic'): boolean {
  return source === 'command'
}

function detectIssueFamily(input: RuntimeIssueExplanationInput): RuntimeIssueFamily {
  const reasonCode = normalizeReasonCode(input.reasonCode)
    ?? normalizeReasonCode(input.recoveryPolicy?.code)
    ?? normalizeReasonCode(input.recoveryPolicy?.kind)
    ?? ''
  const status = normalizeStatus(input.status) ?? ''
  const source = input.source ?? 'generic'
  const recoveryKind = normalizeReasonCode(input.recoveryPolicy?.kind) ?? ''
  const recoveryScope = normalizeReasonCode(input.recoveryPolicy?.scope) ?? ''
  const text = `${source} ${status} ${reasonCode} ${recoveryKind} ${recoveryScope}`.toLowerCase()

  if (reasonCode === RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_REASON_CODE) {
    return 'command_policy_root_changed'
  }
  if (classifyHbsCommandApprovalFailure(reasonCode) === 'reviewer_unavailable') {
    return 'command_approval_reviewer_unavailable'
  }

  if (hasAny(text, [
    'structured_domain_required',
    'domain_api_required',
    'domain_tool_required',
    'plan_write_surface_required',
    'plan_write_tool_missing',
    'plan_json_direct_write_blocked',
    'structured_state_requires_domain',
    'internal_json_write_blocked',
  ]) || source === 'structured_domain') {
    return 'structured_domain_required'
  }
  if (hasAny(text, [
    'surface_not_exposed',
    'tool_surface_not_exposed',
    'capability_not_visible',
    'tool_not_visible',
    'write_surface_missing',
    'write_tool_missing',
    'profile_tool_not_mounted',
  ])) {
    return 'surface_not_exposed'
  }
  if (hasAny(text, [
    'evidence_insufficient',
    'insufficient_evidence',
    'read_coverage_missing',
    'read_coverage_partial',
    'observation_missing',
    'observation_required',
    'false_readback',
    'ungrounded_document_summary',
  ]) || source === 'evidence') {
    return 'evidence_insufficient'
  }
  if (hasAny(text, [
    'source_conflict',
    'source_conflict_or_stale',
    'source_priority_conflict',
    'source_provenance_conflict',
    'source_stale',
    'historical_draft_conflict',
    'current_contract_conflict',
  ]) || source === 'source_provenance') {
    return 'source_conflict_or_stale'
  }
  if (hasAny(text, ['stale', 'revision_mismatch', 'current_proof_untrusted', 'old_revision'])
    || source === 'stale') {
    return 'stale'
  }
  if (hasAny(text, ['drift', 'binding_mismatch', 'schema_mismatch', 'provenance_mismatch', 'conflicted'])
    || source === 'drift') {
    return 'drift'
  }
  if (hasAny(text, ['tool_not_available', 'tool_not_allowed', 'surface_mismatch', 'unsupported', 'handler_missing', 'not_executable'])
    || status === 'unsupported'
    || source === 'surface') {
    return 'tool_surface'
  }
  if (hasAny(text, ['legacy_fallback', 'invalid_action_kind', 'invalid_declaration', 'coverage_', 'metadata_'])
    || source === 'coverage') {
    return 'tool_metadata'
  }
  if (hasAny(text, ['background', 'task_pending', 'pending', 'stalled', 'interactive_stall'])
    || source === 'background_task') {
    return 'background_task'
  }
  if (hasAny(text, ['timeout', 'timed_out', 'rate_limited', 'quota_exceeded'])) {
    return 'timeout'
  }
  if (isCommandPolicyBlockedReason(text, status, source)) {
    return 'command_policy_blocked'
  }
  if (isCommandUnavailableReason(text)) {
    return 'command_unavailable'
  }
  if (isCommandTerminalFailureReason(text, source) && status === 'failed') {
    return 'command_failed_terminal'
  }
  if (hasAny(text, ['failed', 'provider_error', 'command_blocked', 'command_output_limit', 'execution_error'])
    || status === 'failed'
    || source === 'command') {
    return 'execution_failed'
  }
  return 'generic'
}

function action(kind: RuntimeIssueSuggestedActionKind, label: string): RuntimeIssueSuggestedAction {
  return { kind, label }
}

function buildExplanationForFamily(
  family: RuntimeIssueFamily,
  debugRefs: string[],
): RuntimeIssueExplanation {
  switch (family) {
    case 'surface_not_exposed':
      return createExplanation({
        issueKey: 'runtime_issue.surface_not_exposed',
        severity: 'blocked',
        title: 'This capability is not exposed to the current tool surface',
        message: 'The runtime can only use tools that are mounted for this workflow. This request needs a different tool surface or a safe preview instead.',
        suggestedActions: [
          action('check_tool_settings', 'Check which tools are available'),
          action('review_changes', 'Prepare a preview without executing it'),
        ],
        canRetry: true,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
    case 'structured_domain_required':
      return createExplanation({
        issueKey: 'runtime_issue.structured_domain_required',
        severity: 'blocked',
        title: 'This structured object needs its own edit tool',
        message: 'The runtime stopped because this state should be changed through a dedicated domain tool, not by editing its internal storage file directly.',
        suggestedActions: [
          action('check_tool_settings', 'Check for the required domain write tool'),
          action('review_changes', 'Prepare the intended structured change'),
        ],
        canRetry: true,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
    case 'evidence_insufficient':
      return createExplanation({
        issueKey: 'runtime_issue.evidence_insufficient',
        severity: 'blocked',
        title: 'There is not enough read evidence yet',
        message: 'The runtime does not have enough observed coverage to make this claim or proceed safely.',
        suggestedActions: [
          action('refresh', 'Read the required sources first'),
          action('open_debug_details', 'Open the evidence details'),
        ],
        canRetry: true,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
    case 'source_conflict_or_stale':
      return createExplanation({
        issueKey: 'runtime_issue.source_conflict_or_stale',
        severity: 'blocked',
        title: 'The available sources are stale or conflict',
        message: 'The runtime stopped because the current evidence does not clearly identify one authoritative source.',
        suggestedActions: [
          action('review_changes', 'Review the source priority'),
          action('refresh', 'Refresh the current evidence'),
        ],
        canRetry: true,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
    case 'stale':
      return createExplanation({
        issueKey: 'runtime_issue.stale',
        severity: 'blocked',
        title: 'The target state is out of date',
        message: 'The runtime stopped because the observed state no longer matches the state used to prepare this action.',
        suggestedActions: [
          action('refresh', 'Refresh the current state'),
          action('retry', 'Retry after refreshing'),
        ],
        canRetry: true,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
    case 'drift':
      return createExplanation({
        issueKey: 'runtime_issue.drift',
        severity: 'blocked',
        title: 'The available facts do not agree yet',
        message: 'The runtime found a conflict between the expected design, current code, or observed runtime state, so it stopped before making a change.',
        suggestedActions: [
          action('review_changes', 'Review the conflicting facts'),
          action('refresh', 'Refresh the evidence and try again'),
        ],
        canRetry: true,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
    case 'tool_surface':
      return createExplanation({
        issueKey: 'runtime_issue.tool_surface',
        severity: 'blocked',
        title: 'This tool is not available in the current mode',
        message: 'The requested tool is not visible or executable for the current workflow mode.',
        suggestedActions: [
          action('switch_mode', 'Switch to a mode that can use this tool'),
          action('check_tool_settings', 'Check tool settings'),
        ],
        canRetry: true,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
    case 'tool_metadata':
      return createExplanation({
        issueKey: 'runtime_issue.tool_metadata',
        severity: 'blocked',
        title: 'The tool metadata needs review',
        message: 'The runtime could not treat this tool as safely classified, so it did not use it as an automatic low-risk action.',
        suggestedActions: [
          action('check_tool_settings', 'Check the tool metadata'),
          action('open_debug_details', 'Open technical details'),
        ],
        canRetry: false,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
    case 'background_task':
      return createExplanation({
        issueKey: 'runtime_issue.background_task',
        severity: 'waiting',
        title: 'A background task is still running',
        message: 'The runtime is waiting for a background task to finish or reach its safety timeout.',
        suggestedActions: [
          action('wait', 'Wait for the task to finish'),
          action('stop_task', 'Stop the task if it is no longer needed'),
        ],
        canRetry: false,
        needsUserDecision: false,
        needsWait: true,
        debugRefs,
      })
    case 'timeout':
      return createExplanation({
        issueKey: 'runtime_issue.timeout',
        severity: 'failed',
        title: 'The operation timed out',
        message: 'The runtime stopped this operation after it exceeded its time budget.',
        suggestedActions: [
          action('retry', 'Retry with a smaller or clearer scope'),
          action('open_debug_details', 'Open technical details'),
        ],
        canRetry: true,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
    case 'command_policy_root_changed':
      return createExplanation({
        issueKey: 'runtime_issue.command_policy_root_changed',
        severity: 'failed',
        title: RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_TITLE,
        message: RUNTIME_SANDBOX_POLICY_ROOT_AUTHORITY_CHANGED_USER_MESSAGE,
        suggestedActions: [
          action('refresh', 'Refresh the workspace and sandbox root state'),
          action('open_debug_details', 'Open technical details'),
        ],
        canRetry: false,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
    case 'command_approval_reviewer_unavailable':
      return createExplanation({
        issueKey: 'runtime_issue.command_approval_reviewer_unavailable',
        severity: 'failed',
        title: 'The independent approval Reviewer is unavailable',
        message: 'The Reviewer did not return an approval decision, so the command did not run and was blocked fail-closed. This is not a user denial or a completed Reviewer risk denial.',
        suggestedActions: [
          action('check_tool_settings', 'Check the Reviewer provider setup'),
          action('open_debug_details', 'Open the preserved failure details'),
        ],
        canRetry: false,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
    case 'command_policy_blocked':
      return createExplanation({
        issueKey: 'runtime_issue.command_policy_blocked',
        severity: 'blocked',
        title: 'The command surface blocked this request',
        message: 'The command did not run because it is outside the current narrow command surface. Do not retry it unchanged; use an allowed observation or verification template instead.',
        suggestedActions: [
          action('review_changes', 'Use an allowed command surface action'),
          action('open_debug_details', 'Open technical details'),
        ],
        canRetry: false,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
    case 'command_unavailable':
      return createExplanation({
        issueKey: 'runtime_issue.command_unavailable',
        severity: 'failed',
        title: 'The command dependency is unavailable',
        message: 'The runtime could not use the trusted command dependency for this turn. Do not retry unchanged; report the unavailable dependency or choose a non-command observation.',
        suggestedActions: [
          action('check_tool_settings', 'Check the trusted command setup'),
          action('open_debug_details', 'Open technical details'),
        ],
        canRetry: false,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
    case 'command_failed_terminal':
      return createExplanation({
        issueKey: 'runtime_issue.command_failed_terminal',
        severity: 'failed',
        title: 'The command returned a terminal result',
        message: 'The command ran through the narrow command surface but did not pass. Do not retry in a loop; explain the failed check and continue only after the underlying issue changes.',
        suggestedActions: [
          action('review_changes', 'Review the failed check result'),
          action('open_debug_details', 'Open technical details'),
        ],
        canRetry: false,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
    case 'execution_failed':
      return createExplanation({
        issueKey: 'runtime_issue.execution_failed',
        severity: 'failed',
        title: 'The operation failed',
        message: 'The runtime received a failure signal from the operation and stopped instead of continuing blindly.',
        suggestedActions: [
          action('retry', 'Retry after checking the failure'),
          action('open_debug_details', 'Open technical details'),
        ],
        canRetry: true,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
    case 'generic':
    default:
      return createExplanation({
        issueKey: 'runtime_issue.generic',
        severity: 'info',
        title: 'The runtime needs attention',
        message: 'The runtime has a structured status for this step, but it does not yet have a specific user-facing explanation.',
        suggestedActions: [
          action('open_debug_details', 'Open technical details'),
          action('retry', 'Retry if the state has changed'),
        ],
        canRetry: true,
        needsUserDecision: false,
        needsWait: false,
        debugRefs,
      })
  }
}

function createExplanation(input: Omit<RuntimeIssueExplanation, 'schemaVersion' | 'source'>): RuntimeIssueExplanation {
  return {
    schemaVersion: RUNTIME_ISSUE_EXPLANATION_SCHEMA_VERSION,
    source: 'runtime-issue-explanation',
    ...input,
  }
}

export function explainRuntimeIssue(input: RuntimeIssueExplanationInput): RuntimeIssueExplanation {
  const debugRefs = normalizeDebugRefs(input.debugRefs)
  return buildExplanationForFamily(detectIssueFamily(input), debugRefs)
}

export function explainRuntimeIssues(
  inputs: readonly RuntimeIssueExplanationInput[],
): RuntimeIssueExplanation[] {
  return inputs.map(explainRuntimeIssue)
}

function inferIssueSourceFromCapabilityResult(
  result: Pick<RuntimeCapabilityExecutionResult, 'status' | 'recoveryPolicy'>,
): RuntimeIssueExplanationSource {
  const status = result.status
  const recoveryCode = normalizeReasonCode(result.recoveryPolicy?.code) ?? ''
  const recoveryKind = normalizeReasonCode(result.recoveryPolicy?.kind) ?? ''
  const text = `${status} ${recoveryCode} ${recoveryKind}`.toLowerCase()
  if (hasAny(text, ['stale', 'revision_mismatch', 'checkpoint_conflict', 'workspace_save_conflict'])) return 'stale'
  if (hasAny(text, ['drift', 'binding_mismatch', 'schema_mismatch', 'provenance_mismatch'])) return 'drift'
  if (hasAny(text, ['coverage', 'metadata', 'invalid_action_kind', 'legacy_fallback'])) return 'coverage'
  if (hasAny(text, ['background', 'interactive_stall', 'stalled'])) return 'background_task'
  if (hasAny(text, ['command_', 'timeout', 'output_limit'])) return 'command'
  return 'generic'
}

export function createRuntimeIssueExplanationForCapabilityResult(
  result: Pick<
    RuntimeCapabilityExecutionResult,
    'ok' | 'status' | 'capabilityName' | 'recoveryPolicy' | 'issueExplanation'
  >,
): RuntimeIssueExplanation | undefined {
  if (result.issueExplanation) return result.issueExplanation
  if (result.ok && result.status === 'completed') return undefined
  const explanation = explainRuntimeIssue({
    status: result.status,
    reasonCode: result.recoveryPolicy?.code ?? result.recoveryPolicy?.kind,
    capabilityName: result.capabilityName,
    recoveryPolicy: result.recoveryPolicy,
    source: inferIssueSourceFromCapabilityResult(result),
  })
  if (result.recoveryPolicy?.retryable !== false || explanation.canRetry === false) {
    return explanation
  }
  return {
    ...explanation,
    canRetry: false,
    suggestedActions: explanation.suggestedActions.filter((action) => action.kind !== 'retry'),
  }
}

export function attachRuntimeIssueExplanationToCapabilityResult<T extends RuntimeCapabilityExecutionResult>(
  result: T,
): T {
  const issueExplanation = createRuntimeIssueExplanationForCapabilityResult(result)
  if (!issueExplanation || result.issueExplanation === issueExplanation) return result
  return {
    ...result,
    issueExplanation,
  }
}
