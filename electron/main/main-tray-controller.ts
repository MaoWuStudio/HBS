// SPDX-License-Identifier: MPL-2.0
import { app, Menu, nativeImage, Tray } from 'electron'
import { existsSync, readFileSync } from 'fs'
import {
  createTranslator,
  detectAppLocale,
  ensureLocaleMessagesLoaded,
  isAppLocale,
  isLocaleMessagesLoaded,
  type AppLocale,
} from '@shared/i18n/core'
import { APP_ICON_ASSET, TRAY_ICON_ASSET, WINDOWS_APP_ICON_ASSET, resolveBrandAssetPath } from './brand-assets'
import type { WindowBehaviorBootstrap } from '@shared/app/productBootstrap'
import { loadLocalePreference, loadMainWindowPreferences } from '../services/config/config-store'

interface MainTrayWindow {
  isVisible(): boolean
}

export interface MainTrayController {
  destroy(): void
  refreshMenu(): void
  resolveImage(): Promise<void>
  sync(): void
}

const FALLBACK_TRAY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAYAAAAf8/9hAAAAIUlEQVR4nGPYEKLPQAmmSDO6Af9JxKMGjBowXA0YmNwIAHCFwoAVkiGcAAAAAElFTkSuQmCC'

export function createMainTrayController(options: Readonly<{
  getWindow: () => MainTrayWindow | null
  requestQuit: () => void
  showWindow: () => void
  hideWindow: () => void
}>): MainTrayController {
  let tray: Tray | null = null
  let trayIcon = loadBrandTrayImage() ?? createFallbackTrayImage()

  function resolveEffectiveLocale(): AppLocale {
    try {
      const preference = loadLocalePreference()
      if (isAppLocale(preference)) return preference
    } catch {
      // Fall back to OS locale if config is temporarily unreadable.
    }
    return detectAppLocale(app.getPreferredSystemLanguages?.() ?? app.getLocale())
  }

  function getTranslator() {
    const locale = resolveEffectiveLocale()
    if (!isLocaleMessagesLoaded(locale)) {
      void ensureLocaleMessagesLoaded(locale).then(() => {
        if (!tray) return
        const latestT = createTranslator(resolveEffectiveLocale())
        tray.setToolTip(latestT('common.appName'))
        tray.setContextMenu(buildMenu(loadMainWindowPreferences().windowBehavior))
      }).catch(() => {})
    }
    return createTranslator(locale)
  }

  function buildMenu(windowBehavior: WindowBehaviorBootstrap) {
    const t = getTranslator()
    const window = options.getWindow()

    return Menu.buildFromTemplate([
      {
        label: t('tray.openMainWindow'),
        click: options.showWindow,
      },
      {
        label: window?.isVisible() ? t('tray.hideMainWindow') : t('tray.hidden'),
        enabled: Boolean(window?.isVisible()),
        click: options.hideWindow,
      },
      { type: 'separator' },
      {
        label: windowBehavior.closeAction === 'hide' ? t('tray.closeModeHide') : t('tray.closeModeQuit'),
        enabled: false,
      },
      {
        label: t('tray.quitApp'),
        click: options.requestQuit,
      },
    ])
  }

  function ensure(windowBehavior: WindowBehaviorBootstrap) {
    const t = getTranslator()
    if (!tray) {
      tray = new Tray(trayIcon)
      tray.on('click', options.showWindow)
      tray.on('double-click', options.showWindow)
    }

    tray.setToolTip(t('common.appName'))
    tray.setContextMenu(buildMenu(windowBehavior))
  }

  function destroy() {
    if (!tray) return
    tray.destroy()
    tray = null
  }

  return Object.freeze({
    destroy,
    refreshMenu() {
      if (!tray) return
      const t = getTranslator()
      tray.setToolTip(t('common.appName'))
      tray.setContextMenu(buildMenu(loadMainWindowPreferences().windowBehavior))
    },
    async resolveImage() {
      const brandTrayIcon = loadBrandTrayImage()
      if (brandTrayIcon) {
        trayIcon = brandTrayIcon
        tray?.setImage(trayIcon)
        return
      }

      try {
        const fileIcon = await app.getFileIcon(process.execPath, { size: 'small' })
        if (!fileIcon.isEmpty()) {
          trayIcon = formatTrayNativeImage(fileIcon)
          tray?.setImage(trayIcon)
        }
      } catch (error) {
        console.warn('[Main] tray icon fallback failed:', error)
      }
    },
    sync() {
      const { windowBehavior } = loadMainWindowPreferences()
      ensure(windowBehavior)
    },
  })
}

function formatTrayNativeImage(rawImage: Electron.NativeImage): Electron.NativeImage {
  const scaled1x = rawImage.resize({ width: 16, height: 16 })
  if (typeof scaled1x.addRepresentation === 'function' && typeof rawImage.toPNG === 'function') {
    const scaled2x = rawImage.resize({ width: 32, height: 32 })
    scaled1x.addRepresentation({ scaleFactor: 2, width: 32, height: 32, buffer: scaled2x.toPNG() })
  }
  return scaled1x
}

function createFallbackTrayImage() {
  return nativeImage
    .createFromDataURL(FALLBACK_TRAY_PNG_DATA_URL)
    .resize({ width: 16, height: 16 })
}

function loadBrandTrayImage(): Electron.NativeImage | null {
  const appPath = app.getAppPath()
  const candidates = [TRAY_ICON_ASSET, WINDOWS_APP_ICON_ASSET, APP_ICON_ASSET].filter(Boolean)
  for (const relativeAsset of candidates) {
    const assetPath = resolveBrandAssetPath(appPath, app.isPackaged, relativeAsset)
    if (!existsSync(assetPath)) continue

    try {
      const image = typeof nativeImage.createFromBuffer === 'function'
        ? nativeImage.createFromBuffer(readFileSync(assetPath))
        : nativeImage.createFromPath(assetPath)
      if (!image.isEmpty()) {
        return formatTrayNativeImage(image)
      }
    } catch {
      // Try next candidate if reading inside archive or decoding fails.
    }
  }
  return null
}
