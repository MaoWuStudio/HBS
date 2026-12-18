// SPDX-License-Identifier: MPL-2.0
import type { ProviderMessageMetadata } from '@shared/providers/messageMetadata'

export type ChatDispatchCacheMissInputTokensSource =
  | 'provider_reported'
  | 'derived_from_input_minus_cache_read'

export interface ChatDispatchProviderCacheUsage {
  cacheMissInputTokens?: number
  cacheMissInputTokensSource?: ChatDispatchCacheMissInputTokensSource
  cachedInputTokens?: number
  cacheCreationInputTokens?: number
  inputTokens?: number
  cacheMissRatio?: number
  cacheReadRatio?: number
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined
}

function readFirstNonNegativeNumber(...values: unknown[]): number | undefined {
  for (const value of values) {
    const number = readNonNegativeNumber(value)
    if (number !== undefined) return number
  }
  return undefined
}

/**
 * Projects provider-specific cache buckets onto the canonical request usage
 * contract. Providers that omit an explicit miss bucket can still be measured
 * when they report full input and cache-read tokens.
 */
export function deriveChatDispatchProviderCacheUsage(
  meta: ProviderMessageMetadata,
): ChatDispatchProviderCacheUsage | undefined {
  const providerStats = isRecord(meta.providerStats) ? meta.providerStats : null
  const providerUsage = isRecord(meta.providerUsage) ? meta.providerUsage : null
  // A partial continuation measurement cannot establish full-prefix misses.
  if (providerUsage?.cacheMeasuredInputTokens !== undefined) return undefined
  const inputTokens = readFirstNonNegativeNumber(
    providerUsage?.inputTokens,
    providerStats?.inputTokens,
  )
  const cachedInputTokens = readFirstNonNegativeNumber(
    providerUsage?.cacheReadInputTokens,
    providerStats?.cacheReadInputTokens,
    providerStats?.cachedInputTokens,
  )
  const cacheCreationInputTokens = readFirstNonNegativeNumber(
    providerUsage?.cacheCreationInputTokens,
    providerUsage?.cacheWriteInputTokens,
    providerStats?.cacheCreationInputTokens,
    providerStats?.cacheWriteInputTokens,
  )
  const providerReportedMissInputTokens = readFirstNonNegativeNumber(
    providerStats?.cacheMissInputTokens,
  )

  if (
    cachedInputTokens === undefined
    && cacheCreationInputTokens === undefined
    && providerReportedMissInputTokens === undefined
  ) {
    return undefined
  }

  let cacheMissInputTokens = providerReportedMissInputTokens
  let cacheMissInputTokensSource: ChatDispatchCacheMissInputTokensSource | undefined
  if (cacheMissInputTokens !== undefined) {
    cacheMissInputTokensSource = 'provider_reported'
  } else if (
    inputTokens !== undefined
    && cachedInputTokens !== undefined
    && cachedInputTokens <= inputTokens
  ) {
    cacheMissInputTokens = inputTokens - cachedInputTokens
    cacheMissInputTokensSource = 'derived_from_input_minus_cache_read'
  }

  const ratioDenominator = inputTokens && inputTokens > 0
    ? inputTokens
    : cachedInputTokens !== undefined && cacheMissInputTokens !== undefined
      ? cachedInputTokens + cacheMissInputTokens
      : undefined
  const cacheMissRatio = ratioDenominator && cacheMissInputTokens !== undefined
    && cacheMissInputTokens <= ratioDenominator
    ? cacheMissInputTokens / ratioDenominator
    : undefined
  const cacheReadRatio = ratioDenominator && cachedInputTokens !== undefined
    && cachedInputTokens <= ratioDenominator
    ? cachedInputTokens / ratioDenominator
    : undefined

  return {
    ...(cacheMissInputTokens !== undefined ? { cacheMissInputTokens } : {}),
    ...(cacheMissInputTokensSource ? { cacheMissInputTokensSource } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(cacheMissRatio !== undefined ? { cacheMissRatio } : {}),
    ...(cacheReadRatio !== undefined ? { cacheReadRatio } : {}),
  }
}
