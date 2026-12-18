// SPDX-License-Identifier: MPL-2.0
import { modelRequestFetch } from '../providers/protocol/host-fetch'
import { net } from 'electron'
import type OpenAI from 'openai'
import { OpenAIInferenceClient } from '../providers/protocol/openai-inference-client'
import { observeProviderFetch, providerTransportProgress } from '../providers/protocol/provider-request-manifest-observer'
import type { HarnessModel } from '@hongbaoshu/harness-core'

import {
  requireProviderRouteBaseUrl,
  resolveOfficialOpenAIEndpoint,
} from '@shared/providers/providerDefaults'
import type { AIProvider, ProviderConfig } from './types'
import { withOpenAICompatibleErrorBodyNormalization } from '../../../shared/providers/openai-compatible/openai-compatible-error-body'
import { openAICompatibleClientAuth } from '../providers/openai-compatible/openai-compatible-client-auth'
import { createOpenAICompatibleHarnessModel } from '../providers/openai-compatible/openai-compatible-harness-model'
import { resolveProviderStreamIdleTimeoutMs } from '../../../shared/providers/provider-stream-idle-timeout'
import { getProviderResponseRecordingFetch } from '../providers/diagnostics/provider-response-recording'
import { GOOGLE_VERTEX_PROVIDER_ID } from '@shared/providers/googleVertex'
import { createGoogleVertexFetch } from '../providers/auth/google-vertex-auth'
import { localOptionsFor, ollamaRoot } from '../providers/local/runtime-options'
import { ollamaChatFetch } from '../providers/local/ollama-chat'
import { resolveOpenAICompatibleModel } from '../providers/openai-compatible/harness-contract'

/** Raw OpenAI-compatible transport owner. Harness Core owns ordinary chat and tool loops. */
export class OpenAICompatibleProvider implements AIProvider {
  readonly name: string
  readonly contextHistoryOwnership = 'host_full' as const
  readonly harnessModel: HarnessModel
  private client: OpenAI | null = null
  private config: ProviderConfig
  private requestFetch: ReturnType<typeof createGoogleVertexFetch> = net.fetch.bind(net) as unknown as typeof fetch
  private readonly abortControllersBySession = new Map<string, Set<AbortController>>()

  constructor(config: ProviderConfig) {
    this.name = `openai-compatible-${config.provider || 'default'}`
    this.config = config
    this.client = this.createClient(config)
    this.harnessModel = createOpenAICompatibleHarnessModel({
      getClient: (request, wrapFetch, observeAuthHeaders) => {
        if (!this.client) return null
        const configuredFetch = this.requestFetch
        const progress = providerTransportProgress(request.cacheHint)
        const recordingSecrets = [this.config.apiKey, this.config.authToken].filter((value): value is string => typeof value === 'string')
        // Capture this route's token cache and observer; a concurrent request or config edit must not retarget either.
        const requestFetch: typeof fetch = (observeAuthHeaders || progress) && this.config.provider === GOOGLE_VERTEX_PROVIDER_ID
          ? (input, init) => configuredFetch(input, init, headers => {
              observeAuthHeaders?.(headers)
              if (recordedFetch) {
                const minted = headers.get('authorization')?.replace(/^Bearer\s+/iu, '')
                if (minted && !recordingSecrets.includes(minted)) recordingSecrets.push(minted)
              }
            }, send => observeProviderFetch(send, progress))
          : observeProviderFetch(configuredFetch, progress)
        const recordedFetch = getProviderResponseRecordingFetch({ sessionId: request.sessionId, turnId: request.turnId, requestId: request.requestId, provider: this.config.provider, model: request.modelId ?? this.config.model }, requestFetch, recordingSecrets)
        const transport = recordedFetch ?? requestFetch
        const { localRuntime, baseUrl, localOnly, temperature, topP, topK, frequencyPenalty, presencePenalty } = this.config
        if (localRuntime?.engine === 'ollama' && !this.config.protocolAdapterId) {
          const root = ollamaRoot(baseUrl)
          const id = resolveOpenAICompatibleModel(this.config, request.modelId)
          const preferences = {
            ...(temperature !== undefined && { temperature }), ...(topP !== undefined && { topP }),
            ...(topK !== undefined && { topK }), ...(frequencyPenalty !== undefined && { frequencyPenalty }),
            ...(presencePenalty !== undefined && { presencePenalty }),
            ...localOptionsFor(localRuntime, id),
          }
          // Delay launching until a real send. Reading the directory or estimating a prompt is side-effect free.
          const native = ollamaChatFetch(transport, root, preferences, request.reasoning)
          return this.client.withOptions({ fetch: async (url, init) => {
            const { desktopOllama } = await import('../providers/local/desktop-ollama')
            const signal = init?.signal ?? request.signal
            signal.throwIfAborted()
            await desktopOllama.ensureReady(root, localRuntime, signal)
            if (localOnly && await desktopOllama.isCloudModel(root, id, signal)) throw new Error('local_only')
            return native(url, init)
          } })
        }
        if (!wrapFetch && !recordedFetch && requestFetch === configuredFetch) return this.client
        return this.client.withOptions({ fetch: withOpenAICompatibleErrorBodyNormalization(wrapFetch ? wrapFetch(transport) : transport) })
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
      || Object.prototype.hasOwnProperty.call(config, 'authToken')
      || Object.prototype.hasOwnProperty.call(config, 'baseUrl')
      || Object.prototype.hasOwnProperty.call(config, 'provider')
      || Object.prototype.hasOwnProperty.call(config, 'streamIdleTimeoutMs')
    ) {
      this.client = this.createClient(next)
    }
    this.config = next
  }

  private createClient(config: Readonly<ProviderConfig>): OpenAI | null {
    const apiKey = config.authToken || config.apiKey
    if (!apiKey && !config.keyless) return null
    const vertex = config.provider === GOOGLE_VERTEX_PROVIDER_ID
    const baseURL = (config.provider.trim().toLowerCase() === 'openai'
      ? resolveOfficialOpenAIEndpoint(config.baseUrl) : undefined)
      ?? requireProviderRouteBaseUrl(config.provider, config.baseUrl)
    const transport = modelRequestFetch(config, net.fetch.bind(net) as unknown as typeof fetch)
    const requestFetch = vertex ? createGoogleVertexFetch(apiKey!, baseURL, transport) : transport
    const client = new OpenAIInferenceClient({
      ...openAICompatibleClientAuth(vertex ? 'hbs-google-vertex-auth' : apiKey),
      baseURL,
      fetch: withOpenAICompatibleErrorBodyNormalization(requestFetch),
      timeout: resolveProviderStreamIdleTimeoutMs(config),
    })
    this.requestFetch = requestFetch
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

  stop(sessionId?: string) {
    if (typeof sessionId === 'string' && sessionId.trim()) {
      const sessionKey = sessionId.trim()
      for (const controller of this.abortControllersBySession.get(sessionKey) ?? []) {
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
