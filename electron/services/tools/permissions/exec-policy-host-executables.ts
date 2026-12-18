// SPDX-License-Identifier: MPL-2.0
import path from 'node:path'

export type HbsExecPolicyHostExecutables = Readonly<
  Record<string, readonly string[]>
>

function asciiLowercase(value: string): string {
  return value.replace(/[A-Z]/gu, (character) => character.toLowerCase())
}

function executableLookupKey(
  value: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32') return value
  const lower = asciiLowercase(value)
  for (const suffix of ['.exe', '.cmd', '.bat', '.com']) {
    if (lower.endsWith(suffix)) return lower.slice(0, -suffix.length)
  }
  return lower
}

function normalizeBareExecutableName(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (typeof value !== 'string' || !value || value === '.' || value === '..') return undefined
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  if (pathApi.basename(value) !== value) return undefined
  return executableLookupKey(value, platform)
}

function normalizeStableWindowsDevicePath(value: string): string {
  const unc = value.match(/^\\\\[?.]\\UNC\\(.+)$/u)
  if (unc?.[1]) return `\\\\${unc[1]}`
  const drive = value.match(/^\\\\[?.]\\([A-Za-z]:[\\/].*)$/u)
  return drive?.[1] ?? value
}

/** Mirrors stable AbsolutePathBuf's lexical, non-filesystem normalization. */
function normalizeHostExecutableAbsolutePath(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined
  if (platform !== 'win32') {
    return path.posix.isAbsolute(value) ? path.posix.normalize(value) : undefined
  }
  const candidate = normalizeStableWindowsDevicePath(value)
  const hasAbsolutePrefix = /^[A-Za-z]:[\\/]/u.test(candidate)
    || /^[\\/]{2}/u.test(candidate)
  return hasAbsolutePrefix && path.win32.isAbsolute(candidate)
    ? path.win32.normalize(candidate)
    : undefined
}

function executablePathLookupKey(
  canonicalPath: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const basename = pathApi.basename(canonicalPath)
  return basename ? executableLookupKey(basename, platform) : undefined
}

/**
 * Main-owned persisted counterpart of stable `host_executable(name, paths)`.
 * Paths are lexical canonical absolutes; this deliberately performs no
 * existence, realpath, executable, or filesystem-identity check.
 */
export function normalizeHbsExecPolicyHostExecutables(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): HbsExecPolicyHostExecutables {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return Object.freeze({})
  }
  const normalized = new Map<string, readonly string[]>()
  for (const [rawName, rawPaths] of Object.entries(value as Record<string, unknown>)) {
    const name = normalizeBareExecutableName(rawName, platform)
    if (name === undefined || !Array.isArray(rawPaths)) continue
    const paths: string[] = []
    for (const rawPath of rawPaths) {
      const canonicalPath = normalizeHostExecutableAbsolutePath(rawPath, platform)
      if (!canonicalPath || executablePathLookupKey(canonicalPath, platform) !== name) continue
      if (!paths.includes(canonicalPath)) paths.push(canonicalPath)
    }
    normalized.set(name, Object.freeze(paths))
  }
  return Object.freeze(Object.fromEntries(normalized))
}

/**
 * Lowers an absolute command to stable's basename lookup key. A declaration
 * restricts that name to its exact canonical paths (including an explicit
 * empty list); when the name has no declaration, stable keeps its compatibility
 * basename fallback.
 */
export function resolveHbsExecPolicyHostExecutableCommand(
  command: readonly string[],
  hostExecutables: HbsExecPolicyHostExecutables,
  platform: NodeJS.Platform = process.platform,
): readonly string[] | undefined {
  const program = command[0]
  if (!program) return undefined
  const canonicalProgram = normalizeHostExecutableAbsolutePath(program, platform)
  if (!canonicalProgram) return undefined
  const name = executablePathLookupKey(canonicalProgram, platform)
  if (name === undefined) return undefined
  const hasDeclaration = Object.prototype.hasOwnProperty.call(hostExecutables, name)
  if (hasDeclaration && !hostExecutables[name]?.includes(canonicalProgram)) return undefined
  return Object.freeze([name, ...command.slice(1)])
}
