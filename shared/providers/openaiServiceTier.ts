// SPDX-License-Identifier: MPL-2.0
import { resolveOfficialOpenAICodexEndpoint, resolveOfficialOpenAIEndpoint } from './providerDefaults'
import { normalizeCanonicalModelSlug } from './modelIdentity'
import type { OpenAIProtocolPreference } from './openaiProtocol'
import type { RendererApiProviderConfig } from '../contracts/providerConfig'
import type { ModelSpeedTier } from './modelSpeedTier'

export { isModelSpeedTier, type ModelSpeedTier } from './modelSpeedTier'
export type OpenAIServiceTierRoute = 'responses' | 'chat_completions' | 'subscription'

export function resolveOpenAIServiceTierRoute(config: Readonly<{
  provider: string; baseUrl?: string | null; openaiProtocol?: OpenAIProtocolPreference; protocolAdapterId?: string | null
}>): OpenAIServiceTierRoute | undefined {
  if (config.protocolAdapterId) return undefined
  if (config.provider === 'openai-codex' && resolveOfficialOpenAICodexEndpoint(config.baseUrl)) return 'subscription'
  if (config.provider !== 'openai' || !resolveOfficialOpenAIEndpoint(config.baseUrl)) return undefined
  return config.openaiProtocol === 'chat_completions' ? 'chat_completions' : 'responses'
}

/** A rotating pool can advertise paid tiers only when every selectable endpoint honors them. */
export function configuredOpenAIServiceTierRoute(provider: string, config: Readonly<RendererApiProviderConfig>): OpenAIServiceTierRoute | undefined {
  if (config.protocolAdapterIdUnavailable || config.protocolAdapterId) return undefined
  const forEndpoint = (baseUrl?: string) => resolveOpenAIServiceTierRoute({ provider, baseUrl, openaiProtocol: config.openaiProtocol })
  if (provider !== 'openai' || config.authType === 'oauth') return config.baseUrlUnavailable ? undefined : forEndpoint(config.baseUrl)
  const enabled = Array.isArray(config.apiKeys) ? config.apiKeys.filter(key => key?.enabled !== false && key?.configured === true) : []
  const candidates = config.keyRotationMode === 'round_robin' || config.keyRotationMode === 'failover'
    ? enabled : [config.activeApiKeyId ? enabled.find(key => key.id === config.activeApiKeyId) : enabled[0]]
  const routes = candidates.map(key => key && !key.baseUrlUnavailable && (key.baseUrl || !config.baseUrlUnavailable)
    ? forEndpoint(key.baseUrl || config.baseUrl) : undefined)
  return routes.length && routes.every(route => route === routes[0]) ? routes[0] : undefined
}

// https://developers.openai.com/api/docs/guides/ultrafast-mode
// https://developers.openai.com/api/docs/guides/flex-processing
export function openAIModelSpeedTiers(model: string, route?: OpenAIServiceTierRoute): readonly ModelSpeedTier[] {
  const slug = normalizeCanonicalModelSlug(model).replace(/-\d{4}-\d{2}-\d{2}$/u, '').replace(/-fast$/u, '')
  const flex = /^gpt-(?:6-(?:astra|sol|luna)|6\.1-(?:sol|terra))$/u.test(slug)
  const ultrafast = /^gpt-(?:6-astra|6\.1-sol|6\.2-(?:astra|sol))$/u.test(slug)
  if (!route || (!flex && !ultrafast && slug !== 'gpt-6.3-astra')) return []
  const tiers: ModelSpeedTier[] = ['standard', 'fast']
  if (route !== 'chat_completions' && ultrafast) tiers.push('ultrafast')
  if (route !== 'subscription' && flex) tiers.push('flex')
  return tiers
}

export function projectOpenAIServiceTier(
  requested: ModelSpeedTier | undefined, model: string, route: OpenAIServiceTierRoute | undefined,
): 'default' | 'fast' | 'priority' | 'ultrafast' | 'flex' | undefined {
  if (!requested || !route) return undefined
  if (!openAIModelSpeedTiers(model, route).includes(requested)) {
    throw new Error(`Service tier ${requested} is unavailable for ${model} on ${route}.`)
  }
  if (requested === 'standard') return route === 'subscription' ? undefined : 'default'
  return requested === 'fast' && route === 'subscription' ? 'priority' : requested
}
