// SPDX-License-Identifier: MPL-2.0
import type { BrowserWorkbenchActionResult } from '@shared/browser/browserWorkbench'
import type { RuntimeCapabilityExecutionResult } from '@shared/runtime/runtimeCapabilityExecution'
import type { RuntimeIssueExplanation } from '@shared/runtime/runtimeIssueExplanation'
import { readMcpDiagnosticState } from '@shared/extensions/mcp'
import type { RuntimeRecoveryPolicy, RuntimeRecoveryPolicyKind } from '@shared/runtime/recoveryPolicy'
import { parseRuntimeCapabilityCommandExecutionProjection } from '@shared/commands/runtimeCommandExecutionEventFacts'
import { RUNTIME_HARNESS_TOOL_RESULT_STATUSES } from '@shared/runtime/runtimeHarnessToolResult'
import type {
  RuntimeHarnessSideEffectState,
  RuntimeHarnessToolResult,
  RuntimeHarnessToolResultActualState,
  RuntimeHarnessToolResultSource,
  RuntimeHarnessToolResultStatus,
} from '@shared/runtime/runtimeHarnessToolResult'

export interface CreateRuntimeHarnessToolResultInput {
  id?: string
  hostToolIntentRef: string
  hostToolIntentAliases?: string[]
  status: RuntimeHarnessToolResultStatus
  executed: boolean
  payload?: unknown
  error?: string
  recoveryPolicy?: RuntimeRecoveryPolicy
  issueExplanation?: RuntimeIssueExplanation
  actualState?: RuntimeHarnessToolResultActualState
  source?: RuntimeHarnessToolResultSource
  sourceStatus?: string
  idempotencyKey?: string
  retryable?: boolean
  userActionRequired?: boolean
}

export function isRuntimeHarnessToolResultStatus(value: unknown): value is RuntimeHarnessToolResultStatus {
  return typeof value === 'string'
    && (RUNTIME_HARNESS_TOOL_RESULT_STATUSES as readonly string[]).includes(value)
}

export function defaultRetryableForRuntimeHarnessStatus(status: RuntimeHarnessToolResultStatus): boolean {
  return status === 'failed'
}

export function defaultUserActionRequiredForRuntimeHarnessStatus(status: RuntimeHarnessToolResultStatus): boolean {
  return status === 'needs_user'
    || status === 'interrupted'
    || status === 'partial'
}

export function createRuntimeHarnessToolResult(input: CreateRuntimeHarnessToolResultInput): RuntimeHarnessToolResult {
  const requestedRetryable = input.retryable ?? (
    input.recoveryPolicy
      ? input.recoveryPolicy.retryable && defaultRetryableForRuntimeHarnessStatus(input.status)
      : defaultRetryableForRuntimeHarnessStatus(input.status)
  )
  const retryable = input.issueExplanation?.canRetry === false ? false : requestedRetryable
  return withoutUndefined({
    id: input.id ?? `runtime-tool-result:${input.hostToolIntentRef}`,
    hostToolIntentRef: input.hostToolIntentRef,
    hostToolIntentAliases: normalizeStringList(input.hostToolIntentAliases),
    status: input.status,
    executed: input.executed,
    retryable,
    userActionRequired: input.userActionRequired ?? defaultUserActionRequiredForRuntimeHarnessStatus(input.status),
    payload: input.payload,
    error: input.error,
    recoveryPolicy: input.recoveryPolicy,
    issueExplanation: input.issueExplanation,
    actualState: input.actualState,
    source: input.source ?? 'unknown',
    sourceStatus: input.sourceStatus,
    idempotencyKey: input.idempotencyKey,
  })
}

export function createSyntheticRuntimeHarnessToolResult(input: {
  hostToolIntentRef: string
  reason: string
  id?: string
  status?: Extract<RuntimeHarnessToolResultStatus, 'interrupted' | 'partial' | 'failed'>
  sideEffectState?: RuntimeHarnessSideEffectState
  idempotencyKey?: string
}): RuntimeHarnessToolResult {
  const status = input.status ?? (input.sideEffectState === 'partial' || input.sideEffectState === 'unknown' ? 'partial' : 'interrupted')
  return createRuntimeHarnessToolResult({
    id: input.id ?? `synthetic-tool-result:${input.hostToolIntentRef}`,
    hostToolIntentRef: input.hostToolIntentRef,
    status,
    executed: input.sideEffectState === 'partial' || input.sideEffectState === 'unknown',
    retryable: false,
    userActionRequired: true,
    error: input.reason,
    source: 'synthetic',
    idempotencyKey: input.idempotencyKey,
  })
}

export function runtimeHarnessStatusFromRecoveryPolicy(
  policy: RuntimeRecoveryPolicy | null | undefined,
  fallback: RuntimeHarnessToolResultStatus = 'failed',
): RuntimeHarnessToolResultStatus {
  if (!policy) return fallback
  // Same split as the tool-result taxonomy: only a capability that genuinely
  // cannot be invoked this turn is `unavailable`. A precondition the model can
  // fix stays a failure, so it corrects the call instead of abandoning the tool.
  if (policy.kind === 'tool_precondition_failed') {
    return CAPABILITY_NOT_INVOCABLE_REASON_CODES.has(policy.code) ? 'unavailable' : fallback
  }
  return runtimeHarnessStatusFromRecoveryKind(policy.kind, fallback)
}

const CAPABILITY_NOT_INVOCABLE_REASON_CODES = new Set([
  'capability_not_executable',
  'runtime_host_execution_context_required',
  'runtime_host_execution_context_invalid',
])

export function runtimeHarnessStatusFromRecoveryKind(
  kind: RuntimeRecoveryPolicyKind,
  fallback: RuntimeHarnessToolResultStatus = 'failed',
): RuntimeHarnessToolResultStatus {
  switch (kind) {
    case 'provider_content_blocked':
      return 'denied'
    case 'stale_write_state':
    case 'workspace_save_conflict':
    case 'checkpoint_stale':
    case 'checkpoint_conflict':
    case 'vcr_replay_mismatch':
      return 'stale'
    case 'file_not_found':
    case 'file_window_required':
    case 'workspace_file_observation_required':
      return 'needs_observation'
    case 'tool_precondition_failed':
      return 'unavailable'
    case 'model_unavailable':
      return 'unavailable'
    case 'provider_auth_required':
    case 'model_configuration_invalid':
    case 'provider_quota_exceeded':
      return 'needs_user'
    case 'context_overflow':
    case 'workbench_projection_unavailable':
    case 'provider_rate_limited':
      return 'unavailable'
    case 'provider_network_unstable':
    case 'provider_error':
    case 'command_timeout':
    case 'command_interactive_stall':
    case 'command_output_limit':
    case 'command_failed':
    case 'encoding_corruption':
    case 'text_no_change':
    case 'text_match_not_found':
    case 'text_multiple_matches':
    case 'unknown':
      return fallback
  }
}

export function mapRuntimeCapabilityExecutionResultToHarnessToolResult(
  result: RuntimeCapabilityExecutionResult,
  options: {
    hostToolIntentRef: string
    hostToolIntentAliases?: string[]
    id?: string
    sideEffectState?: RuntimeHarnessSideEffectState
    idempotencyKey?: string
  },
): RuntimeHarnessToolResult {
  const executed = inferRuntimeCapabilityExecuted(result, options.sideEffectState)
  const status = runtimeCapabilityStatusToHarnessStatus(result, {
    executed,
    sideEffectState: options.sideEffectState,
  })
  const output = isRecord(result.output) ? result.output : undefined
  const data = output && isRecord(output.data) ? output.data : output
  const unknownMcpResult = result.dispatch?.target === 'mcp-managed-runtime'
    && readMcpDiagnosticState(data?.diagnostic)?.completion === 'unknown'
    && result.recoveryPolicy?.code !== 'browser_observation_failed'
  return createRuntimeHarnessToolResult({
    id: options.id,
    hostToolIntentRef: requireHostToolIntentRef(options.hostToolIntentRef, 'runtime-capability'),
    hostToolIntentAliases: options.hostToolIntentAliases,
    status: unknownMcpResult ? 'needs_observation' : status,
    ...(unknownMcpResult ? { retryable: false, actualState: { runtimeState: 'mcp_completion_unknown' } } : {}),
    ...(result.capabilityName === 'web_fetch' && typeof data?.retryable === 'boolean' ? { retryable: data.retryable } : {}),
    executed,
    payload: result.output,
    error: result.error,
    recoveryPolicy: result.recoveryPolicy,
    issueExplanation: result.issueExplanation,
    source: 'runtime-capability',
    sourceStatus: result.status,
    idempotencyKey: options.idempotencyKey,
  })
}

export function mapBrowserActionResultToHarnessToolResult(
  result: BrowserWorkbenchActionResult,
  options: { hostToolIntentRef: string, hostToolIntentAliases?: string[], id?: string },
): RuntimeHarnessToolResult {
  const status = browserActionResultStatus(result)
  return createRuntimeHarnessToolResult({
    id: options.id,
    hostToolIntentRef: requireHostToolIntentRef(options.hostToolIntentRef, 'browser-workbench'),
    hostToolIntentAliases: options.hostToolIntentAliases,
    status,
    executed: result.executed,
    payload: result,
    error: result.error ?? undefined,
    source: 'browser-workbench',
    sourceStatus: result.reasonCode ?? (result.ok ? 'completed' : 'failed'),
  })
}

function runtimeCapabilityStatusToHarnessStatus(
  result: RuntimeCapabilityExecutionResult,
  input: { executed: boolean, sideEffectState?: RuntimeHarnessSideEffectState },
): RuntimeHarnessToolResultStatus {
  const nonFinalWorkspaceCommandStatus = runtimeCapabilityNonFinalWorkspaceCommandHarnessStatus(result)
  if (nonFinalWorkspaceCommandStatus) return nonFinalWorkspaceCommandStatus
  if (result.status === 'completed') {
    return result.ok ? 'success' : runtimeHarnessStatusFromRecoveryPolicy(result.recoveryPolicy, 'failed')
  }
  const verificationStatus = runtimeCapabilityVerificationHarnessStatus(result)
  if (verificationStatus) return verificationStatus
  const workspaceCommandStatus = runtimeCapabilityWorkspaceCommandHarnessStatus(result)
  if (workspaceCommandStatus) return workspaceCommandStatus
  const webFetchStatus = runtimeCapabilityWebFetchHarnessStatus(result)
  if (webFetchStatus) return webFetchStatus
  const webSearchStatus = runtimeCapabilityWebSearchHarnessStatus(result)
  if (webSearchStatus) return webSearchStatus
  if (result.status === 'unsupported') return 'unavailable'
  if (result.status === 'blocked') {
    return runtimeHarnessStatusFromRecoveryPolicy(result.recoveryPolicy, 'denied')
  }
  if (input.sideEffectState === 'partial') return 'partial'
  if (input.sideEffectState === 'unknown') return 'interrupted'
  return runtimeHarnessStatusFromRecoveryPolicy(result.recoveryPolicy, input.executed ? 'failed' : 'failed')
}

function runtimeCapabilityNonFinalWorkspaceCommandHarnessStatus(
  result: RuntimeCapabilityExecutionResult,
): RuntimeHarnessToolResultStatus | null {
  const data = readWorkspaceCommandResultData(result)
  return data?.status === 'backgrounded' ? 'partial' : null
}

function runtimeCapabilityVerificationHarnessStatus(
  result: RuntimeCapabilityExecutionResult,
): RuntimeHarnessToolResultStatus | null {
  const data = readVerificationCommandResultData(result)
  if (!data) return null
  if (result.status === 'blocked' || data.status === 'blocked') return 'denied'
  if (data.status === 'unavailable') return 'unavailable'
  if (data.status === 'failed' || data.status === 'timeout' || data.status === 'timed_out') return 'failed'
  return null
}

function runtimeCapabilityWorkspaceCommandHarnessStatus(
  result: RuntimeCapabilityExecutionResult,
): RuntimeHarnessToolResultStatus | null {
  const data = readWorkspaceCommandResultData(result)
  if (!data) return null
  if (result.status === 'blocked' || data.status === 'blocked') return 'denied'
  if (
    data.status === 'unavailable'
    || data.reasonCode === 'runtime_command_spawn_unavailable'
    || data.reasonCode === 'runtime_command_execution_supervisor_unavailable'
  ) return 'unavailable'
  if (data.status === 'failed' || data.status === 'timeout' || data.status === 'timed_out') return 'failed'
  return null
}

function runtimeCapabilityWebFetchHarnessStatus(
  result: RuntimeCapabilityExecutionResult,
): RuntimeHarnessToolResultStatus | null {
  const data = readWebFetchResultData(result)
  if (!data) return null
  if (result.status === 'blocked' || data.status === 'blocked') return 'denied'
  if (data.status === 'unavailable') return 'unavailable'
  if (data.status === 'failed' || data.status === 'timeout') return 'failed'
  return null
}

function runtimeCapabilityWebSearchHarnessStatus(
  result: RuntimeCapabilityExecutionResult,
): RuntimeHarnessToolResultStatus | null {
  const data = readWebSearchResultData(result)
  if (!data) return null
  if (result.status === 'blocked' || data.status === 'blocked') return 'denied'
  if (data.status === 'disabled') return 'unavailable'
  if (data.status === 'failed') return 'failed'
  return null
}

function readVerificationCommandResultData(result: RuntimeCapabilityExecutionResult): {
  status?: string
} | null {
  if (result.capabilityName !== 'run_verification_command') return null
  if (!isRecord(result.output)) return null
  if (result.output.toolName !== 'run_verification_command') return null
  const data = isRecord(result.output.data) ? result.output.data : null
  if (!data) return null
  return {
    status: typeof data.status === 'string' ? data.status : undefined,
  }
}

function readWebFetchResultData(result: RuntimeCapabilityExecutionResult): {
  status?: string
} | null {
  if (result.capabilityName !== 'web_fetch') return null
  if (!isRecord(result.output)) return null
  if (result.output.toolName !== 'web_fetch') return null
  const data = isRecord(result.output.data) ? result.output.data : null
  if (!data) return null
  return {
    status: typeof data.status === 'string' ? data.status : undefined,
  }
}

function readWebSearchResultData(result: RuntimeCapabilityExecutionResult): {
  status?: string
} | null {
  if (result.capabilityName !== 'web_search') return null
  if (!isRecord(result.output)) return null
  if (result.output.toolName !== 'web_search') return null
  const data = isRecord(result.output.data) ? result.output.data : null
  if (!data) return null
  return {
    status: typeof data.status === 'string' ? data.status : undefined,
  }
}

function readWorkspaceCommandResultData(result: RuntimeCapabilityExecutionResult): {
  status?: string
  reasonCode?: string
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
  const commandExecution = isRecord(data.commandExecution) ? data.commandExecution : null
  return {
    status: typeof data.status === 'string' ? data.status : undefined,
    reasonCode: typeof data.reasonCode === 'string'
      ? data.reasonCode
      : typeof commandExecution?.reasonCode === 'string'
        ? commandExecution.reasonCode
        : undefined,
  }
}

function inferRuntimeCapabilityExecuted(
  result: RuntimeCapabilityExecutionResult,
  sideEffectState?: RuntimeHarnessSideEffectState,
): boolean {
  if (result.capabilityName === 'browser' && result.dispatch?.handler === 'host-browser-tool'
    && isRecord(result.output) && result.output.toolName === 'browser' && isRecord(result.output.data)
    && result.output.data.targetStarted === false) return false
  if (
    (result.capabilityName === 'run_command' || result.capabilityName === 'run_workspace_command')
    && isRecord(result.output)
    && result.output.toolName === result.capabilityName
    && isRecord(result.output.data)
    && Object.prototype.hasOwnProperty.call(result.output.data, 'targetProcessSpawnState')
  ) {
    return result.output.data.targetProcessSpawnState === 'started'
  }
  const commandExecution = parseRuntimeCapabilityCommandExecutionProjection({
    capabilityName: result.capabilityName,
    output: result.output,
  })
  if (commandExecution?.targetProcessSpawnState) {
    return commandExecution.targetProcessSpawnState === 'started'
  }
  if (hasCommandExecutionTargetProcessSpawnStateOwnProperty(result)) return false
  if (sideEffectState === 'none') return false
  if (sideEffectState === 'attempted' || sideEffectState === 'unknown' || sideEffectState === 'partial' || sideEffectState === 'completed') {
    return true
  }
  if (result.status === 'completed') return true
  if (result.status === 'blocked' || result.status === 'unsupported') return false
  return result.auditEvents.some((event) => event.phase === 'tool.started' || event.phase === 'tool.completed' || event.phase === 'tool.failed')
}

function hasCommandExecutionTargetProcessSpawnStateOwnProperty(
  result: RuntimeCapabilityExecutionResult,
): boolean {
  if (!isRecord(result.output) || result.output.toolName !== result.capabilityName) return false
  const data = isRecord(result.output.data) ? result.output.data : null
  const commandExecution = data && isRecord(data.commandExecution) ? data.commandExecution : null
  return Boolean(commandExecution)
    && Object.prototype.hasOwnProperty.call(commandExecution, 'targetProcessSpawnState')
}

function classifyErrorTextAsHarnessStatus(
  text: string,
  fallback: RuntimeHarnessToolResultStatus,
): RuntimeHarnessToolResultStatus {
  if (/\b(stale|revision|view_ref|observed_from|conflict)\b/i.test(text)) return 'stale'
  if (/\b(permission|denied|blocked|forbidden|dangerous)\b/i.test(text)) return 'denied'
  if (/\b(approval|confirm|captcha|login|auth|quota)\b/i.test(text)) return 'needs_user'
  if (/\b(observe|observation|rescan|not found|missing path)\b/i.test(text)) return 'needs_observation'
  if (/\b(unavailable|unsupported|unmounted|schema)\b/i.test(text)) return 'unavailable'
  if (/\b(interrupted|aborted|cancelled|canceled)\b/i.test(text)) return 'interrupted'
  if (/\b(partial|side effect|side-effect)\b/i.test(text)) return 'partial'
  return fallback
}

function browserActionResultStatus(result: BrowserWorkbenchActionResult): RuntimeHarnessToolResultStatus {
  if (result.ok) return 'success'
  return classifyErrorTextAsHarnessStatus(
    [result.reasonCode, result.error].filter(Boolean).join(' '),
    'failed',
  )
}

function requireHostToolIntentRef(value: string | null | undefined, source: RuntimeHarnessToolResultSource): string {
  if (typeof value === 'string' && value.trim()) {
    return value.trim()
  }
  throw new Error(`runtime harness ${source} adapter requires hostToolIntentRef`)
}

function normalizeStringList(value: string[] | undefined): string[] | undefined {
  if (!value) return undefined
  const normalized = [...new Set(value.map((item) => item.trim()).filter(Boolean))]
  return normalized.length ? normalized : undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  for (const key of Object.keys(value)) {
    if (value[key] === undefined) {
      delete value[key]
    }
  }
  return value
}
