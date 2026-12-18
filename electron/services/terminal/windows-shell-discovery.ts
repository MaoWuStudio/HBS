// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import path from 'node:path'
import { access, lstat, readdir, realpath, stat } from 'node:fs/promises'
import { promisify } from 'node:util'
import { resolveBundledWindowsPowerShellCandidates } from '../tools/runtime-command/bundled-powershell'
import type { ResolveTerminalCommandShellOptions } from './terminal-command-shell'

const execFileAsync = promisify(execFile)

function comparePowerShellDirectoryNames(left: string, right: string): number {
  const parse = (value: string) => {
    const match = /^(\d+(?:\.\d+)*)(?:-(.+))?$/u.exec(value)
    return {
      numbers: match ? match[1]!.split('.').map(part => Number.parseInt(part, 10)) : [],
      prerelease: match?.[2] ?? '',
    }
  }
  const a = parse(left), b = parse(right)
  const length = Math.max(a.numbers.length, b.numbers.length)
  for (let index = 0; index < length; index += 1) {
    const diff = (b.numbers[index] ?? 0) - (a.numbers[index] ?? 0)
    if (diff !== 0) return diff
  }
  if (!a.prerelease && b.prerelease) return -1
  if (a.prerelease && !b.prerelease) return 1
  return b.prerelease.localeCompare(a.prerelease)
}

async function collectWindowsPowerShell7FallbackCandidates(env: NodeJS.ProcessEnv): Promise<string[]> {
  const candidates: string[] = []
  const localAppData = env.LOCALAPPDATA?.trim()
  if (localAppData && path.isAbsolute(localAppData)) {
    candidates.push(
      path.join(localAppData, 'Microsoft', 'WindowsApps', 'pwsh.exe'),
      path.join(localAppData, 'Microsoft', 'WindowsApps', 'pwsh-preview.exe'),
    )
  }
  const installRoots = [
    env.ProgramW6432,
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    localAppData && path.isAbsolute(localAppData) ? path.join(localAppData, 'Programs') : undefined,
  ].filter((root): root is string => Boolean(root?.trim() && path.isAbsolute(root.trim())))
  const seenRoots = new Set<string>()
  for (const root of installRoots) {
    const psRoot = path.join(root.trim(), 'PowerShell')
    const rootKey = path.normalize(psRoot).toLowerCase()
    if (seenRoots.has(rootKey)) continue
    seenRoots.add(rootKey)
    try {
      const entries = await readdir(psRoot, { withFileTypes: true })
      const versionDirs = entries
        .filter(entry => entry.isDirectory() && /^\d+(?:\.\d+)*(?:-[A-Za-z0-9._-]+)?$/u.test(entry.name))
        .map(entry => entry.name)
        .sort(comparePowerShellDirectoryNames)
      for (const dir of versionDirs) {
        candidates.push(path.join(psRoot, dir, 'pwsh.exe'), path.join(psRoot, dir, 'pwsh-preview.exe'))
      }
    } catch { /* Standard PowerShell directory is optional. */ }
  }
  const userProfile = env.USERPROFILE?.trim()
  if (userProfile && path.isAbsolute(userProfile)) {
    candidates.push(path.join(userProfile, '.dotnet', 'tools', 'pwsh.exe'))
  }
  return candidates
}

async function defaultQueryWindowsRegistryAppPath(executableName: string): Promise<string | undefined> {
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR
  const regExe = systemRoot ? path.join(systemRoot, 'System32', 'reg.exe') : 'reg.exe'
  for (const hive of ['HKCU', 'HKLM']) {
    try {
      const { stdout } = await execFileAsync(
        regExe,
        ['query', `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${executableName}`, '/ve'],
        { windowsHide: true, timeout: 1500, encoding: 'utf8' },
      )
      const match = /\bREG_(?:SZ|EXPAND_SZ)\s+([^\r\n]+)/iu.exec(stdout)
      const resolved = match?.[1]?.trim().replace(/^"(.*)"$/u, '$1').trim()
      if (resolved && path.isAbsolute(resolved)) return resolved
    } catch { /* Try next registry hive. */ }
  }
  return undefined
}

async function resolveExecutableCandidate(
  candidate: string,
  allowWindowsAppsAlias: boolean,
): Promise<string | undefined> {
  try {
    if ((await stat(candidate)).isFile()) {
      return await realpath(candidate).catch(() => path.normalize(candidate))
    }
  } catch {
    if (allowWindowsAppsAlias && /[\\/]WindowsApps[\\/][^\\/]+\.exe$/iu.test(candidate)) {
      try {
        const linkStats = await lstat(candidate)
        if ((linkStats.isFile() || linkStats.isSymbolicLink()) && linkStats.size > 0) {
          await access(candidate)
          return path.win32.normalize(candidate)
        }
      } catch { /* App Execution Alias is absent or inaccessible. */ }
    }
  }
  return undefined
}

export async function findWindowsShell(
  name: string, pathDirectories: string[], options: ResolveTerminalCommandShellOptions,
): Promise<string | undefined> {
  const env = options.env ?? process.env
  const bundledCandidates = name === 'pwsh'
    ? (options.bundledPowerShellCandidates ?? (options.env === undefined ? resolveBundledWindowsPowerShellCandidates() : []))
    : []
  let candidates = [
    ...bundledCandidates,
    ...pathDirectories.map(entry => path.join(entry, `${name}.exe`)),
  ]
  if (name === 'pwsh') {
    candidates.push(
      ...pathDirectories.map(entry => path.join(entry, 'pwsh-preview.exe')),
      ...await collectWindowsPowerShell7FallbackCandidates(env),
    )
  }
  if (name === 'bash' || name === 'sh') {
    for (const entry of pathDirectories) {
      try {
        if ((await stat(path.join(entry, 'git.exe'))).isFile()) candidates.push(path.resolve(entry, '..', 'usr', 'bin', `${name}.exe`), path.resolve(entry, '..', 'bin', `${name}.exe`))
      } catch { /* Git for Windows can expose only its cmd directory on PATH. */ }
    }
  }
  const windowsRoot = env.SystemRoot ?? env.WINDIR
  if (windowsRoot && name === 'bash') {
    // The System32 bash.exe is a WSL launcher, not Git Bash. Prefer an
    // installed native interpreter while retaining PATH order for other shells.
    const wslLauncher = path.resolve(windowsRoot, 'System32', 'bash.exe').toLowerCase()
    const isWslLauncher = (candidate: string) => path.resolve(candidate).toLowerCase() === wslLauncher
    candidates = [...candidates.filter(candidate => !isWslLauncher(candidate)), ...candidates.filter(isWslLauncher)]
  }
  if (windowsRoot && name === 'powershell') candidates.push(path.join(windowsRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'))
  if (windowsRoot && name === 'cmd') candidates.push(path.join(windowsRoot, 'System32', 'cmd.exe'))
  const allowWindowsAppsAlias = name === 'pwsh'
  const seen = new Set<string>()
  for (const candidate of candidates) {
    const key = path.normalize(candidate).toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    const isBundledCandidate = bundledCandidates.some(
      bundled => path.normalize(bundled).toLowerCase() === key,
    )
    const executablePath = await resolveExecutableCandidate(candidate, allowWindowsAppsAlias && !isBundledCandidate)
    if (executablePath) return executablePath
  }
  if (name === 'pwsh') {
    const queryAppPath = options.queryRegistryAppPath ?? (options.env ? undefined : defaultQueryWindowsRegistryAppPath)
    if (queryAppPath) {
      for (const exeName of ['pwsh.exe', 'pwsh-preview.exe']) {
        const registered = await queryAppPath(exeName)
        if (!registered) continue
        const executablePath = await resolveExecutableCandidate(registered, true)
        if (executablePath) return executablePath
      }
    }
  }
  return undefined
}
