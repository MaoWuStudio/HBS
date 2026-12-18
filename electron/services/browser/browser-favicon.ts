// SPDX-License-Identifier: MPL-2.0
import { readFaviconResponse } from '../tools/favicon/runtime-favicon-body'

const HTML_HEAD_MAX_BYTES = 65_536
const BACKFILL_TIMEOUT_MS = 2_500
const ICON_LINK_TAG_RE = /<link\b[^>]*>/gi
const ICON_LINK_REL_RE = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const ICON_LINK_HREF_RE = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const ICON_LINK_SIZES_RE = /\bsizes\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i
const ICON_LINK_TYPE_RE = /\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i

export function normalizeWebsiteHostname(hostname: string): string {
  return hostname.trim().toLowerCase().replace(/\.$/u, '').replace(/^www\./u, '')
}

export function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.trim().toLowerCase().replace(/^\[|\]$/gu, '')
  return lower === 'localhost' || lower === '0.0.0.0' || lower === '::1' || /^127(?:\.\d{1,3}){3}$/u.test(lower)
}

/** Reuse the site's browser session; the Renderer receives only a normalized inline icon. */
export async function readBrowserFavicon(
  url: string,
  fetchIcon: typeof fetch,
  signal?: AbortSignal,
): Promise<string | undefined> {
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return undefined
    const response = await fetchIcon(url, signal ? { signal } : undefined)
    const contentType = response.headers.get('content-type') ?? ''
    if (!response.ok || !contentType.toLowerCase().startsWith('image/')) {
      void response.body?.cancel().catch(() => undefined)
      return undefined
    }
    return await readFaviconResponse(response, { signal })
  } catch {
    return undefined
  }
}

export function extractHtmlIconCandidates(html: string, baseUrl: string): string[] {
  const scored: Array<{ url: string; score: number }> = []
  for (const tag of html.slice(0, HTML_HEAD_MAX_BYTES).match(ICON_LINK_TAG_RE) ?? []) {
    const rel = (ICON_LINK_REL_RE.exec(tag)?.slice(1).find(Boolean) ?? '').toLowerCase()
    if (!/\bicon\b/u.test(rel.replace(/-/gu, ' '))) continue
    const rawHref = ICON_LINK_HREF_RE.exec(tag)?.slice(1).find(Boolean)?.replace(/&amp;/giu, '&').trim()
    if (!rawHref) continue
    const declaredType = (ICON_LINK_TYPE_RE.exec(tag)?.slice(1).find(Boolean) ?? '').toLowerCase()
    if (declaredType.includes('svg') || /\.svg(?:[?#]|$)/iu.test(rawHref)) continue
    let resolved: URL
    try {
      resolved = new URL(rawHref, baseUrl)
    } catch {
      continue
    }
    if (!['http:', 'https:'].includes(resolved.protocol) || resolved.username || resolved.password) continue
    resolved.hash = ''
    const pixels = Number.parseInt(ICON_LINK_SIZES_RE.exec(tag)?.slice(1).find(Boolean) ?? '', 10)
    const isRasterPreferred = /\.(?:png|webp|jpg|jpeg)(?:[?#]|$)/iu.test(resolved.pathname)
      || declaredType.includes('png')
      || declaredType.includes('webp')
    const sizeScore = Number.isFinite(pixels) && pixels > 0
      ? -Math.abs(Math.min(pixels, 192) - 48)
      : -20
    const score = (isRasterPreferred ? 60 : 0) + (rel.includes('apple-touch-icon') ? 10 : 25) + sizeScore
    scored.push({ url: resolved.href, score })
  }
  scored.sort((left, right) => right.score - left.score)
  return [...new Set(scored.map((item) => item.url))]
}

async function readHeadHtmlSnippet(url: string, fetchImpl: typeof fetch, signal: AbortSignal): Promise<{ html: string; finalUrl: string } | undefined> {
  try {
    const response = await fetchImpl(url, {
      signal,
      redirect: 'follow',
      headers: { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.5' },
    })
    const contentType = (response.headers.get('content-type') ?? '').toLowerCase()
    if (!response.ok || (!contentType.includes('text/html') && !contentType.includes('xhtml'))) {
      void response.body?.cancel().catch(() => undefined)
      return undefined
    }
    const reader = response.body?.getReader()
    if (!reader) return undefined
    const chunks: Uint8Array[] = []
    let size = 0
    try {
      while (size < HTML_HEAD_MAX_BYTES) {
        const part = await reader.read()
        if (part.done) break
        const prefix = part.value.subarray(0, HTML_HEAD_MAX_BYTES - size)
        chunks.push(Buffer.from(prefix))
        size += prefix.byteLength
        if (size >= HTML_HEAD_MAX_BYTES) {
          await reader.cancel()
          break
        }
      }
    } finally {
      reader.releaseLock()
    }
    return {
      html: Buffer.concat(chunks).toString('utf8'),
      finalUrl: response.url || url,
    }
  } catch {
    return undefined
  }
}

/**
 * Resolves a normalized inline data: favicon for a history entry's origin in the Host process.
 * Checks /favicon.ico first, then falls back to scanning <link rel="icon"> in the site's <head>
 * for modern SPAs whose brand icon lives on a hashed asset or CDN URL.
 */
export async function resolveOriginBrowserFavicon(
  pageUrl: string,
  fetchImpl: typeof fetch,
  allowUrl: (url: string) => boolean = () => true,
): Promise<string | undefined> {
  let parsed: URL
  try {
    parsed = new URL(pageUrl)
  } catch {
    return undefined
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) return undefined
  if (isLoopbackHostname(parsed.hostname)) return undefined

  const originRoot = `${parsed.origin}/`
  const defaultIco = `${parsed.origin}/favicon.ico`
  const withTimeout = async <T>(work: (signal: AbortSignal) => Promise<T>): Promise<T | undefined> => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), BACKFILL_TIMEOUT_MS)
    try {
      return await work(controller.signal)
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }

  if (allowUrl(defaultIco)) {
    const direct = await withTimeout((signal) => readBrowserFavicon(defaultIco, fetchImpl, signal))
    if (direct) return direct
  }

  if (!allowUrl(originRoot)) return undefined
  const snippet = await withTimeout((signal) => readHeadHtmlSnippet(originRoot, fetchImpl, signal))
  if (!snippet) return undefined

  const candidates = extractHtmlIconCandidates(snippet.html, snippet.finalUrl).slice(0, 4)
  for (const candidate of candidates) {
    if (!allowUrl(candidate)) continue
    const resolved = await withTimeout((signal) => readBrowserFavicon(candidate, fetchImpl, signal))
    if (resolved) return resolved
  }
  return undefined
}
