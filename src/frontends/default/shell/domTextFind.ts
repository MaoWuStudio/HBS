// SPDX-License-Identifier: MPL-2.0
import { compileSafeRegex } from '@shared/regex'

export interface FindMatchOptions {
  readonly matchCase: boolean
  readonly wholeWord: boolean
  readonly useRegex: boolean
}

export interface SearchableTextSegment {
  readonly node: Text
  readonly start: number
  readonly end: number
}

export interface SearchableTextBlock {
  readonly text: string
  readonly segments: readonly SearchableTextSegment[]
}

export interface FindMatchResult {
  readonly ranges: readonly Range[]
  readonly regexError: boolean
}

export const FIND_MATCHES_HIGHLIGHT_NAME = 'hbs-find-matches'
export const FIND_ACTIVE_HIGHLIGHT_NAME = 'hbs-find-active'

const REJECTED_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'SVG',
  'TEXTAREA',
  'INPUT',
  'SELECT',
  'TEMPLATE',
])

const BLOCK_BOUNDARY_TAGS = new Set([
  'DIV',
  'P',
  'LI',
  'UL',
  'OL',
  'TR',
  'TD',
  'TH',
  'TABLE',
  'PRE',
  'BLOCKQUOTE',
  'H1',
  'H2',
  'H3',
  'H4',
  'H5',
  'H6',
  'SECTION',
  'ARTICLE',
  'ASIDE',
  'HEADER',
  'FOOTER',
  'NAV',
  'MAIN',
  'SUMMARY',
  'DETAILS',
  'DT',
  'DD',
  'FIGCAPTION',
  'HR',
])

const WORD_CHAR_RE = /[\p{L}\p{N}_]/u

type HighlightRegistryLike = {
  set: (name: string, highlight: unknown) => void
  delete: (name: string) => boolean
}

type HighlightConstructorLike = new (...ranges: AbstractRange[]) => { priority: number }

function getHighlightRegistry(): { registry: HighlightRegistryLike; HighlightCtor: HighlightConstructorLike } | null {
  if (typeof CSS === 'undefined' || !('highlights' in CSS)) return null
  const registry = (CSS as unknown as { highlights?: HighlightRegistryLike }).highlights
  const HighlightCtor = (globalThis as unknown as { Highlight?: HighlightConstructorLike }).Highlight
  if (!registry || typeof HighlightCtor !== 'function') return null
  return { registry, HighlightCtor }
}

export function supportsCssCustomHighlights(): boolean {
  return getHighlightRegistry() !== null
}

function isRejectedElement(element: HTMLElement): boolean {
  if (REJECTED_TAGS.has(element.tagName)) return true
  if (element.hidden || element.hasAttribute('inert')) return true
  if (element.getAttribute('aria-hidden') === 'true') return true
  if (
    element.hasAttribute('data-hbs-find-ignore')
    || element.hasAttribute('data-hbs-bar')
    || element.hasAttribute('data-anchored-popup')
    || element.classList.contains('hbs-sr-only')
    || element.classList.contains('hbs-sidebar-sr')
    || element.getAttribute('role') === 'tooltip'
  ) {
    return true
  }
  if (element.style.display === 'none' || element.style.visibility === 'hidden') {
    return true
  }
  const parentDetails = element.parentElement
  if (parentDetails instanceof HTMLDetailsElement && !parentDetails.open && element.tagName !== 'SUMMARY') {
    return true
  }
  return false
}

function nearestBlockContainer(node: Node, root: HTMLElement): Element {
  let current: HTMLElement | null = node.parentElement
  while (current && current !== root) {
    if (BLOCK_BOUNDARY_TAGS.has(current.tagName)) return current
    current = current.parentElement
  }
  return root
}

/**
 * Collects visible text nodes using TreeWalker without mutating the DOM, grouping
 * adjacent inline text nodes per block container so phrases spanning inline tags
 * or syntax-highlighted code spans match seamlessly while endpoints stay on Text nodes.
 */
export function collectSearchableBlocks(root: HTMLElement): SearchableTextBlock[] {
  const blocks: Array<{ owner: Element; breakEpoch: number; parts: string[]; length: number; segments: SearchableTextSegment[] }> = []
  let breakEpoch = 0

  const walker = document.createTreeWalker(
    root,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (node.nodeType === Node.ELEMENT_NODE) {
          const element = node as HTMLElement
          if (isRejectedElement(element)) return NodeFilter.FILTER_REJECT
          return NodeFilter.FILTER_ACCEPT
        }
        return NodeFilter.FILTER_ACCEPT
      },
    },
  )

  for (let current = walker.nextNode(); current; current = walker.nextNode()) {
    if (current.nodeType === Node.ELEMENT_NODE) {
      const tag = (current as Element).tagName
      if (tag === 'BR' || BLOCK_BOUNDARY_TAGS.has(tag)) {
        breakEpoch += 1
      }
      continue
    }
    const textNode = current as Text
    const value = textNode.nodeValue ?? ''
    if (!value) continue

    const owner = nearestBlockContainer(textNode, root)
    const last = blocks.at(-1)
    if (last && last.owner === owner && last.breakEpoch === breakEpoch) {
      const start = last.length
      const end = start + value.length
      last.parts.push(value)
      last.length = end
      last.segments.push({ node: textNode, start, end })
    } else {
      blocks.push({
        owner,
        breakEpoch,
        parts: [value],
        length: value.length,
        segments: [{ node: textNode, start: 0, end: value.length }],
      })
    }
  }

  return blocks.map((entry) => ({
    text: entry.parts.length === 1 ? entry.parts[0]! : entry.parts.join(''),
    segments: entry.segments,
  }))
}

function escapeRegexLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function isWholeWordBoundary(text: string, start: number, end: number): boolean {
  if (end <= start) return false
  const matched = text.slice(start, end)
  const chars = Array.from(matched)
  const first = chars[0] ?? ''
  const last = chars.at(-1) ?? ''

  if (WORD_CHAR_RE.test(first) && start > 0) {
    const prev = Array.from(text.slice(Math.max(0, start - 2), start)).at(-1) ?? ''
    if (WORD_CHAR_RE.test(prev)) return false
  }
  if (WORD_CHAR_RE.test(last) && end < text.length) {
    const next = Array.from(text.slice(end, Math.min(text.length, end + 2)))[0] ?? ''
    if (WORD_CHAR_RE.test(next)) return false
  }
  return true
}

function locateSegmentIndex(segments: readonly SearchableTextSegment[], offset: number, forEnd: boolean): number {
  let low = 0
  let high = segments.length - 1
  while (low <= high) {
    const mid = (low + high) >>> 1
    const seg = segments[mid]!
    if (forEnd ? offset <= seg.start : offset < seg.start) {
      high = mid - 1
    } else if (forEnd ? offset > seg.end : offset >= seg.end) {
      low = mid + 1
    } else {
      return mid
    }
  }
  return Math.max(0, Math.min(segments.length - 1, low))
}

function createTextRange(segments: readonly SearchableTextSegment[], start: number, end: number): Range | null {
  if (segments.length === 0 || end <= start) return null
  const startSeg = segments[locateSegmentIndex(segments, start, false)]
  const endSeg = segments[locateSegmentIndex(segments, end, true)]
  if (!startSeg || !endSeg || !startSeg.node.isConnected || !endSeg.node.isConnected) return null

  const range = new Range()
  range.setStart(startSeg.node, Math.max(0, Math.min(startSeg.node.length, start - startSeg.start)))
  range.setEnd(endSeg.node, Math.max(0, Math.min(endSeg.node.length, end - endSeg.start)))
  return range
}

export function findMatchesInBlocks(
  blocks: readonly SearchableTextBlock[],
  query: string,
  options: FindMatchOptions,
): FindMatchResult {
  if (!query) return { ranges: [], regexError: false }

  const pattern = options.useRegex ? query : escapeRegexLiteral(query)
  const flags = options.matchCase ? 'gu' : 'giu'
  const compiled = compileSafeRegex(pattern, {
    defaultFlags: flags,
    forceFlags: flags,
    parseSlashLiteral: false,
    allowLegacyEscapeFallback: true,
  })
  if (!compiled.ok) {
    return { ranges: [], regexError: true }
  }
  const regex = compiled.regex

  const ranges: Range[] = []
  for (const block of blocks) {
    const { text, segments } = block
    if (!text) continue
    regex.lastIndex = 0
    while (regex.lastIndex <= text.length) {
      const match = regex.exec(text)
      if (!match) break
      const start = match.index
      const matchLength = match[0].length
      if (matchLength === 0) {
        if (start >= text.length) break
        const codePoint = text.codePointAt(start) ?? 0
        regex.lastIndex = start + (codePoint > 0xffff ? 2 : 1)
        continue
      }
      const end = start + matchLength
      if (options.wholeWord && !isWholeWordBoundary(text, start, end)) {
        const codePoint = text.codePointAt(start) ?? 0
        regex.lastIndex = start + (codePoint > 0xffff ? 2 : 1)
        continue
      }
      const range = createTextRange(segments, start, end)
      if (range) ranges.push(range)
    }
  }

  return { ranges, regexError: false }
}

export function clearFindHighlights(): void {
  const support = getHighlightRegistry()
  if (!support) return
  support.registry.delete(FIND_MATCHES_HIGHLIGHT_NAME)
  support.registry.delete(FIND_ACTIVE_HIGHLIGHT_NAME)
}

export function applyFindHighlights(ranges: readonly Range[], activeIndex: number): void {
  const support = getHighlightRegistry()
  if (!support) return
  support.registry.delete(FIND_MATCHES_HIGHLIGHT_NAME)
  support.registry.delete(FIND_ACTIVE_HIGHLIGHT_NAME)
  if (ranges.length === 0) return

  const allHighlight = new support.HighlightCtor(...ranges)
  allHighlight.priority = 1
  support.registry.set(FIND_MATCHES_HIGHLIGHT_NAME, allHighlight)

  const activeRange = ranges[activeIndex]
  if (activeRange) {
    const activeHighlight = new support.HighlightCtor(activeRange)
    activeHighlight.priority = 2
    support.registry.set(FIND_ACTIVE_HIGHLIGHT_NAME, activeHighlight)
  }
}

function readRangeRect(range: Range): DOMRect | null {
  if (typeof range.getBoundingClientRect === 'function') {
    const rect = range.getBoundingClientRect()
    if (rect.width > 0 || rect.height > 0) return rect
  }
  const element = range.startContainer instanceof Element
    ? range.startContainer
    : range.startContainer.parentElement
  if (element) {
    const rect = element.getBoundingClientRect()
    if (rect.width > 0 || rect.height > 0) return rect
  }
  return null
}

export function pickNearestMatchIndex(ranges: readonly Range[], container: HTMLElement | null): number {
  if (ranges.length === 0) return -1
  if (!container) return 0
  const containerRect = container.getBoundingClientRect()
  if (containerRect.height <= 0) return 0
  const threshold = containerRect.top - 2
  for (let i = 0; i < ranges.length; i += 1) {
    const rect = readRangeRect(ranges[i]!)
    if (rect && rect.bottom >= threshold) return i
  }
  return 0
}

export function scrollRangeIntoContainerView(range: Range, container: HTMLElement | null): void {
  const anchorElement: HTMLElement | null = range.startContainer instanceof HTMLElement
    ? range.startContainer
    : range.startContainer.parentElement
  if (!container) {
    anchorElement?.scrollIntoView?.({ block: 'center', inline: 'nearest' })
    return
  }

  // First ensure any nested scrollable box inside container (e.g. code block or thinking fold) reveals the match.
  let parent: HTMLElement | null = anchorElement
  while (parent && parent !== container) {
    if (parent.scrollHeight > parent.clientHeight + 2 || parent.scrollWidth > parent.clientWidth + 2) {
      const innerRect = readRangeRect(range)
      const boxRect = parent.getBoundingClientRect()
      if (innerRect && boxRect.height > 0) {
        if (innerRect.top < boxRect.top + 12 || innerRect.bottom > boxRect.bottom - 12) {
          parent.scrollTop += innerRect.top - boxRect.top - boxRect.height / 2 + innerRect.height / 2
        }
        if (innerRect.left < boxRect.left + 12 || innerRect.right > boxRect.right - 12) {
          parent.scrollLeft += innerRect.left - boxRect.left - Math.min(80, boxRect.width / 4)
        }
      }
    }
    parent = parent.parentElement
  }

  const containerRect = container.getBoundingClientRect()
  const targetRect = readRangeRect(range)
  if (!targetRect || containerRect.height <= 0) {
    anchorElement?.scrollIntoView?.({ block: 'center', inline: 'nearest' })
    return
  }

  const margin = Math.min(36, containerRect.height * 0.15)
  if (targetRect.top < containerRect.top + margin || targetRect.bottom > containerRect.bottom - margin) {
    const desiredOffset = targetRect.top - containerRect.top + container.scrollTop - containerRect.height * 0.35
    container.scrollTop = Math.max(0, Math.min(desiredOffset, container.scrollHeight - container.clientHeight))
  }
}

export function readSelectedSingleLineTextWithin(container: HTMLElement | null): string {
  if (!container || typeof window === 'undefined' || typeof window.getSelection !== 'function') return ''
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) return ''
  const anchor = selection.anchorNode
  const focus = selection.focusNode
  if (!anchor || !focus || !container.contains(anchor) || !container.contains(focus)) return ''
  const raw = selection.toString().trim()
  if (!raw || raw.length > 200 || /[\r\n]/u.test(raw)) return ''
  return raw
}
