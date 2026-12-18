// SPDX-License-Identifier: MPL-2.0
import type {
  DiffFocusRange,
  ParsedDiffHunk,
  ParsedDiffLine,
  ParsedFileDiff,
} from './diffParser'

function toFocusRange(lineNumbers: number[]): DiffFocusRange | null {
  if (lineNumbers.length === 0) {
    return null
  }

  return {
    startLine: Math.min(...lineNumbers),
    endLine: Math.max(...lineNumbers),
  }
}

export function getDiffLineFocus(line: ParsedDiffLine): DiffFocusRange | null {
  const preferredLine = line.rightNum ?? line.leftNum
  if (typeof preferredLine !== 'number') {
    return null
  }

  return {
    startLine: preferredLine,
    endLine: preferredLine,
  }
}

export function getDiffHunkFocus(hunk: ParsedDiffHunk): DiffFocusRange | null {
  return toFocusRange(
    hunk.lines.flatMap((line) => {
      const preferredLine = line.rightNum ?? line.leftNum
      return typeof preferredLine === 'number' ? [preferredLine] : []
    }),
  )
}

export function getParsedFileDiffFocus(diff: ParsedFileDiff): DiffFocusRange | null {
  return toFocusRange(
    diff.hunks.flatMap((hunk) => {
      const focus = getDiffHunkFocus(hunk)
      return focus ? [focus.startLine, focus.endLine] : []
    }),
  )
}

export function diffRangesOverlap(
  left: DiffFocusRange | null | undefined,
  right: DiffFocusRange | null | undefined,
): boolean {
  if (!left || !right) {
    return false
  }

  return left.startLine <= right.endLine && right.startLine <= left.endLine
}

export function doesDiffLineMatchFocus(
  line: ParsedDiffLine,
  focus: DiffFocusRange | null | undefined,
): boolean {
  return diffRangesOverlap(getDiffLineFocus(line), focus)
}

export function doesDiffHunkMatchFocus(
  hunk: ParsedDiffHunk,
  focus: DiffFocusRange | null | undefined,
): boolean {
  return diffRangesOverlap(getDiffHunkFocus(hunk), focus)
}
