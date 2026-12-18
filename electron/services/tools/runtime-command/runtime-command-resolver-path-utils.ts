// SPDX-License-Identifier: MPL-2.0
import path from 'path'

export const DEFAULT_RUNTIME_COMMAND_WINDOWS_PATHEXT = '.COM;.EXE;.BAT;.CMD'

export function readRuntimeCommandEnvironmentValue(
  environment: NodeJS.ProcessEnv,
  name: string,
  platform: NodeJS.Platform,
): string | undefined {
  const directDescriptor = Object.getOwnPropertyDescriptor(environment, name)
  if (directDescriptor && 'value' in directDescriptor && typeof directDescriptor.value === 'string') {
    return directDescriptor.value
  }
  if (platform !== 'win32') return undefined
  const key = name.toLowerCase()
  for (const candidate of Object.keys(environment)) {
    if (candidate.toLowerCase() !== key) continue
    const descriptor = Object.getOwnPropertyDescriptor(environment, candidate)
    if (descriptor && 'value' in descriptor && typeof descriptor.value === 'string') {
      return descriptor.value
    }
  }
  return undefined
}

export function readCanonicalRuntimeCommandWindowsRoot(
  value: string | undefined,
): string | undefined {
  if (!value || !path.win32.isAbsolute(value)) return undefined
  const normalized = path.win32.normalize(value).replace(/[\\/]+$/, '')
  return /^[A-Za-z]:\\Windows$/i.test(normalized) ? normalized : undefined
}

export function readRuntimeCommandWindowsPathext(
  environment: NodeJS.ProcessEnv,
): string | undefined {
  const value = readRuntimeCommandEnvironmentValue(environment, 'PATHEXT', 'win32')
    ?? DEFAULT_RUNTIME_COMMAND_WINDOWS_PATHEXT
  return value.length <= 32_767 && !value.includes('\0') ? value : undefined
}

export function runtimeCommandWindowsExecutableExtensions(pathext: string): readonly string[] {
  return Object.freeze(pathext.split(';').filter((extension) => extension.length > 0))
}

export function safeRuntimeCommandChildRoot(
  value: string | undefined,
  home: string,
): string | undefined {
  if (!value || !path.win32.isAbsolute(value)) return undefined
  const normalized = path.win32.normalize(value)
  return isSameOrInsideRuntimeCommandPath(normalized, home, path.win32)
    ? normalized
    : undefined
}

export function dedupeRuntimeCommandPaths(
  values: readonly (string | undefined)[],
  platform: NodeJS.Platform,
): string[] {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const result: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    if (!value || !pathApi.isAbsolute(value)) continue
    const normalized = pathApi.normalize(value)
    const key = normalizeRuntimeCommandPathIdentity(normalized, platform)
    if (!seen.has(key)) {
      seen.add(key)
      result.push(normalized)
    }
  }
  return result
}

export function normalizeRuntimeCommandPathIdentity(
  value: string,
  platform: NodeJS.Platform,
): string {
  const pathApi = platform === 'win32' ? path.win32 : path.posix
  const normalized = pathApi.normalize(value)
  return platform === 'win32' ? normalized.toLowerCase() : normalized
}

export function isSameOrInsideRuntimeCommandPath(
  candidate: string,
  root: string,
  pathApi: typeof path.win32 | typeof path.posix,
): boolean {
  if (!pathApi.isAbsolute(candidate) || !pathApi.isAbsolute(root)) return false
  const relative = pathApi.relative(pathApi.normalize(root), pathApi.normalize(candidate))
  return relative === '' || (
    relative.length > 0
    && relative !== '..'
    && !relative.startsWith(`..${pathApi.sep}`)
    && !pathApi.isAbsolute(relative)
  )
}

export function boundedRuntimeCommandLabel(value: string): string {
  return value.replace(/[\0\r\n]/g, '').slice(0, 128)
}
