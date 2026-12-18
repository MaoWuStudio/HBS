// SPDX-License-Identifier: MPL-2.0
export const HBS_COMMAND_APPROVAL_USER_DENIED_REASON_CODE = 'hbs_command_approval_denied' as const
export const HBS_COMMAND_APPROVAL_REVIEWER_DENIED_REASON_CODE = 'hbs_command_approval_reviewer_denied' as const
export const HBS_COMMAND_APPROVAL_REVIEWER_UNAVAILABLE_REASON_CODE = 'hbs_command_approval_reviewer_unavailable' as const

const HBS_COMMAND_APPROVAL_REVIEWER_OPERATIONAL_FAILURE_CODES = new Set([
  HBS_COMMAND_APPROVAL_REVIEWER_UNAVAILABLE_REASON_CODE,
  'hbs_command_approval_reviewer_timed_out',
  'hbs_command_approval_reviewer_decision_invalid',
  'hbs_command_approval_reviewer_state_changed',
  'hbs_command_approval_reviewer_facts_invalid',
  'hbs_command_approval_reviewer_environment_invalid',
  'hbs_command_approval_reviewer_failed_closed',
])

export type HbsCommandApprovalFailureKind =
  | 'user_denied'
  | 'reviewer_denied'
  | 'reviewer_unavailable'

export type HbsCommandApprovalReviewerFailure = Readonly<{
  phase: 'provider_completion' | 'response_collection' | 'decision_validation' | 'reviewer_runtime'
  code: string
  retryable: boolean
  attempt: number
  httpStatus?: number
  providerCode?: string
  errorType?: string
}>

/**
 * Reviewer failure diagnostics cross a persistence and model-projection boundary.
 * Keep every string on a Host-owned finite vocabulary: a Provider may put an API
 * key, session token, or other high-entropy value in an otherwise token-shaped
 * `code` field, so character/length validation alone is not a security boundary.
 */
const REVIEWER_LOCAL_STREAM_LIMIT_SCOPES = new Map([
  ['approval_reviewer_openai_codex_local_stream_limit_exceeded', 'stream'],
  ['approval_reviewer_openai_codex_local_stream_frame_limit_exceeded', 'frame'],
  ['approval_reviewer_openai_codex_local_stream_buffer_limit_exceeded', 'buffer'],
])

/** Fixed Host wording; never disclose arbitrary transport text as a review rationale. */
export function describeHbsApprovalReviewerLocalLimit(code: unknown): string | undefined {
  const scope = typeof code === 'string' ? REVIEWER_LOCAL_STREAM_LIMIT_SCOPES.get(code) : undefined
  return scope ? `The independent reviewer failed closed because its local ${scope} resource budget was exceeded. This is not a risk denial or a provider protocol failure.` : undefined
}

const REVIEWER_FAILURE_CODES = new Set([
  'hbs_approval_reviewer_failure',
  'hbs_approval_reviewer_provider_failed',
  'hbs_approval_reviewer_response_too_large',
  'hbs_approval_reviewer_response_incomplete',
  'hbs_approval_reviewer_environment_unavailable',
  'hbs_approval_reviewer_aborted',
  'hbs_approval_reviewer_timed_out',
  'hbs_approval_reviewer_binding_changed',
  'hbs_approval_reviewer_decision_invalid',
  'hbs_approval_reviewer_unclassified_failure',
  'hbs_approval_reviewer_failed_closed',
  'hbs_approval_reviewer_owner_unavailable',
  'hbs_approval_reviewer_unhandled_failure',
  'hbs_approval_reviewer_decision_state_invalid',
  'hbs_approval_reviewer_evidence_changed',
  'hbs_approval_reviewer_state_changed',
  'hbs_approval_reviewer_facts_invalid',
  'hbs_approval_reviewer_environment_invalid',
  'approval_reviewer_final_output_schema_invalid',
  'approval_reviewer_final_output_schema_missing',
  'approval_reviewer_single_sampling_boundary_missing',
  'approval_reviewer_structured_output_unsupported',
  'approval_reviewer_openai_compatible_response_incomplete',
  'approval_reviewer_anthropic_response_incomplete',
  'approval_reviewer_xai_response_incomplete',
  'approval_reviewer_openai_codex_credential_owner_invalid',
  'approval_reviewer_openai_codex_account_owner_invalid',
  'approval_reviewer_openai_codex_tool_surface_invalid',
  'approval_reviewer_openai_codex_request_aborted',
  'approval_reviewer_openai_codex_request_failed',
  'approval_reviewer_openai_codex_request_rejected',
  'approval_reviewer_openai_codex_stream_failed',
  ...REVIEWER_LOCAL_STREAM_LIMIT_SCOPES.keys(),
  'approval_reviewer_openai_codex_response_incomplete',
  'provider_auth_required',
  'provider_rate_limited',
  'provider_quota_exceeded',
  'provider_context_overflow',
  'provider_context_window_exceeded',
  'provider_model_unavailable',
  'provider_content_blocked',
  'provider_network_unstable',
  'provider_not_configured',
  'provider_stream_idle_timeout',
  'provider_protocol_turn_invalid',
  'provider_protocol_turn_missing',
  'provider_structured_tool_call_malformed',
  'provider_structured_tool_call_missing',
  'provider_textual_tool_call_unsupported',
  'provider_tool_preparation_failed',
  'provider_tool_schema_incompatible',
  'provider_transcript_commit_failed',
  'provider_transcript_history_invalid',
  'provider_transcript_pairing_failed',
  'provider_transcript_required',
  'provider_transcript_turn_missing',
  'provider_mixed_tool_call_encoding',
  'provider_error',
])
const REVIEWER_PROVIDER_CODES = new Set([
  'authentication_error',
  'connection_error',
  'content_policy_violation',
  'context_length_exceeded',
  'insufficient_quota',
  'invalid_api_key',
  'invalid_request_error',
  'model_not_found',
  'rate_limit_exceeded',
  'request_timeout',
  'server_error',
  'service_unavailable',
  'upstream_reset',
])
const REVIEWER_ERROR_TYPES = new Set([
  'api_error',
  'authentication_error',
  'invalid_request_error',
  'network_error',
  'provider_error',
  'provider_protocol_error',
  'rate_limit_error',
  'timeout_error',
  'transport_error',
])
const REVIEWER_FAILURE_PHASES = new Set<HbsCommandApprovalReviewerFailure['phase']>([
  'provider_completion',
  'response_collection',
  'decision_validation',
  'reviewer_runtime',
])
const REVIEWER_FAILURE_KEYS = new Set([
  'phase',
  'code',
  'retryable',
  'attempt',
  'httpStatus',
  'providerCode',
  'errorType',
])

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function allowlistedFailureToken(
  value: unknown,
  vocabulary: ReadonlySet<string>,
): string | undefined {
  return typeof value === 'string' && vocabulary.has(value) ? value : undefined
}

export function projectHbsCommandApprovalReviewerFailure(
  value: unknown,
): HbsCommandApprovalReviewerFailure | undefined {
  if (!isRecord(value)) return undefined
  if (Object.keys(value).some((key) => !REVIEWER_FAILURE_KEYS.has(key))) return undefined
  const phase = value.phase
  const code = allowlistedFailureToken(value.code, REVIEWER_FAILURE_CODES)
  const retryable = value.retryable
  const attempt = value.attempt
  if (
    typeof phase !== 'string'
    || !REVIEWER_FAILURE_PHASES.has(phase as HbsCommandApprovalReviewerFailure['phase'])
    || !code
    || typeof retryable !== 'boolean'
    || !Number.isSafeInteger(attempt)
    || (attempt as number) < 0
    || (attempt as number) > 16
  ) return undefined
  const httpStatus = Number.isSafeInteger(value.httpStatus)
    && (value.httpStatus as number) >= 100
    && (value.httpStatus as number) <= 599
    ? value.httpStatus as number
    : undefined
  const providerCode = allowlistedFailureToken(value.providerCode, REVIEWER_PROVIDER_CODES)
  const errorType = allowlistedFailureToken(value.errorType, REVIEWER_ERROR_TYPES)
  return Object.freeze({
    phase: phase as HbsCommandApprovalReviewerFailure['phase'],
    code,
    retryable,
    attempt: attempt as number,
    ...(httpStatus === undefined ? {} : { httpStatus }),
    ...(providerCode ? { providerCode } : {}),
    ...(errorType ? { errorType } : {}),
  })
}

export function classifyHbsCommandApprovalFailure(
  reasonCode: unknown,
): HbsCommandApprovalFailureKind | undefined {
  if (
    typeof reasonCode === 'string'
    && HBS_COMMAND_APPROVAL_REVIEWER_OPERATIONAL_FAILURE_CODES.has(reasonCode)
  ) return 'reviewer_unavailable'
  switch (reasonCode) {
    case HBS_COMMAND_APPROVAL_USER_DENIED_REASON_CODE:
      return 'user_denied'
    case HBS_COMMAND_APPROVAL_REVIEWER_DENIED_REASON_CODE:
      return 'reviewer_denied'
    default:
      return undefined
  }
}
