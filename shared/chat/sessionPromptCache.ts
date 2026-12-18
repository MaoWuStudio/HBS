// SPDX-License-Identifier: MPL-2.0
import type { AnthropicPromptCacheTtl } from '../providers/anthropicPromptCacheTtl'
import type { OpenAIPromptCacheRetention, OpenAIPromptCacheTtl } from '../providers/openaiPromptCacheTtl'
import type { KimiPromptCacheTtl } from '../providers/kimiPromptCacheTtl'

export const SESSION_PROMPT_CACHE_KEY = 'sessionPromptCacheV1'
export const SESSION_PROMPT_CACHE_CHANNELS = {
  read: 'session-prompt-cache:read',
  update: 'session-prompt-cache:update',
  changed: 'session-prompt-cache:changed',
} as const

export type SessionCacheChoice = OpenAIPromptCacheTtl | AnthropicPromptCacheTtl | KimiPromptCacheTtl
  | OpenAIPromptCacheRetention | 'allow' | 'no_write'
export interface SessionCacheTarget {
  sessionId: string
  provider: string
  model: string
}

export interface SessionCacheView {
  protocol?: string
  revision: string
  choices: readonly SessionCacheChoice[]
  channelDefault: SessionCacheChoice
  override: SessionCacheChoice | null
}

export interface SessionCacheUpdate extends SessionCacheTarget {
  expectedRevision: string
  value: SessionCacheChoice | null
}
