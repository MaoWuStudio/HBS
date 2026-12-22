// SPDX-License-Identifier: MPL-2.0
import type { ProviderPromptCacheSettings } from '@shared/contracts/providerConfig'
import { isAnthropicPromptCacheTtl } from '@shared/providers/anthropicPromptCacheTtl'
import { GOOGLE_VERTEX_PROVIDER_ID } from '@shared/providers/googleVertex'
import { isKimiPromptCacheTtl } from '@shared/providers/kimiPromptCacheTtl'
import { effectiveOpenAIChatCacheTtl, isOpenAIPromptCacheTtl } from '@shared/providers/openaiPromptCacheTtl'

// Use the same fields to isolate untrusted storage, validate updates and retain unknown values.
export const promptCacheFields = [
  'openaiPromptCacheTtl', 'openaiChatPromptCacheTtl', 'openaiPromptCacheRetention', 'metaPromptCacheRetention',
  'anthropicPromptCacheTtl', 'kimiPromptCacheTtl', 'kimiChatPromptCacheTtl',
  'kimiMessagesPromptCacheTtl', 'qwenPromptCacheTtl', 'qwenKimiPromptCacheTtl', 'geminiCacheWritesEnabled',
] as const satisfies readonly (keyof ProviderPromptCacheSettings)[]

export function retainUnrecognizedCacheSettings(
  raw: Readonly<Record<string, unknown>>,
  next: ProviderPromptCacheSettings | undefined,
) {
  const retained: Record<string, unknown> = {}
  for (const key of promptCacheFields) {
    if (next?.[key] !== undefined || raw[key] === undefined) continue
    retained[key] = raw[key]
  }
  return retained
}

/** Select a channel preference. The wire adapter still checks the actual endpoint and model. */
export function projectPromptCacheSettings(
  provider: string,
  input: Partial<Record<keyof ProviderPromptCacheSettings, unknown>>,
  authType?: unknown,
): ProviderPromptCacheSettings {
  if (authType === 'oauth') return {}
  const { openaiPromptCacheTtl, anthropicPromptCacheTtl, kimiPromptCacheTtl } = input
  if (provider === 'meta_muse') {
    const { metaPromptCacheRetention } = input
    return metaPromptCacheRetention === 'default' || metaPromptCacheRetention === 'in_memory' || metaPromptCacheRetention === '24h'
      ? { metaPromptCacheRetention } : {}
  }
  if (provider === 'openai') {
    const { openaiChatPromptCacheTtl, openaiPromptCacheRetention } = input
    return {
      ...(isOpenAIPromptCacheTtl(openaiPromptCacheTtl) ? { openaiPromptCacheTtl } : {}),
      ...(isOpenAIPromptCacheTtl(openaiChatPromptCacheTtl) && openaiChatPromptCacheTtl !== '12h' ? { openaiChatPromptCacheTtl } : {}),
      ...(openaiPromptCacheRetention === 'default' || openaiPromptCacheRetention === '24h' || openaiPromptCacheRetention === 'in_memory'
        ? { openaiPromptCacheRetention } : {}),
    }
  }
  if ((provider === 'anthropic' || provider === GOOGLE_VERTEX_PROVIDER_ID) && isAnthropicPromptCacheTtl(anthropicPromptCacheTtl)) {
    return { anthropicPromptCacheTtl }
  }
  const { kimiChatPromptCacheTtl, kimiMessagesPromptCacheTtl, qwenPromptCacheTtl, qwenKimiPromptCacheTtl, geminiCacheWritesEnabled } = input
  if (provider === 'moonshotai') return {
    ...(isKimiPromptCacheTtl(kimiPromptCacheTtl) ? { kimiPromptCacheTtl } : {}),
    ...(isKimiPromptCacheTtl(kimiChatPromptCacheTtl) ? { kimiChatPromptCacheTtl } : {}),
    ...(isKimiPromptCacheTtl(kimiMessagesPromptCacheTtl) ? { kimiMessagesPromptCacheTtl } : {}),
  }
  if (provider === 'qwen') return {
    ...(qwenPromptCacheTtl === 'default' || isKimiPromptCacheTtl(qwenPromptCacheTtl) ? { qwenPromptCacheTtl } : {}),
    ...(qwenKimiPromptCacheTtl === 'default' || isKimiPromptCacheTtl(qwenKimiPromptCacheTtl) ? { qwenKimiPromptCacheTtl } : {}),
  }
  if (provider === 'google' && typeof geminiCacheWritesEnabled === 'boolean') return { geminiCacheWritesEnabled }
  return {}
}

/** Explicit default lifetimes share the same runtime and reviewer identity as omitted values. */
export function promptCacheIdentity(settings: Readonly<ProviderPromptCacheSettings>): ProviderPromptCacheSettings {
  const { openaiPromptCacheTtl, anthropicPromptCacheTtl, kimiPromptCacheTtl } = settings
  return {
    ...(openaiPromptCacheTtl && openaiPromptCacheTtl !== '30m' ? { openaiPromptCacheTtl } : {}),
    ...(settings.openaiChatPromptCacheTtl && settings.openaiChatPromptCacheTtl !== effectiveOpenAIChatCacheTtl({ openaiPromptCacheTtl })
      ? { openaiChatPromptCacheTtl: settings.openaiChatPromptCacheTtl } : {}),
    ...(settings.metaPromptCacheRetention && settings.metaPromptCacheRetention !== 'default'
      ? { metaPromptCacheRetention: settings.metaPromptCacheRetention } : {}),
    ...(settings.openaiPromptCacheRetention && settings.openaiPromptCacheRetention !== 'default'
      ? { openaiPromptCacheRetention: settings.openaiPromptCacheRetention } : {}),
    ...(anthropicPromptCacheTtl && anthropicPromptCacheTtl !== '5m' ? { anthropicPromptCacheTtl } : {}),
    ...(kimiPromptCacheTtl === '1h' ? { kimiPromptCacheTtl } : {}),
    ...(settings.kimiChatPromptCacheTtl === '1h' ? { kimiChatPromptCacheTtl: '1h' } : {}),
    ...(settings.kimiMessagesPromptCacheTtl === '1h' ? { kimiMessagesPromptCacheTtl: '1h' } : {}),
    ...(settings.qwenPromptCacheTtl === '5m' || settings.qwenPromptCacheTtl === '1h'
      ? { qwenPromptCacheTtl: settings.qwenPromptCacheTtl } : {}),
    ...(settings.qwenKimiPromptCacheTtl === '5m' || settings.qwenKimiPromptCacheTtl === '1h'
      ? { qwenKimiPromptCacheTtl: settings.qwenKimiPromptCacheTtl } : {}),
    ...(settings.geminiCacheWritesEnabled === false ? { geminiCacheWritesEnabled: false } : {}),
  }
}
