// SPDX-License-Identifier: MPL-2.0
import type { ProviderConfig } from '../../ai/types'

const DEFAULT_MODELS: Readonly<Record<string, string>> = Object.freeze({
  anthropic: 'claude-sonnet-4-6',
  openai: 'gpt-5',
  xai: 'grok-4.5',
  google: 'gemini-2.5-pro',
  'google-vertex': 'gemini-2.5-pro',
  deepseek: 'deepseek-chat',
})

export function createTestProviderConfig(
  overrides: Partial<ProviderConfig> & Pick<ProviderConfig, 'provider'>,
): ProviderConfig {
  const { provider, ...rest } = overrides
  return Object.freeze({
    provider,
    apiKey: 'test-api-key',
    model: DEFAULT_MODELS[provider] ?? 'test-model',
    maxTokens: 4096,
    ...rest,
  })
}
