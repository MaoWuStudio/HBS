// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { detectHostEnvironment } from '../services/host/platform-environment'
import {
  formatHostStartupDiagnosticBanner,
  resolveHostAppBuildInfo,
} from './app-build-info'
import { createApplicationPlatform } from './application-platform'
import {
  APP_ICON_ASSET,
  APP_USER_MODEL_ID,
  applyWindowsWindowBrandDetails,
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
  fsOpen: vi.fn(),
  fsStat: vi.fn(),
}))

vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: mocks.execFileSync,
}))

vi.mock('node:fs/promises', () => ({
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
})
