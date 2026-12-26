// SPDX-License-Identifier: MPL-2.0
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createTranslator } from '@shared/i18n/core'
import {
  HBS_PERMISSION_CONFIRMATION_READ_CHANNEL,
  HBS_PERMISSION_CONFIRMATION_READY_CHANNEL,
  HBS_PERMISSION_CONFIRMATION_RESPOND_CHANNEL,
  HBS_PERMISSION_CONFIRMATION_UNAVAILABLE_CHANNEL,
} from '@shared/permissions/permissionConfirmation'
import { normalizeHbsCustomPermissionProfileId } from '@shared/permissions/permissionProfiles'

interface ConfirmationWindowHarness {
  readonly webContents: {
    isDestroyed: () => boolean
    on: ReturnType<typeof vi.fn>
    setWindowOpenHandler: ReturnType<typeof vi.fn>
  }
  readonly listeners: Map<string, (() => void)[]>
  emit: (event: string) => void
  destroyed: boolean
  focused: boolean
  hiddenBeforeDestroy: boolean
  shown: number
  bounds: Readonly<{ x: number; y: number; width: number; height: number }> | null
  centered: number
}

interface FloatingWindowHarness {
  readonly options: Record<string, unknown>
  callbacks: Map<string, () => void>
  handlers: Map<string, (...args: unknown[]) => unknown>
  open: (input: { url: string }) => { action: string }
  destroyed: boolean
  webContents: {
    setWindowOpenHandler: (handler: (input: { url: string }) => { action: string }) => void
    on: (name: string, handler: (...args: unknown[]) => unknown) => void
  }
  loadURL: ReturnType<typeof vi.fn>
  showInactive: ReturnType<typeof vi.fn>
  isDestroyed: () => boolean
  getPosition: () => [number, number]
  setBounds: ReturnType<typeof vi.fn>
  once: (name: string, callback: () => void) => void
  on: (name: string, callback: () => void) => void
  destroy: () => void
}

interface MockTrayInstance {
  destroy: ReturnType<typeof vi.fn>
  handlers: Map<string, () => void>
  setContextMenu: ReturnType<typeof vi.fn>
  setImage: ReturnType<typeof vi.fn>
  setToolTip: ReturnType<typeof vi.fn>
}

interface TrayMenuEntry {
  click?: () => void
  enabled?: boolean
  label?: string
}

const mocks = vi.hoisted(() => ({
  showMessageBox: vi.fn(),
  handlers: new Map<string, (event: unknown, input?: unknown) => unknown>(),
  created: [] as unknown[],
  loadURL: vi.fn(async (_url: string) => undefined),
  loadFile: vi.fn(async (_file: string) => undefined),
  applyMainAppearance: vi.fn(),
  construct: vi.fn(),
  parentBounds: { x: 100, y: 60, width: 1280, height: 800 } as unknown,
  createBrowserWindow: null as null | ((options: Record<string, unknown>) => object),
  buildMenuFromTemplate: vi.fn((template: unknown[]) => ({ template, popup: vi.fn() })),
  trayBehavior: {
    closeAction: 'hide' as 'hide' | 'quit',
    minimizeToTray: false,
  },
  fallbackImage: {
    isEmpty: vi.fn(() => false),
    resize: vi.fn(),
  },
  executableImage: {
    isEmpty: vi.fn(() => false),
    resize: vi.fn(),
  },
  getFileIcon: vi.fn(),
  trays: [] as unknown[],
  realCreateTranslator: null as null | ((...args: unknown[]) => unknown),
  realDetectAppLocale: null as null | ((...args: unknown[]) => unknown),
  createTranslator: vi.fn(),
  detectAppLocale: vi.fn(),
}))

vi.mock('electron', async () => (
  await import('../test-support/electron-mock')
).createElectronMock({
  app: {
    getAppPath: vi.fn(() => path.join(os.tmpdir(), 'hbs-missing-tray-assets-nonexistent')),
    getFileIcon: mocks.getFileIcon,
    getLocale: vi.fn(() => 'en'),
    getPreferredSystemLanguages: vi.fn(() => ['en']),
    isPackaged: false,
  },
  dialog: { showMessageBox: mocks.showMessageBox },
  ipcMain: {
    handle: (channel: string, handler: (event: unknown, input?: unknown) => unknown) => {
      mocks.handlers.set(channel, handler)
    },
    removeHandler: (channel: string) => {
      mocks.handlers.delete(channel)
    },
  },
  Menu: {
    buildFromTemplate: (template: unknown[]) => mocks.buildMenuFromTemplate(template),
  },
  nativeImage: {
    createFromDataURL: vi.fn(() => mocks.fallbackImage),
    createFromPath: vi.fn(() => mocks.fallbackImage),
  },
  screen: {
    getCursorScreenPoint: () => ({ x: 100, y: 100 }),
    getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
  },
  Tray: class MockTray {
    destroy = vi.fn()
    handlers = new Map<string, () => void>()
    setContextMenu = vi.fn()
    setImage = vi.fn()
    setToolTip = vi.fn()

    constructor(public readonly image: unknown) {
      mocks.trays.push(this)
    }

    on(event: string, handler: () => void) {
      this.handlers.set(event, handler)
    }
  },
  BrowserWindow: class {
    constructor(options: Record<string, unknown>) {
      if (!mocks.createBrowserWindow) {
        throw new Error('BrowserWindow test factory was not configured for this suite')
      }
      return mocks.createBrowserWindow(options)
    }
  },
}).electronMock)

vi.mock('./main-appearance', () => ({ applyMainAppearance: mocks.applyMainAppearance }))

vi.mock('../services/config/config-store', () => ({
  loadLocalePreference: vi.fn(() => undefined),
  loadMainWindowPreferences: vi.fn(() => ({ windowBehavior: mocks.trayBehavior })),
}))

vi.mock('@shared/i18n/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@shared/i18n/core')>()
  mocks.realCreateTranslator = actual.createTranslator as (...args: unknown[]) => unknown
  mocks.realDetectAppLocale = actual.detectAppLocale as (...args: unknown[]) => unknown
  mocks.createTranslator.mockImplementation((...args: unknown[]) =>
    actual.createTranslator(...(args as Parameters<typeof actual.createTranslator>)),
  )
  mocks.detectAppLocale.mockImplementation((...args: unknown[]) =>
    actual.detectAppLocale(...(args as Parameters<typeof actual.detectAppLocale>)),
  )
  return {
    ...actual,
    createTranslator: mocks.createTranslator,
    detectAppLocale: mocks.detectAppLocale,
  }
})

import { createFloatingAssistantController } from './main-floating-assistant'
import { createHbsPermissionConfirmationWindowHost } from './main-permission-confirmation-window'
import { createMainHbsPermissionDialogs } from './main-permission-dialogs'
import { createMainTrayController } from './main-tray-controller'

class MockConfirmationBrowserWindow {
  webContents = {
    isDestroyed: () => false,
    on: vi.fn(),
    setWindowOpenHandler: vi.fn(),
  }
  listeners = new Map<string, (() => void)[]>()
  destroyed = false
  focused = true
  visible = false
  hiddenBeforeDestroy = false
  shown = 0
  bounds: Readonly<{ x: number; y: number; width: number; height: number }> | null = null
  centered = 0

  constructor(options: unknown) {
    mocks.construct(options)
    mocks.created.push(this)
  }

  setMenu() {}

  on(event: string, listener: () => void) {
    this.listeners.set(event, [...(this.listeners.get(event) ?? []), listener])
  }

  once(event: string, listener: () => void) {
    this.on(event, listener)
  }

  emit(event: string) {
    for (const listener of this.listeners.get(event) ?? []) listener()
  }

  show() {
    this.shown += 1
    this.visible = true
  }

  hide() {
    this.visible = false
    this.hiddenBeforeDestroy = this.destroyed === false
  }

  setBounds(bounds: { x: number; y: number; width: number; height: number }) {
    this.bounds = { ...bounds }
  }

  center() {
    this.centered += 1
  }

  isFocused() {
    return this.focused && !this.destroyed
  }

  isDestroyed() {
    return this.destroyed
  }

  destroy() {
    this.destroyed = true
  }

  loadURL(url: string) {
    return mocks.loadURL(url)
  }

  loadFile(file: string) {
    return mocks.loadFile(file)
  }
}

describe('Main-owned permission confirmation window', () => {
  const parentListeners = new Map<string, ((...args: unknown[]) => void)[]>()
  const parentFocus = vi.fn()
  const parentWindow = {
    isDestroyed: () => false,
    focus: parentFocus,
    getBounds: () => mocks.parentBounds,
    on: (event: string, listener: (...args: unknown[]) => void) => {
      parentListeners.set(event, [...(parentListeners.get(event) ?? []), listener])
    },
    removeListener: (event: string, listener: (...args: unknown[]) => void) => {
      parentListeners.set(event, (parentListeners.get(event) ?? []).filter((item) => item !== listener))
    },
  } as never

  function emitParent(event: string) {
    for (const listener of parentListeners.get(event) ?? []) listener()
  }

  function projection(withRemember: boolean) {
    return {
      tone: 'danger' as const,
      title: 'Enable Full Access',
      message: 'message',
      detail: 'detail',
      bullets: [],
      confirmLabel: 'Enable',
      cancelLabel: 'Cancel',
      theme: 'light' as const,
      ...(withRemember ? { remember: { label: 'Skip next time', detail: 'standing authorization' } } : {}),
    }
  }

  function createHost() {
    return createHbsPermissionConfirmationWindowHost({
      packagedEntryPath: 'C:\\app\\dist\\permission-confirmation.html',
      getAppearance: () => ({ themePreset: 'light', fontScale: 100 }),
    })
  }

  function latestWindow() {
    return mocks.created.at(-1) as unknown as ConfirmationWindowHarness
  }

  function read(sender: unknown) {
    return mocks.handlers.get(HBS_PERMISSION_CONFIRMATION_READ_CHANNEL)!({ sender })
  }

  function respond(sender: unknown, input: unknown) {
    return mocks.handlers.get(HBS_PERMISSION_CONFIRMATION_RESPOND_CHANNEL)!({ sender }, input)
  }

  function ready(sender: unknown, requestId: unknown) {
    return mocks.handlers.get(HBS_PERMISSION_CONFIRMATION_READY_CHANNEL)!({ sender }, requestId)
  }

  beforeEach(() => {
    mocks.createBrowserWindow = (options) => new MockConfirmationBrowserWindow(options)
    mocks.showMessageBox.mockReset()
    mocks.handlers.clear()
    mocks.created.length = 0
    mocks.loadURL.mockClear().mockResolvedValue(undefined)
    mocks.loadFile.mockClear().mockResolvedValue(undefined)
    mocks.applyMainAppearance.mockClear()
    mocks.construct.mockClear()
    mocks.parentBounds = { x: 100, y: 60, width: 1280, height: 800 }
    parentListeners.clear()
    parentFocus.mockClear()
  })

  it('uses the same display correction as the parent while keeping the parent cover in screen coordinates', async () => {
    let scale = 1.5
    const host = createHbsPermissionConfirmationWindowHost({
      packagedEntryPath: '/dist/permission-confirmation.html',
      getAppearance: () => ({ themePreset: 'light', fontScale: 110 }),
      getDisplayScale: () => scale,
    })
    const pending = host.prompt(parentWindow, projection(false))
    const window = latestWindow()
    window.emit('ready-to-show')
    expect(mocks.applyMainAppearance).toHaveBeenLastCalledWith(window.webContents, expect.objectContaining({ fontScale: 110 }), 1.5)
    scale = 1.25
    emitParent('resize')
    expect(window.bounds).toEqual(mocks.parentBounds)
    expect(mocks.applyMainAppearance).toHaveBeenLastCalledWith(window.webContents, expect.anything(), 1.25)
    window.emit('closed')
    await pending
  })

  it('serves the prompt only to its own window and accepts a single answer', async () => {
    const host = createHost()
    const pending = host.prompt(parentWindow, projection(true))
    const window = latestWindow()
    const result = read(window.webContents) as { ok: boolean; prompt: { requestId: string; title: string } }

    expect(result.ok).toBe(true)
    expect(result.prompt.title).toBe('Enable Full Access')
    // 别的 webContents 既读不到提示，也答不了。
    expect(read({ isDestroyed: () => false })).toEqual({ ok: false })
    respond({ isDestroyed: () => false }, { requestId: result.prompt.requestId, decision: 'confirm', rememberFullAccess: true })
    // 编号对不上的回答同样被忽略。
    respond(window.webContents, { requestId: 'other-request', decision: 'confirm', rememberFullAccess: true })

    respond(window.webContents, { requestId: result.prompt.requestId, decision: 'confirm', rememberFullAccess: true })
    // 第二次回答不再改变结果。
    respond(window.webContents, { requestId: result.prompt.requestId, decision: 'cancel', rememberFullAccess: false })

    await expect(pending).resolves.toEqual({ confirmed: true, rememberFullAccess: true })
    // 先隐藏再销毁，模态父窗口才能在销毁前恢复可用状态。
    expect(window.hiddenBeforeDestroy).toBe(true)
    expect(window.destroyed).toBe(true)
  })

  it('never reports remembering when the prompt offers no checkbox', async () => {
    const host = createHost()
    const pending = host.prompt(parentWindow, projection(false))
    const window = latestWindow()
    const { prompt } = read(window.webContents) as { prompt: { requestId: string } }

    respond(window.webContents, { requestId: prompt.requestId, decision: 'confirm', rememberFullAccess: true })

    await expect(pending).resolves.toEqual({ confirmed: true, rememberFullAccess: false })
  })

  it('distinguishes a visible window being closed from a page that failed to start', async () => {
    const host = createHost()
    const closing = host.prompt(parentWindow, projection(true))
    const { prompt } = read(latestWindow().webContents) as { prompt: { requestId: string } }
    ready(latestWindow().webContents, prompt.requestId)
    latestWindow().emit('closed')
    await expect(closing).resolves.toEqual({ confirmed: false, rememberFullAccess: false })

    const failedStart = host.prompt(parentWindow, projection(true))
    latestWindow().emit('closed')
    await expect(failedStart).resolves.toBeNull()

    mocks.loadFile.mockRejectedValueOnce(new Error('entry missing'))
    await expect(host.prompt(parentWindow, projection(true)))
      .resolves.toBeNull()
  })

  it.each(['preload-error', 'render-process-gone'])('falls back after %s instead of reporting a user cancellation', async (event) => {
    const host = createHost()
    const pending = host.prompt(parentWindow, projection(true))
    const window = latestWindow()
    window.webContents.on.mock.calls.find(([name]) => name === event)![1]()
    await expect(pending).resolves.toBeNull()
    expect(window.destroyed).toBe(true)
  })

  it('accepts a failure report only from the bound confirmation window', async () => {
    const host = createHost()
    const pending = host.prompt(parentWindow, projection(true))
    const window = latestWindow()
    const fail = mocks.handlers.get(HBS_PERMISSION_CONFIRMATION_UNAVAILABLE_CHANNEL)!
    fail({ sender: { isDestroyed: () => false } })
    expect(read(window.webContents)).toMatchObject({ ok: true })
    fail({ sender: window.webContents })
    await expect(pending).resolves.toBeNull()
    expect(window.destroyed).toBe(true)
  })

  it('reaches native confirmation after a failed page and still requires its affirmative answer', async () => {
    const dialogs = createMainHbsPermissionDialogs({ getTranslator: () => createTranslator('en-US'), confirmationWindow: createHost() })
    const prompt = {
      parentWindow,
      currentProfileId: ':workspace' as const,
      targetProfileId: ':danger-full-access' as const,
      targetApprovalReviewer: 'user' as const,
      targetProfileKind: 'built-in' as const,
    }
    for (const response of [0, 1]) {
      mocks.loadFile.mockRejectedValueOnce(new Error('entry missing'))
      mocks.showMessageBox.mockResolvedValueOnce({ response, checkboxChecked: true })
      await expect(dialogs.confirmPermissionProfileChange(prompt)).resolves.toEqual({
        confirmed: response === 1,
        rememberFullAccess: response === 1,
      })
      expect(latestWindow().destroyed).toBe(true)
    }
    expect(mocks.showMessageBox).toHaveBeenCalledTimes(2)
  })

  it('stays hidden until the page reports it is ready, then covers the whole parent window', async () => {
    const host = createHost()
    const pending = host.prompt(parentWindow, projection(true))
    const window = latestWindow()
    const { prompt } = read(window.webContents) as { prompt: { requestId: string } }

    expect(window.shown).toBe(0)
    // 别的窗口或对不上的编号说的就绪不算数。
    ready({ isDestroyed: () => false }, prompt.requestId)
    ready(window.webContents, 'other-request')
    expect(window.shown).toBe(0)

    ready(window.webContents, prompt.requestId)
    // 遮挡层与父窗口严丝合缝，而不是只盖住卡片周围。
    expect(window.bounds).toEqual({ x: 100, y: 60, width: 1280, height: 800 })
    expect(window.shown).toBe(1)

    // 重复上报不会再显示一次。
    ready(window.webContents, prompt.requestId)
    expect(window.shown).toBe(1)

    respond(window.webContents, { requestId: prompt.requestId, decision: 'cancel', rememberFullAccess: false })
    await pending
  })

  it('follows the parent window while the prompt is open and stops following after it settles', async () => {
    const host = createHost()
    const pending = host.prompt(parentWindow, projection(false))
    const window = latestWindow()
    const { prompt } = read(window.webContents) as { prompt: { requestId: string } }
    ready(window.webContents, prompt.requestId)

    mocks.parentBounds = { x: 0, y: 0, width: 900, height: 640 }
    emitParent('resize')
    expect(window.bounds).toEqual({ x: 0, y: 0, width: 900, height: 640 })

    respond(window.webContents, { requestId: prompt.requestId, decision: 'cancel', rememberFullAccess: false })
    await pending
    expect(parentListeners.get('resize') ?? []).toHaveLength(0)
    expect(parentListeners.get('move') ?? []).toHaveLength(0)
  })

  it('falls back to a centred window when the parent geometry is unusable', async () => {
    mocks.parentBounds = { x: 0, y: 0, width: 0, height: 0 }
    const host = createHost()
    const pending = host.prompt(parentWindow, projection(false))
    const window = latestWindow()
    expect(mocks.construct).toHaveBeenCalledWith(expect.objectContaining({ width: 720, height: 560 }))

    const { prompt } = read(window.webContents) as { prompt: { requestId: string } }
    ready(window.webContents, prompt.requestId)
    expect(window.bounds).toBeNull()
    expect(window.centered).toBe(1)
    expect(window.shown).toBe(1)

    respond(window.webContents, { requestId: prompt.requestId, decision: 'cancel', rememberFullAccess: false })
    await pending
  })

  it('falls back when the page never reports ready instead of displaying an empty modal', async () => {
    vi.useFakeTimers()
    try {
      const host = createHost()
      const pending = host.prompt(parentWindow, projection(true))
      const window = latestWindow()
      expect(window.shown).toBe(0)

      vi.advanceTimersByTime(1_500)
      await expect(pending).resolves.toBeNull()
      expect(window.shown).toBe(0)
      expect(window.destroyed).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('hands focus back to the parent window once the prompt settles', async () => {
    const host = createHost()
    const pending = host.prompt(parentWindow, projection(true))
    const window = latestWindow()
    const { prompt } = read(window.webContents) as { prompt: { requestId: string } }
    ready(window.webContents, prompt.requestId)
    expect(parentFocus).not.toHaveBeenCalled()

    respond(window.webContents, { requestId: prompt.requestId, decision: 'confirm', rememberFullAccess: false })
    await pending
    // 模态窗口销毁后不主动要回焦点，主窗口会掉到别的应用后面。
    expect(parentFocus).toHaveBeenCalledTimes(1)
  })

  it('keeps an unanswered prompt pending and leaves focus alone when the user later cancels', async () => {
    vi.useFakeTimers()
    try {
      const host = createHost()
      const pending = host.prompt(parentWindow, projection(true))
      const window = latestWindow()
      // 用户可以切去别的应用；等待时长不代替用户决定。
      window.focused = false
      const { prompt } = read(window.webContents) as { prompt: { requestId: string } }
      ready(window.webContents, prompt.requestId)
      let settled = false
      void pending.then(() => { settled = true })
      await vi.advanceTimersByTimeAsync(30 * 60 * 1_000)
      expect(settled).toBe(false)
      expect(window.destroyed).toBe(false)
      respond(window.webContents, { requestId: prompt.requestId, decision: 'cancel', rememberFullAccess: false })
      await expect(pending).resolves.toEqual({ confirmed: false, rememberFullAccess: false })
      expect(parentFocus).not.toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })

  it('accepts the bound user confirmation after a long wait without accepting another window or request', async () => {
    vi.useFakeTimers()
    try {
      const pending = createHost().prompt(parentWindow, projection(true))
      const window = latestWindow()
      const { prompt } = read(window.webContents) as { prompt: { requestId: string } }
      ready(window.webContents, prompt.requestId)
      await vi.advanceTimersByTimeAsync(30 * 60 * 1_000)
      respond({ isDestroyed: () => false }, { requestId: prompt.requestId, decision: 'confirm', rememberFullAccess: true })
      respond(window.webContents, { requestId: 'different', decision: 'confirm', rememberFullAccess: true })
      expect(window.destroyed).toBe(false)
      respond(window.webContents, { requestId: prompt.requestId, decision: 'confirm', rememberFullAccess: false })
      await expect(pending).resolves.toEqual({ confirmed: true, rememberFullAccess: false })
    } finally {
      vi.useRealTimers()
    }
  })

  it('loads the packaged entry and refuses a second concurrent prompt', async () => {
    const host = createHost()
    const pending = host.prompt(parentWindow, projection(true))
    expect(mocks.loadFile).toHaveBeenCalledWith('C:\\app\\dist\\permission-confirmation.html')
    await expect(host.prompt(parentWindow, projection(true))).resolves.toBeNull()

    const window = latestWindow()
    const { prompt } = read(window.webContents) as { prompt: { requestId: string } }
    respond(window.webContents, { requestId: prompt.requestId, decision: 'cancel', rememberFullAccess: false })
    await pending
  })
})

describe('main Codex permission dialogs', () => {
  const parentWindow = Object.freeze({ kind: 'window', isDestroyed: () => false })
  const translate = (key: string) => key

  beforeEach(() => {
    mocks.showMessageBox.mockReset().mockResolvedValue({ response: 0 })
  })

  it('projects a custom reviewer profile and accepts only the affirmative button', async () => {
    const customProfileId = normalizeHbsCustomPermissionProfileId('team-review')!
    const dialogs = createMainHbsPermissionDialogs({
      getTranslator: () => translate,
    })
    mocks.showMessageBox.mockResolvedValueOnce({ response: 1 })

    const accepted = await dialogs.confirmPermissionProfileChange({
      parentWindow: parentWindow as never,
      currentProfileId: ':read-only',
      targetProfileId: customProfileId,
      targetApprovalReviewer: 'reviewer',
      targetProfileKind: 'custom',
      targetDescription: 'Team policy',
      targetScopeSummary: 'Workspace A',
    })

    expect(accepted).toEqual({ confirmed: true, rememberFullAccess: false })
    expect(mocks.showMessageBox).toHaveBeenCalledWith(parentWindow, expect.objectContaining({
      type: 'question',
      title: 'permissions.confirm.approveForMeTitle',
      message: 'permissions.confirm.approveForMeMessage',
      buttons: [
        'permissions.confirm.cancel',
        'permissions.confirm.enableApproveForMe',
      ],
      detail: expect.stringContaining('Profile: team-review'),
    }))
    // 自定义档位的正文每次都不同，不提供免确认授权的复选框。
    expect(mocks.showMessageBox.mock.calls[0]?.[1]).not.toHaveProperty('checkboxLabel')
  })

  it('sends Full Access to the Main-owned window and reports the remembered authorization', async () => {
    const prompt = vi.fn(async () => ({ confirmed: true, rememberFullAccess: true }))
    const dialogs = createMainHbsPermissionDialogs({
      getTranslator: () => translate,
      confirmationWindow: { prompt },
      getTheme: () => 'dark',
    })

    const accepted = await dialogs.confirmPermissionProfileChange({
      parentWindow: parentWindow as never,
      currentProfileId: ':workspace',
      targetProfileId: ':danger-full-access',
      targetApprovalReviewer: 'user',
      targetProfileKind: 'built-in',
    })

    expect(accepted).toEqual({ confirmed: true, rememberFullAccess: true })
    expect(mocks.showMessageBox).not.toHaveBeenCalled()
    expect(prompt).toHaveBeenCalledWith(parentWindow, expect.objectContaining({
      tone: 'danger',
      theme: 'dark',
      title: 'permissions.confirm.fullAccessTitle',
      confirmLabel: 'permissions.confirm.enableFullAccess',
      remember: { label: 'permissions.confirm.rememberFullAccess', detail: 'permissions.confirm.rememberFullAccessDetail' },
      bullets: [
        expect.objectContaining({ icon: 'files' }),
        expect.objectContaining({ icon: 'terminal' }),
        expect.objectContaining({ icon: 'network' }),
      ],
    }))
  })

  it('falls back to the native prompt with its own checkbox when the window cannot open', async () => {
    const dialogs = createMainHbsPermissionDialogs({
      getTranslator: () => translate,
      confirmationWindow: { prompt: vi.fn(async () => null) },
    })
    mocks.showMessageBox.mockResolvedValueOnce({ response: 1, checkboxChecked: true })

    const accepted = await dialogs.confirmPermissionProfileChange({
      parentWindow: parentWindow as never,
      currentProfileId: ':workspace',
      targetProfileId: ':danger-full-access',
      targetApprovalReviewer: 'user',
      targetProfileKind: 'built-in',
    })

    expect(accepted).toEqual({ confirmed: true, rememberFullAccess: true })
    expect(mocks.showMessageBox).toHaveBeenCalledWith(parentWindow, expect.objectContaining({
      type: 'warning',
      checkboxLabel: 'permissions.confirm.rememberFullAccess',
      checkboxChecked: false,
    }))
  })

  it('never remembers an authorization the user declined', async () => {
    const dialogs = createMainHbsPermissionDialogs({
      getTranslator: () => translate,
      confirmationWindow: { prompt: vi.fn(async () => ({ confirmed: false, rememberFullAccess: true })) },
    })

    await expect(dialogs.confirmPermissionProfileChange({
      parentWindow: parentWindow as never,
      currentProfileId: ':workspace',
      targetProfileId: ':danger-full-access',
      targetApprovalReviewer: 'user',
      targetProfileKind: 'built-in',
    })).resolves.toEqual({ confirmed: false, rememberFullAccess: false })
  })

  it('formats workspace roots and treats cancel as rejection', async () => {
    const dialogs = createMainHbsPermissionDialogs({
      getTranslator: () => translate,
    })

    const accepted = await dialogs.confirmWorkspaceRootSelectionChange({
      parentWindow: parentWindow as never,
      roots: [
        { workspaceId: 'workspace-a', canonicalPath: 'D:\\work\\a' },
        { workspaceId: 'workspace-b', canonicalPath: 'D:\\work\\b' },
      ],
    })

    expect(accepted).toBe(false)
    expect(mocks.showMessageBox).toHaveBeenCalledWith(parentWindow, expect.objectContaining({
      title: 'electronUi.confirmWorkspaceRootsTitle',
      message: 'electronUi.confirmWorkspaceRootsMessagePlural',
      detail: '1. workspace-a\nD:\\work\\a\n\n2. workspace-b\nD:\\work\\b',
      buttons: ['permissions.confirm.cancel', 'electronUi.confirmWorkspaceRootsConfirm'],
    }))
  })
})

describe('main tray controller', () => {
  beforeEach(() => {
    mocks.trayBehavior.closeAction = 'hide'
    mocks.trayBehavior.minimizeToTray = false
    mocks.trays.length = 0
    mocks.fallbackImage.resize.mockReset().mockReturnValue(mocks.fallbackImage)
    mocks.executableImage.isEmpty.mockReset().mockReturnValue(false)
    mocks.executableImage.resize.mockReset().mockReturnValue(mocks.executableImage)
    mocks.getFileIcon.mockReset().mockResolvedValue(mocks.executableImage)
    mocks.buildMenuFromTemplate.mockReset().mockImplementation((template: unknown[]) => ({ template, popup: vi.fn() }))
    mocks.createTranslator.mockImplementation(() => (key: string) => key)
    mocks.detectAppLocale.mockImplementation(() => 'en-US')
  })

  afterEach(() => {
    if (mocks.realCreateTranslator) {
      const realCreate = mocks.realCreateTranslator
      mocks.createTranslator.mockImplementation((...args: unknown[]) => realCreate(...args))
    }
    if (mocks.realDetectAppLocale) {
      const realDetect = mocks.realDetectAppLocale
      mocks.detectAppLocale.mockImplementation((...args: unknown[]) => realDetect(...args))
    }
  })

  it('owns tray creation, menu refresh, window actions, and destruction', () => {
    const showWindow = vi.fn()
    const hideWindow = vi.fn()
    const requestQuit = vi.fn()
    const window = { isVisible: vi.fn(() => true) }
    const controller = createMainTrayController({
      getWindow: () => window,
      requestQuit,
      showWindow,
      hideWindow,
    })

    controller.sync()
    controller.sync()

    expect(mocks.trays).toHaveLength(1)
    const tray = mocks.trays[0] as MockTrayInstance
    expect(tray.setToolTip).toHaveBeenCalledWith('common.appName')
    expect(tray.handlers.get('click')).toBe(showWindow)
    expect(tray.handlers.get('double-click')).toBe(showWindow)

    const menu = tray.setContextMenu.mock.calls.at(-1)?.[0] as { template: TrayMenuEntry[] }
    expect(menu.template[1]).toMatchObject({ enabled: true, label: 'tray.hideMainWindow' })
    menu.template[1].click?.()
    menu.template[4].click?.()
    expect(hideWindow).toHaveBeenCalledOnce()
    expect(requestQuit).toHaveBeenCalledOnce()

    mocks.trayBehavior.closeAction = 'quit'
    controller.sync()
    expect(tray.destroy).not.toHaveBeenCalled()
    const quitModeMenu = tray.setContextMenu.mock.calls.at(-1)?.[0] as { template: TrayMenuEntry[] }
    expect(quitModeMenu.template[3]).toMatchObject({ enabled: false, label: 'tray.closeModeQuit' })

    controller.destroy()
    expect(tray.destroy).toHaveBeenCalledOnce()
  })

  it('updates an existing tray with the executable icon fallback', async () => {
    const controller = createMainTrayController({
      getWindow: () => null,
      requestQuit: vi.fn(),
      showWindow: vi.fn(),
      hideWindow: vi.fn(),
    })
    controller.sync()
    const tray = mocks.trays[0] as MockTrayInstance

    await controller.resolveImage()

    expect(mocks.getFileIcon).toHaveBeenCalledWith(process.execPath, { size: 'small' })
    expect(tray.setImage).toHaveBeenCalledWith(mocks.executableImage)
  })
})

describe('native floating assistant launcher', () => {
  let windows: FloatingWindowHarness[]

  function createFloatingWindow(options: Record<string, unknown>): FloatingWindowHarness {
    let position: [number, number] = [Number(options.x), Number(options.y)]
    const instance: FloatingWindowHarness = {
      options,
      callbacks: new Map<string, () => void>(),
      handlers: new Map<string, (...args: unknown[]) => unknown>(),
      open: () => ({ action: 'deny' }),
      destroyed: false,
      webContents: {
        setWindowOpenHandler(handler) {
          instance.open = handler
        },
        on(name, handler) {
          instance.handlers.set(name, handler)
        },
      },
      loadURL: vi.fn(async (_url: string) => {}),
      showInactive: vi.fn(),
      isDestroyed: () => instance.destroyed,
      getPosition: () => position,
      setBounds: vi.fn(({ x, y }: { x: number; y: number; width: number; height: number }) => {
        position = [x, y]
        instance.callbacks.get('move')?.()
      }),
      once(name, callback) {
        instance.callbacks.set(name, callback)
      },
      on(name, callback) {
        instance.callbacks.set(name, callback)
      },
      destroy() {
        instance.destroyed = true
        instance.callbacks.get('closed')?.()
      },
    }
    windows.push(instance)
    return instance
  }

  function mouse(type: 'mouseDown' | 'mouseMove' | 'mouseUp', globalX: number, globalY: number, button = 'left') {
    const preventDefault = vi.fn()
    windows[0].handlers.get('before-mouse-event')!({ preventDefault }, { type, globalX, globalY, button })
    return preventDefault
  }

  beforeEach(() => {
    windows = []
    mocks.createBrowserWindow = (options) => createFloatingWindow(options)
    mocks.buildMenuFromTemplate.mockReset().mockImplementation((template: unknown[]) => ({ template, popup: vi.fn() }))
  })

  it('opens one isolated desktop launcher and only routes its fixed link back to the workbench', () => {
    const openWorkbench = vi.fn()
    const disable = vi.fn()
    const controller = createFloatingAssistantController({ openWorkbench, disable, icon: () => null })
    controller.sync(false)
    expect(windows).toHaveLength(0)
    controller.sync(true)
    controller.sync(true)
    expect(windows).toHaveLength(1)
    const window = windows[0]
    expect(window.options).toMatchObject({
      alwaysOnTop: true,
      skipTaskbar: true,
      webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true },
    })
    expect(window.options.webPreferences).not.toHaveProperty('preload')
    expect(window.open({ url: 'https://untrusted.example/' })).toEqual({ action: 'deny' })
    expect(openWorkbench).not.toHaveBeenCalled()
    expect(window.open({ url: 'hbs-assistant://open' })).toEqual({ action: 'deny' })
    expect(openWorkbench).toHaveBeenCalledOnce()
    controller.sync(false)
    expect(window.destroyed).toBe(true)
    expect(disable).not.toHaveBeenCalled()
  })

  it('drags the icon from its grab point across displays without snapping or opening the workbench', () => {
    const openWorkbench = vi.fn()
    const controller = createFloatingAssistantController({ openWorkbench, disable: vi.fn(), icon: () => null, displayScale: () => 1.5 })
    controller.sync(true)
    const window = windows[0]
    const [x, y] = window.getPosition()
    expect(mouse('mouseDown', x + 30, y + 42)).toHaveBeenCalledOnce()
    mouse('mouseMove', x - 20, y - 58)
    expect(window.getPosition()).toEqual([x - 50, y - 100])
    mouse('mouseMove', -200.25, 350.25)
    expect(window.getPosition()).toEqual([-230, 308])
    expect(mouse('mouseUp', -210, 352)).toHaveBeenCalledOnce()
    expect(window.setBounds).toHaveBeenLastCalledWith({ x: -240, y: 310, width: 84, height: 84 })
    expect(openWorkbench).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('keeps a drag back to the start distinct from a slightly unsteady click', () => {
    const openWorkbench = vi.fn()
    const controller = createFloatingAssistantController({ openWorkbench, disable: vi.fn(), icon: () => null })
    controller.sync(true)
    const [x, y] = windows[0].getPosition()
    mouse('mouseDown', x + 28, y + 28)
    mouse('mouseMove', x + 40, y + 28)
    mouse('mouseUp', x + 28, y + 28)
    expect(openWorkbench).not.toHaveBeenCalled()
    mouse('mouseDown', x + 28, y + 28)
    mouse('mouseMove', x + 30, y + 27)
    mouse('mouseUp', x + 29, y + 28)
    expect(windows[0].getPosition()).toEqual([x, y])
    expect(openWorkbench).toHaveBeenCalledOnce()
    controller.dispose()
  })

  it('cancels a press on blur and leaves right clicks to the context menu', () => {
    const openWorkbench = vi.fn()
    const controller = createFloatingAssistantController({ openWorkbench, disable: vi.fn(), icon: () => null })
    controller.sync(true)
    const [x, y] = windows[0].getPosition()
    mouse('mouseDown', x + 28, y + 28)
    windows[0].callbacks.get('blur')?.()
    mouse('mouseMove', 60, 80)
    mouse('mouseUp', 60, 80)
    expect(mouse('mouseDown', x + 28, y + 28, 'right')).not.toHaveBeenCalled()
    expect(mouse('mouseUp', x + 28, y + 28, 'right')).not.toHaveBeenCalled()
    windows[0].handlers.get('context-menu')!()
    expect(mocks.buildMenuFromTemplate).toHaveBeenCalledOnce()
    expect(windows[0].getPosition()).toEqual([x, y])
    expect(openWorkbench).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('scales the launcher frame and contents together without changing the enabled preference', () => {
    let scale = 1.5
    const disable = vi.fn()
    const controller = createFloatingAssistantController({
      openWorkbench: vi.fn(),
      disable,
      icon: () => null,
      displayScale: () => scale,
    })
    controller.sync(true)
    expect(windows[0].options).toMatchObject({ width: 84, height: 84, webPreferences: { zoomFactor: 1.5 } })
    controller.refreshScale()
    expect(windows).toHaveLength(1)
    scale = 1
    controller.refreshScale()
    expect(windows[1].options).toMatchObject({ width: 56, height: 56, webPreferences: { zoomFactor: 1 } })
    expect(disable).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('persists an explicit launcher close while application shutdown leaves the preference intact', () => {
    const disable = vi.fn()
    const controller = createFloatingAssistantController({ openWorkbench: vi.fn(), disable, icon: () => null })
    controller.sync(true)
    windows[0].destroy()
    expect(disable).toHaveBeenCalledOnce()
    controller.sync(true)
    controller.dispose()
    expect(disable).toHaveBeenCalledOnce()
  })
})
