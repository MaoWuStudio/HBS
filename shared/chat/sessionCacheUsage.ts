// SPDX-License-Identifier: MPL-2.0

import {
  normalizeProviderUsageMetadata,
  type ProviderTokenUsageMetadata,
} from '../providers/messageMetadata'

export const SESSION_CACHE_USAGE_READ_CHANNEL = 'session:messages:cache-usage' as const

export interface SessionCacheUsageRequest {
  readonly sessionId: string
  readonly beforeMessageId?: string
}

export interface LatestRequestCacheUsage {
  readonly inputTokens?: number
  readonly cacheMeasuredInputTokens?: number
  readonly cacheReadInputTokens?: number
  readonly contextInput?: number
}

export interface SessionCacheUsageSummary {
  readonly cachedInputTokens: number | null
  readonly cacheMeasuredInputTokens: number | null
  readonly hasAssistantMessage: boolean
  readonly latest?: LatestRequestCacheUsage
}

export interface SessionCacheUsageResponse extends SessionCacheUsageSummary {
  readonly sessionId: string
  readonly historyRevision: number
}

export interface SessionCacheAccountingMessage {
  readonly id: string
  readonly role: string
  readonly meta?: Record<string, unknown> | null
}

export interface SummarizeSessionCacheUsageOptions {
  readonly excludeTurnRequestIds?: ReadonlySet<string>
  readonly excludeProviderRequestIds?: ReadonlySet<string>
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function parseNullableTokenCount(value: unknown): number | null | undefined {
  if (value === null) return null
  return isNonNegativeSafeInteger(value) ? value : undefined
}

function parseOptionalTokenCount(value: unknown): number | undefined | null {
  if (value === undefined) return undefined
  return isNonNegativeSafeInteger(value) ? value : null
}

export function parseSessionCacheUsageRequest(
  raw: unknown,
): SessionCacheUsageRequest | null {
  if (!isPlainRecord(raw) || typeof raw.sessionId !== 'string') return null
  const sessionId = raw.sessionId.trim()
  if (!sessionId) return null
  if (raw.beforeMessageId !== undefined) {
    if (typeof raw.beforeMessageId !== 'string') return null
    const beforeMessageId = raw.beforeMessageId.trim()
    if (!beforeMessageId) return null
    return { sessionId, beforeMessageId }
  }
  return { sessionId }
}

export function parseSessionCacheUsageResponse(
  raw: unknown,
): SessionCacheUsageResponse | null {
  if (
    !isPlainRecord(raw)
    || typeof raw.sessionId !== 'string'
    || !isNonNegativeSafeInteger(raw.historyRevision)
    || typeof raw.hasAssistantMessage !== 'boolean'
  ) {
    return null
  }
  const cachedInputTokens = parseNullableTokenCount(raw.cachedInputTokens)
  const cacheMeasuredInputTokens = parseNullableTokenCount(raw.cacheMeasuredInputTokens)
  if (cachedInputTokens === undefined || cacheMeasuredInputTokens === undefined) return null
  if ((cachedInputTokens === null) !== (cacheMeasuredInputTokens === null)) return null
  if (
    cachedInputTokens !== null
    && cacheMeasuredInputTokens !== null
    && cachedInputTokens > cacheMeasuredInputTokens
  ) {
    return null
  }

  let latest: LatestRequestCacheUsage | undefined
  if (raw.latest !== undefined) {
    if (!isPlainRecord(raw.latest)) return null
    const inputTokens = parseOptionalTokenCount(raw.latest.inputTokens)
    const pairedInput = parseOptionalTokenCount(raw.latest.cacheMeasuredInputTokens)
    const cacheReadInputTokens = parseOptionalTokenCount(raw.latest.cacheReadInputTokens)
    const contextInput = parseOptionalTokenCount(raw.latest.contextInput)
    if (inputTokens === null || pairedInput === null || cacheReadInputTokens === null || contextInput === null) {
      return null
    }
    latest = {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(pairedInput !== undefined ? { cacheMeasuredInputTokens: pairedInput } : {}),
      ...(cacheReadInputTokens !== undefined ? { cacheReadInputTokens } : {}),
      ...(contextInput !== undefined ? { contextInput } : {}),
    }
  }

  return {
    sessionId: raw.sessionId,
    historyRevision: raw.historyRevision,
    cachedInputTokens,
    cacheMeasuredInputTokens,
    hasAssistantMessage: raw.hasAssistantMessage,
    ...(latest !== undefined ? { latest } : {}),
  }
}

function buildLatestRequestUsage(
  tokenUsage: ProviderTokenUsageMetadata,
  contextInput: number | undefined,
): LatestRequestCacheUsage {
  return {
    ...(tokenUsage.inputTokens !== undefined ? { inputTokens: tokenUsage.inputTokens } : {}),
    ...(tokenUsage.cacheMeasuredInputTokens !== undefined ? { cacheMeasuredInputTokens: tokenUsage.cacheMeasuredInputTokens } : {}),
    ...(tokenUsage.cacheReadInputTokens !== undefined
      ? { cacheReadInputTokens: tokenUsage.cacheReadInputTokens }
      : {}),
    ...(contextInput !== undefined ? { contextInput } : {}),
  }
}

export function summarizeSessionCacheUsage(
  messages: readonly SessionCacheAccountingMessage[],
  options?: SummarizeSessionCacheUsageOptions,
): SessionCacheUsageSummary {
  const excludeTurnRequestIds = options?.excludeTurnRequestIds
  const excludeProviderRequestIds = options?.excludeProviderRequestIds
  let hasAssistantMessage = false
  let latest: LatestRequestCacheUsage | undefined

  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!
    if (message.role !== 'assistant') continue
    const rawRequestId = typeof message.meta?.requestId === 'string'
      ? message.meta.requestId.trim()
      : ''
    if (rawRequestId && excludeTurnRequestIds?.has(rawRequestId)) continue

    const usage = normalizeProviderUsageMetadata(message.meta?.providerUsage)
    if (!usage) {
      hasAssistantMessage = true
      break
    }
    const contextInput = usage.liveContextSemantics === 'current_request_input'
      ? usage.liveContextTokens
      : undefined
    if (usage.requests?.length) {
      const candidates = excludeProviderRequestIds?.size
        ? usage.requests.filter((req) => (
            !req.providerRequestId || !excludeProviderRequestIds.has(req.providerRequestId)
          ))
        : usage.requests
      if (candidates.length === 0) continue
      hasAssistantMessage = true
      const newest = candidates.reduce((best, request) => (
        request.requestSequence >= best.requestSequence ? request : best
      ))
      if (newest.requestSequence >= (usage.requestSequence ?? 0)) {
        latest = buildLatestRequestUsage(newest, contextInput)
        break
      }
    }
    if (usage.providerRequestId && excludeProviderRequestIds?.has(usage.providerRequestId)) {
      continue
    }
    hasAssistantMessage = true
    // Older turns and CLI adapters can expose the last snapshot separately from billing totals.
    const last = usage.last ?? (usage.scope === 'request' ? usage : undefined)
    if (last) {
      latest = buildLatestRequestUsage(last, contextInput)
    }
    break
  }

  const observations = new Map<string, ProviderTokenUsageMetadata>()

  for (const message of messages) {
    if (message.role !== 'assistant') continue
    const meta = message.meta ?? undefined
    const rawRequestId = typeof meta?.requestId === 'string' ? meta.requestId.trim() : ''
    if (rawRequestId && excludeTurnRequestIds?.has(rawRequestId)) continue

    const usage = normalizeProviderUsageMetadata(meta?.providerUsage)
    if (!usage) continue

    const rawUserMessageId = typeof meta?.userMessageId === 'string'
      ? meta.userMessageId.trim()
      : ''
    const turnGroupKey = rawRequestId
      ? `turn-req:${rawRequestId}`
      : rawUserMessageId
        ? `turn-user:${rawUserMessageId}`
        : `msg:${message.id}`

    if (usage.scope === 'request' || usage.scope === 'turn') {
      if (usage.requests?.length) {
        for (const req of usage.requests) {
          if (req.providerRequestId && excludeProviderRequestIds?.has(req.providerRequestId)) {
            continue
          }
          const provider = (req.provider ?? usage.provider ?? '').trim()
          const key = req.providerRequestId
            ? `prov-req:${provider}:${req.providerRequestId}`
            : `${turnGroupKey}#seq:${String(req.requestSequence)}`
          observations.set(key, req)
        }
      } else {
        if (usage.providerRequestId && excludeProviderRequestIds?.has(usage.providerRequestId)) {
          continue
        }
        const tokenUsage = usage.scope === 'turn' ? (usage.cumulative ?? usage) : usage
        const provider = (usage.provider ?? '').trim()
        const key = usage.scope === 'request' && usage.providerRequestId
          ? `prov-req:${provider}:${usage.providerRequestId}`
          : `${turnGroupKey}${
            usage.scope === 'request' && usage.requestSequence !== undefined
              ? `#seq:${String(usage.requestSequence)}`
              : '#turn'
          }`
        observations.set(key, tokenUsage)
      }
    } else if (usage.scope === 'operation' && usage.last) {
      if (usage.providerRequestId && excludeProviderRequestIds?.has(usage.providerRequestId)) {
        continue
      }
      const provider = (usage.provider ?? '').trim()
      const key = usage.providerRequestId
        ? `op-last:${provider}:${usage.providerRequestId}`
        : `msg-last:${message.id}`
      observations.set(key, usage.last)
    }
  }

  let cachedSum = 0
  let inputSum = 0
  let measuredCount = 0

  for (const obs of observations.values()) {
    const denominator = obs.cacheMeasuredInputTokens ?? obs.inputTokens
    if (
      denominator !== undefined
      && obs.cacheReadInputTokens !== undefined
      && obs.cacheReadInputTokens <= denominator
      && (obs.inputTokens === undefined || denominator <= obs.inputTokens)
    ) {
      cachedSum += obs.cacheReadInputTokens
      inputSum += denominator
      measuredCount += 1
    }
  }

  return {
    cachedInputTokens: measuredCount > 0 ? cachedSum : null,
    cacheMeasuredInputTokens: measuredCount > 0 ? inputSum : null,
    hasAssistantMessage,
    ...(latest !== undefined ? { latest } : {}),
  }
}

export function mergeSessionCacheUsageSummaries(
  prefix: SessionCacheUsageSummary,
  suffix: SessionCacheUsageSummary,
): SessionCacheUsageSummary {
  const hasMeasured = prefix.cacheMeasuredInputTokens !== null
    || suffix.cacheMeasuredInputTokens !== null
  const cachedInputTokens = hasMeasured
    ? (prefix.cachedInputTokens ?? 0) + (suffix.cachedInputTokens ?? 0)
    : null
  const cacheMeasuredInputTokens = hasMeasured
    ? (prefix.cacheMeasuredInputTokens ?? 0) + (suffix.cacheMeasuredInputTokens ?? 0)
    : null
  const latest = suffix.hasAssistantMessage ? suffix.latest : prefix.latest
  return {
    cachedInputTokens,
    cacheMeasuredInputTokens,
    hasAssistantMessage: prefix.hasAssistantMessage || suffix.hasAssistantMessage,
    ...(latest !== undefined ? { latest } : {}),
  }
}
