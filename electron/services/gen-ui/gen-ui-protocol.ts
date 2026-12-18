// SPDX-License-Identifier: MPL-2.0
import { randomBytes } from 'node:crypto'
import path from 'node:path'
import type { WebContents, WebFrameMain } from 'electron'
import {
  GEN_UI_RESOURCE_SCHEME,
  isValidGenUiEntryPath,
  normalizeGenUiRelativePath,
  type GenUiOpenDocumentRequest,
  type GenUiOpenDocumentResult,
} from '@shared/chat/chatUiArtifactDelivery'
import {
  GEN_UI_KIT_CSS,
  GEN_UI_KIT_CSS_PATH,
  GEN_UI_KIT_JS,
  GEN_UI_KIT_JS_PATH,
} from '@shared/gen-ui/genUiKitAssets'
import { normalizeMcpAppCspOrigin, type McpToolUiCsp } from '@shared/extensions/mcpApps'
import { hasGenUiBundle, readGenUiBundleFile, readGenUiBundleManifest } from './gen-ui-bundle-store'

interface GenUiTokenGrant {
  readonly token: string
  readonly bundleDigest: string
  readonly bundleKind: 'hbs-gen-ui' | 'mcp-app'
  readonly mcpAppCsp?: McpToolUiCsp
  readonly createdAt: number
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
})

const MAX_ACTIVE_TOKENS = 256
const tokenGrants = new Map<string, GenUiTokenGrant>()

function createToken(): string {
  // Prefix with 'u' so standard URL hostname parsing never treats hex digits as a numeric IPv4 literal.
  return `u${randomBytes(16).toString('hex')}`
}

function sanitizeOrigins(origins: readonly string[] | undefined): string[] {
  if (!origins?.length) return []
  return origins.map(normalizeMcpAppCspOrigin).filter((item): item is string => item !== null)
}

export function buildGenUiContentSecurityPolicy(token: string, csp?: McpToolUiCsp): string {
  const source = `${GEN_UI_RESOURCE_SCHEME}:`
  const resourceDomains = sanitizeOrigins(csp?.resourceDomains)
  const connectDomains = sanitizeOrigins(csp?.connectDomains)
  const frameDomains = sanitizeOrigins(csp?.frameDomains)
  const baseUriDomains = sanitizeOrigins(csp?.baseUriDomains)
  const resSuffix = resourceDomains.length ? ` ${resourceDomains.join(' ')}` : ''
  const connectSuffix = connectDomains.length ? ` ${connectDomains.join(' ')}` : ''
  const baseSuffix = baseUriDomains.length ? ` ${baseUriDomains.join(' ')}` : ''
  return [
    "default-src 'none'",
    `script-src ${source} 'unsafe-inline'${resSuffix}`,
    `style-src ${source} 'unsafe-inline'${resSuffix}`,
    `img-src ${source} data: blob:${resSuffix}`,
    `font-src ${source} data:${resSuffix}`,
    `media-src ${source} data: blob:${resSuffix}`,
    `connect-src ${source}${connectSuffix}`,
    `base-uri ${GEN_UI_RESOURCE_SCHEME}://${token}/${baseSuffix}`,
    "form-action 'none'",
    "object-src 'none'",
    frameDomains.length ? `frame-src ${frameDomains.join(' ')}` : "frame-src 'none'",
  ].join('; ')
}

function commonResponseHeaders(token: string, contentType: string, csp?: McpToolUiCsp): Record<string, string> {
  return {
    'content-type': contentType,
    'cache-control': 'no-store',
    'access-control-allow-origin': `${GEN_UI_RESOURCE_SCHEME}://${token}`,
    'content-security-policy': buildGenUiContentSecurityPolicy(token, csp),
    'x-content-type-options': 'nosniff',
  }
}

export function injectGenUiKitIfNeeded(rawHtml: string): string {
  const hasCss = rawHtml.includes(GEN_UI_KIT_CSS_PATH)
  const hasJs = rawHtml.includes(GEN_UI_KIT_JS_PATH)
  if (hasCss && hasJs) return rawHtml
  const tags = [
    ...(hasCss ? [] : [`<link rel="stylesheet" href="${GEN_UI_KIT_CSS_PATH}">`]),
    ...(hasJs ? [] : [`<script src="${GEN_UI_KIT_JS_PATH}"></script>`]),
  ].join('\n')
  if (/<head\b[^>]*>/iu.test(rawHtml)) {
    return rawHtml.replace(/<head\b[^>]*>/iu, (match) => `${match}\n${tags}`)
  }
  if (/<html\b[^>]*>/iu.test(rawHtml)) {
    return rawHtml.replace(/<html\b[^>]*>/iu, (match) => `${match}<head>${tags}</head>`)
  }
  return `<!doctype html><html><head><meta charset="utf-8">${tags}</head><body>${rawHtml}</body></html>`
}

export function openGenUiDocument(raw: unknown): GenUiOpenDocumentResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('gen_ui_open_document_invalid')
  }
  const input = raw as Partial<GenUiOpenDocumentRequest>
  const bundleDigest = typeof input.bundleDigest === 'string' ? input.bundleDigest.trim() : ''
  const entry = input.entry === undefined ? 'index.html' : input.entry
  if (!/^[0-9a-f]{64}$/u.test(bundleDigest) || !isValidGenUiEntryPath(entry)) {
    throw new Error('gen_ui_open_document_invalid')
  }
  if (!hasGenUiBundle(bundleDigest)) {
    return { bundleAvailable: false }
  }
  const normalizedEntry = normalizeGenUiRelativePath(entry)!
  if (!readGenUiBundleFile(bundleDigest, normalizedEntry)) {
    return { bundleAvailable: false }
  }

  if (tokenGrants.size >= MAX_ACTIVE_TOKENS) {
    const oldestKey = tokenGrants.keys().next().value
    if (oldestKey) tokenGrants.delete(oldestKey)
  }

  const token = createToken()
  const manifest = readGenUiBundleManifest(bundleDigest)
  tokenGrants.set(token, {
    token,
    bundleDigest,
    bundleKind: manifest?.bundleKind === 'mcp-app' ? 'mcp-app' : 'hbs-gen-ui',
    ...(manifest?.mcpAppCsp ? { mcpAppCsp: manifest.mcpAppCsp } : {}),
    createdAt: Date.now(),
  })
  const encodedEntry = normalizedEntry.split('/').map(encodeURIComponent).join('/')
  return {
    bundleAvailable: true,
    token,
    url: `${GEN_UI_RESOURCE_SCHEME}://${token}/${encodedEntry}`,
  }
}

export function isAllowedGenUiFrameNavigation(sourceUrl: string, targetUrl: string): boolean {
  if (targetUrl === 'about:blank') return true
  try {
    const source = new URL(sourceUrl)
    const target = new URL(targetUrl)
    if (source.protocol !== `${GEN_UI_RESOURCE_SCHEME}:` || target.protocol !== `${GEN_UI_RESOURCE_SCHEME}:`) {
      return false
    }
    if (target.username || target.password || target.port) return false
    if (source.hostname !== target.hostname) return false
    return tokenGrants.has(target.hostname)
  } catch {
    return false
  }
}

export function isAllowedGenUiSubframeNavigation(sourceUrl: string, targetUrl: string): boolean {
  if (isAllowedGenUiFrameNavigation(sourceUrl, targetUrl)) return true
  try {
    const source = new URL(sourceUrl)
    if (source.protocol !== `${GEN_UI_RESOURCE_SCHEME}:`) return false
    const grant = tokenGrants.get(source.hostname)
    const allowedFrameDomains = sanitizeOrigins(grant?.mcpAppCsp?.frameDomains)
    if (allowedFrameDomains.length === 0) return false
    const target = new URL(targetUrl)
    if (target.username || target.password) return false
    if (target.protocol !== 'https:' && !(target.protocol === 'http:' && target.hostname === '127.0.0.1')) {
      return false
    }
    const targetOrigin = `${target.protocol}//${target.host}`
    return allowedFrameDomains.includes(targetOrigin)
  } catch {
    return false
  }
}

export function handleGenUiProtocolRequest(request: Request): Response {
  const notFound = () => new Response('Not Found', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
  let url: URL
  try {
    url = new URL(request.url)
  } catch {
    return notFound()
  }
  if (url.protocol !== `${GEN_UI_RESOURCE_SCHEME}:` || url.username || url.password || url.port) {
    return notFound()
  }
  const grant = tokenGrants.get(url.hostname)
  if (!grant) return notFound()

  const decodedPathname = (() => {
    try {
      return decodeURIComponent(url.pathname)
    } catch {
      return null
    }
  })()
  if (!decodedPathname) return notFound()

  if (decodedPathname === GEN_UI_KIT_CSS_PATH) {
    return new Response(GEN_UI_KIT_CSS, {
      status: 200,
      headers: commonResponseHeaders(grant.token, 'text/css; charset=utf-8', grant.mcpAppCsp),
    })
  }
  if (decodedPathname === GEN_UI_KIT_JS_PATH) {
    return new Response(GEN_UI_KIT_JS, {
      status: 200,
      headers: commonResponseHeaders(grant.token, 'text/javascript; charset=utf-8', grant.mcpAppCsp),
    })
  }

  const relativePath = normalizeGenUiRelativePath(decodedPathname.replace(/^\/+/u, ''))
  if (!relativePath) return notFound()
  const bytes = readGenUiBundleFile(grant.bundleDigest, relativePath)
  if (!bytes) return notFound()

  const ext = path.posix.extname(relativePath).toLowerCase()
  const contentType = MIME_BY_EXTENSION[ext] ?? 'application/octet-stream'
  if (ext === '.html' || ext === '.htm') {
    const rawHtml = bytes.toString('utf8')
    const html = grant.bundleKind === 'mcp-app' ? rawHtml : injectGenUiKitIfNeeded(rawHtml)
    return new Response(html, {
      status: 200,
      headers: commonResponseHeaders(grant.token, contentType, grant.mcpAppCsp),
    })
  }

  return new Response(new Uint8Array(bytes), {
    status: 200,
    headers: commonResponseHeaders(grant.token, contentType, grant.mcpAppCsp),
  })
}

function isGenUiDocumentUrl(url: string | undefined): boolean {
  if (!url) return false
  try {
    return new URL(url).protocol === `${GEN_UI_RESOURCE_SCHEME}:`
  } catch {
    return false
  }
}

export function installGenUiFrameNavigationGuard(webContents: WebContents): void {
  const bindings = new Map<number, string>()
  const frames = () => webContents.mainFrame.framesInSubtree
  const prune = () => {
    const currentIds = new Set(frames().map((frame) => frame.frameTreeNodeId))
    for (const id of bindings.keys()) {
      if (!currentIds.has(id)) bindings.delete(id)
    }
  }
  const capture = (frame: WebFrameMain | null | undefined, targetUrl?: string) => {
    if (!frame || frame === webContents.mainFrame || bindings.has(frame.frameTreeNodeId)) return
    const source = isGenUiDocumentUrl(frame.url) ? frame.url : targetUrl
    if (source && isGenUiDocumentUrl(source) && isAllowedGenUiFrameNavigation(source, source)) {
      bindings.set(frame.frameTreeNodeId, source)
    }
  }

  webContents.on('did-start-navigation', (event) => {
    prune()
    capture(event.frame, event.url)
  })
  webContents.on('did-frame-navigate', (_event, url, _code, _status, isMainFrame, processId, routingId) => {
    if (isMainFrame) return
    prune()
    capture(frames().find((frame) => frame.processId === processId && frame.routingId === routingId), url)
  })

  const guard = (event: Electron.Event<Electron.WebContentsWillFrameNavigateEventParams>) => {
    capture(event.frame)
    const sourceUrl = event.frame ? bindings.get(event.frame.frameTreeNodeId) : undefined
    if (sourceUrl) {
      if (!isAllowedGenUiFrameNavigation(sourceUrl, event.url)) {
        event.preventDefault()
      }
      return
    }
    const initiatorUrl = event.initiator
      ? bindings.get(event.initiator.frameTreeNodeId) ?? (isGenUiDocumentUrl(event.initiator.url) ? event.initiator.url : undefined)
      : undefined
    if (initiatorUrl && !isAllowedGenUiSubframeNavigation(initiatorUrl, event.url)) {
      event.preventDefault()
    }
  }

  webContents.on('will-frame-navigate', guard)
  webContents.on('will-redirect', guard)
  webContents.once('destroyed', () => bindings.clear())
}

export function clearGenUiTokenGrantsForTests(): void {
  tokenGrants.clear()
}
