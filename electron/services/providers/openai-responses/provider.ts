// SPDX-License-Identifier: MPL-2.0
import { modelRequestFetch } from '../protocol/host-fetch'
import { chatRateScope, observeRateLimitFetch, webSocketRateObserver } from '../usage/provider-rate-observations'
import { createHash } from 'node:crypto'
import { openAICompatibleClientAuth } from '../openai-compatible/openai-compatible-client-auth'
import { net } from 'electron'
import { emitNativeRuntimeObservation } from '../diagnostics/native-runtime-observer'
import { observeProviderFetch } from '../protocol/provider-request-manifest-observer'
import type OpenAI from 'openai'
import { OpenAIInferenceClient, readOpenAIBufferedInference } from '../protocol/openai-inference-client'
import { isReplayableSocketRejection, isResponsesSocketSizeRejection, ResponsesWebSocketTransport, unsentResponsesSocketFailure, type ConnectResponsesSocket, type OpenAIResponsesPrewarmRequest } from './responses-websocket'
import { createSizeFallbackResponsesStream } from './http-size-fallback'
import type { HarnessModel } from '@hongbaoshu/harness-core'

import {
  isOfficialOpenAIGlobalEndpoint, requireProviderRouteBaseUrl, resolveOfficialOpenAIEndpoint,
} from '@shared/providers/providerDefaults'
import { isModernOpenAIGptModel } from '@shared/providers/modelIdentity'
import { resolveProviderStreamIdleTimeoutMs } from '@shared/providers/provider-stream-idle-timeout'
import type { AIProvider, ProviderConfig } from '../../ai/types'
import type {
  CreateOpenAIResponsesStream,
  OpenAIResponsesRequestBody,
  OpenAIResponsesStreamEvent,
} from './index'
import {
  createResponsesHarnessModel,
  type ResponsesHarnessModelTransport,
} from './harness-model'

export interface OpenAIResponsesProviderDependencies {
  /** @internal Raw protocol-boundary injection for focused tests. */
  readonly createStream?: CreateOpenAIResponsesStream
  /** @internal Loopback socket injection for protocol tests. */
  readonly connectWebSocket?: ConnectResponsesSocket
}

async function* readOpenAIHttpResponse(stream: AsyncIterable<OpenAIResponsesStreamEvent>) {
  for await (const event of stream) {
    yield event
    // Ending the SDK iterator releases the body even when the HTTP connection stays open.
    if (event.type === 'response.completed' || event.type === 'response.incomplete'
      || event.type === 'response.failed' || event.type === 'error') return
  }
}

const WEBSOCKET_UNSUPPORTED_COOLDOWN_MS = 5 * 60_000

/** Raw Responses transport owner for official OpenAI and xAI channels. Harness Core owns every ordinary chat/tool loop. */
export class OpenAIResponsesProvider implements AIProvider {
  readonly name: string
  readonly contextHistoryOwnership = 'host_full' as const
  readonly harnessModel: HarnessModel
  private config: ProviderConfig
  private client: OpenAI | null
  private websocket: ResponsesWebSocketTransport | undefined
  private websocketIdentity: string | undefined
  private websocketUnsupportedUntil = 0
  private readonly httpFallbackTurns = new Map<string, 'size-rejected' | 'unsent'>()
  private readonly dependencies: Readonly<OpenAIResponsesProviderDependencies>
  private readonly abortControllersBySession = new Map<string, Set<AbortController>>()

  constructor(
    config: ProviderConfig,
    dependencies: Readonly<OpenAIResponsesProviderDependencies> = {},
  ) {
    this.name = config.provider === 'xai' ? 'xai-responses' : 'openai-responses'
    this.config = { ...config }
    this.dependencies = dependencies
    this.client = this.createClient(this.config)
    this.harnessModel = createResponsesHarnessModel({
      getTransport: () => this.resolveHarnessModelTransport(),
      getConfig: () => this.config,
      releaseTurn: (sessionId, turnId) => {
        this.httpFallbackTurns.delete(JSON.stringify([sessionId, turnId]))
        this.websocket?.release(sessionId, turnId)
      },
      registerAbortController: (sessionId, controller) => (
        this.registerAbortController(sessionId, controller)
      ),
    })
  }

  updateConfig(config: ProviderConfig) {
    // ProviderManager supplies a complete resolved config. Replacing it is
    // security-relevant: OAuth transport state must not survive API-key auth.
    const next = { ...config }
    this.client = this.createClient(next)
    this.config = next
  }

  private createClient(config: Readonly<ProviderConfig>): OpenAI | null {
    const apiKey = config.apiKey || config.authToken
    const official = config.provider === 'openai'
    const client = (apiKey || config.keyless) && !this.dependencies.createStream ? new OpenAIInferenceClient({
      ...openAICompatibleClientAuth(apiKey),
      baseURL: (official ? resolveOfficialOpenAIEndpoint(config.baseUrl) : undefined)
        ?? requireProviderRouteBaseUrl(config.provider, config.baseUrl),
      fetch: config.providerFetch ?? (net.fetch.bind(net) as unknown as typeof fetch),
      ...(config.streamIdleTimeoutMs ? { timeout: config.streamIdleTimeoutMs } : {}),
    }) : null
    const allowWebSocket = Boolean(apiKey) && official && config.requestMode !== 'non_streaming'
      && (this.dependencies.connectWebSocket !== undefined
        || (!config.providerFetch && isOfficialOpenAIGlobalEndpoint(config.baseUrl)))
    const identity = client && allowWebSocket
      ? JSON.stringify([client.baseURL, apiKey, client.organization, client.project]) : undefined
    if (identity !== this.websocketIdentity) {
      this.websocket?.close()
      this.websocket = undefined
      this.websocketIdentity = identity
      this.websocketUnsupportedUntil = 0
      this.httpFallbackTurns.clear()
    }
    if (client && identity && !this.websocket) this.websocket = new ResponsesWebSocketTransport(
      client.baseURL,
      {
        Authorization: `Bearer ${apiKey}`,
        'OpenAI-Beta': 'responses_websockets=2026-02-06',
        ...(process.env.HBS_RESPONSES_INCLUDE_TIMING_METRICS === '1'
          ? { 'x-responsesapi-include-timing-metrics': 'true' } : {}),
        ...(client.organization ? { 'OpenAI-Organization': client.organization } : {}),
        ...(client.project ? { 'OpenAI-Project': client.project } : {}),
      },
      this.dependencies.connectWebSocket,
      { scope: 'session' },
    )
    return client
  }

  private registerAbortController(
    sessionId: string | undefined,
    controller: AbortController,
  ) {
    const sessionKey = sessionId?.trim() || '__global__'
    const controllers = this.abortControllersBySession.get(sessionKey) ?? new Set<AbortController>()
    controllers.add(controller)
    this.abortControllersBySession.set(sessionKey, controllers)
    return () => {
      controllers.delete(controller)
      if (controllers.size === 0) this.abortControllersBySession.delete(sessionKey)
    }
  }

  private isWebSocketUnsupported(): boolean {
    return this.websocketUnsupportedUntil > Date.now()
  }

  /** Only the already configured official route may open a socket before its first create. */
  prepareSessionTransport(sessionId: string, model: string, signal?: AbortSignal, turnId?: string): void {
    if (!this.websocket || this.isWebSocketUnsupported() || this.config.model !== model || !isModernOpenAIGptModel(model)
      || (turnId && this.httpFallbackTurns.has(JSON.stringify([sessionId, turnId])))) return
    this.websocket.prepare(sessionId, model, signal)
  }

  /** Codex-style generate:false KV-cache prewarm on the already configured official Responses WebSocket. */
  prewarmSessionTransport(
    sessionId: string,
    request: OpenAIResponsesPrewarmRequest,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!this.websocket || this.isWebSocketUnsupported() || this.config.model !== request.model || !isModernOpenAIGptModel(request.model)) {
      return Promise.resolve()
    }
    return this.websocket.prewarm(sessionId, request, signal)
  }

  private async createStream(
    request: Readonly<OpenAIResponsesRequestBody>,
    signal?: AbortSignal,
    client: OpenAI | null = this.client,
    disableRetries = false,
    sessionId?: string,
  ): Promise<AsyncIterable<OpenAIResponsesStreamEvent>> {
    if (this.dependencies.createStream) {
      return this.dependencies.createStream(request, signal)
    }
    if (!client) throw new Error('Responses API credentials are not configured.')
    const conversationId = request.prompt_cache_key || sessionId
    const headers = this.config.provider === 'xai' && conversationId ? {
      'x-grok-conv-id': /^[\x20-\x7e]+$/u.test(conversationId)
        ? conversationId : createHash('sha256').update(conversationId).digest('hex'),
    } : undefined
    const flexTimeout = request.service_tier === 'flex'
      ? resolveProviderStreamIdleTimeoutMs(this.config, { speedTier: 'flex' })
      : undefined
    if (this.config.requestMode === 'non_streaming') {
      const requestOptions = {
        signal,
        maxRetries: 0,
        headers,
        ...(flexTimeout !== undefined ? { timeout: flexTimeout } : {}),
      }
      const pending = client.responses.create({ ...request, stream: false }, requestOptions)
      const response = await readOpenAIBufferedInference(client, pending, requestOptions)
      const type = response.status === 'completed' ? 'response.completed'
        : response.status === 'incomplete' ? 'response.incomplete'
          : response.status === 'failed' ? 'response.failed' : undefined
      if (!type) throw new Error(`Responses API returned a non-terminal response (${response.status}).`)
      // Reuse the terminal-response assembler, preserving native output, tools and usage.
      return (async function* () { yield { type, response, sequence_number: 0 } as OpenAIResponsesStreamEvent })()
    }
    return client.responses.create(request, {
      signal,
      headers,
      ...(disableRetries ? { maxRetries: 0 } : {}),
      ...(flexTimeout !== undefined ? { timeout: flexTimeout } : {}),
    })
  }

  private isWebSocketFallbackEligibleError(error: unknown): boolean {
    if (!(error instanceof Error)) return false
    if (error.name === 'APIConnectionError' || ('preferHttpForRateLimit' in error && error.preferHttpForRateLimit === true)) return true
    const status = (error as { status?: unknown }).status
    return typeof status === 'number' && [404, 405, 426, 501, 502, 503, 504].includes(status)
  }

  private resolveHarnessModelTransport(): ResponsesHarnessModelTransport | null {
    if (!this.client && !this.dependencies.createStream) return null
    return Object.freeze({
      stream: async (
        request: Readonly<OpenAIResponsesRequestBody>,
        options: Parameters<ResponsesHarnessModelTransport['stream']>[1],
      ) => {
        const websocket = this.websocket
        let endpointOrigin: string | undefined
        try { endpointOrigin = new URL(this.config.baseUrl ?? 'https://api.openai.com/v1').origin } catch { /* Preserve transport validation. */ }
        emitNativeRuntimeObservation(options.sessionId, { kind: 'wire_request', provider: this.config.provider,
          protocol: 'openai-responses', endpointOrigin, turnId: options.turnId,
          payload: Array.isArray(request.input) && request.input.some(item => item.type === 'video_read_call_output'
            || ('content' in item && Array.isArray(item.content) && item.content.some(part => part.type === 'input_audio')))
            ? { ...request, input: '[private media]' } : request })
        const turnKey = JSON.stringify([options.sessionId, options.turnId])
        const httpFallback = this.httpFallbackTurns.get(turnKey)
        const baseClient = this.client
        const scope = chatRateScope(this.config, options.sessionId, request.model)
        const configuredFetch = this.config.providerFetch
        const flexTimeout = request.service_tier === 'flex'
          ? resolveProviderStreamIdleTimeoutMs(this.config, { speedTier: 'flex' })
          : undefined
        const officialOpenAI = this.config.provider === 'openai'
        const sampleHttp = async (sizeRejected: boolean) => {
          const client = baseClient?.withOptions({
            fetch: observeRateLimitFetch(observeProviderFetch(
              modelRequestFetch(this.config, configuredFetch ?? net.fetch.bind(net) as unknown as typeof fetch), options.onTransportProgress,
            ), scope),
            ...(flexTimeout !== undefined ? { timeout: flexTimeout } : {}),
          }) ?? null
          if (sizeRejected && client) options.onHttpSizeFallbackSubmission?.()
          const stream = sizeRejected && client
            ? await createSizeFallbackResponsesStream(client, request, options.signal, options.onHttpSizeFallbackResponse)
            : await this.createStream(request, options.signal, client, true, options.sessionId)
          return officialOpenAI ? readOpenAIHttpResponse(stream) : stream
        }
        if (!websocket || !isModernOpenAIGptModel(request.model)
          || httpFallback
          || (this.isWebSocketUnsupported() && !websocket.hasSession(options.sessionId, options.turnId))) {
          emitNativeRuntimeObservation(options.sessionId, { kind: 'provider_transport', transport: 'http', turnId: options.turnId })
          return sampleHttp(httpFallback === 'size-rejected')
        }
        const isEligible = (error: Error) => this.isWebSocketFallbackEligibleError(error)
        const recordFallback = (error: Error | undefined, sizeRejected: boolean) => {
          if (this.websocket === websocket) {
            this.httpFallbackTurns.set(turnKey, sizeRejected ? 'size-rejected' : 'unsent')
            const status = (error as { status?: unknown } | undefined)?.status
            if (typeof status === 'number' && [404, 405, 426, 501].includes(status)) {
              this.websocketUnsupportedUntil = Date.now() + WEBSOCKET_UNSUPPORTED_COOLDOWN_MS
            }
          }
        }
        const observe = webSocketRateObserver(scope)
        const onMetadataEvent = (event: Readonly<Record<string, unknown>>) => {
          options.onMetadataEvent?.(event)
          observe(event.headers)
        }
        return (async function* () {
          try {
            emitNativeRuntimeObservation(options.sessionId, { kind: 'provider_transport', transport: 'websocket', turnId: options.turnId })
            for await (const event of websocket.stream(request, { ...options, onMetadataEvent })) {
              const terminal = event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed'
              if (terminal || 'headers' in event) observe('headers' in event ? event.headers : undefined, undefined, terminal)
              yield event
            }
          } catch (error) {
            const rejection = unsentResponsesSocketFailure(error) ?? error
            if (rejection instanceof Error && ('status' in rejection || 'headers' in rejection)) {
              const status = 'status' in rejection && typeof rejection.status === 'number' ? rejection.status : undefined
              observe('headers' in rejection ? rejection.headers : undefined, status, true)
            }
            if (isReplayableSocketRejection(error)) {
              // Let Core honor Retry-After and its attempt budget before switching transports.
              recordFallback(undefined, false)
              throw error
            }
            const unsent = unsentResponsesSocketFailure(error)
            const sizeRejected = isResponsesSocketSizeRejection(error)
            if (options.signal.aborted || (!sizeRejected && (!unsent || !isEligible(unsent)))) throw error
            websocket.release(options.sessionId, options.turnId)
            recordFallback(unsent, sizeRejected)
            emitNativeRuntimeObservation(options.sessionId, {
              kind: 'provider_transport', transport: 'http', fallback: sizeRejected ? 'websocket_message_too_large' : 'unsent_websocket', turnId: options.turnId,
            })
            yield* await sampleHttp(sizeRejected)
          }
        })()
      },
    })
  }

  stop(sessionId?: string) {
    if (sessionId) {
      for (const controller of this.abortControllersBySession.get(sessionId) ?? []) {
        controller.abort()
      }
      return
    }
    for (const controllers of this.abortControllersBySession.values()) {
      for (const controller of controllers) controller.abort()
    }
  }

  destroy() {
    this.stop()
    this.websocket?.close()
    this.httpFallbackTurns.clear()
    this.abortControllersBySession.clear()
  }
}
