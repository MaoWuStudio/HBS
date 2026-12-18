// SPDX-License-Identifier: MPL-2.0
const APPROXIMATE_UTF8_BYTES_PER_TOKEN = 4
const CJK_TOKEN_CHAR_PATTERN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/
const WHITESPACE_PATTERN = /\s/u
const CJK_RUN = new RegExp(`${CJK_TOKEN_CHAR_PATTERN.source}+`, 'g')
const WHITESPACE_RUN = /\s+/gu

function utf8BytesForCodePoint(codePoint: number): number {
  if (codePoint <= 0x7f) return 1
  if (codePoint <= 0x7ff) return 2
  if (codePoint >= 0xd800 && codePoint <= 0xdfff) return 3
  if (codePoint <= 0xffff) return 3
  return 4
}

/**
 * Counts UTF-8 bytes without depending on Node or browser encoding APIs.
 * Lone UTF-16 surrogates use the replacement-character cost emitted by UTF-8
 * encoders, so the result is stable for every JavaScript string.
 */
export function estimateUtf8Bytes(value: string): number {
  let bytes = 0
  for (let index = 0; index < value.length;) {
    const codePoint = value.codePointAt(index)!
    bytes += utf8BytesForCodePoint(codePoint)
    index += codePoint > 0xffff ? 2 : 1
  }
  return bytes
}

/** Provider-neutral planning fallback: four UTF-8 bytes per token, following the Codex reference. */
export function estimateUtf8Tokens(value: string | undefined): number {
  return estimateTokensFromUtf8Bytes(estimateUtf8Bytes(value ?? ''))
}

export function estimateTokensFromUtf8Bytes(bytes: number): number {
  return Math.ceil(bytes / APPROXIMATE_UTF8_BYTES_PER_TOKEN)
}

export function estimateTextTokens(value: string | undefined): number {
  if (!value) return 0
  let normalizedLength = value.length
  for (let run = WHITESPACE_RUN.exec(value); run; run = WHITESPACE_RUN.exec(value)) {
    const internal = run.index > 0 && WHITESPACE_RUN.lastIndex < value.length
    normalizedLength -= run[0].length - Number(internal)
  }
  let cjkChars = 0
  for (let run = CJK_RUN.exec(value); run; run = CJK_RUN.exec(value)) {
    cjkChars += run[0].length
  }
  return cjkChars + Math.ceil((normalizedLength - cjkChars) / 4)
}

/**
 * Returns the longest Unicode-scalar-aligned source prefix whose normalized
 * token estimate fits. This mirrors estimateTextTokens in one pass and avoids
 * the former Array.from + repeated slice/join binary-search allocations.
 */
export function sliceTextToEstimatedTokenBudget(value: string, maxTokens: number): string {
  if (!value) return value
  if (maxTokens === Number.POSITIVE_INFINITY) return value
  const budget = Number.isFinite(maxTokens) ? Math.max(0, Math.floor(maxTokens)) : 0
  let cjkChars = 0
  let nonCjkCodeUnits = 0
  let normalizedHasContent = false
  let pendingWhitespace = false
  let acceptedEnd = 0

  for (let index = 0; index < value.length;) {
    const codePoint = value.codePointAt(index)!
    const width = codePoint > 0xffff ? 2 : 1
    const character = value.slice(index, index + width)
    const nextIndex = index + width

    if (WHITESPACE_PATTERN.test(character)) {
      if (normalizedHasContent) pendingWhitespace = true
      acceptedEnd = nextIndex
      index = nextIndex
      continue
    }

    const isCjk = CJK_TOKEN_CHAR_PATTERN.test(character)
    const nextCjkChars = cjkChars + (isCjk ? 1 : 0)
    const nextNonCjkCodeUnits = nonCjkCodeUnits
      + (pendingWhitespace ? 1 : 0)
      + (isCjk ? 0 : width)
    const nextEstimate = Math.max(
      1,
      nextCjkChars + Math.ceil(nextNonCjkCodeUnits / 4),
    )
    if (nextEstimate > budget) break

    cjkChars = nextCjkChars
    nonCjkCodeUnits = nextNonCjkCodeUnits
    normalizedHasContent = true
    pendingWhitespace = false
    acceptedEnd = nextIndex
    index = nextIndex
  }

  return acceptedEnd === value.length ? value : value.slice(0, acceptedEnd)
}
