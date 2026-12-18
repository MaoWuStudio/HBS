// SPDX-License-Identifier: MPL-2.0
import { execFile } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'

/** Git for Windows registers its installation even when Git is absent from PATH. */
export async function resolveRegisteredWindowsGit(platform: NodeJS.Platform): Promise<string | undefined> {
  if (platform !== 'win32' || process.platform !== 'win32') return undefined
  const systemRoot = process.env.SystemRoot ?? process.env.WINDIR
  if (!systemRoot || !path.isAbsolute(systemRoot)) return undefined
  const reg = path.join(systemRoot, 'System32', 'reg.exe')
  const locations = await Promise.all([
    ['HKCU', '/reg:64'], ['HKLM', '/reg:64'], ['HKCU', '/reg:32'], ['HKLM', '/reg:32'],
  ].map(([hive, view]) => new Promise<string | undefined>(resolve => {
    execFile(reg, ['query', `${hive}\\Software\\GitForWindows`, '/v', 'InstallPath', view],
      { windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
        resolve(error ? undefined : /^\s*InstallPath\s+REG_SZ\s+(.+)$/imu.exec(stdout)?.[1]?.trim())
      })
  })))
  for (const location of locations) {
    if (!location || !path.isAbsolute(location)) continue
    const executable = path.join(location, 'cmd', 'git.exe')
    const stat = await fs.stat(executable).catch(() => undefined)
    if (stat?.isFile()) return executable
  }
  return undefined
}

/**
 * Appends Git for Windows' `cmd` directory to the Host process PATH when `git.exe`
 * is installed in the Windows Registry but missing from the current PATH, so
 * Agent `run_command` and user terminals can invoke `git` directly.
 */
export async function ensureRegisteredWindowsGitOnProcessPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  resolveGit: (targetPlatform: NodeJS.Platform) => Promise<string | undefined> = resolveRegisteredWindowsGit,
): Promise<string | undefined> {
  if (platform !== 'win32') return undefined
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'Path'
  const rawPath = env[pathKey] ?? ''
  const entries = rawPath
    .split(path.win32.delimiter)
    .map(entry => entry.trim().replace(/^"(.*)"$/u, '$1'))
    .filter(Boolean)
  for (const entry of entries) {
    if (!path.win32.isAbsolute(entry)) continue
    const stat = await fs.stat(path.win32.join(entry, 'git.exe')).catch(() => undefined)
    if (stat?.isFile()) return undefined
  }
  const executable = await resolveGit(platform)
  if (!executable || !path.win32.isAbsolute(executable)) return undefined
  const gitCmdDir = path.win32.normalize(path.win32.dirname(executable))
  const alreadyListed = entries.some(
    entry => path.win32.normalize(entry).toLowerCase() === gitCmdDir.toLowerCase(),
  )
  if (!alreadyListed) {
    env[pathKey] = rawPath ? `${rawPath}${path.win32.delimiter}${gitCmdDir}` : gitCmdDir
  }
  return executable
}
