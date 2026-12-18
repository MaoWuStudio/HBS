// SPDX-License-Identifier: MPL-2.0
import { randomUUID } from 'node:crypto'
import type { BrowserWindow, Session, WebContents } from 'electron'
import { object, type ChromeExtensionManifest } from './browser-extension-packages'
import { matchesExtensionPattern } from './browser-extension-user-scripts'
import { navigationFrames, observeExtensionNavigation } from './browser-extension-navigation'
import { BrowserExtensionTabLayout } from './browser-extension-tab-layout'
import { BrowserExtensionWindows } from './browser-extension-windows'

interface Extension { id: string; enabled: boolean; permissions: string[]; manifest: ChromeExtensionManifest; allowFileAccess: boolean }
interface Host {
  session: Session
  extensions: () => Extension[]
  window: () => BrowserWindow | null
  activeTab: () => WebContents | null
  createTab: (details: { url?: string; active?: boolean }) => Promise<WebContents>
  selectTab: (contents: WebContents) => void
  navigateTab: (contents: WebContents, url: string) => Promise<void>
  closeTab: (contents: WebContents) => void
  allowedUrl: (url: string) => boolean
  emit: (id: string, event: string, ...args: unknown[]) => void
  searchUrl?: (query: string) => string
  changed?: () => void
  reorderTabs?: (ordered: WebContents[]) => void
  getTabZoom?: (contents: WebContents) => number
  setTabZoom?: (contents: WebContents, factor: number) => void
}
interface Tab {
  id: number; contents: WebContents; windowId: number; url: string; title: string; favicon?: string
  activeGrants: Map<string, string>
  groupId: number; pinned: boolean; openerTabId?: number; lastAccessed: number
  pendingUrl?: string; zoom: number; detach: () => void
}
function zoomOrigin(raw: string) {
  if (!URL.canParse(raw)) return undefined
  const url = new URL(raw)
  return url.origin !== 'null' ? url.origin : url.host ? `${url.protocol}//${url.host}` : undefined
}
function mayRead(extension: Extension, tab: Tab | undefined, url: string) {
  if (extension.permissions.includes('activeTab') && tab?.activeGrants.has(extension.id) && zoomOrigin(url) === tab.activeGrants.get(extension.id)) return true
  return extension.permissions.includes('tabs') || url.startsWith(`chrome-extension://${extension.id}/`)
    || (!url.startsWith('file:') || extension.allowFileAccess) && [...(extension.manifest.host_permissions ?? []), ...extension.permissions].some(pattern => matchesExtensionPattern(pattern, url))
}
function titleMatches(pattern: string, title: string) {
  return new RegExp(`^${pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('.*')}$`, 'u').test(title)
}

export class BrowserExtensionTabs {
  private readonly tabs = new Map<number, Tab>()
  private readonly recent: { sessionId: string; url: string; title: string; windowId: number; index: number; pinned: boolean; lastModified: number }[] = []
  private readonly restoring = new Set<string>()
  private readonly tabIds = new WeakMap<WebContents, number>()
  private selectedId?: number
  private readonly originZoom = new Map<string, number>()
  private readonly layout = new BrowserExtensionTabLayout(this.tabs,
    tabs => this.host.reorderTabs?.(tabs.map(tab => tab.contents)),
    (name, ...args) => this.broadcast(name, () => args),
    (tab, change) => this.updated(tab, change))
  private readonly windows: BrowserExtensionWindows<Extension>
  constructor(private readonly host: Host) {
    this.windows = new BrowserExtensionWindows({
      window: host.window, session: host.session, emit: host.emit,
      current: id => host.extensions().find(item => item.id === id && item.enabled),
      read: (extension, url) => mayRead(extension, undefined, url),
      url: (extension, raw) => this.allowedUrl(extension, raw),
      persistent: () => host.session.isPersistent(),
      tabs: extension => [...this.tabs.values()].map(tab => this.details(extension, tab)),
      broadcast: (name, args) => this.broadcast(name, args),
      open: async (extension, input) => {
        const rawUrls = Array.isArray(input.url) ? input.url : [input.url ?? 'about:blank']
        const urls = rawUrls.map(raw => this.allowedUrl(extension, raw))
        for (const url of urls) await host.createTab({ url })
      },
    })
  }
  private broadcast(name: string, args: (extension: Extension) => unknown[]) {
    for (const extension of this.host.extensions()) {
      if (!extension.enabled) continue
      if (name.startsWith('webNavigation.') && !extension.permissions.includes('webNavigation')) continue
      if (name.startsWith('sessions.') && !extension.permissions.includes('sessions')) continue
      if (name.startsWith('tabGroups.') && !extension.permissions.includes('tabGroups')) continue
      this.host.emit(extension.id, name, ...args(extension))
    }
  }
  private allowedUrl(extension: Extension, raw: unknown) {
    if (typeof raw !== 'string' || !raw) throw new Error('Invalid tab URL.')
    const url = new URL(raw, `chrome-extension://${extension.id}/`).href
    if (!this.host.allowedUrl(url)) throw new Error('该地址不允许在浏览器中打开。')
    return url
  }
  private details(extension: Extension, tab: Tab, reportNavigation = false): Record<string, unknown> {
    const contents = tab.contents
    const active = this.host.activeTab() === contents
    // During did-start-navigation Chromium still reports the old document.
    // The update event identifies the destination; query/get keep the committed
    // and pending documents separate and check their grants independently.
    const url = reportNavigation && tab.pendingUrl ? tab.pendingUrl : tab.url
    const readableUrl = mayRead(extension, tab, url)
    const dimensions = this.host.window()?.getContentBounds()
    return {
      id: tab.id, windowId: tab.windowId, index: [...this.tabs.keys()].indexOf(tab.id),
      active, selected: active, highlighted: active, pinned: tab.pinned, discarded: false, frozen: false, autoDiscardable: true,
      groupId: tab.groupId, splitViewId: -1, lastAccessed: tab.lastAccessed, ...(tab.openerTabId !== undefined && { openerTabId: tab.openerTabId }),
      audible: contents.isCurrentlyAudible(), mutedInfo: { muted: contents.audioMuted }, incognito: !this.host.session.isPersistent(),
      status: tab.pendingUrl || contents.isLoading() ? 'loading' : 'complete', width: dimensions?.width, height: dimensions?.height,
      ...(readableUrl ? { url } : {}),
      ...(tab.pendingUrl && mayRead(extension, tab, tab.pendingUrl) ? { pendingUrl: tab.pendingUrl } : {}),
      ...(readableUrl && mayRead(extension, tab, tab.url) ? { title: tab.title, ...(tab.favicon ? { favIconUrl: tab.favicon } : {}) } : {}),
    }
  }
  private requireTab(id: unknown, defaultActive = false) {
    const key = id === undefined && defaultActive ? this.host.activeTab()?.id : id
    const tab = typeof key === 'number' ? this.tabs.get(key) : undefined
    if (!tab || tab.contents.isDestroyed()) throw new Error('No browser tab with this id.')
    return tab
  }
  grantActiveTab(id: string, contents: WebContents | null) {
    const tab = contents && this.tabs.get(contents.id)
    if (!tab || this.host.activeTab() !== contents || !this.host.extensions().some(ext => ext.id === id && ext.enabled && ext.permissions.includes('activeTab'))) return
    const url = contents.getURL()
    const origin = zoomOrigin(url)
    if (origin && /^https?:/u.test(url) && this.host.allowedUrl(url)) tab.activeGrants.set(id, origin)
  }
  hasActiveTab(id: string, contents: WebContents, origin: string) {
    return this.tabs.get(contents.id)?.activeGrants.get(id) === origin
  }
  revoke(id: string) { this.windows.revoke(id); for (const tab of this.tabs.values()) tab.activeGrants.delete(id) }
  tabInfo(extension: Extension, contents: WebContents) { return this.details(extension, this.requireTab(contents.id)) }
  ownsTab(id: number) { const tab = this.tabs.get(id); return Boolean(tab && !tab.contents.isDestroyed()) }
  *allTabs() { for (const tab of this.tabs.values()) if (!tab.contents.isDestroyed()) yield tab.contents }
  private updated(tab: Tab, change: Record<string, unknown>) {
    for (const extension of this.host.extensions()) {
      if (!extension.enabled) continue
      const info = this.details(extension, tab, true)
      const visible = Object.fromEntries(Object.entries(change).filter(([key]) => Object.hasOwn(info, key)))
      if (Object.keys(visible).length) this.host.emit(extension.id, 'tabs.onUpdated', tab.id, visible, info)
    }
  }
  addTab(contents: WebContents) {
    if (contents.isDestroyed() || contents.session !== this.host.session || this.tabIds.has(contents)) return
    const windowId = this.host.window()?.id ?? -1
    this.windows.observe()
    const tab: Tab = { activeGrants: new Map(), groupId: -1, pinned: false, lastAccessed: Date.now(), contents, windowId, id: contents.id, url: contents.getURL(), title: contents.getTitle(), zoom: this.readZoom(contents), detach: () => {} }
    this.tabs.set(tab.id, tab)
    this.tabIds.set(contents, tab.id)
    const navigation = observeExtensionNavigation(contents, (name, details) => this.broadcast(name, () => [details]), (url, stage) => {
      if (stage === 'start') {
        tab.pendingUrl = url
        this.updated(tab, { url, status: 'loading' })
      } else {
        const publishUrl = url !== (tab.pendingUrl ?? tab.url)
        if (stage === 'commit') {
          for (const [id, origin] of tab.activeGrants) if (zoomOrigin(url) !== origin) tab.activeGrants.delete(id)
          this.restoreNavigationZoom(tab, url)
          tab.favicon = undefined
          tab.title = ''
        }
        tab.pendingUrl = undefined
        tab.url = url
        if (publishUrl) this.updated(tab, { url })
      }
    })
    const title = (_event: Electron.Event, value: string) => { if (tab.title !== value) { tab.title = value; this.updated(tab, { title: value }) } }
    const favicon = (_event: Electron.Event, icons: string[]) => { tab.favicon = icons[0]; this.updated(tab, { favIconUrl: tab.favicon }) }
    const started = () => this.updated(tab, { status: 'loading' })
    const stopped = () => {
      const previous = tab.pendingUrl ?? tab.url
      tab.pendingUrl = undefined
      tab.url = contents.getURL()
      this.updated(tab, { status: 'complete', ...(previous !== tab.url ? { url: tab.url } : {}) })
    }
    const audible = () => this.updated(tab, { audible: contents.isCurrentlyAudible() })
    contents.on('page-title-updated', title)
    contents.on('page-favicon-updated', favicon)
    contents.on('did-start-loading', started)
    contents.on('did-stop-loading', stopped)
    contents.on('media-started-playing', audible)
    contents.on('media-paused', audible)
    tab.detach = () => {
      navigation()
      contents.off('page-title-updated', title)
      contents.off('page-favicon-updated', favicon)
      contents.off('did-start-loading', started)
      contents.off('did-stop-loading', stopped)
      contents.off('media-started-playing', audible)
      contents.off('media-paused', audible)
    }
    this.broadcast('tabs.onCreated', extension => [this.details(extension, tab)])
    if (this.host.activeTab() === contents) this.selectTab(contents)
  }
  selectTab(contents: WebContents) {
    const id = this.tabIds.get(contents)
    if (id === undefined || id === this.selectedId) return
    const previousTabId = this.selectedId
    this.selectedId = id
    const tab = this.tabs.get(id)!
    tab.lastAccessed = Date.now()
    this.host.changed?.()
    this.broadcast('tabs.onHighlighted', () => [{ tabIds: [id], windowId: tab.windowId }])
    this.broadcast('tabs.onActivated', () => [{ tabId: id, windowId: this.tabs.get(id)?.windowId, ...(previousTabId === undefined ? {} : { previousTabId }) }])
  }
  removeTab(contents: WebContents) {
    const id = this.tabIds.get(contents)
    if (id === undefined) return
    const tab = this.tabs.get(id)!
    tab.detach()
    this.tabs.delete(id)
    this.layout.removeEmpty()
    for (const other of this.tabs.values()) if (other.openerTabId === id) delete other.openerTabId
    this.tabIds.delete(contents)
    if (id === this.selectedId) this.selectedId = undefined
    this.broadcast('tabs.onRemoved', () => [id, { windowId: tab.windowId, isWindowClosing: this.host.window()?.isDestroyed() ?? true }])
  }
  createdNavigationTarget(opener: WebContents, child: WebContents, url: string, referrer?: string) {
    if (!this.tabIds.has(opener) || !this.tabIds.has(child)) return
    this.requireTab(child.id).openerTabId = opener.id
    const frames = opener.mainFrame.framesInSubtree.filter(frame => !frame.detached && !frame.isDestroyed())
    const referrers = frames.filter(frame => frame.url === referrer)
    const source = child.opener && frames.includes(child.opener) ? child.opener : referrers.length === 1 ? referrers[0] : undefined
    this.broadcast('webNavigation.onCreatedNavigationTarget', () => [{ sourceTabId: opener.id, sourceFrameId: source ? (source.parent ? source.frameTreeNodeId : 0) : -1, sourceProcessId: source?.processId ?? -1, tabId: child.id, url, timeStamp: Date.now() }])
  }
  private readZoom(contents: WebContents) { return this.host.getTabZoom?.(contents) ?? contents.getZoomFactor() }
  private applyZoom(contents: WebContents, factor: number) {
    if (this.host.setTabZoom) this.host.setTabZoom(contents, factor)
    else contents.setZoomFactor(factor)
    this.zoomChanged(contents)
  }
  private restoreNavigationZoom(tab: Tab, url: string) {
    const mode = tab.contents.getZoomMode()
    if (mode === 'disabled') return
    const previousOrigin = zoomOrigin(tab.url)
    const nextOrigin = zoomOrigin(url)
    const next = nextOrigin ? this.originZoom.get(nextOrigin) : undefined
    if (mode === 'default' && next === undefined && (!previousOrigin || !this.originZoom.has(previousOrigin))) return
    if (mode !== 'default') tab.contents.setZoomMode('default')
    this.applyZoom(tab.contents, next ?? 1)
  }
  private zoomSettings(contents: WebContents) {
    const mode = contents.getZoomMode()
    return { mode: mode === 'default' || mode === 'isolated' ? 'automatic' : mode, scope: mode === 'default' ? 'per-origin' : 'per-tab', defaultZoomFactor: 1 }
  }
  zoomChanged(contents: WebContents) {
    const tab = this.tabs.get(contents.id)
    if (!tab) return
    const oldZoomFactor = tab.zoom, newZoomFactor = this.readZoom(contents)
    tab.zoom = newZoomFactor
    if (oldZoomFactor !== newZoomFactor) this.broadcast('tabs.onZoomChange', () => [{ tabId: tab.id, oldZoomFactor, newZoomFactor, zoomSettings: this.zoomSettings(contents) }])
  }
  private zoom(method: string, args: unknown[]) {
    const set = method === 'tabs.setZoom' || method === 'tabs.setZoomSettings'
    const tab = this.requireTab(set && args.length === 1 ? undefined : args[0], true).contents
    if (method === 'tabs.getZoom') return this.readZoom(tab)
    if (method === 'tabs.getZoomSettings') return this.zoomSettings(tab)
    const value = args.at(-1)
    if (method === 'tabs.setZoom') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw new Error('Invalid zoom factor.')
      if (tab.getZoomMode() === 'disabled') throw new Error('Zoom is disabled for this tab.')
      this.applyZoom(tab, value || 1)
      const origin = zoomOrigin(tab.getURL())
      if (tab.getZoomMode() === 'default' && origin) {
        const factor = this.readZoom(tab)
        if (factor === 1) this.originZoom.delete(origin)
        else this.originZoom.set(origin, factor)
        for (const peer of this.allTabs()) {
          if (peer !== tab && peer.getZoomMode() === 'default' && zoomOrigin(peer.getURL()) === origin) this.applyZoom(peer, factor)
        }
      }
    } else {
      const { mode = 'automatic', scope } = object(value)
      if (!['automatic', 'manual', 'disabled'].includes(String(mode)) || scope !== undefined && scope !== 'per-origin' && scope !== 'per-tab' || mode !== 'automatic' && scope === 'per-origin') throw new Error('Invalid zoom settings.')
      tab.setZoomMode(mode === 'manual' || mode === 'disabled' ? mode : scope === 'per-tab' ? 'isolated' : 'default')
      if (mode === 'disabled') this.applyZoom(tab, 1)
    }
    this.zoomChanged(tab)
  }
  private query(extension: Extension, raw: unknown, sender?: WebContents) {
    const query = object(raw)
    const patterns = query.url === undefined ? undefined : Array.isArray(query.url) ? query.url : [query.url]
    if (patterns?.some(pattern => typeof pattern !== 'string') || query.title !== undefined && typeof query.title !== 'string') throw new Error('Invalid tab query.')
    const current = this.windows.currentId(extension, sender), focused = this.windows.lastId(extension)
    const tabs = [...this.tabs.values()].map(tab => this.details(extension, tab))
    return tabs.concat(this.windows.tabs(extension)).filter(tab => {
      if (patterns?.length && ![tab.url, tab.pendingUrl].some(url => typeof url === 'string' && patterns.some(pattern => matchesExtensionPattern(pattern, url)))) return false
      if (typeof query.title === 'string' && query.title && (typeof tab.title !== 'string' || !titleMatches(query.title, tab.title))) return false
      const type = this.windows.type(tab.windowId)
      if (query.windowType !== undefined && query.windowType !== type || query.windowId !== undefined && (query.windowId === -2 ? current : query.windowId) !== tab.windowId) return false
      if (query.currentWindow !== undefined && query.currentWindow !== (tab.windowId === current) || query.lastFocusedWindow !== undefined && query.lastFocusedWindow !== (tab.windowId === focused)) return false
      if (query.muted !== undefined && query.muted !== object(tab.mutedInfo).muted) return false
      return ['active', 'audible', 'pinned', 'highlighted', 'discarded', 'frozen', 'autoDiscardable', 'status', 'index', 'groupId'].every(key => query[key] === undefined || query[key] === tab[key])
    })
  }
  rememberClosed(contents: WebContents, url: string) {
    const tab = this.tabs.get(contents.id)
    if (!tab || tab.url !== url || !/^https?:/u.test(url) || !this.host.session.isPersistent()) return
    this.recent.unshift({ sessionId: randomUUID(), url, title: tab.title, windowId: tab.windowId,
      index: [...this.tabs.keys()].indexOf(tab.id), pinned: tab.pinned, lastModified: Math.floor(Date.now() / 1000) })
    // Chrome sessions.MAX_SESSION_RESULTS
    this.recent.splice(25)
    this.broadcast('sessions.onChanged', () => [])
  }
  forgetClosed(urls?: Set<string>) {
    const before = this.recent.length
    for (let i = before - 1; i >= 0; i--) if (!urls || urls.has(this.recent[i].url)) this.recent.splice(i, 1)
    if (before !== this.recent.length) this.broadcast('sessions.onChanged', () => [])
  }
  private async sessions(extension: Extension, method: string, arg: unknown) {
    if (!extension.permissions.includes('sessions')) throw new Error('扩展尚未获准使用 sessions。')
    if (method === 'sessions.getDevices') return []
    if (method === 'sessions.getRecentlyClosed') {
      const { maxResults = 25 } = object(arg ?? {})
      if (typeof maxResults !== 'number' || !Number.isInteger(maxResults) || maxResults < 0 || maxResults > 25) throw new Error('Invalid session count.')
      return this.recent.slice(0, maxResults).map(({ lastModified, title, url, ...metadata }) => ({
        lastModified, tab: { ...metadata, active: false, highlighted: false, incognito: false, groupId: -1, discarded: false,
          ...(mayRead(extension, undefined, url) && { title, url }) },
      }))
    }
    if (method !== 'sessions.restore') throw new Error('Unknown session operation.')
    const entry = arg === undefined ? this.recent[0] : this.recent.find(row => row.sessionId === arg)
    if (!entry || this.restoring.has(entry.sessionId)) throw new Error('No closed tab with this session id.')
    this.restoring.add(entry.sessionId)
    try {
      const url = this.allowedUrl(extension, entry.url)
      const contents = await this.host.createTab({ url, active: true })
      const tab = this.requireTab(contents.id)
      if (entry.pinned) this.layout.pin(tab, true)
      const boundary = [...this.tabs.values()].filter(other => other.pinned && other !== tab).length
      this.layout.move([tab], { index: entry.pinned ? Math.min(entry.index, boundary) : Math.max(entry.index, boundary) })
      const index = this.recent.indexOf(entry)
      if (index >= 0) this.recent.splice(index, 1)
      this.broadcast('sessions.onChanged', () => [])
      return { lastModified: entry.lastModified, tab: this.details(extension, tab) }
    } finally { this.restoring.delete(entry.sessionId) }
  }
  private selected(raw: unknown) {
    const ids = Array.isArray(raw) ? raw : [raw]
    if (!ids.length) throw new Error('No tabs specified.')
    return [...new Set(ids.map(id => this.requireTab(id)))]
  }
  async request(extension: Extension, method: string, args: unknown[], sender?: WebContents) {
    if (method === 'search.query') {
      const { text, tabId, disposition } = object(args[0])
      if (!this.host.searchUrl || !extension.permissions.includes('search') || typeof text !== 'string' || !text.trim()
        || tabId !== undefined && disposition !== undefined) throw new Error('Invalid search request.')
      const url = this.host.searchUrl(text)
      if (disposition === 'NEW_WINDOW') await this.windows.request(extension, 'windows.create', [{ url }], sender)
      else if (disposition === 'NEW_TAB') await this.request(extension, 'tabs.create', [{ url }], sender)
      else if (disposition === undefined || disposition === 'CURRENT_TAB') {
        await this.request(extension, 'tabs.update', tabId === undefined ? [{ url }] : [tabId, { url }], sender)
      } else throw new Error('Invalid search disposition.')
      return
    }
    if (method.startsWith('sessions.')) return this.sessions(extension, method, args[0])
    if (method.startsWith('tabGroups.')) {
      if (!extension.permissions.includes('tabGroups')) throw new Error('扩展尚未获准使用 tabGroups。')
      return this.layout.request(method, args)
    }
    if (method === 'tabs.group') {
      const options = object(args[0])
      return this.layout.groupTabs(this.selected(options.tabIds), options)
    }
    if (method === 'tabs.ungroup') return this.layout.ungroup(this.selected(args[0]))
    if (method === 'tabs.move') {
      const selected = this.selected(args[0])
      this.layout.move(selected, object(args[1]))
      const moved = selected.map(tab => this.details(extension, tab))
      return moved.length === 1 ? moved[0] : moved
    }
    if (method === 'tabs.goBack' || method === 'tabs.goForward') {
      const history = this.requireTab(args[0], true).contents.navigationHistory
      const back = method === 'tabs.goBack'
      if (back ? !history.canGoBack() : !history.canGoForward()) throw new Error('No navigation entry available.')
      if (back) history.goBack()
      else history.goForward()
      return
    }
    if (method === 'tabs.duplicate') {
      const source = this.requireTab(args[0])
      const url = this.allowedUrl(extension, source.contents.getURL())
      const tab = this.requireTab((await this.host.createTab({ url, active: true })).id)
      if (this.ownsTab(source.id)) {
        this.layout.pin(tab, source.pinned)
        this.layout.move([tab], { index: [...this.tabs.values()].filter(other => other !== tab).indexOf(source) + 1 })
        if (source.groupId !== -1 && tab.groupId !== source.groupId) this.layout.groupTabs([tab], { groupId: source.groupId })
      }
      return this.details(extension, tab)
    }
    if (method.startsWith('windows.')) return this.windows.request(extension, method, args, sender)
    if (method.startsWith('webNavigation.')) {
      if (!extension.permissions.includes('webNavigation')) throw new Error('扩展尚未获准使用 webNavigation。')
      const { tabId, documentId } = object(args[0])
      if (method === 'webNavigation.getFrame' && tabId === undefined && typeof documentId === 'string') {
        for (const tab of this.allTabs()) {
          const frame = navigationFrames(tab, method, args[0])
          if (frame) return frame
        }
        return null
      }
      if (typeof tabId !== 'number' || !Number.isSafeInteger(tabId)) throw new Error('Invalid tab id.')
      return navigationFrames(this.tabs.get(tabId)?.contents, method, args[0])
    }
    if (method === 'tabs.query') return this.query(extension, args[0] ?? {}, sender)
    if (method === 'tabs.get' || method === 'tabs.getCurrent') {
      const id = method === 'tabs.get' ? args[0] : sender?.id
      const popup = this.windows.tabs(extension).find(item => item.id === id)
      if (popup) return popup
    }
    if (method === 'tabs.get') return this.details(extension, this.requireTab(args[0]))
    if (method === 'tabs.getCurrent') return sender && this.tabIds.has(sender) ? this.tabInfo(extension, sender) : undefined
    if (method === 'tabs.create' || method === 'tabs.update') {
      const create = method === 'tabs.create'
      const properties = object(args[create || args.length === 1 ? 0 : 1] ?? {})
      const { active, muted, pinned, index, openerTabId } = properties
      if (pinned !== undefined && typeof pinned !== 'boolean' || index !== undefined && (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0)) throw new Error('Invalid tab properties.')
      const opener = openerTabId === undefined ? undefined : this.requireTab(openerTabId)
      if (active !== undefined && typeof active !== 'boolean' || muted !== undefined && typeof muted !== 'boolean') throw new Error('Invalid tab properties.')
      const url = properties.url === undefined ? undefined : this.allowedUrl(extension, properties.url)
      if (create) {
        if (properties.windowId !== undefined && properties.windowId !== -2 && properties.windowId !== this.host.window()?.id) throw new Error('No browser window with this id.')
        const contents = await this.host.createTab({ url, active })
        const tab = this.requireTab(contents.id)
        if (opener && this.ownsTab(opener.id)) tab.openerTabId = opener.id
        if (pinned === true) this.layout.pin(tab, true)
        if (typeof index === 'number') {
          const prefix = [...this.tabs.values()].filter(other => other.pinned && other !== tab).length
          this.layout.move([tab], { index: pinned ? Math.min(prefix, index) : Math.max(prefix, index) })
        }
        return this.details(extension, tab)
      }
      const popup = this.windows.popup(extension, args.length === 1 ? sender?.id : args[0])
      if (popup) return this.windows.updateTab(extension, popup, properties)
      const tab = this.requireTab(args.length === 1 ? undefined : args[0], true)
      if (opener === tab) throw new Error('A tab cannot be its own opener.')
      if (opener) tab.openerTabId = opener.id
      if (typeof pinned === 'boolean') this.layout.pin(tab, pinned)
      if (url) await this.host.navigateTab(tab.contents, url)
      if (active === true) this.host.selectTab(tab.contents)
      if (typeof muted === 'boolean') { tab.contents.setAudioMuted(muted); this.updated(tab, { mutedInfo: { muted } }) }
      return this.details(extension, tab)
    }
    if (method === 'tabs.remove') {
      const ids = Array.isArray(args[0]) ? args[0] : [args[0]]
      for (const tab of new Set(ids.map(id => this.windows.popup(extension, id) ?? this.requireTab(id)))) {
        if ('contents' in tab) this.host.closeTab(tab.contents)
        else tab.close()
      }
      return
    }
    if (['tabs.getZoom', 'tabs.setZoom', 'tabs.getZoomSettings', 'tabs.setZoomSettings'].includes(method)) return this.zoom(method, args)
    throw new Error(`Unknown tabs method: ${method}`)
  }
}
