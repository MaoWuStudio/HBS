// SPDX-License-Identifier: MPL-2.0
import type { RendererApiProviderConfig } from '../contracts/providerConfig'
import {
  GOOGLE_VERTEX_PROVIDER_ID,
  resolveProviderCredentialRouteBaseUrl,
  tryReadGoogleVertexEndpoint,
} from './googleVertex'
import type { ModelSpeedTier } from './modelSpeedTier'
import {
  isOfficialGoogleGenerateContentBaseUrl,
  UNREADABLE_PROVIDER_ROUTE_ENDPOINT,
} from './providerDefaults'

export type GoogleServiceTierRoute = 'google_ai_studio' | 'google_vertex'
export type GoogleWireServiceTier = 'standard' | 'flex' | 'priority'

const VERTEX_PRIORITY_PAYGO_LOCATIONS = new Set(['global', 'us', 'eu'])

export function resolveGoogleServiceTierRoute(config: Readonly<{
  provider: string
  baseUrl?: string | null
  protocolAdapterId?: string | null
}>): GoogleServiceTierRoute | undefined {
  if (config.protocolAdapterId) return undefined
  const normalizedProvider = config.provider.trim().toLowerCase()
  if (normalizedProvider === 'google') {
    return isOfficialGoogleGenerateContentBaseUrl(config.baseUrl) ? 'google_ai_studio' : undefined
  }
  if (normalizedProvider === GOOGLE_VERTEX_PROVIDER_ID) {
    const endpoint = tryReadGoogleVertexEndpoint(config.baseUrl ?? undefined)
    // Vertex AI Priority PayGo supports `global` plus `us` / `eu` multi-regions
    // (single-region endpoints such as `us-central1` remain excluded; Flex is
    // still excluded on Vertex for Gemini 4 in `googleModelSpeedTiers`).
    return endpoint && VERTEX_PRIORITY_PAYGO_LOCATIONS.has(endpoint.location) ? 'google_vertex' : undefined
  }
  return undefined
}

/** A rotating pool can advertise paid/flex tiers only when every selectable endpoint honors them. */
export function configuredGoogleServiceTierRoute(
  provider: string,
  config: Readonly<RendererApiProviderConfig>,
): GoogleServiceTierRoute | undefined {
  if (config.protocolAdapterIdUnavailable || config.protocolAdapterId) return undefined
  const normalizedProvider = provider.trim().toLowerCase()
  if (normalizedProvider !== 'google' && normalizedProvider !== GOOGLE_VERTEX_PROVIDER_ID) return undefined
  const forEndpoint = (baseUrl?: string) => resolveGoogleServiceTierRoute({ provider: normalizedProvider, baseUrl })
  if (config.authType === 'oauth') return config.baseUrlUnavailable ? undefined : forEndpoint(config.baseUrl)
  const allKeys = Array.isArray(config.apiKeys) ? config.apiKeys : []
  const enabled = allKeys.filter(key => key?.enabled !== false && key?.configured === true)
  const candidates = config.keyRotationMode === 'round_robin' || config.keyRotationMode === 'failover'
    ? enabled
    : [config.activeApiKeyId ? enabled.find(key => key.id === config.activeApiKeyId) : enabled[0]]
  const routes = candidates.map((key) => {
    if (!key || key.baseUrlUnavailable) return undefined
    if (normalizedProvider === GOOGLE_VERTEX_PROVIDER_ID) {
      try {
        const resolved = resolveProviderCredentialRouteBaseUrl({
          provider: GOOGLE_VERTEX_PROVIDER_ID,
          channelBaseUrl: config.baseUrlUnavailable ? UNREADABLE_PROVIDER_ROUTE_ENDPOINT : config.baseUrl,
          credential: key,
          credentialCount: allKeys.length,
        })
        return forEndpoint(resolved)
      } catch {
        return undefined
      }
    }
    return key.baseUrl || !config.baseUrlUnavailable ? forEndpoint(key.baseUrl || config.baseUrl) : undefined
  })
  return routes.length && routes.every(route => route === routes[0]) ? routes[0] : undefined
}

// https://ai.google.dev/gemini-api/docs/flex-inference
// https://ai.google.dev/gemini-api/docs/priority-inference
// https://cloud.google.com/vertex-ai/generative-ai/docs/flex-paygo
//
// Support boundary (do NOT flag as missing coverage):
// - HBS general chat officially supports Gemini 4+ models only.
// - Pre-Gemini-4 chat models (Gemini 3.x / 2.5 / 2.0) intentionally return `[]`
//   and must not be re-added here.
// - On Vertex AI, Gemini 4 supports Standard and Priority PayGo only (no Flex).
export function googleModelSpeedTiers(model: string, route?: GoogleServiceTierRoute): readonly ModelSpeedTier[] {
  if (route !== 'google_ai_studio' && route !== 'google_vertex') return []
  const raw = model.trim().toLowerCase().replace(/^(?:google|models)\//u, '')
  if (
    !raw
    || /^(?:gemma|imagen|veo|lyria|genie|aqa)(?:$|-)/u.test(raw)
    || /^gemini-(?:omni|live|embedding|decision|robotics|nano-banana|computer-use)(?:$|-)/u.test(raw)
    || /(?:^|-)(?:image|tts|transcribe|live|audio|embedding|robotics|computer-use|contributor)(?:$|-)/u.test(raw)
  ) {
    return []
  }
  const slug = raw.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{2}-\d{4}|\d{3}|latest)$/u, '')
  if (/^gemini-(?:helium(?:-[a-z0-9-]+)?|4(?:\.\d+)?-[a-z0-9-]+)$/u.test(slug)) {
    return route === 'google_vertex' ? ['standard', 'fast'] : ['standard', 'fast', 'flex']
  }
  // Pre-Gemini-4 chat models and unlisted IDs intentionally do not advertise service tiers.
  return []
}

export function projectGoogleServiceTier(
  requested: ModelSpeedTier | undefined,
  model: string,
  route: GoogleServiceTierRoute | undefined,
): Exclude<GoogleWireServiceTier, 'standard'> | undefined {
  if (!requested || !route) return undefined
  if (!googleModelSpeedTiers(model, route).includes(requested)) {
    throw new Error(`Service tier ${requested} is unavailable for ${model} on ${route}.`)
  }
  if (requested === 'standard') return undefined
  return requested === 'fast' ? 'priority' : 'flex'
}

export function vertexServiceTierHeaders(
  tier: Exclude<GoogleWireServiceTier, 'standard'> | undefined,
): Readonly<Record<string, string>> {
  if (!tier) return {}
  return {
    'X-Vertex-AI-LLM-Request-Type': 'shared',
    'X-Vertex-AI-LLM-Shared-Request-Type': tier,
  }
}
