// SPDX-License-Identifier: MPL-2.0
import type { ChromeExtensionManifest } from './browser-extension-packages'

export const isOrigin = (value: string) => value === '<all_urls>' || value.includes('://')

export function extensionSites(manifest: ChromeExtensionManifest, grants: string[] = []) {
  return [...new Set([...(manifest.host_permissions ?? []), ...(manifest.permissions ?? []).filter(isOrigin), ...grants.filter(isOrigin)])]
}

// Site grants are match patterns, not URLs. An exact origin must never imply
// a wildcard grant, even if a URL matcher would accept a literal '*'.
function siteParts(value: string) {
  const match = /^(\*|https?|ftp|file):\/\/([^/]*)(\/[^\s]*)$/u.exec(value)
  if (!match) return null
  const [, scheme, host, path] = match
  if (scheme === 'file' ? host !== '' : !/^(\*|(?:\*\.)?[a-z0-9_-]+(?:\.[a-z0-9_-]+)*)$/iu.test(host)) return null
  return { scheme, host: host.toLowerCase(), path }
}

export function coversSite(pattern: string, value: string) {
  if (value === '<all_urls>') return pattern === value
  const to = siteParts(value)
  if (!to) return false
  if (pattern === '<all_urls>') return true
  const from = siteParts(pattern)
  if (!from || (from.scheme !== to.scheme && !(from.scheme === '*' && ['http', 'https'].includes(to.scheme)))) return false
  if (from.path !== '/*' && from.path !== to.path) return false
  return from.host === '*' || from.host === to.host || (from.host.startsWith('*.')
    && (to.host === from.host.slice(2) || to.host.endsWith(from.host.slice(1))))
}

const optionalCapabilities = new Map(Object.entries({
  search: '使用浏览器搜索引擎', sessions: '查看和恢复最近关闭的浏览器标签页', history: '读取和管理内置浏览器历史记录', topSites: '查看内置浏览器常访网站',
  nativeMessaging: '与已注册并允许本扩展连接的本机应用通信', downloads: '管理下载记录和下载文件', 'downloads.open': '打开已下载的文件',
  bookmarks: '读取和修改内置浏览器书签', tabs: '读取标签页的网址、标题和图标', tabGroups: '读取和管理标签组', webNavigation: '查看网页导航事件',
  cookies: '读取和修改已授权网站的 Cookie', contextMenus: '添加网页右键菜单', notifications: '显示桌面通知',
}))
export function permissionLabel(value: string) { return optionalCapabilities.get(value) ?? value }

export function declaredOptional(manifest: ChromeExtensionManifest, value: string) {
  const optional = manifest.optional_permissions ?? []
  return isOrigin(value)
    ? [...(manifest.optional_host_permissions ?? []), ...optional.filter(isOrigin)].some(pattern => coversSite(pattern, value))
    : optional.includes(value) && optionalCapabilities.has(value)
}

export function needsNewPermissions(old: ChromeExtensionManifest, next: ChromeExtensionManifest) {
  const scopes = (manifest: ChromeExtensionManifest) => {
    const scripts = Array.isArray(manifest.content_scripts) ? manifest.content_scripts : []
    return [...extensionSites(manifest), ...(manifest.permissions ?? []),
      ...scripts.flatMap(item => Array.isArray(item?.matches) ? item.matches.map((pattern: string) => 'content:' + pattern) : [])]
  }
  const existing = new Set(scopes(old))
  return scopes(next).some(value => !existing.has(value))
}
