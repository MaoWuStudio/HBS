// SPDX-License-Identifier: MPL-2.0

export const MAX_OBSERVE_ELEMENTS_TEXT_BYTES = 64 * 1024
export const MAX_SINGLE_OBSERVE_LINE_BYTES = 4 * 1024
const OUTER_UNTRUSTED_OPEN = '<untrusted_ui_content>\n'
const OUTER_UNTRUSTED_CLOSE = '\n</untrusted_ui_content>'
const UNTRUSTED_TAG_RE = /^<untrusted_ui_content>([\s\S]*)<\/untrusted_ui_content>$/u
const PRIORITY_OBSERVE_LINE_RE = /\{[^}]*\b(?:focused|popup|folded=\+\d+)/u

export function unwrapUntrustedUiTextForHostDisplay(raw: unknown): string {
  if (typeof raw !== 'string') return ''
  const trimmed = raw.trim()
  const match = UNTRUSTED_TAG_RE.exec(trimmed)
  const inner = match ? match[1]! : trimmed
  return inner
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
    .trim()
}

export interface BoundedObserveElementsText {
  readonly text: string
  readonly truncated: boolean
  readonly originalBytes: number
  readonly retainedBytes: number
  readonly omittedLineCount: number
  readonly warning?: string
}

function sliceUtf8PrefixByCodePoints(text: string, maxBytes: number): string {
  if (maxBytes <= 0 || !text) return ''
  let low = 0
  let high = Math.min(text.length, maxBytes)
  if (high === text.length && Buffer.byteLength(text, 'utf8') <= maxBytes) {
    return text
  }
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    let safeMid = mid
    if (safeMid > 0 && safeMid < text.length) {
      const prevCode = text.charCodeAt(safeMid - 1)
      if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
        safeMid -= 1
      }
    }
    if (safeMid <= low) {
      const firstCode = text.charCodeAt(low)
      const step = firstCode >= 0xd800 && firstCode <= 0xdbff ? 2 : 1
      if (
        low + step <= text.length
        && Buffer.byteLength(text.slice(0, low + step), 'utf8') <= maxBytes
      ) {
        low += step
      }
      break
    }
    if (Buffer.byteLength(text.slice(0, safeMid), 'utf8') <= maxBytes) {
      low = safeMid
    } else {
      high = safeMid - 1
    }
  }
  return text.slice(0, low)
}

export function clampSingleObserveLine(
  line: string,
  maxLineBytes: number,
): { readonly line: string; readonly clamped: boolean } {
  if (line.length * 3 <= maxLineBytes) {
    return { line, clamped: false }
  }
  const lineBytes = Buffer.byteLength(line, 'utf8')
  if (lineBytes <= maxLineBytes) {
    return { line, clamped: false }
  }

  const marker = ` …[line_truncated total_bytes=${lineBytes}]`
  const closeTag = '</untrusted_ui_content>'
  const prefixBudget = Math.max(
    48,
    maxLineBytes - Buffer.byteLength(marker, 'utf8') - Buffer.byteLength(closeTag, 'utf8'),
  )
  let prefix = sliceUtf8PrefixByCodePoints(line, prefixBudget)
  const lastLt = prefix.lastIndexOf('<')
  const lastGt = prefix.lastIndexOf('>')
  if (lastLt > lastGt) {
    prefix = prefix.slice(0, lastLt)
  }
  const openCount = prefix.split('<untrusted_ui_content>').length - 1
  const closeCount = prefix.split(closeTag).length - 1
  const suffix = openCount > closeCount ? `${marker}${closeTag}` : marker
  return {
    line: `${prefix}${suffix}`,
    clamped: true,
  }
}

function isPriorityObserveLine(line: string): boolean {
  return line.startsWith('#') || PRIORITY_OBSERVE_LINE_RE.test(line)
}

export function boundObserveElementsText(
  elementsText: string,
  maxBytes = MAX_OBSERVE_ELEMENTS_TEXT_BYTES,
  originalBytesOverride?: number,
): BoundedObserveElementsText {
  const currentBytes = Buffer.byteLength(elementsText, 'utf8')
  const originalBytes = originalBytesOverride ?? currentBytes
  if (!elementsText || (currentBytes <= maxBytes && originalBytes <= maxBytes)) {
    return {
      text: elementsText,
      truncated: false,
      originalBytes,
      retainedBytes: currentBytes,
      omittedLineCount: 0,
    }
  }

  const isOuterBlockWrapped = (
    elementsText.startsWith(OUTER_UNTRUSTED_OPEN)
    && elementsText.endsWith(OUTER_UNTRUSTED_CLOSE)
    && elementsText.indexOf('<untrusted_ui_content>', OUTER_UNTRUSTED_OPEN.length) === -1
    && !elementsText.slice(OUTER_UNTRUSTED_OPEN.length, elementsText.length - OUTER_UNTRUSTED_CLOSE.length).includes('</untrusted_ui_content>')
  )
  const sourceBody = isOuterBlockWrapped
    ? elementsText.slice(OUTER_UNTRUSTED_OPEN.length, elementsText.length - OUTER_UNTRUSTED_CLOSE.length)
    : elementsText
  const wrapperBytes = isOuterBlockWrapped
    ? Buffer.byteLength(OUTER_UNTRUSTED_OPEN, 'utf8') + Buffer.byteLength(OUTER_UNTRUSTED_CLOSE, 'utf8')
    : 0
  const footerReserveBytes = 280 + wrapperBytes
  const bodyBudgetBytes = Math.max(0, maxBytes - footerReserveBytes)
  const maxSingleLineBytes = Math.max(
    128,
    Math.min(MAX_SINGLE_OBSERVE_LINE_BYTES, Math.floor(Math.max(256, bodyBudgetBytes) * 0.6)),
  )
  const rawLines = sourceBody.split('\n')
  const selected = new Map<number, string>()
  let usedBodyBytes = 0
  let clampedAnyLine = false

  for (let index = 0; index < rawLines.length; index += 1) {
    const rawLine = rawLines[index]!
    if (!isPriorityObserveLine(rawLine)) continue
    const { line, clamped } = clampSingleObserveLine(rawLine, maxSingleLineBytes)
    const lineBytes = Buffer.byteLength(line, 'utf8')
    const sepBytes = selected.size > 0 ? 1 : 0
    if (usedBodyBytes + sepBytes + lineBytes <= bodyBudgetBytes) {
      selected.set(index, line)
      usedBodyBytes += sepBytes + lineBytes
      if (clamped) clampedAnyLine = true
    }
  }

  for (let index = 0; index < rawLines.length; index += 1) {
    if (selected.has(index)) continue
    const rawLine = rawLines[index]!
    const { line, clamped } = clampSingleObserveLine(rawLine, maxSingleLineBytes)
    const lineBytes = Buffer.byteLength(line, 'utf8')
    const sepBytes = selected.size > 0 ? 1 : 0
    if (usedBodyBytes + sepBytes + lineBytes <= bodyBudgetBytes) {
      selected.set(index, line)
      usedBodyBytes += sepBytes + lineBytes
      if (clamped) clampedAnyLine = true
    } else {
      break
    }
  }

  const retainedLines: string[] = []
  for (let index = 0; index < rawLines.length; index += 1) {
    const kept = selected.get(index)
    if (kept !== undefined) {
      retainedLines.push(kept)
    }
  }

  const omittedLineCount = rawLines.length - retainedLines.length
  const footer = `# [elements_text_truncated: omitted ${omittedLineCount} of ${rawLines.length} lines (original_bytes=${originalBytes}); pass root_ref="@<snapshot_id>:<seq>" with mode="full" or inspect_visual]`
  const retainedBody = retainedLines.join('\n')
  const wrappedBody = isOuterBlockWrapped
    ? `${OUTER_UNTRUSTED_OPEN}${retainedBody}${OUTER_UNTRUSTED_CLOSE}`
    : retainedBody
  const assembled = retainedLines.length > 0
    ? `${wrappedBody}\n${footer}`
    : sliceUtf8PrefixByCodePoints(footer, maxBytes)
  const retainedBytes = Buffer.byteLength(assembled, 'utf8')
  const warning = `Host safety fuse bounded elements_text from ${originalBytes} bytes to ${retainedBytes} bytes (omitted ${omittedLineCount} lines${clampedAnyLine ? ', clamped oversized line values' : ''}). Pass root_ref with mode="full" or use inspect_visual for dense subtrees.`

  return {
    text: assembled,
    truncated: true,
    originalBytes,
    retainedBytes,
    omittedLineCount,
    warning,
  }
}
