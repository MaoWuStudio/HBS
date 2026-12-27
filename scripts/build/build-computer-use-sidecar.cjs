#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0

const childProcess = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { buildCargoRelease } = require('./cargo-release.cjs')

const repoRoot = path.resolve(__dirname, '../..')
const sidecarManifestFileName = 'hbs-cu-sidecar.manifest.json'
const STATE_SCHEMA_VERSION = 1
const CONTRACT_PROBE_TIMEOUT_MS = 5_000
const MAX_SIDECAR_BINARY_BYTES = 64 * 1024 * 1024
const MAX_SIDECAR_MANIFEST_BYTES = 16 * 1024

const computerUseSidecarContract = Object.freeze({
  manifestSchemaVersion: 1,
  bundleVersion: 'hbs-computer-use-sidecar-bundle 0.1.0',
  component: 'hbs-cu-sidecar',
  componentVersion: '0.1.0',
  protocolVersion: 1,
  binName: 'hbs-cu-sidecar',
  fileName: 'hbs-cu-sidecar.exe',
})

const electronBuilderArchitectures = new Map([
  [0, 'ia32'],
  [1, 'x64'],
  [2, 'armv7l'],
  [3, 'arm64'],
  [4, 'universal'],
])

function resolveTrustedHomeDirectory() {
  let nativeHome
  try {
    nativeHome = os.userInfo().homedir
  } catch {
    nativeHome = undefined
  }
  const repositoryProfile = repoRoot.match(/^([a-z]:\\Users\\[^\\]+)(?:\\|$)/i)?.[1]
  const candidates = [nativeHome, repositoryProfile]
    .filter((candidate, index, all) => (
      typeof candidate === 'string'
      && path.win32.isAbsolute(candidate)
      && all.findIndex((value) => value?.toLocaleLowerCase() === candidate.toLocaleLowerCase()) === index
    ))
  const withCargo = candidates.find((candidate) => (
    fs.existsSync(path.join(candidate, '.cargo', 'bin', 'cargo.exe'))
  ))
  if (withCargo) return path.resolve(withCargo)
  if (nativeHome && path.win32.isAbsolute(nativeHome)) return path.resolve(nativeHome)
  throw new Error('computer-use sidecar builder home directory is unavailable')
}

function createComputerUseSidecarPlan({
  platform = process.platform,
  arch = process.arch,
  hostArch = process.arch,
  homeDirectory = platform === 'win32' ? resolveTrustedHomeDirectory() : '',
} = {}) {
  if (platform !== 'win32') {
    return Object.freeze({ platform, arch })
  }
  if (!['x64', 'arm64'].includes(arch)) {
    throw new Error(`computer-use sidecar unsupported architecture: ${arch}`)
  }
  if (arch !== hostArch) {
    throw new Error(
      `computer-use sidecar cross-architecture build refused: host=${hostArch}, target=${arch}`,
    )
  }
  if (!path.win32.isAbsolute(homeDirectory)) {
    throw new Error('computer-use sidecar builder home directory is unavailable')
  }

  const trustedHomeDirectory = path.resolve(homeDirectory)
  const manifestPath = path.join(repoRoot, 'native', 'computer-use-sidecar', 'Cargo.toml')
  const targetReleaseDirectory = path.join(repoRoot, 'native', 'computer-use-sidecar', 'target', 'release')
  const destinationDirectory = path.join(repoRoot, 'build', 'computer-use-sidecar', `win32-${arch}`)
  const sourcePath = path.join(targetReleaseDirectory, computerUseSidecarContract.fileName)
  const destinationPath = path.join(destinationDirectory, computerUseSidecarContract.fileName)
  const sidecarManifestDestinationPath = path.join(destinationDirectory, sidecarManifestFileName)
  const statePath = path.join(
    repoRoot,
    'build',
    'native-runtime',
    `win32-${arch}`,
    'computer-use-sidecar-state.json',
  )

  return Object.freeze({
    platform,
    arch,
    cargoExecutable: path.join(trustedHomeDirectory, '.cargo', 'bin', 'cargo.exe'),
    cargoArguments: Object.freeze([
      'build',
      '--locked',
      '--manifest-path',
      manifestPath,
      '--release',
      '--bin',
      computerUseSidecarContract.binName,
    ]),
    manifestPath,
    sourcePath,
    destinationPath,
    sidecarManifestDestinationPath,
    statePath,
  })
}

function createElectronBuilderComputerUseSidecarPlan(
  context,
  {
    hostArch = process.arch,
    homeDirectory = context?.electronPlatformName === 'win32' ? resolveTrustedHomeDirectory() : '',
  } = {},
) {
  if (context?.electronPlatformName !== 'win32') {
    return Object.freeze({ platform: String(context?.electronPlatformName ?? process.platform), arch: hostArch })
  }
  if (path.resolve(context?.appDir ?? '') !== repoRoot) {
    throw new Error('computer-use sidecar received an unexpected Electron Builder app directory')
  }
  const arch = electronBuilderArchitectures.get(context.arch)
  if (!arch) {
    throw new Error(`computer-use sidecar received an unknown Electron Builder architecture: ${context.arch}`)
  }
  return createComputerUseSidecarPlan({
    platform: context.electronPlatformName,
    arch,
    hostArch,
    homeDirectory,
  })
}

function sameWindowsPath(left, right) {
  return path.win32.resolve(left).replace(/^\\\\\?\\/, '').toLocaleLowerCase()
    === path.win32.resolve(right).replace(/^\\\\\?\\/, '').toLocaleLowerCase()
}

function portableExecutableMachineMatches(bytes, arch) {
  if (bytes.length < 0x46 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return false
  const peOffset = bytes.readUInt32LE(0x3c)
  if (peOffset < 0x40 || peOffset + 6 > bytes.length) return false
  if (!bytes.subarray(peOffset, peOffset + 4).equals(Buffer.from('PE\0\0', 'binary'))) return false
  return bytes.readUInt16LE(peOffset + 4) === (arch === 'x64' ? 0x8664 : 0xaa64)
}

function assertPortableExecutable(fsImpl, filePath, label, arch, requireSingleLink = true) {
  if (!fsImpl.existsSync(filePath)) {
    throw new Error(`computer-use sidecar ${label} is unavailable: ${filePath}`)
  }
  const stat = typeof fsImpl.lstatSync === 'function' ? fsImpl.lstatSync(filePath) : fsImpl.statSync(filePath)
  if (
    !stat.isFile()
    || stat.isSymbolicLink?.()
    || (requireSingleLink && stat.nlink !== 1)
    || stat.size < 0x46
    || stat.size > MAX_SIDECAR_BINARY_BYTES
  ) {
    throw new Error(`computer-use sidecar ${label} is invalid: ${filePath}`)
  }
  if (typeof fsImpl.realpathSync === 'function' && !sameWindowsPath(fsImpl.realpathSync(filePath), filePath)) {
    throw new Error(`computer-use sidecar ${label} crosses a reparse point: ${filePath}`)
  }
  const bytes = fsImpl.readFileSync(filePath, { encoding: null, flag: 'r' })
  if (!Buffer.isBuffer(bytes) || !portableExecutableMachineMatches(bytes, arch)) {
    throw new Error(`computer-use sidecar ${label} is not a Windows ${arch} executable: ${filePath}`)
  }
  return bytes
}

function resolveTrustedCargoAuthority(plan, fsImpl) {
  const cargoBinDirectory = path.dirname(path.resolve(plan.cargoExecutable))
  const cargoHomeDirectory = path.dirname(cargoBinDirectory)
  const trustedHomeDirectory = path.dirname(cargoHomeDirectory)
  const expectedCargoExecutable = path.join(trustedHomeDirectory, '.cargo', 'bin', 'cargo.exe')
  if (!sameWindowsPath(plan.cargoExecutable, expectedCargoExecutable)) {
    throw new Error('computer-use sidecar Cargo authority is outside the trusted toolchain directory')
  }
  if (typeof fsImpl.realpathSync === 'function') {
    const canonicalCargoExecutable = fsImpl.realpathSync(plan.cargoExecutable)
    const expectedRustupProxyExecutable = path.join(cargoBinDirectory, 'rustup.exe')
    if (
      !sameWindowsPath(canonicalCargoExecutable, expectedCargoExecutable)
      && !sameWindowsPath(canonicalCargoExecutable, expectedRustupProxyExecutable)
    ) {
      throw new Error('computer-use sidecar Cargo authority resolves outside the trusted toolchain directory')
    }
  }
  return { trustedHomeDirectory, cargoHomeDirectory }
}

function createCargoEnvironment(plan, fsImpl) {
  const { trustedHomeDirectory, cargoHomeDirectory } = resolveTrustedCargoAuthority(plan, fsImpl)
  const trustedTemporaryDirectory = path.join(repoRoot, 'build', '.tmp', 'computer-use-sidecar')
  if (typeof fsImpl.mkdirSync === 'function') {
    fsImpl.mkdirSync(trustedTemporaryDirectory, { recursive: true })
  }
  return {
    USERPROFILE: trustedHomeDirectory,
    HOME: trustedHomeDirectory,
    CARGO_HOME: cargoHomeDirectory,
    RUSTUP_HOME: path.join(trustedHomeDirectory, '.rustup'),
    CARGO_TARGET_DIR: path.dirname(path.dirname(plan.sourcePath)),
    TEMP: trustedTemporaryDirectory,
    TMP: trustedTemporaryDirectory,
  }
}

function createSidecarManifest(arch, executableBytes) {
  return {
    schemaVersion: computerUseSidecarContract.manifestSchemaVersion,
    bundleVersion: computerUseSidecarContract.bundleVersion,
    arch,
    component: computerUseSidecarContract.component,
    componentVersion: computerUseSidecarContract.componentVersion,
    protocolVersion: computerUseSidecarContract.protocolVersion,
    fileName: computerUseSidecarContract.fileName,
    sha256: crypto.createHash('sha256').update(executableBytes).digest('hex'),
  }
}

function executeComputerUseSidecarPlan(
  plan,
  {
    spawnSyncImpl = childProcess.spawnSync,
    fsImpl = fs,
  } = {},
) {
  if (plan.platform !== 'win32') {
    throw new Error('computer-use sidecar build is Windows-only')
  }
  if (!fsImpl.existsSync(plan.cargoExecutable)) {
    throw new Error(`Cargo executable is unavailable: ${plan.cargoExecutable}`)
  }
  if (!fsImpl.existsSync(plan.manifestPath)) {
    throw new Error(`computer-use sidecar manifest is unavailable: ${plan.manifestPath}`)
  }

  const temporaryBinaryPath = `${plan.destinationPath}.tmp`
  const temporaryManifestPath = `${plan.sidecarManifestDestinationPath}.tmp`
  fsImpl.rmSync(plan.sourcePath, { force: true })
  fsImpl.rmSync(temporaryBinaryPath, { force: true })
  fsImpl.rmSync(temporaryManifestPath, { force: true })

  const cargoEnvironment = createCargoEnvironment(plan, fsImpl)
  const result = buildCargoRelease(plan, repoRoot, cargoEnvironment, spawnSyncImpl)
  if (result.error) {
    throw new Error(`computer-use sidecar Cargo build failed to start: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(`computer-use sidecar Cargo build failed with exit ${result.status ?? 'unknown'}`)
  }

  assertPortableExecutable(fsImpl, plan.sourcePath, 'release output', plan.arch, false)
  fsImpl.mkdirSync(path.dirname(plan.destinationPath), { recursive: true })
  try {
    fsImpl.copyFileSync(plan.sourcePath, temporaryBinaryPath, fs.constants.COPYFILE_EXCL)
    const stagedBytes = assertPortableExecutable(fsImpl, temporaryBinaryPath, 'staged output', plan.arch, true)
    const manifest = createSidecarManifest(plan.arch, stagedBytes)
    fsImpl.writeFileSync(temporaryManifestPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
    })
  } catch (error) {
    fsImpl.rmSync(temporaryBinaryPath, { force: true })
    fsImpl.rmSync(temporaryManifestPath, { force: true })
    throw error
  }

  try {
    fsImpl.rmSync(plan.sidecarManifestDestinationPath, { force: true })
    fsImpl.rmSync(plan.destinationPath, { force: true })
    fsImpl.renameSync(temporaryBinaryPath, plan.destinationPath)
    fsImpl.renameSync(temporaryManifestPath, plan.sidecarManifestDestinationPath)
  } catch (error) {
    fsImpl.rmSync(temporaryBinaryPath, { force: true })
    fsImpl.rmSync(temporaryManifestPath, { force: true })
    fsImpl.rmSync(plan.destinationPath, { force: true })
    fsImpl.rmSync(plan.sidecarManifestDestinationPath, { force: true })
    throw error
  }

  return plan.destinationPath
}

function collectRustSourceFiles(root, fsImpl) {
  const output = []
  for (const entry of fsImpl.readdirSync(root, { withFileTypes: true })) {
    const candidate = path.join(root, entry.name)
    if (entry.isDirectory()) output.push(...collectRustSourceFiles(candidate, fsImpl))
    else if (entry.isFile() && candidate.endsWith('.rs')) output.push(candidate)
  }
  return output
}

function computeComputerUseSidecarSourceFingerprint(fsImpl = fs) {
  const sourceRoot = path.join(repoRoot, 'native', 'computer-use-sidecar')
  const files = [
    path.join(sourceRoot, 'Cargo.toml'),
    path.join(sourceRoot, 'Cargo.lock'),
    path.join(repoRoot, 'scripts', 'build', 'build-computer-use-sidecar.cjs'),
    path.join(repoRoot, 'scripts', 'build', 'cargo-release.cjs'),
    ...collectRustSourceFiles(path.join(sourceRoot, 'src'), fsImpl),
  ].sort((left, right) => left.localeCompare(right))
  const hash = crypto.createHash('sha256')
  for (const filePath of files) {
    const relative = path.relative(repoRoot, filePath).replaceAll('\\', '/')
    hash.update(relative, 'utf8')
    hash.update('\0')
    hash.update(fsImpl.readFileSync(filePath))
    hash.update('\0')
  }
  return hash.digest('hex')
}

function probeSidecarContract(executablePath, spawnSyncImpl) {
  const result = spawnSyncImpl(executablePath, ['--runtime-contract'], {
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: CONTRACT_PROBE_TIMEOUT_MS,
  })
  if (result?.error || result?.status !== 0 || typeof result?.stdout !== 'string') {
    throw new Error('computer_use_sidecar_contract_probe_failed')
  }
  const observed = JSON.parse(result.stdout.trim())
  if (
    !observed
    || typeof observed !== 'object'
    || Array.isArray(observed)
    || observed.component !== computerUseSidecarContract.component
    || observed.componentVersion !== computerUseSidecarContract.componentVersion
    || observed.protocolVersion !== computerUseSidecarContract.protocolVersion
  ) {
    throw new Error('computer_use_sidecar_contract_mismatch')
  }
}

function inspectComputerUseSidecarPlan(
  plan,
  {
    fsImpl = fs,
    spawnSyncImpl = childProcess.spawnSync,
    sourceFingerprint = computeComputerUseSidecarSourceFingerprint(fsImpl),
    requireState = true,
  } = {},
) {
  if (plan.platform !== 'win32') {
    return Object.freeze({ status: 'skipped', reasonCode: 'computer_use_sidecar_non_windows' })
  }
  try {
    if (!fsImpl.existsSync(plan.sidecarManifestDestinationPath)) {
      return Object.freeze({ status: 'stale', reasonCode: 'computer_use_sidecar_missing' })
    }
    const manifestBytes = fsImpl.readFileSync(plan.sidecarManifestDestinationPath)
    if (!Buffer.isBuffer(manifestBytes) || manifestBytes.length < 2 || manifestBytes.length > MAX_SIDECAR_MANIFEST_BYTES) {
      return Object.freeze({ status: 'stale', reasonCode: 'computer_use_sidecar_manifest_invalid' })
    }
    const manifest = JSON.parse(manifestBytes.toString('utf8'))
    const binaryBytes = assertPortableExecutable(fsImpl, plan.destinationPath, 'staged binary', plan.arch, true)
    const binarySha256 = crypto.createHash('sha256').update(binaryBytes).digest('hex')
    if (
      !manifest
      || typeof manifest !== 'object'
      || manifest.schemaVersion !== computerUseSidecarContract.manifestSchemaVersion
      || manifest.arch !== plan.arch
      || manifest.component !== computerUseSidecarContract.component
      || manifest.componentVersion !== computerUseSidecarContract.componentVersion
      || manifest.protocolVersion !== computerUseSidecarContract.protocolVersion
      || manifest.fileName !== computerUseSidecarContract.fileName
      || manifest.sha256 !== binarySha256
    ) {
      return Object.freeze({ status: 'stale', reasonCode: 'computer_use_sidecar_manifest_mismatch' })
    }
    probeSidecarContract(plan.destinationPath, spawnSyncImpl)
    const manifestSha256 = crypto.createHash('sha256').update(manifestBytes).digest('hex')
    if (requireState) {
      if (!fsImpl.existsSync(plan.statePath)) {
        return Object.freeze({ status: 'stale', reasonCode: 'computer_use_sidecar_state_missing' })
      }
      const state = JSON.parse(fsImpl.readFileSync(plan.statePath, 'utf8'))
      if (
        !state
        || state.schemaVersion !== STATE_SCHEMA_VERSION
        || state.arch !== plan.arch
        || state.sourceSha256 !== sourceFingerprint
        || state.manifestSha256 !== manifestSha256
        || state.sidecarSha256 !== binarySha256
      ) {
        return Object.freeze({
          status: 'stale',
          reasonCode: state?.sourceSha256 !== sourceFingerprint
            ? 'computer_use_sidecar_source_changed'
            : 'computer_use_sidecar_state_invalid',
        })
      }
    }
    return Object.freeze({
      status: 'ready',
      arch: plan.arch,
      sourceSha256: sourceFingerprint,
      manifestSha256,
      sidecarSha256: binarySha256,
      statePath: plan.statePath,
    })
  } catch (error) {
    return Object.freeze({
      status: 'stale',
      reasonCode: 'computer_use_sidecar_check_failed',
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

function writeComputerUseSidecarState(details, fsImpl = fs) {
  const stateDirectory = path.dirname(details.statePath)
  const temporaryPath = `${details.statePath}.tmp`
  const state = {
    schemaVersion: STATE_SCHEMA_VERSION,
    arch: details.arch,
    sourceSha256: details.sourceSha256,
    manifestSha256: details.manifestSha256,
    sidecarSha256: details.sidecarSha256,
  }
  fsImpl.mkdirSync(stateDirectory, { recursive: true })
  fsImpl.rmSync(temporaryPath, { force: true })
  fsImpl.writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
  })
  fsImpl.rmSync(details.statePath, { force: true })
  fsImpl.renameSync(temporaryPath, details.statePath)
}

function ensureComputerUseSidecarPlan(
  plan = createComputerUseSidecarPlan(),
  {
    fsImpl = fs,
    spawnSyncImpl = childProcess.spawnSync,
    sourceFingerprint = plan.platform === 'win32' ? computeComputerUseSidecarSourceFingerprint(fsImpl) : '',
    build = (value) => {
      executeComputerUseSidecarPlan(value, { fsImpl, spawnSyncImpl })
    },
    log = () => undefined,
  } = {},
) {
  const before = inspectComputerUseSidecarPlan(plan, {
    fsImpl,
    spawnSyncImpl,
    sourceFingerprint,
  })
  if (before.status === 'skipped') return Object.freeze({ action: 'skipped', readiness: before })
  if (before.status === 'ready') {
    log(`[computer-use-sidecar] ready (${plan.arch}); reusing verified binary`)
    return Object.freeze({ action: 'reused', readiness: before })
  }

  log(`[computer-use-sidecar] ${before.reasonCode}; building ${plan.arch} binary`)
  build(plan)
  const built = inspectComputerUseSidecarPlan(plan, {
    fsImpl,
    spawnSyncImpl,
    sourceFingerprint,
    requireState: false,
  })
  if (built.status !== 'ready') {
    throw new Error(`Computer-use sidecar build verification failed: ${built.reasonCode}`)
  }
  writeComputerUseSidecarState(built, fsImpl)
  const readiness = inspectComputerUseSidecarPlan(plan, {
    fsImpl,
    spawnSyncImpl,
    sourceFingerprint,
  })
  if (readiness.status !== 'ready') {
    throw new Error(`Computer-use sidecar state verification failed: ${readiness.reasonCode}`)
  }
  log(`[computer-use-sidecar] prepared and verified ${plan.arch} binary`)
  return Object.freeze({ action: 'built', readiness })
}

module.exports = {
  computerUseSidecarContract,
  computeComputerUseSidecarSourceFingerprint,
  createComputerUseSidecarPlan,
  createElectronBuilderComputerUseSidecarPlan,
  ensureComputerUseSidecarPlan,
  executeComputerUseSidecarPlan,
  inspectComputerUseSidecarPlan,
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2)
    if (args.some((argument) => argument !== '--dry-run') || args.length > 1) {
      throw new Error('usage: node scripts/build/build-computer-use-sidecar.cjs [--dry-run]')
    }
    const plan = createComputerUseSidecarPlan()
    if (args[0] === '--dry-run') {
      console.log(JSON.stringify(plan, null, 2))
    } else if (plan.platform !== 'win32') {
      console.log('[computer-use-sidecar] non-Windows host; build skipped')
    } else {
      ensureComputerUseSidecarPlan(plan, { log: console.log })
    }
  } catch (error) {
    console.error(`[computer-use-sidecar] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
