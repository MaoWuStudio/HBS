// SPDX-License-Identifier: MPL-2.0
import { compileSafeRegex } from '@shared/regex'
import { createHash } from 'node:crypto'

import { inheritedEnvironmentValue, isProxyEnvironmentKey, PROXY_ENVIRONMENT_KEYS } from './proxy-environment'
import {
  normalizeHbsShellEnvironmentPolicy,
  type HbsShellEnvironmentPolicy,
  type HbsShellEnvironmentPolicyNormalization,
} from '@shared/commands/shellEnvironmentPolicy'

export { normalizeHbsShellEnvironmentPolicy }
export type { HbsShellEnvironmentPolicyNormalization }

const WINDOWS_DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD'

const WINDOWS_CORE_ENVIRONMENT_KEYS = new Set([
  ...PROXY_ENVIRONMENT_KEYS,
  'PATH',
  'PATHEXT',
  'SHELL',
  'COMSPEC',
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'USERNAME',
  'USERDOMAIN',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMW6432',
  'PROGRAMDATA',
  'LOCALAPPDATA',
  'APPDATA',
  'TEMP',
  'TMP',
  'TMPDIR',
  'POWERSHELL',
  'PWSH',
])

const POSIX_CORE_ENVIRONMENT_KEYS = new Set([
  ...PROXY_ENVIRONMENT_KEYS,
  'PATH',
  'SHELL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'HOME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'LOGNAME',
  'USER',
])

/**
 * Defense-in-depth for an explicitly configured inherit-all policy. The
 * secure default already inherits only the portable core needed to launch a
 * command, but no inherited Host credential should cross this boundary just
 * because its provider uses a different conventional name.
 */
const DEFAULT_SENSITIVE_ENVIRONMENT_EXCLUDES = Object.freeze([
  '*API_KEY*',
  '*APIKEY*',
  '*AUTH*',
  '*BEARER*',
  '*COOKIE*',
  '*CREDENTIAL*',
  '*KEY*',
  '*PASS*',
  '*PRIVATE*',
  '*SECRET*',
  '*SESSION*',
  '*TOKEN*',
])

export type HbsTargetShellEnvironmentResolution =
  | Readonly<{
      status: 'materialized'
      environment: Readonly<Record<string, string>>
      policySha256: `sha256:${string}`
    }>
  | Readonly<{
      status: 'rejected'
      reasonCode:
        | 'hbs_shell_environment_policy_invalid'
        | 'hbs_shell_environment_source_invalid'
        | 'hbs_shell_environment_limit_exceeded'
    }>

/**
 * Applies the shell policy in order and preserves Windows PATH compatibility.
 * The caller supplies a Host snapshot; values never come from Provider input.
 */
export function materializeHbsTargetShellEnvironment(input: {
  readonly policy: unknown
  readonly sourceEnvironment: Readonly<Record<string, string | undefined>>
  readonly platform?: NodeJS.Platform
  readonly threadId?: string
  readonly inheritProxyEnvironment?: boolean
}): HbsTargetShellEnvironmentResolution {
  const normalization = normalizeHbsShellEnvironmentPolicy(input.policy)
  if (normalization.status !== 'normalized') return normalization
  const platform = input.platform ?? process.platform
  const source = normalizeSourceEnvironment(input.sourceEnvironment, platform)
  if (!source) {
    return Object.freeze({
      status: 'rejected',
      reasonCode: 'hbs_shell_environment_source_invalid',
    })
  }
  const policy = normalization.policy
  const environment = new Map<string, { key: string; value: string }>()
  const put = (key: string, value: string) => {
    const identity = environmentIdentity(key, platform)
    const inherited = inheritedEnvironmentValue(key, value)
    if (inherited !== undefined) environment.set(identity, { key, value: inherited })
    else environment.delete(identity)
  }

  if (policy.inherit !== 'none') {
    const core = platform === 'win32'
      ? WINDOWS_CORE_ENVIRONMENT_KEYS
      : POSIX_CORE_ENVIRONMENT_KEYS
    for (const [key, value] of Object.entries(source)) {
      if (input.inheritProxyEnvironment === false && isProxyEnvironmentKey(key)) continue
      if (policy.inherit === 'all' || core.has(key.toUpperCase())) put(key, value)
    }
  }

  if (!policy.ignore_default_excludes) {
    retainEnvironment(environment, (key) => !DEFAULT_SENSITIVE_ENVIRONMENT_EXCLUDES
      .some((pattern) => wildcardMatches(pattern, key)))
  }
  if (policy.exclude.length > 0) {
    retainEnvironment(environment, (key) => (
      !policy.exclude.some((pattern) => wildcardMatches(pattern, key))
    ))
  }
  // `set` is persisted Main-owned policy, never Provider/tool input. Applying
  // it after inherited-value filtering makes sensitive injection possible
  // only when the Host explicitly configured the exact value.
  for (const [key, value] of Object.entries(policy.set)) put(key, value)
  if (policy.include_only.length > 0) {
    retainEnvironment(environment, (key) => (
      policy.include_only.some((pattern) => wildcardMatches(pattern, key))
    ))
  }
  if (input.threadId !== undefined) {
    if (!isSafeEnvironmentValue(input.threadId)) {
      return Object.freeze({
        status: 'rejected',
        reasonCode: 'hbs_shell_environment_source_invalid',
      })
    }
    // This is the HBS session; an external runtime owns its own identity keys.
    put('HBS_THREAD_ID', input.threadId)
  }

  if (platform === 'win32') {
    // Windows process startup needs the bound PATH and a usable PATHEXT.
    const inheritedPath = sourceEntry(source, 'PATH', platform)
    if (!environment.has(environmentIdentity('PATH', platform)) && inheritedPath) {
      put(inheritedPath.key, inheritedPath.value)
    }
    if (!environment.has(environmentIdentity('PATHEXT', platform))) {
      const inheritedPathext = sourceEntry(source, 'PATHEXT', platform)
      put(inheritedPathext?.key ?? 'PATHEXT', inheritedPathext?.value ?? WINDOWS_DEFAULT_PATHEXT)
    }
  }

  const entries = [...environment.values()].sort((left, right) => (
    environmentIdentity(left.key, platform).localeCompare(environmentIdentity(right.key, platform))
  ))
  const result: Record<string, string> = {}
  for (const entry of entries) {
    result[entry.key] = entry.value
  }
  return Object.freeze({
    status: 'materialized',
    environment: Object.freeze(result),
    policySha256: shellEnvironmentPolicySha256(policy),
  })
}

export function shellEnvironmentPolicySha256(
  policy: Readonly<HbsShellEnvironmentPolicy>,
): `sha256:${string}` {
  return `sha256:${createHash('sha256').update(JSON.stringify(policy), 'utf8').digest('hex')}`
}

function normalizeSourceEnvironment(
  value: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): Readonly<Record<string, string>> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const entries = Object.entries(value)
  const result: Record<string, string> = {}
  const seen = new Set<string>()
  // Match Windows child-process selection when a snapshot contains proxy case aliases.
  if (platform === 'win32') entries.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  for (const [key, candidate] of entries) {
    if (candidate === undefined) continue
    if (!isSafeEnvironmentKey(key) || !isSafeEnvironmentValue(candidate)) return null
    const identity = environmentIdentity(key, platform)
    if (seen.has(identity)) {
      if (isProxyEnvironmentKey(key)) continue
      return null
    }
    seen.add(identity)
    result[key] = candidate
  }
  return Object.freeze(result)
}

function sourceEntry(
  source: Readonly<Record<string, string>>,
  key: string,
  platform: NodeJS.Platform,
): Readonly<{ key: string; value: string }> | undefined {
  const identity = environmentIdentity(key, platform)
  for (const [candidate, value] of Object.entries(source)) {
    if (environmentIdentity(candidate, platform) === identity) return { key: candidate, value }
  }
  return undefined
}

function retainEnvironment(
  environment: Map<string, { key: string; value: string }>,
  predicate: (key: string) => boolean,
): void {
  for (const [identity, entry] of environment) {
    if (!predicate(entry.key)) environment.delete(identity)
  }
}

function wildcardMatches(pattern: string, value: string): boolean {
  let source = '^'
  for (const character of pattern) {
    if (character === '*') source += '.*'
    else if (character === '?') source += '.'
    else source += character.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')
  }
  source += '$'
  const result = compileSafeRegex(source, { forceFlags: 'iu', parseSlashLiteral: false, allowLegacyEscapeFallback: false, maxLength: source.length })
  return result.ok && result.regex.test(value)
}

function environmentIdentity(key: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? key.toUpperCase() : key
}

function isSafeEnvironmentKey(value: string): boolean {
  return value.length > 0
    && !/[=\0\r\n]/.test(value)
}

function isSafeEnvironmentValue(value: unknown): value is string {
  return typeof value === 'string'
    && !value.includes('\0')
}
