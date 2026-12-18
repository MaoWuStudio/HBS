// SPDX-License-Identifier: MPL-2.0
import { app, dialog, ipcMain, nativeImage, type BrowserWindow, type DownloadItem, type Session, type WebContents } from 'electron'
import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { BrowserExtensionNetwork } from './browser-extension-network'
import { BrowserExtensionDownloadRequests } from './browser-extension-download-requests'
import { BrowserExtensionHistory, type ExtensionHistoryStore } from './browser-extension-history'
import { BrowserExtensionDebugger } from './browser-extension-debugger'
import { BrowserExtensionNativeMessaging } from './browser-extension-native-messaging'
import { BrowserExtensionBookmarks } from './browser-extension-bookmarks'
import { BrowserExtensionTabs } from './browser-extension-tabs'
import { contentInjection, injectFrames } from './browser-extension-injection'
import { frameInfo, recordFragmentNavigation } from './browser-extension-navigation'
import { BrowserExtensionActions } from './browser-extension-actions'
import { BrowserExtensionServices } from './browser-extension-services'
import { BrowserExtensionEvents, extensionApiPermission, ownsExtensionSource, sourceSession, type ExtensionEvent } from './browser-extension-events'
import { object, strings } from './browser-extension-packages'
import { BrowserExtensionUserScripts, matchesExtensionPattern, type UserScriptExtension } from './browser-extension-user-scripts'
import type { BrowserDebugger } from './browser-debugger'
import { readConfigDocument, writeConfigDocumentAtomically } from '../config/config-file-persistence'
import type { BrowserWorkbenchDownloadEntry } from '@shared/browser/browserWorkbench'
import { BrowserExtensionSidePanels } from './browser-extension-side-panels'
import { coversSite, declaredOptional, extensionSites, isOrigin, permissionLabel } from './browser-extension-permissions'

interface RuntimeExtension extends UserScriptExtension { name: string; icon?: string; pinned: boolean; permissions: string[] }
interface InstallDetails { reason: 'install' | 'update'; previousVersion?: string }
interface CompatibilityHost {
  session: Session; directory: string; preload: string
  extensions: () => RuntimeExtension[]
  window: () => BrowserWindow | null
  activeTab: () => WebContents | null
  createTab: (details: { url?: string; active?: boolean }) => Promise<WebContents>
  navigateTab: (contents: WebContents, url: string) => Promise<void>
  selectTab: (contents: WebContents) => void
  closeTab: (contents: WebContents) => void
  captureVisibleTab?: (contents: WebContents) => Promise<string>
  reorderTabs?: (ordered: WebContents[]) => void
  getTabZoom?: (contents: WebContents) => number
  setTabZoom?: (contents: WebContents, factor: number) => void
  allowedUrl: (url: string) => boolean
  download: (item: DownloadItem, filename?: string, ask?: boolean) => BrowserWorkbenchDownloadEntry
  downloads: () => BrowserWorkbenchDownloadEntry[]
  downloadAction: (id: string, operation: 'pause' | 'resume' | 'cancel' | 'open' | 'show' | 'remove') => Promise<unknown>
  openDownloadDirectory: () => Promise<unknown>
  changed: () => void
  privateObservation: (contents: WebContents, payload: unknown, frame: Electron.WebFrameMain) => void
  searchUrl?: (query: string) => string
  reload?: (id: string) => Promise<void>
  history?: ExtensionHistoryStore
  publicTab?: (contents: WebContents) => boolean
  debuggerFor: (contents: WebContents) => BrowserDebugger
  setOptionalPermissions: (id: string, permissions: string[], remove: boolean) => void
}
const runtimes = new WeakMap<Session, BrowserExtensionCompatibility>()
let ipcInstalled = false

export class BrowserExtensionCompatibility {
  private readonly captures = new Map<string, number[]>()
  private readonly scriptingTokens = new Map<string, string>()
  private readonly history?: BrowserExtensionHistory
  private readonly debuggerApi: BrowserExtensionDebugger
  private readonly nativeMessaging: BrowserExtensionNativeMessaging
  private readonly bookmarks: BrowserExtensionBookmarks
  private readonly tabs: BrowserExtensionTabs
  private readonly actions: BrowserExtensionActions
  private readonly services: BrowserExtensionServices
  private readonly events: BrowserExtensionEvents
  readonly sidePanels: BrowserExtensionSidePanels
  readonly scripts: BrowserExtensionUserScripts
  readonly network: BrowserExtensionNetwork
  private readonly downloadRequests: BrowserExtensionDownloadRequests
  private readonly downloadIds = new Map<string, number>()
  private nextDownloadId = 1
  private readonly workers = new WeakSet<Electron.ServiceWorkerMain>()
  private highestWorkerVersion = -1
  private readonly retiredThrough = new Map<string, number>()
  private readonly tabCleanups = new WeakMap<WebContents, () => void>()
  private readonly installEvents = new Map<string, { token: string; details: InstallDetails | null }>()
  constructor(private readonly host: CompatibilityHost) {
    this.events = new BrowserExtensionEvents(host.session, (id, name, subscribing) => {
      const extension = host.extensions().find(item => item.id === id && item.enabled)
      const required = extensionApiPermission(name)
      // Listeners may be installed before requesting an optional
      // permission. Delivery always rechecks the actual grant.
      return Boolean(extension && (!required || extension.permissions.includes(required)
        || subscribing && declaredOptional(extension.manifest, required)))
    })
    const emit = (id: string, name: string, ...args: unknown[]) => this.emit(id, name, ...args)
    if (host.history) this.history = new BrowserExtensionHistory(host.history, (name, value) => {
      if (name === 'history.onVisitRemoved') {
        const info = object(value)
        this.tabs.forgetClosed(info.allHistory ? undefined : new Set(strings(info.urls)))
      }
      for (const item of host.extensions()) if (item.enabled && item.permissions.includes('history')) emit(item.id, name, value)
    })
    this.downloadRequests = new BrowserExtensionDownloadRequests(host.session, host.allowedUrl)
    this.nativeMessaging = new BrowserExtensionNativeMessaging(path.dirname(host.directory), host.window)
    this.bookmarks = new BrowserExtensionBookmarks(path.join(host.directory, 'bookmarks.json'), (name, ...args) => {
      for (const item of host.extensions()) if (item.enabled && item.permissions.includes('bookmarks')) emit(item.id, name, ...args)
    })
    this.tabs = new BrowserExtensionTabs({ ...host, emit })
    this.debuggerApi = new BrowserExtensionDebugger({ emit, debuggerFor: host.debuggerFor, tabs: () => this.tabs.allTabs(),
      accessible: (id, tab) => {
        const ext = host.extensions().find(item => item.id === id && item.enabled && item.permissions.includes('debugger'))
        const url = tab.getURL()
        return !!ext && this.tabs.ownsTab(tab.id) && host.publicTab?.(tab) === true && /^https?:/u.test(url) && host.allowedUrl(url)
          && (extensionSites(ext.manifest, ext.grants).some(pattern => matchesExtensionPattern(pattern, url))
            || ext.permissions.includes('activeTab') && this.tabs.hasActiveTab(id, tab, new URL(url).origin))
      },
    })
    const ownsTab = (id: number) => this.tabs.ownsTab(id)
    this.network = new BrowserExtensionNetwork(host.session, {
      extensions: host.extensions, ownsTab, emit, allowedUrl: host.allowedUrl, debuggerFor: host.debuggerFor, windowId: () => host.window()?.id ?? -1,
    }, this.downloadRequests)
    const tabInfo = (id: string, tab: WebContents) => {
      const extension = host.extensions().find(item => item.id === id && item.enabled)
      if (!extension) throw new Error('扩展已停用或移除。')
      return this.tabs.tabInfo(extension, tab)
    }
    this.sidePanels = new BrowserExtensionSidePanels({ ...host, ownsTab, emit })
    this.actions = new BrowserExtensionActions({ ...host, ownsTab, tabInfo, emit, grantGesture: id => this.sidePanels.grantGesture(id),
      grantActiveTab: (id, tab) => this.tabs.grantActiveTab(id, tab) })
    this.services = new BrowserExtensionServices({ ...host, tabs: () => this.tabs.allTabs(), tabInfo, emit,
      grantActiveTab: (id, tab) => this.tabs.grantActiveTab(id, tab),
      activate: id => { void this.activate(id, { x: 0, y: 0, width: 0, height: 0 }).catch(console.error) },
    })
    this.scripts = new BrowserExtensionUserScripts(host.session, host.directory, host.extensions,
      (id, packet) => emit(id, 'runtime.onUserScriptMessage', packet))
    host.session.registerPreloadScript({ id: 'hbs-browser-extension-frame', type: 'frame', filePath: host.preload })
    host.session.registerPreloadScript({ id: 'hbs-browser-extension-worker', type: 'service-worker', filePath: host.preload })
    runtimes.set(host.session, this)
    if (!ipcInstalled) {
      ipcInstalled = true
      ipcMain.handle('hbs:browser-extension-api', (event, id: unknown, method: unknown, ...args: unknown[]) => {
        const runtime = runtimes.get(sourceSession(event))
        if (!runtime) {
          if (id && typeof id === 'object' && '__hbsEnvelope' in id) return { ok: false, error: '浏览器扩展未就绪。' }
          throw new Error('浏览器扩展未就绪。')
        }
        return runtime.dispatchIpcRequest(event, id, method, args)
      })
      app.on('web-contents-created', (_event, contents) => {
        if (runtimes.has(contents.session)) contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
      })
      ipcMain.on('hbs:browser-user-scripts', event => { try { event.returnValue = runtimes.get(event.sender.session)?.scripts.prepare(event) ?? [] } catch (error) { console.error('[browser-user-scripts]', error); event.returnValue = [] } })
      ipcMain.on('hbs:browser-injection-authorize', (event, id: unknown, documentId: unknown, token: unknown) => {
        const runtime = runtimes.get(event.sender.session)
        const frame = event.senderFrame
        if (!runtime?.tabs.ownsTab(event.sender.id) || !frame || frame.detached || frame.isDestroyed()) { event.returnValue = false; return }
        if (token === undefined) { event.returnValue = runtime.scripts.authorize(event, id, documentId); return }
        const current = runtime.host.extensions().find(item => item.id === id && item.enabled)
        event.returnValue = Boolean(current && runtime.scriptingTokens.get(current.id) === token
          && frameInfo(frame).documentId === documentId && runtime.canInject(current, event.sender, frame))
      })
      ipcMain.on('hbs:browser-fragment-navigation', (event, url: unknown, hashChange: unknown) => {
        const frame = event.senderFrame
        if (frame && !frame.isDestroyed() && !frame.detached && frame.top === event.sender.mainFrame && /^(?:https?|file):/u.test(frame.url)
          && runtimes.get(event.sender.session)?.tabs.ownsTab(event.sender.id)) recordFragmentNavigation(frame, url, hashChange)
        event.returnValue = null
      })
      ipcMain.on('hbs:browser-user-script-dispose', (event, token: unknown) => runtimes.get(event.sender.session)?.scripts.disposeFrame(event.sender.id, event.senderFrame, token))
      ipcMain.on('hbs:browser-private-form', (event, payload: unknown) => {
        const frame = event.senderFrame
        if (frame && !frame.detached && frame.top === event.sender.mainFrame && (frame === frame.top || frame.url.startsWith('https://') && frame.origin.startsWith('https://'))) runtimes.get(event.sender.session)?.host.privateObservation(event.sender, payload, frame)
      })
      ipcMain.handle('hbs:browser-user-script-message', (event, token: unknown, packet: unknown) => { if (typeof token !== 'string' || !event.senderFrame) throw new Error('页面已关闭。'); const runtime = runtimes.get(event.sender.session); if (!runtime) throw new Error('浏览器扩展未就绪。'); return runtime.scripts.message(event.senderFrame, token, packet) })
    }
    host.session.serviceWorkers.on('running-status-changed', ({ runningStatus, versionId }) => {
      if (runningStatus === 'stopping' || runningStatus === 'stopped') {
        this.nativeMessaging.stopWorker(versionId)
        this.events.workerStatus(versionId, runningStatus)
        return
      }
      const worker = host.session.serviceWorkers.getWorkerFromVersionID(versionId)
      if (!worker?.scope.startsWith('chrome-extension:')) return
      const id = new URL(worker.scope).hostname
      if (versionId <= (this.retiredThrough.get(id) ?? -1)) return
      this.highestWorkerVersion = Math.max(this.highestWorkerVersion, versionId)
      if (!this.workers.has(worker)) {
        worker.ipc.handle('hbs:browser-extension-api', (event, id: unknown, method: unknown, ...args: unknown[]) => this.dispatchIpcRequest(event, id, method, args))
        this.workers.add(worker)
      }
      this.events.workerStatus(versionId, runningStatus, worker)
      if (runningStatus === 'running') this.dispatchInstalled(id, worker)
    })
  }
  private extension(event: ExtensionEvent, id: unknown): RuntimeExtension {
    if (!ownsExtensionSource(event, id, this.host.session)) throw new Error('扩展来源无效。')
    if (event.type === 'service-worker' && event.serviceWorker.versionId <= (this.retiredThrough.get(id) ?? -1)) throw new Error('扩展工作进程版本已失效。')
    const extension = this.host.extensions().find(item => item.id === id && item.enabled)
    if (!extension) throw new Error('扩展已停用或移除。')
    return extension
  }
  private emit(id: string, name: string, ...args: unknown[]) { void this.events.emit(id, name, args).catch(console.error) }
  extensionLoaded(id: string, details: InstallDetails | null) {
    this.installEvents.set(id, { token: randomUUID(), details })
    this.dispatchInstalled(id)
  }
  private dispatchInstalled(id: string, readyWorker?: Electron.ServiceWorkerMain) {
    const packet = this.installEvents.get(id)
    if (packet) void this.events.emit(id, packet.details ? 'runtime.onInstalled' : 'runtime.onStartup', [packet], readyWorker).catch(console.error)
  }
  addTab(contents: WebContents) {
    if (contents.isDestroyed() || contents.session !== this.host.session || this.tabCleanups.has(contents)) return
    const id = contents.id
    const cleanup = () => {
      this.tabCleanups.delete(contents)
      contents.removeListener('destroyed', cleanup)
      this.debuggerApi.endTab(id)
      this.tabs.removeTab(contents)
      this.sidePanels.removeTab(id)
      this.actions.removeTab(id)
      this.network.workers.untrack(id)
    }
    this.tabCleanups.set(contents, cleanup)
    contents.once('destroyed', cleanup)
    this.tabs.addTab(contents)
    this.network.track(contents)
  }
  selectTab(contents: WebContents) { this.closePopup(); this.tabs.selectTab(contents); this.sidePanels.sync() }
  rememberClosed(contents: WebContents, url: string) { this.tabs.rememberClosed(contents, url) }
  historyVisited(id: string) {
    if (this.host.extensions().some(ext => ext.enabled && ext.permissions.includes('history'))) this.history?.visited(id)
  }
  historyRemoved(...args: Parameters<BrowserExtensionHistory['removed']>) { this.history?.removed(...args) }
  privateTab(contents: WebContents) { this.debuggerApi.endTab(contents.id, 'canceled_by_user') }
  removeTab(contents: WebContents) { this.tabCleanups.get(contents)?.() }
  createdNavigationTarget(source: WebContents, target: WebContents, url: string, referrer?: string) { this.tabs.createdNavigationTarget(source, target, url, referrer) }
  zoomChanged(contents: WebContents) { this.tabs.zoomChanged(contents) }
  handleInput(contents: WebContents, input: Electron.Input) { return this.services.handleInput(contents, input) }
  getContextMenuItems(contents: WebContents, params: Electron.ContextMenuParams) { return this.actions.getContextMenuItems(contents, params) }
  readyForTab(contents: WebContents) { return this.network.workers.readyForTab(contents.id) }
  closePopup() { this.actions.closePopup() }
  pinChanged(id: string, pinned: boolean) { this.emit(id, 'action.onUserSettingsChanged', { isOnToolbar: pinned }) }
  actionState(): ReturnType<BrowserExtensionActions['actionState']> { return this.actions.actionState() }
  async activate(id: string, anchor: Electron.Rectangle) {
    const extension = this.host.extensions().find(item => item.id === id && item.enabled)
    if (!extension) throw new Error('扩展已停用或移除。')
    if (!this.host.activeTab()) throw new Error('请先打开一个浏览器标签页。')
    if (!this.actions.isEnabled(extension, this.host.activeTab()?.id)) return
    this.tabs.grantActiveTab(id, this.host.activeTab())
    if (this.sidePanels.toggleAction(extension)) { this.closePopup(); return }
    await this.actions.activate(extension, anchor)
  }
  revoke(id: string) {
    // Chromium assigns version IDs within this partition. A stopped worker
    // may start again with the same version while a reload installs its replacement.
    if (this.highestWorkerVersion >= 0) this.retiredThrough.set(id, this.highestWorkerVersion)
    this.events.revoke(id)
    this.nativeMessaging.revoke(id)
    this.debuggerApi.revoke(id)
    this.downloadRequests.revoke(id)
    this.network.revoke(id)
    this.installEvents.delete(id)
    this.actions.revoke(id)
    this.tabs.revoke(id)
    this.scriptingTokens.delete(id)
    this.captures.delete(id)
    this.services.revoke(id)
    this.sidePanels.revoke(id)
    this.scripts.revoke(id)
  }
  forgetInstallation(id: string) { this.retiredThrough.delete(id) }
  private permission(extension: RuntimeExtension, permission: string) { if (!extension.permissions.includes(permission)) throw new Error(`扩展尚未获准使用 ${permission}。`) }
  private async dispatchIpcRequest(event: ExtensionEvent, rawId: unknown, method: unknown, args: unknown[]): Promise<unknown> {
    if (rawId && typeof rawId === 'object' && !Array.isArray(rawId) && (rawId as { __hbsEnvelope?: unknown }).__hbsEnvelope === true) {
      try {
        const value = await this.request(event, (rawId as { id?: unknown }).id, method, args)
        return { ok: true, value }
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
    }
    return this.request(event, rawId, method, args)
  }
  private async request(event: ExtensionEvent, id: unknown, method: unknown, args: unknown[]): Promise<unknown> {
    const extension = this.extension(event, id)
    if (typeof method !== 'string') throw new Error('扩展操作无效。')
    if (method === 'events.installedReceived') {
      const pending = this.installEvents.get(extension.id)
      if (pending && args[0] === pending.token) this.installEvents.delete(extension.id)
      return
    }
    if (method === 'events.listen' || method === 'events.unlisten') {
      this.events.listen(event, extension.id, args[0], method === 'events.listen')
      // A starting worker can invoke IPC before it can receive worker.send().
      // Return pending installs on the subscription request as well. Only the
      // receiving preload's acknowledgement consumes the installation event.
      const pending = this.installEvents.get(extension.id)
      if (pending && args[0] === (pending.details ? 'runtime.onInstalled' : 'runtime.onStartup') && method === 'events.listen') return pending
      return
    }
    if (['runtime.connectNative', 'runtime.sendNativeMessage', 'runtime.postNativeMessage', 'runtime.disconnectNative'].includes(method)) {
      this.permission(extension, 'nativeMessaging')
      return this.nativeMessaging.request(event, extension.id, method, args, () => {
        try {
          const current = this.extension(event, extension.id)
          return current.manifest === extension.manifest && current.permissions.includes('nativeMessaging')
        } catch { return false }
      })
    }
    const permission = extensionApiPermission(method)
    if (permission) this.permission(extension, permission)
    if (method.startsWith('scripting.')) {
      const token = this.scriptingTokens.get(extension.id) ?? randomUUID()
      this.scriptingTokens.set(extension.id, token)
      const options = object(args[0])
      let injection: ReturnType<typeof contentInjection> | undefined
      const results = await injectFrames(this.host.session, this.tabs.allTabs(), options,
        (tab, frame) => this.canInject(extension, tab, frame),
        () => injection ??= contentInjection(method.slice(10), options, extension.id, extension.directory, token))
      const failed = results.find(result => result.error !== undefined)
      if (failed) throw new Error(failed.error)
      return method === 'scripting.executeScript' ? results : undefined
    }
    if (this.history && (method.startsWith('history.') || method === 'topSites.get')) return this.history.request(method, args[0])
    if (method.startsWith('bookmarks.')) return this.bookmarks.request(method.slice(10), args)
    if (method === 'runtime.reload' && this.host.reload) return this.host.reload(extension.id)
    if (method === 'tabs.captureVisibleTab') return this.capture(event, extension, args)
    if (method === 'extension.isAllowedFileSchemeAccess') return extension.allowFileAccess
    if (/^(tabs|tabGroups|windows|webNavigation|sessions|search)\./u.test(method)) return this.tabs.request(extension, method, args, event.type === 'service-worker' ? undefined : event.sender)
    if (/^(action|contextMenus)\./u.test(method)) return this.actions.request(extension, method, args)
    if (/^(cookies|notifications|commands)\./u.test(method) || method === 'runtime.openOptionsPage') return this.services.request(extension, method, args)
    if (method === 'debugger.getTargets') {
      return [...this.tabs.allTabs()]
        .filter(contents => !contents.isDestroyed())
        .map(contents => {
          const tab = this.tabs.tabInfo(extension, contents)
          return {
            id: String(contents.id),
            tabId: contents.id,
            type: 'page',
            attached: this.debuggerApi.isAttached(contents.id),
            title: typeof tab.title === 'string' ? tab.title : '',
            url: typeof tab.url === 'string' ? tab.url : '',
          }
        })
    }
    if (method.startsWith('debugger.')) return this.debuggerApi.request(extension.id, method, args)
    if (method === 'runtime.sidePanelContexts') return this.sidePanels.contexts(extension.id)
    if (method.startsWith('sidePanel.')) {
      const gesture = method === 'sidePanel.open' && event.type !== 'service-worker' && await event.senderFrame?.executeJavaScript('navigator.userActivation.isActive').catch(() => false)
      return this.sidePanels.request(extension, method.slice(10), args[0], gesture === true)
    }
    if (method === 'userScripts.execute') return this.scripts.execute(extension, args[0], this.tabs.allTabs())
    if (method.startsWith('userScripts.')) return this.scripts.request(extension, method.slice(12), args[0])
    if (method === 'userScript.sendToTab') {
      this.permission(extension, 'userScripts')
      return this.scripts.sendToTab(extension, args[0], args[1], args[2])
    }
    if (method === 'userScript.reply') return this.scripts.reply(extension.id, args[0])
    if (method === 'dnr.refresh') {
      if (!extension.permissions.some(permission => ['declarativeNetRequest', 'declarativeNetRequestWithHostAccess'].includes(permission))) throw new Error('扩展没有请求过滤权限。')
      await this.network.refresh(extension.id); return undefined
    }
    if (method.startsWith('storage.sync.')) return this.storage(extension.id, method.slice(13), args[0])
    if (method.startsWith('permissions.')) return this.permissions(event, extension, method.slice(12), args[0])
    if (method.startsWith('downloads.')) return this.download(extension, method.slice(10), args[0], args[1])
    throw new Error(`尚未支持扩展接口 ${method}。`)
  }
  private async capture(event: ExtensionEvent, extension: RuntimeExtension, args: unknown[]) {
    const [first, second] = args
    const options = object((typeof first === 'object' ? first : second) ?? {})
    const { format = 'jpeg', quality = 90 } = options
    if (first !== undefined && typeof first !== 'object' && first !== -2 && first !== this.host.window()?.id) throw new Error('No browser window with this id.')
    if (format !== 'png' && format !== 'jpeg' || typeof quality !== 'number' || !Number.isInteger(quality) || quality < 0 || quality > 100) throw new Error('Invalid capture options.')
    const tab = this.host.activeTab()
    if (!tab || !this.tabs.ownsTab(tab.id) || !this.host.captureVisibleTab) throw new Error('No visible browser tab.')
    const url = tab.getURL()
    const permitted = (ext: RuntimeExtension) => this.host.activeTab() === tab && !tab.isDestroyed() && tab.getURL() === url
      && /^https?:/u.test(url) && this.host.allowedUrl(url)
      && (extensionSites(ext.manifest, ext.grants).includes('<all_urls>') || ext.permissions.includes('activeTab') && this.tabs.hasActiveTab(ext.id, tab, new URL(url).origin))
    if (!permitted(extension)) throw new Error('The extension requires activeTab or <all_urls> permission.')
    // Chrome tabs.MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND is 2.
    const now = Date.now(), recent = this.captures.get(extension.id)?.filter(time => now - time < 1000) ?? []
    if (recent.length >= 2) throw new Error('MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND quota exceeded.')
    this.captures.set(extension.id, [...recent, now])
    const png = await this.host.captureVisibleTab(tab)
    if (!permitted(this.extension(event, extension.id))) throw new Error('browser_snapshot_page_changed')
    return format === 'png' ? png : 'data:image/jpeg;base64,' + nativeImage.createFromDataURL(png).toJPEG(quality).toString('base64')
  }

  private canInject(extension: RuntimeExtension, tab: WebContents, frame: Electron.WebFrameMain) {
    if (!extension.enabled || !extension.permissions.includes('scripting') || frame.top !== tab.mainFrame
      || !/^https?:/u.test(frame.url) || !this.host.allowedUrl(frame.url)) return false
    const url = new URL(frame.url)
    if (url.origin !== frame.origin || url.hostname === 'chromewebstore.google.com'
      || url.hostname === 'chrome.google.com' && url.pathname.startsWith('/webstore')) return false
    return extension.permissions.includes('activeTab') && this.tabs.hasActiveTab(extension.id, tab, url.origin)
      || extension.grants?.some(pattern => isOrigin(pattern) && matchesExtensionPattern(pattern, frame.url)) === true
  }
  private storage(id: string, method: string, input: unknown) {
    const filename = path.join(this.host.directory, id, 'sync-storage.json')
    if (method === 'legacy') return fs.existsSync(filename)
    const document = readConfigDocument(filename)
    if (document.status !== 'absent' && document.status !== 'valid') throw new Error('扩展存储无法读取，原数据已保留。')
    const current = document.status === 'valid' ? object(document.parsed.values) : {}, next = Object.assign(Object.create(null) as Record<string, unknown>, current)
    const keys = input === undefined || input === null ? Object.keys(current) : typeof input === 'string' ? [input] : Array.isArray(input) ? strings(input) : Object.keys(object(input))
    if (method === 'get') return Object.fromEntries(keys.filter(key => Object.hasOwn(current, key) || input && typeof input === 'object' && !Array.isArray(input)).map(key => [key, Object.hasOwn(current, key) ? current[key] : object(input)[key]]))
    if (method === 'getKeys') return Object.keys(current)
    if (method === 'getBytesInUse') {
      return [...new Set(keys)].reduce((size, key) => Object.hasOwn(current, key)
        ? size + Buffer.byteLength(key) + Buffer.byteLength(JSON.stringify(current[key])) : size, 0)
    }
    if (method === 'set') Object.assign(next, JSON.parse(JSON.stringify(object(input))) as Record<string, unknown>)
    else if (method === 'remove') {
      if (typeof input !== 'string' && !Array.isArray(input)) throw new Error('Invalid storage keys.')
      for (const key of keys) delete next[key]
    }
    else if (method === 'clear') for (const key of Object.keys(next)) delete next[key]
    else throw new Error('扩展存储操作无效。')
    fs.mkdirSync(path.dirname(filename), { recursive: true })
    writeConfigDocumentAtomically({ configPath: filename, backupPath: `${filename}.bak`, contents: JSON.stringify({ schemaVersion: 1, values: next }) })
    const changes = Object.fromEntries([...new Set([...Object.keys(current), ...Object.keys(next)])].filter(key => JSON.stringify(current[key]) !== JSON.stringify(next[key])).map(key => [key, { ...(Object.hasOwn(current, key) && { oldValue: current[key] }), ...(Object.hasOwn(next, key) && { newValue: next[key] }) }]))
    if (Object.keys(changes).length) this.emit(id, 'storage.onChanged', changes, 'sync')
    return undefined
  }
  private async permissions(event: ExtensionEvent, extension: RuntimeExtension, method: string, input: unknown) {
    const all = { permissions: extension.permissions.filter(value => !isOrigin(value)), origins: extensionSites(extension.manifest, extension.permissions) }
    if (method === 'getAll') return all
    const request = object(input)
    const permissions = request.permissions === undefined ? [] : strings(request.permissions)
    const origins = request.origins === undefined ? [] : strings(request.origins)
    if (permissions.some(isOrigin) || origins.some(value => !isOrigin(value))) throw new Error('扩展权限格式无效。')
    const missing = {
      permissions: permissions.filter(value => !all.permissions.includes(value)),
      origins: origins.filter(value => !all.origins.some(pattern => coversSite(pattern, value))),
    }
    const additions = [...missing.permissions, ...missing.origins]
    if (method === 'contains' || method === 'request' && !additions.length) return additions.length === 0
    if (method === 'remove') {
      const grants = [...permissions, ...origins]
      if (grants.some(value => !extension.grants?.includes(value))) return false
      this.host.setOptionalPermissions(extension.id, grants, true)
      if (permissions.includes('downloads')) this.downloadRequests.revoke(extension.id)
      if (permissions.includes('nativeMessaging')) this.nativeMessaging.revoke(extension.id)
      if (permissions.includes('contextMenus')) this.actions.clearMenus(extension.id)
      this.services.revokePermissions(extension.id, permissions)
      if (origins.length) { this.scripts.refreshAccess(extension.id); this.debuggerApi.refresh(extension.id) }
      this.emit(extension.id, 'permissions.onRemoved', { permissions, origins })
      return true
    }
    if (method === 'request') {
      if (additions.some(value => !declaredOptional(extension.manifest, value))) throw new Error('当前尚不支持动态授予这项可选权限。')
      const gesture = event.type !== 'service-worker' && await event.senderFrame?.executeJavaScript('navigator.userActivation.isActive').catch(() => false)
      if (gesture !== true) throw new Error('请在点击扩展按钮后申请权限。')
      const owner = this.host.window()
      if (!owner || owner.isDestroyed()) throw new Error('浏览器窗口已关闭。')
      const result = await dialog.showMessageBox(owner, { type: 'question', message: `${extension.manifest.name} 请求额外权限`,
        detail: [...missing.permissions.map(permissionLabel), ...missing.origins.map(value => value === '<all_urls>' ? '所有网站' : value)].filter(Boolean).join('\n'),
        buttons: ['允许', '取消'], defaultId: 1, cancelId: 1 })
      if (result.response !== 0) return false
      if (this.extension(event, extension.id).manifest !== extension.manifest) return false
      this.host.setOptionalPermissions(extension.id, additions, false)
      this.emit(extension.id, 'permissions.onAdded', missing)
      return true
    }
    throw new Error('扩展权限操作无效。')
  }
  private chromeDownload(entry: BrowserWorkbenchDownloadEntry) {
    let id = this.downloadIds.get(entry.id); if (id === undefined) { id = this.nextDownloadId++; this.downloadIds.set(entry.id, id) }
    return { id, filename: entry.path ?? entry.safeFileName, url: entry.sourceUrl ?? '', finalUrl: entry.sourceUrl ?? '', incognito: !this.host.session.isPersistent(), referrer: '', ...(entry.state === 'cancelled' && { error: 'USER_CANCELED' }), state: entry.state === 'completed' ? 'complete' : entry.state === 'in_progress' ? 'in_progress' : 'interrupted', paused: entry.paused === true, canResume: entry.canResume === true, bytesReceived: entry.receivedBytes ?? 0, totalBytes: entry.totalBytes ?? -1, fileSize: entry.totalBytes ?? -1, mime: entry.mimeType ?? '', danger: 'safe', exists: entry.path ? fs.existsSync(entry.path) : false, startTime: new Date(entry.createdAtMs).toISOString(), endTime: entry.completedAtMs ? new Date(entry.completedAtMs).toISOString() : undefined }
  }
  private allowsDownload(extension: RuntimeExtension, raw: string) {
    if (!raw.startsWith('blob:')) return this.host.allowedUrl(raw)
    // A blob may belong to the extension itself or to a page where its
    // content script created an export. Never accept opaque or foreign URLs.
    try {
      const inner = new URL(raw.slice(5))
      if (inner.username || inner.password || !/^\/[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(inner.pathname)) return false
      if (inner.protocol === 'chrome-extension:') return inner.host === extension.id
      const page = this.host.activeTab()?.getURL()
      return !!page && ['https:', 'http:'].includes(inner.protocol) && inner.origin === new URL(page).origin
        && this.host.allowedUrl(page) && extensionSites(extension.manifest, extension.grants).some(pattern => matchesExtensionPattern(pattern, page))
    } catch { return false }
  }
  private async download(extension: RuntimeExtension, method: string, input: unknown, options: unknown): Promise<unknown> {
    if (method === 'showDefaultFolder') return this.host.openDownloadDirectory()
    if (method === 'download') {
      const details = object(input)
      if (typeof details.url !== 'string' || !this.allowsDownload(extension, details.url)) throw new Error('下载地址不被允许。')
      return this.downloadRequests.start(extension.id, details, details.url)
    }
    const entries = this.host.downloads().map(entry => ({ entry, chrome: this.chromeDownload(entry) }))
    if (method === 'search') return entries.map(item => item.chrome)
    if (method === 'erase') {
      // Only delete explicit, already selected ids. A missing or malformed
      // selector must never be reinterpreted as an unrestricted query.
      if (!Array.isArray(input) || input.some(id => !Number.isSafeInteger(id))) throw new Error('Invalid download ids.')
      const byId = new Map(entries.map(item => [item.chrome.id, item.entry]))
      const removed: number[] = []
      for (const id of new Set<number>(input)) {
        const entry = byId.get(id)
        if (!entry) continue
        await this.host.downloadAction(entry.id, 'remove')
        removed.push(id)
        for (const target of this.host.extensions()) {
          if (target.enabled && target.permissions.includes('downloads')) this.emit(target.id, 'downloads.onErased', id)
        }
      }
      return removed
    }
    const found = entries.find(item => item.chrome.id === input)
    if (found && method === 'getFileIcon') {
      const { size = 32 } = object(options ?? {})
      if (size !== 16 && size !== 32) throw new Error('Invalid download icon size.')
      if (!found.entry.path) throw new Error('Download filename is not available.')
      const icon = await app.getFileIcon(found.entry.path, { size: size === 16 ? 'small' : 'normal' })
      if (icon.isEmpty()) throw new Error('Download icon is unavailable.')
      return icon.resize({ width: size, height: size }).toDataURL()
    }
    if (!found || !['pause', 'resume', 'cancel', 'open', 'show'].includes(method)) throw new Error('下载记录不存在或操作无效。')
    return this.host.downloadAction(found.entry.id, method as 'pause' | 'resume' | 'cancel' | 'open' | 'show')
  }
  receiveDownload(item: DownloadItem, contents: WebContents | undefined): boolean {
    const pending = contents && this.downloadRequests.get(contents)
    const extensionId = contents && (() => { try { return new URL(contents.getURL()).protocol === 'chrome-extension:' ? new URL(contents.getURL()).hostname : undefined } catch { return undefined } })()
    if (!pending && !this.host.extensions().some(extension => extension.enabled && extension.id === extensionId)) return false
    let entry: BrowserWorkbenchDownloadEntry
    try { entry = this.host.download(item, pending?.filename, pending?.ask) }
    catch (error) { item.cancel(); pending?.reject(error instanceof Error ? error : new Error(String(error))); return true }
    const chrome = this.chromeDownload(entry)
    if (pending && contents) this.downloadRequests.take(contents)
    pending?.resolve(chrome.id)
    const targets = () => this.host.extensions().filter(extension => extension.enabled && extension.permissions.includes('downloads'))
    for (const extension of targets()) this.emit(extension.id, 'downloads.onCreated', chrome)
    let previous = chrome
    const update = () => {
      const current = this.host.downloads().find(value => value.id === entry.id)
      if (!current) return
      const next = this.chromeDownload(current)
      const delta: Record<string, unknown> = {}
      for (const key of ['filename', 'url', 'finalUrl', 'mime', 'state', 'paused', 'canResume', 'error', 'exists', 'totalBytes', 'fileSize', 'endTime'] as const) {
        if (previous[key] !== next[key]) delta[key] = { previous: previous[key], current: next[key] }
      }
      previous = next
      if (Object.keys(delta).length) for (const extension of targets()) this.emit(extension.id, 'downloads.onChanged', { id: chrome.id, ...delta })
    }
    item.on('updated', update); item.once('done', () => { update(); if (pending && contents && !contents.isDestroyed()) contents.close() })
    return true
  }
}
