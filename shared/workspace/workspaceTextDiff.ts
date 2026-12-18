// SPDX-License-Identifier: MPL-2.0
/**
 * 工作区文本行级 diff（无第三方依赖，LCS）。
 *
 * 提供给：① Electron executor 在工具调用当下冻结 file_edit/file_write 的 before/after diff；
 * ② 聊天前端渲染该冻结 diff；③ 回收站快照 diff。三处共用同一套算法与数据结构。
 */

export type WorkspaceTextDiffLineType = 'context' | 'add' | 'remove'

export interface WorkspaceTextDiffLine {
  id: string
  type: WorkspaceTextDiffLineType
  content: string
  oldLineNumber?: number
  newLineNumber?: number
}

export interface WorkspaceTextDiff {
  lines: WorkspaceTextDiffLine[]
  additions: number
  deletions: number
  truncated: boolean
  /** True when `additions` and `deletions` reflect the whole file even if preview `lines` are truncated. */
  countsExact?: boolean
}

const DEFAULT_MAX_COMPARABLE_LINES = 420
const LEGACY_SINGLE_SIDE_BUDGET = Math.floor(DEFAULT_MAX_COMPARABLE_LINES / 2)
const TRUNCATED_DIFF_CONTEXT_LINES = 24
const HUNK_DIFF_CONTEXT_LINES = 12
const MAX_MYERS_EDIT_DISTANCE = 1024

/**
 * Returns true when `additions` and `deletions` represent exact whole-file counts:
 * - Current non-truncated diffs (`truncated === false`) or explicit `countsExact === true`
 * - Historical diffs persisted before Myers hunking where `before + after > 420` set
 *   `truncated: true`, yet neither side ever hit the 210-line single-side cap.
 */
export function hasExactWorkspaceDiffCounts(diff: {
  readonly truncated?: unknown
  readonly countsExact?: unknown
  readonly lines?: unknown
}): boolean {
  if (diff.truncated !== true || diff.countsExact === true) {
    return true
  }
  if (!Array.isArray(diff.lines) || diff.lines.length === 0) {
    return false
  }
  let oldCount = 0
  let newCount = 0
  for (const row of diff.lines) {
    if (!row || typeof row !== 'object') return false
    const type = (row as { type?: unknown }).type
    if (type !== 'context' && type !== 'add' && type !== 'remove') return false
    if (type !== 'add') oldCount += 1
    if (type !== 'remove') newCount += 1
    if (oldCount >= LEGACY_SINGLE_SIDE_BUDGET || newCount >= LEGACY_SINGLE_SIDE_BUDGET) {
      return false
    }
  }
  return true
}

export function splitWorkspaceTextLines(content: string): string[] {
  if (content === '') {
    return []
  }
  const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
  const lines = normalized.split('\n')
  if (lines.length > 1 && lines[lines.length - 1] === '') {
    lines.pop()
  }
  return lines
}

export function buildWorkspaceTextDiff(
  beforeContent: string,
  afterContent: string,
  options: { maxComparableLines?: number } = {},
): WorkspaceTextDiff {
  const maxComparableLines = options.maxComparableLines ?? DEFAULT_MAX_COMPARABLE_LINES
  const beforeLines = splitWorkspaceTextLines(beforeContent)
  const afterLines = splitWorkspaceTextLines(afterContent)

  if (beforeLines.length + afterLines.length <= maxComparableLines) {
    return buildWindowLcsDiff(beforeLines, afterLines, 1, 1, false)
  }

  return buildLargeWorkspaceTextDiff(beforeLines, afterLines, maxComparableLines)
}

function buildWindowLcsDiff(
  comparableBefore: readonly string[],
  comparableAfter: readonly string[],
  oldLineBase: number,
  newLineBase: number,
  truncated: boolean,
): WorkspaceTextDiff {
  const dp = Array.from({ length: comparableBefore.length + 1 }, () => (
    new Array<number>(comparableAfter.length + 1).fill(0)
  ))

  for (let i = comparableBefore.length - 1; i >= 0; i -= 1) {
    for (let j = comparableAfter.length - 1; j >= 0; j -= 1) {
      dp[i][j] = comparableBefore[i] === comparableAfter[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }

  const lines: WorkspaceTextDiffLine[] = []
  let additions = 0
  let deletions = 0
  let beforeIndex = 0
  let afterIndex = 0
  let oldLineNumber = oldLineBase
  let newLineNumber = newLineBase

  const pushLine = (type: WorkspaceTextDiffLineType, content: string, oldLine?: number, newLine?: number) => {
    lines.push({
      id: `${lines.length}-${type}-${oldLine ?? ''}-${newLine ?? ''}`,
      type,
      content,
      ...(typeof oldLine === 'number' ? { oldLineNumber: oldLine } : {}),
      ...(typeof newLine === 'number' ? { newLineNumber: newLine } : {}),
    })
  }

  while (beforeIndex < comparableBefore.length && afterIndex < comparableAfter.length) {
    if (comparableBefore[beforeIndex] === comparableAfter[afterIndex]) {
      pushLine('context', comparableBefore[beforeIndex], oldLineNumber, newLineNumber)
      beforeIndex += 1
      afterIndex += 1
      oldLineNumber += 1
      newLineNumber += 1
      continue
    }

    if (dp[beforeIndex + 1][afterIndex] >= dp[beforeIndex][afterIndex + 1]) {
      pushLine('remove', comparableBefore[beforeIndex], oldLineNumber)
      deletions += 1
      beforeIndex += 1
      oldLineNumber += 1
    } else {
      pushLine('add', comparableAfter[afterIndex], undefined, newLineNumber)
      additions += 1
      afterIndex += 1
      newLineNumber += 1
    }
  }

  while (beforeIndex < comparableBefore.length) {
    pushLine('remove', comparableBefore[beforeIndex], oldLineNumber)
    deletions += 1
    beforeIndex += 1
    oldLineNumber += 1
  }

  while (afterIndex < comparableAfter.length) {
    pushLine('add', comparableAfter[afterIndex], undefined, newLineNumber)
    additions += 1
    afterIndex += 1
    newLineNumber += 1
  }

  return { lines, additions, deletions, truncated }
}

interface RawDiffOp {
  type: WorkspaceTextDiffLineType
  content: string
  oldLineNumber?: number
  newLineNumber?: number
}

function buildLargeWorkspaceTextDiff(
  beforeLines: readonly string[],
  afterLines: readonly string[],
  maxComparableLines: number,
): WorkspaceTextDiff {
  const minLength = Math.min(beforeLines.length, afterLines.length)
  let commonPrefix = 0
  while (commonPrefix < minLength && beforeLines[commonPrefix] === afterLines[commonPrefix]) {
    commonPrefix += 1
  }

  if (commonPrefix === beforeLines.length && commonPrefix === afterLines.length) {
    const previewCount = Math.min(beforeLines.length, Math.max(1, Math.floor(maxComparableLines / 2)))
    const lines: WorkspaceTextDiffLine[] = []
    for (let i = 0; i < previewCount; i += 1) {
      const lineNo = i + 1
      lines.push({
        id: `${i}-context-${lineNo}-${lineNo}`,
        type: 'context',
        content: beforeLines[i]!,
        oldLineNumber: lineNo,
        newLineNumber: lineNo,
      })
    }
    return {
      lines,
      additions: 0,
      deletions: 0,
      truncated: beforeLines.length > previewCount,
      countsExact: true,
    }
  }

  let beforeChangeEnd = beforeLines.length
  let afterChangeEnd = afterLines.length
  while (
    beforeChangeEnd > commonPrefix
    && afterChangeEnd > commonPrefix
    && beforeLines[beforeChangeEnd - 1] === afterLines[afterChangeEnd - 1]
  ) {
    beforeChangeEnd -= 1
    afterChangeEnd -= 1
  }

  const midBefore = beforeLines.slice(commonPrefix, beforeChangeEnd)
  const midAfter = afterLines.slice(commonPrefix, afterChangeEnd)
  const exactMidOps = computeMyersMiddleOps(midBefore, midAfter, commonPrefix + 1, commonPrefix + 1)

  if (!exactMidOps) {
    const comparableWindow = selectTruncatedComparableWindow(beforeLines, afterLines, maxComparableLines)
    return buildWindowLcsDiff(
      comparableWindow.before,
      comparableWindow.after,
      comparableWindow.oldLineBase,
      comparableWindow.newLineBase,
      true,
    )
  }

  let additions = 0
  let deletions = 0
  for (const op of exactMidOps) {
    if (op.type === 'add') additions += 1
    else if (op.type === 'remove') deletions += 1
  }

  const keepMid = new Uint8Array(exactMidOps.length)
  for (let i = 0; i < exactMidOps.length; i += 1) {
    if (exactMidOps[i]!.type !== 'context') {
      const start = Math.max(0, i - HUNK_DIFF_CONTEXT_LINES)
      const end = Math.min(exactMidOps.length - 1, i + HUNK_DIFF_CONTEXT_LINES)
      for (let k = start; k <= end; k += 1) {
        keepMid[k] = 1
      }
    }
  }

  const previewOps: RawDiffOp[] = []
  const leadingStart = Math.max(0, commonPrefix - HUNK_DIFF_CONTEXT_LINES)
  for (let i = leadingStart; i < commonPrefix; i += 1) {
    previewOps.push({
      type: 'context',
      content: beforeLines[i]!,
      oldLineNumber: i + 1,
      newLineNumber: i + 1,
    })
  }
  for (let i = 0; i < exactMidOps.length; i += 1) {
    if (keepMid[i]) {
      previewOps.push(exactMidOps[i]!)
    }
  }
  const trailingCount = Math.min(beforeLines.length - beforeChangeEnd, HUNK_DIFF_CONTEXT_LINES)
  for (let offset = 0; offset < trailingCount; offset += 1) {
    const beforeIdx = beforeChangeEnd + offset
    const afterIdx = afterChangeEnd + offset
    previewOps.push({
      type: 'context',
      content: beforeLines[beforeIdx]!,
      oldLineNumber: beforeIdx + 1,
      newLineNumber: afterIdx + 1,
    })
  }

  const previewLimit = Math.max(1, maxComparableLines)
  const truncated = previewOps.length > previewLimit
  const visibleOps = truncated ? previewOps.slice(0, previewLimit) : previewOps
  const lines: WorkspaceTextDiffLine[] = visibleOps.map((op, idx) => ({
    id: `${idx}-${op.type}-${op.oldLineNumber ?? ''}-${op.newLineNumber ?? ''}`,
    type: op.type,
    content: op.content,
    ...(typeof op.oldLineNumber === 'number' ? { oldLineNumber: op.oldLineNumber } : {}),
    ...(typeof op.newLineNumber === 'number' ? { newLineNumber: op.newLineNumber } : {}),
  }))

  return {
    lines,
    additions,
    deletions,
    truncated,
    ...(truncated ? { countsExact: true } : {}),
  }
}

function computeMyersMiddleOps(
  midBefore: readonly string[],
  midAfter: readonly string[],
  oldBase: number,
  newBase: number,
): RawDiffOp[] | null {
  const n = midBefore.length
  const m = midAfter.length
  if (n === 0) {
    return midAfter.map((content, idx) => ({
      type: 'add',
      content,
      newLineNumber: newBase + idx,
    }))
  }
  if (m === 0) {
    return midBefore.map((content, idx) => ({
      type: 'remove',
      content,
      oldLineNumber: oldBase + idx,
    }))
  }

  const maxD = Math.min(n + m, MAX_MYERS_EDIT_DISTANCE)
  const offset = maxD + 1
  const v = new Int32Array(2 * offset + 1)
  const trace: Int32Array[] = []
  let found = false

  for (let d = 0; d <= maxD; d += 1) {
    const sliceOffset = d
    const vSnapshot = new Int32Array(2 * d + 1)
    for (let k = -d; k <= d; k += 1) {
      vSnapshot[sliceOffset + k] = v[offset + k]!
    }
    trace.push(vSnapshot)

    for (let k = -d; k <= d; k += 2) {
      let x: number
      if (k === -d || (k !== d && vSnapshot[sliceOffset + k - 1]! < vSnapshot[sliceOffset + k + 1]!)) {
        x = vSnapshot[sliceOffset + k + 1]!
      } else {
        x = vSnapshot[sliceOffset + k - 1]! + 1
      }
      let y = x - k
      while (x < n && y < m && midBefore[x] === midAfter[y]) {
        x += 1
        y += 1
      }
      v[offset + k] = x
      if (x >= n && y >= m) {
        found = true
        break
      }
    }
    if (found) break
  }

  if (!found) {
    return null
  }

  const reversed: RawDiffOp[] = []
  let x = n
  let y = m
  for (let d = trace.length - 1; d >= 0; d -= 1) {
    if (d === 0) {
      while (x > 0 && y > 0) {
        x -= 1
        y -= 1
        reversed.push({
          type: 'context',
          content: midBefore[x]!,
          oldLineNumber: oldBase + x,
          newLineNumber: newBase + y,
        })
      }
      break
    }
    const vPrev = trace[d]!
    const k = x - y
    const prevK = (k === -d || (k !== d && vPrev[d + k - 1]! < vPrev[d + k + 1]!))
      ? k + 1
      : k - 1
    const prevX = vPrev[d + prevK]!
    const prevY = prevX - prevK

    while (x > prevX && y > prevY) {
      x -= 1
      y -= 1
      reversed.push({
        type: 'context',
        content: midBefore[x]!,
        oldLineNumber: oldBase + x,
        newLineNumber: newBase + y,
      })
    }

    if (prevK === k + 1) {
      y -= 1
      reversed.push({
        type: 'add',
        content: midAfter[y]!,
        newLineNumber: newBase + y,
      })
    } else {
      x -= 1
      reversed.push({
        type: 'remove',
        content: midBefore[x]!,
        oldLineNumber: oldBase + x,
      })
    }
  }

  reversed.reverse()
  return reversed
}

function selectTruncatedComparableWindow(
  beforeLines: readonly string[],
  afterLines: readonly string[],
  maxComparableLines: number,
) {
  const beforeBudget = Math.max(1, Math.floor(maxComparableLines / 2))
  const afterBudget = Math.max(1, maxComparableLines - beforeBudget)
  const minLength = Math.min(beforeLines.length, afterLines.length)
  let commonPrefix = 0
  while (commonPrefix < minLength && beforeLines[commonPrefix] === afterLines[commonPrefix]) {
    commonPrefix += 1
  }

  if (commonPrefix === beforeLines.length && commonPrefix === afterLines.length) {
    return {
      before: beforeLines.slice(0, beforeBudget),
      after: afterLines.slice(0, afterBudget),
      oldLineBase: 1,
      newLineBase: 1,
    }
  }

  let beforeChangeEnd = beforeLines.length
  let afterChangeEnd = afterLines.length
  while (
    beforeChangeEnd > commonPrefix
    && afterChangeEnd > commonPrefix
    && beforeLines[beforeChangeEnd - 1] === afterLines[afterChangeEnd - 1]
  ) {
    beforeChangeEnd -= 1
    afterChangeEnd -= 1
  }

  const beforeStart = Math.max(0, commonPrefix - TRUNCATED_DIFF_CONTEXT_LINES)
  const afterStart = Math.max(0, commonPrefix - TRUNCATED_DIFF_CONTEXT_LINES)
  const beforeEnd = capWindowEnd(
    Math.min(beforeLines.length, beforeChangeEnd + TRUNCATED_DIFF_CONTEXT_LINES),
    beforeStart,
    beforeBudget,
  )
  const afterEnd = capWindowEnd(
    Math.min(afterLines.length, afterChangeEnd + TRUNCATED_DIFF_CONTEXT_LINES),
    afterStart,
    afterBudget,
  )

  return {
    before: beforeLines.slice(beforeStart, beforeEnd),
    after: afterLines.slice(afterStart, afterEnd),
    oldLineBase: beforeStart + 1,
    newLineBase: afterStart + 1,
  }
}

function capWindowEnd(end: number, start: number, budget: number) {
  return Math.min(end, start + budget)
}
