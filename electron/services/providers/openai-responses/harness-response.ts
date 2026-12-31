// SPDX-License-Identifier: MPL-2.0
import { hasDeepSeekServerToolUsage } from '@shared/providers/capabilities/deepseek'
import { diagnosticServiceTier } from '../../harness/runtime-events/diagnostic-events'
import { isResponsesRemoteExecutionFrame } from './types'
import { mapResponsesUsage } from './stream-aggregator'
import { withOverflowLimit } from '../protocol/provider-overflow-evidence'
import { isRetryableResponsesUpstreamError } from '../protocol/openai-protocol-error'
import {
  buildHarnessUsageEvent,
  createHarnessModelErrorEvent,
  normalizeAssembledHarnessToolCalls,
  readProviderUpstreamHttpStatus,
  safeNonNegativeInteger,
  summarizeProviderHostedActivityCounts,
} from '../protocol/harness-model-primitives'
import { isTransientProviderStatus, isRetryableTransportConnectionError } from '../protocol/provider-request-failure'
import { projectResponsesWebCitations } from '../protocol/provider-web-citations'
import {
  HarnessAbortError,
  isJsonObject,
  type HarnessModelEvent,
  type HarnessProviderActivity,
  type HarnessToolCall,
  type JsonObject,
} from '@hongbaoshu/harness-core'
import type { ProviderConfig } from '../../ai/types'
import {
  type OpenAIResponsesProviderTurn,
  type OpenAIResponsesRequestBody,
  type OpenAIResponsesStreamEvent,
} from './index'
import { FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE, isProviderContextWindowExceeded } from '../../../../shared/providers/provider-context-window-error'
import {
  isUnknownResponsesSocketDelivery,
  rejectedSocketContinuationCode,
  isInterruptedResponsesSocket,
} from './responses-websocket'
import type { OpenAIResponsesHostedActivity } from './types'
import { projectHistoricalToolCall, usesOpenAIResponsesFormat } from './harness-contract'

export function isUnsupportedEncryptedReasoningError(error: unknown): boolean {
  const status = errorStatus(error)
  if (status !== 400 && status !== 422) return false
  const detail = error instanceof Error ? error.message : ''
  if (!detail) return false
  if (/reasoning\.encrypted_content|encrypted_content/iu.test(detail)) return true
  return /\binclude\b/iu.test(detail)
    && /(?:unsupported|unknown|unrecognized|invalid|not\s+(?:allowed|supported|permitted|valid)|unexpected|extra\s+inputs)/iu.test(detail)
}

export function withoutEncryptedReasoningInclude(candidate: Readonly<OpenAIResponsesRequestBody>): OpenAIResponsesRequestBody {
  if (!candidate.include?.includes('reasoning.encrypted_content')) return candidate
  const remaining = candidate.include.filter(entry => entry !== 'reasoning.encrypted_content')
  const { include: _include, ...rest } = candidate
  return remaining.length > 0 ? { ...rest, include: remaining } : rest
}

export function normalizedToolCalls(
  turn: Readonly<OpenAIResponsesProviderTurn>,
): readonly Readonly<HarnessToolCall>[] | null {
  return normalizeAssembledHarnessToolCalls(
    turn.toolCalls,
    projectHistoricalToolCall,
    call => (
      turn.outputItems.some(item => (item.type === 'function_call' || item.type === 'custom_tool_call') && item.call_id === call.id && 'async' in item && item.async === true)
        ? { async: true }
        : {}
    ),
  )
}

function reportedCounters(value: unknown, keys: readonly string[]): Record<string, number> {
  const counters: Record<string, number> = {}
  if (isJsonObject(value)) {
    for (const key of keys) {
      const count = safeNonNegativeInteger(value[key])
      if (count !== undefined) counters[key] = count
    }
  }
  return counters
}

export function readCacheDiagnostics(value: unknown): JsonObject | undefined {
  if (!isJsonObject(value)) return
  const result: Record<string, string | number> = reportedCounters(value, ['comparison_reusable_tokens', 'cache_missed_tokens'])
  if (typeof value.type === 'string' && /^[a-z_]+$/u.test(value.type)) result.status = value.type
  if (typeof value.reason === 'string' && /^[a-z_]+$/u.test(value.reason)) result.reason = value.reason
  return Object.keys(result).length ? result : undefined
}

/** Main-only evidence for a single response. Never feed these counters into usage totals. */
export function nativeResponseUsage(event: Readonly<OpenAIResponsesStreamEvent>, openai?: {
  previousResponseId?: string
  request?: Readonly<OpenAIResponsesRequestBody>
}): JsonObject | undefined {
  if (event.type !== 'response.completed' && event.type !== 'response.incomplete' && event.type !== 'response.failed') return undefined
  const response = event.response
  const usage = isJsonObject(response.usage) ? response.usage : undefined
  if (typeof response.id !== 'string' || (!usage && !openai)) return undefined
  const input = usage?.input_tokens_details
  const inputDetails = reportedCounters(input, ['cached_tokens', 'cache_write_tokens'])
  const writes = openai && isJsonObject(input)
    ? reportedCounters(input.cache_write_tokens_details, ['ttl_30m_tokens', 'ttl_12h_tokens']) : {}
  const outputDetails = openai ? reportedCounters(usage?.output_tokens_details, ['reasoning_tokens']) : {}
  const reason = event.type === 'response.incomplete' ? response.incomplete_details?.reason : undefined
  const previous = response.previous_response_id ?? openai?.previousResponseId
  const comparison = openai?.request?.prompt_cache_options?.comparison_response_id
  const requested = diagnosticServiceTier(openai?.request?.service_tier)
  const observed = diagnosticServiceTier(response.service_tier)
  return Object.freeze({
    source: usage ? 'response.usage' : 'response', responseId: response.id,
    ...(openai && {
      ...(typeof previous === 'string' && previous && { previousResponseId: previous }),
      ...(comparison && { comparisonResponseId: comparison }),
      ...(requested && { requestedServiceTier: requested }),
      ...(observed && { service_tier: observed }),
      ...(typeof reason === 'string' && /^[a-z_]+$/u.test(reason) && { incomplete_details: { reason } }),
    }),
    ...reportedCounters(usage, openai ? ['input_tokens', 'output_tokens', 'total_tokens'] : ['input_tokens', 'output_tokens']),
    ...((Object.keys(inputDetails).length || Object.keys(writes).length) && { input_tokens_details: {
      ...inputDetails, ...(Object.keys(writes).length && { cache_write_tokens_details: writes }),
    } }),
    ...(Object.keys(outputDetails).length && { output_tokens_details: outputDetails }),
  })
}

export function hasServerToolUsage(usage: OpenAIResponsesProviderTurn['usage']): boolean {
  return Object.values(usage?.serverSideToolUsage ?? {}).some(count => count > 0)
}

/** A search can appear only in an interim snapshot, with no separate item
 * events. Do not retry a charged operation if a later failure omits it. */
export function hasHostedActivity(event: OpenAIResponsesStreamEvent, provider: string, responseId?: string): boolean {
  if (isResponsesRemoteExecutionFrame(event)) return true
  if (event.type !== 'response.in_progress' && event.type !== 'response.failed'
    && event.type !== 'response.completed' && event.type !== 'response.incomplete') return false
  const { response } = event
  if (responseId && response.id && response.id !== responseId) return false
  if (Array.isArray(response.output) && response.output.some(item => item?.type === 'web_search_call')) return true
  if (provider === 'deepseek') return hasDeepSeekServerToolUsage(response.usage)
  if (provider === 'xai') return hasServerToolUsage(mapResponsesUsage(response.usage))
  if (provider === 'volcengine') {
    const tools = isJsonObject(response.usage) ? response.usage.tool_usage : undefined
    return isJsonObject(tools) && (safeNonNegativeInteger(tools.web_search) ?? 0) > 0
  }
  if (provider !== 'qwen' || !('tool_usage' in response)) return false
  const tools = response.tool_usage
  const search = tools && typeof tools === 'object' && 'web_search' in tools ? tools.web_search : undefined
  const count = search && typeof search === 'object' && 'num_requests' in search ? search.num_requests : undefined
  return typeof count === 'number' && Number.isSafeInteger(count) && count > 0
}

export function responsesUsageEvent(turn: Readonly<Pick<OpenAIResponsesProviderTurn, 'usage'> & Partial<Pick<OpenAIResponsesProviderTurn, 'hostedActivities'>>>, final = false, billing = false): HarnessModelEvent | null {
  if (!turn.usage) return null
  const billingScope = billing
    || (turn.hostedActivities?.length ?? 0) > 0
    || hasServerToolUsage(turn.usage)
  return buildHarnessUsageEvent(turn.usage, { final, billingScope })
}

export function metadataForTurn(
  turn: Readonly<OpenAIResponsesProviderTurn>,
  model: string,
  provider: string,
): JsonObject {
  return Object.freeze({
    provider,
    protocol: 'openai-responses',
    providerWebCitations: projectResponsesWebCitations(turn.outputItems, turn.content,
      ['openai', 'openai-codex', 'xai', 'deepseek'].includes(provider) ? 'unicode_code_points' : 'utf16') as unknown as JsonObject,
    ...(turn.visitedSources.length > 0 ? { providerVisitedSources: turn.visitedSources as unknown as JsonObject[] } : {}),
    ...(turn.hostedActivities.length > 0 ? {
      providerHostedActivityCounts: summarizeProviderHostedActivityCounts(turn.hostedActivities),
    } : {}),
    ...(provider === 'xai' && (turn.usage?.costInUsdTicks !== undefined || turn.usage?.serverSideToolUsage !== undefined) ? {
      providerReportedUsage: {
        scope: 'request',
        snapshot: 'final',
        ...(turn.usage.costInUsdTicks === undefined ? {} : { cost: {
          field: 'cost_in_usd_ticks',
          value: turn.usage.costInUsdTicks,
          unit: 'usd_ticks',
          usdPerUnit: 1e-10,
          includes: ['tokens', 'server_tools'],
        } }),
        ...(turn.usage.serverSideToolUsage === undefined ? {} : { toolUnits: turn.usage.serverSideToolUsage }),
      },
    } : {}),
    model,
    ...(turn.responseId ? { providerRequestId: turn.responseId } : {}),
    finishReason: turn.finishReason,
    providerTerminalStatus: turn.terminalStatus,
    ...(turn.error ? { providerProtocolError: { ...turn.error } } : {}),
  })
}

export function declaresWebSearch(request: Readonly<OpenAIResponsesRequestBody>): boolean {
  return request.tools?.some((tool: { type: string }) => tool.type === 'web_search' || tool.type === 'deepseek_web_search') === true
}

export function projectHostedActivity(
  activity: Readonly<OpenAIResponsesHostedActivity>,
  config: Readonly<ProviderConfig>,
  request: Readonly<OpenAIResponsesRequestBody>,
  responseId?: string,
): HarnessProviderActivity {
  const declared = declaresWebSearch(request)
  return {
    id: activity.id,
    tool: 'web_search',
    provider: config.provider,
    protocol: 'openai-responses',
    status: activity.status,
    declared,
    ...(activity.nativeId ? { nativeId: activity.nativeId } : {}),
    ...(responseId ? { responseId } : {}),
    nativeType: 'web_search_call',
    ...(activity.rawStatus ? { rawStatus: activity.rawStatus } : {}),
    ...(activity.action ? { action: activity.action } : {}),
    ...(activity.query ? { query: activity.query } : {}),
    ...(activity.sources ? { sources: activity.sources } : {}),
    details: {
      outputIndex: activity.outputIndex,
      ...(activity.statusEvidence ? { statusEvidence: activity.statusEvidence } : {}),
      ...(!declared ? { evidence: 'observed_without_request_declaration' } : {}),
      ...(activity.error ? { error: activity.error } : {}),
    },
  }
}

export const responseError = createHarnessModelErrorEvent

export const errorStatus = readProviderUpstreamHttpStatus

export function responsesErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const detail = error as { code?: unknown; error?: unknown }
  const code = detail.code ?? (isJsonObject(detail.error) ? detail.error.code : undefined)
  return typeof code === 'string' ? code : undefined
}

export function transportError(error: unknown, provider: string, fallbackStatus?: number): HarnessModelEvent {
  if (isUnknownResponsesSocketDelivery(error)) {
    return responseError(
      'openai_websocket_delivery_unknown',
      `Responses WebSocket ended after submission. Delivery could not be confirmed. ${error.message}`,
      isInterruptedResponsesSocket(error),
    )
  }
  if (isProviderContextWindowExceeded(error, provider === 'openai-codex' ? 'openai-codex' : 'xai-responses')) {
    return withOverflowLimit(responseError(
      'xai_context_window_exceeded',
      FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE,
      false,
      Object.freeze({ kind: 'context_window_exceeded' }),
    ), error, provider === 'openai-codex' ? 'openai-codex' : 'xai-responses')
  }
  const status = errorStatus(error) ?? fallbackStatus
  // The SDK throws some top-level SSE error frames instead of yielding them.
  // Preserve their structured code as well as response.failed projections.
  const upstreamCode = responsesErrorCode(error)
  if (provider === 'openai-codex' && error instanceof Error) {
    // The failed socket is evicted by the transport. Core retries the sample
    // with full history, including results from tools it already ran.
    const rejection = rejectedSocketContinuationCode(error)
    if (rejection) return responseError(rejection, error.message, true)
  }
  const connectionFailure = isRetryableTransportConnectionError(error)
  const activityObserved = error instanceof Error && 'activityObserved' in error && error.activityObserved === true
  return responseError(
    status === undefined ? upstreamCode ?? 'xai_request_failed' : `xai_http_${status}`,
    (usesOpenAIResponsesFormat(provider) || status === undefined) && error instanceof Error ? error.message : 'xAI could not complete the model sampling request.',
    !activityObserved && (connectionFailure
      || isRetryableResponsesUpstreamError(upstreamCode, error instanceof Error ? error.message : undefined)
      || isTransientProviderStatus(status)),
  )
}

export function abortError(): Error {
  return new HarnessAbortError('xAI Responses request was cancelled.')
}
