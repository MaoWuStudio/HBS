// SPDX-License-Identifier: MPL-2.0
import bundledCatalog from '@shared/browser/browser-extension-catalog.json'
import { parseBrowserCatalog } from '@shared/browser/browserExtensionCatalog'
import { latestRelease, downloadRelease } from './browser-extension-catalog'
import * as catalogApi from './browser-extension-catalog'
import { BrowserExtensions } from './browser-extensions'
import { MarketplaceCatalogService, MARKETPLACE_CATALOG_DEFAULT_STARTUP_DELAY_MS, MARKETPLACE_CATALOG_DEFAULT_TTL_MS } from '../extensions/marketplace-catalog-service'
import { coversSite, declaredOptional, needsNewPermissions } from './browser-extension-permissions'
import { createHash, generateKeyPairSync, sign, createPublicKey } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import type { ChildProcessByStdio } from 'node:child_process'
import { BrowserExtensionNativeMessaging } from './browser-extension-native-messaging'
import fs from 'node:fs/promises'
import path from 'node:path'
import { zipSync } from 'fflate'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { app, dialog, nativeImage, type BrowserWindow, type ContextMenuParams, type Cookie, type Input, type IpcMainServiceWorkerInvokeEvent, type MenuItem, type NotificationConstructorOptions, type ServiceWorkerMain, type Session, type WebContents } from 'electron'

type MenuTemplate = { label: string; submenu?: MenuTemplate[]; click?: () => void }
function buildMenu(items: MenuTemplate[]): { items: object[] } {
  return { items: items.map(item => ({ ...item, submenu: item.submenu ? buildMenu(item.submenu) : undefined })) }
}

const electronMocks = vi.hoisted(() => ({
  appOn: vi.fn(),
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  nativeBitmap: vi.fn(() => ({ toDataURL: () => 'data:image/png;base64,fixture' })),
  windows: [] as unknown[],
  notifications: [] as Array<EventEmitter & { close: () => void; options: NotificationConstructorOptions }>,
}))

vi.mock('electron', async () => {
  const { EventEmitter: NodeEventEmitter } = await import('node:events')
  const { createElectronMock } = await import('../../test-support/electron-mock')
  return createElectronMock({
    app: { on: electronMocks.appOn },
    ipcMain: {
      handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => { electronMocks.ipcHandlers.set(channel, handler) }),
      on: vi.fn(),
    },
    screen: {
      getDisplayMatching: () => ({ scaleFactor: 2 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }),
    },
    WebContentsView: vi.fn(),
    nativeImage: {
      createFromBitmap: electronMocks.nativeBitmap,
      createFromDataURL: () => ({ isEmpty: () => false }),
      createFromPath: () => ({ isEmpty: () => false }),
    },
    Menu: { buildFromTemplate: (items: MenuTemplate[]) => buildMenu(items) },
    BrowserWindow: class extends NodeEventEmitter {
      webContents = Object.assign(new NodeEventEmitter(), { loadURL: vi.fn(async () => {}), setWebRTCIPHandlingPolicy: vi.fn(), setWindowOpenHandler: vi.fn() })
      options: unknown
      constructor(options: unknown) { super(); this.options = options; electronMocks.windows.push(this) }
      setBounds = vi.fn()
      show = vi.fn()
      destroyed = false
      isDestroyed() { return this.destroyed }
      destroy() { this.destroyed = true; this.emit('closed') }
    },
    Notification: class extends NodeEventEmitter {
      constructor(readonly options: NotificationConstructorOptions) { super(); electronMocks.notifications.push(this) }
      static isSupported() { return true }
      show() {}
      close() { this.emit('close') }
    },
  }).electronMock
})

import { BrowserExtensionActions } from './browser-extension-actions'
import { BrowserExtensionCompatibility } from './browser-extension-compatibility'
import { BrowserExtensionEvents } from './browser-extension-events'
import { changeHeaders, decision, type Match } from './browser-extension-rules'
import { chromeExtensionId, newExtensionKey, unpackChromeArchive, withChromeExtensionStaging, type ChromeExtensionManifest } from './browser-extension-packages'
import { BrowserExtensionServices } from './browser-extension-services'
import { BrowserExtensionTabs } from './browser-extension-tabs'

describe('HBS browser action and context menus', () => {
  beforeEach(() => {
    electronMocks.nativeBitmap.mockClear()
    electronMocks.windows.length = 0
  })

  function fixture(manifest: Partial<ChromeExtensionManifest> = {}) {
    const session = {} as Session, id = 'a'.repeat(32)
    const extension = { id, directory: '', name: 'Fixture', permissions: ['contextMenus'], enabled: true, pinned: false,
      manifest: { manifest_version: 3 as const, name: 'Fixture', version: '1.0', ...manifest } }
    const bounds = () => ({ x: 10, y: 20, width: 780, height: 500 })
    const parent = Object.assign(new EventEmitter(), { id: 7, isDestroyed: () => false, getBounds: bounds, getContentBounds: bounds, webContents: { getZoomFactor: () => 1 } })
    const tab = { id: 2, session, isDestroyed: () => false } as unknown as WebContents
    const host = { session, window: () => parent as unknown as BrowserWindow, activeTab: () => tab, ownsTab: (tabId: number) => tabId === tab.id,
      extensions: () => [extension], emit: vi.fn(), changed: vi.fn(), grantGesture: vi.fn(), tabInfo: () => ({ id: 2 }),
      allowedUrl: (url: string) => url.startsWith('https:'), createTab: vi.fn(async () => {}) }
    const actions = new BrowserExtensionActions(host)
    const request = (method: string, ...args: unknown[]) => actions.request(extension, method, args)
    return { id, host, parent, tab, extension, actions, request }
  }
  const params = { pageURL: 'https://example.test/', frameURL: '', selectionText: 'item', linkURL: '', srcURL: '', mediaType: 'none', isEditable: false, frame: null } as ContextMenuParams
  const click = (item: MenuItem) => { item.click(item, null, { triggeredByAccelerator: false }) }
  const anchor = { x: 200, y: 30, width: 20, height: 20 }

  it('inherits MV3 action defaults and removes tab overrides', async () => {
    const { actions, extension, host, id, request } = fixture({ action: { default_popup: 'popup.html' } })
    await request('action.setBadgeText', { text: 'global' })
    await request('action.setTitle', { title: 'Tab title', tabId: 2 })
    await request('action.setBadgeBackgroundColor', { color: '#345' })
    expect(await request('action.getTitle', { tabId: 2 })).toBe('Tab title')
    expect(await request('action.getBadgeText', { tabId: 2 })).toBe('global')
    expect(await request('action.getBadgeBackgroundColor', { tabId: 2 })).toEqual([51, 68, 85, 255])
    expect(await request('action.getPopup', {})).toBe(`chrome-extension://${id}/popup.html`)
    expect(await request('action.getUserSettings')).toEqual({ isOnToolbar: false })
    expect(host.changed).toHaveBeenCalledTimes(3)
    await request('action.setPopup', { popup: '', tabId: 2 })
    await actions.activate(extension, anchor)
    expect(host.grantGesture).toHaveBeenCalledWith(id)
    expect(host.emit).toHaveBeenCalledWith(id, 'action.onClicked', { id: 2 })
    actions.removeTab(2)
    expect(await request('action.getTitle', { tabId: 2 })).toBe('Fixture')
    actions.revoke(id)
    expect(await request('action.getBadgeText')).toBe('')
  })

  it('respects the default and per-tab action state before granting a gesture or opening a popup', async () => {
    const { request, host, actions, extension } = fixture({ action: { default_state: 'disabled', default_popup: 'popup.html' } })
    expect(await request('action.isEnabled', 2)).toBe(false)
    await actions.activate(extension, anchor)
    expect(host.grantGesture).not.toHaveBeenCalled()
    await expect(request('action.openPopup')).rejects.toThrow(/disabled/u)
    await request('action.enable', 2)
    expect(await request('action.isEnabled', 2)).toBe(true)
    expect(await request('action.isEnabled')).toBe(false)
    await request('action.setBadgeTextColor', { color: '#345' })
    await expect(request('action.setBadgeTextColor', { color: '#0000' })).rejects.toThrow()
    expect(await request('action.getBadgeTextColor')).toEqual([51, 68, 85, 255])
    actions.removeTab(2)
    expect(await request('action.isEnabled', 2)).toBe(false)
  })

  it('validates tab ownership, badge colors, popup origin and bitmap layout before mutation', async () => {
    const { host, request } = fixture()
    await expect(request('action.setBadgeText', { text: 'x', tabId: 43 })).rejects.toThrow('No browser tab')
    await expect(request('action.setBadgeBackgroundColor', { color: [-1, 0, 0, 255] })).rejects.toThrow('color')
    await expect(request('action.setPopup', { popup: 'https://example.test/x' })).rejects.toThrow('this extension')
    await expect(request('action.setIcon', { imageData: { width: 2, height: 2, data: [1, 2, 3] } })).rejects.toThrow('ImageData')
    expect(host.changed).not.toHaveBeenCalled()
    await request('action.setIcon', { imageData: { 32: { width: 1, height: 1, data: new Uint8ClampedArray([255, 80, 0, 128]) } } })
    expect(electronMocks.nativeBitmap).toHaveBeenCalledWith(Buffer.from([0, 40, 128, 128]), { width: 1, height: 1 })
  })

  it('positions and isolates the popup, routes allowed links and releases it on blur, tab removal or revoke', async () => {
    const { actions, request, extension, host, parent } = fixture({ action: { default_popup: 'own.html' } })
    await actions.activate(extension, anchor)
    const popup = electronMocks.windows.at(-1) as BrowserWindow & { options: Electron.BrowserWindowConstructorOptions }
    expect(popup.options.webPreferences).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false, session: host.session })
    expect(popup.webContents.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp')
    popup.webContents.emit('preferred-size-changed', {}, { width: 100, height: 120 })
    expect(popup.setBounds).toHaveBeenLastCalledWith({ x: 130, y: 70, width: 100, height: 120 })
    const open = vi.mocked(popup.webContents.setWindowOpenHandler).mock.calls[0][0]
    expect(open({ url: 'file:///hidden.txt' } as Electron.HandlerDetails)).toEqual({ action: 'deny' })
    expect(host.createTab).not.toHaveBeenCalled()
    expect(open({ url: 'https://example.test/' } as Electron.HandlerDetails)).toEqual({ action: 'deny' })
    expect(host.createTab).toHaveBeenCalledWith({ url: 'https://example.test/' })
    popup.emit('blur')
    expect(popup.isDestroyed()).toBe(true)
    expect(parent.listenerCount('closed')).toBe(0)
    await request('action.openPopup', { windowId: parent.id })
    actions.removeTab(2)
    expect((electronMocks.windows.at(-1) as BrowserWindow).isDestroyed()).toBe(true)
    await actions.activate(extension, anchor)
    actions.revoke(extension.id)
    expect((electronMocks.windows.at(-1) as BrowserWindow).isDestroyed()).toBe(true)
  })

  it('filters nested menus, handles update/remove and preserves checked state and tab redaction across clicks', async () => {
    const { request, tab, host, id, actions } = fixture()
    await request('contextMenus.create', { id: 'top', title: 'Tools' })
    await request('contextMenus.create', { id: 'child', parentId: 'top', title: 'Translate %s', contexts: ['selection'], type: 'checkbox', documentUrlPatterns: ['https://example.test/*'] })
    await expect(request('contextMenus.update', 'top', { parentId: 'child' })).rejects.toThrow()
    expect(actions.getContextMenuItems(tab, { ...params, selectionText: '' })[0].submenu).toBeUndefined()
    const child = actions.getContextMenuItems(tab, params)[0].submenu!.items[0]
    expect(child.label).toBe('Translate item')
    click(child)
    expect(host.grantGesture).toHaveBeenCalledWith(id)
    expect(host.emit).toHaveBeenCalledWith(id, 'contextMenus.onClicked', expect.objectContaining({ menuItemId: 'child', parentMenuItemId: 'top', selectionText: 'item', checked: true, wasChecked: false }), { id: 2 })
    await request('contextMenus.update', 'child', { title: 'Renamed' })
    click(child)
    expect(host.emit).toHaveBeenCalledTimes(1)
    expect(actions.getContextMenuItems(tab, params)[0].submenu!.items[0]).toMatchObject({ label: 'Renamed', checked: true })
    await request('contextMenus.remove', 'top')
    expect(actions.getContextMenuItems(tab, params)).toEqual([])
    await expect(request('contextMenus.update', 'child', { title: 'stale' })).rejects.toThrow('Unknown')
  })

  it('checks permission and session at lookup and click time, and invalidates old callbacks on revoke/removeAll', async () => {
    const { request, extension, actions, tab, host } = fixture()
    const create = () => request('contextMenus.create', { id: 'id', title: 'item' })
    await create()
    const stale = actions.getContextMenuItems(tab, params)[0]
    expect(actions.getContextMenuItems({ ...tab, session: {} } as WebContents, params)).toEqual([])
    extension.permissions = []
    await expect(request('contextMenus.removeAll')).rejects.toThrow('contextMenus')
    expect(actions.getContextMenuItems(tab, params)).toEqual([])
    click(stale)
    extension.permissions = ['contextMenus']
    actions.revoke(extension.id)
    await create()
    click(stale)
    const item = actions.getContextMenuItems(tab, params)[0]
    await request('contextMenus.removeAll')
    click(item)
    expect(host.grantGesture).not.toHaveBeenCalled()
    expect(host.emit).not.toHaveBeenCalled()
  })
})

describe('BrowserExtensionCompatibility debugger targets and IPC authority', () => {
  const EXTENSION_ID = 'hehggadaopoacecdllhhajmbjkdcmajg'

  beforeEach(() => {
    electronMocks.appOn.mockClear()
  })

  function createFakeTab(session: Session, id: number, url: string, title: string): WebContents & { destroy: () => void } {
    let destroyed = false
    const emitter = new EventEmitter()
    return Object.assign(emitter, {
      id, session, mainFrame: { framesInSubtree: [] },
      getZoomFactor: () => 1, isLoading: () => false, isCurrentlyAudible: () => false,
      isDestroyed: () => destroyed, getURL: () => url, getTitle: () => title,
      destroy: () => { destroyed = true; emitter.emit('destroyed') },
    }) as unknown as WebContents & { destroy: () => void }
  }

  function createFixture(permissions: string[], hostPermissions: string[] = []) {
    const session = {
      cookies: new EventEmitter(),
      isPersistent: () => true,
      registerPreloadScript: vi.fn(),
      serviceWorkers: Object.assign(new EventEmitter(), {
        getWorkerFromVersionID: vi.fn(),
        startWorkerForScope: vi.fn(async () => ({ send: vi.fn() })),
      }),
    } as unknown as Session

    const extension = {
      id: EXTENSION_ID, name: 'ChatGPT', pinned: false, directory: '', enabled: true, allowUserScripts: false, allowFileAccess: false, permissions,
      manifest: { manifest_version: 3 as const, name: 'ChatGPT', version: '1.0.0', permissions, host_permissions: hostPermissions },
    }
    const bounds = () => ({ x: 0, y: 0, width: 800, height: 600 })
    const window = Object.assign(new EventEmitter(), {
      id: 1, isDestroyed: () => false, getBounds: bounds, getContentBounds: bounds, isFocused: () => true,
      isFullScreen: () => false, isMaximized: () => false, isMinimized: () => false, isAlwaysOnTop: () => false,
    }) as unknown as BrowserWindow
    const runtime = new BrowserExtensionCompatibility({
      session, directory: '', preload: '', extensions: () => [extension], window: () => window, activeTab: () => null,
      createTab: async () => createFakeTab(session, 99, 'about:blank', ''), navigateTab: vi.fn(), selectTab: vi.fn(), closeTab: vi.fn(),
      allowedUrl: () => true, download: () => { throw new Error('unused') }, downloads: () => [], downloadAction: async () => undefined,
      openDownloadDirectory: async () => undefined, changed: vi.fn(),
      privateObservation: vi.fn(), debuggerFor: () => { throw new Error('unused') }, setOptionalPermissions: vi.fn(),
    })
    const event = { type: 'service-worker', session, serviceWorker: { scope: `chrome-extension://${EXTENSION_ID}/`, versionId: 1 } } as unknown as IpcMainServiceWorkerInvokeEvent
    const invoke = (method: string, ...args: unknown[]) => {
      const handler = electronMocks.ipcHandlers.get('hbs:browser-extension-api')
      expect(handler).toBeTypeOf('function')
      return handler!(event, EXTENSION_ID, method, ...args)
    }
    return { runtime, extension, invoke, session, event }
  }

  it('disables non-proxied WebRTC UDP on extension WebContents belonging to the browser session', () => {
    const { session } = createFixture(['storage'])
    const onWebContentsCreated = electronMocks.appOn.mock.calls.find(([name]: unknown[]) => name === 'web-contents-created')?.[1] as ((event: unknown, contents: unknown) => void) | undefined
    expect(onWebContentsCreated).toBeTypeOf('function')
    const ownedContents = Object.assign(new EventEmitter(), { session, setWebRTCIPHandlingPolicy: vi.fn() })
    const foreignContents = Object.assign(new EventEmitter(), { session: {}, setWebRTCIPHandlingPolicy: vi.fn() })
    onWebContentsCreated!({}, ownedContents)
    onWebContentsCreated!({}, foreignContents)
    expect(ownedContents.setWebRTCIPHandlingPolicy).toHaveBeenCalledWith('disable_non_proxied_udp')
    expect(foreignContents.setWebRTCIPHandlingPolicy).not.toHaveBeenCalled()
  })

  it('requires debugger permission before returning target state', async () => {
    const { invoke } = createFixture(['storage'])
    await expect(invoke('debugger.getTargets')).rejects.toThrow('扩展尚未获准使用 debugger。')
  })

  it('returns unattached page targets while idle and enforces tab URL visibility permissions', async () => {
    const { runtime, invoke, session } = createFixture(['debugger'], ['https://chatgpt.com/*'])
    expect(await invoke('debugger.getTargets')).toEqual([])
    const allowedTab = createFakeTab(session, 11, 'https://chatgpt.com/c/123', 'ChatGPT Thread')
    const restrictedTab = createFakeTab(session, 12, 'https://internal.example/secret', 'Internal Page')
    runtime.addTab(allowedTab)
    runtime.addTab(restrictedTab)
    expect(await invoke('debugger.getTargets')).toEqual([
      { id: '11', tabId: 11, type: 'page', attached: false, title: 'ChatGPT Thread', url: 'https://chatgpt.com/c/123' },
      { id: '12', tabId: 12, type: 'page', attached: false, title: '', url: '' },
    ])
    runtime.removeTab(allowedTab)
    expect(await invoke('debugger.getTargets')).toEqual([{ id: '12', tabId: 12, type: 'page', attached: false, title: '', url: '' }])
    restrictedTab.destroy()
    expect(await invoke('debugger.getTargets')).toEqual([])
  })

  it('rejects debugger operations outside the live HBS tab registry', async () => {
    const { event, invoke } = createFixture(['debugger', 'tabs'])
    const handle = electronMocks.ipcHandlers.get('hbs:browser-extension-api')!
    await expect(invoke('debugger.attach', { tabId: 11 }, '1.3')).rejects.toThrow('No tab with given id.')
    await expect(invoke('debugger.detach', { tabId: 11 })).rejects.toThrow('No tab with given id.')
    await expect(invoke('debugger.sendCommand', { tabId: 11 }, 'Page.enable')).rejects.toThrow('No tab with given id.')
    await expect(handle(event, { __hbsEnvelope: true, id: EXTENSION_ID }, 'debugger.detach', { tabId: 11 })).resolves.toEqual({ ok: false, error: 'No tab with given id.' })
    await expect(handle(event, { __hbsEnvelope: true, id: EXTENSION_ID }, 'debugger.getTargets')).resolves.toEqual({ ok: true, value: [] })
  })

  it('checks the frame origin, worker scope, session and enabled installation before each call', async () => {
    const { event, extension, session } = createFixture([])
    const handle = electronMocks.ipcHandlers.get('hbs:browser-extension-api')!
    const origin = `chrome-extension://${EXTENSION_ID}`
    const frame = { url: origin + '/options.html', origin, isDestroyed: () => false, detached: false }
    const invokeFrame = () => handle({ type: 'frame', sender: { session }, senderFrame: frame }, EXTENSION_ID, 'tabs.query', {})
    expect(await invokeFrame()).toEqual([])
    frame.origin = 'null'
    await expect(invokeFrame()).rejects.toThrow('扩展来源无效')
    await expect(handle({ ...event, serviceWorker: { scope: 'https://example.test/' } }, EXTENSION_ID, 'tabs.query', {})).rejects.toThrow('扩展来源无效')
    expect(() => handle({ ...event, session: {} }, EXTENSION_ID, 'tabs.query', {})).toThrow('浏览器扩展未就绪')
    extension.enabled = false
    await expect(handle(event, EXTENSION_ID, 'tabs.query', {})).rejects.toThrow('扩展已停用')
  })

  it('gates protected calls and subscriptions and rejects native messaging', async () => {
    const { invoke } = createFixture([])
    for (const [method, eventName] of [
      ['history.search', 'history.onVisited'], ['bookmarks.getTree', 'bookmarks.onCreated'], ['cookies.getAll', 'cookies.onChanged'], ['notifications.getAll', 'notifications.onClosed'],
      ['contextMenus.removeAll', 'contextMenus.onClicked'], ['webNavigation.getAllFrames', 'webNavigation.onCompleted'],
    ]) {
      await expect(invoke(method, {})).rejects.toThrow('扩展尚未获准')
      await expect(invoke('events.listen', eventName)).rejects.toThrow('缺少订阅此事件的权限')
    }
    for (const method of ['runtime.connectNative', 'runtime.sendNativeMessage', 'runtime.disconnectNative']) {
      await expect(invoke(method)).rejects.toThrow('nativeMessaging')
    }
  })

  it('drops queued worker events after unsubscribe and revoke, including a reload with the same ID', async () => {
    const { runtime, invoke, session, event } = createFixture([])
    const worker = { scope: event.serviceWorker.scope, versionId: 1, send: vi.fn() } as unknown as Electron.ServiceWorkerMain
    const deliveries: ((worker: Electron.ServiceWorkerMain) => void)[] = []
    vi.mocked(session.serviceWorkers.startWorkerForScope).mockImplementation(() => new Promise(resolve => deliveries.push(resolve)))
    for (const operation of ['unsubscribe', 'reload', 'deliver']) {
      await invoke('events.listen', 'runtime.onInstalled')
      runtime.extensionLoaded(EXTENSION_ID, { reason: 'install' })
      if (operation === 'unsubscribe') await invoke('events.unlisten', 'runtime.onInstalled')
      if (operation === 'reload') { runtime.revoke(EXTENSION_ID); await invoke('events.listen', 'runtime.onInstalled') }
      deliveries.shift()!(worker)
      await Promise.resolve()
    }
    expect(worker.send).toHaveBeenCalledExactlyOnceWith('hbs:extension-event:runtime.onInstalled', { token: expect.any(String), details: { reason: 'install' } })
  })

  it('registers IPC once when the worker first becomes available at running and retires that version on revoke', async () => {
    const { runtime, session, event } = createFixture([])
    const { scope, versionId } = event.serviceWorker
    const handle = vi.fn<Electron.IpcMainServiceWorker['handle']>()
    const worker = { scope, versionId, ipc: { handle } } as unknown as Electron.ServiceWorkerMain
    const lookup = vi.mocked(session.serviceWorkers.getWorkerFromVersionID)
    lookup.mockReturnValueOnce(undefined).mockReturnValue(worker)
    const status = (runningStatus: 'starting' | 'running') =>
      session.serviceWorkers.emit('running-status-changed', { runningStatus, versionId })

    status('starting')
    expect(handle).not.toHaveBeenCalled()
    status('running')
    status('running')
    expect(handle).toHaveBeenCalledExactlyOnceWith('hbs:browser-extension-api', expect.any(Function))
    const invoke = handle.mock.calls[0][1]
    const query = () => invoke({ ...event, serviceWorker: worker }, EXTENSION_ID, 'tabs.query', {})
    await expect(query()).resolves.toEqual([])

    runtime.revoke(EXTENSION_ID)
    await expect(query()).rejects.toThrow('扩展工作进程版本已失效')
    const lateHandle = vi.fn()
    lookup.mockReturnValue({ scope, versionId, ipc: { handle: lateHandle } } as unknown as Electron.ServiceWorkerMain)
    status('running')
    expect(lateHandle).not.toHaveBeenCalled()
  })

  it('keeps the reload event for the new worker when the outgoing version restarts or a wakeup fails', async () => {
    const { runtime, session, event } = createFixture([])
    const makeWorker = (versionId: number) => ({
      scope: event.serviceWorker.scope, versionId, send: vi.fn(), ipc: { handle: vi.fn() },
    }) as unknown as Electron.ServiceWorkerMain
    const start = (worker: Electron.ServiceWorkerMain) => {
      vi.mocked(session.serviceWorkers.getWorkerFromVersionID).mockReturnValue(worker)
      session.serviceWorkers.emit('running-status-changed', { runningStatus: 'starting', versionId: worker.versionId })
    }
    const listen = (serviceWorker: Electron.ServiceWorkerMain) => electronMocks.ipcHandlers.get('hbs:browser-extension-api')!(
      { ...event, serviceWorker }, EXTENSION_ID, 'events.listen', 'runtime.onInstalled')
    const old = makeWorker(1), replacement = makeWorker(2)
    const details = { reason: 'update' as const, previousVersion: '1.0' }
    start(old)
    await listen(old)
    runtime.revoke(EXTENSION_ID)
    runtime.extensionLoaded(EXTENSION_ID, details)
    start(makeWorker(1))
    await expect(listen(old)).rejects.toThrow('进程版本已失效')
    start(replacement)
    const packet = await listen(replacement)
    expect(packet).toEqual({ token: expect.any(String), details })
    session.serviceWorkers.emit('running-status-changed', { runningStatus: 'running', versionId: replacement.versionId })
    await vi.waitFor(() => expect(replacement.send).toHaveBeenCalledExactlyOnceWith('hbs:extension-event:runtime.onInstalled', packet))
    const ack = (token: unknown) => electronMocks.ipcHandlers.get('hbs:browser-extension-api')!(
      { ...event, serviceWorker: replacement }, EXTENSION_ID, 'events.installedReceived', token)
    await ack('old-token')
    expect(await listen(replacement)).toEqual(packet)
    await ack((packet as { token: string }).token)
    expect(await listen(replacement)).toBeUndefined()
    expect(old.send).not.toHaveBeenCalled()
  })
})

describe('extension worker event delivery', () => {
  function pendingWake() {
    let resolve!: (worker: ServiceWorkerMain) => void
    const promise = new Promise<ServiceWorkerMain>(done => { resolve = done })
    return { promise, resolve }
  }

  function fixture() {
    const id = 'a'.repeat(32), scope = `chrome-extension://${id}/`
    const start = vi.fn<(scope: string) => Promise<ServiceWorkerMain>>()
    const session = { serviceWorkers: { startWorkerForScope: start } } as unknown as Session
    const permits = vi.fn(() => true)
    const events = new BrowserExtensionEvents(session, permits)
    const worker = (versionId: number) => ({ scope, versionId, send: vi.fn() }) as unknown as ServiceWorkerMain
    const listen = (serviceWorker: ServiceWorkerMain, name: string, add = true) =>
      events.listen({ type: 'service-worker', session, serviceWorker } as IpcMainServiceWorkerInvokeEvent, id, name, add)
    return { id, scope, start, permits, events, worker, listen }
  }

  it('queues only subscribed events during top-level evaluation and dispatches in order when running', async () => {
    const { id, start, events, worker, listen } = fixture()
    const instance = worker(1)
    events.workerStatus(1, 'starting', instance)
    await events.emit(id, 'tabs.onCreated', [1])
    listen(instance, 'tabs.onCreated'); listen(instance, 'webNavigation.onCommitted')
    const deliveries = [
      events.emit(id, 'tabs.onCreated', [2]),
      events.emit(id, 'webNavigation.onCommitted', [3]),
      events.emit(id, 'tabs.onCreated', [4]),
    ]
    expect(instance.send).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    events.workerStatus(1, 'running', instance)
    await Promise.all(deliveries)
    events.workerStatus(1, 'running', instance)
    await events.emit(id, 'tabs.onCreated', [5])
    expect(start).not.toHaveBeenCalled()
    expect(vi.mocked(instance.send).mock.calls).toEqual([
      ['hbs:extension-event:tabs.onCreated', 2], ['hbs:extension-event:webNavigation.onCommitted', 3],
      ['hbs:extension-event:tabs.onCreated', 4], ['hbs:extension-event:tabs.onCreated', 5],
    ])
  })

  it('shares a wake request for a sleeping registration, including events between starting and running', async () => {
    const { id, scope, start, events, worker, listen } = fixture()
    const previous = worker(2), next = worker(2)
    events.workerStatus(2, 'running', previous)
    listen(previous, 'tabs.onUpdated')
    events.workerStatus(2, 'stopping')
    events.workerStatus(2, 'stopped')
    const wake = pendingWake()
    start.mockReturnValue(wake.promise)
    const first = events.emit(id, 'tabs.onUpdated', ['sleeping'])
    const second = events.emit(id, 'tabs.onUpdated', ['waking'])
    events.workerStatus(2, 'starting', next)
    const third = events.emit(id, 'tabs.onUpdated', ['starting'])
    listen(next, 'tabs.onUpdated')
    wake.resolve(next)
    await Promise.resolve()
    expect(next.send).not.toHaveBeenCalled()
    events.workerStatus(2, 'running', next)
    await Promise.all([first, second, third])
    expect(start).toHaveBeenCalledExactlyOnceWith(scope)
    expect(previous.send).not.toHaveBeenCalled()
    expect(vi.mocked(next.send).mock.calls.map(([, value]) => value)).toEqual(['sleeping', 'waking', 'starting'])
  })

  it('rechecks permissions and discards original subscriptions when removed, revoked or replaced', async () => {
    const { id, permits, events, worker, listen } = fixture()
    const first = worker(1)
    events.workerStatus(1, 'starting', first)
    listen(first, 'cookies.onChanged')
    const removed = events.emit(id, 'cookies.onChanged', ['removed'])
    listen(first, 'cookies.onChanged', false); listen(first, 'cookies.onChanged')
    await removed
    const unauthorized = events.emit(id, 'cookies.onChanged', ['revoked permission'])
    permits.mockReturnValue(false)
    events.workerStatus(1, 'running', first)
    await unauthorized
    expect(first.send).not.toHaveBeenCalled()
    permits.mockReturnValue(true)
    const old = worker(2), current = worker(3)
    events.workerStatus(2, 'starting', old); listen(old, 'cookies.onChanged')
    const stale = events.emit(id, 'cookies.onChanged', ['old version'])
    events.workerStatus(3, 'starting', current); listen(current, 'cookies.onChanged')
    await stale
    events.workerStatus(2, 'running', old)
    const revoked = events.emit(id, 'cookies.onChanged', ['unloaded'])
    events.revoke(id)
    await revoked
    events.workerStatus(3, 'running', current)
    expect(old.send).not.toHaveBeenCalled()
    expect(current.send).not.toHaveBeenCalled()
  })

  it('settles queued deliveries after a failed wake or stopped startup and ignores a late wake result', async () => {
    const { id, start, events, worker, listen } = fixture()
    const instance = worker(7)
    listen(instance, 'tabs.onRemoved')
    start.mockRejectedValueOnce(new Error('worker failed to start'))
    await events.emit(id, 'tabs.onRemoved', [1])
    const wake = pendingWake()
    start.mockReturnValueOnce(wake.promise)
    const cancelled = events.emit(id, 'tabs.onRemoved', [2])
    events.workerStatus(7, 'starting', instance)
    events.workerStatus(7, 'stopped')
    await cancelled
    wake.resolve(instance)
    await Promise.resolve()
    expect(instance.send).not.toHaveBeenCalled()
    start.mockResolvedValueOnce(instance)
    await events.emit(id, 'tabs.onRemoved', [3])
    expect(instance.send).toHaveBeenCalledExactlyOnceWith('hbs:extension-event:tabs.onRemoved', 3)
  })

  it('wakes after idle shutdown for new events arriving while the old worker is stopping', async () => {
    const { id, start, events, worker, listen } = fixture()
    const previous = worker(5), next = worker(5)
    listen(previous, 'tabs.onCreated')
    events.workerStatus(5, 'running', previous)
    events.workerStatus(5, 'stopping')
    const queued = events.emit(id, 'tabs.onCreated', [1])
    expect(start).not.toHaveBeenCalled()
    start.mockResolvedValue(next)
    events.workerStatus(5, 'stopped')
    await queued
    await events.emit(id, 'tabs.onCreated', [2])
    expect(start).toHaveBeenCalledTimes(1)
    expect(previous.send).not.toHaveBeenCalled()
    expect(vi.mocked(next.send).mock.calls.map(([, value]) => value)).toEqual([1, 2])
  })
})

describe('extension header rules and archive packaging', () => {
  function change(owner: string, operation: string, value?: string): Match {
    return { owner, priority: 1, scoped: false, action: { type: 'modifyHeaders', responseHeaders: [{ header: 'X-Trace', operation, value }] } }
  }

  async function cleanFixture(root: string, parent: string) {
    if (path.dirname(await fs.realpath(root)) !== await fs.realpath(parent)) throw new Error('Unexpected extension fixture path')
    await fs.rm(root, { recursive: true, force: true })
  }

  it('routes native messages only to registered origins and the owning worker, including framed UTF-8 and revocation', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    await fs.mkdir(parent, { recursive: true })
    const root = await fs.mkdtemp(path.join(parent, 'extension-native-'))
    const id = 'a'.repeat(32), name = 'test.echo', token = '11111111-1111-1111-1111-111111111111'
    const end = vi.fn(), send = vi.fn()
    const worker = { isDestroyed: () => false, versionId: 7, startTask: () => ({ end }), send }
    const event = { type: 'service-worker', serviceWorker: worker } as unknown as IpcMainServiceWorkerInvokeEvent
    const kill = vi.fn(), start = vi.fn(() => {
      const stdin = new PassThrough(), stdout = new PassThrough()
      stdin.on('data', (bytes: Buffer) => {
        stdout.write(bytes.subarray(0, 2))
        stdout.write(bytes.subarray(2, 6))
        stdout.write(bytes.subarray(6))
      })
      return Object.assign(new EventEmitter(), { stdin, stdout, kill, exitCode: null, signalCode: null }) as unknown as ChildProcessByStdio<PassThrough, PassThrough, null>
    })
    const native = new BrowserExtensionNativeMessaging(root, () => null, start)
    const request = (method: string, ...args: unknown[]) => native.request(event, id, 'runtime.' + method, args, () => true)
    try {
      const directory = path.join(root, 'NativeMessagingHosts')
      await fs.mkdir(directory)
      await fs.writeFile(path.join(directory, name + '.json'), JSON.stringify({ name, path: process.execPath, type: 'stdio', allowed_origins: ['chrome-extension://' + id + '/'] }))
      await expect(request('connectNative', '../test', token)).rejects.toThrow('Invalid native')
      await expect(native.request(event, 'b'.repeat(32), 'runtime.sendNativeMessage', [name, {}], () => true)).rejects.toThrow('forbidden')
      expect(start).not.toHaveBeenCalled()
      expect(await request('sendNativeMessage', name, { value: '测试' })).toEqual({ value: '测试' })
      await request('connectNative', name, token)
      const other = { type: 'service-worker', serviceWorker: { ...worker } } as unknown as IpcMainServiceWorkerInvokeEvent
      await expect(native.request(other, id, 'runtime.postNativeMessage', [token, 3], () => true)).rejects.toThrow('disconnected')
      await request('postNativeMessage', token, '回显')
      expect(send).toHaveBeenCalledWith('hbs:extension-event:nativePort:' + token, { message: '回显' })
      native.stopWorker(7)
      await expect(request('postNativeMessage', token, 'late')).rejects.toThrow('disconnected')
      expect(kill).toHaveBeenCalledTimes(2)
      expect(end).toHaveBeenCalledTimes(2)
      await request('connectNative', name, token)
      start.mock.results.at(-1)!.value.stdout.write(Buffer.alloc(4, 255))
      expect(send).toHaveBeenLastCalledWith('hbs:extension-event:nativePort:' + token, expect.objectContaining({ closed: true, error: expect.stringContaining('Invalid') }))
    } finally { native.revoke(id); await cleanFixture(root, parent) }
  })

  it('allows only the owning extension to append after a set, including after its first append', () => {
    expect(changeHeaders([
      change('new', 'set', 'first'), change('new', 'append', 'second'), change('old', 'append', 'ignored'),
      change('old', 'remove'), change('new', 'set', 'ignored'),
    ], 'responseHeaders', { 'x-trace': ['original'] })).toEqual({ 'x-trace': ['first', 'second'] })
  })

  it('keeps append-only headers open to appends and honours a prior remove across extensions', () => {
    const append = change('new', 'append', 'higher'), set = change('old', 'set', 'lower')
    expect(changeHeaders([append, set, change('old', 'append', 'another')], 'responseHeaders', {}))
      .toEqual({ 'X-Trace': ['higher', 'another'] })
    expect(changeHeaders([change('new', 'remove'), append, set], 'responseHeaders', { 'X-Trace': ['original'] })).toEqual({})
  })

  it('gives a block precedence over the newest redirect and keeps independent allow rules local', () => {
    const redirect = (owner: string): Match => ({
      owner, priority: 1, scoped: false, action: { type: 'redirect', redirect: { url: 'https://' + owner + '.example' } },
    })
    const rules = [redirect('new'), redirect('old'), { ...redirect('third'), action: { type: 'allow' } }]
    expect(decision(rules, 'https://origin.example')).toEqual({ cancel: false, redirectURL: 'https://new.example' })
    expect(decision([...rules, { ...redirect('fourth'), action: { type: 'block' } }], 'https://origin.example')).toEqual({ cancel: true })
  })

  it('extracts the selected extension ZIP with its original bytes and unique shallowest manifest', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    await fs.mkdir(parent, { recursive: true })
    const root = await fs.mkdtemp(path.join(parent, 'extension-archive-'))
    try {
      const archive = path.join(root, 'package.zip')
      const payload = Buffer.from([0, 255, 7, 9])
      await fs.writeFile(archive, zipSync({
        'bundle/manifest.json': Buffer.from('{}'), 'bundle/vendor/manifest.json': Buffer.from('{}'), 'bundle/assets/image.bin': payload,
      }))
      const { directory: resolved, digest } = await unpackChromeArchive(archive, path.join(root, 'out'))
      expect(resolved).toBe(path.join(root, 'out', 'bundle'))
      expect(await fs.readFile(path.join(resolved, 'assets', 'image.bin'))).toEqual(payload)
      await fs.writeFile(archive, zipSync({ 'one/manifest.json': payload, 'two/manifest.json': payload }))
      await expect(unpackChromeArchive(archive, path.join(root, 'changed'), { expectedDigest: digest })).rejects.toThrow('已更改')
      await expect(unpackChromeArchive(archive, path.join(root, 'ambiguous'))).rejects.toThrow('唯一')
    } finally { await cleanFixture(root, parent) }
  })

  it('validates every directory and file before writing any part of an archive', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    await fs.mkdir(parent, { recursive: true })
    const root = await fs.mkdtemp(path.join(parent, 'extension-validation-'))
    const empty = new Uint8Array()
    try {
      for (const extra of [
        { 'Icons/a.png': empty, 'icons/b.png': empty },
        { note: empty, 'note/example.txt': empty },
        { 'Manifest.json': empty },
        { 'CON.txt': empty }, { 'sub/LPT3/': empty }, { 'folder./name': empty }, { 'name ': empty },
        { link: [empty, { os: 3, attrs: 0o120777 * 65536 }] },
      ] as import('fflate').Zippable[]) {
        const archive = path.join(root, 'input.zip')
        const destination = path.join(root, 'output')
        await fs.writeFile(archive, zipSync({ 'manifest.json': empty, ...extra }))
        await expect(unpackChromeArchive(archive, destination)).rejects.toThrow(/冲突路径|无效路径|符号链接/u)
        await expect(fs.stat(destination)).rejects.toMatchObject({ code: 'ENOENT' })
      }
    } finally { await cleanFixture(root, parent) }
  })

  it('releases only its own picker and installation staging directories on return or failure', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    await fs.mkdir(parent, { recursive: true })
    const root = await fs.mkdtemp(path.join(parent, 'extension-staging-'))
    const archive = path.join(root, 'package.zip')
    const stagingParent = path.join(root, 'staging')
    try {
      await fs.mkdir(stagingParent)
      await fs.writeFile(path.join(stagingParent, 'other'), 'retained')
      await fs.writeFile(archive, zipSync({ 'bundle/manifest.json': Buffer.from('{}'), 'bundle/example.js': Buffer.from('code') }))
      const digest = await withChromeExtensionStaging(root, async staging => {
        const preview = await unpackChromeArchive(archive, staging, { preview: true })
        expect(await fs.readdir(preview.directory)).toEqual(['manifest.json'])
        return preview.digest
      })
      expect(await fs.readdir(stagingParent)).toEqual(['other'])
      await expect(withChromeExtensionStaging(root, async staging => {
        const candidate = await unpackChromeArchive(archive, staging, { expectedDigest: digest })
        expect(await fs.readFile(path.join(candidate.directory, 'example.js'), 'utf8')).toBe('code')
        throw new Error('cancel installation')
      })).rejects.toThrow('cancel installation')
      expect(await fs.readdir(stagingParent)).toEqual(['other'])
    } finally { await cleanFixture(root, parent) }
  })

  it('verifies CRX3 signed data, preserves the developer identity and rejects malformed and tampered inputs', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    await fs.mkdir(parent, { recursive: true })
    const root = await fs.mkdtemp(path.join(parent, 'extension-crx-'))
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const key = publicKey.export({ format: 'der', type: 'spki' })
    const signed = Buffer.concat([Buffer.from([10, 16]), createHash('sha256').update(key).digest().subarray(0, 16)])
    const zip = zipSync({ 'manifest.json': Buffer.from(JSON.stringify({ name: 'Fixture', manifest_version: 3, version: '1.0' })) })
    const signature = sign('sha256', Buffer.concat([Buffer.from('CRX3 SignedData\0'), Buffer.from([18, 0, 0, 0]), signed, zip]), privateKey)
    const proof = Buffer.concat([Buffer.from([10, key.length]), key, Buffer.from([18, signature.length]), signature])
    const header = Buffer.concat([Buffer.from([26, proof.length % 128 + 128, 1]), proof, Buffer.from([130, 241, 4, signed.length]), signed])
    const prefix = Buffer.alloc(12)
    prefix.write('Cr24')
    prefix.writeUInt32LE(3, 4)
    prefix.writeUInt32LE(header.length, 8)
    const file = path.join(root, 'fixture.crx')
    try {
      const bytes = Buffer.concat([prefix, header, zip])
      await fs.writeFile(file, bytes)
      const result = await unpackChromeArchive(file, path.join(root, 'out'))
      expect(JSON.parse(await fs.readFile(path.join(result.directory, 'manifest.json'), 'utf8')).key).toBe(key.toString('base64'))
      bytes[bytes.length - 1] ^= 1
      for (const bad of [bytes, prefix, zip]) {
        await fs.writeFile(file, bad)
        await expect(unpackChromeArchive(file, path.join(root, 'bad'))).rejects.toThrow('CRX')
      }
    } finally { await cleanFixture(root, parent) }
  })

  it('automatically updates marketplace installations while preserving identity and declining new permissions', async () => {
    const parent = path.resolve('.tmp/test-artifacts')
    await fs.mkdir(parent, { recursive: true })
    const root = await fs.mkdtemp(path.join(parent, 'extension-updates-'))
    const getPath = vi.spyOn(app, 'getPath').mockReturnValue(root)
    const prompt = vi.spyOn(dialog, 'showMessageBox').mockResolvedValue({ response: 0, checkboxChecked: false })
    const catalog = new MarketplaceCatalogService({
      disableDiskCache: true, bundledEntries: parseBrowserCatalog(bundledCatalog).document.entries,
    }, parseBrowserCatalog, 'browser-extensions.v1.json')
    const source = vi.spyOn(catalogApi, 'browserCatalog').mockReturnValue(catalog)
    const refresh = vi.spyOn(catalog, 'refresh').mockImplementation(async () => catalog.getSnapshot())
    const [first, second] = catalog.getEntries()
    let version = '1.0'
    const release = vi.spyOn(catalogApi, 'latestRelease').mockImplementation(async entry => {
      if (entry.id === first.id && version !== '1.0') throw new Error('First release unavailable')
      return { url: new URL('https://github.com/' + entry.source.repository + '/releases/download/v' + version + '/extension.zip'), id: version, digest: undefined, size: undefined }
    })
    const download = vi.spyOn(catalogApi, 'downloadRelease').mockImplementation(async (asset, directory) => {
      const permissions = asset.id === '3.0' ? ['tabs'] : []
      await fs.writeFile(path.join(directory, 'manifest.json'), JSON.stringify({ manifest_version: 3, name: 'Fixture', version: asset.id, permissions }))
      return { directory, digest: 'test' }
    })
    const session = {
      cookies: new EventEmitter(), isPersistent: () => true, registerPreloadScript: vi.fn(),
      serviceWorkers: new EventEmitter(),
      extensions: { loadExtension: async (directory: string) => ({ id: path.basename(directory) }), removeExtension: vi.fn() },
    } as unknown as Session
    let manager: BrowserExtensions | undefined
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      manager = new BrowserExtensions({
        session, preload: '', window: () => null, activeTab: () => null, prepareSession: vi.fn(),
        createTab: vi.fn(), navigateTab: vi.fn(), selectTab: vi.fn(), closeTab: vi.fn(), debuggerFor: vi.fn(),
        allowedUrl: vi.fn(), download: vi.fn(), downloads: () => [], downloadAction: vi.fn(),
        openDownloadDirectory: vi.fn(), privateObservation: vi.fn(), changed: vi.fn(),
      })
      await manager.request({ action: 'install-catalog', catalogId: first.id })
      const state = await manager.request({ action: 'install-catalog', catalogId: second.id })
      const id = state.extensions[1].id
      await manager.request({ action: 'configure', id, pinned: true })
      prompt.mockClear().mockResolvedValue({ response: 1, checkboxChecked: false })
      version = '2.0'
      await vi.advanceTimersByTimeAsync(MARKETPLACE_CATALOG_DEFAULT_STARTUP_DELAY_MS)
      expect(refresh).toHaveBeenCalledTimes(1)
      // Join the automatic check without starting a second download.
      const updated = await manager.request({ action: 'check-updates' })
      expect(refresh).toHaveBeenCalledTimes(1)
      expect(updated.extensions[0].updateError).toBe('First release unavailable')
      expect(updated.extensions[1]).toMatchObject({ id, version, pinned: true, enabled: true })
      expect(prompt).not.toHaveBeenCalled()
      version = '3.0'
      await vi.advanceTimersByTimeAsync(MARKETPLACE_CATALOG_DEFAULT_TTL_MS)
      expect(refresh).toHaveBeenCalledTimes(2)
      const declined = await manager.request({ action: 'check-updates' })
      expect(declined.extensions[1]).toMatchObject({ id, version: '2.0', pinned: true })
      expect(prompt).toHaveBeenCalledTimes(1)
      manager.suspend()
      await vi.advanceTimersByTimeAsync(MARKETPLACE_CATALOG_DEFAULT_TTL_MS)
      expect(refresh).toHaveBeenCalledTimes(2)
    } finally {
      manager?.suspend()
      vi.useRealTimers()
      download.mockRestore()
      release.mockRestore()
      refresh.mockRestore()
      source.mockRestore()
      catalog.dispose()
      prompt.mockRestore()
      getPath.mockRestore()
      await cleanFixture(root, parent)
    }
  })

  it('keeps bundled listings free of artwork and validates optional catalog icons', () => {
    const { document, warnings } = parseBrowserCatalog(bundledCatalog)
    expect(warnings).toEqual([])
    expect(document.entries).toHaveLength(bundledCatalog.entries.length)
    expect(bundledCatalog.entries.every(entry => !('icon' in entry))).toBe(true)
    const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
    const withArtwork = { ...document.entries[0], icon: png }
    expect(parseBrowserCatalog({ schemaVersion: 1, entries: [withArtwork] }).document.entries[0].icon).toBe(png)
    for (const icon of [undefined, 'https://example.com/icon.png', 'data:image/svg+xml,<svg/>', 'data:image/png;base64,broken']) {
      const entry = { ...document.entries[0], icon }
      const parsed = parseBrowserCatalog({ schemaVersion: 1, entries: [entry] })
      expect(parsed.document.entries[0].id).toBe(entry.id)
      expect(parsed.document.entries[0].icon).toBeUndefined()
    }
  })

  it('isolates malformed catalog entries and only downloads the exact upstream release asset', async () => {
    const { document, warnings } = parseBrowserCatalog(bundledCatalog)
    expect(warnings).toEqual([])
    const entry = document.entries[0]
    expect(parseBrowserCatalog({ schemaVersion: 1, entries: [null, entry, entry, { ...entry, id: 'other', source: { ...entry.source, repository: '../a' } }] }).skippedCount).toBe(3)
    const name = entry.source.assetPattern.replaceAll('*', '1.0')
    const asset = { id: 1, name, browser_download_url: 'https://github.com/' + entry.source.repository + '/releases/download/v1/' + name, size: 20 }
    const signal = new AbortController().signal
    const release = await latestRelease(entry, signal, async () => Response.json({ assets: [asset] }))
    await expect(downloadRelease(release, '', signal, async () => Response.redirect('https://example.com/other'))).rejects.toThrow('重定向')
    await expect(latestRelease(entry, signal, async () => Response.json({ assets: [asset, asset] }))).rejects.toThrow('唯一')
    const digest = 'sha256:' + 'b'.repeat(64)
    const tag = 'https://github.com/' + entry.source.repository + '/releases/tag/v1'
    const limited = await latestRelease(entry, signal, async url => {
      if (url.hostname === 'api.github.com') return new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } })
      if (url.pathname.endsWith('/latest')) return Response.redirect(tag)
      expect(url.href).toBe(tag.replace('tag/', 'expanded_assets/'))
      return new Response(`<li><a href="${release.url.pathname}">asset</a><span>${digest}</span></li>`)
    })
    expect(limited.digest).toBe(digest)
    expect(limited.url.href).toBe(asset.browser_download_url)
  })

  it('keeps optional site grants inside declared schemes and subdomains and gates expanded updates', () => {
    const manifest = { manifest_version: 3, name: 'Demo', version: '1', optional_host_permissions: ['https://*.example.com/*'] } as const
    const original: ChromeExtensionManifest = { ...manifest, optional_host_permissions: [...manifest.optional_host_permissions] }
    expect(declaredOptional(original, 'https://a.example.com/*')).toBe(true)
    expect(declaredOptional(original, 'http://a.example.com/*')).toBe(false)
    expect(declaredOptional(original, 'https://fakeexample.com/*')).toBe(false)
    expect(declaredOptional(original, '<all_urls>')).toBe(false)
    expect(coversSite('https://example.com/*', 'https://*.example.com/*')).toBe(false)
    expect(needsNewPermissions(original, { ...original, host_permissions: ['<all_urls>'] })).toBe(true)
    expect(needsNewPermissions(original, { ...original, version: '2' })).toBe(false)
  })

  it('creates a 2048-bit RSA public key in the same SPKI format used to derive stable extension IDs', async () => {
    const key = await newExtensionKey()
    const publicKey = createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' })
    expect(publicKey.asymmetricKeyType).toBe('rsa')
    expect(publicKey.asymmetricKeyDetails?.modulusLength).toBe(2048)
    expect(chromeExtensionId(key)).toMatch(/^[a-p]{32}$/u)
  })
})

describe('extension cookies, notifications, commands and options', () => {
  beforeEach(() => {
    electronMocks.notifications.length = 0
  })

  function fixture() {
    const cookies = Object.assign(new EventEmitter(), { get: vi.fn<() => Promise<Cookie[]>>(), set: vi.fn(), remove: vi.fn() })
    const session = { cookies } as unknown as Session
    const tab = { id: 5, session, getURL: () => 'https://example.org/', isDestroyed: () => false } as unknown as WebContents
    const manifest: ChromeExtensionManifest = { manifest_version: 3, name: 'Example', version: '1', host_permissions: ['https://example.org/*'] }
    const ext = { id: 'a'.repeat(32), enabled: true, directory: 'fixtures', name: manifest.name, manifest, permissions: ['cookies', 'notifications'] }
    const other: typeof ext = { ...ext, id: 'b'.repeat(32), manifest: { ...manifest, host_permissions: [] }, permissions: [] }
    const host = { session, extensions: () => [ext, other], tabs: () => [tab], tabInfo: vi.fn(() => ({ id: tab.id })),
      emit: vi.fn(), activate: vi.fn(), allowedUrl: vi.fn(() => true), createTab: vi.fn(async () => tab), selectTab: vi.fn() }
    const services = new BrowserExtensionServices(host)
    const request = (name: string, ...args: unknown[]) => services.request(ext, name, args)
    return { services, host, ext, other, tab, cookies, request }
  }

  const cookie: Cookie = { name: 'entry', value: 'test', domain: 'example.org', secure: true, path: '/', sameSite: 'lax' }
  const details = { url: 'https://example.org/', name: 'entry' }
  const note = { type: 'basic', title: 'Test', message: 'Example body', iconUrl: 'data:image/png;base64,a' }

  it('requires both the cookies permission and the target host grant; unscoped reads and events omit other hosts', async () => {
    const { cookies, ext, host, other, request, services } = fixture()
    const hidden = { ...cookie, domain: 'private.example' }
    cookies.get.mockResolvedValue([cookie, hidden])
    await expect(request('cookies.getAll', {})).resolves.toEqual([{ ...cookie, storeId: '0', httpOnly: false, hostOnly: false, session: false }])
    await expect(request('cookies.get', { ...details, url: 'https://private.example/' })).rejects.toThrow('permission')
    await expect(request('cookies.set', { ...details, domain: 'private.example' })).rejects.toThrow('domain')
    await expect(request('cookies.remove', { ...details, storeId: 'other' })).rejects.toThrow('store')
    await expect(services.request(other, 'cookies.getAllCookieStores', [])).rejects.toThrow('cookies')
    expect(cookies.set).not.toHaveBeenCalled()
    expect(cookies.remove).not.toHaveBeenCalled()
    cookies.emit('changed', {}, hidden, 'expired', true)
    cookies.emit('changed', {}, cookie, 'expired-overwrite', true)
    expect(host.emit).toHaveBeenCalledTimes(1)
    expect(host.emit).toHaveBeenCalledWith(ext.id, 'cookies.onChanged', expect.objectContaining({ cause: 'expired_overwrite', removed: true }))
    ext.permissions = []
    cookies.emit('changed', {}, cookie, 'explicit', true)
    expect(host.emit).toHaveBeenCalledTimes(1)
    services.destroy()
    expect(cookies.listenerCount('changed')).toBe(0)
  })

  it('uses the current session for lookups, mutations and the tab IDs in the default store', async () => {
    const { cookies, request } = fixture()
    const nested = { ...cookie, path: '/account', value: 'specific' }
    cookies.get.mockResolvedValue([cookie, nested])
    await expect(request('cookies.get', { ...details, url: 'https://example.org/account' })).resolves.toMatchObject(nested)
    await expect(request('cookies.set', { ...details, value: 'specific', path: '/account' })).resolves.toMatchObject(nested)
    expect(cookies.set).toHaveBeenCalledWith(expect.objectContaining({ ...details, path: '/account' }))
    await expect(request('cookies.remove', details)).resolves.toMatchObject({ ...details, storeId: '0' })
    expect(cookies.remove).toHaveBeenCalledWith(details.url, details.name)
    cookies.get.mockResolvedValue([])
    await expect(request('cookies.remove', details)).resolves.toMatchObject({ ...details, storeId: '0' })
    await expect(request('cookies.getAllCookieStores')).resolves.toEqual([{ id: '0', tabIds: [5] }])
  })

  it('rechecks grants after asynchronous cookie reads', async () => {
    const { cookies, ext, request } = fixture()
    cookies.get.mockImplementation(async () => { ext.permissions = []; return [cookie] })
    await expect(request('cookies.get', details)).rejects.toThrow('cookies')
  })

  it('checks the granted canonical cookie domain and scheme for lists and change events, even under a URL filter', async () => {
    const { cookies, ext, request, host } = fixture()
    ext.manifest.host_permissions = ['https://child.example.org/some-path/*']
    const child = { ...cookie, domain: 'child.example.org' }
    const parent = { ...cookie, domain: '.example.org' }
    const insecure = { ...child, secure: false }
    cookies.get.mockResolvedValue([child, parent, insecure])
    const scoped = { url: 'https://child.example.org/' }
    await expect(request('cookies.getAll', scoped)).resolves.toEqual([expect.objectContaining(child)])
    for (const item of [child, parent, insecure]) cookies.emit('changed', {}, item, 'inserted', false)
    expect(host.emit).toHaveBeenCalledTimes(1)
    expect(host.emit).toHaveBeenCalledWith(ext.id, 'cookies.onChanged', expect.objectContaining({ cause: 'explicit', cookie: expect.objectContaining(child) }))
    await expect(request('cookies.set', { ...scoped, domain: '.example.org' })).rejects.toThrow('permission')
  })

  it('keeps in-flight cookie replies within the extension installation that requested them', async () => {
    const { services, cookies, ext, request } = fixture()
    cookies.get.mockImplementationOnce(async () => {
      services.revoke(ext.id)
      await request('cookies.getAllCookieStores')
      return [cookie]
    })
    await expect(request('cookies.get', details)).rejects.toThrow('停用')
  })

  it('loads packaged icons and rejects traversal and links outside the extension before decoding', async () => {
    const { request, services, ext } = fixture()
    const parent = path.resolve('.tmp/test-artifacts')
    await fs.mkdir(parent, { recursive: true })
    const root = await fs.mkdtemp(path.join(parent, 'browser-notification-icons-'))
    const load = vi.spyOn(nativeImage, 'createFromPath')
    try {
      ext.directory = path.join(root, 'extension')
      const outside = path.join(root, 'extension-other')
      await fs.mkdir(ext.directory)
      await fs.mkdir(outside)
      const file = path.join(ext.directory, 'icon.png')
      await fs.writeFile(file, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGNg+A8AAQIBAEK+vGgAAAAASUVORK5CYII=', 'base64'))
      await fs.copyFile(file, path.join(outside, 'icon.png'))
      await fs.symlink(outside, path.join(ext.directory, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')

      await expect(request('notifications.create', 'valid', { ...note, iconUrl: 'icon.png' })).resolves.toBe('valid')
      expect(load).toHaveBeenCalledWith(await fs.realpath(file))
      for (const iconUrl of ['..%2Fextension-other/icon.png', 'linked/icon.png']) {
        await expect(request('notifications.update', 'valid', { iconUrl })).rejects.toThrow('扩展文件路径无效')
      }
      expect(load).toHaveBeenCalledTimes(1)
    } finally {
      load.mockRestore()
      services.destroy()
      if (path.dirname(root) === parent) await fs.rm(root, { recursive: true, force: true })
    }
  })

  it('isolates notification IDs and emits clicks and closes only to the owning, permitted extension', async () => {
    const { request, services, host, ext, other } = fixture()
    const id = await request('notifications.create', { ...note, buttons: [{ title: 'Read' }] })
    expect(typeof id).toBe('string')
    const notice = electronMocks.notifications.at(-1)!
    expect(notice.options.actions).toEqual([{ type: 'button', text: 'Read' }])
    notice.emit('action', { actionIndex: 0 })
    expect(host.emit).toHaveBeenCalledWith(ext.id, 'notifications.onButtonClicked', id, 0)
    notice.emit('action', { actionIndex: 1 })
    expect(host.emit).not.toHaveBeenCalledWith(ext.id, 'notifications.onButtonClicked', id, 1)
    notice.emit('click')
    expect(host.emit).toHaveBeenCalledWith(ext.id, 'notifications.onClicked', id)
    await expect(request('notifications.getAll')).resolves.toEqual({ [String(id)]: true })
    await expect(services.request(other, 'notifications.getAll', [])).rejects.toThrow('notifications')
    other.permissions.push('notifications')
    await expect(services.request(other, 'notifications.clear', [id])).resolves.toBe(false)
    await expect(request('notifications.update', id, { title: 'New title', silent: false })).resolves.toBe(true)
    expect(notice.listenerCount('click')).toBe(0)
    expect(electronMocks.notifications.at(-1)!.options).toMatchObject({ title: 'New title', body: note.message, silent: false })
    await expect(request('notifications.clear', id)).resolves.toBe(true)
    expect(host.emit).toHaveBeenLastCalledWith(ext.id, 'notifications.onClosed', id, false)
    expect(host.emit).toHaveBeenCalledTimes(3)
    await expect(request('notifications.getPermissionLevel')).resolves.toBe('granted')
    await expect(request('notifications.create', { ...note, iconUrl: 'file:///C:/private.png' })).rejects.toThrow('icon')
  })

  it('drops notification events after permission loss and detaches native callbacks across user dismissal and unload', async () => {
    const { request, services, host, ext } = fixture()
    await request('notifications.create', 'one', note)
    await request('notifications.create', 'two', note)
    const one = electronMocks.notifications.at(-2)!, two = electronMocks.notifications.at(-1)!
    one.emit('close')
    expect(host.emit).toHaveBeenLastCalledWith(ext.id, 'notifications.onClosed', 'one', true)
    ext.permissions = []
    two.emit('click')
    services.revoke(ext.id)
    expect(two.listenerCount('close')).toBe(0)
    expect(host.emit).toHaveBeenCalledTimes(1)
  })

  it('routes assigned shortcuts to the owner and action shortcuts through toolbar activation', async () => {
    const { request, host, ext, other, services, tab } = fixture()
    ext.manifest.commands = { read: { description: 'Test', suggested_key: { default: 'Ctrl+Shift+Y', mac: 'MacCtrl+Shift+Y' } },
      _execute_action: { suggested_key: 'Alt+Q' }, unset: { description: 'No binding' } }
    other.manifest.commands = { read: { suggested_key: { default: 'Ctrl+Shift+Y', mac: 'MacCtrl+Shift+Y' } } }
    const input = { key: 'Y', shift: true, control: true, type: 'keyDown' } as Input
    expect(services.handleInput(tab, input)).toBe(true)
    expect(host.emit).toHaveBeenCalledWith(ext.id, 'commands.onCommand', 'read', { id: 5 })
    expect(services.handleInput(tab, { ...input, type: 'keyUp' })).toBe(false)
    expect(services.handleInput(tab, { ...input, isAutoRepeat: true })).toBe(false)
    expect(services.handleInput(tab, { ...input, shift: false, control: false, alt: true, key: 'q' })).toBe(true)
    expect(host.activate).toHaveBeenCalledWith(ext.id)
    await expect(request('commands.getAll')).resolves.toEqual(expect.arrayContaining([expect.objectContaining({ name: 'unset', shortcut: '' })]))
    await expect(services.request(other, 'commands.getAll', [])).resolves.toEqual([expect.objectContaining({ shortcut: '' })])
    ext.enabled = false
    expect(services.handleInput(tab, input)).toBe(true)
    expect(host.emit).toHaveBeenLastCalledWith(other.id, 'commands.onCommand', 'read', { id: 5 })
  })

  it('opens or selects the extension’s own options document through the host URL guard', async () => {
    const { request, host, ext, tab } = fixture()
    ext.manifest.options_page = 'options.html'
    const url = `chrome-extension://${ext.id}/options.html`
    await request('runtime.openOptionsPage')
    expect(host.createTab).toHaveBeenCalledWith({ url, active: true })
    vi.spyOn(tab, 'getURL').mockReturnValue(url)
    await request('runtime.openOptionsPage')
    expect(host.selectTab).toHaveBeenCalledWith(tab)
    host.allowedUrl.mockReturnValue(false)
    await expect(request('runtime.openOptionsPage')).rejects.toThrow('options page')
    ext.manifest.options_ui = { page: 'https://example.org/' }
    await expect(request('runtime.openOptionsPage')).rejects.toThrow('options page')
  })
})

describe('BrowserExtensionTabs', () => {
  const session = { isPersistent: () => true } as Session

  function makeMainFrame(url: string, id: number) {
    return Object.assign(new EventEmitter(), { url, frameTreeNodeId: id, routingId: id, processId: 1, detached: false, isDestroyed: () => false })
  }
  function makeFrame(url: string, id: number, parent?: ReturnType<typeof makeMainFrame>) {
    return Object.assign(new EventEmitter(), { url, parent, frameTreeNodeId: id + 5, routingId: id, processId: 1, detached: false, isDestroyed: () => false })
  }
  function makeTab(id: number, url: string) {
    let factor = 1, mode = 'default'
    const main = makeMainFrame(url, id), sub = makeFrame(url + '/iframe', id + 1, main)
    const contents = Object.assign(new EventEmitter(), {
      id, session, mainFrame: Object.assign(main, { framesInSubtree: [main, sub] }),
      isDestroyed: () => false, getURL: () => main.url, getTitle: () => 'Original title',
      audioMuted: false, isCurrentlyAudible: () => false, isLoading: () => false,
      getZoomMode: () => mode, setZoomMode: (value: string) => { mode = value },
      getZoomFactor: () => factor, setZoomFactor: (value: number) => { factor = value },
      loadURL: vi.fn(async (value: string) => {
        main.url = value
        contents.emit('did-frame-navigate', {}, value, 200, 'OK', true, 1, id)
      }),
    })
    return { main, sub, contents, tab: contents as unknown as WebContents }
  }
  function fixture() {
    const emit = vi.fn()
    const extension = (id: string, permissions: string[], hosts: string[] = []) => ({
      id, enabled: true, permissions, allowFileAccess: false, manifest: { name: id, version: '1', manifest_version: 3 as const, host_permissions: hosts },
    })
    const limited = extension('a'.repeat(32), [], ['https://public.example/*'])
    const granted = extension('b'.repeat(32), ['webNavigation', 'tabs'])
    const original = makeTab(1, 'https://private.example/')
    let active = original.tab, counter = 1
    const window = Object.assign(new EventEmitter(), {
      id: 42, getBounds: () => ({ x: 0, y: 0, width: 1000, height: 600 }), getContentBounds: () => ({ width: 1000, height: 600 }),
      isDestroyed: () => false, isAlwaysOnTop: () => false, isFullScreen: () => false, isFocused: () => true, isMaximized: () => false, isMinimized: () => false,
      setBounds: vi.fn(), focus: vi.fn(), close: vi.fn(),
    })
    const createTab = vi.fn(async ({ url = 'about:blank', active: activate = true }) => {
      const { tab } = makeTab(++counter, url)
      if (activate) active = tab
      bridge.addTab(tab)
      return tab
    })
    const closeTab = vi.fn((tab: WebContents) => bridge.removeTab(tab))
    const bridge = new BrowserExtensionTabs({
      emit, session, extensions: () => [limited, granted], window: () => window as unknown as BrowserWindow, activeTab: () => active,
      searchUrl: query => 'https://public.example/search?q=' + encodeURIComponent(query),
      createTab, closeTab, selectTab: tab => { active = tab; bridge.selectTab(tab) },
      navigateTab: (tab, url) => tab.loadURL(url),
      allowedUrl: url => /^(?:https?:|about:blank$|chrome-extension:)/u.test(url),
    })
    bridge.addTab(original.tab)
    const calls = (id: string, name: string) => emit.mock.calls.filter(([extensionId, event]) => extensionId === id && event === name).map(values => values.slice(2))
    return { original, window, granted, limited, bridge, emit, createTab, closeTab, calls }
  }

  it('uses the Host search engine and rejects tabId combined with a disposition', async () => {
    const { limited, bridge, createTab, original } = fixture()
    const search = (options: unknown) => bridge.request(limited, 'search.query', [options])
    await expect(search({ text: 'test' })).rejects.toThrow()
    limited.permissions.push('search')
    await expect(search({ text: 'test', tabId: 1, disposition: 'CURRENT_TAB' })).rejects.toThrow()
    await search({ text: 'one two', tabId: 1 })
    expect(original.contents.loadURL).toHaveBeenCalledWith('https://public.example/search?q=one%20two')
    await search({ text: 'other', disposition: 'NEW_TAB' })
    expect(createTab).toHaveBeenCalledWith({ url: 'https://public.example/search?q=other', active: undefined })
  })

  it('grants activeTab metadata only on invocation, stays on origin, and revokes across navigations and unloads', async () => {
    const { limited, bridge, original } = fixture()
    limited.permissions.push('activeTab')
    const read = () => bridge.request(limited, 'tabs.get', [1])
    expect(await read()).not.toHaveProperty('url')
    bridge.grantActiveTab(limited.id, original.tab)
    expect(await read()).toHaveProperty('url', 'https://private.example/')
    await original.tab.loadURL('https://private.example/another')
    expect(await read()).toHaveProperty('url', 'https://private.example/another')
    await original.tab.loadURL('https://other.example/')
    await original.tab.loadURL('https://private.example/')
    expect(await read()).not.toHaveProperty('url')
    bridge.grantActiveTab(limited.id, original.tab)
    bridge.revoke(limited.id)
    expect(await read()).not.toHaveProperty('url')
  })

  it('keeps tab groups contiguous, protects metadata and rejects invalid moves without partial changes', async () => {
    const { limited, granted, bridge, calls } = fixture()
    granted.permissions.push('tabGroups')
    const request = (name: string, ...args: unknown[]) => bridge.request(granted, name, args)
    for (let i = 0; i < 4; i++) await request('tabs.create', { active: false })
    const group = await request('tabs.group', { tabIds: [1, 3, 5] })
    expect(await request('tabs.query', { groupId: group })).toMatchObject([{ id: 1, index: 0 }, { id: 3, index: 1 }, { id: 5, index: 2 }])
    await request('tabs.ungroup', 3)
    expect(await request('tabs.query', { groupId: group })).toMatchObject([{ id: 1, index: 0 }, { id: 5, index: 1 }])
    await request('tabs.update', 3, { pinned: true })
    await expect(request('tabs.move', [1, 1234], { index: 0 })).rejects.toThrow()
    await expect(request('tabGroups.move', group, { index: 0 })).rejects.toThrow()
    await expect(request('tabGroups.update', group, { title: 'invalid', color: 'unknown' })).rejects.toThrow()
    expect(await request('tabGroups.get', group)).not.toHaveProperty('title')
    await expect(bridge.request(limited, 'tabGroups.query', [{}])).rejects.toThrow()
    expect(calls(limited.id, 'tabGroups.onCreated')).toEqual([])
    await request('tabs.remove', [1, 5])
    expect(calls(granted.id, 'tabGroups.onRemoved')).toEqual([[expect.objectContaining({ id: group })]])
  })

  it('scopes tab/window requests, strips protected fields from queries and nested window results, and protects the workspace window', async () => {
    const { bridge, limited, granted, window, createTab, original, calls } = fixture()
    const one = await bridge.request(limited, 'tabs.get', [1])
    expect(one).toMatchObject({ id: 1, index: 0, active: true })
    expect(one).not.toHaveProperty('url')
    expect(one).not.toHaveProperty('title')
    expect(await bridge.request(limited, 'tabs.query', [{ url: 'https://private.example/*' }])).toEqual([])
    expect(await bridge.request(limited, 'tabs.getCurrent', [], original.tab)).toEqual(one)
    expect(await bridge.request(limited, 'tabs.getCurrent', [])).toBeUndefined()
    expect(await bridge.request(limited, 'windows.getCurrent', [{ populate: true }])).toMatchObject({ id: 42, tabs: [one] })
    expect(await bridge.request(limited, 'windows.getLastFocused', [])).not.toHaveProperty('tabs')
    expect(await bridge.request(granted, 'windows.getAll', [{ populate: true }])).toMatchObject([{ tabs: [{ url: original.main.url, title: 'Original title' }] }])
    await expect(bridge.request(limited, 'windows.remove', [42])).rejects.toThrow('工作区')
    expect(window.close).not.toHaveBeenCalled()
    await expect(bridge.request(granted, 'windows.create', [{ url: ['https://ok.example/', 'javascript:alert(1)'] }])).rejects.toThrow()
    expect(createTab).not.toHaveBeenCalled()
    await expect(bridge.request(granted, 'tabs.create', [{ url: 'file:///blocked' }])).rejects.toThrow()
    await expect(bridge.request(granted, 'tabs.update', [1, { url: 'javascript:alert(1)' }])).rejects.toThrow()
    expect(original.contents.loadURL).not.toHaveBeenCalled()
    const created = await bridge.request(limited, 'tabs.create', [{ url: 'https://public.example/one', active: false }])
    expect(created).toMatchObject({ id: 2, active: false, url: 'https://public.example/one' })
    expect(calls(limited.id, 'tabs.onCreated').at(-1)).toMatchObject([{ id: 2, url: 'https://public.example/one' }])
    await bridge.request(limited, 'tabs.update', [2, { active: true, url: 'https://public.example/two' }])
    expect(calls(limited.id, 'tabs.onActivated').at(-1)).toMatchObject([{ tabId: 2, previousTabId: 1 }])
    await expect(bridge.request(limited, 'tabs.remove', [[2, 923]])).rejects.toThrow()
    expect(bridge.ownsTab(2)).toBe(true)
    await bridge.request(limited, 'tabs.remove', [2])
    expect(bridge.ownsTab(2)).toBe(false)
    expect(calls(limited.id, 'tabs.onRemoved')).toEqual([[2, { windowId: 42, isWindowClosing: false }]])
    await bridge.request(granted, 'windows.create', [{ url: ['options.html', 'https://public.example/'] }])
    expect(createTab).toHaveBeenCalledWith({ url: `chrome-extension://${granted.id}/options.html` })
    await bridge.request(granted, 'windows.update', [42, { width: 800, focused: true }])
    expect(window.setBounds).toHaveBeenCalledWith({ x: 0, y: 0, width: 800, height: 600 })
    expect(window.focus).toHaveBeenCalledOnce()
    window.emit('focus')
    window.emit('resize')
    window.emit('closed')
    expect(calls(granted.id, 'windows.onFocusChanged')).toEqual([[42]])
    expect(calls(granted.id, 'windows.onBoundsChanged')).toMatchObject([[{ id: 42 }]])
    expect(calls(granted.id, 'windows.onRemoved')).toEqual([[42]])
    expect(window.listenerCount('focus')).toBe(0)
  })

  it('reports actual pending navigation, without exposing previous page metadata across a permission boundary', async () => {
    const { original, bridge, limited, granted, calls } = fixture()
    const { contents, main } = original
    const next = 'https://public.example/new'
    contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, frame: main, url: next })
    expect(calls(limited.id, 'tabs.onUpdated').at(-1)).toMatchObject([1, { url: next, status: 'loading' }, { url: next, pendingUrl: next }])
    expect(calls(limited.id, 'tabs.onUpdated').at(-1)?.[2]).not.toHaveProperty('title')
    const match = await bridge.request(limited, 'tabs.query', [{ url: 'https://public.example/*' }])
    expect(match).toMatchObject([{ id: 1, pendingUrl: next }])
    expect(match).not.toMatchObject([{ url: original.main.url }])
    expect(await bridge.request(limited, 'tabs.query', [{ title: 'Original*' }])).toEqual([])
    expect(contents.getURL()).toBe('https://private.example/')
    const privateUrl = 'https://private.example/secret'
    contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false, frame: main, url: privateUrl })
    const restricted = calls(limited.id, 'tabs.onUpdated').at(-1)
    expect(restricted?.[1]).toEqual({ status: 'loading' })
    for (const key of ['url', 'pendingUrl', 'title', 'favIconUrl']) expect(restricted?.[2]).not.toHaveProperty(key)
    expect(calls(granted.id, 'tabs.onUpdated').at(-1)?.[1]).toEqual({ status: 'loading', url: privateUrl })
  })

  it('exposes frame-specific navigation and document lifecycle only to permitted extensions and detaches listeners on removal', async () => {
    const { original, bridge, granted, limited, calls } = fixture()
    const { contents, tab, main, sub } = original
    await expect(bridge.request(limited, 'webNavigation.getAllFrames', [{ tabId: 1 }])).rejects.toThrow('webNavigation')
    const frames = await bridge.request(granted, 'webNavigation.getAllFrames', [{ tabId: 1 }])
    expect(frames).toMatchObject([{ frameId: 0, parentFrameId: -1 }, { frameId: sub.frameTreeNodeId, parentFrameId: 0 }])
    expect(await bridge.request(granted, 'webNavigation.getFrame', [{ tabId: 1, frameId: sub.frameTreeNodeId }])).toMatchObject({ url: sub.url, frameType: 'sub_frame' })
    const next = 'https://private.example/lifecycle'
    contents.emit('did-start-navigation', { url: next, isMainFrame: false, isSameDocument: false, frame: sub })
    sub.url = next
    contents.emit('did-frame-navigate', {}, next, 200, 'OK', false, sub.processId, sub.routingId)
    sub.emit('dom-ready')
    contents.emit('did-frame-finish-load', {}, false, sub.processId, sub.routingId)
    for (const name of ['onBeforeNavigate', 'onCommitted', 'onDOMContentLoaded', 'onCompleted']) {
      expect(calls(granted.id, `webNavigation.${name}`)).toMatchObject([[{ tabId: 1, frameId: sub.frameTreeNodeId, url: next }]])
      expect(calls(limited.id, `webNavigation.${name}`)).toEqual([])
    }
    contents.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', 'https://missing.example/', false, sub.processId, sub.routingId)
    expect(calls(granted.id, 'webNavigation.onErrorOccurred')).toMatchObject([[
      { tabId: 1, frameId: sub.frameTreeNodeId, url: 'https://missing.example/', error: 'ERR_NAME_NOT_RESOLVED' },
    ]])
    expect(calls(limited.id, 'webNavigation.onErrorOccurred')).toEqual([])
    contents.emit('did-navigate-in-page', {}, next + '#anchor', false, sub.processId, sub.routingId)
    contents.emit('did-navigate-in-page', {}, next + '/history', false, sub.processId, sub.routingId)
    expect(calls(granted.id, 'webNavigation.onReferenceFragmentUpdated')).toHaveLength(1)
    expect(calls(granted.id, 'webNavigation.onHistoryStateUpdated')).toHaveLength(1)
    const target = makeTab(10, 'https://target.example/')
    bridge.addTab(target.tab)
    bridge.createdNavigationTarget(tab, target.tab, target.main.url, main.url)
    expect(calls(granted.id, 'webNavigation.onCreatedNavigationTarget')).toMatchObject([[{ sourceFrameId: 0, sourceTabId: 1, tabId: 10 }]])
    bridge.removeTab(tab)
    expect(sub.listenerCount('dom-ready')).toBe(0)
    expect(contents.listenerCount('did-frame-navigate')).toBe(0)
    expect(await bridge.request(granted, 'webNavigation.getAllFrames', [{ tabId: 1 }])).toEqual([])
  })

  it('routes zoom and settings through the owned tab, emits changes once, and skips disabled extensions', async () => {
    const { bridge, limited, granted, calls } = fixture()
    limited.enabled = false
    await bridge.request(granted, 'tabs.setZoomSettings', [{ mode: 'automatic', scope: 'per-tab' }])
    await bridge.request(granted, 'tabs.setZoom', [1, 1.5])
    expect(await bridge.request(granted, 'tabs.getZoomSettings', [])).toEqual({ mode: 'automatic', scope: 'per-tab', defaultZoomFactor: 1 })
    expect(await bridge.request(granted, 'tabs.getZoom', [1])).toBe(1.5)
    await bridge.request(granted, 'tabs.setZoom', [1.5])
    expect(calls(granted.id, 'tabs.onZoomChange')).toMatchObject([[{ oldZoomFactor: 1, newZoomFactor: 1.5, tabId: 1 }]])
    expect(calls(limited.id, 'tabs.onZoomChange')).toEqual([])
    await bridge.request(granted, 'tabs.setZoom', [0])
    expect(await bridge.request(granted, 'tabs.getZoom', [])).toBe(1)
    await bridge.request(granted, 'tabs.setZoomSettings', [{ mode: 'disabled' }])
    await expect(bridge.request(granted, 'tabs.setZoom', [1.2])).rejects.toThrow('disabled')
    await expect(bridge.request(granted, 'tabs.getZoom', [972])).rejects.toThrow('tab')
  })

  it('shares per-origin zoom, keeps per-tab changes local, and restores the destination origin after navigation', async () => {
    const { bridge, granted } = fixture()
    await bridge.request(granted, 'tabs.create', [{ url: 'https://private.example/two' }])
    await bridge.request(granted, 'tabs.setZoom', [2, 1.5])
    expect(await bridge.request(granted, 'tabs.getZoom', [1])).toBe(1.5)
    await bridge.request(granted, 'tabs.setZoomSettings', [2, { mode: 'automatic', scope: 'per-tab' }])
    await bridge.request(granted, 'tabs.setZoom', [2, 2])
    expect(await bridge.request(granted, 'tabs.getZoom', [1])).toBe(1.5)
    await bridge.request(granted, 'tabs.update', [2, { url: 'https://public.example/three' }])
    expect(await bridge.request(granted, 'tabs.getZoom', [2])).toBe(1)
    await bridge.request(granted, 'tabs.update', [2, { url: 'https://private.example/four' }])
    expect(await bridge.request(granted, 'tabs.getZoom', [2])).toBe(1.5)
    await expect(bridge.request(granted, 'tabs.setZoomSettings', [2, { mode: 'manual', scope: 'per-origin' }])).rejects.toThrow()
    await bridge.request(granted, 'tabs.setZoomSettings', [2, { mode: 'disabled' }])
    expect(await bridge.request(granted, 'tabs.getZoom', [2])).toBe(1)
  })
})
