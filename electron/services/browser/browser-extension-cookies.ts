// SPDX-License-Identifier: MPL-2.0
import type { Cookie, Cookies, CookiesGetFilter, CookiesSetDetails } from 'electron'
import { object, type ChromeExtensionManifest } from './browser-extension-packages'
import { matchesExtensionPattern } from './browser-extension-user-scripts'

interface CookieExtension { id: string; enabled: boolean; permissions: string[]; manifest: ChromeExtensionManifest }
interface CookieHost {
  current: (id: string) => CookieExtension
  extensions: () => CookieExtension[]
  emit: (id: string, name: string, ...args: unknown[]) => void
  tabIds: () => number[]
}
const storeId = '0'

function canAccess(extension: CookieExtension, url: string) {
  return [...(extension.manifest.host_permissions ?? []), ...extension.permissions].some(pattern => {
    // Host grants cover an origin. The mandatory path in their match pattern
    // is meaningful for content scripts, but is ignored for host permissions.
    const origin = /^(\*|https?):\/\/([^/]+)\//u.exec(pattern)
    return matchesExtensionPattern(origin ? origin[0] + '*' : pattern, url)
  })
}
function visibleCookie(extension: CookieExtension, cookie: Cookie) {
  if (!cookie.domain) return false
  // Chrome authorizes list entries and change events against the canonical
  // cookie origin, including the cookie's Secure attribute.
  const domain = cookie.domain.replace(/^\./u, '')
  return canAccess(extension, (cookie.secure ? 'https://' : 'http://') + domain + '/')
}
function chromeCookie(cookie: Cookie) {
  return { ...cookie, domain: cookie.domain ?? '', path: cookie.path ?? '/', hostOnly: Boolean(cookie.hostOnly),
    secure: Boolean(cookie.secure), httpOnly: Boolean(cookie.httpOnly), session: Boolean(cookie.session), storeId }
}
function optionalString(details: Record<string, unknown>, key: string) {
  const value = details[key]
  if (value !== undefined && typeof value !== 'string') throw new Error(`Invalid cookie ${key}.`)
  return value
}
function optionalBoolean(details: Record<string, unknown>, key: string) {
  const value = details[key]
  if (value !== undefined && typeof value !== 'boolean') throw new Error(`Invalid cookie ${key}.`)
  return value
}
function cookieUrl(extension: CookieExtension, raw: unknown) {
  if (typeof raw !== 'string') throw new Error('A cookie URL is required.')
  const url = new URL(raw)
  if (!['http:', 'https:'].includes(url.protocol) || !canAccess(extension, url.href)) throw new Error('Missing host permission for cookie URL.')
  return url
}
function filter(details: Record<string, unknown>, url?: URL): CookiesGetFilter {
  return { url: url?.href, name: optionalString(details, 'name'), domain: optionalString(details, 'domain'),
    path: optionalString(details, 'path'), secure: optionalBoolean(details, 'secure'), session: optionalBoolean(details, 'session') }
}

export class BrowserExtensionCookies {
  private readonly owners = new Map<string, symbol>()
  constructor(private readonly cookies: Cookies, private readonly host: CookieHost) {
    cookies.on('changed', this.changed)
  }
  private changed = (_event: Electron.Event, cookie: Cookie, cause: string, removed: boolean) => {
    // Electron distinguishes several insertion causes that Chrome reports as explicit changes.
    const chromeCause = cause === 'expired-overwrite' ? 'expired_overwrite' : cause.startsWith('inserted') ? 'explicit' : cause
    for (const extension of this.host.extensions()) {
      if (extension.enabled && extension.permissions.includes('cookies') && visibleCookie(extension, cookie)) {
        this.host.emit(extension.id, 'cookies.onChanged', { cookie: chromeCookie(cookie), cause: chromeCause, removed })
      }
    }
  }
  revoke(id: string) { this.owners.delete(id) }
  destroy() { this.cookies.off('changed', this.changed); this.owners.clear() }
  async request(id: string, method: string, raw: unknown) {
    const extension = this.host.current(id)
    const owner = this.owners.get(id) ?? Symbol(id)
    this.owners.set(id, owner)
    const current = () => {
      if (this.owners.get(id) !== owner) throw new Error('扩展已停用或移除。')
      return this.host.current(id)
    }
    if (method === 'getAllCookieStores') return [{ id: storeId, tabIds: this.host.tabIds() }]
    const details = object(raw)
    if (details.storeId !== undefined && details.storeId !== storeId) throw new Error('Unknown cookie store.')
    // The session cookie API exposes only the default (unpartitioned) store.
    if (details.partitionKey !== undefined) throw new Error('Partitioned cookies are not supported by this cookie store.')
    if (method === 'getAll') {
      const url = details.url === undefined ? undefined : cookieUrl(extension, details.url)
      const cookies = await this.cookies.get(filter(details, url))
      const liveExtension = current()
      if (url) cookieUrl(liveExtension, url.href)
      return cookies.filter(cookie => visibleCookie(liveExtension, cookie)).map(chromeCookie)
    }
    const url = cookieUrl(extension, details.url)
    const name = optionalString(details, 'name')
    if (method === 'set') {
      const domain = optionalString(details, 'domain')
      const path = optionalString(details, 'path')
      if (domain) {
        const host = domain.replace(/^\./u, '').toLowerCase()
        if (url.hostname !== host && !url.hostname.endsWith('.' + host)) throw new Error('Invalid cookie domain.')
        cookieUrl(extension, url.protocol + '//' + host + (path || '/'))
      }
      if (path !== undefined && !path.startsWith('/')) throw new Error('Invalid cookie path.')
      const sameSite = optionalString(details, 'sameSite'), expirationDate = details.expirationDate
      if (sameSite !== undefined && sameSite !== 'unspecified' && sameSite !== 'no_restriction' && sameSite !== 'lax' && sameSite !== 'strict') throw new Error('Invalid cookie sameSite.')
      if (expirationDate !== undefined && (typeof expirationDate !== 'number' || !Number.isFinite(expirationDate))) throw new Error('Invalid cookie expirationDate.')
      const write: CookiesSetDetails = { url: url.href, name, value: optionalString(details, 'value'), domain, path,
        httpOnly: optionalBoolean(details, 'httpOnly'), secure: optionalBoolean(details, 'secure'), sameSite, expirationDate }
      // A cookie can specify a path different from the request URL.
      if (path) url.pathname = path
      cookieUrl(extension, url.href)
      // Enqueue the read on the same Chromium cookie pipe immediately after
      // the write so concurrent callers each receive their own set result.
      const [, cookies] = await Promise.all([this.cookies.set(write), this.cookies.get({ url: url.href, name: name ?? '' })])
      cookieUrl(current(), url.href)
      const cookiePath = path ?? (url.pathname.slice(0, url.pathname.lastIndexOf('/')) || '/')
      const cookieDomain = (domain ?? url.hostname).replace(/^\./u, '').toLowerCase()
      const cookie = cookies.find(item => item.path === cookiePath && item.domain?.replace(/^\./u, '') === cookieDomain)
      return cookie ? chromeCookie(cookie) : null
    }
    if (name === undefined) throw new Error('A cookie name is required.')
    if (method === 'remove') {
      await this.cookies.remove(url.href, name)
      cookieUrl(current(), url.href)
      return { url: url.href, name, storeId }
    }
    if (method !== 'get') throw new Error('Unknown cookie operation.')
    const cookies = await this.cookies.get({ url: url.href, name })
    cookieUrl(current(), url.href)
    if (!cookies.length) return null
    // Chromium orders equally specific cookies by creation time. Stable sorting
    // retains that ordering while selecting Chrome's longest-path match first.
    cookies.sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0))
    return chromeCookie(cookies[0])
  }
}
