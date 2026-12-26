// SPDX-License-Identifier: MPL-2.0
import { constants } from 'node:fs'
import path from 'node:path'
import { access, stat } from 'node:fs/promises'
import { terminalPlatform } from '../host/platform-composition'
import { findWindowsShell } from './windows-shell-discovery'

export interface TerminalShell { executablePath: string; argv: readonly string[]; id?: string; name?: string; version?: string | null }

export interface ResolveTerminalCommandShellOptions {
  preferredShellId?: () => string
  env?: NodeJS.ProcessEnv
  queryRegistryAppPath?: (executableName: string) => Promise<string | undefined>
  bundledPowerShellCandidates?: readonly string[]
}

export function isPowerShellExecutableName(executablePathOrName: string): boolean {
  const name = path.basename(executablePathOrName).toLowerCase().replace(/\.exe$/u, '')
  return name === 'powershell' || name === 'pwsh' || name === 'pwsh-preview'
}

/** Command arguments follow the selected interpreter, never the default shell's syntax. */
export function terminalCommandArgv(shell: TerminalShell, command: string): string[] {
  const name = path.basename(shell.executablePath).toLowerCase().replace(/\.exe$/u, '')
  if (isPowerShellExecutableName(name)) return [...shell.argv, '-Command', command]
  if (name === 'cmd') return [...shell.argv, '/d', '/s', '/c', command]
  if (['bash', 'sh', 'zsh', 'fish'].includes(name)) return [...shell.argv, '-c', command]
  throw new Error(`terminal_shell_command_unsupported: ${name}`)
}

function splitPathDirectories(rawPath: string): string[] {
  return rawPath
    .split(path.delimiter)
    .map(entry => entry.trim().replace(/^"(.*)"$/u, '$1').trim())
    .filter(entry => Boolean(entry) && path.isAbsolute(entry))
}

async function findPosixShell(name: string, pathDirectories: string[]): Promise<string | undefined> {
  for (const directory of pathDirectories) {
    const candidate = path.join(directory, name)
    try {
      if (!(await stat(candidate)).isFile()) continue
      // The original name selects the shell grammar, e.g. sh may link to dash.
      await access(candidate, constants.X_OK)
      return candidate
    } catch { /* Missing or not executable. Continue searching PATH. */ }
  }
  return undefined
}

const findShell = terminalPlatform.shellSearch === 'windows' ? findWindowsShell : findPosixShell

const DEFAULT_SHELL_RESOLUTION_CACHE_TTL_MS = 5_000
const defaultShellResolutionCache = new Map<string, { shell: TerminalShell; resolvedAtMs: number }>()

function defaultShellCacheKey(name: string): string {
  const env = process.env
  const envPath = terminalPlatform.searchPath(env)
  return [
    name,
    envPath,
    env.SystemRoot ?? '',
    env.WINDIR ?? '',
    env.LOCALAPPDATA ?? '',
    env.ProgramW6432 ?? '',
    env.ProgramFiles ?? '',
    env['ProgramFiles(x86)'] ?? '',
    env.USERPROFILE ?? '',
  ].join('\0')
}

export async function resolveTerminalCommandShell(
  language: string,
  options: ResolveTerminalCommandShellOptions = {},
): Promise<TerminalShell | undefined> {
  const lang = language.toLowerCase()
  if (lang === 'shell' || lang === 'console' || lang === 'terminal') return undefined
  // A Markdown language identifies a syntax. Only a shell picker ID selects Windows PowerShell.
  if (lang === 'ps1' || lang === 'powershell') {
    const legacy = terminalPlatform.shellSearch === 'windows' && options.preferredShellId?.() === 'powershell'
    return resolveTerminalShellById(legacy ? 'powershell' : 'pwsh', options)
  }
  const id = lang === 'bat' || lang === 'batch' ? 'cmd' : lang
  return resolveTerminalShellById(id, options)
}

export async function resolveTerminalShellById(
  id: string,
  options: ResolveTerminalCommandShellOptions = {},
): Promise<TerminalShell> {
  const name = id.toLowerCase()
  if (!['powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh', 'fish'].includes(name)
    || ((name === 'cmd' || name === 'powershell') && terminalPlatform.shellSearch !== 'windows')) {
    throw new Error('terminal_command_language_unsupported')
  }
  const useDefaultCache = options.env === undefined
    && options.queryRegistryAppPath === undefined
    && options.bundledPowerShellCandidates === undefined
  const cacheKey = useDefaultCache ? defaultShellCacheKey(name) : ''
  if (useDefaultCache) {
    const cached = defaultShellResolutionCache.get(cacheKey)
    if (cached && Date.now() - cached.resolvedAtMs < DEFAULT_SHELL_RESOLUTION_CACHE_TTL_MS) {
      return cached.shell
    }
  }
  const directories = splitPathDirectories(terminalPlatform.searchPath(options.env ?? process.env))
  const executablePath = await findShell(name, directories, options)
  if (!executablePath) throw new Error(`terminal_shell_not_found: ${name}`)
  const shell = { executablePath, argv: name === 'powershell' || name === 'pwsh' ? ['-NoLogo'] : [] }
  if (useDefaultCache) defaultShellResolutionCache.set(cacheKey, { shell, resolvedAtMs: Date.now() })
  return shell
}
