// SPDX-License-Identifier: MPL-2.0
import os from 'node:os'
import path from 'node:path'

import {
  HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS,
  HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY,
  HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
  type HbsBuiltInPermissionProfileId,
} from '@shared/permissions/permissionProfiles'

export {
  HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS,
  HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY,
  HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
  type HbsBuiltInPermissionProfileId,
} from '@shared/permissions/permissionProfiles'

import {
  compileHbsPermissionProfile,
  entry,
  normalizeHostCanonicalAbsoluteGlobPattern,
  normalizeHostCanonicalAbsolutePath,
  projectRootsGlobPattern,
  projectRootsSpecial,
  PROTECTED_WORKSPACE_METADATA_NAMES,
  type HbsFileSystemAccessMode,
  type HbsFileSystemPath,
  type HbsFileSystemSandboxEntry,
  type HbsPermissionProfile,
} from './permission-profile'
import {
  mergeHbsConfiguredNetworkPermissions,
  normalizeHbsConfiguredNetworkPermissions,
  type HbsConfiguredNetworkPermissions,
} from './network-permission-config'

export type { HbsConfiguredNetworkPermissions } from './network-permission-config'

export type HbsConfiguredFilesystemPermission =
  | HbsFileSystemAccessMode
  | Readonly<Record<string, HbsFileSystemAccessMode>>

/**
 * JSON representation of Codex's flattened `[permissions.<id>.filesystem]`
 * table. `glob_scan_max_depth` is the sole metadata key; every other key is a
 * filesystem base path or a supported symbolic path.
 */
export type HbsConfiguredFilesystemPermissions = Readonly<Record<
  string,
  HbsConfiguredFilesystemPermission | number | undefined
>>

export interface HbsConfiguredPermissionProfile {
  readonly description?: string
  readonly extends?: string
  readonly workspace_roots?: Readonly<Record<string, boolean>>
  readonly filesystem?: Readonly<HbsConfiguredFilesystemPermissions>
  readonly network?: Readonly<HbsConfiguredNetworkPermissions>
}

export interface HbsPermissionProfileCatalog {
  readonly default_permissions: string
  readonly permissions: Readonly<Record<string, Readonly<HbsConfiguredPermissionProfile>>>
}

export const DEFAULT_HBS_PERMISSION_PROFILE_CATALOG: Readonly<HbsPermissionProfileCatalog> =
  Object.freeze({
    default_permissions: HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
    permissions: Object.freeze({}),
  })

export function normalizeHbsPermissionProfileCatalog(
  value: unknown,
): Readonly<HbsPermissionProfileCatalog> | null {
  if (!isRecord(value)
    || Object.keys(value).some((key) => key !== 'default_permissions' && key !== 'permissions')
    || !nonEmptyString(value.default_permissions)
    || !isRecord(value.permissions)) return null
  const permissions: Record<string, Readonly<HbsConfiguredPermissionProfile>> = {}
  for (const profileId of Object.keys(value.permissions).sort()) {
    if (!nonEmptyString(profileId) || profileId.startsWith(':')) return null
    const profile = canonicalProfileConfig(value.permissions[profileId])
    if (!profile) return null
    setOwn(permissions, profileId, profile)
  }
  return Object.freeze({
    default_permissions: value.default_permissions,
    permissions: Object.freeze(permissions),
  })
}

export type HbsPermissionProfileCatalogCompilation =
  | Readonly<{
      status: 'compiled'
      profileId: string
      permissionProfile: Readonly<HbsPermissionProfile>
      additionalWorkspaceRoots: readonly string[]
      /**
       * Configured managed-proxy sidecar. As in Codex with the experimental
       * NetworkProxy feature disabled, only `network.enabled` contributes to
       * the executable PermissionProfile; this sidecar does not start a proxy.
       */
      configuredNetworkProxyConfig: Readonly<HbsConfiguredNetworkPermissions>
      warnings: readonly string[]
    }>
  | Readonly<{
      status: 'invalid'
      reasonCode:
        | 'sandbox_permission_profile_catalog_invalid'
        | 'sandbox_permission_profile_invalid'
        | 'sandbox_policy_invalid_root'
      details: readonly string[]
    }>

const ACCESS = new Set<HbsFileSystemAccessMode>(['read', 'write', 'deny'])
const PROFILE_KEYS = new Set(['description', 'extends', 'workspace_roots', 'filesystem', 'network'])
const KNOWN_SPECIAL_PATHS = new Set([':root', ':minimal', ':workspace_roots', ':tmpdir', ':slash_tmp'])
const GLOB = /[*?\[\]]/

function invalid(
  reasonCode: Extract<HbsPermissionProfileCatalogCompilation, { status: 'invalid' }>['reasonCode'],
  details: readonly string[],
): Extract<HbsPermissionProfileCatalogCompilation, { status: 'invalid' }> {
  return Object.freeze({ status: 'invalid', reasonCode, details: Object.freeze([...details]) })
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function hasOnlyKeys(value: Record<string, unknown>, keys: ReadonlySet<string>): boolean {
  return Object.keys(value).every((key) => keys.has(key))
}

function setOwn<T>(value: Record<string, T>, key: string, entryValue: T): void {
  Object.defineProperty(value, key, {
    value: entryValue,
    enumerable: true,
    configurable: true,
    writable: true,
  })
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !value.includes('\0')
}

function isAccess(value: unknown): value is HbsFileSystemAccessMode {
  return typeof value === 'string' && ACCESS.has(value as HbsFileSystemAccessMode)
}

function canonicalAccess(value: unknown): HbsFileSystemAccessMode | undefined {
  // Codex keeps `none` as a temporary compatibility alias for `deny`.
  return value === 'none' ? 'deny' : isAccess(value) ? value : undefined
}

function canonicalProfileConfig(value: unknown): Readonly<HbsConfiguredPermissionProfile> | null {
  if (!isRecord(value) || !hasOnlyKeys(value, PROFILE_KEYS)) return null
  if (value.description !== undefined && typeof value.description !== 'string') return null
  if (value.extends !== undefined && !nonEmptyString(value.extends)) return null
  let workspaceRoots: Readonly<Record<string, boolean>> | undefined
  if (value.workspace_roots !== undefined) {
    if (!isRecord(value.workspace_roots)) return null
    const roots: Record<string, boolean> = {}
    for (const root of Object.keys(value.workspace_roots).sort()) {
      if (root.includes('\0') || typeof value.workspace_roots[root] !== 'boolean') return null
      setOwn(roots, root, value.workspace_roots[root])
    }
    workspaceRoots = Object.freeze(roots)
  }
  let filesystem: Readonly<HbsConfiguredFilesystemPermissions> | undefined
  if (value.filesystem !== undefined) {
    if (!isRecord(value.filesystem)) return null
    if (value.filesystem.glob_scan_max_depth !== undefined && (
      !Number.isSafeInteger(value.filesystem.glob_scan_max_depth)
      || Number(value.filesystem.glob_scan_max_depth) < 1
    )) return null
    const entries: Record<string, HbsConfiguredFilesystemPermission | number> = {}
    if (value.filesystem.glob_scan_max_depth !== undefined) {
      entries.glob_scan_max_depth = Number(value.filesystem.glob_scan_max_depth)
    }
    for (const base of Object.keys(value.filesystem)
      .filter((key) => key !== 'glob_scan_max_depth')
      .sort()) {
      if (!nonEmptyString(base)) return null
      const permission = value.filesystem[base]
      const access = canonicalAccess(permission)
      if (access) {
        setOwn(entries, base, access)
        continue
      }
      if (!isRecord(permission)) return null
      const scoped: Record<string, HbsFileSystemAccessMode> = {}
      for (const subpath of Object.keys(permission).sort()) {
        const scopedAccess = canonicalAccess(permission[subpath])
        if (!nonEmptyString(subpath) || !scopedAccess) return null
        setOwn(scoped, subpath, scopedAccess)
      }
      setOwn(entries, base, Object.freeze(scoped))
    }
    filesystem = Object.freeze(entries)
  }
  let network: Readonly<HbsConfiguredNetworkPermissions> | undefined
  if (value.network !== undefined) {
    network = normalizeHbsConfiguredNetworkPermissions(value.network) ?? undefined
    if (!network) return null
  }
  return Object.freeze({
    ...(value.description === undefined ? {} : { description: value.description }),
    ...(value.extends === undefined ? {} : { extends: value.extends }),
    ...(workspaceRoots === undefined ? {} : { workspace_roots: workspaceRoots }),
    ...(filesystem === undefined ? {} : { filesystem }),
    ...(network === undefined ? {} : { network }),
  })
}

function mergeRecords<T>(parent: Readonly<Record<string, T>>, child: Readonly<Record<string, T>>) {
  return Object.freeze(Object.fromEntries(
    [...new Set([...Object.keys(parent), ...Object.keys(child)])]
      .sort()
      .map((key) => [key, Object.prototype.hasOwnProperty.call(child, key) ? child[key] : parent[key]]),
  )) as Readonly<Record<string, T>>
}

function mergeFilesystemEntries(
  parent: Readonly<Record<string, HbsConfiguredFilesystemPermission>>,
  child: Readonly<Record<string, HbsConfiguredFilesystemPermission>>,
): Readonly<Record<string, HbsConfiguredFilesystemPermission>> {
  const merged: Record<string, HbsConfiguredFilesystemPermission> = {}
  for (const base of [...new Set([...Object.keys(parent), ...Object.keys(child)])].sort()) {
    const parentPermission = parent[base]
    const childPermission = child[base]
    setOwn(merged, base, isRecord(parentPermission) && isRecord(childPermission)
      ? mergeRecords(
          parentPermission as Readonly<Record<string, HbsFileSystemAccessMode>>,
          childPermission as Readonly<Record<string, HbsFileSystemAccessMode>>,
        )
      : childPermission ?? parentPermission!)
  }
  return Object.freeze(merged)
}

function filesystemEntries(
  filesystem: Readonly<HbsConfiguredFilesystemPermissions> | undefined,
): Readonly<Record<string, HbsConfiguredFilesystemPermission>> {
  if (!filesystem) return Object.freeze({})
  return Object.freeze(Object.fromEntries(
    Object.keys(filesystem)
      .filter((key) => key !== 'glob_scan_max_depth')
      .sort()
      .map((key) => [key, filesystem[key] as HbsConfiguredFilesystemPermission]),
  ))
}

function globScanMaxDepth(
  filesystem: Readonly<HbsConfiguredFilesystemPermissions> | undefined,
): number | undefined {
  const value = filesystem?.glob_scan_max_depth
  return typeof value === 'number' ? value : undefined
}

function mergeProfiles(
  parent: Readonly<HbsConfiguredPermissionProfile>,
  child: Readonly<HbsConfiguredPermissionProfile>,
): Readonly<HbsConfiguredPermissionProfile> {
  const parentFilesystem = parent.filesystem
  const childFilesystem = child.filesystem
  const filesystem = parentFilesystem || childFilesystem
    ? Object.freeze({
        ...mergeFilesystemEntries(
          filesystemEntries(parentFilesystem),
          filesystemEntries(childFilesystem),
        ),
        ...(globScanMaxDepth(childFilesystem) !== undefined
          ? { glob_scan_max_depth: globScanMaxDepth(childFilesystem) }
          : globScanMaxDepth(parentFilesystem) !== undefined
            ? { glob_scan_max_depth: globScanMaxDepth(parentFilesystem) }
            : {}),
      })
    : undefined
  const parentNetwork = parent.network
  const childNetwork = child.network
  const network = mergeHbsConfiguredNetworkPermissions(parentNetwork, childNetwork)
  return Object.freeze({
    ...(child.description === undefined ? {} : { description: child.description }),
    ...(child.extends === undefined ? {} : { extends: child.extends }),
    ...(parent.workspace_roots || child.workspace_roots
      ? { workspace_roots: mergeRecords(parent.workspace_roots ?? {}, child.workspace_roots ?? {}) }
      : {}),
    ...(filesystem === undefined ? {} : { filesystem }),
    ...(network === undefined ? {} : { network }),
  })
}

function builtInParent(profileId: string): Readonly<HbsConfiguredPermissionProfile> | null {
  if (profileId === HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY) {
    return Object.freeze({ filesystem: Object.freeze({ ':root': 'read' }) })
  }
  if (profileId === HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE) {
    return Object.freeze({ filesystem: Object.freeze({
      ':root': 'read',
      ':workspace_roots': Object.freeze({ '.': 'write' }),
      ':slash_tmp': 'write',
      ':tmpdir': 'write',
    }) })
  }
  return null
}

function resolveProfile(
  profileId: string,
  profiles: Readonly<Record<string, Readonly<HbsConfiguredPermissionProfile>>>,
): Readonly<HbsConfiguredPermissionProfile> {
  return resolveProfileWithClosure(profileId, profiles).profile
}

function resolveProfileWithClosure(
  profileId: string,
  profiles: Readonly<Record<string, Readonly<HbsConfiguredPermissionProfile>>>,
): Readonly<{
  profile: Readonly<HbsConfiguredPermissionProfile>
  inheritanceClosure: readonly string[]
}> {
  const names: string[] = []
  const chain: Readonly<HbsConfiguredPermissionProfile>[] = []
  let next = profileId
  while (true) {
    const cycle = names.indexOf(next)
    if (cycle >= 0) throw new Error(`cycle:${[...names.slice(cycle), next].join('->')}`)
    const configuredProfile = Object.prototype.hasOwnProperty.call(profiles, next)
      ? profiles[next]
      : undefined
    const profile = configuredProfile ?? builtInParent(next)
    if (!profile) throw new Error(next.startsWith(':') ? `unsupported_builtin:${next}` : `undefined:${next}`)
    names.push(next)
    chain.push(profile)
    if (!profile.extends) break
    next = profile.extends
  }
  return Object.freeze({
    profile: chain.slice(0, -1).reverse().reduce(
      (merged, child) => mergeProfiles(merged, child),
      chain.at(-1)!,
    ),
    inheritanceClosure: Object.freeze([...names].reverse()),
  })
}

function resolveHomePath(value: string): string {
  if (value === '~') return os.homedir()
  if (value.startsWith('~/') || value.startsWith('~\\')) {
    return path.resolve(os.homedir(), value.slice(2))
  }
  return value
}

function absoluteConfigPath(value: string): string {
  const resolved = normalizeHostCanonicalAbsolutePath(resolveHomePath(value))
  if (!resolved) throw new Error(`absolute:${value}`)
  return resolved
}

function absoluteConfigGlobPattern(value: string): string {
  const resolved = normalizeHostCanonicalAbsoluteGlobPattern(resolveHomePath(value))
  if (!resolved) throw new Error(`absolute:${value}`)
  return resolved
}

function configuredPathContainsGlob(value: string): boolean {
  // Match Codex's parser: a supported Windows device prefix contributes no
  // wildcard even though its literal spelling contains `?`.
  const normalized = normalizeHostCanonicalAbsoluteGlobPattern(resolveHomePath(value))
  return GLOB.test(normalized ?? value)
}

function assertRelativeDescendant(value: string): void {
  if (value === '.') return
  if (!value || value.includes('\0') || value.includes(':')
    || path.posix.isAbsolute(value)
    || path.win32.isAbsolute(value)
    || path.win32.parse(value).root.length > 0) {
    throw new Error(`subpath:${value}`)
  }
  const components = value.split(/[\\/]+/).filter(Boolean)
  if (components.length === 0
    || components.some((component) => component === '.' || component === '..')) {
    throw new Error(`subpath:${value}`)
  }
}

function specialPath(value: string, subpath?: string): Readonly<HbsFileSystemPath> | null {
  const kind = value === ':root'
    ? 'root'
    : value === ':minimal'
      ? 'minimal'
      : value === ':workspace_roots'
        ? 'project_roots'
        : value === ':tmpdir'
          ? 'tmpdir'
          : value === ':slash_tmp'
            ? 'slash_tmp'
            : null
  if (!value.startsWith(':')) return null
  if (subpath === undefined || subpath === '.') {
    return Object.freeze({
      type: 'special',
      value: Object.freeze(kind ? { kind } : { kind: 'unknown', path: value }),
    }) as Readonly<HbsFileSystemPath>
  }
  if (kind !== 'project_roots' && kind !== null) throw new Error(`scoped_special:${value}`)
  return Object.freeze({
    type: 'special',
    value: Object.freeze(kind === 'project_roots'
      ? { kind, subpath }
      : { kind: 'unknown', path: value, subpath }),
  })
}

function compileUnscopedPath(
  base: string,
  access: HbsFileSystemAccessMode,
): Readonly<HbsFileSystemPath> {
  const special = specialPath(base)
  if (special) return special
  if (!configuredPathContainsGlob(base)) {
    return Object.freeze({ type: 'path', path: absoluteConfigPath(base) })
  }
  if (access === 'deny') {
    return Object.freeze({ type: 'glob_pattern', pattern: absoluteConfigGlobPattern(base) })
  }
  if (base.endsWith('/**')) {
    return Object.freeze({ type: 'path', path: absoluteConfigPath(base.slice(0, -3)) })
  }
  throw new Error(`unsupported_glob:${base}`)
}

function compileScopedPath(
  base: string,
  subpath: string,
  access: HbsFileSystemAccessMode,
): Readonly<HbsFileSystemPath> {
  const trailingGlob = subpath.endsWith('/**')
  const exactSubpath = trailingGlob && access !== 'deny' ? subpath.slice(0, -3) : subpath
  assertRelativeDescendant(exactSubpath)
  const hasGlob = GLOB.test(exactSubpath)
  if (hasGlob) {
    if (access !== 'deny') throw new Error(`unsupported_glob:${base}/${subpath}`)
    if (base === ':workspace_roots') {
      return Object.freeze({ type: 'glob_pattern', pattern: projectRootsGlobPattern(exactSubpath) })
    }
    if (base.startsWith(':')) throw new Error(`scoped_special:${base}`)
    return Object.freeze({
      type: 'glob_pattern',
      pattern: path.join(absoluteConfigPath(base), exactSubpath),
    })
  }
  const special = specialPath(base, exactSubpath)
  if (special) return special
  const absoluteBase = absoluteConfigPath(base)
  return Object.freeze({ type: 'path', path: path.resolve(absoluteBase, exactSubpath) })
}

function compileCustomProfile(
  profile: Readonly<HbsConfiguredPermissionProfile>,
  applyWorkspaceMetadataDefaults: boolean,
): Readonly<HbsPermissionProfile> {
  const entries: Readonly<HbsFileSystemSandboxEntry>[] = []
  const configuredEntries = filesystemEntries(profile.filesystem)
  const configuredBases = applyWorkspaceMetadataDefaults
    ? [':root', ':workspace_roots', ':slash_tmp', ':tmpdir']
    : Object.keys(configuredEntries).sort()
  for (const base of configuredBases) {
    const permission = configuredEntries[base]!
    if (isAccess(permission)) {
      entries.push(entry(compileUnscopedPath(base, permission), permission))
      continue
    }
    for (const subpath of Object.keys(permission).sort()) {
      const access = permission[subpath]!
      entries.push(entry(compileScopedPath(base, subpath, access), access))
    }
  }
  if (applyWorkspaceMetadataDefaults) {
    for (const metadataName of PROTECTED_WORKSPACE_METADATA_NAMES) {
      entries.push(entry(projectRootsSpecial(metadataName), 'read', 'skip'))
    }
  }
  const candidate = Object.freeze({
    type: 'managed' as const,
    file_system: Object.freeze({
      type: 'restricted' as const,
      entries: Object.freeze(entries),
      ...(globScanMaxDepth(profile.filesystem) === undefined
        ? {}
        : { glob_scan_max_depth: globScanMaxDepth(profile.filesystem) }),
    }),
    network: profile.network?.enabled === true ? 'enabled' as const : 'restricted' as const,
  })
  const compilation = compileHbsPermissionProfile(candidate)
  if (compilation.status !== 'compiled') throw new Error('profile_shape')
  return compilation.permissionProfile
}

function unknownSpecialPathWarning(pathValue: string, subpath?: string): string {
  return subpath === undefined
    ? `Configured filesystem path \`${pathValue}\` is not recognized by this version of HBS and will be ignored. Upgrade HBS if this path is required.`
    : `Configured filesystem path \`${pathValue}\` with nested entry \`${subpath}\` is not recognized by this version of HBS and will be ignored. Upgrade HBS if this path is required.`
}

function compiledProfileWarnings(
  profileId: string,
  profile: Readonly<HbsConfiguredPermissionProfile>,
): readonly string[] {
  const warnings: string[] = []
  const configuredEntries = filesystemEntries(profile.filesystem)
  const bases = Object.keys(configuredEntries).sort()
  if (bases.length === 0) {
    warnings.push(
      `Permissions profile \`${profileId}\` does not define any recognized filesystem entries for this version of HBS. Filesystem access will remain restricted. Upgrade HBS if this profile expects filesystem permissions.`,
    )
    return Object.freeze(warnings)
  }

  if (process.platform !== 'darwin' && globScanMaxDepth(profile.filesystem) === undefined) {
    for (const base of bases) {
      const permission = configuredEntries[base]!
      if (permission === 'deny' && base.includes('**')) {
        warnings.push(unboundedDenyGlobWarning(base))
      } else if (isRecord(permission)) {
        for (const subpath of Object.keys(permission).sort()) {
          if (permission[subpath] === 'deny' && subpath.includes('**')) {
            warnings.push(unboundedDenyGlobWarning(`${base}/${subpath}`))
          }
        }
      }
    }
  }

  for (const base of bases) {
    if (!base.startsWith(':') || KNOWN_SPECIAL_PATHS.has(base)) continue
    const permission = configuredEntries[base]!
    if (isAccess(permission)) {
      warnings.push(unknownSpecialPathWarning(base))
      continue
    }
    for (const subpath of Object.keys(permission).sort()) {
      warnings.push(unknownSpecialPathWarning(base, subpath === '.' ? undefined : subpath))
    }
  }
  return Object.freeze(warnings)
}

function unboundedDenyGlobWarning(pattern: string): string {
  return `Filesystem deny-read glob \`${pattern}\` uses \`**\`. Non-macOS sandboxing does not support unbounded \`**\` natively; set \`glob_scan_max_depth\` in this filesystem profile to cap Linux glob expansion and silence this warning, or enumerate explicit depths such as \`*.env\`, \`*/*.env\`, and \`*/*/*.env\`.`
}

function configuredWorkspaceRoots(
  profile: Readonly<HbsConfiguredPermissionProfile>,
  policyCwd: string,
): readonly string[] {
  const roots: string[] = []
  for (const configured of Object.keys(profile.workspace_roots ?? {}).sort()) {
    if (profile.workspace_roots![configured] !== true) continue
    const candidate = resolveHomePath(configured)
    const resolved = normalizeHostCanonicalAbsolutePath(
      path.isAbsolute(candidate) ? candidate : path.resolve(policyCwd, candidate),
    )
    if (!resolved) throw new Error(`workspace_root:${configured}`)
    if (!roots.some((root) => root.toLowerCase() === resolved.toLowerCase())) roots.push(resolved)
  }
  return Object.freeze(roots)
}

export type HbsTrustedPermissionProfileSemantics =
  | Readonly<{
      status: 'resolved'
      profileId: string
      profile: Readonly<HbsConfiguredPermissionProfile>
      inheritanceClosure: readonly string[]
      warnings: readonly string[]
    }>
  | Extract<HbsPermissionProfileCatalogCompilation, { status: 'invalid' }>

/**
 * Resolves a custom profile without binding relative workspace roots to a cwd.
 * This is the semantic half of HBS's trusted catalog loader.
 */
export function resolveHbsTrustedPermissionProfileSemantics(input: {
  readonly catalog: unknown
  readonly profileId: string
}): HbsTrustedPermissionProfileSemantics {
  const catalog = normalizeHbsPermissionProfileCatalog(input.catalog)
  if (!catalog) return invalid('sandbox_permission_profile_catalog_invalid', ['catalog_shape_invalid'])
  if (!nonEmptyString(input.profileId) || input.profileId.startsWith(':')) {
    return invalid('sandbox_permission_profile_invalid', ['hbs_custom_profile_id_required'])
  }
  try {
    const resolved = resolveProfileWithClosure(input.profileId, catalog.permissions)
    compileCustomProfile(resolved.profile, false)
    const warnings = compiledProfileWarnings(input.profileId, resolved.profile)
    return Object.freeze({
      status: 'resolved',
      profileId: input.profileId,
      profile: resolved.profile,
      inheritanceClosure: resolved.inheritanceClosure,
      warnings,
    })
  } catch (error) {
    return invalid('sandbox_permission_profile_invalid', [
      error instanceof Error ? error.message : 'hbs_custom_profile_invalid',
    ])
  }
}

/**
 * Trusted executable compiler for the fixed Codex custom-profile semantics.
 * Windows enforcement consumes the tagged profile directly; this layer does
 * not add HBS-only filesystem or network restrictions.
 */
export function compileHbsTrustedPermissionProfileCatalog(input: {
  readonly catalog: unknown
  readonly policyCwd: string
  readonly selectedProfileId?: string
}): HbsPermissionProfileCatalogCompilation {
  const catalog = normalizeHbsPermissionProfileCatalog(input.catalog)
  if (!catalog) return invalid('sandbox_permission_profile_catalog_invalid', ['catalog_shape_invalid'])
  const profileId = input.selectedProfileId ?? catalog.default_permissions
  if (profileId.startsWith(':')) return compileHbsPermissionProfileCatalog(input)
  const policyCwd = normalizeHostCanonicalAbsolutePath(input.policyCwd)
  if (!policyCwd) return invalid('sandbox_policy_invalid_root', ['policy_cwd_invalid'])
  const semantics = resolveHbsTrustedPermissionProfileSemantics({ catalog, profileId })
  if (semantics.status === 'invalid') return semantics
  try {
    return Object.freeze({
      status: 'compiled',
      profileId,
      permissionProfile: compileCustomProfile(semantics.profile, false),
      additionalWorkspaceRoots: configuredWorkspaceRoots(semantics.profile, policyCwd),
      configuredNetworkProxyConfig: semantics.profile.network ?? Object.freeze({}),
      warnings: semantics.warnings,
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'compile_failed'
    return invalid(
      detail.startsWith('absolute:') || detail.startsWith('workspace_root:')
        ? 'sandbox_policy_invalid_root'
        : 'sandbox_permission_profile_invalid',
      [detail],
    )
  }
}

export function compileHbsPermissionProfileCatalog(input: {
  readonly catalog: unknown
  readonly policyCwd: string
  readonly selectedProfileId?: string
}): HbsPermissionProfileCatalogCompilation {
  const catalog = normalizeHbsPermissionProfileCatalog(input.catalog)
  if (!catalog) {
    return invalid('sandbox_permission_profile_catalog_invalid', ['catalog_shape_invalid'])
  }
  const policyCwd = normalizeHostCanonicalAbsolutePath(input.policyCwd)
  if (!policyCwd) return invalid('sandbox_policy_invalid_root', ['policy_cwd_invalid'])
  const profiles = catalog.permissions
  const profileId = input.selectedProfileId ?? catalog.default_permissions
  if (!nonEmptyString(profileId)) {
    return invalid('sandbox_permission_profile_catalog_invalid', ['selected_profile_invalid'])
  }
  if (profileId === HBS_BUILT_IN_PERMISSION_PROFILE_DANGER_FULL_ACCESS) {
    return Object.freeze({
      status: 'compiled',
      profileId,
      permissionProfile: Object.freeze({ type: 'disabled' }),
      additionalWorkspaceRoots: Object.freeze([]),
      configuredNetworkProxyConfig: Object.freeze({}),
      warnings: Object.freeze([]),
    })
  }
  try {
    const profile = profileId === HBS_BUILT_IN_PERMISSION_PROFILE_READ_ONLY
      || profileId === HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE
      ? builtInParent(profileId)!
      : resolveProfile(profileId, profiles)
    const permissionProfile = compileCustomProfile(
      profile,
      profileId === HBS_BUILT_IN_PERMISSION_PROFILE_WORKSPACE,
    )
    return Object.freeze({
      status: 'compiled',
      profileId,
      permissionProfile,
      additionalWorkspaceRoots: configuredWorkspaceRoots(profile, policyCwd),
      configuredNetworkProxyConfig: profile.network ?? Object.freeze({}),
      warnings: compiledProfileWarnings(profileId, profile),
    })
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'compile_failed'
    return invalid(
      detail.startsWith('absolute:') || detail.startsWith('workspace_root:')
        ? 'sandbox_policy_invalid_root'
        : 'sandbox_permission_profile_invalid',
      [detail],
    )
  }
}
