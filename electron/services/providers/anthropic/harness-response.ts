// SPDX-License-Identifier: MPL-2.0
import { withOverflowLimit } from '../protocol/provider-overflow-evidence'
import { readProviderUpstreamHttpStatus, redactProviderConfigSecrets } from '../protocol/harness-model-primitives'
import { isTransientProviderStatus, isRetryableTransportConnectionError, withProviderRequestFailure } from '../protocol/provider-request-failure'
import { projectAnthropicWebCitations } from '../protocol/provider-web-citations'
import {
  HarnessAbortError,
  cloneFrozenJsonValue,
  type HarnessModelEvent,
  type HarnessToolCall,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import { GOOGLE_VERTEX_PROVIDER_ID } from '@shared/providers/googleVertex'
import { unwrapVertexTokenError } from '../auth/google-vertex-auth'
import { isRecoverableProviderToolArgumentIssue } from '@shared/providers/providerToolProtocol'
import type { ProviderConfig } from '../../ai/types'
import { findAnthropicMessagesToolTurnLimitError } from './anthropic-bounded-fetch'
import { FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE, isProviderContextWindowExceeded } from '../../../../shared/providers/provider-context-window-error'
import { ProviderStreamIdleTimeoutError } from '../../../../shared/providers/provider-stream-idle-timeout'
import { classifyProviderHostedSearchUnsupported } from '../protocol/provider-hosted-search-error'
import { isMiniMaxMessagesProvider } from './minimax-messages-policy'
import { AnthropicMessagesToolTurnLimitError, normalizeAnthropicMessagesToolTurn } from '@hongbaoshu/ai'
import { type AnthropicMessage, isRecord } from './harness-contract'

export function supportedStopReason(stopReason: unknown): boolean {
  return stopReason === 'end_turn'
    || stopReason === 'stop_sequence'
    || stopReason === 'max_tokens'
    || stopReason === 'model_context_window_exceeded'
    || stopReason === 'tool_use'
    || stopReason === 'pause_turn'
}

export function metadataForMessage(message: AnthropicMessage, content: string, provider: string): JsonObject {
  const reportedSearchRequests = message.usage?.server_tool_use?.web_search_requests
  return Object.freeze({
    provider: provider.trim().toLowerCase(),
    protocol: 'anthropic-messages',
    providerWebCitations: projectAnthropicWebCitations(message.content, content) as unknown as JsonObject,
    ...(typeof message.id === 'string' && message.id ? { providerRequestId: message.id } : {}),
    ...(typeof message.model === 'string' && message.model ? { model: message.model } : {}),
    ...(typeof message.stop_reason === 'string' ? { stopReason: message.stop_reason } : {}),
    ...(typeof reportedSearchRequests === 'number' && Number.isSafeInteger(reportedSearchRequests) && reportedSearchRequests >= 0
      ? { providerReportedUsage: {
          scope: 'request',
          snapshot: 'final',
          toolUnits: { web_search: reportedSearchRequests },
        } } : {}),
  })
}

const errorStatus = readProviderUpstreamHttpStatus

export function abortError(): Error {
  return new HarnessAbortError('Anthropic Messages request was cancelled.')
}

function readAnthropicUpstreamErrorDetail(
  error: unknown,
): { readonly errorType?: string; readonly message?: string } {
  let errorType: string | undefined
  let rawMessage: string | undefined
  if (isRecord(error)) {
    const outerError = isRecord(error.error) ? error.error : undefined
    const innerError = outerError && isRecord(outerError.error) ? outerError.error : outerError
    if (innerError) {
      if (typeof innerError.type === 'string' && innerError.type.trim()) {
        errorType = innerError.type.trim()
      } else if (typeof innerError.code === 'string' && innerError.code.trim()) {
        errorType = innerError.code.trim()
      }
      if (typeof innerError.message === 'string' && innerError.message.trim()) {
        rawMessage = innerError.message.trim()
      }
    }
    if (!errorType && typeof error.type === 'string' && error.type.trim()) {
      errorType = error.type.trim()
    }
    if (!errorType && typeof error.code === 'string' && error.code.trim()) {
      errorType = error.code.trim()
    }
    if (!rawMessage && typeof error.apiMessage === 'string' && error.apiMessage.trim()) {
      rawMessage = error.apiMessage.trim()
    }
    if (!rawMessage && typeof error.message === 'string' && error.message.trim()) {
      rawMessage = error.message.trim()
    }
  } else if (error instanceof Error && error.message.trim()) {
    rawMessage = error.message.trim()
  }
  return {
    ...(errorType ? { errorType } : {}),
    ...(rawMessage ? { message: rawMessage } : {}),
  }
}

function redactAnthropicError(
  text: string,
  config?: Readonly<Pick<ProviderConfig, 'apiKey' | 'authToken'>>,
): string {
  return redactProviderConfigSecrets(
    text
      .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/giu, 'Bearer [REDACTED]')
      .replace(/\bsk-(?:ant-)?[A-Za-z0-9_-]{8,}/gu, '[REDACTED]')
      .replace(/\bAIza[0-9A-Za-z_-]{16,}/gu, '[REDACTED]')
      .replace(/([?&](?:key|api_key|token|access_token|secret)=)[^&\s"']+/giu, '$1[REDACTED]'),
    config,
  )
}

function formatAnthropicUpstreamErrorMessage(
  providerName: string,
  status: number | undefined,
  detail: { readonly errorType?: string; readonly message?: string },
): string {
  const statusLabel = status === undefined ? undefined : `HTTP ${status}`
  const prefix = [
    providerName,
    statusLabel,
    detail.errorType ? `(${detail.errorType})` : undefined,
  ].filter(Boolean).join(' ')
  if (!detail.message) {
    return status === undefined
      ? `${providerName} could not complete the model sampling request.`
      : `${prefix}: request failed.`
  }
  const normalizedMsg = detail.message.replace(/^\d{3}\s+/u, '').trim() || detail.message
  return `${prefix}: ${normalizedMsg}`
}

const anthropicErrorStatuses = new Map<string, number>([
  ['invalid_request_error', 400], ['authentication_error', 401], ['billing_error', 402],
  ['permission_error', 403], ['not_found_error', 404], ['request_too_large', 413],
  ['rate_limit_error', 429], ['api_error', 500], ['timeout_error', 504], ['overloaded_error', 529],
])

// The SDK wraps local transform failures at both the fetch and message-stream boundaries.
export function findAdapterError(error: unknown): Error | undefined {
  const seen = new Set<Error>()
  while (error instanceof Error && !seen.has(error)) {
    if (error.name === 'ProviderAdapterError') return error
    seen.add(error)
    error = error.cause
  }
  return undefined
}

function overlayErrorProperties(
  source: object,
  overrides: Readonly<Record<string, unknown>>,
): object {
  const descriptors: PropertyDescriptorMap = {}
  for (const [key, value] of Object.entries(overrides)) {
    descriptors[key] = { value, enumerable: true, configurable: true, writable: true }
  }
  return Object.create(source, descriptors)
}

export function transportError(
  failure: unknown,
  hostedSearchRequested = false,
  provider = 'anthropic',
  config?: Readonly<Pick<ProviderConfig, 'apiKey' | 'authToken' | 'baseUrl' | 'protocolAdapterId' | 'oauthCredentials'>>,
  activityObserved = false,
  redactToken?: (text: string) => string,
): HarnessModelEvent {
  const error = unwrapVertexTokenError(provider, failure)
  const providerName = isMiniMaxMessagesProvider(provider)
    ? 'MiniMax'
    : provider.trim().toLowerCase() === GOOGLE_VERTEX_PROVIDER_ID
      ? 'Vertex AI Anthropic'
      : 'Anthropic'
  if (error instanceof ProviderStreamIdleTimeoutError) {
    return Object.freeze({
      type: 'error' as const,
      code: 'anthropic_stream_idle_timeout',
      message: `${providerName} stream exceeded its idle timeout.`,
      retryable: !activityObserved,
    })
  }
  if (isProviderContextWindowExceeded(error, 'anthropic-messages')) {
    return withOverflowLimit(Object.freeze({
      type: 'error' as const,
      code: 'anthropic_context_window_exceeded',
      message: FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE,
      retryable: false,
      failure: Object.freeze({ kind: 'context_window_exceeded' as const }),
    }), error, 'anthropic-messages')
  }
  const protocolLimitError = findAnthropicMessagesToolTurnLimitError(error)
  if (protocolLimitError || error instanceof AnthropicMessagesToolTurnLimitError) {
    return Object.freeze({
      type: 'error' as const,
      code: 'anthropic_messages_protocol_limit_exceeded',
      message: 'Anthropic response exceeded a bounded protocol limit.',
      retryable: false,
    })
  }
  const httpStatus = errorStatus(error)
  const detail = { ...readAnthropicUpstreamErrorDetail(error) }
  if (redactToken && detail.message) detail.message = redactToken(detail.message)
  const inferred = httpStatus === undefined || httpStatus === 200 ? anthropicErrorStatuses.get(detail.errorType ?? '') : undefined
  const status = inferred ?? httpStatus
  if (!activityObserved && hostedSearchRequested && classifyProviderHostedSearchUnsupported(error)) {
    return {
      type: 'error',
      code: 'provider_hosted_search_unsupported',
      message: detail.message
        ? `${providerName} rejected the selected hosted web-search tool as unsupported: ${redactAnthropicError(detail.message, config)}`
        : `${providerName} rejected the selected hosted web-search tool as unsupported.`,
      retryable: false,
    }
  }
  if (error instanceof Error && /^(?:stream ended without producing a Message with role=assistant|request ended without sending any chunks)$/u.test(error.message)) {
    return { type: 'error', code: 'anthropic_stream_early_eof', message: error.message, retryable: !activityObserved }
  }
  const connectionFailure = isRetryableTransportConnectionError(error)
  const errorObject = error && typeof error === 'object' ? error : undefined
  const failureSource = inferred !== undefined
    ? (errorObject
        ? overlayErrorProperties(errorObject, {
            status,
            ...(activityObserved ? { activityObserved: true } : {}),
          })
        : {
            status,
            ...(activityObserved ? { activityObserved: true } : {}),
            error: { type: detail.errorType, message: detail.message },
          })
    : activityObserved && errorObject
      ? overlayErrorProperties(errorObject, { activityObserved: true })
      : error
  return withProviderRequestFailure(Object.freeze({
    type: 'error' as const,
    code: httpStatus === undefined ? 'anthropic_request_failed' : `anthropic_http_${httpStatus}`,
    message: status === 413
      ? `${providerName} rejected the request because it exceeds the selected endpoint request-size limit (HTTP 413). Original attachments are retained.`
      : redactAnthropicError(formatAnthropicUpstreamErrorMessage(providerName, httpStatus, detail), config),
    retryable: !activityObserved && (connectionFailure
      || isTransientProviderStatus(status)),
  }), failureSource, { provider, baseUrl: config?.baseUrl, protocolAdapterId: config?.protocolAdapterId, oauthCredentials: config?.oauthCredentials })
}

export function normalizedToolCalls(message: AnthropicMessage, invalidArguments: ReadonlyMap<string, string>): readonly Readonly<HarnessToolCall>[] | null {
  const turn = normalizeAnthropicMessagesToolTurn(message)
  if (turn.terminationStatus !== 'completed') return null
  const projected: Readonly<HarnessToolCall>[] = []
  for (const call of turn.toolCalls) {
    if (call.status !== 'ready' && !call.issues.every(isRecoverableProviderToolArgumentIssue)) return null
    const argumentsValue = call.status === 'ready' ? cloneFrozenJsonValue(call.parsedArguments as JsonObject) : null
    projected.push(Object.freeze({
      id: call.id,
      name: call.name,
      arguments: argumentsValue,
      argumentsJson: invalidArguments.get(call.id) ?? call.argumentsJson,
    }))
  }
  return Object.freeze(projected)
}
