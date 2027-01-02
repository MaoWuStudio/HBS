// SPDX-License-Identifier: MPL-2.0
import { EventEmitter } from 'node:events'
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { detectHostEnvironment } from '../services/host/platform-environment'
import {
  formatHostStartupDiagnosticBanner,
  resolveHostAppBuildInfo,
} from './app-build-info'
import { createApplicationPlatform } from './application-platform'
import { bindLiveDesktop } from './live-desktop-bindings'
import {
  APP_ICON_ASSET,
  APP_USER_MODEL_ID,
  applyWindowsWindowBrandDetails,
  ensureWindowsToastAppIdentity,
  resolveAppUserModelId,
  resolveBrandAssetPath,
  resolveExistingBrandAssetPath,
  resolveWindowBrandAssetCandidates,
  WINDOWS_APP_ICON_ASSET,
} from './brand-assets'
import { applyMainAppearance } from './main-appearance'
import { fitMainWindow } from './main-window-bounds'
import { createWindowPlatform } from './window-platform'
import {
  ensureWindowsMarkdownOpenWithAssociation,
  formatWindowsMarkdownOpenCommand,
  HBS_MARKDOWN_FILE_EXTENSIONS,
  HBS_WINDOWS_MARKDOWN_PROG_ID,
} from './windows-markdown-file-association'

const mocks = vi.hoisted(() => ({
  execFileSync: vi.fn(),
  getSources: vi.fn<() => Promise<{ id: string }[]>>(),
  fsOpen: vi.fn(),
  fsStat: vi.fn(),
  ipcHandlers: new Map<string, (event: unknown, raw?: unknown) => unknown>(),
  islandWindows: [] as Array<{
    options: Record<string, unknown>
    visible: boolean
    loading: boolean
    destroyed: boolean
    contentProtected: boolean
    alwaysOnTop: [boolean, string?] | null
    bounds: { x: number; y: number; width: number; height: number } | null
    ignoreMouseEvents: boolean
    webContents: {
      send: ReturnType<typeof vi.fn>
      on: ReturnType<typeof vi.fn>
      once: ReturnType<typeof vi.fn>
      off: ReturnType<typeof vi.fn>
      isDestroyed: () => boolean
      isLoading: () => boolean
      setWindowOpenHandler: ReturnType<typeof vi.fn>
      mainFrame: { url: string }
      getURL: () => string
    }
    emitWebContents: (event: string) => void
    showInactive: ReturnType<typeof vi.fn>
    hide: ReturnType<typeof vi.fn>
    destroy: ReturnType<typeof vi.fn>
  }>,
  desktopService: {
    getState: vi.fn(() => ({ sessionId: null as string | null, rootSessionId: null as string | null })),
    subscribeState: vi.fn(() => () => {}),
    pause: vi.fn(async () => ({ snapshot: { status: 'paused' }, requiresContinuationTurn: false })),
    resume: vi.fn(async () => ({ snapshot: { status: 'running' }, requiresContinuationTurn: true })),
    stop: vi.fn(async () => ({ snapshot: { status: 'idle' }, requiresContinuationTurn: false })),
    interrupt: vi.fn(),
  },
}))

vi.mock('electron', async () => {
  const { createElectronMock } = await import('../test-support/electron-mock')
  class FakeBrowserWindow {
    options: Record<string, unknown>
    visible = false
    loading = true
    destroyed = false
    contentProtected = false
    alwaysOnTop: [boolean, string?] | null = null
    bounds: { x: number; y: number; width: number; height: number } | null = null
    ignoreMouseEvents = false
    #wcListeners = new Map<string, Array<() => void>>()
    #winListeners = new Map<string, Array<() => void>>()
    webContents = {
      send: vi.fn(),
      on: vi.fn((event: string, cb: () => void) => {
        const list = this.#wcListeners.get(event) ?? []
        list.push(cb)
        this.#wcListeners.set(event, list)
      }),
      once: vi.fn(),
      off: vi.fn(),
      isDestroyed: () => this.destroyed,
      isLoading: () => this.loading,
      setWindowOpenHandler: vi.fn(),
      mainFrame: { url: 'http://localhost:5173/#live-island' },
      getURL: () => 'http://localhost:5173/#live-island',
    }
    constructor(options: Record<string, unknown>) {
      this.options = options
      mocks.islandWindows.push(this)
    }
    emitWebContents(event: string) {
      for (const cb of this.#wcListeners.get(event) ?? []) cb()
    }
    setContentProtection(value: boolean) { this.contentProtected = value }
    setAlwaysOnTop(value: boolean, level?: string) { this.alwaysOnTop = [value, level] }
    setBounds(rect: { x: number; y: number; width: number; height: number }) { this.bounds = rect }
    setIgnoreMouseEvents(ignore: boolean) { this.ignoreMouseEvents = ignore }
    isDestroyed() { return this.destroyed }
    isVisible() { return this.visible }
    showInactive = vi.fn(() => { this.visible = true })
    hide = vi.fn(() => { this.visible = false })
    once(event: string, cb: () => void) {
      const list = this.#winListeners.get(event) ?? []
      list.push(cb)
      this.#winListeners.set(event, list)
    }
    loadURL = vi.fn(async () => undefined)
    destroy = vi.fn(() => {
      this.destroyed = true
      for (const cb of this.#winListeners.get('closed') ?? []) cb()
    })
  }
  return createElectronMock({
    BrowserWindow: FakeBrowserWindow,
    extra: { desktopCapturer: { getSources: mocks.getSources } },
    ipcMain: {
      handle: (channel: string, handler: (event: unknown, raw?: unknown) => unknown) => {
        mocks.ipcHandlers.set(channel, handler)
      },
      removeHandler: (channel: string) => { mocks.ipcHandlers.delete(channel) },
    },
    screen: {
      getPrimaryDisplay: () => ({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 40, width: 1920, height: 1040 },
      }),
      getDisplayMatching: ({ x }: { x: number }) => x < 0 ? {
        bounds: { x: -1440, y: 0, width: 1440, height: 900 },
        workArea: { x: -1360, y: 0, width: 1360, height: 900 },
      } : {
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 40, width: 1920, height: 1040 },
      },
      on: vi.fn(),
      off: vi.fn(),
    },
  }).electronMock
})

vi.mock('../services/computer-use/computer-use-service', () => ({
  getComputerUseService: () => mocks.desktopService,
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: mocks.execFileSync,
}))

vi.mock('node:fs/promises', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:fs/promises')>()),
  open: mocks.fsOpen,
  stat: mocks.fsStat,
}))

describe('application platform', () => {
  function desktop(platform: NodeJS.Platform) {
    return createApplicationPlatform(detectHostEnvironment('desktop', platform, 'x64', {}))
  }

  function appFixture() {
    return {
      configureWebAuthn: vi.fn(),
      disableHardwareAcceleration: vi.fn(),
      commandLine: {
        hasSwitch: vi.fn<(name: string) => boolean>().mockReturnValue(false),
        getSwitchValue: vi.fn().mockReturnValue('ExistingFeature'),
        appendSwitch: vi.fn(),
      },
    }
  }

  beforeEach(() => {
    mocks.execFileSync.mockReset()
  })

  it.each(['force_low_power_gpu', 'force_high_performance_gpu'])('respects an explicit --%s on Windows', (flag) => {
    const app = appFixture()
    app.commandLine.hasSwitch.mockImplementation(name => name === flag)
    desktop('win32').configureGraphics(app, { HBS_ENABLE_VULKAN: '1' })
    expect(app.disableHardwareAcceleration).not.toHaveBeenCalled()
    expect(app.commandLine.appendSwitch).not.toHaveBeenCalled()
  })

  it('prefers the high-performance Windows GPU while preserving the Vulkan and acceleration controls', () => {
    const app = appFixture()
    const platform = desktop('win32')
    platform.configureGraphics(app, {})
    expect(app.commandLine.appendSwitch.mock.calls).toEqual([
      ['force_high_performance_gpu'],
      ['disable-features', 'ExistingFeature,Vulkan'],
    ])
    expect(app.disableHardwareAcceleration).not.toHaveBeenCalled()
    app.commandLine.appendSwitch.mockClear()
    app.commandLine.getSwitchValue.mockReturnValue('Vulkan,ExistingFeature')
    platform.configureGraphics(app, { HBS_HIGH_PERFORMANCE_GPU: '0' })
    expect(app.commandLine.appendSwitch.mock.calls).toEqual([['force_low_power_gpu']])
    app.commandLine.appendSwitch.mockClear()
    platform.configureGraphics(app, { HBS_DISABLE_GPU: '1' })
    expect(app.commandLine.appendSwitch).not.toHaveBeenCalled()
    expect(app.disableHardwareAcceleration).toHaveBeenCalledOnce()
    expect(platform.quitOnLastWindowClosed).toBe(true)
  })

  it('applies the saved acceleration policy before startup and reports the environment override', () => {
    const app = appFixture()
    const platform = desktop('win32')
    expect(platform.configureGraphics(app, {}, false)).toBe(false)
    expect(app.disableHardwareAcceleration).toHaveBeenCalledOnce()
    expect(app.commandLine.appendSwitch).not.toHaveBeenCalled()
    expect(platform.configureGraphics(app, { HBS_DISABLE_GPU: '1' }, true)).toBe('disabled-by-environment')
    expect(app.disableHardwareAcceleration).toHaveBeenCalledTimes(2)
    expect(app.commandLine.appendSwitch).not.toHaveBeenCalled()
    expect(platform.configureGraphics(app, { HBS_HIGH_PERFORMANCE_GPU: '1', HBS_ENABLE_VULKAN: '1' }, true)).toBe(true)
    expect(app.commandLine.appendSwitch.mock.calls).toEqual([['force_high_performance_gpu']])
  })

  it('only resolves the Windows recovery profile for an absolute local installation directory', () => {
    const env = { LOCALAPPDATA: 'C:\\App Data' }
    expect(desktop('win32').trialProfilePath(true, env)).toBe('C:\\App Data\\HongBaoShu-Trial-Profile')
    expect(desktop('win32').trialProfilePath(false, env)).toBeUndefined()
    expect(desktop('win32').trialProfilePath(true, { LOCALAPPDATA: 'relative' })).toBeUndefined()
    expect(desktop('linux').trialProfilePath(true, env)).toBeUndefined()
  })

  it('does not use native Windows GPU options or Apple keychain tools in Linux', () => {
    const app = appFixture()
    const platform = desktop('linux')
    platform.configureGraphics(app, {})
    platform.configureWebAuthn(app)
    expect(app.commandLine.appendSwitch).not.toHaveBeenCalled()
    expect(app.disableHardwareAcceleration).not.toHaveBeenCalled()
    expect(mocks.execFileSync).not.toHaveBeenCalled()
    expect(platform.quitOnLastWindowClosed).toBe(true)
  })

  it('keeps macOS open after closing a window and selects an explicit WebAuthn group', () => {
    const app = appFixture()
    const platform = desktop('darwin')
    mocks.execFileSync.mockReturnValueOnce(Buffer.from('sample')).mockReturnValueOnce('["*.webauthn","team.hbs.webauthn"]')
    platform.configureWebAuthn(app)
    expect(app.configureWebAuthn).toHaveBeenCalledWith({ touchID: { keychainAccessGroup: 'team.hbs.webauthn' } })
    expect(platform.quitOnLastWindowClosed).toBe(false)
  })
})

describe('window display scale and background routing', () => {
  const env = { WSL_DISTRO_NAME: 'Ubuntu', XDG_RUNTIME_DIR: '/run/user/1000', DISPLAY: ':0', WAYLAND_DISPLAY: 'wayland-0' }
  const primary = { bounds: { x: 0, y: 0, width: 3840, height: 2160 }, scaleFactor: 1 }
  const other = { bounds: { ...primary.bounds, x: -3840 }, scaleFactor: 1 }

  function fixture(platform: NodeJS.Platform = 'linux', changes: NodeJS.ProcessEnv = {}, flags: Record<string, string> = {}) {
    const session = { ...env, ...changes }
    return createWindowPlatform(detectHostEnvironment('desktop', platform, 'x64', session), session, {
      hasSwitch: (name) => Object.hasOwn(flags, name),
      getSwitchValue: (name) => flags[name] ?? '',
    })
  }

  function layout(percent = 150, output = 1, client = output) {
    return `[12:45:00] disp_monitor_sanity_check_layout:---INPUT---
    rdpMonitor[0]: desktopScaleFactor:${percent}, deviceScaleFactor:140
    rdpMonitor[1]: desktopScaleFactor:125, deviceScaleFactor:100
    disp_monitor_validate_and_compute_layout:---OUTPUT---
    rdpMonitor[0]: weston x:0, y:0, width:3840, height:2160
    rdpMonitor[0]: desktopScaleFactor:0, deviceScaleFactor:140
    rdpMonitor[0]: scale:${output}, clientScale:${client.toFixed(2)}
    rdpMonitor[1]: weston x:-3840, y:0, width:3840, height:2160
    rdpMonitor[1]: scale:1, clientScale:1.00
`
  }

  function file(text: string) {
    const bytes = Buffer.from(text)
    return {
      stat: async () => ({ isFile: () => true, size: bytes.length }),
      read: async (buffer: Buffer, offset: number, length: number, position: number) => ({
        bytesRead: bytes.copy(buffer, offset, position, position + length),
      }),
      close: vi.fn(),
    }
  }

  beforeEach(() => {
    mocks.fsStat.mockReset().mockResolvedValue({ dev: 1, ino: 2, isSocket: () => true })
    mocks.fsOpen.mockReset().mockResolvedValue(file(layout()))
  })

  it('resolves the latest Windows fractional scale per output and refreshes after a display change', async () => {
    const scale = fixture()
    const log = file(layout(175) + layout(150) + 'other window activity\n'.repeat(1600))
    mocks.fsOpen.mockResolvedValueOnce(log).mockResolvedValueOnce(file(layout(175)))
    await scale.refreshDisplays()
    expect(log.close).toHaveBeenCalledOnce()
    expect(scale.scaleForDisplay(primary)).toBe(1.5)
    expect(scale.scaleForDisplay(other)).toBe(1.25)
    expect(scale.scaleForDisplay({ ...primary, scaleFactor: 1.5 })).toBe(1)
    expect(scale.scaleForDisplay({ ...primary, bounds: { ...primary.bounds, width: 2560 } })).toBe(1)
    await scale.refreshDisplays()
    expect(scale.scaleForDisplay(primary)).toBe(1.75)
  })

  it.each([
    [100, 1, 1, 1],
    [200, 2, 2, 1],
    [250, 2, 2, 1.25],
    [150, 1, 1.5, 1],
    [150, 2, 2, 1],
    [0, 1, 1, 1],
    [999, 1, 1, 1],
  ])('avoids double scaling Windows %i with output %i and client %f', async (percent, output, client, expected) => {
    const scale = fixture()
    mocks.fsOpen.mockResolvedValueOnce(file(layout(percent, output, client)))
    await scale.refreshDisplays()
    expect(scale.scaleForDisplay({ ...primary, scaleFactor: output })).toBe(expected)
  })

  it('continues hiding windows on native sessions and independent displays', async () => {
    for (const scale of [
      fixture('win32'),
      fixture('darwin'),
      fixture('linux', { WSL_DISTRO_NAME: '' }),
      fixture('linux', { DISPLAY: ':99' }),
      fixture('linux', { XDG_SESSION_TYPE: 'x11' }),
      fixture('linux', {}, { 'ozone-platform': 'x11' }),
    ]) {
      await scale.refreshDisplays()
      expect(scale.scaleForDisplay(primary)).toBe(1)
      const window = { hide: vi.fn(), minimize: vi.fn() }
      expect(scale.sendToBackground(window)).toBe('hidden')
      expect(window.hide).toHaveBeenCalledOnce()
      expect(window.minimize).not.toHaveBeenCalled()
    }
    expect(mocks.fsStat).not.toHaveBeenCalled()
    mocks.fsStat.mockResolvedValueOnce({ dev: 1, ino: 3, isSocket: () => true })
    const nested = fixture()
    await nested.refreshDisplays()
    expect(nested.sendToBackground({ hide: vi.fn(), minimize: vi.fn() })).toBe('hidden')
    expect(mocks.fsOpen).not.toHaveBeenCalled()
  })

  it('minimizes the WSLg peer even with explicit zoom or no monitor log', async () => {
    mocks.fsOpen.mockRejectedValue(new Error('missing'))
    for (const platform of [
      fixture('linux', { GDK_SCALE: '2' }),
      fixture('linux', {}, { 'force-device-scale-factor': '1.25' }),
      fixture(),
    ]) {
      await platform.refreshDisplays()
      expect(platform.scaleForDisplay(primary)).toBe(1)
      const window = { hide: vi.fn(), minimize: vi.fn() }
      expect(platform.sendToBackground(window)).toBe('minimized')
      expect(window.minimize).toHaveBeenCalledOnce()
      expect(window.hide).not.toHaveBeenCalled()
    }
    expect(mocks.fsOpen).toHaveBeenCalledOnce()
  })

  it('does not reuse a stale or incomplete layout when WSLg metadata disappears', async () => {
    const scale = fixture()
    await scale.refreshDisplays()
    expect(scale.scaleForDisplay(primary)).toBe(1.5)
    mocks.fsOpen.mockResolvedValueOnce(file(layout() + 'disp_monitor_sanity_check_layout:---INPUT---\n'))
    await scale.refreshDisplays()
    expect(scale.scaleForDisplay(primary)).toBe(1)
    mocks.fsOpen.mockRejectedValueOnce(new Error('missing'))
    await scale.refreshDisplays()
    expect(scale.scaleForDisplay(primary)).toBe(1)
  })
})

describe('main window work area', () => {
  it.each([[1366, 720], [1093, 566], [910, 464], [768, 490], [1280, 672], [1920, 1032], [2560, 1392]])(
    'keeps the frame and minimum size inside %i × %i logical pixels',
    (width, height) => {
      const area = { x: -width, y: 32, width, height }
      const result = fitMainWindow(area)
      expect(result.width).toBe(Math.min(width, 1280))
      expect(result.height).toBe(Math.min(height, 800))
      expect(result.minWidth).toBeLessThanOrEqual(result.width)
      expect(result.minHeight).toBeLessThanOrEqual(result.height)
      expect(result.x).toBeGreaterThanOrEqual(area.x)
      expect(result.y).toBeGreaterThanOrEqual(area.y)
      expect(result.x + result.width).toBeLessThanOrEqual(0)
      expect(result.y + result.height).toBeLessThanOrEqual(area.y + height)
    },
  )

  it('resizes the native frame once for a missing display scale, including across monitors', () => {
    const area = { x: 0, y: 0, width: 3840, height: 2160 }
    const initial = fitMainWindow(area, undefined, 1.5)
    expect(initial).toMatchObject({ width: 1920, height: 1200, minWidth: 1350, minHeight: 900 })
    expect(fitMainWindow(area, initial, 1.5)).toEqual(initial)
    const moved = fitMainWindow({ ...area, x: -3840 }, initial, 1.25, 1.5)
    expect(moved).toMatchObject({ x: -1600, width: 1600, height: 1000 })
    expect(fitMainWindow({ ...area, width: 1280, height: 720 }, initial, 1.5))
      .toMatchObject({ x: 0, y: 0, width: 1280, height: 720, minWidth: 1280, minHeight: 720 })
  })

  it('recovers offscreen bounds after unplugging a display and preserves an already visible window', () => {
    const area = { x: 0, y: 0, width: 1280, height: 672 }
    expect(fitMainWindow(area, { x: -1920, y: -100, width: 1400, height: 940 })).toMatchObject(area)
    const visible = { x: 50, y: 20, width: 1024, height: 640 }
    expect(fitMainWindow(area, visible)).toMatchObject(visible)
  })
})

describe('Main appearance geometry', () => {
  it('combines an omitted system scale with manual zoom without persisting or compounding it', () => {
    let zoom = 1
    const contents = {
      isDestroyed: () => false,
      getZoomFactor: () => zoom,
      setZoomFactor: vi.fn((factor: number) => { zoom = factor }),
    }
    const appearance = { themePreset: 'light' as const, fontScale: 110 }
    applyMainAppearance(contents, appearance, 1.5)
    applyMainAppearance(contents, appearance, 1.5)
    expect(contents.setZoomFactor).toHaveBeenCalledExactlyOnceWith(1.65)
    applyMainAppearance(contents, appearance, 1)
    expect(zoom).toBe(1.1)
    expect(appearance.fontScale).toBe(110)
  })

  it('applies persisted UI scale as native page zoom and keeps repeated snapshots stable', () => {
    let zoom = 1
    const contents = {
      isDestroyed: () => false,
      getZoomFactor: () => zoom,
      setZoomFactor: vi.fn((factor: number) => { zoom = factor }),
    }
    applyMainAppearance(contents, { themePreset: 'light', fontScale: 110 })
    applyMainAppearance(contents, { themePreset: 'dark', fontScale: 110 })
    expect(contents.setZoomFactor).toHaveBeenCalledExactlyOnceWith(1.1)
    applyMainAppearance(contents, { themePreset: 'dark', fontScale: 100 })
    expect(zoom).toBe(1)
  })
})

describe('app-build-info', () => {
  it('prefers explicit environment overrides over build-time constants', () => {
    const info = resolveHostAppBuildInfo({
      version: '0.2.0',
      env: {
        HBS_BUILD_DATE: '2026-11-20',
        HBS_BUILD_COMMIT: 'A1B2C3D4E5F6',
      },
      injectedBuildDate: '2026-10-01',
      injectedCommit: '1111111',
    })

    expect(info).toEqual({
      version: '0.2.0',
      buildDate: '2026-11-20',
      commit: 'a1b2c3d',
    })
  })

  it('falls back to build-time injected metadata and omits absent fields cleanly', () => {
    expect(resolveHostAppBuildInfo({
      version: 'v0.1.0',
      env: {},
      injectedBuildDate: '2026-11-20',
      injectedCommit: '9f8e7d6',
    })).toEqual({
      version: '0.1.0',
      buildDate: '2026-11-20',
      commit: '9f8e7d6',
    })

    expect(resolveHostAppBuildInfo({
      version: '0.1.0',
      env: {},
      injectedBuildDate: '',
      injectedCommit: '',
    })).toEqual({
      version: '0.1.0',
    })
  })

  it('formats the startup diagnostic log header with version, date, and short commit', () => {
    const banner = formatHostStartupDiagnosticBanner(
      { version: '0.2.0', buildDate: '2026-11-20', commit: 'a1b2c3d' },
      { isPackaged: true, platform: 'win32', arch: 'x64' },
    )
    expect(banner).toBe('[Main] HBS v0.2.0 (2026-11-20 · a1b2c3d) ready (packaged=true, platform=win32-x64)')
    expect(formatHostStartupDiagnosticBanner(
      { version: '0.2.0', buildDate: '2026-11-20', commit: 'a1b2c3d' },
      { isPackaged: false, platform: 'win32', arch: 'x64' },
    )).toBe('[Main] HBS dev (2026-11-20 · a1b2c3d) ready (packaged=false, platform=win32-x64)')
  })
})

describe('brand assets', () => {
  it('resolves packaged and development AppUserModelId values', () => {
    expect(resolveAppUserModelId(true)).toBe(APP_USER_MODEL_ID)
    expect(resolveAppUserModelId(false)).toBe(`${APP_USER_MODEL_ID}.dev`)
  })

  it('prefers ICO with PNG fallback on Windows and PNG elsewhere', () => {
    expect(resolveWindowBrandAssetCandidates('win32')).toEqual([
      WINDOWS_APP_ICON_ASSET,
      APP_ICON_ASSET,
    ])
    expect(resolveWindowBrandAssetCandidates('darwin')).toEqual([APP_ICON_ASSET])
    expect(resolveWindowBrandAssetCandidates('linux')).toEqual([APP_ICON_ASSET])
  })

  it('falls back to repository root public assets in unpackaged runs when appPath points to dist-electron', () => {
    const repoRoot = path.join('F:', 'SampleProject')
    const distElectron = path.join(repoRoot, 'dist-electron')
    const expected = resolveBrandAssetPath(repoRoot, false, WINDOWS_APP_ICON_ASSET)

    expect(resolveExistingBrandAssetPath({
      appPath: distElectron,
      fallbackAppPath: repoRoot,
      isPackaged: false,
      assetRelativePath: WINDOWS_APP_ICON_ASSET,
      exists: (candidate) => candidate === expected,
    })).toBe(expected)

    expect(resolveExistingBrandAssetPath({
      appPath: path.join('C:', 'Apps', 'HBS', 'resources', 'app.asar'),
      fallbackAppPath: repoRoot,
      isPackaged: true,
      assetRelativePath: WINDOWS_APP_ICON_ASSET,
      exists: (candidate) => candidate === expected,
    })).toBeNull()
  })

  it('writes Windows relaunch icon before AppUserModelId and uses exe icon when packaged', () => {
    const setAppDetails = vi.fn()
    const repoRoot = path.join('F:', 'SampleProject')
    const devIco = resolveBrandAssetPath(repoRoot, false, WINDOWS_APP_ICON_ASSET)

    expect(applyWindowsWindowBrandDetails({ setAppDetails }, {
      appId: `${APP_USER_MODEL_ID}.dev`,
      appPath: path.join(repoRoot, 'dist-electron'),
      fallbackAppPath: repoRoot,
      execPath: 'F:\\SampleProject\\node_modules\\electron\\dist\\electron.exe',
      isPackaged: false,
      displayName: '鸿宝书',
      relaunchCommand: '"F:\\SampleProject\\node_modules\\electron\\dist\\electron.exe" "F:\\SampleProject"',
      platform: 'win32',
      exists: (candidate) => candidate === devIco,
    })).toBe(true)

    expect(setAppDetails).toHaveBeenCalledTimes(2)
    expect(setAppDetails).toHaveBeenNthCalledWith(1, {
      appIconPath: devIco,
      appIconIndex: 0,
      relaunchCommand: '"F:\\SampleProject\\node_modules\\electron\\dist\\electron.exe" "F:\\SampleProject"',
      relaunchDisplayName: '鸿宝书',
    })
    expect(setAppDetails).toHaveBeenNthCalledWith(2, {
      appId: `${APP_USER_MODEL_ID}.dev`,
    })

    setAppDetails.mockClear()
    const packagedExe = 'C:\\Program Files\\鸿宝书\\鸿宝书.exe'
    expect(applyWindowsWindowBrandDetails({ setAppDetails }, {
      appId: APP_USER_MODEL_ID,
      appPath: 'C:\\Program Files\\鸿宝书\\resources\\app.asar',
      execPath: packagedExe,
      isPackaged: true,
      displayName: '鸿宝书',
      relaunchCommand: `"${packagedExe}"`,
      platform: 'win32',
    })).toBe(true)

    expect(setAppDetails).toHaveBeenNthCalledWith(1, {
      appIconPath: packagedExe,
      appIconIndex: 0,
      relaunchCommand: `"${packagedExe}"`,
      relaunchDisplayName: '鸿宝书',
    })
    expect(setAppDetails).toHaveBeenNthCalledWith(2, {
      appId: APP_USER_MODEL_ID,
    })
  })

  it('skips Windows AppDetails on non-Windows platforms', () => {
    const setAppDetails = vi.fn()
    expect(applyWindowsWindowBrandDetails({ setAppDetails }, {
      appId: APP_USER_MODEL_ID,
      appPath: '/app',
      execPath: '/app/hbs',
      isPackaged: true,
      displayName: '鸿宝书',
      relaunchCommand: '/app/hbs',
      platform: 'darwin',
    })).toBe(false)
    expect(setAppDetails).not.toHaveBeenCalled()
  })
})

describe('ensureWindowsMarkdownOpenWithAssociation', () => {
  it('skips registry writes when unpackaged or on non-Windows platforms', async () => {
    const runReg = vi.fn()
    expect(await ensureWindowsMarkdownOpenWithAssociation({
      isPackaged: false,
      platform: 'win32',
      execPath: 'C:\\Program Files\\鸿宝书\\鸿宝书.exe',
      appUserModelId: 'com.hongbaoshu.workbench',
      appDisplayName: '鸿宝书',
      runReg,
    })).toBe(false)
    expect(await ensureWindowsMarkdownOpenWithAssociation({
      isPackaged: true,
      platform: 'darwin',
      execPath: '/Applications/鸿宝书.app/Contents/MacOS/鸿宝书',
      appUserModelId: 'com.hongbaoshu.workbench',
      appDisplayName: '鸿宝书',
      runReg,
    })).toBe(false)
    expect(runReg).not.toHaveBeenCalled()
  })

  it('short-circuits on warm startup when ProgID command and .md OpenWithProgids already match', async () => {
    const execPath = 'C:\\Program Files\\鸿宝书\\鸿宝书.exe'
    const runReg = vi.fn(async (args: readonly string[]) => {
      if (args[0] === 'query') {
        return {
          exitCode: 0,
          stdout: `    (Default)    REG_SZ    ${formatWindowsMarkdownOpenCommand(execPath)}\r\n`,
          stderr: '',
        }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    })

    expect(await ensureWindowsMarkdownOpenWithAssociation({
      isPackaged: true,
      platform: 'win32',
      execPath,
      appUserModelId: 'com.hongbaoshu.workbench',
      appDisplayName: '鸿宝书',
      runReg,
    })).toBe(true)
    expect(runReg).toHaveBeenCalledTimes(2)
  })

  it('registers HongBaoShu.Markdown and OpenWithProgids without overwriting .md default handler', async () => {
    const execPath = 'D:\\Apps\\鸿宝书\\鸿宝书.exe'
    const calls: string[][] = []
    const runReg = vi.fn(async (args: readonly string[]) => {
      calls.push([...args])
      if (args[0] === 'query') {
        return { exitCode: 1, stdout: '', stderr: 'ERROR: Unable to find registry key' }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    })

    expect(await ensureWindowsMarkdownOpenWithAssociation({
      isPackaged: true,
      platform: 'win32',
      execPath,
      appUserModelId: 'com.hongbaoshu.workbench',
      appDisplayName: '鸿宝书',
      runReg,
    })).toBe(true)

    const addCalls = calls.filter((entry) => entry[0] === 'add')
    expect(addCalls).toContainEqual([
      'add',
      `HKCU\\Software\\Classes\\${HBS_WINDOWS_MARKDOWN_PROG_ID}\\shell\\open\\command`,
      '/ve',
      '/t',
      'REG_SZ',
      '/d',
      '"D:\\Apps\\鸿宝书\\鸿宝书.exe" -- "%1"',
      '/f',
    ])
    for (const ext of HBS_MARKDOWN_FILE_EXTENSIONS) {
      expect(addCalls).toContainEqual([
        'add',
        `HKCU\\Software\\Classes\\${ext}\\OpenWithProgids`,
        '/v',
        HBS_WINDOWS_MARKDOWN_PROG_ID,
        '/t',
        'REG_SZ',
        '/d',
        '',
        '/f',
      ])
      // Must never clobber HKCU\Software\Classes\.md (Default)
      expect(addCalls.some((entry) => entry[1] === `HKCU\\Software\\Classes\\${ext}` && entry.includes('/ve'))).toBe(false)
    }
  })

  it('registers Windows Toast AppUserModelId DisplayName and IconUri and skips redundant writes', async () => {
    const iconPath = path.resolve('public/brand/hongbaoshu-app-icon.png')
    const calls: string[][] = []
    let registered = false
    const runReg = vi.fn(async (args: readonly string[]) => {
      calls.push([...args])
      if (args[0] === 'query') {
        if (!registered) return { exitCode: 1, stdout: '', stderr: 'not found' }
        const val = args[3] === 'DisplayName' ? '鸿宝书' : iconPath
        return { exitCode: 0, stdout: `    ${args[3]}    REG_SZ    ${val}\r\n`, stderr: '' }
      }
      registered = true
      return { exitCode: 0, stdout: '', stderr: '' }
    })

    expect(await ensureWindowsToastAppIdentity({
      isPackaged: false,
      platform: 'win32',
      appUserModelId: 'com.hongbaoshu.workbench.dev',
      appDisplayName: '鸿宝书',
      iconSourcePath: iconPath,
      runReg,
    })).toBe(true)

    const addCalls = calls.filter((entry) => entry[0] === 'add')
    expect(addCalls).toContainEqual([
      'add',
      'HKCU\\Software\\Classes\\AppUserModelId\\com.hongbaoshu.workbench.dev',
      '/v',
      'DisplayName',
      '/t',
      'REG_SZ',
      '/d',
      '鸿宝书',
      '/f',
    ])
    expect(addCalls).toContainEqual([
      'add',
      'HKCU\\Software\\Classes\\AppUserModelId\\com.hongbaoshu.workbench.dev',
      '/v',
      'IconUri',
      '/t',
      'REG_SZ',
      '/d',
      iconPath,
      '/f',
    ])

    calls.length = 0
    expect(await ensureWindowsToastAppIdentity({
      isPackaged: false,
      platform: 'win32',
      appUserModelId: 'com.hongbaoshu.workbench.dev',
      appDisplayName: '鸿宝书',
      iconSourcePath: iconPath,
      runReg,
    })).toBe(true)
    expect(calls.filter((entry) => entry[0] === 'add')).toEqual([])
  })

  it('binds desktop controls independently of the island and rejects commands from retired bindings', async () => {
    const { livePerception } = await import('../services/voice/live-perception-coordinator')
    const desktop = mocks.desktopService
    const send = vi.fn()
    const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } } as unknown as Electron.BrowserWindow
    const main = () => win
    desktop.getState.mockReturnValue({ sessionId: 'child', rootSessionId: 'parent' })
    desktop.resume.mockClear()
    const first = bindLiveDesktop(main, vi.fn())
    const current = bindLiveDesktop(main, vi.fn())
    try {
      first.dispose()
      const request = { type: 'resume-desktop', sessionId: 'child' }
      expect(await first.control(request)).toBe(false)
      expect(await current.control(request)).toBe(true)
      expect(desktop.resume).toHaveBeenCalledExactlyOnceWith('child')
      expect(send).toHaveBeenCalledExactlyOnceWith(expect.any(String), { type: 'continue-desktop-session', sessionId: 'parent' })
      expect(await livePerception.replacePausedDesktop?.('child')).toBe(true)
      expect(send).toHaveBeenCalledOnce()
      const pending = current.control(request)
      current.dispose()
      expect(await pending).toBe(false)
      expect(send).toHaveBeenCalledOnce()
    } finally {
      current.dispose()
      current.dispose()
      desktop.getState.mockReset()
    }
    expect(livePerception.controlDesktop).toBeUndefined()
    expect(livePerception.onRelease).toBeUndefined()
    expect(livePerception.windowPreparation.prepareWindow).toBeUndefined()
  })

  it.each(['hangup', 'open-route'] as const)('routes %s to the plugin owning the active call', async type => {
    const { livePerception: live } = await import('../services/voice/live-perception-coordinator')
    const bindings = bindLiveDesktop(() => null, vi.fn())
    const owner = { sessionId: 'plugin', rootSessionId: 'plugin', actorKind: 'plugin' as const, actorLabel: 'plugin' }
    const stop = vi.fn(async (id: string, _reason: string) => { live.end(id); return true })
    const { callId } = await live.start(owner, true, async id => ({ ok: true, callId: id }), stop)
    if (!callId) throw new Error('call not started')
    try {
      const command = (id: string) => type === 'hangup' ? { type, callId: id } : { type, route: '/settings', hangupCallId: id }
      await bindings.control(command('stale'))
      expect(stop).not.toHaveBeenCalled()
      expect(await bindings.control(command(callId))).toBe(true)
      expect(stop).toHaveBeenCalledExactlyOnceWith(callId, 'user_hangup')
      expect(live.activeCall).toBeNull()
    } finally { live.end(callId); bindings.dispose() }
  })

  it.each(['stop-video', 'open-video-picker'] as const)('revokes the current automatic source before forwarding %s', async type => {
    const { armVoiceVideo, takeVoiceVideo } = await import('../ipc/runtime/live-video-grant')
    const { livePerception: live } = await import('../services/voice/live-perception-coordinator')
    const send = vi.fn()
    const win = { isDestroyed: () => false, webContents: { isDestroyed: () => false, send } } as unknown as Electron.BrowserWindow
    const bindings = bindLiveDesktop(() => win, vi.fn())
    const owner = { sessionId: 'island', rootSessionId: 'island', actorKind: 'chat' as const, actorLabel: 'test' }
    const { callId } = await live.start(owner, true, async id => ({ ok: true, callId: id }), async () => true)
    if (!callId) throw new Error('call not started')
    try {
      const issue = () => armVoiceVideo(win.webContents, callId, { action: 'share_screen' })
      const first = issue()
      expect(await bindings.control({ type, callId: 'stale' })).toBe(false)
      expect(takeVoiceVideo(win.webContents, callId, first)).toBeDefined()
      const second = issue()
      const observed = vi.fn()
      send.mockImplementation(() => observed(takeVoiceVideo(win.webContents, callId, second)))
      expect(await bindings.control({ type, callId })).toBe(true)
      expect(observed).toHaveBeenCalled()
      expect(observed.mock.calls.every(([activation]) => activation === undefined)).toBe(true)
    } finally { live.end(callId); bindings.dispose() }
  })

  it('retires pending audio-window choices on mute, replacement, regrant, reload and binding disposal', async () => {
    const { bindLiveMediaWindow } = await import('../ipc/runtime/live-video-grant')
    const { livePerception: live } = await import('../services/voice/live-perception-coordinator')
    const audio = await import('../services/voice/live-share-audio')
    const capture = vi.spyOn(audio, 'bindLiveShareAudio').mockReturnValue(() => {})
    const contents = Object.assign(new EventEmitter(), { isDestroyed: () => false, send: vi.fn() })
    const win = { isDestroyed: () => false, webContents: contents } as unknown as Electron.BrowserWindow
    bindLiveMediaWindow(win.webContents, vi.fn())
    const bindings = bindLiveDesktop(() => win, vi.fn())
    const owner = { sessionId: 'screen', rootSessionId: 'screen', actorKind: 'chat' as const, actorLabel: 'chat' }
    const { callId } = await live.start(owner, true, async id => ({ ok: true, callId: id }), async () => true)
    if (!callId) throw new Error('call not started')
    const share = () => {
      live.authorizeSource(callId, { sourceKind: 'screen', monitorId: 'monitor:primary' })
      expect(live.tap({ callId, frame: { sourceKind: 'screen', width: 1, height: 1, capturedAt: 10,
        mimeType: 'image/jpeg', data: '/9j/' } })).toBe(true)
    }
    const choose = async (windowId = 'hwnd:0x2a') => {
      let finish!: () => void
      const enumerating = new Promise<void>(started => {
        mocks.getSources.mockImplementationOnce(() => new Promise(resolve => {
          finish = () => resolve([{ id: 'window:42:0' }, { id: 'window:43:0' }])
          started()
        }))
      })
      const result = bindings.control({ type: 'set-share-audio', callId, enabled: live.activeCall?.shareAudioEnabled, windowId })
      await enumerating
      return () => { finish(); return result }
    }
    const toggle = () => bindings.control({ type: 'toggle-share-audio', callId })
    try {
      share()
      expect(await toggle()).toBe(true)
      const muted = await choose()
      expect(await toggle()).toBe(true)
      expect(await muted()).toBe(false)
      expect(live.activeCall?.shareAudioEnabled).toBe(false)

      const first = await choose()
      const last = await choose('hwnd:0x2b')
      expect(await first()).toBe(false)
      expect(await last()).toBe(true)
      expect(live.activeCall?.shareAudioWindowId).toBe('hwnd:0x2b')
      const cleared = await choose()
      expect(await bindings.control({ type: 'set-share-audio', callId, enabled: false, windowId: null })).toBe(true)
      expect(await cleared()).toBe(false)

      const regranted = await choose()
      share()
      expect(await regranted()).toBe(false)
      const stopped = await choose()
      expect(await bindings.control({ type: 'stop-video', callId })).toBe(true)
      expect(await stopped()).toBe(false)
      const reloaded = await choose()
      contents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false })
      expect(await reloaded()).toBe(false)
      const disposed = await choose()
      bindings.dispose()
      expect(await disposed()).toBe(false)
      expect(live.activeCall?.shareAudioWindowId).toBeUndefined()
    } finally {
      live.end(callId)
      bindings.dispose()
      contents.emit('destroyed')
      capture.mockRestore()
      mocks.getSources.mockReset()
    }
  })

  it('registers Live Dynamic Island with content protection, workArea top-center layout, did-finish-load reveal, preview, and command forwarding', async ({ onTestFinished }) => {
    mocks.ipcHandlers.clear()
    mocks.islandWindows.length = 0
    mocks.desktopService.resume.mockClear()
    const { registerLiveIsland } = await import('./live-dynamic-island')
    const { livePerception } = await import('../services/voice/live-perception-coordinator')
    const { LIVE_ISLAND_IPC } = await import('@shared/live/liveIslandState')
    const { WORKBENCH_NOTIFICATION_OPEN_CHANNEL } = await import('@shared/contracts/workbenchNotifications')

    const mainFrame = { url: 'http://localhost:5173/' }
    let focused = true, minimized = false, left = 0
    const mainWin = Object.assign(new EventEmitter(), {
      getBounds: () => ({ x: left, y: 60, width: 1200, height: 800 }),
      getNormalBounds: () => ({ x: left, y: 60, width: 1200, height: 800 }),
      isVisible: () => true,
      isFocused: () => focused,
      isMinimized: () => minimized,
      isDestroyed: () => false,
      webContents: {
        isDestroyed: () => false,
        send: vi.fn(),
        mainFrame,
        getURL: () => 'http://localhost:5173/',
      },
    })
    const focus = vi.fn()
    // Exercise the real grant and cancellation path without recording host audio.
    const audio = await import('../services/voice/live-share-audio')
    const bindAudio = audio.bindLiveShareAudio
    const capture = vi.fn(async (_target: unknown, _signal: AbortSignal) => {})
    const binding = vi.spyOn(audio, 'bindLiveShareAudio').mockImplementation((live, send) => bindAudio(live, send, capture))
    onTestFinished(() => { binding.mockRestore() })
    const bindings = bindLiveDesktop(() => mainWin as unknown as Electron.BrowserWindow, focus)
    onTestFinished(() => { bindings.dispose(); mocks.desktopService.getState.mockReset() })
    registerLiveIsland(
      () => mainWin as unknown as Electron.BrowserWindow,
      { kind: 'development-origin', origin: 'http://localhost:5173' },
      bindings.control,
    )

    const owner = { sessionId: 'chief', rootSessionId: 'chief', actorKind: 'secretary' as const, actorLabel: '秘书' }
    const started = await livePerception.start(
      owner,
      true,
      async callId => ({ ok: true, callId, provider: 'openai', channelId: 'openai', model: 'gpt-live-1.2', voice: 'marin', inputSampleRate: 24_000, outputSampleRate: 24_000 }),
      async () => true,
    )
    expect(started.ok).toBe(true)
    const callId = started.callId!

    expect(mocks.islandWindows).toHaveLength(0)
    focused = false
    mainWin.emit('blur')
    expect(mocks.islandWindows).toHaveLength(1)
    const islandWin = mocks.islandWindows[0]!
    expect(islandWin.contentProtected).toBe(true)
    expect(islandWin.alwaysOnTop).toEqual([true, 'screen-saver'])
    // The 316 × 40 pill and its outer insets scale together at 125%.
    expect(islandWin.bounds).toEqual({ x: 750, y: 46, width: 420, height: 70 })
    // Window stays hidden while loading, then reveals cleanly on did-finish-load.
    expect(islandWin.showInactive).not.toHaveBeenCalled()
    islandWin.loading = false
    islandWin.emitWebContents('did-finish-load')
    expect(islandWin.showInactive).toHaveBeenCalledTimes(1)

    expect(mainWin.webContents.send).toHaveBeenLastCalledWith(LIVE_ISLAND_IPC.changed, expect.objectContaining({ hostVisible: true }))
    livePerception.showScreenReply(callId, '这里是画布')
    const reply = mocks.islandWindows[1]!
    expect(reply.contentProtected).toBe(true)
    expect(reply.options.focusable).toBe(false)
    expect(reply.ignoreMouseEvents).toBe(true)
    expect(reply.visible).toBe(false)
    reply.emitWebContents('did-finish-load')
    expect(reply.visible).toBe(true)
    expect(reply.bounds!.y).toBeGreaterThan(islandWin.bounds!.height)
    expect(reply.webContents.send).toHaveBeenLastCalledWith(LIVE_ISLAND_IPC.changed,
      expect.objectContaining({ call: expect.objectContaining({ screenReply: '这里是画布' }) }))
    left = -1350
    mainWin.emit('move')
    expect(reply.bounds!.x).toBeLessThan(0)
    expect(islandWin.bounds).toEqual({ x: -848, y: 8, width: 336, height: 56 })
    expect(islandWin.webContents.send).toHaveBeenLastCalledWith(LIVE_ISLAND_IPC.changed,
      expect.objectContaining({ islandArea: { width: 1360, height: 892 } }))
    left = 0
    mainWin.emit('move')
    expect(islandWin.bounds).toEqual({ x: 750, y: 46, width: 420, height: 70 })
    focused = true
    mainWin.emit('focus')
    expect(islandWin.visible).toBe(false)
    expect(reply.visible).toBe(false)
    livePerception.showScreenReply(callId, '')
    expect(mainWin.webContents.send).toHaveBeenLastCalledWith(LIVE_ISLAND_IPC.changed, expect.objectContaining({ hostVisible: false }))
    const pinned = { sender: islandWin.webContents, senderFrame: islandWin.webContents.mainFrame }
    await mocks.ipcHandlers.get(LIVE_ISLAND_IPC.bounds)?.(pinned, { width: 2400, height: 2000 })
    expect(islandWin.bounds).toEqual({ x: 0, y: 46, width: 1920, height: 1034 })
    await mocks.ipcHandlers.get(LIVE_ISLAND_IPC.bounds)?.(pinned, { width: 350, height: 45 })
    expect(islandWin.visible).toBe(false)
    minimized = true
    mainWin.emit('minimize')
    expect(islandWin.visible).toBe(true)
    minimized = false
    mainWin.emit('restore')
    expect(islandWin.visible).toBe(false)
    focused = false
    mainWin.emit('blur')
    expect(islandWin.visible).toBe(true)

    // Preview IPC serves active tapped frame.
    livePerception.authorizeSource(callId, { sourceKind: 'screen', monitorId: 'monitor:primary', title: '主显示器' })
    expect(livePerception.tap({
      callId,
      frame: { sourceKind: 'screen', width: 1280, height: 720, capturedAt: 100, mimeType: 'image/jpeg', data: '/9j/4AAQ' },
    })).toBe(true)
    const trustedEvent = { sender: islandWin.webContents, senderFrame: islandWin.webContents.mainFrame }
    const preview = await mocks.ipcHandlers.get(LIVE_ISLAND_IPC.preview)?.(trustedEvent)
    expect(preview).toMatchObject({ sourceKind: 'screen', title: '主显示器', mimeType: 'image/jpeg', data: '/9j/4AAQ' })

    const controlHandler = mocks.ipcHandlers.get(LIVE_ISLAND_IPC.control)!
    const tab = { sourceKind: 'tab' as const, tabId: 'build' }
    const watch = livePerception.beginWatch(owner, tab, '等候画面变化', null, false, undefined, true)
    if (!watch.ok) throw new Error('watch not acquired')
    const { watchId } = watch.projection
    livePerception.watchFrame(watchId, { ...tab, width: 1, height: 1, capturedAt: 101, mimeType: 'image/jpeg', data: '/9j/' })
    expect(await controlHandler(trustedEvent, { type: 'stop-watch', watchId: 'stale' })).toBe(false)
    expect(livePerception.pendingObservation(owner.sessionId, watchId)?.frame).toBeDefined()
    const { executeLiveWatch } = await import('../services/voice/live-watch')
    const read = () => executeLiveWatch(owner.sessionId, {
      action: 'read', watch_id: watchId, wait: true, include_frame: true,
    }, undefined, async () => {})
    const pending = expect(read()).rejects.toThrow('live_watch_result_unavailable')
    expect(await controlHandler(trustedEvent, { type: 'stop-watch', watchId })).toBe(true)
    await pending
    await expect(read()).rejects.toThrow('live_watch_result_unavailable')
    expect(watch.signal.aborted).toBe(true)
    expect(await watch.result).not.toHaveProperty('frame')
    expect(livePerception.snapshot().call?.callId).toBe(callId)

    // stop-video forwards to main window without hanging up.
    expect(await controlHandler(trustedEvent, { type: 'set-share-audio', callId, enabled: 'true' })).toBe(false)
    expect(await controlHandler(trustedEvent, { type: 'toggle-share-audio', callId: 'wrong' })).toBe(false)
    expect(livePerception.snapshot().call?.shareAudioEnabled).toBe(false)
    expect(capture).not.toHaveBeenCalled()
    expect(await controlHandler(trustedEvent, { type: 'toggle-share-audio', callId })).toBe(true)
    expect(livePerception.snapshot().call?.shareAudioEnabled).toBe(true)
    expect(capture).toHaveBeenCalledOnce()
    expect(capture.mock.calls[0]![0]).toEqual({ audio: 'system_exclude_hbs' })
    expect(await controlHandler(trustedEvent, { type: 'set-share-audio', callId, enabled: false })).toBe(true)
    expect(livePerception.snapshot().call?.shareAudioEnabled).toBe(false)
    expect(capture.mock.calls[0]![1].aborted).toBe(true)
    expect(await controlHandler(trustedEvent, { type: 'stop-video', callId })).toBe(true)
    expect(mainWin.webContents.send).toHaveBeenCalledWith(LIVE_ISLAND_IPC.command, { type: 'stop-video', callId })

    // resume-desktop forwards continue-desktop-session when requiresContinuationTurn is true.
    mocks.desktopService.getState.mockReturnValue({ sessionId: 'child', rootSessionId: 'chief' })
    livePerception.setDesktop({
      revision: 2,
      supported: true,
      pluginReady: true,
      status: 'paused',
      targetScope: 'desktop',
      sessionId: 'child',
      rootSessionId: 'chief',
      turnId: 't1',
      controllerLabel: '秘书',
      targetWindowId: 'monitor:primary',
      targetWindowTitle: '主显示器',
      activeToolName: 'act',
      activeStepTitle: '暂停中',
      stepCount: 1,
      updatedAt: 200,
      lastError: null,
    })
    expect(await controlHandler(trustedEvent, { type: 'resume-desktop', sessionId: 'chief' })).toBe(false)
    expect(await livePerception.handoffDesktop(callId, 'chief', 'resume')).toBe(true)
    expect(await controlHandler(trustedEvent, { type: 'resume-desktop', sessionId: 'child' })).toBe(true)
    expect(mocks.desktopService.resume).toHaveBeenCalledWith('child')
    expect(mainWin.webContents.send).toHaveBeenCalledWith(LIVE_ISLAND_IPC.command, {
      type: 'continue-desktop-session',
      sessionId: 'chief',
    })

    // open-video-picker focuses main window, opens owner session, and forwards picker command.
    livePerception.event({ type: 'video_available', callId, available: false })
    focus.mockClear()
    expect(await controlHandler(trustedEvent, { type: 'open-video-picker', callId })).toBe(false)
    expect(focus).not.toHaveBeenCalled()
    expect(mainWin.webContents.send).not.toHaveBeenCalledWith(LIVE_ISLAND_IPC.command, { type: 'open-video-picker', callId })
    livePerception.event({ type: 'video_available', callId, available: true })
    expect(await controlHandler(trustedEvent, { type: 'open-video-picker', callId })).toBe(true)
    expect(focus).toHaveBeenCalled()
    expect(mainWin.webContents.send).toHaveBeenCalledWith(WORKBENCH_NOTIFICATION_OPEN_CHANNEL, {
      sessionId: 'chief',
      pluginId: undefined,
      appId: undefined,
    })
    expect(mainWin.webContents.send).toHaveBeenCalledWith(LIVE_ISLAND_IPC.command, { type: 'open-video-picker', callId })

    // open-route hangs up failed/specified call and navigates.
    expect(await controlHandler(trustedEvent, { type: 'open-route', route: '/agent?section=models', hangupCallId: callId })).toBe(true)
    expect(mainWin.webContents.send).toHaveBeenCalledWith(LIVE_ISLAND_IPC.command, { type: 'open-route', route: '/agent?section=models' })

    livePerception.setDesktop({
      revision: 3,
      supported: true,
      pluginReady: true,
      status: 'idle',
      sessionId: null,
      rootSessionId: null,
      turnId: null,
      controllerLabel: null,
      targetWindowId: null,
      targetWindowTitle: null,
      activeToolName: null,
      activeStepTitle: null,
      stepCount: 0,
      updatedAt: 300,
      lastError: null,
    })
    expect(islandWin.hide).toHaveBeenCalled()
    livePerception.end(callId)
    expect(reply.destroy).toHaveBeenCalled()
  })
})
