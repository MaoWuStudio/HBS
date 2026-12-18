// SPDX-License-Identifier: MPL-2.0
const OPENING_QUOTE_CONTEXT_RE = /(?:^|[\s([{<«“‘—–-])$/u

function isInsideCodeSpanOrFence(textBeforeCursor: string): boolean {
  const fenceMatches = textBeforeCursor.match(/```/gu)
  if (fenceMatches && fenceMatches.length % 2 === 1) return true
  const lastNewline = textBeforeCursor.lastIndexOf('\n')
  const currentLine = lastNewline >= 0 ? textBeforeCursor.slice(lastNewline + 1) : textBeforeCursor
  const inlineTicks = currentLine.match(/`/gu)
  return Boolean(inlineTicks && inlineTicks.length % 2 === 1)
}

const MULTI_CHAR_REPLACEMENTS: ReadonlyArray<readonly [suffix: string, replacement: string]> = [
  // Escape hatches when continuing to type Markdown/code operators after an earlier replacement
  ['—-', '---'],
  ['≠=', '!=='],
  ['≤=', '<=='],
  // Ellipsis & em-dash
  ['...', '…'],
  ['--', '—'],
  // Arrows
  ['->', '→'],
  ['<-', '←'],
  ['=>', '⇒'],
  // Math symbols
  ['!=', '≠'],
  ['>=', '≥'],
  ['<=', '≤'],
  ['+-', '±'],
]

/**
 * Applies interactive smart punctuation on single-character typing insertions.
 * Deletions, pastes (>1 inserted char), IME composition, and code spans/fences pass through untouched.
 */
export function applySmartPunctuationInput(
  previousText: string,
  nextText: string,
  cursorAfterEdit: number,
): { text: string; cursor: number } {
  const delta = nextText.length - previousText.length
  if (delta !== 1 || cursorAfterEdit < 1 || cursorAfterEdit > nextText.length) {
    return { text: nextText, cursor: cursorAfterEdit }
  }

  const beforeInsertPos = cursorAfterEdit - 1
  if (
    previousText.slice(0, beforeInsertPos) !== nextText.slice(0, beforeInsertPos)
    || previousText.slice(beforeInsertPos) !== nextText.slice(cursorAfterEdit)
  ) {
    return { text: nextText, cursor: cursorAfterEdit }
  }

  // Keep slash-command invocations untouched.
  if (nextText.trimStart().startsWith('/')) {
    return { text: nextText, cursor: cursorAfterEdit }
  }

  const prefixWithTyped = nextText.slice(0, cursorAfterEdit)
  if (isInsideCodeSpanOrFence(prefixWithTyped)) {
    return { text: nextText, cursor: cursorAfterEdit }
  }

  const suffixAfterCursor = nextText.slice(cursorAfterEdit)

  for (const [pattern, replacement] of MULTI_CHAR_REPLACEMENTS) {
    if (prefixWithTyped.endsWith(pattern)) {
      const replacedPrefix = prefixWithTyped.slice(0, prefixWithTyped.length - pattern.length) + replacement
      return {
        text: replacedPrefix + suffixAfterCursor,
        cursor: replacedPrefix.length,
      }
    }
  }

  const typedChar = nextText[beforeInsertPos]
  const contextBeforeChar = nextText.slice(0, beforeInsertPos)
  if (typedChar === '"') {
    const smart = OPENING_QUOTE_CONTEXT_RE.test(contextBeforeChar) ? '“' : '”'
    return {
      text: contextBeforeChar + smart + suffixAfterCursor,
      cursor: beforeInsertPos + smart.length,
    }
  }
  if (typedChar === '\'') {
    const smart = OPENING_QUOTE_CONTEXT_RE.test(contextBeforeChar) ? '‘' : '’'
    return {
      text: contextBeforeChar + smart + suffixAfterCursor,
      cursor: beforeInsertPos + smart.length,
    }
  }

  return { text: nextText, cursor: cursorAfterEdit }
}
