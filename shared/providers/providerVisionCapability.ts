// SPDX-License-Identifier: MPL-2.0
export type ProviderVisionCapability = 'supported' | 'unsupported' | 'unknown'

/**
 * Unknown model metadata is not negative evidence. An image-capable wire
 * adapter may attempt projection for supported or unknown capability, while
 * missing, invalid, or explicitly unsupported capability fails closed.
 */
export function providerVisionCapabilityAllowsImageAttempt(
  capability: ProviderVisionCapability | null | undefined,
): boolean {
  return capability === 'supported' || capability === 'unknown'
}

export interface ProviderVisionCapabilityInput {
  provider: string | null | undefined
  model: string | null | undefined
  endpoint?: string | null
}
