// SPDX-License-Identifier: MPL-2.0
import Anthropic, {
  APIConnectionError,
  APIConnectionTimeoutError,
  AnthropicError,
  type ClientOptions,
} from '@anthropic-ai/sdk'
import { wrapFetchWithMiddleware } from '@anthropic-ai/sdk/core/middleware'
import { ANTHROPIC_MESSAGES_DEFAULT_BASE_URL } from '@shared/providers/providerDefaults'
import { inferenceFetchWithoutDeadline, NO_SDK_INFERENCE_DEADLINE } from '../protocol/inference-sdk-deadline'

const LOCAL_NON_TRANSPORT_ERROR_RE =
  /^(?:google_vertex_|provider_endpoint_invalid|Google Cloud authentication\b)|\b(?:unexpected redirect|redirect mode is set to error|net::ERR_(?:UNSAFE_REDIRECT|TOO_MANY_REDIRECTS|INVALID_REDIRECT))\b/iu

const CONNECTION_TIMEOUT_ERROR_RE =
  /\b(?:ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|ERR_TIMED_OUT|ERR_CONNECTION_TIMED_OUT|ConnectTimeoutError)\b/iu

function shouldPassThroughTransportError(error: unknown, signal?: AbortSignal | null): boolean {
  if (signal?.aborted || error instanceof AnthropicError) return true
  const seen = new Set<object>()
  let current: unknown = error
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const record = current as { name?: unknown; message?: unknown; cause?: unknown }
    if (
      record.name === 'AbortError'
      || record.name === 'ProviderAdapterError'
      || record.name === 'AnthropicMessagesToolTurnLimitError'
    ) {
      return true
    }
    if (typeof record.message === 'string' && LOCAL_NON_TRANSPORT_ERROR_RE.test(record.message)) {
      return true
    }
    current = record.cause
  }
  return false
}

function isConnectionTimeoutFailure(error: unknown): boolean {
  const seen = new Set<object>()
  let current: unknown = error
  while (current && typeof current === 'object' && !seen.has(current)) {
    seen.add(current)
    const record = current as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown }
    if (record.name === 'TimeoutError') return true
    const combined = `${typeof record.code === 'string' ? record.code : ''} ${typeof record.message === 'string' ? record.message : ''}`
    if (CONNECTION_TIMEOUT_ERROR_RE.test(combined)) return true
    current = record.cause
  }
  return false
}

export class AnthropicInferenceClient extends Anthropic {
  private readonly transport: NonNullable<ClientOptions['fetch']>

  constructor(options: ClientOptions & { openTelemetry: false; fetch: NonNullable<ClientOptions['fetch']> },
    private readonly projectRequest?: (path: string, body: unknown) => { path: string; body: unknown }) {
    super({
      ...options,
      baseURL: options.baseURL ?? ANTHROPIC_MESSAGES_DEFAULT_BASE_URL,
      timeout: options.timeout ?? NO_SDK_INFERENCE_DEADLINE,
      // The SDK's five-minute SSE idle timer must remain opt-in.
      streamIdleTimeout: options.streamIdleTimeout ?? null,
    })
    // Prevent ambient process.env.ANTHROPIC_CUSTOM_HEADERS from overriding auth
    // headers or leaking into Vertex, MiniMax, and compatible gateways.
    ;(this as unknown as { _options: ClientOptions })._options.defaultHeaders = options.defaultHeaders
    this.transport = options.fetch
  }

  protected override _shouldResolveDefaultCredentials(): boolean {
    return false
  }

  protected override async prepareOptions(options: Parameters<Anthropic['buildRequest']>[0]) {
    await super.prepareOptions(options)
    if (this.projectRequest && (options.path === '/v1/messages' || options.path === '/v1/messages/count_tokens')) {
      Object.assign(options, this.projectRequest(options.path, options.body))
    }
  }

  override async buildRequest(...args: Parameters<Anthropic['buildRequest']>) {
    const request = await super.buildRequest(...args)
    // SDK 1.20+ copies this field into the buffered body timer before fetchWithTimeout.
    // Only an absent timeout disables that timer; zero schedules an immediate abort.
    if (request.timeout === NO_SDK_INFERENCE_DEADLINE) Reflect.deleteProperty(request, 'timeout')
    return request
  }

  override async fetchWithTimeout(...args: Parameters<Anthropic['fetchWithTimeout']>): Promise<Response> {
    const [url, init, timeout = NO_SDK_INFERENCE_DEADLINE, controller, options] = args
    if (timeout !== NO_SDK_INFERENCE_DEADLINE) return await super.fetchWithTimeout(...args)

    const transport: NonNullable<ClientOptions['fetch']> = async (target, request = {}) => {
      if (options) {
        const url = typeof target === 'string' ? target : target instanceof URL ? target.href : target.url
        request.headers = request.headers instanceof Headers ? request.headers : new Headers(request.headers)
        await this.prepareRequest(request, { url, options })
      }
      try {
        return await this.transport.call(undefined, target, request)
      } catch (error) {
        if (shouldPassThroughTransportError(error, request.signal)) throw error
        const cause = error instanceof Error ? error : undefined
        if (isConnectionTimeoutFailure(error)) {
          const timeoutError = new APIConnectionTimeoutError(
            cause?.message ? { message: `Request timed out: ${cause.message}` } : undefined,
          )
          if (cause) timeoutError.cause = cause
          throw timeoutError
        }
        const message = cause?.message ? `Connection error: ${cause.message}` : undefined
        throw new APIConnectionError({ message, cause })
      }
    }
    return await wrapFetchWithMiddleware(
      transport, [...this.middleware, ...(options?.middleware ?? []), ...this.backendMiddleware()], options, this,
    )(url, inferenceFetchWithoutDeadline(init, controller))
  }
}
