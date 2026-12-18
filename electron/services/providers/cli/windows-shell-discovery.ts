// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'child_process'
import { createHash } from 'crypto'
import {
  closeSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from 'fs'
import path from 'path'

export const CODEX_NATIVE_BASH_OVERRIDE_ENV = 'HBS_CODEX_BASH_PATH'
export const CODEX_NATIVE_BASH_OVERRIDE_MAX_CHARS = 4_096
export const CODEX_NATIVE_SHELL_CACHE_TTL_MS = 30_000
export const CODEX_NATIVE_SHELL_DIAGNOSTIC_MAX_COUNT = 16
export const CODEX_NATIVE_WSL_DISTRIBUTION_MAX_COUNT = 32
export const CODEX_NATIVE_WSL_DISTRIBUTION_MAX_CHARS = 128

const CODEX_NATIVE_WSL_OUTPUT_MAX_BYTES = 64 * 1024
export const CODEX_NATIVE_WSL_DISCOVERY_TIMEOUT_MS = 2_000

export type CodexNativeBashSource = 'explicit' | 'path' | 'git_for_windows' | 'msys2'

export type CodexNativeShellDiagnosticCode =
  | 'invalid_explicit_bash_override'
  | 'wsl_distribution_query_failed'
  | 'wsl_distribution_query_timed_out'
  | 'wsl_distribution_output_truncated'

export interface CodexNativeShellDiagnostic {
  code: CodexNativeShellDiagnosticCode
}

export interface CodexNativeBashAvailableCapability {
  shell: 'bash'
  status: 'available'
  source: CodexNativeBashSource
  transport: 'win32_process'
  executablePath: string
  pathDirectory: string
  verified: true
}

export interface CodexNativeBashUnavailableCapability {
  shell: 'bash'
  status: 'unavailable'
  source: null
  transport: 'win32_process'
  reason: 'unsupported_platform' | 'no_validated_candidate'
}

export type CodexNativeBashCapability =
  | CodexNativeBashAvailableCapability
  | CodexNativeBashUnavailableCapability

export interface CodexWslBashTransport {
  guestExecutable: '/bin/bash'
  guestExecutableVerified: false
  launcherArguments: readonly string[]
}

export interface CodexWslDistributionCapability {
  name: string
  bash: CodexWslBashTransport
}

export interface CodexWslAvailableCapability {
  status: 'available'
  transport: 'wsl'
  launcherPath: string
  distributions: readonly CodexWslDistributionCapability[]
}

export interface CodexWslUnavailableCapability {
  status: 'unavailable'
  transport: 'wsl'
  launcherPath?: string
  distributions: readonly []
  reason:
    | 'unsupported_platform'
    | 'not_probed'
    | 'launcher_not_found'
    | 'distribution_query_failed'
    | 'distribution_query_timed_out'
    | 'no_distributions'
}

export type CodexWslCapability = CodexWslAvailableCapability | CodexWslUnavailableCapability

export interface CodexNativeShellCapabilitySnapshot {
  platform: NodeJS.Platform
  nativeBash: CodexNativeBashCapability
  wsl: CodexWslCapability
  diagnostics: readonly CodexNativeShellDiagnostic[]
}

export interface CodexWslCommandResult {
  status: number | null
  stdout?: string | Buffer
  stderr?: string | Buffer
}

export interface CodexWslCommandContext {
  signal: AbortSignal
}

export type RunCodexWslCommand = (
  launcherPath: string,
  args: readonly string[],
  context: CodexWslCommandContext,
) => CodexWslCommandResult | Promise<CodexWslCommandResult>

export interface DiscoverCodexNativeShellCapabilitiesOptions {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  gitBashCandidates?: readonly string[]
  msys2BashCandidates?: readonly string[]
  wslLauncherCandidates?: readonly string[]
  runWslCommand?: RunCodexWslCommand
  cache?: boolean
  cacheNowMs?: number
  wslTimeoutMs?: number
}

interface NativeBashCandidate {
  executablePath: string
  source: CodexNativeBashSource
}

interface CodexNativeShellCapabilityCacheEntry {
  signature: string
  expiresAt: number
  snapshot: CodexNativeShellCapabilitySnapshot
  executableIdentities: readonly {
    executablePath: string
    identity: string | null
  }[]
}

let codexNativeShellCapabilityCache: CodexNativeShellCapabilityCacheEntry | null = null
let nextWslRunnerCacheId = 1
const wslRunnerCacheIds = new WeakMap<RunCodexWslCommand, number>()
const codexNativeShellDiscoveryInFlight = new Map<string, Promise<CodexNativeShellCapabilitySnapshot>>()

export function discoverCodexNativeShellCapabilities(
  options: DiscoverCodexNativeShellCapabilitiesOptions = {},
): CodexNativeShellCapabilitySnapshot {
  const now = options.cacheNowMs ?? Date.now()
  const signature = buildShellDiscoveryCacheSignature(options)
  if (shouldUseShellDiscoveryCache(options)) {
    const cached = readCachedShellCapabilitySnapshot(signature, now)
    if (cached) return cached
  }
  // The synchronous compatibility API intentionally performs only bounded
  // filesystem validation. It never starts or waits for a WSL process.
  return discoverCodexNativeShellCapabilitiesFast(options)
}

export async function discoverCodexNativeShellCapabilitiesAsync(
  options: DiscoverCodexNativeShellCapabilitiesOptions = {},
): Promise<CodexNativeShellCapabilitySnapshot> {
  const now = options.cacheNowMs ?? Date.now()
  const signature = buildShellDiscoveryCacheSignature(options)
  const useCache = shouldUseShellDiscoveryCache(options)
  if (useCache) {
    const cached = readCachedShellCapabilitySnapshot(signature, now)
    if (cached) return cached
  }

  const existing = codexNativeShellDiscoveryInFlight.get(signature)
  if (existing) {
    return cloneShellCapabilitySnapshot(await existing)
  }

  const discovery = (async () => {
    const fastSnapshot = discoverCodexNativeShellCapabilitiesFast(options)
    if (fastSnapshot.platform !== 'win32') {
      return fastSnapshot
    }
    const diagnostics = fastSnapshot.diagnostics.map((diagnostic) => ({ ...diagnostic }))
    const wsl = await discoverWslCapabilityAsync({
      candidates: options.wslLauncherCandidates
        ?? getCodexNativeWslLauncherCandidates(options.env ?? process.env),
      runCommand: options.runWslCommand ?? runWslListCommandAsync,
      timeoutMs: normalizeWslTimeout(options.wslTimeoutMs),
      addDiagnostic: (code) => appendShellDiagnostic(diagnostics, code),
    })
    const snapshot: CodexNativeShellCapabilitySnapshot = {
      ...fastSnapshot,
      wsl,
      diagnostics,
    }
    if (useCache) {
      writeShellCapabilityCache(signature, now, snapshot)
    }
    return snapshot
  })()
  codexNativeShellDiscoveryInFlight.set(signature, discovery)
  try {
    return cloneShellCapabilitySnapshot(await discovery)
  } finally {
    if (codexNativeShellDiscoveryInFlight.get(signature) === discovery) {
      codexNativeShellDiscoveryInFlight.delete(signature)
    }
  }
}

function discoverCodexNativeShellCapabilitiesFast(
  options: DiscoverCodexNativeShellCapabilitiesOptions,
): CodexNativeShellCapabilitySnapshot {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const diagnostics: CodexNativeShellDiagnostic[] = []
  const addDiagnostic = (code: CodexNativeShellDiagnosticCode) => {
    if (
      diagnostics.length < CODEX_NATIVE_SHELL_DIAGNOSTIC_MAX_COUNT
      && !diagnostics.some((diagnostic) => diagnostic.code === code)
    ) {
      diagnostics.push({ code })
    }
  }

  if (platform !== 'win32') {
    return {
      platform,
      nativeBash: unavailableNativeBash('unsupported_platform'),
      wsl: unavailableWsl('unsupported_platform'),
      diagnostics,
    }
  }

  const nativeBashCandidates: NativeBashCandidate[] = []
  const explicitOverride = readExplicitBashOverride(env)
  if (explicitOverride.configured) {
    if (explicitOverride.candidate) {
      nativeBashCandidates.push({
        executablePath: explicitOverride.candidate,
        source: 'explicit',
      })
    } else {
      addDiagnostic('invalid_explicit_bash_override')
    }
  }

  nativeBashCandidates.push(
    ...getCodexNativePathBashCandidates(env).map((executablePath) => ({
      executablePath,
      source: 'path' as const,
    })),
    ...(options.gitBashCandidates ?? getCodexNativeGitBashCandidates(env)).map((executablePath) => ({
      executablePath,
      source: 'git_for_windows' as const,
    })),
    ...(options.msys2BashCandidates ?? getCodexNativeMsys2BashCandidates(env)).map((executablePath) => ({
      executablePath,
      source: 'msys2' as const,
    })),
  )

  let nativeBash: CodexNativeBashCapability = unavailableNativeBash('no_validated_candidate')
  for (const candidate of dedupeNativeBashCandidates(nativeBashCandidates)) {
    const executablePath = resolveValidatedNativeBashExecutable(candidate.executablePath, candidate.source)
    if (!executablePath) {
      if (candidate.source === 'explicit') {
        addDiagnostic('invalid_explicit_bash_override')
      }
      continue
    }
    nativeBash = {
      shell: 'bash',
      status: 'available',
      source: candidate.source,
      transport: 'win32_process',
      executablePath,
      pathDirectory: path.dirname(executablePath),
      verified: true,
    }
    break
  }

  return {
    platform,
    nativeBash,
    wsl: unavailableWsl('not_probed'),
    diagnostics,
  }
}

export function supplementCodexNativeBashPath(
  inheritedEnv: NodeJS.ProcessEnv,
  capability: CodexNativeBashCapability | null,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const env = { ...inheritedEnv }
  if (platform !== 'win32' || !capability || capability.status !== 'available') {
    return env
  }

  const pathKeys = Object.keys(env).filter((key) => key.toLowerCase() === 'path')
  const pathKey = pathKeys.find((key) => key === 'Path')
    ?? pathKeys.find((key) => key === 'PATH')
    ?? pathKeys[0]
    ?? 'Path'
  const currentPath = env[pathKey] ?? ''
  for (const duplicateKey of pathKeys) {
    if (duplicateKey !== pathKey) delete env[duplicateKey]
  }

  const entries = currentPath
    .split(path.win32.delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean)
  const directoryKey = normalizeWindowsPathEntry(capability.pathDirectory)
  if (!entries.some((entry) => normalizeWindowsPathEntry(entry) === directoryKey)) {
    // A Host-validated directory is a child-process fallback only. Existing command
    // precedence is stable, and this does not grant the Command Runner PATH lookup.
    entries.push(capability.pathDirectory)
  }
  env[pathKey] = entries.join(path.win32.delimiter)
  return env
}

export function buildCodexNativeShellDeveloperInstruction(
  snapshot: CodexNativeShellCapabilitySnapshot,
): string {
  const lines = ['[HongBaoShu native shell capabilities]']
  if (snapshot.nativeBash.status === 'available') {
    const sourceLabel: Record<CodexNativeBashSource, string> = {
      explicit: 'validated explicit override',
      path: 'validated inherited PATH entry',
      git_for_windows: 'validated standard Git for Windows',
      msys2: 'validated standard MSYS2',
    }
    lines.push(
      `Host-validated native Bash is available in this Codex child PATH (source: ${sourceLabel[snapshot.nativeBash.source]}).`,
    )
  } else {
    lines.push('No Host-validated native Bash executable is available in this Codex child PATH.')
  }

  if (snapshot.wsl.status === 'available') {
    const count = snapshot.wsl.distributions.length
    lines.push(
      `A separate WSL launcher transport reports ${count} bounded distribution${count === 1 ? '' : 's'}; wsl.exe is a launcher, not bash.exe, and guest /bin/bash is unverified.`,
    )
  } else {
    lines.push('No verified WSL distribution transport is available for this runtime snapshot.')
  }
  lines.push('This summary intentionally omits absolute executable paths, inherited PATH values, distribution names, and command output.')
  return lines.join('\n')
}

export function getCodexNativePathBashCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const inheritedPath = readWindowsPathValue(env)
  if (!inheritedPath) {
    return []
  }

  const candidates: string[] = []
  const seen = new Set<string>()
  for (const rawEntry of inheritedPath.split(path.win32.delimiter)) {
    const entry = stripBalancedQuotes(rawEntry.trim())
    if (
      !entry
      || entry.length > CODEX_NATIVE_BASH_OVERRIDE_MAX_CHARS
      || !isAbsoluteLocalPath(entry)
    ) {
      continue
    }
    const candidate = joinAbsoluteDirectory(entry, 'bash.exe')
    const key = normalizeWindowsPathEntry(candidate)
    if (!seen.has(key)) {
      seen.add(key)
      candidates.push(candidate)
    }
  }
  return candidates
}

export function getCodexNativeGitBashCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const systemDrive = resolveSystemDrive(env)
  const roots = [
    env.ProgramW6432,
    env.ProgramFiles,
    path.win32.join(systemDrive, 'Program Files'),
    env['ProgramFiles(x86)'],
    path.win32.join(systemDrive, 'Program Files (x86)'),
    env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, 'Programs') : undefined,
  ]
  return buildStandardCandidates(roots, systemDrive, ['Git', 'bin', 'bash.exe'])
}

export function getCodexNativeMsys2BashCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const systemDrive = resolveSystemDrive(env)
  return [path.win32.join(`${systemDrive}\\`, 'msys64', 'usr', 'bin', 'bash.exe')]
}

export function getCodexNativeWslLauncherCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const systemDrive = resolveSystemDrive(env)
  const roots = [env.SystemRoot, env.windir]
  const candidates = buildStandardCandidates(roots, systemDrive, ['System32', 'wsl.exe'])
    .filter((candidate) => /(?:^|[\\/])Windows[\\/]System32[\\/]wsl\.exe$/i.test(candidate))
  const fallback = path.win32.join(`${systemDrive}\\`, 'Windows', 'System32', 'wsl.exe')
  if (!candidates.some((candidate) => normalizeWindowsPathEntry(candidate) === normalizeWindowsPathEntry(fallback))) {
    candidates.push(fallback)
  }
  return candidates
}

function readExplicitBashOverride(env: NodeJS.ProcessEnv): {
  configured: boolean
  candidate?: string
} {
  const rawValue = env[CODEX_NATIVE_BASH_OVERRIDE_ENV]
  if (typeof rawValue !== 'string' || rawValue.trim() === '') {
    return { configured: false }
  }
  if (rawValue.length > CODEX_NATIVE_BASH_OVERRIDE_MAX_CHARS) {
    return { configured: true }
  }
  const candidate = stripBalancedQuotes(rawValue.trim())
  if (
    !candidate
    || candidate.length > CODEX_NATIVE_BASH_OVERRIDE_MAX_CHARS
    || !isAbsoluteLocalPath(candidate)
    || !hasBashExecutableName(candidate)
  ) {
    return { configured: true }
  }
  return { configured: true, candidate }
}

async function discoverWslCapabilityAsync(options: {
  candidates: readonly string[]
  runCommand: RunCodexWslCommand
  timeoutMs: number
  addDiagnostic: (code: CodexNativeShellDiagnosticCode) => void
}): Promise<CodexWslCapability> {
  let launcherPath: string | null = null
  for (const candidate of options.candidates) {
    launcherPath = resolveValidatedWslLauncher(candidate)
    if (launcherPath) break
  }
  if (!launcherPath) {
    return unavailableWsl('launcher_not_found')
  }

  const outcome = await runWslCommandWithTimeout(
    options.runCommand,
    launcherPath,
    ['--list', '--quiet'],
    options.timeoutMs,
  )
  if (outcome.kind === 'timed_out') {
    options.addDiagnostic('wsl_distribution_query_timed_out')
    return unavailableWsl('distribution_query_timed_out', launcherPath)
  }
  if (outcome.kind === 'failed') {
    options.addDiagnostic('wsl_distribution_query_failed')
    return unavailableWsl('distribution_query_failed', launcherPath)
  }
  const commandResult = outcome.result
  if (commandResult.status !== 0) {
    options.addDiagnostic('wsl_distribution_query_failed')
    return unavailableWsl('distribution_query_failed', launcherPath)
  }

  const parsed = parseWslDistributionOutput(commandResult.stdout)
  if (parsed.truncated) {
    options.addDiagnostic('wsl_distribution_output_truncated')
  }
  if (parsed.names.length === 0) {
    return unavailableWsl('no_distributions', launcherPath)
  }

  return {
    status: 'available',
    transport: 'wsl',
    launcherPath,
    distributions: parsed.names.map((name) => ({
      name,
      bash: {
        guestExecutable: '/bin/bash',
        guestExecutableVerified: false,
        launcherArguments: ['--distribution', name, '--exec', '/bin/bash'],
      },
    })),
  }
}

async function runWslCommandWithTimeout(
  runCommand: RunCodexWslCommand,
  launcherPath: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<
  | { kind: 'result'; result: CodexWslCommandResult }
  | { kind: 'failed' }
  | { kind: 'timed_out' }
> {
  const controller = new AbortController()
  let timeout: NodeJS.Timeout | undefined
  const timedOut = new Promise<{ kind: 'timed_out' }>((resolve) => {
    timeout = setTimeout(() => {
      resolve({ kind: 'timed_out' })
      controller.abort()
    }, timeoutMs)
    timeout.unref?.()
  })
  const invocation = Promise.resolve()
    .then(() => runCommand(launcherPath, args, { signal: controller.signal }))
    .then((result) => ({ kind: 'result' as const, result }))
    .catch(() => ({ kind: 'failed' as const }))
  const outcome = await Promise.race([invocation, timedOut])
  if (timeout) clearTimeout(timeout)
  return outcome
}

function runWslListCommandAsync(
  launcherPath: string,
  args: readonly string[],
  context: CodexWslCommandContext,
): Promise<CodexWslCommandResult> {
  return new Promise((resolve) => {
    try {
      execFile(launcherPath, [...args], {
        windowsHide: true,
        encoding: 'buffer',
        maxBuffer: CODEX_NATIVE_WSL_OUTPUT_MAX_BYTES,
        signal: context.signal,
      }, (error, stdout, stderr) => {
        resolve({
          status: error
            ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === 'number'
                ? (error as NodeJS.ErrnoException & { code: number }).code
                : null)
            : 0,
          stdout,
          stderr,
        })
      })
    } catch {
      resolve({ status: null })
    }
  })
}

function normalizeWslTimeout(value: number | undefined): number {
  if (!Number.isFinite(value)) return CODEX_NATIVE_WSL_DISCOVERY_TIMEOUT_MS
  return Math.max(10, Math.min(CODEX_NATIVE_WSL_DISCOVERY_TIMEOUT_MS, Math.floor(value ?? 0)))
}

function appendShellDiagnostic(
  diagnostics: CodexNativeShellDiagnostic[],
  code: CodexNativeShellDiagnosticCode,
) {
  if (
    diagnostics.length < CODEX_NATIVE_SHELL_DIAGNOSTIC_MAX_COUNT
    && !diagnostics.some((diagnostic) => diagnostic.code === code)
  ) {
    diagnostics.push({ code })
  }
}

function parseWslDistributionOutput(value: string | Buffer | undefined): {
  names: string[]
  truncated: boolean
} {
  const bounded = boundCommandOutput(value)
  const decoded = decodeWindowsCommandOutput(bounded.value)
  const names: string[] = []
  const seen = new Set<string>()
  let truncated = bounded.truncated

  for (const rawLine of decoded.split(/\r?\n/u)) {
    const withoutControls = rawLine
      .replace(/^\uFEFF/u, '')
      .replace(/[\u0000-\u001f\u007f]/gu, '')
      .trim()
    if (!withoutControls) continue
    const name = withoutControls.slice(0, CODEX_NATIVE_WSL_DISTRIBUTION_MAX_CHARS)
    if (name.length !== withoutControls.length) {
      truncated = true
    }
    const key = name.toLocaleLowerCase('en-US')
    if (seen.has(key)) continue
    if (names.length >= CODEX_NATIVE_WSL_DISTRIBUTION_MAX_COUNT) {
      truncated = true
      break
    }
    seen.add(key)
    names.push(name)
  }
  return { names, truncated }
}

function boundCommandOutput(value: string | Buffer | undefined): {
  value: string | Buffer
  truncated: boolean
} {
  if (Buffer.isBuffer(value)) {
    return value.length > CODEX_NATIVE_WSL_OUTPUT_MAX_BYTES
      ? { value: value.subarray(0, CODEX_NATIVE_WSL_OUTPUT_MAX_BYTES), truncated: true }
      : { value, truncated: false }
  }
  const text = typeof value === 'string' ? value : ''
  if (Buffer.byteLength(text, 'utf8') <= CODEX_NATIVE_WSL_OUTPUT_MAX_BYTES) {
    return { value: text, truncated: false }
  }
  return {
    value: Buffer.from(text, 'utf8').subarray(0, CODEX_NATIVE_WSL_OUTPUT_MAX_BYTES).toString('utf8'),
    truncated: true,
  }
}

function decodeWindowsCommandOutput(value: string | Buffer): string {
  if (typeof value === 'string') {
    return value.replace(/\u0000/gu, '')
  }
  if (value.length >= 2 && value[0] === 0xff && value[1] === 0xfe) {
    return value.toString('utf16le').replace(/^\uFEFF/u, '')
  }
  const sampleLength = Math.min(value.length, 128)
  let oddNullBytes = 0
  for (let index = 1; index < sampleLength; index += 2) {
    if (value[index] === 0) oddNullBytes += 1
  }
  if (sampleLength >= 8 && oddNullBytes >= Math.floor(sampleLength / 4)) {
    return value.toString('utf16le')
  }
  return value.toString('utf8').replace(/\u0000/gu, '')
}

function resolveValidatedNativeBashExecutable(
  candidate: string,
  source: CodexNativeBashSource,
): string | null {
  if (!isAbsoluteLocalPath(candidate) || !hasExpectedNativeBashPathShape(candidate, source)) {
    return null
  }
  try {
    const executablePath = realpathSync.native(candidate)
    if (
      !isAbsoluteLocalPath(executablePath)
      || !hasExpectedNativeBashPathShape(executablePath, source)
      || !statSync(executablePath).isFile()
    ) {
      return null
    }
    return hasPortableExecutableHeader(executablePath) ? executablePath : null
  } catch {
    return null
  }
}

function resolveValidatedWslLauncher(candidate: string): string | null {
  if (!isAbsoluteLocalPath(candidate) || !hasExpectedWslLauncherPathShape(candidate)) {
    return null
  }
  try {
    const launcherPath = realpathSync.native(candidate)
    if (
      !isAbsoluteLocalPath(launcherPath)
      || !hasExpectedWslLauncherPathShape(launcherPath)
      || !statSync(launcherPath).isFile()
    ) {
      return null
    }
    return hasPortableExecutableHeader(launcherPath) ? launcherPath : null
  } catch {
    return null
  }
}

function hasExpectedNativeBashPathShape(candidate: string, source: CodexNativeBashSource): boolean {
  if (!hasBashExecutableName(candidate)) return false
  if (source === 'git_for_windows') {
    return /(?:^|[\\/])Git[\\/]bin[\\/]bash\.exe$/i.test(candidate)
  }
  if (source === 'msys2') {
    return /(?:^|[\\/])msys64[\\/]usr[\\/]bin[\\/]bash\.exe$/i.test(candidate)
  }
  return true
}

function hasExpectedWslLauncherPathShape(candidate: string): boolean {
  return /(?:^|[\\/])Windows[\\/]System32[\\/]wsl\.exe$/i.test(candidate)
}

function hasBashExecutableName(candidate: string): boolean {
  return /(?:^|[\\/])bash\.exe$/i.test(candidate)
}

function hasPortableExecutableHeader(executablePath: string): boolean {
  let handle: number | null = null
  try {
    handle = openSync(executablePath, 'r')
    const dosHeader = Buffer.alloc(64)
    if (
      readSync(handle, dosHeader, 0, dosHeader.length, 0) !== dosHeader.length
      || dosHeader[0] !== 0x4d
      || dosHeader[1] !== 0x5a
    ) {
      return false
    }
    const peHeaderOffset = dosHeader.readUInt32LE(0x3c)
    if (peHeaderOffset < dosHeader.length || peHeaderOffset > 16 * 1024 * 1024) {
      return false
    }
    const peSignature = Buffer.alloc(4)
    return readSync(handle, peSignature, 0, peSignature.length, peHeaderOffset) === peSignature.length
      && peSignature.equals(Buffer.from([0x50, 0x45, 0x00, 0x00]))
  } catch {
    return false
  } finally {
    if (handle !== null) {
      try {
        closeSync(handle)
      } catch {}
    }
  }
}

function unavailableNativeBash(
  reason: CodexNativeBashUnavailableCapability['reason'],
): CodexNativeBashUnavailableCapability {
  return {
    shell: 'bash',
    status: 'unavailable',
    source: null,
    transport: 'win32_process',
    reason,
  }
}

function unavailableWsl(
  reason: CodexWslUnavailableCapability['reason'],
  launcherPath?: string,
): CodexWslUnavailableCapability {
  return {
    status: 'unavailable',
    transport: 'wsl',
    ...(launcherPath ? { launcherPath } : {}),
    distributions: [],
    reason,
  }
}

function buildStandardCandidates(
  roots: readonly (string | undefined)[],
  systemDrive: string,
  suffix: readonly string[],
): string[] {
  const candidates: string[] = []
  const seen = new Set<string>()
  for (const root of roots) {
    const normalizedRoot = stripBalancedQuotes(root?.trim() ?? '')
    if (!normalizedRoot || !isLocalSystemDrivePath(normalizedRoot, systemDrive)) continue
    const candidate = path.win32.join(normalizedRoot, ...suffix)
    const key = normalizeWindowsPathEntry(candidate)
    if (seen.has(key)) continue
    seen.add(key)
    candidates.push(candidate)
  }
  return candidates
}

function dedupeNativeBashCandidates(candidates: readonly NativeBashCandidate[]): NativeBashCandidate[] {
  const seen = new Set<string>()
  const result: NativeBashCandidate[] = []
  for (const candidate of candidates) {
    const key = `${candidate.source}:${normalizeWindowsPathEntry(candidate.executablePath)}`
    if (!seen.has(key)) {
      seen.add(key)
      result.push(candidate)
    }
  }
  return result
}

function readWindowsPathValue(env: NodeJS.ProcessEnv): string {
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === 'path')
  return key ? env[key] ?? '' : ''
}

function resolveSystemDrive(env: NodeJS.ProcessEnv): string {
  const systemDrive = (env.SystemDrive ?? '').trim()
  return /^[A-Za-z]:$/.test(systemDrive) ? systemDrive : 'C:'
}

function isLocalSystemDrivePath(value: string, systemDrive: string): boolean {
  const driveMatch = /^([A-Za-z]):[\\/]/.exec(value)
  return Boolean(driveMatch && `${driveMatch?.[1]?.toLowerCase()}:` === systemDrive.toLowerCase())
}

function isAbsoluteLocalPath(value: string): boolean {
  if (!value || value.length > CODEX_NATIVE_BASH_OVERRIDE_MAX_CHARS) return false
  if (/^(?:\\\\|\/\/|\\[?.]\\|\\Device\\)/i.test(value)) return false
  const driveQualified = /^[A-Za-z]:[\\/]/.test(value) && path.win32.isAbsolute(value)
  // Cross-platform CI can inject POSIX fixtures while simulating win32. The
  // actual Windows host still requires a fully drive-qualified local path.
  return driveQualified || (process.platform !== 'win32' && path.isAbsolute(value))
}

function joinAbsoluteDirectory(directory: string, executableName: string): string {
  return path.win32.isAbsolute(directory)
    ? path.win32.resolve(directory, executableName)
    : path.resolve(directory, executableName)
}

function stripBalancedQuotes(value: string): string {
  return value.length >= 2 && value.startsWith('"') && value.endsWith('"')
    ? value.slice(1, -1).trim()
    : value
}

function normalizeWindowsPathEntry(value: string): string {
  return stripBalancedQuotes(value.trim())
    .replace(/[\\/]+$/, '')
    .replace(/\//g, '\\')
    .toLowerCase()
}

function shouldUseShellDiscoveryCache(options: DiscoverCodexNativeShellCapabilitiesOptions): boolean {
  return options.cache ?? (
    options.gitBashCandidates === undefined
    && options.msys2BashCandidates === undefined
    && options.wslLauncherCandidates === undefined
    && options.runWslCommand === undefined
  )
}

function readCachedShellCapabilitySnapshot(
  signature: string,
  now: number,
): CodexNativeShellCapabilitySnapshot | null {
  const cached = codexNativeShellCapabilityCache
  if (
    !cached
    || cached.signature !== signature
    || cached.expiresAt < now
    || !cached.executableIdentities.every(({ executablePath, identity }) => (
      readFileIdentity(executablePath) === identity
    ))
  ) {
    return null
  }
  return cloneShellCapabilitySnapshot(cached.snapshot)
}

function writeShellCapabilityCache(
  signature: string,
  now: number,
  snapshot: CodexNativeShellCapabilitySnapshot,
) {
  codexNativeShellCapabilityCache = {
    signature,
    expiresAt: now + CODEX_NATIVE_SHELL_CACHE_TTL_MS,
    snapshot: cloneShellCapabilitySnapshot(snapshot),
    executableIdentities: getSnapshotExecutablePaths(snapshot).map((executablePath) => ({
      executablePath,
      identity: readFileIdentity(executablePath),
    })),
  }
}

function buildShellDiscoveryCacheSignature(
  options: DiscoverCodexNativeShellCapabilitiesOptions,
): string {
  const env = options.env ?? process.env
  const runner = options.runWslCommand ?? runWslListCommandAsync
  let runnerId = wslRunnerCacheIds.get(runner)
  if (!runnerId) {
    runnerId = nextWslRunnerCacheId
    nextWslRunnerCacheId += 1
    wslRunnerCacheIds.set(runner, runnerId)
  }

  const hash = createHash('sha256')
  const update = (label: string, value: string | undefined, maxChars = CODEX_NATIVE_BASH_OVERRIDE_MAX_CHARS) => {
    const normalized = value ?? ''
    hash.update(label)
    hash.update('\0')
    hash.update(normalized.length <= maxChars ? normalized : `over-limit:${normalized.length}`)
    hash.update('\0')
  }
  update('platform', options.platform ?? process.platform, 32)
  update('runner', String(runnerId), 32)
  update('override', env[CODEX_NATIVE_BASH_OVERRIDE_ENV])
  update('path', readWindowsPathValue(env), Number.MAX_SAFE_INTEGER)
  update('systemDrive', env.SystemDrive, 16)
  update('programW6432', env.ProgramW6432)
  update('programFiles', env.ProgramFiles)
  update('programFilesX86', env['ProgramFiles(x86)'])
  update('localAppData', env.LOCALAPPDATA)
  update('systemRoot', env.SystemRoot)
  update('windir', env.windir)
  update('wslTimeoutMs', String(normalizeWslTimeout(options.wslTimeoutMs)), 16)
  update('gitCandidates', serializeBoundedCandidates(options.gitBashCandidates), Number.MAX_SAFE_INTEGER)
  update('msys2Candidates', serializeBoundedCandidates(options.msys2BashCandidates), Number.MAX_SAFE_INTEGER)
  update('wslCandidates', serializeBoundedCandidates(options.wslLauncherCandidates), Number.MAX_SAFE_INTEGER)
  return hash.digest('hex')
}

function serializeBoundedCandidates(candidates: readonly string[] | undefined): string {
  if (candidates === undefined) return '<default>'
  return candidates
    .map((candidate) => (
      candidate.length <= CODEX_NATIVE_BASH_OVERRIDE_MAX_CHARS
        ? candidate
        : `over-limit:${candidate.length}`
    ))
    .join('\0')
}

function getSnapshotExecutablePaths(snapshot: CodexNativeShellCapabilitySnapshot): string[] {
  const executablePaths: string[] = []
  if (snapshot.nativeBash.status === 'available') {
    executablePaths.push(snapshot.nativeBash.executablePath)
  }
  if (snapshot.wsl.launcherPath) {
    executablePaths.push(snapshot.wsl.launcherPath)
  }
  return executablePaths
}

function readFileIdentity(filePath: string): string | null {
  try {
    const stat = statSync(filePath)
    return stat.isFile()
      ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`
      : null
  } catch {
    return null
  }
}

function cloneShellCapabilitySnapshot(
  snapshot: CodexNativeShellCapabilitySnapshot,
): CodexNativeShellCapabilitySnapshot {
  const nativeBash: CodexNativeBashCapability = snapshot.nativeBash.status === 'available'
    ? { ...snapshot.nativeBash }
    : { ...snapshot.nativeBash }
  const wsl: CodexWslCapability = snapshot.wsl.status === 'available'
    ? {
        ...snapshot.wsl,
        distributions: snapshot.wsl.distributions.map((distribution) => ({
          name: distribution.name,
          bash: {
            ...distribution.bash,
            launcherArguments: [...distribution.bash.launcherArguments],
          },
        })),
      }
    : {
        ...snapshot.wsl,
        distributions: [],
      }
  return {
    platform: snapshot.platform,
    nativeBash,
    wsl,
    diagnostics: snapshot.diagnostics.map((diagnostic) => ({ ...diagnostic })),
  }
}
