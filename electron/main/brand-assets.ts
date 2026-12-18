// SPDX-License-Identifier: MPL-2.0
import { existsSync } from 'fs'
import path from 'path'

export const APP_ICON_ASSET = 'brand/hongbaoshu-app-icon.png'
export const WINDOWS_APP_ICON_ASSET = 'icon.ico'
export const TRAY_ICON_ASSET = 'brand/hongbaoshu-tray-icon.png'
export const APP_USER_MODEL_ID = 'com.hongbaoshu.workbench'

export function resolveAppUserModelId(isPackaged: boolean): string {
  // Development runs through Electron's executable and needs its own Shell identity.
  return isPackaged ? APP_USER_MODEL_ID : `${APP_USER_MODEL_ID}.dev`
}

export function resolveBrandAssetPath(
  appPath: string,
  isPackaged: boolean,
  assetRelativePath: string,
): string {
  const assetRoot = path.join(appPath, isPackaged ? 'dist' : 'public')
  return path.join(assetRoot, ...assetRelativePath.split('/'))
}

export function resolveWindowBrandAssetCandidates(platform: NodeJS.Platform): readonly string[] {
  return platform === 'win32'
    ? [WINDOWS_APP_ICON_ASSET, APP_ICON_ASSET]
    : [APP_ICON_ASSET]
}

export function resolveExistingBrandAssetPath(options: Readonly<{
  appPath: string
  fallbackAppPath?: string
  isPackaged: boolean
  assetRelativePath: string
  exists?: (filePath: string) => boolean
}>): string | null {
  const checkExists = options.exists ?? existsSync
  const primaryPath = resolveBrandAssetPath(
    options.appPath,
    options.isPackaged,
    options.assetRelativePath,
  )
  if (checkExists(primaryPath)) return primaryPath

  if (!options.isPackaged && options.fallbackAppPath) {
    const fallbackPath = resolveBrandAssetPath(
      options.fallbackAppPath,
      false,
      options.assetRelativePath,
    )
    if (fallbackPath !== primaryPath && checkExists(fallbackPath)) {
      return fallbackPath
    }
  }

  return null
}

export interface WindowsAppDetailsTarget {
  setAppDetails?: (options: Electron.AppDetailsOptions) => void
}

export function applyWindowsWindowBrandDetails(
  window: WindowsAppDetailsTarget,
  options: Readonly<{
    appId: string
    appPath: string
    fallbackAppPath?: string
    execPath: string
    isPackaged: boolean
    displayName: string
    relaunchCommand: string
    platform?: NodeJS.Platform
    exists?: (filePath: string) => boolean
  }>,
): boolean {
  if ((options.platform ?? process.platform) !== 'win32') return false
  if (typeof window.setAppDetails !== 'function') return false

  // Windows Shell cannot read assets inside app.asar. The packaged executable
  // embeds the same ICO through electron-builder's win.icon configuration.
  const appIconPath = options.isPackaged
    ? options.execPath
    : resolveExistingBrandAssetPath({
      appPath: options.appPath,
      fallbackAppPath: options.fallbackAppPath,
      isPackaged: false,
      assetRelativePath: WINDOWS_APP_ICON_ASSET,
      exists: options.exists,
    }) ?? resolveBrandAssetPath(options.appPath, false, WINDOWS_APP_ICON_ASSET)

  window.setAppDetails({
    appIconPath,
    appIconIndex: 0,
    relaunchCommand: options.relaunchCommand,
    relaunchDisplayName: options.displayName,
  })
  // Windows refreshes the taskbar when the window AppUserModelId is assigned.
  // Electron writes it first in a combined call, before the icon is available.
  window.setAppDetails({ appId: options.appId })
  return true
}
