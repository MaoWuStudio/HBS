// SPDX-License-Identifier: MPL-2.0
export interface ParsedDiffLine {
  type: 'context' | 'add' | 'del'
  leftNum?: number
  rightNum?: number
  content: string
}

export interface ParsedDiffHunk {
  header: string
  lines: ParsedDiffLine[]
}

export interface ParsedFileDiff {
  path: string
  hunks: ParsedDiffHunk[]
}

export interface DiffFocusRange {
  startLine: number
  endLine: number
}

export {
  diffRangesOverlap,
  doesDiffHunkMatchFocus,
  doesDiffLineMatchFocus,
  getDiffHunkFocus,
  getDiffLineFocus,
  getParsedFileDiffFocus,
} from './diffFocus'

function parseHunkHeader(header: string) {
  const match = header.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/)
  if (!match) {
    return null
  }

  return {
    leftStart: Number(match[1]),
    rightStart: Number(match[3]),
  }
}

export function parseUnifiedDiff(path: string, diffText: string): ParsedFileDiff | null {
  const lines = diffText.split(/\r?\n/)
  const hunks: ParsedDiffHunk[] = []
  let currentHunk: ParsedDiffHunk | null = null
  let leftLine = 0
  let rightLine = 0

  for (const line of lines) {
    if (line.startsWith('@@ ')) {
      const header = parseHunkHeader(line)
      if (!header) {
        continue
      }

      currentHunk = {
        header: line,
        lines: [],
      }
      hunks.push(currentHunk)
      leftLine = header.leftStart
      rightLine = header.rightStart
      continue
    }

    if (!currentHunk) {
      continue
    }

    if (line.startsWith('\\')) {
      continue
    }

    if (line.startsWith('+')) {
      currentHunk.lines.push({
        type: 'add',
        rightNum: rightLine,
        content: line.slice(1),
      })
      rightLine += 1
      continue
    }

    if (line.startsWith('-')) {
      currentHunk.lines.push({
        type: 'del',
        leftNum: leftLine,
        content: line.slice(1),
      })
      leftLine += 1
      continue
    }

    if (line.startsWith(' ')) {
      currentHunk.lines.push({
        type: 'context',
        leftNum: leftLine,
        rightNum: rightLine,
        content: line.slice(1),
      })
      leftLine += 1
      rightLine += 1
    }
  }

  if (hunks.length === 0) {
    return null
  }

  return {
    path,
    hunks,
  }
}
