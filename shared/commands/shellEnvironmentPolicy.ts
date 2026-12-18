// SPDX-License-Identifier: MPL-2.0
export const HBS_SHELL_ENVIRONMENT_POLICY_SCHEMA_VERSION = 1 as const

export type HbsShellEnvironmentPolicyInherit = 'all' | 'core' | 'none'

/**
 * Main-owned counterpart of Codex's ShellEnvironmentPolicy. This contract is
 * persisted as Host configuration; it is never a run_command tool argument.
 */
export interface HbsShellEnvironmentPolicy {
  readonly schemaVersion: typeof HBS_SHELL_ENVIRONMENT_POLICY_SCHEMA_VERSION
  readonly inherit: HbsShellEnvironmentPolicyInherit
  /**
   * Default excludes apply only to inherited Host entries. `set` is a
   * Main-owned, explicit injection and is applied after those excludes.
   */
  readonly ignore_default_excludes: boolean
  readonly exclude: readonly string[]
  readonly set: Readonly<Record<string, string>>
  readonly include_only: readonly string[]
  readonly use_profile: boolean
}

export const DEFAULT_HBS_SHELL_ENVIRONMENT_POLICY: Readonly<HbsShellEnvironmentPolicy> =
  Object.freeze({
    schemaVersion: HBS_SHELL_ENVIRONMENT_POLICY_SCHEMA_VERSION,
    inherit: 'core',
    ignore_default_excludes: false,
    exclude: Object.freeze([]),
    set: Object.freeze({}),
    include_only: Object.freeze([]),
    use_profile: false,
  })

export type HbsShellEnvironmentPolicyNormalization =
  | Readonly<{ status: 'normalized'; policy: Readonly<HbsShellEnvironmentPolicy> }>
  | Readonly<{ status: 'rejected'; reasonCode: 'hbs_shell_environment_policy_invalid' }>

export function normalizeHbsShellEnvironmentPolicy(
  value: unknown,
): HbsShellEnvironmentPolicyNormalization {
  if (!isRecord(value)) return rejectedPolicy()
  const allowedKeys = new Set([
    'schemaVersion',
    'inherit',
    'ignore_default_excludes',
    'exclude',
    'set',
    'include_only',
    'use_profile',
  ])
  if (Object.keys(value).some((key) => !allowedKeys.has(key))) return rejectedPolicy()
  if (
    value.schemaVersion !== undefined
    && value.schemaVersion !== HBS_SHELL_ENVIRONMENT_POLICY_SCHEMA_VERSION
  ) return rejectedPolicy()
  const inherit = value.inherit ?? DEFAULT_HBS_SHELL_ENVIRONMENT_POLICY.inherit
  const ignoreDefaultExcludes = value.ignore_default_excludes
    ?? DEFAULT_HBS_SHELL_ENVIRONMENT_POLICY.ignore_default_excludes
  const useProfile = value.use_profile ?? DEFAULT_HBS_SHELL_ENVIRONMENT_POLICY.use_profile
  if (
    (inherit !== 'all' && inherit !== 'core' && inherit !== 'none')
    || typeof ignoreDefaultExcludes !== 'boolean'
    || typeof useProfile !== 'boolean'
  ) return rejectedPolicy()
  const exclude = normalizePatterns(value.exclude)
  const includeOnly = normalizePatterns(value.include_only)
  const set = normalizeSet(value.set)
  if (!exclude || !includeOnly || !set) return rejectedPolicy()
  return Object.freeze({
    status: 'normalized',
    policy: Object.freeze({
      schemaVersion: HBS_SHELL_ENVIRONMENT_POLICY_SCHEMA_VERSION,
      inherit,
      ignore_default_excludes: ignoreDefaultExcludes,
      exclude,
      set,
      include_only: includeOnly,
      use_profile: useProfile,
    }),
  })
}

function normalizePatterns(value: unknown): readonly string[] | null {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value)) return null
  const result: string[] = []
  for (const candidate of value) {
    if (
      typeof candidate !== 'string'
      || candidate.length === 0
      || candidate.includes('\0')
    ) return null
    result.push(candidate)
  }
  return Object.freeze(result)
}

function normalizeSet(value: unknown): Readonly<Record<string, string>> | null {
  if (value === undefined) return Object.freeze({})
  if (!isRecord(value)) return null
  const result: Record<string, string> = {}
  const seen = new Set<string>()
  for (const [key, candidate] of Object.entries(value)) {
    if (!isSafeEnvironmentKey(key) || !isSafeEnvironmentValue(candidate)) return null
    const identity = key.toUpperCase()
    if (seen.has(identity)) return null
    seen.add(identity)
    result[key] = candidate
  }
  return Object.freeze(result)
}

function rejectedPolicy(): HbsShellEnvironmentPolicyNormalization {
  return Object.freeze({
    status: 'rejected',
    reasonCode: 'hbs_shell_environment_policy_invalid',
  })
}

function isSafeEnvironmentKey(value: string): boolean {
  return value.length > 0 && !/[=\0\r\n]/.test(value)
}

function isSafeEnvironmentValue(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
