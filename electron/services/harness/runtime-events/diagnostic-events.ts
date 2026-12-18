// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import { diagnosticBoundary } from '@shared/contracts/diagnostics'
import { getCanonicalToolRegistryEntry, getCanonicalToolRegistryEntryByWireName } from '@shared/tools/canonicalToolRegistry'

const kinds = [
  'boot', 'startup_failed', 'renderer', 'chat_error', 'turn_started', 'model_started',
  'first_output', 'provider_timing', 'retry_scheduled', 'usage', 'context_compacted', 'tool_call', 'tool_result', 'skill_resolved',
  'turn_completed', 'turn_failed', 'turn_incomplete', 'turn_cancelled', 'records_lost',
] as const
const codes = new Set([
  'process_start', 'app_ready', 'storage_root', 'secret_store_init', 'db_init', 'db_legacy_archived_retrying',
  'db_ready', 'bundled_packages', 'create_window', 'startup_ready', 'process_init',
  'selector_missing', 'skill_disabled', 'skill_unavailable', 'selector_ambiguous', 'scope_mismatch',
  'inventory_incomplete', 'skill_discovery_failed', 'mcp_completion_unknown', 'mcp_cancelled', 'mcp_call_failed',
  'hbs_workspace_runtime_tool_failed', 'hbs_workspace_runtime_tool_interrupted', 'computer_use_side_effect_unknown',
  'invalid_tool_arguments', 'browser_action_target_unavailable', 'tool_execution_outcome_unknown',
  'chat_dispatch_runtime_shutting_down', 'chat_dispatch_history_recovery_unavailable', 'chat_dispatch_invalid_request',
  'chat_dispatch_direct_model_required', 'chat_dispatch_internal_error', 'chat_session_dispatch_in_progress',
  'chat_session_dispatch_replay_diverged', 'chat_session_transcript_owner_unavailable', 'chat_session_core_route_unsupported',
  'assistant_turn_terminal_commit_failed', 'provider_auth_required', 'provider_quota_exceeded', 'provider_rate_limited',
  'model_unavailable', 'context_length_exceeded', 'storage_write_failed', 'network_error', 'timeout',
  'provider_not_configured', 'provider_stream_ended_without_terminal_chunk', 'internal_error', 'provider_error',
  'chat_continuation_unavailable', 'terminal_assistant_metadata_failed', 'turn_error_corrupted', 'interrupted_turn_recovered',
  'hbs_command_approval_denied', 'hbs_mcp_tool_approval_denied', 'builtin_tool_approval_denied', 'builtin_tool_approval_rejected',
  'Error', 'TypeError', 'ReferenceError', 'RangeError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError',
  'AbortError', 'DOMException', 'UnknownError',
])
const scopes = ['system', 'workspace', 'profile'] as const
const selectors = ['hbs-computer-use', 'hbs-browser-control', 'computer-use', 'browser-control',
  'extension:hbs.computer-use:computer-use', 'extension:hbs.browser-control:browser-control',
  'extension_id', 'other'] as const
const protocols = ['openai-compatible', 'openai-responses', 'openai-codex-responses', 'anthropic-messages', 'google-generate-content', 'google-interactions'] as const
const states = ['completed', 'failed', 'cancelled', 'indeterminate', 'incomplete'] as const
const sources = ['boundary', 'error', 'rejection'] as const
const families = ['deepseek', 'gpt', 'claude', 'gemini', 'qwen', 'glm', 'llama', 'grok', 'kimi', 'minimax', 'mistral'] as const

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return typeof value === 'string' && allowed.includes(value as T) ? value as T : undefined
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

export function statusFromCode(value: unknown): number | undefined {
  const status = typeof value === 'string' ? Number(/(?:^|_http_)([45]\d\d)$/u.exec(value)?.[1]) : count(value)
  return status && status >= 400 && status <= 599 ? status : undefined
}

export function diagnosticTool(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const tool = getCanonicalToolRegistryEntryByWireName(value) ?? getCanonicalToolRegistryEntry(value)
  return tool?.wireName ?? (value.startsWith('mcp_') || value === 'mcp' ? 'mcp' : 'external_tool')
}

export function diagnosticKey(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

function reference(value: unknown) {
  return typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value) ? value : undefined
}

// Reconstruct on both ingress and readback. Never copy free text, content, metadata or extra fields.
export function projectDiagnostic(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return
  const v = value as Record<string, unknown>
  const kind = oneOf(v.kind, kinds)
  const time = count(v.time)
  if (!kind || !time || time > 8640000000000000) return
  return {
    time, kind,
    session: reference(v.session), turn: reference(v.turn), call: reference(v.call), transcript: reference(v.transcript),
    tool: diagnosticTool(v.tool), protocol: oneOf(v.protocol, protocols), state: oneOf(v.state, states),
    modelFamily: oneOf(v.modelFamily, families),
    code: typeof v.code === 'string' && codes.has(v.code) ? v.code : undefined,
    scope: oneOf(v.scope, scopes), selector: oneOf(v.selector, selectors)
      ?? (typeof v.selector === 'string' ? (v.selector.startsWith('extension:') ? 'extension_id' : 'other') : undefined),
    resource: typeof v.resource === 'boolean' ? v.resource : undefined,
    alias: typeof v.alias === 'boolean' ? v.alias : undefined,
    targetStarted: typeof v.targetStarted === 'boolean' ? v.targetStarted : undefined,
    retryable: typeof v.retryable === 'boolean' ? v.retryable : undefined,
    source: oneOf(v.source, sources), boundary: diagnosticBoundary(v.boundary), line: count(v.line), column: count(v.column),
    modelTurn: count(v.modelTurn), attempt: count(v.attempt), httpStatus: statusFromCode(v.httpStatus),
    wire: count(v.wire), transport: oneOf(v.transport, ['http', 'websocket'] as const),
    firstChunkMs: count(v.firstChunkMs), streamMs: count(v.streamMs),
    durationMs: count(v.durationMs), delayMs: count(v.delayMs), inputTokens: count(v.inputTokens),
    outputTokens: count(v.outputTokens), lost: count(v.lost),
  }
}

export type DiagnosticEvent = NonNullable<ReturnType<typeof projectDiagnostic>>
export type DiagnosticInput = { kind: DiagnosticEvent['kind'] } & Partial<Record<Exclude<keyof DiagnosticEvent, 'time' | 'kind'>, unknown>>
