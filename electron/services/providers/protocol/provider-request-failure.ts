// SPDX-License-Identifier: MPL-2.0
import { inheritOverflowLimit } from './provider-overflow-evidence'
import type { HarnessModelEvent } from '@hongbaoshu/harness-core'
import { APIConnectionError, APIUserAbortError } from 'openai/core/error'
import type { ProviderImageLimits } from '../assets/provider-image-preparation'
import type { CompatibleRoute } from '@shared/providers/capabilities/types'
import { isOfficialArkEndpoint } from '@shared/providers/capabilities/volcengine'
import { isBailianTokenPlanEndpoint } from '@shared/providers/capabilities/qwen'
import { isOfficialXaiEndpoint } from '@shared/providers/capabilities/xai'
import { isOfficialGlmChatEndpoint } from '@shared/providers/capabilities/zhipuai'
import { hunyuanErrorStatus } from '@shared/providers/capabilities/hunyuan'
import { matchesOfficialAutoResponsesAllowlist, officialDualProtocolEndpoints } from '@shared/providers/openaiProtocol'
import { isOfficialAnthropicMessagesBaseUrl, resolveOfficialOpenAIEndpoint } from '@shared/providers/providerDefaults'

type FailureRoute = CompatibleRoute & { readonly oauthCredentials?: unknown }

export interface ProviderRequestFailure {
  readonly status: number
  readonly retryAfterMs?: number
  readonly activityObserved?: boolean
  /** A server veto or a team-wide limit cannot be bypassed by rotating keys. */
  readonly preventFailover?: true
  /** Credit exhaustion is narrower than a generic billing rejection. */
  readonly sharedQuotaExhausted?: true
  readonly kind?: 'authentication' | 'billing' | 'rate_limit' | 'transient' | 'request'
  readonly imageLimits?: Readonly<ProviderImageLimits>
  readonly requestMaxBytes?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function unwrapErrorEnvelope(error: object): {
  readonly root: Record<string, unknown>
  readonly nested?: Record<string, unknown>
  readonly inner?: Record<string, unknown>
} {
  const root = error as Record<string, unknown>
  const nested = isRecord(root.error) ? root.error : undefined
  const inner = isRecord(nested?.error) ? nested.error : undefined
  return { root, nested, inner }
}

function extractErrorMessages(error: object): string[] {
  const { root, nested, inner } = unwrapErrorEnvelope(error)
  return [
    typeof inner?.message === 'string' ? inner.message : undefined,
    typeof root.apiMessage === 'string' ? root.apiMessage : undefined,
    typeof nested?.message === 'string' ? nested.message : undefined,
    typeof root.message === 'string' ? root.message : undefined,
  ].filter((value): value is string => Boolean(value))
}

function extractErrorDetails(error: object): Record<string, unknown>[] {
  const { root, nested, inner } = unwrapErrorEnvelope(error)
  const candidates = [
    isRecord(root.details) ? root.details : undefined,
    isRecord(inner?.details) ? inner.details : undefined,
    isRecord(nested?.details) ? nested.details : undefined,
  ]
  return [...new Set(candidates.filter((value): value is Record<string, unknown> => Boolean(value)))]
}

function extractErrorCodes(error: object): string[] {
  const { root, nested, inner } = unwrapErrorEnvelope(error)
  const details = extractErrorDetails(error)
  return [
    root.code,
    root.type,
    root.errorCode,
    nested?.code,
    nested?.type,
    inner?.code,
    inner?.type,
    ...details.map(detail => detail.error_code),
  ]
    .flatMap(part => typeof part === 'string' && part.trim() ? [part.trim().toLowerCase()]
      : typeof part === 'number' && Number.isSafeInteger(part) ? [String(part)] : [])
}

function readHeaderValue(headers: unknown, targetName: string): unknown {
  if (headers instanceof Headers) return headers.get(targetName)
  if (headers && typeof headers === 'object') {
    return Object.entries(headers).find(([name]) => name.toLowerCase() === targetName)?.[1]
  }
  return undefined
}

/** Milliseconds take precedence over delta seconds and HTTP dates.
 * Invalid advice must not erase a valid lower-priority value. */
export function providerRetryAfterMs(headers: unknown): number | undefined {
  const number = (value: unknown) => typeof value === 'number' ? value
    : typeof value === 'string' && value.trim() ? Number(value) : NaN
  const ms = number(readHeaderValue(headers, 'retry-after-ms'))
  if (Number.isFinite(ms) && ms >= 0) return ms
  const retry = readHeaderValue(headers, 'retry-after')
  const seconds = number(retry)
  if (Number.isFinite(seconds)) return seconds >= 0 && Number.isFinite(seconds * 1000) ? seconds * 1000 : undefined
  const date = typeof retry === 'string' ? Date.parse(retry) : NaN
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : undefined
}

/** Only actionable image rejection facts; a generic 400/413 is not a resize instruction. */
function rejectedImageLimits(error: object, status: number): Readonly<ProviderImageLimits> | undefined {
  if (status !== 400 && status !== 413) return undefined
  if (extractErrorCodes(error).includes('image_dimensions_too_large')) {
    for (const details of extractErrorDetails(error)) {
      const maxSide = details.max_side_length_pixels
      if (typeof maxSide === 'number' && Number.isSafeInteger(maxSide) && maxSide > 0) {
        return { maxWidth: maxSide, maxHeight: maxSide }
      }
    }
  }
  for (const message of extractErrorMessages(error)) {
    const dimensions = /image dimensions? (?:exceed|exceeds|exceeded)\s+(?:the\s+)?(?:max(?:imum)?(?: allowed)? (?:size|dimension)(?: of| is|:)?|limit(?: of| is|:)?)\s*(\d+)\s*(?:px|pixels)/iu.exec(message)
    if (dimensions) {
      const size = Number(dimensions[1])
      if (Number.isSafeInteger(size) && size > 0) return { maxWidth: size, maxHeight: size }
    }
    const bytes = /(?:base64(?:-encoded)? image|image\.source\.base64:\s*image|image file|decoded image)(?: size)?\s+exceeds?\s+(\d+(?:\.\d+)?)\s*(bytes|KiB|MiB|KB|MB)\s*(?:maximum|limit)/iu.exec(message)
    if (bytes) {
      const unit = bytes[2]!.toLowerCase()
      const multiplier = unit === 'mib' ? 1024 ** 2 : unit === 'mb' ? 1000 ** 2 : unit === 'kib' ? 1024 : unit === 'kb' ? 1000 : 1
      const size = Math.floor(Number(bytes[1]) * multiplier)
      if (Number.isSafeInteger(size) && size > 0) return /base64/iu.test(bytes[0]) ? { maxBase64Bytes: size } : { maxBytes: size }
    }
    const patches = /image(?: patch count)?\s+exceeds? (?:the )?(?:maximum|limit)(?: of)?\s*(\d+)\s*patches/iu.exec(message)
    if (patches) {
      const maxPatches = Number(patches[1])
      if (Number.isSafeInteger(maxPatches) && maxPatches > 0) return { maxPatches }
    }
  }
  return undefined
}

// Main-local evidence survives the raw adapter without widening the Core wire contract.
const failures = new WeakMap<object, ProviderRequestFailure>()
const refusedConnections = new WeakSet<object>()

export function connectionWasRefused(event: HarnessModelEvent) {
  return refusedConnections.has(event)
}

const BILLING_ERROR_CODE_RE = /(?:^|\s)(?:insufficient_quota|insufficient_balance|billing_hard_limit_reached|credit_balance_exhausted|billing_error|spend_limit_reached|enforced_spend_limit_reached|contract_spend_limit_reached|linked_organization_spend_limit_reached)(?:\s|$)/u
const ANTHROPIC_CREDIT_BALANCE_RE = /\byour credit balance is too low\b/iu

export function isTransientProviderStatus(status: number | undefined): boolean {
  return status === 408 || status === 409 || status === 429 || (status !== undefined && status >= 500 && status <= 599)
}

// Bailian reuses insufficient_quota for TPS/TPM saturation as well as exhausted credit.
export function isBailianTokenLimit(route: FailureRoute, error: object): boolean {
  return route.provider === 'qwen' && !route.protocolAdapterId && !route.oauthCredentials
    && !isBailianTokenPlanEndpoint(route.baseUrl)
    && matchesOfficialAutoResponsesAllowlist(route.provider, route.baseUrl)
    && extractErrorCodes(error).includes('insufficient_quota')
    && extractErrorMessages(error).some(message =>
      /^(?:you exceeded your current quota, please check your plan and billing details|allocated quota exceeded, please increase your quota limit)\.?$/iu.test(message.trim()))
}

// https://docs.volcengine.com/docs/ark/error-codes — QuotaExceeded alone can also mean a full queue.
function arkLimitReason(codes: string[]) {
  if (codes.includes('setlimitexceeded')) return 'usage_paused'
  if (codes.includes('modelaccountconcurrentrequestslimitexceeded')) return 'concurrency'
  if (codes.includes('modelaccounttpdratelimitexceeded')) return 'tpd'
  if (codes.includes('accountquotaexceeded')) return 'account_limit'
  if (codes.includes('requestbursttoofast')) return 'burst'
  if (codes.includes('ratelimitexceeded.endpointrpmexceeded') || codes.includes('modelaccountrpmratelimitexceeded')
    || codes.includes('apiaccountrpmratelimitexceeded')) return 'rpm'
  if (codes.includes('ratelimitexceeded.endpointtpmexceeded') || codes.includes('ratelimitexceeded.endpointflextpmexceeded')
    || codes.includes('modelaccounttpmratelimitexceeded') || codes.includes('modelaccountflextpmratelimitexceeded')) return 'tpm'
  if (codes.includes('accountratelimitexceeded')) return 'throughput'
  return undefined
}

function failureKind(error: object, status: number, codes: string[], route?: FailureRoute): NonNullable<ProviderRequestFailure['kind']> {
  if (status === 401) return 'authentication'
  // TokenHub's session code takes precedence over a generic billing type, which would rotate credentials.
  if (status === 410 && route && hunyuanErrorStatus(route, error) === 410) return 'request'
  if (status === 429 && route) {
    if (isBailianTokenLimit(route, error)) return 'rate_limit'
    const { provider, baseUrl } = route
    if (provider === 'moonshotai' && officialDualProtocolEndpoints(provider, baseUrl)
      && codes.includes('exceeded_current_quota_error')) return 'billing'
    if (provider === 'zhipuai' && (isOfficialGlmChatEndpoint(baseUrl) || matchesOfficialAutoResponsesAllowlist(provider, baseUrl))) {
      if (codes.includes('1113')) return 'billing'
      if (codes.includes('1311')) return 'request'
    }
  }
  // A generic RESOURCE_EXHAUSTED / quota-exceeded message is not billing proof.
  if (
    status === 402
    || BILLING_ERROR_CODE_RE.test(codes.join(' '))
    || (status === 400 && extractErrorMessages(error).some((message) => ANTHROPIC_CREDIT_BALANCE_RE.test(message)))
  ) {
    return 'billing'
  }
  if (status === 429) return 'rate_limit'
  return isTransientProviderStatus(status) ? 'transient' : 'request'
}

function rejectedRequestLimit(error: object, status: number): number | undefined {
  if (status !== 400 && status !== 413) return undefined
  for (const message of extractErrorMessages(error)) {
    // Only an explicit whole-body limit with units is actionable. A bare 413,
    // token/context limit, image count or an observed request size is not one.
    const prefix = /\b(?:request(?: body)?|payload)(?: size)?\s+exceeds?\s+(?:the\s+)?/iu.exec(message)
    if (!prefix) continue
    const remainder = message.slice(prefix.index + prefix[0].length)
    const match = /^(?:max(?:imum)?(?: allowed)?(?: size)?|limit)(?: of| is|:)?\s+(\d+(?:\.\d+)?)\s*(bytes|KiB|MiB|KB|MB)\b/iu.exec(remainder)
      ?? /^(\d+(?:\.\d+)?)\s*(bytes|KiB|MiB|KB|MB)\s+(?:maximum|limit)\b/iu.exec(remainder)
    if (!match) continue
    const unit = match[2]!.toLowerCase()
    const multiplier = unit === 'mib' ? 1024 ** 2 : unit === 'mb' ? 1000 ** 2 : unit === 'kib' ? 1024 : unit === 'kb' ? 1000 : 1
    const bytes = Math.floor(Number(match[1]) * multiplier)
    if (Number.isSafeInteger(bytes) && bytes > 0) return bytes
  }
  return undefined
}

function subscriptionResetDelay(error: object): number | undefined {
  const { root, nested, inner } = unwrapErrorEnvelope(error)
  for (const detail of [inner, nested, root]) {
    if (detail?.type !== 'usage_limit_reached' && detail?.code !== 'usage_limit_reached') continue
    const seconds = detail.resets_at
    if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || !Number.isSafeInteger(seconds * 1000)) continue
    const delay = seconds * 1000 - Date.now()
    if (delay > 0) return delay
  }
  return undefined
}

export function withProviderRequestFailure<T extends HarnessModelEvent>(event: T, error: unknown, config?: FailureRoute): T {
  if (!error || typeof error !== 'object') return event
  const { root, nested, inner } = unwrapErrorEnvelope(error)
  const status = root.status ?? root.statusCode
  const activityObserved = root.activityObserved === true || nested?.activityObserved === true
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 100 || status > 599) {
    if (event.type === 'error' && activityObserved) {
      return inheritProviderRequestFailure({ ...event, retryable: false }, event)
    }
    if (event.type === 'error') {
      const seen = new Set<object>()
      let cause: unknown = error
      while (isRecord(cause) && !seen.has(cause)) {
        if (cause.code === 'ECONNREFUSED') { refusedConnections.add(event); break }
        seen.add(cause)
        cause = cause.cause
      }
    }
    if (event.type === 'error' && isNetworkUnreachable(error)) {
      return inheritProviderRequestFailure({ ...event, failure: { kind: 'network_unreachable' }, retryable: true }, event)
    }
    return event
  }
  const delay = providerRetryAfterMs(root.headers) ?? providerRetryAfterMs(nested?.headers)
  const imageLimits = rejectedImageLimits(error, status)
  const requestMaxBytes = rejectedRequestLimit(error, status)
  const route = config?.protocolAdapterId || config?.oauthCredentials ? undefined : config
  const codes = extractErrorCodes(error)
  const limit = status === 429 && route?.provider === 'volcengine' && isOfficialArkEndpoint(route.baseUrl)
    ? arkLimitReason(codes) : undefined
  const kind = limit === 'usage_paused' ? 'request' : failureKind(error, status, codes, route)
  const veto = (route?.provider === 'anthropic' && isOfficialAnthropicMessagesBaseUrl(route.baseUrl)
    || route?.provider === 'openai' && !!resolveOfficialOpenAIEndpoint(route.baseUrl))
    && String(readHeaderValue(root.headers, 'x-should-retry') ?? readHeaderValue(nested?.headers, 'x-should-retry')).trim().toLowerCase() === 'false'
  const rampLimit = status === 429 && route?.provider === 'xai' && isOfficialXaiEndpoint(route.baseUrl)
    && codes.includes('slow_down')
  const directRetryAfterMs = [root.retryAfterMs, root.retry_after_ms, nested?.retry_after_ms, inner?.retry_after_ms]
    .find((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0)
  const resetDelay = kind === 'rate_limit' ? subscriptionResetDelay(error) : undefined
  const advised = delay ?? directRetryAfterMs
  const retryAfterMs = resetDelay === undefined ? advised : Math.max(resetDelay, advised ?? 0)
  const result = event.type === 'error' ? { ...event,
    ...(limit ? { code: `provider_${limit}_http_429` } : {}),
    ...(veto || kind === 'authentication' || kind === 'billing' || (status === 429 && kind === 'request') || activityObserved ? { retryable: false } : {}),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  } as T : event
  inheritOverflowLimit(result, event)
  failures.set(result, Object.freeze({
    status, kind,
    // https://help.aliyun.com/zh/model-studio/token-plan-faq
    ...(kind === 'billing' && codes.includes('insufficient_quota') && isBailianTokenPlanEndpoint(route?.baseUrl)
      ? { sharedQuotaExhausted: true as const } : {}),
    ...(veto || rampLimit ? { preventFailover: true as const } : {}),
    ...(imageLimits ? { imageLimits } : {}),
    ...(requestMaxBytes === undefined ? {} : { requestMaxBytes }),
    ...(activityObserved ? { activityObserved: true } : {}),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  }))
  return result
}

export function readProviderRequestFailure(event: HarnessModelEvent): ProviderRequestFailure | undefined {
  return failures.get(event)
}

/** Routing can switch credentials even on a non-retryable 401. Block both
 * recovery paths once the provider has started work, keeping the original intact. */
export function afterProviderActivity(event: HarnessModelEvent): HarnessModelEvent {
  if (event.type !== 'error') return event
  const evidence = failures.get(event)
  if (!event.retryable && (!evidence || evidence.activityObserved)) return event
  const result = inheritProviderRequestFailure({ ...event, retryable: false }, event)
  if (evidence) failures.set(result, Object.freeze({ ...evidence, activityObserved: true }))
  return result
}

const UNREACHABLE_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN'])
const CHROMIUM_UNREACHABLE_MESSAGE_RE = /\bnet::ERR_(?:INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE)\b/iu

function isNetworkUnreachable(error: unknown): boolean {
  const seen = new Set<object>()
  while (error && typeof error === 'object' && !seen.has(error)) {
    seen.add(error)
    if ('code' in error && typeof error.code === 'string' && UNREACHABLE_CODES.has(error.code)) return true
    if ('message' in error && typeof error.message === 'string' && CHROMIUM_UNREACHABLE_MESSAGE_RE.test(error.message)) return true
    error = 'cause' in error ? error.cause : undefined
  }
  return false
}

const RETRYABLE_SOCKET_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])

const RETRYABLE_TRANSPORT_MESSAGE_RE =
  /\bnet::ERR_(?:CONNECTION_(?:CLOSED|RESET|ABORTED|TIMED_OUT|REFUSED)|TIMED_OUT|NETWORK_CHANGED|INTERNET_DISCONNECTED|NAME_NOT_RESOLVED|ADDRESS_UNREACHABLE|EMPTY_RESPONSE|PROXY_CONNECTION_FAILED|TUNNEL_CONNECTION_FAILED|HTTP2_(?:PING_FAILED|PROTOCOL_ERROR|SERVER_REFUSED_STREAM)|QUIC_PROTOCOL_ERROR)\b|(?:^|\b)(?:fetch failed|failed to fetch|networkerror\b|premature close|websocket (?:closed|disconnected)|socket hang up|econnreset|econnrefused|etimedout)/iu

const NON_RETRYABLE_REDIRECT_MESSAGE_RE =
  /\b(?:unexpected redirect|redirect mode is set to error|net::ERR_(?:UNSAFE_REDIRECT|TOO_MANY_REDIRECTS|INVALID_REDIRECT))\b/iu

/**
 * Recognizes transient SDK, Chromium `electron.net.fetch`, and Undici/Node socket
 * failures, including SSE response-body stream drops (`net::ERR_CONNECTION_CLOSED`)
 * that occur after HTTP 200 headers arrive and are therefore not wrapped in `APIConnectionError`.
 */
export function isRetryableTransportConnectionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const seen = new Set<object>()
  let current: unknown = error
  let matched = false
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    if (current instanceof SyntaxError || current instanceof APIUserAbortError
        || 'name' in current && current.name === 'AbortError'
        || 'status' in current && typeof current.status === 'number'
        || 'statusCode' in current && typeof current.statusCode === 'number'
        || 'message' in current && typeof current.message === 'string' && NON_RETRYABLE_REDIRECT_MESSAGE_RE.test(current.message)) {
      return false
    }
    if (current instanceof APIConnectionError
        || 'name' in current && (current.name === 'APIConnectionError' || current.name === 'APIConnectionTimeoutError')) matched = true
    if ('code' in current && typeof current.code === 'string'
        && (UNREACHABLE_CODES.has(current.code) || RETRYABLE_SOCKET_CODES.has(current.code))) matched = true
    if ('message' in current && typeof current.message === 'string' && RETRYABLE_TRANSPORT_MESSAGE_RE.test(current.message)) matched = true
    current = 'cause' in current ? current.cause : undefined
  }
  return matched
}

/** Keep routing/side-effect evidence when a Host observer adds an explanatory message. */
export function inheritProviderRequestFailure<T extends HarnessModelEvent>(event: T, source: HarnessModelEvent): T {
  inheritOverflowLimit(event, source)
  if (refusedConnections.has(source)) refusedConnections.add(event)
  const evidence = failures.get(source)
  if (evidence) failures.set(event, evidence)
  return event
}
