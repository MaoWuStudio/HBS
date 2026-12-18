// SPDX-License-Identifier: MPL-2.0
import {
  predictionEventBits, predictionOutcomes,
  type AgentUsageMetrics, type PredictionOperation, type PredictionUsageEvent, type PredictionUsageSummary,
} from '@shared/agents/agentUsage'
import type { StoredAgentUsageFact } from './agent-usage-ledger'

export function predictionDetail(row: StoredAgentUsageFact) {
  const events = (Object.keys(predictionEventBits) as PredictionUsageEvent[]).filter(
    key => (row.predictionEvents & predictionEventBits[key]) !== 0,
  )
  return {
    events, estimatedInputTokens: row.estimatedInputTokens ?? null,
    reasoningTokens: row.status === 'partial' || row.status === 'running' ? null : row.reasoningTokens,
  }
}

function newSummary(): PredictionUsageSummary {
  return {
    operations: 0, retries: 0, backgroundRequests: 0, measuredRequests: 0, unmeasuredRequests: 0,
    totalTokens: 0, inputTokens: null, outputTokens: null, cacheCreationInputTokens: null, cachedInputTokens: null,
    cacheMeasuredInputTokens: null, cacheMeasuredRequests: 0, reasoningTokens: null,
    disabled: 0, skipped: 0, budget: 0, denied: 0, stale: 0, eligible: 0, started: 0, generated: 0, failed: 0, empty: 0,
    filtered: 0, cancelled: 0, unsettled: 0, estimatedInputTokens: null, estimatedRequests: 0,
    shown: 0, switched: 0, partial: 0, accepted: 0, edited: 0, sent: 0, dismissed: 0, expired: 0, latencyMs: 0, latencyCount: 0,
  }
}

/** One logical operation per run. Effects are never inferred from an absent interaction. */
export function summarizePrediction(
  summaries: Partial<Record<PredictionOperation, PredictionUsageSummary>>,
  started: Set<string>, operation: PredictionOperation, row: StoredAgentUsageFact, usage: AgentUsageMetrics,
  add: (target: AgentUsageMetrics, delta: AgentUsageMetrics) => void,
) {
  const result = summaries[operation] ??= newSummary()
  add(result, usage)
  const { events, estimatedInputTokens, reasoningTokens } = predictionDetail(row)
  if (row.requests) {
    if (!started.has(row.runId)) {
      result.started++
      started.add(row.runId)
    }
    if (estimatedInputTokens !== null) {
      result.estimatedInputTokens = (result.estimatedInputTokens ?? 0) + estimatedInputTokens
      result.estimatedRequests++
    }
    if (reasoningTokens !== null) result.reasoningTokens = (result.reasoningTokens ?? 0) + reasoningTokens
    return
  }
  const outcome = predictionOutcomes.find(value => value === row.status)
  if (outcome && !['disabled', 'denied', 'skipped'].includes(outcome)) result.eligible++
  if (outcome) result[outcome]++
  else result.unsettled++
  if (outcome !== 'generated') return
  if (row.finishedAt !== null && row.finishedAt >= row.startedAt) {
    result.latencyCount++
    result.latencyMs += row.finishedAt - row.startedAt
  }
  if (events.includes('expired')) result.expired++
  if (!events.includes('shown')) return
  result.shown++
  if (events.includes('switched')) result.switched++
  if (events.includes('partial')) result.partial++
  if (events.includes('accepted') || events.includes('partial')) {
    result.accepted++
    if (events.includes('edited')) result.edited++
    if (events.includes('sent')) result.sent++
  } else if (events.includes('dismissed')) result.dismissed++
}
