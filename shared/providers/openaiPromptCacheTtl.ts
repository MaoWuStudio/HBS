// SPDX-License-Identifier: MPL-2.0
export type OpenAIPromptCacheTtl = 'off' | '30m' | '12h_prefix' | '12h'

export function isOpenAIPromptCacheTtl(value: unknown): value is OpenAIPromptCacheTtl {
  return value === 'off' || value === '30m' || value === '12h_prefix' || value === '12h'
}

export function isLongOpenAIPromptCacheTtl(value: unknown): value is '12h_prefix' | '12h' {
  return value === '12h_prefix' || value === '12h'
}

export type OpenAIChatPromptCacheTtl = Exclude<OpenAIPromptCacheTtl, '12h'>
export type OpenAIPromptCacheRetention = 'default' | 'in_memory' | '24h'

// Older saved settings only had the Responses field. Chat historically treated
// 'off' as 30m and '12h' as 12h on explicit prefix breakpoints only.
export function effectiveOpenAIChatCacheTtl(config: {
  openaiChatPromptCacheTtl?: OpenAIChatPromptCacheTtl
  openaiChatPromptCacheTtlUnavailable?: true
  openaiPromptCacheTtl?: OpenAIPromptCacheTtl
}): OpenAIChatPromptCacheTtl {
  return config.openaiChatPromptCacheTtl ?? (!config.openaiChatPromptCacheTtlUnavailable && isLongOpenAIPromptCacheTtl(config.openaiPromptCacheTtl) ? '12h_prefix' : '30m')
}

// https://developers.openai.com/api/docs/guides/prompt-caching#summary-of-model-differences
// GPT-5.5 and its Pro variant have only one supported value (24h).
const selectableRetention = new Set([
  'gpt-5.4', 'gpt-5.2', 'gpt-5.1-codex-max', 'gpt-5.1', 'gpt-5.1-codex',
  'gpt-5.1-codex-mini', 'gpt-5.1-chat-latest', 'gpt-5', 'gpt-5-codex', 'gpt-4.1',
])

export function supportsOpenAICacheRetentionChoice(model: string): boolean {
  return selectableRetention.has(model.replace(/-\d{4}-\d{2}-\d{2}$/u, ''))
}
