// SPDX-License-Identifier: MPL-2.0
import { createHash } from 'crypto'
import type { BigIntStats, Stats } from 'fs'
import { lstat, open, realpath } from 'fs/promises'
import path from 'path'

const RUNTIME_COMMAND_BROKER_FILE_NAME = 'hbs-runtime-command-broker.exe'
const RUNTIME_COMMAND_RUNNER_FILE_NAME = 'hbs-runtime-command-runner.exe'
const WINDOWS_SANDBOX_SETUP_FILE_NAME = 'hbs-windows-sandbox-setup.exe'
const RUNTIME_COMMAND_BROKER_MANIFEST_FILE_NAME = 'hbs-runtime-command-broker.manifest.json'
const RUNTIME_COMMAND_BUNDLE_VERSION = 'hbs-runtime-command-bundle 0.1.0-s15'
const RUNTIME_COMMAND_BROKER_VERSION = 'hbs-runtime-command-broker 0.1.4-s22'
const RUNTIME_COMMAND_RUNNER_VERSION = 'hbs-runtime-command-runner 0.1.0-s10'
const WINDOWS_SANDBOX_SETUP_VERSION = 'hbs-windows-sandbox-setup 0.1.0-s3'
const MAX_RUNTIME_COMMAND_BROKER_BYTES = 64 * 1024 * 1024
const MAX_RUNTIME_COMMAND_BROKER_MANIFEST_BYTES = 16 * 1024
const SHA256_HEX = /^[a-f0-9]{64}$/
const RUNTIME_COMMAND_BUNDLE_ARTIFACTS = Object.freeze([
  Object.freeze({
    component: 'runtime-command-broker',
    componentVersion: RUNTIME_COMMAND_BROKER_VERSION,
    fileName: RUNTIME_COMMAND_BROKER_FILE_NAME,
  }),
  Object.freeze({
    component: 'windows-sandbox-runner',
    componentVersion: RUNTIME_COMMAND_RUNNER_VERSION,
    fileName: RUNTIME_COMMAND_RUNNER_FILE_NAME,
  }),
  Object.freeze({
    component: 'windows-sandbox-setup',
    componentVersion: WINDOWS_SANDBOX_SETUP_VERSION,
    fileName: WINDOWS_SANDBOX_SETUP_FILE_NAME,
  }),
  Object.freeze({ component: 'user-terminal-conpty', componentVersion: 'Microsoft.Windows.Console.ConPTY 1.25.260930003', fileName: 'conpty.dll' }),
  Object.freeze({ component: 'user-terminal-console-host', componentVersion: 'Microsoft.Windows.Console.ConPTY 1.25.260930003', fileName: 'OpenConsole.exe' }),
] as const)

export interface RuntimeCommandBrokerFileIdentity {
  realPath: string
  size: number
  mtimeMs: number
  ctimeMs: number
  birthtimeMs: number
  dev: number
  ino: number
  mode: number
  nlink: number
}

export interface RuntimeCommandBrokerWorkerAuthority {
  source: 'packaged' | 'development'
  arch: 'x64' | 'arm64'
  rootPath: string
  workerPath: string
  runnerPath: string
  setupPath: string
  manifestPath: string
  bundleVersion: string
  brokerVersion: string
  sha256: string
  runnerSha256: string
  setupSha256: string
  manifestSha256: string
  workerIdentity: RuntimeCommandBrokerFileIdentity
  runnerIdentity: RuntimeCommandBrokerFileIdentity
  setupIdentity: RuntimeCommandBrokerFileIdentity
  manifestIdentity: RuntimeCommandBrokerFileIdentity
  rootIdentity: RuntimeCommandBrokerFileIdentity
  userTerminalComponents: Array<{ sha256: string; identity: RuntimeCommandBrokerFileIdentity }>
  packagedAuthorityBaseIdentity?: RuntimeCommandBrokerFileIdentity
  packagedRootParentIdentity?: RuntimeCommandBrokerFileIdentity
}

export interface RuntimeCommandBrokerWorkerVerificationOptions {
  source?: 'packaged' | 'development'
  packagedAuthorityBase?: string
  expectedAuthority?: RuntimeCommandBrokerWorkerAuthority
}

/**
 * Verifies the complete fixed-name native runtime bundle before the broker is
 * spawned. Every executable is checked against the bundle manifest, PE
 * architecture, and cached stable filesystem identity without spawning external
 * PowerShell ACL probes or rejecting Administrator user sessions.
 */
export async function verifyRuntimeCommandBrokerWorker(
  workerPath: string,
  expectedArch: string = process.arch,
  options: RuntimeCommandBrokerWorkerVerificationOptions = {},
): Promise<RuntimeCommandBrokerWorkerAuthority> {
  if (
    !path.win32.isAbsolute(workerPath)
    || path.win32.basename(workerPath).toLowerCase() !== RUNTIME_COMMAND_BROKER_FILE_NAME
    || !['x64', 'arm64'].includes(expectedArch)
  ) throw new Error('runtime command broker worker identity is invalid')

  const manifestPath = path.win32.join(
    path.win32.dirname(workerPath),
    RUNTIME_COMMAND_BROKER_MANIFEST_FILE_NAME,
  )
  const rootPath = path.win32.dirname(workerPath)
  const runnerPath = path.win32.join(rootPath, RUNTIME_COMMAND_RUNNER_FILE_NAME)
  const setupPath = path.win32.join(rootPath, WINDOWS_SANDBOX_SETUP_FILE_NAME)
  const userTerminalPaths = ['conpty.dll', 'OpenConsole.exe'].map(name => path.win32.join(rootPath, name))
  const source = options.source ?? 'development'
  const packagedRootParent = source === 'packaged' ? path.win32.dirname(rootPath) : undefined
  const packagedAuthorityBase = source === 'packaged' ? options.packagedAuthorityBase : undefined
  if (
    source === 'packaged'
    && (
      !packagedAuthorityBase
      || !path.win32.isAbsolute(packagedAuthorityBase)
      || !sameWindowsPath(path.win32.dirname(packagedRootParent!), packagedAuthorityBase)
      || path.win32.basename(packagedRootParent!).toLowerCase() !== 'runtime-command-broker'
      || path.win32.basename(rootPath).toLowerCase() !== `win32-${expectedArch}`
    )
  ) throw new Error('runtime command broker packaged authority root is invalid')

  const authorityPaths = [
    rootPath,
    workerPath,
    runnerPath,
    setupPath,
    manifestPath,
    ...userTerminalPaths,
    ...(packagedRootParent ? [packagedRootParent] : []),
    ...(packagedAuthorityBase ? [packagedAuthorityBase] : []),
  ]
  const initialMetadata = await Promise.all(authorityPaths.map((candidate) => lstat(candidate)))
  const [
    rootMetadata,
    workerMetadata,
    runnerMetadata,
    setupMetadata,
    manifestMetadata,
    conptyMetadata,
    consoleMetadata,
  ] = initialMetadata
  const executableMetadata = [workerMetadata, runnerMetadata, setupMetadata, conptyMetadata, consoleMetadata]
  if (
    !rootMetadata?.isDirectory()
    || rootMetadata.isSymbolicLink()
    || executableMetadata.some((metadata) => (
      !metadata?.isFile()
      || metadata.isSymbolicLink()
      || metadata.nlink !== 1
      || metadata.size < 2
      || metadata.size > MAX_RUNTIME_COMMAND_BROKER_BYTES
    ))
    || !manifestMetadata?.isFile()
    || manifestMetadata.isSymbolicLink()
    || manifestMetadata.nlink !== 1
    || manifestMetadata.size < 2
    || manifestMetadata.size > MAX_RUNTIME_COMMAND_BROKER_MANIFEST_BYTES
    || initialMetadata.slice(7).some((metadata) => (
      !metadata.isDirectory() || metadata.isSymbolicLink()
    ))
  ) throw new Error('runtime command broker worker authority is invalid')

  const canonicalPaths = await Promise.all(authorityPaths.map((candidate) => realpath(candidate)))
  if (canonicalPaths.some((canonical, index) => !sameWindowsPath(canonical, authorityPaths[index]!))) {
    throw new Error('runtime command broker worker authority crosses a reparse point')
  }

  const executablePaths = [workerPath, runnerPath, setupPath, ...userTerminalPaths]
  const canonicalExecutablePaths = [1, 2, 3, 5, 6].map((index) => canonicalPaths[index]!)
  const initialExecutableBigIntStats = await Promise.all(
    executablePaths.map((candidate) => lstat(candidate, { bigint: true })),
  )
  const [executableInspections, manifestBytes] = await Promise.all([
    Promise.all(executablePaths.map(async (candidate, index) => {
      const canonicalCandidate = canonicalExecutablePaths[index]!
      const initialBigInt = initialExecutableBigIntStats[index]!
      const cached = readCachedVerifiedBundleExecutable(canonicalCandidate, initialBigInt)
      if (cached) return { ...cached, bytesLength: executableMetadata[index]!.size, fromCache: true }
      const bytes = await readBoundedRuntimeCommandBrokerFile(
        candidate,
        MAX_RUNTIME_COMMAND_BROKER_BYTES,
        executableMetadata[index]!.size,
      )
      const finalBigInt = await lstat(candidate, { bigint: true })
      if (!sameBigIntExecutableSnapshot(initialBigInt, finalBigInt)) {
        throw new Error('runtime command broker worker bytes are invalid')
      }
      const sha256 = createHash('sha256').update(bytes).digest('hex')
      const peArch = detectRuntimeCommandBrokerPeArch(bytes)
      if (bytes.length === executableMetadata[index]!.size) {
        rememberVerifiedBundleExecutable(canonicalCandidate, finalBigInt, { sha256, peArch })
      }
      return { sha256, peArch, bytesLength: bytes.length, fromCache: false }
    })),
    readBoundedRuntimeCommandBrokerFile(
      manifestPath,
      MAX_RUNTIME_COMMAND_BROKER_MANIFEST_BYTES,
      manifestMetadata.size,
    ),
  ])
  const currentMetadata = await Promise.all(authorityPaths.map((candidate) => lstat(candidate)))
  if (
    currentMetadata.some((metadata, index) => (
      !sameRuntimeCommandBrokerFileSystemIdentity(initialMetadata[index]!, metadata)
    ))
    || executableInspections.some((inspection, index) => (
      inspection.bytesLength !== executableMetadata[index]!.size
    ))
    || manifestBytes.length !== manifestMetadata.size
  ) throw new Error('runtime command broker worker bytes are invalid')

  let manifest: unknown
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'))
  } catch {
    throw new Error('runtime command broker identity manifest is invalid')
  }
  const expectedKeys = [
    'arch',
    'artifacts',
    'bundleVersion',
    'provenanceRef',
    'schemaVersion',
  ]
  if (
    !isRecord(manifest)
    || Object.keys(manifest).sort().join('\n') !== expectedKeys.join('\n')
    || manifest.schemaVersion !== 2
    || manifest.bundleVersion !== RUNTIME_COMMAND_BUNDLE_VERSION
    || manifest.arch !== expectedArch
    || manifest.provenanceRef
      !== `hbs-runtime-command-bundle:cargo-locked:0.1.0-s15:${expectedArch}`
    || !Array.isArray(manifest.artifacts)
    || manifest.artifacts.length !== RUNTIME_COMMAND_BUNDLE_ARTIFACTS.length
  ) throw new Error('runtime command broker identity manifest is invalid')

  const artifactSha256: string[] = []
  for (const [index, expected] of RUNTIME_COMMAND_BUNDLE_ARTIFACTS.entries()) {
    const observed = manifest.artifacts[index]
    const inspection = executableInspections[index]!
    if (
      !isRecord(observed)
      || Object.keys(observed).sort().join('\n') !== [
        'component', 'componentVersion', 'fileName', 'sha256',
      ].join('\n')
      || observed.component !== expected.component
      || observed.componentVersion !== expected.componentVersion
      || observed.fileName !== expected.fileName
      || typeof observed.sha256 !== 'string'
      || !SHA256_HEX.test(observed.sha256)
    ) throw new Error('runtime command broker identity manifest is invalid')
    if (inspection.sha256 !== observed.sha256) {
      throw new Error(`${expected.component} executable digest does not match its identity manifest`)
    }
    if (inspection.peArch !== expectedArch) {
      throw new Error(`${expected.component} PE machine does not match ${expectedArch} architecture`)
    }
    artifactSha256.push(inspection.sha256)
  }

  const authority: RuntimeCommandBrokerWorkerAuthority = {
    source,
    arch: expectedArch as 'x64' | 'arm64',
    rootPath: canonicalPaths[0]!,
    workerPath: canonicalPaths[1]!,
    runnerPath: canonicalPaths[2]!,
    setupPath: canonicalPaths[3]!,
    manifestPath: canonicalPaths[4]!,
    bundleVersion: RUNTIME_COMMAND_BUNDLE_VERSION,
    brokerVersion: RUNTIME_COMMAND_BROKER_VERSION,
    sha256: artifactSha256[0]!,
    runnerSha256: artifactSha256[1]!,
    setupSha256: artifactSha256[2]!,
    manifestSha256: createHash('sha256').update(manifestBytes).digest('hex'),
    rootIdentity: runtimeCommandBrokerFileIdentity(canonicalPaths[0]!, currentMetadata[0]!),
    workerIdentity: runtimeCommandBrokerFileIdentity(canonicalPaths[1]!, currentMetadata[1]!),
    runnerIdentity: runtimeCommandBrokerFileIdentity(canonicalPaths[2]!, currentMetadata[2]!),
    setupIdentity: runtimeCommandBrokerFileIdentity(canonicalPaths[3]!, currentMetadata[3]!),
    manifestIdentity: runtimeCommandBrokerFileIdentity(canonicalPaths[4]!, currentMetadata[4]!),
    userTerminalComponents: [5, 6].map((index, offset) => ({
      sha256: artifactSha256[3 + offset]!, identity: runtimeCommandBrokerFileIdentity(canonicalPaths[index]!, currentMetadata[index]!),
    })),
    ...(packagedRootParent
      ? {
          packagedRootParentIdentity: runtimeCommandBrokerFileIdentity(
            canonicalPaths[7]!,
            currentMetadata[7]!,
          ),
        }
      : {}),
    ...(packagedAuthorityBase
      ? {
          packagedAuthorityBaseIdentity: runtimeCommandBrokerFileIdentity(
            canonicalPaths[8]!,
            currentMetadata[8]!,
          ),
        }
      : {}),
  }
  if (options.expectedAuthority && !sameRuntimeCommandBrokerAuthority(
    authority,
    options.expectedAuthority,
  )) {
    throw new Error('runtime command broker executable authority changed before spawn')
  }
  return authority
}

async function readBoundedRuntimeCommandBrokerFile(
  candidate: string,
  maxBytes: number,
  expectedBytes: number,
): Promise<Buffer> {
  if (
    !Number.isSafeInteger(expectedBytes)
    || expectedBytes <= 0
    || expectedBytes > maxBytes
  ) throw new Error('runtime command broker expected authority file size is invalid')
  const handle = await open(candidate, 'r')
  try {
    // Allocate from the already bounded lstat size, not from the 64 MiB safety
    // ceiling. The extra byte still detects growth between metadata and read.
    const bytes = Buffer.alloc(expectedBytes + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset === 0 || offset > maxBytes) {
      throw new Error('runtime command broker bounded authority file size is invalid')
    }
    return bytes.subarray(0, offset)
  } finally {
    await handle.close()
  }
}

const SETTLED_BUNDLE_TIMESTAMP_GUARD_NS = 100_000_000n
const MAX_VERIFIED_BUNDLE_EXECUTABLE_CACHE_ENTRIES = 32

interface CachedBundleExecutableDigest {
  readonly stats: BigIntStats
  readonly sha256: string
  readonly peArch: 'x64' | 'arm64' | null
}

const verifiedBundleExecutableCache = new Map<string, CachedBundleExecutableDigest>()

function normalizeBundleCacheKey(canonicalPath: string): string {
  return path.win32.normalize(canonicalPath).replace(/^\\\\\?\\/, '').toLowerCase()
}

function sameBigIntExecutableSnapshot(left: BigIntStats, right: BigIntStats): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.nlink === right.nlink
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs
    && left.birthtimeNs === right.birthtimeNs
}

function isSettledBigIntExecutableTimestamp(stats: BigIntStats): boolean {
  const nowNs = BigInt(Date.now()) * 1_000_000n
  const newestChangeNs = stats.mtimeNs > stats.ctimeNs ? stats.mtimeNs : stats.ctimeNs
  const latestNs = stats.birthtimeNs > newestChangeNs ? stats.birthtimeNs : newestChangeNs
  return latestNs > 0n && nowNs >= latestNs + SETTLED_BUNDLE_TIMESTAMP_GUARD_NS
}

function readCachedVerifiedBundleExecutable(
  canonicalPath: string,
  stats: BigIntStats,
): Readonly<{ sha256: string; peArch: 'x64' | 'arm64' | null }> | undefined {
  if (stats.nlink !== 1n || !isSettledBigIntExecutableTimestamp(stats)) return undefined
  const key = normalizeBundleCacheKey(canonicalPath)
  const cached = verifiedBundleExecutableCache.get(key)
  if (!cached || !sameBigIntExecutableSnapshot(cached.stats, stats)) return undefined
  return { sha256: cached.sha256, peArch: cached.peArch }
}

function rememberVerifiedBundleExecutable(
  canonicalPath: string,
  stats: BigIntStats,
  result: Readonly<{ sha256: string; peArch: 'x64' | 'arm64' | null }>,
): void {
  if (stats.nlink !== 1n || !isSettledBigIntExecutableTimestamp(stats)) return
  const key = normalizeBundleCacheKey(canonicalPath)
  if (!verifiedBundleExecutableCache.has(key)
    && verifiedBundleExecutableCache.size >= MAX_VERIFIED_BUNDLE_EXECUTABLE_CACHE_ENTRIES) {
    const oldestKey = verifiedBundleExecutableCache.keys().next().value
    if (oldestKey !== undefined) verifiedBundleExecutableCache.delete(oldestKey)
  }
  verifiedBundleExecutableCache.set(key, {
    stats,
    sha256: result.sha256,
    peArch: result.peArch,
  })
}

function detectRuntimeCommandBrokerPeArch(bytes: Buffer): 'x64' | 'arm64' | null {
  if (bytes.length < 0x40 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return null
  const peOffset = bytes.readUInt32LE(0x3c)
  if (peOffset < 0x40 || peOffset + 6 > bytes.length) return null
  if (!bytes.subarray(peOffset, peOffset + 4).equals(Buffer.from('PE\0\0', 'binary'))) return null
  const machine = bytes.readUInt16LE(peOffset + 4)
  return machine === 0x8664 ? 'x64' : machine === 0xaa64 ? 'arm64' : null
}

function sameRuntimeCommandBrokerFileSystemIdentity(left: Stats, right: Stats): boolean {
  return left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs
    && left.birthtimeMs === right.birthtimeMs
    && left.dev === right.dev
    && left.ino === right.ino
    && left.mode === right.mode
    && left.nlink === right.nlink
}

function runtimeCommandBrokerFileIdentity(
  realPathValue: string,
  metadata: Stats,
): RuntimeCommandBrokerFileIdentity {
  return {
    realPath: realPathValue,
    size: metadata.size,
    mtimeMs: metadata.mtimeMs,
    ctimeMs: metadata.ctimeMs,
    birthtimeMs: metadata.birthtimeMs,
    dev: metadata.dev,
    ino: metadata.ino,
    mode: metadata.mode,
    nlink: metadata.nlink,
  }
}

function sameRuntimeCommandBrokerAuthority(
  current: RuntimeCommandBrokerWorkerAuthority,
  expected: RuntimeCommandBrokerWorkerAuthority,
): boolean {
  return current.source === expected.source
    && current.arch === expected.arch
    && current.bundleVersion === expected.bundleVersion
    && current.brokerVersion === expected.brokerVersion
    && current.sha256 === expected.sha256
    && current.runnerSha256 === expected.runnerSha256
    && current.setupSha256 === expected.setupSha256
    && current.manifestSha256 === expected.manifestSha256
    && sameWindowsPath(current.rootPath, expected.rootPath)
    && sameWindowsPath(current.workerPath, expected.workerPath)
    && sameWindowsPath(current.runnerPath, expected.runnerPath)
    && sameWindowsPath(current.setupPath, expected.setupPath)
    && sameWindowsPath(current.manifestPath, expected.manifestPath)
    && sameRuntimeCommandBrokerIdentity(current.rootIdentity, expected.rootIdentity)
    && sameRuntimeCommandBrokerIdentity(current.workerIdentity, expected.workerIdentity)
    && sameRuntimeCommandBrokerIdentity(current.runnerIdentity, expected.runnerIdentity)
    && sameRuntimeCommandBrokerIdentity(current.setupIdentity, expected.setupIdentity)
    && sameRuntimeCommandBrokerIdentity(current.manifestIdentity, expected.manifestIdentity)
    && current.userTerminalComponents.length === expected.userTerminalComponents.length
    && current.userTerminalComponents.every((component, index) => {
      const prior = expected.userTerminalComponents[index]!
      return component.sha256 === prior.sha256 && sameRuntimeCommandBrokerIdentity(component.identity, prior.identity)
    })
    && optionalRuntimeCommandBrokerIdentityEquals(
      current.packagedAuthorityBaseIdentity,
      expected.packagedAuthorityBaseIdentity,
    )
    && optionalRuntimeCommandBrokerIdentityEquals(
      current.packagedRootParentIdentity,
      expected.packagedRootParentIdentity,
    )
}

function optionalRuntimeCommandBrokerIdentityEquals(
  current: RuntimeCommandBrokerFileIdentity | undefined,
  expected: RuntimeCommandBrokerFileIdentity | undefined,
): boolean {
  return current === undefined && expected === undefined
    || current !== undefined && expected !== undefined
      && sameRuntimeCommandBrokerIdentity(current, expected)
}

function sameRuntimeCommandBrokerIdentity(
  current: RuntimeCommandBrokerFileIdentity,
  expected: RuntimeCommandBrokerFileIdentity,
): boolean {
  return sameWindowsPath(current.realPath, expected.realPath)
    && current.size === expected.size
    && current.mtimeMs === expected.mtimeMs
    && current.ctimeMs === expected.ctimeMs
    && current.birthtimeMs === expected.birthtimeMs
    && current.dev === expected.dev
    && current.ino === expected.ino
    && current.mode === expected.mode
    && current.nlink === expected.nlink
}

function sameWindowsPath(left: string, right: string): boolean {
  const normalize = (value: string) => path.win32.normalize(value)
    .replace(/^\\\\\?\\/, '')
    .toLowerCase()
  return normalize(left) === normalize(path.win32.resolve(right))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
