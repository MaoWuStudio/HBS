// SPDX-License-Identifier: MPL-2.0
export interface NormalizedBrowserUrl {
  rawInput: string
  href: string
  origin: string
  protocol: 'http:' | 'https:'
  host: string
  hostname: string
  domain: string
  pathname: string
  search: string
  hash: string
}

export interface BrowserUrlNormalizationOptions {
  defaultProtocol?: 'http:' | 'https:'
  allowedProtocols?: Array<'http:' | 'https:'>
}

export function normalizeBrowserUrl(
  rawInput: string,
  options: BrowserUrlNormalizationOptions = {},
): NormalizedBrowserUrl {
  const raw = rawInput.trim()
  if (!raw) {
    throw new Error('URL is required')
  }
  const defaultProtocol = options.defaultProtocol ?? 'https:'
  const allowedProtocols = options.allowedProtocols ?? ['http:', 'https:']
  const withProtocol = /^[a-z][a-z\d+.-]*:/i.test(raw)
    ? raw
    : `${defaultProtocol}//${raw}`
  const parsed = new URL(withProtocol)
  if (!allowedProtocols.includes(parsed.protocol as 'http:' | 'https:')) {
    throw new Error('Only http and https pages can be normalized')
  }
  parsed.username = ''
  parsed.password = ''
  parsed.hostname = parsed.hostname.toLowerCase().replace(/\.$/, '')
  const protocol = parsed.protocol as 'http:' | 'https:'
  return {
    rawInput,
    href: parsed.href,
    origin: parsed.origin,
    protocol,
    host: parsed.host,
    hostname: parsed.hostname,
    domain: parsed.hostname,
    pathname: parsed.pathname,
    search: parsed.search,
    hash: parsed.hash,
  }
}

export function tryNormalizeBrowserUrl(
  rawInput: string | null | undefined,
  options?: BrowserUrlNormalizationOptions,
): NormalizedBrowserUrl | null {
  if (!rawInput) return null
  try {
    return normalizeBrowserUrl(rawInput, options)
  } catch {
    return null
  }
}
