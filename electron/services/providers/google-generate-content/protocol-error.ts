// SPDX-License-Identifier: MPL-2.0
// Logical status for recovery when Google reports a protocol error inside an accepted request.
const statuses = new Map<string, number>([
  ['bad_request', 400], ['invalid_request', 400], ['invalid_argument', 400],
  ['failed_precondition', 400], ['parameter_unknown', 400], ['missing_thought_signature', 400],
  ['unauthorized', 401], ['unauthenticated', 401], ['authentication', 401],
  ['payment_required', 402],
  ['forbidden', 403], ['permission_denied', 403],
  ['not_found', 404], ['model_not_found', 404],
  ['request_timeout', 408],
  ['conflict', 409], ['aborted', 409], ['already_exists', 409],
  ['payload_too_large', 413], ['request_entity_too_large', 413], ['content_too_large', 413],
  ['out_of_range', 416], ['range_not_satisfiable', 416],
  ['unprocessable_entity', 422], ['unprocessable_content', 422],
  ['too_many_requests', 429], ['resource_exhausted', 429], ['rate_limit_exceeded', 429], ['quota_exceeded', 429],
  ['cancelled', 499], ['canceled', 499], ['client_closed_request', 499],
  ['internal', 500], ['internal_error', 500], ['internal_server_error', 500], ['api_error', 500], ['unknown', 500], ['data_loss', 500],
  ['unimplemented', 501], ['not_implemented', 501],
  ['bad_gateway', 502],
  ['unavailable', 503], ['service_unavailable', 503], ['overloaded', 503],
  ['gateway_timeout', 504], ['deadline_exceeded', 504],
])

// Canonical google.rpc.Code integer values emitted in gRPC-transcoded stream errors.
const grpcStatuses = new Map<number, number>([
  [1, 499], [2, 500], [3, 400], [4, 504],
  [5, 404], [6, 409], [7, 403], [8, 429],
  [9, 400], [10, 409], [11, 400], [12, 501],
  [13, 500], [14, 503], [15, 500], [16, 401],
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function normalizeCodeKey(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim().toLowerCase()
  if (!trimmed) return undefined
  const leaf = statuses.has(trimmed) ? trimmed : trimmed.split(/[/:]/u).at(-1)
  return leaf?.replaceAll('-', '_')
}

function parseNumericCodeStatus(code: unknown): number | undefined {
  const numeric = typeof code === 'number'
    ? code
    : typeof code === 'string' && /^\d+$/u.test(code.trim())
      ? Number(code.trim())
      : undefined
  if (numeric === undefined || !Number.isInteger(numeric)) return undefined
  if (numeric >= 400 && numeric <= 599) return numeric
  return grpcStatuses.get(numeric)
}

function inferStatusFromMessage(message: string): number | undefined {
  if (/\berror-code-429\b|\bRESOURCE_EXHAUSTED\b|^Resource exhausted\b|\b429\s+Too Many Requests\b/iu.test(message)) return 429
  if (/\berror-code-503\b|\bSERVICE_UNAVAILABLE\b|\b503\s+Service Unavailable\b/iu.test(message)) return 503
  if (/\berror-code-504\b|\bDEADLINE_EXCEEDED\b|\b504\s+Gateway Timeout\b/iu.test(message)) return 504
  if (/\berror-code-500\b|\b500\s+Internal Server Error\b/iu.test(message)) return 500
  return undefined
}

export function parseGoogleRetryInfoDelayMs(detail: unknown): number | undefined {
  if (!isRecord(detail) || !Array.isArray(detail.details)) return undefined
  for (const item of detail.details) {
    if (!isRecord(item)) continue
    if (typeof item['@type'] === 'string' && !item['@type'].endsWith('/google.rpc.RetryInfo')) continue
    if (typeof item.retryDelay !== 'string') continue
    const match = /^(\d+(?:\.\d+)?)s$/u.exec(item.retryDelay.trim())
    if (!match) continue
    const seconds = Number(match[1])
    if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1_000)
  }
  return undefined
}

export function googleProtocolError(detail: unknown, fallback = 'Google Gemini request failed.') {
  const raw = isRecord(detail) ? detail : {}
  const nestedError = isRecord(raw.error) ? raw.error : undefined
  const firstError = Array.isArray(raw.errors) && isRecord(raw.errors[0]) ? raw.errors[0] : undefined
  const error = typeof raw.message === 'string' || raw.code !== undefined
    ? raw
    : (nestedError ?? firstError ?? raw)
  const codeKey = normalizeCodeKey(error.code)
  const statusKey = normalizeCodeKey(error.status)
  const codeStatus = codeKey ? statuses.get(codeKey) : undefined
  const namedStatus = statusKey ? statuses.get(statusKey) : undefined
  const message = typeof error.message === 'string' && error.message.trim() ? error.message : fallback
  const status = parseNumericCodeStatus(error.code) ?? codeStatus ?? namedStatus ?? inferStatusFromMessage(message)
  const retryAfterMs = parseGoogleRetryInfoDelayMs(error)
  return Object.assign(new Error(message), {
    status,
    error,
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  })
}

/** Keep the rejection evidence without mutating an upstream or frozen Error. */
export function googleErrorAfterOutput(error: unknown): unknown {
  if (!(error instanceof Error)) return error
  return Object.assign(
    new Error(error.message, { cause: error }),
    error,
    'status' in error ? { status: error.status } : {},
    { activityObserved: true },
  )
}
