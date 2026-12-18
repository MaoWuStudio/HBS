// SPDX-License-Identifier: MPL-2.0
import { WebContentsView, screen, type BrowserWindow, type Session, type WebContents } from 'electron'
import { randomUUID } from 'node:crypto'
import type { BrowserExtensionSidePanel } from '@shared/browser/browserExtensions'
import { object, type ChromeExtensionManifest } from './browser-extension-packages'

interface Extension { id: string; name: string; icon?: string; manifest: ChromeExtensionManifest }
interface Options { path?: string; enabled: boolean; tabId?: number }
interface Panel { id: string; extension: Extension; tabId?: number; windowId: number; path: string; view: WebContentsView; contents: WebContents; detach: () => void; contextId: string; documentRevision: number; error?: string }
interface Host {
  session: Session; preload: string
  window: () => BrowserWindow | null; activeTab: () => WebContents | null
  ownsTab: (id: number) => boolean
  createTab: (details: { url?: string; active?: boolean }) => Promise<WebContents>
  changed: () => void
  emit: (id: string, name: string, info: unknown) => void
}

/** Extension documents have their own native surface and never enter the browser tab registry. */
export class BrowserExtensionSidePanels {
  private readonly options = new Map<string, Map<number | undefined, Options>>()
  private readonly behavior = new Map<string, boolean>()
  private readonly panels = new Map<string, Panel>()
  private readonly tabSelections = new Map<number, string>()
  private globalSelection?: string
  private presented?: Panel
  private bounds: Electron.Rectangle | null = null
  private viewportId?: string
  private readonly gestures = new Map<string, number>()
  constructor(private readonly host: Host) {}
  grantGesture(id: string) { this.gestures.set(id, Date.now()) }
  private key(id: string, tabId?: number) { return `${id}:${tabId ?? 'window'}` }
  private scope(raw: unknown, required = false) {
    const input = object(raw ?? {})
    if (input.tabId !== undefined && (!Number.isSafeInteger(input.tabId) || !this.host.ownsTab(Number(input.tabId)))) throw new Error('No browser tab with this id.')
    if (input.windowId !== undefined && input.windowId !== this.host.window()?.id) throw new Error('No browser window with this id.')
    if (required && input.tabId === undefined && input.windowId === undefined) throw new Error('Specify tabId or windowId.')
    return input as { tabId?: number; windowId?: number }
  }
  private getOptions(extension: Extension, tabId?: number): Options {
    const manifest = extension.manifest.side_panel
    const path = manifest && typeof manifest === 'object' && 'default_path' in manifest && typeof manifest.default_path === 'string' ? manifest.default_path : undefined
    const records = this.options.get(extension.id)
    return { path, enabled: true, ...records?.get(undefined), ...(tabId === undefined ? {} : records?.get(tabId)) }
  }
  private localUrl(extension: Extension, path: unknown) {
    if (typeof path !== 'string' || !path || /[\x00-\x1f\\]/u.test(path)) throw new Error('Invalid side panel path.')
    const url = new URL(path, `chrome-extension://${extension.id}/`)
    if (url.protocol !== 'chrome-extension:' || url.hostname !== extension.id || url.username || url.password) throw new Error('Side panel path must be within this extension.')
    return url.href
  }
  async request(extension: Extension, method: string, raw: unknown, userGesture = false): Promise<unknown> {
    if (method === 'getLayout') return { side: 'right' }
    if (method === 'getPanelBehavior') return { openPanelOnActionClick: this.behavior.get(extension.id) ?? false }
    if (method === 'setPanelBehavior') {
      const value = object(raw)
      if (value.openPanelOnActionClick !== undefined) {
        if (typeof value.openPanelOnActionClick !== 'boolean') throw new Error('Invalid side panel behavior.')
        this.behavior.set(extension.id, value.openPanelOnActionClick)
      }
      return
    }
    const scope = this.scope(raw, method === 'open' || method === 'close')
    if (method === 'getOptions') return this.getOptions(extension, scope.tabId)
    if (method === 'setOptions') {
      const input = object(raw)
      if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new Error('Invalid side panel enabled value.')
      if (input.path !== undefined) this.localUrl(extension, input.path)
      const records = this.options.get(extension.id) ?? new Map<number | undefined, Options>()
      records.set(scope.tabId, { ...this.getOptions(extension, scope.tabId), ...(scope.tabId === undefined ? {} : { tabId: scope.tabId }), ...(input.path === undefined ? {} : { path: input.path as string }), ...(input.enabled === undefined ? {} : { enabled: input.enabled as boolean }) })
      this.options.set(extension.id, records)
      for (const panel of [...this.panels.values()]) if (panel.extension.id === extension.id && (scope.tabId === undefined || panel.tabId === scope.tabId)) {
        const next = this.getOptions(extension, panel.tabId)
        if (!next.enabled) this.destroy(panel)
        else if (next.path && next.path !== panel.path) { panel.path = next.path; this.load(panel) }
      }
      this.sync(); return
    }
    if (method === 'open') {
      // Chrome's open API requires transient user activation. Native action and
      // context-menu dispatch grant it across the service-worker IPC boundary.
      const gesture = this.gestures.get(extension.id)
      this.gestures.delete(extension.id)
      if (!userGesture && (gesture === undefined || Date.now() - gesture > 5000)) throw new Error('sidePanel.open() requires a user gesture.')
      const tabId = scope.tabId !== undefined && this.options.get(extension.id)?.has(scope.tabId) ? scope.tabId : undefined
      const options = this.getOptions(extension, scope.tabId)
      if (!options.enabled || !options.path) throw new Error('No enabled side panel for this tab.')
      const key = this.key(extension.id, tabId)
      const created = !this.panels.has(key)
      if (created) this.create(extension, options.path, tabId)
      if (tabId === undefined) { this.globalSelection = key; if (scope.tabId !== undefined) this.tabSelections.delete(scope.tabId) }
      else this.tabSelections.set(tabId, key)
      this.sync()
      if (created) this.host.emit(extension.id, 'sidePanel.onOpened', this.info(this.panels.get(key)!))
      return
    }
    if (method === 'close') {
      const key = this.key(extension.id, scope.tabId)
      const panel = this.panels.get(key)
      if (scope.tabId !== undefined && !panel && this.globalSelection === this.key(extension.id)) throw new Error('No tab-specific side panel is open.')
      if (panel) this.destroy(panel)
      this.sync(); return
    }
    throw new Error(`Unsupported side panel operation: ${method}`)
  }
  toggleAction(extension: Extension) {
    if (!this.behavior.get(extension.id)) return false
    const options = this.getOptions(extension, this.host.activeTab()?.id)
    if (!options.enabled || !options.path) return false
    if (this.current()?.extension.id === extension.id) this.closeCurrent()
    else { this.grantGesture(extension.id); void this.request(extension, 'open', { tabId: this.host.activeTab()?.id, windowId: this.host.window()?.id }).catch(error => console.error('[browser-side-panel]', error)) }
    return true
  }
  private create(extension: Extension, path: string, tabId?: number) {
    const win = this.host.window(); if (!win || win.isDestroyed()) throw new Error('Browser window closed.')
    this.localUrl(extension, path)
    const view = new WebContentsView({ webPreferences: { session: this.host.session, preload: this.host.preload, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: true } })
    const panel: Panel = { id: randomUUID(), extension, tabId, windowId: win.id, path, view, contents: view.webContents, detach: () => {}, contextId: randomUUID(), documentRevision: 0 }
    this.panels.set(this.key(extension.id, tabId), panel)
    view.setBackgroundColor('#ffffff'); view.setVisible(false); win.contentView.addChildView(view)
    const contents = view.webContents
    contents.setWindowOpenHandler(({ url }) => { void this.host.createTab({ url }).catch(console.error); return { action: 'deny' } })
    const guardNavigation = (event: { preventDefault: () => void }, url: string) => {
      if (!url.startsWith(`chrome-extension://${extension.id}/`)) { event.preventDefault(); void this.host.createTab({ url }).catch(console.error) }
    }
    contents.on('will-navigate', guardNavigation)
    contents.on('will-redirect', guardNavigation)
    contents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => { if (mainFrame && !inPlace) panel.documentRevision += 1 })
    contents.on('did-fail-load', (_event, code, reason, _url, mainFrame) => { if (mainFrame && code !== -3) { panel.error = reason; this.host.changed() } })
    contents.on('render-process-gone', (_event, details) => { panel.error = details.reason; this.host.changed() })
    contents.once('destroyed', () => { if (this.panels.get(this.key(extension.id, tabId)) === panel) { this.destroy(panel); this.sync() } })
    const closed = () => this.destroy(panel)
    win.once('closed', closed); panel.detach = () => win.off('closed', closed)
    this.load(panel)
  }
  private load(panel: Panel) {
    panel.error = undefined
    void panel.contents.loadURL(this.localUrl(panel.extension, panel.path)).catch(error => {
      if (!panel.contents.isDestroyed() && !String(error).includes('ERR_ABORTED')) { panel.error = String(error); this.host.changed() }
    })
  }
  private current() {
    const tab = this.host.activeTab(), key = tab && this.tabSelections.get(tab.id) || this.globalSelection
    const panel = key && this.panels.get(key)
    if (!panel || tab && !this.getOptions(panel.extension, tab.id).enabled) return undefined
    return panel
  }
  private info(panel: Panel) { return { windowId: panel.windowId, path: panel.path, ...(panel.tabId === undefined ? {} : { tabId: panel.tabId }) } }
  sync() {
    const next = this.current()
    if (this.presented !== next) {
      this.presented = next
      this.host.changed()
    }
    for (const panel of this.panels.values()) {
      const visible = panel === next && panel.id === this.viewportId && this.bounds !== null
      if (visible) panel.view.setBounds(this.bounds!)
      panel.view.setVisible(visible)
    }
  }
  state(): BrowserExtensionSidePanel | undefined {
    const panel = this.current()
    return panel ? { id: panel.id, extensionId: panel.extension.id, title: panel.extension.name, icon: panel.extension.icon, error: panel.error } : undefined
  }
  setBounds(id: unknown, value: unknown) {
    if (typeof id !== 'string' || id !== this.current()?.id) return
    this.viewportId = String(id)
    if (value === null) this.bounds = null
    else {
      const raw = object(value), win = this.host.window()
      if (!win || ['x', 'y', 'width', 'height'].some(key => typeof raw[key] !== 'number' || !Number.isFinite(raw[key]))) throw new Error('Invalid side panel bounds.')
      const zoom = win.webContents.getZoomFactor(), [width, height] = win.getContentSize()
      const x = Math.min(width, Math.max(0, Math.round(Number(raw.x) * zoom))), y = Math.min(height, Math.max(0, Math.round(Number(raw.y) * zoom)))
      this.bounds = { x, y, width: Math.max(0, Math.min(width - x, Math.round(Number(raw.width) * zoom))), height: Math.max(0, Math.min(height - y, Math.round(Number(raw.height) * zoom))) }
      if (!this.bounds.width || !this.bounds.height) this.bounds = null
    }
    this.sync()
  }
  async capture(id: unknown) {
    const panel = this.current(), win = this.host.window()
    if (!panel || panel.id !== id || !win || !panel.view.getVisible()) return undefined
    const revision = panel.documentRevision, bounds = panel.view.getBounds(), image = await panel.contents.capturePage()
    if (this.current() !== panel || panel.documentRevision !== revision || image.isEmpty()) return undefined
    const bytes = image.toPNG({ scaleFactor: Math.max(...image.getScaleFactors()) })
    const scale = screen.getDisplayMatching(win.getBounds()).scaleFactor, ratio = scale * win.webContents.getZoomFactor()
    return { dataUrl: `data:image/png;base64,${bytes.toString('base64')}`, presentation: { x: Math.round(bounds.x * scale) / ratio, y: Math.round(bounds.y * scale) / ratio, width: bytes.readUInt32BE(16) / ratio, height: bytes.readUInt32BE(20) / ratio } }
  }
  contexts(id: string) {
    return [...this.panels.values()].filter(panel => panel.extension.id === id && !panel.contents.isDestroyed()).map(panel => ({ contextType: 'SIDE_PANEL', contextId: panel.contextId, documentUrl: panel.contents.getURL(), documentOrigin: `chrome-extension://${id}`, tabId: -1, windowId: this.host.window()?.id ?? -1, frameId: 0, incognito: false }))
  }
  closeCurrent() { const panel = this.current(); if (panel) this.destroy(panel); this.sync() }
  removeTab(id: number) { for (const panel of [...this.panels.values()]) if (panel.tabId === id) this.destroy(panel); for (const options of this.options.values()) options.delete(id); this.tabSelections.delete(id); this.sync() }
  revoke(id: string) { for (const panel of [...this.panels.values()]) if (panel.extension.id === id) this.destroy(panel); this.options.delete(id); this.behavior.delete(id); this.gestures.delete(id); this.sync() }
  private destroy(panel: Panel) {
    if (this.panels.get(this.key(panel.extension.id, panel.tabId)) !== panel) return
    panel.detach()
    this.panels.delete(this.key(panel.extension.id, panel.tabId))
    if (this.globalSelection === this.key(panel.extension.id, panel.tabId)) this.globalSelection = undefined
    if (panel.tabId !== undefined && this.tabSelections.get(panel.tabId) === this.key(panel.extension.id, panel.tabId)) this.tabSelections.delete(panel.tabId)
    const win = this.host.window(); if (win && !win.isDestroyed()) win.contentView.removeChildView(panel.view)
    if (!panel.contents.isDestroyed()) panel.contents.close()
    this.host.emit(panel.extension.id, 'sidePanel.onClosed', this.info(panel))
  }
}
