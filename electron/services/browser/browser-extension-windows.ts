// SPDX-License-Identifier: MPL-2.0
import { BrowserWindow, type Session, type WebContents } from 'electron'
import { object } from './browser-extension-packages'

interface WindowHost<T> {
  window: () => BrowserWindow | null
  tabs: (extension: T) => Record<string, unknown>[]
  broadcast: (name: string, args: (extension: T) => unknown[]) => void
  open: (extension: T, input: Record<string, unknown>) => Promise<void>
  session: Session
  url: (extension: T, value: unknown) => string
  emit: (id: string, name: string, ...args: unknown[]) => void
  read: (extension: T, url: string) => boolean
  current: (id: string) => T | undefined
  persistent: () => boolean
}

export class BrowserExtensionWindows<T extends { id: string }> {
  private readonly popups = new Map<number, { owner: string; window: BrowserWindow; tabId: number; accessed: number; type: 'normal' | 'popup' }>()
  private lastFocused?: number
  private observed?: BrowserWindow
  private detach?: () => void
  constructor(private readonly host: WindowHost<T>) {}

  private owned(extension: T) {
    return [...this.popups.values()].filter(item => item.owner === extension.id && !item.window.isDestroyed())
  }
  popup(extension: T, tabId: unknown) {
    return this.owned(extension).find(item => item.tabId === tabId)?.window
  }
  currentId(extension: T, sender?: WebContents) {
    return this.popup(extension, sender?.id)?.id ?? (sender ? this.host.window()?.id : this.lastId(extension))
  }
  lastId(extension: T) {
    return this.owned(extension).find(item => item.window.id === this.lastFocused)?.window.id ?? this.host.window()?.id
  }
  revoke(id: string) {
    for (const entry of this.popups.values()) if (entry.owner === id && !entry.window.isDestroyed()) entry.window.destroy()
  }
  type(id: unknown) { return typeof id === 'number' ? this.popups.get(id)?.type ?? 'normal' : 'normal' }
  private popupTab(win: BrowserWindow, extension: T): Record<string, unknown> {
    const contents = win.webContents, url = contents.getURL()
    const { width, height } = win.getContentBounds()
    return {
      id: contents.id, windowId: win.id, index: 0, active: true, selected: true, highlighted: true, pinned: false,
      groupId: -1, splitViewId: -1, width, height, discarded: false, frozen: false, autoDiscardable: false,
      incognito: !this.host.persistent(), status: contents.isLoading() ? 'loading' : 'complete',
      lastAccessed: this.popups.get(win.id)?.accessed, audible: contents.isCurrentlyAudible(), mutedInfo: { muted: contents.audioMuted },
      ...(this.host.read(extension, url) && { url, title: contents.getTitle() }),
    }
  }
  tabs(extension: T) { return this.owned(extension).map(item => this.popupTab(item.window, extension)) }
  private info(win: BrowserWindow, extension: T, populate = false) {
    const popup = this.popups.has(win.id)
    const { x: left, y: top, width, height } = win.getBounds()
    return {
      id: win.id, type: this.type(win.id), focused: win.isFocused(), left, top, width, height,
      state: win.isFullScreen() ? 'fullscreen' : win.isMaximized() ? 'maximized' : win.isMinimized() ? 'minimized' : 'normal',
      alwaysOnTop: win.isAlwaysOnTop(), incognito: !this.host.persistent(),
      ...(populate ? { tabs: popup ? [this.popupTab(win, extension)] : this.host.tabs(extension) } : {}),
    }
  }
  observe() {
    const win = this.host.window()
    if (!win || win.isDestroyed() || win === this.observed) return
    this.detach?.()
    const id = win.id
    const focus = () => { this.lastFocused = id; this.host.broadcast('windows.onFocusChanged', () => [id]) }
    const blur = () => this.host.broadcast('windows.onFocusChanged', () => [-1])
    const boundsChanged = () => this.host.broadcast('windows.onBoundsChanged', extension => [this.info(win, extension)])
    const closed = () => {
      this.detach?.()
      for (const popup of this.popups.values()) if (!popup.window.isDestroyed()) popup.window.destroy()
      this.host.broadcast('windows.onRemoved', () => [id])
    }
    this.observed = win
    win.on('focus', focus)
    win.on('blur', blur)
    win.on('resize', boundsChanged)
    win.on('move', boundsChanged)
    win.on('closed', closed)
    this.detach = () => {
      this.observed = undefined
      this.detach = undefined
      win.off('focus', focus)
      win.off('blur', blur)
      win.off('resize', boundsChanged)
      win.off('move', boundsChanged)
      win.off('closed', closed)
    }
    this.host.broadcast('windows.onCreated', extension => [this.info(win, extension)])
  }

  private popupUrl(extension: T, input: unknown) {
    const url = this.host.url(extension, input)
    if (!/^https?:/u.test(url) && url !== 'about:blank' && !url.startsWith('chrome-extension://' + extension.id + '/')) throw new Error('Invalid extension popup URL.')
    return url
  }
  async updateTab(extension: T, win: BrowserWindow, input: Record<string, unknown>) {
    if (input.url !== undefined) await win.loadURL(this.popupUrl(extension, input.url))
    if (input.active === true) win.focus()
    if (typeof input.muted === 'boolean') win.webContents.setAudioMuted(input.muted)
    return this.popupTab(win, extension)
  }
  private async createWindow(extension: T, input: Record<string, unknown>, type: 'normal' | 'popup') {
    const urls = Array.isArray(input.url) ? input.url : [input.url ?? 'about:blank']
    if (urls.length !== 1 || input.tabId !== undefined) throw new Error('An independent window requires one URL.')
    const url = this.popupUrl(extension, urls[0])
    const win = new BrowserWindow({ show: false, autoHideMenuBar: true,
      webPreferences: { session: this.host.session, sandbox: true, contextIsolation: true, nodeIntegration: false } })
    const contents = win.webContents, id = win.id, owner = extension.id, tabId = contents.id
    const entry = { window: win, owner, tabId, accessed: Date.now(), type }
    try {
      this.update(win, { ...input, focused: undefined })
      this.popups.set(id, entry)
      const allowed = (raw: string) => {
        try { return Boolean(this.host.current(owner)) && this.popupUrl(extension, raw) === raw } catch { return false }
      }
      contents.setWindowOpenHandler(({ url: target }) => {
        if (allowed(target)) void this.host.open(extension, { url: target }).catch(console.error)
        return { action: 'deny' }
      })
      contents.on('will-navigate', event => { if (!allowed(event.url)) event.preventDefault() })
      contents.on('will-redirect', event => { if (event.isMainFrame && !allowed(event.url)) event.preventDefault() })
      const emit = (name: string, ...args: unknown[]) => this.host.emit(owner, name, ...args)
      win.on('focus', () => { this.lastFocused = id; entry.accessed = Date.now(); emit('windows.onFocusChanged', id) })
      win.on('blur', () => emit('windows.onFocusChanged', -1))
      win.once('closed', () => {
        this.popups.delete(id)
        if (this.lastFocused === id) this.lastFocused = undefined
        emit('tabs.onRemoved', tabId, { windowId: id, isWindowClosing: true })
        emit('windows.onRemoved', id)
      })
      const bounds = () => { if (!win.isDestroyed()) emit('windows.onBoundsChanged', this.info(win, extension)) }
      win.on('resize', bounds)
      win.on('move', bounds)
      const changed = () => {
        const current = this.host.current(owner)
        if (!current || win.isDestroyed()) return
        const tab = this.popupTab(win, current)
        emit('tabs.onUpdated', tabId, { status: tab.status, ...(typeof tab.url === 'string' && { url: tab.url, title: tab.title }) }, tab)
      }
      contents.on('did-start-loading', changed)
      contents.on('did-stop-loading', changed)
      emit('windows.onCreated', this.info(win, extension))
      emit('tabs.onCreated', this.popupTab(win, extension))
      await win.loadURL(url)
      if (win.isDestroyed()) throw new Error('Window closed.')
      if (input.focused === false) win.showInactive()
      else win.show()
      return this.info(win, this.host.current(owner) ?? extension, true)
    } catch (error) {
      this.popups.delete(id)
      if (!win.isDestroyed()) win.destroy()
      throw error
    }
  }
  async request(extension: T, method: string, args: unknown[], sender?: WebContents) {
    const parent = this.host.window()
    if (!parent || parent.isDestroyed()) {
      if (method === 'windows.getAll') return []
      throw new Error('No browser window.')
    }
    const byId = ['windows.get', 'windows.remove', 'windows.update'].includes(method)
    const input = object(args[byId ? 1 : 0] ?? {})
    if (input.populate !== undefined && typeof input.populate !== 'boolean' || input.windowTypes !== undefined && (!Array.isArray(input.windowTypes) || input.windowTypes.some(type => typeof type !== 'string'))) throw new Error('Invalid window query.')
    const types = input.windowTypes
    const show = (win: BrowserWindow) => types === undefined || types.includes(this.type(win.id))
    const windows = [parent, ...this.owned(extension).map(item => item.window)]
    if (method === 'windows.getAll') return windows.filter(show).map(win => this.info(win, extension, input.populate === true))
    if (method === 'windows.create') {
      if (input.incognito === true) throw new Error('Incognito windows are unavailable.')
      if (input.focused !== undefined && typeof input.focused !== 'boolean') throw new Error('Invalid window focus.')
      if (input.type === 'popup' || input.type === 'panel') return this.createWindow(extension, input, 'popup')
      if (input.type !== undefined && input.type !== 'normal') throw new Error('Invalid window type.')
      if (!Array.isArray(input.url) || input.url.length === 1) return this.createWindow(extension, input, 'normal')
      // Multiple URLs need the workbench's tab strip.
      await this.host.open(extension, input)
      return this.info(parent, extension, true)
    }
    const requested = byId && args[0] !== -2 ? args[0] : method === 'windows.getLastFocused' ? this.lastId(extension) : this.currentId(extension, sender)
    const win = windows.find(item => item.id === requested)
    if (!win || !show(win)) throw new Error('No browser window with this id.')
    if (method === 'windows.remove') {
      if (win === parent) throw new Error('此窗口还包含鸿宝书工作区，请通过浏览器标签页关闭页面。')
      win.close()
      return
    }
    if (['windows.get', 'windows.getCurrent', 'windows.getLastFocused'].includes(method)) return this.info(win, extension, input.populate === true)
    if (method !== 'windows.update') throw new Error('Unknown windows method.')
    this.update(win, input)
    return this.info(win, extension)
  }

  private update(win: BrowserWindow, input: Record<string, unknown>) {
    if (input.focused !== undefined && typeof input.focused !== 'boolean') throw new Error('Invalid window focus.')
    const current = win.getBounds()
    const bounds = { ...current }
    for (const [property, key] of [['left', 'x'], ['top', 'y'], ['width', 'width'], ['height', 'height']] as const) {
      const value = input[property]
      if (value === undefined) continue
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || (key === 'width' || key === 'height') && value <= 0) throw new Error('Invalid window bounds.')
      bounds[key] = value
    }
    switch (input.state) {
      case undefined: break
      case 'maximized': win.maximize(); break
      case 'minimized': win.minimize(); break
      case 'fullscreen': win.setFullScreen(true); break
      case 'normal':
        if (win.isFullScreen()) win.setFullScreen(false)
        if (win.isMinimized()) win.restore()
        if (win.isMaximized()) win.unmaximize()
        break
      default: throw new Error('Invalid window state.')
    }
    if (Object.keys(current).some(key => current[key as keyof typeof current] !== bounds[key as keyof typeof bounds])) win.setBounds(bounds)
    if (input.focused === true) win.focus()
    if (input.focused === false) win.blur()
  }
}
