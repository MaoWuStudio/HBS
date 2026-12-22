// SPDX-License-Identifier: MPL-2.0
import { readWebCitationsForContent, webCitationContentFingerprint, type ProviderWebCitations } from '@shared/providers/providerWebCitations'

/** Map an existing presentation slice only when its position is unambiguous. */
export function projectWebCitationsToText(value: unknown, fullContent: string, text: string): ProviderWebCitations | undefined {
  const citations = readWebCitationsForContent(value, fullContent)
  if (!citations || !text) return undefined
  const start = fullContent.indexOf(text)
  if (start < 0 || fullContent.indexOf(text, start + 1) >= 0) return undefined
  const selected = citations.citations.filter((citation) => citation.offset > start && citation.offset <= start + text.length)
    .map((citation) => ({ ...citation, offset: citation.offset - start }))
  return selected.length ? { schemaVersion: 1, contentLength: text.length, contentFingerprint: webCitationContentFingerprint(text), citations: selected } : undefined
}

/** Keep raw replay text intact. Only remove complete native search markers,
 * never arbitrary private-use characters, and anchor links in the new text. */
export function visibleCitationText(text: string, citations?: ProviderWebCitations) {
  if (!text.includes('\uE200cite')) return { text, citations }
  const spans: { start: number; end: number }[] = []
  const visible = text.replace(/\uE200cite(?:\uE202turn\d+(?:search|view|news)\d+)+\uE201/gu, (marker: string, start: number) => {
    spans.push({ start, end: start + marker.length })
    return ''
  })
  if (!spans.length) return { text, citations }
  const admitted = readWebCitationsForContent(citations, text)
  return { text: visible, citations: admitted && {
    ...admitted, contentLength: visible.length, contentFingerprint: webCitationContentFingerprint(visible),
    citations: admitted.citations.map(citation => ({
      ...citation,
      offset: citation.offset - spans.reduce((sum, span) => sum + Math.max(0, Math.min(span.end, citation.offset) - span.start), 0),
    })),
  } }
}

interface CitationNode {
  type: string
  tagName?: string
  value?: string
  properties?: Record<string, unknown>
  children?: CitationNode[]
  position?: { start: { offset?: number }; end: { offset?: number } }
}

/** Only this transformer creates the citation span; Markdown links are never promoted. */
export function rehypeProviderWebCitations(options: { text: string; citations: ProviderWebCitations }) {
  return (tree: CitationNode) => {
    const admitted = readWebCitationsForContent(options.citations, options.text)
    if (!admitted) return
    const sources = admitted.citations.map((citation, citationIndex) => ({ ...citation, citationIndex }))
      // Legacy source-only 0/0 annotations have no preceding text to cite.
      .filter(citation => citation.offset > 0)
      .sort((left, right) => left.offset - right.offset)
    const insert = (node: CitationNode, offset: number, citation: CitationNode): boolean => {
      if (!node.children || node.tagName === 'pre' || node.tagName === 'code') return false
      for (let index = 0; index < node.children.length; index += 1) {
        const child = node.children[index]
        const start = child.position?.start.offset
        const end = child.position?.end.offset
        if (start === undefined || end === undefined || offset < start || offset > end) continue
        if (child.type === 'text' && typeof child.value === 'string' && options.text.slice(start, end) === child.value) {
          const split = offset - start
          const left: CitationNode = { ...child, value: child.value.slice(0, split), position: { start: { offset: start }, end: { offset } } }
          const right: CitationNode = { ...child, value: child.value.slice(split), position: { start: { offset }, end: { offset: end } } }
          node.children.splice(index, 1, ...(left.value ? [left] : []), citation, ...(right.value ? [right] : []))
          return true
        }
        if (insert(child, offset, citation)) return true
        if (offset === end && child.tagName !== 'pre' && child.tagName !== 'code') {
          if (child.children && ['p', 'li', 'td', 'th', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'].includes(child.tagName ?? '')) child.children.push(citation)
          else node.children.splice(index + 1, 0, citation)
          return true
        }
      }
      return false
    }
    for (const citation of sources) {
      let offset = citation.offset
      while (offset > 0 && /\s/u.test(options.text[offset - 1])) offset -= 1
      insert(tree, offset, { type: 'element', tagName: 'span', properties: { dataHbsSourceCitation: String(citation.citationIndex) }, children: [] })
    }
  }
}
