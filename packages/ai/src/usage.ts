// SPDX-License-Identifier: MPL-2.0
import { isRecord, tokenCount } from './values'
import { readCacheWriteTokensByTtl, type ProviderTurnUsage } from '../../../shared/providers/openai-compatible/openai-compatible-provider-turn'

export interface ModelUsage {
  readonly inputTokensScope?: 'request_input' | 'billing'
  readonly requestInputTokens?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cachedInputTokens?: number
  /** Present when only some continuation hops reported a matched read/input pair. */
  readonly cacheMeasuredInputTokens?: number
  readonly cacheWriteInputTokens?: number
  readonly cacheWriteTokensByTtl?: ProviderTurnUsage['cacheWriteTokensByTtl']
  readonly reasoningOutputTokens?: number
  readonly totalTokens?: number
}

export type UsageEvent = Readonly<{ type: 'usage'; usage: ModelUsage; final: boolean }>

export interface OpenAIResponsesUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly totalTokens?: number
  readonly cachedInputTokens?: number
  readonly audioInputTokens?: number
  readonly cacheWriteInputTokens?: number
  readonly cacheWriteTokensByTtl?: ModelUsage['cacheWriteTokensByTtl']
  readonly reasoningTokens?: number
  /** Provider-reported values, never inferred from observed tool activities. */
  readonly costInUsdTicks?: number
  readonly serverSideToolUsage?: Readonly<Record<string, number>>
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined
}

export function mapResponsesUsage(usage: unknown): OpenAIResponsesUsage | undefined {
  if (!usage || !isRecord(usage)) return undefined
  const inputTokens = nonNegativeNumber(usage.input_tokens)
  const outputTokens = nonNegativeNumber(usage.output_tokens)
  const suppliedTotal = nonNegativeNumber(usage.total_tokens)
  const details = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : {}
  const cachedInputTokens = tokenCount(details.cached_tokens)
  const audioInputTokens = nonNegativeNumber(details.audio_tokens)
  const cacheWriteInputTokens = tokenCount(details.cache_write_tokens)
  const writes = readCacheWriteTokensByTtl(details.cache_write_tokens_details ?? details)
  const reasoningTokens = isRecord(usage.output_tokens_details)
    ? nonNegativeNumber(usage.output_tokens_details.reasoning_tokens)
    : undefined
  const costInUsdTicks = nonNegativeNumber(usage.cost_in_usd_ticks)
  const rawToolUsage = usage.server_side_tool_usage_details
  const serverSideToolUsage = rawToolUsage && typeof rawToolUsage === 'object' && !Array.isArray(rawToolUsage)
    ? Object.fromEntries(Object.entries(rawToolUsage).flatMap(([name, value]) => {
        const units = nonNegativeNumber(value)
        return units === undefined ? [] : [[name, units]]
      })) : undefined
  const totalTokens = suppliedTotal ?? (
    inputTokens !== undefined && outputTokens !== undefined
      ? inputTokens + outputTokens
      : undefined
  )
  if (
    inputTokens === undefined
    && outputTokens === undefined
    && totalTokens === undefined
    && cachedInputTokens === undefined
    && audioInputTokens === undefined
    && cacheWriteInputTokens === undefined
    && reasoningTokens === undefined
    && costInUsdTicks === undefined
    && serverSideToolUsage === undefined
  ) {
    return undefined
  }
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
    ...(audioInputTokens !== undefined ? { audioInputTokens } : {}),
    ...(cacheWriteInputTokens !== undefined ? { cacheWriteInputTokens } : {}),
    ...(writes && { cacheWriteTokensByTtl: writes }),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(costInUsdTicks !== undefined ? { costInUsdTicks } : {}),
    ...(serverSideToolUsage !== undefined ? { serverSideToolUsage } : {}),
  }
}

export function anthropicUsage(value: unknown, final = false): UsageEvent | null {
  if (!isRecord(value)) return null
  const rawInput = tokenCount(value.input_tokens)
  const outputTokens = tokenCount(value.output_tokens)
  const cachedInputTokens = tokenCount(value.cache_read_input_tokens)
  const cacheWriteInputTokens = tokenCount(value.cache_creation_input_tokens)
  const writes = readCacheWriteTokensByTtl(value.cache_creation)
  const reasoningOutputTokens = isRecord(value.output_tokens_details)
    ? tokenCount(value.output_tokens_details.thinking_tokens)
    : undefined
  // Anthropic input_tokens excludes both cache buckets; normalized input includes them.
  const inputTokens = rawInput === undefined ? undefined : tokenCount(rawInput + (cachedInputTokens ?? 0) + (cacheWriteInputTokens ?? 0))
  const totalTokens = inputTokens === undefined || outputTokens === undefined ? undefined : tokenCount(inputTokens + outputTokens)
  if ([inputTokens, outputTokens, cachedInputTokens, cacheWriteInputTokens, reasoningOutputTokens].every(entry => entry === undefined)) return null
  return Object.freeze({
    type: 'usage' as const,
    // Missing native cache buckets or core token counters leave only an
    // incomplete subtotal. Do not present them as complete normalized usage.
    final: final
      && inputTokens !== undefined
      && outputTokens !== undefined
      && cachedInputTokens !== undefined
      && cacheWriteInputTokens !== undefined,
    usage: Object.freeze({
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
      ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
      ...(cacheWriteInputTokens === undefined ? {} : { cacheWriteInputTokens }),
      ...(writes && { cacheWriteTokensByTtl: writes }),
      ...(reasoningOutputTokens === undefined ? {} : { reasoningOutputTokens }),
      ...(totalTokens === undefined ? {} : { totalTokens }),
    }),
  })
}

const googleCounters = [
  'promptTokenCount', 'initialPromptTokenCount', 'toolUsePromptTokenCount',
  'cachedContentTokenCount', 'candidatesTokenCount', 'thoughtsTokenCount', 'totalTokenCount',
] as const
type GoogleCounter = typeof googleCounters[number]
type GoogleCounts = Partial<Record<GoogleCounter, number>>

/** Keep the denominator of observed reads separate from the full billable input. */
export function sumGoogleCacheReads(hops: readonly ModelUsage[]): ModelUsage {
  let read = 0, input = 0, measured = 0
  for (const hop of hops) {
    const denominator = tokenCount(hop.cacheMeasuredInputTokens ?? hop.inputTokens)
    const cached = tokenCount(hop.cachedInputTokens)
    if (denominator === undefined || cached === undefined || cached > denominator) continue
    read += cached
    input += denominator
    measured++
  }
  if (!measured || !Number.isSafeInteger(input)) return {}
  return {
    cachedInputTokens: read,
    ...(measured < hops.length || hops.some(h => h.cacheMeasuredInputTokens !== undefined)
      ? { cacheMeasuredInputTokens: input } : {}),
  }
}

/** Frames within a request are cumulative. Only CONTINUATION starts a new billable request. */
export class GoogleUsageAccumulator {
  private current: GoogleCounts = {}
  private prior: GoogleCounts | undefined
  private priorUsage?: ModelUsage
  private continuation = false
  private priorTotals = true
  private priorBreakdowns = true

  observe(metadata: unknown): void {
    if (!isRecord(metadata)) return
    for (const key of googleCounters) {
      const count = tokenCount(metadata[key])
      if (count !== undefined) this.current[key] = count
    }
  }

  get hasGeneratedTokens(): boolean {
    return Boolean(this.current.candidatesTokenCount || this.current.thoughtsTokenCount)
  }

  private get hasBreakdown(): boolean {
    return this.current.promptTokenCount !== undefined
      && (this.current.candidatesTokenCount !== undefined || this.current.thoughtsTokenCount !== undefined)
  }

  /** The merged receipt needs a common basis across all accepted requests. */
  get hasCompleteUsage(): boolean {
    return (this.priorTotals && this.current.totalTokenCount !== undefined)
      || (this.priorBreakdowns && this.hasBreakdown)
  }

  beginContinuation(): void {
    this.priorTotals &&= this.current.totalTokenCount !== undefined
    this.priorBreakdowns &&= this.hasBreakdown
    this.priorUsage = this.event(false, false)?.usage ?? {}
    this.prior = this.combined()
    if (!this.continuation && this.prior.promptTokenCount !== undefined) {
      this.prior.initialPromptTokenCount ??= this.prior.promptTokenCount
    }
    this.current = {}
    this.continuation = true
  }

  event(final: boolean, implicitZeroCache: boolean): UsageEvent | null {
    const event = googleUsage(this.combined(), final, this.continuation, implicitZeroCache)
    if (!event || !this.priorUsage) return event
    const { cachedInputTokens: _cached, ...totals } = event.usage
    const pair = sumGoogleCacheReads([this.priorUsage, googleUsage(this.current, final, false, implicitZeroCache)?.usage ?? {}])
    return Object.freeze({ ...event, usage: Object.freeze({ ...totals, ...pair }) })
  }

  private combined(): GoogleCounts {
    const { current, prior } = this
    if (!prior || !Object.keys(prior).length) return current
    if (!Object.keys(current).length) return prior
    const result: GoogleCounts = {}
    for (const key of googleCounters) {
      const before = prior[key]
      const after = current[key]
      let value: number | undefined
      if (key === 'initialPromptTokenCount') {
        value = after ?? before
      } else if (before !== undefined && after !== undefined) {
        value = tokenCount(before + after)
      } else if (key !== 'promptTokenCount' && key !== 'totalTokenCount') {
        // Optional counters can be omitted when zero. Never infer a missing prompt or total.
        value = before ?? after
      }
      if (value !== undefined) result[key] = value
    }
    // A tool subtotal alone cannot stand in for missing prompt counts across hops.
    if (result.promptTokenCount === undefined) delete result.toolUsePromptTokenCount
    return result
  }
}

export function googleUsage(
  usage: unknown,
  final: boolean,
  multiHop = false,
  implicitZeroCache = true,
): UsageEvent | null {
  if (!isRecord(usage)) return null
  const promptTokens = tokenCount(usage.promptTokenCount)
  const toolUsePromptTokens = tokenCount(usage.toolUsePromptTokenCount)
  const inputTokens = promptTokens !== undefined || toolUsePromptTokens !== undefined
    ? (promptTokens ?? 0) + (toolUsePromptTokens ?? 0)
    : undefined
  const candidatesTokens = tokenCount(usage.candidatesTokenCount)
  const thoughtsTokens = tokenCount(usage.thoughtsTokenCount)
  // Keep the optional proto3 fallback for existing library consumers. HBS measures
  // only explicit counters and never converts malformed evidence into a cold hit.
  const cachedInputTokens = tokenCount(usage.cachedContentTokenCount)
    ?? (final && implicitZeroCache && usage.cachedContentTokenCount === undefined ? 0 : undefined)
  const initial = multiHop ? tokenCount(usage.initialPromptTokenCount) : undefined
  const outputTokens = candidatesTokens !== undefined || thoughtsTokens !== undefined
    ? (candidatesTokens ?? 0) + (thoughtsTokens ?? 0)
    : undefined
  const totalTokens = tokenCount(usage.totalTokenCount)
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined && initial === undefined) return null
  return Object.freeze({
    type: 'usage' as const,
    final,
    usage: Object.freeze({
      ...(multiHop ? { inputTokensScope: 'billing' as const } : {}),
      ...(initial !== undefined ? { requestInputTokens: initial } : {}),
      ...(inputTokens === undefined ? {} : { inputTokens }),
      ...(outputTokens === undefined ? {} : { outputTokens }),
      ...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
      ...(thoughtsTokens === undefined ? {} : { reasoningOutputTokens: thoughtsTokens }),
      ...(totalTokens === undefined ? {} : { totalTokens }),
    }),
  })
}
