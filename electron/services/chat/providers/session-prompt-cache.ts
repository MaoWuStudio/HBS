// SPDX-License-Identifier: MPL-2.0
import { SESSION_PROMPT_CACHE_KEY, type SessionCacheChoice } from '@shared/chat/sessionPromptCache'
import { sessionCacheRoute } from '@shared/providers/promptCacheOptions'
import type { AppConfig } from '../../config/config-store'

type Metadata = Readonly<Record<string, unknown>> | null | undefined

export function storedCacheOverrides(metadata: Metadata): Record<string, unknown> | undefined {
  const raw = metadata?.[SESSION_PROMPT_CACHE_KEY]
  if (raw === undefined) return {}
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : undefined
}

export function readCacheOverride(values: Record<string, unknown>, key: string, choices: readonly SessionCacheChoice[]) {
  const raw = Object.hasOwn(values, key) ? values[key] : undefined
  return choices.find(value => raw === value) ?? null
}

/** Freeze an overlay on the admitted channel, never mutate saved configuration.
 * The credential router retains it across all samples in this turn. */
export function withSessionPromptCache(config: AppConfig, provider: string | undefined, model: string | undefined,
  metadata: Metadata): AppConfig {
  if (!provider || !metadata?.[SESSION_PROMPT_CACHE_KEY]) return config
  const channel = config.providers[provider]
  const route = sessionCacheRoute(provider, model || channel?.defaultModel || '', channel)
  const saved = storedCacheOverrides(metadata)
  if (!route || !saved) return config
  const override = readCacheOverride(saved, route.key, route.choices)
  if (!override) return config
  const value = route.field === 'geminiCacheWritesEnabled' ? override === 'allow' : override
  return { ...config, providers: { ...config.providers, [provider]: { ...channel, [route.field]: value } } }
}
