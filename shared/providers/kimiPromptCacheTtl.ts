// SPDX-License-Identifier: MPL-2.0
export type KimiPromptCacheTtl = '5m' | '1h'

export function isKimiPromptCacheTtl(value: unknown): value is KimiPromptCacheTtl {
  return value === '5m' || value === '1h'
}
