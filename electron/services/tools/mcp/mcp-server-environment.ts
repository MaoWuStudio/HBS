// SPDX-License-Identifier: MPL-2.0
import fs from 'fs'
import path from 'path'

// Windows documents a 32,767-character user-defined environment variable limit.
// This is not a portable MCP limit or an environment-block size budget.
const WINDOWS_MCP_ENV_VALUE_CHARS = 32_767

const MCP_INHERITED_ENV_KEYS = [
  'ALLUSERSPROFILE',
  'ALL_PROXY',
  'APPDATA',
  'CI',
  'COLORTERM',
  'CommonProgramFiles',
  'CommonProgramFiles(x86)',
  'CommonProgramW6432',
  'COMPUTERNAME',
  'HOME',
  'HOMEDRIVE',
  'HOMEPATH',
  'HTTPS_PROXY',
  'HTTP_PROXY',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LC_MESSAGES',
  'LOCALAPPDATA',
  'LOGNAME',
  'NODE_EXTRA_CA_CERTS',
  'NO_COLOR',
  'NO_PROXY',
  'NPM_CONFIG_CACHE',
  'NPM_CONFIG_CAFILE',
  'NPM_CONFIG_FETCH_RETRIES',
  'NPM_CONFIG_FETCH_TIMEOUT',
  'NPM_CONFIG_GLOBALCONFIG',
  'NPM_CONFIG_HTTPS_PROXY',
  'NPM_CONFIG_NO_PROXY',
  'NPM_CONFIG_OFFLINE',
  'NPM_CONFIG_PREFER_OFFLINE',
  'NPM_CONFIG_PROXY',
  'NPM_CONFIG_REGISTRY',
  'NPM_CONFIG_STRICT_SSL',
  'NPM_CONFIG_USERCONFIG',
  'NUMBER_OF_PROCESSORS',
  'OS',
  'PATH',
  'PATHEXT',
  'PROCESSOR_ARCHITECTURE',
  'ProgramData',
  'ProgramFiles',
  'ProgramFiles(x86)',
  'ProgramW6432',
  'PUBLIC',
  'SHELL',
  'SSL_CERT_DIR',
  'SSL_CERT_FILE',
  'SystemDrive',
  'SystemRoot',
  'TEMP',
  'TERM',
  'TMP',
  'USER',
  'USERDOMAIN',
  'USERNAME',
  'USERPROFILE',
  'WINDIR',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
] as const

const CASE_TOLERANT_POSIX_KEYS = new Set([
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'ALL_PROXY',
  'NPM_CONFIG_CACHE',
  'NPM_CONFIG_CAFILE',
  'NPM_CONFIG_FETCH_RETRIES',
  'NPM_CONFIG_FETCH_TIMEOUT',
  'NPM_CONFIG_GLOBALCONFIG',
  'NPM_CONFIG_HTTPS_PROXY',
  'NPM_CONFIG_NO_PROXY',
  'NPM_CONFIG_OFFLINE',
  'NPM_CONFIG_PREFER_OFFLINE',
  'NPM_CONFIG_PROXY',
  'NPM_CONFIG_REGISTRY',
  'NPM_CONFIG_STRICT_SSL',
  'NPM_CONFIG_USERCONFIG',
])

const WINDOWS_PAREN_ENV_KEYS = new Set([
  'ProgramFiles(x86)',
  'CommonProgramFiles(x86)',
])

function isSafeMcpEnvironmentEntry(key: string, value: unknown, platform: NodeJS.Platform): value is string {
  const validKey = /^[A-Za-z_][A-Za-z0-9_]*$/.test(key)
    || (platform === 'win32' && WINDOWS_PAREN_ENV_KEYS.has(key))
  return validKey
    && typeof value === 'string'
    && (platform !== 'win32' || value.length <= WINDOWS_MCP_ENV_VALUE_CHARS)
    && !value.includes('\0')
}

/**
 * Materializes the exact Host environment snapshot admitted for an MCP
 * process. Provider/session secrets are not inherited. Callers must bind the
 * returned snapshot, not merely the manifest's explicit env map.
 */
export function buildMcpServerEnvironment(
  explicitEnv: Record<string, string> | undefined,
  sourceEnv: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const result = Object.create(null) as NodeJS.ProcessEnv
  const windowsValues = new Map<string, string>()
  if (platform === 'win32') {
    for (const [name, value] of Object.entries(sourceEnv)) {
      const key = name.toLowerCase()
      if (typeof value === 'string' && !windowsValues.has(key)) windowsValues.set(key, value)
    }
  }
  const read = (key: string) => {
    const exact = sourceEnv[key]
    if (typeof exact === 'string') return exact
    if (platform === 'win32') return windowsValues.get(key.toLowerCase())
    return CASE_TOLERANT_POSIX_KEYS.has(key) ? sourceEnv[key.toLowerCase()] : undefined
  }
  for (const key of MCP_INHERITED_ENV_KEYS) {
    const value = read(key)
    if (isSafeMcpEnvironmentEntry(key, value, platform)) result[key] = value
  }

  for (const [key, value] of Object.entries(explicitEnv ?? {})) {
    if (!isSafeMcpEnvironmentEntry(key, value, platform)) {
      throw new Error('mcp_environment_invalid')
    }
    result[key] = value
  }

  if (platform === 'win32') {
    const systemRoot = read('SystemRoot')
    if (typeof systemRoot === 'string' && path.win32.isAbsolute(systemRoot) && !systemRoot.includes('\0')) {
      result.SystemRoot = systemRoot
      result.WINDIR = systemRoot
      result.ComSpec = path.win32.join(systemRoot, 'System32', 'cmd.exe')
      result.PATHEXT = '.COM;.EXE;.BAT;.CMD'
    }
  }
  return result
}

function canonicalWindowsMcpPathDirectory(value: string): string | undefined {
  const requested = value.trim()
  if (!requested || requested.includes('\0') || !path.win32.isAbsolute(requested)) {
    return undefined
  }
  try {
    const canonical = path.win32.normalize(fs.realpathSync.native(path.win32.normalize(requested)))
    if (!path.win32.isAbsolute(canonical) || canonical.includes('\0')) return undefined
    const stats = fs.statSync(canonical)
    return stats.isDirectory() ? canonical : undefined
  } catch {
    return undefined
  }
}

/**
 * Main-owned materialization of the exact Windows environment that will reach
 * the broker. The executable directory and admitted PATH entries are
 * canonicalized before the process-definition digest is created. Containment
 * may revalidate their identities, but must not rewrite this snapshot.
 */
export function materializeWindowsMcpControlledEnvironment(input: {
  executablePath: string
  env: Readonly<Record<string, string>>
  fallbackPathDirectories?: readonly string[]
}): Readonly<{
  env: Readonly<Record<string, string>>
  controlledPath: string
}> {
  const executableDirectory = canonicalWindowsMcpPathDirectory(
    path.win32.dirname(input.executablePath),
  )
  if (!executableDirectory) throw new Error('mcp_process_execution_authority_unavailable')

  let requestedPath = ''
  for (const [key, value] of Object.entries(input.env)) {
    // Windows environment names are case-insensitive. Preserve the same
    // last-declaration-wins rule used when explicit manifest env is merged.
    if (key.toLowerCase() === 'path') requestedPath = value
  }

  const directories = [executableDirectory]
  const seen = new Set([executableDirectory.toLowerCase()])
  const requestedDirectories = new Set([
    ...requestedPath.split(path.win32.delimiter),
    ...(input.fallbackPathDirectories ?? []),
  ])
  // Reuse only exact spellings in this materialization. Aliases still have to
  // resolve on disk, and a later process binding always observes fresh paths.
  requestedDirectories.delete(executableDirectory)
  for (const requested of requestedDirectories) {
    const canonical = canonicalWindowsMcpPathDirectory(requested)
    if (!canonical) continue
    const key = canonical.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    directories.push(canonical)
  }
  const controlledPath = directories.join(path.win32.delimiter)
  const env = Object.fromEntries(
    Object.entries(input.env).filter(([key]) => key.toLowerCase() !== 'path'),
  )
  env.Path = controlledPath
  return Object.freeze({
    env: Object.freeze(env),
    controlledPath,
  })
}
