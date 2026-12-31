// SPDX-License-Identifier: MPL-2.0
import { previewDirectModelRoute, resolveDirectModelProtocol, usesOfficialGoogleVertexAnthropic } from './directModelProtocol'
import { isOfficialAnthropicMessagesBaseUrl, isOfficialGoogleVertexOpenApiBaseUrl, resolveOfficialOpenAIEndpoint } from './providerDefaults'
import { GOOGLE_VERTEX_PROVIDER_ID } from './googleVertex'
import { isAllowedChannelProtocolPreference, officialDualProtocolEndpoints, resolveEffectiveChannelProtocolPreference, selectedProtocolBaseUrl } from './openaiProtocol'
import { effectiveOpenAIChatCacheTtl, supportsOpenAICacheRetentionChoice } from './openaiPromptCacheTtl'
import { bailianPromptCacheField, supportsQwenPromptCache } from './capabilities/qwen'
import { supportsGeminiWriteControl } from './capabilities/google'
import { isOfficialMetaEndpoint, META_MEDIA } from './capabilities/meta'
import { KIMI_K3_MODELS } from './capabilities/moonshotai'
import { resolveCompatibleModelPolicy } from './capabilities/resolve'
import { supportsExplicitOpenAIPrefixCachingModel } from './modelIdentity'
import type { ProviderModelPolicy } from './modelDirectory'
import type { ProviderPromptCacheSettings } from '../contracts/providerConfig'

type CacheChannel = NonNullable<Parameters<typeof previewDirectModelRoute>[2]> & ProviderPromptCacheSettings & {
  modelPolicy?: ProviderModelPolicy
}

// Resolve against the same channel and protocol as a normal request. No quota
// reads, credential allocation or model probes just to populate a menu.
export function sessionCacheRoute(provider: string, model: string, channel: CacheChannel | undefined) {
  if (!model.trim() || !channel || channel.modelPolicy?.disabled) return
  return channelCacheRoute(provider, model, channel)
}

/** A channel can be configured before its first catalog read. Only this editor can omit the model. */
function channelCacheRoute(provider: string, model: string | undefined, channel: CacheChannel) {
  if (!['openai', 'meta_muse', 'moonshotai', 'volcengine', 'anthropic', GOOGLE_VERTEX_PROVIDER_ID, 'google', 'qwen'].includes(provider)) return
  if (channel.authType !== undefined && channel.authType !== 'api_key') return
  if (['openai', 'meta_muse', 'moonshotai', 'volcengine', 'qwen'].includes(provider) && channel.openaiProtocol !== undefined
    && !isAllowedChannelProtocolPreference(provider, channel.openaiProtocol)) return
  const route = previewDirectModelRoute(provider, model, channel)
  if (!route) return
  // ProviderManager switches first-party protocol paths before the adapter
  // resolves Auto a second time (notably Kimi /anthropic -> /v1).
  const configured = { ...route, openaiProtocol: channel.openaiProtocol, modelProtocols: channel.modelProtocols }
  const baseUrl = provider === 'moonshotai'
    ? selectedProtocolBaseUrl(provider, route.baseUrl, resolveEffectiveChannelProtocolPreference(configured))
    : route.baseUrl
  const selectedProtocol = baseUrl === route.baseUrl ? route.providerName : resolveDirectModelProtocol({ ...configured, baseUrl })
  const vertexDefault = model === undefined && provider === GOOGLE_VERTEX_PROVIDER_ID && isOfficialGoogleVertexOpenApiBaseUrl(baseUrl)
  const protocol = vertexDefault ? 'anthropic-messages' : selectedProtocol
  const key = provider + '/' + protocol
  const scope = { key, baseUrl, protocol }
  if (provider === 'google' && protocol === 'google-generate-content'
    && (model === undefined || supportsGeminiWriteControl(model))) {
    return { ...scope, field: 'geminiCacheWritesEnabled', choices: ['allow', 'no_write'],
      channelDefault: channel.geminiCacheWritesEnabled === false ? 'no_write' : 'allow' } as const
  }
  if (provider === 'qwen' && (protocol === 'openai-chat-completions' || protocol === 'openai-responses')) {
    const field = model === undefined
      ? (supportsQwenPromptCache(route) ? 'qwenPromptCacheTtl' : undefined)
      : bailianPromptCacheField(route, model)
    if (!field) return
    // A paid Qwen4 override must never be reused for a hosted Kimi model.
    return { ...scope, key: key + '/' + field, field, choices: ['default', '5m', '1h'],
      channelDefault: channel[field] ?? 'default' } as const
  }
  if (provider === 'meta_muse' && isOfficialMetaEndpoint(baseUrl) && !META_MEDIA.some(item => item.id === model)
    && (protocol === 'openai-chat-completions' || protocol === 'openai-responses')) {
    return { ...scope, key: key + '/retention', field: 'metaPromptCacheRetention',
      choices: ['default', 'in_memory', '24h'], channelDefault: channel.metaPromptCacheRetention ?? 'default' } as const
  }
  if (provider === 'openai' && model && resolveOfficialOpenAIEndpoint(baseUrl)
    && supportsOpenAICacheRetentionChoice(model)
    && (protocol === 'openai-chat-completions' || protocol === 'openai-responses')) {
    return { ...scope, key: key + '/retention', field: 'openaiPromptCacheRetention',
      choices: ['default', 'in_memory', '24h'], channelDefault: channel.openaiPromptCacheRetention ?? 'default' } as const
  }
  if (provider === 'openai' && resolveOfficialOpenAIEndpoint(baseUrl)
    && (model === undefined || supportsExplicitOpenAIPrefixCachingModel(model))) {
    const field = 'openaiPromptCacheTtl' as const
    if (protocol === 'openai-responses') return {
      ...scope, field, choices: ['30m', '12h_prefix', '12h', 'off'] as const, channelDefault: channel[field] ?? '30m' as const,
    }
    if (protocol === 'openai-chat-completions') return {
      ...scope, field: 'openaiChatPromptCacheTtl', choices: ['30m', '12h_prefix', 'off'],
      channelDefault: effectiveOpenAIChatCacheTtl(channel),
    } as const
  }
  if (protocol === 'anthropic-messages' && (provider === 'anthropic' && isOfficialAnthropicMessagesBaseUrl(baseUrl)
    || vertexDefault || usesOfficialGoogleVertexAnthropic(route))) {
    return { ...scope, field: 'anthropicPromptCacheTtl' as const, choices: ['5m', '1h', 'off'] as const,
      channelDefault: channel.anthropicPromptCacheTtl ?? '5m' as const }
  }
  if (model !== undefined && (
    provider === 'moonshotai' && KIMI_K3_MODELS.includes(model) && officialDualProtocolEndpoints(provider, baseUrl)
    || provider === 'volcengine' && resolveCompatibleModelPolicy(route, model).kimiImplicitCache
  )) {
    const field = protocol === 'anthropic-messages' ? 'kimiMessagesPromptCacheTtl'
      : protocol === 'openai-chat-completions' ? 'kimiChatPromptCacheTtl'
        : protocol === 'openai-responses' ? 'kimiPromptCacheTtl' : undefined
    if (field) return { ...scope, field, choices: ['5m', '1h'], channelDefault: channel[field] ?? '5m' } as const
  }
}

type CacheRoute = NonNullable<ReturnType<typeof channelCacheRoute>>

/** Present a single field per persisted policy. On a mixed pool, only the
 * reachable official endpoints contribute controls. Dispatch checks again. */
export function channelCacheControls(provider: string, models: readonly (string | undefined)[], channel: CacheChannel) {
  const grouped = new Map<CacheRoute['field'], { route: CacheRoute; model?: string; mixedProtocol: boolean }>()
  const pool = channel.keyRotationMode === 'round_robin' || channel.keyRotationMode === 'failover'
  const candidates = pool && channel.apiKeys?.length
    ? channel.apiKeys.filter(key => key.enabled !== false).map(key => ({ ...channel, activeApiKeyId: key.id, keyRotationMode: 'manual' }))
    : [channel]
  for (const candidate of candidates) {
    for (const model of models) {
      const route = channelCacheRoute(provider, model, candidate)
      if (!route) continue
      const group = grouped.get(route.field)
      if (!group) grouped.set(route.field, { route, model, mixedProtocol: false })
      else {
        if (group.model !== model) group.model = undefined
        if (group.route.protocol !== route.protocol) group.mixedProtocol = true
      }
    }
  }
  // Keep controls in a stable order as catalog results and selections change.
  const order: CacheRoute['field'][] = [
    'openaiPromptCacheTtl', 'openaiChatPromptCacheTtl', 'openaiPromptCacheRetention', 'metaPromptCacheRetention', 'anthropicPromptCacheTtl',
    'kimiPromptCacheTtl', 'kimiChatPromptCacheTtl', 'kimiMessagesPromptCacheTtl', 'qwenPromptCacheTtl',
    'qwenKimiPromptCacheTtl', 'geminiCacheWritesEnabled',
  ]
  return order.flatMap(field => {
    const entry = grouped.get(field)
    return entry ? [entry] : []
  })
}
