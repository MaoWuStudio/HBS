// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { app, BrowserWindow } from 'electron'
import type { BrowserUserPreferences } from '@shared/browser/browserUserActions'
import type { ExtensionWorkbenchScope } from '../extensions/extension-workbench-domain'

const mocks = vi.hoisted(() => ({ createView: vi.fn(), fromPartition: vi.fn(), openPath: vi.fn(), openExternal: vi.fn(), chooseDirectory: vi.fn(), choosePasskey: vi.fn() }))
vi.mock('electron', async () => (
  await import('../../test-support/electron-mock')
).createElectronMock({
  app: { getLocale: () => 'en-US', getPath: () => historyDirectory },
  screen: { getDisplayMatching: () => ({ scaleFactor: 1 }) },
  WebContentsView: mocks.createView,
  session: { fromPartition: mocks.fromPartition },
  shell: { openPath: mocks.openPath, openExternal: mocks.openExternal },
  dialog: { showMessageBox: mocks.choosePasskey, showOpenDialog: mocks.chooseDirectory },
}).electronMock)
vi.mock('../persistence/app-storage-paths', async original => ({ ...await original<typeof import('../persistence/app-storage-paths')>(), resolveAppStorageBaseDir: () => historyDirectory }))

import { BrowserWorkbenchService } from './browser-workbench-service'
import { createBrowserPluginPort } from './browser-plugin-port'

fs.mkdirSync(path.resolve('.tmp/test-artifacts'), { recursive: true })
const historyDirectory = fs.mkdtempSync(path.resolve('.tmp/test-artifacts/browser-service-'))

function fakeView() {
  let attached = false
  let leaseSequence = 0
  let devToolsOpened = false
  const devToolsWebContents = { focus: vi.fn() }
  const contents = Object.assign(new EventEmitter(), {
    destroyed: false,
    throttled: true,
    getBackgroundThrottling: vi.fn(() => contents.throttled),
    setBackgroundThrottling: vi.fn((value: boolean) => { contents.throttled = value }),
    url: '',
    zoom: 1,
    isDestroyed: vi.fn(() => contents.destroyed),
    close: vi.fn(() => { contents.destroyed = true; contents.emit('destroyed') }),
    stop: vi.fn(),
    focus: vi.fn(),
    isDevToolsOpened: vi.fn(() => devToolsOpened),
    openDevTools: vi.fn(() => { devToolsOpened = true }),
    closeDevTools: vi.fn(() => { devToolsOpened = false }),
    inspectElement: vi.fn(),
    devToolsWebContents: null as typeof devToolsWebContents | null,
    canGoBack: vi.fn(() => false), canGoForward: vi.fn(() => false), goBack: vi.fn(), goForward: vi.fn(), reload: vi.fn(),
    getURL: vi.fn(() => contents.url), getTitle: vi.fn(() => ''),
    getZoomFactor: vi.fn(() => contents.zoom), setZoomFactor: vi.fn((factor: number) => { contents.zoom = factor }),
    enableDeviceEmulation: vi.fn(), disableDeviceEmulation: vi.fn(),
    debugger: Object.assign(new EventEmitter(), { isAttached: () => attached, attach: () => { attached = true }, detach: () => { attached = false }, sendCommand: vi.fn(async (method: string) => {
      if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: 'page' } }
      if (method === 'Target.attachToTarget') return { sessionId: `lease-${++leaseSequence}` }
      return method === 'Page.getLayoutMetrics' ? { cssContentSize: { x: 0, y: 0, width: 600, height: 2400 } } : { data: Buffer.from('test screenshot').toString('base64') }
    }) }),
    setWebRTCIPHandlingPolicy: vi.fn(), setUserAgent: vi.fn(), setWindowOpenHandler: vi.fn(), executeJavaScript: vi.fn(async () => ''),
    executeJavaScriptInIsolatedWorld: vi.fn(async () => ({ populated: false, hasSensitiveForm: false })),
    capturePage: vi.fn(async () => ({ toDataURL: () => 'data:image/png;base64,AA==', getScaleFactors: () => [1.5], isEmpty: () => false, getSize: () => ({ width: 600, height: 500 }), toJPEG: () => Buffer.from('test frame'), toPNG: () => Buffer.from('test screenshot') })),
    loadURL: vi.fn(async (url: string) => { contents.url = url; contents.emit('did-navigate', {}, url); contents.emit('did-stop-loading'); contents.emit('did-finish-load') }),
  })
  Object.assign(contents, { navigationHistory: { canGoBack: contents.canGoBack, canGoForward: contents.canGoForward, goBack: contents.goBack, goForward: contents.goForward } })
  Object.defineProperty(contents, 'devToolsWebContents', { get: () => (devToolsOpened ? devToolsWebContents : null), enumerable: true, configurable: true })
  const view = { webContents: contents, visible: false, bounds: { x: 0, y: 0, width: 0, height: 0 }, setBackgroundColor: vi.fn(), setVisible: vi.fn((visible: boolean) => { view.visible = visible }), setBounds: vi.fn((bounds: { x: number; y: number; width: number; height: number }) => { view.bounds = bounds }) }
  Object.assign(view, { getBounds: () => view.bounds, getVisible: () => view.visible })
  return view
}

function fixture(availability?: ConstructorParameters<typeof BrowserWorkbenchService>[1]) {
  const views: ReturnType<typeof fakeView>[] = []
  mocks.createView.mockImplementation(function () { const view = fakeView(); views.push(view); return view })
  const children = new Set<ReturnType<typeof fakeView>>()
  const window = Object.assign(new EventEmitter(), { focus: vi.fn(), isDestroyed: () => false, getContentSize: () => [1200, 800], getBounds: () => ({ x: 0, y: 0, width: 1200, height: 800 }), contentView: { addChildView: (view: ReturnType<typeof fakeView>) => children.add(view), removeChildView: (view: ReturnType<typeof fakeView>) => children.delete(view) }, webContents: { send: vi.fn(), isDestroyed: () => false, getZoomFactor: vi.fn(() => 1) } })
  let preferences: BrowserUserPreferences = { retainSession: true, openLinksInPanel: true, allowedOrigins: [] }
  const localFiles = new Set<string>()
  const preferencesStore = {
    get: () => preferences,
    set: (input: Partial<BrowserUserPreferences>) => (preferences = { ...preferences, ...input }),
    websitePolicy: () => ({ origins: preferences.allowedOrigins, restricted: preferences.allowedOrigins.length > 0 }),
    retainSession: () => preferences.retainSession,
    downloads: () => ({ downloadDirectory: preferences.downloadDirectory, askBeforeDownload: preferences.askBeforeDownload }),
    grantLocalFile: vi.fn((filename: string) => { localFiles.add(filename.toLowerCase()) }),
    hasLocalFile: vi.fn((filename: string) => localFiles.has(filename.toLowerCase())),
  }
  const browser = new BrowserWorkbenchService(() => window as unknown as BrowserWindow, { preferences: preferencesStore, ...availability })
  return { browser, window, views, children, preferencesStore }
}

function pluginScope(sessionId = 'plugin-chat') {
  const abort = new AbortController()
  let current = true
  const scope: ExtensionWorkbenchScope = {
    installationId: `plugin-${sessionId}`,
    sessionId,
    workspaceId: 'workspace',
    workspacePath: 'F:/fixture',
    access: 'read-write',
    signal: abort.signal,
    assertCurrent() { if (!current) throw new Error('plugin_identity_expired') },
  }
  return { scope, abort, expire() { current = false } }
}

describe('Host-owned browser tabs', () => {
  afterAll(() => {
    if (path.dirname(historyDirectory) === path.resolve('.tmp/test-artifacts')) fs.rmSync(historyDirectory, { recursive: true, force: true })
  })

  beforeEach(() => {
    mocks.createView.mockReset()
    mocks.chooseDirectory.mockReset()
    mocks.choosePasskey.mockReset()
    mocks.openPath.mockReset().mockResolvedValue('')
    mocks.openExternal.mockReset().mockResolvedValue(undefined)
    mocks.fromPartition.mockReset().mockReturnValue({
      getUserAgent: () => 'Mozilla/5.0 Chrome/150.0.0.0 Safari/537.36',
      setUserAgent: vi.fn(),
      setPermissionRequestHandler: vi.fn(),
      setPermissionCheckHandler: vi.fn(),
      webRequest: { onBeforeRequest: vi.fn() },
      cookies: { set: vi.fn().mockResolvedValue(undefined), flushStore: vi.fn().mockResolvedValue(undefined) },
      on: vi.fn(),
      clearStorageData: vi.fn().mockResolvedValue(undefined),
      clearCache: vi.fn().mockResolvedValue(undefined),
      clearAuthCache: vi.fn().mockResolvedValue(undefined),
    })
  })

  it('uses the runtime Chromium UA for the browser partition, first navigation and popup', async () => {
    const { browser, views } = fixture()
    const expected = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/151.0.1234.0 Safari/537.36'
    const partition = mocks.fromPartition()
    let userAgent = expected.replace('Chrome/', 'HongBaoShu/1.2.0-preview Chrome/') + ' Electron/44.10.0'
    partition.getUserAgent = () => userAgent
    partition.setUserAgent.mockImplementation((next: string) => { userAgent = next })
    await browser.open({ url: 'https://example.test/' })
    const main = views[0].webContents
    expect(partition.setUserAgent).toHaveBeenCalledExactlyOnceWith(expected)
    expect(main.setWebRTCIPHandlingPolicy).toHaveBeenCalledExactlyOnceWith('default_public_interface_only')
    expect(main.setWebRTCIPHandlingPolicy.mock.invocationCallOrder[0]).toBeLessThan(main.loadURL.mock.invocationCallOrder[0])
    expect(main.setUserAgent).toHaveBeenCalledExactlyOnceWith(expected)
    expect(main.setUserAgent.mock.invocationCallOrder[0]).toBeLessThan(main.loadURL.mock.invocationCallOrder[0])
    const popup = main.setWindowOpenHandler.mock.calls[0][0]({ url: 'https://example.test/popup', disposition: 'foreground-tab' })
    popup.createWindow({})
    expect(views[1].webContents.setWebRTCIPHandlingPolicy).toHaveBeenCalledExactlyOnceWith('default_public_interface_only')
    expect(views[1].webContents.setUserAgent).toHaveBeenCalledExactlyOnceWith(expected)
    expect(partition.setUserAgent).toHaveBeenCalledTimes(1)
  })

  it('allows a live login popup from the active opener and rechecks ownership after account selection', async () => {
    const { browser, views, window } = fixture()
    await browser.open({ url: 'https://a.example/', sessionId: 'a' })
    const open = views[0].webContents.setWindowOpenHandler.mock.calls[0][0]
    open({ url: 'https://login.example/', disposition: 'background-tab' }).createWindow({})
    const frame = { isDestroyed: () => false, detached: false, top: {} }
    Object.assign(views[1].webContents, { mainFrame: frame.top })
    const partition = mocks.fromPartition.mock.results[0].value
    const selectAccount = partition.on.mock.calls.find(([name]: [string]) => name === 'select-webauthn-account')[1]
    const details = { frame, accounts: [{ credentialId: 'id', name: 'account' }] }
    const callback = vi.fn()
    mocks.choosePasskey.mockResolvedValue({ response: 0 })
    selectAccount({}, details, callback)
    await vi.waitFor(() => expect(callback).toHaveBeenCalledWith('id'))
    expect(window.focus.mock.invocationCallOrder[0]).toBeLessThan(mocks.choosePasskey.mock.invocationCallOrder[0])
    selectAccount({}, details, callback)
    frame.detached = true
    await vi.waitFor(() => expect(callback).toHaveBeenLastCalledWith(undefined))
    const count = mocks.choosePasskey.mock.calls.length
    await browser.open({ url: 'https://other.example/', sessionId: 'other', tabId: (await browser.createTab({ sessionId: 'other' })).activeTabId! })
    frame.detached = false
    selectAccount({}, details, callback)
    expect(mocks.choosePasskey).toHaveBeenCalledTimes(count)
  })

  it('can reopen the inspector after an external debugger prevented its first attachment', async () => {
    const { browser, views } = fixture()
    const opened = await browser.open({ url: 'https://example.com/', bounds: { x: 0, y: 0, width: 600, height: 500 } })
    const debuggerPort = views[0].webContents.debugger
    await vi.waitFor(() => expect(debuggerPort.isAttached()).toBe(false))
    debuggerPort.attach()
    await expect(browser.setReviewMode(opened.activeTabId!, 'inspect')).rejects.toThrow('browser_debugger_in_use')
    expect(debuggerPort.isAttached()).toBe(true)
    debuggerPort.detach()
    await expect(browser.setReviewMode(opened.activeTabId!, 'inspect')).resolves.toMatchObject({ mode: 'inspect' })
    await browser.setReviewMode(opened.activeTabId!, 'browse')
    expect(debuggerPort.isAttached()).toBe(false)
  })

  it('keeps link saves in the browser session and aborts them when their owner closes', async () => {
    const { browser, window } = fixture()
    const fetch = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => init.signal!.addEventListener('abort', () => reject(init.signal!.reason), { once: true })))
    const partition = { getUserAgent: () => 'Chrome/150.0.0.0', setUserAgent: vi.fn(), setPermissionRequestHandler: vi.fn(), setPermissionCheckHandler: vi.fn(), webRequest: { onBeforeRequest: vi.fn(), onBeforeSendHeaders: vi.fn() }, on: vi.fn(), fetch }
    mocks.fromPartition.mockReturnValue(partition)
    const saved = browser.saveUserLink('https://example.com/file', path.resolve('.tmp/test-artifacts/never-written.bin'))
    const rejected = expect(saved).rejects.toThrow('browser_owner_closed')
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce())
    expect(fetch).toHaveBeenCalledWith('https://example.com/file', expect.objectContaining({ credentials: 'include' }))
    browser.setUserPreferences({ allowedOrigins: ['https://example.com'] })
    const checkRequest = partition.webRequest.onBeforeRequest.mock.calls[0][1]
    const reply = vi.fn()
    checkRequest({ url: 'https://redirect.example/file', resourceType: 'xhr' }, reply)
    expect(reply).toHaveBeenLastCalledWith({ cancel: true })
    checkRequest({ url: 'https://example.com/file', resourceType: 'xhr' }, reply)
    expect(reply).toHaveBeenLastCalledWith({ cancel: false })
    const download = partition.on.mock.calls.find(([name]) => name === 'will-download')![1]
    const event = { preventDefault: vi.fn() }, item = { cancel: vi.fn() }
    download(event, item)
    expect(item.cancel).toHaveBeenCalledOnce()
    window.emit('closed')
    await rejected
  })

  it('converts renderer CSS geometry using the host interface zoom without changing the page zoom', async () => {
    const { browser, window, views } = fixture()
    window.webContents.getZoomFactor.mockReturnValue(1.5)
    const opened = await browser.open({ url: 'https://example.com/', bounds: { x: 100, y: 50, width: 400, height: 300 } })
    expect(views[0].bounds).toEqual({ x: 150, y: 75, width: 600, height: 450 })
    expect(opened.zoomFactor).toBe(1)
  })

  it('opens a local document only after its native-picker owner grants that exact file', async () => {
    const { browser, views } = fixture()
    const filename = path.resolve('package.json')
    const url = pathToFileURL(filename).href
    await expect(browser.open({ url })).rejects.toThrow('browser_local_file_not_selected')
    expect(views).toHaveLength(0)
    const opened = await browser.openUserLocalFile(filename)
    expect(opened).toMatchObject({ active: true, url })
    await expect(browser.open({ url, tabId: opened.activeTabId! })).resolves.toMatchObject({ url })
    await expect(browser.open({ url: pathToFileURL(path.resolve('package-lock.json')).href })).rejects.toThrow('browser_local_file_not_selected')
  })

  it('keeps existing login data until an explicit retention or clear choice and applies real device emulation', async () => {
    const { browser, views } = fixture()
    const opened = await browser.open({ url: 'https://example.com/', bounds: { x: 0, y: 0, width: 600, height: 500 } })
    const partition = mocks.fromPartition.mock.results[0].value
    expect(partition.clearStorageData).not.toHaveBeenCalled()
    await browser.finishUserSession()
    expect(partition.clearStorageData).not.toHaveBeenCalled()
    browser.setViewportPreset({ tabId: opened.activeTabId!, width: 375, height: 812, mobile: true })
    await vi.waitFor(() => {
      expect(views[0].webContents.debugger.sendCommand).toHaveBeenCalledWith(
        'Emulation.setDeviceMetricsOverride',
        expect.objectContaining({ width: 375, height: 812, mobile: true }),
        expect.any(String),
      )
    })
    browser.setViewportPreset({ tabId: opened.activeTabId!, width: 1024, height: 768, mobile: false })
    await vi.waitFor(() => {
      expect(views[0].webContents.enableDeviceEmulation).toHaveBeenCalledWith(expect.objectContaining({ screenPosition: 'desktop', viewSize: { width: 1024, height: 768 } }))
    })
    browser.setViewportPreset({ tabId: opened.activeTabId! })
    expect(views[0].webContents.disableDeviceEmulation).toHaveBeenCalled()
    browser.setUserPreferences({ retainSession: false })
    expect(partition.clearStorageData).not.toHaveBeenCalled()
    await browser.finishUserSession()
    expect(partition.clearStorageData).toHaveBeenCalledOnce()
    expect(partition.clearCache).toHaveBeenCalledOnce()
    expect(partition.clearAuthCache).toHaveBeenCalledOnce()
  })

  it('enforces only user-configured site origins and keeps original screenshot bytes', async () => {
    const { browser } = fixture()
    const opened = await browser.open({ url: 'https://example.com/' })
    expect(await browser.captureUserScreenshot(opened.activeTabId!)).toEqual(Buffer.from('test screenshot'))
    browser.setUserPreferences({ allowedOrigins: ['https://example.com'] })
    await expect(browser.open({ url: 'https://other.example/' })).rejects.toThrow('允许访问')
    browser.setUserPreferences({ allowedOrigins: [] })
    await expect(browser.open({ url: 'https://other.example/' })).resolves.toMatchObject({ url: 'https://other.example/' })
  })

  it('rejects a screenshot that completes after same-document navigation instead of publishing it with a new source', async () => {
    const { browser, views } = fixture()
    const opened = await browser.open({ url: 'https://example.com/page?mode=full#first', bounds: { x: 0, y: 0, width: 600, height: 500 } })
    const tabId = opened.activeTabId!
    const image = await views[0].webContents.capturePage()
    let finish!: (value: typeof image) => void
    views[0].webContents.capturePage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const capturing = browser.captureReview(tabId, 'viewport')
    const rejected = expect(capturing).rejects.toThrow('browser_capture_page_changed')
    await vi.waitFor(() => expect(typeof finish).toBe('function'))
    views[0].webContents.emit('did-start-navigation', {}, 'https://example.com/page?mode=full#next', true, true)
    views[0].webContents.url = 'https://example.com/page?mode=full#next'
    views[0].webContents.emit('did-navigate-in-page', {}, views[0].webContents.url, true)
    finish(image)
    await rejected
    expect(browser.getReview(tabId).capture).toBeNull()
    expect(browser.getState().url).toBe('https://example.com/page?mode=full#next')
  })

  it('does not return legacy snapshot screenshot bytes after their tab closes', async () => {
    const { browser, views } = fixture()
    const opened = await browser.open({ url: 'https://example.com/page' })
    const image = await views[0].webContents.capturePage()
    let finish!: (value: typeof image) => void
    views[0].webContents.capturePage.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve }))
    const capturing = browser.captureSnapshot({ includeScreenshot: true })
    await vi.waitFor(() => expect(views[0].webContents.capturePage).toHaveBeenCalledTimes(2))
    browser.closeTab(opened.activeTabId!)
    finish(image)
    await expect(capturing).rejects.toThrow('browser_snapshot_page_changed')
  })

  it('uses native zoom without measuring scrollWidth until explicitly enabled', async () => {
    const { browser, views } = fixture()
    const state = await browser.open({ url: 'https://example.com/', bounds: { x: 0, y: 0, width: 490, height: 700 } })
    const contents = views[0].webContents
    expect(contents.zoom).toBe(1)
    expect(contents.executeJavaScriptInIsolatedWorld.mock.calls.flat()).not.toContain(742)
    browser.setZoomFactor(1.4, state.activeTabId!)
    browser.setUserPreferences({ autoFitWidth: true })
    expect(contents.zoom).toBe(0.7)
    browser.setUserPreferences({ autoFitWidth: false })
    expect(contents.zoom).toBe(1.4)
  })

  it('scales a desktop page into a narrow panel down to the 0.25 floor without touching user zoom or viewport presets', async () => {
    const { browser, views } = fixture()
    browser.setUserPreferences({ autoFitWidth: true })
    const opened = await browser.open({ url: 'https://example.com/', bounds: { x: 0, y: 0, width: 294, height: 700 } })
    const contents = views[0].webContents
    expect(contents.zoom).toBe(0.3)
    expect(opened.zoomFactor).toBe(1)

    browser.setBounds({ x: 0, y: 0, width: 196, height: 700 })
    await vi.waitFor(() => expect(contents.zoom).toBe(0.25))

    browser.setBounds({ x: 0, y: 0, width: 490, height: 700 })
    await vi.waitFor(() => expect(contents.zoom).toBe(0.5))

    // User zoom composes with auto-fit while state preserves the user zoom factor.
    expect(browser.setZoomFactor(1.4, opened.activeTabId!).zoomFactor).toBe(1.4)
    expect(contents.zoom).toBe(0.7)

    // Wide panels apply the user zoom directly.
    browser.setBounds({ x: 0, y: 0, width: 1100, height: 700 })
    await vi.waitFor(() => expect(contents.zoom).toBe(1.4))

    // Viewport presets immediately yield auto-fit scaling to device emulation.
    browser.setBounds({ x: 0, y: 0, width: 490, height: 700 })
    await vi.waitFor(() => expect(contents.zoom).toBe(0.7))
    browser.setViewportPreset({ tabId: opened.activeTabId!, width: 1280 })
    expect(contents.zoom).toBe(1.4)
    browser.setViewportPreset({ tabId: opened.activeTabId! })
    expect(contents.zoom).toBe(0.7)
  })

  it('fits observed wide documents while retaining user zoom, presets and tab identity', async () => {
    const { browser, views } = fixture()
    browser.setUserPreferences({ autoFitWidth: true })
    const opened = await browser.open({ url: 'https://example.com/wide', bounds: { x: 0, y: 0, width: 700, height: 700 } })
    const contents = views[0].webContents
    contents.executeJavaScriptInIsolatedWorld.mockResolvedValue({ width: 1400, viewport: 980, outer: 980 } as never)
    contents.emit('did-finish-load')
    await vi.waitFor(() => expect(contents.zoom).toBe(0.5))
    expect(browser.getState()).toMatchObject({ activeTabId: opened.activeTabId, zoomFactor: 1 })
    browser.setZoomFactor(1.4, opened.activeTabId!)
    expect(contents.zoom).toBe(0.7)
    browser.setBounds({ x: 0, y: 0, width: 1100, height: 700 })
    await vi.waitFor(() => expect(contents.zoom).toBe(1.09))
    browser.setViewportPreset({ tabId: opened.activeTabId!, width: 1280 })
    expect(contents.zoom).toBe(1.4)
    browser.setViewportPreset({ tabId: opened.activeTabId! })
    expect(contents.zoom).toBe(1.09)
    expect(browser.getState().zoomFactor).toBe(1.4)
  })

  it('leaves room for a vertical scrollbar instead of cropping the last page columns', async () => {
    const { browser, views } = fixture()
    browser.setUserPreferences({ autoFitWidth: true })
    await browser.open({ url: 'https://example.com/wide', bounds: { x: 0, y: 0, width: 490, height: 700 } })
    const contents = views[0].webContents
    contents.executeJavaScriptInIsolatedWorld.mockResolvedValue({ width: 1200, viewport: 980, outer: 1000 } as never)
    contents.emit('did-finish-load')
    await vi.waitFor(() => expect(contents.zoom).toBe(0.4))
    expect(1200 * contents.zoom + 10).toBeLessThanOrEqual(490)
    expect(browser.getState().zoomFactor).toBe(1)
  })

  it('discards layout measurements from the previous document when navigation wins the race', async () => {
    const { browser, views } = fixture()
    browser.setUserPreferences({ autoFitWidth: true })
    const opened = await browser.open({ url: 'https://example.com/old', bounds: { x: 0, y: 0, width: 700, height: 700 } })
    const contents = views[0].webContents
    let resolve!: (value: unknown) => void
    contents.executeJavaScriptInIsolatedWorld.mockImplementationOnce(() => new Promise(done => { resolve = done as typeof resolve }))
    contents.emit('did-finish-load')
    contents.executeJavaScriptInIsolatedWorld.mockResolvedValue({ width: 1200, viewport: 980, outer: 980 } as never)
    contents.emit('did-start-navigation', {}, 'https://example.com/new', false, true)
    await browser.open({ tabId: opened.activeTabId!, url: 'https://example.com/new' })
    await vi.waitFor(() => expect(contents.zoom).toBe(0.58))
    resolve({ width: 9000, viewport: 980, outer: 980 })
    await Promise.resolve()
    expect(contents.zoom).toBe(0.58)
    expect(browser.getState()).toMatchObject({ url: 'https://example.com/new', zoomFactor: 1 })
  })

  it('retries a layout read invalidated by an overlay when the native page is shown again', async () => {
    const { browser, views } = fixture()
    browser.setUserPreferences({ autoFitWidth: true })
    const bounds = { x: 0, y: 0, width: 700, height: 700 }
    await browser.open({ url: 'https://example.com/', bounds })
    const contents = views[0].webContents
    let resolve!: (value: unknown) => void
    contents.executeJavaScriptInIsolatedWorld.mockImplementationOnce(() => new Promise(done => { resolve = done as typeof resolve }))
    contents.emit('did-finish-load')
    browser.setBounds(null)
    resolve({ width: 1400, viewport: 980, outer: 980 })
    await new Promise(done => setTimeout(done, 0))
    contents.executeJavaScriptInIsolatedWorld.mockResolvedValue({ width: 1400, viewport: 980, outer: 980 } as never)
    browser.setBounds(bounds)
    await vi.waitFor(() => expect(contents.zoom).toBe(0.5))
  })

  it('keeps hidden tabs alive, switches native visibility, and retains per-tab zoom', async () => {
    const { browser, views } = fixture()
    browser.setBounds({ x: 200, y: 100, width: 600, height: 500 })
    const first = await browser.createTab({ url: 'https://example.com/first' })
    const firstId = first.activeTabId!
    browser.setZoomFactor(1.4, firstId)
    const second = await browser.createTab({ url: 'https://example.com/second' })
    const secondId = second.activeTabId!
    expect(second.tabs).toHaveLength(2)
    expect(views.map((view) => view.visible)).toEqual([false, true])
    browser.setZoomFactor(0.8, secondId)
    browser.selectTab(firstId)
    expect(browser.getState()).toMatchObject({ activeTabId: firstId, url: 'https://example.com/first', zoomFactor: 1.4 })
    browser.setBounds(null)
    expect(views.every((view) => !view.visible)).toBe(true)
    expect(views.every((view) => !view.webContents.destroyed)).toBe(true)
    expect(views[0].bounds).toEqual({ x: 200, y: 100, width: 600, height: 500 })
    browser.selectTab(secondId)
    expect(views.every((view) => !view.visible)).toBe(true)
    browser.setBounds({ x: 300, y: 150, width: 500, height: 400 })
    expect(views.map((view) => view.visible)).toEqual([false, true])
    expect(browser.getState().zoomFactor).toBe(0.8)
    await browser.open({ tabId: firstId, url: 'https://example.com/background', bounds: null })
    expect(browser.getState()).toMatchObject({ activeTabId: secondId, visible: true, url: 'https://example.com/second' })
    expect(views[1].visible).toBe(true)
  })

  it('keeps background and closed-tab events out of the active projection', async () => {
    const { browser, views } = fixture()
    const first = await browser.open({ url: 'https://example.com/first' })
    const second = await browser.createTab({ url: 'https://example.com/second' })
    browser.setZoomFactor(1.6, second.activeTabId!)
    views[0].webContents.emit('page-title-updated', {}, 'Late first title')
    views[0].webContents.emit('did-finish-load')
    expect(browser.getState()).toMatchObject({ activeTabId: second.activeTabId, url: 'https://example.com/second', title: null, zoomFactor: 1.6 })
    expect(browser.getState().tabs[0].title).toBe('Late first title')
    const zoomCalls = views[1].webContents.setZoomFactor.mock.calls.length
    expect(views[0].webContents.setZoomFactor).toHaveBeenCalledTimes(1)
    browser.closeTab(first.activeTabId!)
    const revision = browser.getState().revision
    views[0].webContents.emit('did-navigate', {}, 'https://example.com/stale')
    views[0].webContents.emit('did-fail-load', {}, -2, 'late failure', 'https://example.com/stale', true)
    expect(browser.getState().revision).toBe(revision)
    expect(browser.getState().tabs).toHaveLength(1)
    expect(views[1].webContents.setZoomFactor).toHaveBeenCalledTimes(zoomCalls)
  })

  it('does not resurrect a closed tab when its navigation promise rejects later', async () => {
    const { browser, views } = fixture()
    const first = await browser.createTab({ url: 'https://example.com/first' })
    let reject!: (error: Error) => void
    views[0].webContents.loadURL.mockImplementationOnce(() => new Promise<void>((_resolve, fail) => { reject = fail }))
    const loading = browser.open({ tabId: first.activeTabId!, url: 'https://example.com/slow' })
    const second = await browser.createTab({ url: 'https://example.com/second' })
    browser.closeTab(first.activeTabId!)
    reject(new Error('late navigation failure'))
    await expect(loading).rejects.toThrow('browser_navigation_interrupted')
    expect(browser.getState()).toMatchObject({ activeTabId: second.activeTabId, url: 'https://example.com/second', lastError: null })
    expect(browser.getState().tabs).toHaveLength(1)
  })

  it('applies explicit-tab navigation to that tab and releases all views with their owner window', async () => {
    const { browser, views, window, children } = fixture()
    const first = await browser.createTab({ url: 'https://example.com/first' })
    await browser.createTab({ url: 'https://example.com/second' })
    views[0].webContents.canGoBack.mockReturnValue(true)
    browser.navigate('back', first.activeTabId!)
    expect(views[0].webContents.goBack).toHaveBeenCalledOnce()
    expect(views[1].webContents.goBack).not.toHaveBeenCalled()
    window.emit('closed')
    expect(browser.getState()).toMatchObject({ tabs: [], activeTabId: null, active: false })
    expect(children.size).toBe(0)
    expect(views.every((view) => view.webContents.destroyed)).toBe(true)
  })

  it('suspends module-specific actions without destroying pages and keeps cleanup available', async () => {
    let enabled = true
    let changed = () => {}
    const detach = vi.fn()
    const { browser, views, window } = fixture({ isEnabled: () => enabled, subscribeEnabled: (listener) => { changed = listener; return detach } })
    const state = await browser.open({ url: 'https://example.com/retained', bounds: { x: 0, y: 50, width: 800, height: 600 } })
    const tabId = state.activeTabId!
    enabled = false
    changed()
    expect(browser.getState()).toMatchObject({ enabled: false, visible: false, activeTabId: tabId, url: 'https://example.com/retained' })
    expect(views[0].webContents.destroyed).toBe(false)
    await expect(browser.createTab()).rejects.toThrow('browser_module_disabled')
    await expect(browser.open({ url: 'https://example.com/new' })).rejects.toThrow('browser_module_disabled')
    await expect(browser.search({ query: 'module search' })).rejects.toThrow('browser_module_disabled')
    await expect(browser.observePage()).rejects.toThrow('browser_module_disabled')
    await expect(browser.captureSnapshot()).rejects.toThrow('browser_module_disabled')
    expect(() => browser.selectTab(tabId)).toThrow('browser_module_disabled')
    expect(() => browser.navigate('reload', tabId)).toThrow('browser_module_disabled')
    expect(() => browser.setZoomFactor(1.5, tabId)).toThrow('browser_module_disabled')
    browser.setBounds({ x: 0, y: 50, width: 800, height: 600 })
    expect(views[0].visible).toBe(false)
    enabled = true
    changed()
    expect(views[0].visible).toBe(false)
    browser.setBounds({ x: 0, y: 50, width: 800, height: 600 })
    expect(views[0].visible).toBe(true)
    enabled = false
    changed()
    expect(() => browser.setBounds(null)).not.toThrow()
    expect(browser.closeTab(tabId).tabs).toEqual([])
    expect(views[0].webContents.destroyed).toBe(true)
    window.emit('closed')
    expect(detach).toHaveBeenCalledOnce()
  })

  it('treats redirect-induced ERR_ABORTED (-3) during open as benign while preserving real load errors', async () => {
    const { browser, views } = fixture()
    const created = await browser.createTab({ url: 'https://example.com/start' })
    const tabId = created.activeTabId!
    views[0].webContents.loadURL.mockImplementationOnce(async () => {
      views[0].webContents.url = 'https://example.com/redirected'
      const aborted = Object.assign(new Error("ERR_ABORTED (-3) loading 'https://example.com/login'"), { code: 'ERR_ABORTED', errno: -3 })
      throw aborted
    })
    const redirected = await browser.open({ tabId, url: 'https://example.com/login' })
    expect(redirected).toMatchObject({ url: 'https://example.com/redirected', lastError: null, loading: false })

    views[0].webContents.loadURL.mockRejectedValueOnce(new Error('ERR_NAME_NOT_RESOLVED (-105)'))
    const failed = await browser.open({ tabId, url: 'https://missing.example/' })
    expect(failed.lastError).toContain('ERR_NAME_NOT_RESOLVED')
  })

  it('coalesces continuous resize bounds updates without broadcasting state revisions or re-emulating background tabs', async () => {
    const { browser, views } = fixture()
    browser.setUserPreferences({ autoFitWidth: true })
    await browser.createTab({ url: 'https://example.com/background' })
    await browser.createTab({ url: 'https://example.com/active' })
    const initialShown = browser.setBounds({ x: 100, y: 40, width: 640, height: 500 })
    const revisionAfterShow = initialShown.revision
    views[0].webContents.enableDeviceEmulation.mockClear()
    const active = views[1].webContents
    active.setZoomFactor.mockClear()
    active.executeJavaScriptInIsolatedWorld.mockClear()
    browser.setBounds({ x: 110, y: 40, width: 630, height: 500 })
    const resized = browser.setBounds({ x: 120, y: 40, width: 620, height: 500 })
    expect(active.setZoomFactor).not.toHaveBeenCalled()
    expect(active.executeJavaScriptInIsolatedWorld).not.toHaveBeenCalled()
    expect(views[1].bounds.width).toBe(620)
    await vi.waitFor(() => expect(active.setZoomFactor).toHaveBeenCalledTimes(1))
    expect(resized.revision).toBe(revisionAfterShow)
    expect(views[0].webContents.enableDeviceEmulation).not.toHaveBeenCalled()
  })

  it.each(['dispatch', 'abort', 'release', 'show', 'non-pointer'])('paints only while a hidden pointer awaits input (%s)', async end => {
    const { browser, views, window } = fixture()
    await browser.open({ url: 'https://example.com/' })
    browser.setBounds(null)
    const tab = browser['resolveTab']()!
    tab.idleInputWindow = Object.assign(new BrowserWindow({ show: false }), {
      getContentSize: () => [1200, 800], setContentSize: vi.fn(),
    })
    Object.assign(window, { isVisible: () => true })
    const controller = new AbortController()
    const capture = views[0].webContents.capturePage
    const tick = () => new Promise<void>(resolve => setImmediate(resolve))
    const release = await browser['prepareBackgroundSurface'](tab, tab.view!, controller.signal, () => {}, end !== 'non-pointer')
    try {
      const initial = capture.mock.calls.length
      await tick()
      await tick()
      if (end === 'non-pointer') expect(capture).toHaveBeenCalledTimes(initial)
      else expect(capture.mock.calls.length).toBeGreaterThan(initial)
      if (end === 'dispatch') await tab.automationSurface!.ready(true)
      if (end === 'abort') controller.abort()
      if (end === 'release') release()
      if (end === 'show') browser.setBounds({ x: 0, y: 0, width: 640, height: 480 })
      const last = capture.mock.calls.length
      await tick()
      await tick()
      expect(capture).toHaveBeenCalledTimes(last)
      for (const call of capture.mock.calls) expect(call).toEqual([
        { x: 0, y: 0, width: 1, height: 1 }, { stayHidden: true, stayAwake: true },
      ])
      expect(window.focus).not.toHaveBeenCalled()
    } finally { release() }
    expect(tab.automationSurface).toBeUndefined()
  })

  it.each([true, false].flatMap(initial => [true, false].flatMap(agentFirst =>
    [true, false].map(agentEndsFirst => ({ initial, agentFirst, agentEndsFirst })),
  )))('keeps a shared paint awake until the last release %j', async ({ initial, agentFirst, agentEndsFirst }) => {
    const { browser, views } = fixture()
    await browser.open({ url: 'https://example.com/' })
    const tab = browser['resolveTab']()!
    const contents = tab.view!.webContents
    const page = views[0].webContents
    page.throttled = initial
    const wake = () => browser['keepAwake'](contents)
    const first = agentFirst ? wake() : undefined
    const paint = browser['waitForExtensionPaint'](tab, contents)
    expect(browser['waitForExtensionPaint'](tab, contents)).toBe(paint)
    const end = first ?? wake()
    expect(page.throttled).toBe(false)
    if (agentEndsFirst) { end(); end() } else await paint
    expect(page.throttled).toBe(false)
    if (agentEndsFirst) await paint
    else end()
    expect(page.throttled).toBe(initial)
    expect(page.setBackgroundThrottling.mock.calls).toEqual(initial ? [[false], [true]] : [])
    const release = wake()
    end()
    expect(page.throttled).toBe(false)
    release()
    expect(page.throttled).toBe(initial)
  })

  it('isolates cancellation, failed paints and destruction across tabs', async () => {
    const { browser, views } = fixture()
    await browser.open({ url: 'https://example.com/one' })
    const a = browser['resolveTab']()!
    const contents = a.view!.webContents
    await browser.open({ url: 'https://example.com/two', tabId: (await browser.createTab()).activeTabId! })
    const b = browser['resolveTab']()!
    const releaseB = browser['keepAwake'](b.view!.webContents)
    const releaseA = browser['keepAwake'](contents)
    views[0].webContents.executeJavaScriptInIsolatedWorld.mockRejectedValueOnce(new Error('cancelled'))
    await expect(browser['waitForExtensionPaint'](a, contents)).rejects.toThrow('cancelled')
    expect(views[0].webContents.throttled).toBe(false)
    releaseA()
    expect(views[0].webContents.throttled).toBe(true)
    expect(views[1].webContents.throttled).toBe(false)
    views[0].webContents.executeJavaScriptInIsolatedWorld.mockImplementationOnce(() => { throw new Error('closed') })
    await expect(browser['waitForExtensionPaint'](a, contents)).rejects.toThrow('closed')
    expect(views[0].webContents.throttled).toBe(true)
    views[1].webContents.destroyed = true
    releaseB()
    expect(views[1].webContents.setBackgroundThrottling.mock.calls).toEqual([[false]])
  })

  it('downscales HiDPI automation screenshots to CSS viewport bounds and encodes them as JPEG while keeping user PNG screenshots lossless', async () => {
    const controlPlugin = await import('./browser-control-plugin')
    const ensureSpy = vi.spyOn(controlPlugin, 'ensureBrowserControlPlugin').mockResolvedValue(true)
    const automationSpy = vi.spyOn(controlPlugin, 'createBrowserAutomation').mockImplementation((host) => ({
      run: async (request, _assertDocument, signal) => ({
        tabId: host.tabId,
        action: request.action,
        ok: true,
        executed: true,
        outcome: 'completed',
        currentUrl: host.publicUrl(),
        screenshotDataUrl: await host.capture(signal ?? new AbortController().signal),
      }),
      isBusy: () => false,
      isClosed: () => false,
      documentChanged: () => undefined,
      close: async () => undefined,
    }))
    try {
      const { browser, views } = fixture()
      const opened = await browser.open({ url: 'https://example.com/hidpi', bounds: { x: 0, y: 0, width: 900, height: 600 } })
      browser.setBounds({ x: 0, y: 0, width: 900, height: 600 })
      const tabId = opened.activeTabId!
      const resize = vi.fn(() => ({
        toJPEG: (quality: number) => Buffer.from(`jpeg-q${quality}`),
      }))
      views[0].webContents.capturePage.mockResolvedValueOnce({
        toDataURL: () => 'data:image/png;base64,huge-hidpi-png',
        getScaleFactors: () => [2],
        isEmpty: () => false,
        getSize: () => ({ width: 1800, height: 1200 }),
        toPNG: () => Buffer.from('lossless-png'),
        toJPEG: (quality: number) => Buffer.from(`unresized-jpeg-q${quality}`),
        resize,
      } as unknown as Awaited<ReturnType<typeof views[0]['webContents']['capturePage']>>)

      const actionResult = await browser.performAction({ tabId, action: 'screenshot' })
      expect(resize).toHaveBeenCalledWith({ width: 900, height: 600, quality: 'good' })
      expect(actionResult.screenshotDataUrl).toBe(`data:image/jpeg;base64,${Buffer.from('jpeg-q80').toString('base64')}`)
      expect(await browser.captureUserScreenshot(tabId)).toEqual(Buffer.from('test screenshot'))
    } finally {
      ensureSpy.mockRestore()
      automationSpy.mockRestore()
    }
  })

  it('shields manual keyboard and context-menu input on controlled tabs, pauses on Escape, and auto-thaws during user-wait', async () => {
    const { browser, views } = fixture()
    const created = await browser.createTab({ url: 'https://example.com/controlled', sessionId: 'sess-shield', workspaceId: 'workspace' })
    const tabId = created.activeTabId!
    const contents = views[0].webContents

    browser.beginControl(tabId, { sessionId: 'sess-shield', turnId: 'turn-1', callId: 'call-1' })

    const blockedKeyEvent = { preventDefault: vi.fn() }
    contents.emit('before-input-event', blockedKeyEvent, { type: 'keyDown', key: 'x' })
    expect(blockedKeyEvent.preventDefault).toHaveBeenCalledOnce()

    const blockedMenuEvent = { preventDefault: vi.fn() }
    contents.emit('context-menu', blockedMenuEvent, { x: 20, y: 30, selectionText: '' })
    expect(blockedMenuEvent.preventDefault).toHaveBeenCalledOnce()

    browser.beginSessionUserWait('sess-shield')
    const thawedKeyEvent = { preventDefault: vi.fn() }
    contents.emit('before-input-event', thawedKeyEvent, { type: 'keyDown', key: 'x' })
    expect(thawedKeyEvent.preventDefault).not.toHaveBeenCalled()

    browser.endSessionUserWait('sess-shield')
    const refrozenKeyEvent = { preventDefault: vi.fn() }
    contents.emit('before-input-event', refrozenKeyEvent, { type: 'keyDown', key: 'x' })
    expect(refrozenKeyEvent.preventDefault).toHaveBeenCalledOnce()

    const escapeEvent = { preventDefault: vi.fn() }
    contents.emit('before-input-event', escapeEvent, { type: 'keyDown', key: 'Escape' })
    expect(escapeEvent.preventDefault).toHaveBeenCalledOnce()
    await vi.waitFor(() => {
      expect(browser.getState().tabs.find(t => t.id === tabId)?.control?.phase).toBe('paused')
    })

    const pausedKeyEvent = { preventDefault: vi.fn() }
    contents.emit('before-input-event', pausedKeyEvent, { type: 'keyDown', key: 'x' })
    expect(pausedKeyEvent.preventDefault).not.toHaveBeenCalled()

    await browser.controlPage(tabId, 'resume')
    browser.beginControl(tabId, { sessionId: 'sess-shield', turnId: 'turn-1', callId: 'call-2' }, true)
    browser.finishTurn('sess-shield', 'turn-1')
    expect(browser.getState().tabs.find(t => t.id === tabId)?.control?.phase).toBe('ended')

    const endedKeyEvent = { preventDefault: vi.fn() }
    contents.emit('before-input-event', endedKeyEvent, { type: 'keyDown', key: 'x' })
    expect(endedKeyEvent.preventDefault).not.toHaveBeenCalled()
  })

  it('imports domain, host-only, __Host- and duplicate-key cookies in order while skipping malformed combinations', async () => {
    const { browser } = fixture()
    const partition = mocks.fromPartition()
    const applied: string[] = []
    partition.cookies.set.mockImplementation(async (details: { name: string; value: string }) => {
      await Promise.resolve()
      applied.push(`${details.name}=${details.value}`)
    })
    const expiresAt = Math.floor(Date.now() / 1000) + 7200
    const result = await browser.importCookies([
      { hostKey: '.bilibili.com', name: 'SESSDATA', value: 'sess-1', path: '/', expiresAt, secure: true, httpOnly: true, sameSite: 0 },
      { hostKey: 'account.bilibili.com', name: 'sid', value: 'host-val', path: '/auth', secure: false, httpOnly: false, sameSite: 1 },
      { hostKey: 'github.com', name: '__Host-session', value: 'gh-val', path: '/', expiresAt, secure: true, httpOnly: true, sameSite: 2 },
      { hostKey: '.bilibili.com', name: 'SESSDATA', value: 'sess-2', path: '/', expiresAt, secure: true, httpOnly: true, sameSite: 0 },
      // Invalid __Host- with leading dot domain
      { hostKey: '.github.com', name: '__Host-bad', value: 'bad', path: '/', secure: true, httpOnly: true, sameSite: 1 },
      // Invalid SameSite=None without Secure
      { hostKey: 'example.com', name: 'insecure_none', value: 'bad', path: '/', secure: false, httpOnly: false, sameSite: 0 },
    ])
    expect(result).toEqual({ imported: 4, skipped: 2 })
    expect(partition.cookies.set).toHaveBeenCalledTimes(4)
    expect(partition.cookies.set).toHaveBeenNthCalledWith(1, {
      url: 'https://bilibili.com/',
      domain: '.bilibili.com',
      name: 'SESSDATA',
      value: 'sess-1',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'no_restriction',
      expirationDate: expiresAt,
    })
    expect(partition.cookies.set).toHaveBeenNthCalledWith(2, {
      url: 'http://account.bilibili.com/auth',
      name: 'sid',
      value: 'host-val',
      path: '/auth',
      secure: false,
      httpOnly: false,
      sameSite: 'lax',
    })
    expect(partition.cookies.set).toHaveBeenNthCalledWith(3, {
      url: 'https://github.com/',
      name: '__Host-session',
      value: 'gh-val',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'strict',
      expirationDate: expiresAt,
    })
    expect(applied.indexOf('SESSDATA=sess-1')).toBeLessThan(applied.indexOf('SESSDATA=sess-2'))
    expect(partition.cookies.flushStore).toHaveBeenCalledOnce()
  })

  it('reads un-mutated original source text during captureSnapshot when a webpage translation is applied', async () => {
    const { browser, views } = fixture()
    const state = await browser.open({ url: 'https://example.test/article' })
    const tabId = state.activeTabId!
    const contents = views[0].webContents

    contents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce({ version: 'v1', applied: 1, total: 1 } as never)
    await browser.userPageContent(tabId, {
      action: 'apply',
      partial: true,
      paragraphs: [{ id: 'p1', text: '机翻译文：欢迎阅读', source: 'Welcome to the documentation' }],
    })

    contents.executeJavaScript.mockResolvedValue('机翻译文：欢迎阅读')
    ;(contents.executeJavaScriptInIsolatedWorld as unknown as ReturnType<typeof vi.fn>).mockImplementation(async (_worldId: number, sources: Array<{ code: string }>) => {
      const code = sources?.[0]?.code ?? ''
      if (code.includes('"action":"privacy"')) return { populated: false, hasSensitiveForm: false }
      if (code.includes('__hbsUserPageContent') && code.includes('innerText')) return 'Welcome to the documentation'
      return ''
    })

    const snap = await browser.captureSnapshot({ tabId })
    expect(snap.text).toBe('Welcome to the documentation')

    contents.executeJavaScriptInIsolatedWorld.mockResolvedValueOnce(null as never)
    await browser.userPageContent(tabId, { action: 'restore' })
    contents.executeJavaScript.mockResolvedValue('Original DOM after restore')
    const afterRestore = await browser.captureSnapshot({ tabId })
    expect(afterRestore.text).toBe('Original DOM after restore')
  })

  it('aligns fallback UA and enforces website, secure-origin, WebSocket, subframe and permission policies', async () => {
    const electronMock = await import('electron')
    ;(electronMock.app as unknown as { userAgentFallback?: string }).userAgentFallback = 'Mozilla/5.0 Chrome/156.0.0.0 Electron/45.6.1 hongbaoshu-workbench/0.1.0 Safari/537.36'
    const { browser, views, preferencesStore } = fixture()
    preferencesStore.set({ allowedOrigins: ['https://example.test', 'https://challenges.example.test', 'http://localhost:8080', 'http://127.0.0.1'] })
    await browser.open({ url: 'https://example.test/' })

    expect((electronMock.app as unknown as { userAgentFallback?: string }).userAgentFallback).toBe('Mozilla/5.0 Chrome/156.0.0.0 Safari/537.36')

    const partition = mocks.fromPartition.mock.results[0]!.value
    const beforeRequest = partition.webRequest.onBeforeRequest.mock.calls[0][1]
    const decide = (url: string) => {
      const cb = vi.fn()
      beforeRequest({ url, resourceType: 'websocket' }, cb)
      return cb.mock.calls[0][0]
    }
    expect(decide('wss://challenges.example.test/socket')).toEqual({ cancel: false })
    expect(decide('wss://blocked.example.test/socket')).toEqual({ cancel: true })
    expect(decide('https://user:password@example.test/')).toEqual({ cancel: true })
    const pdf = 'chrome-extension://mhjfbmdgcfjbbpaeojofohoefgiehjai'
    const pdfContents = Object.assign(views[0].webContents, { id: 41 })
    const resources = (initiatorOrigin: string, resourceType = 'script', webContentsId = pdfContents.id) => {
      const callback = vi.fn()
      beforeRequest({ url: 'chrome://resources/js/assert.js', initiatorOrigin, resourceType, webContentsId }, callback)
      return callback.mock.calls[0][0].cancel
    }
    expect(resources(pdf)).toBe(false)
    expect(resources('https://example.test')).toBe(true)
    expect(resources(pdf, 'mainFrame')).toBe(true)
    expect(resources(pdf, 'script', -1)).toBe(true)

    const checkPermission = partition.setPermissionCheckHandler.mock.calls[0][0]
    expect(checkPermission({}, 'storage-access', 'https://challenges.example.test')).toBe(true)
    expect(checkPermission({}, 'storage-access', 'https://blocked.example.test')).toBe(false)
    expect(checkPermission({}, 'fullscreen', 'https://example.test')).toBe(true)
    const requestPermission = partition.setPermissionRequestHandler.mock.calls[0][0]
    const decidePermission = (permission: string, requestingUrl: string) => {
      const callback = vi.fn()
      requestPermission({}, permission, callback, { requestingUrl })
      return callback.mock.calls[0][0]
    }
    for (const permission of ['identity-credentials-get', 'publickey-credentials-get', 'publickey-credentials-create', 'mediaKeySystem', 'hid']) {
      for (const secureOrigin of ['https://example.test', 'http://localhost:8080', 'http://127.0.0.1']) {
        expect(checkPermission({}, permission, secureOrigin)).toBe(true)
      }
      for (const insecureOrigin of ['http://example.test', 'http://localhost.example.test', 'file:///test', '', undefined]) {
        expect(checkPermission({}, permission, insecureOrigin)).toBe(false)
      }
      if (permission !== 'hid') {
        expect(decidePermission(permission, 'https://example.test')).toBe(true)
        expect(decidePermission(permission, 'https://blocked.example.test')).toBe(false)
      }
    }
    for (const permission of ['hid', 'media', 'geolocation', 'serial', 'bluetooth', 'display-capture', 'sensors']) {
      expect(decidePermission(permission, 'https://example.test')).toBe(false)
    }

    const contents = views[0].webContents
    const blankEvent = { isMainFrame: false, url: 'about:blank#challenge-token', preventDefault: vi.fn() }
    contents.emit('will-frame-navigate', blankEvent)
    expect(blankEvent.preventDefault).not.toHaveBeenCalled()

    const allowedBlobEvent = { isMainFrame: false, url: 'blob:https://challenges.example.test/worker-frame', preventDefault: vi.fn() }
    contents.emit('will-frame-navigate', allowedBlobEvent)
    expect(allowedBlobEvent.preventDefault).not.toHaveBeenCalled()

    const blockedBlobEvent = { isMainFrame: false, url: 'blob:https://blocked.example.test/worker-frame', preventDefault: vi.fn() }
    contents.emit('will-frame-navigate', blockedBlobEvent)
    expect(blockedBlobEvent.preventDefault).toHaveBeenCalledOnce()
    expect(browser.getState().lastError).toBeNull()

    const blockedCustomSchemeEvent = { isMainFrame: false, url: 'snssdk1128://aweme/detail/123', preventDefault: vi.fn() }
    contents.emit('will-frame-navigate', blockedCustomSchemeEvent)
    expect(blockedCustomSchemeEvent.preventDefault).toHaveBeenCalledOnce()
    expect(browser.getState().lastError).toBeNull()
  })

  it('does not expose or toggle the embedded DevTools in packaged builds', async () => {
    const previous = app.isPackaged
    Object.assign(app, { isPackaged: true })
    try {
      const { browser, views } = fixture()
      const state = await browser.open({ url: 'https://example.test/production' })
      expect(state.devToolsAvailable).toBe(false)
      const contents = views[0].webContents
      for (const shortcut of [{ key: 'F12' }, { key: 'I', control: true, shift: true }, { key: 'i', meta: true, alt: true }]) {
        contents.emit('before-input-event', { preventDefault: vi.fn() }, { type: 'keyDown', ...shortcut })
      }
      await expect(browser.openDevTools()).rejects.toThrow('browser_permission_denied')
      expect(contents.openDevTools).not.toHaveBeenCalled()
      expect(contents.closeDevTools).not.toHaveBeenCalled()
    } finally { Object.assign(app, { isPackaged: previous }) }
  })

  it('opens official Chrome DevTools after releasing inspection, inspects points/contextPoint, and toggles via F12', async () => {
    const { browser, views } = fixture()
    expect(browser.getState().devToolsAvailable).toBe(true)
    await expect(browser.openDevTools()).rejects.toThrow('browser_no_active_page')

    const opened = await browser.open({ url: 'https://example.test/devtools', bounds: { x: 0, y: 0, width: 800, height: 600 } })
    const tabId = opened.activeTabId!
    const contents = views[0].webContents

    await browser.setReviewMode(tabId, 'inspect')
    expect(contents.debugger.isAttached()).toBe(true)

    await expect(browser.openDevTools({ tabId, x: 120.4, y: 88.6, mode: 'right' })).resolves.toBeNull()
    expect(contents.debugger.isAttached()).toBe(false)
    expect(browser.getReview(tabId).mode).toBe('browse')
    expect(contents.openDevTools).toHaveBeenCalledWith({ mode: 'right', activate: true })
    expect(contents.inspectElement).toHaveBeenCalledWith(120, 89)
    expect(contents.devToolsWebContents?.focus).toHaveBeenCalled()

    contents.emit('context-menu', { preventDefault: vi.fn() }, { x: 240, y: 310, selectionText: '' })
    await browser.openDevTools({ tabId, useContextPoint: true })
    expect(contents.inspectElement).toHaveBeenLastCalledWith(240, 310)

    const f12Close = { preventDefault: vi.fn() }
    contents.emit('before-input-event', f12Close, { type: 'keyDown', key: 'F12' })
    expect(f12Close.preventDefault).toHaveBeenCalledOnce()
    expect(contents.closeDevTools).toHaveBeenCalledOnce()

    const f12Open = { preventDefault: vi.fn() }
    contents.emit('before-input-event', f12Open, { type: 'keyDown', key: 'F12' })
    expect(f12Open.preventDefault).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(contents.openDevTools).toHaveBeenCalledTimes(2))
    const chord = { preventDefault: vi.fn() }
    contents.emit('before-input-event', chord, { type: 'keyDown', key: 'i', ...(process.platform === 'darwin' ? { meta: true, alt: true } : { control: true, shift: true }) })
    expect(chord.preventDefault).toHaveBeenCalledOnce()
    expect(contents.closeDevTools).toHaveBeenCalledTimes(2)

    const owner = pluginScope()
    const port = createBrowserPluginPort(browser, { openExternalLink: vi.fn(async () => {}), selectLocalFile: vi.fn(async () => null), saveScreenshot: vi.fn(async () => null), parseAnnotationMutation: () => { throw new Error('unused') } })
    const ownedTab = await browser.createTab({ sessionId: owner.scope.sessionId, workspaceId: owner.scope.workspaceId })
    const owned = await browser.open({ tabId: ownedTab.activeTabId!, url: 'https://owned.test/', sessionId: owner.scope.sessionId, workspaceId: owner.scope.workspaceId })
    await expect(port.request({ ...owner.scope, access: 'read' }, { method: 'openDevTools', input: { tabId: owned.activeTabId } })).rejects.toThrow('browser_permission_denied')
    await expect(port.request(owner.scope, { method: 'openDevTools', input: { tabId } })).rejects.toThrow('browser_tab_not_owned')
    await expect(port.request(owner.scope, { method: 'openDevTools', input: { tabId: owned.activeTabId, x: 40, y: 50, mode: 'bottom' } })).resolves.toBeNull()
    expect(views[1].webContents.openDevTools).toHaveBeenCalledWith({ mode: 'bottom', activate: true })
    expect(views[1].webContents.inspectElement).toHaveBeenCalledWith(40, 50)
  })

  it('avoids DeviceEmulation churn while hiding the active tab for an overlay popover', async () => {
    const { browser, views } = fixture()
    const bounds = { x: 0, y: 40, width: 800, height: 600 }
    await browser.open({ url: 'https://login.example/', bounds })
    const contents = views[0].webContents
    contents.enableDeviceEmulation.mockClear()
    contents.disableDeviceEmulation.mockClear()

    browser.setBounds(null)
    contents.emit('did-finish-load')
    browser.setBounds(bounds)

    expect(contents.enableDeviceEmulation).not.toHaveBeenCalled()
    expect(contents.disableDeviceEmulation).not.toHaveBeenCalled()
  })

  it('foregrounds OAuth window.open popups and switches back to openerTabId when the popup closes', async () => {
    const { browser, views } = fixture()
    const bounds = { x: 0, y: 40, width: 800, height: 600 }
    const tabA = await browser.open({ url: 'https://notion.example/login', bounds })
    const tabAId = tabA.activeTabId!
    await browser.createTab({ url: 'https://docs.example/' })
    browser.selectTab(tabAId)

    const popupHandler = views[0].webContents.setWindowOpenHandler.mock.calls[0][0]
    const decision = popupHandler({ url: 'https://appleid.apple.com/auth/authorize?client_id=1', disposition: 'new-window', referrer: { url: 'https://notion.example/login' } })
    expect(decision.action).toBe('allow')
    decision.createWindow({})

    const stateAfterOpen = browser.getState()
    const popupTab = stateAfterOpen.tabs.find(item => item.id === stateAfterOpen.activeTabId)!
    expect(popupTab.id).not.toBe(tabAId)
    expect(popupTab.openerTabId).toBe(tabAId)
    expect(popupTab.authReferrerUrl).toBe('https://notion.example/login')
    expect(views[2].visible).toBe(true)

    browser.closeTab(popupTab.id)
    expect(browser.getState().activeTabId).toBe(tabAId)
    expect(views[0].visible).toBe(true)
  })

  it('prompts for safe external app protocols without setting lastError while keeping dangerous schemes blocked', async () => {
    const { browser, views } = fixture()
    await browser.open({ url: 'https://app.example/open', bounds: { x: 0, y: 0, width: 800, height: 600 } })
    const contents = views[0].webContents

    mocks.choosePasskey.mockResolvedValueOnce({ response: 1 })
    const weixinEvent = { preventDefault: vi.fn() }
    contents.emit('will-navigate', weixinEvent, 'weixin://dl/business/?t=abc')
    expect(weixinEvent.preventDefault).toHaveBeenCalledOnce()
    expect(browser.getState().lastError).toBeNull()
    await vi.waitFor(() => expect(mocks.openExternal).toHaveBeenCalledWith('weixin://dl/business/?t=abc'))

    for (const dangerous of ['javascript:alert(1)', 'ms-msdt:/id PCWDiagnostic', 'hbs-extension://abc/index.html', 'powershell:calc', 'devtools://devtools/bundled/inspector.html']) {
      const event = { preventDefault: vi.fn() }
      contents.emit('will-navigate', event, dangerous)
      expect(event.preventDefault).toHaveBeenCalledOnce()
      expect(browser.getState().lastError).toBe('browser_navigation_scheme_blocked')
    }
    expect(mocks.openExternal).toHaveBeenCalledOnce()
  })

  it('prompts and caches interactive HTTPS permissions per session and allows cross-session opener passkeys', async () => {
    const { browser, views } = fixture({ allowInteractivePermissionPrompts: true })
    const tabA = await browser.open({ url: 'https://meet.example/', sessionId: 'session-a', workspaceId: 'ws-a' })
    const partition = mocks.fromPartition.mock.results[0].value
    const requestPermission = partition.setPermissionRequestHandler.mock.calls[0][0]
    const checkPermission = partition.setPermissionCheckHandler.mock.calls[0][0]

    mocks.choosePasskey.mockResolvedValueOnce({ response: 1 })
    const firstCallback = vi.fn()
    requestPermission({}, 'media', firstCallback, { requestingUrl: 'https://meet.example/room' })
    await vi.waitFor(() => expect(firstCallback).toHaveBeenCalledWith(true))
    expect(checkPermission({}, 'media', 'https://meet.example')).toBe(true)

    const secondCallback = vi.fn()
    requestPermission({}, 'media', secondCallback, { requestingUrl: 'https://meet.example/room2' })
    expect(secondCallback).toHaveBeenCalledWith(true)
    expect(mocks.choosePasskey).toHaveBeenCalledOnce()

    const insecureCallback = vi.fn()
    requestPermission({}, 'media', insecureCallback, { requestingUrl: 'http://meet.example/room' })
    expect(insecureCallback).toHaveBeenCalledWith(false)
    expect(mocks.choosePasskey).toHaveBeenCalledOnce()

    const popup = views[0].webContents.setWindowOpenHandler.mock.calls[0][0]({ url: 'https://auth.example/', disposition: 'background-tab' })
    popup.createWindow({})
    const popupTabState = browser.getState().tabs.find(t => t.openerTabId === tabA.activeTabId)!
    expect(popupTabState).toBeDefined()
    const frame = { isDestroyed: () => false, detached: false, top: {} }
    Object.assign(views[1].webContents, { mainFrame: frame.top })
    browser.selectTab(popupTabState.id)
    await browser.open({ tabId: tabA.activeTabId!, url: 'https://meet.example/after', sessionId: 'other-session', workspaceId: 'other-ws' })
    const openerFrame = { isDestroyed: () => false, detached: false, top: {} }
    Object.assign(views[0].webContents, { mainFrame: openerFrame.top })
    const selectAccount = partition.on.mock.calls.find(([name]: [string]) => name === 'select-webauthn-account')[1]
    mocks.choosePasskey.mockResolvedValueOnce({ response: 0 })
    const passkeyCb = vi.fn()
    selectAccount({}, { frame: openerFrame, accounts: [{ credentialId: 'cred-1', name: 'alice' }] }, passkeyCb)
    await vi.waitFor(() => expect(passkeyCb).toHaveBeenCalledWith('cred-1'))
  })

  it('restores embedded page focus after OS modal blur/focus and transfers focus cleanly on overlay hide/show', async () => {
    const { browser, window, views } = fixture()
    const hostContents = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      isDestroyed: () => false,
      getZoomFactor: vi.fn(() => 1),
      focus: vi.fn(),
    })
    let focused = true
    Object.assign(window, { webContents: hostContents, isFocused: () => focused })

    await browser.open({ url: 'https://accounts.example/signin', bounds: { x: 0, y: 0, width: 600, height: 500 } })
    const embedded = views[0].webContents
    embedded.focus.mockClear()
    hostContents.focus.mockClear()

    embedded.emit('focus')
    focused = false
    window.emit('blur')
    focused = true
    window.emit('focus')
    expect(embedded.focus).toHaveBeenCalledTimes(1)

    embedded.focus.mockClear()
    hostContents.emit('focus')
    focused = false
    window.emit('blur')
    focused = true
    window.emit('focus')
    expect(embedded.focus).not.toHaveBeenCalled()

    embedded.emit('focus')
    browser.setBounds(null)
    expect(hostContents.focus).toHaveBeenCalledTimes(1)
    embedded.focus.mockClear()
    browser.setBounds({ x: 0, y: 0, width: 600, height: 500 }, { focus: true })
    expect(embedded.focus).toHaveBeenCalledTimes(1)
  })

  it('does not throw when setBounds(null) or window close runs after owner webContents is already destroyed', async () => {
    const { browser, window, views } = fixture()
    const destroyedError = () => { throw new TypeError('Object has been destroyed') }
    let contentsDestroyed = false
    const hostContents = Object.assign(new EventEmitter(), {
      send: vi.fn(),
      isDestroyed: () => contentsDestroyed,
      getZoomFactor: vi.fn(() => 1),
      focus: vi.fn(() => { if (contentsDestroyed) destroyedError() }),
    })
    Object.assign(window, { webContents: hostContents, isFocused: () => true })

    await browser.open({ url: 'https://accounts.example/signin', bounds: { x: 0, y: 0, width: 600, height: 500 } })
    views[0].webContents.emit('focus')

    contentsDestroyed = true
    expect(() => browser.setBounds(null)).not.toThrow()
    expect(hostContents.focus).not.toHaveBeenCalled()

    Object.assign(window, { isDestroyed: () => true })
    Object.defineProperty(window, 'webContents', {
      configurable: true,
      get: destroyedError,
    })
    expect(() => window.emit('closed')).not.toThrow()
  })
})
