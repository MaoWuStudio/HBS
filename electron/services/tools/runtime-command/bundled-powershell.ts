// SPDX-License-Identifier: MPL-2.0
import fs from 'node:fs/promises'
import path from 'node:path'

export interface ResolveBundledWindowsPowerShellOptions {
  readonly platform?: NodeJS.Platform
  readonly arch?: string
  readonly isPackaged?: boolean
  readonly resourcesPath?: string
  readonly moduleDir?: string
  readonly envOverridePath?: string
}

export function isWindowsAppsStorePowerShellPath(candidate: string): boolean {
  const segments = candidate.split(/[\\/]+/u)
  const index = segments.findIndex(part => part.toLowerCase() === 'windowsapps')
  if (index === -1 || index + 1 >= segments.length) return false
  const next = segments[index + 1]!.toLowerCase()
  return next === 'pwsh.exe'
    || next === 'pwsh-preview.exe'
    || next === 'powershell.exe'
    || next.startsWith('microsoft.powershell')
}

/**
 * Computes candidate locations for HBS's bundled self-contained PowerShell 7
 * distribution without importing Electron APIs, so Main and pure Node unit
 * tests resolve identical layouts.
 */
export function resolveBundledWindowsPowerShellCandidates(
  options: ResolveBundledWindowsPowerShellOptions = {},
): readonly string[] {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return Object.freeze([])

  const electronProcess = process as NodeJS.Process & {
    defaultApp?: boolean
    type?: string
    resourcesPath?: string
  }
  const isPackaged = options.isPackaged
    ?? (electronProcess.type === 'browser' && electronProcess.defaultApp !== true)
  const arch = options.arch ?? process.arch

  if (isPackaged) {
    if (arch !== 'x64' && arch !== 'arm64') return Object.freeze([])
    const resourcesPath = (options.resourcesPath ?? electronProcess.resourcesPath)?.trim()
    if (!resourcesPath || !path.win32.isAbsolute(resourcesPath)) return Object.freeze([])
    return Object.freeze([
      path.win32.join(path.win32.normalize(resourcesPath), 'powershell', `win32-${arch}`, 'pwsh.exe'),
    ])
  }

  const candidates: string[] = []
  const envOverride = (options.envOverridePath ?? process.env.HBS_BUNDLED_POWERSHELL_PATH)?.trim()
  if (envOverride && path.win32.isAbsolute(envOverride)) {
    candidates.push(path.win32.normalize(envOverride))
  }
  if (arch === 'x64' || arch === 'arm64') {
    const moduleDir = options.moduleDir ?? __dirname
    const relativeRoots = ['..', '../..', '../../..', '../../../..']
    const seen = new Set<string>(candidates.map(entry => entry.toLowerCase()))
    for (const rel of relativeRoots) {
      const candidate = path.win32.normalize(
        path.win32.resolve(moduleDir, rel, 'build', 'powershell', `win32-${arch}`, 'pwsh.exe'),
      )
      const key = candidate.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      candidates.push(candidate)
    }
  }
  return Object.freeze(candidates)
}

async function isUsablePowerShellFile(candidate: string): Promise<boolean> {
  if (!path.win32.isAbsolute(candidate) || isWindowsAppsStorePowerShellPath(candidate)) {
    return false
  }
  const stat = await fs.stat(candidate).catch(() => undefined)
  if (!stat?.isFile() || stat.size === 0) return false
  const resolved = await fs.realpath(candidate).catch(() => candidate)
  return !isWindowsAppsStorePowerShellPath(resolved)
}

async function findBundledPowerShell(options: ResolveBundledWindowsPowerShellOptions) {
  for (const candidate of resolveBundledWindowsPowerShellCandidates(options)) {
    if (await isUsablePowerShellFile(candidate)) return candidate
  }
  return undefined
}

/** Internal Windows scripts must not pick up a workspace executable from PATH. */
export async function resolveWindowsHelperPowerShell(): Promise<string> {
  const bundled = await findBundledPowerShell({})
  if (bundled) return bundled
  // A source checkout may run Host tests before the development runtime is staged.
  for (const root of [process.env.ProgramW6432, process.env.ProgramFiles]) {
    if (!root) continue
    const installed = path.win32.join(root, 'PowerShell', '7', 'pwsh.exe')
    if (await isUsablePowerShellFile(installed)) return installed
  }
  throw new Error('PowerShell 7 is unavailable for the Windows Host helper.')
}

/**
 * Sets non-intrusive PowerShell defaults (telemetry opt-out and suppressing
 * interactive upgrade banners) and prepends HBS's bundled PowerShell 7
 * directory to the Host process PATH so `pwsh` defaults to the bundled runtime.
 */
export async function ensureBundledWindowsPowerShellOnProcessPath(
  env: NodeJS.ProcessEnv = process.env,
  options: ResolveBundledWindowsPowerShellOptions = {},
): Promise<string | undefined> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') return undefined

  env.POWERSHELL_TELEMETRY_OPTOUT ??= '1'
  env.POWERSHELL_UPDATECHECK ??= 'Off'

  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'Path'
  const rawPath = env[pathKey] ?? ''
  const entries = rawPath
    .split(path.win32.delimiter)
    .map(entry => entry.trim().replace(/^"(.*)"$/u, '$1'))
    .filter(Boolean)

  const candidate = await findBundledPowerShell(options)
  if (!candidate) return undefined
  const pwshDir = path.win32.normalize(path.win32.dirname(candidate))
  const remainingEntries = entries.filter(
    entry => path.win32.normalize(entry).toLowerCase() !== pwshDir.toLowerCase(),
  )
  env[pathKey] = [pwshDir, ...remainingEntries].join(path.win32.delimiter)
  return candidate
}
