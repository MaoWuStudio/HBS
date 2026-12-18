// SPDX-License-Identifier: MPL-2.0

export interface BergamotParagraphInput {
  readonly id: string
  readonly text: string
  readonly block?: string
}

export type BergamotParagraphGroup =
  | { readonly kind: 'single'; readonly item: BergamotParagraphInput }
  | { readonly kind: 'block'; readonly items: readonly BergamotParagraphInput[] }

const WHITESPACE_REGEX = /^(\s*)([\s\S]*?)(\s*)$/u
const FULL_WIDTH_QUOTE_REGEX = /([。！？])“/gu
const CJK_FULL_WIDTH_PREFIXES = ['zh', 'ja', 'ko']

export function escapeBergamotHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

export function unescapeBergamotHtml(raw: string): string {
  return raw
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&apos;', "'")
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&')
}

export function prepareBergamotPlainText(sourceLanguage: string, rawText: string): {
  readonly whitespaceBefore: string
  readonly whitespaceAfter: string
  readonly cleanedText: string
} {
  const match = WHITESPACE_REGEX.exec(rawText)
  const whitespaceBefore = match?.[1] ?? ''
  let cleanedText = (match?.[2] ?? rawText).replaceAll('\u00AD', '')
  const whitespaceAfter = match?.[3] ?? ''
  if (CJK_FULL_WIDTH_PREFIXES.some((prefix) => sourceLanguage.toLowerCase().startsWith(prefix))) {
    cleanedText = cleanedText.replaceAll(FULL_WIDTH_QUOTE_REGEX, '$1 “')
  }
  return { whitespaceBefore, whitespaceAfter, cleanedText }
}

export function groupParagraphsByBlock(paragraphs: readonly BergamotParagraphInput[]): BergamotParagraphGroup[] {
  const groups: BergamotParagraphGroup[] = []
  let index = 0
  while (index < paragraphs.length) {
    const current = paragraphs[index]
    if (!current.block) {
      groups.push({ kind: 'single', item: current })
      index += 1
      continue
    }
    const blockItems: BergamotParagraphInput[] = [current]
    let next = index + 1
    while (next < paragraphs.length && paragraphs[next].block === current.block) {
      blockItems.push(paragraphs[next])
      next += 1
    }
    if (blockItems.length === 1) {
      groups.push({ kind: 'single', item: current })
    } else {
      groups.push({ kind: 'block', items: blockItems })
    }
    index = next
  }
  return groups
}

export function blockAnchorIndices(items: readonly BergamotParagraphInput[]): number[] {
  const indices = items.map((_, i) => i).filter(i => items[i].text.trim())
  if (items.length === 2) return indices.sort((a, b) => items[a].text.trim().length - items[b].text.trim().length).slice(0, 1)
  return indices.filter(i => i > 0 && i < items.length - 1)
}

export function encodeBlockSegmentsToHtml(
  sourceLanguage: string,
  items: readonly BergamotParagraphInput[],
): string {
  const anchors = new Set(blockAnchorIndices(items))
  const joined = items.map((item, idx) => {
    const { cleanedText, whitespaceBefore, whitespaceAfter } = prepareBergamotPlainText(sourceLanguage, item.text)
    const escaped = escapeBergamotHtml(cleanedText)
    // Only tag anchor content. Unwrapped context and spaces remain part of the sentence.
    const content = anchors.has(idx) ? '<span data-seg="' + idx + '">' + escaped + '</span>' : escaped
    return whitespaceBefore + content + whitespaceAfter
  }).join('')
  if (CJK_FULL_WIDTH_PREFIXES.some((prefix) => sourceLanguage.toLowerCase().startsWith(prefix))) {
    return joined.replaceAll(FULL_WIDTH_QUOTE_REGEX, '$1 “')
  }
  return joined
}

function joinSegmentFragment(existing: string, addition: string): string {
  if (!existing) return addition
  if (!addition) return existing
  if (/\s$/u.test(existing) || /^\s/u.test(addition)) {
    return existing + addition
  }
  if (/[A-Za-z0-9]$/u.test(existing) && /^[A-Za-z0-9]/u.test(addition)) {
    return `${existing} ${addition}`
  }
  return existing + addition
}

export interface DecodedBlockResult {
  readonly segments: string[]
  readonly fullPlainText: string
  readonly missingNonEmptyIndices: number[]
}

const SPAN_TOKEN_REGEX = /<span\s+data-seg=["']?(\d+)["']?[^>]*>([\s\S]*?)<\/span>/giu

export function decodeBlockHtmlSegments(
  translatedHtml: string,
  items: readonly BergamotParagraphInput[],
): DecodedBlockResult {
  const count = items.length
  const buckets = Array.from({ length: count }, () => '')
  const stripMarkupTags = (fragment: string): string => {
    let out = ''
    let cursor = 0
    while (cursor < fragment.length) {
      const open = fragment.indexOf('<', cursor)
      if (open === -1) {
        out += fragment.slice(cursor)
        break
      }
      const close = fragment.indexOf('>', open + 1)
      if (close === -1) {
        out += fragment.slice(cursor)
        break
      }
      out += fragment.slice(cursor, open)
      cursor = close + 1
    }
    return out
  }
  let fullPlainText = ''
  let currentSeg = 0
  let lastIndex = 0
  let pendingSeparator = ''

  SPAN_TOKEN_REGEX.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = SPAN_TOKEN_REGEX.exec(translatedHtml)) !== null) {
    const rawBetween = unescapeBergamotHtml(stripMarkupTags(translatedHtml.slice(lastIndex, match.index)))
    if (rawBetween) {
      fullPlainText += rawBetween
      if (rawBetween.trim()) {
        buckets[currentSeg] = joinSegmentFragment(buckets[currentSeg], pendingSeparator + rawBetween)
        pendingSeparator = ''
      } else {
        pendingSeparator += rawBetween
      }
    }

    const segIndex = Number.parseInt(match[1], 10)
    const innerText = unescapeBergamotHtml(stripMarkupTags(match[2]))
    lastIndex = SPAN_TOKEN_REGEX.lastIndex

    if (!innerText) {
      // A self-contained empty span can still mark the start of unwrapped CJK text.
      if (segIndex >= currentSeg && segIndex < count) currentSeg = segIndex
      continue
    }
    fullPlainText += innerText

    let targetBucket = currentSeg
    if (Number.isInteger(segIndex) && segIndex >= 0 && segIndex < count) {
      if (segIndex >= currentSeg) {
        currentSeg = segIndex
        targetBucket = segIndex
      } else if (currentSeg + 1 < count) {
        // Reordered trailing words after an inline anchor belong to the following text node in DOM order.
        currentSeg += 1
        targetBucket = currentSeg
      } else {
        targetBucket = currentSeg
      }
    }

    buckets[targetBucket] = joinSegmentFragment(
      buckets[targetBucket],
      buckets[targetBucket] ? pendingSeparator + innerText : innerText,
    )
    pendingSeparator = ''
  }

  const trailing = unescapeBergamotHtml(stripMarkupTags(translatedHtml.slice(lastIndex)))
  if (trailing) {
    fullPlainText += trailing
    if (trailing.trim()) {
      const last = Math.min(count - 1, currentSeg + 1)
      buckets[last] = joinSegmentFragment(buckets[last], pendingSeparator + trailing)
    }
  }

  const missingNonEmptyIndices: number[] = []
  for (let i = 0; i < count; i += 1) {
    if (items[i].text.trim() && !buckets[i].trim()) {
      missingNonEmptyIndices.push(i)
    }
  }

  return {
    segments: buckets,
    fullPlainText: fullPlainText.trim(),
    missingNonEmptyIndices,
  }
}

function stripWrappingPunctuation(value: string): string {
  return value.trim().replace(/^[\s"'“”‘’《》「」『』【】()（）.,!?;:，。！？；：]+|[\s"'“”‘’《》「」『』【】()（）.,!?;:，。！？；：]+$/gu, '')
}

/**
 * When CJK SentencePiece collapses adjacent `<span>` boundaries into a single outer span,
 * recover interior inline element boundaries by locating translated anchor phrases monotonically
 * within the natural whole-sentence translation. Returns `null` if monotonic splitting cannot
 * keep every non-empty input segment populated.
 */
export function recoverBlockSegmentsByAnchorSubstring(
  fullSentenceTranslation: string,
  items: readonly BergamotParagraphInput[],
  individualTranslations: readonly string[],
): string[] | null {
  if (!fullSentenceTranslation.trim() || items.length < 2 || items.length !== individualTranslations.length) {
    return null
  }

  // Single-anchor or multi-anchor monotonic partitioning over `fullSentenceTranslation`:
  // Treat odd-indexed (or interior `1..N-2`, plus `0` or `N-1` when needed) segments as anchors.
  const count = items.length
  const boundaries: Array<{ start: number; end: number } | null> = Array.from({ length: count }, () => null)

  let cursor = 0
  // Locate interior segments 1..count-2 first (typically `<a>`, `<strong>`, etc. inside a sentence).
  for (let i = 1; i < count - 1; i += 1) {
    if (!items[i].text.trim()) continue
    const rawCandidate = individualTranslations[i]?.trim() ?? ''
    const strippedCandidate = stripWrappingPunctuation(rawCandidate)
    const candidates = [rawCandidate, strippedCandidate].filter((c) => c.length > 0)
    let matched: { start: number; end: number } | null = null
    for (const needle of candidates) {
      const idx = fullSentenceTranslation.indexOf(needle, cursor)
      if (idx !== -1) {
        matched = { start: idx, end: idx + needle.length }
        break
      }
    }
    if (!matched) return null
    boundaries[i] = matched
    cursor = matched.end
  }

  // Handle 2-segment blocks (e.g. `<a>Title</a>: description` or `Label: <a>Link</a>`)
  if (count === 2) {
    const first = stripWrappingPunctuation(individualTranslations[0] ?? '')
    const second = stripWrappingPunctuation(individualTranslations[1] ?? '')
    if (first && fullSentenceTranslation.startsWith(first)) {
      const rest = fullSentenceTranslation.slice(first.length)
      if (rest.trim() || !items[1].text.trim()) return [first, rest]
    }
    if (second && fullSentenceTranslation.endsWith(second)) {
      const prefix = fullSentenceTranslation.slice(0, fullSentenceTranslation.length - second.length)
      if (prefix.trim() || !items[0].text.trim()) return [prefix, second]
    }
    if (first) {
      const idx = fullSentenceTranslation.indexOf(first)
      if (idx >= 0 && idx + first.length < fullSentenceTranslation.length) {
        return [fullSentenceTranslation.slice(0, idx + first.length), fullSentenceTranslation.slice(idx + first.length)]
      }
    }
    if (second) {
      const idx = fullSentenceTranslation.indexOf(second)
      if (idx > 0) {
        return [fullSentenceTranslation.slice(0, idx), fullSentenceTranslation.slice(idx)]
      }
    }
    return null
  }

  // Reconstruct all segments 0..count-1 from interior anchor spans
  const result = Array.from({ length: count }, () => '')
  let prevEnd = 0
  for (let i = 1; i < count - 1; i += 1) {
    const span = boundaries[i]
    if (!span) continue
    // Assign the gap before `i` to the nearest preceding non-anchor slot (`i - 1` if it isn't already an anchor).
    if (boundaries[i - 1] === null) {
      result[i - 1] = fullSentenceTranslation.slice(prevEnd, span.start)
    } else if (span.start > prevEnd) {
      result[i - 1] += fullSentenceTranslation.slice(prevEnd, span.start)
    }
    result[i] = fullSentenceTranslation.slice(span.start, span.end)
    prevEnd = span.end
  }
  result[count - 1] = fullSentenceTranslation.slice(prevEnd)

  for (let i = 0; i < count; i += 1) {
    if (items[i].text.trim() && !result[i].trim()) {
      return null
    }
  }
  return result
}

/** Partition a contextual translation when its inflected anchor has no literal match.
 * Keep grapheme clusters intact and preserve the whole translated sentence in DOM order. */
export function partitionUnalignedText(fullText: string, items: readonly BergamotParagraphInput[]): string[] {
  const units = Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(fullText), part => part.segment)
  const weights = items.map(item => item.text.trim().length)
  const total = weights.reduce((sum, n) => sum + n, 0)
  let end = 0, cumulative = 0, remaining = weights.filter(Boolean).length
  return weights.map(weight => {
    if (!weight) return ''
    remaining--
    cumulative += weight
    const start = end
    const available = units.length - start
    end = Math.min(units.length, Math.max(start + Number(available > remaining), Math.min(units.length - remaining, Math.round(units.length * cumulative / total))))
    return units.slice(start, end).join('')
  })
}
