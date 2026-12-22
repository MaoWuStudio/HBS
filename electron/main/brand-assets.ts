// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'fs'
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

export interface WindowsToastAppIdentityOptions {
  readonly isPackaged: boolean
  readonly platform?: NodeJS.Platform
  readonly appUserModelId: string
  readonly appDisplayName: string
  readonly iconSourcePath?: string | null
  readonly appStorageBaseDir?: string
  readonly runReg?: (args: readonly string[]) => Promise<{ exitCode: number; stdout: string; stderr: string }>
}

function defaultRunToastReg(
  args: readonly string[],
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const regExe = path.win32.join(
    process.env.SystemRoot?.trim() || 'C:\\Windows',
    'System32',
    'reg.exe',
  )
  return new Promise((resolve) => {
    execFile(
      regExe,
      [...args],
      { windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) => {
        const rawCode = error && typeof (error as { code?: unknown }).code === 'number'
          ? (error as { code: number }).code
          : error ? 1 : 0
        resolve({
          exitCode: rawCode,
          stdout: typeof stdout === 'string' ? stdout : '',
          stderr: typeof stderr === 'string' ? stderr : '',
        })
      },
    )
  })
}

function resolveUnpackedToastIconPath(options: WindowsToastAppIdentityOptions): string | null {
  const sourcePath = options.iconSourcePath?.trim()
  if (!sourcePath) return null
  if (!options.isPackaged) {
    return existsSync(sourcePath) ? sourcePath : null
  }
  const normalizedLower = sourcePath.toLowerCase()
  if (!normalizedLower.includes('.asar\\') && !normalizedLower.includes('.asar/')) {
    return existsSync(sourcePath) ? sourcePath : null
  }
  const storageRoot = options.appStorageBaseDir?.trim()
  if (!storageRoot) return null
  try {
    const sourceBytes = readFileSync(sourcePath)
    const targetDir = path.join(storageRoot, 'brand')
    const targetPath = path.join(targetDir, path.basename(sourcePath) || 'hongbaoshu-app-icon.png')
    const existingSize = existsSync(targetPath) ? statSync(targetPath).size : -1
    if (existingSize !== sourceBytes.byteLength) {
      mkdirSync(targetDir, { recursive: true })
      writeFileSync(targetPath, sourceBytes)
    }
    return targetPath
  } catch {
    return null
  }
}

/**
 * Registers per-user `HKCU\Software\Classes\AppUserModelId\<AUMID>` DisplayName and IconUri
 * so Windows Toast / Notification Center attributes notifications to "鸿宝书" instead of "Electron"
 * in both unpackaged development runs and portable / installed packaged builds.
 */
export async function ensureWindowsToastAppIdentity(
  options: WindowsToastAppIdentityOptions,
): Promise<boolean> {
  if ((options.platform ?? process.platform) !== 'win32') return false
  const appId = options.appUserModelId.trim()
  const displayName = options.appDisplayName.trim()
  if (!appId || !displayName) return false

  const iconUri = resolveUnpackedToastIconPath(options)
  const regKey = `HKCU\\Software\\Classes\\AppUserModelId\\${appId}`
  const runReg = options.runReg ?? defaultRunToastReg

  const [existingName, existingIcon] = await Promise.all([
    runReg(['query', regKey, '/v', 'DisplayName']),
    iconUri ? runReg(['query', regKey, '/v', 'IconUri']) : Promise.resolve({ exitCode: 0, stdout: '', stderr: '' }),
  ])
  if (
    existingName.exitCode === 0
    && existingName.stdout.includes(displayName)
    && (!iconUri || (existingIcon.exitCode === 0 && existingIcon.stdout.includes(iconUri)))
  ) {
    return true
  }

  const operations: (readonly string[])[] = [
    ['add', regKey, '/v', 'DisplayName', '/t', 'REG_SZ', '/d', displayName, '/f'],
    ...(iconUri ? [['add', regKey, '/v', 'IconUri', '/t', 'REG_SZ', '/d', iconUri, '/f'] as const] : []),
  ]
  let allSucceeded = true
  for (const args of operations) {
    const res = await runReg(args)
    if (res.exitCode !== 0) allSucceeded = false
  }
  return allSucceeded
}
