// SPDX-License-Identifier: MPL-2.0
import type { ProviderTokenUsageMetadata } from '@shared/providers/messageMetadata'
import type { ChatChunk } from '../../ai/types'

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readNumber(record: UnknownRecord, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  }
  return undefined
}

function readBreakdown(value: unknown): ProviderTokenUsageMetadata | undefined {
  if (!isRecord(value)) return undefined
  const usage: ProviderTokenUsageMetadata = {}
  const inputTokens = readNumber(value, 'inputTokens', 'input_tokens')
  const outputTokens = readNumber(value, 'outputTokens', 'output_tokens')
  const cacheReadInputTokens = readNumber(
    value,
    'cachedInputTokens',
    'cached_input_tokens',
    'cacheReadInputTokens',
  )
  const cacheWriteInputTokens = readNumber(
    value,
    'cacheWriteInputTokens',
    'cache_write_input_tokens',
    'cacheCreationInputTokens',
  )
  const reasoningTokens = readNumber(
    value,
    'reasoningOutputTokens',
    'reasoning_output_tokens',
    'reasoningTokens',
  )
  const totalTokens = readNumber(value, 'totalTokens', 'total_tokens')
  if (inputTokens !== undefined) usage.inputTokens = inputTokens
  if (outputTokens !== undefined) usage.outputTokens = outputTokens
  if (cacheReadInputTokens !== undefined) usage.cacheReadInputTokens = cacheReadInputTokens
  if (cacheWriteInputTokens !== undefined) usage.cacheWriteInputTokens = cacheWriteInputTokens
  if (reasoningTokens !== undefined) usage.reasoningTokens = reasoningTokens
  if (totalTokens !== undefined) usage.totalTokens = totalTokens
  return Object.keys(usage).length > 0 ? usage : undefined
}

export function codexTokenUsageChunk(
  tokenUsage: unknown,
  options: Readonly<{ providerRequestId?: string }> = {},
): ChatChunk | undefined {
  if (!isRecord(tokenUsage)) return undefined
  const providerRequestId = options.providerRequestId?.trim()
  const last = readBreakdown(tokenUsage.last)
  if (!last) return undefined
  const cumulative = readBreakdown(tokenUsage.total) ?? readBreakdown(tokenUsage.cumulative)
  const summary = [
    last.inputTokens !== undefined ? `${last.inputTokens} in` : undefined,
    last.outputTokens !== undefined ? `${last.outputTokens} out` : undefined,
    last.cacheReadInputTokens !== undefined && last.cacheReadInputTokens > 0
      ? `${last.cacheReadInputTokens} cached`
      : undefined,
    last.reasoningTokens !== undefined && last.reasoningTokens > 0
      ? `${last.reasoningTokens} reasoning`
      : undefined,
  ].filter((part): part is string => Boolean(part)).join(' · ')
  return {
    type: 'metadata',
    content: '',
    meta: {
      providerStats: {
        source: 'codex_cli',
        provider: 'openai',
        summary,
        ...last,
        ...(last.cacheReadInputTokens !== undefined
          ? { cachedInputTokens: last.cacheReadInputTokens }
          : {}),
      },
      providerUsage: {
        source: 'codex_cli',
        scope: 'operation',
        ...(providerRequestId ? { providerRequestId } : {}),
        provider: 'openai',
        rawInputTokenSemantics: 'includes_cache_read_and_creation',
        rawOutputTokenSemantics: 'includes_reasoning',
        totalTokenSemantics: 'provider_reported',
        ...last,
        last,
        ...(cumulative ? { cumulative } : {}),
        ...(last.inputTokens !== undefined
          ? {
              liveContextTokens: last.inputTokens,
              liveContextSemantics: 'current_request_input',
            }
          : {}),
        raw: { tokenUsage },
      },
    },
  }
}
