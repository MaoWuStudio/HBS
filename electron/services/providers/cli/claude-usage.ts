// SPDX-License-Identifier: MPL-2.0
import type { ProviderModelUsageMetadata, ProviderTokenUsageMetadata } from '@shared/providers/messageMetadata'
import type { ChatChunk } from '../../ai/types'

type UnknownRecord = Record<string, unknown>

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readUsageNumber(record: UnknownRecord, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  }
  return undefined
}

function addKnown(...values: Array<number | undefined>): number | undefined {
  return values.some((value) => value !== undefined)
    ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0)
    : undefined
}

function canonicalClaudeUsage(value: unknown): ProviderTokenUsageMetadata | undefined {
  if (!isRecord(value)) return undefined
  const rawInputTokens = readUsageNumber(value, 'input_tokens', 'inputTokens')
  const outputTokens = readUsageNumber(value, 'output_tokens', 'outputTokens')
  const cacheReadInputTokens = readUsageNumber(
    value,
    'cache_read_input_tokens',
    'cacheReadInputTokens',
  )
  const cacheCreationInputTokens = readUsageNumber(
    value,
    'cache_creation_input_tokens',
    'cacheCreationInputTokens',
  )
  const inputTokens = addKnown(rawInputTokens, cacheReadInputTokens, cacheCreationInputTokens)
  const totalTokens = inputTokens !== undefined && outputTokens !== undefined
    ? inputTokens + outputTokens
    : readUsageNumber(value, 'total_tokens', 'totalTokens')
  const usage: ProviderTokenUsageMetadata = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  }
  return Object.keys(usage).length > 0 ? usage : undefined
}

function canonicalClaudeModelUsage(value: unknown): ProviderModelUsageMetadata | undefined {
  if (!isRecord(value)) return undefined
  const usage: ProviderModelUsageMetadata = {
    ...canonicalClaudeUsage(value),
  }
  const modelCalls = readUsageNumber(value, 'modelCalls', 'model_calls')
  const contextWindowTokens = readUsageNumber(value, 'contextWindow', 'context_window')
  const maxOutputTokens = readUsageNumber(value, 'maxOutputTokens', 'max_output_tokens')
  const costUsd = readUsageNumber(value, 'costUSD', 'costUsd', 'cost_usd')
  if (modelCalls !== undefined) usage.modelCalls = modelCalls
  if (contextWindowTokens !== undefined) usage.contextWindowTokens = contextWindowTokens
  if (maxOutputTokens !== undefined) usage.maxOutputTokens = maxOutputTokens
  if (costUsd !== undefined) usage.costUsd = costUsd
  return Object.keys(usage).length > 0 ? usage : undefined
}

export function claudeResultUsageChunk(
  result: unknown,
  options: {
    source: 'claude_cli' | 'claude_cli_persistent' | 'claude_agent_sdk'
    provider?: string
    model?: string
  },
): ChatChunk | undefined {
  if (!isRecord(result)) return undefined
  const providerRequestId = typeof result.uuid === 'string' ? result.uuid.trim() : ''
  const rawUsage = result.usage
  const usage = canonicalClaudeUsage(rawUsage)
  const rawModelUsage = isRecord(result.modelUsage)
    ? result.modelUsage
    : isRecord(result.model_usage)
      ? result.model_usage
      : undefined
  const modelUsage: Record<string, ProviderModelUsageMetadata> = {}
  if (rawModelUsage) {
    for (const [model, raw] of Object.entries(rawModelUsage)) {
      const normalized = canonicalClaudeModelUsage(raw)
      if (normalized) modelUsage[model] = normalized
    }
  }
  if (!usage && Object.keys(modelUsage).length === 0) return undefined

  const inputTokens = usage?.inputTokens
  const outputTokens = usage?.outputTokens
  const cacheReadInputTokens = usage?.cacheReadInputTokens
  const cacheCreationInputTokens = usage?.cacheCreationInputTokens
  const totalTokens = usage?.totalTokens
  const totalCostUsd = readUsageNumber(result, 'total_cost_usd', 'totalCostUsd')
  const summary = [
    inputTokens !== undefined ? `${inputTokens} in` : undefined,
    outputTokens !== undefined ? `${outputTokens} out` : undefined,
    cacheReadInputTokens !== undefined && cacheReadInputTokens > 0
      ? `${cacheReadInputTokens} cached`
      : undefined,
  ].filter((part): part is string => Boolean(part)).join(' · ')

  return {
    type: 'metadata',
    content: '',
    meta: {
      providerStats: {
        source: options.source,
        provider: options.provider ?? 'anthropic',
        ...(options.model ? { model: options.model } : {}),
        ...(summary ? { summary } : {}),
        ...(inputTokens !== undefined ? { inputTokens } : {}),
        ...(outputTokens !== undefined ? { outputTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
        ...(cacheReadInputTokens !== undefined
          ? { cachedInputTokens: cacheReadInputTokens, cacheReadInputTokens }
          : {}),
        ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
        ...(Object.keys(modelUsage).length > 0 ? { models: Object.keys(modelUsage) } : {}),
      },
      providerUsage: {
        source: options.source,
        scope: 'operation',
        ...(providerRequestId ? { providerRequestId } : {}),
        usageEventSemantics: 'final_snapshot',
        provider: options.provider ?? 'anthropic',
        ...(options.model ? { model: options.model } : {}),
        rawInputTokenSemantics: 'excludes_cache_read_and_creation',
        rawOutputTokenSemantics: 'provider_defined',
        totalTokenSemantics: 'disjoint_prompt_buckets_plus_output',
        ...usage,
        ...(usage ? { cumulative: usage } : {}),
        ...(Object.keys(modelUsage).length > 0 ? { modelUsage } : {}),
        raw: {
          ...(isRecord(rawUsage) ? { usage: rawUsage } : {}),
          ...(rawModelUsage ? { modelUsage: rawModelUsage } : {}),
          ...(totalCostUsd !== undefined ? { totalCostUsd } : {}),
        },
      },
    },
  }
}
