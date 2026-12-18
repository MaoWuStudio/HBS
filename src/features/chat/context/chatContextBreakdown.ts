// SPDX-License-Identifier: MPL-2.0
import type { ProviderVisibleContextAccountingEstimate } from '@shared/runtime/context/providerVisibleContextAccounting'

type HistoryEstimate = Pick<ProviderVisibleContextAccountingEstimate,
  'visibleMessageTokens' | 'compactionSummaryTokens' | 'nativeToolResultTokens' | 'runtimeSyntheticToolResultTokens'>

type Category = 'system' | 'tools' | 'conversation' | 'results' | 'summary' | 'otherMessages' | 'requestMessages' | 'input' | 'additional'
type Row = { category: Category; tokens: number }

/** The provider measures the input as a whole. Attribute that input by the local
 * component weights, then append only the suffix known to follow the request. */
export function buildChatContextBreakdown(budget: ProviderVisibleContextAccountingEstimate, options: {
  requestMessages?: number
  aggregateMessages?: boolean
  suffix?: HistoryEstimate
  draftTokens: number
}): Row[] {
  const { suffix, draftTokens, requestMessages } = options
  const newText = (suffix?.visibleMessageTokens ?? 0) + draftTokens
  const newResults = (suffix?.nativeToolResultTokens ?? 0) + (suffix?.runtimeSyntheticToolResultTokens ?? 0)
  const newSummary = suffix?.compactionSummaryTokens ?? 0
  const additional = newText + newResults + newSummary
  const inputTokens = Math.max(0, budget.estimatedProviderPromptTokens - additional)
  const history: Row[] = [
    { category: 'conversation', tokens: Math.max(0, budget.visibleMessageTokens - newText) },
    { category: 'results', tokens: Math.max(0, budget.nativeToolResultTokens + budget.runtimeSyntheticToolResultTokens - newResults) },
    { category: 'summary', tokens: Math.max(0, budget.compactionSummaryTokens - newSummary) },
  ]
  const knownHistory = history.reduce((sum, row) => sum + row.tokens, 0)
  let rows: Row[] = [
    { category: 'system', tokens: budget.systemPromptTokens },
    { category: 'tools', tokens: budget.liveToolsSchemaTokens },
  ]
  if (requestMessages !== undefined && (options.aggregateMessages || requestMessages < knownHistory)) {
    rows.push({ category: 'requestMessages', tokens: requestMessages })
  } else {
    rows.push(...history)
    if (requestMessages !== undefined && requestMessages > knownHistory) {
      rows.push({ category: 'otherMessages', tokens: requestMessages - knownHistory })
    }
  }

  const weight = rows.reduce((sum, row) => sum + row.tokens, 0)
  if (weight === 0 && inputTokens > 0) {
    rows = [{ category: 'input', tokens: inputTokens }]
  } else if (weight > 0 && weight !== inputTokens) {
    // Round cumulative boundaries so the integer rows sum to the exact input, including zero.
    let cumulative = 0
    let assigned = 0
    for (const row of rows) {
      cumulative += row.tokens
      const boundary = Math.round((cumulative / weight) * inputTokens)
      row.tokens = boundary - assigned
      assigned = boundary
    }
  }
  if (additional > 0) rows.push({ category: 'additional', tokens: additional })
  return rows.sort((a, b) => b.tokens - a.tokens)
}
