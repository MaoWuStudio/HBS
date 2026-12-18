#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0

const childProcess = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const conptyManifest = require('../../third_party/microsoft-conpty/manifest.json')

const repoRoot = path.resolve(__dirname, '../..')
const brokerManifestFileName = 'hbs-runtime-command-broker.manifest.json'
const nativeRuntimeArtifacts = Object.freeze([
  Object.freeze({
    component: 'runtime-command-broker',
    componentVersion: 'hbs-runtime-command-broker 0.1.4-s22',
    binName: 'hbs-runtime-command-broker',
    fileName: 'hbs-runtime-command-broker.exe',
  }),
  Object.freeze({
    component: 'windows-sandbox-runner',
    componentVersion: 'hbs-runtime-command-runner 0.1.0-s10',
    binName: 'hbs-runtime-command-runner',
    fileName: 'hbs-runtime-command-runner.exe',
  }),
  Object.freeze({
    component: 'windows-sandbox-setup',
    componentVersion: 'hbs-windows-sandbox-setup 0.1.0-s3',
    binName: 'hbs-windows-sandbox-setup',
    fileName: 'hbs-windows-sandbox-setup.exe',
  }),
  ...['conpty.dll', 'OpenConsole.exe'].map(fileName => Object.freeze({
    component: fileName === 'conpty.dll' ? 'user-terminal-conpty' : 'user-terminal-console-host',
    componentVersion: `${conptyManifest.package} ${conptyManifest.version}`,
    fileName,
  })),
])
const nativeRuntimeArtifactContract = Object.freeze({
  bundleVersion: 'hbs-runtime-command-bundle 0.1.0-s15',
  manifestSchemaVersion: 2,
  artifacts: nativeRuntimeArtifacts,
  brokerComponent: 'runtime-command-broker',
  brokerVersion: 'hbs-runtime-command-broker 0.1.4-s22',
  brokerProtocolVersion: 1,
  brokerBootstrapProtocolVersion: 15,
  runnerComponent: 'windows-sandbox-runner',
  runnerVersion: 'hbs-runtime-command-runner 0.1.0-s10',
  runnerProtocolVersion: 7,
  setupComponent: 'windows-sandbox-setup',
  setupVersion: 'hbs-windows-sandbox-setup 0.1.0-s3',
  setupProtocolVersion: 1,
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
  throw new Error('runtime Command broker builder home directory is unavailable')
}

function createBuildPlan({
  platform = process.platform,
  arch = process.arch,
  hostArch = process.arch,
  homeDirectory = resolveTrustedHomeDirectory(),
} = {}) {
  if (platform !== 'win32') {
    throw new Error('runtime Command broker build is Windows-only')
  }
  if (!['x64', 'arm64'].includes(arch)) {
    throw new Error(`runtime Command broker unsupported architecture: ${arch}`)
  }
  if (arch !== hostArch) {
    throw new Error(
      `runtime Command broker cross-architecture build refused: host=${hostArch}, target=${arch}`,
    )
  }
  if (!path.win32.isAbsolute(homeDirectory)) {
    throw new Error('runtime Command broker builder home directory is unavailable')
  }

  const trustedHomeDirectory = path.resolve(homeDirectory)
  const manifestPath = path.join(
    repoRoot,
    'native',
    'runtime-command-broker',
    'Cargo.toml',
  )
  const targetReleaseDirectory = path.join(
    repoRoot,
    'native',
    'runtime-command-broker',
    'target',
    'release',
  )
  const destinationDirectory = path.join(
    repoRoot,
    'build',
    'runtime-command-broker',
    `win32-${arch}`,
  )
  const artifacts = nativeRuntimeArtifacts.map((artifact) => ({
    ...artifact,
    sourcePath: artifact.binName ? path.join(targetReleaseDirectory, artifact.fileName)
      : path.join(repoRoot, 'build', 'native-vendor', 'conpty', conptyManifest.version, arch, artifact.fileName),
    destinationPath: path.join(destinationDirectory, artifact.fileName),
  }))
  const broker = artifacts[0]
  const runner = artifacts[1]
  const setup = artifacts[2]
  return {
    platform,
    arch,
    cargoExecutable: path.join(trustedHomeDirectory, '.cargo', 'bin', 'cargo.exe'),
    cargoArguments: [
      'build',
      '--locked',
      '--manifest-path',
      manifestPath,
      '--release',
      ...nativeRuntimeArtifacts.filter(artifact => artifact.binName).flatMap((artifact) => ['--bin', artifact.binName]),
    ],
    manifestPath,
    artifacts,
    sourcePath: broker.sourcePath,
    destinationPath: broker.destinationPath,
    runnerSourcePath: runner.sourcePath,
    runnerDestinationPath: runner.destinationPath,
    setupSourcePath: setup.sourcePath,
    setupDestinationPath: setup.destinationPath,
    brokerManifestDestinationPath: path.join(destinationDirectory, brokerManifestFileName),
  }
}

function createNativeRuntimeBundleManifest(plan, artifactBytes) {
  if (
    !plan
    || (plan.arch !== 'x64' && plan.arch !== 'arm64')
    || !Array.isArray(plan.artifacts)
    || plan.artifacts.length !== nativeRuntimeArtifacts.length
    || plan.artifacts.some((artifact, index) => {
      const expected = nativeRuntimeArtifacts[index]
      return !expected
        || artifact.component !== expected.component
        || artifact.componentVersion !== expected.componentVersion
        || artifact.binName !== expected.binName
        || artifact.fileName !== expected.fileName
    })
    || !artifactBytes
    || typeof artifactBytes !== 'object'
    || Array.isArray(artifactBytes)
    || nativeRuntimeArtifacts.some((artifact) => !Buffer.isBuffer(artifactBytes[artifact.fileName]))
  ) {
    throw new Error('runtime Command broker bundle manifest input is invalid')
  }
  return {
    schemaVersion: nativeRuntimeArtifactContract.manifestSchemaVersion,
    bundleVersion: nativeRuntimeArtifactContract.bundleVersion,
    arch: plan.arch,
    provenanceRef: `hbs-runtime-command-bundle:cargo-locked:0.1.0-s15:${plan.arch}`,
    artifacts: nativeRuntimeArtifacts.map((artifact) => ({
      component: artifact.component,
      componentVersion: artifact.componentVersion,
      fileName: artifact.fileName,
      sha256: crypto.createHash('sha256').update(artifactBytes[artifact.fileName]).digest('hex'),
    })),
  }
}

function formatRuntimeCommandBrokerManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`
}

function createElectronBuilderPlan(
  context,
  {
    hostArch = process.arch,
    homeDirectory = resolveTrustedHomeDirectory(),
  } = {},
) {
  if (path.resolve(context?.appDir ?? '') !== repoRoot) {
    throw new Error('runtime Command broker received an unexpected Electron Builder app directory')
  }
  const arch = electronBuilderArchitectures.get(context.arch)
  if (!arch) {
    throw new Error(`runtime Command broker received an unknown Electron Builder architecture: ${context.arch}`)
  }
  return createBuildPlan({
    platform: context.electronPlatformName,
    arch,
    hostArch,
    homeDirectory,
  })
}

function assertRegularFile(fsImpl, filePath, label, requireSingleLink) {
  if (!fsImpl.existsSync(filePath)) {
    throw new Error(`runtime Command broker ${label} is unavailable: ${filePath}`)
  }
  const stat = typeof fsImpl.lstatSync === 'function'
    ? fsImpl.lstatSync(filePath)
    : fsImpl.statSync(filePath)
  if (
    !stat.isFile()
    || stat.isSymbolicLink?.()
    || (requireSingleLink && stat.nlink !== 1)
    || stat.size < 0x46
  ) {
    throw new Error(`runtime Command broker ${label} is invalid: ${filePath}`)
  }
  if (
    typeof fsImpl.realpathSync === 'function'
    && !sameWindowsPath(fsImpl.realpathSync(filePath), filePath)
  ) throw new Error(`runtime Command broker ${label} crosses a reparse point: ${filePath}`)
}

function assertPortableExecutable(fsImpl, filePath, label, arch, requireSingleLink = true) {
  assertRegularFile(fsImpl, filePath, label, requireSingleLink)
  const bytes = fsImpl.readFileSync(filePath, { encoding: null, flag: 'r' })
  if (!Buffer.isBuffer(bytes) || !portableExecutableMachineMatches(bytes, arch)) {
    throw new Error(`runtime Command broker ${label} is not a Windows executable: ${filePath}`)
  }
}

function portableExecutableMachineMatches(bytes, arch) {
  if (bytes.length < 0x46 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return false
  const peOffset = bytes.readUInt32LE(0x3c)
  if (peOffset < 0x40 || peOffset + 6 > bytes.length) return false
  if (!bytes.subarray(peOffset, peOffset + 4).equals(Buffer.from('PE\0\0', 'binary'))) return false
  return bytes.readUInt16LE(peOffset + 4) === (arch === 'x64' ? 0x8664 : 0xaa64)
}

function sameWindowsPath(left, right) {
  return path.resolve(left).toLocaleLowerCase() === path.resolve(right).toLocaleLowerCase()
}

function resolveTrustedCargoAuthority(plan, fsImpl) {
  const cargoBinDirectory = path.dirname(path.resolve(plan.cargoExecutable))
  const cargoHomeDirectory = path.dirname(cargoBinDirectory)
  const trustedHomeDirectory = path.dirname(cargoHomeDirectory)
  const expectedCargoExecutable = path.join(
    trustedHomeDirectory,
    '.cargo',
    'bin',
    'cargo.exe',
  )
  if (!sameWindowsPath(plan.cargoExecutable, expectedCargoExecutable)) {
    throw new Error('runtime Command broker Cargo authority is outside the trusted toolchain directory')
  }

  if (typeof fsImpl.realpathSync === 'function') {
    const canonicalCargoExecutable = fsImpl.realpathSync(plan.cargoExecutable)
    // rustup 1.29+ installs `cargo.exe` as a same-directory symbolic link to
    // its official multiplexer, `rustup.exe`. Older rustup releases may leave
    // Cargo as its own file/hardlink. Accept only those two exact canonical
    // targets; a link or junction to any other path still fails closed.
    const expectedRustupProxyExecutable = path.join(
      cargoBinDirectory,
      'rustup.exe',
    )
    if (
      !sameWindowsPath(canonicalCargoExecutable, expectedCargoExecutable)
      && !sameWindowsPath(canonicalCargoExecutable, expectedRustupProxyExecutable)
    ) {
      throw new Error('runtime Command broker Cargo authority resolves outside the trusted toolchain directory')
    }
  }
  return { trustedHomeDirectory, cargoHomeDirectory }
}

function createCargoEnvironment(plan, fsImpl) {
  const { trustedHomeDirectory, cargoHomeDirectory } = resolveTrustedCargoAuthority(plan, fsImpl)
  const trustedTemporaryDirectory = path.join(
    repoRoot,
    'build',
    '.tmp',
    'runtime-command-broker',
  )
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

function executeBuildPlan(
  plan,
  {
    spawnSyncImpl = childProcess.spawnSync,
    fsImpl = fs,
    // Accepted only to make hostile inherited environments explicit in tests.
    // Toolchain authority never reads or forwards this object.
    environment: _environment = process.env,
  } = {},
) {
  if (!fsImpl.existsSync(plan.cargoExecutable)) {
    throw new Error(`runtime Command broker Cargo executable is unavailable: ${plan.cargoExecutable}`)
  }
  if (!fsImpl.existsSync(plan.manifestPath)) {
    throw new Error(`runtime Command broker manifest is unavailable: ${plan.manifestPath}`)
  }

  const stagedArtifacts = plan.artifacts.map((artifact) => ({
    ...artifact,
    temporaryPath: `${artifact.destinationPath}.tmp`,
  }))
  const brokerManifestTemporaryPath = `${plan.brokerManifestDestinationPath}.tmp`
  for (const artifact of stagedArtifacts) {
    if (artifact.binName) fsImpl.rmSync(artifact.sourcePath, { force: true })
    fsImpl.rmSync(artifact.temporaryPath, { force: true })
  }
  fsImpl.rmSync(brokerManifestTemporaryPath, { force: true })
  const cargoEnvironment = createCargoEnvironment(plan, fsImpl)

  const vendor = spawnSyncImpl(process.execPath, [path.join(repoRoot, 'scripts', 'build', 'prepare-user-terminal-conpty.cjs'), plan.arch], {
    cwd: repoRoot, env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, shell: false, stdio: 'inherit', windowsHide: true,
  })
  if (vendor.error || vendor.status !== 0) throw new Error('User terminal ConPTY preparation failed')

  const result = spawnSyncImpl(plan.cargoExecutable, plan.cargoArguments, {
    cwd: repoRoot,
    env: cargoEnvironment,
    shell: false,
    stdio: 'inherit',
    windowsHide: true,
  })
  if (result.error) {
    throw new Error(`runtime Command broker Cargo build failed to start: ${result.error.message}`)
  }
  if (result.status !== 0) {
    throw new Error(
      `runtime Command broker Cargo build failed with exit ${result.status ?? 'unknown'}`,
    )
  }

  for (const artifact of stagedArtifacts) {
    // Cargo may hard-link top-level release outputs into its own target tree.
    // The copied bundle artifacts must still be single-link regular files.
    assertPortableExecutable(
      fsImpl,
      artifact.sourcePath,
      `${artifact.component} release output`,
      plan.arch,
      false,
    )
  }
  const destinationDirectory = path.dirname(plan.destinationPath)
  fsImpl.mkdirSync(destinationDirectory, { recursive: true })
  try {
    const artifactBytes = {}
    for (const artifact of stagedArtifacts) {
      fsImpl.copyFileSync(artifact.sourcePath, artifact.temporaryPath, fs.constants.COPYFILE_EXCL)
      assertPortableExecutable(fsImpl, artifact.temporaryPath, `${artifact.component} staged output`, plan.arch)
      artifactBytes[artifact.fileName] = fsImpl.readFileSync(
        artifact.temporaryPath,
        { encoding: null, flag: 'r' },
      )
      if (!artifact.binName && crypto.createHash('sha256').update(artifactBytes[artifact.fileName]).digest('hex')
        !== conptyManifest.artifacts[plan.arch][artifact.fileName].sha256) {
        throw new Error(`User terminal ConPTY digest mismatch: ${artifact.fileName}`)
      }
    }
    const brokerManifest = createNativeRuntimeBundleManifest(plan, artifactBytes)
    fsImpl.writeFileSync(
      brokerManifestTemporaryPath,
      formatRuntimeCommandBrokerManifest(brokerManifest),
      { encoding: 'utf8', flag: 'wx' },
    )
  } catch (error) {
    for (const artifact of stagedArtifacts) {
      fsImpl.rmSync(artifact.temporaryPath, { force: true })
    }
    fsImpl.rmSync(brokerManifestTemporaryPath, { force: true })
    throw error
  }
  try {
    // The manifest is the bundle commit marker. Remove it first, replace all
    // artifacts, then publish schema v2 last so a partial set is never trusted.
    fsImpl.rmSync(plan.brokerManifestDestinationPath, { force: true })
    for (const artifact of stagedArtifacts) {
      fsImpl.rmSync(artifact.destinationPath, { force: true })
      fsImpl.renameSync(artifact.temporaryPath, artifact.destinationPath)
    }
    fsImpl.renameSync(brokerManifestTemporaryPath, plan.brokerManifestDestinationPath)
  } catch (error) {
    for (const artifact of stagedArtifacts) {
      fsImpl.rmSync(artifact.temporaryPath, { force: true })
      fsImpl.rmSync(artifact.destinationPath, { force: true })
    }
    fsImpl.rmSync(brokerManifestTemporaryPath, { force: true })
    fsImpl.rmSync(plan.brokerManifestDestinationPath, { force: true })
    throw error
  }
  return plan.destinationPath
}

function formatDryRun(plan) {
  return JSON.stringify(plan, null, 2)
}

async function beforePack(context) {
  const plan = createElectronBuilderPlan(context)
  executeBuildPlan(plan)
}

module.exports = {
  nativeRuntimeArtifactContract,
  createBuildPlan,
  createElectronBuilderPlan,
  createCargoEnvironment,
  createNativeRuntimeBundleManifest,
  executeBuildPlan,
  formatDryRun,
  formatRuntimeCommandBrokerManifest,
  default: beforePack,
}

if (require.main === module) {
  try {
    const args = process.argv.slice(2)
    if (args.some((argument) => argument !== '--dry-run') || args.length > 1) {
      throw new Error('usage: node scripts/build/build-runtime-command-broker.cjs [--dry-run]')
    }
    const plan = createBuildPlan()
    if (args[0] === '--dry-run') {
      console.log(formatDryRun(plan))
    } else {
      const destinationPath = executeBuildPlan(plan)
      console.log(`[runtime-command-broker] staged ${destinationPath}`)
    }
  } catch (error) {
    console.error(`[runtime-command-broker] ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
