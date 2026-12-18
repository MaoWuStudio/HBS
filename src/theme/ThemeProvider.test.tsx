// SPDX-License-Identifier: MPL-2.0

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppearanceBootstrap, ThemePreset } from '@shared/app/productBootstrap'
import type { ExtensionsSnapshot, InstalledExtension } from '@shared/extensions/extensionContracts'
import { ExtensionRegistryProvider } from '@/features/extensions/ExtensionRegistry'
import { ThemeProvider, useTheme } from './ThemeProvider'

function extension(enabled = true): InstalledExtension {
  return {
    id: 'installed-forest',
    packageId: 'forest',
    name: 'Forest',
    version: '1.0.0',
    enabled,
    installedAt: '2026-09-07T00:00:00.000Z',
    source: 'local',
    contributes: {
      actions: [], settings: [], apps: [],
      themes: [{
        id: 'forest-night', label: 'Forest Night', baseTheme: 'dark',
        tokens: { '--app-bg': '#123456', '--accent': '#88bb99', '--forest-spacing': '12px' },
      }],
    },
    settings: {},
    bundledCapabilities: { skills: false, mcp: false },
  }
}

describe('ThemeProvider persisted preference and live appearance', () => {
  let root: Root
  let element: HTMLDivElement
  let current: ReturnType<typeof useTheme>
  let systemDark: boolean
  let extensionsChanged: ((snapshot: ExtensionsSnapshot) => void) | undefined
  const systemListeners = new Set<() => void>()
  const bootstrap = vi.fn<() => Promise<{ appearance: AppearanceBootstrap }>>()
  const update = vi.fn().mockResolvedValue(undefined)
  const list = vi.fn().mockResolvedValue({ ok: true, value: { extensions: [extension()] } })

  function Probe() {
    current = useTheme()
    return <output>{current.themePreset}:{current.resolvedThemePreset}</output>
  }

  async function mount() {
    await act(async () => root.render(
      <ExtensionRegistryProvider><ThemeProvider><Probe /></ThemeProvider></ExtensionRegistryProvider>,
    ))
  }

  async function setSystemDark(dark: boolean) {
    await act(async () => {
      systemDark = dark
      for (const listener of systemListeners) listener()
    })
  }

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
    systemDark = true
    systemListeners.clear()
    bootstrap.mockResolvedValue({ appearance: { themePreset: 'system', fontScale: 110 } })
    update.mockReset().mockResolvedValue(undefined)
    list.mockResolvedValue({ ok: true, value: { extensions: [extension()] } })
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({
        get matches() { return systemDark },
        addEventListener: (_name: string, listener: () => void) => systemListeners.add(listener),
        removeEventListener: (_name: string, listener: () => void) => systemListeners.delete(listener),
      })),
    })
    Object.defineProperty(window, 'workbench', {
      configurable: true,
      value: {
        getProductBootstrap: bootstrap,
        updateProductBootstrap: update,
        extensionsList: list,
        onExtensionsChanged: (listener: (snapshot: ExtensionsSnapshot) => void) => {
          extensionsChanged = listener
          return () => { extensionsChanged = undefined }
        },
      },
    })
    element = document.createElement('div')
    document.body.append(element)
    root = createRoot(element)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    element.remove()
    document.documentElement.removeAttribute('data-hbs-theme')
    document.documentElement.removeAttribute('data-theme-preset')
    document.documentElement.removeAttribute('style')
    expect(systemListeners.size).toBe(0)
    expect(extensionsChanged).toBeUndefined()
    vi.unstubAllGlobals()
  })

  it('follows OS changes without replacing the saved system preference', async () => {
    await mount()
    expect(element.textContent).toBe('system:dark')
    expect(document.documentElement.dataset.hbsTheme).toBe('dark')
    expect(document.documentElement.dataset.themePreset).toBe('dark')
    expect(document.documentElement.style.getPropertyValue('--ui-scale')).toBe('1')

    await setSystemDark(false)
    expect(element.textContent).toBe('system:light')
    expect(update).not.toHaveBeenCalled()

    await act(async () => current.setThemePreset('paper'))
    expect(update).toHaveBeenLastCalledWith({ appearance: { themePreset: 'paper', extensionTheme: null } })
    await setSystemDark(true)
    expect(element.textContent).toBe('paper:paper')
  })

  it('falls back when an extension is disabled and restores its saved theme when re-enabled', async () => {
    bootstrap.mockResolvedValue({ appearance: { themePreset: 'paper', fontScale: 100 } })
    await mount()
    await act(async () => current.setExtensionTheme({ extensionId: 'installed-forest', themeId: 'forest-night' }))
    expect(document.documentElement.dataset.hbsTheme).toBe('dark')
    expect(document.documentElement.style.getPropertyValue('--app-bg')).toBe('#123456')
    expect(current.activeExtensionTheme?.label).toBe('Forest Night')
    expect(update).toHaveBeenLastCalledWith({
      appearance: { extensionTheme: { extensionId: 'installed-forest', themeId: 'forest-night' } },
    })

    await act(async () => extensionsChanged?.({ extensions: [extension(false)] }))
    expect(document.documentElement.dataset.hbsTheme).toBe('paper')
    expect(document.documentElement.style.getPropertyValue('--app-bg')).toBe('')
    expect(document.documentElement.style.getPropertyValue('--forest-spacing')).toBe('')
    expect(current.extensionTheme?.themeId).toBe('forest-night')
    expect(update).toHaveBeenCalledTimes(1)

    await act(async () => extensionsChanged?.({ extensions: [extension()] }))
    expect(document.documentElement.style.getPropertyValue('--accent')).toBe('#88bb99')
    await act(async () => current.setThemePreset('eink'))
    expect(current.extensionTheme).toBeNull()
    expect(document.documentElement.dataset.hbsTheme).toBe('eink')
    expect(document.documentElement.style.getPropertyValue('--accent')).toBe('')
  })

  it('keeps a user selection when the initial bootstrap responds late', async () => {
    let resolveBootstrap!: (value: { appearance: AppearanceBootstrap }) => void
    bootstrap.mockReturnValue(new Promise((resolve) => { resolveBootstrap = resolve }))
    await mount()
    await act(async () => current.setThemePreset('paper'))
    await act(async () => resolveBootstrap({ appearance: { themePreset: 'dark', fontScale: 120 } }))
    expect(current.themePreset).toBe('paper')
    expect(current.fontScale).toBe(120)
  })

  it('does not roll a newer selection back when an earlier save fails', async () => {
    await mount()
    let rejectFirst!: (reason: Error) => void
    update.mockImplementationOnce(() => new Promise((_, reject) => { rejectFirst = reject }))
    let firstSave!: Promise<void>
    await act(async () => { firstSave = current.setThemePreset('paper') })
    await act(async () => current.setThemePreset('eink'))
    await act(async () => {
      rejectFirst(new Error('disk unavailable'))
      await firstSave
    })
    expect(current.themePreset).toBe('eink')
    await act(async () => current.setFontScale(115))
    expect(update).toHaveBeenLastCalledWith({ appearance: { fontScale: 115 } })
  })

  it.each(['light', 'dark', 'paper', 'eink'] as const)('loads the persisted %s preset', async (themePreset: ThemePreset) => {
    bootstrap.mockResolvedValue({ appearance: { themePreset, fontScale: 100 } })
    await mount()
    expect(document.documentElement.dataset.hbsTheme).toBe(themePreset)
  })

  it('applies leaf send-button and theme-scoped color overrides above extension themes and resets cleanly', async () => {
    bootstrap.mockResolvedValue({
      appearance: {
        themePreset: 'system',
        fontScale: 100,
        extensionTheme: { extensionId: 'installed-forest', themeId: 'forest-night' },
        colors: {
          composerSendFill: '#0F766E',
          workbenchBackground: { light: '#FAF6EE', dark: '#0B1220' },
          chatBubbleFill: { light: '#1E3A8A' },
        },
      },
    })
    await mount()
    expect(document.documentElement.dataset.hbsTheme).toBe('dark')
    expect(document.documentElement.style.getPropertyValue('--app-bg')).toBe('#0B1220')
    expect(document.documentElement.style.getPropertyValue('--accent')).toBe('#88bb99')
    expect(document.documentElement.style.getPropertyValue('--composer-send-bg')).toBe('#0F766E')
    expect(document.documentElement.style.getPropertyValue('--composer-send-contrast')).toBe('#FFFFFF')

    await act(async () => current.setThemePreset('light'))
    expect(document.documentElement.dataset.hbsTheme).toBe('light')
    expect(document.documentElement.style.getPropertyValue('--app-bg')).toBe('#FAF6EE')
    expect(document.documentElement.style.getPropertyValue('--bubble')).toBe('#1E3A8A')
    expect(document.documentElement.style.getPropertyValue('--bubble-text')).toBe('#FFFFFF')
    expect(document.documentElement.style.getPropertyValue('--accent')).toBe('')

    await act(async () => current.setAppearanceColor('accentPrimary', '#2563EB'))
    expect(document.documentElement.style.getPropertyValue('--accent')).toBe('#2563EB')
    expect(document.documentElement.style.getPropertyValue('--composer-send-bg')).toBe('#0F766E')

    await act(async () => current.resetAppearanceColors())
    expect(document.documentElement.style.getPropertyValue('--composer-send-bg')).toBe('')
    expect(document.documentElement.style.getPropertyValue('--app-bg')).toBe('')
    expect(document.documentElement.style.getPropertyValue('--bubble')).toBe('')
    expect(document.documentElement.style.getPropertyValue('--accent')).toBe('')
  })

  it('applies uiFontFamily with system fallbacks and previews foregroundText before committing', async () => {
    bootstrap.mockResolvedValue({
      appearance: {
        themePreset: 'light',
        fontScale: 100,
        uiFontFamily: 'Bahnschrift',
      },
    })
    await mount()
    expect(current.uiFontFamily).toBe('Bahnschrift')
    expect(document.documentElement.style.getPropertyValue('--font-family')).toContain('"Bahnschrift"')
    expect(document.documentElement.style.getPropertyValue('--font-family')).toContain("'PingFang SC'")

    await act(async () => current.previewAppearanceColor('foregroundText', '#1A1C1F'))
    expect(document.documentElement.style.getPropertyValue('--text-primary')).toBe('#1A1C1F')
    expect(update).not.toHaveBeenCalled()

    await act(async () => current.setAppearanceColor('foregroundText', '#1A1C1F'))
    expect(update).toHaveBeenLastCalledWith({ appearance: { colors: { foregroundText: '#1A1C1F' } } })

    await act(async () => current.setUiFontFamily(null))
    expect(current.uiFontFamily).toBeNull()
    expect(document.documentElement.style.getPropertyValue('--font-family')).toBe('')
    expect(update).toHaveBeenLastCalledWith({ appearance: { uiFontFamily: null } })
  })

  it('applies advanced Codex appearance preferences, separate mode themes, and contrast preview', async () => {
    bootstrap.mockResolvedValue({
      appearance: {
        themePreset: 'light',
        fontScale: 100,
        uiFontSize: 16,
        uiFontStyle: 'medium',
        contentFontFamily: 'Georgia',
        contentFontSize: 17,
        contentFontStyle: 'semibold',
        codeFontFamily: 'Cascadia Code',
        codeFontSize: 13,
        codeFontStyle: 'medium',
        reducedMotion: 'on',
        separateModeThemes: true,
        modeThemes: {
          light: { themePreset: 'paper', uiFontFamily: 'Georgia' },
          dark: { themePreset: 'dark', uiFontFamily: 'Bahnschrift' },
        },
        translucentSidebar: true,
        contrast: 80,
        smartPunctuation: true,
        fullWidthPage: true,
        diffMarkers: 'color',
        pointerCursor: false,
      },
    })
    await mount()
    const rootEl = document.documentElement
    expect(rootEl.dataset.hbsTheme).toBe('paper')
    expect(rootEl.dataset.hbsReducedMotion).toBe('reduce')
    expect(rootEl.dataset.hbsTranslucentSidebar).toBe('true')
    expect(rootEl.dataset.hbsFullWidth).toBe('true')
    expect(rootEl.dataset.hbsDiffMarkers).toBe('color')
    expect(rootEl.dataset.hbsPointerCursor).toBe('false')
    expect(rootEl.dataset.hbsSidebarSide).toBe('left')
    expect(rootEl.dataset.hbsDockSide).toBe('right')
    expect(rootEl.style.getPropertyValue('--hbs-ui-font-size')).toBe('16px')
    expect(rootEl.style.getPropertyValue('--hbs-ui-font-weight')).toBe('500')
    expect(rootEl.style.getPropertyValue('--hbs-content-font-family')).toContain('"Georgia"')
    expect(rootEl.style.getPropertyValue('--hbs-content-font-size')).toBe('17px')
    expect(rootEl.style.getPropertyValue('--hbs-code-font-size')).toBe('13px')
    expect(rootEl.style.getPropertyValue('--font-mono')).toContain('"Cascadia Code"')

    await act(async () => current.setThemePreset('dark'))
    expect(rootEl.dataset.hbsTheme).toBe('dark')
    expect(rootEl.style.getPropertyValue('--font-family')).toContain('"Bahnschrift"')

    update.mockClear()
    await act(async () => current.previewContrast(20))
    expect(current.contrast).toBe(20)
    expect(update).not.toHaveBeenCalled()

    await act(async () => current.updateAppearancePatch({ contrast: 20, diffMarkers: 'signs' }))
    expect(update).toHaveBeenLastCalledWith({ appearance: { contrast: 20, diffMarkers: 'signs' } })
  })

  it('applies plugin styles and shellLayout, reacts to runtime customization & plugin disable, and rescues both in safe mode', async () => {
    const customizerPlugin = (enabled = true, dockOverride: 'right' | 'bottom' | null = null): InstalledExtension => ({
      id: 'ext-customizer',
      packageId: 'local.workbench-customizer',
      name: 'Workbench Customizer',
      version: '0.1.0',
      enabled,
      installedAt: '2026-11-19T00:00:00.000Z',
      source: 'local',
      contributes: {
        actions: [],
        settings: [{ id: 'compact', label: 'Compact', type: 'boolean', default: true }],
        apps: [],
        themes: [],
        styles: [
          { id: 'base', path: 'styles/base.css' },
          { id: 'compact', path: 'styles/compact.css', enabledBySetting: 'compact' },
        ],
        shellLayout: {
          sidebarSide: 'right',
          dockSide: 'bottom',
        },
      },
      settings: { compact: true },
      resolvedStyles: {
        base: ':root { --radius-md: 12px; }',
        compact: '.bubble { padding: 14px; }',
      },
      shellCustomization: {
        css: '.dock { backdrop-filter: blur(8px); }',
        sidebarSide: null,
        dockSide: dockOverride,
        strippedImports: 0,
        updatedAt: '2026-11-19T01:00:00.000Z',
      },
      bundledCapabilities: { skills: false, mcp: false },
    })

    list.mockResolvedValue({ ok: true, value: { extensions: [extension(), customizerPlugin()] } })
    bootstrap.mockResolvedValue({
      appearance: {
        themePreset: 'light',
        fontScale: 100,
        customizationSafeMode: false,
      },
    })

    await mount()
    const injected = () => [...document.head.querySelectorAll<HTMLStyleElement>('style[data-hbs-extension-style]')]
    expect(document.documentElement.dataset.hbsCustomizationSafeMode).toBe('false')
    expect(document.documentElement.dataset.hbsSidebarSide).toBe('right')
    expect(document.documentElement.dataset.hbsDockSide).toBe('bottom')
    expect(current.sidebarSide).toBe('right')
    expect(current.dockSide).toBe('bottom')
    expect(injected().map((el) => el.dataset.hbsExtensionStyle)).toEqual([
      'ext-customizer:manifest:base',
      'ext-customizer:manifest:compact',
      'ext-customizer:runtime',
    ])
    expect(injected()[2]!.textContent).toBe('.dock { backdrop-filter: blur(8px); }')

    // Runtime shellCustomization update from plugin iframe bridge overrides declarative dockSide
    await act(async () => {
      extensionsChanged?.({ extensions: [extension(), customizerPlugin(true, 'right')] })
    })
    expect(current.sidebarSide).toBe('right')
    expect(current.dockSide).toBe('right')
    expect(document.documentElement.dataset.hbsDockSide).toBe('right')

    // Emergency safe mode skips all plugin styles and resets shell layout to Host defaults
    await act(async () => current.setCustomizationSafeMode(true))
    expect(document.documentElement.dataset.hbsCustomizationSafeMode).toBe('true')
    expect(injected()).toHaveLength(0)
    expect(current.sidebarSide).toBe('left')
    expect(current.dockSide).toBe('right')
    expect(update).toHaveBeenLastCalledWith({ appearance: { customizationSafeMode: true } })

    // Exiting safe mode restores active plugin customization
    await act(async () => current.setCustomizationSafeMode(false))
    expect(injected()).toHaveLength(3)
    expect(current.sidebarSide).toBe('right')

    // Disabling the plugin removes all of its styles and reverts shell layout
    await act(async () => {
      extensionsChanged?.({ extensions: [extension(), customizerPlugin(false, 'bottom')] })
    })
    expect(injected()).toHaveLength(0)
    expect(current.sidebarSide).toBe('left')
    expect(current.dockSide).toBe('right')
  })

  it('applies built-in Alabaster Mist and Charcoal Mist themes without requiring an installed extension', async () => {
    list.mockResolvedValue({ ok: true, value: { extensions: [] } })
    bootstrap.mockResolvedValue({
      appearance: {
        themePreset: 'light',
        fontScale: 100,
        extensionTheme: { extensionId: 'hbs.builtin-themes', themeId: 'alabaster-mist' },
      },
    })

    await mount()
    expect(current.resolvedThemePreset).toBe('light')
    expect(current.activeExtensionTheme?.label).toBe('素白晴岚')
    expect(document.documentElement.dataset.hbsTheme).toBe('light')
    expect(document.documentElement.style.getPropertyValue('--app-bg')).toBe('#F6F6F4')
    expect(document.documentElement.style.getPropertyValue('--sidebar-surface')).toBe('#FBFBF9')
    expect(document.documentElement.style.getPropertyValue('--surface-1')).toBe('#FCFCFC')
    expect(document.documentElement.style.getPropertyValue('--surface-2')).toBe('#F3F3F3')
    expect(document.documentElement.style.getPropertyValue('--accent')).toBe('#2E67C2')
    expect(document.documentElement.style.getPropertyValue('--bubble')).toBe('#F0F0F0')
    expect(document.documentElement.style.getPropertyValue('--composer-send-bg')).toBe('#1F1F1F')

    await act(async () => {
      await current.setExtensionTheme({ extensionId: 'hbs.builtin-themes', themeId: 'charcoal-mist' })
    })
    expect(current.resolvedThemePreset).toBe('dark')
    expect(current.activeExtensionTheme?.label).toBe('炭墨夜岚')
    expect(document.documentElement.dataset.hbsTheme).toBe('dark')
    expect(document.documentElement.style.getPropertyValue('--app-bg')).toBe('#151515')
    expect(document.documentElement.style.getPropertyValue('--accent')).toBe('#689BF2')
  })
})
