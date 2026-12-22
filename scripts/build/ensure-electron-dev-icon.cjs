// SPDX-License-Identifier: MPL-2.0
const { spawnSync } = require('node:child_process')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const repoRoot = path.resolve(__dirname, '../..')
const STAMP_FILENAME = '.hbs-dev-icon-stamp.json'
const DEFAULT_PRODUCT_NAME = '鸿宝书'
const LOCKED_ERROR_CODES = new Set(['EBUSY', 'EPERM', 'EACCES'])

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

function readStamp(stampPath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(stampPath, 'utf8'))
    if (
      parsed
      && typeof parsed.iconSha256 === 'string'
      && typeof parsed.exeSize === 'number'
      && typeof parsed.exeMtimeMs === 'number'
    ) {
      return parsed
    }
  } catch {
    // Missing or malformed stamp triggers a fresh icon check/embed.
  }
  return null
}

function loadResedit() {
  const searchPaths = [repoRoot]
  try {
    searchPaths.push(path.dirname(require.resolve('app-builder-lib/package.json', { paths: [repoRoot] })))
  } catch {
    // Fallback to direct resolution below.
  }
  try {
    const resolved = require.resolve('resedit', { paths: searchPaths })
    return require(resolved)
  } catch {
    return null
  }
}

function resolveElectronExecutable() {
  try {
    const candidate = require('electron')
    return typeof candidate === 'string' ? candidate : null
  } catch {
    return null
  }
}

function notifyWindowsShellIconChange() {
  try {
    spawnSync('ie4uinit.exe', ['-show'], { windowsHide: true, stdio: 'ignore', timeout: 3000 })
  } catch {
    // Best-effort Explorer cache refresh.
  }
}

function replaceExecutableAtomically(exePath, patchedBuffer) {
  const suffix = `${process.pid}-${Date.now()}`
  const pendingPath = `${exePath}.hbs-icon-${suffix}.tmp`
  const backupPath = `${exePath}.hbs-icon-orig-${suffix}.tmp`
  let movedOriginal = false

  try {
    fs.writeFileSync(pendingPath, patchedBuffer)
    fs.renameSync(exePath, backupPath)
    movedOriginal = true
    fs.renameSync(pendingPath, exePath)
    fs.rmSync(backupPath, { force: true })
  } catch (error) {
    if (movedOriginal && !fs.existsSync(exePath) && fs.existsSync(backupPath)) {
      try {
        fs.renameSync(backupPath, exePath)
      } catch {
        // Leave backup intact if rollback also fails.
      }
    }
    fs.rmSync(pendingPath, { force: true })
    throw error
  }
}

/**
 * Windows 11's taskbar resolves unpackaged dev runs from electron.exe's PE icon
 * resource and window class icon (GCLP_HICON). Embedding public/icon.ico into
 * the local dev binary keeps dev launches aligned with packaged builds.
 */
function ensureElectronDevIcon(options = {}) {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return { status: 'skipped', reason: 'non-win32' }
  }

  const exePath = options.exePath ?? resolveElectronExecutable()
  const iconPath = options.iconPath ?? path.join(repoRoot, 'public', 'icon.ico')
  if (!exePath || !fs.existsSync(exePath) || !fs.existsSync(iconPath)) {
    return { status: 'skipped', reason: 'missing-asset' }
  }

  const productName = typeof options.productName === 'string' && options.productName.trim()
    ? options.productName.trim()
    : DEFAULT_PRODUCT_NAME
  const iconBuffer = fs.readFileSync(iconPath)
  const iconSha256 = sha256(iconBuffer)
  const exeStat = fs.statSync(exePath)
  const stampPath = options.stampPath ?? path.join(path.dirname(exePath), STAMP_FILENAME)
  const stamp = readStamp(stampPath)
  if (
    stamp
    && stamp.iconSha256 === iconSha256
    && stamp.productName === productName
    && stamp.exeSize === exeStat.size
    && stamp.exeMtimeMs === exeStat.mtimeMs
  ) {
    return { status: 'up-to-date', exePath }
  }

  const resedit = options.resedit ?? loadResedit()
  if (!resedit) {
    return { status: 'skipped', reason: 'resedit-unavailable' }
  }

  const exeBuffer = fs.readFileSync(exePath)
  const executable = resedit.NtExecutable.from(exeBuffer)
  const resource = resedit.NtExecutableResource.from(executable)
  const iconGroups = resedit.Resource.IconGroupEntry.fromEntries(resource.entries)
  const targetGroup = iconGroups[0] ?? { id: 1, lang: 1033 }
  const iconFile = resedit.Data.IconFile.from(iconBuffer)
  resedit.Resource.IconGroupEntry.replaceIconsForResource(
    resource.entries,
    targetGroup.id,
    targetGroup.lang,
    iconFile.icons.map((icon) => icon.data),
  )
  if (resedit.Resource.VersionInfo) {
    const version = resedit.Resource.VersionInfo.fromEntries(resource.entries)[0]
      ?? resedit.Resource.VersionInfo.createEmpty()
    version.setStringValues({ lang: 1033, codepage: 1200 }, {
      ProductName: productName,
      FileDescription: productName,
    })
    version.outputToResourceEntries(resource.entries)
  }
  resource.outputResource(executable)
  const patchedBuffer = Buffer.from(executable.generate())

  try {
    replaceExecutableAtomically(exePath, patchedBuffer)
  } catch (error) {
    if (error && typeof error === 'object' && LOCKED_ERROR_CODES.has(error.code)) {
      if (!options.silent) {
        console.warn('[electron-dev-icon] electron.exe is in use; close running workbench windows and restart to apply the HBS icon.')
      }
      return { status: 'busy', exePath }
    }
    throw error
  }

  const updatedStat = fs.statSync(exePath)
  fs.writeFileSync(
    stampPath,
    JSON.stringify({
      iconSha256,
      productName,
      exeSize: updatedStat.size,
      exeMtimeMs: updatedStat.mtimeMs,
    }),
    'utf8',
  )
  if (options.notifyShell !== false) {
    notifyWindowsShellIconChange()
  }
  if (!options.silent) {
    console.log('[electron-dev-icon] Embedded HBS icon into local Electron executable')
  }
  return { status: 'updated', exePath }
}

module.exports = { ensureElectronDevIcon }

if (require.main === module) {
  try {
    ensureElectronDevIcon()
  } catch (error) {
    console.error('[electron-dev-icon] Failed to embed HBS icon:', error)
    process.exitCode = 1
  }
}
