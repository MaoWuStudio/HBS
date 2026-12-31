// SPDX-License-Identifier: MPL-2.0
import type { ProviderWebCitation, ProviderWebCitations } from '@shared/providers/providerWebCitations'
import { webCitationContentFingerprint } from '@shared/providers/providerWebCitations'
import { projectWebSource, projectWebSources, type WebSource } from '@shared/runtime/readback/webSources'

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function envelope(content: string, citations: ProviderWebCitation[]): ProviderWebCitations {
  return { schemaVersion: 1, contentLength: content.length, contentFingerprint: webCitationContentFingerprint(content), citations }
}

/** Anthropic citations belong to their actual text block, never inferred links. */
export function projectAnthropicWebCitations(blocks: unknown, expectedContent: string): ProviderWebCitations {
  let content = ''
  const citations: ProviderWebCitation[] = []
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') continue
    content += block.text
    for (const citation of Array.isArray(block.citations) ? block.citations : []) {
      if (!isRecord(citation) || (citation.type !== 'web_search_result_location' && citation.type !== 'search_result_location')) continue
      const source = projectWebSource({ url: citation.type === 'search_result_location' ? citation.source : citation.url, title: citation.title, snippet: citation.cited_text })
      if (source) citations.push({ offset: content.length, source })
    }
  }
  return envelope(expectedContent, content === expectedContent ? citations : [])
}

/** Responses indices count Unicode code points in each output_text part.
 * Renderer anchors count UTF-16 units across the whole answer. */
export function projectResponsesWebCitations(
  outputItems: unknown,
  expectedContent: string,
  offsetUnit: 'utf16' | 'unicode_code_points' = 'unicode_code_points',
): ProviderWebCitations {
  let content = ''
  const citations: ProviderWebCitation[] = []
  for (const item of Array.isArray(outputItems) ? outputItems : []) {
    if (!isRecord(item) || item.type !== 'message' || !Array.isArray(item.content)) continue
    for (const block of item.content) {
      if (!isRecord(block)) continue
      if (block.type === 'refusal' && typeof block.refusal === 'string') { content += block.refusal; continue }
      if (block.type !== 'output_text' || typeof block.text !== 'string') continue
      const base = content.length
      content += block.text
      if (!Array.isArray(block.annotations) || !block.annotations.length) continue
      const boundaries = offsetUnit === 'unicode_code_points' ? [0] : undefined
      if (boundaries) {
        let end = 0
        for (const point of block.text) boundaries.push(end += point.length)
      }
      const indexLength = boundaries ? boundaries.length - 1 : block.text.length
      for (const citation of block.annotations) {
        if (!isRecord(citation) || citation.type !== 'url_citation' || !Number.isSafeInteger(citation.start_index) || !Number.isSafeInteger(citation.end_index)
          || Number(citation.start_index) < 0 || Number(citation.end_index) <= Number(citation.start_index) || Number(citation.end_index) > indexLength) continue
        const source = projectWebSource(citation)
        const end = boundaries ? boundaries[Number(citation.end_index)]! : Number(citation.end_index)
        if (source) citations.push({ offset: base + end, source })
      }
    }
  }
  return envelope(expectedContent, content === expectedContent ? citations : [])
}

/** Consulted sources have no implied anchor in the answer text. */
export function projectResponsesVisitedSources(outputItems: unknown, reportedSources?: unknown): WebSource[] {
  const sources: unknown[] = Array.isArray(reportedSources)
    ? reportedSources.map((source) => typeof source === 'string' ? { url: source } : source) : []
  for (const item of Array.isArray(outputItems) ? outputItems : []) {
    if (!isRecord(item)) continue
    if (item.type === 'web_search_call' && isRecord(item.page)) sources.push(item.page)
    if (item.type === 'web_search_call' && isRecord(item.action) && Array.isArray(item.action.sources)) {
      sources.push(...item.action.sources)
    }
    if (item.type !== 'message' || !Array.isArray(item.content)) continue
    for (const block of item.content) {
      if (!isRecord(block) || block.type !== 'output_text' || !Array.isArray(block.annotations)) continue
      sources.push(...block.annotations.filter((annotation) => isRecord(annotation) && annotation.type === 'url_citation'))
    }
  }
  return projectWebSources(sources)
}

function resolveGroundingChunkSource(chunk: unknown): WebSource | undefined {
  if (!isRecord(chunk)) return undefined
  const web = isRecord(chunk.web) ? chunk.web : undefined
  if (web) {
    return projectWebSource({
      url: typeof web.uri === 'string' ? web.uri : web.url,
      title: web.title,
    })
  }
  const retrieved = isRecord(chunk.retrievedContext) ? chunk.retrievedContext : undefined
  if (retrieved) {
    return projectWebSource({
      url: typeof retrieved.uri === 'string' ? retrieved.uri : retrieved.url,
      title: retrieved.title,
      snippet: retrieved.text,
    })
  }
  return undefined
}

/** Gemini grounding supports use UTF-8 byte offsets within each candidate part's text. */
export function projectGoogleWebCitations(
  groundingMetadata: unknown,
  contentParts: unknown,
  expectedContent: string,
  googleSearchSuggestions?: readonly string[],
): ProviderWebCitations {
  const parts: Array<{ isText: boolean; text: string; utf16Base: number; utf8Length: number }> = []
  let content = ''
  for (const part of Array.isArray(contentParts) ? contentParts : []) {
    if (!isRecord(part)) continue
    if (part.thought !== true && typeof part.text === 'string') {
      const utf16Base = content.length
      content += part.text
      parts.push({ isText: true, text: part.text, utf16Base, utf8Length: Buffer.byteLength(part.text, 'utf8') })
    } else {
      parts.push({ isText: false, text: '', utf16Base: content.length, utf8Length: 0 })
    }
  }
  if (content !== expectedContent || !isRecord(groundingMetadata)) {
    return envelope(expectedContent, [])
  }
  const chunks = Array.isArray(groundingMetadata.groundingChunks)
    ? groundingMetadata.groundingChunks.map((chunk) => resolveGroundingChunkSource(chunk))
    : []
  const citations: ProviderWebCitation[] = []
  for (const support of Array.isArray(groundingMetadata.groundingSupports) ? groundingMetadata.groundingSupports : []) {
    if (!isRecord(support) || !isRecord(support.segment) || !Array.isArray(support.groundingChunkIndices)) continue
    const rawPartIndex = support.segment.partIndex
    const rawStartIndex = support.segment.startIndex
    const startIndex = rawStartIndex === undefined ? 0 : rawStartIndex
    const endIndex = support.segment.endIndex
    const textParts = parts.filter((candidate) => candidate.isText)
    let part: (typeof parts)[number] | undefined
    if (rawPartIndex === undefined) {
      part = textParts[0]
    } else if (Number.isSafeInteger(rawPartIndex) && Number(rawPartIndex) >= 0) {
      const indexed = Number(rawPartIndex) < parts.length ? parts[Number(rawPartIndex)] : undefined
      if (indexed?.isText) {
        part = indexed
      } else if (textParts.length === 1) {
        const segmentText = typeof support.segment.text === 'string' ? support.segment.text : undefined
        if (segmentText !== undefined) {
          if (
            Number.isSafeInteger(startIndex)
            && Number.isSafeInteger(endIndex)
            && Number(startIndex) >= 0
            && Number(endIndex) > Number(startIndex)
            && Number(endIndex) <= textParts[0]!.utf8Length
          ) {
            const slice = Buffer.from(textParts[0]!.text, 'utf8').subarray(Number(startIndex), Number(endIndex)).toString('utf8')
            if (slice === segmentText) part = textParts[0]
          }
        } else if (Number(rawPartIndex) === 0) {
          part = textParts[0]
        }
      }
    }
    if (!part) continue
    if (!Number.isSafeInteger(startIndex) || !Number.isSafeInteger(endIndex)
      || Number(startIndex) < 0 || Number(endIndex) <= Number(startIndex) || Number(endIndex) > part.utf8Length) {
      continue
    }
    const utf16End = Buffer.from(part.text, 'utf8').subarray(0, Number(endIndex)).toString('utf8').length
    const offset = part.utf16Base + utf16End
    for (const chunkIndex of support.groundingChunkIndices) {
      if (!Number.isSafeInteger(chunkIndex) || Number(chunkIndex) < 0 || Number(chunkIndex) >= chunks.length) continue
      const source = chunks[Number(chunkIndex)]
      if (source) citations.push({ offset, source })
    }
  }
  const result = envelope(expectedContent, citations)
  return googleSearchSuggestions?.length ? { ...result, googleSearchSuggestions } : result
}

export function projectGoogleVisitedSources(groundingMetadata: unknown): WebSource[] {
  if (!isRecord(groundingMetadata) || !Array.isArray(groundingMetadata.groundingChunks)) return []
  const sources: unknown[] = []
  for (const chunk of groundingMetadata.groundingChunks) {
    if (!isRecord(chunk)) continue
    if (isRecord(chunk.web)) {
      sources.push({
        url: typeof chunk.web.uri === 'string' ? chunk.web.uri : chunk.web.url,
        title: chunk.web.title,
      })
    } else if (isRecord(chunk.retrievedContext)) {
      sources.push({
        url: typeof chunk.retrievedContext.uri === 'string' ? chunk.retrievedContext.uri : chunk.retrievedContext.url,
        title: chunk.retrievedContext.title,
        snippet: chunk.retrievedContext.text,
      })
    }
  }
  return projectWebSources(sources)
}

/** DeepSeek Chat Completions url_citation indices are measured in Unicode code points within content. */
export function projectDeepSeekWebCitations(
  annotations: unknown,
  expectedContent: string,
): ProviderWebCitations {
  const characters = Array.from(expectedContent)
  const citations: ProviderWebCitation[] = []
  for (const entry of Array.isArray(annotations) ? annotations : []) {
    if (!isRecord(entry) || entry.type !== 'url_citation') continue
    const target = isRecord(entry.url_citation) ? entry.url_citation : entry
    const startIndex = target.start_index
    const endIndex = target.end_index
    if (
      !Number.isSafeInteger(startIndex)
      || !Number.isSafeInteger(endIndex)
      || Number(startIndex) < 0
      || Number(endIndex) <= Number(startIndex)
      || Number(endIndex) > characters.length
    ) {
      continue
    }
    const source = projectWebSource({
      url: target.url,
      title: target.title,
      snippet: target.snippet,
    })
    if (!source) continue
    const offset = characters.slice(0, Number(endIndex)).join('').length
    citations.push({ offset, source })
  }
  return envelope(expectedContent, citations)
}

export function projectDeepSeekVisitedSources(
  serverToolCalls: unknown,
  annotations?: unknown,
): WebSource[] {
  const sources: unknown[] = []
  for (const step of Array.isArray(serverToolCalls) ? serverToolCalls : []) {
    if (!isRecord(step) || !Array.isArray(step.calls)) continue
    for (const call of step.calls) {
      if (!isRecord(call) || !Array.isArray(call.sources)) continue
      for (const source of call.sources) {
        if (!isRecord(source)) continue
        sources.push({
          url: source.url,
          title: source.title,
          snippet: source.snippet,
        })
      }
    }
  }
  for (const entry of Array.isArray(annotations) ? annotations : []) {
    if (!isRecord(entry) || entry.type !== 'url_citation') continue
    const target = isRecord(entry.url_citation) ? entry.url_citation : entry
    sources.push({
      url: target.url,
      title: target.title,
      snippet: target.snippet,
    })
  }
  return projectWebSources(sources)
}
