// SPDX-License-Identifier: MPL-2.0
import { isGoogleVertexAnthropicModel } from '@shared/providers/googleVertex'
import { isAstra63 } from '@shared/providers/openaiAstra'
import {
  resolveSupportedModelSpeedTiers,
  type ModelServiceTierRoute,
} from '@shared/providers/modelServiceTier'
import { isModelSpeedTier, type ModelSpeedTier } from '@shared/providers/openaiServiceTier'

export type { ModelSpeedTier } from '@shared/providers/openaiServiceTier'

export interface ModelSpeedCapability {
  readonly supported: boolean
  readonly tiers: readonly ModelSpeedTier[]
  readonly isChatGPTOAuth: boolean
  readonly isGPT62: boolean
  readonly isAstra63?: boolean
  readonly isGoogleGemini?: boolean
}

export interface ModelSpeedPresentation {
  readonly tier: ModelSpeedTier
  readonly multiplier: '' | '1.8x' | '2x' | '2.5x' | '3x' | '6x' | '8x' | '0.5x'
}

export function resolveModelSpeedCapability(model: string, route?: ModelServiceTierRoute): ModelSpeedCapability {
  const tiers = resolveSupportedModelSpeedTiers(model, route)
  return {
    supported: tiers.length > 0,
    tiers,
    isChatGPTOAuth: route === 'subscription',
    isAstra63: isAstra63(model),
    isGPT62: /^(?:openai-codex\/)?gpt-6\.2-/iu.test(model.trim()),
    isGoogleGemini: route === 'google_ai_studio' || (route === 'google_vertex' && !isGoogleVertexAnthropicModel(model)),
  }
}

export function resolveEffectiveModelSpeedTier(
  tier: ModelSpeedTier | string | null | undefined,
  capability: Readonly<ModelSpeedCapability>,
): ModelSpeedTier {
  if (!capability.supported) return 'standard'
  if (isModelSpeedTier(tier) && capability.tiers.includes(tier)) {
    return tier
  }
  return 'standard'
}

export function cycleModelSpeedTier(
  current: ModelSpeedTier | string | null | undefined,
  capability: Readonly<ModelSpeedCapability>,
): ModelSpeedTier {
  if (!capability.supported || capability.tiers.length === 0) return 'standard'
  const effective = resolveEffectiveModelSpeedTier(current, capability)
  const index = capability.tiers.indexOf(effective)
  return capability.tiers[(index + 1) % capability.tiers.length] ?? 'standard'
}

export function presentModelSpeedBadge(
  tier: ModelSpeedTier,
  capability: Readonly<ModelSpeedCapability>,
): ModelSpeedPresentation {
  const effective = resolveEffectiveModelSpeedTier(tier, capability)
  if (effective === 'fast') {
    if (capability.isGoogleGemini) {
      return { tier: 'fast', multiplier: '1.8x' }
    }
    return { tier: 'fast', multiplier: capability.isChatGPTOAuth && !capability.isGPT62 && !capability.isAstra63 ? '2.5x' : '2x' }
  }
  if (effective === 'ultrafast') {
    if (capability.isGPT62) {
      // API promotion ends March 1 at midnight Pacific. Subscription badges show included usage.
      // https://developers.openai.com/api/docs/pricing
      const promotional = !capability.isChatGPTOAuth && Date.now() < Date.UTC(2027, 2, 1, 8)
      return { tier: 'ultrafast', multiplier: promotional ? '3x' : '6x' }
    }
    return { tier: 'ultrafast', multiplier: capability.isChatGPTOAuth ? '8x' : '6x' }
  }
  if (effective === 'flex') {
    return { tier: 'flex', multiplier: '0.5x' }
  }
  return { tier: 'standard', multiplier: '' }
}
