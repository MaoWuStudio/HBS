// SPDX-License-Identifier: MPL-2.0
import { allowedProtocolAdapterBaseProtocols } from '@shared/providers/openaiProtocol'
import { adapterCatalogCursor, projectAdapterCatalogPage } from '@shared/providers/providerAdapterCatalog'
import { requireProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { GOOGLE_VERTEX_PROVIDER_ID } from '@shared/providers/googleVertex'
import type { ApiModelConfig, ModelEntry } from '../catalog/model-fetcher'
import {
  anthropicClientWireOptions, ANTHROPIC_LEGACY_API_VERSION, createAnthropicRelayAuthFallbackFetch,
  usesAnthropicApiVersion20261021,
} from '../anthropic/anthropic-client-options'
import { createGoogleVertexFetch } from '../auth/google-vertex-auth'
import { resolveProviderHostFetch } from '../protocol/host-fetch'
import { providerAdapterCatalogIdentity, resolveProviderAdapter } from './provider-adapter-registry'
import { createProviderAdapterRunner } from './provider-adapter-runner'
import { redactJson, rememberSecret } from './provider-adapter-transport'

/** Directory request credentials stay in the same transport owner as a normal API call. */
function catalogTransport(provider: string, baseUrl: string, config: ApiModelConfig, messages: boolean, secrets: Set<string>) {
  const apiKey = config.apiKey
  if (!apiKey && !config.keyless) throw new Error('No API key is configured.')
  rememberSecret(secrets, apiKey)
  const send = resolveProviderHostFetch()
  if (provider === GOOGLE_VERTEX_PROVIDER_ID) {
    if (!apiKey) throw new Error('No Vertex AI Cloud credential is configured.')
    const request = createGoogleVertexFetch(apiKey, baseUrl, send)
    return (url: URL, init: RequestInit) => request(url.href, init, headers => {
      rememberSecret(secrets, headers.get('authorization')?.replace(/^Bearer\s+/iu, ''))
    })
  }
  const headers = new Headers({ accept: 'application/json' })
  let transport = send
  if (messages && apiKey) {
    const { defaultHeaders } = anthropicClientWireOptions(apiKey, provider, baseUrl)
    for (const [key, value] of Object.entries(defaultHeaders ?? {})) {
      if (typeof value === 'string') headers.set(key, value)
    }
    if (usesAnthropicApiVersion20261021({ provider, baseUrl })) headers.set('authorization', 'Bearer ' + apiKey)
    transport = createAnthropicRelayAuthFallbackFetch(send, { apiKey, provider, baseUrl })
  } else if (messages) headers.set('anthropic-version', ANTHROPIC_LEGACY_API_VERSION)
  else if (apiKey) headers.set('authorization', 'Bearer ' + apiKey)
  return (url: URL, init: RequestInit) => transport(url.href, { ...init, headers })
}

export async function fetchAdapterCatalog(
  binding: string, provider: string, config: ApiModelConfig, signal: AbortSignal | undefined,
  standard: (signal: AbortSignal, messages: boolean) => Promise<ModelEntry[]>,
) {
  signal?.throwIfAborted()
  const adapter = await resolveProviderAdapter(binding)
  if (!config.adapterIdentity || providerAdapterCatalogIdentity(binding) !== config.adapterIdentity) {
    throw new Error('Provider adapter changed. Refresh the channel catalog.')
  }
  const { catalog, baseProtocol } = adapter.contribution
  if (!allowedProtocolAdapterBaseProtocols(provider).includes(baseProtocol) || config.oauthConfigured) {
    throw new Error('This channel does not support the selected adapter protocol.')
  }
  const messages = baseProtocol === 'anthropic-messages'
  const lifetime = new AbortController()
  const release = adapter.onUnavailable?.(error => lifetime.abort(error))
  const owned = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
  const runner = createProviderAdapterRunner(adapter, owned)
  try {
    owned.throwIfAborted()
    if (!catalog) {
      const models = await standard(owned, messages)
      adapter.assertCurrent()
      return models
    }
    const baseUrl = requireProviderRouteBaseUrl(provider, config.capabilityRoute?.baseUrl ?? config.baseUrl)
    const url = new URL(baseUrl)
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.hash
      || catalog.pagination && url.searchParams.has(catalog.pagination.query)) throw new Error('Invalid catalog endpoint.')
    // The manifest validates path segments. No origin or query comes from the plugin or a response.
    url.pathname = url.pathname.replace(/\/+$/u, '') + '/' + catalog.path
    const secrets = new Set<string>()
    for (const value of url.searchParams.values()) rememberSecret(secrets, value)
    const get = catalogTransport(provider, baseUrl, config, messages, secrets)
    const cursors = new Set<string>()
    const models = new Map<string, ReturnType<typeof projectAdapterCatalogPage>[number]>()
    for (;;) {
      owned.throwIfAborted()
      adapter.assertCurrent()
      const response = await get(url, { method: 'GET', signal: owned, redirect: 'error', credentials: 'omit', cache: 'no-store' })
      if (!response.ok || response.redirected) {
        await response.body?.cancel()
        throw new Error('Provider catalog HTTP ' + response.status)
      }
      const json: unknown = await response.json().catch(() => { throw new Error('Invalid provider catalog JSON.') })
      const clean = redactJson(json, secrets)
      const body = await runner.transformCatalog(clean)
      const page = projectAdapterCatalogPage(catalog, body)
      for (const model of page) if (!models.has(model.id)) models.set(model.id, model)
      // Guest code can normalize model rows, but cannot manufacture pagination instructions.
      const cursor = adapterCatalogCursor(catalog, clean)
      if (!catalog.pagination || !cursor) break
      if (cursors.has(cursor)) throw new Error('Repeated provider catalog cursor.')
      cursors.add(cursor)
      url.searchParams.set(catalog.pagination.query, cursor)
    }
    adapter.assertCurrent()
    return [...models.values()]
  } finally {
    runner.dispose()
    release?.()
  }
}
