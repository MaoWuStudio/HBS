// SPDX-License-Identifier: MPL-2.0
import type {
  ProviderModelUsageMetadata,
  ProviderTokenUsageMetadata,
  ProviderUsageMetadata,
} from '@shared/providers/messageMetadata'
import type { ChatChunk } from '../../ai/types'

type UnknownRecord = Record<string, unknown>

export interface GrokBuildSessionUpdateEnvelope {
  sessionId?: string
  update: UnknownRecord
}

export interface GrokBuildResponseUsageIdentity {
  requestSequence: number
  providerRequestId?: string
}

function isRecord(value: unknown): value is UnknownRecord {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function responseMessageId(update: UnknownRecord): string | undefined {
  const value = typeof update.messageId === 'string'
    ? update.messageId
    : typeof update.message_id === 'string'
      ? update.message_id
      : undefined
  const normalized = value?.trim()
  return normalized || undefined
}

/**
 * Grok Build emits live extensions as `x.ai/session_notification`. Leader mode
 * may wrap that notification in `_x.ai/session_notification` with the original
 * method/params nested one level deeper. Replay can likewise wrap
 * `_x.ai/session/update`. Normalize every documented rail before interpreting
 * the update payload.
 */
export function grokBuildSessionUpdateEnvelope(
  notification: unknown,
): GrokBuildSessionUpdateEnvelope | undefined {
  if (!isRecord(notification) || typeof notification.method !== 'string') return undefined
  const outerMethod = notification.method
  if (![
    'session/update',
    'x.ai/session_notification',
    '_x.ai/session/update',
    '_x.ai/session_notification',
  ].includes(outerMethod)) return undefined

  let params = isRecord(notification.params) ? notification.params : undefined
  if (!params) return undefined
  if (outerMethod.startsWith('_') && isRecord(params.params)) {
    const nestedMethod = typeof params.method === 'string' ? params.method : undefined
    if (
      nestedMethod
      && nestedMethod !== 'x.ai/session_notification'
      && nestedMethod !== 'x.ai/session/update'
      && nestedMethod !== 'session/update'
    ) return undefined
    params = params.params
  }

  const update = isRecord(params.update) ? params.update : undefined
  if (!update) return undefined
  return {
    ...(typeof params.sessionId === 'string' ? { sessionId: params.sessionId } : {}),
    update,
  }
}

function readNumber(record: UnknownRecord, ...keys: string[]): number | undefined {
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

function responseUsage(value: unknown): ProviderTokenUsageMetadata | undefined {
  if (!isRecord(value)) return undefined
  const rawInput = readNumber(value, 'inputTokens', 'input_tokens')
  const cacheRead = readNumber(value, 'cacheReadInputTokens', 'cache_read_input_tokens')
  const cacheCreation = readNumber(value, 'cacheCreationInputTokens', 'cache_creation_input_tokens')
  const inputTokens = addKnown(rawInput, cacheRead, cacheCreation)
  const outputTokens = readNumber(value, 'outputTokens', 'output_tokens')
  const reasoningTokens = readNumber(value, 'reasoningTokens', 'reasoning_tokens')
  const totalTokens = inputTokens !== undefined && outputTokens !== undefined
    ? inputTokens + outputTokens
    : undefined
  const usage: ProviderTokenUsageMetadata = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cacheRead !== undefined ? { cacheReadInputTokens: cacheRead } : {}),
    ...(cacheCreation !== undefined ? { cacheCreationInputTokens: cacheCreation } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  }
  return Object.keys(usage).length > 0 ? usage : undefined
}

function promptUsage(value: unknown): ProviderTokenUsageMetadata | undefined {
  if (!isRecord(value)) return undefined
  const inputTokens = readNumber(value, 'inputTokens', 'input_tokens')
  const outputTokens = readNumber(value, 'outputTokens', 'output_tokens')
  const totalTokens = readNumber(value, 'totalTokens', 'total_tokens')
    ?? (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined)
  const cacheReadInputTokens = readNumber(
    value,
    'cachedReadTokens',
    'cached_read_tokens',
    'cacheReadInputTokens',
  )
  const cacheCreationInputTokens = readNumber(
    value,
    'cacheCreationTokens',
    'cache_creation_tokens',
    'cacheCreationInputTokens',
  )
  const reasoningTokens = readNumber(value, 'reasoningTokens', 'reasoning_tokens')
  const usage: ProviderTokenUsageMetadata = {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
    ...(cacheCreationInputTokens !== undefined ? { cacheCreationInputTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  }
  return Object.keys(usage).length > 0 ? usage : undefined
}

function promptModelUsage(value: unknown): ProviderModelUsageMetadata | undefined {
  if (!isRecord(value)) return undefined
  const usage: ProviderModelUsageMetadata = { ...promptUsage(value) }
  const modelCalls = readNumber(value, 'modelCalls', 'model_calls')
  const costUsdTicks = readNumber(value, 'costUsdTicks', 'cost_usd_ticks')
  if (modelCalls !== undefined) usage.modelCalls = modelCalls
  if (costUsdTicks !== undefined) usage.costUsdTicks = costUsdTicks
  return Object.keys(usage).length > 0 ? usage : undefined
}

function metadataChunk(usage: ProviderUsageMetadata): ChatChunk {
  const summary = [
    usage.inputTokens !== undefined ? `${usage.inputTokens} in` : undefined,
    usage.outputTokens !== undefined ? `${usage.outputTokens} out` : undefined,
    usage.cacheReadInputTokens !== undefined && usage.cacheReadInputTokens > 0
      ? `${usage.cacheReadInputTokens} cached`
      : undefined,
  ].filter((part): part is string => Boolean(part)).join(' · ')
  return {
    type: 'metadata',
    content: '',
    meta: {
      providerStats: {
        source: usage.source,
        provider: 'xai',
        ...(usage.model ? { model: usage.model } : {}),
        ...(summary ? { summary } : {}),
        ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
        ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
        ...(usage.totalTokens !== undefined ? { totalTokens: usage.totalTokens } : {}),
        ...(usage.cacheReadInputTokens !== undefined
          ? {
              cachedInputTokens: usage.cacheReadInputTokens,
              cacheReadInputTokens: usage.cacheReadInputTokens,
            }
          : {}),
        ...(usage.cacheCreationInputTokens !== undefined
          ? { cacheCreationInputTokens: usage.cacheCreationInputTokens }
          : {}),
        ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
        ...(usage.modelUsage ? { models: Object.keys(usage.modelUsage) } : {}),
      },
      providerUsage: usage,
    },
  }
}

export function grokBuildUsageChunk(
  update: unknown,
  requestIdentity?: Readonly<GrokBuildResponseUsageIdentity>,
): ChatChunk | undefined {
  if (!isRecord(update) || typeof update.sessionUpdate !== 'string') return undefined
  if (update.sessionUpdate === 'response_started') {
    const canonical = responseUsage(update)
    if (!canonical) return undefined
    const model = typeof update.model === 'string' ? update.model : undefined
    const providerRequestId = responseMessageId(update) ?? requestIdentity?.providerRequestId
    return metadataChunk({
      source: 'grok_build_response',
      scope: 'request',
      ...(requestIdentity ? { requestSequence: requestIdentity.requestSequence } : {}),
      ...(providerRequestId ? { providerRequestId } : {}),
      usageEventSemantics: 'cumulative_snapshot',
      provider: 'xai',
      ...(model ? { model } : {}),
      rawInputTokenSemantics: 'excludes_cache_read_and_creation',
      rawOutputTokenSemantics: 'provider_defined',
      totalTokenSemantics: 'disjoint_prompt_buckets_plus_output',
      ...canonical,
      ...(canonical.inputTokens !== undefined
        ? {
            liveContextTokens: canonical.inputTokens,
            liveContextSemantics: 'current_request_input',
          }
        : {}),
      raw: { update },
    })
  }
  if (update.sessionUpdate === 'response_completed') {
    const canonical = responseUsage(update.usage)
    if (!canonical) return undefined
    const providerRequestId = responseMessageId(update) ?? requestIdentity?.providerRequestId
    return metadataChunk({
      source: 'grok_build_response',
      scope: 'request',
      ...(requestIdentity ? { requestSequence: requestIdentity.requestSequence } : {}),
      ...(providerRequestId ? { providerRequestId } : {}),
      usageEventSemantics: 'final_snapshot',
      provider: 'xai',
      rawInputTokenSemantics: 'excludes_cache_read_and_creation',
      rawOutputTokenSemantics: 'includes_reasoning',
      totalTokenSemantics: 'disjoint_prompt_buckets_plus_output',
      ...canonical,
      ...(canonical.inputTokens !== undefined
        ? {
            liveContextTokens: canonical.inputTokens,
            liveContextSemantics: 'current_request_input',
          }
        : {}),
      raw: { update },
    })
  }
  if (update.sessionUpdate !== 'turn_completed' || !isRecord(update.usage)) return undefined
  const canonical = promptUsage(update.usage)
  if (!canonical) return undefined
  const rawModels = isRecord(update.usage.modelUsage) ? update.usage.modelUsage : undefined
  const modelUsage: Record<string, ProviderModelUsageMetadata> = {}
  if (rawModels) {
    for (const [model, raw] of Object.entries(rawModels)) {
      const normalized = promptModelUsage(raw)
      if (normalized) modelUsage[model] = normalized
    }
  }
  return metadataChunk({
    source: 'grok_build_turn',
    scope: 'turn',
    provider: 'xai',
    rawInputTokenSemantics: 'includes_cache_read_and_creation',
    rawOutputTokenSemantics: 'includes_reasoning',
    totalTokenSemantics: 'provider_reported',
    ...canonical,
    cumulative: canonical,
    ...(Object.keys(modelUsage).length > 0 ? { modelUsage } : {}),
    raw: { update },
  })
}

/** Tracks the ordered model responses within one pending Grok ACP prompt. */
export class GrokBuildUsageTracker {
  private requestSequence = 0
  private pendingResponse: GrokBuildResponseUsageIdentity | undefined

  usageChunk(update: unknown): ChatChunk | undefined {
    const identity = this.responseIdentity(update)
    return grokBuildUsageChunk(update, identity)
  }

  private responseIdentity(update: unknown): GrokBuildResponseUsageIdentity | undefined {
    if (!isRecord(update) || typeof update.sessionUpdate !== 'string') return undefined
    const providerRequestId = responseMessageId(update)

    if (update.sessionUpdate === 'response_started') {
      if (
        providerRequestId
        && this.pendingResponse?.providerRequestId === providerRequestId
      ) {
        return this.pendingResponse
      }
      const identity = this.createIdentity(providerRequestId)
      this.pendingResponse = identity
      return identity
    }

    if (update.sessionUpdate === 'response_completed') {
      let identity = this.pendingResponse
      if (
        !identity
        || (
          providerRequestId
          && identity.providerRequestId
          && identity.providerRequestId !== providerRequestId
        )
      ) {
        identity = this.createIdentity(providerRequestId)
      } else if (providerRequestId && !identity.providerRequestId) {
        identity = { ...identity, providerRequestId }
      }
      this.pendingResponse = undefined
      return identity
    }

    if (update.sessionUpdate === 'turn_completed') {
      this.pendingResponse = undefined
    }
    return undefined
  }

  private createIdentity(providerRequestId?: string): GrokBuildResponseUsageIdentity {
    this.requestSequence += 1
    return {
      requestSequence: this.requestSequence,
      ...(providerRequestId ? { providerRequestId } : {}),
    }
  }
}
