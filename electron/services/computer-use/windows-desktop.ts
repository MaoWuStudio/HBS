// SPDX-License-Identifier: MPL-2.0
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as fsPromises from 'node:fs/promises'
import path from 'node:path'
import type { ComputerUseSidecarPathOptions } from './desktop-backend'
import { isRecord } from './computer-use-utils'

const SIDECAR_COMPONENT = 'hbs-cu-sidecar'
const SIDECAR_PROTOCOL_VERSION = 1
const SIDECAR_MANIFEST_SCHEMA_VERSION = 1
const SIDECAR_FILE_NAME = 'hbs-cu-sidecar.exe'
const SIDECAR_MANIFEST_FILE_NAME = 'hbs-cu-sidecar.manifest.json'
const MAX_SIDECAR_BINARY_BYTES = 64 * 1024 * 1024
const MAX_SIDECAR_MANIFEST_BYTES = 16 * 1024

interface VerifiedBinaryCacheEntry {
  readonly canonicalPath: string
  readonly size: number
  readonly mtimeMs: number
  readonly sha256: string
  readonly manifestPath: string | null
  readonly manifestSize: number | null
  readonly manifestMtimeMs: number | null
  contractProbed: boolean
}

const verifiedBinaryCache = new Map<string, VerifiedBinaryCacheEntry>()
const inFlightContractProbes = new Map<string, Promise<void>>()

function sameWindowsPath(left: string, right: string): boolean {
  return path.win32.resolve(left).replace(/^\\\\\?\\/, '').toLocaleLowerCase()
    === path.win32.resolve(right).replace(/^\\\\\?\\/, '').toLocaleLowerCase()
}

function portableExecutableMachineMatches(bytes: Buffer, arch: string): boolean {
  if (bytes.length < 0x46 || bytes[0] !== 0x4d || bytes[1] !== 0x5a) return false
  const peOffset = bytes.readUInt32LE(0x3c)
  if (peOffset < 0x40 || peOffset + 6 > bytes.length) return false
  if (!bytes.subarray(peOffset, peOffset + 4).equals(Buffer.from('PE\0\0', 'binary'))) return false
  const expectedMachine = arch === 'x64' ? 0x8664 : arch === 'arm64' ? 0xaa64 : 0
  return expectedMachine !== 0 && bytes.readUInt16LE(peOffset + 4) === expectedMachine
}

function assertValidRuntimeContractStdout(stdout: string): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout.trim())
  } catch {
    throw new Error('computer_use_sidecar_contract_invalid_json')
  }
  if (
    !isRecord(parsed)
    || parsed.component !== SIDECAR_COMPONENT
    || parsed.protocolVersion !== SIDECAR_PROTOCOL_VERSION
    || typeof parsed.componentVersion !== 'string'
    || !parsed.componentVersion.trim()
  ) {
    throw new Error('computer_use_sidecar_contract_mismatch')
  }
}

async function probeRuntimeContractAsync(
  executablePath: string,
  sha256: string,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted()
  const probeKey = `${executablePath}:${sha256}`
  let probePromise = inFlightContractProbes.get(probeKey)
  if (!probePromise) {
    probePromise = new Promise<void>((resolve, reject) => {
      let settled = false
      let stdout = ''
      const settleReject = (error: Error) => {
        if (settled) return
        settled = true
        reject(error)
      }
      let child: ReturnType<typeof spawn>
      try {
        child = spawn(executablePath, ['--runtime-contract'], {
          cwd: path.dirname(executablePath),
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })
      } catch {
        settleReject(new Error('computer_use_sidecar_contract_probe_failed'))
        return
      }
      child.stdout?.setEncoding('utf8')
      child.stdout?.on('data', (chunk: string) => {
        if (stdout.length <= MAX_SIDECAR_MANIFEST_BYTES) {
          stdout += chunk
        }
      })
      child.once('error', () => {
        settleReject(new Error('computer_use_sidecar_contract_probe_failed'))
      })
      child.once('close', (code) => {
        if (settled) return
        settled = true
        if (code !== 0) {
          reject(new Error('computer_use_sidecar_contract_probe_failed'))
          return
        }
        try {
          assertValidRuntimeContractStdout(stdout)
          resolve()
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)))
        }
      })
    }).finally(() => {
      inFlightContractProbes.delete(probeKey)
    })
    inFlightContractProbes.set(probeKey, probePromise)
  }

  if (!signal) {
    await probePromise
    return
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error('AbortError'))
    }
    if (signal.aborted) {
      onAbort()
      return
    }
    signal.addEventListener('abort', onAbort, { once: true })
    probePromise!.then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

function resolveCandidateSidecarLocations(
  options: ComputerUseSidecarPathOptions,
): {
  readonly arch: 'x64' | 'arm64'
  readonly isPackaged: boolean
  readonly candidatePath: string
  readonly requiredManifestPath: string | undefined
  readonly checkDevCandidates?: readonly string[]
} {
  if (process.platform !== 'win32') {
    throw new Error('computer_use_platform_unsupported')
  }
  const arch = options.arch ?? process.arch
  if (arch !== 'x64' && arch !== 'arm64') {
    throw new Error(`computer_use_unsupported_arch:${arch}`)
  }

  const electronProcess = process as NodeJS.Process & {
    defaultApp?: boolean
    type?: string
    resourcesPath?: string
  }
  const isPackaged = options.isPackaged
    ?? (electronProcess.type === 'browser' && electronProcess.defaultApp !== true)
  const resourcesPath = options.resourcesPath ?? electronProcess.resourcesPath
  const moduleDir = options.moduleDir ?? __dirname

  if (isPackaged) {
    if (!resourcesPath) {
      throw new Error('computer_use_sidecar_packaged_resources_unavailable')
    }
    const bundleDir = path.win32.join(resourcesPath, 'computer-use-sidecar', `win32-${arch}`)
    return {
      arch,
      isPackaged,
      candidatePath: path.win32.join(bundleDir, SIDECAR_FILE_NAME),
      requiredManifestPath: path.win32.join(bundleDir, SIDECAR_MANIFEST_FILE_NAME),
    }
  }

  const envOverride = (options.envOverridePath ?? process.env.HBS_COMPUTER_USE_SIDECAR_PATH)?.trim()
  const relativeRoots = ['..', '../..', '../../..']
  const devCandidates = [
    ...(envOverride ? [path.resolve(envOverride)] : []),
    ...relativeRoots.map(rel => path.resolve(moduleDir, rel, 'build', 'computer-use-sidecar', `win32-${arch}`, SIDECAR_FILE_NAME)),
    ...relativeRoots.map(rel => path.resolve(moduleDir, rel, 'native', 'computer-use-sidecar', 'target', 'release', SIDECAR_FILE_NAME)),
    ...relativeRoots.map(rel => path.resolve(moduleDir, rel, 'native', 'computer-use-sidecar', 'target', 'debug', SIDECAR_FILE_NAME)),
  ]
  return {
    arch,
    isPackaged,
    candidatePath: '',
    requiredManifestPath: undefined,
    checkDevCandidates: devCandidates,
  }
}

function validateSidecarManifestJson(
  manifestRaw: string,
  arch: string,
  sha256: string,
): void {
  let manifest: unknown
  try {
    manifest = JSON.parse(manifestRaw)
  } catch {
    throw new Error('computer_use_sidecar_manifest_invalid_json')
  }
  if (
    !isRecord(manifest)
    || manifest.schemaVersion !== SIDECAR_MANIFEST_SCHEMA_VERSION
    || manifest.arch !== arch
    || manifest.component !== SIDECAR_COMPONENT
    || manifest.protocolVersion !== SIDECAR_PROTOCOL_VERSION
    || manifest.fileName !== SIDECAR_FILE_NAME
    || manifest.sha256 !== sha256
  ) {
    throw new Error('computer_use_sidecar_manifest_mismatch')
  }
}

interface VerifiedManifestMeta {
  readonly canonicalPath: string
  readonly stat: fs.Stats
}

function assertValidBinaryStat(stat: fs.Stats, isPackaged: boolean): void {
  if (
    !stat.isFile()
    || stat.isSymbolicLink()
    || (isPackaged && stat.nlink > 1)
    || stat.size < 0x46
    || stat.size > MAX_SIDECAR_BINARY_BYTES
  ) {
    throw new Error('computer_use_sidecar_binary_invalid')
  }
}

function assertValidManifestStat(manifestStat: fs.Stats): void {
  if (
    !manifestStat.isFile()
    || manifestStat.isSymbolicLink()
    || manifestStat.size < 2
    || manifestStat.size > MAX_SIDECAR_MANIFEST_BYTES
  ) {
    throw new Error('computer_use_sidecar_manifest_invalid')
  }
}

function assertNoReparsePoint(canonicalPath: string, candidatePath: string, errorCode: string): void {
  if (!sameWindowsPath(canonicalPath, candidatePath)) {
    throw new Error(errorCode)
  }
}

function readVerifiedBinaryCache(
  canonicalPath: string,
  stat: fs.Stats,
  manifest: VerifiedManifestMeta | null,
): VerifiedBinaryCacheEntry | undefined {
  const cached = verifiedBinaryCache.get(canonicalPath)
  if (
    cached
    && cached.size === stat.size
    && cached.mtimeMs === stat.mtimeMs
    && cached.manifestPath === (manifest?.canonicalPath ?? null)
    && cached.manifestSize === (manifest?.stat.size ?? null)
    && cached.manifestMtimeMs === (manifest?.stat.mtimeMs ?? null)
  ) {
    return cached
  }
  return undefined
}

function finalizeVerifiedBinary(
  canonicalPath: string,
  arch: 'x64' | 'arm64',
  stat: fs.Stats,
  binaryBytes: Buffer,
  manifest: (VerifiedManifestMeta & { readonly raw: string }) | null,
): VerifiedBinaryCacheEntry {
  if (!portableExecutableMachineMatches(binaryBytes, arch)) {
    throw new Error('computer_use_sidecar_pe_architecture_mismatch')
  }
  const sha256 = createHash('sha256').update(binaryBytes).digest('hex')
  if (manifest) {
    validateSidecarManifestJson(manifest.raw, arch, sha256)
  }
  const previous = verifiedBinaryCache.get(canonicalPath)
  const entry: VerifiedBinaryCacheEntry = {
    canonicalPath,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    sha256,
    manifestPath: manifest?.canonicalPath ?? null,
    manifestSize: manifest?.stat.size ?? null,
    manifestMtimeMs: manifest?.stat.mtimeMs ?? null,
    contractProbed: previous?.sha256 === sha256 ? previous.contractProbed : false,
  }
  verifiedBinaryCache.set(canonicalPath, entry)
  return entry
}

export function resolveVerifiedComputerUseSidecarBinary(
  options: ComputerUseSidecarPathOptions = {},
): string {
  const resolved = resolveCandidateSidecarLocations(options)
  const { arch, isPackaged } = resolved
  let candidatePath = resolved.candidatePath
  let requiredManifestPath = resolved.requiredManifestPath

  if (!isPackaged) {
    const located = resolved.checkDevCandidates?.find(candidate => fs.existsSync(candidate))
    if (!located) {
      throw new Error('computer_use_sidecar_binary_not_found')
    }
    candidatePath = located
    const siblingManifest = path.join(path.dirname(candidatePath), SIDECAR_MANIFEST_FILE_NAME)
    if (fs.existsSync(siblingManifest)) {
      requiredManifestPath = siblingManifest
    }
  }

  let stat: fs.Stats
  try {
    stat = fs.lstatSync(candidatePath)
  } catch {
    throw new Error('computer_use_sidecar_binary_unavailable')
  }
  assertValidBinaryStat(stat, isPackaged)

  const canonicalPath = fs.realpathSync(candidatePath)
  assertNoReparsePoint(canonicalPath, candidatePath, 'computer_use_sidecar_reparse_point_rejected')

  let manifest: VerifiedManifestMeta | null = null
  if (requiredManifestPath) {
    let manifestStat: fs.Stats
    try {
      manifestStat = fs.lstatSync(requiredManifestPath)
    } catch {
      throw new Error('computer_use_sidecar_manifest_missing')
    }
    assertValidManifestStat(manifestStat)
    const manifestCanonical = fs.realpathSync(requiredManifestPath)
    assertNoReparsePoint(manifestCanonical, requiredManifestPath, 'computer_use_sidecar_manifest_reparse_point_rejected')
    manifest = { canonicalPath: manifestCanonical, stat: manifestStat }
  }

  if (readVerifiedBinaryCache(canonicalPath, stat, manifest)) {
    return canonicalPath
  }

  const binaryBytes = fs.readFileSync(canonicalPath)
  const manifestWithRaw = manifest
    ? { ...manifest, raw: fs.readFileSync(manifest.canonicalPath, 'utf8') }
    : null
  finalizeVerifiedBinary(canonicalPath, arch, stat, binaryBytes, manifestWithRaw)
  return canonicalPath
}

async function resolveVerifiedComputerUseSidecarBinaryAsync(
  options: ComputerUseSidecarPathOptions = {},
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted()
  const resolved = resolveCandidateSidecarLocations(options)
  const { arch, isPackaged } = resolved
  let candidatePath = resolved.candidatePath
  let requiredManifestPath = resolved.requiredManifestPath

  if (!isPackaged) {
    let located: string | undefined
    for (const candidate of resolved.checkDevCandidates ?? []) {
      try {
        await fsPromises.access(candidate)
        located = candidate
        break
      } catch {
        // Check next candidate.
      }
    }
    if (!located) {
      throw new Error('computer_use_sidecar_binary_not_found')
    }
    candidatePath = located
    const siblingManifest = path.join(path.dirname(candidatePath), SIDECAR_MANIFEST_FILE_NAME)
    try {
      await fsPromises.access(siblingManifest)
      requiredManifestPath = siblingManifest
    } catch {
      // Optional in dev when running directly from cargo target directory.
    }
  }

  let stat: fs.Stats
  try {
    stat = await fsPromises.lstat(candidatePath)
  } catch {
    throw new Error('computer_use_sidecar_binary_unavailable')
  }
  assertValidBinaryStat(stat, isPackaged)

  const canonicalPath = await fsPromises.realpath(candidatePath)
  assertNoReparsePoint(canonicalPath, candidatePath, 'computer_use_sidecar_reparse_point_rejected')

  let manifest: VerifiedManifestMeta | null = null
  if (requiredManifestPath) {
    let manifestStat: fs.Stats
    try {
      manifestStat = await fsPromises.lstat(requiredManifestPath)
    } catch {
      throw new Error('computer_use_sidecar_manifest_missing')
    }
    assertValidManifestStat(manifestStat)
    const manifestCanonical = await fsPromises.realpath(requiredManifestPath)
    assertNoReparsePoint(manifestCanonical, requiredManifestPath, 'computer_use_sidecar_manifest_reparse_point_rejected')
    manifest = { canonicalPath: manifestCanonical, stat: manifestStat }
  }

  let entry = readVerifiedBinaryCache(canonicalPath, stat, manifest)
  if (!entry) {
    signal?.throwIfAborted()
    const binaryBytes = await fsPromises.readFile(canonicalPath)
    let manifestWithRaw: (VerifiedManifestMeta & { readonly raw: string }) | null = null
    if (manifest) {
      signal?.throwIfAborted()
      manifestWithRaw = { ...manifest, raw: await fsPromises.readFile(manifest.canonicalPath, 'utf8') }
    }
    entry = finalizeVerifiedBinary(canonicalPath, arch, stat, binaryBytes, manifestWithRaw)
  }

  if (!entry.contractProbed) {
    await probeRuntimeContractAsync(canonicalPath, entry.sha256, signal)
    entry.contractProbed = true
  }

  return canonicalPath
}

const SAFE_WINDOWS_OS_ENV_KEYS = [
  'SystemDrive',
  'SystemRoot',
  'WINDIR',
  'ComSpec',
  'PATHEXT',
  'PATH',
  'Path',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'CommonProgramFiles',
  'CommonProgramFiles(x86)',
  'CommonProgramW6432',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'USERNAME',
  'USERDOMAIN',
  'APPDATA',
  'LOCALAPPDATA',
  'PUBLIC',
  'TEMP',
  'TMP',
] as const

function buildSidecarSpawnEnv(showTargetBorder: boolean, persistentElevation = false): NodeJS.ProcessEnv {
  const envBorderOverride = process.env.HBS_CU_BORDER_ENABLED?.trim()
  const borderEnabled = envBorderOverride !== undefined && envBorderOverride.length > 0
    ? envBorderOverride
    : (showTargetBorder ? '1' : '0')
  const protectedHostPid = process.env.HBS_CU_PROTECTED_HOST_PID?.trim() || String(process.pid)
  const env: NodeJS.ProcessEnv = {
    HBS_CU_BORDER_ENABLED: borderEnabled,
    HBS_CU_PROTECTED_HOST_PID: protectedHostPid,
    HBS_CU_LOG: process.env.HBS_CU_LOG?.trim() || 'warn',
    HBS_CU_PERSISTENT_ELEVATION: persistentElevation ? '1' : '0',
  }
  for (const key of SAFE_WINDOWS_OS_ENV_KEYS) {
    const value = process.env[key]
    if (typeof value === 'string' && value.length > 0) {
      env[key] = value
    }
  }
  return env
}

export interface WindowsPersistentElevationStatus {
  readonly installed: boolean
  readonly running: boolean
  readonly elevated: boolean
  readonly hashMatches: boolean
  readonly probeFailed?: boolean
}

const EMPTY_PERSISTENT_ELEVATION_STATUS: Readonly<WindowsPersistentElevationStatus> = Object.freeze({
  installed: false,
  running: false,
  elevated: false,
  hashMatches: false,
})

const FAILED_PERSISTENT_ELEVATION_STATUS: Readonly<WindowsPersistentElevationStatus> = Object.freeze({
  ...EMPTY_PERSISTENT_ELEVATION_STATUS,
  probeFailed: true,
})

async function runWindowsSidecarControlCommand(
  args: readonly string[],
  options: ComputerUseSidecarPathOptions = {},
  signal?: AbortSignal,
): Promise<{ readonly code: number | null; readonly stdout: string; readonly stderr: string }> {
  signal?.throwIfAborted()
  const executable = await resolveVerifiedComputerUseSidecarBinaryAsync(options, signal)
  signal?.throwIfAborted()
  return await new Promise((resolve, reject) => {
    let settled = false
    let stdout = ''
    let stderr = ''
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      cleanupAbort?.()
      fn()
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(executable, [...args], {
        cwd: path.dirname(executable),
        env: buildSidecarSpawnEnv(true, false),
        shell: false,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      })
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)))
      return
    }
    const onAbort = () => {
      try { child.kill() } catch { /* Already exited. */ }
      finish(() => reject(signal?.reason instanceof Error ? signal.reason : new Error('AbortError')))
    }
    let cleanupAbort: (() => void) | undefined
    if (signal) {
      if (signal.aborted) {
        onAbort()
        return
      }
      signal.addEventListener('abort', onAbort, { once: true })
      cleanupAbort = () => signal.removeEventListener('abort', onAbort)
    }
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length <= MAX_SIDECAR_MANIFEST_BYTES) stdout += chunk
    })
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length <= MAX_SIDECAR_MANIFEST_BYTES) stderr += chunk
    })
    child.once('error', (error) => {
      finish(() => reject(error))
    })
    child.once('close', (code) => {
      finish(() => resolve({ code, stdout, stderr }))
    })
  })
}

export async function probeWindowsPersistentElevationStatus(
  options: ComputerUseSidecarPathOptions = {},
  signal?: AbortSignal,
): Promise<WindowsPersistentElevationStatus> {
  if (process.platform !== 'win32') return EMPTY_PERSISTENT_ELEVATION_STATUS
  try {
    const result = await runWindowsSidecarControlCommand(['--daemon-status'], options, signal)
    if (result.code !== 0) return FAILED_PERSISTENT_ELEVATION_STATUS
    const parsed: unknown = JSON.parse(result.stdout.trim())
    if (!isRecord(parsed)) return FAILED_PERSISTENT_ELEVATION_STATUS
    return Object.freeze({
      installed: parsed.installed === true,
      running: parsed.running === true,
      elevated: parsed.elevated === true,
      hashMatches: parsed.hashMatches === true,
    })
  } catch {
    return FAILED_PERSISTENT_ELEVATION_STATUS
  }
}

export async function provisionWindowsPersistentElevation(
  options: ComputerUseSidecarPathOptions = {},
  signal?: AbortSignal,
): Promise<void> {
  if (process.platform !== 'win32') throw new Error('computer_use_platform_unsupported')
  const result = await runWindowsSidecarControlCommand(['--provision-daemon'], options, signal)
  if (result.code === 0) return
  if (result.code === 75 || result.stderr.includes('[hbs-cu-elevate] uac_cancelled')) {
    throw new Error('computer_use_uac_cancelled')
  }
  const detail = result.stderr.trim() || `exit_code_${result.code ?? 'unknown'}`
  throw new Error(`computer_use_persistent_elevation_provision_failed:${detail}`)
}

export async function uninstallWindowsPersistentElevation(
  options: ComputerUseSidecarPathOptions = {},
  signal?: AbortSignal,
): Promise<void> {
  if (process.platform !== 'win32') return
  const result = await runWindowsSidecarControlCommand(['--uninstall-daemon'], options, signal)
  if (result.code === 0) return
  if (result.code === 75 || result.stderr.includes('[hbs-cu-elevate] uac_cancelled')) {
    throw new Error('computer_use_uac_cancelled')
  }
  const detail = result.stderr.trim() || `exit_code_${result.code ?? 'unknown'}`
  throw new Error(`computer_use_persistent_elevation_uninstall_failed:${detail}`)
}

export async function windowsDesktopLaunch(options: ComputerUseSidecarPathOptions, showTargetBorder: boolean, signal?: AbortSignal) {
  const executable = await resolveVerifiedComputerUseSidecarBinaryAsync(options, signal)
  return {
    executable,
    args: options.elevated
      ? (options.persistentElevation ? ['--elevate-bridge', '--persistent'] : ['--elevate-bridge'])
      : [],
    env: buildSidecarSpawnEnv(showTargetBorder, options.persistentElevation === true),
  }
}
