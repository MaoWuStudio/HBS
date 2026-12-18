// SPDX-License-Identifier: MPL-2.0
import {
  RecoveryPolicyError,
  createRuntimeRecoveryPolicy,
  type RuntimeRecoveryPolicy,
} from '@shared/runtime/recoveryPolicy'
import { buildWorkspaceTextDiff } from '@shared/workspace/workspaceTextDiff'

import { createWorkspaceFileContentHash } from '../../sandbox/filesystem/workspace-file-content-hash'
import { isRecord } from './structured-tool-arguments'

const FROZEN_EDIT_DIFF_MAX_INPUT_CHARS = 131072

/**
 * 在工具调用当下冻结 file_edit/file_write 的 before/after diff，使聊天 transcript 永远显示那次
 * 调用的真实变更，不随文件后续被改/删而变化。超大文件跳过以控制消息体积。
 */
export function buildFrozenEditDiff(beforeContent: string, afterContent: string):
  | { lines: ReturnType<typeof buildWorkspaceTextDiff>['lines']; additions: number; deletions: number; truncated: boolean; countsExact?: boolean }
  | { tooLarge: true } {
  if (
    beforeContent.length > FROZEN_EDIT_DIFF_MAX_INPUT_CHARS
    || afterContent.length > FROZEN_EDIT_DIFF_MAX_INPUT_CHARS
  ) {
    return { tooLarge: true }
  }
  const diff = buildWorkspaceTextDiff(beforeContent, afterContent)
  return {
    lines: diff.lines,
    additions: diff.additions,
    deletions: diff.deletions,
    truncated: diff.truncated,
    ...(typeof diff.countsExact === 'boolean' ? { countsExact: diff.countsExact } : {}),
  }
}

export function createFileEditRecoveryError(input: {
  code: string
  kind: RuntimeRecoveryPolicy['kind']
  relativePath: string
  message: string
  modelInstruction: string
  details?: Record<string, unknown>
  suggestions?: string[]
  suggestedTools?: RuntimeRecoveryPolicy['suggestedTools']
}) {
  const policy = createRuntimeRecoveryPolicy({
    code: input.code,
    kind: input.kind,
    scope: 'filesystem',
    severity: 'warning',
    retryable: true,
    action: 'refine_file_edit_then_retry',
    title: 'File edit did not apply',
    summary: input.message,
    modelInstruction: input.modelInstruction,
    suggestions: input.suggestions,
    suggestedTools: input.suggestedTools,
    details: {
      toolName: 'file_edit',
      path: input.relativePath,
      ...input.details,
    },
    ui: {
      nextStep: 'Correct the replacement arguments; read current file text when needed.',
    },
  })
  return new RecoveryPolicyError(policy)
}

export type ParsedFileEditOperation = {
  index: number
  oldText: string
  newText: string
  replaceAll: boolean
}

export function readFileEditOperations(input: Record<string, unknown>): ParsedFileEditOperation[] {
  if (Object.keys(input).some((key) => input[key] != null && key !== 'path' && key !== 'edits')) {
    throw new Error('file_edit accepts only path and edits[]')
  }
  if (!Array.isArray(input.edits)) {
    throw new Error('file_edit args.edits must be an array')
  }
  if (input.edits.length === 0) {
    throw new Error('file_edit requires non-empty args.edits')
  }
  return input.edits.map((rawEdit, index) => {
    if (!isRecord(rawEdit)) {
      throw new Error(`file_edit edits[${index}] must be an object`)
    }
    return readFileEditOperation(rawEdit, index)
  })
}

function readFileEditOperation(
  input: Record<string, unknown>,
  index: number,
): ParsedFileEditOperation {
  if (Object.keys(input).some((key) => input[key] != null && !['old_string', 'new_string', 'replace_all'].includes(key))) {
    throw new Error(`file_edit edits[${index}] accepts only old_string, new_string, and replace_all`)
  }
  const oldText = input.old_string
  if (typeof oldText !== 'string' || oldText.length === 0) {
    throw new Error(`file_edit requires non-empty args.edits[${index}].old_string`)
  }
  const newText = input.new_string
  if (typeof newText !== 'string') {
    throw new Error(`file_edit requires string args.edits[${index}].new_string`)
  }
  if (input.replace_all != null && typeof input.replace_all !== 'boolean') {
    throw new Error(`file_edit args.edits[${index}].replace_all must be a boolean`)
  }
  return {
    index,
    oldText,
    newText,
    replaceAll: input.replace_all === true,
  }
}

function fileEditOperationRecoveryDetails(
  operation: ParsedFileEditOperation,
  editCount: number,
  details: Record<string, unknown> = {},
) {
  return {
    editIndex: operation.index,
    editCount,
    ...details,
  }
}

export type FileEditMismatchReason =
  | 'line_ending_mismatch'
  | 'literal_escaped_newline'
  | 'over_escaped_backslashes'
  | 'under_escaped_backslashes'
  | 'whitespace_mismatch'

export type FileEditMismatchDiagnostic = {
  mismatchReason: FileEditMismatchReason
  oldStringLine: number
  oldStringColumn: number
}

function formatMismatchDiagnosticInstruction(
  operationIndex: number,
  diagnostic: FileEditMismatchDiagnostic | undefined,
): string {
  if (!diagnostic) return ''
  const location = `line ${diagnostic.oldStringLine}, column ${diagnostic.oldStringColumn} of args.edits[${operationIndex}].old_string`
  switch (diagnostic.mismatchReason) {
    case 'literal_escaped_newline':
      return ` Diagnostic: literal "\\n" escape sequence at ${location} where the file has real line breaks (and/or double-escaped backslashes); pass actual newline characters in JSON strings instead of "\\\\n".`
    case 'over_escaped_backslashes':
      return ` Diagnostic: over-escaped backslashes at ${location} (for example "\\\\" or "\\\\%" where the file has fewer backslashes); remove the extra escaping layer.`
    case 'under_escaped_backslashes':
      return ` Diagnostic: under-escaped backslash at ${location} where the file contains literal "\\\\"; preserve every backslash from the file.`
    case 'line_ending_mismatch':
      return ` Diagnostic: line-ending mismatch (CRLF vs LF) starting at ${location}; match the file's exact newline sequence.`
    case 'whitespace_mismatch':
      return ` Diagnostic: indentation or horizontal whitespace mismatch near ${location}; copy exact spaces/tabs from the file.`
  }
}

export function applyFileEditOperationToContent(input: {
  content: string
  originalContent?: string
  operation: ParsedFileEditOperation
  editCount: number
  relativePath: string
}) {
  const { content, operation, editCount, relativePath } = input
  const operationScope = ` for edits[${operation.index}]`
  if (operation.oldText === operation.newText) {
    throw createFileEditRecoveryError({
      code: 'no_change',
      kind: 'text_no_change',
      relativePath,
      message: `Replacement text is identical to the text to replace in ${relativePath}${operationScope}.`,
      modelInstruction: `Change args.edits[${operation.index}].new_string, remove that edit, or do not call file_edit when no file change is needed.`,
      details: fileEditOperationRecoveryDetails(operation, editCount),
    })
  }

  // A single edit needs a unique starting position. Replace-all consumes each match.
  const step = operation.replaceAll ? operation.oldText.length : 1
  let matchCount = 0
  for (let at = content.indexOf(operation.oldText); at !== -1; at = content.indexOf(operation.oldText, at + step)) {
    matchCount++
  }
  if (matchCount === 0) {
    const nearestMatch = buildFileEditNearestMatchHint({
      content: input.originalContent ?? content,
      oldText: operation.oldText,
      path: relativePath,
    })
    const diagnosticInstruction = formatMismatchDiagnosticInstruction(
      operation.index,
      nearestMatch?.diagnostic,
    )
    throw createFileEditRecoveryError({
      code: 'match_not_found',
      kind: 'text_match_not_found',
      relativePath,
      message: `Text to replace was not found in ${relativePath}${operationScope}.`,
      modelInstruction: nearestMatch
        ? `Correct args.edits[${operation.index}].old_string using exact current file text, including quotes and whitespace.${diagnosticInstruction} Read the indicated nearby window if that text is not available. The nearestMatchHint gives coordinates only, not replacement text. No edit was committed; do not retry unchanged.`
        : `Correct args.edits[${operation.index}].old_string using exact current file text, including quotes and whitespace. Read the file if that text is not available. No edit was committed; do not retry unchanged.`,
      details: fileEditOperationRecoveryDetails(operation, editCount, {
        matchCount,
        ...(nearestMatch ? { nearestMatchHint: nearestMatch.hint } : {}),
      }),
      ...(nearestMatch ? { suggestedTools: [nearestMatch.suggestedTool] } : {}),
    })
  }

  if (matchCount > 1 && !operation.replaceAll) {
    throw createFileEditRecoveryError({
      code: 'multiple_matches',
      kind: 'text_multiple_matches',
      relativePath,
      message: `Text to replace matched ${matchCount} times in ${relativePath}${operationScope}.`,
      modelInstruction: `Do not retry unchanged. Provide a more specific args.edits[${operation.index}].old_string with surrounding context, or set args.edits[${operation.index}].replace_all when every match should be changed.`,
      details: fileEditOperationRecoveryDetails(operation, editCount, { matchCount }),
      suggestions: [
        'Use a longer old_string that includes enough surrounding context to identify one location.',
        'Set replace_all only when every matching occurrence should be replaced.',
      ],
    })
  }

  // Both modes insert newText literally, including JavaScript replacement tokens.
  return {
    content: operation.replaceAll
      ? content.split(operation.oldText).join(operation.newText)
      : content.replace(operation.oldText, () => operation.newText),
    matchCount,
    replaced: operation.replaceAll ? matchCount : 1,
  }
}

function normalizeLineEndingsToLf(value: string) {
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n')
}

function unescapeSingleStringLayer(value: string) {
  return value
    .replace(/\\\\/g, '\0')
    .replace(/\\r\\n/g, '\n')
    .replace(/\\n/g, '\n')
    .replace(/\\t/g, '\t')
    .replace(/\0/g, '\\')
}

function offsetToOneBasedLineColumn(text: string, rawOffset: number) {
  const offset = Math.max(0, Math.min(rawOffset, text.length))
  let line = 1
  let column = 1
  for (let index = 0; index < offset; index += 1) {
    const ch = text[index]
    if (ch === '\r') {
      if (text[index + 1] === '\n') {
        if (index + 1 >= offset) break
        index += 1
      }
      line += 1
      column = 1
    } else if (ch === '\n') {
      line += 1
      column = 1
    } else {
      column += 1
    }
  }
  return { oldStringLine: line, oldStringColumn: column }
}

function findFirstDivergentOldTextOffset(oldText: string, windowLfText: string): number {
  let oldIndex = 0
  let windowIndex = 0
  while (oldIndex < oldText.length && windowIndex < windowLfText.length) {
    if (oldText[oldIndex] === '\r') {
      if (windowLfText[windowIndex] !== '\n') return oldIndex
      oldIndex += oldText[oldIndex + 1] === '\n' ? 2 : 1
      windowIndex += 1
      continue
    }
    if (oldText[oldIndex] !== windowLfText[windowIndex]) {
      return oldIndex
    }
    oldIndex += 1
    windowIndex += 1
  }
  return Math.min(oldIndex, Math.max(0, oldText.length - 1))
}

function detectFileEditMismatchDiagnostic(input: {
  content: string
  oldText: string
  bestWindowText: string
}): FileEditMismatchDiagnostic | undefined {
  const normalizedContent = normalizeLineEndingsToLf(input.content)
  const normalizedOld = normalizeLineEndingsToLf(input.oldText)
  if (!normalizedOld) return undefined

  if (normalizedContent.includes(normalizedOld)) {
    const newlineOffset = input.oldText.search(/\r|\n/)
    return {
      mismatchReason: 'line_ending_mismatch',
      ...offsetToOneBasedLineColumn(input.oldText, newlineOffset >= 0 ? newlineOffset : 0),
    }
  }

  const hasLiteralEscapedNewline = /(?<!\\)\\r\\n|(?<!\\)\\n/.test(input.oldText)
  if (hasLiteralEscapedNewline) {
    const unescapedNewlinesOnly = input.oldText.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n')
    const unescapedLayer = unescapeSingleStringLayer(input.oldText)
    if (
      normalizedContent.includes(normalizeLineEndingsToLf(unescapedNewlinesOnly))
      || normalizedContent.includes(normalizeLineEndingsToLf(unescapedLayer))
    ) {
      const escapedNewlineMatch = /(?<!\\)(\\r\\n|\\n)/.exec(input.oldText)
      return {
        mismatchReason: 'literal_escaped_newline',
        ...offsetToOneBasedLineColumn(input.oldText, escapedNewlineMatch?.index ?? 0),
      }
    }
  }

  const collapsedDoubleSlash = input.oldText.replace(/\\\\/g, '\\')
  const collapsedPunctuationSlash = input.oldText.replace(/\\([\\$%#_{}&])/g, '$1')
  if (collapsedDoubleSlash !== input.oldText && normalizedContent.includes(normalizeLineEndingsToLf(collapsedDoubleSlash))) {
    return {
      mismatchReason: 'over_escaped_backslashes',
      ...offsetToOneBasedLineColumn(input.oldText, Math.max(0, input.oldText.indexOf('\\\\'))),
    }
  }
  if (collapsedPunctuationSlash !== input.oldText && normalizedContent.includes(normalizeLineEndingsToLf(collapsedPunctuationSlash))) {
    return {
      mismatchReason: 'over_escaped_backslashes',
      ...offsetToOneBasedLineColumn(input.oldText, Math.max(0, input.oldText.search(/\\[\\$%#_{}&]/))),
    }
  }

  if (input.oldText.includes('\\')) {
    const windowCollapsedDouble = input.bestWindowText.replace(/\\\\/g, '\\')
    const doubledOld = normalizedOld.replace(/\\/g, '\\\\')
    if (
      (windowCollapsedDouble !== input.bestWindowText && windowCollapsedDouble === normalizedOld)
      || normalizedContent.includes(doubledOld)
    ) {
      const offset = windowCollapsedDouble === normalizedOld
        ? findFirstDivergentOldTextOffset(input.oldText, input.bestWindowText)
        : Math.max(0, input.oldText.indexOf('\\'))
      return {
        mismatchReason: 'under_escaped_backslashes',
        ...offsetToOneBasedLineColumn(input.oldText, offset),
      }
    }
  }

  const normalizeHorizontalWhitespace = (value: string) => splitTextLinesForCoordinateHints(value)
    .map((line) => line.replace(/[ \t\u00a0\u3000]+/g, ' ').trim())
    .join('\n')
  const stripWhitespace = (value: string) => value.replace(/\s+/g, '')
  if (
    stripWhitespace(normalizedOld).length > 0
    && (
      normalizeHorizontalWhitespace(normalizedOld) === normalizeHorizontalWhitespace(input.bestWindowText)
      || stripWhitespace(normalizedOld) === stripWhitespace(input.bestWindowText)
    )
  ) {
    return {
      mismatchReason: 'whitespace_mismatch',
      ...offsetToOneBasedLineColumn(
        input.oldText,
        findFirstDivergentOldTextOffset(input.oldText, input.bestWindowText),
      ),
    }
  }

  return undefined
}

export function buildFileEditNearestMatchHint(input: {
  content: string
  oldText: string
  path: string
}) {
  // Use the same physical line numbers as read(offset, limit), including at EOF.
  const fileLines = input.content.split(/\r?\n/u)
  if (fileLines.at(-1) === '') fileLines.pop()
  if (fileLines.length === 0) {
    return null
  }
  const normalizedContent = normalizeLineEndingsToLf(input.content)
  const unescapedLayer = /(?<!\\)\\r\\n|(?<!\\)\\n/.test(input.oldText)
    ? unescapeSingleStringLayer(input.oldText)
    : null
  const unescapedNewlinesOnly = /(?<!\\)\\r\\n|(?<!\\)\\n/.test(input.oldText)
    ? input.oldText.replace(/\\r\\n/g, '\n').replace(/\\n/g, '\n')
    : null
  const windowProbeText = unescapedNewlinesOnly && normalizedContent.includes(normalizeLineEndingsToLf(unescapedNewlinesOnly))
    ? unescapedNewlinesOnly
    : unescapedLayer && normalizedContent.includes(normalizeLineEndingsToLf(unescapedLayer))
      ? unescapedLayer
      : input.oldText
  const oldTextLines = splitTextLinesForCoordinateHints(windowProbeText)
  const candidateLineCount = Math.max(1, Math.min(oldTextLines.length || 1, fileLines.length, 20))
  const needle = normalizeTextForSimilarity(windowProbeText)
  if (!needle) {
    return null
  }

  let best: {
    startLine: number
    endLine: number
    lineCount: number
    similarity: number
    previewHash: string
    windowText: string
  } | null = null
  for (let index = 0; index <= fileLines.length - candidateLineCount; index += 1) {
    const windowText = fileLines.slice(index, index + candidateLineCount).join('\n')
    const similarity = scoreTextSimilarity(needle, normalizeTextForSimilarity(windowText))
    if (!best || similarity > best.similarity) {
      best = {
        startLine: index + 1,
        endLine: index + candidateLineCount,
        lineCount: candidateLineCount,
        similarity,
        previewHash: createWorkspaceFileContentHash(windowText),
        windowText,
      }
    }
  }
  if (!best) {
    return null
  }

  const diagnostic = detectFileEditMismatchDiagnostic({
    content: input.content,
    oldText: input.oldText,
    bestWindowText: best.windowText,
  })
  const contextStartLine = Math.max(1, best.startLine - 2)
  const contextEndLine = Math.min(fileLines.length, best.endLine + 2)
  return {
    ...(diagnostic ? { diagnostic } : {}),
    hint: {
      startLine: best.startLine,
      endLine: best.endLine,
      lineCount: best.lineCount,
      similarity: Number(best.similarity.toFixed(3)),
      previewHash: best.previewHash,
      ...(diagnostic ?? {}),
    },
    suggestedTool: {
      toolName: 'read',
      args: {
        path: input.path,
        offset: contextStartLine,
        limit: contextEndLine - contextStartLine + 1,
      },
    },
  }
}

export function splitTextLinesForCoordinateHints(value: string) {
  return value.replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n')
}

export function normalizeTextForSimilarity(value: string) {
  return value
    .toLocaleLowerCase()
    .replace(/\s+/g, ' ')
    .trim()
}

export function scoreTextSimilarity(left: string, right: string) {
  if (!left || !right) {
    return 0
  }
  if (left === right) {
    return 1
  }
  const leftTokens = new Set(left.split(/\s+/).filter(Boolean))
  const rightTokens = new Set(right.split(/\s+/).filter(Boolean))
  let tokenOverlap = 0
  for (const token of leftTokens) {
    if (rightTokens.has(token)) {
      tokenOverlap += 1
    }
  }
  const tokenScore = tokenOverlap / Math.max(leftTokens.size, rightTokens.size, 1)
  const substringScore = right.includes(left) || left.includes(right) ? 1 : 0
  const prefixScore = commonPrefixLength(left, right) / Math.max(left.length, right.length, 1)
  return Math.max(tokenScore, substringScore, prefixScore)
}

export function commonPrefixLength(left: string, right: string) {
  const limit = Math.min(left.length, right.length)
  let index = 0
  while (index < limit && left[index] === right[index]) {
    index += 1
  }
  return index
}
