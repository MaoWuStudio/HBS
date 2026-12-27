#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0

const childProcess = require('node:child_process')
const crypto = require('node:crypto')
const fs = require('node:fs')
const path = require('node:path')

const {
  createBuildPlan,
  createElectronBuilderPlan,
  executeBuildPlan,
  nativeRuntimeArtifactContract,
} = require('./build-runtime-command-broker.cjs')
const {
  computeComputerUseSidecarSourceFingerprint,
  createComputerUseSidecarPlan,
  createElectronBuilderComputerUseSidecarPlan,
  ensureComputerUseSidecarPlan,
} = require('./build-computer-use-sidecar.cjs')
const {
  prepareBundledPowerShell,
  resolveElectronBuilderPowerShellArch,
} = require('./prepare-bundled-powershell.cjs')
const {
  prepareBundledBergamot,
} = require('./prepare-bundled-bergamot.cjs')

const repoRoot = path.resolve(__dirname, '../..')
const STATE_SCHEMA_VERSION = 4
const BUNDLE_MANIFEST_KEYS = Object.freeze([
  'arch', 'artifacts', 'bundleVersion', 'provenanceRef', 'schemaVersion',
].sort())
const BUNDLE_ARTIFACT_KEYS = Object.freeze([
  'component', 'componentVersion', 'fileName', 'sha256',
].sort())
const CONTRACT_PROBE_TIMEOUT_MS = 5_000
const MAX_NATIVE_ARTIFACT_BYTES = 64 * 1024 * 1024
const MAX_NATIVE_MANIFEST_BYTES = 16 * 1024

class NativeRuntimeReadinessError extends Error {
  constructor(code, message = code) {
    super(message)
    this.name = 'NativeRuntimeReadinessError'
    this.code = code
  }
}

function inspectNativeRuntimePlan(
  plan,
  {
    fsImpl = fs,
    spawnSyncImpl = childProcess.spawnSync,
    sourceFingerprint = computeNativeRuntimeSourceFingerprint(fsImpl),
    requireState = true,
  } = {},
) {
  if (plan.platform !== 'win32') {
    return Object.freeze({ status: 'skipped', reasonCode: 'native_runtime_non_windows' })
  }
  try {
    assertSupportedPlan(plan)
    const bundle = inspectNativeRuntimeBundle(plan, fsImpl)
    const contractProbes = [
      {
        executablePath: plan.destinationPath,
        expected: {
          component: nativeRuntimeArtifactContract.brokerComponent,
          componentVersion: nativeRuntimeArtifactContract.brokerVersion,
          protocolVersion: nativeRuntimeArtifactContract.brokerProtocolVersion,
          bootstrapProtocolVersion: nativeRuntimeArtifactContract.brokerBootstrapProtocolVersion,
        },
        failureCode: 'native_runtime_broker_contract_mismatch',
      },
      {
        executablePath: plan.runnerDestinationPath,
        expected: {
          component: nativeRuntimeArtifactContract.runnerComponent,
          componentVersion: nativeRuntimeArtifactContract.runnerVersion,
          protocolVersion: nativeRuntimeArtifactContract.runnerProtocolVersion,
        },
        failureCode: 'native_runtime_runner_contract_mismatch',
      },
      {
        executablePath: plan.setupDestinationPath,
        expected: {
          component: nativeRuntimeArtifactContract.setupComponent,
          componentVersion: nativeRuntimeArtifactContract.setupVersion,
          protocolVersion: nativeRuntimeArtifactContract.setupProtocolVersion,
        },
        failureCode: 'native_runtime_setup_contract_mismatch',
      },
    ]
    for (const probe of contractProbes) probeRuntimeContract({ spawnSyncImpl, ...probe })

    const details = Object.freeze({
      arch: plan.arch,
      sourceSha256: sourceFingerprint,
      manifestSha256: bundle.manifestSha256,
      brokerSha256: bundle.artifactSha256['hbs-runtime-command-broker.exe'],
      runnerSha256: bundle.artifactSha256['hbs-runtime-command-runner.exe'],
      setupSha256: bundle.artifactSha256['hbs-windows-sandbox-setup.exe'],
      statePath: nativeRuntimeStatePath(plan),
    })
    if (requireState) validateState(details, fsImpl)
    return Object.freeze({ status: 'ready', ...details })
  } catch (error) {
    const reasonCode = error instanceof NativeRuntimeReadinessError
      ? error.code
      : 'native_runtime_readiness_check_failed'
    return Object.freeze({
      status: 'stale',
      reasonCode,
      message: error instanceof Error ? error.message : String(error),
    })
  }
}

function ensureNativeRuntimePlan(
  plan,
  {
    fsImpl = fs,
    spawnSyncImpl = childProcess.spawnSync,
    sourceFingerprint = computeNativeRuntimeSourceFingerprint(fsImpl),
    build = (value) => {
      executeBuildPlan(value, { fsImpl, spawnSyncImpl })
    },
    log = () => undefined,
  } = {},
) {
  const before = inspectNativeRuntimePlan(plan, {
    fsImpl,
    spawnSyncImpl,
    sourceFingerprint,
  })
  if (before.status === 'skipped') return Object.freeze({ action: 'skipped', readiness: before })
  if (before.status === 'ready') {
    log(`[native-runtime] ready (${plan.arch}); reusing verified artifacts`)
    return Object.freeze({ action: 'reused', readiness: before })
  }

  log(`[native-runtime] ${before.reasonCode}; preparing ${plan.arch} artifacts`)
  try {
    build(plan)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const reasonCode = /Cargo executable is unavailable/i.test(message)
      ? 'native_runtime_toolchain_missing'
      : 'native_runtime_build_failed'
    throw new NativeRuntimeReadinessError(reasonCode, message)
  }
  const built = inspectNativeRuntimePlan(plan, {
    fsImpl,
    spawnSyncImpl,
    sourceFingerprint,
    requireState: false,
  })
  if (built.status !== 'ready') {
    throw new NativeRuntimeReadinessError(
      'native_runtime_build_verification_failed',
      `Native runtime build verification failed: ${built.reasonCode}.`,
    )
  }
  writeNativeRuntimeState(built, fsImpl)
  const readiness = inspectNativeRuntimePlan(plan, {
    fsImpl,
    spawnSyncImpl,
    sourceFingerprint,
  })
  if (readiness.status !== 'ready') {
    throw new NativeRuntimeReadinessError(
      'native_runtime_state_verification_failed',
      `Native runtime state verification failed: ${readiness.reasonCode}.`,
    )
  }
  log(`[native-runtime] prepared and verified ${plan.arch} native bundle`)
  return Object.freeze({ action: 'built', readiness })
}

function inspectNativeRuntimeBundle(plan, fsImpl) {
  assertSupportedPlan(plan)
  if (!fsImpl.existsSync(plan.brokerManifestDestinationPath)) {
    throw new NativeRuntimeReadinessError('native_runtime_bundle_missing')
  }
  const manifestBytes = readStableRegularFile(
    fsImpl,
    plan.brokerManifestDestinationPath,
    MAX_NATIVE_MANIFEST_BYTES,
    'native_runtime_bundle_invalid',
  )
  let manifest
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'))
  } catch {
    throw new NativeRuntimeReadinessError('native_runtime_bundle_invalid')
  }
  if (
    !isRecord(manifest)
    || Object.keys(manifest).sort().join('\n') !== BUNDLE_MANIFEST_KEYS.join('\n')
    || manifest.schemaVersion !== nativeRuntimeArtifactContract.manifestSchemaVersion
    || manifest.bundleVersion !== nativeRuntimeArtifactContract.bundleVersion
    || manifest.arch !== plan.arch
    || manifest.provenanceRef !== `hbs-runtime-command-bundle:cargo-locked:0.1.0-s15:${plan.arch}`
    || !Array.isArray(manifest.artifacts)
    || manifest.artifacts.length !== nativeRuntimeArtifactContract.artifacts.length
  ) throw new NativeRuntimeReadinessError('native_runtime_bundle_invalid')

  const artifactSha256 = {}
  for (const [index, expectedContract] of nativeRuntimeArtifactContract.artifacts.entries()) {
    const expected = plan.artifacts[index]
    const observed = manifest.artifacts[index]
    if (
      !expected
      || !isRecord(observed)
      || Object.keys(observed).sort().join('\n') !== BUNDLE_ARTIFACT_KEYS.join('\n')
      || observed.component !== expectedContract.component
      || observed.componentVersion !== expectedContract.componentVersion
      || observed.fileName !== expectedContract.fileName
      || typeof observed.sha256 !== 'string'
      || !/^[a-f0-9]{64}$/.test(observed.sha256)
    ) throw new NativeRuntimeReadinessError('native_runtime_bundle_invalid')
    const executable = readStableRegularFile(
      fsImpl,
      expected.destinationPath,
      MAX_NATIVE_ARTIFACT_BYTES,
      'native_runtime_bundle_invalid',
    )
    if (!portableExecutableMachineMatches(executable, plan.arch)) {
      throw new NativeRuntimeReadinessError('native_runtime_bundle_invalid')
    }
    const sha256 = crypto.createHash('sha256').update(executable).digest('hex')
    if (sha256 !== observed.sha256) {
      throw new NativeRuntimeReadinessError('native_runtime_bundle_invalid')
    }
    artifactSha256[expected.fileName] = sha256
  }
  return Object.freeze({
    manifestSha256: crypto.createHash('sha256').update(manifestBytes).digest('hex'),
    artifactSha256: Object.freeze(artifactSha256),
  })
}

function readStableRegularFile(fsImpl, filePath, maxBytes, invalidCode) {
  if (!fsImpl.existsSync(filePath)) throw new NativeRuntimeReadinessError('native_runtime_bundle_missing')
  const before = typeof fsImpl.lstatSync === 'function'
    ? fsImpl.lstatSync(filePath)
    : fsImpl.statSync(filePath)
  if (
    !before.isFile()
    || before.isSymbolicLink?.()
    || before.nlink !== 1
    || before.size < 2
    || before.size > maxBytes
  ) throw new NativeRuntimeReadinessError(invalidCode)
  if (
    typeof fsImpl.realpathSync === 'function'
    && !sameWindowsPath(fsImpl.realpathSync(filePath), filePath)
  ) throw new NativeRuntimeReadinessError(invalidCode)
  const bytes = fsImpl.readFileSync(filePath)
  const after = typeof fsImpl.lstatSync === 'function'
    ? fsImpl.lstatSync(filePath)
    : fsImpl.statSync(filePath)
  if (
    !Buffer.isBuffer(bytes)
    || bytes.length !== before.size
    || !sameFileMetadata(before, after)
  ) throw new NativeRuntimeReadinessError(invalidCode)
  return bytes
}

function sameFileMetadata(left, right) {
  return left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs
    && left.birthtimeMs === right.birthtimeMs
    && left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.nlink === right.nlink
}

function sameWindowsPath(left, right) {
  const normalize = (value) => path.win32.normalize(value).replace(/^\\\\\?\\/, '').toLowerCase()
  return normalize(left) === normalize(path.win32.resolve(right))
}

function portableExecutableMachineMatches(bytes, arch) {
  if (bytes.length < 0x46 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return false
  const peOffset = bytes.readUInt32LE(0x3c)
  if (peOffset < 0x40 || peOffset + 6 > bytes.length) return false
  if (!bytes.subarray(peOffset, peOffset + 4).equals(Buffer.from('PE\0\0', 'binary'))) return false
  return bytes.readUInt16LE(peOffset + 4) === (arch === 'x64' ? 0x8664 : 0xaa64)
}

function probeRuntimeContract(input) {
  const result = input.spawnSyncImpl(input.executablePath, ['--runtime-contract'], {
    encoding: 'utf8',
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
    timeout: CONTRACT_PROBE_TIMEOUT_MS,
  })
  if (result?.error || result?.status !== 0 || typeof result?.stdout !== 'string') {
    throw new NativeRuntimeReadinessError(input.failureCode)
  }
  let observed
  try {
    observed = JSON.parse(result.stdout.trim())
  } catch {
    throw new NativeRuntimeReadinessError(input.failureCode)
  }
  if (
    !isRecord(observed)
    || Object.keys(observed).sort().join('\n') !== Object.keys(input.expected).sort().join('\n')
    || Object.entries(input.expected).some(([key, value]) => observed[key] !== value)
  ) {
    throw new NativeRuntimeReadinessError(input.failureCode)
  }
}

function validateState(details, fsImpl) {
  const statePath = details.statePath
  if (!fsImpl.existsSync(statePath)) {
    throw new NativeRuntimeReadinessError('native_runtime_state_missing')
  }
  let state
  try {
    const bytes = fsImpl.readFileSync(statePath)
    if (!Buffer.isBuffer(bytes) || bytes.length < 2 || bytes.length > 16 * 1024) {
      throw new Error('invalid state size')
    }
    state = JSON.parse(bytes.toString('utf8'))
  } catch {
    throw new NativeRuntimeReadinessError('native_runtime_state_invalid')
  }
  const expected = {
    schemaVersion: STATE_SCHEMA_VERSION,
    arch: details.arch,
    sourceSha256: details.sourceSha256,
    manifestSha256: details.manifestSha256,
    brokerSha256: details.brokerSha256,
    runnerSha256: details.runnerSha256,
    setupSha256: details.setupSha256,
  }
  if (
    !isRecord(state)
    || Object.keys(state).sort().join('\n') !== Object.keys(expected).sort().join('\n')
    || Object.entries(expected).some(([key, value]) => state[key] !== value)
  ) {
    const sourceChanged = isRecord(state)
      && typeof state.sourceSha256 === 'string'
      && state.sourceSha256 !== details.sourceSha256
    throw new NativeRuntimeReadinessError(
      sourceChanged ? 'native_runtime_source_changed' : 'native_runtime_state_invalid',
    )
  }
}

function writeNativeRuntimeState(details, fsImpl = fs) {
  const statePath = details.statePath
  const stateDirectory = path.dirname(statePath)
  const temporaryPath = `${statePath}.tmp`
  const state = {
    schemaVersion: STATE_SCHEMA_VERSION,
    arch: details.arch,
    sourceSha256: details.sourceSha256,
    manifestSha256: details.manifestSha256,
    brokerSha256: details.brokerSha256,
    runnerSha256: details.runnerSha256,
    setupSha256: details.setupSha256,
  }
  fsImpl.mkdirSync(stateDirectory, { recursive: true })
  fsImpl.rmSync(temporaryPath, { force: true })
  fsImpl.writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, {
    encoding: 'utf8',
    flag: 'wx',
  })
  fsImpl.rmSync(statePath, { force: true })
  fsImpl.renameSync(temporaryPath, statePath)
}

function nativeRuntimeStatePath(plan) {
  const buildRoot = path.dirname(path.dirname(path.dirname(plan.destinationPath)))
  return path.join(buildRoot, 'native-runtime', `win32-${plan.arch}`, 'state.json')
}

function computeNativeRuntimeSourceFingerprint(fsImpl = fs) {
  const sourceRoot = path.join(repoRoot, 'native', 'runtime-command-broker')
  const files = [
    path.join(sourceRoot, 'Cargo.toml'),
    path.join(sourceRoot, 'Cargo.lock'),
    path.join(sourceRoot, 'build.rs'),
    path.join(sourceRoot, 'hbs-windows-sandbox-setup.manifest'),
    path.join(repoRoot, 'scripts', 'build', 'build-runtime-command-broker.cjs'),
    path.join(repoRoot, 'scripts', 'build', 'cargo-release.cjs'),
    path.join(repoRoot, 'scripts', 'build', 'ensure-native-runtime.cjs'),
    path.join(repoRoot, 'scripts', 'build', 'prepare-user-terminal-conpty.cjs'),
    path.join(repoRoot, 'third_party', 'microsoft-conpty', 'manifest.json'),
    ...collectFiles(path.join(sourceRoot, 'src'), fsImpl, (candidate) => candidate.endsWith('.rs')),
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

function collectFiles(root, fsImpl, include) {
  const output = []
  for (const entry of fsImpl.readdirSync(root, { withFileTypes: true })) {
    const candidate = path.join(root, entry.name)
    if (entry.isDirectory()) output.push(...collectFiles(candidate, fsImpl, include))
    else if (entry.isFile() && include(candidate)) output.push(candidate)
  }
  return output
}

function assertSupportedPlan(plan) {
  if (plan.arch !== 'x64' && plan.arch !== 'arm64') {
    throw new NativeRuntimeReadinessError('native_runtime_arch_unsupported')
  }
  for (const candidate of [
    plan.destinationPath,
    plan.runnerDestinationPath,
    plan.setupDestinationPath,
    plan.brokerManifestDestinationPath,
  ]) {
    if (typeof candidate !== 'string' || !path.win32.isAbsolute(candidate)) {
      throw new NativeRuntimeReadinessError('native_runtime_plan_invalid')
    }
  }
  if (
    !Array.isArray(plan.artifacts)
    || plan.artifacts.length !== nativeRuntimeArtifactContract.artifacts.length
    || plan.artifacts.some((artifact, index) => {
      const expected = nativeRuntimeArtifactContract.artifacts[index]
      return !expected
        || artifact.component !== expected.component
        || artifact.componentVersion !== expected.componentVersion
        || artifact.binName !== expected.binName
        || artifact.fileName !== expected.fileName
        || typeof artifact.destinationPath !== 'string'
        || !path.win32.isAbsolute(artifact.destinationPath)
    })
  ) throw new NativeRuntimeReadinessError('native_runtime_plan_invalid')
  const expectedDestinations = [
    plan.destinationPath,
    plan.runnerDestinationPath,
    plan.setupDestinationPath,
    ...['conpty.dll', 'OpenConsole.exe'].map(name => path.join(path.dirname(plan.destinationPath), name)),
  ]
  if (
    plan.artifacts.some((artifact, index) => (
      !sameWindowsPath(artifact.destinationPath, expectedDestinations[index])
    ))
    || path.win32.basename(plan.brokerManifestDestinationPath).toLowerCase()
      !== 'hbs-runtime-command-broker.manifest.json'
    || !sameWindowsPath(
      path.win32.dirname(plan.brokerManifestDestinationPath),
      path.win32.dirname(plan.destinationPath),
    )
  ) throw new NativeRuntimeReadinessError('native_runtime_plan_invalid')
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

const { computeBergamotSidecarSourceFingerprint, prepareBergamotSidecar } = require('./build-bergamot-sidecar.cjs')
const { preparePosixDocuments } = require('./prepare-posix-documents.cjs')
const { prepareLinuxNode } = require('./prepare-linux-node.cjs')

function prepareLinuxCommandGuard() {
  const output = path.join(repoRoot, 'build', 'linux-command-sandbox', `linux-${process.arch}`)
  const binary = path.join(output, 'hbs-linux-guard')
  const candidate = `${binary}.${process.pid}.tmp`
  fs.mkdirSync(output, { recursive: true })
  try {
    childProcess.execFileSync('cc', [
      '-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-fstack-protector-strong', '-D_FORTIFY_SOURCE=2',
      '-Wl,-z,relro,-z,now', '-o', candidate, path.join(repoRoot, 'native', 'linux-command-sandbox', 'guard.c'),
    ], { cwd: repoRoot, stdio: 'inherit' })
    fs.renameSync(candidate, binary)
  } finally { fs.rmSync(candidate, { force: true }) }
}

async function beforePack(context) {
  require('./ensure-electron-native.cjs').ensureElectronNative()
  fs.mkdirSync(path.join(repoRoot, 'build', 'document-components'), { recursive: true })
  await prepareBundledBergamot({ log: console.log })
  if (context?.electronPlatformName === 'linux' || context?.electronPlatformName === 'darwin') {
    await preparePosixDocuments()
  }
  if (context?.electronPlatformName === 'linux') {
    prepareLinuxCommandGuard()
    await prepareLinuxNode()
  }
  if (context?.electronPlatformName !== 'win32') return
  const setupShell = path.join(repoRoot, 'build', 'installer', 'HbsSetup.exe')
  const launcher = path.join(repoRoot, 'build', 'installer', 'launcher', '鸿宝书.exe')
  const { compileInstaller, compileLauncher } = require('./build-windows-installer.cjs')
  compileInstaller(setupShell)
  compileLauncher(launcher)
  for (const binary of [setupShell, launcher]) {
    if (context.packager.forceCodeSigning && !(await context.packager.signIf(binary))) {
      throw new Error('Failed to sign Windows setup component: ' + path.basename(binary))
    }
  }
  const plan = createElectronBuilderPlan(context)
  prepareBergamotSidecar(plan.arch)
  ensureNativeRuntimePlan(plan, { log: console.log })
  ensureComputerUseSidecarPlan(createElectronBuilderComputerUseSidecarPlan(context), { log: console.log })
  await prepareBundledPowerShell(resolveElectronBuilderPowerShellArch(context), { log: console.log })
}

module.exports = {
  NativeRuntimeReadinessError,
  computeNativeRuntimeSourceFingerprint,
  ensureNativeRuntimePlan,
  inspectNativeRuntimeBundle,
  inspectNativeRuntimePlan,
  nativeRuntimeStatePath,
  probeRuntimeContract,
  writeNativeRuntimeState,
  default: beforePack,
}

if (require.main === module) {
  try {
    if (process.argv.length === 3 && process.argv[2] === '--cache-keys') {
      // Use the same inputs as local validation. A desktop version bump does not change native code.
      const prefix = `hbs-native-v2-${process.platform}-${process.arch}-${process.env.ImageVersion || 'local'}`
      console.log(`broker=${prefix}-broker-${computeNativeRuntimeSourceFingerprint()}`)
      console.log(`desktop=${prefix}-desktop-${computeComputerUseSidecarSourceFingerprint()}`)
      console.log(`bergamot=${prefix}-bergamot-${computeBergamotSidecarSourceFingerprint()}`)
    } else if (process.argv.length !== 2) {
      throw new Error('usage: node scripts/build/ensure-native-runtime.cjs [--cache-keys]')
    } else if (process.platform === 'linux') {
      prepareLinuxCommandGuard()
    } else if (process.platform !== 'win32') {
      console.log('[native-runtime] non-Windows development host; native runtime preparation skipped')
    } else {
      fs.mkdirSync(path.join(repoRoot, 'build', 'document-components'), { recursive: true })
      prepareBergamotSidecar()
      ensureNativeRuntimePlan(createBuildPlan(), { log: console.log })
      ensureComputerUseSidecarPlan(createComputerUseSidecarPlan(), { log: console.log })
    }
  } catch (error) {
    const reasonCode = error instanceof NativeRuntimeReadinessError
      ? error.code
      : 'native_runtime_prepare_failed'
    console.error(`[native-runtime] ${reasonCode}: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  }
}
