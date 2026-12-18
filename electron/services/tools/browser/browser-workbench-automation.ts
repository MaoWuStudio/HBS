// SPDX-License-Identifier: MPL-2.0
import type {
  BrowserWorkbenchSearchEngine,
  BrowserWorkbenchSearchRequest,
} from '@shared/browser/browserWorkbench'

const SEARCH_URLS: Record<BrowserWorkbenchSearchEngine, string> = {
  duckduckgo: 'https://duckduckgo.com/',
  google: 'https://www.google.com/search',
  baidu: 'https://www.baidu.com/s',
  bing: 'https://www.bing.com/search',
}

function normalizeSearchEngine(value: BrowserWorkbenchSearchEngine | null | undefined): BrowserWorkbenchSearchEngine {
  return value && value in SEARCH_URLS ? value : 'duckduckgo'
}

export function normalizeBrowserSearchQuery(value: string | null | undefined): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

export function createBrowserSearchUrl(input: BrowserWorkbenchSearchRequest): string {
  const query = normalizeBrowserSearchQuery(input.query)
  if (!query) {
    throw new Error('Search query is required')
  }
  const engine = normalizeSearchEngine(input.engine)
  const url = new URL(SEARCH_URLS[engine])
  url.searchParams.set(engine === 'baidu' ? 'wd' : 'q', query)
  return url.href
}

function normalizeSegment(value: string | null | undefined, fallback: string): string {
  const normalized = String(value ?? '').trim().replace(/[\\/:*?"<>|#%{}^~[\]`;]+/g, '-').replace(/\s+/g, '-').slice(0, 96)
  return normalized || fallback
}

function hashBytes(bytes: Uint8Array): string {
  let hash = 0x811c9dc5
  for (let index = 0; index < bytes.length; index += 1) {
    hash = Math.imul(hash ^ bytes[index], 0x01000193)
  }
  return (hash >>> 0).toString(36)
}

function joinRelativePath(segments: string[]): string {
  return segments.filter(Boolean).join('/')
}

export interface BrowserScreenshotArtifactRecord {
  ref: string
  relativePath: string
  pathSegments: string[]
  mimeType: 'image/png'
  byteLength: number
  contentHash: string
  createdAtMs: number
  sourceUrl: string | null
}

export function createBrowserScreenshotArtifactRecord(input: {
  bytes: Uint8Array
  sessionRef?: string | null
  sourceUrl?: string | null
  nowMs?: number
}): BrowserScreenshotArtifactRecord {
  const createdAtMs = input.nowMs ?? Date.now()
  const dateSegment = new Date(createdAtMs).toISOString().slice(0, 10)
  const scopeSegment = normalizeSegment(input.sessionRef, 'unscoped')
  const contentHash = hashBytes(input.bytes)
  const fileName = `${createdAtMs}-${contentHash}.png`
  const pathSegments = ['artifacts', 'browser-workbench', 'screenshots', scopeSegment, dateSegment, fileName]
  const relativePath = joinRelativePath(pathSegments)
  return {
    ref: `browser-screenshot:${scopeSegment}:${createdAtMs}:${contentHash}`,
    relativePath,
    pathSegments,
    mimeType: 'image/png',
    byteLength: input.bytes.byteLength,
    contentHash,
    createdAtMs,
    sourceUrl: input.sourceUrl?.trim() || null,
  }
}
