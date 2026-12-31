// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'node:crypto'
import type Database from 'better-sqlite3'
import { agentUsageDimensions, isLegacyCacheMaintenance, isPredictionOperation, type AgentUsageMetrics } from '@shared/agents/agentUsage'
import type { UsageGovernance, UsageObservation, UsageRule } from '@shared/agents/usageGovernance'
import type { ProviderQuotaSnapshot } from '@shared/providers/providerQuota'
import { chatUsageDiagnostics, liveUsageIds, usageCohort, usageFactsInRange, type StoredAgentUsageFact } from './agent-usage-ledger'
import { addMetrics, dimensions, emptyMetrics, metrics, scopedMetrics } from './agent-usage-read-model'

type Balances = UsageGovernance['balances']
let quotaReader: ((provider: string) => ProviderQuotaSnapshot) | undefined
export function registerUsageBalances(reader: (provider: string) => ProviderQuotaSnapshot) {
  quotaReader = reader
  return () => { if (quotaReader === reader) quotaReader = undefined }
}

/** Only consult existing observations for the current credential owner. No network calls. */
export function usageBalances(provider: string): Balances {
  const result: Balances = []
  const channels = quotaReader?.(provider).channels ?? []
  for (const channel of channels) {
    if (channel.status !== 'ready' || !channel.observedAt) continue
    for (const value of channel.reading?.balances ?? []) {
      const unit = value.currency ?? value.unit
      const amount = Number(value.amount)
      if (!unit || !value.amount.trim() || !Number.isFinite(amount)) continue
      const key = createHash('sha256').update(JSON.stringify([provider, channel.id, channel.source, value.id, unit])).digest('base64url')
      result.push({ key, provider, unit, label: channel.name, amount, observedAt: channel.observedAt })
    }
  }
  return result
}

function count(row: AgentUsageMetrics) { return row.measuredRequests + row.unmeasuredRequests }
function hit(row: AgentUsageMetrics) {
  return row.cacheMeasuredInputTokens && row.cachedInputTokens !== null
    ? row.cachedInputTokens * 100 / row.cacheMeasuredInputTokens : null
}
function misses(row: AgentUsageMetrics) {
  return (row.cacheMeasuredInputTokens ?? 0) - (row.cachedInputTokens ?? 0)
}

type Group = { current: AgentUsageMetrics; previous: AgentUsageMetrics; row: StoredAgentUsageFact; consecutive: number }

/** Compare adjacent equal windows. No pooling across models, accounts, operations or workspaces. */
export function assessUsage(db: Database.Database, rule: UsageRule, now: number): UsageObservation {
  const { policy } = rule
  const { indicator, minutes, threshold, scope } = policy
  const until = now + 1
  const duration = minutes * 60_000
  const since = Math.max(until - duration, Math.min(now, rule.resetAt ?? -Infinity))
  const query = { ...scope, since, until, evidence: 'observed' as const }
  const result: UsageObservation = { query, metrics: emptyMetrics(), running: 0, value: null, triggered: false }
  if (indicator === 'balance') {
    const balance = usageBalances(scope.provider!).find(item => item.key === policy.balanceKey)
    if (balance && balance.observedAt >= Math.max(since, rule.resetAt ?? -Infinity) && balance.observedAt < until) {
      result.balance = { observedAt: balance.observedAt, unit: balance.unit }
      result.value = balance.amount
      result.triggered = balance.amount <= threshold
    }
    return result
  }
  const filters = agentUsageDimensions.filter(key => query[key] !== undefined)
  const cache = indicator === 'trend' || indicator === 'cache'
  const contributors = new Map<string, NonNullable<UsageObservation['contributor']>>()
  const groups = new Map<string, Group>()
  const rows = usageFactsInRange(db, query, indicator === 'trend' ? since - duration : since, until)
  const source = cache || indicator === 'failures' ? [...rows].sort((a, b) => a.startedAt - b.startedAt) : rows
  let failures = 0
  for (const row of source) {
    if (cache && isLegacyCacheMaintenance(row)) continue
    const usage = metrics(row)
    const keys = dimensions(row, usage)
    if (filters.some(key => query[key] !== keys[key])) continue
    if (row.startedAt >= since) {
      addMetrics(result.metrics, scopedMetrics(row, usage, scope))
      if (row.requests && row.status === 'running' && liveUsageIds(db).has(row.id)) {
        result.running += row.requests
        if (indicator === 'tokens' && isPredictionOperation(scope.operation)) {
          result.reservedTokens = row.reservedTokens == null || result.reservedTokens === null
            ? null : (result.reservedTokens ?? 0) + row.reservedTokens
        }
      }
      if (row.requests && row.status !== 'running') failures = row.status === 'failed' ? failures + row.requests : 0
      if (row.provider && row.model && row.requests) {
        const contributor = contributors.get(keys.model) ?? { provider: row.provider, model: row.model, requests: 0 }
        contributor.requests += row.requests
        contributors.set(keys.model, contributor)
      }
    }
    if (!cache || !row.provider || !row.model || !row.requests || row.kind === 'summary') continue
    const groupKey = usageCohort(row)
    const group = groups.get(groupKey) ?? { current: emptyMetrics(), previous: emptyMetrics(), row, consecutive: 0 }
    groups.set(groupKey, group)
    if (row.startedAt < since) { group.row = row; addMetrics(group.previous, usage); continue }
    const rate = hit(usage)
    // No inference about causes. A known structural change or a long pause
    // breaks the streak even if the provider later reports low cache reads.
    const structuralChange = row.diagnostics && chatUsageDiagnostics(row.diagnostics).flags
    if (row.startedAt - group.row.startedAt > duration || structuralChange || row.retry || rate === null || row.status !== 'completed') group.consecutive = 0
    else if (indicator === 'cache' ? rate < threshold : rate <= (hit(group.previous) ?? 0) - threshold) group.consecutive++
    else group.consecutive = 0
    group.row = row
    addMetrics(group.current, usage)
  }
  for (const item of contributors.values()) if (!result.contributor || item.requests > result.contributor.requests) result.contributor = item
  const aggregate = result.metrics
  if (!cache) {
    result.value = indicator === 'requests' ? count(aggregate) : indicator === 'tokens' ? aggregate.totalTokens : indicator === 'retries' ? aggregate.retries : failures
    result.triggered = result.value !== null && result.value >= threshold
    return result
  }
  // A rate for the reported subset is useful in details, but cannot establish
  // a drop across complete requests for an automatic alert.
  const comparable = (m: AgentUsageMetrics) => !m.partialCacheRequests && m.cacheMeasuredRequests >= policy.minSamples!
    && (m.cacheMeasuredInputTokens ?? 0) >= policy.minInput! && count(m) === m.cacheMeasuredRequests
  // Show the strongest comparable group. The percentage uses the same
  // numerator and denominator as the detail drawer, never a mean of rates.
  for (const { row, current, previous, consecutive } of groups.values()) {
    if (!comparable(current) || indicator === 'trend' && !comparable(previous)) continue
    const rate = hit(current)!
    const value = indicator === 'cache' ? rate : hit(previous)! - rate
    const triggered = consecutive >= policy.minSamples! && (indicator === 'cache'
      ? value < threshold
      : value >= threshold && misses(current) > misses(previous) && count(current) > count(previous))
    if (result.triggered && !triggered || result.triggered === triggered && result.value !== null
      && (indicator === 'cache' ? value >= result.value : value <= result.value)) continue
    const keys = dimensions(row, current)
    result.value = value
    result.triggered = triggered
    result.metrics = current
    result.running = 0
    result.contributor = { provider: row.provider!, model: row.model!, requests: count(current) }
    if (indicator === 'trend') result.baseline = previous
    result.query = { ...query, cohort: usageCohort(row), model: keys.model, operation: keys.operation, installationId: keys.installationId,
      executor: keys.executor, kind: keys.kind, mode: keys.mode }
  }
  return result
}
