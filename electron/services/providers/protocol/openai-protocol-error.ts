// SPDX-License-Identifier: MPL-2.0
import { hunyuanErrorStatus } from '@shared/providers/capabilities/hunyuan'
import { isOfficialMetaEndpoint } from '@shared/providers/capabilities/meta'
import type { CompatibleRoute } from '@shared/providers/capabilities/types'
import { isBailianTokenLimit } from './provider-request-failure'

/** Provider-specific SSE codes cannot be treated as generic gateway retry signals. */
export function compatibleErrorStatus(route: CompatibleRoute & { oauthCredentials?: unknown }, failure: unknown): number | undefined {
  if (failure && typeof failure === 'object' && isBailianTokenLimit(route, failure)) return 429
  if (route.provider === 'tencent_hunyuan') return hunyuanErrorStatus(route, failure)
  if (route.provider !== 'meta_muse' || route.protocolAdapterId || route.oauthCredentials
    || !isOfficialMetaEndpoint(route.baseUrl)) return undefined
  // https://dev.meta.ai/docs/error-handling
  const envelope = record(failure)
  const code = record(envelope?.error)?.code ?? envelope?.code
  return code === 'server_shutting_down' || code === 'service_overloaded' || code === 'backend_unavailable' ? 503 : undefined
}

const TRANSIENT_RATE_LIMIT_CODES = new Set(['rate_limit_exceeded', 'rate_limit_error', 'slow_down'])
const TRANSIENT_OVERLOAD_CODES = new Set([
  'server_is_overloaded',
  'overloaded',
  'overloaded_error',
  'server_overloaded',
  'policy_capacity_unavailable',
  'model_at_capacity',
  'at_capacity',
  'service_unavailable',
])
const TRANSIENT_OVERLOAD_MESSAGE_RE =
  /\b(?:servers?\s+are\s+currently\s+overloaded|selected\s+model\s+is\s+at\s+capacity|temporarily\s+overloaded)\b/iu

export function inferOpenAIProtocolErrorStatus(
  code: unknown,
  message?: unknown,
): number | undefined {
  const normalizedCode = typeof code === 'string' ? code.trim().toLowerCase() : ''
  if (TRANSIENT_RATE_LIMIT_CODES.has(normalizedCode) || normalizedCode === 'insufficient_quota') {
    return 429
  }
  if (normalizedCode === 'invalid_api_key') {
    return 401
  }
  if (normalizedCode === 'server_error') {
    return 500
  }
  if (TRANSIENT_OVERLOAD_CODES.has(normalizedCode)) {
    return 503
  }
  if (
    (!normalizedCode || normalizedCode === 'stream_error' || normalizedCode === 'internal_error')
    && typeof message === 'string'
    && TRANSIENT_OVERLOAD_MESSAGE_RE.test(message)
  ) {
    return 503
  }
  return undefined
}

export function isRetryableResponsesUpstreamError(
  code: unknown,
  message?: unknown,
): boolean {
  const status = inferOpenAIProtocolErrorStatus(code, message)
  if (status === 429) return typeof code === 'string' && TRANSIENT_RATE_LIMIT_CODES.has(code.trim().toLowerCase())
  return status !== undefined && status >= 500
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** Numeric rejection evidence may be attached to the envelope, response, or nested error. */
export function responsesProtocolFailure(frame: unknown) {
  const envelope = record(frame) ?? {}
  const response = record(envelope.response)
  const error = record(response?.error) ?? record(envelope.error) ?? envelope
  const code = typeof error.code === 'string' ? error.code : undefined
  const message = typeof error.message === 'string' ? error.message : 'Responses reported an error.'
  const sources = [envelope, response, error]
  const status = sources.flatMap(source => [source?.status, source?.status_code])
    .find((value): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 400 && value < 600)
    ?? inferOpenAIProtocolErrorStatus(code, message)
  const delay = [error.retry_after_ms, response?.retry_after_ms, envelope.retry_after_ms]
    .find((value): value is number => typeof value === 'number' && Number.isFinite(value))
  const headers = error.headers ?? response?.headers ?? envelope.headers
    ?? (delay === undefined ? undefined : { 'retry-after': String(delay / 1000) })
  return Object.assign(new Error(message), { status, code, headers, error, ...(delay === undefined ? {} : { retryAfterMs: delay }) })
}

/** Empty lifecycle envelopes precede admission and can accompany an explicit credential rejection. */
export function responsesFrameHasActivity(frame: unknown): boolean {
  const event = record(frame)
  const output = record(event?.response)?.output
  return !['response.created', 'response.in_progress', 'response.failed', 'error'].includes(String(event?.type))
    || (Array.isArray(output) && output.length > 0)
}
