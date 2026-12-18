// SPDX-License-Identifier: MPL-2.0
import { hashText } from '../prompts/prompt-envelope/hash'
import { projectWebSource, type WebSource } from '../runtime/readback/webSources'

export interface ProviderWebCitation {
  /** UTF-16 offset in the exact reconciled assistant text, after the cited span. */
  readonly offset: number
  readonly source: WebSource
}

export interface ProviderWebCitations {
  readonly schemaVersion: 1
  readonly contentLength: number
  /** A presentation checksum; it is not filesystem or execution authority. */
  readonly contentFingerprint: string
  readonly citations: readonly ProviderWebCitation[]
  /** Untrusted provider markup. Only render in the isolated search suggestions frame. */
  readonly googleSearchSuggestions?: readonly string[]
}

export function webCitationContentFingerprint(content: string): string {
  return `${content.length}:${hashText(JSON.stringify(content))}`
}

export function normalizeProviderWebCitations(value: unknown): ProviderWebCitations | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const input = value as Record<string, unknown>
  if (input.schemaVersion !== 1 || !Number.isSafeInteger(input.contentLength) || Number(input.contentLength) < 0
    || typeof input.contentFingerprint !== 'string' || !/^\d+:[a-f0-9]{8}$/u.test(input.contentFingerprint) || !Array.isArray(input.citations)) return undefined
  const citations = input.citations.flatMap((candidate): ProviderWebCitation[] => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return []
    const entry = candidate as Record<string, unknown>
    const source = projectWebSource(entry.source)
    return source && Number.isSafeInteger(entry.offset) && Number(entry.offset) >= 0 && Number(entry.offset) <= Number(input.contentLength)
      ? [{ offset: Number(entry.offset), source }] : []
  })
  const suggestions = Array.isArray(input.googleSearchSuggestions)
    ? input.googleSearchSuggestions.filter((item): item is string => typeof item === 'string' && Boolean(item.trim()))
    : []
  return { schemaVersion: 1, contentLength: Number(input.contentLength), contentFingerprint: input.contentFingerprint, citations,
    ...(suggestions.length ? { googleSearchSuggestions: [...new Set(suggestions)] } : {}) }
}

export function readWebCitationsForContent(value: unknown, content: string): ProviderWebCitations | undefined {
  const citations = normalizeProviderWebCitations(value)
  return citations?.contentLength === content.length && citations.contentFingerprint === webCitationContentFingerprint(content) ? citations : undefined
}
