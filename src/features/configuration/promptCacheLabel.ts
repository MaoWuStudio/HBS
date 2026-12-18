// SPDX-License-Identifier: MPL-2.0
import type { SessionCacheChoice } from '@shared/chat/sessionPromptCache'

const labels = {
  default: 'prototype.channel.cacheProviderDefault',
  in_memory: 'prototype.channel.cacheInMemory',
  '24h': 'prototype.channel.cacheExtended',
  allow: 'prototype.channel.cacheWritesYes',
  no_write: 'prototype.channel.cacheWritesNo',
  off: 'prototype.channel.promptCacheTtlOff',
  '5m': 'prototype.channel.promptCacheTtl5m',
  '1h': 'prototype.channel.promptCacheTtl1h',
  '30m': 'prototype.channel.promptCacheTtl30m',
  '12h_prefix': 'prototype.channel.promptCacheTtl12hPrefix',
  '12h': 'prototype.channel.promptCacheTtl12h',
} as const

export function promptCacheLabel(value: SessionCacheChoice) {
  return labels[value]
}
