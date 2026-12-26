#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// Build-time acquisition only. Runtime shell discovery never downloads from the network.

const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')
const manifest = require('../../third_party/powershell/manifest.json')

const repoRoot = path.resolve(__dirname, '../..')
const STATE_SCHEMA_VERSION = 1
const REQUIRED_RELATIVE_FILES = Object.freeze([
  'pwsh.exe',
  'pwsh.dll',
  'LICENSE.txt',
  'ThirdPartyNotices.txt',
])
const electronBuilderArchitectures = new Map([
  [0, 'ia32'],
  [1, 'x64'],
  [2, 'armv7l'],
  [3, 'arm64'],
  [4, 'universal'],
])

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex')

function portableExecutableMachineMatches(bytes, arch) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 0x46 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) {
    return false
  }
  const peOffset = bytes.readUInt32LE(0x3c)
  if (peOffset < 0x40 || peOffset + 6 > bytes.length) return false
  if (!bytes.subarray(peOffset, peOffset + 4).equals(Buffer.from('PE\0\0', 'binary'))) return false
  return bytes.readUInt16LE(peOffset + 4) === (arch === 'x64' ? 0x8664 : 0xaa64)
}

function normalizeSafeArchiveRelativePath(rawEntryName) {
  const normalized = String(rawEntryName).replaceAll('\\', '/').replace(/^\.\/+/u, '').replace(/\/+$/u, '')
  if (!normalized || normalized === '.') return ''
  if (
    normalized.includes('\0')
    || normalized.startsWith('/')
    || /^[A-Za-z]:/u.test(normalized)
  ) {
    throw new Error(`Unsafe archive entry path in PowerShell bundle: ${rawEntryName}`)
  }
  const segments = normalized.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) {
    throw new Error(`Unsafe relative segment in PowerShell bundle: ${rawEntryName}`)
  }
  return segments.join(path.sep)
}

function createBundledPowerShellPaths(arch, root = repoRoot) {
  const archiveSpec = manifest.archives?.[arch]
  if (!archiveSpec) {
    throw new Error(`Unsupported bundled PowerShell architecture: ${arch}`)
  }
  const cacheDirectory = path.join(root, 'build', 'native-vendor', 'powershell', manifest.version)
  return Object.freeze({
    arch,
    version: manifest.version,
    archiveSpec,
    archiveCachePath: path.join(cacheDirectory, archiveSpec.fileName),
    destinationDirectory: path.join(root, 'build', 'powershell', `win32-${arch}`),
    statePath: path.join(root, 'build', 'native-runtime', `win32-${arch}`, 'powershell-state.json'),
  })
}

function isPreparedBundledPowerShellReady(paths, fsImpl = fs) {
  try {
    if (!fsImpl.existsSync(paths.statePath) || !fsImpl.existsSync(paths.destinationDirectory)) {
      return false
    }
    const state = JSON.parse(fsImpl.readFileSync(paths.statePath, 'utf8'))
    if (
      !state
      || state.schemaVersion !== STATE_SCHEMA_VERSION
      || state.version !== paths.version
      || state.arch !== paths.arch
      || state.archiveSha256 !== paths.archiveSpec.sha256
      || typeof state.pwshExeSha256 !== 'string'
      || !/^[a-f0-9]{64}$/u.test(state.pwshExeSha256)
    ) {
      return false
    }
    for (const relativeFile of REQUIRED_RELATIVE_FILES) {
      const candidate = path.join(paths.destinationDirectory, relativeFile)
      if (!fsImpl.existsSync(candidate)) return false
      const stat = fsImpl.lstatSync(candidate)
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size === 0) return false
    }
    const pwshBytes = fsImpl.readFileSync(path.join(paths.destinationDirectory, 'pwsh.exe'))
    return portableExecutableMachineMatches(pwshBytes, paths.arch)
      && sha256(pwshBytes) === state.pwshExeSha256
  } catch {
    return false
  }
}

async function prepareBundledPowerShell(
  arch = process.arch,
  {
    root = repoRoot,
    fsImpl = fs,
    fetchImpl = fetch,
    log = console.log,
  } = {},
) {
  const paths = createBundledPowerShellPaths(arch, root)
  if (isPreparedBundledPowerShellReady(paths, fsImpl)) {
    return Object.freeze({
      status: 'reused',
      arch: paths.arch,
      version: paths.version,
      destinationDirectory: paths.destinationDirectory,
    })
  }

  fsImpl.mkdirSync(path.dirname(paths.archiveCachePath), { recursive: true })
  let archiveBytes = fsImpl.existsSync(paths.archiveCachePath)
    ? fsImpl.readFileSync(paths.archiveCachePath)
    : undefined
  if (!archiveBytes || sha256(archiveBytes) !== paths.archiveSpec.sha256) {
    log(`[bundled-powershell] downloading ${paths.archiveSpec.fileName}...`)
    const response = await fetchImpl(paths.archiveSpec.url)
    if (!response.ok) {
      throw new Error(`PowerShell download failed (${response.status}): ${paths.archiveSpec.url}`)
    }
    archiveBytes = Buffer.from(await response.arrayBuffer())
    if (sha256(archiveBytes) !== paths.archiveSpec.sha256) {
      throw new Error(`PowerShell archive SHA-256 mismatch for ${paths.archiveSpec.fileName}`)
    }
    const tempArchive = `${paths.archiveCachePath}.tmp.${process.pid}`
    fsImpl.rmSync(tempArchive, { force: true })
    fsImpl.writeFileSync(tempArchive, archiveBytes)
    fsImpl.rmSync(paths.archiveCachePath, { force: true })
    fsImpl.renameSync(tempArchive, paths.archiveCachePath)
  }

  const parentDir = path.dirname(paths.destinationDirectory)
  fsImpl.mkdirSync(parentDir, { recursive: true })
  const stagingDirectory = path.join(parentDir, `.staging-win32-${arch}-${process.pid}`)
  fsImpl.rmSync(stagingDirectory, { recursive: true, force: true })
  fsImpl.mkdirSync(stagingDirectory, { recursive: true })

  try {
    // The launcher can check an existing runtime before npm dependencies are installed.
    const { unzipSync } = require('fflate')
    const entries = unzipSync(archiveBytes)
    const resolvedStagingRoot = path.resolve(stagingDirectory)
    let extractedFiles = 0
    for (const [rawEntryName, content] of Object.entries(entries)) {
      if (rawEntryName.endsWith('/') || rawEntryName.endsWith('\\')) continue
      const relativePath = normalizeSafeArchiveRelativePath(rawEntryName)
      if (!relativePath) continue
      const outputPath = path.resolve(stagingDirectory, relativePath)
      const relCheck = path.relative(resolvedStagingRoot, outputPath)
      if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        throw new Error(`PowerShell archive entry escapes destination: ${rawEntryName}`)
      }
      fsImpl.mkdirSync(path.dirname(outputPath), { recursive: true })
      fsImpl.writeFileSync(outputPath, content)
      extractedFiles += 1
    }

    for (const relativeFile of REQUIRED_RELATIVE_FILES) {
      const candidate = path.join(stagingDirectory, relativeFile)
      if (!fsImpl.existsSync(candidate) || !fsImpl.lstatSync(candidate).isFile()) {
        throw new Error(`PowerShell archive missing required file: ${relativeFile}`)
      }
    }
    const pwshBytes = fsImpl.readFileSync(path.join(stagingDirectory, 'pwsh.exe'))
    if (!portableExecutableMachineMatches(pwshBytes, paths.arch)) {
      throw new Error(`Bundled pwsh.exe PE architecture mismatch for ${paths.arch}`)
    }
    const pwshExeSha256 = sha256(pwshBytes)

    fsImpl.rmSync(paths.statePath, { force: true })
    fsImpl.rmSync(paths.destinationDirectory, { recursive: true, force: true })
    fsImpl.renameSync(stagingDirectory, paths.destinationDirectory)

    fsImpl.mkdirSync(path.dirname(paths.statePath), { recursive: true })
    const tempStatePath = `${paths.statePath}.tmp.${process.pid}`
    fsImpl.rmSync(tempStatePath, { force: true })
    fsImpl.writeFileSync(tempStatePath, `${JSON.stringify({
      schemaVersion: STATE_SCHEMA_VERSION,
      version: paths.version,
      arch: paths.arch,
      archiveSha256: paths.archiveSpec.sha256,
      pwshExeSha256,
      extractedFiles,
    }, null, 2)}\n`, 'utf8')
    fsImpl.renameSync(tempStatePath, paths.statePath)

    log(`[bundled-powershell] prepared PowerShell ${paths.version} (${paths.arch}, ${extractedFiles} files)`)
    return Object.freeze({
      status: 'prepared',
      arch: paths.arch,
      version: paths.version,
      destinationDirectory: paths.destinationDirectory,
    })
  } catch (error) {
    fsImpl.rmSync(stagingDirectory, { recursive: true, force: true })
    throw error
  }
}

function resolveElectronBuilderPowerShellArch(context) {
  const arch = electronBuilderArchitectures.get(context?.arch)
  if (!arch || (arch !== 'x64' && arch !== 'arm64')) {
    throw new Error(`Bundled PowerShell received an unsupported Electron Builder architecture: ${context?.arch}`)
  }
  return arch
}

module.exports = {
  createBundledPowerShellPaths,
  isPreparedBundledPowerShellReady,
  normalizeSafeArchiveRelativePath,
  prepareBundledPowerShell,
  resolveElectronBuilderPowerShellArch,
}

if (require.main === module && process.platform === 'win32') {
  if (process.argv[2] === '--print-ready') {
    // A stale pwsh.exe must be replaced before it starts holding its own files open.
    const paths = createBundledPowerShellPaths(process.arch)
    if (isPreparedBundledPowerShellReady(paths)) {
      console.log(path.relative(repoRoot, path.join(paths.destinationDirectory, 'pwsh.exe')))
    }
  } else {
    const targetArch = process.argv[2] ?? process.arch
    prepareBundledPowerShell(targetArch).catch((error) => {
      console.error(`[bundled-powershell] ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    })
  }
}
