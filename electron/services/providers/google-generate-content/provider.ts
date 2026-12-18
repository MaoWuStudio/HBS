// SPDX-License-Identifier: MPL-2.0
import type { HarnessModel } from '@hongbaoshu/harness-core'

import type { AIProvider, ProviderConfig } from '../../ai/types'
import { createGoogleVertexFetch } from '../auth/google-vertex-auth'
import { GoogleInteractions } from '../google-interactions/interactions'
import { resolveProviderHostFetch } from '../protocol/host-fetch'
import { isGoogleVertexRoute, resolveGoogleGenerateContentEndpoint } from './endpoint'
import { createGoogleGenerateContentHarnessModel } from './harness-model'
import { createGoogleGenerateContentTransport, type GoogleGenerateContentTransport } from './wire-client'

function hasGoogleTransportBoundaryChange(prev: Readonly<ProviderConfig>, next: Readonly<ProviderConfig>): boolean {
  return prev.provider !== next.provider
    || prev.apiKey !== next.apiKey
    || prev.authToken !== next.authToken
    || prev.credentialIdentity !== next.credentialIdentity
    || prev.keyless !== next.keyless
    || prev.baseUrl !== next.baseUrl
    || prev.providerFetch !== next.providerFetch
    || prev.openaiProtocol !== next.openaiProtocol
    || prev.requestMode !== next.requestMode
    || prev.store !== next.store
}

/** Native Google Gemini (`generateContent` / `streamGenerateContent`) runtime owner. */
export class GoogleGenerateContentProvider implements AIProvider {
  readonly name = 'google-generate-content'
  readonly contextHistoryOwnership = 'host_full' as const
  readonly harnessModel: HarnessModel
  private config: ProviderConfig
  private readonly baseFetch: typeof fetch
  private readonly interactions = new GoogleInteractions()
  private readonly abortControllersBySession = new Map<string, Set<AbortController>>()
  private readonly transportsByModel = new Map<string, GoogleGenerateContentTransport>()
  private cachedVertexAuth?: {
    readonly key: string
    readonly rawFetch: typeof fetch
    readonly authFetch: typeof fetch
  }

  constructor(config: ProviderConfig, baseFetch?: typeof fetch) {
    this.config = config
    this.baseFetch = resolveProviderHostFetch(baseFetch)
    this.harnessModel = createGoogleGenerateContentHarnessModel({
      interactions: this.interactions,
      getTransport: (overrideModel) => this.resolveTransport(overrideModel),
      getConfig: () => this.config,
      registerAbortController: (sessionId, controller) => this.registerAbortController(sessionId, controller),
    })
  }

  updateConfig(config: Partial<ProviderConfig>): void {
    const previous = this.config
    this.config = { ...this.config, ...config }
    if (hasGoogleTransportBoundaryChange(previous, this.config)) {
      this.interactions.clear()
      this.transportsByModel.clear()
    }
    if (!isGoogleVertexRoute(this.config)) {
      this.cachedVertexAuth = undefined
      return
    }
    const credential = this.config.authToken || this.config.apiKey
    const rawFetch = this.config.providerFetch ?? this.baseFetch
    let nextKey: string | undefined
    if (credential) {
      try {
        const endpoint = resolveGoogleGenerateContentEndpoint(this.config)
        nextKey = `${credential}\0${endpoint.canonicalEndpoint}`
      } catch {
        nextKey = undefined
      }
    }
    if (!nextKey || this.cachedVertexAuth?.key !== nextKey || this.cachedVertexAuth.rawFetch !== rawFetch) {
      this.cachedVertexAuth = undefined
    }
  }

  private resolveTransport(overrideModel?: string): GoogleGenerateContentTransport | null {
    const credential = this.config.authToken || this.config.apiKey
    if (!credential && !this.config.keyless && !this.config.providerFetch) return null

    const endpoint = resolveGoogleGenerateContentEndpoint(this.config, overrideModel)
    const cachedTransport = this.transportsByModel.get(endpoint.model)
    if (cachedTransport) return cachedTransport

    let vertexAuthFetch: typeof fetch | undefined
    if (isGoogleVertexRoute(this.config)) {
      const rawFetch = this.config.providerFetch ?? this.baseFetch
      const authKey = `${credential ?? ''}\0${endpoint.canonicalEndpoint}`
      if (this.cachedVertexAuth?.key === authKey && this.cachedVertexAuth.rawFetch === rawFetch) {
        vertexAuthFetch = this.cachedVertexAuth.authFetch
      } else {
        vertexAuthFetch = createGoogleVertexFetch(credential ?? '', endpoint.canonicalEndpoint, rawFetch)
        this.cachedVertexAuth = { key: authKey, rawFetch, authFetch: vertexAuthFetch }
      }
    }

    const transport = createGoogleGenerateContentTransport(
      this.config,
      overrideModel,
      this.baseFetch,
      vertexAuthFetch ? { vertexAuthFetch } : undefined,
    )
    if (transport) {
      this.transportsByModel.set(endpoint.model, transport)
    }
    return transport
  }

  private registerAbortController(sessionId: string | undefined, controller: AbortController): () => void {
    const sessionKey = sessionId?.trim() || '__global__'
    const controllers = this.abortControllersBySession.get(sessionKey) ?? new Set<AbortController>()
    controllers.add(controller)
    this.abortControllersBySession.set(sessionKey, controllers)
    return () => {
      const current = this.abortControllersBySession.get(sessionKey)
      if (!current) return
      current.delete(controller)
      if (current.size === 0) this.abortControllersBySession.delete(sessionKey)
    }
  }

  stop(sessionId?: string): void {
    if (sessionId) {
      const controllers = this.abortControllersBySession.get(sessionId)
      if (controllers) {
        for (const controller of controllers) controller.abort()
        this.abortControllersBySession.delete(sessionId)
      }
      return
    }
    for (const controllers of this.abortControllersBySession.values()) {
      for (const controller of controllers) controller.abort()
    }
    this.abortControllersBySession.clear()
  }

  destroy(): void {
    this.stop()
    this.interactions.clear()
    this.transportsByModel.clear()
    this.cachedVertexAuth = undefined
  }
}
