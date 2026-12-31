// SPDX-License-Identifier: MPL-2.0
import { parseRuntimeUrl } from '../runtime/runtimeUrl'
import { isXaiChannel } from './providerOAuth'
import { GOOGLE_VERTEX_PROVIDER_ID, isGoogleVertexAnthropicModel, resolveProviderCredentialRouteBaseUrl, type ProviderCredentialRouteInput } from './googleVertex'
import {
  resolveEffectiveChannelProtocolPreference,
  supportsOpenAIProtocolSelection,
  type ModelProtocolOverrides,
  type OpenAIProtocolPreference,
} from './openaiProtocol'
import { isOfficialGoogleGenerateContentBaseUrl, isOfficialGoogleVertexOpenApiBaseUrl, UNREADABLE_PROVIDER_ROUTE_ENDPOINT, type ProviderRouteEndpoint } from './providerDefaults'

interface DirectModelRoute {
  provider: string
  baseUrl?: string
  model?: string
  protocolAdapterId?: string | null
  openaiProtocol?: OpenAIProtocolPreference
  modelProtocols?: ModelProtocolOverrides
  localRuntime?: { readonly engine?: string } | null
}

export function isGooglePublisherModel(rawModel: string | undefined): boolean {
  const trimmed = rawModel?.trim()
  if (!trimmed) return true
  if (isGoogleVertexAnthropicModel(trimmed)) return false
  if (!trimmed.includes('/')) return true
  return /^(?:google|models)\//iu.test(trimmed)
}

/**
 * Only official Google AI Studio endpoints and official Vertex Google-publisher
 * models run on the native generateContent adapter. Custom relays and Vertex
 * partner MaaS models stay on OpenAICompatibleProvider.
 */
export function usesOfficialGoogleGenerateContent(
  config: Readonly<DirectModelRoute>,
): boolean {
  const normalizedProvider = config.provider.trim().toLowerCase()
  if (normalizedProvider === 'google') {
    return isOfficialGoogleGenerateContentBaseUrl(config.baseUrl)
  }
  if (normalizedProvider === GOOGLE_VERTEX_PROVIDER_ID) {
    return isOfficialGoogleVertexOpenApiBaseUrl(config.baseUrl)
      && isGooglePublisherModel(config.model)
  }
  return false
}

/**
 * Official Vertex AI Anthropic publisher models (`anthropic/claude-*` or `claude-*`)
 * must speak Anthropic's native Messages payload over Vertex `:rawPredict` /
 * `:streamRawPredict` rather than `/endpoints/openapi/chat/completions`.
 */
export function usesOfficialGoogleVertexAnthropic(
  config: Readonly<DirectModelRoute>,
): boolean {
  return config.provider.trim().toLowerCase() === GOOGLE_VERTEX_PROVIDER_ID
    && isOfficialGoogleVertexOpenApiBaseUrl(config.baseUrl)
    && isGoogleVertexAnthropicModel(config.model)
}

function usesMiniMaxAnthropicRoute(config: Readonly<DirectModelRoute>): boolean {
  if (config.openaiProtocol === 'chat_completions') return false
  if (!config.baseUrl?.trim()) return true
  return /\/anthropic(?:\/v1)?\/?$/iu.test(parseRuntimeUrl(config.baseUrl)?.pathname ?? '')
}

export function resolveDirectModelProtocol(config: Readonly<DirectModelRoute>, adapterProtocol?: string) {
  const provider = (config.provider || 'anthropic').toLowerCase()
  if (provider === 'openai-codex' || isXaiChannel(provider)) return 'openai-responses'
  if (config.protocolAdapterId) {
    return provider === 'anthropic' || adapterProtocol === 'anthropic-messages' ? 'anthropic-messages' : 'openai-chat-completions'
  }
  if (config.localRuntime?.engine === 'ollama') return 'openai-chat-completions'
  if (provider === 'anthropic') return 'anthropic-messages'
  if (provider === 'minimax') return usesMiniMaxAnthropicRoute(config) ? 'anthropic-messages' : 'openai-chat-completions'
  if (usesOfficialGoogleVertexAnthropic(config)) return 'anthropic-messages'
  if (usesOfficialGoogleGenerateContent(config)) return 'google-generate-content'
  if (supportsOpenAIProtocolSelection(provider)) {
    const effective = resolveEffectiveChannelProtocolPreference({
      provider,
      baseUrl: config.baseUrl,
      model: config.model,
      openaiProtocol: config.openaiProtocol,
      modelProtocols: config.modelProtocols,
    })
    switch (effective) {
      case 'anthropic_messages':
        return 'anthropic-messages'
      case 'google_generate_content':
        return 'google-generate-content'
      case 'responses':
        return 'openai-responses'
      case 'chat_completions':
        return 'openai-chat-completions'
    }
  }
  return 'openai-chat-completions'
}

interface PreviewChannel extends Omit<DirectModelRoute, 'provider' | 'model' | 'baseUrl'> {
  baseUrl?: ProviderRouteEndpoint
  baseUrlUnavailable?: boolean
  protocolAdapterIdUnavailable?: boolean
  apiKeysUnavailable?: boolean
  apiKeys?: readonly (ProviderCredentialRouteInput & { id: string; enabled?: boolean })[]
  activeApiKeyId?: string
  keyRotationMode?: string
  authType?: string
}

/** Preview only. A credential pool with differing routes needs a real dispatch to choose an endpoint. */
export function previewDirectModelRoute(provider: string, model: string | undefined, config?: PreviewChannel) {
  if (!provider || !config || config.protocolAdapterIdUnavailable || config.protocolAdapterId || config.apiKeysUnavailable) return
  const keys = config.authType === 'oauth' ? [] : config.apiKeys ?? []
  const enabled = keys.filter(key => key.enabled !== false)
  const candidates = config.keyRotationMode === 'round_robin' || config.keyRotationMode === 'failover'
    ? enabled : [config.activeApiKeyId ? enabled.find(key => key.id === config.activeApiKeyId) : enabled[0]]
  if (keys.length && (!candidates.length || !candidates[0])) return
  try {
    const endpoints = new Set((candidates.length ? candidates : [undefined]).map(credential =>
      resolveProviderCredentialRouteBaseUrl({
        provider,
        channelBaseUrl: config.baseUrlUnavailable ? UNREADABLE_PROVIDER_ROUTE_ENDPOINT : config.baseUrl,
        credential,
        credentialCount: keys.length,
      })))
    if (endpoints.size !== 1) return
    const [baseUrl] = endpoints
    const providerName = resolveDirectModelProtocol({
      provider, baseUrl, model, modelProtocols: config.modelProtocols, openaiProtocol: config.openaiProtocol,
    })
    return { providerName, provider, baseUrl, model }
  } catch {
    // An unreadable credential route cannot be replaced by the provider's default endpoint.
    return
  }
}
