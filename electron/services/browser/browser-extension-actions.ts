// SPDX-License-Identifier: MPL-2.0
import { nativeImage, screen, type BrowserWindow, type ContextMenuParams, type Rectangle, type WebContents } from 'electron'
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { BrowserExtensionContextMenus, type ExtensionMenuHost } from './browser-extension-context-menus'
import { extensionFile, object, type ChromeExtensionManifest } from './browser-extension-packages'
import { BrowserExtensionPopup, extensionResourceUrl } from './browser-extension-popup'

interface Extension {
  id: string; name: string; manifest: ChromeExtensionManifest; directory: string
  enabled: boolean; pinned?: boolean; permissions: string[]; icon?: string
}
interface Host extends ExtensionMenuHost {
  extensions: () => Extension[]
  window: () => BrowserWindow | null
  activeTab: () => WebContents | null
  changed: () => void
  allowedUrl: (url: string) => boolean
  createTab: (details: { url: string }) => Promise<unknown>
}
interface Action { enabled?: boolean; textColor?: string; title?: string; popup?: string; text?: string; color?: string; icon?: string }
interface ActionState extends Action { id: string; tabs: Record<number, Action> }

function closestIcon(input: unknown, scale: number): unknown {
  if (typeof input === 'string') return input
  const details = object(input)
  if ('data' in details) return details
  const sizes = Object.keys(details).filter(key => /^\d+$/u.test(key) && Number(key) > 0)
  sizes.sort((left, right) => Math.abs(Number(left) - scale) - Math.abs(Number(right) - scale))
  if (!sizes.length) throw new Error('An action icon requires a valid size.')
  return details[sizes[0]]
}
function readIcon(extension: Extension, details: Record<string, unknown>, window: BrowserWindow | null) {
  if ((details.path === undefined) === (details.imageData === undefined)) throw new Error('Specify one of path or imageData.')
  const scale = window && !window.isDestroyed() ? screen.getDisplayMatching(window.getBounds()).scaleFactor : 1
  const icon = closestIcon(details.path ?? details.imageData, 16 * scale)
  if (details.path !== undefined) {
    const url = extensionResourceUrl(extension.id, icon)
    const root = realpathSync(extension.directory)
    const filename = realpathSync(extensionFile(root, decodeURIComponent(url.pathname.slice(1))))
    extensionFile(root, path.relative(root, filename))
    const image = nativeImage.createFromPath(filename)
    if (image.isEmpty()) throw new Error('Cannot decode the extension icon.')
    return image.toDataURL()
  }
  const { width, height, data } = object(icon)
  if (typeof width !== 'number' || !Number.isSafeInteger(width) || width <= 0
    || typeof height !== 'number' || !Number.isSafeInteger(height) || height <= 0
    || !(data instanceof Uint8ClampedArray || data instanceof Uint8Array || Array.isArray(data) && data.every(byte))
    || data.length !== width * height * 4) throw new Error('Invalid action ImageData.')
  // Canvas supplies unpremultiplied RGBA; Electron's native bitmap is premultiplied BGRA.
  const pixels = Buffer.alloc(data.length)
  for (let i = 0; i < data.length; i += 4) {
    const alpha = data[i + 3] / 255
    pixels[i] = Math.round(data[i + 2] * alpha)
    pixels[i + 1] = Math.round(data[i + 1] * alpha)
    pixels[i + 2] = Math.round(data[i] * alpha)
    pixels[i + 3] = data[i + 3]
  }
  return nativeImage.createFromBitmap(pixels, { width, height }).toDataURL()
}
function byte(raw: unknown): raw is number { return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0 && raw <= 255 }
function colorBytes(raw: unknown): number[] {
  if (Array.isArray(raw) && raw.length === 4 && raw.every(byte)) return [...raw]
  if (typeof raw === 'string' && /^#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})$/iu.test(raw)) {
    let hex = raw.slice(1)
    if (hex.length <= 4) hex = [...hex].map(digit => digit + digit).join('')
    if (hex.length === 6) hex += 'ff'
    return [0, 2, 4, 6].map(i => parseInt(hex.slice(i, i + 2), 16))
  }
  throw new Error('Invalid badge background color.')
}

export class BrowserExtensionActions {
  private readonly states = new Map<string, ActionState>()
  private readonly menus: BrowserExtensionContextMenus
  private popup?: BrowserExtensionPopup
  constructor(private readonly host: Host) { this.menus = new BrowserExtensionContextMenus(host) }

  private state(extension: Extension) {
    let state = this.states.get(extension.id)
    if (!state) {
      const action = extension.manifest.action
      let icon = extension.icon
      if (action?.default_icon) {
        try { icon = readIcon(extension, { path: action.default_icon }, this.host.window()) } catch { /* Missing optional icon uses the installation icon. */ }
      }
      const title = typeof action?.default_title === 'string' ? action.default_title : extension.name
      state = { id: extension.id, tabs: {}, title, icon, popup: action?.default_popup, enabled: action?.default_state !== 'disabled' }
      this.states.set(extension.id, state)
    }
    return state
  }
  actionState() { return this.host.extensions().filter(extension => extension.enabled).map(extension => this.state(extension)) }

  isEnabled(extension: Extension, tabId?: number) {
    const state = this.state(extension)
    return (tabId === undefined ? undefined : state.tabs[tabId]?.enabled) ?? state.enabled ?? true
  }

  async request(extension: Extension, method: string, args: unknown[]): Promise<unknown> {
    const [namespace, operation] = method.split('.')
    if (namespace === 'contextMenus') return this.menus.request(extension, operation, args)
    if (namespace !== 'action') throw new Error('Invalid action namespace.')
    if (operation === 'getUserSettings') return { isOnToolbar: extension.pinned === true }
    if (['enable', 'disable', 'isEnabled'].includes(operation)) {
      const tabId = args[0]
      if (tabId !== undefined && (typeof tabId !== 'number' || !this.host.ownsTab(tabId))) throw new Error('No browser tab with this id.')
      if (operation === 'isEnabled') return this.isEnabled(extension, tabId)
      const state = this.state(extension)
      const target = tabId === undefined ? state : (state.tabs[tabId] ??= {})
      target.enabled = operation === 'enable'
      this.host.changed()
      return
    }
    const input = object(args[0] ?? {})
    if (operation === 'openPopup') {
      const parent = this.host.window(), tab = this.host.activeTab()
      if (!parent || !tab || input.windowId !== undefined && input.windowId !== parent.id) throw new Error('No browser window with this id.')
      const width = parent.getContentBounds().width / parent.webContents.getZoomFactor()
      const state = this.state(extension), popup = state.tabs[tab.id]?.popup ?? state.popup
      if (!this.isEnabled(extension, tab.id)) throw new Error('This action is disabled.')
      if (!popup) throw new Error('This action has no popup.')
      if (this.popup?.id === extension.id && this.popup.tabId === tab.id) return this.popup.ready
      return this.openPopup(extension.id, tab, { x: width, y: 0, width: 0, height: 0 }, popup)
    }
    const tabId = input.tabId
    if (tabId !== undefined && (typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || !this.host.ownsTab(tabId))) throw new Error('No browser tab with this id.')
    const state = this.state(extension), tabState = tabId === undefined ? undefined : state.tabs[tabId]
    switch (operation) {
      case 'getTitle': return tabState?.title ?? state.title
      case 'getBadgeText': return tabState?.text ?? state.text ?? ''
      case 'getBadgeBackgroundColor': return colorBytes(tabState?.color ?? state.color ?? '#00000000')
      case 'getBadgeTextColor': {
        const explicit = tabState?.textColor ?? state.textColor
        if (explicit) return colorBytes(explicit)
        const [r, g, b] = colorBytes(tabState?.color ?? state.color ?? '#000000')
        const [red, green, blue] = [r, g, b].map(value => value <= 10 ? value / 3294.6 : ((value / 255 + 0.055) / 1.055) ** 2.4)
        const ink = red * 0.2126 + green * 0.7152 + blue * 0.0722 > 0.179 ? 0 : 255
        return [ink, ink, ink, 255]
      }
      case 'getPopup': {
        const path = tabState?.popup ?? state.popup
        return path ? extensionResourceUrl(extension.id, path).href : ''
      }
    }
    const change: Action = {}
    if (operation === 'setBadgeBackgroundColor' || operation === 'setBadgeTextColor') {
      const color = colorBytes(input.color)
      if (operation === 'setBadgeTextColor' && !color[3]) throw new Error('Badge text must be visible.')
      change[operation === 'setBadgeTextColor' ? 'textColor' : 'color'] = '#' + color.map(channel => channel.toString(16).padStart(2, '0')).join('')
    } else if (operation === 'setIcon') change.icon = readIcon(extension, input, this.host.window())
    else {
      const key = operation === 'setTitle' ? 'title' : operation === 'setBadgeText' ? 'text' : operation === 'setPopup' ? 'popup' : undefined
      if (!key) throw new Error(`Unsupported action operation: ${operation}`)
      const value = input[key]
      if (value === null && key === 'text') change.text = undefined
      else if (typeof value === 'string') change[key] = key === 'popup' && value ? extensionResourceUrl(extension.id, value).href : value
      else throw new Error(`Invalid action ${key}.`)
    }
    if (tabId === undefined) Object.assign(state, change)
    else state.tabs[tabId] = { ...tabState, ...change }
    this.host.changed()
  }

  async activate(extension: Extension, anchor: Rectangle) {
    const tab = this.host.activeTab()
    if (!tab || !this.host.ownsTab(tab.id)) throw new Error('请先打开一个浏览器标签页。')
    if (!this.isEnabled(extension, tab.id)) return
    this.host.grantGesture(extension.id)
    const toggle = this.popup?.id === extension.id
    this.closePopup()
    if (toggle) return
    const state = this.state(extension), popup = state.tabs[tab.id]?.popup ?? state.popup
    if (popup) return this.openPopup(extension.id, tab, anchor, popup)
    this.host.emit(extension.id, 'action.onClicked', this.host.tabInfo(extension.id, tab))
  }
  private openPopup(id: string, tab: WebContents, anchor: Rectangle, path: string) {
    const parent = this.host.window()
    if (!parent || parent.isDestroyed()) throw new Error('Browser window unavailable.')
    this.closePopup()
    const popup = this.popup = new BrowserExtensionPopup(this.host, id, tab.id, parent, anchor, path)
    popup.window.once('closed', () => { if (this.popup === popup) this.popup = undefined })
    return popup.ready
  }
  getContextMenuItems(contents: WebContents, params: ContextMenuParams) { return this.menus.getContextMenuItems(contents, params) }
  closePopup() { this.popup?.close() }
  removeTab(id: number) {
    if (this.popup?.tabId === id) this.closePopup()
    for (const state of this.states.values()) delete state.tabs[id]
  }
  clearMenus(id: string) { this.menus.revoke(id) }
  revoke(id: string) {
    if (this.popup?.id === id) this.closePopup()
    this.states.delete(id); this.menus.revoke(id)
  }
}
