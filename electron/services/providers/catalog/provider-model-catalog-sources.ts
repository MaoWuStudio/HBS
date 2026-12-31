// SPDX-License-Identifier: MPL-2.0
import { subscriptionPreset, subscriptionRoute } from '@shared/providers/subscriptionPresets'
import { oauthOwner } from '@shared/providers/providerOAuth'
import type { ProviderModelCatalogRequest } from '@shared/providers/providerModelCatalog'
import { localLiveCatalogBaseUrl } from '@shared/contracts/localLiveVoice'
import {
  selectedProtocolBaseUrl,
  supportsAnthropicMessagesSelection,
  supportsGoogleGenerateContentSelection,
} from '@shared/providers/openaiProtocol'
import { isUnreadableProviderRouteEndpoint, resolveProviderRouteBaseUrl } from '@shared/providers/providerDefaults'
import { resolveProviderCredentialRouteBaseUrl } from '@shared/providers/googleVertex'
import { allowsKeylessProviderAccess, isLoopbackProviderEndpoint } from '@shared/providers/providerSourceKind'
import { getProviderApiKeyEntries, type ApiProviderConfig } from '../../config/provider-api-key-config'
import { resolveEndpointScopedContextWindowOverrides } from '../../config/endpoint-scoped-context-window-overrides'
import { loadProviderOAuthCredentials, listProviderOAuthCredentials } from '../auth/provider-auth-store'
import { createOpenAICodexOAuthFetch } from '../auth/openai-codex-oauth-fetch'
import { createXaiOAuthFetch } from '../auth/xai-oauth-fetch'
import { catalogScope } from './model-admission'
import type { ProviderModelCatalogSource } from './provider-model-catalog'
import { providerAdapterCatalogIdentity } from '../adapters/provider-adapter-registry'
import { generationCapabilities } from '../local/generation-models'
import { localEndpoint, matchesGenerationService } from '../local/runtime-options'

interface ModelAuthResolver {
  getCredentials: typeof loadProviderOAuthCredentials
  listCredentials: typeof listProviderOAuthCredentials
  createOpenAICodexOAuthFetch: typeof createOpenAICodexOAuthFetch
  createXaiOAuthFetch: typeof createXaiOAuthFetch
}

const defaultAuth: ModelAuthResolver = {
  getCredentials: loadProviderOAuthCredentials,
  listCredentials: listProviderOAuthCredentials,
  createOpenAICodexOAuthFetch,
  createXaiOAuthFetch,
}

function unavailableSource(reason: string): ProviderModelCatalogSource[] {
  return [{ config: { credentialIdentity: `unavailable:${reason}` }, error: reason, modelAllowlistMode: 'explicit' }]
}

/** Resolves credentials inside Host, without changing active identity, config or quota. */
export function buildProviderModelSources(
  provider: string,
  config: ApiProviderConfig,
  draft?: ProviderModelCatalogRequest['draft'],
  auth: ModelAuthResolver = defaultAuth,
): ProviderModelCatalogSource[] {
  const savedEndpointUnreadable = isUnreadableProviderRouteEndpoint(config.baseUrl)
  if (subscriptionPreset(provider) && draft?.baseUrl !== undefined && !subscriptionRoute(provider, draft.baseUrl)) {
    return unavailableSource('provider_endpoint_invalid')
  }
  if (savedEndpointUnreadable && draft?.baseUrl !== undefined && !draft.baseUrl.trim()) return unavailableSource('provider_endpoint_invalid')
  const keys = getProviderApiKeyEntries(config)
  const targetSavedKey = draft?.keyId !== undefined ? keys.find((item) => item.id === draft.keyId) : undefined
  const generation = config.localRuntime?.engine === 'generation'
  const live = generation && config.localRuntime?.generationProtocol === 'live'
  const liveCatalog = live ? localLiveCatalogBaseUrl(config.baseUrl) : undefined
  if (live && !liveCatalog) return unavailableSource('provider_endpoint_invalid')
  const sameService = (endpoint: unknown) => matchesGenerationService(config, endpoint)
  // A generation credential belongs to the registered loopback path, even during
  // an explicit directory refresh or a test of a draft endpoint.
  if (generation && (config.authType === 'oauth' || config.protocolAdapterId || draft?.oauthCredentialId !== undefined
    || !sameService(draft?.baseUrl ?? config.baseUrl)
    || targetSavedKey?.baseUrl && !sameService(targetSavedKey.baseUrl))) return unavailableSource('provider_endpoint_invalid')
  if (draft?.keyId !== undefined && isUnreadableProviderRouteEndpoint(targetSavedKey?.baseUrl)) {
    return unavailableSource(draft.baseUrl?.trim() ? 'provider_saved_endpoint_unavailable' : 'provider_endpoint_invalid')
  }
  const targetHasExplicitEndpoint = typeof targetSavedKey?.baseUrl === 'string' && Boolean(targetSavedKey.baseUrl.trim())
  if (savedEndpointUnreadable && draft?.baseUrl !== undefined && draft.apiKey === undefined && !targetHasExplicitEndpoint
    && (draft.keyId !== undefined || draft.oauthCredentialId !== undefined || config.authType === 'oauth'
      || keys.some(key => key.enabled !== false && !(typeof key.baseUrl === 'string' && key.baseUrl.trim())))) {
    // A draft can use a newly supplied key, but an unknown saved route does
    // not authorize its stored credential at a different address.
    return unavailableSource('provider_saved_endpoint_unavailable')
  }
  const adapterIdentity = config.protocolAdapterId ? providerAdapterCatalogIdentity(config.protocolAdapterId) : undefined
  if (config.protocolAdapterId && !adapterIdentity) return unavailableSource('provider_adapter_unavailable')
  const routeForBaseUrl = (resolvedBaseUrl: string | undefined) => {
    if (generation) {
      const runtime = config.localRuntime
      const managedInventory = runtime?.managedPackage ? Object.entries(runtime.generationModels ?? {}).map(([id, options]) => ({
        id, displayName: options.name ?? id, provider, supportsThinking: false, capabilities: generationCapabilities(options),
      })) : undefined
      return { baseUrl: liveCatalog ?? localEndpoint(config.baseUrl), includeModalities: true, ...(managedInventory && { managedInventory }) }
    }
    const contextWindowOverrides = resolveEndpointScopedContextWindowOverrides(config, resolvedBaseUrl)
    if (config.localRuntime?.engine === 'ollama' && !config.protocolAdapterId && config.authType !== 'oauth'
      && isLoopbackProviderEndpoint(resolvedBaseUrl) && resolvedBaseUrl === config.baseUrl) {
      return {
        baseUrl: resolvedBaseUrl, ollamaCatalog: true as const,
        capabilityRoute: { baseUrl: resolvedBaseUrl, openaiProtocol: 'chat_completions' as const },
        ...(contextWindowOverrides && { contextWindowOverrides }),
      }
    }
    const protocol = config.protocolAdapterId ? undefined : draft?.openaiProtocol ?? config.openaiProtocol
    const messages = supportsAnthropicMessagesSelection(provider) && protocol === 'anthropic_messages'
    const google = supportsGoogleGenerateContentSelection(provider) && protocol === 'google_generate_content'
    const baseUrl = messages || google ? resolvedBaseUrl : selectedProtocolBaseUrl(provider, resolvedBaseUrl, protocol)
    return {
      baseUrl,
      includeModalities: true,
      ...(adapterIdentity && { adapterIdentity }),
      ...((protocol || config.modelProtocols || config.protocolAdapterId || resolvedBaseUrl !== baseUrl) && {
        capabilityRoute: { baseUrl: resolvedBaseUrl, openaiProtocol: protocol, modelProtocols: config.modelProtocols,
          protocolAdapterId: config.protocolAdapterId },
      }),
      ...(messages ? { messagesCatalog: true as const } : {}),
      ...(google ? { googleCatalog: true as const } : {}),
      ...(contextWindowOverrides ? { contextWindowOverrides } : {}),
    }
  }
  const selection = {
    ...(!draft && (config.activeApiKeyId || config.activeOAuthCredentialId || config.keyRotationMode) && { scopePolicy: catalogScope(config) }),
    ...(config.modelPolicy && { modelPolicy: config.modelPolicy }),
    modelAllowlist: config.modelAllowlist, modelAllowlistMode: config.modelAllowlistMode, defaultModel: config.defaultModel,
  }
  const explicitApiKey = draft?.apiKey !== undefined || draft?.keyId !== undefined
  const owner = oauthOwner(provider)
  if (!explicitApiKey && (draft?.oauthCredentialId !== undefined || config.authType === 'oauth')
    && owner) {
    let baseUrl: string | undefined
    try { baseUrl = resolveProviderRouteBaseUrl(provider, draft?.baseUrl ?? config.baseUrl) }
    catch { return unavailableSource('provider_endpoint_invalid') }
    const route = routeForBaseUrl(baseUrl)
    let stored: ReturnType<typeof auth.listCredentials>
    try {
      stored = draft?.oauthCredentialId !== undefined
        ? [auth.getCredentials(owner, draft.oauthCredentialId)].filter((item) => item !== null)
        : auth.listCredentials(owner)
    } catch { return unavailableSource('provider_credential_store_unavailable') }
    const identities = draft?.oauthCredentialId !== undefined
      ? [{ id: draft.oauthCredentialId }]
      : config.oauthAccounts !== undefined
        ? config.oauthAccounts.filter((account) => account.enabled !== false)
        : stored.map((account) => ({ id: account.credentialId }))
    return identities.map((identity) => {
      const credentials = stored.find((item) => item.credentialId === identity.id)
      return {
        ...selection,
        config: {
          ...route,
          oauthConfigured: true,
          credentialIdentity: identity.id,
          ...(credentials ? { authenticatedFetch: provider === 'openai-codex'
            ? auth.createOpenAICodexOAuthFetch({ credentialId: identity.id })
            : auth.createXaiOAuthFetch({ credentialId: identity.id }) } : {}),
        },
        ...(credentials ? { secrets: [credentials.access, credentials.refresh] } : { error: 'OAuth credential is unavailable; sign in again.' }),
      }
    })
  }
  if (draft?.apiKey !== undefined) {
    let baseUrl: string | undefined
    try {
      baseUrl = draft.baseUrl?.trim()
        ? resolveProviderRouteBaseUrl(provider, draft.baseUrl)
        : resolveProviderCredentialRouteBaseUrl({
            provider,
            channelBaseUrl: draft.baseUrl !== undefined ? draft.baseUrl : config.baseUrl,
            credential: { apiKey: draft.apiKey },
            credentialCount: Math.max(keys.length, 1),
          })
    } catch { return unavailableSource('provider_endpoint_invalid') }
    return [{ ...selection, config: { ...routeForBaseUrl(baseUrl), apiKey: draft.apiKey } }]
  }
  if (draft?.keyId !== undefined) {
    let baseUrl: string | undefined
    try {
      baseUrl = draft.baseUrl?.trim()
        ? resolveProviderRouteBaseUrl(provider, draft.baseUrl)
        : resolveProviderCredentialRouteBaseUrl({
            provider,
            channelBaseUrl: draft.baseUrl !== undefined ? draft.baseUrl : config.baseUrl,
            // A supplied draft endpoint replaces the saved key override, even when cleared.
            credential: draft.baseUrl === undefined || !targetSavedKey ? targetSavedKey : { apiKey: targetSavedKey.apiKey },
            credentialCount: keys.length,
          })
    } catch { return unavailableSource('provider_endpoint_invalid') }
    return [{ ...selection, config: { ...routeForBaseUrl(baseUrl), credentialIdentity: draft.keyId, apiKey: targetSavedKey?.apiKey },
      ...(!targetSavedKey ? { error: 'API key is unavailable.' } : {}) }]
  }
  if (draft?.baseUrl !== undefined) {
    try { resolveProviderRouteBaseUrl(provider, draft.baseUrl) }
    catch { return unavailableSource('provider_endpoint_invalid') }
  }
  const channelBaseUrl = draft?.baseUrl ?? config.baseUrl
  if (config.authType === 'oauth') {
    try { resolveProviderRouteBaseUrl(provider, channelBaseUrl) }
    catch { return unavailableSource('provider_endpoint_invalid') }
    return []
  }
  const activeKeyId = config.activeApiKeyId
  const enabledKeys = [
    ...keys.filter((key) => key.enabled !== false && key.id === activeKeyId),
    ...keys.filter((key) => key.enabled !== false && key.id !== activeKeyId),
  ]
  // A local OpenAI-compatible service with no enabled key is discovered without credentials;
  // an enabled key always wins, matching chat requests.
  if (!enabledKeys.length) {
    let baseUrl: string | undefined
    try { baseUrl = resolveProviderRouteBaseUrl(provider, channelBaseUrl) }
    catch { return unavailableSource('provider_endpoint_invalid') }
    if (allowsKeylessProviderAccess(provider, config.authType, baseUrl)) {
      return [{ ...selection, config: { ...routeForBaseUrl(baseUrl), keyless: true } }]
    }
    return []
  }
  return enabledKeys.map((key) => {
    try {
      const keyBaseUrl = resolveProviderCredentialRouteBaseUrl({
        provider,
        channelBaseUrl,
        credential: key,
        credentialCount: keys.length,
      })
      if (!sameService(keyBaseUrl)) throw new Error('provider_endpoint_invalid')
      return {
        ...selection,
        config: { ...routeForBaseUrl(keyBaseUrl), apiKey: key.apiKey, credentialIdentity: key.id },
      }
    } catch {
      return {
        ...selection,
        config: { credentialIdentity: key.id },
        error: 'provider_endpoint_invalid',
        modelAllowlistMode: 'explicit' as const,
      }
    }
  })
}
