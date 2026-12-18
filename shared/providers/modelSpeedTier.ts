// SPDX-License-Identifier: MPL-2.0
export type ModelSpeedTier = 'standard' | 'fast' | 'ultrafast' | 'flex'

export function isModelSpeedTier(value: unknown): value is ModelSpeedTier {
  return value === 'standard' || value === 'fast' || value === 'ultrafast' || value === 'flex'
}
