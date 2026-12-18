// SPDX-License-Identifier: MPL-2.0
import { app } from 'electron'
import fs from 'node:fs/promises'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  type BigIntStats,
} from 'fs'
import path from 'path'

type ElectronAppStorageHost = Readonly<{
  getPath?: (name: string) => string
  getAppPath?: () => string
}>

function canonicalAbsolutePath(value: unknown, label: string): string {
  if (
    typeof value !== 'string'
    || value.length === 0
    || value.trim() !== value
    || /[\u0000-\u001f\u007f]/.test(value)
    || !path.isAbsolute(value)
  ) {
    throw new Error(`HongBaoShu ${label} is not an absolute Host path.`)
  }
  return path.resolve(value)
}

function sameOrContains(parent: string, child: string): boolean {
  const relative = path.relative(parent, child)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

function sameHostPath(left: string, right: string) {
  if (left === right) return true
  const normalize = (value: string) => {
    const normalized = path.normalize(value).replace(/[\\/]+$/g, '')
    return process.platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized
  }
  return normalize(left) === normalize(right)
}

export function isDangerousAppStorageBaseDir(baseDir: string): boolean {
  const normalized = path.resolve(baseDir).replace(/[\\/]+$/g, '')
  const root = path.parse(normalized).root.replace(/[\\/]+$/g, '')
  return normalized.toLowerCase() === root.toLowerCase()
}

function assertSafeAppStorageBaseDir(baseDir: string, appPath: string) {
  if (isDangerousAppStorageBaseDir(baseDir)) {
    throw new Error(`Refusing to use filesystem root as HongBaoShu app storage base: ${baseDir}`)
  }
  if (sameOrContains(appPath, baseDir) || sameOrContains(baseDir, appPath)) {
    throw new Error('Refusing to overlap HongBaoShu app storage with the application code tree.')
  }
}

function requireCanonicalDirectory(directoryPath: string, label: string, existingStats?: BigIntStats): string {
  let stats
  let canonicalPath
  try {
    stats = existingStats ?? lstatSync(directoryPath, { bigint: true })
    canonicalPath = realpathSync.native(directoryPath)
  } catch (error) {
    throw new Error(`HongBaoShu ${label} is unavailable.`, { cause: error })
  }
  return validateCanonicalDirectory(directoryPath, label, stats, canonicalPath)
}

function validateCanonicalDirectory(
  directoryPath: string,
  label: string,
  stats: BigIntStats,
  canonicalPath: string,
): string {
  if (
    !stats.isDirectory()
    || stats.isSymbolicLink()
    || stats.dev <= 0n
    || stats.ino <= 0n
    || stats.nlink <= 0n
    || !sameHostPath(canonicalPath, directoryPath)
  ) {
    throw new Error(`HongBaoShu ${label} must be a canonical non-link directory.`)
  }
  return canonicalPath
}

function resolveCanonicalAppCodeRoot(appPath: string): string {
  let stats
  let canonicalAppPath
  try {
    stats = lstatSync(appPath, { bigint: true })
    canonicalAppPath = realpathSync.native(appPath)
  } catch (error) {
    throw new Error('HongBaoShu application path is unavailable.', { cause: error })
  }
  validateAppPath(appPath, stats, canonicalAppPath)
  return stats.isDirectory()
    ? validateCanonicalDirectory(appPath, 'application code root', stats, canonicalAppPath)
    : requireCanonicalDirectory(path.dirname(appPath), 'application code root')
}

function validateAppPath(appPath: string, stats: BigIntStats, canonicalAppPath: string): void {
  if (
    stats.isSymbolicLink()
    || (!stats.isDirectory() && !stats.isFile())
    || !sameHostPath(canonicalAppPath, appPath)
  ) {
    throw new Error('HongBaoShu application path must be canonical and non-link.')
  }
}

function ensureCanonicalUserDataDirectory(userDataPath: string): string {
  let stats: BigIntStats | undefined
  try {
    stats = lstatSync(userDataPath, { bigint: true, throwIfNoEntry: false })
  } catch (error) {
    throw new Error('HongBaoShu userData directory is unavailable.', { cause: error })
  }
  if (stats) return requireCanonicalDirectory(userDataPath, 'userData directory', stats)

  let existingParent = path.dirname(userDataPath)
  while (!existsSync(existingParent)) {
    const parent = path.dirname(existingParent)
    if (parent === existingParent) throw new Error('HongBaoShu userData parent directory is unavailable.')
    existingParent = parent
  }
  requireCanonicalDirectory(existingParent, 'userData parent directory')
  try {
    mkdirSync(userDataPath, { recursive: true })
  } catch (error) {
    throw new Error('HongBaoShu userData directory could not be initialized.', { cause: error })
  }
  return requireCanonicalDirectory(userDataPath, 'userData directory')
}

/**
 * Resolves the only production base for Main-owned configuration, database and
 * permission authority. Development and packaged builds intentionally share
 * Electron's Host-owned userData boundary; the source tree and process cwd are
 * never storage fallbacks.
 */
function readHostStoragePaths() {
  const electronApp = (app ?? {}) as unknown as ElectronAppStorageHost
  if (typeof electronApp.getPath !== 'function' || typeof electronApp.getAppPath !== 'function') {
    throw new Error('HongBaoShu app-owned storage is unavailable outside an Electron Main runtime.')
  }

  let userDataPath: unknown
  let appPath: unknown
  try {
    userDataPath = electronApp.getPath('userData')
    appPath = electronApp.getAppPath()
  } catch (error) {
    throw new Error('HongBaoShu app-owned storage paths are unavailable.', { cause: error })
  }

  return {
    normalizedUserDataPath: canonicalAbsolutePath(userDataPath, 'userData path'),
    normalizedAppPath: canonicalAbsolutePath(appPath, 'application path'),
  }
}

export function resolveAppStorageBaseDir(): string {
  const { normalizedUserDataPath, normalizedAppPath } = readHostStoragePaths()
  const canonicalAppCodeRoot = resolveCanonicalAppCodeRoot(normalizedAppPath)
  assertSafeAppStorageBaseDir(normalizedUserDataPath, canonicalAppCodeRoot)
  const canonicalUserDataPath = ensureCanonicalUserDataDirectory(normalizedUserDataPath)
  if (canonicalUserDataPath !== normalizedUserDataPath) assertSafeAppStorageBaseDir(canonicalUserDataPath, canonicalAppCodeRoot)
  return canonicalUserDataPath
}

/** Use the same Host paths and identity checks without blocking the Main event loop on metadata I/O. */
export async function resolveAppStorageBaseDirAsync(): Promise<string> {
  const { normalizedUserDataPath, normalizedAppPath } = readHostStoragePaths()
  const inspect = (directory: string) => Promise.all([fs.lstat(directory, { bigint: true }), fs.realpath(directory)])
  const [appStat, canonicalApp] = await inspect(normalizedAppPath)
  validateAppPath(normalizedAppPath, appStat, canonicalApp)
  const parent = path.dirname(normalizedAppPath)
  const codeRoot = appStat.isDirectory()
    ? validateCanonicalDirectory(normalizedAppPath, 'application code root', appStat, canonicalApp)
    : validateCanonicalDirectory(parent, 'application code root', ...await inspect(parent))
  assertSafeAppStorageBaseDir(normalizedUserDataPath, codeRoot)
  let identity: [BigIntStats, string]
  try {
    identity = await inspect(normalizedUserDataPath)
  } catch (error) {
    // The existing initializer owns missing-directory creation and parent validation.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return resolveAppStorageBaseDir()
    throw error
  }
  const userRoot = validateCanonicalDirectory(normalizedUserDataPath, 'userData directory', ...identity)
  if (userRoot !== normalizedUserDataPath) assertSafeAppStorageBaseDir(userRoot, codeRoot)
  return userRoot
}
