// SPDX-License-Identifier: MPL-2.0
export type AnthropicPromptCacheTtl = 'off' | '5m' | '1h'

export function isAnthropicPromptCacheTtl(value: unknown): value is AnthropicPromptCacheTtl {
  return value === 'off' || value === '5m' || value === '1h'
}
