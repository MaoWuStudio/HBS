// SPDX-License-Identifier: MPL-2.0
import type { RendererApiProviderConfig } from '../contracts/providerConfig'
import { stripGoogleVertexAnthropicModelPrefix } from './googleVertex'
import type { ModelSpeedTier } from './modelSpeedTier'
import { isOfficialAnthropicMessagesBaseUrl } from './providerDefaults'

export type AnthropicServiceTierRoute = 'anthropic_api'

export function resolveAnthropicServiceTierRoute(config: Readonly<{
  provider: string
  baseUrl?: string | null
  protocolAdapterId?: string | null
}>): AnthropicServiceTierRoute | undefined {
  if (config.protocolAdapterId) return undefined
  if (config.provider.trim().toLowerCase() !== 'anthropic') return undefined
  return isOfficialAnthropicMessagesBaseUrl(config.baseUrl) ? 'anthropic_api' : undefined
}

/** A rotating pool can advertise paid speed tiers only when every selectable endpoint honors them. */
export function configuredAnthropicServiceTierRoute(
  provider: string,
  config: Readonly<RendererApiProviderConfig>,
): AnthropicServiceTierRoute | undefined {
  if (config.protocolAdapterIdUnavailable || config.protocolAdapterId) return undefined
  if (provider.trim().toLowerCase() !== 'anthropic') return undefined
  const forEndpoint = (baseUrl?: string) => resolveAnthropicServiceTierRoute({ provider: 'anthropic', baseUrl })
  if (config.authType === 'oauth') return config.baseUrlUnavailable ? undefined : forEndpoint(config.baseUrl)
  const enabled = Array.isArray(config.apiKeys) ? config.apiKeys.filter(key => key?.enabled !== false && key?.configured === true) : []
  const candidates = config.keyRotationMode === 'round_robin' || config.keyRotationMode === 'failover'
    ? enabled
    : [config.activeApiKeyId ? enabled.find(key => key.id === config.activeApiKeyId) : enabled[0]]
  const routes = candidates.map(key => key && !key.baseUrlUnavailable && (key.baseUrl || !config.baseUrlUnavailable)
    ? forEndpoint(key.baseUrl || config.baseUrl) : undefined)
  return routes.length && routes.every(route => route === routes[0]) ? routes[0] : undefined
}

const ANTHROPIC_FAST_MODE_MODELS = new Set([
  'claude-opus-5-5',
  'claude-fable-5-2',
  'claude-mythos-5-2',
])

// https://platform.claude.com/docs/en/build-with-claude/fast-mode
export function anthropicModelSpeedTiers(
  model: string,
  route?: AnthropicServiceTierRoute | 'google_vertex',
): readonly ModelSpeedTier[] {
  if (route !== 'anthropic_api' && route !== 'google_vertex') return []
  const canonical = stripGoogleVertexAnthropicModelPrefix(model)
    .toLowerCase()
    .replace(/@(?:\d{8}|default)$/u, '')
    .replace(/-\d{8}$/u, '')
  if (canonical === 'claude-opus-5-6' && route === 'google_vertex') return ['standard', 'fast']
  return ANTHROPIC_FAST_MODE_MODELS.has(canonical) ? ['standard', 'fast'] : []
}

export function projectAnthropicSpeed(
  requested: ModelSpeedTier | undefined,
  model: string,
  route: AnthropicServiceTierRoute | 'google_vertex' | undefined,
): 'fast' | undefined {
  if (!requested || !route) return undefined
  if (!anthropicModelSpeedTiers(model, route).includes(requested)) {
    throw new Error(`Speed tier ${requested} is unavailable for ${model} on ${route}.`)
  }
  return requested === 'fast' ? 'fast' : undefined
}
