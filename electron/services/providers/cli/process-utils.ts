// SPDX-License-Identifier: MPL-2.0
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import { existsSync, readdirSync } from 'fs'
import { homedir } from 'os'
import path from 'path'

export const STDERR_CAP_BYTES = 8 * 1024
export const CLI_RESOLUTION_CACHE_MAX_ENTRIES = 256
export const CLI_RESOLUTION_CACHE_TTL_MS = 5 * 60 * 1000

const MAX_NODE_TIMER_DELAY_MS = 2_147_483_647

export function resolveExplicitCliTimeoutMs(value: unknown): number | null {
  return typeof value === 'number'
    && Number.isSafeInteger(value)
    && value > 0
    && value <= MAX_NODE_TIMER_DELAY_MS
    ? value
    : null
}

export function scheduleExplicitCliTimeout(
  timeoutMs: number | null,
  onTimeout: () => void,
): NodeJS.Timeout | null {
  return timeoutMs === null ? null : setTimeout(onTimeout, timeoutMs)
}

type CliStderrSource = 'codex'

export interface ResolvedSpawnCommand {
  command: string
  args: string[]
  resolvedPath?: string
}

export interface ResolveCliSpawnOptions {
  bypassCache?: boolean
}

export interface ResolveWindowsCmdExecutableOptions {
  candidates?: readonly string[]
  platform?: NodeJS.Platform
}

export function appendCappedStderr(current: string, chunk: Buffer | string, limit = STDERR_CAP_BYTES): string {
  const next = current + chunk.toString()
  if (next.length <= limit) return next
  return next.slice(0, limit) + '\n...[stderr truncated]'
}

export function sanitizeCliStderr(source: CliStderrSource, stderr: string): string {
  if (!stderr.trim()) {
    return ''
  }

  const patterns = source === 'codex'
    ? [
        /WARN codex_core::shell_snapshot: Failed to create shell snapshot for powershell/i,
        /Shell snapshot not supported yet for PowerShell/i,
      ]
    : []

  const filteredLines = stderr
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => {
      const normalized = line.trim()
      if (!normalized) {
        return false
      }
      return !patterns.some((pattern) => pattern.test(normalized))
    })

  return filteredLines.join('\n').trim()
}

export function terminateChildProcess(
  proc: ChildProcess | null,
  options: { forceWindowsTaskkill?: boolean } = {},
) {
  if (!proc || proc.killed) return

  try {
    proc.kill('SIGTERM')
  } catch {}

  if (
    process.platform === 'win32'
    && proc.pid
    && (!process.env.VITEST || options.forceWindowsTaskkill)
  ) {
    try {
      const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        shell: false,
      })
      killer.unref()
    } catch {}
  }
}

interface CliResolutionCacheEntry {
  resolution: WindowsExecutableResolution
  expiresAtMs: number
}

const cliResolutionCache = new Map<string, CliResolutionCacheEntry>()

function pruneCliResolutionCache(now = Date.now()) {
  for (const [key, entry] of cliResolutionCache) {
    if (entry.expiresAtMs <= now) cliResolutionCache.delete(key)
  }
}

function readCliResolutionCache(cacheKey: string) {
  pruneCliResolutionCache()
  const cached = cliResolutionCache.get(cacheKey)
  if (!cached) return null
  if (!isValidResolution(cached.resolution)) {
    cliResolutionCache.delete(cacheKey)
    return null
  }
  cliResolutionCache.delete(cacheKey)
  cliResolutionCache.set(cacheKey, cached)
  return cached.resolution
}

function writeCliResolutionCache(cacheKey: string, resolution: WindowsExecutableResolution) {
  pruneCliResolutionCache()
  cliResolutionCache.delete(cacheKey)
  cliResolutionCache.set(cacheKey, {
    resolution,
    expiresAtMs: Date.now() + CLI_RESOLUTION_CACHE_TTL_MS,
  })
  while (cliResolutionCache.size > CLI_RESOLUTION_CACHE_MAX_ENTRIES) {
    const oldestKey = cliResolutionCache.keys().next().value
    if (typeof oldestKey !== 'string') break
    cliResolutionCache.delete(oldestKey)
  }
}

export function resolveCliSpawnCommand(
  executable: string,
  args: string[],
  options: ResolveCliSpawnOptions = {},
): ResolvedSpawnCommand {
  if (process.platform !== 'win32') {
    return { command: executable, args }
  }

  const cacheKey = normalizeCliCacheKey(executable)
  let resolved: WindowsExecutableResolution | null = null

  if (!options.bypassCache && cacheKey) {
    resolved = readCliResolutionCache(cacheKey)
  }

  if (!resolved) {
    resolved = resolveWindowsExecutable(executable)
    if (cacheKey) {
      if (resolved) {
        writeCliResolutionCache(cacheKey, resolved)
      } else {
        cliResolutionCache.delete(cacheKey)
      }
    }
  }

  if (!resolved) {
    return { command: executable, args }
  }

  return buildResolvedSpawnCommand(resolved, args)
}

export function clearCliSpawnCommandCache(executable?: string) {
  if (!executable) {
    cliResolutionCache.clear()
    return
  }

  const cacheKey = normalizeCliCacheKey(executable)
  if (cacheKey) {
    cliResolutionCache.delete(cacheKey)
  }
}

export function getCliSpawnCommandCacheSnapshot(): Record<string, string> {
  pruneCliResolutionCache()
  const snapshot: Record<string, string> = {}
  for (const [key, entry] of cliResolutionCache.entries()) {
    snapshot[key] = entry.resolution.targetPath
  }
  return snapshot
}

export function resolveNodeScriptRunner(): string {
  if (!process.versions.electron) {
    return process.execPath
  }

  return resolveNodeExecutable() ?? process.execPath
}

export function resolveWindowsCmdExecutable(options: ResolveWindowsCmdExecutableOptions = {}): string | null {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return 'cmd'
  }

  return findFirstExisting(Array.from(options.candidates ?? getWindowsCmdExecutableCandidates()))
}

export function getWindowsCmdExecutableCandidates(
  env: NodeJS.ProcessEnv = process.env,
  processExecPath = process.execPath,
): string[] {
  return uniqueWindowsAbsolutePaths([
    env.ComSpec,
    env.COMSPEC,
    cmdPathFromWindowsRoot(env.SystemRoot),
    cmdPathFromWindowsRoot(env.WINDIR),
    cmdPathFromSystemDrive(env.SystemDrive),
    cmdPathFromWindowsRoot(path.join(path.parse(processExecPath).root, 'Windows')),
  ])
}

function cmdPathFromWindowsRoot(root: string | undefined): string | null {
  const trimmed = root?.trim()
  return trimmed ? path.join(trimmed, 'System32', 'cmd.exe') : null
}

function cmdPathFromSystemDrive(systemDrive: string | undefined): string | null {
  const trimmed = systemDrive?.trim().replace(/[\\/]+$/, '')
  return trimmed ? cmdPathFromWindowsRoot(path.join(trimmed, 'Windows')) : null
}

function uniqueWindowsAbsolutePaths(values: Array<string | null | undefined>): string[] {
  const seen = new Set<string>()
  const result: string[] = []
  for (const value of values) {
    const normalized = normalizeWindowsAbsolutePath(value)
    if (!normalized) continue
    const key = normalized.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    result.push(normalized)
  }
  return result
}

function normalizeWindowsAbsolutePath(value: string | null | undefined): string | null {
  const trimmed = value?.trim()
  if (!trimmed) return null
  return path.isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed) || /^\\\\/.test(trimmed)
    ? trimmed
    : null
}

function buildResolvedSpawnCommand(
  resolved: WindowsExecutableResolution,
  args: string[],
): ResolvedSpawnCommand {
  if (resolved.kind === 'node-script') {
    return {
      command: resolved.command,
      args: [...resolved.prefixArgs, ...args],
      resolvedPath: resolved.targetPath,
    }
  }

  if (resolved.kind === 'cmd-shim') {
    const command = resolveWindowsCmdExecutable()
    if (!command) {
      throw new Error('Unable to resolve an absolute Windows cmd.exe path for CLI shim execution.')
    }
    return {
      command,
      args: ['/d', '/s', '/c', formatWindowsCommandLine(resolved.targetPath, args)],
      resolvedPath: resolved.targetPath,
    }
  }

  return {
    command: resolved.targetPath,
    args,
    resolvedPath: resolved.targetPath,
  }
}

function normalizeCliCacheKey(executable: string): string | null {
  const normalized = executable.trim()
  if (!normalized) return null
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function formatWindowsCommandLine(command: string, args: string[]): string {
  return [quoteWindowsArg(command), ...args.map(quoteWindowsArg)].join(' ')
}

function quoteWindowsArg(arg: string): string {
  if (arg.length === 0) return '""'
  if (!/[ \t"&()<>^|]/.test(arg) && !/[\r\n]/.test(arg)) {
    return arg
  }
  return `"${arg.replace(/"/g, '""')}"`
}

type WindowsExecutableResolution =
  | { kind: 'direct'; targetPath: string }
  | { kind: 'cmd-shim'; targetPath: string }
  | { kind: 'node-script'; targetPath: string; command: string; prefixArgs: string[] }

function resolveWindowsExecutable(executable: string): WindowsExecutableResolution | null {
  const normalized = executable.trim()
  if (!normalized) return null

  if (isPathLike(normalized) && existsSync(normalized)) {
    return classifyResolvedPath(normalized)
  }

  const lower = normalized.toLowerCase()

  if (lower === 'claude') {
    const candidate = findFirstExisting([
      path.join(homedir(), '.local', 'bin', 'claude.exe'),
      path.join(homedir(), '.local', 'bin', 'claude'),
      ...resolveWhereCandidates('claude'),
    ])
    return candidate ? classifyResolvedPath(candidate) : null
  }

  if (lower === 'codex') {
    const npmRoot = process.env.APPDATA ? path.join(process.env.APPDATA, 'npm') : null
    if (npmRoot) {
      const scriptPath = path.join(npmRoot, 'node_modules', '@openai', 'codex', 'bin', 'codex.js')
      const nodeExe = resolveNodeExecutable()
      if (nodeExe && existsSync(scriptPath)) {
        return { kind: 'node-script', targetPath: scriptPath, command: nodeExe, prefixArgs: [scriptPath] }
      }

      const cmdShim = path.join(npmRoot, 'codex.cmd')
      if (existsSync(cmdShim)) {
        return { kind: 'cmd-shim', targetPath: cmdShim }
      }
    }

    const vscodeExe = findLatestMatchingFile(
      path.join(homedir(), '.vscode', 'extensions'),
      /^openai\.chatgpt-.*$/i,
      ['bin', 'windows-x86_64', 'codex.exe'],
    )
    if (vscodeExe) {
      return { kind: 'direct', targetPath: vscodeExe }
    }

    const candidate = findFirstExisting(resolveWhereCandidates('codex'))
    return candidate ? classifyResolvedPath(candidate) : null
  }

  if (lower === 'grok') {
    const npmRoot = process.env.APPDATA ? path.join(process.env.APPDATA, 'npm') : null
    const candidate = findFirstExisting([
      path.join(homedir(), '.local', 'bin', 'grok.exe'),
      path.join(homedir(), '.local', 'bin', 'grok'),
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'grok', 'grok.exe') : null,
      npmRoot ? path.join(npmRoot, 'grok.cmd') : null,
      ...resolveWhereCandidates('grok'),
    ])
    return candidate ? classifyResolvedPath(candidate) : null
  }

  return null
}

function classifyResolvedPath(targetPath: string): WindowsExecutableResolution {
  const ext = path.extname(targetPath).toLowerCase()
  if (ext === '.cmd' || ext === '.bat') {
    return { kind: 'cmd-shim', targetPath }
  }
  return { kind: 'direct', targetPath }
}

function isValidResolution(resolution: WindowsExecutableResolution): boolean {
  if (resolution.kind === 'node-script') {
    return existsSync(resolution.command) && existsSync(resolution.targetPath)
  }
  return existsSync(resolution.targetPath)
}

function isPathLike(value: string): boolean {
  return value.includes('\\') || value.includes('/') || path.isAbsolute(value)
}

function findFirstExisting(candidates: Array<string | null | undefined>): string | null {
  for (const candidate of candidates) {
    if (candidate && existsSync(candidate)) {
      return candidate
    }
  }
  return null
}

function resolveWhereCandidates(command: string): string[] {
  try {
    const result = spawnSync('where.exe', [command], {
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf8',
      timeout: 3000,
    })
    if (result.status !== 0 || !result.stdout) {
      return []
    }
    return result.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  } catch {
    return []
  }
}

function resolveNodeExecutable(): string | null {
  const candidates = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'nodejs', 'node.exe') : null,
    process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'nodejs', 'node.exe') : null,
    process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'nodejs', 'node.exe') : null,
    ...resolveWhereCandidates('node'),
  ]
  return findFirstExisting(candidates)
}

function findLatestMatchingFile(rootDir: string, dirPattern: RegExp, childParts: string[]): string | null {
  try {
    const dirs = readdirSync(rootDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && dirPattern.test(entry.name))
      .map((entry) => entry.name)
      .sort((a, b) => b.localeCompare(a))

    for (const dir of dirs) {
      const candidate = path.join(rootDir, dir, ...childParts)
      if (existsSync(candidate)) {
        return candidate
      }
    }
  } catch {}
  return null
}
