// SPDX-License-Identifier: MPL-2.0
import type { Input, Session, WebContents } from 'electron'
import { BrowserExtensionCookies } from './browser-extension-cookies'
import { BrowserExtensionNotifications } from './browser-extension-notifications'
import type { ChromeExtensionManifest } from './browser-extension-packages'

interface Extension { id: string; enabled: boolean; name: string; directory: string; permissions: string[]; manifest: ChromeExtensionManifest }
interface Host {
  session: Session
  extensions: () => Extension[]
  allowedUrl: (url: string) => boolean
  createTab: (details: { url: string; active: boolean }) => Promise<WebContents>
  selectTab: (tab: WebContents) => void
  tabs: () => Iterable<WebContents>
  tabInfo: (id: string, tab: WebContents) => unknown
  emit: (id: string, name: string, ...args: unknown[]) => void
  grantActiveTab?: (id: string, tab: WebContents) => void
  activate: (id: string) => void
}
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
const mediaKeys = ['MediaNextTrack', 'MediaPrevTrack', 'MediaStop', 'MediaPlayPause']
const platform = process.platform === 'darwin' ? 'mac' : process.platform === 'win32' ? 'windows' : 'linux'
function shortcutKey(shortcut: string) {
  const parts = shortcut.split('+'), key = parts.pop()!
  if (mediaKeys.includes(key)) return parts.length ? undefined : key
  if (!/^(?:[A-Z0-9]|Comma|Period|Home|End|PageUp|PageDown|Space|Insert|Delete|Up|Down|Left|Right)$/u.test(key)) return
  const mods = parts.map(mod => {
    if (platform !== 'mac') return mod
    return mod === 'MacCtrl' ? 'Ctrl' : mod === 'Ctrl' || mod === 'Command' ? 'Meta' : mod === 'Option' ? 'Alt' : mod
  })
  if (parts.includes('Meta') || mods.some(mod => !['Ctrl', 'Alt', 'Shift', 'Meta'].includes(mod)) ||
      !mods.some(mod => mod !== 'Shift') || mods.includes('Ctrl') && mods.includes('Alt')) return
  return [...mods.sort(), key].join('+')
}
function inputKey(input: Input) {
  const aliases: Record<string, string> = { ',': 'Comma', '.': 'Period', ' ': 'Space', MediaTrackNext: 'MediaNextTrack', MediaTrackPrevious: 'MediaPrevTrack' }
  const key = aliases[input.key] ?? (/^[a-z]$/iu.test(input.key) ? input.key.toUpperCase() : input.key.replace(/^Arrow/u, ''))
  return [input.alt && 'Alt', input.control && 'Ctrl', input.meta && 'Meta', input.shift && 'Shift', key].filter(Boolean).join('+')
}
function* commands(extensions: Extension[]) {
  const assigned = new Set<string>()
  for (const extension of extensions) {
    if (!extension.enabled || !record(extension.manifest.commands)) continue
    for (const [name, command] of Object.entries(extension.manifest.commands)) {
      if (!record(command)) continue
      const suggested = command.suggested_key
      const shortcut = record(suggested) ? suggested[platform] ?? suggested.default : suggested
      const key = typeof shortcut === 'string' ? shortcutKey(shortcut) : undefined
      const available = key && !assigned.has(key)
      if (available) assigned.add(key)
      yield { owner: extension.id, key: available ? key : undefined, details: { name, description: typeof command.description === 'string' ? command.description : '', shortcut: available ? shortcut : '' } }
    }
  }
}

export class BrowserExtensionServices {
  private readonly cookies: BrowserExtensionCookies
  private readonly notifications: BrowserExtensionNotifications
  constructor(private readonly host: Host) {
    this.cookies = new BrowserExtensionCookies(host.session.cookies, {
      extensions: host.extensions, current: id => this.current(id, 'cookies'), emit: host.emit,
      tabIds: () => Array.from(host.tabs()).filter(tab => !tab.isDestroyed()).map(tab => tab.id),
    })
    this.notifications = new BrowserExtensionNotifications((id, name, ...args) => {
      if (host.extensions().some(ext => ext.enabled && ext.id === id && ext.permissions.includes('notifications'))) host.emit(id, name, ...args)
    })
  }
  private current(id: string, permission: string) {
    const current = this.host.extensions().find(ext => ext.enabled && ext.id === id && ext.permissions.includes(permission))
    if (!current) throw new Error(`扩展尚未获准使用 ${permission}。`)
    return current
  }
  async request(extension: Extension, method: string, args: unknown[]): Promise<unknown> {
    if (method.startsWith('cookies.')) return this.cookies.request(extension.id, method.slice(8), args[0])
    if (method.startsWith('notifications.')) return this.notifications.request(this.current(extension.id, 'notifications'), method.slice(14), args)
    if (method === 'commands.getAll') return Array.from(commands(this.host.extensions())).filter(command => command.owner === extension.id).map(command => command.details)
    if (method === 'runtime.openOptionsPage') {
      const page = extension.manifest.options_ui?.page ?? extension.manifest.options_page
      if (typeof page !== 'string' || !page) throw new Error('The extension has no options page.')
      const url = new URL(page, `chrome-extension://${extension.id}/`)
      if (url.protocol !== 'chrome-extension:' || url.host !== extension.id || url.username || url.password || !this.host.allowedUrl(url.href)) throw new Error('Invalid extension options page.')
      const existing = Array.from(this.host.tabs()).find(tab => !tab.isDestroyed() && tab.getURL() === url.href)
      if (existing) this.host.selectTab(existing)
      else await this.host.createTab({ url: url.href, active: true })
      return
    }
    throw new Error(`尚未支持扩展接口 ${method}。`)
  }
  handleInput(tab: WebContents, input: Input) {
    if (input.type !== 'keyDown' || input.isAutoRepeat || input.isComposing || tab.isDestroyed() || tab.session !== this.host.session) return false
    if (!input.alt && !input.control && !input.meta && !input.key.startsWith('Media')) return false
    const key = inputKey(input)
    for (const command of commands(this.host.extensions())) {
      if (command.key !== key) continue
      const { name } = command.details
      if (name === '_execute_action' || name === '_execute_browser_action' || name === '_execute_page_action') this.host.activate(command.owner)
      else {
        this.host.grantActiveTab?.(command.owner, tab)
        this.host.emit(command.owner, 'commands.onCommand', name, this.host.tabInfo(command.owner, tab))
      }
      return true
    }
    return false
  }
  revokePermissions(id: string, permissions: string[]) {
    if (permissions.includes('notifications')) this.notifications.revoke(id)
    if (permissions.includes('cookies')) this.cookies.revoke(id)
  }
  revoke(id: string) { this.cookies.revoke(id); this.notifications.revoke(id) }
  destroy() { this.cookies.destroy(); this.notifications.destroy() }
}
