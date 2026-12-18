// SPDX-License-Identifier: MPL-2.0
import { extractDocumentEditPlanApplyMarkdown } from '../documents/documentEditOperations'

const PROCESS_STATUS_LINE_PATTERNS = [
  /^I\s+(?:will|first|am going to)\s+(?:read|inspect|check|load|confirm)\b/i,
  /^I(?:'ll|\s+will)\s+use\b.*\b(?:tool|plan|resource)\b/i,
  /\bstatus\s*:\s*completed\b/i,
  /\bstatus\s*:\s*blocked\b/i,
  /\bstatus\s*:\s*failed\b/i,
  /I\s+(?:first|will|have)\s+(?:read|checked|confirmed)/i,
  /^Provided\b.*\bsuggest/i,
  /^Completed\b.*\bsuggestion/i,
  /^Suggested text returned\b/i,
  /^I\s+(?:provided|prepared|generated|created)\b/i,
  /^Explanation attached\b/i,
  /selected text in docs\//i,
  /^Selected text processed\b/i,
  /Used selected text/i,
  /The suggestion preserves/i,
  /Confirmed the selected text/i,
  /Documents context/i,
  /visible from/i,
  /single sentence with no further structure/i,
  /no further structure/i,
]

const STANDALONE_RESULT_HEADING_PATTERN = /^\s{0,3}(?:#{1,6}\s*)?(?:\*\*)?(?:摘要|总结|输出|结果|建议|改写建议|校对结果|说明|Summary|Output|Result|Suggestion|Suggested version)(?:\*\*)?\s*[:：]?\s*$/i
const SUGGESTED_TEXT_LABEL_PATTERN = /^\s*(?:[-*]\s*)?(?:Suggested text|Suggested version|Suggestion|建议文本|改写文本|修订文本|输出文本|结果文本)\s*[:：]\s*(.*)$/i
const EXPLANATION_HEADING_PATTERN = /^\s{0,3}(?:#{1,6}\s*)?(?:\*\*)?(?:说明|解释|对比|证据|当前可用工具|下一步建议|Rationale|Explanation|Comparison|Evidence|Tools|Next steps?)(?:\*\*)?\s*[:：]?\s*$/i

const NON_APPLYABLE_RESULT_HEADING_PATTERN = /^\s{0,3}(?:#{1,6}\s*)?(?:\*\*)?(?:Evidence|Comparison|Tools|Next steps?|证据|对比|当前可用工具|下一步建议)(?:\*\*)?\s*[:：]?\s*$/i
const LOCALIZED_RESULT_HEADING_PATTERN = /^\s{0,3}(?:#{1,6}\s*)?(?:\*\*)?(?:摘要|总结|输出|结果|建议|改写建议|校对结果|说明)(?:\*\*)?\s*[:：]?\s*$/i
const LOCALIZED_SUGGESTED_TEXT_LABEL_PATTERN = /^\s*(?:[-*]\s*)?(?:建议文本|改写文本|修订文本|输出文本|结果文本)\s*[:：]\s*(.*)$/i
const LOCALIZED_EXPLANATION_HEADING_PATTERN = /^\s{0,3}(?:#{1,6}\s*)?(?:\*\*)?(?:说明|解释|对比|证据|当前可用工具|下一步建议)(?:\*\*)?\s*[:：]?\s*$/i

const READABLE_CHINESE_SUGGESTED_TEXT_LABEL_PATTERN = /^\s*(?:[-*]\s*)?(?:清洗后的建议文本|清洗后的建议|建议文本|建议版本|校对后的文本|校对后文本|改写后的文本|改写后文本|修改后的文本|修改后文本|优化后的文本|优化后文本)(?:是|如下)?\s*[:：]?\s*(.*)$/i
const RAW_RUNTIME_TRACE_RECORD_PATTERN = String.raw`call_[A-Za-z0-9_-]+\|(?:[A-Za-z0-9_.:-]+|success|failed)\|(?:\{.*\}|\[.*\]|"(?:[^"\\]|\\.)*"|true|false|null|-?\d+(?:\.\d+)?|[^|\s]+)`
const RAW_RUNTIME_TRACE_LINE_PATTERN = new RegExp(String.raw`^\s*(?:${RAW_RUNTIME_TRACE_RECORD_PATTERN})(?:\s+(?:${RAW_RUNTIME_TRACE_RECORD_PATTERN}))*\s*$`, 'i')

function stripMarkdownEmphasis(line: string) {
  return line.trim().replace(/^\*{1,2}/, '').replace(/\*{1,2}$/, '').trim()
}

function isProcessStatusLine(line: string) {
  const normalized = line.trim()
  return normalized.length > 0 && PROCESS_STATUS_LINE_PATTERNS.some((pattern) => pattern.test(normalized))
}

function isRawRuntimeTraceLine(line: string) {
  return RAW_RUNTIME_TRACE_LINE_PATTERN.test(line.trim())
}

function trimBlankLines(lines: string[]) {
  let start = 0
  let end = lines.length
  while (start < end && !lines[start].trim()) {
    start += 1
  }
  while (end > start && !lines[end - 1].trim()) {
    end -= 1
  }
  return lines.slice(start, end)
}

function isStandaloneResultHeading(line: string) {
  return STANDALONE_RESULT_HEADING_PATTERN.test(line) || LOCALIZED_RESULT_HEADING_PATTERN.test(line)
}

function isExplanationHeading(line: string) {
  return EXPLANATION_HEADING_PATTERN.test(line) || LOCALIZED_EXPLANATION_HEADING_PATTERN.test(line)
}

function isNonApplyableResultHeading(line: string) {
  return NON_APPLYABLE_RESULT_HEADING_PATTERN.test(line)
}

function matchSuggestedTextLabel(line: string) {
  return line.match(SUGGESTED_TEXT_LABEL_PATTERN)
    ?? line.match(LOCALIZED_SUGGESTED_TEXT_LABEL_PATTERN)
    ?? line.match(READABLE_CHINESE_SUGGESTED_TEXT_LABEL_PATTERN)
}

export function isSelectionAiInternalRuntimeOutput(rawOutput: string) {
  const lines = rawOutput.replace(/\r\n?/g, '\n').split('\n').filter((line) => line.trim())
  return lines.length > 0 && lines.every((line) => isRawRuntimeTraceLine(line))
}

export function sanitizeSelectionAiAssistantOutput(rawOutput: string) {
  const normalized = rawOutput.replace(/\r\n?/g, '\n').trim()
  if (!normalized) {
    return ''
  }

  if (isSelectionAiInternalRuntimeOutput(normalized)) {
    return ''
  }
  const plannedEditMarkdown = extractDocumentEditPlanApplyMarkdown(normalized)
  if (plannedEditMarkdown) {
    return plannedEditMarkdown
  }

  let removedNonApplyableRuntimeText = false
  let lines = normalized.split('\n')
  const firstResultHeadingIndex = lines.findIndex((line) => isStandaloneResultHeading(line.trim()))
  if (
    firstResultHeadingIndex > 0
    && lines.slice(0, firstResultHeadingIndex).some((line) => isProcessStatusLine(line))
  ) {
    removedNonApplyableRuntimeText = true
    lines = lines.slice(firstResultHeadingIndex + 1)
  }

  const applyableCandidateLines = lines.filter((line) => !isProcessStatusLine(line) && !isRawRuntimeTraceLine(line))
  removedNonApplyableRuntimeText = removedNonApplyableRuntimeText || applyableCandidateLines.length !== lines.length
  lines = trimBlankLines(applyableCandidateLines)

  while (lines.length > 1 && isStandaloneResultHeading(lines[0].trim())) {
    lines = trimBlankLines(lines.slice(1))
  }

  const suggestedReplacementPattern = /^\s*(?:[-*]\s*)?(?:Suggested replacement\s*\d*|Replacement\s*\d*)\s*[:：]\s*(.*)$/i
  if (lines.length > 0 && isNonApplyableResultHeading(stripMarkdownEmphasis(lines[0]))) {
    return ''
  }
  const labeledSuggestionIndex = lines.findIndex((line) => {
    const normalizedLine = stripMarkdownEmphasis(line)
    return Boolean(matchSuggestedTextLabel(normalizedLine)) || suggestedReplacementPattern.test(normalizedLine)
  })
  if (labeledSuggestionIndex >= 0) {
    const suggestionLines: string[] = []
    const firstLine = stripMarkdownEmphasis(lines[labeledSuggestionIndex])
    const firstMatch = matchSuggestedTextLabel(firstLine) ?? firstLine.match(suggestedReplacementPattern)
    if (firstMatch?.[1]?.trim()) {
      suggestionLines.push(firstMatch[1].trim())
    }

    for (const line of lines.slice(labeledSuggestionIndex + 1)) {
      const normalizedLine = stripMarkdownEmphasis(line)
      if (!normalizedLine) {
        if (suggestionLines.length > 0) {
          break
        }
        continue
      }
      if (isStandaloneResultHeading(normalizedLine) || isExplanationHeading(normalizedLine)) {
        break
      }
      if (matchSuggestedTextLabel(normalizedLine) || suggestedReplacementPattern.test(normalizedLine)) {
        break
      }
      if (isProcessStatusLine(normalizedLine)) {
        continue
      }
      suggestionLines.push(line.trim())
    }

    const labeledSuggestion = suggestionLines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
    if (labeledSuggestion) {
      return labeledSuggestion
    }
  }

  const sanitized = lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()
  return sanitized || (removedNonApplyableRuntimeText ? '' : normalized)
}
