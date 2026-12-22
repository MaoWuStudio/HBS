// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs'
import path from 'node:path'
import type { BrowserWindow } from 'electron'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { defaultAgentProfiles } from '@shared/agents/agentProfiles'
import type { BrowserWorkbenchService } from '../../services/browser/browser-workbench-service'

const mocks = vi.hoisted(() => {
  const webContentsListeners = new Map<string, (...args: unknown[]) => unknown>()
  const sessionListeners = new Map<string, (...args: unknown[]) => unknown>()
  const devToolsWebContents = { focus: vi.fn() }
  let devToolsOpened = false
  const webContents = {
    setUserAgent: vi.fn(),
    setWebRTCIPHandlingPolicy: vi.fn(),
    canGoBack: vi.fn(() => false),
    canGoForward: vi.fn(() => false),
    goBack: vi.fn(),
    goForward: vi.fn(),
    reload: vi.fn(),
    loadURL: vi.fn(async () => undefined),
    getURL: vi.fn(() => 'https://example.com/'),
    getTitle: vi.fn(() => 'Example'),
    isDestroyed: vi.fn(() => false),
    close: vi.fn(),
    focus: vi.fn(),
    isDevToolsOpened: vi.fn(() => devToolsOpened),
    openDevTools: vi.fn(() => { devToolsOpened = true }),
    closeDevTools: vi.fn(() => { devToolsOpened = false }),
    inspectElement: vi.fn(),
    get devToolsWebContents() { return devToolsOpened ? devToolsWebContents : null },
    setZoomFactor: vi.fn(),
    getZoomFactor: vi.fn(() => 1),
    enableDeviceEmulation: vi.fn(),
    disableDeviceEmulation: vi.fn(),
    setWindowOpenHandler: vi.fn(),
    executeJavaScript: vi.fn(async () => ''),
    executeJavaScriptInIsolatedWorld: vi.fn(async () => ({ populated: false, hasSensitiveForm: false })),
    capturePage: vi.fn(async () => ({ toDataURL: () => 'data:image/png;base64,AA==', getScaleFactors: () => [1] })),
    on: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => { webContentsListeners.set(event, listener) }),
    once: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => { webContentsListeners.set(event, listener) }),
    off: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => {
      if (webContentsListeners.get(event) === listener) webContentsListeners.delete(event)
    }),
  }
  Object.assign(webContents, {
    navigationHistory: {
      canGoBack: webContents.canGoBack,
      canGoForward: webContents.canGoForward,
      goBack: webContents.goBack,
      goForward: webContents.goForward,
    },
  })
  const view = { webContents, setBackgroundColor: vi.fn(), setBounds: vi.fn(), setVisible: vi.fn() }
  const browserSession = {
    getUserAgent: () => 'Chrome/150.0.0.0',
    setUserAgent: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    setPermissionCheckHandler: vi.fn(),
    webRequest: { onBeforeRequest: vi.fn() },
    on: vi.fn((event: string, listener: (...args: unknown[]) => unknown) => { sessionListeners.set(event, listener) }),
  }
  const window = {
    isDestroyed: vi.fn(() => false),
    getContentSize: vi.fn(() => [1200, 800] as [number, number]),
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    webContents: { send: vi.fn(), isDestroyed: vi.fn(() => false), getZoomFactor: vi.fn(() => 1) },
    once: vi.fn(),
    off: vi.fn(),
  }
  return {
    root: '',
    webContentsListeners,
    sessionListeners,
    webContents,
    view,
    browserSession,
    window,
    appOn: vi.fn(),
    showOpenDialog: vi.fn(),
    showSaveDialog: vi.fn(),
    writeFile: vi.fn(),
    interceptFsWrite: false,
    assertHostPinnedMainFrame: vi.fn(),
    verify: vi.fn<() => Promise<void>>(),
    openExternal: vi.fn(async () => undefined),
    fromPartition: vi.fn(() => browserSession),
    resetDevTools: () => { devToolsOpened = false; devToolsWebContents.focus.mockClear() },
    devToolsWebContents,
    WebContentsView: vi.fn(function WebContentsView() { return view }),
    headless: { read: vi.fn(), save: vi.fn(), close: vi.fn(), invalidate: vi.fn() },
    translation: {
      loadConfig: vi.fn(),
      getSessionMetadata: vi.fn(),
      resolveApiProviderConfig: vi.fn(),
      handleSelectionAiComplete: vi.fn(),
      interceptConfig: false,
    },
  }
})

const electronHarness = await vi.hoisted(async () => {
  const { createElectronMock } = await import('../../test-support/electron-mock')
  return createElectronMock({
    app: {
      on: mocks.appOn,
      getPath: () => path.join(mocks.root, 'user-data'),
      getAppPath: () => path.join(mocks.root, 'app'),
    },
    dialog: { showOpenDialog: mocks.showOpenDialog, showSaveDialog: mocks.showSaveDialog },
    shell: { openExternal: mocks.openExternal },
    session: { fromPartition: mocks.fromPartition },
    WebContentsView: mocks.WebContentsView,
  })
})

vi.mock('electron', () => electronHarness.electronMock)

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  const writeFile = (...args: Parameters<typeof actual.writeFile>) =>
    mocks.interceptFsWrite ? mocks.writeFile(...args) : actual.writeFile(...args)
  return {
    ...actual,
    writeFile,
    default: { ...actual, writeFile },
  }
})

vi.mock('../runtime/host-pinned-app-trust', () => ({
  assertHostPinnedMainFrame: mocks.assertHostPinnedMainFrame,
}))
vi.mock('../../services/browser/browser-os-auth', () => ({
  BrowserOsAuth: class { verify = mocks.verify },
}))
vi.mock('../../services/browser/browser-user-preferences', () => ({
  BrowserUserPreferencesStore: class {
    private prefs = { requireOsAuthForAutofill: true, retainSession: true, openLinksInPanel: true, allowedOrigins: [] }
    get() { return this.prefs }
    set(input: unknown) { this.prefs = { ...this.prefs, ...(input as object) }; return this.prefs }
    websitePolicy() { return { origins: [], restricted: false } }
    retainSession() { return true }
    downloads() { return {} }
    grantLocalFile() {}
    hasLocalFile() { return false }
  },
}))
vi.mock('../../services/extensions/builtin-module-manager', () => ({
  isWorkbenchDeviceEnabled: () => true,
  subscribeBuiltinModuleChanges: () => () => {},
}))
vi.mock('../../services/browser/headless-browser-mcp', () => ({
  getHeadlessBrowserSetup: mocks.headless.read,
  saveHeadlessBrowserSetup: mocks.headless.save,
}))
vi.mock('../../services/tools/mcp/mcp-session-connections', () => ({
  closeMcpServerSessionConnections: mocks.headless.close,
}))
vi.mock('../../services/harness/agents/agent-runtime-assembly', () => ({
  invalidateAllSessionRuntimeAssetInventories: mocks.headless.invalidate,
}))
vi.mock('../../services/config/config-store', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/config/config-store')>()
  return {
    ...actual,
    loadConfig: (...args: Parameters<typeof actual.loadConfig>) =>
      mocks.translation.interceptConfig ? mocks.translation.loadConfig(...args) : actual.loadConfig(...args),
  }
})
vi.mock('../../services/persistence/database/app-database', () => ({
  getSessionMetadata: mocks.translation.getSessionMetadata,
}))
vi.mock('../../services/chat/providers/api-provider-config', () => ({
  resolveApiProviderConfig: mocks.translation.resolveApiProviderConfig,
}))
vi.mock('../../services/chat/selection-ai/selection-ai-completion', () => ({
  handleSelectionAiComplete: mocks.translation.handleSelectionAiComplete,
}))
vi.mock('../../services/workspace/local-space/local-space', () => ({
  resolveLegacyAppBaseDir: () => '/tmp/hbs-legacy',
  resolveProfileAssetRoot: () => '/tmp/hbs-profile',
}))
vi.mock('../../services/workspace/assets/asset-scanner', () => ({
  scanFileAssetsInBackground: vi.fn(async () => ({ assets: [], issues: [] })),
}))
vi.mock('../../services/assets/skill-inventory-presentation', () => ({
  includeSkillPresentation: vi.fn(async () => ({ assets: [] })),
}))

import { registerBrowserUserActionHandlers } from './browser-user-actions-handler'
import { registerHeadlessBrowserHandlers } from './headless-browser-handler'
import { browserTranslationOptions, createBrowserTranslationModel } from './browser-translation-model'

describe('browser user actions IPC', () => {
  beforeEach(() => {
    mocks.interceptFsWrite = true
    mocks.appOn.mockReset()
    mocks.showOpenDialog.mockReset()
    mocks.showSaveDialog.mockReset()
    mocks.writeFile.mockReset()
    mocks.openExternal.mockReset()
  })

  afterEach(() => {
    mocks.interceptFsWrite = false
  })

  function fixture() {
    const handlers = new Map<string, (input: unknown) => unknown>()
    const browser = {
      getUserPreferences: vi.fn(() => ({ retainSession: true, openLinksInPanel: true, allowedOrigins: [] })),
      retainsUserSession: vi.fn(() => true),
      setUserPreferences: vi.fn(),
      setViewportPreset: vi.fn(),
      openUserLocalFile: vi.fn().mockResolvedValue({ active: true }),
      captureUserScreenshot: vi.fn().mockResolvedValue(Buffer.from('exact original PNG bytes')),
      clearBrowsingData: vi.fn().mockResolvedValue(undefined),
      finishUserSession: vi.fn().mockResolvedValue(undefined),
      validateUserLink: vi.fn((url: string) => new URL(url).href),
      saveUserLink: vi.fn().mockResolvedValue({ path: 'F:/picked/file.bin' }),
    }
    const finish = registerBrowserUserActionHandlers({
      register: (channel, handler) => { handlers.set(channel, handler) },
      browser: browser as unknown as BrowserWorkbenchService,
      verifyIdentity: vi.fn(),
      windowGetter: () => ({ isDestroyed: () => false }) as BrowserWindow,
    })
    return { browser, finish, call: (name: string, value?: unknown) => handlers.get(`browser-workbench:${name}`)!(value) }
  }

  it('uses only native-picked files and preserves screenshot bytes through the native save destination', async () => {
    const { browser, call } = fixture()
    mocks.showOpenDialog.mockResolvedValue({ canceled: false, filePaths: ['F:/picked/index.html'] })
    await call('open-local-file', { tabId: 'tab', filePath: 'C:/untrusted/ignored.html' })
    expect(browser.openUserLocalFile).toHaveBeenCalledWith('F:/picked/index.html', 'tab')
    mocks.showSaveDialog.mockResolvedValue({ canceled: false, filePath: 'F:/picked/screenshot.png' })
    await call('save-screenshot', { tabId: 'tab', filePath: 'C:/untrusted/ignored.png' })
    expect(mocks.writeFile).toHaveBeenCalledWith('F:/picked/screenshot.png', Buffer.from('exact original PNG bytes'))
    mocks.showSaveDialog.mockResolvedValue({ canceled: true })
    await call('save-screenshot', { tabId: 'tab' })
    expect(mocks.writeFile).toHaveBeenCalledOnce()
  })

  it('validates preferences, device dimensions, external links, and link saves before reaching native owners', async () => {
    const { browser, call } = fixture()
    for (const invalid of [{ retainSession: 'false' }, { localFiles: ['C:/private.txt'] }, { downloadDirectory: 'C:/forged' }, { unavailable: [] }]) {
      await expect(call('set-preferences', invalid)).rejects.toThrow('request_invalid')
    }
    expect(() => call('set-viewport', { tabId: 'tab', width: -1 })).toThrow('size_invalid')
    expect(browser.setUserPreferences).not.toHaveBeenCalled()
    expect(browser.setViewportPreset).not.toHaveBeenCalled()
    expect(() => call('open-external-link', { url: 'file:///C:/private.txt' })).toThrow('browser_url_invalid')
    expect(() => call('open-external-link', { url: 'https://user:password@example.com/' })).toThrow('browser_url_invalid')
    call('open-external-link', { url: 'https://example.com/docs' })
    expect(mocks.openExternal).toHaveBeenCalledWith('https://example.com/docs')

    await expect(call('save-link', { url: 'https://example.com/file.bin', path: 'C:/forged/file' })).rejects.toThrow('request_invalid')
    expect(mocks.showSaveDialog).not.toHaveBeenCalled()
    mocks.showSaveDialog.mockResolvedValueOnce({ canceled: true })
    expect(await call('save-link', { url: 'https://example.com/file.bin' })).toBeNull()
    expect(browser.saveUserLink).not.toHaveBeenCalled()
    mocks.showSaveDialog.mockResolvedValueOnce({ canceled: false, filePath: 'F:/picked/file.bin' })
    expect(await call('save-link', { url: 'https://example.com/file.bin' })).toEqual({ path: 'F:/picked/file.bin' })
    expect(browser.saveUserLink).toHaveBeenCalledExactlyOnceWith('https://example.com/file.bin', 'F:/picked/file.bin')
    expect(mocks.showSaveDialog).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({
      defaultPath: 'file.bin',
      properties: expect.arrayContaining(['showOverwriteConfirmation']),
    }))
  })

  it('defers session cleanup to confirmed shutdown and honors the retention policy', async () => {
    const { browser, finish } = fixture()
    expect(mocks.appOn).not.toHaveBeenCalled()
    await finish()
    expect(browser.retainsUserSession).toHaveBeenCalledOnce()
    expect(browser.getUserPreferences).not.toHaveBeenCalled()
    expect(browser.finishUserSession).not.toHaveBeenCalled()
    browser.retainsUserSession.mockReturnValue(false)
    await finish()
    expect(browser.finishUserSession).toHaveBeenCalledOnce()
  })
})

describe('headless browser Host IPC', () => {
  beforeEach(() => {
    electronHarness.resetIpcState()
    mocks.assertHostPinnedMainFrame.mockReset()
    mocks.headless.read.mockReset()
    mocks.headless.save.mockReset()
    mocks.headless.close.mockReset()
    mocks.headless.invalidate.mockReset()
    registerHeadlessBrowserHandlers(() => null, { packagedEntryPath: 'app.html' } as never)
  })

  it('rejects a webpage before reading, configuring or closing browser processes', async () => {
    mocks.assertHostPinnedMainFrame.mockImplementation(() => { throw new Error('untrusted_sender') })
    for (const handler of electronHarness.ipcHandlers.values()) {
      await expect(Promise.resolve().then(() => handler({ sender: 'webpage' }, {}))).rejects.toThrow('untrusted_sender')
    }
    expect(mocks.headless.read).not.toHaveBeenCalled()
    expect(mocks.headless.save).not.toHaveBeenCalled()
    expect(mocks.headless.close).not.toHaveBeenCalled()
  })

  it('refreshes tool discovery after a successful configuration and preserves failures', async () => {
    const input = { enabled: true, settings: { schemaVersion: 1, browser: 'msedge', retainSession: true } }
    mocks.headless.save.mockResolvedValueOnce({ installed: true }).mockRejectedValueOnce(new Error('discovery failed'))
    const handler = electronHarness.ipcHandlers.get('browser-headless:save-setup')!
    await expect(handler({}, input)).resolves.toEqual({ installed: true })
    expect(mocks.headless.save).toHaveBeenCalledWith(input)
    expect(mocks.headless.invalidate).toHaveBeenCalledOnce()
    await expect(handler({}, input)).rejects.toThrow('discovery failed')
    expect(mocks.headless.invalidate).toHaveBeenCalledOnce()
  })
})

describe('createBrowserTranslationModel', () => {
  beforeEach(() => {
    mocks.translation.interceptConfig = true
    mocks.translation.loadConfig.mockReset()
    mocks.translation.getSessionMetadata.mockReset()
    mocks.translation.resolveApiProviderConfig.mockReset()
    mocks.translation.handleSelectionAiComplete.mockReset()
  })

  afterEach(() => {
    mocks.translation.interceptConfig = false
  })

  it.each(['MiniMax-M3.1-Flash', 'MiniMax-M4'])('chooses a supported translation effort for always-thinking MiniMax (%s)', async (modelId) => {
    mocks.translation.loadConfig.mockReturnValue({ providers: { minimax: { defaultModel: modelId } } })
    mocks.translation.resolveApiProviderConfig.mockReturnValue({ provider: 'minimax', model: modelId })
    mocks.translation.handleSelectionAiComplete.mockResolvedValue({ ok: true, completed: true, assistantResponseText: '[{"id":"p","text":"译文"}]' })
    const translator = await createBrowserTranslationModel({
      provider: 'minimax', model: modelId, language: 'zh', instructions: '', automaticOrigins: [], automaticLanguages: [],
    })
    await translator.complete({
      paragraphs: [{ id: 'p', text: 'Hello' }], language: 'zh', instructions: '', signal: new AbortController().signal, onUsage: () => {},
    })
    expect(mocks.translation.handleSelectionAiComplete.mock.calls[0][0]).toMatchObject({ apiProvider: 'minimax', thinkingTier: 'low' })
  })

  it('skips unconfigured stock anthropic/sonnet persona and uses the active session or configured provider route', async () => {
    mocks.translation.loadConfig.mockReturnValue({
      activeMode: 'api',
      lastSessionId: 'session-active',
      agentProfiles: defaultAgentProfiles,
      providers: {
        anthropic: { defaultModel: '' },
        'openai-codex': { authType: 'oauth', defaultModel: 'gpt-6-luna' },
      },
    })
    mocks.translation.getSessionMetadata.mockReturnValue({
      backendType: 'native_agent',
      apiProvider: 'openai-codex',
      model: 'gpt-6-luna',
    })
    mocks.translation.resolveApiProviderConfig.mockImplementation((providerId: string, model?: string) => (
      providerId === 'openai-codex' ? { provider: 'openai-codex', authToken: 'oauth-token', model: model || 'gpt-6-luna' } : null
    ))
    mocks.translation.handleSelectionAiComplete.mockResolvedValue({
      ok: true, completed: true, assistantResponseText: '```json\n[{"id":"p1","text":"你好世界"}]\n```',
    })

    const model = await createBrowserTranslationModel(
      { language: '简体中文', instructions: '', automaticOrigins: [], automaticLanguages: [] },
      { sessionId: 'session-active' },
    )
    expect(model.provider).toBe('openai-codex')
    expect(model.model).toBe('gpt-6-luna')

    const result = await model.complete({
      paragraphs: [{ id: 'p1', text: 'Hello world', block: 'b1' }],
      language: '简体中文',
      instructions: '',
      signal: new AbortController().signal,
      onUsage: () => {},
    })
    expect(result).toEqual([{ id: 'p1', text: '你好世界' }])
    expect((await browserTranslationOptions()).providers).toEqual([{ id: 'openai-codex', label: 'OpenAI Codex (OAuth)', model: 'gpt-6-luna' }])
  })
})

describe('browser workbench Main boundary', () => {
  let registerBrowserWorkbenchHandlers: typeof import('./browser-workbench-handler').registerBrowserWorkbenchHandlers

  beforeEach(async () => {
    mocks.interceptFsWrite = false
    mocks.translation.interceptConfig = false
    const parent = path.resolve('.tmp/test-artifacts')
    fs.mkdirSync(parent, { recursive: true })
    mocks.root = fs.mkdtempSync(path.join(parent, 'browser-ipc-'))
    fs.mkdirSync(path.join(mocks.root, 'app'))
    vi.resetModules()
    electronHarness.resetIpcState()
    mocks.webContentsListeners.clear()
    mocks.sessionListeners.clear()
    for (const value of Object.values(mocks.webContents)) {
      if (typeof value === 'function' && 'mockClear' in value) value.mockClear()
    }
    mocks.webContents.canGoBack.mockReturnValue(false)
    mocks.webContents.canGoForward.mockReturnValue(false)
    mocks.webContents.loadURL.mockResolvedValue(undefined)
    mocks.webContents.getURL.mockReturnValue('https://example.com/')
    mocks.webContents.getTitle.mockReturnValue('Example')
    mocks.webContents.isDestroyed.mockReturnValue(false)
    mocks.webContents.getZoomFactor.mockReturnValue(1)
    mocks.webContents.executeJavaScript.mockResolvedValue('')
    mocks.webContents.capturePage.mockResolvedValue({ toDataURL: () => 'data:image/png;base64,AA==', getScaleFactors: () => [1] })
    mocks.view.setBackgroundColor.mockClear()
    mocks.view.setBounds.mockClear()
    mocks.view.setVisible.mockClear()
    mocks.browserSession.setPermissionRequestHandler.mockClear()
    mocks.browserSession.setPermissionCheckHandler.mockClear()
    mocks.browserSession.webRequest.onBeforeRequest.mockClear()
    mocks.browserSession.on.mockClear()
    mocks.window.isDestroyed.mockReturnValue(false)
    mocks.window.getContentSize.mockReturnValue([1200, 800])
    mocks.window.contentView.addChildView.mockClear()
    mocks.window.contentView.removeChildView.mockClear()
    mocks.window.webContents.send.mockClear()
    mocks.window.once.mockClear()
    mocks.window.off.mockClear()
    mocks.assertHostPinnedMainFrame.mockReset()
    mocks.openExternal.mockReset().mockResolvedValue(undefined)
    mocks.resetDevTools()
    mocks.fromPartition.mockClear()
    mocks.WebContentsView.mockClear()
    ;({ registerBrowserWorkbenchHandlers } = await import('./browser-workbench-handler'))
  })

  afterEach(async () => {
    if (path.dirname(mocks.root) === path.resolve('.tmp/test-artifacts')) {
      await fs.promises.rm(mocks.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 })
    }
  })

  function register() {
    const windowGetter = vi.fn(() => mocks.window as never)
    const location = { kind: 'development-origin', origin: 'http://127.0.0.1:5173' } as const
    registerBrowserWorkbenchHandlers(windowGetter, location)
    return { windowGetter, location }
  }

  it('narrows search and layout preferences and forwards a Baidu search', async () => {
    register()
    const set = electronHarness.ipcHandlers.get('browser-workbench:set-preferences')!
    await expect(set({}, { autoFitWidth: 'true' })).rejects.toThrow('browser_preferences_request_invalid')
    await expect(set({}, { searchEngine: 'unknown' })).rejects.toThrow('browser_preferences_request_invalid')
    await expect(set({}, { searchEngine: 'google', autoFitWidth: true })).resolves.toMatchObject({ searchEngine: 'google', autoFitWidth: true })
    await electronHarness.ipcHandlers.get('browser-workbench:search')!({}, { query: 'a & b', engine: 'baidu' })
    expect(mocks.webContents.loadURL).toHaveBeenCalledWith('https://www.baidu.com/s?wd=a+%26+b')
  })

  it('keeps verification enabled when consent is cancelled and saves a downgrade only after consent', async () => {
    register()
    const set = electronHarness.ipcHandlers.get('browser-workbench:set-preferences')!
    const get = electronHarness.ipcHandlers.get('browser-workbench:get-preferences')!
    mocks.verify.mockReset().mockRejectedValueOnce(new Error('browser_os_auth_failed')).mockResolvedValue(undefined)
    await set({}, { openLinksInPanel: false })
    expect(mocks.verify).not.toHaveBeenCalled()
    await expect(set({}, { requireOsAuthForAutofill: false })).rejects.toThrow('browser_os_auth_failed')
    expect(get({})).toMatchObject({ requireOsAuthForAutofill: true })
    await set({}, { requireOsAuthForAutofill: false })
    expect(get({})).toMatchObject({ requireOsAuthForAutofill: false })
    await set({}, { requireOsAuthForAutofill: false })
    expect(mocks.verify).toHaveBeenCalledTimes(2)
    expect(mocks.verify).toHaveBeenLastCalledWith({ fresh: true })
  })

  it('shares the read-only import projection and broadcasts saved-data changes only after a completed import', async () => {
    register()
    const { getExtensionWorkbenchDomain } = await import('../../services/extensions/extension-workbench-domain')
    const { BrowserImportInspector, BrowserDataImporter } = await import('../../services/browser/browser-data-importer')
    const { BrowserUserDataStore } = await import('../../services/browser/browser-user-data-store')
    const { browserSites } = await import('../../services/secretary/secretary-sites')
    const runtime = await import('../../services/secretary/secretary-runtime')
    const list = vi.spyOn(BrowserImportInspector.prototype, 'listImportSources').mockResolvedValue([
      { id: 'edge:p', browser: 'edge', name: '工作', history: true, requiresElevationForAppBound: true },
    ])
    const inspect = vi.spyOn(BrowserImportInspector.prototype, 'inspectImportSource').mockResolvedValue({
      passwords: { status: 'locked', importable: 0, appBound: 0 },
      cookies: { status: 'ready', importable: 2, appBound: 1 },
      history: { status: 'ready', records: 4 },
    })
    const notify = vi.spyOn(runtime, 'notifySecretarySitesChanged').mockImplementation(() => {})
    const saved = vi.spyOn(BrowserUserDataStore.prototype, 'notifyImportComplete')
    const imported = vi.spyOn(BrowserDataImporter.prototype, 'importBrowserData')
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ passwords: 0, cookies: 1, history: 0, skipped: 0, issues: [] })
    try {
      const input = { sourceId: 'edge:p' }
      const result = await getExtensionWorkbenchDomain('browserV1').request(
        { access: 'read', installationId: 'owner', workspaceId: null, workspacePath: null, sessionId: null, resourceScope: 'workspace', signal: new AbortController().signal, assertCurrent: () => {} },
        { method: 'inspectImportSources', input },
      )
      expect(result).toMatchObject({ inspection: { passwords: { status: 'locked' }, cookies: { importable: 2, appBound: 1 } } })
      expect(await browserSites({} as import('../../services/secretary/secretary-store').SecretaryStore, { action: 'inspect_import_sources', ...input }, vi.fn())).toEqual(result)
      expect(inspect).toHaveBeenCalledTimes(2)

      const invoke = electronHarness.ipcHandlers.get('browser-workbench:user-data')!
      await invoke({}, { method: 'importBrowserData' })
      expect(notify).not.toHaveBeenCalled()
      expect(saved).not.toHaveBeenCalled()
      await invoke({}, { method: 'importBrowserData' })
      expect(notify).toHaveBeenCalledOnce()
      expect(saved).toHaveBeenCalledOnce()
    } finally {
      list.mockRestore()
      inspect.mockRestore()
      notify.mockRestore()
      saved.mockRestore()
      imported.mockRestore()
    }
  })

  it('host-pins every exposed Browser IPC before dispatch', () => {
    const { windowGetter, location } = register()
    for (const channel of ['extensions', 'extension-count', 'extension-catalog']) {
      expect(electronHarness.ipcHandlers.has('browser-workbench:' + channel)).toBe(true)
    }
    expect(() => electronHarness.ipcHandlers.get('browser-workbench:extensions')!({}, { action: 'activate' })).toThrow('管理操作无效')
    expect(electronHarness.ipcHandlers.has('browser-workbench:create-tab')).toBe(true)
    expect(electronHarness.ipcHandlers.has('browser-workbench:select-tab')).toBe(true)
    mocks.assertHostPinnedMainFrame.mockImplementation(() => { throw new Error('untrusted_renderer') })

    for (const [channel, handler] of electronHarness.ipcHandlers) {
      const event = { channel }
      expect(() => handler(event, { untrusted: true })).toThrow('untrusted_renderer')
      expect(mocks.assertHostPinnedMainFrame).toHaveBeenLastCalledWith(event, windowGetter, location)
    }
  })

  it('adapts explicit tab locators and rejects malformed automation requests before execution', async () => {
    register()
    const { BrowserWorkbenchService } = await import('../../services/browser/browser-workbench-service')
    const execute = vi.spyOn(BrowserWorkbenchService.prototype, 'performAction').mockResolvedValue({
      ok: true, executed: true, outcome: 'completed', action: 'type', tabId: 'owned-tab', currentUrl: 'https://example.com/',
    })
    const stop = vi.spyOn(BrowserWorkbenchService.prototype, 'stopAutomation').mockResolvedValue()
    try {
      const handler = electronHarness.ipcHandlers.get('browser-workbench:perform-action')!
      await expect(handler({}, {
        tabId: 'owned-tab', action: 'type', locator: { role: 'textbox', name: 'Name', frames: ['iframe'] }, text: '', timeoutMs: 0,
        postSnapshot: { selector: '#summary' },
      })).resolves.toMatchObject({ ok: true, tabId: 'owned-tab' })
      expect(execute).toHaveBeenCalledWith(expect.objectContaining({
        tabId: 'owned-tab', action: 'type', locator: { role: 'textbox', name: 'Name', exact: undefined, frames: ['iframe'] }, text: '', timeoutMs: 0,
        postSnapshot: { selector: '#summary' },
      }))
      for (const input of [
        { action: 'record_clip', tabId: 'owned-tab' },
        { action: 'unknown' }, { action: 'click', locator: { role: 'button', selector: '#other' } },
        { action: 'click', locator: { role: 'button' }, postSnapshot: { selector: '#summary', role: 'list' } },
        { action: 'click', locator: { text: 'Name', frames: [123] } }, { action: 'wait', timeoutMs: -1 },
        { action: 'scroll', scroll: { mode: 'unknown' } },
      ]) expect(() => handler({}, input)).toThrow()
      expect(execute).toHaveBeenCalledOnce()
      await electronHarness.ipcHandlers.get('browser-workbench:stop-automation')!({}, { tabId: 'owned-tab' })
      expect(stop).toHaveBeenCalledWith('owned-tab')
    } finally {
      execute.mockRestore()
      stop.mockRestore()
    }
  })

  it('opens only normalized http(s) pages in a sandboxed Main-owned view and rejects non-web URLs', async () => {
    register()
    const open = electronHarness.ipcHandlers.get('browser-workbench:open')!
    await expect(open({ sender: 'host' }, { url: 'file:///C:/private.txt' })).rejects.toThrow('browser_local_file_not_selected')
    expect(mocks.WebContentsView).not.toHaveBeenCalled()

    const state = await open({ sender: 'host' }, {
      url: 'https://Example.com/docs?token=secret-value',
      sessionId: 'session-1',
      workspaceId: 'workspace-1',
      bounds: { x: 10, y: 20, width: 5000, height: 5000 },
    }) as { active: boolean; url: string | null }
    expect(state.active).toBe(true)
    expect(state.url).toContain('https://example.com/docs')
    expect(state.url).not.toContain('secret-value')
    expect(mocks.WebContentsView).toHaveBeenCalledWith({
      webPreferences: expect.objectContaining({
        partition: 'persist:hbs-browser-workbench',
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      }),
    })
    expect(mocks.webContents.loadURL).toHaveBeenCalledWith('https://example.com/docs?token=secret-value')
    expect(mocks.view.setBounds).toHaveBeenCalledWith({ x: 10, y: 20, width: 1190, height: 780 })
    expect(mocks.webContents.setWindowOpenHandler.mock.calls[0]?.[0]({})).toEqual({ action: 'deny' })
  })

  it('denies Browser permissions, non-web subresources, new windows, and downloads', async () => {
    register()
    await electronHarness.ipcHandlers.get('browser-workbench:open')!({ sender: 'host' }, { url: 'https://example.com' })

    const permissionHandler = mocks.browserSession.setPermissionRequestHandler.mock.calls[0]?.[0] as (...args: unknown[]) => void
    const permissionDecision = vi.fn()
    permissionHandler({}, 'geolocation', permissionDecision)
    expect(permissionDecision).toHaveBeenCalledWith(false)
    expect((mocks.browserSession.setPermissionCheckHandler.mock.calls[0]?.[0] as () => boolean)()).toBe(false)

    const requestHandler = mocks.browserSession.webRequest.onBeforeRequest.mock.calls[0]?.[1] as (...args: unknown[]) => void
    const allowedDecision = vi.fn()
    const blockedDecision = vi.fn()
    const dataMainFrameDecision = vi.fn()
    requestHandler({ url: 'https://example.com/app.js', resourceType: 'script' }, allowedDecision)
    requestHandler({ url: 'file:///C:/private.txt', resourceType: 'mainFrame' }, blockedDecision)
    requestHandler({ url: 'data:text/html,unsafe', resourceType: 'mainFrame' }, dataMainFrameDecision)
    expect(allowedDecision).toHaveBeenCalledWith({ cancel: false })
    expect(blockedDecision).toHaveBeenCalledWith({ cancel: true })
    expect(dataMainFrameDecision).toHaveBeenCalledWith({ cancel: true })

    const event = { preventDefault: vi.fn() }
    const item = { cancel: vi.fn() }
    mocks.sessionListeners.get('will-download')!(event, item)
    expect(event.preventDefault).toHaveBeenCalled()
    expect(item.cancel).toHaveBeenCalled()

    const navigationEvent = { preventDefault: vi.fn() }
    mocks.webContentsListeners.get('will-navigate')!(navigationEvent, 'https://user:password@example.com/private')
    expect(navigationEvent.preventDefault).toHaveBeenCalled()
  })

  it('releases the Main-owned view when its WebContents is destroyed', async () => {
    register()
    const open = electronHarness.ipcHandlers.get('browser-workbench:open')!
    await open({ sender: 'host' }, { url: 'https://example.com' })

    mocks.webContents.isDestroyed.mockReturnValue(true)
    mocks.webContentsListeners.get('destroyed')!()
    expect(mocks.window.contentView.removeChildView).toHaveBeenCalledWith(mocks.view)
    expect(electronHarness.ipcHandlers.get('browser-workbench:get-state')!({ sender: 'host' })).toMatchObject({
      active: false, visible: false, sessionId: null, workspaceId: null, tabs: [], activeTabId: null,
    })

    mocks.webContents.isDestroyed.mockReturnValue(false)
    await open({ sender: 'host' }, { url: 'https://example.com/next' })
    expect(mocks.WebContentsView).toHaveBeenCalledTimes(2)
  })

  it('requires an explicit automation target and restores read-only capture', async () => {
    register()
    await electronHarness.ipcHandlers.get('browser-workbench:open')!({ sender: 'host' }, { url: 'https://example.com' })
    mocks.webContents.executeJavaScript.mockResolvedValue('access_token=abcdefghijklmnop')

    const snapshot = await electronHarness.ipcHandlers.get('browser-workbench:capture-snapshot')!(
      { sender: 'host' }, { includeScreenshot: true },
    ) as { text: string; screenshotDataUrl: string | null }
    expect(snapshot.text).toContain('[redacted.token]')
    expect(snapshot.screenshotDataUrl).toBe('data:image/png;base64,AA==')

    await expect(electronHarness.ipcHandlers.get('browser-workbench:capture-snapshot')!(
      { sender: 'host' }, { storeScreenshot: true },
    )).rejects.toThrow('browser_snapshot_storage_unavailable')
    await expect(electronHarness.ipcHandlers.get('browser-workbench:perform-action')!(
      { sender: 'host' }, { action: 'click', target: { index: 0 } },
    )).resolves.toMatchObject({ ok: false, executed: false, reasonCode: 'browser_action_tab_required' })
    expect(electronHarness.ipcHandlers.get('browser-workbench:list-downloads')!({ sender: 'host' })).toMatchObject({ downloads: [] })
  })

  it('opens official DevTools via IPC and resolves preferAuthReferrer on open-external-link', async () => {
    register()
    const opened = await electronHarness.ipcHandlers.get('browser-workbench:open')!(
      { sender: 'host' }, { url: 'https://app.example/signin' },
    ) as { activeTabId: string }

    const openDevTools = electronHarness.ipcHandlers.get('browser-workbench:open-devtools')!
    await expect(openDevTools({ sender: 'host' }, { tabId: opened.activeTabId, x: 100, y: 200, mode: 'right' })).resolves.toBeNull()
    expect(mocks.webContents.openDevTools).toHaveBeenCalledWith({ mode: 'right', activate: true })
    expect(mocks.webContents.inspectElement).toHaveBeenCalledWith(100, 200)
    expect(mocks.devToolsWebContents.focus).toHaveBeenCalled()
    expect(() => openDevTools({ sender: 'host' }, { mode: 'invalid' })).toThrow('browser_request_invalid')
    expect(() => openDevTools({ sender: 'host' }, { x: 10 })).toThrow('browser_request_invalid')

    mocks.webContentsListeners.get('did-navigate')!({}, 'https://accounts.google.com/o/oauth2/v2/auth?client_id=1')
    const openExternal = electronHarness.ipcHandlers.get('browser-workbench:open-external-link')!
    await openExternal({ sender: 'host' }, { tabId: opened.activeTabId, preferAuthReferrer: true })
    expect(mocks.openExternal).toHaveBeenLastCalledWith('https://app.example/signin')
    await openExternal({ sender: 'host' }, { url: 'https://docs.example/help' })
    expect(mocks.openExternal).toHaveBeenLastCalledWith('https://docs.example/help')
  })
})
