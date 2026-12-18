// SPDX-License-Identifier: MPL-2.0
import { withOverflowLimit } from '../protocol/provider-overflow-evidence'
import { HarnessAbortError, type HarnessModelEvent } from '@hongbaoshu/harness-core'
import { FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE, isProviderContextWindowExceeded } from '@shared/providers/provider-context-window-error'
import { ProviderStreamIdleTimeoutError } from '@shared/providers/provider-stream-idle-timeout'
import { readProviderUpstreamHttpStatus, redactProviderConfigSecrets } from '../protocol/harness-model-primitives'
import type { ProviderConfig } from '../../ai/types'
import { classifyProviderHostedSearchUnsupported } from '../protocol/provider-hosted-search-error'
import { isTransientProviderStatus, isRetryableTransportConnectionError, withProviderRequestFailure } from '../protocol/provider-request-failure'

export const BLOCKED_FINISH_REASONS = new Set([
  'SAFETY',
  'RECITATION',
  'PROHIBITED_CONTENT',
  'BLOCKLIST',
  'SPII',
  'IMAGE_SAFETY',
  'IMAGE_PROHIBITED_CONTENT',
  'IMAGE_RECITATION',
  'MODEL_ARMOR',
  'ESCALATION',
  'PUP_LIMITED_DISABLED',
])

export const RETRYABLE_INCOMPLETE_FINISH_REASONS = new Set([
  'MALFORMED_RESPONSE',
  'UNEXPECTED_TOOL_CALL',
  'OTHER',
  'IMAGE_OTHER',
  'FINISH_REASON_UNSPECIFIED',
])

export const PRE_OUTPUT_RETRYABLE_FINISH_ERRORS: Readonly<Record<string, { code: string; prefix: string }>> = Object.freeze({
  MALFORMED_FUNCTION_CALL: {
    code: 'google_malformed_function_call',
    prefix: 'Google Gemini returned a malformed function call',
  },
  MALFORMED_RESPONSE: {
    code: 'google_malformed_response',
    prefix: 'Google Gemini returned a malformed response',
  },
  UNEXPECTED_TOOL_CALL: {
    code: 'google_unexpected_tool_call',
    prefix: 'Google Gemini returned an unexpected tool call',
  },
})

export const readErrorStatus = readProviderUpstreamHttpStatus

function readRetryAfterMs(error: unknown): number | undefined {
  if (!error || typeof error !== 'object') return undefined
  const value = (error as { retryAfterMs?: unknown }).retryAfterMs
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function abortError(): Error {
  return new HarnessAbortError('Google Gemini generateContent request was cancelled.')
}

export function sanitizeGoogleErrorMessage(
  error: unknown,
  config: Readonly<Pick<ProviderConfig, 'apiKey' | 'authToken'>>,
): string | undefined {
  const raw = error instanceof Error
    ? error.message
    : error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
      ? error.message
      : undefined
  const trimmed = raw?.trim()
  if (!trimmed) return undefined
  return redactProviderConfigSecrets(trimmed, config)
}

export function transportError(
  error: unknown,
  hostedSearchRequested: boolean,
  config: Readonly<Pick<ProviderConfig, 'apiKey' | 'authToken'>>,
): HarnessModelEvent {
  const activityObserved = error instanceof Error && 'activityObserved' in error && error.activityObserved === true
  // googleErrorAfterOutput retains the original failure as its cause.
  if (error instanceof ProviderStreamIdleTimeoutError || (activityObserved && error.cause instanceof ProviderStreamIdleTimeoutError)) {
    return Object.freeze({
      type: 'error' as const,
      code: 'google_stream_idle_timeout',
      message: 'Google Gemini stream exceeded its idle timeout.',
      retryable: !activityObserved,
    })
  }
  if (!activityObserved && isProviderContextWindowExceeded(error, 'google-generate-content')) {
    return withOverflowLimit(Object.freeze({
      type: 'error' as const,
      code: 'google_context_window_exceeded',
      message: FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE,
      retryable: false,
      failure: Object.freeze({ kind: 'context_window_exceeded' as const }),
    }), error, 'google-generate-content')
  }
  if (!activityObserved && hostedSearchRequested && classifyProviderHostedSearchUnsupported(error)) {
    return Object.freeze({
      type: 'error' as const,
      code: 'provider_hosted_search_unsupported',
      message: sanitizeGoogleErrorMessage(error, config) ?? 'Google Gemini rejected Google Search grounding as unsupported.',
      retryable: false,
    })
  }
  const status = readErrorStatus(error)
  const retryAfterMs = readRetryAfterMs(error)
  const networkFailure = isRetryableTransportConnectionError(error)
    || (status === undefined && error instanceof Error && /fetch|network|econn|timeout/iu.test(error.message))
  const detail = sanitizeGoogleErrorMessage(error, config)
  return withProviderRequestFailure(Object.freeze({
    type: 'error' as const,
    code: status === undefined ? 'google_request_failed' : `google_http_${status}`,
    message: status === 413
      ? 'Google Gemini rejected the request because it exceeds the endpoint request-size limit (HTTP 413). Original attachments are retained.'
      : detail ?? 'Google Gemini could not complete the model sampling request.',
    retryable: !activityObserved && (networkFailure
      || isTransientProviderStatus(status)),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
  }), error)
}
