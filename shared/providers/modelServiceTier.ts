// SPDX-License-Identifier: MPL-2.0
import type { RendererApiProviderConfig } from '../contracts/providerConfig'
import {
  anthropicModelSpeedTiers,
  configuredAnthropicServiceTierRoute,
  resolveAnthropicServiceTierRoute,
  type AnthropicServiceTierRoute,
} from './anthropicServiceTier'
import { GOOGLE_VERTEX_PROVIDER_ID, isGoogleVertexAnthropicModel } from './googleVertex'
import type { OpenAIProtocolPreference } from './openaiProtocol'
import {
  configuredGoogleServiceTierRoute,
  googleModelSpeedTiers,
  resolveGoogleServiceTierRoute,
  type GoogleServiceTierRoute,
} from './googleServiceTier'
import {
  configuredOpenAIServiceTierRoute,
  openAIModelSpeedTiers,
  resolveOpenAIServiceTierRoute,
  type ModelSpeedTier,
  type OpenAIServiceTierRoute,
} from './openaiServiceTier'

export type ModelServiceTierRoute = OpenAIServiceTierRoute | GoogleServiceTierRoute | AnthropicServiceTierRoute
export type ServiceTierProviderId = 'openai' | 'openai-codex' | 'anthropic' | 'google' | typeof GOOGLE_VERTEX_PROVIDER_ID

export function isServiceTierProviderId(value: unknown): value is ServiceTierProviderId {
  return value === 'openai'
    || value === 'openai-codex'
    || value === 'anthropic'
    || value === 'google'
    || value === GOOGLE_VERTEX_PROVIDER_ID
}

export function resolveModelServiceTierRoute(config: Readonly<{
  provider: string
  baseUrl?: string | null
  openaiProtocol?: OpenAIProtocolPreference
  protocolAdapterId?: string | null
}>): ModelServiceTierRoute | undefined {
  return resolveOpenAIServiceTierRoute(config)
    ?? resolveGoogleServiceTierRoute(config)
    ?? resolveAnthropicServiceTierRoute(config)
}

export function configuredModelServiceTierRoute(
  provider: string,
  config: Readonly<RendererApiProviderConfig>,
): ModelServiceTierRoute | undefined {
  return configuredOpenAIServiceTierRoute(provider, config)
    ?? configuredGoogleServiceTierRoute(provider, config)
    ?? configuredAnthropicServiceTierRoute(provider, config)
}

export function resolveSupportedModelSpeedTiers(
  model: string,
  route?: ModelServiceTierRoute | null,
): readonly ModelSpeedTier[] {
  if (!route) return []
  if (route === 'anthropic_api') return anthropicModelSpeedTiers(model, route)
  if (route === 'google_vertex' && isGoogleVertexAnthropicModel(model)) return anthropicModelSpeedTiers(model, route)
  if (route === 'google_ai_studio' || route === 'google_vertex') return googleModelSpeedTiers(model, route)
  return openAIModelSpeedTiers(model, route)
}
