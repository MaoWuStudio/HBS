// SPDX-License-Identifier: MPL-2.0
import {
  normalizeProviderReasoningDiagnosticMetadata,
  normalizeProviderRequestUsageMetadata,
  normalizeProviderUsageMetadata,
  reconcileProviderCacheStats,
  reconcileProviderTurnCacheCounters,
  type ProviderRequestUsageMetadata,
  type ProviderTokenUsageMetadata,
  type ProviderUsageMetadata,
} from './messageMetadata'

export function mergeProviderMessageMetadata(
  currentMeta: Record<string, unknown> | undefined,
  nextMeta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const {
    runtimeEventDrafts: _discardIncomingRuntimeEventDrafts,
    ...mergeableNextMeta
  } = nextMeta ?? {}
  const hasMergeableNextMeta = Object.keys(mergeableNextMeta).length > 0
  if (!currentMeta) {
    return hasMergeableNextMeta ? normalizeMergedMessageMeta(mergeableNextMeta) : undefined
  }
  if (!hasMergeableNextMeta) return normalizeMergedMessageMeta(currentMeta)

  const merged: Record<string, unknown> = { ...currentMeta, ...mergeableNextMeta }
  const currentProviderStats = currentMeta.providerStats
  const nextProviderStats = mergeableNextMeta.providerStats
  const currentProviderUsage = currentMeta.providerUsage
  const nextProviderUsage = mergeableNextMeta.providerUsage
  const currentProviderReasoningDiagnostic = currentMeta.providerReasoningDiagnostic
  const nextProviderReasoningDiagnostic = mergeableNextMeta.providerReasoningDiagnostic

  const currentContextCompactionFolds = collectContextCompactionFolds(currentMeta)
  const nextContextCompactionFolds = collectContextCompactionFolds(mergeableNextMeta)
  if (nextContextCompactionFolds.length > 0) {
    merged.contextCompactionFolds = mergeContextCompactionFolds(
      currentContextCompactionFolds,
      nextContextCompactionFolds,
    )
    delete merged.contextCompactionFold
  }

  if (
    currentProviderStats
    && typeof currentProviderStats === 'object'
    && nextProviderStats
    && typeof nextProviderStats === 'object'
  ) {
    merged.providerStats = {
      ...(currentProviderStats as Record<string, unknown>),
      ...(nextProviderStats as Record<string, unknown>),
    }
  }

  const mergedProviderUsage = mergeRequestScopedProviderUsage(
    currentProviderUsage,
    nextProviderUsage,
  )
  if (mergedProviderUsage) {
    merged.providerUsage = mergedProviderUsage
    if (
      merged.providerStats
      && typeof merged.providerStats === 'object'
      && !Array.isArray(merged.providerStats)
      && (
        'inputTokens' in merged.providerStats
        || 'outputTokens' in merged.providerStats
        || 'totalTokens' in merged.providerStats
        || 'cachedInputTokens' in merged.providerStats
      )
    ) {
      const cumulative = mergedProviderUsage.cumulative ?? mergedProviderUsage
      const baseStats = { ...(merged.providerStats as Record<string, unknown>) }
      merged.providerStats = {
        ...baseStats,
        ...(cumulative.inputTokens !== undefined ? { inputTokens: cumulative.inputTokens } : {}),
        ...(cumulative.outputTokens !== undefined ? { outputTokens: cumulative.outputTokens } : {}),
        ...(cumulative.totalTokens !== undefined ? { totalTokens: cumulative.totalTokens } : {}),
        ...(cumulative.cacheReadInputTokens !== undefined ? { cachedInputTokens: cumulative.cacheReadInputTokens } : {}),
        ...('reasoningTokens' in baseStats && cumulative.reasoningTokens !== undefined
          ? { reasoningTokens: cumulative.reasoningTokens }
          : {}),
      }
    }
  }
  const incomingUsage = normalizeProviderUsageMetadata(nextProviderUsage)
  // Operation notifications with a last sample replace the previous sample.
  // A reset can omit counters that were present before compaction or resume.
  const operationSnapshot = incomingUsage?.scope === 'operation' && incomingUsage.last ? incomingUsage : undefined
  const snapshot = mergedProviderUsage ?? operationSnapshot
  if (snapshot) {
    const stats = merged.providerStats && typeof merged.providerStats === 'object' ? { ...merged.providerStats } : undefined
    const attribution = merged.providerCacheAttribution && typeof merged.providerCacheAttribution === 'object'
      ? { ...merged.providerCacheAttribution } : undefined
    reconcileProviderCacheStats(snapshot, stats, attribution)
    if (stats && operationSnapshot) {
      for (const key of ['outputTokens', 'totalTokens', 'reasoningTokens'] as const) {
        if (operationSnapshot[key] === undefined) Reflect.deleteProperty(stats, key)
      }
    }
    if (stats) merged.providerStats = stats
    if (attribution) merged.providerCacheAttribution = attribution
  }
  const effectiveUsage = normalizeProviderUsageMetadata(merged.providerUsage)
  const contextAccounting = merged.contextAccounting
  if (incomingUsage && (operationSnapshot || isProviderUsageSnapshot(incomingUsage)) && effectiveUsage?.liveContextTokens === undefined
      && contextAccounting && typeof contextAccounting === 'object'
      && 'stage' in contextAccounting && contextAccounting.stage === 'usage'
      && 'tokenCountSource' in contextAccounting && contextAccounting.tokenCountSource === 'provider_usage') {
    delete merged.contextAccounting
  }

  if (
    currentProviderReasoningDiagnostic
    && typeof currentProviderReasoningDiagnostic === 'object'
    && nextProviderReasoningDiagnostic
    && typeof nextProviderReasoningDiagnostic === 'object'
  ) {
    merged.providerReasoningDiagnostic = {
      ...(currentProviderReasoningDiagnostic as Record<string, unknown>),
      ...(nextProviderReasoningDiagnostic as Record<string, unknown>),
    }
  }

  return normalizeMergedMessageMeta(merged)
}

function collectContextCompactionFolds(
  meta: Record<string, unknown>,
): Record<string, unknown>[] {
  const folds: Record<string, unknown>[] = []
  if (meta.contextCompactionFold && typeof meta.contextCompactionFold === 'object') {
    folds.push(meta.contextCompactionFold as Record<string, unknown>)
  }
  if (Array.isArray(meta.contextCompactionFolds)) {
    folds.push(...meta.contextCompactionFolds.filter((value): value is Record<string, unknown> => (
      Boolean(value) && typeof value === 'object' && !Array.isArray(value)
    )))
  }
  return folds
}

function contextCompactionFoldIdentity(fold: Record<string, unknown>): string {
  const stableId = typeof fold.segmentId === 'string' && fold.segmentId.trim()
    ? fold.segmentId.trim()
    : typeof fold.id === 'string' && fold.id.trim()
      ? fold.id.trim()
      : ''
  if (stableId) return stableId
  try {
    const serialized = JSON.stringify(fold)
    if (serialized) return `payload:${serialized}`
  } catch {
    // Provider metadata is normalized JSON, but keep merging fail-safe for callers.
  }
  return `unidentified:${Object.keys(fold).sort().join(',')}`
}

function mergeContextCompactionFolds(
  current: Record<string, unknown>[],
  next: Record<string, unknown>[],
): Record<string, unknown>[] {
  const byIdentity = new Map<string, Record<string, unknown>>()
  for (const fold of [...current, ...next]) {
    byIdentity.set(contextCompactionFoldIdentity(fold), fold)
  }
  return [...byIdentity.values()]
}

const PROVIDER_TOKEN_USAGE_KEYS = [
  'inputTokens',
  'outputTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
  'cacheWriteInputTokens',
  'reasoningTokens',
  'totalTokens',
] as const satisfies readonly (keyof ProviderTokenUsageMetadata)[]

function pickProviderTokenUsage(
  usage: ProviderTokenUsageMetadata,
): ProviderTokenUsageMetadata {
  const result: ProviderTokenUsageMetadata = {}
  if (usage.cacheMeasuredInputTokens !== undefined) result.cacheMeasuredInputTokens = usage.cacheMeasuredInputTokens
  if (usage.cacheWriteTokensByTtl) result.cacheWriteTokensByTtl = usage.cacheWriteTokensByTtl
  for (const key of PROVIDER_TOKEN_USAGE_KEYS) {
    const value = usage[key]
    if (typeof value === 'number') {
      result[key] = value
    }
  }
  return result
}

function sumProviderTokenUsage(
  current: ProviderTokenUsageMetadata,
  next: ProviderTokenUsageMetadata,
): ProviderTokenUsageMetadata {
  const result: ProviderTokenUsageMetadata = {}
  for (const key of PROVIDER_TOKEN_USAGE_KEYS) {
    const currentValue = current[key]
    const nextValue = next[key]
    if (typeof currentValue === 'number' || typeof nextValue === 'number') {
      result[key] = (currentValue ?? 0) + (nextValue ?? 0)
    }
  }
  return result
}

function subtractProviderTokenUsage(
  current: ProviderTokenUsageMetadata,
  contribution: ProviderTokenUsageMetadata,
): ProviderTokenUsageMetadata {
  const result: ProviderTokenUsageMetadata = {}
  for (const key of PROVIDER_TOKEN_USAGE_KEYS) {
    const currentValue = current[key]
    if (typeof currentValue !== 'number') continue
    const contributionValue = contribution[key]
    if (typeof contributionValue !== 'number') {
      result[key] = currentValue
      continue
    }
    const remaining = Math.max(0, currentValue - contributionValue)
    if (remaining > 0) result[key] = remaining
  }
  return result
}

function hasSameProviderUsageIdentity(
  current: ProviderUsageMetadata,
  next: ProviderUsageMetadata,
): boolean {
  // Events without explicit semantics retain the historical additive behavior.
  if (!current.usageEventSemantics || !next.usageEventSemantics) return false
  if (current.providerRequestId && next.providerRequestId) {
    return current.providerRequestId === next.providerRequestId
  }
  return current.requestSequence !== undefined
    && next.requestSequence !== undefined
    && current.requestSequence === next.requestSequence
}

function isProviderUsageSnapshot(usage: ProviderUsageMetadata): boolean {
  return usage.usageEventSemantics === 'final_snapshot'
    || usage.usageEventSemantics === 'cumulative_snapshot'
}

function mergeProviderRequestUsage(
  current: ProviderUsageMetadata,
  next: ProviderUsageMetadata,
): ProviderRequestUsageMetadata[] | undefined {
  // Some snapshots carry their counters only at the top level. Keep the
  // request sequence alongside the paired input and TTL details during merge.
  const hasDetails = current.cacheMeasuredInputTokens !== undefined || next.cacheMeasuredInputTokens !== undefined
    || current.cacheWriteTokensByTtl || next.cacheWriteTokensByTtl
  if (!current.requests && !next.requests && (!hasDetails || current.scope === 'turn')) return undefined
  const rows = (usage: ProviderUsageMetadata) => {
    if (usage.requests) return usage.requests
    const row = usage.scope === 'request' && isProviderUsageSnapshot(usage) && normalizeProviderRequestUsageMetadata(usage)
    return row ? [row] : []
  }
  const requests = new Map(rows(current).map(request => [request.requestSequence, request]))
  for (const request of rows(next)) {
    const previous = requests.get(request.requestSequence)
    requests.set(request.requestSequence, previous && next.usageEventSemantics === 'delta'
      ? { ...previous, ...request, ...sumProviderTokenUsage(previous, request) }
      : request)
  }
  return requests.size ? [...requests.values()].sort((left, right) => left.requestSequence - right.requestSequence) : undefined
}

function mergeRequestScopedProviderUsage(
  currentValue: unknown,
  nextValue: unknown,
): ProviderUsageMetadata | undefined {
  const current = normalizeProviderUsageMetadata(currentValue)
  const next = normalizeProviderUsageMetadata(nextValue)
  if (
    !current
    || !next
    || next.scope !== 'request'
    || (current.scope !== 'request' && current.scope !== 'turn')
    || current.source !== next.source
  ) {
    return undefined
  }

  if (
    current.usageEventSemantics
    && next.usageEventSemantics
    && current.requestSequence !== undefined
    && next.requestSequence !== undefined
    && next.requestSequence < current.requestSequence
    && isProviderUsageSnapshot(next)
  ) {
    return current
  }

  const currentCumulative = current.scope === 'turn' && current.cumulative
    ? current.cumulative
    : pickProviderTokenUsage(current)
  const currentIdentityContribution = current.scope === 'turn' && current.last
    ? current.last
    : pickProviderTokenUsage(current)
  const nextEventUsage = pickProviderTokenUsage(next)
  const sameIdentity = hasSameProviderUsageIdentity(current, next)
  const replacesIdentitySnapshot = sameIdentity && isProviderUsageSnapshot(next)
  const cumulative = replacesIdentitySnapshot
    ? sumProviderTokenUsage(
        subtractProviderTokenUsage(currentCumulative, currentIdentityContribution),
        nextEventUsage,
      )
    : sumProviderTokenUsage(currentCumulative, nextEventUsage)
  const last = sameIdentity && next.usageEventSemantics === 'delta'
    ? sumProviderTokenUsage(currentIdentityContribution, nextEventUsage)
    : nextEventUsage
  const requests = mergeProviderRequestUsage(current, next)

  const merged: ProviderUsageMetadata = {
    ...next,
    scope: 'turn',
    ...cumulative,
    last,
    cumulative,
    ...(requests === undefined ? {} : { requests }),
  }
  if (requests) {
    reconcileProviderTurnCacheCounters(merged)
  } else if (!sameIdentity || current.scope === 'turn') {
    delete merged.cacheWriteTokensByTtl
    delete merged.cacheMeasuredInputTokens
    if (currentCumulative.cacheMeasuredInputTokens !== undefined || nextEventUsage.cacheMeasuredInputTokens !== undefined) {
      delete merged.cacheReadInputTokens
      delete cumulative.cacheReadInputTokens
    }
    for (const key of ['inputTokens', 'cacheReadInputTokens', 'cacheWriteInputTokens', 'cacheCreationInputTokens'] as const) {
      if (currentCumulative[key] === undefined || (!sameIdentity && nextEventUsage[key] === undefined)) {
        delete merged[key]
        delete cumulative[key]
      }
    }
  }
  return merged
}

function normalizeMergedMessageMeta(
  meta: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!('providerReasoningDiagnostic' in meta)) {
    return Object.keys(meta).length > 0 ? meta : undefined
  }

  const providerReasoningDiagnostic = normalizeProviderReasoningDiagnosticMetadata(
    meta.providerReasoningDiagnostic,
  )
  if (providerReasoningDiagnostic) {
    return {
      ...meta,
      providerReasoningDiagnostic,
    }
  }

  const {
    providerReasoningDiagnostic: _discardProviderReasoningDiagnostic,
    ...rest
  } = meta
  return Object.keys(rest).length > 0 ? rest : undefined
}
