// SPDX-License-Identifier: MPL-2.0
import { modelRequestFetch } from '../protocol/host-fetch'
import { observeProviderResponse, providerTransportProgress } from '../protocol/provider-request-manifest-observer'
import type { Middleware } from '@anthropic-ai/sdk/core/middleware'
import { chatRateScope, responseRateObserver } from '../usage/provider-rate-observations'
import { APIError, type Anthropic } from '@anthropic-ai/sdk'
import { net } from 'electron'
import type { HarnessModel } from '@hongbaoshu/harness-core'

import {
  ANTHROPIC_MESSAGES_DEFAULT_BASE_URL as SHARED_ANTHROPIC_MESSAGES_DEFAULT_BASE_URL,
  requireProviderRouteBaseUrl,
} from '@shared/providers/providerDefaults'
import { readGoogleVertexEndpoint } from '@shared/providers/googleVertex'
import type { AIProvider, ProviderConfig } from '../../ai/types'
import { createBoundedAnthropicFetch } from './anthropic-bounded-fetch'
import { createAnthropicHarnessModel } from './anthropic-harness-model'
import type { BetaMessageStreamParams, MessageCreateParamsNonStreaming } from '@anthropic-ai/sdk/resources/beta/messages/messages'
import { isMessagesErrorBody } from './harness-contract'
import {
  ANTHROPIC_MODEL_METADATA_HEADERS,
  anthropicClientWireOptions,
  createAnthropicRelayAuthFallbackFetch,
  isOfficialAnthropicMessagesEndpoint,
  normalizeAnthropicSdkBaseUrl,
} from './anthropic-client-options'
import { AnthropicInferenceClient } from './anthropic-inference-client'
import {
  createGoogleVertexAnthropicFetch, prepareVertexAnthropicRequest,
  isGoogleVertexProvider,
} from './vertex-anthropic-endpoint'

export const ANTHROPIC_MESSAGES_DEFAULT_BASE_URL =
  SHARED_ANTHROPIC_MESSAGES_DEFAULT_BASE_URL

/** Raw Anthropic Messages owner. Harness Core owns ordinary chat and tool loops. */
export class AnthropicMessagesProvider implements AIProvider {
  readonly name = 'anthropic-messages'
  readonly contextHistoryOwnership = 'host_full' as const
  readonly harnessModel: HarnessModel
  private client: Anthropic | null
  private config: ProviderConfig
  private readonly modelCapacity = new Map<string, { maxTokens?: number; retryAt?: number }>()
  private readonly abortControllersBySession = new Map<string, Set<AbortController>>()

  constructor(config: ProviderConfig) {
    this.config = { ...config }
    this.client = this.createClient(this.config)
    this.harnessModel = createAnthropicHarnessModel({
      getTransport: (request, wrapFetch, observeAuthHeaders) => {
        const client = wrapFetch ? this.createClient(this.config, wrapFetch, observeAuthHeaders) : this.client
        const observe = responseRateObserver(chatRateScope(this.config, request.sessionId, request.modelId))
        // Adapter sends are observed after transformation. This middleware is
        // installed on inference only, never on the shared model metadata client.
        const progress = !wrapFetch && providerTransportProgress(request.cacheHint)
        const middleware: Middleware = async (wire, next) => {
          const pending = next(wire)
          if (progress && !request.signal.aborted) progress('sent')
          const response = await pending
          observe(response.headers, response.status)
          return progress && response.ok && !request.signal.aborted ? observeProviderResponse(response, progress) : response
        }
        return client ? {
          ...(!wrapFetch && !this.config.protocolAdapterId && this.config.provider === 'anthropic' && isOfficialAnthropicMessagesEndpoint(this.config.baseUrl)
            ? { resolveMaxOutputTokens: async (model: string, signal: AbortSignal) => {
                const cached = this.modelCapacity.get(model)
                if (cached && (cached.retryAt === undefined || Date.now() < cached.retryAt)) return cached.maxTokens
                try {
                  const info = await client.models.retrieve(model, {}, { signal, maxRetries: 0, headers: ANTHROPIC_MODEL_METADATA_HEADERS })
                  const maxTokens = typeof info.max_tokens === 'number' && Number.isSafeInteger(info.max_tokens) && info.max_tokens > 0 ? info.max_tokens : undefined
                  if (this.client === client) this.modelCapacity.set(model, { maxTokens })
                  return maxTokens
                } catch (error) {
                  if (signal.aborted) throw error
                  if (this.client === client) {
                    const status = error && typeof error === 'object' && 'status' in error ? error.status : undefined
                    // Unsupported metadata is stable for this client. Transient discovery failures may recover.
                    this.modelCapacity.set(model, status === 404 || status === 405 || status === 501
                      ? {} : { retryAt: Date.now() + 60_000 })
                  }
                  return undefined
                }
              } } : {}),
          // The SDK declares max_tokens as required even for compatible HTTP endpoints
          // where omission is valid. Narrow only here and send the exact projected body.
          stream: (body, options) => 'resumption' in body
            ? client.beta.messages.stream(body as BetaMessageStreamParams, { ...options, middleware: [middleware] })
            : client.messages.stream(body as Anthropic.Messages.MessageStreamParams, { ...options, middleware: [middleware] }),
          // Keep the configured request timeout without the SDK's output-token estimate gate.
          create: async (request, options) => {
            const init = { timeout: client.timeout, ...options, middleware: [middleware] }
            const { data, response } = 'resumption' in request
              ? await client.beta.messages.create(request as MessageCreateParamsNonStreaming, init).withResponse()
              : await client.messages.create(request as Anthropic.Messages.MessageCreateParamsNonStreaming, init).withResponse()
            // An HTTP 200 generation failure has the same envelope as an SSE error.
            if (isMessagesErrorBody(data)) throw new APIError(undefined, data, undefined, response.headers)
            return data
          },
        } : null
      },
      getConfig: () => this.config,
      registerAbortController: (sessionId, controller) => (
        this.registerAbortController(sessionId, controller)
      ),
    })
  }

  updateConfig(config: Partial<ProviderConfig>) {
    const next = { ...this.config, ...config }
    if (
      Object.prototype.hasOwnProperty.call(config, 'apiKey')
      || Object.prototype.hasOwnProperty.call(config, 'keyless')
      || Object.prototype.hasOwnProperty.call(config, 'provider')
      || Object.prototype.hasOwnProperty.call(config, 'baseUrl')
      || Object.prototype.hasOwnProperty.call(config, 'model')
      || Object.prototype.hasOwnProperty.call(config, 'streamIdleTimeoutMs')
    ) {
      this.client = this.createClient(next)
      this.modelCapacity.clear()
    }
    this.config = next
  }

  private createClient(
    config: Readonly<ProviderConfig>,
    wrapFetch?: (send: typeof fetch) => typeof fetch,
    observeAuthHeaders?: (headers: Headers) => void,
  ): Anthropic | null {
    const apiKey = config.apiKey || (config.keyless ? 'hbs-keyless' : '')
    if (!apiKey) return null
    const baseFetch = modelRequestFetch(config, net.fetch.bind(net) as unknown as typeof fetch)
    if (isGoogleVertexProvider(config)) {
      let endpointOrigin: string
      try {
        endpointOrigin = readGoogleVertexEndpoint(config.baseUrl).origin
      } catch {
        return null
      }
      const { baseUrl, model } = config
      const vertexFetch = createGoogleVertexAnthropicFetch({
        credential: apiKey,
        baseUrl,
        fallbackModel: model,
        hostFetch: observeAuthHeaders
          ? async (input, init) => {
              if (init?.headers) observeAuthHeaders(new Headers(init.headers))
              return baseFetch(input, init)
            }
          : baseFetch,
      })
      return new AnthropicInferenceClient({
        openTelemetry: false,
        ...anthropicClientWireOptions(apiKey, config.provider),
        baseURL: endpointOrigin,
        fetch: createBoundedAnthropicFetch(wrapFetch ? wrapFetch(vertexFetch) : vertexFetch),
        ...(config.streamIdleTimeoutMs
          ? { timeout: config.streamIdleTimeoutMs }
          : {}),
      }, (path, body) => prepareVertexAnthropicRequest(baseUrl, model, path, body))
    }
    const resolvedBaseUrl = requireProviderRouteBaseUrl(config.provider, config.baseUrl)
    const wireOptions = config.keyless && !config.apiKey
      ? {
          apiKey: null,
          authToken: null,
          defaultHeaders: {
            'anthropic-version': '2023-06-01',
            'x-api-key': null,
            Authorization: null,
          },
        }
      : anthropicClientWireOptions(apiKey, config.provider, resolvedBaseUrl)
    const relayAwareFetch = config.keyless && !config.apiKey
      ? baseFetch
      : createAnthropicRelayAuthFallbackFetch(baseFetch, {
          apiKey,
          provider: config.provider,
          baseUrl: resolvedBaseUrl,
        })
    return new AnthropicInferenceClient({
      // HBS has not opted into SDK tracing or trace-context propagation.
      openTelemetry: false,
      ...wireOptions,
      baseURL: normalizeAnthropicSdkBaseUrl(resolvedBaseUrl),
      fetch: createBoundedAnthropicFetch(wrapFetch ? wrapFetch(relayAwareFetch) : relayAwareFetch),
      ...(config.streamIdleTimeoutMs
        ? { timeout: config.streamIdleTimeoutMs }
        : {}),
    })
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
    this.abortControllersBySession.clear()
  }
}
