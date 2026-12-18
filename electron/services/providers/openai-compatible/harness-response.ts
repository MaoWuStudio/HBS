// SPDX-License-Identifier: MPL-2.0
import { withOverflowLimit } from '../protocol/provider-overflow-evidence'
import { compatibleErrorStatus, inferOpenAIProtocolErrorStatus } from '../protocol/openai-protocol-error'
import {
  buildHarnessUsageEvent,
  createHarnessModelErrorEvent,
  normalizeAssembledHarnessToolCalls,
  parseHarnessJsonObjectFinalOutput,
} from '../protocol/harness-model-primitives'
import { isTransientProviderStatus, isRetryableTransportConnectionError, withProviderRequestFailure } from '../protocol/provider-request-failure'
import OpenAI from 'openai'
import { unwrapVertexTokenError } from '../auth/google-vertex-auth'
import {
  HarnessAbortError,
  cloneFrozenJsonValue,
  type HarnessModelEvent,
  type HarnessToolCall,
  type JsonObject,
  type ObjectJsonSchema,
} from '@hongbaoshu/harness-core'
import { readGoogleVertexEndpoint } from '@shared/providers/googleVertex'
import { resolveCompatibleModelPolicy } from '@shared/providers/capabilities/resolve'
import type { ProviderConfig } from '../../ai/types'
import { normalizeOpenAIFinalOutputValue } from '../protocol/openai-final-output-schema'
import { estimateProviderImageTokens } from '../../ai/provider-image-token-estimate'
import { FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE, isProviderContextWindowExceeded } from '../../../../shared/providers/provider-context-window-error'
import { ProviderStreamIdleTimeoutError } from '../../../../shared/providers/provider-stream-idle-timeout'
import { buildProviderRequestManifest } from '../protocol/provider-request-manifest'
import { publishProviderRequestManifest } from '../protocol/provider-request-manifest-observer'
import { type ChatCompletionTurn as ProviderTurn } from '@hongbaoshu/ai'
import { resolveOpenAICompatibleProviderProfile } from '../../../../shared/providers/openai-compatible/openai-compatible-provider-profile'
import { providerRequestContainsImage, readProviderErrorStatus } from './openai-compatible-request-transport'
import { classifyProviderHostedSearchUnsupported } from '../protocol/provider-hosted-search-error'
import { isOfficialCompatibleJsonSchemaEndpoint, isLiveRecord, projectHistoricalToolCall } from './harness-contract'

export const responseError = createHarnessModelErrorEvent

export function abortError(): HarnessAbortError {
  return new HarnessAbortError('OpenAI-compatible request was cancelled.')
}

function resolveContextWindowOverflowAdapter(
  config: Readonly<ProviderConfig>,
): 'google-openai-compatible' | 'openai-compatible' {
  const provider = config.provider.trim().toLowerCase()
  if (provider === 'google' && isOfficialCompatibleJsonSchemaEndpoint('google', config.baseUrl)) {
    return 'google-openai-compatible'
  }
  if (provider === 'google-vertex') {
    try {
      readGoogleVertexEndpoint(config.baseUrl)
      return 'google-openai-compatible'
    } catch {
      return 'openai-compatible'
    }
  }
  return 'openai-compatible'
}

/** Known interruptions can carry a complete-looking tool draft. They take
 * precedence over any attempt to repair malformed arguments or replay the turn. */
export function chatInterruption(provider: string, reason: string | undefined): HarnessModelEvent | undefined {
  if (provider === 'zhipuai' && reason === 'model_context_window_exceeded') {
    return responseError('openai_compatible_context_window_exceeded', FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE,
      false, { kind: 'context_window_exceeded' })
  }
  if ((provider === 'deepseek' && (reason === 'insufficient_system_resource' || reason === 'aborted'))
    || (provider === 'zhipuai' && reason === 'network_error')
    || (provider === 'xiaomi_mimo' && reason === 'repetition_truncation')) {
    return responseError(provider + '_' + reason, 'Provider interrupted generation (' + reason + ').')
  }
  return undefined
}

export function transportError(
  failure: unknown,
  config: Readonly<ProviderConfig>,
  hostedSearchRequested = false,
): HarnessModelEvent {
  const error = unwrapVertexTokenError(config.provider, failure)
  // The SDK wraps fetch-stage failures as connection errors. Adapter failures are local and must not enter network retry.
  const adapterError = error instanceof OpenAI.APIConnectionError ? error.cause : error
  if (adapterError instanceof Error && adapterError.name === 'ProviderAdapterError') {
    return responseError('provider_protocol_adapter_failed', adapterError.message)
  }
  if (error instanceof ProviderStreamIdleTimeoutError) {
    return responseError(
      'openai_compatible_stream_idle_timeout',
      'OpenAI-compatible provider stream exceeded its idle timeout.',
      true,
    )
  }
  if (isProviderContextWindowExceeded(error, resolveContextWindowOverflowAdapter(config))) {
    return withOverflowLimit(responseError(
      'openai_compatible_context_window_exceeded',
      FULL_CONTEXT_WINDOW_EXCEEDED_MESSAGE,
      false,
      Object.freeze({ kind: 'context_window_exceeded' }),
    ), error, resolveContextWindowOverflowAdapter(config))
  }
  const detail = error instanceof Error ? error.message
    : error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
      ? error.message : undefined
  if (hostedSearchRequested && classifyProviderHostedSearchUnsupported(error)) {
    return responseError(
      'provider_hosted_search_unsupported',
      detail?.trim() || 'OpenAI-compatible provider rejected hosted search as unsupported.',
      false,
    )
  }
  // The SDK throws stream error envelopes with no HTTP status, even when the frame supplies one.
  const native = isLiveRecord(error) && isLiveRecord(error.error) ? error.error : undefined
  const code = native?.code ?? native?.type
  const routeStatus = compatibleErrorStatus(config, error)
  const frameStatus = readProviderErrorStatus(native)
    ?? routeStatus
    ?? inferOpenAIProtocolErrorStatus(code, detail)
  const httpStatus = readProviderErrorStatus(error)
  const observedStatus = httpStatus ?? frameStatus
  const status = typeof observedStatus === 'number'
    && Number.isSafeInteger(observedStatus)
    && observedStatus >= 100
    && observedStatus <= 599
    ? observedStatus
    : undefined
  const evidence = frameStatus !== undefined && httpStatus === undefined
    ? { status, error: native, headers: isLiveRecord(error) ? error.headers : undefined } : error
  // Only official TokenHub 410001 maps to 410. Retrying the same session would reuse its expired routing ID.
  if (config.provider === 'tencent_hunyuan' && status === 410 && routeStatus === 410) {
    return withProviderRequestFailure(responseError('provider_session_expired_http_410',
      detail?.trim() || 'TokenHub session expired (410001).'), evidence, config)
  }
  const profileFact = status === undefined
    ? undefined
    : resolveOpenAICompatibleProviderProfile(config)
      ?.confirmedServerLimits.httpErrors.find((candidate) => candidate.status === status)
  const connectionFailure = error instanceof OpenAI.APIConnectionError
    || isRetryableTransportConnectionError(error)
  return withProviderRequestFailure(responseError(
    status === undefined
      ? 'openai_compatible_request_failed'
      : `openai_compatible_http_${status}`,
    detail?.trim() || 'OpenAI-compatible provider could not complete the model sampling request.',
    profileFact?.retryable
      ?? (connectionFailure
        || isTransientProviderStatus(status)),
  ), evidence, config)
}

export function normalizedToolCalls(
  turn: Readonly<ProviderTurn>,
): readonly Readonly<HarnessToolCall>[] | null {
  return normalizeAssembledHarnessToolCalls(turn.toolCalls, projectHistoricalToolCall)
}

export function isRecoverableMalformedToolCallTurn(turn: Readonly<ProviderTurn>): boolean {
  if (turn.terminationStatus !== 'completed' || turn.evidenceTruncated || turn.refusalObserved) {
    return false
  }
  if (turn.finishReason !== 'tool_calls' && turn.finishReason !== 'stop') {
    return false
  }
  const errors = turn.protocolEvidence.filter((evidence) => evidence.severity === 'error')
  if (errors.length === 0) {
    return false
  }
  // Non-string wire `function.name` records both `invalid_name` and `missing_name`
  // on the same call, and missing/untrimmed call IDs indicate broken gateway framing.
  if (turn.toolCalls.some((call) => (
    !call.id
    || call.id !== call.id.trim()
    || (
      call.status === 'malformed'
      && call.issues.includes('invalid_name')
      && call.issues.includes('missing_name')
    )
  ))) {
    return false
  }
  return errors.every((evidence) => (
    (evidence.kind === 'malformed_tool_call' && (
      evidence.issue === 'missing_name'
      || evidence.issue === 'invalid_name'
      || evidence.issue === 'name_conflict'
      || evidence.issue === 'arguments_json_depth_exceeded'
      || evidence.issue === 'arguments_json_nodes_exceeded'
    ))
    || (evidence.kind === 'finish_payload_mismatch' && (
      evidence.mismatch === 'tool_calls_finish_without_tool_calls'
      || evidence.mismatch === 'tool_calls_finish_without_ready_tool_calls'
      || (evidence.mismatch === 'tool_calls_payload_with_non_tool_finish' && turn.finishReason === 'stop')
    ))
  ))
}

export function usageEvent(turn: ProviderTurn, config: ProviderConfig, model: string, headers?: Headers): HarnessModelEvent | null {
  const { usage } = turn
  const final = turn.terminationStatus === 'completed'
  if (!headers || usage?.cacheWriteInputTokens === undefined || usage.cacheWriteTokensByTtl || config.oauthCredentials
    || !resolveCompatibleModelPolicy(config, model).kimiImplicitCache) return buildHarnessUsageEvent(usage, { final })

  // Kimi locks the TTL on first write. The request's selected TTL does not prove which bucket was billed.
  const writes: Partial<Record<'5m' | '1h', number>> = {}
  for (const ttl of ['5m', '1h'] as const) {
    const raw = headers.get('Msh-Usage-Cache-Write-Tokens-' + ttl)
    if (raw !== null && /^\d+$/u.test(raw) && Number.isSafeInteger(Number(raw))) writes[ttl] = Number(raw)
  }
  const valid = Object.keys(writes).length > 0 && (writes['5m'] ?? 0) + (writes['1h'] ?? 0) === usage.cacheWriteInputTokens
  return buildHarnessUsageEvent(valid ? { ...usage, cacheWriteTokensByTtl: writes } : usage, { final })
}

/** Capture Provider counters before normalization; absent/null values stay unknown. */
export function nativeDeepSeekUsage(value: unknown): JsonObject | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !('id' in value) || typeof value.id !== 'string' || !('usage' in value)
    || !value.usage || typeof value.usage !== 'object' || Array.isArray(value.usage)) return undefined
  const usage = value.usage as Record<string, unknown>
  const counters: Record<string, number> = {}
  for (const key of ['prompt_tokens', 'completion_tokens', 'prompt_cache_hit_tokens', 'prompt_cache_miss_tokens'] as const) {
    const count = usage[key]
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) counters[key] = count
  }
  const details = usage.prompt_tokens_details
  const cached = details && typeof details === 'object' && 'cached_tokens' in details ? details.cached_tokens : undefined
  const cacheWrite = details && typeof details === 'object' && 'cache_write_tokens' in details ? details.cache_write_tokens : undefined
  const promptDetails = {
    ...(typeof cached === 'number' && Number.isSafeInteger(cached) && cached >= 0 ? { cached_tokens: cached } : {}),
    ...(typeof cacheWrite === 'number' && Number.isSafeInteger(cacheWrite) && cacheWrite >= 0 ? { cache_write_tokens: cacheWrite } : {}),
  }
  if (Object.keys(counters).length === 0 && Object.keys(promptDetails).length === 0) return undefined
  return Object.freeze({ source: 'chat.completion.usage', responseId: value.id, ...counters,
    ...(Object.keys(promptDetails).length > 0 ? { prompt_tokens_details: promptDetails } : {}),
  })
}

export function metadataForTurn(
  turn: Readonly<ProviderTurn>,
  config: Readonly<ProviderConfig>,
  model: string,
  providerRequestId: string | undefined,
  finishReason: string,
): JsonObject {
  return Object.freeze({
    provider: config.provider?.trim() || 'openai-compatible',
    protocol: 'openai-compatible-chat-completions',
    model,
    ...(providerRequestId ? { providerRequestId } : {}),
    finishReason,
    ...(turn.rawFinishReason ? { rawFinishReason: turn.rawFinishReason } : {}),
    ...(turn.usage?.reasoningTokens === undefined
      ? {} : { reasoningTokens: turn.usage.reasoningTokens }),
  })
}

export function publishOpenAICompatibleRequestManifest(
  request: Readonly<Record<string, unknown>>,
  cacheHint: object,
  config: Readonly<ProviderConfig>,
): void {
  const { messages: wireMessages, tools, ...wireOptions } = request
  const messages = Array.isArray(wireMessages) ? wireMessages : []
  const model = typeof request.model === 'string' ? request.model : config.model ?? ''
  const providerImageTokenEstimator = (image: Readonly<{
    detail: 'auto' | 'low' | 'high' | 'original'
    width?: number
    height?: number
  }>) => estimateProviderImageTokens({
    provider: config.provider,
    model,
    image,
  })
  const imageTokenEstimator = providerRequestContainsImage(messages)
    ? providerImageTokenEstimator
    : undefined
  publishProviderRequestManifest(cacheHint, buildProviderRequestManifest({
    protocol: 'openai-compatible',
    operation: 'chat.completions.create',
    messages,
    tools,
    wireRequest: wireOptions,
    model,
    ...(imageTokenEstimator === undefined ? {} : { imageTokenEstimator }),
  }))
}

/** Optional diagnostic identity; compatible gateways may omit or vary it between chunks. */
export function observeProviderRequestId(
  chunk: unknown,
  current: string | undefined,
): string | undefined {
  if (!chunk || typeof chunk !== 'object' || Array.isArray(chunk)) return current
  const value = (chunk as { id?: unknown }).id
  return current ?? (typeof value === 'string' && value.trim() ? value : undefined)
}

export function parseFinalOutputValue(
  content: string,
  schema: Readonly<ObjectJsonSchema>,
): JsonObject | null {
  const detached = parseHarnessJsonObjectFinalOutput(content)
  if (!detached) return null
  try {
    return cloneFrozenJsonValue(
      normalizeOpenAIFinalOutputValue(detached, schema),
    ) as JsonObject
  } catch {
    return null
  }
}
