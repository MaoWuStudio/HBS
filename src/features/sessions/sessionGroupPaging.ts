// SPDX-License-Identifier: MPL-2.0
import type { SessionBranchRow } from './orderSessionBranches'

/** 默认只摊开这么多条，每次再多给这么多，不提供「全部展开」。母版 §8.3 给的是 4，按用户要求改成 5。 */
export const SESSION_GROUP_BASE_ROWS = 5
export const SESSION_GROUP_STEP_ROWS = 10

/** 一个顶层会话连着它挂出来的侧边会话，算一条，不能拆开数。 */
function collectFamilies(rows: readonly SessionBranchRow[]): SessionBranchRow[][] {
  const families: SessionBranchRow[][] = []
  for (const row of rows) {
    if (!row.isBranch || !families.length) families.push([row])
    else families[families.length - 1].push(row)
  }
  return families
}

export interface SessionGroupPage {
  rows: SessionBranchRow[]
  /** 还没摊开的顶层会话数，0 表示已经到底。 */
  hiddenCount: number
  /** 「展开显示」这一下放出来几条：剩下的和一次的步进取小，所以尾巴不足十条时一下放完。 */
  nextStep: number
  canCollapse: boolean
}

/**
 * 分批摊开一个工作区分组。
 *
 * 当前所在的那条会话（连同它的侧边会话）永远在列，不占这个预算——母版把「正在跑的」
 * 和「当前这条」摆在批次之上就是这个意思：你人在哪里，哪里就不该被折叠掉。
 */
export function pageSessionGroupRows(rows: readonly SessionBranchRow[], input: { shown: number; activeSessionId?: string | null }): SessionGroupPage {
  const families = collectFamilies(rows)
  const shown = Math.max(SESSION_GROUP_BASE_ROWS, Math.floor(input.shown))
  const kept = new Set<number>()
  families.forEach((family, index) => {
    if (index < shown) kept.add(index)
    else if (input.activeSessionId && family.some((row) => row.session.id === input.activeSessionId)) kept.add(index)
  })
  const hiddenCount = families.length - kept.size
  return {
    rows: families.filter((_, index) => kept.has(index)).flat(),
    hiddenCount,
    nextStep: Math.min(SESSION_GROUP_STEP_ROWS, Math.max(0, families.length - shown)),
    canCollapse: shown > SESSION_GROUP_BASE_ROWS && families.length > SESSION_GROUP_BASE_ROWS,
  }
}
