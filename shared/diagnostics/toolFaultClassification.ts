// SPDX-License-Identifier: MPL-2.0
import type { ToolCall } from '../chat/workbenchMessageProtocol'
import { readToolCallDisplayData } from '../runtime/readback/toolCallDisplay'
import { resolveBuiltinToolLogicalName } from '../tools/builtinToolWireNames'

export type ToolFaultOrigin = 'lifecycle' | 'policy' | 'model_args' | 'target' | 'provider' | 'host'

export type ToolFaultSeverity = 'none' | 'agent_recoverable' | 'host_defect'

const LIFECYCLE_CODES = new Set([
  'mcp_cancelled',
  'hbs_workspace_runtime_tool_interrupted',
  'hbs_permission_cancelled',
  'cancelled',
  'cancelled_before_execution',
  'not_started',
  'ERR_UIPI_ELEVATION_CANCELLED',
  'computer_use_uac_cancelled',
  'computer_use_action_approval_cancelled',
])

const POLICY_CODES = new Set([
  'hbs_command_approval_denied',
  'hbs_mcp_tool_approval_denied',
  'builtin_tool_approval_denied',
  'builtin_tool_approval_rejected',
  'approval_denied',
  'ERR_UIPI_ELEVATION_REQUIRED',
])

const MODEL_ARGS_CODES = new Set([
  'invalid_tool_arguments',
  'selector_missing',
  'selector_ambiguous',
  'scope_mismatch',
  'skill_disabled',
  'skill_unavailable',
])

const TARGET_CODES = new Set([
  'browser_action_target_unavailable',
])

const PROVIDER_CODES = new Set([
  'provider_auth_required',
  'provider_quota_exceeded',
  'provider_rate_limited',
  'model_unavailable',
  'context_length_exceeded',
  'network_error',
  'timeout',
  'provider_not_configured',
  'provider_stream_ended_without_terminal_chunk',
  'provider_error',
])

const HOST_CODES = new Set([
  'tool_execution_outcome_unknown',
  'computer_use_side_effect_unknown',
  'mcp_completion_unknown',
  'inventory_incomplete',
  'skill_discovery_failed',
  'storage_write_failed',
  'internal_error',
  'hbs_workspace_runtime_tool_failed',
  'chat_dispatch_internal_error',
  'assistant_turn_terminal_commit_failed',
  'terminal_assistant_metadata_failed',
  'turn_error_corrupted',
])

export function classifyToolFaultCode(code: string | undefined, state?: string): ToolFaultOrigin | undefined {
  if (state === 'cancelled') return 'lifecycle'
  if (state === 'indeterminate') return 'host'
  const normalized = typeof code === 'string' ? code.trim() : ''
  if (!normalized) return undefined
  if (LIFECYCLE_CODES.has(normalized)) return 'lifecycle'
  if (POLICY_CODES.has(normalized)) return 'policy'
  if (MODEL_ARGS_CODES.has(normalized)) return 'model_args'
  if (TARGET_CODES.has(normalized)) return 'target'
  if (PROVIDER_CODES.has(normalized)) return 'provider'
  if (HOST_CODES.has(normalized)) return 'host'

  if (/approval.*(?:denied|rejected)|permission.*denied/iu.test(normalized)) return 'policy'
  if (/cancel|abort|not_started|interrupted/iu.test(normalized)) return 'lifecycle'
  if (/invalid_.*arg|schema|validation|selector_|scope_mismatch|unknown_tool|missing_param/iu.test(normalized)) return 'model_args'
  if (/provider_|rate_limit|quota|http_429|http_5\d\d/iu.test(normalized)) return 'provider'
  if (/unknown_side_effect|outcome_unknown|completion_unknown|sandbox|isolation|sidecar|internal_error|storage_write|sqlite|discovery_failed|inventory_incomplete/iu.test(normalized)) {
    return 'host'
  }
  if (/not_found|enoent|enotdir|eisdir|target_unavailable|no_such|element_not|snapshot_stale|exit_code|non_zero|command_failed|script_error|ptc_|programmatic_tool|execution_error|syntax_error|reference_error|type_error|timeout|timed_out/iu.test(normalized)) {
    return 'target'
  }
  return undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseResultRecord(result: string | undefined): Record<string, unknown> | undefined {
  if (!result) return undefined
  const trimmed = result.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed)
    return isRecord(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

function extractStructuredFaultCode(record: Record<string, unknown>): string | undefined {
  for (const candidate of [
    record.reasonCode,
    record.code,
    record.errorCode,
    record.error_code,
    isRecord(record.error) ? record.error.code : undefined,
    isRecord(record.data) ? record.data.reasonCode : undefined,
    isRecord(record.data) ? record.data.code : undefined,
    isRecord(record.data) ? record.data.error_code : undefined,
  ]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim()
  }
  return undefined
}

function isUserStoppedToolResult(result: string | undefined, parsed?: Record<string, unknown>): boolean {
  const candidates: string[] = []
  if (typeof result === 'string' && result.trim()) candidates.push(result)
  if (parsed) {
    for (const value of [
      parsed.message,
      parsed.error,
      isRecord(parsed.error) ? parsed.error.message : undefined,
      isRecord(parsed.data) ? parsed.data.message : undefined,
    ]) {
      if (typeof value === 'string' && value.trim()) candidates.push(value)
    }
  }
  return candidates.some((text) => (
    /Chat generation was stopped by the user\b/iu.test(text)
    || /\bstopped by the user\b/iu.test(text)
    || /\bcancelled by (?:the )?user\b/iu.test(text)
  ))
}

export function isNonFaultToolSettlement(settlement: string | undefined): boolean {
  return settlement === 'cancelled'
    || settlement === 'cancelled_before_execution'
    || settlement === 'not_started'
    || settlement === 'approval_denied'
}

export function classifyToolCallDiagnosticSurface(
  call: ToolCall,
  allCalls: readonly ToolCall[],
): { readonly severity: ToolFaultSeverity; readonly faultOrigin: ToolFaultOrigin } {
  if (call.status !== 'failed') {
    return { severity: 'none', faultOrigin: 'lifecycle' }
  }

  const display = readToolCallDisplayData(call.displayJson)
  if (display?.settlement === 'cancelled' || display?.settlement === 'cancelled_before_execution' || display?.settlement === 'not_started') {
    return { severity: 'none', faultOrigin: 'lifecycle' }
  }
  if (display?.settlement === 'approval_denied') {
    return { severity: 'none', faultOrigin: 'policy' }
  }
  const parsed = parseResultRecord(call.result)
  if (isUserStoppedToolResult(call.result, parsed)) {
    return { severity: 'none', faultOrigin: 'lifecycle' }
  }
  if (display?.settlement === 'indeterminate') {
    return { severity: 'host_defect', faultOrigin: 'host' }
  }
  if (display?.commandIsolationFailure?.setupIssueCodes?.length) {
    return { severity: 'host_defect', faultOrigin: 'host' }
  }

  if (parsed) {
    if (parsed.sideEffectUnknown === true || parsed.outcomeUnknown === true || parsed.internal === true) {
      return { severity: 'host_defect', faultOrigin: 'host' }
    }
    const structuredCode = extractStructuredFaultCode(parsed)
    const origin = classifyToolFaultCode(structuredCode)
    if (origin === 'host') {
      return { severity: 'host_defect', faultOrigin: 'host' }
    }
    if (origin === 'lifecycle' || origin === 'policy') {
      return { severity: 'none', faultOrigin: origin }
    }
    if (origin === 'model_args' || origin === 'target' || origin === 'provider') {
      return { severity: 'agent_recoverable', faultOrigin: origin }
    }
  }

  const logicalName = resolveBuiltinToolLogicalName(call.name)
  if (logicalName === 'run_code' || Boolean(call.parentCallId)) {
    return { severity: 'agent_recoverable', faultOrigin: 'target' }
  }

  if (parsed) {
    return { severity: 'agent_recoverable', faultOrigin: 'target' }
  }

  const callIndex = allCalls.indexOf(call)
  const hasLaterCompletedStep = callIndex >= 0 && allCalls.slice(callIndex + 1).some(later => later.status === 'completed')
  if (hasLaterCompletedStep) {
    return { severity: 'agent_recoverable', faultOrigin: 'target' }
  }

  return { severity: 'host_defect', faultOrigin: 'host' }
}
