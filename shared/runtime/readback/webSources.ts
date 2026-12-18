// SPDX-License-Identifier: MPL-2.0
import { parseRuntimeUrl } from '../runtimeUrl'
import { isRedactedWebSourceUrl, projectWebSourceUrl } from './webSourceUrl'

export interface WebSource {
  readonly id: string
  readonly url: string
  readonly title: string
  readonly domain: string
  readonly snippet?: string
  readonly favicon?: string
  readonly openable: boolean
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Only already supplied raster data or Host-issued local media are image sources. */
export function projectSourceFavicon(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  return /^hbs-media:\/\/preview\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu.test(value)
    || /^data:image\/(?:png|jpeg|gif|webp|bmp|x-icon);base64,[a-z0-9+/]+={0,2}$/iu.test(value)
    ? value : undefined
}

export function projectWebSource(value: unknown): WebSource | undefined {
  if (!record(value)) return undefined
  const url = projectWebSourceUrl(value.url)
  const parsed = url ? parseRuntimeUrl(url) : null
  if (!url || !parsed) return undefined
  const title = typeof value.title === 'string' && value.title.trim() ? value.title.trim() : parsed.hostname
  const snippet = typeof value.snippet === 'string' && value.snippet.trim() ? value.snippet.trim() : undefined
  const favicon = projectSourceFavicon(value.favicon)
  const redacted = isRedactedWebSourceUrl(url)
  return {
    id: redacted && typeof value.sourceId === 'string' ? value.sourceId : `web-source:${url}`,
    url, title, domain: parsed.hostname,
    ...(snippet ? { snippet } : {}), ...(favicon ? { favicon } : {}),
    openable: !redacted,
  }
}

/** Preserve every returned source; visual collapsing does not discard result data. */
export function projectWebSources(value: unknown): WebSource[] {
  if (!Array.isArray(value)) return []
  const sources = new Map<string, WebSource>()
  for (const entry of value) {
    const source = projectWebSource(entry)
    if (source) sources.set(source.id, source)
  }
  return [...sources.values()]
}
