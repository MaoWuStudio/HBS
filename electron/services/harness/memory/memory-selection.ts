// SPDX-License-Identifier: MPL-2.0
import type { HbsMemoryItem, HbsMemorySelection } from '@hongbaoshu/frontend-api/plugin'
import { estimateTextTokens } from '@shared/runtime/tokenEstimate'

export function checkedBudget(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new Error('记忆预算须为非负整数。')
  return value
}

/** Both layers draw from one pool. Keep complete entries in priority order.
 * The renderer and estimator see the very same delimiters and topic labels. */
export function selectMemory(items: readonly HbsMemoryItem[], budget: number, estimate: (value:string) => number = estimateTextTokens,
  render?: (item: HbsMemoryItem) => string | undefined): HbsMemorySelection {
  checkedBudget(budget)
  const ordered = [...items].sort((a,b) => Number(b.pinned) - Number(a.pinned)
    || Number(b.layer === 'long') - Number(a.layer === 'long') || b.updatedAt - a.updatedAt)
  const selected: HbsMemorySelection['selected'] = []
  const excluded: HbsMemorySelection['excluded'] = []
  let text = '', tokens = 0
  for (const item of ordered) {
    const unit = render?.(item) ?? '- ' + JSON.stringify([item.topic, item.text]).replaceAll('<', '\\u003c')
    const candidate = text ? text + '\n' + unit : unit
    const cost = estimate(candidate)
    if (cost > budget) {
      excluded.push({ key: item.key, reason: item.pinned ? 'pinned_conflict' : estimate(unit) > budget ? 'oversized' : 'budget' })
      continue
    }
    text = candidate
    tokens = cost
    selected.push({ key: item.key, version: item.version })
  }
  return { text, tokens, budget, selected, excluded }
}
