// SPDX-License-Identifier: MPL-2.0
import { createHash, createHmac } from 'node:crypto'

import OpenAI from 'openai'
import { matchesOfficialAutoResponsesAllowlist } from '@shared/providers/openaiProtocol'
import type { ProviderAdapterTransport } from '../adapters/provider-adapter-transport'
import { readOpenAIBufferedInference } from '../protocol/openai-inference-client'

import type { ProviderConfig } from '../../ai/types'
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import { isOfficialHunyuanEndpoint } from '@shared/providers/capabilities/hunyuan'
import { chatRouteParameters, resolveCompatibleModelPolicy } from '@shared/providers/capabilities/resolve'
import { isKimiPromptCacheTtl } from '@shared/providers/kimiPromptCacheTtl'
import { resolveOpenAIChatCacheTtl, unmarkedOpenAIContent } from '../openai-responses/prompt-cache-policy'
import {
  ProviderStreamIdleTimeoutError,
  resolveProviderStreamIdleTimeoutMs,
} from '../../../../shared/providers/provider-stream-idle-timeout'
import { assertProviderToolTransactions } from '../../../../shared/providers/provider-tool-transaction-preflight'
import { getProviderVcrMode, isProviderVcrReplayRequired, runProviderVcr } from '../testing/provider-vcr-harness'
import {
  resolveOpenAICompatibleProviderProfile,
} from '../../../../shared/providers/openai-compatible/openai-compatible-provider-profile'

export const PROVIDER_IMAGE_DATA_URL_RE =
  /^data:(image\/(?:png|jpeg|gif|webp));base64,([a-z0-9+/=]+)$/i

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

export function streamUsageRequestOptions() {
  return { stream_options: { include_usage: true } }
}

export function isAsyncIterableCompletion(
  value: unknown,
): value is AsyncIterable<Record<string, unknown>> {
  return value !== null
    && typeof value === 'object'
    && Symbol.asyncIterator in value
}

export function readProviderErrorStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined
  const status = error.status ?? error.statusCode
  return typeof status === 'number' && Number.isFinite(status) ? status : undefined
}

export function providerRequestContainsImageData(value: unknown): boolean {
  if (typeof value === 'string') return PROVIDER_IMAGE_DATA_URL_RE.test(value)
  if (Array.isArray(value)) return value.some(providerRequestContainsImageData)
  if (!isRecord(value)) return false
  return Object.values(value).some(providerRequestContainsImageData)
}

/** Detects Provider-visible image parts without treating arbitrary URL text as media. */
export function providerRequestContainsImage(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(providerRequestContainsImage)
  if (!isRecord(value)) return false
  if (
    value.type === 'image_url'
    && isRecord(value.image_url)
    && typeof value.image_url.url === 'string'
  ) return true
  return Object.values(value).some(providerRequestContainsImage)
}

export function redactProviderImageDataForVcr(value: unknown): unknown {
  if (typeof value === 'string') {
    const match = PROVIDER_IMAGE_DATA_URL_RE.exec(value)
    if (!match) return value
    const digest = createHash('sha256').update(match[2], 'base64').digest('hex')
    return `data:${match[1].toLowerCase()};base64,[redacted:sha256:${digest}]`
  }
  if (Array.isArray(value)) return value.map(redactProviderImageDataForVcr)
  if (!isRecord(value)) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, redactProviderImageDataForVcr(entry)]),
  )
}

function chatPromptCacheKey(config: ProviderConfig, sessionId?: string): string | undefined {
  const session = sessionId?.trim()
  if (!session || config.protocolAdapterId || config.oauthCredentials) return undefined
  const provider = config.provider.trim().toLowerCase()
  return chatRouteParameters(config).promptCacheKey ? createHash('sha256').update('hbs:' + provider + '-prompt-cache:v1\0').update(session).digest('hex') : undefined
}

/** Forks share the conversation cache key, but TokenHub routes each actual session separately.
 * https://cloud.tencent.com/document/product/1823/131410 */
export function hunyuanSessionFetch(config: ProviderConfig, sessionId: string): ((send: typeof fetch) => typeof fetch) | undefined {
  if (config.provider !== 'tencent_hunyuan' || config.protocolAdapterId || config.oauthCredentials
    || !isOfficialHunyuanEndpoint(config.baseUrl) || !sessionId.trim()) return undefined
  const credential = config.authToken || config.apiKey
  if (!credential) return undefined
  // Replacing the key in the same saved entry also starts a new routing identity.
  const id = createHmac('sha256', credential).update('hbs:tokenhub-session:v1\0')
    .update(config.credentialIdentity || config.apiKeyEntryId || '').update('\0').update(sessionId).digest('hex')
  return send => (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    const path = '/chat/completions'
    if (!url.endsWith(path) || url === path || !isOfficialHunyuanEndpoint(url.slice(0, -path.length))) return send(input, init)
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    if (headers.has('X-Session-ID')) return send(input, init)
    headers.set('X-Session-ID', id)
    return send(input, { ...init, headers })
  }
}

function withoutChatBreakpoints(item: unknown): unknown {
  if (!isRecord(item)) return item
  const content = unmarkedOpenAIContent(item.content)
  return content ? { ...item, content } : item
}

export function normalizeOpenAICompatibleHarnessCompletionRequest(
  request: Readonly<Record<string, unknown>>,
  input: Readonly<{
    providerConfig: ProviderConfig
    sessionId?: string
  }>,
): Record<string, unknown> {
  const providerProfile = resolveOpenAICompatibleProviderProfile(input.providerConfig)
  const normalizedBaseRequest = providerProfile
    ? { ...providerProfile.normalizeRequestParameters(request).parameters }
    : { ...request }
  const config = input.providerConfig
  if (!('prompt_cache_key' in normalizedBaseRequest)) {
    const key = chatPromptCacheKey(config, input.sessionId)
    if (key) normalizedBaseRequest.prompt_cache_key = key
  }
  if (config.openaiChatPromptCacheTtl === 'off' && typeof normalizedBaseRequest.model === 'string'
    && resolveOpenAIChatCacheTtl(config, normalizedBaseRequest.model) === 'off') {
    normalizedBaseRequest.prompt_cache_options = { mode: 'explicit' }
    delete normalizedBaseRequest.prompt_cache_retention
    const { messages, prediction } = normalizedBaseRequest
    if (Array.isArray(messages)) normalizedBaseRequest.messages = messages.map(withoutChatBreakpoints)
    if (prediction !== undefined) normalizedBaseRequest.prediction = withoutChatBreakpoints(prediction)
  }
  if (!('prompt_cache_options' in normalizedBaseRequest) && !config.oauthCredentials
    && isKimiPromptCacheTtl(config.kimiChatPromptCacheTtl) && typeof normalizedBaseRequest.model === 'string'
    && resolveCompatibleModelPolicy(config, normalizedBaseRequest.model).kimiImplicitCache) {
    normalizedBaseRequest.prompt_cache_options = { mode: 'implicit', ttl: config.kimiChatPromptCacheTtl }
  }
  return normalizedBaseRequest
}

export function awaitProviderCompletionStart<T>(
  completion: PromiseLike<T>,
  options: Readonly<{
    signal: AbortSignal
    timeoutMs?: number
    onTimeout?: () => void
  }>,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const cleanup = () => {
      if (timer) clearTimeout(timer)
      options.signal.removeEventListener('abort', handleAbort)
    }
    const settle = (callback: () => void) => {
      if (settled) return
      settled = true
      cleanup()
      callback()
    }
    const handleAbort = () => settle(() => {
      reject(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' }))
    })

    if (options.signal.aborted) {
      handleAbort()
      return
    }
    options.signal.addEventListener('abort', handleAbort, { once: true })
    if (options.timeoutMs !== undefined) {
      timer = setTimeout(() => {
        settle(() => reject(new ProviderStreamIdleTimeoutError()))
        queueMicrotask(() => options.onTimeout?.())
      }, options.timeoutMs)
    }
    Promise.resolve(completion).then(
      (value) => settle(() => resolve(value)),
      (error) => settle(() => reject(error)),
    )
  })
}

type OutputField = 'max_tokens' | 'max_completion_tokens'
type OptionalField = 'stream_options' | 'reasoning_effort' | 'temperature' | 'top_p'
type Correction = { omit: OptionalField } | { from: OutputField; to: OutputField }
const learnedCorrections = new Map<string, Correction[]>()

function applyCorrection(body: Record<string, unknown>, change: Correction) {
  if ('omit' in change) {
    delete body[change.omit]
  } else if (Object.hasOwn(body, change.from) && !Object.hasOwn(body, change.to)) {
    body[change.to] = body[change.from]
    delete body[change.from]
  }
}

/** Only an explicit rejection before sampling may correct the next send. Never
 * retry an invalid value or drop the requested token limit. */
function parameterCorrection(error: unknown, status: number | undefined, body: Record<string, unknown>): Correction | undefined {
  if (!isRecord(error) || (status !== 400 && status !== 422) || error.activityObserved) return undefined
  const detail = isRecord(error.error) ? error.error : error
  if (detail.activityObserved) return undefined
  const message = typeof detail.message === 'string' ? detail.message : ''
  if (/unsupported_value|invalid_value|invalid_type|type_error/u.test(String(detail.code))
    || /\b(?:in combination with|together with)\b/iu.test(message)
    || /(?:unsupported|invalid) (?:value|type)\b|\b(?:not supported|unsupported|not permitted|not allowed) (?:with|when|unless|if|for values?)\b/iu.test(message)) return undefined

  // Preserve a complete field path. A rejected nested tool property can have
  // the same name as a valid top-level sampling option. Only a sentence-final dot is punctuation.
  const topLevel = (name: string) => name === 'stream_options.include_usage' ? 'stream_options' : name
  const named = /(?:unknown|unsupported|unrecognized|unexpected) (?:request )?(?:parameter|field|argument|keyword argument)[: ]+['"\x60]?([\w-]+(?:\.[\w-]+)*)(?=$|[\s'"\x60,:;)]|\.(?:\s|$))/iu.exec(message)?.[1]
    ?? /(?:^|\s)['"\x60]?([\w-]+(?:\.[\w-]+)*)['"\x60]? (?:is |was )?(?:not supported|unsupported|not permitted|not allowed|unrecognized)\b/iu.exec(message)?.[1]
  let field = named && topLevel(named)
  if (Array.isArray(detail.detail)) {
    const [issue] = detail.detail
    if (detail.detail.length !== 1 || !isRecord(issue) || issue.type !== 'extra_forbidden' || !Array.isArray(issue.loc)) return undefined
    const location = issue.loc[0] === 'body' ? issue.loc.slice(1) : issue.loc
    if (location.length !== 1 || typeof location[0] !== 'string') return undefined
    if (field && field !== location[0]) return undefined
    field = location[0]
  }
  if (typeof detail.param === 'string') {
    const param = topLevel(detail.param)
    if (field && param !== field) return undefined
    if (detail.code === 'unsupported_parameter' || detail.code === 'unknown_parameter') field = param
  }
  if (!field || !Object.hasOwn(body, field)) return undefined
  if (field === 'max_tokens' || field === 'max_completion_tokens') {
    const to = field === 'max_tokens' ? 'max_completion_tokens' : 'max_tokens'
    // Require a direct suggestion, not a mention such as "do not use max_tokens".
    const suggested = /(?:^|[.:;,!?(\n-]\s*)(?:please\s+)?(?:use|switch to|replace it with)\s+['"\x60]?(max_completion_tokens|max_tokens)\b/iu.exec(message)?.[1]
    if (Object.hasOwn(body, to) || suggested !== to) return undefined
    return { from: field, to }
  }
  if (field === 'stream_options' || field === 'reasoning_effort' || field === 'temperature' || field === 'top_p') {
    return { omit: field }
  }
  return undefined
}

export async function createOpenAICompatibleHarnessCompletion(
  client: OpenAI,
  request: Record<string, unknown>,
  options: Readonly<{
    signal: AbortSignal
    timeoutMs?: number
    onTimeout?: () => void
    /** Prepare image send copies against the final normalized SDK request. */
    prepareRequest?: (request: Record<string, unknown>) => Promise<Record<string, unknown>>
    adapter?: ProviderAdapterTransport
    adaptUnsupportedFields?: boolean
    explicitReasoning?: boolean
    onRequestPrepared?: (request: Readonly<Record<string, unknown>>) => void
    /** Live transport metadata. Replay retains the existing completion fixture shape. */
    onRateHeaders?: (headers: Headers, status: number) => void
    onRequestSent?: () => void
    onHttpRequestId?: (id: string) => void
  }>,
  vcr: Readonly<{
    providerConfig: ProviderConfig
    operation: string
    sessionId?: string
  }>,
) {
  if (options.signal.aborted) {
    throw Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })
  }
  let normalizedRequest = normalizeOpenAICompatibleHarnessCompletionRequest(request, {
    providerConfig: vcr.providerConfig,
    sessionId: vcr.sessionId,
  })
  if (options.prepareRequest) normalizedRequest = await options.prepareRequest(normalizedRequest)
  if (Array.isArray(normalizedRequest.messages)) {
    assertProviderToolTransactions(normalizedRequest.messages)
  }
  options.signal.throwIfAborted()
  const config = vcr.providerConfig
  const key = options.adaptUnsupportedFields && !options.adapter && !config.protocolAdapterId && !config.oauthCredentials
    ? createHash('sha256').update(JSON.stringify([
        config.provider, fingerprintProviderEndpoint(client.baseURL ?? config.baseUrl), normalizedRequest.model,
        config.apiKeyEntryId, config.apiKey, config.authToken,
      ])).digest('hex')
    : undefined
  const known = key ? learnedCorrections.get(key) ?? [] : []
  // A correction learned from an automatic default must never override
  // the user's explicit settings on this or a later request.
  const permitted = (change: Correction) => !('omit' in change)
    || change.omit === 'stream_options'
    || (change.omit === 'reasoning_effort' ? !options.explicitReasoning
      : change.omit === 'temperature' ? config.temperature === undefined : config.topP === undefined)
  const prepared = { ...normalizedRequest }
  for (const change of known) if (permitted(change)) applyCorrection(prepared, change)
  const timeoutMs = options.timeoutMs
    ?? resolveProviderStreamIdleTimeoutMs(vcr.providerConfig)

  const observe = (response: Response) => {
    options.onRateHeaders?.(response.headers, response.status)
    const requestId = response.headers.get('x-request-id')
    if (requestId) options.onHttpRequestId?.(requestId)
  }
  const prepareAndSend = async (body: Record<string, unknown>) => {
    const wire = options.adapter ? await options.adapter.prepare(body, observe) : body
    if (options.adapter && Array.isArray(wire.messages)) assertProviderToolTransactions(wire.messages)
    try { options.onRequestPrepared?.(wire) } catch { /* Observation cannot interrupt sampling. */ }
    const create = async () => {
      // The SDK's legacy SSE mode throws away usage beside error, including search receipts.
      // https://api-docs.deepseek.com/guides/web_tools/#generation-failures
      const deepSeekEvents = body.stream === true && client instanceof OpenAI
        && !options.adapter && !config.protocolAdapterId && !config.oauthCredentials
        && config.provider.trim().toLowerCase() === 'deepseek'
        && matchesOfficialAutoResponsesAllowlist('deepseek', config.baseUrl ?? client.baseURL)
      const requestOptions = {
        signal: options.signal,
        maxRetries: 0,
        ...(deepSeekEvents && { __streamMode: 'events' as const, __synthesizeEventData: true }),
        ...(timeoutMs !== undefined && body.service_tier === 'flex' ? { timeout: timeoutMs } : {}),
      }
      options.onRequestSent?.()
      const pending = client.chat.completions.create(body as any, requestOptions)
      if (!options.adapter && (options.onHttpRequestId || options.onRateHeaders) && typeof pending.asResponse === 'function') {
        const response = await pending.asResponse().catch((error: unknown) => {
          if (isRecord(error) && error.headers instanceof Headers && typeof error.status === 'number') options.onRateHeaders?.(error.headers, error.status)
          throw error
        })
        observe(response)
      }
      if (body.stream !== true) return readOpenAIBufferedInference(client, pending, requestOptions)
      if (!deepSeekEvents) return pending
      const stream = await pending
      if (!isAsyncIterableCompletion(stream)) return stream
      return (async function* () {
        for await (const frame of stream) {
          if (!isRecord(frame) || !('event' in frame) || !('data' in frame)) {
            yield frame
            continue
          }
          const { event, data } = frame
          // Keep named SSE errors fatal even when they lack the usual error envelope.
          yield event === 'error' && !(isRecord(data) && data.error)
            ? { ...(isRecord(data) ? data : {}), error: data || 'Chat Completions provider error.' }
            : data
        }
      })()
    }
    if (getProviderVcrMode() === 'off' && !isProviderVcrReplayRequired()) return create()
    const adapter = options.adapter
    const record = adapter?.redactRecording(wire) ?? wire
    return runProviderVcr({
      provider: vcr.providerConfig.provider,
      model: typeof body.model === 'string' ? body.model : vcr.providerConfig.model,
      operation: adapter ? vcr.operation + ':' + adapter.recordingFingerprint : vcr.operation,
      request: providerRequestContainsImageData(adapter ? record : record.messages) ? redactProviderImageDataForVcr(record) as Record<string, unknown> : record,
      create: adapter ? async () => {
        const result = await create()
        if (!isAsyncIterableCompletion(result)) return adapter.redactRecording(result)
        return (async function* () {
          for await (const frame of result) yield adapter.redactRecording(frame)
        })()
      } : create,
    })
  }
  const sample = (body: Record<string, unknown>) => awaitProviderCompletionStart(prepareAndSend(body), {
    signal: options.signal, timeoutMs, onTimeout: options.onTimeout,
  })
  try { return await sample(prepared) } catch (error) {
    if (!key || options.signal.aborted) throw error
    const change = parameterCorrection(error, readProviderErrorStatus(error), prepared)
    if (!change || !permitted(change)) throw error
    const corrected = { ...prepared }
    applyCorrection(corrected, change)
    const accepted = await sample(corrected)
    if (!options.signal.aborted) {
      const retained = 'from' in change ? known.filter(item => 'omit' in item) : known
      learnedCorrections.set(key, [...retained, change])
    }
    return accepted
  }
}
