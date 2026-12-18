// SPDX-License-Identifier: MPL-2.0
import { fingerprintProviderEndpoint } from '@shared/providers/modelCapabilities'
import { resolveDirectModelProtocol } from '@shared/providers/directModelProtocol'
import { readModelOverrides, type ModelCapabilityOverrides } from '@shared/providers/providerModelGovernance'
import { resolveEndpointScopedProviderVisionOverride } from '@shared/providers/providerVisionOverrides'
import { resolveMediaReadRoute } from '@shared/tools/mediaRead'
import type { ApiProviderConfig } from '../../config/config-store'
import type { ProviderConfig } from '../../ai/types'
import { resolveProviderPromptImageSupport } from '../../ai/provider-vision-capability'

export function resolveSavedModelCapabilities(channel: ApiProviderConfig | undefined, endpoint?: string, model?: string): ModelCapabilityOverrides {
  const endpointFingerprint = fingerprintProviderEndpoint(endpoint)
  const vision = resolveEndpointScopedProviderVisionOverride({ overrides: channel?.visionOverridesByEndpoint, endpointFingerprint, model })
  const saved = channel?.capabilityOverridesByEndpoint?.[endpointFingerprint]
  const { image: _image, ...rest } = readModelOverrides(
    model && saved && Object.hasOwn(saved, model) ? saved[model] : undefined, false)
  return { ...rest, ...(vision && { image: vision.capability }), ...(vision?.mediaTypes && { mediaTypes: vision.mediaTypes }) }
}

/** The declared source type is checked before any resizing or wire adaptation. */
export function acceptsModelMedia(config: Readonly<ProviderConfig>, mediaType: string): boolean {
  if (mediaType.startsWith('image/')) {
    const support = resolveProviderPromptImageSupport({
      enabled: true, provider: config.provider, model: config.model, endpoint: config.baseUrl,
      capabilityOverride: config.visionCapabilityOverride, mediaTypesOverride: config.visionMediaTypesOverride,
    })
    return support.mediaTypes?.some(type => type === mediaType) ?? false
  }
  const key = mediaType.startsWith('audio/') ? 'audio' : mediaType.startsWith('video/') ? 'video' : undefined
  if (!key || config.protocolAdapterId) return false
  const providerName = resolveDirectModelProtocol(config)
  const preference = config.modelCapabilityOverrides?.[key]
  if (preference === 'unsupported' || providerName !== 'google-generate-content') return false
  return preference === 'supported' || resolveMediaReadRoute({ ...config, providerName }) === 'google'
}
