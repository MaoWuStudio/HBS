// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BrowserWindow } from 'electron'
import type { BrowserUserPreferences } from '@shared/browser/browserUserActions'
import type { BrowserAnnotationMutation, BrowserReviewState } from '@shared/browser/browserReview'
import type { ChatUserTurnDraftAttachment } from '@shared/chat/chatUserTurnDraft'
import type { HbsBrowserAnnotationAttachmentDraft, HbsBrowserState } from '@hongbaoshu/frontend-api/plugin'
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
import { BrowserUserPreferencesStore } from './browser-user-preferences'
import { createBrowserPluginPort } from './browser-plugin-port'
import { readChatAttachmentBytes } from '../persistence/chat-stored-file'

fs.mkdirSync(path.resolve('.tmp/test-artifacts'), { recursive: true })
const historyDirectory = fs.mkdtempSync(path.resolve('.tmp/test-artifacts/browser-domain-'))

function fakeView() {
  let attached = false
  let leaseSequence = 0
  let devToolsOpened = false
  const devToolsWebContents = { focus: vi.fn() }
  const contents = Object.assign(new EventEmitter(), {
    destroyed: false,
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
      if (method === 'Page.addScriptToEvaluateOnNewDocument') return { identifier: 'script-1' }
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

const actions = () => ({
  openExternalLink: vi.fn(async () => {}),
  selectLocalFile: vi.fn(async (): Promise<string | null> => null),
  saveScreenshot: vi.fn(async () => null),
  parseAnnotationMutation: () => { throw new Error('unused') },
})

describe('installed browser domain over the existing native owner', () => {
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

  it.each(['bundledBrowser', 'bundledSecretary'] as const)('paints a private page for %s and clears manual privacy on a new document', async surface => {
    const { browser, views } = fixture()
    const { scope } = pluginScope()
    const state = await browser.open({ url: 'https://example.test/', sessionId: scope.sessionId, workspaceId: scope.workspaceId })
    const tabId = state.activeTabId!
    const port = createBrowserPluginPort(browser, { openExternalLink: async () => {}, selectLocalFile: async () => null, saveScreenshot: async () => null, parseAnnotationMutation: value => value as never })
    const request = { method: 'getPageFrame', input: { target: { engine: 'embedded', tabId } } }
    await browser.open({ tabId, url: 'https://example.test/verify?token=synthetic' })
    await expect(port.request({ ...scope, [surface]: true }, { method: 'getState' })).resolves.toMatchObject({ url: 'https://example.test/verify?token=synthetic' })
    expect(browser.getState().url).not.toContain('synthetic')
    await browser.protectAutofillPage(tabId)
    await expect(port.request(scope, request)).rejects.toThrow('browser_private_login_waiting_user')
    views[0].webContents.executeJavaScript.mockClear()
    await expect(port.request({ ...scope, [surface]: true }, request)).resolves.toMatchObject({ dataUrl: expect.stringMatching(/^data:image\/jpeg;/u) })
    expect(views[0].webContents.executeJavaScript).not.toHaveBeenCalled()
    views[0].webContents.emit('did-navigate', {}, 'https://example.test/watch')
    expect(browser.getState().tabs[0].privatePage).toBe(false)
    const login = await browser.createPrivateLoginTab({ engine: 'embedded', tabId })
    expect(browser.getState().tabs.find(tab => tab.id === login.tabId)?.privatePage).toBe(true)
  })

  it('keeps library reads and deletions within the installed document scope and rejects read-only mutations', async () => {
    const { browser } = fixture()
    await browser.createTab({ url: 'https://history-a.example/', sessionId: 'history-owner-a', workspaceId: 'workspace' })
    await browser.createTab({ url: 'https://history-b.example/', sessionId: 'history-owner-b', workspaceId: 'workspace' })
    const port = createBrowserPluginPort(browser, { openExternalLink: async () => {}, selectLocalFile: async () => null, saveScreenshot: async () => null, parseAnnotationMutation: value => value as never })
    const { scope } = pluginScope('history-owner-a')
    const own = await port.request({ ...scope, access: 'read' }, { method: 'library', input: { action: 'list' } }) as { history: { id: string; url: string }[] }
    expect(own.history.map(row => row.url)).toEqual(['https://history-a.example/'])
    await expect(port.request({ ...scope, access: 'read' }, { method: 'library', input: { action: 'clear-history' } })).rejects.toThrow('permission_denied')
    await expect(port.request({ ...scope, access: 'read' }, { method: 'library', input: { action: 'open-directory' } })).rejects.toThrow('permission_denied')
    const other = (await browser.libraryRequest({ action: 'list' })).history.find(row => row.sessionId === 'history-owner-b')!
    await expect(port.request(scope, { method: 'library', input: { action: 'remove-history', id: other.id } })).rejects.toThrow('history_not_found')
    await port.request(scope, { method: 'library', input: { action: 'clear-history' } })
    expect((await browser.libraryRequest({ action: 'list' })).history.some(row => row.id === other.id)).toBe(true)
  })

  it('opens only the Host-configured download directory, preserves native errors, and reports unreadable history', async () => {
    const { browser } = fixture()
    await browser.libraryRequest({ action: 'open-directory', path: 'F:/untrusted' })
    expect(mocks.openPath).toHaveBeenLastCalledWith(historyDirectory)
    browser.setUserPreferences({ downloadDirectory: 'F:/chosen-downloads' })
    await browser.libraryRequest({ action: 'open-directory' })
    expect(mocks.openPath).toHaveBeenLastCalledWith('F:/chosen-downloads')
    mocks.openPath.mockResolvedValueOnce('Directory no longer exists')
    await expect(browser.libraryRequest({ action: 'open-directory' })).rejects.toThrow('Directory no longer exists')

    const filename = path.join(historyDirectory, 'browser-history.json')
    const previous = fs.existsSync(filename) ? fs.readFileSync(filename) : undefined
    const isolated = fixture().browser
    try {
      fs.writeFileSync(filename, '{invalid')
      const result = await isolated.libraryRequest({ action: 'open-directory' })
      expect(mocks.openPath).toHaveBeenLastCalledWith(historyDirectory)
      expect(result).toMatchObject({ downloads: [], history: [], issues: { history: expect.stringContaining('无法读取') } })
      expect(fs.readFileSync(filename, 'utf8')).toBe('{invalid')
    } finally { if (previous) fs.writeFileSync(filename, previous); else fs.rmSync(filename, { force: true }) }
  })

  it('tolerates malformed saved preferences, enforces valid allowed origins, and updates download path without rewriting damaged fields', async () => {
    const brokenDownloadsFile = path.join(historyDirectory, 'broken-downloads.json')
    const rawDownloads = { schemaVersion: 1, retainSession: true, openLinksInPanel: true, allowedOrigins: ['https://allowed.example'], localFiles: [], downloadDirectory: 'relative-dir', askBeforeDownload: false }
    fs.writeFileSync(brokenDownloadsFile, JSON.stringify(rawDownloads))
    const brokenDownloadsStore = new BrowserUserPreferencesStore(brokenDownloadsFile)
    const first = fixture({ preferences: brokenDownloadsStore })
    await first.browser.open({ url: 'https://allowed.example/page' })
    expect(first.views[0].webContents.loadURL).toHaveBeenCalledWith('https://allowed.example/page')
    await expect(first.browser.open({ url: 'https://different.example/' })).rejects.toThrow('允许访问')
    expect(brokenDownloadsStore.downloads()).toEqual({ askBeforeDownload: true })
    expect(JSON.parse(fs.readFileSync(brokenDownloadsFile, 'utf8'))).toEqual(rawDownloads)

    const brokenOriginsFile = path.join(historyDirectory, 'broken-origins.json')
    const allowedOrigins = [{ unreadable: true }, 'https://allowed.example']
    const rawOrigins = { schemaVersion: 1, retainSession: 'damaged', openLinksInPanel: true, allowedOrigins, localFiles: [] }
    fs.writeFileSync(brokenOriginsFile, JSON.stringify(rawOrigins))
    const second = fixture({ preferences: new BrowserUserPreferencesStore(brokenOriginsFile) })
    await second.browser.open({ url: 'https://allowed.example/page' })
    expect(second.views[0].webContents.loadURL).toHaveBeenCalledWith('https://allowed.example/page')
    await expect(second.browser.open({ url: 'https://different.example/' })).rejects.toThrow('允许访问')
    const destination = path.join(historyDirectory, 'chosen-downloads')
    mocks.chooseDirectory.mockResolvedValue({ canceled: false, filePaths: [destination] })
    expect(await second.browser.libraryRequest({ action: 'choose-directory' })).toMatchObject({ downloadDirectory: destination })
    expect(second.browser.getUserPreferences()).toMatchObject({ unavailable: ['retainSession', 'allowedOrigins'], downloadDirectory: destination })
    expect(JSON.parse(fs.readFileSync(brokenOriginsFile, 'utf8'))).toMatchObject({ ...rawOrigins, downloadDirectory: destination })
  })

  it.each(['x'.repeat(9000), '中'.repeat(1000)])('passes long and encoded locators intact to Chromium and enforces link policy (%#)', async suffix => {
    const { browser, views } = fixture()
    const url = new URL(`https://example.com/${suffix}`).href
    expect(browser.validateUserLink(`https://example.com/${suffix}`)).toBe(url)
    const opened = await browser.open({ url })
    expect(views[0].webContents.loadURL).toHaveBeenCalledWith(url)
    expect(opened.url).toBe(url)
    const agent = await browser.createSessionTab({ sessionId: 'long-url-session', workspaceId: 'workspace', url })
    expect(agent.url).toBe(url)
    browser.setUserPreferences({ allowedOrigins: ['https://allowed.example'] })
    expect(browser.validateUserLink('https://allowed.example/file')).toBe('https://allowed.example/file')
    for (const blocked of [url, 'file:///C:/private', 'https://user:password@allowed.example/']) {
      expect(() => browser.validateUserLink(blocked)).toThrow('browser_link_not_allowed')
    }
  })

  it('keeps an AI-created popup in the background while preserving manual popup selection', async () => {
    const { browser, views } = fixture()
    const manual = await browser.open({ url: 'https://manual.example/', bounds: { x: 0, y: 0, width: 600, height: 500 } })
    const agent = await browser.createSessionTab({ sessionId: 'agent', workspaceId: 'workspace', url: 'https://agent.example/' })
    browser.beginControl(agent.id, { sessionId: 'agent', turnId: 'turn', callId: 'click' })
    const popup = views[1].webContents.setWindowOpenHandler.mock.calls[0][0]({ url: 'https://agent.example/popup', disposition: 'foreground-tab' })
    popup.createWindow({})
    expect(browser.getState().activeTabId).toBe(manual.activeTabId)
    expect(browser.getState().tabs).toHaveLength(3)
    expect(views[2].visible).toBe(false)
    const userPopup = views[0].webContents.setWindowOpenHandler.mock.calls[0][0]({ url: 'https://manual.example/popup', disposition: 'foreground-tab' })
    userPopup.createWindow({})
    expect(browser.getState().activeTabId).toBe(browser.getState().tabs[3].id)
    expect(views[3].visible).toBe(true)
  })

  it('keeps a model-created page silent and acknowledges only an actually visible presentation', async () => {
    const { browser, views } = fixture()
    const manual = await browser.open({ url: 'https://manual.example/', bounds: { x: 0, y: 0, width: 600, height: 500 } })
    const agent = await browser.createSessionTab({ sessionId: 'agent', workspaceId: 'workspace', url: 'https://agent.example/' })
    expect(browser.getState().activeTabId).toBe(manual.activeTabId)
    expect(views[0].visible).toBe(true)
    expect(views[1].visible).toBe(false)
    const target = { engine: 'embedded' as const, tabId: agent.id }
    await expect(browser.presentPage({ sessionId: 'agent', target, presentation: 'silent', follow: false })).resolves.toMatchObject({ effectivePresentation: 'silent', reason: 'registered' })
    const shown = browser.presentPage({ sessionId: 'agent', target, presentation: 'reveal', follow: false })
    const request = browser.getState().presentations![0]
    expect(() => browser.settlePresentation(request.id, 'displayed')).toThrow('browser_presentation_not_visible')
    browser.selectTab(agent.id)
    browser.settlePresentation(request.id, 'displayed')
    await expect(shown).resolves.toMatchObject({ target, effectivePresentation: 'reveal', reason: 'displayed' })
    expect(views[1].webContents.loadURL).toHaveBeenCalledTimes(1)
  })

  it('closes the exact requested resource and keeps cancelled display requests from reappearing', async () => {
    const { browser } = fixture()
    const tab = await browser.createSessionTab({ sessionId: 'agent', workspaceId: 'workspace', url: 'https://agent.example/' })
    const target = { engine: 'embedded' as const, tabId: tab.id }
    const pending = browser.presentPage({ sessionId: 'agent', target, presentation: 'reveal', follow: false })
    browser.closeTab(tab.id)
    await expect(pending).resolves.toMatchObject({ reason: 'target_unavailable', effectivePresentation: 'silent' })
    expect(browser.getState().tabs).toHaveLength(0)
    const other = await browser.createSessionTab({ sessionId: 'agent', workspaceId: 'workspace', url: 'https://other.example/' })
    const signal = new AbortController()
    const aborted = browser.presentPage({ sessionId: 'agent', target: { engine: 'embedded', tabId: other.id }, presentation: 'reveal', follow: false }, signal.signal)
    const check = expect(aborted).rejects.toThrow('cancel display')
    signal.abort(new Error('cancel display'))
    await check
    expect(browser.getState().presentations).toEqual([])
  })

  it.each(['deferred_by_user', 'deferred_background_session'] as const)('settles a reveal as %s and ignores a late displayed receipt', async reason => {
    const { browser } = fixture()
    const tab = await browser.createSessionTab({ sessionId: 'agent', workspaceId: 'workspace', url: 'https://agent.example/' })
    const target = { engine: 'embedded' as const, tabId: tab.id }
    const pending = browser.presentPage({ sessionId: 'agent', target, presentation: 'reveal', follow: true })
    const request = browser.getState().presentations![0]
    browser.settlePresentation(request.id, reason)
    await expect(pending).resolves.toMatchObject({ target, effectivePresentation: 'silent', follow: false, reason })
    expect(browser.getState().presentations).toEqual([])
    browser.settlePresentation(request.id, 'displayed')
    await expect(pending).resolves.toMatchObject({ effectivePresentation: 'silent', follow: false, reason })
    expect(browser.getState().presentations).toEqual([])
  })

  it('retains the page during handoff and requires a fresh observation before resuming actions', async () => {
    const { browser, views } = fixture()
    const tab = await browser.createSessionTab({ sessionId: 'agent', workspaceId: 'workspace', url: 'https://agent.example/' })
    const owner = { sessionId: 'agent', turnId: 'turn', callId: 'click' }
    browser.beginControl(tab.id, owner)
    browser.completeControl(tab.id, owner.callId)
    expect(browser.getState().tabs[0].control?.phase).toBe('waiting')
    await browser.controlPage(tab.id, 'takeover')
    expect(views[0].webContents.close).not.toHaveBeenCalled()
    expect(() => browser.beginControl(tab.id, owner)).toThrow('browser_control_paused')
    await browser.controlPage(tab.id, 'resume')
    expect(() => browser.beginControl(tab.id, owner)).toThrow('browser_observation_required')
    browser.beginControl(tab.id, { ...owner, callId: 'failed' }, true)
    expect(() => browser.beginControl(tab.id, owner)).toThrow('browser_observation_required')
    browser.completeControl(tab.id, 'failed')
    expect(() => browser.beginControl(tab.id, owner)).toThrow('browser_observation_required')
    browser.beginControl(tab.id, { ...owner, callId: 'snapshot' }, true)
    browser.completeControl(tab.id, 'snapshot', true)
    expect(() => browser.beginControl(tab.id, owner)).not.toThrow()
    browser.finishTurn('agent', 'different-turn')
    expect(browser.getState().tabs[0].control?.phase).toBe('running')
    browser.finishTurn('agent', owner.turnId)
    expect(browser.getState().tabs[0].control?.phase).toBe('ended')
  })

  it('accepts a single resume for concurrent requests against the same handoff', async () => {
    const { browser } = fixture()
    const tab = await browser.createSessionTab({ sessionId: 'agent', workspaceId: 'workspace', url: 'https://agent.example/' })
    const owner = { sessionId: 'agent', turnId: 'turn', callId: 'click' }
    browser.beginControl(tab.id, owner)
    await browser.controlPage(tab.id, 'takeover')
    const first = browser.controlPage(tab.id, 'resume')
    const second = browser.controlPage(tab.id, 'resume')
    await expect(first).resolves.toMatchObject({ tabs: [{ control: { phase: 'waiting', observationRequired: true } }] })
    await expect(second).rejects.toThrow('browser_controller_changed')
  })

  it('keeps an embedded page private when the scoped resume caller retires during inspection', async () => {
    const { browser } = fixture()
    const tab = await browser.createSessionTab({ sessionId: 'agent', workspaceId: 'workspace', url: 'https://agent.example/' })
    const owner = { sessionId: 'agent', turnId: 'turn', callId: 'click' }
    browser.beginControl(tab.id, owner)
    await browser.protectAutofillPage(tab.id)
    const controller = new AbortController()
    vi.spyOn(browser, 'userPageContent').mockImplementationOnce(async () => {
      controller.abort(new Error('scope retired'))
      return { populated: false }
    })
    await expect(browser.controlPage(tab.id, 'resume', () => controller.signal.throwIfAborted())).rejects.toThrow('scope retired')
    expect(browser.getState().tabs[0]).toMatchObject({ privatePage: true, control: { phase: 'human', owner } })
  })

  it.each(['takeover', 'pause', 'finish'] as const)('invalidates navigation still preparing when the user requests %s', async action => {
    const { browser, views } = fixture()
    const tab = await browser.createSessionTab({ sessionId: 'agent', workspaceId: 'workspace', url: 'https://agent.example/' })
    browser.beginControl(tab.id, { sessionId: 'agent', turnId: 'turn', callId: 'navigate' })
    let release!: () => void, entered = false
    const gate = new Promise<void>(resolve => { release = resolve })
    const stop = browser.stopAutomation.bind(browser)
    vi.spyOn(browser, 'stopAutomation').mockImplementationOnce(async id => { await stop(id); entered = true; await gate })
    const pending = browser.open({ tabId: tab.id, url: 'https://agent.example/late' }).then(() => 'completed', () => 'interrupted')
    await vi.waitFor(() => expect(entered).toBe(true))
    await browser.controlPage(tab.id, action)
    release()
    expect(await pending).toBe('interrupted')
    expect(views[0].webContents.loadURL).toHaveBeenCalledTimes(1)
    expect(browser.getState().tabs[0].url).toBe('https://agent.example/')
  })

  it('limits assistant activity frames and handoffs to the current live controller', async () => {
    const { browser } = fixture(), sponsor = pluginScope(), port = createBrowserPluginPort(browser, actions())
    const db = await import('../persistence/database/app-database')
    const scope = { ...sponsor.scope, resourceScope: 'workbench' as const, bundledSecretary: true }
    const lookup = vi.spyOn(db, 'getSessionById').mockImplementation(id => id === 'assistant'
      ? { id, title: '首席秘书', createdAt: 1, updatedAt: 1, messageCount: 0, metadata: { workspaceContext: 'disabled', sessionProfile: 'secretary-chief' } }
      : null)
    try {
      const tab = await browser.createSessionTab({ sessionId: 'assistant', workspaceId: 'workspace', url: 'https://example.test/' })
      const owner = { sessionId: 'assistant', turnId: 'turn', callId: 'inspect' }
      const read = async () => (await port.request(scope, { method: 'getState' }) as HbsBrowserState).activityPreviews![0]
      const control = (id: string, action: string) => port.request(scope, { method: 'controlActivity', input: { id, action } })
      const frame = (id: string) => port.request(scope, { method: 'getActivityFrame', input: { id } })
      browser.beginControl(tab.id, owner)
      const first = await read()
      expect(first).toMatchObject({ sessionId: 'assistant', phase: 'running', canControl: true, canPreview: true })
      const capture = vi.spyOn(browser, 'capturePageFrame').mockResolvedValue(null)
      await expect(frame(first.id)).resolves.toBeNull()
      expect(capture).toHaveBeenCalledOnce()
      await expect(port.request({ ...scope, bundledSecretary: false }, { method: 'getActivityFrame', input: { id: first.id } })).rejects.toThrow('browser_permission_denied')
      await expect(port.request({ ...scope, access: 'read' }, { method: 'controlActivity', input: { id: first.id, action: 'pause' } })).rejects.toThrow('browser_permission_denied')
      await control(first.id, 'pause')
      await expect(control(first.id, 'takeover')).rejects.toThrow('browser_controller_changed')
      await expect(frame(first.id)).rejects.toThrow('browser_controller_changed')
      const paused = await read()
      expect(paused).toMatchObject({ phase: 'paused', canPreview: false, documentKey: first.documentKey })
      await expect(frame(paused.id)).resolves.toBeNull()
      expect(capture).toHaveBeenCalledOnce()
      await control(paused.id, 'resume')
      expect(await read()).toMatchObject({ phase: 'waiting', canPreview: false })
      browser.beginControl(tab.id, { ...owner, callId: 'second' }, true)
      await control((await read()).id, 'takeover')
      const human = await read()
      expect(human).toMatchObject({ phase: 'human', canPreview: false })
      await control(human.id, 'resume')
      browser.finishTurn('assistant', 'turn')
      const ended = await read()
      expect(ended).toMatchObject({ phase: 'ended', canControl: false, canPreview: false })
      await expect(control(ended.id, 'pause')).rejects.toThrow('browser_page_control_invalid')
      browser.beginControl(tab.id, { ...owner, sessionId: 'foreign', callId: 'other' }, true)
      await expect(control(ended.id, 'open')).rejects.toThrow('browser_controller_changed')
      await expect(frame((await read()).id)).rejects.toThrow('browser_permission_denied')
      expect(capture).toHaveBeenCalledOnce()
      sponsor.expire()
      await expect(control(ended.id, 'open')).rejects.toThrow('plugin_identity_expired')
    } finally { lookup.mockRestore() }
  })

  it('opens and reuses only the requested live secretary contact’s tab', async () => {
    const { browser } = fixture(), owner = pluginScope(), port = createBrowserPluginPort(browser, actions())
    const db = await import('../persistence/database/app-database')
    const lookup = vi.spyOn(db, 'getSessionById').mockImplementation(id => id === 'missing'
      ? null
      : { id, metadata: id === 'contact' ? { workspaceContext: 'disabled', sessionProfile: 'secretary-topic' } : id === 'archived' ? { archivedAt: 1 } : {} } as ReturnType<typeof db.getSessionById>)
    const scope = { ...owner.scope, resourceScope: 'workbench' as const, bundledSecretary: true }
    try {
      const open = (id: string, url: string) => port.request(scope, { method: 'open', input: { ownerSessionId: id, url } })
      await open('contact', 'https://first.example/')
      await browser.createTab({ sessionId: 'other', url: 'https://other.example/' })
      await open('contact', 'https://second.example/')
      expect(browser.getState().tabs.map(tab => [tab.sessionId, tab.url])).toEqual([['contact', 'https://second.example/'], ['other', 'https://other.example/']])
      for (const id of ['missing', 'archived', 'other']) await expect(open(id, 'https://rejected.example/')).rejects.toThrow('browser_permission_denied')
    } finally { lookup.mockRestore() }
  })

  it('routes plugin searches through saved or explicit engines and validates preference patches', async () => {
    const { browser, views } = fixture(), { scope } = pluginScope()
    const port = createBrowserPluginPort(browser, actions())
    for (const invalid of [{ searchEngine: 'other' }, { autoFitWidth: 1 }]) {
      await expect(port.request(scope, { method: 'setPreferences', input: invalid })).rejects.toThrow('browser_preferences_request_invalid')
    }
    await expect(port.request(scope, { method: 'search', input: { query: 'a b', engine: 1 } })).rejects.toThrow('browser_request_invalid')
    expect(views).toHaveLength(0)
    await port.request(scope, { method: 'setPreferences', input: { searchEngine: 'baidu', autoFitWidth: false } })
    await port.request(scope, { method: 'search', input: { query: 'a b' } })
    expect(views[0].webContents.url).toBe('https://www.baidu.com/s?wd=a+b')
    for (const [engine, base] of [['google', 'www.google.com/search'], ['bing', 'www.bing.com/search'], ['duckduckgo', 'duckduckgo.com/']]) {
      await port.request(scope, { method: 'search', input: { query: 'c & d', engine } })
      expect(views[0].webContents.url).toBe('https://' + base + '?q=c+%26+d')
    }
    await expect(port.request(scope, { method: 'getPreferences', input: {} })).resolves.toMatchObject({ searchEngine: 'baidu' })
  })

  it('keeps shared user tabs visible across draft and conversation targets when workbench access is declared', async () => {
    const { browser } = fixture()
    const draft = await browser.open({ url: 'https://draft.example/', sessionId: null, workspaceId: 'workspace' })
    const other = await browser.createTab({ url: 'https://other.example/', sessionId: 'other-chat', workspaceId: 'other-workspace' })
    const owner = pluginScope('newly-created-chat'), port = createBrowserPluginPort(browser, actions())
    const scope = { ...owner.scope, resourceScope: 'workbench' as const }
    const state = await port.request(scope, { method: 'getState', input: {} }) as ReturnType<typeof browser.getState>
    expect(state.tabs.map(tab => tab.id)).toEqual([draft.activeTabId, other.activeTabId])
    await expect(port.request(scope, { method: 'open', input: { ownerSessionId: null, tabId: other.activeTabId, url: 'https://wrong.example/' } })).rejects.toThrow('browser_tab_not_owned')
    await expect(port.request(owner.scope, { method: 'createTab', input: { ownerSessionId: null } })).rejects.toThrow('browser_permission_denied')
    await port.request(scope, { method: 'open', input: { ownerSessionId: null, url: 'https://owned.example/' } })
    expect(browser.getState().tabs.find(item => item.id === other.activeTabId)?.url).toBe('https://other.example/')
    await port.request(scope, { method: 'selectTab', input: { tabId: draft.activeTabId } })
    expect(browser.getState().url).toBe('https://owned.example/')
    await expect(port.request({ ...scope, access: 'read' }, { method: 'close', input: { tabId: other.activeTabId } })).rejects.toThrow('browser_permission_denied')
    owner.expire()
    await expect(port.request(scope, { method: 'getState', input: {} })).rejects.toThrow('plugin_identity_expired')
  })

  it('opens only the explicit owned tab URL in the default browser', async () => {
    const { browser } = fixture(), owner = pluginScope(), host = actions()
    const state = await browser.open({ url: 'https://own.example/current', sessionId: owner.scope.sessionId, workspaceId: 'workspace' })
    await browser.createTab({ sessionId: 'foreign', workspaceId: 'workspace' })
    const foreign = await browser.open({ url: 'https://foreign.example/', sessionId: 'foreign', workspaceId: 'workspace' })
    const port = createBrowserPluginPort(browser, host), input = { tabId: state.activeTabId }
    expect(await port.request(owner.scope, { method: 'openExternal', input })).toBeNull()
    expect(host.openExternalLink).toHaveBeenCalledWith('https://own.example/current')
    expect(browser.getState().activeTabId).toBe(foreign.activeTabId)
    for (const bad of [{ tabId: foreign.activeTabId }, { ...input, url: 'https://spoofed.example/' }, {}]) await expect(port.request(owner.scope, { method: 'openExternal', input: bad })).rejects.toThrow()
    await expect(port.request({ ...owner.scope, access: 'read' }, { method: 'openExternal', input })).rejects.toThrow('browser_permission_denied')
    owner.expire()
    await expect(port.request(owner.scope, { method: 'openExternal', input })).rejects.toThrow('plugin_identity_expired')
    expect(host.openExternalLink).toHaveBeenCalledOnce()
  })

  it('binds navigation to the selected chat instead of taking over an unrelated active tab', async () => {
    const { browser } = fixture()
    const foreign = await browser.open({ url: 'https://foreign.example/', sessionId: 'foreign', workspaceId: 'workspace' })
    const owner = pluginScope(), port = createBrowserPluginPort(browser, actions())
    expect(await port.request(owner.scope, { method: 'getState', input: {} })).toMatchObject({ tabs: [], activeTabId: null, url: null })
    await port.request(owner.scope, { method: 'open', input: { url: 'https://own.example/' } })
    expect(browser.getState().tabs).toHaveLength(2)
    const state = await port.request(owner.scope, { method: 'getState', input: {} }) as ReturnType<typeof browser.getState>
    expect(state.tabs).toHaveLength(1)
    expect(state).toMatchObject({ sessionId: 'plugin-chat', url: 'https://own.example/' })
    for (const method of ['selectTab', 'close', 'back', 'getReview', 'captureSnapshot']) await expect(port.request(owner.scope, { method, input: { tabId: foreign.activeTabId } })).rejects.toThrow('browser_tab_not_owned')
    await expect(port.request(owner.scope, { method: 'getPageFrame', input: { target: { engine: 'embedded', tabId: foreign.activeTabId } } })).rejects.toThrow('browser_tab_not_owned')
    await expect(port.request(owner.scope, { method: 'activateContextMenuItem', input: { tabId: foreign.activeTabId, itemId: 'menu' } })).rejects.toThrow('browser_tab_not_owned')
    await expect(port.request({ ...owner.scope, access: 'read' }, { method: 'activateContextMenuItem', input: { tabId: state.activeTabId, itemId: 'menu' } })).rejects.toThrow('browser_permission_denied')
    await expect(port.request(owner.scope, { method: 'open', input: { url: 'https://own.example/', sessionId: 'foreign' } })).rejects.toThrow('browser_request_invalid')
    await expect(port.request({ ...owner.scope, access: 'read' }, { method: 'open', input: { url: 'https://own.example/' } })).rejects.toThrow('browser_permission_denied')
  })

  it('keeps a newer view visible when an older view hides or is invalidated', async () => {
    const { browser, views } = fixture()
    const first = pluginScope(), second = pluginScope(), port = createBrowserPluginPort(browser, actions())
    await port.request(first.scope, { method: 'open', input: { url: 'https://example.test/' } })
    await port.request(first.scope, { method: 'setBounds', input: { bounds: { x: 0, y: 40, width: 400, height: 500 } } })
    await port.request(second.scope, { method: 'setBounds', input: { bounds: { x: 400, y: 40, width: 400, height: 500 } } })
    await port.request({ ...second.scope }, { method: 'setBounds', input: { bounds: null } })
    expect(views[0].visible).toBe(false)
    await port.request({ ...second.scope }, { method: 'setBounds', input: { bounds: { x: 400, y: 40, width: 400, height: 500 } } })
    await port.request(first.scope, { method: 'setBounds', input: { bounds: null } })
    first.abort.abort()
    expect(views[0].visible).toBe(true)
    expect(views[0].bounds).toEqual({ x: 400, y: 40, width: 400, height: 500 })
    second.abort.abort()
    expect(views[0].visible).toBe(false)
    expect(views[0].webContents.destroyed).toBe(false)
  })

  it('stops a navigation when its installed view is revoked and rejects subsequent calls', async () => {
    const { browser, views } = fixture()
    const owner = pluginScope(), port = createBrowserPluginPort(browser, actions())
    await port.request(owner.scope, { method: 'open', input: { url: 'https://example.test/' } })
    let complete!: () => void
    views[0].webContents.loadURL.mockImplementationOnce(() => new Promise<void>(resolve => { complete = resolve }))
    const pending = Promise.resolve(port.request(owner.scope, { method: 'search', input: { query: 'find this' } }))
    const rejected = expect(pending).rejects.toThrow()
    await vi.waitFor(() => expect(views[0].webContents.loadURL).toHaveBeenCalledTimes(2))
    owner.abort.abort()
    expect(views[0].webContents.stop).toHaveBeenCalledOnce()
    complete(); await rejected
    await expect(port.request(owner.scope, { method: 'reload', input: {} })).rejects.toThrow()
    expect(views[0].webContents.reload).not.toHaveBeenCalled()
    expect(browser.getState().tabs).toHaveLength(1)
  })

  it('revalidates a native file picker and unsubscribes an expired installation', async () => {
    const { browser } = fixture()
    const owner = pluginScope(), host = actions(), port = createBrowserPluginPort(browser, host)
    const listener = vi.fn()
    port.subscribe!(owner.scope, listener)
    host.selectLocalFile.mockImplementation(async () => { owner.expire(); return path.resolve('package.json') })
    await expect(port.request(owner.scope, { method: 'openLocalFile', input: {} })).rejects.toThrow('plugin_identity_expired')
    expect(browser.getState().tabs).toHaveLength(0)
    const before = listener.mock.calls.length
    await browser.createTab({ sessionId: 'plugin-chat', workspaceId: 'workspace' })
    await browser.createTab({ sessionId: 'plugin-chat', workspaceId: 'workspace' })
    expect(listener).toHaveBeenCalledTimes(before)
  })

  it('resolves references from current Host captures and rejects changed capture identities', async () => {
    const { browser } = fixture()
    const owner = pluginScope(), port = createBrowserPluginPort(browser, actions())
    await port.request(owner.scope, { method: 'open', input: { url: 'https://example.test/' } })
    const tabId = browser.getState().activeTabId!
    const review: BrowserReviewState = {
      tabId, revision: 1, mode: 'browse', annotations: [], selectedAnnotationId: null, error: null,
      capture: { id: 'capture-current', tabId, source: { kind: 'web', url: 'https://example.test/', title: 'Original page' }, kind: 'selection', text: 'selected original', purpose: 'reference', screenshot: { type: 'image', name: 'page.png', content: 'AA==' } },
    }
    vi.spyOn(browser, 'getReview').mockReturnValue(review)
    expect(await port.request(owner.scope, { method: 'resolveReferences', input: { tabId, captureId: 'capture-current' } })).toEqual({ quotes: [{ text: 'selected original', sourceLabel: 'Original page', source: review.capture!.source }], attachments: [review.capture!.screenshot] })
    await expect(port.request(owner.scope, { method: 'resolveReferences', input: { tabId, captureId: 'old-capture' } })).rejects.toThrow('browser_reference_changed')
    await expect(port.request(owner.scope, { method: 'readAnnotationAttachment', input: { tabId, annotationId: 'foreign', attachmentId: 'secret' } })).rejects.toThrow('browser_annotation_not_owned')
  })

  it('saves only a Host-owned annotation attachment and checks identity again at the native picker', async () => {
    const { browser } = fixture()
    const owner = pluginScope()
    const destination = path.join(historyDirectory, 'chosen-attachment.txt')
    const chooseAnnotationDestination = vi.fn(async (): Promise<string | null> => destination)
    const port = createBrowserPluginPort(browser, { ...actions(), chooseAnnotationDestination })
    await port.request(owner.scope, { method: 'open', input: { url: 'https://example.test/save-attachment', bounds: { x: 0, y: 0, width: 600, height: 400 } } })
    const tabId = browser.getState().activeTabId!
    const captured = (await browser.captureReview(tabId, 'viewport')).capture!
    const note = browser.mutateAnnotation(tabId, { action: 'create', captureId: captured.id, note: 'Owned', attachments: [{ type: 'file', name: 'note.txt', content: Buffer.from('original').toString('base64') }] })
    const annotation = note.annotations.find(item => item.id === note.selectedAnnotationId)!
    const input = { tabId, annotationId: annotation.id, attachmentId: annotation.attachments!.find(item => item.name === 'note.txt')!.id }
    expect(await port.request(owner.scope, { method: 'saveAnnotationAttachment', input })).toEqual({ path: destination })
    expect(chooseAnnotationDestination).toHaveBeenCalledWith('note.txt')
    expect(fs.readFileSync(destination, 'utf8')).toBe('original')
    await expect(port.request({ ...owner.scope, access: 'read' }, { method: 'saveAnnotationAttachment', input })).rejects.toThrow('browser_permission_denied')
    chooseAnnotationDestination.mockImplementation(async () => { owner.expire(); return destination })
    await expect(port.request(owner.scope, { method: 'saveAnnotationAttachment', input })).rejects.toThrow('plugin_identity_expired')
  })

  it('hands retained originals to the durable annotation before notifying a closing review owner', async () => {
    const { browser } = fixture(), owner = pluginScope()
    const selectedPath = path.join(historyDirectory, 'original-evidence.txt')
    fs.writeFileSync(selectedPath, 'retain even after the view closes')
    const port = createBrowserPluginPort(browser, { ...actions(), pickAnnotationFiles: async () => [selectedPath], parseAnnotationMutation: value => value as BrowserAnnotationMutation })
    await port.request(owner.scope, { method: 'open', input: { url: 'https://example.test/closing-annotation' } })
    const tabId = browser.getState().activeTabId!, captureId = (await browser.captureReview(tabId, 'viewport')).capture!.id
    const picked = await port.request(owner.scope, { method: 'pickAnnotationAttachments', input: { tabId, target: { captureId } } }) as { drafts: HbsBrowserAnnotationAttachmentDraft[] }
    expect(picked.drafts).toHaveLength(1)
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const unsubscribe = browser.subscribeReview(() => { owner.abort.abort(); throw new Error('fixture renderer retired during publication') })
    try {
      await expect(port.request(owner.scope, { method: 'mutateAnnotation', input: { tabId, mutation: { action: 'create', captureId, note: 'already committed', attachmentDraftIds: [picked.drafts[0].id] } } })).rejects.toThrow()
      expect(warning).toHaveBeenCalled()
      const annotation = browser.getReview(tabId).annotations.find(item => item.note === 'already committed')!
      await expect(browser.readAnnotationAttachment(annotation.id, picked.drafts[0].id)).resolves.toMatchObject({ content: Buffer.from('retain even after the view closes').toString('base64') })
    } finally { unsubscribe(); warning.mockRestore() }
  })

  it('references oversized and unsupported saved annotation images as their exact original files', async () => {
    const { browser } = fixture(), owner = pluginScope()
    const filename = path.join(historyDirectory, 'large-original.png')
    const bytes = Buffer.alloc(20 * 1024 * 1024 + 1, 1)
    fs.writeFileSync(filename, bytes)
    const port = createBrowserPluginPort(browser, { ...actions(), pickAnnotationFiles: async () => [filename], parseAnnotationMutation: value => value as BrowserAnnotationMutation })
    await port.request(owner.scope, { method: 'open', input: { url: 'https://example.test/reference-original' } })
    const tabId = browser.getState().activeTabId!, captureId = (await browser.captureReview(tabId, 'viewport')).capture!.id
    const picked = await port.request(owner.scope, { method: 'pickAnnotationAttachments', input: { tabId, target: { captureId } } }) as { drafts: HbsBrowserAnnotationAttachmentDraft[] }
    const legacy = Buffer.from('exact unsupported image bytes')
    const review = await port.request(owner.scope, { method: 'mutateAnnotation', input: { tabId, mutation: { action: 'create', captureId, note: 'reference originals',
      attachmentDraftIds: picked.drafts.map(item => item.id), attachments: [{ type: 'image', mimeType: 'image/tiff', name: 'old-image.tiff', content: legacy.toString('base64') }] } } }) as BrowserReviewState
    const annotationId = review.selectedAnnotationId!
    const references = await port.request(owner.scope, { method: 'resolveReferences', input: { tabId, annotationIds: [annotationId] } }) as { attachments: ChatUserTurnDraftAttachment[]; attachmentIssues?: string[] }
    expect(references.attachmentIssues).toBeUndefined()
    for (const [name, expected] of [['large-original.png', bytes], ['old-image.tiff', legacy]] as const) {
      const attachment = references.attachments.find(item => item.name === name)!
      expect(attachment).toMatchObject({ type: 'file', content: '', storedFile: { byteLength: expected.length } })
      expect((await readChatAttachmentBytes(attachment)).equals(expected)).toBe(true)
    }
    owner.abort.abort()
    await expect(port.request(owner.scope, { method: 'resolveReferences', input: { tabId, annotationIds: [annotationId] } })).rejects.toThrow()
  })

  it('releases the inspection owned by a disabled plugin without closing its browser tab', async () => {
    const { browser, views } = fixture()
    const owner = pluginScope(), port = createBrowserPluginPort(browser, actions())
    await port.request(owner.scope, { method: 'open', input: { url: 'https://example.test/', bounds: { x: 0, y: 0, width: 600, height: 400 } } })
    const tabId = browser.getState().activeTabId!
    await port.request(owner.scope, { method: 'setReviewMode', input: { tabId, mode: 'inspect' } })
    expect(views[0].webContents.debugger.isAttached()).toBe(true)
    owner.abort.abort()
    await vi.waitFor(() => expect(views[0].webContents.debugger.isAttached()).toBe(false))
    expect(browser.getState().tabs).toHaveLength(1)
    expect(views[0].webContents.destroyed).toBe(false)
  })

  it('tracks cross-site authReferrerUrl across restricted IDP redirects, clears on return, and honors preferAuthReferrer', async () => {
    const { browser, views } = fixture()
    const owner = pluginScope()
    const openExternalLink = vi.fn(async () => {})
    const port = createBrowserPluginPort(browser, { ...actions(), openExternalLink })

    const initial = await browser.open({ url: 'https://app.example/login', sessionId: owner.scope.sessionId, workspaceId: owner.scope.workspaceId })
    const tabId = initial.activeTabId!
    expect(browser.getState().tabs[0].authReferrerUrl).toBeNull()

    views[0].webContents.url = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=test'
    views[0].webContents.emit('did-navigate', {}, views[0].webContents.url)
    expect(browser.getState().tabs[0].authReferrerUrl).toBe('https://app.example/login')

    // Preserve initiating site across multi-step IDP navigation
    views[0].webContents.url = 'https://accounts.google.com/v3/signin/rejected'
    views[0].webContents.emit('did-navigate', {}, views[0].webContents.url)
    expect(browser.getState().tabs[0].authReferrerUrl).toBe('https://app.example/login')

    await port.request(owner.scope, { method: 'openExternal', input: { tabId, preferAuthReferrer: true } })
    expect(openExternalLink).toHaveBeenLastCalledWith('https://app.example/login')
    await port.request(owner.scope, { method: 'openExternal', input: { tabId, preferAuthReferrer: false } })
    expect(openExternalLink).toHaveBeenLastCalledWith('https://accounts.google.com/v3/signin/rejected')
    await expect(port.request(owner.scope, { method: 'openExternal', input: { tabId, preferAuthReferrer: 'yes' } })).rejects.toThrow('browser_request_invalid')

    // Leaving restricted IDP clears authReferrerUrl
    views[0].webContents.url = 'https://app.example/dashboard'
    views[0].webContents.emit('did-navigate', {}, views[0].webContents.url)
    expect(browser.getState().tabs[0].authReferrerUrl).toBeNull()
  })

  it('forwards user text and Backspace input to embedded tabs and restores focus once visible', async () => {
    const { browser, views } = fixture()
    const { scope } = pluginScope()
    const state = await browser.open({ url: 'https://accounts.example/signin', sessionId: scope.sessionId, workspaceId: scope.workspaceId, bounds: { x: 0, y: 0, width: 600, height: 500 } })
    const tabId = state.activeTabId!
    const embedded = views[0].webContents
    const insertText = vi.fn().mockResolvedValue(undefined)
    const sendInputEvent = vi.fn()
    Object.assign(embedded, { insertText, sendInputEvent })
    const port = createBrowserPluginPort(browser, { openExternalLink: async () => {}, selectLocalFile: async () => null, saveScreenshot: async () => null, parseAnnotationMutation: value => value as never })

    // Simulate field-autofill overlay temporarily hiding the embedded view when typing starts.
    const revision = state.tabs[0].documentRevision ?? 0
    browser.setBounds(null)
    embedded.focus.mockClear()
    await port.request({ ...scope, bundledBrowser: true }, {
      method: 'sendPageInput',
      input: { target: { engine: 'embedded', tabId }, documentRevision: revision, input: { type: 'text', text: 'a' } },
    })
    expect(insertText).toHaveBeenCalledWith('a')

    await port.request({ ...scope, bundledBrowser: true }, {
      method: 'sendPageInput',
      input: { target: { engine: 'embedded', tabId }, documentRevision: revision, input: { type: 'key', key: 'Backspace' } },
    })
    expect(sendInputEvent).toHaveBeenCalledWith({ type: 'keyDown', keyCode: 'Backspace' })
    expect(sendInputEvent).toHaveBeenCalledWith({ type: 'keyUp', keyCode: 'Backspace' })

    // Stale documentRevision is rejected cleanly.
    await expect(port.request({ ...scope, bundledBrowser: true }, {
      method: 'sendPageInput',
      input: { target: { engine: 'embedded', tabId }, documentRevision: revision + 1, input: { type: 'text', text: 'b' } },
    })).rejects.toThrow('browser_document_changed')

    // Restoring viewport visibility triggers pending focus restoration on the embedded view.
    embedded.focus.mockClear()
    browser.setBounds({ x: 0, y: 0, width: 600, height: 500 })
    expect(embedded.focus).toHaveBeenCalledTimes(1)
  })

  it('preserves pre-bounce authReferrerUrl across OAuth initiate hops and navigates back on externalAuthHandoff sync', async () => {
    const { browser, window, views } = fixture()
    const { scope } = pluginScope()
    const focusWindow = vi.fn()
    Object.assign(window, { focus: focusWindow, isMinimized: () => false })
    const externalAuthHandoff = vi.fn().mockResolvedValue({
      status: 'synced',
      targetHost: 'github.com',
      returnUrl: 'https://github.com/',
      importedCookies: 2,
      skippedCookies: 0,
      browser: 'chrome',
    })
    const port = createBrowserPluginPort(browser, {
      openExternalLink: async () => {},
      externalAuthHandoff,
      selectLocalFile: async () => null,
      saveScreenshot: async () => null,
      parseAnnotationMutation: value => value as never,
    })

    const opened = await browser.open({ url: 'https://github.com/login', sessionId: scope.sessionId, workspaceId: scope.workspaceId })
    const tabId = opened.activeTabId!
    views[0].webContents.emit('did-navigate', {}, 'https://github.com/login')
    views[0].webContents.emit('did-navigate', {}, 'https://github.com/sessions/social/google/initiate?return_to=https%3A%2F%2Fgithub.com%2F')
    views[0].webContents.emit('did-navigate', {}, 'https://accounts.google.com/v3/signin/identifier?client_id=1')
    expect(browser.getState().tabs[0].authReferrerUrl).toBe('https://github.com/login')

    // Untrusted non-bundled plugins cannot invoke externalAuthHandoff.
    await expect(port.request(scope, { method: 'externalAuthHandoff', input: { tabId } })).rejects.toThrow('browser_permission_denied')

    // Bundled browser invokes handoff, receives synced status, navigates tab to returnUrl, and focuses host window.
    const result = await port.request({ ...scope, bundledBrowser: true }, { method: 'externalAuthHandoff', input: { tabId } })
    expect(externalAuthHandoff).toHaveBeenCalledWith(
      { currentUrl: 'https://accounts.google.com/v3/signin/identifier?client_id=1', authReferrerUrl: 'https://github.com/login' },
      scope.signal,
    )
    expect(result).toMatchObject({ status: 'synced', targetHost: 'github.com', importedCookies: 2 })
    expect(views[0].webContents.loadURL).toHaveBeenLastCalledWith('https://github.com/')
    expect(focusWindow).toHaveBeenCalled()
  })

  it('auto-intercepts main-frame Google OAuth redirects before loading accounts.google.com and syncs back on close', async () => {
    let resolveHandoff!: (value: {
      status: 'synced'
      targetHost: string
      returnUrl: string
      importedCookies: number
      skippedCookies: number
      browser: 'chrome'
    }) => void
    const externalAuthHandoff = vi.fn(
      () => new Promise<{
        status: 'synced'
        targetHost: string
        returnUrl: string
        importedCookies: number
        skippedCookies: number
        browser: 'chrome'
      }>(resolve => {
        resolveHandoff = resolve
      }),
    )
    const { browser, window, views } = fixture({ externalAuthHandoff })
    const focusWindow = vi.fn()
    Object.assign(window, { focus: focusWindow, isMinimized: () => false })

    await browser.open({ url: 'https://github.com/login' })
    views[0].webContents.emit('did-navigate', {}, 'https://github.com/login')
    views[0].webContents.emit('did-navigate', {}, 'https://github.com/sessions/social/google/initiate?return_to=https%3A%2F%2Fgithub.com%2Fopenai')

    const subEvent = { preventDefault: vi.fn(), isMainFrame: false, isInPlace: false }
    views[0].webContents.emit('will-redirect', subEvent, 'https://accounts.google.com/gsi/iframe', false, false)
    expect(subEvent.preventDefault).not.toHaveBeenCalled()
    expect(externalAuthHandoff).not.toHaveBeenCalled()

    const redirectEvent = { preventDefault: vi.fn(), isMainFrame: true, isInPlace: false }
    views[0].webContents.emit('will-redirect', redirectEvent, 'https://accounts.google.com/o/oauth2/auth?client_id=1', false, true)
    expect(redirectEvent.preventDefault).toHaveBeenCalledTimes(1)
    expect(externalAuthHandoff).toHaveBeenCalledTimes(1)
    expect(externalAuthHandoff).toHaveBeenCalledWith(
      {
        currentUrl: 'https://github.com/sessions/social/google/initiate?return_to=https%3A%2F%2Fgithub.com%2Fopenai',
        authReferrerUrl: 'https://github.com/login',
      },
      undefined,
    )
    expect(browser.getState().tabs[0].externalAuth).toMatchObject({
      provider: 'Google',
      phase: 'running',
      targetHost: 'github.com',
    })

    const secondRedirect = { preventDefault: vi.fn(), isMainFrame: true, isInPlace: false }
    views[0].webContents.emit('will-redirect', secondRedirect, 'https://accounts.google.com/v3/signin/identifier', false, true)
    expect(secondRedirect.preventDefault).toHaveBeenCalledTimes(1)
    expect(externalAuthHandoff).toHaveBeenCalledTimes(1)

    resolveHandoff({
      status: 'synced',
      targetHost: 'github.com',
      returnUrl: 'https://github.com/openai',
      importedCookies: 3,
      skippedCookies: 0,
      browser: 'chrome',
    })
    await vi.waitFor(() => {
      expect(views[0].webContents.loadURL).toHaveBeenLastCalledWith('https://github.com/openai')
    })
    expect(browser.getState().tabs[0].externalAuth).toMatchObject({
      provider: 'Google',
      phase: 'synced',
      targetHost: 'github.com',
      importedCookies: 3,
    })
    expect(focusWindow).toHaveBeenCalled()
  })

  it('auto-intercepts Google OAuth popup windows via setWindowOpenHandler without opening a popup tab', async () => {
    const externalAuthHandoff = vi.fn().mockResolvedValue({
      status: 'no_cookies' as const,
      targetHost: 'chatgpt.com',
      returnUrl: 'https://chatgpt.com/',
      importedCookies: 0,
      skippedCookies: 0,
      browser: 'chrome' as const,
    })
    const { browser, views } = fixture({ externalAuthHandoff })

    await browser.open({ url: 'https://chatgpt.com/auth/login' })
    views[0].webContents.emit('did-navigate', {}, 'https://chatgpt.com/auth/login')

    const openHandler = views[0].webContents.setWindowOpenHandler.mock.calls[0][0]
    const decision = openHandler({
      url: 'https://accounts.google.com/o/oauth2/v2/auth?client_id=chatgpt',
      disposition: 'new-window',
      referrer: { url: 'https://chatgpt.com/auth/login' },
    })
    expect(decision).toEqual({ action: 'deny' })
    expect(views).toHaveLength(1)
    expect(externalAuthHandoff).toHaveBeenCalledTimes(1)
    expect(externalAuthHandoff).toHaveBeenCalledWith(
      {
        currentUrl: 'https://chatgpt.com/auth/login',
        authReferrerUrl: 'https://chatgpt.com/auth/login',
      },
      undefined,
    )
    await vi.waitFor(() => {
      expect(browser.getState().tabs[0].externalAuth).toMatchObject({
        provider: 'Google',
        phase: 'no_cookies',
        targetHost: 'chatgpt.com',
      })
    })
  })

  it('preserves initiating app origin across cross-domain auth brokers, closes cross-domain bounce popups, and skips passive Google SSO checks', async () => {
    const externalAuthHandoff = vi.fn().mockResolvedValue({
      status: 'synced' as const,
      targetHost: 'chatgpt.com',
      returnUrl: 'https://chatgpt.com/',
      importedCookies: 2,
      skippedCookies: 0,
      browser: 'chrome' as const,
    })
    const { browser, views } = fixture({ externalAuthHandoff })

    // 1. Passive Google SSO redirects (CheckCookie / ServiceLogin?passive=true|1209600) must not trigger external Chrome popup.
    await browser.open({ url: 'https://www.youtube.com/' })
    views[0].webContents.emit('did-navigate', {}, 'https://www.youtube.com/')
    const passiveEvent = { preventDefault: vi.fn(), isMainFrame: true, isInPlace: false }
    views[0].webContents.emit('will-redirect', passiveEvent, 'https://accounts.google.com/ServiceLogin?passive=true&continue=https%3A%2F%2Fwww.youtube.com%2F', false, true)
    views[0].webContents.emit('will-redirect', passiveEvent, 'https://accounts.google.com/ServiceLogin?service=mail&passive=1209600&continue=https%3A%2F%2Fmail.google.com%2Fmail%2F', false, true)
    views[0].webContents.emit('will-redirect', passiveEvent, 'https://accounts.google.com/CheckCookie?continue=https%3A%2F%2Fwww.youtube.com%2F', false, true)
    expect(passiveEvent.preventDefault).not.toHaveBeenCalled()
    expect(externalAuthHandoff).not.toHaveBeenCalled()

    // 2. Cross-domain broker flow (chatgpt.com -> auth.openai.com/log-in?state=x -> accounts.google.com)
    //    preserves chatgpt.com as authReferrerUrl and passes auth.openai.com in relatedHosts.
    await browser.open({ url: 'https://chatgpt.com/' })
    views[0].webContents.emit('did-navigate', {}, 'https://chatgpt.com/')
    views[0].webContents.emit('did-navigate', {}, 'https://auth.openai.com/log-in?state=ephemeral')
    const brokerRedirect = { preventDefault: vi.fn(), isMainFrame: true, isInPlace: false }
    views[0].webContents.emit('will-redirect', brokerRedirect, 'https://accounts.google.com/o/oauth2/v2/auth?client_id=openai', false, true)
    expect(brokerRedirect.preventDefault).toHaveBeenCalledTimes(1)
    expect(externalAuthHandoff).toHaveBeenCalledWith(
      {
        currentUrl: 'https://auth.openai.com/log-in?state=ephemeral',
        authReferrerUrl: 'https://chatgpt.com/',
        relatedHosts: ['auth.openai.com'],
      },
      undefined,
    )
    await vi.waitFor(() => {
      expect(views[0].webContents.loadURL).toHaveBeenLastCalledWith('https://chatgpt.com/')
    })

    // 3. Two-step Firebase-style OAuth popup (myapp.com -> window.open('about:blank') -> firebaseapp.com/__/auth/handler -> accounts.google.com)
    //    hands back to opener tab, closes the bounce popup, and passes firebaseapp host in relatedHosts.
    externalAuthHandoff.mockClear()
    externalAuthHandoff.mockResolvedValueOnce({
      status: 'no_cookies' as const,
      targetHost: 'myapp.example',
      returnUrl: 'https://myapp.example/',
      importedCookies: 0,
      skippedCookies: 0,
      browser: 'chrome' as const,
    })
    await browser.open({ url: 'https://myapp.example/' })
    views[0].webContents.emit('did-navigate', {}, 'https://myapp.example/')
    const openHandler = views[0].webContents.setWindowOpenHandler.mock.calls[0][0]
    const decision = openHandler({ url: 'about:blank', disposition: 'new-window', referrer: { url: 'https://myapp.example/' } })
    expect(decision.action).toBe('allow')
    decision.createWindow({})
    expect(views).toHaveLength(2)
    views[1].webContents.emit('did-navigate', {}, 'https://demo.firebaseapp.com/__/auth/handler?apiKey=1')
    const popupRedirect = { preventDefault: vi.fn(), isMainFrame: true, isInPlace: false }
    views[1].webContents.emit('will-redirect', popupRedirect, 'https://accounts.google.com/o/oauth2/auth?client_id=fb', false, true)
    expect(popupRedirect.preventDefault).toHaveBeenCalledTimes(1)
    expect(externalAuthHandoff).toHaveBeenCalledWith(
      {
        currentUrl: 'https://myapp.example/',
        authReferrerUrl: 'https://myapp.example/',
        relatedHosts: ['demo.firebaseapp.com'],
      },
      undefined,
    )
    await vi.waitFor(() => {
      expect(browser.getState().tabs).toHaveLength(1)
      expect(browser.getState().tabs[0].externalAuth).toMatchObject({
        provider: 'Google',
        phase: 'no_cookies',
        targetHost: 'myapp.example',
      })
    })
  })

  it('allows direct accounts.google.com handoff without referrer and injects staged SPA localStorage before returning', async () => {
    let browser!: BrowserWorkbenchService
    const externalAuthHandoff = vi.fn(async () => {
      browser.stageExternalAuthLocalStorage([
        { origin: 'https://spa.example', entries: [['sb-auth-token', '{"access_token":"tok"}']] },
      ])
      return {
        status: 'synced' as const,
        targetHost: 'spa.example',
        returnUrl: 'https://spa.example/',
        importedCookies: 0,
        skippedCookies: 0,
        browser: 'chrome' as const,
      }
    })
    const created = fixture({ externalAuthHandoff })
    browser = created.browser
    const { views } = created

    const opened = await browser.open({ url: 'https://accounts.google.com/v3/signin/identifier?dsh=S-1' })
    const tabId = opened.activeTabId!
    expect(browser.getState().tabs[0].authReferrerUrl).toBeNull()

    const result = await browser.runExternalAuthHandoff(tabId)
    expect(result).toMatchObject({ status: 'synced', targetHost: 'spa.example', returnUrl: 'https://spa.example/' })
    expect(externalAuthHandoff).toHaveBeenCalledWith(
      { currentUrl: 'https://accounts.google.com/v3/signin/identifier?dsh=S-1', authReferrerUrl: null },
      undefined,
    )
    const sendCommandCalls = views[0].webContents.debugger.sendCommand.mock.calls.map(call => call[0])
    expect(sendCommandCalls).toContain('Page.addScriptToEvaluateOnNewDocument')
    expect(sendCommandCalls).toContain('Page.removeScriptToEvaluateOnNewDocument')
    expect(views[0].webContents.loadURL).toHaveBeenLastCalledWith('https://spa.example/')
  })
})
