// SPDX-License-Identifier: MPL-2.0
import { vi } from 'vitest'

export interface ElectronMockOverrides {
  app?: Record<string, unknown>
  net?: Record<string, unknown>
  ipcMain?: Record<string, unknown>
  shell?: Record<string, unknown>
  dialog?: Record<string, unknown>
  session?: Record<string, unknown>
  BrowserWindow?: unknown
  WebContentsView?: unknown
  safeStorage?: Record<string, unknown>
  screen?: Record<string, unknown>
  clipboard?: Record<string, unknown>
  Menu?: Record<string, unknown>
  nativeTheme?: Record<string, unknown>
  nativeImage?: Record<string, unknown>
  Notification?: unknown
  protocol?: Record<string, unknown>
  utilityProcess?: Record<string, unknown>
  Tray?: unknown
  powerMonitor?: Record<string, unknown>
  systemPreferences?: Record<string, unknown>
  extra?: Record<string, unknown>
}

function createDefaultBrowserWindowClass() {
  class MockBrowserWindow {
    static getAllWindows = vi.fn(() => [] as unknown[])
    static getFocusedWindow = vi.fn(() => null as unknown)
    static fromWebContents = vi.fn(() => null as unknown)

    webContents = {
      id: 1,
      send: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      off: vi.fn(),
      removeListener: vi.fn(),
      isDestroyed: vi.fn(() => false),
      executeJavaScript: vi.fn(async () => undefined),
      loadURL: vi.fn(async () => undefined),
      loadFile: vi.fn(async () => undefined),
      setWindowOpenHandler: vi.fn(),
      openDevTools: vi.fn(),
    }

    contentView = {
      children: [] as unknown[],
      addChildView: vi.fn(),
      removeChildView: vi.fn(),
    }

    on = vi.fn()
    once = vi.fn()
    off = vi.fn()
    removeListener = vi.fn()
    show = vi.fn()
    showInactive = vi.fn()
    hide = vi.fn()
    focus = vi.fn()
    close = vi.fn()
    destroy = vi.fn()
    isDestroyed = vi.fn(() => false)
    isVisible = vi.fn(() => true)
    isMinimized = vi.fn(() => false)
    restore = vi.fn()
    setBounds = vi.fn()
    getBounds = vi.fn(() => ({ x: 0, y: 0, width: 1200, height: 800 }))
    loadURL = vi.fn(async () => undefined)
    loadFile = vi.fn(async () => undefined)
  }

  return MockBrowserWindow
}

function createDefaultWebContentsViewClass() {
  class MockWebContentsView {
    webContents = {
      id: 2,
      send: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
      off: vi.fn(),
      removeListener: vi.fn(),
      isDestroyed: vi.fn(() => false),
      close: vi.fn(),
      loadURL: vi.fn(async () => undefined),
      getURL: vi.fn(() => 'about:blank'),
    }

    setBounds = vi.fn()
    getBounds = vi.fn(() => ({ x: 0, y: 0, width: 800, height: 600 }))
    setVisible = vi.fn()
    getVisible = vi.fn(() => true)
  }

  return MockWebContentsView
}

function createDefaultNotificationClass() {
  class MockNotification {
    static isSupported = vi.fn(() => true)
    on = vi.fn()
    once = vi.fn()
    show = vi.fn()
    close = vi.fn()
  }

  return MockNotification
}

function createDefaultTrayClass() {
  class MockTray {
    on = vi.fn()
    once = vi.fn()
    off = vi.fn()
    setContextMenu = vi.fn()
    setImage = vi.fn()
    setToolTip = vi.fn()
    destroy = vi.fn()
    isDestroyed = vi.fn(() => false)
  }

  return MockTray
}

function createDefaultNativeImageObject() {
  return {
    isEmpty: vi.fn(() => false),
    getSize: vi.fn(() => ({ width: 1, height: 1 })),
    toPNG: vi.fn(() => Buffer.alloc(0)),
    toJPEG: vi.fn(() => Buffer.alloc(0)),
    toDataURL: vi.fn(() => 'data:image/png;base64,'),
    resize: vi.fn(function (this: unknown) { return this }),
  }
}

export function createElectronMock(overrides: ElectronMockOverrides = {}) {
  const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>()
  const ipcListeners = new Map<string, Array<(...args: unknown[]) => void>>()

  const defaultSession = {
    cookies: {
      get: vi.fn(async () => []),
      set: vi.fn(async () => undefined),
      remove: vi.fn(async () => undefined),
    },
    webRequest: { onBeforeSendHeaders: vi.fn(), onHeadersReceived: vi.fn() },
    setPermissionRequestHandler: vi.fn(),
  }

  const electronMock = {
    app: {
      isPackaged: false,
      isReady: vi.fn(() => true),
      getPath: vi.fn((name: string) => `/mock-electron/${name}`),
      setPath: vi.fn(),
      getAppPath: vi.fn(() => '/mock-electron/app'),
      getVersion: vi.fn(() => '1.0.0'),
      getName: vi.fn(() => 'HongBaoShu'),
      getLocale: vi.fn(() => 'zh-CN'),
      getPreferredSystemLanguages: vi.fn(() => ['zh-CN']),
      getFileIcon: vi.fn(async () => createDefaultNativeImageObject()),
      requestSingleInstanceLock: vi.fn(() => true),
      whenReady: vi.fn(async () => undefined),
      on: vi.fn(),
      once: vi.fn(),
      off: vi.fn(),
      removeListener: vi.fn(),
      quit: vi.fn(),
      exit: vi.fn(),
      relaunch: vi.fn(),
      ...overrides.app,
    },
    net: {
      fetch: vi.fn(),
      ...overrides.net,
    },
    ipcMain: {
      handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
        ipcHandlers.set(channel, handler)
      }),
      removeHandler: vi.fn((channel: string) => {
        ipcHandlers.delete(channel)
      }),
      on: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
        const list = ipcListeners.get(channel) ?? []
        list.push(listener)
        ipcListeners.set(channel, list)
      }),
      removeListener: vi.fn((channel: string, listener: (...args: unknown[]) => void) => {
        const list = ipcListeners.get(channel) ?? []
        ipcListeners.set(channel, list.filter((item) => item !== listener))
      }),
      ...overrides.ipcMain,
    },
    shell: {
      openExternal: vi.fn(async () => undefined),
      openPath: vi.fn(async () => ''),
      showItemInFolder: vi.fn(),
      trashItem: vi.fn(async () => undefined),
      beep: vi.fn(),
      ...overrides.shell,
    },
    dialog: {
      showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })),
      showSaveDialog: vi.fn(async () => ({ canceled: true, filePath: undefined })),
      showSaveDialogSync: vi.fn(() => undefined),
      showMessageBox: vi.fn(async () => ({ response: 0, checkboxChecked: false })),
      showErrorBox: vi.fn(),
      ...overrides.dialog,
    },
    session: {
      defaultSession,
      fromPartition: vi.fn(() => ({
        cookies: {
          get: vi.fn(async () => []),
          set: vi.fn(async () => undefined),
          remove: vi.fn(async () => undefined),
        },
        webRequest: { onBeforeSendHeaders: vi.fn(), onHeadersReceived: vi.fn() },
        setPermissionRequestHandler: vi.fn(),
      })),
      ...overrides.session,
    },
    BrowserWindow: overrides.BrowserWindow ?? createDefaultBrowserWindowClass(),
    WebContentsView: overrides.WebContentsView ?? createDefaultWebContentsViewClass(),
    safeStorage: {
      isEncryptionAvailable: vi.fn(() => true),
      isAsyncEncryptionAvailable: vi.fn(async () => true),
      encryptString: vi.fn((value: string) => Buffer.from(value, 'utf8')),
      decryptString: vi.fn((buffer: Buffer) => buffer.toString('utf8')),
      encryptStringAsync: vi.fn(async (value: string) => Buffer.from(value, 'utf8')),
      decryptStringAsync: vi.fn(async (buffer: Buffer) => buffer.toString('utf8')),
      ...overrides.safeStorage,
    },
    screen: {
      getPrimaryDisplay: vi.fn(() => ({
        workArea: { x: 0, y: 0, width: 1920, height: 1080 },
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        scaleFactor: 1,
      })),
      getAllDisplays: vi.fn(() => []),
      getDisplayMatching: vi.fn(() => ({
        workArea: { x: 0, y: 0, width: 1920, height: 1080 },
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        scaleFactor: 1,
      })),
      getDisplayNearestPoint: vi.fn(() => ({
        workArea: { x: 0, y: 0, width: 1920, height: 1080 },
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        scaleFactor: 1,
      })),
      getCursorScreenPoint: vi.fn(() => ({ x: 0, y: 0 })),
      ...overrides.screen,
    },
    clipboard: {
      readText: vi.fn(() => ''),
      writeText: vi.fn(),
      write: vi.fn(),
      ...overrides.clipboard,
    },
    Menu: {
      buildFromTemplate: vi.fn(() => ({ popup: vi.fn() })),
      setApplicationMenu: vi.fn(),
      ...overrides.Menu,
    },
    nativeTheme: {
      shouldUseDarkColors: false,
      themeSource: 'system',
      on: vi.fn(),
      off: vi.fn(),
      ...overrides.nativeTheme,
    },
    nativeImage: {
      createEmpty: vi.fn(() => createDefaultNativeImageObject()),
      createFromPath: vi.fn(() => createDefaultNativeImageObject()),
      createFromDataURL: vi.fn(() => createDefaultNativeImageObject()),
      createFromBuffer: vi.fn(() => createDefaultNativeImageObject()),
      createFromBitmap: vi.fn(() => createDefaultNativeImageObject()),
      ...overrides.nativeImage,
    },
    Notification: overrides.Notification ?? createDefaultNotificationClass(),
    protocol: {
      handle: vi.fn(),
      ...overrides.protocol,
    },
    utilityProcess: {
      fork: vi.fn(),
      ...overrides.utilityProcess,
    },
    Tray: overrides.Tray ?? createDefaultTrayClass(),
    powerMonitor: {
      on: vi.fn(),
      off: vi.fn(),
      ...overrides.powerMonitor,
    },
    systemPreferences: {
      getMediaAccessStatus: vi.fn(() => 'granted'),
      askForMediaAccess: vi.fn(async () => true),
      ...overrides.systemPreferences,
    },
    ...overrides.extra,
  }

  return {
    electronMock,
    ipcHandlers,
    ipcListeners,
    resetIpcState() {
      ipcHandlers.clear()
      ipcListeners.clear()
    },
  }
}
